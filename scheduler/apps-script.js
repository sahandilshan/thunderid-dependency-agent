// Google Apps Script. Starts the monitor every 10 minutes, because GitHub starts scheduled workflows late or not at all.
// docs/run-your-own.md says how to set it up. Google emails the owner when a start fails.
const REPOSITORY = "sahandilshan/thunderid-dependency-agent";

/** Run this once. Running it again replaces the old trigger. */
function setUp() {
  startMonitor();
  for (const trigger of ScriptApp.getProjectTriggers()) if (trigger.getHandlerFunction() === "startMonitor") ScriptApp.deleteTrigger(trigger);
  ScriptApp.newTrigger("startMonitor").timeBased().everyMinutes(10).create();
}

function startMonitor() {
  const token = PropertiesService.getScriptProperties().getProperty("GITHUB_TOKEN");
  if (!token) throw new Error("Add the script property GITHUB_TOKEN first");
  const response = UrlFetchApp.fetch(`https://api.github.com/repos/${REPOSITORY}/actions/workflows/monitor.yml/dispatches`, {
    method: "post",
    contentType: "application/json",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    payload: JSON.stringify({ ref: "main" }),
    muteHttpExceptions: true,
  });
  const code = response.getResponseCode();
  if (code >= 300) throw new Error(`GitHub answered HTTP ${code}: ${response.getContentText().slice(0, 300)}`);
}
