import { exec, hc, home } from "herdr";

// A review's GitHub pull requests are looked up each time, never stored: from kata's github_pr (reviews imported
// from GitHub), the review's bookmark, and the PRs that contain its commits. Several reviews of the same code show
// the same PRs, and a review over a stack of branches shows one PR per branch, bottom first.
//
// Everything goes through the gh CLI, run outside the repo with --repo, so it never touches the local checkout.

const PR_FIELDS = [
  "number", "title", "url", "state", "isDraft", "baseRefName", "headRefName", "headRefOid",
  "mergeable", "mergeStateStatus", "statusCheckRollup",
].join(",");
// How far down the review's commits to look for a PR when its tip isn't on GitHub yet.
const COMMIT_LOOKUPS = 8;
const STACK_DEPTH = 6;

async function gh(args, cwd = home()) {
  let result;
  try {
    result = await exec("gh", args, { cwd, timeout: 30000 });
  } catch (e) {
    throw new Error(`Couldn't run gh: ${e.message ?? e}`);
  }
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim().split("\n")[0] || `gh ${args[0]} failed`);
  return result.stdout;
}
const ghJson = async (args, cwd) => JSON.parse(await gh(args, cwd));

// The GitHub repo the local repo pushes to, its default branch, and the merge method it allows.
export async function githubRepo(root) {
  const r = await ghJson(["repo", "view", "--json", "nameWithOwner,defaultBranchRef,rebaseMergeAllowed,squashMergeAllowed,mergeCommitAllowed"], root);
  const method = r.rebaseMergeAllowed ? "rebase" : r.squashMergeAllowed ? "squash" : r.mergeCommitAllowed ? "merge" : null;
  return { slug: r.nameWithOwner, base: r.defaultBranchRef?.name ?? "main", method };
}

const prView = (slug, number) => ghJson(["pr", "view", String(number), "--repo", slug, "--json", PR_FIELDS]);

async function openPrsForBranch(slug, branch) {
  const list = await ghJson(["pr", "list", "--repo", slug, "--head", branch, "--state", "open", "--json", "number"]);
  return list.map((p) => p.number);
}

// PRs whose branch contains the commit; none when GitHub doesn't have the commit.
async function prsWithCommit(slug, sha) {
  try {
    const list = await ghJson(["api", `repos/${slug}/commits/${sha}/pulls`]);
    return list.map((p) => p.number);
  } catch {
    return [];
  }
}

// The review's PRs, bottom of the stack first. `commits` are the review's latest commits, oldest first. `known` are
// PR numbers found before: GitHub can take a moment to link a just-merged PR to its commits, and it shouldn't vanish.
export async function findPullRequests(repo, manifest, commits, known = []) {
  const numbers = new Set(known);
  const pr = manifest.github_pr;
  if (pr && `${pr.owner}/${pr.repo}`.toLowerCase() === repo.slug.toLowerCase()) numbers.add(pr.number);
  if (manifest.bookmark) for (const n of await openPrsForBranch(repo.slug, manifest.bookmark)) numbers.add(n);
  if (!numbers.size) {
    for (const c of [...commits].reverse().slice(0, COMMIT_LOOKUPS)) {
      const found = await prsWithCommit(repo.slug, c.commit_id);
      if (found.length) {
        for (const n of found) numbers.add(n);
        break;
      }
    }
  }
  const prs = new Map();
  for (const n of numbers) prs.set(n, await prView(repo.slug, n));
  // A PR on another PR's branch: follow its base down until a PR targets the default branch.
  for (const start of [...prs.values()]) {
    let at = start;
    for (let depth = 0; at.state === "OPEN" && at.baseRefName !== repo.base && depth < STACK_DEPTH; depth++) {
      const below = (await openPrsForBranch(repo.slug, at.baseRefName))[0];
      if (below == null || prs.has(below)) break;
      at = await prView(repo.slug, below);
      prs.set(below, at);
    }
  }
  return orderStack([...prs.values()], repo.base);
}

// Bottom first: the PR on the default branch, then the one on its branch, and so on; the rest after.
function orderStack(prs, base) {
  const ordered = [];
  let branch = base;
  for (;;) {
    const next = prs.find((p) => !ordered.includes(p) && p.baseRefName === branch);
    if (!next) break;
    ordered.push(next);
    branch = next.headRefName;
  }
  return [...ordered, ...prs.filter((p) => !ordered.includes(p))];
}

// "none", "pending", "failing" or "passing" for a PR's checks.
export function checksState(pr) {
  const items = pr.statusCheckRollup ?? [];
  if (!items.length) return "none";
  const failed = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
  let pending = false;
  for (const c of items) {
    if (failed.has(c.conclusion) || failed.has(c.state)) return "failing";
    if ((c.__typename === "CheckRun" && c.status !== "COMPLETED") || c.state === "PENDING" || c.state === "EXPECTED") pending = true;
  }
  return pending ? "pending" : "passing";
}

const short = (sha) => (sha ?? "").slice(0, 8);

// Whether the review and GitHub agree: the top PR's head is the review's tip, and every open PR's head is one of
// the review's commits. Null when in sync, else what's wrong. Merging is never offered out of sync.
export function syncProblem(prs, review) {
  const open = prs.filter((p) => p.state === "OPEN");
  if (!open.length) return null;
  if (review.stale) return "Your branch moved since this patchset: take the new patchset first";
  const ids = new Set(review.commits.map((c) => c.commit_id));
  for (const pr of open) {
    if (!ids.has(pr.headRefOid)) {
      return `#${pr.number} on GitHub (${short(pr.headRefOid)}) has commits this review doesn't: push from here, or update the review`;
    }
  }
  const top = open[open.length - 1];
  if (top.headRefOid !== review.tip) return `GitHub is behind this review (${short(top.headRefOid)} vs ${short(review.tip)}): push ${top.headRefName}`;
  return null;
}

const MERGE_STATES = {
  BEHIND: (pr) => `Behind ${pr.baseRefName}`,
  BLOCKED: () => "Blocked by the branch's rules",
  DIRTY: (pr) => `Conflicts with ${pr.baseRefName}`,
  DRAFT: () => "Draft",
  UNKNOWN: () => "GitHub is still working out if it can merge",
  UNSTABLE: () => "Checks failing",
};

// Why this PR can't be merged now, or null. Only the bottom open PR of a stack is offered.
export function mergeBlocker(pr, prs, repo, sync) {
  if (pr.state === "MERGED") return "Merged";
  if (pr.state === "CLOSED") return "Closed";
  if (!repo.method) return "The repo allows no merge method";
  if (sync) return sync;
  const below = prs.find((p) => p.state === "OPEN" && p.headRefName === pr.baseRefName);
  if (below) return `Merge #${below.number} first`;
  if (pr.baseRefName !== repo.base) return `Targets ${pr.baseRefName}, not ${repo.base}`;
  if (pr.isDraft) return "Draft";
  const checks = checksState(pr);
  if (checks === "pending") return "Checks running";
  if (checks === "failing") return "Checks failing";
  if (pr.mergeable === "CONFLICTING") return `Conflicts with ${pr.baseRefName}`;
  const state = MERGE_STATES[pr.mergeStateStatus];
  return state ? state(pr) : null;
}

// Merges only if the PR's head is still `head`, so nothing pushed since the review was checked gets merged.
export async function mergePullRequest(repo, pr, head) {
  await gh(["pr", "merge", String(pr.number), "--repo", repo.slug, `--${repo.method}`, "--match-head-commit", head]);
}

// ---- Tidying up after a merge -------------------------------------------------

// The jj steps after a merge. GitHub rebased or squashed the commits onto the default branch with new ids. A rebase
// keeps jj's change ids, so the fetch alone usually moves everything on top; a squash doesn't, so the old commits
// are rebased with --skip-emptied, which drops the ones whose changes are already there.
export function cleanupTask({ repo, pr, root, tipChange, background }) {
  const lines = [
    `[kata] ${repo.slug}#${pr.number} (${pr.headRefName}) was merged into ${repo.base} on GitHub by ${repo.method}, so its commits are on ${repo.base} with new ids.`,
    `Tidy the local jj repo at ${root} (use jj only, never git, and don't push):`,
    `1. jj git fetch. jj often recognises the merged commits itself and moves what was on top onto ${repo.base}.`,
    `2. Check with jj log -r '${repo.base}@origin..visible_heads()'. Only if commits from ${pr.headRefName} (change ${tipChange} and below) are still there, off ${repo.base}, run: jj rebase -s 'roots(${repo.base}@origin..(${tipChange}::))' -d ${repo.base}@origin --skip-emptied`,
    `3. Resolve any conflicts, and delete local bookmarks left on commits that are now on ${repo.base} (jj bookmark delete).`,
  ];
  if (background) {
    lines.push(`End with one line: "CLEANUP DONE: <what changed>" or, if the person must step in, "CLEANUP BLOCKED: <why>".`);
  } else {
    lines.push(`If other branches in the stack have open PRs, tell me which need pushing.`);
  }
  return lines.join("\n");
}

// Whether a program can be run, asked once until forgetCommands. A missing one throws or exits 127, depending on how
// the host reports it.
const installed = new Map();
export function hasCommand(name, args = ["--version"], test = (result) => result.code === 0) {
  const key = `${name} ${args.join(" ")}`;
  if (!installed.has(key)) {
    installed.set(key, exec(name, args, { cwd: home(), timeout: 10000 }).then(test, () => false));
  }
  return installed.get(key);
}

export function forgetCommands() {
  installed.clear();
}

// One background cleanup per review at a time: the terminal's name says which review it's for.
export function cleanupName(repoName, number) {
  const slug = repoName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  const suffix = `-${number}`;
  return `bunkai-tidy-${slug}`.slice(0, 32 - suffix.length) + suffix;
}

async function hcJson(args) {
  const result = await hc([...args, "--json"]);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `hc ${args[0]} failed`);
  return JSON.parse(result.stdout);
}

// The terminal with this name, live or finished, or null.
export async function findTerminal(name) {
  const result = await hc(["get", name, "--json"]);
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

// Claude Code in print mode, in the repo, out of sight: it does the task, prints its answer and exits. It may run jj
// and edit files (for conflicts), nothing else.
export async function startCleanupAgent(name, root, task) {
  const started = await hcJson([
    "run", "--bg", "--no-parent", "--name", name, "--cwd", root,
    "--", "claude", "-p", task, "--permission-mode", "acceptEdits", "--allowedTools", "Bash(jj:*)", "Read", "Edit",
  ]);
  return started.address ?? started.terminal?.address ?? name;
}

// The outcome once the agent has exited: { done, text }. Its last CLEANUP line, else the end of its output.
export async function cleanupOutcome(address) {
  const terminal = await hcJson(["get", address]);
  if (terminal.state === "live") return null;
  const screen = await hc(["read", address, "--lines", "80"]);
  const lines = (screen.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const marked = [...lines].reverse().find((l) => /^CLEANUP (DONE|BLOCKED):/.test(l));
  const failed = terminal.exit_code != null && terminal.exit_code !== 0;
  if (marked) return { done: marked.startsWith("CLEANUP DONE:") && !failed, text: marked.replace(/^CLEANUP (DONE|BLOCKED):\s*/, "") };
  return { done: false, text: failed ? `exited with ${terminal.exit_code}: ${lines.slice(-1)[0] ?? ""}` : lines.slice(-1)[0] ?? "no output" };
}

// Ends the agent (if it's still running) and removes its terminal.
export async function removeTerminal(address) {
  await hc(["kill", address]).catch(() => null);
  await hc(["rm", address]).catch(() => null);
}
