// Reads pnpm lockfiles: which package depends on which, and which dependencies a change moves across a major version.
import { execFileSync } from "node:child_process";
import { compare, floor, line } from "./util.mjs";

/** Parses YAML with Ruby, which GitHub's runners include, so this repository needs no npm dependency. */
export function parseYaml(text) {
  const script =
    'require "yaml"; require "json"; require "date"; ' +
    "docs = $stdin.read.split(/^---\\s*$/).reject { |d| d.strip.empty? }; " +
    "puts JSON.generate(docs.map { |d| YAML.safe_load(d, permitted_classes: [Date, Time], aliases: true) || {} })";
  return JSON.parse(execFileSync("ruby", ["-EUTF-8:UTF-8", "-e", script], { input: text, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
}

/** "css-select@5.2.2(peer@1.0.0)" -> {name: "css-select", version: "5.2.2"} */
export function splitKey(key) {
  const plain = key.replace(/\(.*$/, "");
  const at = plain.lastIndexOf("@");
  return at > 0 ? { name: plain.slice(0, at), version: plain.slice(at + 1) } : { name: plain, version: "" };
}

/** pnpm lists several versions of one package as "name@1.0.0 || 2.0.0". This gives one entry for each version. */
export const singleVersions = (entries) => entries.flatMap((entry) => {
  const { name, version } = splitKey(entry);
  return version.split("||").map((item) => (version ? `${name}@${item.trim()}` : name));
});

/** A dependency entry's real package: {name, version}. An aliased one names its target, such as "react@19.2.9". */
function target(name, value) {
  const text = String(value).replace(/\(.*$/, "");
  if (/^(link|file|workspace):/.test(text)) return null;
  return /^\d/.test(text) ? { name, version: text } : splitKey(text);
}

/** pnpm can put its own tools in a first YAML document; the project's dependencies are in the last one. */
export function parseLock(text) {
  const doc = parseYaml(text).at(-1) ?? {};
  const packages = new Map();
  for (const [key, entry] of Object.entries(doc.snapshots ?? {})) {
    const { name, version } = splitKey(key);
    const id = `${name}@${version}`;
    const found = packages.get(id) ?? { name, version, deps: new Map() };
    for (const [dep, value] of Object.entries({ ...entry?.dependencies, ...entry?.optionalDependencies })) {
      const to = target(dep, value);
      if (to) found.deps.set(to.name, to.version);
    }
    packages.set(id, found);
  }
  const workspaces = [];
  for (const [path, entry] of Object.entries(doc.importers ?? {})) {
    for (const type of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [dep, value] of Object.entries(entry?.[type] ?? {})) {
        const to = target(dep, value.version);
        if (to) workspaces.push({ workspace: path, type, name: to.name, version: to.version });
      }
    }
  }
  return { packages, workspaces };
}

const prerelease = (version) => /^\d+\.\d+\.\d+-/.test(version);

/** Whether a move can break the user: another major version, a lower version, or from or to a pre-release. */
export function crosses(from, to) {
  if (from === to) return false;
  const [a, b] = [floor(from), floor(to)];
  return !a || !b || line(a) !== line(b) || compare(b, a) < 0 || prerelease(from) || prerelease(to);
}

/**
 * Dependencies the change moves in a risky way while whatever uses them stays the same. These can break: the user was
 * written for the old version. parent is a package, or workspace is set for the project's own code.
 */
export function crossings(before, after) {
  const found = [];
  for (const [id, item] of after.packages) {
    const old = before.packages.get(id);
    if (!old) continue;
    for (const [dep, to] of item.deps) {
      const from = old.deps.get(dep);
      if (from && from !== to && crosses(from, to)) found.push({ parent: item.name, parentVersion: item.version, dep, from, to });
    }
  }
  for (const item of after.workspaces) {
    const old = before.workspaces.find((w) => w.workspace === item.workspace && w.type === item.type && w.name === item.name);
    if (old && crosses(old.version, item.version)) found.push({ workspace: item.workspace, dep: item.name, from: old.version, to: item.version });
  }
  return found.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/** The workspaces that reach a package, and the direct dependencies they reach it through. */
export function usedBy(lock, name) {
  const users = new Map();
  for (const [id, item] of lock.packages) {
    for (const [dep, version] of item.deps) {
      const key = `${dep}@${version}`;
      users.set(key, [...(users.get(key) ?? []), id]);
    }
  }
  const seen = new Set([...lock.packages.keys()].filter((id) => splitKey(id).name === name));
  const queue = [...seen];
  while (queue.length) {
    for (const id of users.get(queue.pop()) ?? []) if (!seen.has(id)) seen.add(id) && queue.push(id);
  }
  const found = new Map();
  for (const w of lock.workspaces) {
    if (!seen.has(`${w.name}@${w.version}`)) continue;
    const key = `${w.workspace} ${w.type}`;
    const entry = found.get(key) ?? { workspace: w.workspace, type: w.type, via: [] };
    entry.via.push(w.name);
    found.set(key, entry);
  }
  return [...found.values()].sort((a, b) => a.workspace.localeCompare(b.workspace));
}

/** The installed versions of some packages and everything they need, as "name@version". */
export function closure(lock, names) {
  const seen = new Set([...lock.packages.keys()].filter((id) => names.includes(splitKey(id).name)));
  for (const id of seen) for (const [dep, version] of lock.packages.get(id)?.deps ?? []) seen.add(`${dep}@${version}`);
  return seen;
}
