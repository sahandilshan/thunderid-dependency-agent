// Builds two small dependency trees, laid out as pnpm does, and compares them. Needs no network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { examine } from "../src/compat.mjs";

const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const USER = 'const dep = require("dep"); exports.read = (text) => dep.parse(text).value; exports.adapter = dep;';

function tree(version, code, manifest = {}) {
  const root = mkdtempSync(join(tmpdir(), "tree-"));
  made.push(root);
  const add = (name, at, json, text) => {
    const dir = join(root, "node_modules/.pnpm", `${name}@${at}`, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: at, ...json }));
    writeFileSync(join(dir, "index.js"), text);
  };
  add("dep", version, manifest, code);
  add("user", "1.0.0", { dependencies: { dep: "^1.0.0" } }, USER);
  symlinkSync(join(root, "node_modules/.pnpm", `dep@${version}`, "node_modules/dep"), join(root, "node_modules/.pnpm/user@1.0.0/node_modules/dep"));
  writeFileSync(
    join(root, "pnpm-lock.yaml"),
    `lockfileVersion: '9.0'\nimporters:\n  app:\n    dependencies:\n      user:\n        specifier: ^1.0.0\n        version: 1.0.0\nsnapshots:\n  dep@${version}: {}\n  user@1.0.0:\n    dependencies:\n      dep: ${version}\n`,
  );
  return root;
}

const before = tree("1.2.0", "exports.parse = (text) => ({ value: text.trim() }); exports.old = 1;");
const reads = { name: "user reads text", package: "user@1.0.0", code: "return (await load()).read(' a ');" };
const compareWith = (root, ...checks) => examine(before, root, checks);

test("a new major version that keeps working is only accepted with a check that calls it", async () => {
  const same = tree("2.0.0", "exports.parse = (text) => ({ value: text.trim() });");
  const without = await compareWith(same);
  assert.equal(without.verdict, "may_break");
  assert.match(without.reasons.join(), /user@1\.0\.0 > dep: no check covers the move from 1\.2\.0 to 2\.0\.0.*hands all of dep on, and old is gone/);
  const tested = await compareWith(same, reads);
  assert.deepEqual([tested.verdict, tested.checks[0].result, tested.crossings[0].covered], ["works", "same", true]);
});

test("a check that never calls the dependency, or hides its error, proves nothing", async () => {
  const wrong = tree("2.0.0", "exports.parse = (text) => ({ value: 'wrong' });");
  for (const code of ["await load(); return true;", "const user = await load(); try { return user.raed('a'); } catch { return 'ok'; }", "return typeof (await load()).read;", "(await load()).read('a'); return true;", "(await load()).read('a'); await load('dep'); return 'x';"]) {
    assert.equal((await compareWith(wrong, { ...reads, code })).verdict, "may_break", code);
  }
});

test("a removed function breaks the check, and is named", async () => {
  const report = await compareWith(tree("2.0.0", "exports.read = 1;"), reads);
  assert.equal(report.verdict, "breaks");
  assert.match(report.reasons.join("\n"), /parse is not a function/);
  assert.match(report.reasons.join("\n"), /user uses parse, which dep 2\.0\.0 no longer has/);
});

test("a changed result is reported", async () => {
  const report = await compareWith(tree("2.0.0", "exports.parse = (text) => ({ value: text });"), reads);
  assert.deepEqual([report.verdict, report.checks[0].result], ["may_break", "differs"]);
});

test("a package that no longer loads breaks, and an ES module still loads with require()", async () => {
  assert.equal((await compareWith(tree("2.0.0", 'throw new Error("needs Node 99");'))).verdict, "breaks");
  const esm = await compareWith(tree("2.0.0", "export const parse = (text) => ({ value: text.trim() });", { type: "module" }), reads);
  assert.equal(esm.verdict, "works");
});

test("a check that hangs, crashes or uses the wrong package shows nothing", async () => {
  const same = tree("2.0.0", "exports.parse = (text) => ({ value: text.trim() });");
  const report = await compareWith(same, { ...reads, code: "process.exit(3);" }, { ...reads, package: "../../etc" }, { ...reads, code: "await load();" });
  assert.deepEqual(report.checks.map((check) => check.result), ["invalid", "invalid", "invalid"]);
  assert.equal(report.verdict, "may_break");
});

test("a patch release needs no check", async () => {
  assert.equal((await compareWith(tree("1.2.1", "exports.parse = 1;"))).verdict, "works");
});
