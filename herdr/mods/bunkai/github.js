import { exec, home } from "herdr";

// A review's GitHub pull requests are looked up each time, never stored: from kata's github_pr (reviews imported
// from GitHub), the review's bookmark, and the PRs that contain its commits. Several reviews of the same code show
// the same PRs, and a review over a stack of branches shows one PR per branch, bottom first.
//
// Everything goes through the gh CLI, run outside the repo with --repo, so it never touches the local checkout.

const PR_FIELDS = [
  "number", "title", "url", "state", "isDraft", "baseRefName", "headRefName", "headRefOid",
  "mergeable", "mergeStateStatus", "statusCheckRollup", "isCrossRepository",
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

// The GitHub repo the local repo pushes to (`known`: an imported PR's owner/repo), its default branch and merge method.
export async function githubRepo(root, known = null) {
  const remotes = await githubRemotes(root);
  const slugs = [...new Set(remotes.map((r) => r.slug))];
  // Named outright, gh needs no Git checkout (a non-colocated jj workspace has none); else it picks from Git's remotes.
  const named = known ?? (slugs.length === 1 ? slugs[0] : null);
  const fields = "nameWithOwner,defaultBranchRef,rebaseMergeAllowed,squashMergeAllowed,mergeCommitAllowed";
  const r = named ? await ghJson(["repo", "view", named, "--json", fields]) : await ghJson(["repo", "view", "--json", fields], root);
  const method = r.rebaseMergeAllowed ? "rebase" : r.squashMergeAllowed ? "squash" : r.mergeCommitAllowed ? "merge" : null;
  // The jj remote whose URL is this repo (origin, or upstream in a fork's checkout), or null if none or several.
  const names = remotes.filter((x) => x.slug === r.nameWithOwner.toLowerCase()).map((x) => x.name);
  return { slug: r.nameWithOwner, base: r.defaultBranchRef?.name ?? "main", method, remote: names.length === 1 ? names[0] : null };
}

// https://github.com/o/r, ssh://git@github.com/o/r or git@github.com:o/r, with the host exactly github.com.
const GITHUB_URL = /^(?:(?:https?|ssh|git):\/\/(?:[^@/?#]+@)?github\.com(?::\d+)?\/|[^@/:]+@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i;

// The jj remotes on GitHub, as { name, slug } with the slug lowercased.
async function githubRemotes(root) {
  const result = await exec("jj", ["git", "remote", "list"], { cwd: root, timeout: 10000 }).catch(() => null);
  if (!result || result.code !== 0) return [];
  return result.stdout.split("\n").map((line) => line.trim().split(/\s+/)).flatMap(([name, url]) => {
    const match = GITHUB_URL.exec(url ?? "");
    return name && match ? [{ name, slug: match[1].toLowerCase() }] : [];
  });
}

const prView = (slug, number) => ghJson(["pr", "view", String(number), "--repo", slug, "--json", PR_FIELDS]);

// sameRepo: only PRs whose head is that branch of this repo, not a fork's branch of the same name.
async function openPrsForBranch(slug, branch, { sameRepo = false } = {}) {
  const list = await ghJson(["pr", "list", "--repo", slug, "--head", branch, "--state", "open", "--json", "number,isCrossRepository"]);
  return list.filter((p) => !sameRepo || !p.isCrossRepository).map((p) => p.number);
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
// PRs found before, kept so a just-merged one stays listed; they don't stand in for looking again.
export async function findPullRequests(repo, manifest, commits, known = []) {
  const numbers = new Set();
  const pr = manifest.github_pr;
  if (pr && `${pr.owner}/${pr.repo}`.toLowerCase() === repo.slug.toLowerCase()) numbers.add(pr.number);
  if (manifest.bookmark) for (const n of await openPrsForBranch(repo.slug, manifest.bookmark, { sameRepo: true })) numbers.add(n);
  if (!numbers.size) {
    for (const c of [...commits].reverse().slice(0, COMMIT_LOOKUPS)) {
      const found = await prsWithCommit(repo.slug, c.commit_id);
      if (found.length) {
        for (const n of found) numbers.add(n);
        break;
      }
    }
  }
  for (const n of known) numbers.add(n);
  const prs = new Map();
  for (const n of numbers) prs.set(n, await prView(repo.slug, n));
  // A PR on another PR's branch: follow its base down until a PR targets the default branch.
  for (const start of [...prs.values()]) {
    let at = start;
    for (let depth = 0; at.state === "OPEN" && at.baseRefName !== repo.base && depth < STACK_DEPTH; depth++) {
      const below = (await openPrsForBranch(repo.slug, at.baseRefName, { sameRepo: true }))[0];
      if (below == null || prs.has(below)) break;
      at = await prView(repo.slug, below);
      prs.set(below, at);
    }
  }
  return orderStack([...prs.values()], repo.base);
}

// Open PRs bottom first: the one on the default branch, then the one on its branch, and so on; the rest after.
// A merged PR can share a base with an open one, so it never picks the chain.
function orderStack(prs, base) {
  const ordered = [];
  let branch = base;
  for (;;) {
    const next = prs.find((p) => p.state === "OPEN" && !ordered.includes(p) && p.baseRefName === branch);
    if (!next) break;
    ordered.push(next);
    // A fork's head branch isn't one of this repo's, so nothing here can be based on it.
    if (next.isCrossRepository) break;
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

// Null when GitHub matches the review (top head is its tip, every open head one of its commits), else { text, push }.
export function syncProblem(prs, review) {
  const open = prs.filter((p) => p.state === "OPEN");
  if (!open.length) return null;
  if (review.stale) return { text: "Branch moved: take the new patchset", push: null };
  const push = open.filter((p) => !p.isCrossRepository).map((p) => p.headRefName);
  const ids = new Set(review.commits.map((c) => c.commit_id));
  const differs = open.find((pr) => !ids.has(pr.headRefOid));
  if (differs) return { text: `#${differs.number} on GitHub differs from this review`, push };
  const top = open[open.length - 1];
  if (top.headRefOid !== review.tip) return { text: `#${top.number} on GitHub is behind this review`, push };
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
  if (sync) return sync.text;
  const below = prs.find((p) => p.state === "OPEN" && p.number !== pr.number && !p.isCrossRepository && p.headRefName === pr.baseRefName);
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
// The PR as GitHub has it now.
export const pullRequest = (repo, number) => prView(repo.slug, number);

// MERGED, OPEN or CLOSED, as GitHub has it now.
export async function pullRequestState(repo, number) {
  return (await prView(repo.slug, number)).state;
}

export async function mergePullRequest(repo, pr, head) {
  await gh(["pr", "merge", String(pr.number), "--repo", repo.slug, `--${repo.method}`, "--match-head-commit", head]);
}

// ---- Tidying up after a merge -------------------------------------------------

// The jj steps after a merge. GitHub rebased or squashed the commits onto the default branch with new ids. A rebase
// keeps jj's change ids, so the fetch alone usually moves everything on top; a squash doesn't, so the old commits
// are rebased with --skip-emptied, which drops the ones whose changes are already there.
export function cleanupTask({ repo, pr, root, tipChange }) {
  const lines = [
    `[kata] ${repo.slug}#${pr.number} (${pr.headRefName}) was merged into ${repo.base} on GitHub by ${repo.method}, so its commits are on ${repo.base} with new ids.`,
    `Tidy the local jj repo at ${root} (use jj only, never git, and don't push):`,
    `1. jj git fetch --remote ${repo.remote}. jj often recognises the merged commits itself and moves what was on top onto ${repo.base}.`,
    `2. Check with jj log -r '${repo.base}@${repo.remote}..visible_heads()'. Only if commits from ${pr.headRefName} (change ${tipChange} and below) are still there, off ${repo.base}, run: jj rebase -s 'roots(${repo.base}@${repo.remote}..(${tipChange}::))' -d ${repo.base}@${repo.remote} --skip-emptied`,
    `3. Resolve any conflicts, and delete local bookmarks left on commits that are now on ${repo.base} (jj bookmark delete).`,
  ];
  lines.push(`If other branches in the stack have open PRs, tell me which need pushing.`);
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
