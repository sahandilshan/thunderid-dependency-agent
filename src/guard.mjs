// Decides whether a change is one the agent may make at all. Whether it works is judged elsewhere.
//
// Allowed: raising a dependency, a catalog entry or an override; adding, narrowing or removing an override for a package
// that is already installed; ignoring an advisory the run was started for; exempting exact new versions from the
// release-age rule, as pnpm does by itself; and the lockfile changes that follow. Everything else is refused, because the
// agent reads text from the internet and must not be able to add scripts, other packages or weaker settings. fix.mjs also
// compares new lockfile entries with the registry.
//
// Usage: node guard.mjs --repo <dir> --base <sha> --targets <GHSA,...>
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { overrideTarget } from "./lint-overrides.mjs";
import { parseLock, parseYaml, singleVersions, splitKey } from "./lock.mjs";
import { compare, floor, options, parseAdvisories } from "./util.mjs";

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
// Numbers and operators only, so a value cannot point at a URL, a Git repository or another package.
const PLAIN_RANGE = /^[\s\d.^~<>=|xX*-]+$/;

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function compareVersions(label, before = {}, after = {}, out) {
  for (const name of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const [was, now] = [before?.[name], after?.[name]];
    if (was === now) continue;
    if (was === undefined) out.reasons.push(`${label}: adds ${name}`);
    else if (now === undefined) out.reasons.push(`${label}: removes ${name}`);
    else if (![was, now].every((value) => typeof value === "string" && PLAIN_RANGE.test(value) && floor(value))) out.reasons.push(`${label}: changes ${name} from ${was} to ${now}`);
    else if (compare(floor(now), floor(was)) < 0) out.reasons.push(`${label}: lowers ${name} from ${was} to ${now}`);
    else out.changes.push(`${label}: raises ${name} from ${was} to ${now}`);
  }
}

function compareOverrides(before, after, installed, out) {
  before ??= {};
  after ??= {};
  const label = "Override";
  for (const [key, now] of Object.entries(after)) {
    if (before[key] === now) continue;
    const target = overrideTarget(key);
    // A narrowed override has a new key, such as "pkg@<2.0.0" for "pkg", so it is compared with the entry it replaces.
    const old = before[key] ?? Object.entries(before).find(([other]) => !(other in after) && overrideTarget(other).identity === target.identity)?.[1];
    if (typeof now !== "string" || !PLAIN_RANGE.test(now) || !floor(now)) out.reasons.push(`${label} ${key}: ${now} is not a plain version range`);
    else if (old === undefined && !installed.has(target.name)) out.reasons.push(`${label} ${key}: ${target.name} is not installed today`);
    else if (old === undefined && [...installed.get(target.name)].every((version) => compare(floor(now), floor(version)) < 0)) out.reasons.push(`${label} ${key}: ${now} is lower than every installed version`);
    else if (old && floor(old) && compare(floor(now), floor(old)) < 0) out.reasons.push(`${label} ${key}: lowers ${target.name} from ${old} to ${now}`);
    else out.changes.push(old ? `${label} ${key}: ${old} becomes ${now}` : `${label} ${key}: adds ${now}`);
  }
  const kept = new Set(Object.keys(after).map((key) => overrideTarget(key).identity));
  for (const key of Object.keys(before)) if (!(key in after) && !kept.has(overrideTarget(key).identity)) out.changes.push(`${label} ${key}: removed`);
}

function compareWorkspace(before, after, { installed, targets, arriving }, out) {
  compareVersions("Catalog", before.catalog, after.catalog, out);
  for (const name of new Set([...Object.keys(before.catalogs ?? {}), ...Object.keys(after.catalogs ?? {})])) compareVersions(`Catalog ${name}`, before.catalogs?.[name], after.catalogs?.[name], out);
  compareOverrides(before.overrides, after.overrides, installed, out);
  const ids = (doc) => doc.auditConfig?.ignoreGhsas ?? [];
  const without = (doc) => canonical({ ...doc.auditConfig, ignoreGhsas: [] });
  for (const id of ids(after).filter((item) => !ids(before).includes(item))) {
    if (!targets.includes(id)) out.reasons.push(`pnpm-workspace.yaml: ignores ${id}, which this run was not started for`);
    else out.ignored.push(id);
  }
  for (const id of ids(before).filter((item) => !ids(after).includes(item))) out.reasons.push(`pnpm-workspace.yaml: stops ignoring ${id}`);
  if (without(before) !== without(after)) out.reasons.push("pnpm-workspace.yaml: changes auditConfig beyond ignoreGhsas");
  // fix.mjs also checks that they belong to a vulnerable package.
  const exempt = (doc) => singleVersions(doc.minimumReleaseAgeExclude ?? []);
  for (const id of exempt(after).filter((item) => !exempt(before).includes(item))) {
    if (!arriving().has(id)) out.reasons.push(`pnpm-workspace.yaml: exempts ${id} from the release-age rule, which is not an exact version that this change installs`);
    else out.exempt.push(id);
  }
  for (const id of exempt(before).filter((item) => !exempt(after).includes(item))) out.reasons.push(`pnpm-workspace.yaml: stops exempting ${id} from the release-age rule`);
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (["catalog", "catalogs", "overrides", "auditConfig", "minimumReleaseAgeExclude"].includes(key)) continue;
    if (canonical(before[key]) !== canonical(after[key])) out.reasons.push(`pnpm-workspace.yaml: changes ${key}`);
  }
}

/** Packages the lockfile would fetch from somewhere other than the registry. */
function unusualSources(doc) {
  return Object.entries(doc.packages ?? {}).filter(([, entry]) => !entry?.resolution?.integrity || entry.resolution.tarball || entry.resolution.repo || entry.resolution.directory).map(([key, entry]) => `${key} ${canonical(entry?.resolution)}`);
}

/**
 * Every "dependency > other package" pair of the project's own dependencies, such as "react > react-canary". fix.mjs compares
 * the ones inside other packages with the registry.
 */
function aliases(doc) {
  const found = new Set();
  for (const entry of Object.values(doc.importers ?? {})) {
    for (const [name, value] of Object.entries({ ...entry?.dependencies, ...entry?.devDependencies, ...entry?.optionalDependencies })) {
      if (!/^(\d|link:|workspace:)/.test(String(value.version))) found.add(`${name} > ${splitKey(String(value.version)).name}`);
    }
  }
  return found;
}

/** Lockfile changes that no version change explains. pnpm itself accepts them, so they have to be found here. */
function compareLocks(beforeText, afterText, out) {
  const [before, after] = [parseYaml(beforeText), parseYaml(afterText)];
  // Earlier documents hold pnpm's own programs.
  if (canonical(before.slice(0, -1)) !== canonical(after.slice(0, -1))) out.reasons.push("pnpm-lock.yaml: changes the part for pnpm itself");
  const [was, is] = [before.at(-1) ?? {}, after.at(-1) ?? {}];
  const known = aliases(was);
  for (const pair of aliases(is)) if (!known.has(pair)) out.reasons.push(`pnpm-lock.yaml: installs another package under a name: ${pair}`);
  const sources = new Set(unusualSources(was));
  for (const item of unusualSources(is)) if (!sources.has(item)) out.reasons.push(`pnpm-lock.yaml: ${item} does not come from the registry`);
  for (const [key, entry] of Object.entries(is.packages ?? {})) {
    if (was.packages?.[key] && canonical(was.packages[key].resolution) !== canonical(entry.resolution)) out.reasons.push(`pnpm-lock.yaml: changes the checksum of ${key}`);
  }
  const versions = (doc) => {
    const found = new Map();
    for (const key of Object.keys(doc.packages ?? {})) {
      const { name, version } = splitKey(key);
      found.set(name, [...(found.get(name) ?? []), version].sort());
    }
    return found;
  };
  const [old, now] = [versions(was), versions(is)];
  for (const name of new Set([...old.keys(), ...now.keys()])) {
    const [from, to] = [old.get(name)?.join(", ") ?? "", now.get(name)?.join(", ") ?? ""];
    if (from !== to) out.moves.push({ name, from, to });
  }
}

/** files: changed paths; read(path, side) returns the text or null, side is "before" or "after". */
export function classify(files, read, targets) {
  const out = { changes: [], reasons: [], ignored: [], exempt: [], moves: [] };
  const lock = { before: read("pnpm-lock.yaml", "before"), after: read("pnpm-lock.yaml", "after") };
  if (!lock.before || !lock.after) return { ok: false, ...out, reasons: ["pnpm-lock.yaml is missing"] };
  const installed = new Map();
  for (const { name, version } of parseLock(lock.before).packages.values()) installed.set(name, (installed.get(name) ?? new Set()).add(version));
  const arriving = () => new Set([...parseLock(lock.after).packages.values()].filter(({ name, version }) => !installed.get(name)?.has(version)).map(({ name, version }) => `${name}@${version}`));
  for (const path of [...files].sort()) {
    const [before, after] = [read(path, "before"), read(path, "after")];
    if (!/(^|\/)package\.json$|^pnpm-(lock|workspace)\.yaml$/.test(path)) out.reasons.push(`${path}: only dependency files may change`);
    else if (before === null || after === null) out.reasons.push(`${path}: is ${before === null ? "added" : "deleted"}`);
    else if (path === "pnpm-workspace.yaml") compareWorkspace(parseYaml(before).at(-1) ?? {}, parseYaml(after).at(-1) ?? {}, { installed, targets, arriving }, out);
    else if (path === "pnpm-lock.yaml") compareLocks(before, after, out);
    else {
      let docs;
      try {
        docs = [before, after].map((text) => JSON.parse(text));
      } catch {
        out.reasons.push(`${path}: is not valid JSON`);
        continue;
      }
      for (const key of new Set(docs.flatMap(Object.keys))) {
        if (SECTIONS.includes(key)) compareVersions(path, docs[0][key], docs[1][key], out);
        else if (canonical(docs[0][key]) !== canonical(docs[1][key])) out.reasons.push(`${path}: changes ${key}`);
      }
    }
  }
  return { ok: out.reasons.length === 0, ...out };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { repo, base, targets } = options();
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const lines = (text) => text.split("\n").filter(Boolean);
  const files = [...new Set([...lines(git("diff", "--name-only", "--no-renames", base)), ...lines(git("ls-files", "--others", "--exclude-standard"))])];
  const read = (path, side) => {
    if (side === "after") return existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf8") : null;
    try {
      return git("show", `${base}:${path}`);
    } catch {
      return null;
    }
  };
  console.log(JSON.stringify(classify(files, read, parseAdvisories(targets)), null, 2));
}
