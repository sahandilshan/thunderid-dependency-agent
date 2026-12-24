// Reads pull requests, checks and branches from GitHub.
import { ciState } from "./plan.mjs";
import { config, gh, ghList, isRelease } from "./util.mjs";

const { upstream, fork, branchPrefix, trustedBots } = config;
const GHSA_IN_TEXT = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/gi;
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"];

// GitHub shows most members of an organization only as contributors to a reader from outside.
const KNOWN = [...TRUSTED, "CONTRIBUTOR"];

const ids = (text) => [...new Set((String(text ?? "").match(GHSA_IN_TEXT) ?? []).map((id) => `GHSA${id.slice(4).toLowerCase()}`))];

/** The hidden line at the end of a pull request description that says what the pull request fixes. */
export const marker = ({ advisories, verdict, packages }) => `<!-- security-fix-agent: ${advisories.join(",")} verdict=${verdict} packages=${packages.join(",")} -->`;

export function readMarker(body) {
  // The agent writes its marker last, so an earlier one is only quoted text.
  const found = [...String(body ?? "").matchAll(/<!--\s*security-fix-agent:([^>]*)-->/g)].at(-1);
  if (!found) return null;
  const value = (name) => found[1].match(new RegExp(`\\b${name}=(\\S*)`))?.[1] ?? "";
  return { advisories: ids(found[1]), verdict: value("verdict") || "works", packages: value("packages").split(",").filter(Boolean) };
}

/** The agent's own open pull request into a branch, the newest one: from the fork, with the marker, by a trusted account. */
export function ownPullRequest(open, branch) {
  const owner = fork.split("/")[0];
  return (
    open
      .filter((pr) => readMarker(pr.body) && pr.base === branch && pr.headRepo === fork && pr.head.startsWith(branchPrefix) && (pr.user === owner || TRUSTED.includes(pr.association)))
      .sort((a, b) => b.number - a.number)[0] ?? null
  );
}

/**
 * Why the agent may not replace a pull request's commit, or "". commits: [[author email, committer email], ...]. pushed is
 * what the agent remembers about its last push: {number, sha}.
 */
export function lockReason(pr, commits, email, pushed) {
  if (pr.user !== fork.split("/")[0]) return `@${pr.user} opened it`;
  if (pushed?.number === pr.number && pushed.sha && pushed.sha !== pr.sha) return "somebody changed it after the agent's last push";
  const ours = (item) => !email || String(item).toLowerCase() === email.toLowerCase();
  return commits.length === 1 && commits.flat().every(ours) ? "" : "it has commits by somebody else";
}

export function branches() {
  return ghList(`repos/${upstream}/branches?per_page=100`, ".[] | {name, sha: .commit.sha}").filter(({ name }) => name === "main" || isRelease(name));
}

export function openPullRequests() {
  return ghList(
    `repos/${upstream}/pulls?state=open&per_page=100`,
    '.[] | {number, draft, url: .html_url, created: .created_at, title: (.title // ""), body: (.body // ""), user: .user.login, association: .author_association, head: .head.ref, headRepo: (.head.repo.full_name // ""), sha: .head.sha, base: .base.ref}',
  );
}

const conflicts = (number) => gh(["api", `repos/${upstream}/pulls/${number}`, "--jq", ".mergeable_state"]).trim() === "dirty";

const checksOf = (sha) => ciState(ghList(`repos/${upstream}/commits/${sha}/check-runs?per_page=100`, ".check_runs[] | {name, status, conclusion, started: .started_at, completed: .completed_at, url: .html_url}"), { now: Date.now() });

/** The agent's pull request into a branch with its checks, or null. */
export function describeOwn(open, branch, email, last) {
  const pr = ownPullRequest(open, branch);
  if (!pr) return null;
  const commits = JSON.parse(gh(["api", `repos/${upstream}/pulls/${pr.number}/commits?per_page=100`, "--jq", "[.[].commit | [.author.email, .committer.email]]"]));
  const pushed = gh(["api", `repos/${upstream}/commits/${pr.sha}`, "--jq", ".commit.committer.date"]).trim();
  const { number, url, sha, head } = pr;
  return { number, url, sha, head, pushed, conflict: conflicts(pr.number), ...readMarker(pr.body), ci: checksOf(pr.sha), locked: lockReason(pr, commits, email, last) };
}

/**
 * Somebody else's open pull request that fixes every advisory of the branch, as {url, created, ci}, or null. One that leaves
 * an advisory open cannot be merged, because upstream's CI refuses it. Neither can a draft, one with a conflict or one whose
 * CI failed. It has to name
 * the advisories and change dependency files. Only people with an earlier contribution and known bots count, so a stranger
 * cannot hold the agent back.
 */
export function fixedElsewhere(open, branch, advisories) {
  const own = ownPullRequest(open, branch);
  const found = [];
  for (const pr of open) {
    if (pr.base !== branch || pr.number === own?.number || pr.draft) continue;
    if (!KNOWN.includes(pr.association) && !trustedBots.includes(pr.user)) continue;
    const named = readMarker(pr.body)?.advisories ?? ids(`${pr.title}\n${pr.body}`);
    if (!advisories.every((id) => named.includes(id))) continue;
    const files = gh(["api", "--paginate", `repos/${upstream}/pulls/${pr.number}/files?per_page=100`, "--jq", ".[].filename"]).split("\n");
    if (files.some((file) => /(^|\/)(pnpm-lock\.yaml|pnpm-workspace\.yaml|package\.json)$/.test(file))) {
      if (conflicts(pr.number)) continue;
      found.push({ url: pr.url, created: pr.created, ci: checksOf(pr.sha).state });
    }
  }
  return found.find((pr) => pr.ci === "passed") ?? found.find((pr) => pr.ci === "pending") ?? null;
}

/** The end of each failed job's log, for the agent to read. */
export function failureLogs(sha, token) {
  const checks = ghList(`repos/${upstream}/commits/${sha}/check-runs?per_page=100`, '.check_runs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | {id, name, app: .app.slug, summary: (.output.summary // "")}');
  return checks
    .slice(0, 6)
    .map((check) => {
      let text = check.summary;
      if (check.app === "github-actions") {
        try {
          const lines = gh(["api", `repos/${upstream}/actions/jobs/${check.id}/logs`], { token }).split("\n").map((line) => line.replace(/^\S+Z /, ""));
          const last = lines.findLastIndex((line) => line.includes("##[error]"));
          text = lines.slice(Math.max(0, last - 150), last < 0 ? undefined : last + 5).slice(-160).join("\n");
        } catch {
          text ||= "The log could not be read.";
        }
      }
      return `## ${check.name}\n\n${text}\n`;
    })
    .join("\n");
}
