// Runs one check inside an installed dependency tree and prints the outcome as JSON. compat.mjs starts it in a
// separate process, so a crash or a leftover handle in a package cannot affect the other checks.
import { readFileSync } from "node:fs";
import { Session } from "node:inspector";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));

const loaded = new Set();
const asked = new Set();
registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    if (found.url.startsWith("file:")) loaded.add(fileURLToPath(found.url));
    return found;
  },
});

// Loading a package proves nothing, so this also records the files with a function that ran outside of loading.
const called = new Set();
const session = new Session();
session.connect();
session.post("Profiler.enable");
session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });

/** Takes the calls since the last time. V8 starts to count again from zero. */
function takeCalls(keep) {
  session.post("Profiler.takePreciseCoverage", (error, report) => {
    if (error || !keep) return;
    for (const { url, functions } of report.result) {
      // The function that spans the whole file is the file itself, which runs when it is loaded.
      const size = Math.max(...functions.map((f) => f.ranges[0].endOffset));
      const ran = functions.some((f) => f.ranges[0].count > 0 && !(f.ranges[0].startOffset === 0 && f.ranges[0].endOffset === size));
      if (ran) called.add(url.startsWith("file:") ? fileURLToPath(url) : url);
    }
  });
}

async function open(name, from) {
  const file = join(from, "check.js");
  try {
    return createRequire(file)(name);
  } catch (error) {
    // Packages that only allow import, or that wait at the top level, cannot be loaded with require().
    if (!["ERR_PACKAGE_PATH_NOT_EXPORTED", "ERR_REQUIRE_ASYNC_MODULE", "ERR_REQUIRE_ESM"].includes(error.code)) throw error;
    return import(import.meta.resolve(name, pathToFileURL(file).href));
  }
}

/** load() is the package under test, load("name") one of its dependencies, load("name@1.2.3") any installed package. */
async function load(spec) {
  takeCalls(true);
  try {
    return await find(spec);
  } finally {
    takeCalls(false);
  }
}

async function find(spec) {
  if (spec) asked.add(spec.indexOf("@", 1) < 0 ? spec : spec.slice(0, spec.indexOf("@", 1)));
  if (!spec) {
    if (!job.name) throw new Error("load() needs a name for a workspace check");
    return open(job.name, job.from);
  }
  const at = spec.indexOf("@", 1);
  if (at < 0) return open(spec, job.from);
  const from = job.packages[spec];
  if (!from) throw new Error(`${spec} is not installed`);
  return open(spec.slice(0, at), from);
}

const finish = (outcome) => {
  takeCalls(true);
  process.stdout.write(`\n@@RESULT@@${JSON.stringify({ ...outcome, called: [...called], loaded: [...loaded], asked: [...asked] })}\n`, () => process.exit(0));
};

try {
  const body = Object.getPrototypeOf(async () => {}).constructor;
  const value = await new body("load", job.code)(load);
  if (value === undefined) finish({ ok: false, error: "The check returned nothing" });
  else finish({ ok: true, value: JSON.stringify(value) ?? "null" });
} catch (error) {
  finish({ ok: false, error: String(error?.message ?? error).split("\n")[0].slice(0, 300) });
}
