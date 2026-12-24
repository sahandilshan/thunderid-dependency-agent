// Looks at every upstream branch, starts the next run and sends the message when there is something to say.
//
// Usage: node monitor.mjs --state <file> [--live true] [--after <run id>]
// Without --live true it only prints what it would do.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branches, describeOwn, fixedElsewhere, openPullRequests } from "./github.mjs";
import { applyRun, digest, nextState, plan } from "./plan.mjs";
import { audit, config, gh, options, output, readJson, reported } from "./util.mjs";

const WORKFLOW = "fix.yml";
const DAY = 24 * 60 * 60 * 1000;
const { state: stateFile, live: liveText, after } = options();
const live = liveText === "true";
const self = process.env.GITHUB_REPOSITORY ?? "";
const email = process.env.GIT_EMAIL ?? "";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function auditBranch({ sha }) {
  const dir = mkdtempSync(join(tmpdir(), "audit-"));
  for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
    const response = await fetch(`https://raw.githubusercontent.com/${config.upstream}/${sha}/${file}`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) return null;
    writeFileSync(join(dir, file), await response.text());
  }
  const report = await audit(dir);
  return report && reported(report);
}

/** Fix runs, newest first, from titles such as "fix main 0123456789ab". Dry runs get no key, because they change nothing. */
function fixRuns() {
  if (!self) return [];
  const jq = ".workflow_runs[] | {id, title: .display_title, created: .created_at, finished: (.status == \"completed\"), url: .html_url}";
  return gh(["api", `repos/${self}/actions/workflows/${WORKFLOW}/runs?per_page=50`, "--jq", jq])
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((run) => {
      const match = run.title.match(/^(fix|repair) (\S+) ([0-9a-f]{12}|manual)$/);
      return match ? { ...run, kind: match[1], branch: match[2], key: match[3] } : run;
    });
}

/** What a run saved, or null when it saved nothing. Throws when GitHub cannot be read, which says nothing about the run. */
function outcomeOf(run) {
  const saved = gh(["api", `repos/${self}/actions/runs/${run.id}/artifacts?per_page=100`, "--jq", '[.artifacts[] | select(.name == "outcome" and (.expired | not))] | length']).trim();
  if (saved === "0") return null;
  const dir = mkdtempSync(join(tmpdir(), "outcome-"));
  gh(["run", "download", String(run.id), "-R", self, "-n", "outcome", "-D", dir]);
  return JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8"));
}

async function send(text) {
  const webhook = (process.env.CHAT_WEBHOOK ?? "").trim();
  if (!webhook) return console.log("CHAT_WEBHOOK is not set, so the message is only printed here.");
  if (!/^https:\/\/chat\.googleapis\.com\/v1\/spaces\//.test(webhook)) throw new Error("CHAT_WEBHOOK is not a Google Chat webhook");
  const response = await fetch(webhook, { method: "POST", headers: { "Content-Type": "application/json; charset=UTF-8" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(30_000) });
  // The webhook holds a credential, so an error never shows it.
  if (!response.ok) throw new Error(`Google Chat answered HTTP ${response.status}`);
}

// The run that asked for this check is still ending when it does.
if (after) for (let i = 0; i < 24 && gh(["api", `repos/${self}/actions/runs/${after}`, "--jq", ".status"]).trim() !== "completed"; i++) await sleep(5000);

const now = Date.now();
let state = readJson(stateFile) ?? { version: 1, runs: [], decisions: {}, branches: {} };
const runs = fixRuns();
let unread = false;
for (const run of runs.filter((item) => item.key && item.finished && !state.runs.includes(item.id)).reverse()) {
  try {
    const outcome = outcomeOf(run);
    // A run started by hand gets its key from its outcome. Without one there is nothing to remember.
    if (run.key !== "manual" || outcome?.key) state = applyRun(state, { ...run, key: outcome?.key || run.key, outcome, now });
    state.runs = [...state.runs, run.id].slice(-100);
  } catch {
    if (now - Date.parse(run.created) > DAY / 4) {
      state = applyRun(state, { ...run, outcome: null, now });
      state.runs = [...state.runs, run.id].slice(-100);
      continue;
    }
    // Nothing starts before every outcome is known.
    unread = true;
    console.log(`::warning::The outcome of run ${run.id} could not be read. The next check tries again.`);
  }
}

// Pull requests first: one that is merged in between is then still listed, and does not look like a closed one.
const open = openPullRequests();
const list = branches();
const audits = Object.fromEntries(await Promise.all(list.map(async (branch) => [branch.name, await auditBranch(branch)])));
const prs = {};
const external = {};
for (const { name } of list) {
  prs[name] = describeOwn(open, name, email, state.branches[name]?.pr);
  external[name] = audits[name]?.length ? fixedElsewhere(open, name, audits[name].map((a) => a.id)) : {};
}

const running = unread || runs.some((run) => !run.finished);
const runsToday = runs.filter((run) => now - Date.parse(run.created) < DAY).length;
const result = plan({ now, audits, prs, state, external, running, runsToday });

const report = ["## Branches", ""];
for (const [branch, status] of Object.entries(result.statuses)) report.push(`- \`${branch}\`: ${status.status}${status.reason ? `, ${status.reason}` : ""}${audits[branch]?.length ? ` (${audits[branch].map((a) => `${a.package} ${a.id}`).join(", ")})` : ""}`);
if (result.limited) report.push("", `The limit of ${config.dailyRuns} runs in 24 hours is reached.`);

if (result.start) {
  const { branch, kind, key, pr, mainPr } = result.start;
  report.push("", `Next: ${kind} \`${branch}\`${pr ? ` on #${pr.number}` : ""}`);
  if (live) gh(["workflow", "run", WORKFLOW, "-R", self, "-f", `branch=${branch}`, "-f", `kind=${kind}`, "-f", `key=${key}`, "-f", `pr=${pr?.number ?? ""}`, "-f", `main_pr=${mainPr}`, "-f", "dry_run=false"]);
}
let sent = false;
if (result.news.length) {
  const text = digest(result.news);
  report.push("", result.send ? "Message:" : "Message, held back until the other branches are done:", "", "```", text, "```");
  if (live && result.send) {
    // The state is saved in any case, so a broken webhook does not stop the fixes. The message is sent again next time.
    try {
      await send(text);
      sent = true;
    } catch (error) {
      console.log(`::error::The message was not sent: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
if (live) writeFileSync(stateFile, `${JSON.stringify(nextState(state, { now, audits, result, sent }), null, 2)}\n`);
console.log(report.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${report.join("\n")}\n`);
output("started", String(Boolean(live && result.start)));
