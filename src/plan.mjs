// Decides what to do next from what upstream reports. Pure functions: no network, no clock.
import { branchOrder, config as defaults, fixKey, plain } from "./util.mjs";

const MINUTE = 60 * 1000;
const age = (now, iso) => (now - Date.parse(iso)) / MINUTE;

/**
 * CI on a pull request, from its check runs: [{name, status, conclusion, started, completed, url}]. Only the newest run of
 * each check counts, because adding a label starts the checks again and cancels the first round. A failure counts once
 * nothing has changed for a while: a cancelled round leaves failures behind until the next round reaches those checks.
 */
export function ciState(checks, { now, required = defaults.requiredChecks, settle = defaults.ciSettleMinutes }) {
  const latest = new Map();
  for (const check of checks) {
    const known = latest.get(check.name);
    if (!known || String(check.started ?? "") >= String(known.started ?? "")) latest.set(check.name, check);
  }
  const all = [...latest.values()];
  const bad = all.filter((c) => c.status === "completed" && ["failure", "timed_out", "startup_failure"].includes(c.conclusion));
  const failed = bad.map((c) => c.name);
  const url = bad[0]?.url ?? "";
  const missing = required.filter((name) => !all.some((c) => c.name.includes(name) && c.conclusion === "success"));
  if (all.some((c) => c.status !== "completed")) return { state: "pending", failed, missing, url };
  if (failed.length && all.some((c) => age(now, c.completed) < settle)) return { state: "pending", failed, missing, url };
  if (failed.length) return { state: "failed", failed, missing, url };
  return { state: missing.length ? "pending" : "passed", failed, missing, url };
}

/** Whether earlier stopped runs hold back another one: the status to report, or null to go ahead. */
function held(saved, key, now, config) {
  if (saved.crashes?.key !== key) return null;
  const { count, at, reason, url } = saved.crashes;
  if (count >= config.maxCrashes) return { status: "stuck", key, reason: `${count} runs gave no usable fix. The last one: ${reason}`, url };
  return age(now, at) < config.crashRetryMinutes ? { status: "waiting", key, reason: "a retry after a failed run" } : null;
}

/**
 * What each branch needs now:
 *   clear    nothing is reported
 *   waiting  something else has to finish first; reason says what
 *   fix      start a run that fixes everything the branch reports
 *   repair   start a run that fixes a CI failure of the agent's own pull request
 *   ready    the agent's pull request fixes everything and CI passed
 *   stuck    a person has to act; reason says why
 *   later    a fixed version exists but is too new to use, or none is published; reason says which
 *   external somebody else's open pull request already fixes everything
 *   unknown  the audit could not run
 */
export function branchStatus({ branch, open, pr, saved = {}, external = {}, now, config = defaults }) {
  if (!open) {
    const long = saved.unknownSince && age(now, saved.unknownSince) >= config.digestAfterMinutes;
    return long ? { status: "stuck", key: "audit", reason: "pnpm audit has not worked on this branch for a day." } : { status: "unknown" };
  }
  if (!open.length) return { status: "clear" };
  const key = fixKey(open);
  const ids = open.map((a) => a.id);
  const since = (id) => age(now, saved.seen?.[id] ?? new Date(now).toISOString());
  const theirs = ids.filter((id) => external[id]);
  const recent = theirs.length > 0 && Math.min(...theirs.map((id) => Math.min(since(id), age(now, external[id].created)))) < config.externalWaitMinutes;
  if (!pr && theirs.length === ids.length) {
    if (recent) return { status: "external", key };
    return { status: "stuck", key: `${key}-external`, reason: "Somebody else's pull request fixes this, but it is still open.", url: external[ids[0]].url };
  }
  // What an earlier run said about exactly these advisories and fixed versions.
  const told = () => {
    if (saved.stuck?.key === key) return { status: "stuck", key, reason: saved.stuck.reason, url: saved.stuck.url };
    if (saved.later?.key === key && now < Date.parse(saved.later.until)) return { status: "later", key, reason: saved.later.reason };
    return held(saved, key, now, config);
  };

  if (pr && ids.every((id) => pr.advisories.includes(id))) {
    const name = `#${pr.number}`;
    if (pr.conflict) {
      if (pr.locked) return { status: "stuck", key: `${key}-conflict`, reason: `${name} has a merge conflict. The agent does not change it, because ${pr.locked}.`, url: pr.url };
      return told() ?? { status: "fix", key, pr };
    }
    if (pr.ci.state === "passed") return { status: "ready", key, pr };
    if (pr.ci.state === "pending") {
      if (age(now, pr.pushed) < config.ciTimeoutMinutes) return { status: "waiting", key, reason: `CI on ${name}` };
      return { status: "stuck", key: `${key}-ci`, reason: `CI on ${name} has not finished. Missing: ${pr.ci.missing.join(", ") || "a running check"}.`, url: pr.url };
    }
    const what = `CI failed on ${name}: ${pr.ci.failed.join(", ")}`;
    if (pr.locked) return { status: "stuck", key: `${key}-ci`, reason: `${what}. The agent does not change it, because ${pr.locked}.`, url: pr.ci.url || pr.url };
    const tried = saved.repairs?.[pr.number];
    if (tried) return { status: "stuck", key: `${key}-ci`, reason: `${what}, also after a second try.${tried === true ? "" : ` ${tried}`}`, url: pr.ci.url || pr.url };
    return held(saved, key, now, config) ?? { status: "repair", key, pr };
  }

  if (pr?.locked) return { status: "stuck", key, reason: `#${pr.number} needs more fixes, but the agent does not change it, because ${pr.locked}.`, url: pr.url };
  const hold = told();
  if (hold) return hold;
  // Nothing about the advisories changed since the agent's pull request, so a person closed it on purpose.
  if (!pr && saved.pr?.key === key) return { status: "stuck", key: `${key}-closed`, reason: `#${saved.pr.number} is no longer open, but the branch still has these advisories. The agent starts again when a new version or advisory appears.` };
  if (recent) return { status: "waiting", key, reason: "somebody else's pull request" };
  // Advisories for one package tend to arrive within the same hours, so a short wait puts them into one fix.
  const ages = ids.filter((id) => !pr?.advisories.includes(id)).map(since);
  if (Math.min(...ages) < config.waitMinutes && Math.max(...ages) < config.maxWaitMinutes) return { status: "waiting", key, reason: "more advisories that may follow" };
  return { status: "fix", key, pr };
}

/**
 * The next step for all branches: at most one run to start, and the message to send, if any. One run at a time, because
 * parallel agents share the model's rate limit. A release branch waits while main works on the same advisory, so it can
 * reuse main's decision. The message waits until every branch is done, so there is one message and not one per branch.
 */
export function plan({ now, audits, prs, state, external = {}, running = false, runsToday = 0, config = defaults }) {
  const statuses = {};
  for (const branch of branchOrder(Object.keys(audits))) {
    const status = branchStatus({ branch, open: audits[branch], pr: prs[branch], saved: state.branches?.[branch], external: external[branch] ?? {}, now, config });
    const shared = branch !== "main" && status.status === "fix" && ["fix", "repair", "waiting"].includes(statuses.main?.status) && audits[branch].some((a) => audits.main.some((m) => m.id === a.id));
    statuses[branch] = shared ? { ...status, status: "waiting", reason: "the same fix on main" } : status;
  }
  const due = Object.keys(statuses).filter((branch) => ["fix", "repair"].includes(statuses[branch].status));
  const limited = due.length > 0 && runsToday >= config.dailyRuns;
  const first = due[0];
  const start = first && !running && !limited ? { branch: first, kind: statuses[first].status, key: statuses[first].key, pr: statuses[first].pr, mainPr: mainPr(first, audits, state) } : null;

  const news = [];
  for (const [branch, status] of Object.entries(statuses)) {
    const saved = state.branches?.[branch] ?? {};
    const mark = { ready: () => `ready-${status.pr.sha}`, stuck: () => `stuck-${status.key}`, later: () => `later-${status.key}` }[status.status]?.();
    if (mark && saved.told !== mark) news.push({ branch, mark, since: saved.news?.mark === mark ? saved.news.since : new Date(now).toISOString(), ...status });
  }
  const busy = running || Object.values(statuses).some((s) => ["fix", "repair", "waiting"].includes(s.status));
  const overdue = news.some((item) => age(now, item.since) >= config.digestAfterMinutes);
  return { statuses, start, limited, news, send: news.length > 0 && (!busy || overdue) };
}

/** Main's pull request for an advisory this branch shares, so its fix can be reused. */
function mainPr(branch, audits, state) {
  if (branch === "main") return "";
  return audits[branch].map((a) => state.decisions?.[a.id]).filter(Boolean).sort((a, b) => b - a)[0] ?? "";
}

/**
 * Records a finished run. outcome is what it saved, or null when it stopped before it could:
 * {status: "pr" | "later" | "stuck" | "failed", pr, sha, advisories, reason, until}.
 */
export function applyRun(state, { branch, key, kind, url, outcome, now, config = defaults }) {
  const saved = { ...state.branches?.[branch] };
  const status = outcome?.status ?? "failed";
  const reason = outcome?.reason || "The run stopped before it finished.";
  const repaired = kind === "repair" && outcome?.pr;
  if (repaired) saved.repairs = { ...saved.repairs, [outcome.pr]: outcome.reason || true };
  if (status === "failed" && !repaired) {
    const count = saved.crashes?.key === key ? saved.crashes.count + 1 : 1;
    saved.crashes = { key, count, at: new Date(now).toISOString(), reason, url };
  } else if (status !== "failed") {
    delete saved.crashes;
    delete saved.stuck;
    delete saved.later;
  }
  if (status === "stuck") saved.stuck = { key, reason, url };
  if (status === "later") {
    // The time comes from the model, so it cannot start runs again and again, or put the retry off for years.
    const until = Math.min(Math.max(Date.parse(outcome.until) || now + 24 * 60 * MINUTE, now + 4 * 60 * MINUTE), now + 14 * 24 * 60 * MINUTE);
    saved.later = { key, reason, until: new Date(until).toISOString() };
  }
  // Also after a run that pushed and then failed, so the agent does not take its own push for somebody else's.
  if (outcome?.pr && outcome.sha) saved.pr = { ...saved.pr, number: outcome.pr, sha: outcome.sha, ...(status === "pr" ? { key } : {}) };
  const decisions = { ...state.decisions };
  if (status === "pr" && branch === "main") for (const id of outcome.advisories ?? []) decisions[id] = outcome.pr;
  return { ...state, decisions, branches: { ...state.branches, [branch]: saved } };
}

/** The state after a plan: first-seen times, what was told, and nothing about advisories that are gone. */
export function nextState(state, { now, audits, result, sent }) {
  // The month gives a commit now and then, because GitHub stops schedules in repositories without activity.
  const next = { version: 1, month: new Date(now).toISOString().slice(0, 7), runs: state.runs ?? [], decisions: { ...state.decisions }, branches: {} };
  const stamp = new Date(now).toISOString();
  for (const [branch, open] of Object.entries(audits)) {
    const saved = { ...state.branches?.[branch] };
    if (open) {
      delete saved.unknownSince;
      saved.seen = Object.fromEntries(open.map((a) => [a.id, saved.seen?.[a.id] ?? stamp]));
    } else saved.unknownSince ??= stamp;
    const item = result.news.find((n) => n.branch === branch);
    delete saved.news;
    if (item && sent) saved.told = item.mark;
    else if (item) saved.news = { mark: item.mark, since: item.since };
    if (open && !open.length) for (const name of ["stuck", "crashes", "later", "repairs", "told", "pr"]) delete saved[name];
    next.branches[branch] = saved;
  }
  if (Object.values(audits).every(Boolean)) {
    const current = new Set(Object.values(audits).flatMap((open) => open.map((a) => a.id)));
    for (const id of Object.keys(next.decisions)) if (!current.has(id)) delete next.decisions[id];
  }
  return next;
}

/** The Chat message: pull requests to merge, ones to test first, and what needs a person. */
export function digest(news, { mention = defaults.chatMention } = {}) {
  const group = (title, items, text) => (items.length ? [`*${title}*`, ...items.map((item) => `• ${item.branch}: ${text(item)}`), ""] : []);
  const pull = (n) => `${n.pr.url}${n.pr.packages?.length ? ` (${plain(n.pr.packages.join(", "))})` : ""}`;
  const ready = news.filter((n) => n.status === "ready");
  const risky = ready.filter((n) => n.pr.verdict === "may_break");
  const ignoring = ready.filter((n) => n.pr.verdict === "ignores");
  const lines = [
    ...group("Ready to merge. All tests passed.", ready.filter((n) => !risky.includes(n) && !ignoring.includes(n)), pull),
    ...group("May break something. Test by hand before you merge.", risky, pull),
    ...group("Ignores an advisory, because no fix works. Merge if you agree with the reasons.", ignoring, pull),
    ...group("Needs you. The agent has no working fix.", news.filter((n) => n.status === "stuck"), (n) => `${plain(n.reason)}${n.url ? ` ${n.url}` : ""}`),
    ...group("Nothing to do yet.", news.filter((n) => n.status === "later"), (n) => plain(n.reason)),
  ];
  return `${ready.length && mention ? `${mention} ` : ""}Dependency security fixes\n\n${lines.join("\n").trim()}`;
}
