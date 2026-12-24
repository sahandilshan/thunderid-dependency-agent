// The steps of a fix run that do not need the model.
//
//   prepare       audits the branch and collects what the agent needs
//   prompt        writes the agent's prompt
//   check         applies the change to a clean checkout and checks files, conventions, lockfile and audit
//   decide        combines everything into the outcome, and writes the pull request text
//   label         adds the labels that start upstream's CI
//   forward-port  clears the forward-port boxes of a pull request into a release branch
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describeOwn, failureLogs, marker, openPullRequests } from "./github.mjs";
import { canonical } from "./guard.mjs";
import { overrideTarget } from "./lint-overrides.mjs";
import { closure, parseLock, parseYaml, splitKey } from "./lock.mjs";
import { audit, config, fixKey, floor, gh, ghList, isRelease, line, options, output, parseAdvisories, readJson, reported } from "./util.mjs";

const { upstream } = config;
const here = (file) => new URL(file, import.meta.url).pathname;
const git = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** A diff without the lockfile, which is too long to read and never applies to another branch. */
export const withoutLockfile = (diff) => diff.split(/^(?=diff --git )/m).filter((part) => !/^diff --git a\/pnpm-lock\.yaml /.test(part)).join("");

async function prepare({ repo, branch, kind, pr: number, "main-pr": main, out }) {
  mkdirSync(out, { recursive: true });
  const report = await audit(repo);
  if (!report) throw new Error("pnpm audit gave no report");
  writeFileSync(join(out, "audit.json"), JSON.stringify(report));
  const targets = reported(report);
  output("sha", git(repo, "rev-parse", "HEAD").trim());
  output("targets", targets.map((a) => a.id).join(","));
  output("key", fixKey(targets));
  output("proceed", String(targets.length > 0));
  if (!targets.length) return;
  // Also looked up when a person starts the run without a number, so a branch never gets two pull requests.
  const pr = describeOwn(openPullRequests(), branch, process.env.GIT_EMAIL ?? "");
  if (number && String(pr?.number) !== number) throw new Error(`#${number} is no longer the agent's open pull request`);
  if (pr?.locked) throw new Error(`The agent does not change #${pr.number}, because ${pr.locked}`);
  output("pr", pr ? String(pr.number) : "");
  output("pr_sha", pr?.sha ?? "");
  output("pr_head", pr?.head ?? "");
  if (kind === "repair" && pr) writeFileSync(join(out, "ci-failure.md"), failureLogs(pr.sha, process.env.PR_TOKEN) || "No log was found.");
  if (main) {
    const diff = gh(["api", "-H", "Accept: application/vnd.github.diff", `repos/${upstream}/pulls/${Number(main)}`]);
    writeFileSync(join(out, "main-fix.patch"), withoutLockfile(diff));
  }
}

/** What the agent is told about its open pull request. applied: all, without-lockfile or none. */
export function situation({ kind, pr, applied, mainPr, context }) {
  const parts = [];
  if (pr) {
    parts.push(
      applied === "none"
        ? `Your open pull request #${pr} no longer applies to this commit, so the working tree is clean. Make the whole change again.`
        : `The working tree already contains the change of your open pull request #${pr}.${applied === "without-lockfile" ? " Its lockfile part did not apply, so run `pnpm install --lockfile-only` first." : ""} Keep it unless it is wrong, and extend it so that every advisory above is handled. Describe the whole change, not only what you add.`,
    );
  }
  if (kind === "repair") parts.push(`Upstream's CI failed on that pull request. The end of each failed log is in \`${context}/ci-failure.md\`. Find the cause. If your change caused it, fix the change. If it did not, for example because a download failed, leave the change as it is: it is pushed again, which starts CI again. Say what you found in \`reason\`.`);
  if (mainPr) parts.push(`The same advisory was handled on \`main\` in #${mainPr}. That change is in \`${context}/main-fix.patch\`. Use the same approach here if it fits this branch's versions, and test it here too.`);
  return parts.join("\n\n");
}

function prompt({ template, out, branch, sha, targets, context, tools, work, skills, kind, pr, applied, "main-pr": mainPr }) {
  const values = {
    BRANCH: branch,
    SHA: sha,
    ADVISORIES: parseAdvisories(targets).join(", "),
    CONTEXT: context,
    TOOLS: tools,
    WORK: work,
    SKILLS: skills,
    TODAY: new Date().toISOString().slice(0, 10),
    SITUATION: situation({ kind, pr, applied, mainPr, context }),
  };
  writeFileSync(out, readFileSync(template, "utf8").replace(/\{\{(\w+)\}\}/g, (_, name) => values[name] ?? ""));
}

/** before and after are audits of the same commit without and with the change, so a new advisory is in both. */
export function auditResult(before, after, targets) {
  const [was, is] = [before, after].map((report) => new Set(reported(report).map((a) => a.id)));
  return { remaining: targets.filter((id) => is.has(id)), added: [...is].filter((id) => !was.has(id)) };
}

/**
 * Compares lockfile entries that are new or changed with the registry: the checksum, and that an entry has the
 * dependencies its package declares, no others and none missing. pnpm accepts an edited lockfile, so without this an entry
 * could pull in another package, or simply leave out the vulnerable one. workspace is pnpm-workspace.yaml.
 */
export async function lockProblems(beforeText, afterText, workspace, manifestOf) {
  const [before, after] = [beforeText, afterText].map((text) => parseYaml(text).at(-1) ?? {});
  const links = (entry) => Object.entries({ ...entry?.dependencies, ...entry?.optionalDependencies }).map(([dep, value]) => ({ dep, target: /^(\d|link:|workspace:|file:)/.test(String(value)) ? dep : splitKey(String(value)).name }));
  // pnpm also adds dependencies that no manifest names, such as optional peers. Ones the package had before are fine.
  const usual = new Map();
  for (const [key, entry] of Object.entries(before.snapshots ?? {})) {
    const { name } = splitKey(key);
    for (const { dep, target } of links(entry)) usual.set(name, (usual.get(name) ?? new Set()).add(`${dep} > ${target}`));
  }
  const removed = new Set(Object.entries(workspace.overrides ?? {}).filter(([, value]) => value === "-").map(([key]) => overrideTarget(key).name));
  const snapshots = Object.entries(after.snapshots ?? {}).filter(([key, entry]) => canonical(before.snapshots?.[key] ?? null) !== canonical(entry));
  const packages = Object.keys(after.packages ?? {}).filter((key) => !before.packages?.[key]);
  const manifests = new Map();
  const manifest = (id) => {
    if (!manifests.has(id)) manifests.set(id, manifestOf(splitKey(id).name, splitKey(id).version));
    return manifests.get(id);
  };
  const problems = await Promise.all([
    ...packages.map(async (id) => {
      const found = await manifest(id);
      if (!found) return [`${id} could not be compared with the registry`];
      return found.dist?.integrity === after.packages[id].resolution?.integrity ? [] : [`the checksum of ${id} is not the registry's`];
    }),
    ...snapshots.map(async ([key, entry]) => {
      const { name, version } = splitKey(key);
      const id = `${name}@${version}`;
      const found = await manifest(id);
      if (!found) return [`${id} could not be compared with the registry`];
      const extra = Object.entries(workspace.packageExtensions ?? {}).filter(([pattern]) => overrideTarget(pattern).name === name).map(([, value]) => value);
      const declared = Object.assign({}, ...[found, ...extra].flatMap((item) => [item.peerDependenciesMeta, item.peerDependencies, item.dependencies, item.optionalDependencies]));
      const has = links(entry);
      const allowed = ({ dep, target }) => usual.get(name)?.has(`${dep} > ${target}`) || (dep in declared && (target === dep || String(declared[dep]).startsWith(`npm:${target}@`)));
      const bundled = found.bundleDependencies ?? found.bundledDependencies ?? [];
      const needed = Object.keys(found.dependencies ?? {}).filter((dep) => !(dep in (found.optionalDependencies ?? {})) && !(dep in (found.peerDependencies ?? {})) && bundled !== true && !bundled.includes?.(dep) && !removed.has(dep));
      return [
        ...has.filter((link) => !allowed(link)).map(({ dep, target }) => `${id} does not declare ${dep}${target === dep ? "" : ` as ${target}`}`),
        ...needed.filter((dep) => !has.some((link) => link.dep === dep)).map((dep) => `${id} needs ${dep}, which is missing`),
      ];
    }),
  ]);
  return [...new Set(problems.flat())].map((problem) => `pnpm-lock.yaml: ${problem}`);
}

/** The version rules that npm itself uses. npm comes with Node.js, so this needs no dependency. */
const npmSemver = () => createRequire(join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "npm/package.json"))("semver");

/**
 * Release-age exceptions that are not needed: no vulnerable package needs the package, or an older version would do. The
 * rule protects against hijacked releases, so a very new version has to be the only choice. vulnerable maps each package to
 * its vulnerable ranges, and minAge is the rule in minutes.
 */
export async function needlessExemptions(exempt, lockText, vulnerable, { minAge = 1440, now = Date.now(), manifestOf, documentOf }) {
  if (!exempt.length) return [];
  const semver = npmSemver();
  const lock = parseLock(lockText);
  const needed = closure(lock, Object.keys(vulnerable));
  const problems = await Promise.all(
    exempt.map(async (id) => {
      const { name, version } = splitKey(id);
      if (!needed.has(id)) return `exempts ${id} from the release-age rule, but no vulnerable package needs it`;
      let fits = (other) => line(floor(other)) === line(floor(version)) && !vulnerable[name].some((range) => semver.satisfies(other, range));
      if (!vulnerable[name]) {
        const users = [...lock.packages.values()].filter((item) => item.deps.get(name) === version);
        const manifests = await Promise.all(users.map((item) => manifestOf(item.name, item.version)));
        const ranges = manifests.map((item) => ({ ...item?.peerDependencies, ...item?.dependencies, ...item?.optionalDependencies })[name]).filter(Boolean);
        fits = (other) => ranges.length > 0 && ranges.every((range) => semver.satisfies(other, range));
      }
      const document = await documentOf(name);
      if (!document?.time) return `exempts ${id} from the release-age rule, which could not be checked`;
      // Two hours more, because a version may have become old enough since the agent looked.
      const old = Object.keys(document.versions).filter((other) => !semver.prerelease(other) && !document.versions[other].deprecated && now - Date.parse(document.time[other]) > (minAge + 120) * 60_000 && fits(other));
      return old.length ? `exempts ${id} from the release-age rule, although ${semver.rsort(old)[0]} is old enough` : null;
    }),
  );
  return problems.filter(Boolean).map((problem) => `pnpm-workspace.yaml: ${problem}`);
}

async function registry(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`https://registry.npmjs.org/${path}`, { signal: AbortSignal.timeout(60_000) });
      if (response.ok) return await response.json();
      if (response.status === 404) return null;
    } catch {
      // Try again.
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return null;
}

const registryDocument = (name) => registry(name.replace("/", "%2f"));
const registryManifest = (name, version) => registry(`${name.replace("/", "%2f")}/${version}`);

async function check({ repo, sha, targets, patch, out }) {
  const save = (value) => writeFileSync(out, JSON.stringify(value, null, 2));
  if (!existsSync(patch) || !readFileSync(patch, "utf8").trim()) return save({ applied: false });
  // The unchanged commit is audited here too, so an advisory published since the run started is not blamed on the change.
  const before = await audit(repo);
  git(repo, "apply", "--index", patch);
  const guard = JSON.parse(execFileSync(process.execPath, [here("./guard.mjs"), "--repo", repo, "--base", sha, "--targets", targets], { encoding: "utf8" }));
  // Without a verdict from the guard nothing else runs on the changed files.
  if (!guard.ok) return save({ applied: true, guard });
  const workspace = parseYaml(readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8")).at(-1) ?? {};
  const vulnerable = Object.fromEntries(Object.values(before?.advisories ?? {}).filter((a) => targets.includes(a.github_advisory_id)).map((a) => [a.github_advisory_id, { package: a.module_name, range: a.vulnerable_versions, versions: [...new Set((a.findings ?? []).map((f) => f.version))] }]));
  const ranges = {};
  for (const item of Object.values(vulnerable)) (ranges[item.package] ??= []).push(item.range);
  guard.reasons = await needlessExemptions(guard.exempt, readFileSync(join(repo, "pnpm-lock.yaml"), "utf8"), ranges, { minAge: workspace.minimumReleaseAge, manifestOf: registryManifest, documentOf: registryDocument });
  guard.reasons.push(...(await lockProblems(git(repo, "show", `${sha}:pnpm-lock.yaml`), readFileSync(join(repo, "pnpm-lock.yaml"), "utf8"), workspace, registryManifest)));
  guard.ok = guard.reasons.length === 0;
  if (!guard.ok) return save({ applied: true, guard });
  const lint = await new Promise((resolve) => execFile(process.execPath, [here("./lint-overrides.mjs"), "--repo", repo, "--base", sha], { encoding: "utf8" }, (error, stdout) => {
    try {
      resolve(JSON.parse(stdout).problems);
    } catch {
      resolve([`The comment check did not run: ${error?.message.split("\n")[0]}`]);
    }
  }));
  const files = ["pnpm-lock.yaml", "pnpm-workspace.yaml"].map((name) => join(repo, name));
  const texts = files.map((file) => readFileSync(file, "utf8"));
  let lockfile = "";
  try {
    execFileSync("pnpm", ["install", "--lockfile-only", "--ignore-scripts"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    // pnpm also adds release-age exceptions by itself. The change has to list them, so that a reviewer sees them.
    const changed = files.filter((file, i) => readFileSync(file, "utf8") !== texts[i]).map((file) => basename(file));
    if (changed.length) lockfile = `pnpm install changes ${changed.join(" and ")} again`;
  } catch (error) {
    lockfile = `pnpm install failed: ${String(error.stdout ?? error.message).trim().split("\n").slice(-3).join(" ")}`;
  }
  for (const [i, file] of files.entries()) writeFileSync(file, texts[i]);
  const after = await audit(repo);
  save({ applied: true, guard, vulnerable, lint, lockfile, audit: before && after ? auditResult(before, after, parseAdvisories(targets)) : null });
}

/**
 * The outcome of a run: {status: "pr" | "later" | "stuck" | "failed", verdict, reason, until}.
 * A change that is only uncertain still becomes a pull request, with a warning. One that is known to break something,
 * or that does not remove the advisories, does not.
 */
export function decide({ agent, result, check, report }) {
  const failed = (reason) => ({ status: "failed", reason });
  if (agent !== "success" || !result) return failed(`The agent stopped before it finished (${agent}).`);
  if (["later", "stuck"].includes(result.status)) return { status: result.status, reason: clean(result.reason).slice(0, 600), until: Number.isNaN(Date.parse(result.until)) ? "" : new Date(result.until).toISOString() };
  if (!check) return failed("The change could not be checked.");
  if (!check.applied) return failed("The agent changed nothing.");
  if (!check.guard.ok) return failed(`The change is not allowed: ${check.guard.reasons.slice(0, 3).join("; ")}`);
  if (check.lockfile) return failed(check.lockfile);
  if (!check.audit) return failed("pnpm audit gave no report.");
  if (check.audit.remaining.length) return failed(`pnpm audit still reports ${check.audit.remaining.join(", ")}.`);
  if (check.audit.added.length) return failed(`The change adds ${check.audit.added.join(", ")}.`);
  if (!report || report.verdict === "failed") return failed(`The test did not run: ${report?.reasons[0] ?? "it stopped early"}`);
  if (report.verdict === "breaks") return failed(`The change breaks something: ${report.reasons.slice(0, 3).join(" ")}`);
  const risky = report.verdict === "may_break" || result.confidence !== "sure";
  return { status: "pr", verdict: risky ? "may_break" : check.guard.ignored.length ? "ignores" : "works", reason: clean(result.reason).slice(0, 600) };
}

/** Text by the agent, without hidden comments, and without @ mentions, which would notify strangers. */
export function clean(text) {
  return String(text ?? "")
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    // Whatever is left of a comment cannot start one, so the text cannot hold a marker of its own.
    .replace(/<!-+/g, "< !")
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/(^|[^\w/])@(?=\w)/g, "$1@\u200b")))
    .join("")
    .trim();
}

export function cleanTitle(title, branch, advisories) {
  const text = clean(title).split("\n")[0].replace(/^\[[^\]]*\]\s*/, "").replace(/^\s*(fix|chore|feat|deps|build|security)(\([^)]*\))?!?:\s*/i, "").replace(/[–—]/g, "-").trim();
  const subject = text && text.length <= 72 ? text : advisories.length === 1 ? `Fix ${advisories[0]}` : `Fix ${advisories.length} pnpm audit advisories`;
  return { subject, title: isRelease(branch) ? `[${branch}] ${subject}` : subject };
}

const cell = (text) => clean(text).replace(/\|/g, "\\|").replace(/\s+/g, " ");
const code = (text) => cell(`\`${String(text).replace(/`/g, "'").replace(/\s+/g, " ")}\``);

/** Shortens text at the end of a sentence, or of a word. */
export function clip(text, limit) {
  const full = clean(text).replace(/\s+/g, " ");
  if (full.length <= limit) return full;
  const part = full.slice(0, limit);
  const end = Math.max(...[". ", "! ", "? "].map((mark) => part.lastIndexOf(mark)));
  const short = end > limit / 3 ? part.slice(0, end + 1) : `${part.slice(0, part.lastIndexOf(" ")).replace(/[,;:]$/, "")}...`;
  return (short.match(/`/g)?.length ?? 0) % 2 ? `${short}\`` : short;
}

/**
 * The pull request description: what was vulnerable, what changed, whether it is safe, and what to test by hand. A reviewer
 * should get the point in a few seconds, so everything else is in renderDetails, on the page of the run.
 */
export function renderBody({ result, check, report, verdict, targets, runUrl }) {
  const { ignored, exempt = [], moves } = check.guard;
  const details = `[Test details](${runUrl})`;
  const lines = [];
  if (verdict === "may_break") {
    const shown = report.reasons.slice(0, 3).map((reason) => `> - ${clip(reason, 200)}`);
    if (report.reasons.length > 3) shown.push(`> - ${report.reasons.length - 3} more in the test details`);
    lines.push("> [!WARNING]", "> **This may break something. Test it by hand before you merge it.**");
    if (clean(result.risks)) lines.push(">", `> ${clip(result.risks, 600)}`);
    else if (!shown.length) lines.push(">", "> The agent is not sure about this fix, but found no concrete problem.");
    if (shown.length) lines.push(">", ...shown);
    lines.push("");
  }
  if (ignored.length) lines.push("> [!IMPORTANT]", `> This does not fix ${ignored.join(", ")}. It tells \`pnpm audit\` to ignore ${ignored.length === 1 ? "it" : "them"}.`, "");
  // One row for each package and change, however many advisories it has. All of it comes from the audit and the lockfile.
  const rows = new Map();
  for (const id of targets) {
    const { package: name, versions } = check.vulnerable[id];
    const { from, to } = moves.find((move) => move.name === name) ?? { from: versions.join(", "), to: "" };
    const key = `${code(name)} | ${ignored.includes(id) ? `${cell(versions.join(", "))}, not fixed` : `${cell(from)} to ${cell(to) || "removed"}`}`;
    rows.set(key, [...(rows.get(key) ?? []), `[${id}](https://github.com/advisories/${id})`]);
  }
  lines.push("### Purpose", clip(result.purpose, 300), "", "| Package | Change | Advisory |", "|---|---|---|", ...[...rows].map(([key, links]) => `| ${key} | ${links.join("<br>")} |`));
  lines.push("", "### Approach", clip(result.approach, 400));
  if (exempt.length) lines.push("", `Very new versions, so they are exempt from the release-age rule: ${exempt.map(code).join(", ")}.`);
  if (verdict !== "may_break" && moves.length) {
    const users = [...new Set(report.crossings.map((c) => code(c.workspace || c.parent)))];
    const shown = users.length > 5 ? `${users.slice(0, 5).join(", ")} and ${users.length - 5} more` : users.join(", ");
    const why = users.length ? `The agent ran these packages with the old and the new version, and the results were the same: ${shown}.` : "No package gets a new major version of a dependency.";
    lines.push("", `**Tested:** ${why} ${details}`);
  } else lines.push("", details);
  lines.push("", `Opened by an automated [dependency agent](${runUrl.split("/actions/")[0]}).`, "");
  lines.push(marker({ advisories: targets, verdict, packages: [...new Set(targets.map((id) => check.vulnerable[id].package))] }), "");
  return lines.join("\n");
}

/** Everything a reviewer may want to look up, for the page of the run. */
export function renderDetails({ result, check, report }) {
  const { changes, moves } = check.guard;
  const lines = ["## Test details", "", `Result: **${report.verdict}**`, ...report.reasons.map((reason) => `- ${cell(reason)}`), ""];
  if (report.crossings.length) {
    lines.push("### Packages that get a version they were not written for", "", "| Used by | Dependency | Before | After | Tested |", "|---|---|---|---|---|");
    for (const c of report.crossings) lines.push(`| ${cell(c.workspace ? `\`${c.workspace}\`` : `${c.parent} ${c.parentVersion}`)} | ${cell(c.dep)} | ${cell(c.from)} | ${cell(c.to)} | ${c.covered ? "yes" : "no"} |`);
    lines.push("");
  }
  if (report.checks.length) {
    const text = { same: "same result", differs: "different result", invalid: "does not run without the change either", breaks: "fails" };
    lines.push("### Checks, run with the old and the new versions", "");
    for (const [i, c] of report.checks.entries()) lines.push(`**${cell(c.name)}** (${cell(c.package)}): ${text[c.result]}`, "", "```js", clean(result.checks[i]?.code).replace(/```/g, "~~~").slice(0, 1500), "```", "", `Result: ${code(c.after)}`, "");
  }
  lines.push("### Changes", "", ...changes.map((change) => `- ${code(change)}`), "");
  if (moves.length) lines.push("| Package in the lockfile | Before | After |", "|---|---|---|", ...moves.map((m) => `| ${code(m.name)} | ${cell(m.from) || "new"} | ${cell(m.to) || "removed"} |`), "");
  if (check.lint?.length) lines.push("### Open points about the comments in `pnpm-workspace.yaml`", "", ...check.lint.map((problem) => `- ${cell(problem)}`), "");
  return lines.join("\n");
}

function writeDecision(opts) {
  const { branch, kind, pr, out } = opts;
  const targets = parseAdvisories(opts.targets);
  const input = { agent: opts.agent, result: readJson(opts.result), check: readJson(opts.check), report: readJson(opts.report) };
  const decision = decide(input);
  const outcome = { ...decision, key: opts.key, advisories: targets, pr: Number(pr) || null };
  mkdirSync(out, { recursive: true });
  if (decision.status === "pr") {
    const { subject, title } = cleanTitle(input.result.title, branch, targets);
    writeFileSync(join(out, "body.md"), renderBody({ ...input, verdict: decision.verdict, targets, runUrl: opts["run-url"] }));
    writeFileSync(join(out, "details.md"), renderDetails(input));
    writeFileSync(join(out, "commit.txt"), `${subject}\n\nHandles the pnpm audit advisories ${targets.join(", ")}.\n`);
    output("title", title);
    output("head", opts["pr-head"] || `${config.branchPrefix}${branch}/${new Date().toISOString().replace(/\D/g, "").slice(0, 12)}`);
  }
  output("push", String(decision.status === "pr"));
  output("forward_port", String(isRelease(branch)));
  writeFileSync(join(out, "outcome.json"), JSON.stringify(outcome, null, 2));
  console.log(JSON.stringify({ kind, ...outcome }, null, 2));
}

/**
 * Upstream copies a pull request merged into a release branch to every newer branch, unless the boxes in a comment are
 * cleared. Each branch gets its own fix from its own lockfile, so the boxes are cleared.
 */
export const uncheck = (body) => String(body).replace(/^(\s*[-*]\s+)\[[xX]\](\s+`[^`]+`)/gm, "$1[ ]$2");

/**
 * Adds the labels one after the other. On release branches every new label cancels upstream's running CI, and only the
 * last one in the list starts it, so that one is added when the runs for the others are over.
 */
async function label({ pr, sha }) {
  const add = (name) => gh(["api", "-X", "POST", `repos/${upstream}/issues/${Number(pr)}/labels`, "--input", "-"], { input: JSON.stringify({ labels: [name] }) });
  const wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  for (const name of config.labels.slice(0, -1)) add(name);
  for (let attempt = 0; attempt < 20; attempt++) {
    await wait(15);
    const busy = ghList(`repos/${upstream}/actions/runs?head_sha=${sha}&per_page=100`, ".workflow_runs[] | {path, status}").some((run) => run.path.startsWith(config.ciWorkflow) && run.status !== "completed");
    if (!busy) break;
  }
  add(config.labels.at(-1));
  console.log(`Labelled #${pr}.`);
}

async function forwardPort({ pr, attempts = "30" }) {
  const jq = '.[] | select(.user.login == "github-actions[bot]" and ((.body // "") | contains("<!-- thunderid-forward-port-targets -->"))) | {id, body}';
  for (let attempt = 1; attempt <= Number(attempts); attempt++) {
    const [comment] = ghList(`repos/${upstream}/issues/${Number(pr)}/comments?per_page=100`, jq);
    if (comment) {
      const body = uncheck(comment.body);
      if (body !== comment.body) gh(["api", "-X", "PATCH", `repos/${upstream}/issues/comments/${comment.id}`, "--input", "-"], { input: JSON.stringify({ body }) });
      return console.log(`The forward-port boxes of #${pr} are clear.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error(`#${pr} has no forward-port comment yet, so its boxes are not cleared`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...rest] = process.argv.slice(2);
  const commands = { prepare, prompt, check, decide: writeDecision, label, "forward-port": forwardPort };
  if (!commands[command]) throw new Error(`Usage: fix.mjs ${Object.keys(commands).join("|")} [--name value ...]`);
  await commands[command](options(rest));
}
