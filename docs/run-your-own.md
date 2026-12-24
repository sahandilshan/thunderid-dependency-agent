# Run your own copy

The agent runs in GitHub Actions. It pushes its fixes to your fork of ThunderID and opens pull requests from there.

## Set it up

1. Fork this repository and [ThunderID](https://github.com/thunder-id/thunderid). Turn on the workflows on the **Actions** tab of your copy of this repository.
2. Set `fork` in [`config.json`](../config.json) to your ThunderID fork.
3. Add these under **Settings > Secrets and variables > Actions**:

   | Secret | Value |
   |---|---|
   | `MODEL_API_KEY` | API key of a model that supports the OpenAI Responses API |
   | `MODEL_ENDPOINT` | Full URL of that API, ending in `/responses`, such as `https://api.openai.com/v1/responses` |
   | `MODEL_NAME` | Name of the model |
   | `FORK_TOKEN` | Fine-grained token for your ThunderID fork with **Contents** and **Workflows** set to **Read and write** |
   | `PR_TOKEN` | Classic token with the `public_repo` scope |
   | `GIT_NAME`, `GIT_EMAIL` | Author of the commits and their sign-off |
   | `CHAT_WEBHOOK` | Optional. A Google Chat webhook that gets a message when a pull request opens and when it can be merged |
   | `LOG_MASKS` | Optional. Comma-separated words to hide in the workflow logs |

4. Start the **Fix** workflow by hand. It is a dry run by default: it does everything except pushing and opening a pull request. The result is on the page of the run.
5. Set the variable `ENABLED` to `true`. Until then, the monitor only prints what it would do.

## Start it on time

GitHub often starts scheduled workflows late, and switches them off after 60 days without activity in the repository. So [`schedule.yml`](../.github/workflows/schedule.yml) is only a backup. Any scheduler that can call the GitHub API can start the monitor, which GitHub never switches off, because it has no schedule itself. [`scheduler/apps-script.js`](../scheduler/apps-script.js) is an example for Google Apps Script:

1. Paste it into a new project at [script.google.com](https://script.google.com) and set `REPOSITORY` to your copy.
2. Under **Project Settings > Script Properties**, add `GITHUB_TOKEN`: a fine-grained token for your copy only, with **Actions** set to **Read and write**.
3. Run `setUp` once.

## Use it for another project

Set `upstream` in [`config.json`](../config.json) and `UPSTREAM` in [`fix.yml`](../.github/workflows/fix.yml). The project has to be a pnpm workspace. [`prompt/fix.md`](../prompt/fix.md) and the names of the CI checks in `config.json` are written for ThunderID, so adapt them too.
