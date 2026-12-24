import assert from "node:assert/strict";
import { test } from "node:test";
import { allows, judge, uses } from "../src/compat.mjs";
import { auditResult, clean, cleanTitle, clip, decide, lockProblems, needlessExemptions, renderBody, renderDetails, situation, uncheck, withoutLockfile } from "../src/fix.mjs";
import { readFileSync } from "node:fs";
import { lockReason, marker, ownPullRequest, readMarker } from "../src/github.mjs";
import { classify } from "../src/guard.mjs";
import { lintWorkspace } from "../src/lint-overrides.mjs";
import { crossings, parseLock, usedBy } from "../src/lock.mjs";
import { config, unpatched } from "../src/util.mjs";

const A = "GHSA-aaaa-aaaa-aaaa";
const B = "GHSA-bbbb-bbbb-bbbb";
const lock = (dep, extra = "") => `---
lockfileVersion: '9.0'
importers:
  pnpm: {}
---
lockfileVersion: '9.0'
importers:
  docs:
    dependencies:
      user:
        specifier: ^1.0.0
        version: 1.0.0(peer@1.0.0)
packages:
  dep@${dep}:
    resolution: {integrity: sha512-x}
  user@1.0.0:
    resolution: {integrity: sha512-y}
${extra}snapshots:
  dep@${dep}: {}
  user@1.0.0(peer@1.0.0):
    dependencies:
      dep: ${dep}
`;

test("the lockfile reader uses the project's document and finds risky moves", () => {
  const [before, after] = [parseLock(lock("1.2.0")), parseLock(lock("2.0.0"))];
  assert.deepEqual(crossings(before, after), [{ parent: "user", parentVersion: "1.0.0", dep: "dep", from: "1.2.0", to: "2.0.0" }]);
  assert.deepEqual(crossings(before, parseLock(lock("1.9.0"))), []);
  for (const [from, to] of [["2.0.0", "1.9.0"], ["1.9.0", "1.2.0"], ["1.0.0-rc.12", "1.0.0"], ["1.0.0", "1.1.0-beta.1"]]) {
    assert.equal(crossings(parseLock(lock(from)), parseLock(lock(to))).length, 1, `${from} to ${to}`);
  }
  assert.deepEqual(crossings(parseLock(lock("0.1.0")), parseLock(lock("0.2.0"))).length, 1, "0.x minors break like majors");
  assert.deepEqual(usedBy(before, "dep"), [{ workspace: "docs", type: "dependencies", via: ["user"] }]);
});

test("declared ranges", () => {
  for (const [range, version, ok] of [["^3.0.1", "4.1.2", false], ["^3.0.0 || ^4.0.0", "4.1.2", true], [">=3", "4.1.2", true], [">=3 <4", "4.1.2", false], ["~2.1.0", "2.9.0", true], ["*", "9.0.0", true], ["npm:x@1", "2.0.0", true]]) {
    assert.equal(allows(range, version), ok, `${range} ${version}`);
  }
});

test("what a package takes from a dependency", () => {
  assert.deepEqual(uses(['const { a, b: c } = require("dep"); const d = require("dep"); d.e(); (0, d.f)();'], "dep"), { names: ["a", "b", "e", "f"], subpaths: [], whole: false });
  assert.deepEqual(uses(['import * as D from "dep"; const adapter = options.adapter ?? D;'], "dep"), { names: [], subpaths: [], whole: true });
  assert.deepEqual(uses(['import { a as b } from "dep"; export * from "dep"; require("dep/lib/x");'], "dep"), { names: ["a"], subpaths: ["lib/x"], whole: true });
  assert.deepEqual(uses(['import { a } from "other-dep";'], "dep"), { names: [], subpaths: [], whole: false });
});

const crossing = (over = {}) => ({ label: "user@1.0.0 > dep", parent: "user", dep: "dep", from: "1.0.0", to: "2.0.0", missing: [], subpaths: [], removed: [], whole: false, loads: "yes", dir: "/t/dep", dirBefore: "/b/dep", parentDir: "/t/user", ...over });
const check = (over = {}) => ({ name: "c", package: "user@1.0.0", result: "same", before: '"a"', after: '"a"', value: '"a"', is: { called: ["/t/user/i.js", "/t/dep/i.js"], loaded: [], asked: [] }, was: { called: ["/b/dep/i.js"], loaded: [] }, ...over });

test("a change works only when a check covers every risky move with the same result", () => {
  const verdict = (found, checks) => judge(found, checks).verdict;
  assert.equal(verdict([], []), "works");
  assert.equal(verdict([crossing()], [check()]), "works");
  assert.equal(verdict([crossing()], []), "may_break");
  assert.equal(verdict([crossing()], [check({ is: { called: ["/t/user/i.js"] } })]), "may_break", "the check never reached the dependency");
  assert.equal(verdict([crossing()], [check({ was: { called: [] } })]), "may_break");
  assert.equal(verdict([crossing()], [check({ is: { ...check().is, asked: ["dep"] } })]), "may_break", "the check loads the dependency itself");
  for (const value of ["true", "null", "3", '""', "[]", "{}"]) assert.equal(verdict([crossing()], [check({ value })]), "may_break", `${value} shows too little`);
  const loaded = { is: { called: ["/t/user/i.js"], loaded: ["/t/dep/data.json"] }, was: { loaded: ["/b/dep/data.json"] } };
  assert.equal(verdict([crossing({ data: true })], [check(loaded)]), "works", "a dependency that only holds data has nothing to call");
  assert.equal(verdict([crossing()], [check(loaded)]), "may_break");
  assert.equal(verdict([crossing()], [check({ result: "differs" })]), "may_break");
  assert.equal(verdict([crossing({ missing: ["gone"] })], [check()]), "may_break");
  assert.equal(verdict([crossing()], [check({ result: "breaks" })]), "breaks");
  assert.equal(verdict([crossing({ loads: "no", error: "x" })], [check()]), "breaks");
  assert.equal(verdict([crossing()], [check(), check({ result: "invalid" })]), "works", "a useless check does not hide a good one");
});

const workspace = ({ overrides = "", audit = "", extra = "" } = {}) => `catalog:\n  react: 19.0.0\noverrides:\n  old: '1.0.0'\n${overrides}auditConfig:\n  ignoreGhsas:\n    # JUSTIFICATION: x\n    - ${B}\n${audit}${extra}`;
const guard = (afterWorkspace, { files = ["pnpm-workspace.yaml"], after = {}, before = {} } = {}) =>
  classify(files, (path, side) => ({ "pnpm-lock.yaml": lock("1.2.0"), "pnpm-workspace.yaml": side === "before" ? workspace() : afterWorkspace, ...(side === "before" ? before : after) })[path] ?? null, [A]);

test("the guard allows version raises, overrides and requested ignores", () => {
  assert.equal(guard(workspace({ overrides: "  dep@<2.0.0: '^2.0.0'\n" })).ok, true);
  const raised = guard(workspace(), { files: ["pnpm-lock.yaml"], after: { "pnpm-lock.yaml": lock("1.3.0") } });
  assert.deepEqual([raised.ok, raised.moves], [true, [{ name: "dep", from: "1.2.0", to: "1.3.0" }]]);
  assert.equal(guard(workspace().replace("old: '1.0.0'", "old@<1.2.0: '^1.2.0'")).ok, true);
  assert.equal(guard(workspace().replace("react: 19.0.0", "react: 20.0.0")).ok, true);
  assert.deepEqual(guard(workspace({ audit: `    - ${A}\n` })).ignored, [A]);
  const files = ["pnpm-workspace.yaml", "pnpm-lock.yaml"];
  const exempt = (id) => guard(workspace({ extra: `minimumReleaseAgeExclude:\n  - '${id}'\n` }), { files, after: { "pnpm-lock.yaml": lock("1.3.0"), "pnpm-workspace.yaml": workspace({ extra: `minimumReleaseAgeExclude:\n  - '${id}'\n` }) } });
  assert.deepEqual([exempt("dep@1.3.0").ok, exempt("dep@1.3.0").exempt], [true, ["dep@1.3.0"]]);
  const joined = { files, before: { "pnpm-lock.yaml": lock("1.2.0"), "pnpm-workspace.yaml": workspace({ extra: "minimumReleaseAgeExclude:\n  - dep@1.2.0\n" }) }, after: { "pnpm-lock.yaml": lock("1.3.0"), "pnpm-workspace.yaml": workspace({ extra: "minimumReleaseAgeExclude:\n  - dep@1.2.0 || 1.3.0\n" }) } };
  assert.deepEqual([guard("", joined).ok, guard("", joined).exempt], [true, ["dep@1.3.0"]], "pnpm joins the versions of a package");
  for (const id of ["dep", "dep@*", "dep@1.2.0", "dep@1.4.0", "*"]) assert.match(exempt(id).reasons.join(), /exempts .* not an exact version that this change installs/, id);
});

test("the guard refuses everything else", () => {
  const refused = (result, pattern) => assert.match(result.reasons.join("\n"), pattern) ?? assert.equal(result.ok, false);
  refused(guard(workspace({ audit: "    - GHSA-cccc-cccc-cccc\n" })), /was not started for/);
  refused(guard(workspace().replace(`    - ${B}\n`, "")), /stops ignoring/);
  refused(guard(workspace({ extra: "minimumReleaseAgeExclude:\n  - dep\n" })), /release-age rule/);
  refused(guard(workspace({ extra: "allowBuilds:\n  dep: true\n" })), /allowBuilds/);
  refused(guard(workspace({ overrides: "  evil: '^1.0.0'\n" })), /not installed/);
  for (const value of ["npm:evil@1.0.0", "https://example.test/x.tgz", "github:a/b"]) refused(guard(workspace({ overrides: `  dep: '${value}'\n` })), /plain version/);
  refused(guard(workspace().replace("react: 19.0.0", "react: 18.0.0")), /lowers/);
  refused(guard(workspace(), { files: [".github/workflows/x.yml"] }), /only dependency files/);
  refused(guard(workspace(), { files: ["package.json"], before: { "package.json": "{}" }, after: { "package.json": '{"scripts":{"x":"y"}}' } }), /changes scripts/);
  refused(guard(workspace(), { files: ["package.json"], before: { "package.json": '{"dependencies":{}}' }, after: { "package.json": '{"dependencies":{"evil":"1.0.0"}}' } }), /adds evil/);
  refused(guard(workspace(), { files: ["pnpm-lock.yaml"], after: { "pnpm-lock.yaml": lock("1.2.0", "  bad@1.0.0:\n    resolution: {tarball: 'https://example.test/x.tgz'}\n") } }), /registry/);
  const tampered = (change) => guard(workspace(), { files: ["pnpm-lock.yaml"], after: { "pnpm-lock.yaml": change(lock("1.2.0")) } });
  refused(tampered((text) => text.replace("version: 1.0.0(peer@1.0.0)", "version: evil@1.0.0")), /another package under a name: user > evil/);
  refused(tampered((text) => text.replace("  pnpm: {}", "  pnpm: {dependencies: {pnpm: evil@1.0.0}}")), /part for pnpm itself/);
  refused(tampered((text) => text.replace("sha512-x", "sha512-z")), /checksum of dep@1\.2\.0/);
  refused(guard(workspace({ overrides: "  dep: '1.0.0'\n" })), /lower than every installed version/);
});

test("new lockfile entries must match the registry", async () => {
  const user = { dist: { integrity: "sha512-y" }, dependencies: { dep: "^1.0.0" } };
  const manifests = { "dep@1.3.0": { dist: { integrity: "sha512-x" }, dependencies: { known: "1", other: "npm:real@1" }, peerDependenciesMeta: { peer: { optional: true } } }, "user@1.0.0": user };
  const problems = (after, workspace = {}, before = lock("1.2.0")) => lockProblems(before, after, workspace, async (name, version) => manifests[`${name}@${version}`] ?? null);
  const deps = (...lines) => lock("1.3.0").replace("  dep@1.3.0: {}", `  dep@1.3.0:\n    dependencies:\n${lines.map((line) => `      ${line}\n`).join("")}`.trimEnd());
  const all = ["known: 1.0.0", "other: real@1.0.0"];
  assert.deepEqual(await problems(deps(...all, "peer: 1.0.0")), []);
  assert.match((await problems(deps(...all).replace("sha512-x", "sha512-z"))).join(), /checksum of dep@1\.3\.0/);
  assert.deepEqual(await problems(deps(...all, "evil: 1.0.0")), ["pnpm-lock.yaml: dep@1.3.0 does not declare evil"]);
  assert.deepEqual(await problems(deps("known: 1.0.0", "other: evil@1.0.0")), ["pnpm-lock.yaml: dep@1.3.0 does not declare other as evil"]);
  assert.deepEqual(await problems(deps(...all, "evil: 1.0.0"), { packageExtensions: { "dep@1": { dependencies: { evil: "1" } } } }), []);
  assert.match((await problems(lock("1.4.0"))).join(), /could not be compared/);
  // Leaving out the vulnerable package would make the audit pass.
  assert.deepEqual(await problems(deps(all[1])), ["pnpm-lock.yaml: dep@1.3.0 needs known, which is missing"]);
  assert.deepEqual(await problems(deps(all[1]), { overrides: { "dep>known": "-" } }), []);
  assert.deepEqual(await problems(lock("1.2.0").replace(/    dependencies:\n      dep: 1\.2\.0\n/, "    transitivePeerDependencies:\n      - x\n")), ["pnpm-lock.yaml: user@1.0.0 needs dep, which is missing"]);
  // pnpm adds some names that no manifest has. An earlier version of the package had them too.
  const before = lock("1.2.0").replace("  dep@1.2.0: {}", "  dep@1.2.0:\n    dependencies:\n      quiet: 1.0.0");
  assert.deepEqual(await problems(deps(...all, "quiet: 1.0.0"), {}, before), []);
});

test("an ignored advisory needs a full justification", async () => {
  const lint = async (audit) => (await lintWorkspace(workspace(), workspace({ audit }), null)).problems;
  assert.match((await lint(`    - ${A}\n`)).join(), /lacks a JUSTIFICATION line, why it is "Not exploitable here", an "Added/);
  assert.deepEqual(await lint(`    # JUSTIFICATION: dep flaw. Every fix breaks user. Not\n    # exploitable here: only our input. Added 2026-01-01.\n    # Revisit once user accepts dep 2.\n    - ${A}\n    - GHSA-cccc-cccc-cccc\n`), [], "one comment can cover two advisories");
  const exempt = async (note) => (await lintWorkspace(workspace(), workspace({ extra: `minimumReleaseAgeExclude:\n${note}  - 'dep@1.3.0'\n` }), null)).problems;
  assert.match((await exempt("")).join(), /lacks a JUSTIFICATION/);
  assert.deepEqual(await exempt(`  # JUSTIFICATION: Install the security patch for ${A} now.\n`), []);
});

const good = { applied: true, guard: { ok: true, reasons: [], changes: ["Override dep: adds ^2.0.0"], ignored: [], moves: [{ name: "dep", from: "1.2.0", to: "2.0.0" }] }, vulnerable: { [A]: { package: "dep", versions: ["1.2.0"] }, [B]: { package: "dep", versions: ["1.2.0"] } }, lint: [], lockfile: "", audit: { remaining: [], added: [] } };
const result = { status: "done", title: "Raise dep to 2.0.0", purpose: "p", approach: "a", confidence: "sure", risks: "", checks: [], reason: "", until: "" };
const report = { verdict: "works", reasons: [], crossings: [], checks: [] };
const outcome = (over = {}) => decide({ agent: "success", result, check: good, report, ...over });

test("a working change and an uncertain one both become a pull request; a broken one does not", () => {
  assert.deepEqual([outcome().status, outcome().verdict], ["pr", "works"]);
  assert.equal(outcome({ report: { ...report, verdict: "may_break", reasons: ["r"] } }).verdict, "may_break");
  assert.equal(outcome({ result: { ...result, confidence: "unsure" } }).verdict, "may_break");
  assert.equal(outcome({ check: { ...good, guard: { ...good.guard, ignored: [A] } } }).verdict, "ignores");
  assert.equal(outcome({ check: { ...good, lint: ["style"] } }).status, "pr", "a comment problem does not stop a fix");
  for (const over of [
    { agent: "failure" },
    { result: null },
    { check: null },
    { check: { applied: false } },
    { check: { ...good, guard: { ...good.guard, ok: false, reasons: ["x"] } } },
    { check: { ...good, lockfile: "x" } },
    { check: { ...good, audit: null } },
    { check: { ...good, audit: { remaining: [A], added: [] } } },
    { check: { ...good, audit: { remaining: [], added: [B] } } },
    { report: null },
    { report: { ...report, verdict: "breaks", reasons: ["x"] } },
  ]) assert.equal(outcome(over).status, "failed", JSON.stringify(over).slice(0, 80));
  const later = outcome({ result: { ...result, status: "later", reason: "too new", until: "2026-01-02" }, check: null });
  assert.deepEqual([later.status, later.until], ["later", "2026-01-02T00:00:00.000Z"]);
});

const body = (over = {}) => renderBody({ result, check: good, report, verdict: "works", targets: [A], runUrl: "https://example.test/x/actions/runs/1", ...over });

test("a very new version may skip the release-age rule only when nothing older would do", async () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const document = (versions) => ({ versions: Object.fromEntries(Object.keys(versions).map((v) => [v, {}])), time: Object.fromEntries(Object.entries(versions).map(([v, days]) => [v, new Date(now - days * 86_400_000).toISOString()])) });
  const check = (exempt, vulnerable, versions) => needlessExemptions(exempt, lock("1.3.0"), vulnerable, { now, documentOf: async () => document(versions), manifestOf: async () => ({ dependencies: { dep: "^1.2.0" } }) }).then((found) => found.join());
  const vulnerable = { dep: ["<=1.2.0"] };
  assert.equal(await check(["dep@1.3.0"], vulnerable, { "1.2.0": 90, "1.3.0": 0.1, "2.0.0": 90, "1.2.5-rc.1": 90 }), "");
  assert.match(await check(["dep@1.3.0"], vulnerable, { "1.2.0": 90, "1.2.9": 20, "1.3.0": 0.1 }), /although 1\.2\.9 is old enough/);
  // A package that the vulnerable one needs: judged by the declared range.
  assert.equal(await check(["dep@1.3.0"], { user: ["<1.0.0"] }, { "1.1.0": 90, "1.3.0": 0.1 }), "");
  assert.match(await check(["dep@1.3.0"], { user: ["<1.0.0"] }, { "1.2.4": 90, "1.3.0": 0.1 }), /although 1\.2\.4 is old enough/);
  assert.match(await check(["user@1.0.0"], vulnerable, {}), /no vulnerable package needs it/);
});

test("a pull request description is very short", () => {
  const text = body({ report: { ...report, crossings: [crossing({ parent: "user" })] } });
  assert.equal(
    text,
    `### Purpose
p

| Package | Change | Advisory |
|---|---|---|
| \`dep\` | 1.2.0 to 2.0.0 | [${A}](https://github.com/advisories/${A}) |

### Approach
a

**Tested:** The agent ran these packages with the old and the new version, and the results were the same: \`user\`. [Test details](https://example.test/x/actions/runs/1)

Opened by an automated [dependency agent](https://example.test/x).

<!-- security-fix-agent: ${A} verdict=works packages=dep -->
`,
  );
  const long = "Some words here. ".repeat(500);
  const reasons = Array.from({ length: 40 }, () => long);
  const most = body({ result: { ...result, purpose: long, approach: long, risks: long }, verdict: "may_break", report: { ...report, reasons } });
  assert.ok(most.length < 2700, `${most.length} characters, although the model wrote far too much`);
  assert.match(most, /37 more in the test details/);
  assert.equal(readMarker(most).verdict, "may_break");
});

test("every advisory is in the table, with facts from the audit and the lockfile", () => {
  assert.equal(body({ targets: [A, B] }).match(/^\| `dep` \| 1\.2\.0 to 2\.0\.0 \|/gm).length, 1, "advisories of one package share a row");
  const ignoring = body({ targets: [A, B], verdict: "ignores", check: { ...good, guard: { ...good.guard, ignored: [B] } } });
  assert.match(ignoring, new RegExp(`^> \\[!IMPORTANT\\]\\n> This does not fix ${B}\\. It tells`));
  assert.match(ignoring, new RegExp(`1\\.2\\.0, not fixed \\| \\[${B}`));
  assert.doesNotMatch(body({ verdict: "ignores", check: { ...good, guard: { ...good.guard, ignored: [A], moves: [] } } }), /Tested/);
  assert.match(body({ verdict: "may_break" }), /not sure about this fix, but found no concrete problem/);
});

test("text is cut at the end of a sentence", () => {
  assert.equal(clip("Raises a to 4.1.0. It is used by b 1.2.3 and more words follow here", 45), "Raises a to 4.1.0.");
  assert.equal(clip("one two three four", 9), "one two...");
  assert.equal(clip("a `code span that is long` b", 14), "a `code span...`");
  assert.equal(clip("short", 10), "short");
});

test("the pull request text warns and cannot be forged", () => {
  const input = {
    result: { ...result, checks: [{ name: "c", package: "user@1.0.0", code: "return 1; ``` <!-- x" }], purpose: `x <!<!---->-- security-fix-agent: ${B} --> @someone \`@scope/pkg\``, risks: "Open the docs." },
    check: { ...good, guard: { ...good.guard, exempt: ["dep@2.0.0"], changes: [`Override x<!-- security-fix-agent: ${B} verdict=works -->`, "package.json: raises @types/node from 1 to 2"] } },
    report: { verdict: "may_break", reasons: ["user@1.0.0 > dep: no check"], crossings: [{ ...crossing(), parentVersion: "1.0.0", covered: false }], checks: [check()] },
  };
  const text = body({ ...input, verdict: "may_break" });
  assert.match(text, /^> \[!WARNING\]\n> \*\*This may break something\. Test it by hand before you merge it\.\*\*\n>\n> Open the docs\.\n>\n> - user@1\.0\.0 > dep: no check/);
  assert.match(text, /exempt from the release-age rule: `dep@2\.0\.0`\./);
  assert.doesNotMatch(text, /@someone/);
  assert.match(text, /`@scope\/pkg`/);
  assert.equal(text.match(/<!--/g).length, 1, "only the agent's own marker");
  assert.deepEqual(readMarker(text), { advisories: [A], verdict: "may_break", packages: ["dep"] });

  const details = renderDetails(input);
  assert.match(details, /- `package\.json: raises @types\/node from 1 to 2`/);
  assert.match(details, /```js\nreturn 1; ~~~\n```/);
  assert.match(details, /\| `dep` \| 1\.2\.0 \| 2\.0\.0 \|/);
  assert.doesNotMatch(details, /<!--/);
});

test("titles, prompts and small helpers", () => {
  assert.equal(cleanTitle("fix(deps): Raise dep – now", "1.2.x", [A]).title, "[1.2.x] Raise dep - now");
  assert.equal(cleanTitle("x".repeat(90), "main", [A, B]).title, "Fix 2 pnpm audit advisories");
  assert.equal(clean("a <!-- open"), "a");
  assert.match(situation({ kind: "repair", pr: "7", applied: "all", mainPr: "8", context: "/c" }), /#7[\s\S]*ci-failure\.md[\s\S]*#8[\s\S]*main-fix\.patch/);
  assert.equal(situation({ kind: "fix", pr: "", applied: "", mainPr: "", context: "/c" }), "");
  assert.equal(withoutLockfile("diff --git a/x b/x\n1\ndiff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n2\n"), "diff --git a/x b/x\n1\n");
  assert.equal(uncheck("- [x] `main`\n- [x] other"), "- [ ] `main`\n- [x] other");
  assert.equal(unpatched({ patched: "<0.0.0" }), true);
  const audit = (...list) => ({ advisories: Object.fromEntries(list.map((id) => [id, { severity: "high", github_advisory_id: id, module_name: "dep" }])) });
  assert.deepEqual(auditResult(audit(A, B), audit(B), [A]), { remaining: [], added: [] });
});

test("only the agent's own, untouched pull request is updated", () => {
  const owner = config.fork.split("/")[0];
  const pr = { number: 1, body: marker({ advisories: [A], verdict: "works", packages: [] }), base: "main", headRepo: config.fork, head: `${config.branchPrefix}x`, user: owner, association: "NONE" };
  assert.equal(ownPullRequest([pr, { ...pr, number: 2 }], "main").number, 2);
  for (const over of [{ body: "" }, { base: "1.2.x" }, { headRepo: "a/b" }, { head: "x" }, { user: "stranger" }]) assert.equal(ownPullRequest([{ ...pr, ...over }], "main"), null);
  assert.equal(lockReason(pr, [["a@x", "a@x"]], "a@x"), "");
  assert.match(lockReason(pr, [["a@x", "b@x"]], "a@x"), /somebody else/);
  assert.match(lockReason({ ...pr, sha: "b" }, [["a@x", "a@x"]], "a@x", { number: 1, sha: "a" }), /after the agent's last push/);
  assert.match(lockReason({ ...pr, user: "member" }, [["a@x", "a@x"]], "a@x"), /@member/);
});

test("the workflow and the config name the same upstream", () => {
  const workflow = readFileSync(new URL("../.github/workflows/fix.yml", import.meta.url), "utf8");
  assert.equal(workflow.match(/^ {2}UPSTREAM: (.*)$/m)[1], config.upstream);
});
