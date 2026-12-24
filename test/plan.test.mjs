import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRun, branchStatus, ciState as readChecks, digest, nextState, plan } from "../src/plan.mjs";
import { config, fixKey } from "../src/util.mjs";

const now = Date.parse("2026-01-10T12:00:00Z");
const ago = (hours) => new Date(now - hours * 3_600_000).toISOString();
const adv = (n, patched = ">=2.0.0") => ({ id: `GHSA-aaaa-aaaa-aaa${n}`, package: `pkg${n}`, patched });
const pull = (over = {}) => ({ number: 7, url: "https://example.test/7", sha: "abc", pushed: ago(1), conflict: false, advisories: [adv(1).id], packages: ["pkg1"], verdict: "works", ci: { state: "passed", failed: [], missing: [], url: "" }, locked: "", ...over });
const ci = (state, over = {}) => ({ state, failed: [], missing: [], url: "", ...over });
const status = (over) => branchStatus({ branch: "main", open: [adv(1)], pr: null, saved: {}, now, ...over });
const key = fixKey([adv(1)]);

test("CI passes only when the required checks succeeded, and only the newest run of a check counts", () => {
  const ciState = (checks) => readChecks(checks, { now });
  const ok = config.requiredChecks.map((name) => ({ name: `x ${name}`, status: "completed", conclusion: "success", started: "2", completed: ago(1) }));
  assert.equal(ciState(ok).state, "passed");
  assert.equal(ciState(ok.slice(1)).state, "pending");
  assert.equal(ciState([]).state, "pending");
  assert.equal(ciState([...ok, { name: "lint", status: "in_progress", started: "2" }]).state, "pending");
  const old = { name: ok[0].name, status: "completed", conclusion: "failure", started: "1", completed: ago(1), url: "u" };
  assert.equal(ciState([...ok, old]).state, "passed");
  const bad = ciState([...ok, { ...old, started: "3" }]);
  assert.deepEqual([bad.state, bad.failed, bad.url], ["failed", [ok[0].name], "u"]);
  // The first round was cancelled a moment ago, and the second one has not reached this check yet.
  assert.equal(ciState([...ok.slice(1), { ...old, completed: ago(0.1) }]).state, "pending");
});

test("a fix starts as soon as an advisory appears", () => {
  assert.equal(status({ open: [] }).status, "clear");
  assert.equal(status({ open: null }).status, "unknown");
  assert.equal(status({}).status, "fix");
  const first = plan({ now, audits: { main: [adv(1)] }, prs: {}, state: { branches: {}, decisions: {} } });
  assert.equal(first.start.branch, "main", "also on the very first look");
});

test("an audit that never works is reported after a day", () => {
  assert.equal(status({ open: null, saved: { unknownSince: ago(2) } }).status, "unknown");
  assert.equal(status({ open: null, saved: { unknownSince: ago(25) } }).status, "stuck");
});

test("the agent's pull request goes through CI, one repair, and then to a person", () => {
  assert.equal(status({ pr: pull() }).status, "ready");
  assert.equal(status({ pr: pull({ ci: ci("pending") }) }).status, "waiting");
  assert.match(status({ pr: pull({ ci: ci("pending", { missing: ["Build"] }), pushed: ago(13) }) }).reason, /Missing: Build/);
  const failed = pull({ ci: ci("failed", { failed: ["Docs"], url: "log" }) });
  assert.equal(status({ pr: failed }).status, "repair");
  const second = status({ pr: failed, saved: { repairs: { 7: "The docs build needs 1.x." } } });
  assert.deepEqual([second.status, second.url], ["stuck", "log"]);
  assert.match(second.reason, /Docs.*second try.*needs 1\.x/);
  assert.equal(status({ pr: pull({ ci: ci("failed"), locked: "it has commits by somebody else" }) }).status, "stuck");
});

test("a merge conflict starts a new fix, and an advisory the pull request lacks extends it", () => {
  const again = status({ pr: pull({ conflict: true }) });
  assert.deepEqual([again.status, again.pr.number], ["fix", 7]);
  assert.equal(status({ pr: pull({ conflict: true, locked: "x" }) }).status, "stuck");
  const more = status({ pr: pull(), open: [adv(1), adv(2)] });
  assert.deepEqual([more.status, more.pr.number], ["fix", 7]);
});

test("failed runs are retried with a pause and end after three", () => {
  const crashed = (count, hours) => status({ saved: { crashes: { key, count, at: ago(hours), reason: "r", url: "u" } } });
  assert.deepEqual([0.1, 0.5].map((hours) => crashed(1, hours).status), ["waiting", "fix"]);
  assert.deepEqual([0.5, 3].map((hours) => crashed(2, hours).status), ["waiting", "fix"]);
  assert.equal(crashed(3, 50).status, "stuck");
  // A new fixed version changes the key, so the agent tries again.
  assert.equal(status({ open: [adv(1, ">=3.0.0")], saved: { crashes: { key, count: 3, at: ago(50) } } }).status, "fix");
});

test("an advisory without a usable version is retried when it becomes usable", () => {
  const saved = (until) => ({ later: { key, reason: "too new", until } });
  assert.equal(status({ saved: saved(ago(-3)) }).status, "later");
  assert.equal(status({ saved: saved(ago(1)) }).status, "fix");
});

test("somebody else's fix counts when it passed CI, and gets an hour to do so", () => {
  const theirs = (ci, hours) => ({ external: { url: "their-pr", created: ago(hours), ci } });
  assert.deepEqual([status(theirs("passed", 40)).status, status(theirs("passed", 40)).url], ["external", "their-pr"]);
  assert.equal(status({ ...theirs("passed", 1), saved: { stuck: { key, reason: "r" } } }).status, "external");
  assert.equal(status(theirs("pending", 0.5)).status, "waiting");
  assert.equal(status(theirs("pending", 2)).status, "fix");
  const result = plan({ now, audits: { main: [adv(1)] }, prs: {}, state: { branches: {}, decisions: {} }, external: { main: theirs("passed", 1).external } });
  assert.match(digest(result.news), /Merge theirs\.\*\n• main: their-pr/);
});

test("one run at a time: main first, and release branches wait for main's decision", () => {
  const audits = { "1.0.x": [adv(1)], "1.2.x": [adv(1)], main: [adv(1)] };
  const branches = Object.fromEntries(Object.keys(audits).map((name) => [name, {}]));
  const state = { branches, decisions: {} };
  const first = plan({ now, audits, prs: {}, state });
  assert.deepEqual([first.start.branch, first.statuses["1.2.x"].status, first.send], ["main", "waiting", false]);
  assert.equal(plan({ now, audits, prs: {}, state, running: true }).start, null);
  const limited = plan({ now, audits: { main: [adv(1)] }, prs: {}, state, runsToday: config.dailyRuns });
  assert.deepEqual([limited.start, limited.send], [null, true], "a person learns that the limit holds a fix back");
  assert.match(limited.statuses.main.reason, /limit of/);

  const next = plan({ now, audits, prs: { main: pull() }, state: { branches, decisions: { [adv(1).id]: 7 } } });
  assert.deepEqual([next.start.branch, next.start.mainPr], ["1.2.x", 7]);
  assert.equal(next.send, true, "main blocks most people, so its message does not wait for the other branches");
  const inCi = plan({ now, audits, prs: { main: pull({ ci: ci("pending") }) }, state: { branches, decisions: { [adv(1).id]: 7 } } });
  assert.deepEqual([inCi.start.branch, inCi.start.mainPr], ["1.2.x", 7], "release branches do not wait for main's CI");
  const crashed = { ...branches, main: { crashes: { key, count: 1, at: ago(0.1), reason: "r" } } };
  assert.equal(plan({ now, audits, prs: {}, state: { branches: crashed, decisions: {} } }).start.branch, "1.2.x", "nothing is held back while main waits for a retry");
  const releases = plan({ now, audits, prs: { main: pull({ ci: ci("pending") }), "1.2.x": pull({ sha: "b" }) }, state: { ...state, branches: { ...branches, main: { announced: `7 ${adv(1).id}` } } } });
  assert.equal(releases.send, false, "the release branches share one message");

  const done = plan({ now, audits, prs: { main: pull(), "1.2.x": pull({ sha: "b" }), "1.0.x": pull({ sha: "c" }) }, state });
  assert.deepEqual([done.start, done.news.length, done.send], [null, 3, true]);
});

test("nothing is said twice, and news does not wait for long", () => {
  const audits = { "1.1.x": [adv(1)], "1.2.x": [adv(2)] };
  const prs = { "1.1.x": pull(), "1.2.x": pull({ advisories: [adv(2).id], ci: ci("pending") }) };
  let state = { branches: { "1.1.x": {}, "1.2.x": { announced: `7 ${adv(2).id}` } }, decisions: {} };
  let result = plan({ now, audits, prs, state });
  assert.equal(result.send, false);
  state = nextState(state, { now, audits, result, sent: false });
  result = plan({ now: now + 3 * 3_600_000, audits, prs: { ...prs, "1.2.x": pull({ ...prs["1.2.x"], pushed: ago(-2) }) }, state });
  assert.equal(result.send, true);
  state = nextState(state, { now, audits, result, sent: true });
  assert.deepEqual(plan({ now, audits, prs, state }).news, []);
  assert.equal(plan({ now, audits, prs: { ...prs, "1.1.x": pull({ sha: "new" }) }, state }).news.length, 1);
});

test("finished runs change the state", () => {
  const run = { branch: "main", key, kind: "fix", url: "u", now };
  let state = applyRun({ branches: {}, decisions: {} }, { ...run, outcome: null });
  state = applyRun(state, { ...run, outcome: { status: "failed", reason: "x" } });
  assert.deepEqual([state.branches.main.crashes.count, state.branches.main.crashes.reason], [2, "x"]);
  state = applyRun(state, { ...run, outcome: { status: "pr", pr: 9, advisories: [adv(1).id] } });
  assert.deepEqual([state.branches.main.crashes, state.decisions], [undefined, { [adv(1).id]: 9 }]);
  state = applyRun(state, { ...run, outcome: { status: "stuck", reason: "exploitable" } });
  assert.equal(status({ saved: state.branches.main }).reason, "exploitable");
  state = applyRun(state, { ...run, kind: "repair", outcome: { status: "failed", pr: 9, reason: "why" } });
  assert.deepEqual(state.branches.main.repairs, { 9: "why" });
  const cleared = nextState(state, { now, audits: { main: [] }, result: { news: [] }, sent: false });
  assert.deepEqual([cleared.branches.main, cleared.decisions], [{}, {}]);
});

test("every pull request is announced once, as soon as it is open", () => {
  const open = [adv(1)];
  const waiting = (over = {}) => pull({ ci: ci("pending"), pushed: ago(0.1), ...over });
  const look = (audits, prs, state) => {
    const result = plan({ now, audits, prs, state, running: true });
    return { result, state: nextState(state, { now, audits, result, sent: result.send }) };
  };
  const audits = { main: open, "1.2.x": open };
  const first = look(audits, { main: waiting() }, { branches: {} });
  assert.deepEqual([first.result.send, first.result.news.map((n) => [n.branch, n.status])], [true, [["main", "opened"]]]);
  assert.match(digest(first.result.news, { mention: "@all" }), /^Dependency security fixes[\s\S]*do not merge it yet[\s\S]*main: https:\/\/example\.test\/7 \(pkg1\)$/, "nobody is mentioned yet");
  assert.equal(look(audits, { main: waiting() }, first.state).result.news.length, 0);

  // A release branch is announced at once too, although main is still busy.
  const second = look(audits, { main: waiting(), "1.2.x": waiting({ number: 8 }) }, first.state);
  assert.deepEqual([second.result.send, second.result.news.map((n) => n.branch)], [true, ["1.2.x"]]);

  // A repair pushes to the same pull request. Another advisory changes what it handles.
  assert.equal(look(audits, { main: waiting({ sha: "new" }), "1.2.x": waiting({ number: 8 }) }, second.state).result.news.length, 0);
  const more = { main: [adv(1), adv(2)], "1.2.x": open };
  const extended = waiting({ advisories: [adv(2).id, adv(1).id] });
  assert.deepEqual(look(more, { main: extended, "1.2.x": waiting({ number: 8 }) }, second.state).result.news.map((n) => n.branch), ["main"]);

  // Ready is said once more, and when CI runs again afterwards nothing is repeated.
  const ready = look(audits, { main: pull(), "1.2.x": waiting({ number: 8 }) }, second.state);
  assert.deepEqual([ready.result.send, ready.result.news.map((n) => n.status)], [true, ["ready"]]);
  assert.equal(look(audits, { main: waiting(), "1.2.x": waiting({ number: 8 }) }, ready.state).result.news.length, 0);

  // An announcement that could not be sent is tried again.
  const failed = nextState({ branches: {} }, { now, audits, result: first.result, sent: false });
  assert.equal(look(audits, { main: waiting() }, failed).result.send, true);
});

test("the message groups pull requests by what a person has to do", () => {
  const item = (branch, verdict) => ({ branch, status: "ready", pr: pull({ verdict }) });
  const text = digest([item("main", "works"), item("1.2.x", "may_break"), item("1.1.x", "ignores"), { branch: "1.0.x", status: "stuck", reason: "why", url: "u" }], { mention: "@all" });
  assert.match(text, /^@all [\s\S]*Ready to merge[\s\S]*main[\s\S]*May break[\s\S]*1\.2\.x[\s\S]*Ignores[\s\S]*1\.1\.x[\s\S]*Needs you[\s\S]*1\.0\.x: why u$/);
  assert.doesNotMatch(digest([{ branch: "main", status: "stuck", reason: "why" }], { mention: "@all" }), /@all/);
});

test("a conflicted pull request does not start the same run again and again", () => {
  const pr = pull({ conflict: true });
  assert.equal(status({ pr, saved: { stuck: { key, reason: "why" } } }).status, "stuck");
  assert.equal(status({ pr, saved: { later: { key, reason: "too new", until: ago(-3) } } }).status, "later");
  assert.equal(status({ pr, saved: { crashes: { key, count: 1, at: ago(0.1), reason: "r" } } }).status, "waiting");
});

test("a repair that saved nothing pauses and ends like any other failed run", () => {
  const failed = pull({ ci: ci("failed", { failed: ["Docs"] }) });
  let state = { branches: {}, decisions: {} };
  for (const expected of ["waiting", "waiting", "stuck"]) {
    state = applyRun(state, { branch: "main", key, kind: "repair", url: "u", now, outcome: null });
    assert.equal(status({ pr: failed, saved: state.branches.main }).status, expected);
  }
});

test("a pull request that a person closed stays closed until something changes", () => {
  const state = applyRun({ branches: {}, decisions: {} }, { branch: "main", key, kind: "fix", url: "u", now, outcome: { status: "pr", pr: 9, sha: "abc", advisories: [adv(1).id] } });
  const saved = state.branches.main;
  assert.deepEqual(saved.pr, { number: 9, sha: "abc", key });
  assert.match(status({ saved }).reason, /#9 is no longer open/);
  assert.equal(status({ saved, open: [adv(1, ">=3.0.0")] }).status, "fix");
});

test("the retry time from the model stays within limits", () => {
  const late = { branch: "main", key, kind: "fix", now, outcome: { status: "later", reason: "r", until: "2001-01-01" } };
  const until = (value) => Date.parse(applyRun({ branches: {} }, { branch: "main", key, kind: "fix", now, outcome: { status: "later", reason: "r", until: value } }).branches.main.later.until);
  const hours = (value) => (until(value) - now) / 3_600_000;
  const twice = applyRun(applyRun({ branches: {} }, late), late).branches.main.later;
  assert.equal((Date.parse(twice.until) - now) / 3_600_000, 2, "the shortest wait doubles");
  assert.deepEqual([hours("2001-01-01"), hours("2099-01-01"), hours("nonsense"), hours(ago(-10))], [1, 336, 24, 10]);
});

test("text by the model cannot mention people or add links in the message", () => {
  const text = digest([{ branch: "main", status: "stuck", reason: "<users/all> see <HTTPS://evil.example/x|github.com> www.evil.example now", url: "https://example.test/run" }], {});
  assert.equal(text.split("\n").at(-1), "• main: users/all see www.\u200bevil.\u200bexample now https://example.test/run");
});

test("the agent recognises its own push after a run that failed later", () => {
  const run = { branch: "main", key, kind: "fix", url: "u", now };
  let state = applyRun({ branches: {}, decisions: {} }, { ...run, outcome: { status: "pr", pr: 9, sha: "a", advisories: [] } });
  state = applyRun(state, { ...run, key: "other", outcome: { status: "failed", pr: 9, sha: "b", reason: "r" } });
  assert.deepEqual(state.branches.main.pr, { number: 9, sha: "b", key });
});
