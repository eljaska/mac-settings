import { serverUrl } from "./config.js";

const base = serverUrl;
const enc = encodeURIComponent;
const repoBase = (repo) => `/api/repos/${enc(repo)}`;

// kind is the server's error_kind, such as "head_drift" when a GitHub PR's head moved since it was imported.
export class KataError extends Error {
  constructor(status, message, kind = null) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

// No identity header: in trust-client mode the server acts as its --author, as for the browser.
async function request(method, path, body) {
  const options = { method };
  if (body !== undefined) {
    options.headers = { "content-type": "application/json" };
    options.body = JSON.stringify(body);
  }
  const url = await base();
  let response;
  try {
    response = await fetch(`${url}${path}`, options);
  } catch (e) {
    throw new KataError(0, `Can't reach kata at ${url}`);
  }
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    let kind = null;
    try {
      const json = await response.json();
      detail = json.error ?? detail;
      kind = json.error_kind ?? null;
    } catch {}
    throw new KataError(response.status, detail, kind);
  }
  if (response.status === 204) return null;
  return response.json();
}

const query = (params) => {
  const parts = Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => `${k}=${enc(v)}`);
  return parts.length ? `?${parts.join("&")}` : "";
};
const reviewBase = (repo, number) => `${repoBase(repo)}/reviews/${number}`;
const sessionBase = (repo, number, session) => `${reviewBase(repo, number)}/sessions/${enc(session)}`;

async function requestText(path) {
  const url = await base();
  let response;
  try {
    response = await fetch(`${url}${path}`);
  } catch (e) {
    throw new KataError(0, `Can't reach kata at ${url}`);
  }
  if (!response.ok) throw new KataError(response.status, `HTTP ${response.status}`);
  return response.text();
}

export const kata = {
  fileText: (repo, commit, path) => requestText(`${repoBase(repo)}/files${query({ commit, path })}`),
  repos: () => request("GET", "/api/repos"),
  reviews: (repo) => request("GET", `${repoBase(repo)}/reviews`),
  review: (repo, number, version = {}) => request("GET", `${reviewBase(repo, number)}${query({ patchset: version.patchset, compare: version.compare })}`),
  refreshReview: (repo, number) => request("POST", `${reviewBase(repo, number)}/refresh`, {}),
  archiveReview: (repo, number) => request("POST", `${reviewBase(repo, number)}/archive`),
  unarchiveReview: (repo, number) => request("DELETE", `${reviewBase(repo, number)}/archive`),
  deleteReview: (repo, number) => request("DELETE", reviewBase(repo, number)),
  // One commit's own diff, by commit id: the review's route takes a change id, which kata resolves to the change's
  // current commit, not the one an earlier patchset recorded.
  commitDiff: (repo, commit) => request("GET", `${repoBase(repo)}/browse/commits/${enc(commit)}/diff`),
  fileDiff: (repo, number, path, version = {}) =>
    request("GET", `${reviewBase(repo, number)}/file-diff${query({ path, ps: version.patchset, compare: version.compare })}`),

  startSession: (repo, number) => request("POST", `${reviewBase(repo, number)}/sessions`),
  publishSession: (repo, number, session) => request("POST", `${sessionBase(repo, number, session)}/publish`),
  // event is COMMENT, APPROVE or REQUEST_CHANGES; kata publishes the session and posts it to the PR together.
  publishToGithub: async (repo, number, session, event, body) => {
    const send = (name) => request("POST", `${sessionBase(repo, number, session)}/publish-github`, { event: name, body: body || undefined });
    if (event !== "REQUEST_CHANGES") return send(event);
    // Kata's parser wants REQUESTCHANGES (serde UPPERCASE); a build that fixes it may want GitHub's spelling instead.
    try {
      return await send("REQUESTCHANGES");
    } catch (e) {
      if (e.status !== 422) throw e;
      return send("REQUEST_CHANGES");
    }
  },

  // { connected, github_login, error }: whether gh is installed and signed in.
  githubStatus: () => request("GET", "/api/github/status"),
  // Creates the review for a PR link, or refreshes the one already imported: { repo_name, review }.
  importGithubPr: (url) => request("POST", "/api/github/import", { url }),
  discardSession: (repo, number, session) => request("POST", `${sessionBase(repo, number, session)}/discard`),

  createComment: (repo, number, session, input) => request("POST", `${sessionBase(repo, number, session)}/comments`, input),
  updateComment: (repo, number, session, comment, input) =>
    request("PUT", `${sessionBase(repo, number, session)}/comments/${enc(comment)}`, input),
  deleteComment: (repo, number, session, comment) => request("DELETE", `${sessionBase(repo, number, session)}/comments/${enc(comment)}`),
  createResponse: (repo, number, session, input) => request("POST", `${sessionBase(repo, number, session)}/responses`, input),
  deleteResponse: (repo, number, session, response) =>
    request("DELETE", `${sessionBase(repo, number, session)}/responses/${enc(response)}`),
};

// The next event from the server's stream (SSE "data:" line), or null when none came within the window.
// curl is killed as soon as one arrives, so nothing lingers between calls. With no event, curl's own status says
// why: 28 is the window running out, which is idle only if kata's 15s keepalives came; a silent window or any other
// status (7: can't connect, 22: an HTTP error) throws, so the caller backs off and reloads once kata answers again.
const WAIT_SECONDS = 280;
export async function nextEvent(exec) {
  const url = await base();
  // The address is an argument ($1), never part of the script: Bash would parse a quote in it as code.
  const script = `exec 3< <(exec curl -sN --fail --max-time ${WAIT_SECONDS} "$1/api/events"); pid=$!
got=0
while IFS= read -r line <&3; do got=1; case "$line" in data:*) echo "\${line#data: }"; kill $pid 2>/dev/null; exit 0;; esac; done
wait $pid; status=$?; [ $status -eq 28 ] && [ $got -eq 1 ] && exit 0; [ $status -eq 0 ] && exit 99; exit $status`;
  const result = await exec("bash", ["-c", script, "bash", url], { timeout: (WAIT_SECONDS + 10) * 1000 });
  const line = result.stdout.trim();
  if (!line) {
    if (result.code !== 0) throw new KataError(0, `Can't reach kata at ${url}`);
    return null;
  }
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// How many repos the server at url fronts; throws with what went wrong.
export async function checkServer(url) {
  let response;
  try {
    response = await fetch(`${url}/api/repos`);
  } catch {
    throw new KataError(0, `Can't reach kata at ${url}`);
  }
  if (!response.ok) throw new KataError(response.status, `${url} answered HTTP ${response.status}`);
  const repos = await response.json().catch(() => null);
  if (!Array.isArray(repos)) throw new KataError(0, `${url} doesn't look like kata serve`);
  return repos.length;
}

export function repoRoot(repo) {
  return repo.canonical_path.replace(/\/\.jj\/repo$/, "");
}

export function authorName(author) {
  return (author ?? "").replace(/\s*<[^>]*>\s*$/, "") || author || "";
}
