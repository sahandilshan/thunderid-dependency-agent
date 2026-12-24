# ThunderID dependency agent

This agent keeps the npm dependencies of [ThunderID](https://github.com/thunder-id/thunderid) free of known high and critical vulnerabilities. It finds an advisory, picks a fix, tests whether the fix breaks anything, and opens a pull request. A maintainer reviews and merges it.

It is not an official ThunderID tool.

## What happens when an advisory appears

1. **Find.** The [monitor](.github/workflows/monitor.yml) audits `main` and every release branch.
2. **Fix.** The [fix workflow](.github/workflows/fix.yml) starts at once, because an open advisory fails the CI of every pull request. It handles all open advisories of a branch in one pull request, because CI also fails while one of them is left. `main` goes first. If a new advisory appears later, the agent adds the fix to its open pull request.
3. **Test.** The agent finds every package that now gets a version it was not written for, and runs that package with the old and the new version. If a fix breaks something, it tries another one.
4. **Decide.**

   | Test result | What the agent does |
   |---|---|
   | It works | Opens a pull request |
   | Not sure | Opens a pull request with a warning about what may break and how to test it |
   | Every fix breaks something, and the flaw cannot be exploited | Opens a pull request that ignores the advisory, with the reasons |
   | Every fix breaks something, and the flaw can be exploited | Asks a person |

5. **CI.** ThunderID's own CI builds the product and runs the integration and browser tests. If it fails, the agent reads the log and tries once more.
6. **Release branches.** They start when `main` has its pull request. They reuse that fix, and each one is tested on its own.
7. **Message.** A chat message says when the pull request for `main` can be merged. The release branches share a second one.

The agent works on an advisory again only when something changed, such as a new fixed version. If a person closes its pull request without merging it, the agent says so once and leaves the advisory alone until then.

## Safety

- The agent never merges.
- It can change only dependency versions, overrides, audit ignores and release-age exceptions. An exception is possible only for a vulnerable package and what it needs, and only when no older version would do. [`guard.mjs`](src/guard.mjs) refuses everything else, such as scripts, new direct dependencies or other settings.
- New lockfile entries are compared with the npm registry: their checksums, and the dependencies they declare.
- The model runs in a sandbox that reaches only the npm registry and GitHub's public API. The packages it tests run in that sandbox too.
- The change is checked again on clean machines. The job that runs package code there has no secrets. Install scripts never run.

## Set it up

Set `upstream` and `fork` in [`config.json`](config.json) and `UPSTREAM` in [`fix.yml`](.github/workflows/fix.yml), then add these under **Settings > Secrets and variables > Actions**:

| Secret | What it is |
|---|---|
| `MODEL_API_KEY` | Key for an OpenAI-compatible model |
| `MODEL_ENDPOINT` | Full URL of its Responses API |
| `MODEL_NAME` | Model or deployment name |
| `FORK_TOKEN` | Pushes branches to the fork. Needs write access to contents and workflows |
| `PR_TOKEN` | Classic token of the fork's owner with `public_repo`. Opens pull requests and reads CI logs |
| `GIT_NAME`, `GIT_EMAIL` | Author of the commits and of their sign-off |
| `LOG_MASKS` | Optional. Comma-separated words to hide in the public logs, such as the region of the model |
| `CHAT_WEBHOOK` | Optional. Google Chat webhook |

The agent does nothing until the variable `ENABLED` is `true`. Before that, the monitor only prints what it would do, and you can start the fix workflow by hand as a dry run.

### Start the monitor on time

GitHub starts scheduled workflows late, or not at all when it is busy. [`scheduler/apps-script.js`](scheduler/apps-script.js) starts the monitor every 10 minutes from Google Apps Script instead:

1. Create a project at [script.google.com](https://script.google.com) and paste the file into it.
2. Under **Project Settings > Script Properties**, add `GITHUB_TOKEN`: a fine-grained token for this repository only, with **Actions: Read and write**.
3. Run `setUp` once.

## Settings

[`config.json`](config.json) holds the retry times, the limit of runs in a day, and the checks that CI must pass.

## Work on it

It needs Node.js 24, Ruby and pnpm, and has no npm dependencies.

```bash
npm test
```

To test a dependency change in any pnpm workspace:

```bash
node src/compat.mjs --repo <checkout> --base <commit> --work <empty folder>
```

## License

[Apache License 2.0](LICENSE)
