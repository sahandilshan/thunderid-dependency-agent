# ThunderID dependency agent

[![Test](https://github.com/sahandilshan/thunderid-dependency-agent/actions/workflows/test.yml/badge.svg)](https://github.com/sahandilshan/thunderid-dependency-agent/actions/workflows/test.yml)

An open source agent that fixes vulnerable npm dependencies in [ThunderID](https://github.com/thunder-id/thunderid).

ThunderID's CI fails as long as the repository has an open high or critical npm advisory. That blocks every pull request, even one that only fixes a typo. This agent finds the advisory, picks a fix, tests whether the fix breaks anything, and opens a pull request. The maintainers review it like any other contribution.

This is a separate project, not an official ThunderID repository.

## How it works

1. **Find.** It audits `main` and the release branches.
2. **Fix.** A coding agent picks the smallest change that removes all open advisories of a branch: a raised dependency, a refreshed lockfile or a narrow override.
3. **Test.** It installs the old and the new versions side by side, finds every package that now gets a version it was not written for, and runs that package with both. If a fix breaks something, it tries another one.
4. **Open a pull request.** If the agent is not sure about a fix, the pull request says what may break and how to test it.
5. **Follow up.** If ThunderID's CI fails, the agent reads the log and tries once more.

If every fix breaks something, the agent proposes to ignore the advisory, but only if the flaw cannot be exploited in ThunderID.

## What it cannot do

- It never merges.
- It can change only dependency versions, overrides, ignored advisories and exceptions to pnpm's release-age rule. [`guard.mjs`](src/guard.mjs) refuses everything else.
- Lockfile entries have to match the npm registry.
- Package code runs only in a sandbox and in a job without secrets. Install scripts never run.

## Try it

You need Node.js 24, Ruby, [pnpm](https://pnpm.io) and the [GitHub CLI](https://cli.github.com).

See what the agent would do for ThunderID right now. This only prints, and changes nothing:

```bash
node src/monitor.mjs --state state.json
```

Test whether a dependency change breaks something, in any pnpm workspace:

```bash
node src/compat.mjs --repo <checkout> --base <commit> --work <empty folder>
```

To run the whole agent with your own fork and model, see [Run your own copy](docs/run-your-own.md).

## Contributing

Issues and pull requests are welcome. If the agent opened a bad pull request, please [open an issue](https://github.com/sahandilshan/thunderid-dependency-agent/issues) with a link to it.

| File | What it does |
|---|---|
| [`src/plan.mjs`](src/plan.mjs) | Decides what each branch needs next |
| [`src/compat.mjs`](src/compat.mjs) | Compares the old and the new versions |
| [`src/guard.mjs`](src/guard.mjs) | Decides which changes are allowed |
| [`src/fix.mjs`](src/fix.mjs) | Prepares a run, checks its result and writes the pull request |
| [`prompt/fix.md`](prompt/fix.md) | Instructions for the coding agent |

Run the tests before you open a pull request. The project has no npm dependencies, so there is nothing to install:

```bash
npm test
```

## License

[Apache License 2.0](LICENSE)
