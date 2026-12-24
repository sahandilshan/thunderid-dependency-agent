// Small helpers shared by the scripts.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export const config = JSON.parse(readFileSync(new URL("../config.json", import.meta.url), "utf8"));
export const GHSA = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/;

/** "--name value" pairs. */
export function options(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--")) throw new Error(`Unexpected argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1] ?? "";
  }
  return out;
}

export function readJson(path, fallback = null) {
  if (!path || !existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** Sets a step output, or prints it outside GitHub Actions. */
export function output(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return console.log(`${name}=${value}`);
  const delimiter = `EOF_${Math.random().toString(36).slice(2)}`;
  appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

export function gh(args, { token, input } = {}) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    env: token ? { ...process.env, GH_TOKEN: token } : process.env,
  });
}

/** Every item of a paged GitHub list, reduced by a jq filter that prints one JSON value per line. */
export function ghList(path, jq, opts) {
  return gh(["api", "--paginate", path, "--jq", jq], opts)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function parseAdvisories(text) {
  const ids = String(text ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  for (const id of ids) if (!GHSA.test(id)) throw new Error(`Invalid advisory ID: ${id}`);
  return [...new Set(ids)];
}

/** High and critical advisories in a `pnpm audit --json` report: [{id, package, patched, severity, title}]. */
export function reported(audit) {
  const seen = new Map();
  for (const item of Object.values(audit?.advisories ?? {})) {
    if (!["high", "critical"].includes(item.severity)) continue;
    const id = String(item.github_advisory_id ?? "").toLowerCase().replace(/^ghsa/, "GHSA");
    if (!GHSA.test(id)) continue;
    seen.set(id, { id, package: item.module_name, patched: item.patched_versions || "", severity: item.severity, title: item.title || "" });
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** No published version fixes the advisory. The registry writes that as an empty or impossible range. */
export const unpatched = (advisory) => !advisory.patched || /^<\s*0\.0\.0/.test(advisory.patched);

/** Identifies a set of advisories with their fixed versions, so work repeats only when one of them changes. */
export function fixKey(advisories) {
  const text = advisories.map((a) => `${a.id}=${a.patched}`).sort().join("\n");
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** "1.2.3" -> [1, 2, 3]: the lowest version a range or exact version names. */
export function floor(spec) {
  const match = String(spec).match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null;
}

/** The part of a version that changes on a breaking release: 0.x minors and 0.0.x patches break like majors. */
export function line(version) {
  const [major, minor, patch] = version;
  return major > 0 ? `${major}` : minor > 0 ? `0.${minor}` : `0.0.${patch}`;
}

export function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export const isRelease = (branch) => new RegExp(config.releaseBranch).test(branch);

/** Main first, then release branches from the newest to the oldest. */
export function branchOrder(branches) {
  const version = (name) => floor(name) ?? [0, 0, 0];
  return [...branches].sort((a, b) => (a === "main" ? -1 : b === "main" ? 1 : compare(version(b), version(a))));
}

/** Text for a chat message: no links and no mentions, because the model wrote part of it. */
export const plain = (text) =>
  String(text ?? "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 700)
    // An invisible space keeps names such as example.com from becoming links.
    .replace(/\.(?=[a-z]{2})/gi, ".\u200b");

/**
 * High and critical advisories of the package files in a folder, or null when the registry gave no report. pnpm exits
 * with 1 when it finds advisories, and with 0 and no report when the registry fails, so only the report counts.
 */
export async function audit(dir, { attempts = 3, delay = 10_000 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const text = await new Promise((resolve) => {
      execFile("pnpm", ["audit", "--json", "--ignore-registry-errors", "--audit-level=high"], { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }, (_, stdout) => resolve(stdout));
    });
    try {
      const report = JSON.parse(text);
      if (report.advisories && typeof report.advisories === "object") return report;
    } catch {
      // Not a report: try again.
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return null;
}
