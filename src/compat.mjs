// Tests whether a dependency change breaks the packages that use what it changes.
//
// It installs the dependencies twice, without and with the change, and compares them:
//   1. Which dependencies move to another major version, to a lower one, to or from a pre-release, or to one their user
//      does not allow, under unchanged code?
//   2. Do those users still load, and do the functions they call still exist?
//   3. Do the given checks, small scripts that call those users, return the same result in both trees?
//
// Usage: node compat.mjs --repo <dir> --base <sha> --work <dir> [--checks <file>] [--out <file>]
// Prints the report. Its verdict is:
//   works      nothing risky changed, or for every risky change a check calls the changed dependency through its user and
//              returns the same result
//   may_break  something risky is not covered by a check
//   breaks     something worked without the change and fails with it
import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crossings, parseLock, splitKey } from "./lock.mjs";
import { compare, floor, line, options, readJson } from "./util.mjs";

const RUNNER = fileURLToPath(new URL("./run-check.mjs", import.meta.url));
const MANIFEST = /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$|^patches\//;
const CHECK_TIMEOUT = 60_000;

/** Runs a program and resolves with what it printed, also when it fails. */
const start = (file, args, opts) =>
  new Promise((resolve) => {
    execFile(file, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });

let free = Math.max(2, Math.min(6, availableParallelism() - 1));
const queue = [];
/** Runs a task when a slot is free, so a large change does not start dozens of processes at once. */
async function slot(task) {
  if (free > 0) free--;
  else await new Promise((resolve) => queue.push(resolve));
  try {
    return await task();
  } finally {
    if (queue.length) queue.shift()();
    else free++;
  }
}

const git = (repo, args, encoding = "utf8") => execFileSync("git", ["-C", repo, ...args], { encoding, maxBuffer: 256 * 1024 * 1024 });

/** Whether a declared range allows a version, judged by its breaking-change line. Unknown forms count as allowed. */
export function allows(range, version) {
  const to = floor(version);
  if (!to || !/^[\s\d.^~<>=|xX*-]+$/.test(range)) return true;
  return range.split("||").some((part) => {
    const from = floor(part);
    if (!from || /^\s*[*xX]/.test(part)) return true;
    if (/^\s*>/.test(part)) {
      const upper = part.match(/<=?\s*([\d.]+)/);
      return compare(to, from) >= 0 && (!upper || compare(to, floor(upper[1])) < 0);
    }
    return line(from) === line(to);
  });
}

/** Writes the package files of the base commit, or of the working tree, to a folder and installs them there. */
async function install(repo, base, dir, changed) {
  const files = changed
    ? git(repo, ["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter((f) => MANIFEST.test(f) && existsSync(join(repo, f)))
    : git(repo, ["ls-tree", "-r", "--name-only", base]).split("\n").filter((f) => MANIFEST.test(f));
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), changed ? readFileSync(join(repo, file)) : git(repo, ["show", `${base}:${file}`], "buffer"));
  }
  const run = await start("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--config.confirmModulesPurge=false"], { cwd: dir });
  if (run.error) throw new Error(`pnpm install failed ${changed ? "with" : "without"} the change:\n${`${run.stdout}\n${run.stderr}`.trim().split("\n").slice(-15).join("\n")}`);
}

/** Folders of every installed package: "name@version" -> [folder]. */
export function indexTree(root) {
  const store = join(root, "node_modules/.pnpm");
  const found = new Map();
  for (const entry of readdirSync(store)) {
    const modules = join(store, entry, "node_modules");
    if (!existsSync(modules)) continue;
    const names = readdirSync(modules).flatMap((name) => (name.startsWith("@") ? readdirSync(join(modules, name)).map((sub) => `${name}/${sub}`) : name.startsWith(".") ? [] : [name]));
    for (const name of names) {
      const dir = join(modules, name);
      if (lstatSync(dir).isSymbolicLink()) continue;
      const version = readJson(join(dir, "package.json"))?.version;
      if (version) found.set(`${name}@${version}`, [...(found.get(`${name}@${version}`) ?? []), realpathSync(dir)]);
    }
  }
  return found;
}

/** The node_modules folder a package folder sits in, which also holds its dependencies. */
const modulesOf = (dir) => dir.slice(0, dir.lastIndexOf(`${sep}node_modules${sep}`) + `${sep}node_modules`.length);
const versionAt = (dir) => readJson(join(dir, "package.json"))?.version;

function dependencyDir(from, dep) {
  const dir = join(from, dep);
  return existsSync(dir) ? realpathSync(dir) : null;
}

/** Folders of a package in a tree. When the change also raises the package, the other tree has it in another version. */
function installed(tree, id) {
  if (tree.index.has(id)) return tree.index.get(id);
  const { name } = splitKey(id);
  return [...tree.index].filter(([key]) => splitKey(key).name === name).flatMap(([, dirs]) => dirs);
}

/** Where a crossing's user sits in a tree: {from, dep}, both folders, for the copy that uses the expected version. */
function locate(tree, crossing, version) {
  const places = crossing.workspace ? [join(tree.root, crossing.workspace, "node_modules")] : installed(tree, `${crossing.parent}@${crossing.parentVersion}`).map(modulesOf);
  for (const from of places) {
    const dep = dependencyDir(from, crossing.dep);
    if (dep && (!version || versionAt(dep) === version)) return { from, dep };
  }
  return places.length ? { from: places[0], dep: null } : null;
}

export const label = (c) => (c.workspace ? `${c.workspace} > ${c.dep}` : `${c.parent}@${c.parentVersion} > ${c.dep}`);

/** Dependencies that the change newly forces outside the range their user declares, whatever version the user has. */
function forced(before, after, tree) {
  const found = [];
  for (const [id, item] of after.packages) {
    const manifest = readJson(join(tree.index.get(id)?.[0] ?? "/nonexistent", "package.json"));
    if (!manifest) continue;
    for (const [dep, to] of item.deps) {
      const declared = manifest.dependencies?.[dep] ?? manifest.optionalDependencies?.[dep];
      if (!declared || before.packages.get(id)?.deps.get(dep) === to || allows(declared, to)) continue;
      found.push({ parent: item.name, parentVersion: item.version, dep, from: declared, to });
    }
  }
  return found;
}

function sources(dir) {
  const files = [];
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(file);
      } else if (/\.[cm]?js$/.test(entry.name) && !/\.min\.js$/.test(entry.name) && statSync(file).size < 2_000_000) files.push(file);
    }
  };
  walk(dir);
  return files;
}

const quote = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a package's code takes from a dependency: names, subpaths, and whether it hands the whole module on. */
export function uses(texts, dep) {
  const from = `["']${quote(dep)}["']`;
  const names = new Set();
  const subpaths = new Set();
  let whole = false;
  const pick = (list) => {
    for (const part of list.split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+|\s*:\s*/)[0].trim();
      if (/^[\w$]+$/.test(name)) names.add(name);
    }
  };
  for (const text of texts) {
    if (!text.includes(dep)) continue;
    for (const match of text.matchAll(new RegExp(`(?:require\\(|from\\s*|import\\s*\\(?\\s*)["']${quote(dep)}/([^"']+)["']`, "g"))) subpaths.add(match[1]);
    for (const match of text.matchAll(new RegExp(`(?:import|export)\\s*(?:[\\w$]+\\s*,\\s*)?\\{([^}]*)\\}\\s*from\\s*${from}`, "g"))) pick(match[1]);
    for (const match of text.matchAll(new RegExp(`\\{([^{}]*)\\}\\s*=\\s*require\\(${from}\\)`, "g"))) pick(match[1]);
    if (new RegExp(`export\\s*\\*\\s*(?:as\\s+[\\w$]+\\s*)?from\\s*${from}|__exportStar\\((?:\\w+\\.)?require\\(${from}\\)`).test(text)) whole = true;
    const holders = [
      ...text.matchAll(new RegExp(`import\\s*\\*\\s*as\\s+([\\w$]+)\\s*from\\s*${from}`, "g")),
      ...text.matchAll(new RegExp(`([\\w$]+)\\s*=\\s*(?:[\\w$.]*\\(\\s*)?require\\(${from}\\)`, "g")),
    ];
    for (const match of holders) {
      const rest = text.replace(match[0], "");
      for (const use of rest.matchAll(new RegExp(`(?<![\\w$.])${quote(match[1])}(?![\\w$])(\\s*\\.\\s*([\\w$]+))?`, "g"))) {
        if (use[2]) names.add(use[2]);
        else whole = true;
      }
    }
  }
  return { names: [...names].sort(), subpaths: [...subpaths].sort(), whole };
}

/** Runs a script in a tree. from is the node_modules folder it loads packages from. */
const run = (tree, job) => slot(() => runNow(tree, job));

async function runNow(tree, { from, name, code }) {
  const dir = mkdtempSync(join(tmpdir(), "check-"));
  try {
    const packages = Object.fromEntries([...tree.index].map(([id, dirs]) => [id, modulesOf(dirs[0])]));
    writeFileSync(join(dir, "job.json"), JSON.stringify({ from, name, code, packages }));
    // The packages under test see none of the caller's environment.
    const result = await start(process.execPath, ["--no-warnings", "--experimental-import-meta-resolve", RUNNER, join(dir, "job.json")], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
      timeout: CHECK_TIMEOUT,
      killSignal: "SIGKILL",
    });
    const text = String(result.stdout ?? "").split("@@RESULT@@").at(-1);
    try {
      return JSON.parse(text);
    } catch {
      const why = result.error?.killed ? "The check did not finish in 60 seconds" : `The process stopped: ${String(result.stderr).trim().split("\n")[0].slice(0, 300)}`;
      return { ok: false, error: why, called: [] };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const EXPORTS = `const m = await load(); const d = m?.default;
const maps = [m, d].filter((v) => v && /object|function/.test(typeof v));
return { names: [...new Set(maps.flatMap((v) => Object.keys(v)))].sort(), calls: maps.some((v) => typeof v === "function" || Object.values(v).some((x) => typeof x === "function")) };`;

/** Loads a crossing's user in both trees and compares what it uses with what the new version exports. */
async function inspect(before, after, crossing) {
  const old = locate(before, crossing);
  const now = locate(after, crossing, crossing.to);
  const found = { ...crossing, label: label(crossing), missing: [], subpaths: [], removed: [], whole: false, loads: "unknown", covered: false };
  if (!now?.dep) return found;
  found.dir = now.dep;
  found.dirBefore = old?.dep;
  const exportsOf = (tree, place) => (place?.dep ? run(tree, { from: place.from, name: crossing.dep, code: EXPORTS }) : { ok: false });
  const [was, is] = await Promise.all([exportsOf(before, old), exportsOf(after, now)]);
  if (was.ok && is.ok) {
    const now = JSON.parse(is.value);
    const keep = new Set(now.names);
    found.data = !now.calls;
    found.removed = JSON.parse(was.value).names.filter((name) => !keep.has(name) && name !== "default" && name !== "__esModule");
  } else if (was.ok) found.removed = ["everything (the new version does not load)"];
  if (crossing.workspace) return found;

  found.parentDir = join(now.from, crossing.parent);
  const used = uses(sources(found.parentDir).map((file) => readFileSync(file, "utf8")), crossing.dep);
  found.missing = used.names.filter((name) => found.removed.includes(name));
  found.whole = used.whole && found.removed.length > 0;
  const opens = async (place, name) => (place ? run(place === old ? before : after, { from: place.from, name, code: "await load(); return true;" }) : { ok: false });
  const gone = async (path) => old?.dep && (await opens(old, `${crossing.dep}/${path}`)).ok && !(await opens(now, `${crossing.dep}/${path}`)).ok;
  const [lost, ...opened] = await Promise.all([Promise.all(used.subpaths.map(gone)), opens(old, crossing.parent), opens(now, crossing.parent)]);
  found.subpaths = used.subpaths.filter((_, i) => lost[i]);
  found.loads = opened[1].ok ? "yes" : opened[0].ok ? "no" : "not in Node.js";
  if (found.loads === "no") found.error = opened[1].error;
  return found;
}

/**
 * Runs a check in both trees. A check is {name, package, code}: package is "name@version" of the user it calls, or a
 * workspace folder, and code is the body of an async function that calls it and returns a value to compare.
 */
async function compareCheck(before, after, check) {
  const place = (tree) => {
    const at = String(check.package).indexOf("@", 1);
    const dirs = at > 0 ? installed(tree, check.package) : [];
    if (dirs.length) return { from: modulesOf(dirs[0]), name: check.package.slice(0, at) };
    const workspace = join(tree.root, check.package, "node_modules");
    return !relative(tree.root, workspace).startsWith("..") && existsSync(workspace) ? { from: workspace } : null;
  };
  const [was, is] = await Promise.all(
    [before, after].map((tree) => {
      const at = place(tree);
      return at ? run(tree, { ...at, code: check.code }) : { ok: false, error: `${check.package} is not installed`, called: [] };
    }),
  );
  const result = !was.ok ? "invalid" : !is.ok ? "breaks" : was.value !== is.value ? "differs" : "same";
  const short = (outcome) => (outcome.ok ? outcome.value.slice(0, 200) : `Error: ${outcome.error}`);
  return { name: String(check.name).slice(0, 120), package: check.package, result, before: short(was), after: short(is), value: is.value, is, was };
}

const inside = (dir, files) => Boolean(dir) && files.some((file) => file.startsWith(dir + sep));

/**
 * Whether a check tests a crossing: it calls the dependency through its user in both trees, and returns something that would
 * show a wrong result. A dependency that only holds data has nothing to call, so there it has to be loaded.
 */
function covers(check, item) {
  const value = JSON.parse(check.value ?? "null");
  if (value === null || typeof value !== "object" ? typeof value !== "string" || !value : !Object.keys(value).length) return false;
  if (check.is.asked?.includes(item.dep)) return false;
  const reached = item.data ? "loaded" : "called";
  const through = item.workspace ? check.package === item.workspace : inside(item.parentDir, check.is.called ?? []);
  return through && inside(item.dir, check.is[reached] ?? []) && inside(item.dirBefore, check.was[reached] ?? []);
}

/** The verdict with its reasons, from the inspected crossings and the compared checks. */
export function judge(found, checks) {
  const reasons = [];
  let breaks = false;
  for (const check of checks) {
    if (check.result === "breaks") {
      breaks = true;
      reasons.push(`"${check.name}" worked before the change and fails with it: ${check.after}`);
    } else if (check.result === "differs") reasons.push(`"${check.name}" returns ${check.after} with the change, ${check.before} without it.`);
    else if (check.result === "invalid") reasons.push(`"${check.name}" does not work without the change either, so it shows nothing: ${check.before}`);
  }
  for (const item of found) {
    const good = checks.filter((check) => check.result === "same" && covers(check, item));
    item.covered = good.length > 0;
    if (item.loads === "no") {
      breaks = true;
      reasons.push(`${item.label}: ${item.parent} no longer loads with ${item.dep} ${item.to}: ${item.error}`);
      continue;
    }
    if (item.missing.length) reasons.push(`${item.label}: ${item.parent} uses ${item.missing.join(", ")}, which ${item.dep} ${item.to} no longer has.`);
    if (item.subpaths.length) reasons.push(`${item.label}: ${item.parent} loads ${item.subpaths.map((path) => `${item.dep}/${path}`).join(", ")}, which ${item.dep} ${item.to} no longer has.`);
    if (!item.covered) {
      const extra = item.whole ? ` ${item.parent} hands all of ${item.dep} on, and ${item.removed.slice(0, 5).join(", ")} ${item.removed.length === 1 ? "is" : "are"} gone.` : "";
      reasons.push(`${item.label}: no check covers the move from ${item.from} to ${item.to}.${extra}`);
    }
  }
  const only = (check) => check.result === "invalid";
  const open = reasons.length - checks.filter(only).length > 0;
  return { verdict: breaks ? "breaks" : open ? "may_break" : "works", reasons };
}

/** Every step together. work keeps the unchanged tree, so later runs only install the change. */
export async function test({ repo, base, work, checks = [] }) {
  const [dirBefore, dirAfter] = [join(work, "before"), join(work, "after")];
  const mark = join(dirBefore, ".ready");
  if (existsSync(mark) && readFileSync(mark, "utf8") !== base) throw new Error(`${dirBefore} belongs to another commit`);
  await Promise.all([
    existsSync(mark) ? null : install(repo, base, dirBefore, false).then(() => writeFileSync(mark, base)),
    install(repo, base, dirAfter, true),
  ]);
  return examine(dirBefore, dirAfter, checks);
}

/** Compares two installed trees. */
export async function examine(dirBefore, dirAfter, checks) {
  const tree = (root) => ({ root: realpathSync(root), index: indexTree(root), lock: parseLock(readFileSync(join(root, "pnpm-lock.yaml"), "utf8")) });
  const [before, after] = [tree(dirBefore), tree(dirAfter)];
  const risky = new Map();
  for (const item of [...forced(before.lock, after.lock, after), ...crossings(before.lock, after.lock)]) risky.set(label(item), item);
  const [found, compared] = await Promise.all([
    Promise.all([...risky.values()].map((item) => inspect(before, after, item))),
    Promise.all(checks.map((check) => compareCheck(before, after, check))),
  ]);
  const { verdict, reasons } = judge(found, compared);
  return {
    verdict,
    reasons,
    crossings: found.map(({ dir, dirBefore, parentDir, ...rest }) => rest),
    checks: compared.map(({ value, is, was, ...rest }) => rest),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const opts = options();
  if (!opts.repo || !opts.base || !opts.work) throw new Error("Usage: compat.mjs --repo <dir> --base <sha> --work <dir> [--checks <file>] [--out <file>]");
  if (opts.checks && !Array.isArray(readJson(opts.checks))) throw new Error(`${opts.checks} is not a JSON list of checks`);
  let report;
  try {
    report = await test({ repo: opts.repo, base: opts.base, work: opts.work, checks: readJson(opts.checks, []) });
  } catch (error) {
    report = { verdict: "failed", reasons: [error.message], crossings: [], checks: [] };
  }
  const text = JSON.stringify(report, null, 2);
  if (opts.out) writeFileSync(opts.out, text);
  console.log(text);
}
