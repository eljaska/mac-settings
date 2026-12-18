import { View, div } from "gpui-kit";
import {
  v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle, TextareaState, Textarea, TextView, InputState, Input,
} from "gpui-base";
import {
  props, panes, focused, spaces, theme, settings, run, checking, knownAgents, exec, shared, setShared, openOverlay, closeOverlay,
  window, nextCommand,
} from "herdr";
import { kata, repoRoot, authorName, nextEvent } from "./api.js";
import { HEADER_PRESS, MOD, RESTART, StatusBar, newKey, refreshPanes } from "./bar.js";
import { Settings, openSettings } from "./settings.js";
import { Setup } from "./setup.js";
import { readState, updateState } from "./state.js";
import {
  reviewRows, threadsByFile, resolution, expandChange, revealGaps, warmRows, CARD_ACTIONS, CARD_INDENT, COMPOSER, COMPOSER_TOP, LINE_HEIGHT,
  REVEAL_STEP, SPLIT_CARD_INDENT,
} from "./rows.js";
import { buildTree, orderedFiles, treeRows } from "./tree.js";
import {
  agentsInSpace, checkLabel, isListening, labelsByAgent, moveAgent, processRunning, queueMessage, reviewKey, setLabel, UNASSIGNED,
} from "./agents.js";
import {
  FLAGS, FLAG_COLORS, FLAG_LABELS, RESOLUTION_LABELS, STATUS_LETTERS, statusColor, busy, button, chip, diffColors,
  onCommandEnter,
} from "./ui.js";
import {
  checksState, cleanupTask, findPullRequests, githubRepo, hasCommand, mergeBlocker, mergePullRequest, pullRequest,
  pullRequestState, syncProblem,
} from "./github.js";

// Unique to this load of the module: a hot reload loads it again.
const BUILD = `${Date.now()}-${Math.random()}`;
// Roughly one monospace character at the diff's 11px text, for how far the code can scroll sideways.
const CHAR_WIDTH = 6.7;
const MENU = "bunkai.menu";
const MENU_CLOSED = "bunkai.menu-closed";
// A click outside a popup closes it and still reaches the list; one landing this soon after is that click.
const MENU_CLICK_GRACE_MS = 700;
// The sidebar's width: dragged by the divider beside it, the same in every review pane, kept in shared state.
const SIDEBAR_WIDTH = 280;
const SIDEBAR_MIN = 220;
const SIDEBAR_SHARED = "bunkai.sidebar-width";
// Where side by side splits, as the left half's share of the diff's width.
const SPLIT_SHARED = "bunkai.split-ratio";
const SPLIT_RANGE = [0.15, 0.85];
// { collapsed: [section], heights: { section: px } } for the sidebar's sections, the same in every pane.
const SECTIONS_SHARED = "bunkai.sidebar-sections";
// The tallest Agents and Commits get without a drag, and the least a drag leaves for Files.
const SECTION_HEIGHTS = { agents: 200, commits: 220 };
const FILES_MIN = 120;
const DIVIDER_WIDTH = 5;
const DIFF_FETCHES = 6;
const reviewLabel = (repo, number) => `${repo}#${number}`;
const sameReview = (a, b) => Boolean(a && b && a.repo === b.repo && a.review === b.review);
const livePanes = () => new Set(panes().map((p) => p.pane));
const spaceOfTab = (tab) => spaces().find((s) => s.tabs.some((t) => t.id === tab)) ?? null;
const mono = () => settings().font_family ?? "JetBrains Mono";
// Event positions and measured sizes are window px; row heights, card sizes and scroll offsets are layout px.
const zoom = () => Number(settings().zoom) || 1;
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
// While a PR's checks run, or GitHub hasn't worked out whether it can merge, look again this often.
const GITHUB_RECHECK_MS = 30000;
// How long a PR waiting in a merge queue is followed before the tidy-up is left to the person.
const MERGE_QUEUE_LIMIT_MS = 60 * 60 * 1000;
// One review's GitHub section: what was found, and any merge or tidy-up in progress.
const githubState = (target) => ({ for: target, gen: 0, loading: false, repo: null, root: null, prs: null, review: null, error: null,
  confirm: null, merging: null, note: null, cleanup: null });

const confirming = (g, pr) =>
  g.confirm?.number === pr.number && g.confirm.head === pr.headRefOid && g.confirm.base === pr.baseRefName;

// What a publish holds, for the note to agents: "2 new comments and 1 reply"; null when it's only resolutions.
function publishedSummary(drafts) {
  const comments = drafts?.comments?.length ?? 0;
  const replies = (drafts?.responses ?? []).filter((r) => (r.body ?? "").trim()).length;
  const parts = [];
  if (comments) parts.push(plural(comments, "new comment"));
  if (replies) parts.push(plural(replies, "reply", "replies"));
  return parts.length ? parts.join(" and ") : null;
}

const piecesText = (list) => (list ?? []).map((p) => p.text).join("");
// What a row says, for search.
function rowText(row) {
  switch (row.kind) {
    case "file":
      return row.file;
    case "line":
      return piecesText(row.pieces);
    case "split":
      return `${piecesText(row.left?.pieces)}\n${piecesText(row.right?.pieces)}`;
    case "thread":
    case "marker":
      return [row.thread.comment.body, ...row.thread.responses.map((r) => r.body)].filter(Boolean).join("\n");
    default:
      return "";
  }
}

const SYNTAX_COLORS = {
  keyword: (t) => t.ansi5,
  literal: (t) => t.ansi3,
  string: (t) => t.ansi2,
  comment: (t) => t.dim,
  number: (t) => t.ansi3,
  annotation: (t) => t.ansi3,
  type: (t) => t.ansi6,
  constant: (t) => t.ansi3,
  function: (t) => t.ansi4,
};

export default class Bunkai extends View {
  init(_props, cx) {
    const given = props() ?? {};
    // A right-click menu is a popup copy of this mod; it only lists the pane's actions and hands the pick back.
    this.menu = given.menu ?? null;
    if (this.menu) return;
    if (given.settings) {
      this.settings = new Settings(cx);
      return;
    }
    if (given.bar) {
      this.bar = new StatusBar();
      if (!checking()) this.startTimers(cx);
      return;
    }
    this.key = given.key ?? null;
    this.companion = given.terminal ? { folder: given.folder ?? null } : null;
    this.current = given.repo && given.review ? { repo: given.repo, review: Number(given.review) } : null;
    this.pane = null;
    this.tab = null;
    this.space = null;
    this.identifyAttempts = 0;
    this.identifying = false;
    this.scroll = VirtualListScrollHandle.new();
    this.listening = 0;
    this.restartSeen = shared(RESTART) ?? null;
    this.pressSeen = shared(HEADER_PRESS)?.at ?? null;
    this.resetPane();
    if (checking()) return;
    this.startTimers(cx);
    this.identify(cx);
  }

  // Everything a pane holds besides which pane and review it is: what a refresh starts over.
  resetPane() {
    this.mode = "loading";
    this.width = 1000;
    this.error = null;
    this.notice = null;
    // A write still running when the pane restarts keeps its hold: only the write that took it lets it go.
    this.busy ??= null;
    this.repos = null;
    this.repo = null;
    this.reviews = new Map();
    this.choosingRepo = false;
    this.showArchived = false;
    this.openHere = new Map();
    this.importInput = InputState.new({ placeholder: "Paste a pull request link" });
    this.importInput.on("submit", (_e, cx) => this.importPr(cx));
    this.importing = false;
    this.importError = null;
    this.githubStatus = null;
    this.verdictInput = InputState.new({ placeholder: "What needs to change" });
    this.verdictInput.on("submit", (_e, cx) => this.requestChanges(cx));
    this.requesting = false;
    this.moving = new Set();
    this.showOtherAgents = false;
    this.tellAgents = true;
    this.postToGithub = true;
    this.adopting = new Set();
    this.openInSpace = null;
    this.reconciled = null;
    this.unified = false;
    this.scrollX = 0;
    this.showSummary = true;
    this.patchset = null;
    this.compare = null;
    this.choosingPatchset = false;
    this.searchOpen = false;
    this.searchInput = null;
    this.searchQuery = "";
    this.matches = [];
    this.matchAt = -1;
    this.viewMode = "both";
    this.statuses = new Set(["draft", "open", "resolved"]);
    this.flags = new Set(["must-do", "suggestion", "question"]);
    this.diffWidth = 0;
    this.sidebarDrag = null;
    this.pressX = 0;
    this.github = githubState(null);
    this.resetReview();
  }

  // Timers and loops die with the code version that started them (a hot reload), so start them once per version.
  startTimers(cx) {
    if (this.timersBuild === BUILD) return;
    this.timersBuild = BUILD;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "refresh") refreshPanes();
        else if (command === "settings") openSettings();
        else this.bar?.command(command);
        cx.notify();
      }
    });
    if (this.bar) return;
    // The list tells us which rows it drew, not where it scrolled; check that a few times a second for the current file.
    cx.timer.every(200, (cx) => this.followScroll(cx));
  }

  // cx.notify() throws during render, and a task spawned there starts running before render returns; the await
  // moves fn past it.
  afterRender(cx, fn) {
    cx.spawn(async (cx) => {
      await null;
      fn(cx);
      cx.notify();
    });
  }

  // The first time a "New review tab" pane is known, it opens the agent's terminal to its right.
  openCompanion() {
    const companion = this.companion;
    this.companion = null;
    if (!companion || !this.tab || panes().filter((p) => p.tab === this.tab).length !== 1) return;
    run("pane.focus", { pane: this.pane });
    run("terminal.open", { place: "right", ...(companion.folder ? { folder: companion.folder } : {}) });
  }

  // "Refresh bunkai panes": fresh state and the current code, same pane and review. A hot reload swaps a pane's
  // code but keeps its state, so this is how panes pick up a new version of the mod without being reopened.
  restart(cx) {
    const current = this.current;
    this.listening = (this.listening ?? 0) + 1;
    this.resetPane();
    this.current = current;
    this.startTimers(cx);
    if (!this.pane) {
      this.identifyAttempts = 0;
      this.identify(cx);
    } else if (current) {
      this.load(cx);
    } else {
      this.openPicker("empty", cx);
    }
  }

  resetReview() {
    this.view = null;
    this.awaitingView = false;
    this.drift = null;
    this.scrollX = 0;
    this.expanded = new Map();
    this.reveals = new Map();
    this.changes = new Map();
    this.files = [];
    this.tree = null;
    this.threads = { byFile: new Map(), all: [] };
    this.rows = [];
    this.rowIndex = new Map();
    this.rowsFor = null;
    this.uiVersion = 0;
    this.collapsed = new Set();
    this.collapsedFolders = new Set();
    this.openTops = new Set();
    this.scope = null;
    this.scopeLoading = null;
    this.commitDiffs = new Map();
    this.expanded = new Map();
    this.reveals = new Map();
    this.currentFile = null;
    this.visibleStart = 0;
    this.drawer = null;
    this.composer = null;
    this.replying = null;
    this.replyInput = null;
    this.thread = null;
    this.shiftPressed = false;
    this.confirmDiscard = false;
    this.confirmDelete = false;
  }

  // A copy can't ask which pane it is: find its record by key, else claim the bunkai pane in the focused tab.
  // A copy only starts once its tab is shown, so that tab is focused when this runs. A just-made pane can be
  // missing from panes() on the first try, so render retries a few times as Herdr's data catches up.
  identify(cx) {
    this.identifying = true;
    this.identifyAttempts += 1;
    const here = focused();
    const candidates = panes().filter((p) => p.mod === MOD && p.tab === here?.tab);
    const first = this.mode === "loading";
    cx.spawn(async (cx) => {
      const shown = this.current;
      try {
        const { state } = await readState();
        let entry = this.key ? Object.entries(state.panes).find(([, record]) => record.key === this.key) : null;
        if (!entry && candidates.length === 1) {
          const record = state.panes[candidates[0].pane];
          if (!record || !record.key || record.key === this.key) entry = [candidates[0].pane, record ?? null];
        }
        if (entry) {
          const [pane, record] = entry;
          this.pane = pane;
          this.tab = panes().find((p) => p.pane === pane)?.tab ?? record?.tab ?? null;
          this.space = spaceOfTab(this.tab)?.id ?? record?.space ?? null;
          if (record && "review" in record) this.current = record.review;
          // A pane made with a review (Open review, bunkai open) takes it only if no other pane has it meanwhile.
          if (this.current && !sameReview(record?.review, this.current)) {
            const owner = await this.takeHere(this.current.repo, this.current.review).catch((e) => ({ taken: false, error: e }));
            if (!owner.taken) {
              if (owner.tab) run("tab.select", { id: owner.tab });
              if (owner.error) this.pickerNotice = `Couldn't open ${reviewLabel(this.current.repo, this.current.review)}: ${owner.error.message ?? owner.error}`;
              this.current = null;
            }
          }
          await this.persist();
          this.notice = null;
          this.openCompanion();
        }
      } catch (e) {
        this.notice = `Couldn't record this pane: ${e}`;
      }
      this.identifying = false;
      if (!this.pane && this.identifyAttempts >= 5) this.notice ??= "Couldn't tell which pane this is; changes here won't be remembered";
      if (first || !sameReview(shown, this.current)) {
        if (this.current) this.load(cx);
        else this.openPicker("empty", cx);
      } else if (this.pane) {
        this.rename();
      }
      cx.notify();
    });
  }

  async persist() {
    if (!this.pane) return;
    const record = { key: this.key, space: this.space, tab: this.tab, review: this.current };
    await updateState((state) => {
      state.panes[this.pane] = record;
    });
  }

  rename() {
    if (!this.tab) return;
    const tab = spaceOfTab(this.tab)?.tabs.find((t) => t.id === this.tab);
    let name = "";
    if (this.current && this.view) {
      const title = this.view.manifest.name ?? "";
      name = `${reviewLabel(this.current.repo, this.current.review)} · ${title.length > 48 ? `${title.slice(0, 47)}…` : title}`;
    }
    if (tab && (name ? tab.name !== name : tab.named)) run("tab.rename", { id: this.tab, name });
  }

  // ---- Loading -------------------------------------------------------------

  load(cx) {
    this.loadGeneration = (this.loadGeneration ?? 0) + 1;
    const target = this.current;
    // Another patchset of the same review keeps a comment being written, closed, for the next line clicked.
    const kept = sameReview(this.loadedFor, target) && this.composer && !this.composer.editing ? this.composer : null;
    this.loadedFor = target;
    this.mode = "review";
    this.error = null;
    this.resetReview();
    if (kept && kept.input.value().trim()) {
      this.composer = kept;
      this.notice = "Your comment is kept: click a line to place it";
    }
    if (!sameReview(this.github.for, target)) {
      this.github.gen += 1;
      this.github = githubState(target);
    }
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const asked = this.version();
        const ticket = (this.viewTicket = (this.viewTicket ?? 0) + 1);
        const view = await kata.review(target.repo, target.review, asked);
        if (!this.stillWanted(target, asked, ticket)) return;
        this.setView(view);
        this.rename();
        this.fetchDiffs(target, cx);
        this.listen(target, view.manifest.review_id, cx);
        if (this.githubOutdated()) this.refreshGithub(cx);
        if (!this.repos) this.repos = await kata.repos().catch(() => null);
      } catch (e) {
        if (sameReview(this.current, target)) this.fail(e, cx);
      }
      cx.notify();
    });
  }

  // Which patchset to show and what to compare it to; null means the latest, and the base.
  version() {
    return { patchset: this.patchset ?? undefined, compare: this.compare ?? undefined };
  }

  // Whether a response asked for with this review and version is still for what's selected: one that arrives after
  // another patchset was picked would replace the view under the new selection.
  // Each request also takes a ticket, so of two that both asked for the latest, only the newer one is applied.
  stillWanted(target, asked, ticket) {
    const now = this.version();
    return ticket === this.viewTicket && sameReview(this.current, target)
      && now.patchset === asked.patchset && now.compare === asked.compare;
  }

  latestPatchset() {
    return this.view?.manifest.current_patchset ?? 1;
  }

  // Comments go on the latest patchset's endpoints only, as in the web UI's cumulative view.
  writable() {
    return this.patchset == null && this.compare == null && !this.awaitingView;
  }

  // Session actions and verdicts cover every draft and the PR's live head, so only the latest patchset offers them.
  sessionBlocked() {
    if (this.awaitingView) return this.awaitingView;
    return this.writable() ? null : "the latest patchset";
  }

  // A verdict is on code the pane showed: the full latest diff, which kata may be unable to produce.
  verdictBlocked() {
    const blocked = this.sessionBlocked();
    if (blocked) return `Approve from ${blocked}`;
    if (this.view?.diff_unavailable) return "No diff to approve";
    const hunks = this.hunksProblem();
    return hunks && `Approve once ${hunks}`;
  }

  // Whether every file shown has its hunks: null, or what's still missing.
  hunksProblem() {
    if (this.scopeLoading) return "the commit loads";
    const loaded = this.scope ? this.scope.changes : this.changes;
    let pending = false;
    for (const file of this.files) {
      const change = loaded.get(file.path);
      if (change?.error) return "every file loads (click a failed one to retry)";
      if (!change) pending = true;
    }
    return pending ? "the diff loads" : null;
  }

  // Merging ships the review's latest tip, so it's offered only where that's what the pane shows.
  mergeViewBlocked() {
    const blocked = this.sessionBlocked();
    if (blocked) return `Merge from ${blocked}`;
    if (this.view?.diff_unavailable) return "No diff to merge from";
    const hunks = this.hunksProblem();
    return hunks && `Merge once ${hunks}`;
  }

  selectVersion(patchset, compare, cx) {
    this.patchset = patchset === this.latestPatchset() ? null : patchset;
    this.compare = compare != null && compare < (patchset ?? this.latestPatchset()) ? compare : null;
    this.choosingPatchset = false;
    this.load(cx);
  }

  setView(view) {
    const patchsetChanged = this.view && view.manifest.current_patchset !== this.view.manifest.current_patchset;
    // Cached hunks belong to the diff's endpoints, not its patchset number, which can stay the same while they move.
    const endpointsChanged = this.view && (view.diff.base !== this.view.diff.base || view.diff.tip !== this.view.diff.tip);
    if (patchsetChanged || endpointsChanged) this.changes = new Map();
    this.view = view;
    this.awaitingView = false;
    // New endpoints move lines: a file expanded or lines revealed on the old ones would show its rows and numbers.
    if (patchsetChanged) {
      this.scope = null;
      this.scopeLoading = null;
      this.pendingCommit = null;
      this.commitDiffs = new Map();
    }
    if (patchsetChanged || endpointsChanged) {
      this.expanded = new Map();
      this.reveals = new Map();
      this.parkComposer(patchsetChanged ? "A new patchset came in" : "The diff changed");
    }
    this.derive();
  }

  // Files, tree and thread placement for what's shown: the whole review, or one commit of it.
  derive() {
    const view = this.view;
    const scope = this.scope;
    let files = view.diff.files;
    let endpoints = { scoped: false };
    if (scope) {
      const counts = new Map((scope.commit.changed_files ?? []).map((f) => [f.path, f]));
      files = scope.diff.files.map((f) => ({ ...f, added: counts.get(f.path)?.added ?? f.added, removed: counts.get(f.path)?.removed ?? f.removed }));
      endpoints = { scoped: true, base: scope.diff.base_commit, tip: scope.diff.tip_commit, baseChange: scope.diff.base_change, tipChange: scope.diff.tip_change };
    }
    this.tree = buildTree(files);
    this.files = orderedFiles(this.tree);
    this.threads = threadsByFile(view, endpoints);
    if (this.thread && !this.threads.all.some((t) => t.comment.comment_id === this.thread)) this.closeDrawerState();
    if (!this.files.some((f) => f.path === this.currentFile)) this.currentFile = this.files[0]?.path ?? null;
    this.bump();
  }

  // Fetched hunks for what's shown, with files expanded to their full contents swapped in, and the lines around
  // hunks that the expanders revealed. Each result is kept per change, so a file's highlighting isn't redone.
  // A fetched file's slow row work, done between renders on the object activeChanges hands the rows (not inside one).
  warmChange(change, status) {
    let shown = change;
    if (change?.hunks && status !== "added" && status !== "deleted") {
      this.revealed ??= new WeakMap();
      let cached = this.revealed.get(change);
      if (!cached) {
        cached = { key: "", result: revealGaps(change, null, null) };
        this.revealed.set(change, cached);
      }
      shown = cached.result;
    }
    if (shown?.hunks) warmRows(shown);
  }

  activeChanges() {
    const base = this.scope ? this.scope.changes : this.changes;
    const scope = this.scope?.commit.change_id ?? null;
    const out = new Map(base);
    for (const [path, entry] of this.expanded) {
      if (entry.scope === scope && entry.change) out.set(path, entry.change);
    }
    this.revealed ??= new WeakMap();
    const status = new Map(this.files.map((f) => [f.path, f.status]));
    for (const [path, change] of out) {
      // An added or deleted file's one hunk is the whole file.
      if (!change?.hunks || status.get(path) === "added" || status.get(path) === "deleted") continue;
      const entry = this.reveals.get(path);
      const reveal = entry?.scope === scope ? entry : null;
      const key = reveal ? `${reveal.text != null}|${JSON.stringify([...reveal.gaps])}` : "";
      const cached = this.revealed.get(change);
      if (cached?.key === key) {
        out.set(path, cached.result);
        continue;
      }
      const result = revealGaps(change, reveal?.text ?? null, reveal?.gaps ?? null);
      this.revealed.set(change, { key, result });
      out.set(path, result);
    }
    return out;
  }

  // An expander's press: more of the hidden lines above or below a hunk, or all of them. The file's text is
  // fetched on the first press; until it arrives the press is remembered and the rows stay as they were.
  revealLines(path, gap, dir, cx) {
    const scope = this.scope?.commit.change_id ?? null;
    let entry = this.reveals.get(path);
    if (!entry || entry.scope !== scope) {
      entry = { scope, gaps: new Map(), text: null, loading: false };
      this.reveals.set(path, entry);
    }
    const shown = { up: 0, down: 0, ...entry.gaps.get(gap) };
    if (dir === "all") shown.down = 1e9;
    else if (dir === "up") shown.up += REVEAL_STEP;
    else shown.down += REVEAL_STEP;
    entry.gaps.set(gap, shown);
    this.bump();
    cx.notify();
    if (entry.text != null || entry.loading) return;
    entry.loading = true;
    const target = this.current;
    const commit = this.scope ? this.scope.diff.tip_commit : this.view.diff.tip;
    cx.spawn(async (cx) => {
      try {
        const text = await kata.fileText(target.repo, commit, path);
        if (this.reveals.get(path) === entry) entry.text = text;
      } catch (e) {
        this.reveals.delete(path);
        this.notice = e.message;
      }
      entry.loading = false;
      this.bump();
      cx.notify();
    });
  }

  isExpanded(path) {
    return this.expanded.get(path)?.scope === (this.scope?.commit.change_id ?? null);
  }

  toggleExpand(file, cx) {
    if (this.isExpanded(file.path)) {
      this.expanded.delete(file.path);
      this.bump();
      cx.notify();
      return;
    }
    const scope = this.scope?.commit.change_id ?? null;
    const commit = this.scope ? this.scope.diff.tip_commit : this.view.diff.tip;
    const target = this.current;
    const entry = { scope, change: null };
    this.expanded.set(file.path, entry);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const text = await kata.fileText(target.repo, commit, file.path);
        const change = (this.scope ? this.scope.changes : this.changes).get(file.path);
        if (change && this.expanded.get(file.path) === entry) entry.change = expandChange(change, text);
      } catch (e) {
        this.expanded.delete(file.path);
        this.notice = e.message;
      }
      this.bump();
      cx.notify();
    });
  }

  // A new comment's line is numbered against the diff it was opened on. When another one is shown (a commit, all
  // commits, a new patchset) it closes, keeping its text for the next line clicked, which takes that diff's endpoint.
  // A draft being edited keeps its own anchor.
  parkComposer(why) {
    if (this.drawer !== "compose" || !this.composer || this.composer.editing) return;
    // Called once the new diff is in place: a comment whose side keeps the same endpoint stays open.
    const side = this.composer.kind === "line" ? this.composer.side : "tip";
    if (this.composer.anchor?.anchor_commit_id === this.anchor(side).anchor_commit_id) return;
    this.drawer = null;
    this.notice = `${why}: click a line to place your comment again`;
  }

  // The commit picked last, whether its diff has arrived or not; null is all commits.
  wantedCommit() {
    return this.scopeLoading ?? this.scope?.commit.change_id ?? null;
  }

  // Selecting the selected commit again goes back to all commits. Only the diff of the commit picked last is shown:
  // one that arrives after another pick, or after going back to all, is kept for later and not shown.
  selectCommit(commit, cx) {
    this.expanded = new Map();
    this.reveals = new Map();
    if (!commit || this.wantedCommit() === commit.change_id) {
      this.scopeLoading = null;
      this.pendingCommit = null;
      this.scope = null;
      this.parkComposer("All commits are shown");
      this.derive();
      this.scroll.scroll_to_item(0, "top");
      cx.notify();
      return;
    }
    const show = (diff) => {
      this.scopeLoading = null;
      this.pendingCommit = null;
      this.scope = { commit, diff, changes: new Map(diff.files.map((f) => [f.path, f])) };
      this.parkComposer("Another commit is shown");
      this.derive();
      this.scroll.scroll_to_item(0, "top");
    };
    const cached = this.commitDiffs.get(commit.commit_id);
    if (cached) {
      show(cached);
      cx.notify();
      return;
    }
    const target = this.current;
    const diffs = this.commitDiffs;
    this.scopeLoading = commit.change_id;
    this.pendingCommit = commit.commit_id;
    // Still this request: the same commit (two patchsets can share a change id), and the same patchset, whose new
    // diffs map replaces this one.
    const live = () => sameReview(this.current, target) && this.commitDiffs === diffs
      && this.pendingCommit === commit.commit_id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const diff = await kata.commitDiff(target.repo, commit.commit_id);
        // One file per step, so no single step runs long; "Loading commit…" shows meanwhile.
        for (const file of diff.files) {
          if (!live()) break;
          this.warmChange(file, file.status);
          await new Promise((resolve) => cx.timer.after(1, () => resolve()));
        }
        diffs.set(commit.commit_id, diff);
        if (live()) show(diff);
      } catch (e) {
        if (live()) {
          this.scopeLoading = null;
          this.notice = e.message;
        }
      }
      cx.notify();
    });
  }

  stepCommit(by, cx) {
    const commits = this.view?.commits ?? [];
    if (!commits.length) return;
    const wanted = this.wantedCommit();
    const at = wanted ? commits.findIndex((c) => c.change_id === wanted) : -1;
    const next = at < 0 ? (by > 0 ? 0 : commits.length - 1) : at + by;
    this.selectCommit(next < 0 || next >= commits.length ? null : commits[next], cx);
  }

  // Every file's hunks, a few at a time in display order, so the top of the review fills in first.
  // The patchset is named even when it's the latest: left out, kata would answer for whichever is latest when the
  // request lands, which a new patchset can change mid-load. A load writes only into the map it was started for, so
  // one superseded by a newer load (another patchset, another review) stops without touching it.
  fetchDiffs(target, cx) {
    const changes = this.changes;
    const queue = this.files.map((f) => f.path).filter((path) => !changes.has(path) || changes.get(path).error);
    const version = { ...this.version(), patchset: this.patchset ?? this.view.manifest.current_patchset };
    const live = () => this.changes === changes && sameReview(this.current, target);
    const worker = async (cx) => {
      while (queue.length && live()) {
        const path = queue.shift();
        let change;
        try {
          change = await kata.fileDiff(target.repo, target.review, path, version);
        } catch (e) {
          change = { path, error: e.message };
        }
        if (!live()) return;
        this.warmChange(change, this.view?.diff.files.find((f) => f.path === path)?.status);
        changes.set(path, change);
        this.bump();
        cx.notify();
      }
    };
    for (let i = 0; i < DIFF_FETCHES; i++) cx.spawn(worker);
  }

  // Follow the server's events for this review: someone (usually an agent) publishing, refreshing or
  // deleting it reloads the pane. One loop per loaded review; a newer load ends the older loop.
  listen(target, reviewId, cx) {
    const generation = ++this.listening;
    const live = () => generation === this.listening && sameReview(this.current, target);
    this.listenRun = { generation, target };
    cx.spawn(async (cx) => {
      let failures = 0;
      // Stream errors back off on their own count: a review reload can succeed while the event stream keeps failing.
      let streamErrors = 0;
      const pause = (ms) => new Promise((resolve) => cx.timer.after(ms, () => resolve()));
      while (live()) {
        // Touching cx each pass ends this loop once a newer build of the mod replaces this copy.
        await new Promise((resolve) => cx.timer.after(1, () => resolve()));
        if (!live()) break;
        if (failures > 0) {
          // After the server was unreachable, reload once it answers: what changed meanwhile came without an event.
          try {
            await this.reloadView(cx);
            failures = 0;
          } catch {
            failures += 1;
            await new Promise((resolve) => cx.timer.after(Math.min(30000, 2000 * failures), () => resolve()));
            continue;
          }
        }
        let event = null;
        try {
          event = await nextEvent(exec);
          streamErrors = 0;
        } catch {
          failures = 1;
          streamErrors += 1;
          await pause(Math.min(30000, 2000 * streamErrors));
          continue;
        }
        if (!live() || !event || event.review_id !== reviewId) continue;
        if (event.kind === "review-deleted") {
          this.closeReview(cx);
          this.pickerNotice = `${reviewLabel(target.repo, target.review)} was deleted`;
          cx.notify();
          return;
        }
        if (this.busy) continue;
        try {
          await this.reloadView(cx);
        } catch (e) {
          this.notice = e.message;
        }
        cx.notify();
      }
    });
  }

  // Re-fetch comments and drafts after a change, keeping the loaded diffs.
  async reloadView(cx) {
    const target = this.current;
    const asked = this.version();
    const ticket = (this.viewTicket = (this.viewTicket ?? 0) + 1);
    let view;
    try {
      view = await kata.review(target.repo, target.review, asked);
    } catch (e) {
      // This reload's ticket made any load still running drop its answer: with nothing shown, offer Retry.
      if (ticket === this.viewTicket && sameReview(this.current, target) && !this.view) {
        this.error = e.message;
        cx.notify();
      }
      throw e;
    }
    if (!this.stillWanted(target, asked, ticket)) return;
    this.setView(view);
    this.rename();
    this.fetchDiffs(target, cx);
    if (this.githubOutdated()) this.refreshGithub(cx);
    // A load whose answer this reload overtook never got to start the listener.
    const run = this.listenRun;
    if (!this.closed && (!run || run.generation !== this.listening || !sameReview(run.target, target))) this.listen(target, view.manifest.review_id, cx);
    cx.notify();
  }

  // The review moved on: reads started before now mustn't land, and the view is read-only until a new one does.
  viewsOutdated(target, outcome) {
    outcome.moved = true;
    if (!sameReview(this.current, target)) return;
    this.viewTicket = (this.viewTicket ?? 0) + 1;
    this.awaitingView = "the new patchset";
  }

  // Reads the review again after its write went through but the read after it didn't.
  retryView(cx) {
    this.notice = null;
    cx.spawn(async (cx) => {
      try {
        await this.reloadView(cx);
      } catch (e) {
        this.notice = e.message;
      }
      cx.notify();
    });
    cx.notify();
  }

  // Every write goes through here, one at a time; the view then reloads so drafts show as the server has them.
  // moves: the write takes the review to a new patchset or head, so any view read before it ends is out of date.
  mutate(cx, work, done, { moves = false } = {}) {
    if (this.busy || !this.current) return;
    const mine = (this.busy = {});
    this.notice = null;
    cx.notify();
    const target = this.current;
    // done is for the selection the write started under; the read after it is for whatever is shown now.
    const generation = this.loadGeneration;
    // outcome.moved: part of the write (an import) moved the review, even if the rest then failed.
    const outcome = { moved: false };
    cx.spawn(async (cx) => {
      let failed = false;
      try {
        await work(target, cx, outcome);
        if (moves) this.viewsOutdated(target, outcome);
      } catch (e) {
        failed = true;
        this.notice = e.message;
      }
      if (sameReview(this.current, target) && (!failed || outcome.moved)) {
        this.awaitingView ||= "the reloaded review";
        if (!failed && generation === this.loadGeneration) done?.();
        try {
          await this.reloadView(cx);
        } catch (e) {
          this.notice ??= e.message;
        }
      }
      if (this.busy === mine) this.busy = null;
      this.bump();
      cx.notify();
    });
  }

  // The review's revset now points somewhere else: kata records that as the next patchset, which is then shown.
  newPatchset(cx) {
    this.mutate(cx, (target) => kata.refreshReview(target.repo, target.review), () => {
      this.patchset = null;
      this.compare = null;
    }, { moves: true });
  }

  // existing: the draft session read before any await, so a review opened meanwhile can't lend its own.
  async sessionId(target, existing = this.view?.drafts?.session) {
    if (existing && existing.status === "draft") return existing.session_id;
    const session = await kata.startSession(target.repo, target.review);
    return session.session_id;
  }

  bump() {
    this.uiVersion += 1;
    this.rowsFor = null;
  }

  async close() {
    if (this.menu) {
      setShared(MENU_CLOSED, { pane: this.menu.pane, at: Date.now() });
      return;
    }
    this.closed = true;
    this.listening += 1;
    this.github.gen += 1;
  }

  // ---- Right-click menu ----------------------------------------------------

  menuItems(row) {
    switch (row.kind) {
      case "line":
      case "split": {
        const items = [];
        if (this.writable()) items.push(["comment-line", "Comment on this line"], ["comment-file", "Comment on this file"]);
        return [...items, ["top", "Top of file"], ["toggle-file", "Collapse file"]];
      }
      case "file": {
        const info = this.files.find((f) => f.path === row.file);
        const items = [["toggle-file", row.collapsed ? "Expand file" : "Collapse file"]];
        if (info && (info.status === "modified" || info.status === "renamed")) items.push(["expand", this.isExpanded(row.file) ? "Collapse to diff" : "Show full file"]);
        if (this.writable()) items.push(["comment-file", "Comment on this file"]);
        return items;
      }
      case "thread":
      case "marker": {
        const { comment } = row.thread;
        if (comment.draft) return [["open", "Open"], ["edit", "Edit draft"], ["delete", "Delete draft"]];
        const open = resolution(row.thread) === "open";
        return [["reply", "Reply…"], ...(open ? [["resolve", "Resolve"], ["wontfix", "Won't fix"]] : [["reopen", "Reopen"]])];
      }
      default:
        return [];
    }
  }

  openMenu(key, event, cx) {
    const row = this.rows[this.rowIndex.get(key)];
    if (!row || !this.pane) return;
    const items = this.menuItems(row);
    if (!items.length) return;
    // Which half of a split row was pressed, for "Comment on this line".
    const half = (event?.local_position?.x ?? 0) < (event?.bounds?.width ?? this.diffWidth * zoom()) * this.splitRatio() ? "left" : "right";
    openOverlay({ mod: MOD, kind: "popup", width: 220, height: items.length * 28 + 12, props: { menu: { pane: this.pane, key, half, items } } });
    this.menuOpen = true;
  }

  // Publish's switches, ticked when on.
  openPublishMenu() {
    if (!this.pane) return;
    const items = [["opt-tell", "Tell agents", this.tellAgents]];
    if (this.view?.manifest.github_pr) items.push(["opt-github", "Post to GitHub", this.postToGithub]);
    openOverlay({ mod: MOD, kind: "popup", width: 200, height: items.length * 28 + 12, props: { menu: { pane: this.pane, key: null, half: null, items } } });
    this.menuOpen = true;
  }

  // The popup writes its pick to shared state; the pane it was opened for acts on it once.
  takeMenuPick(cx) {
    const closed = shared(MENU_CLOSED);
    if (this.menuOpen && closed?.pane === this.pane && closed.at !== this.menuClosedAt) {
      this.menuClosedAt = closed.at;
      // Escape or a pick closed it; only a click arriving right now is the closing click.
      if (Date.now() - closed.at >= MENU_CLICK_GRACE_MS) this.menuOpen = false;
    }
    const pick = shared(MENU);
    if (!pick || pick.pane !== this.pane || pick.id === this.menuPick) return;
    this.menuPick = pick.id;
    this.menuOpen = false;
    this.afterRender(cx, (cx) => this.runMenu(pick, cx));
  }

  runMenu({ action, key, half }, cx) {
    if (action === "opt-tell" || action === "opt-github") {
      if (action === "opt-tell") this.tellAgents = !this.tellAgents;
      else this.postToGithub = !this.postToGithub;
      cx.notify();
      return;
    }
    const row = this.rows[this.rowIndex.get(key)];
    if (!row) return;
    const thread = row.thread;
    switch (action) {
      case "comment-line":
        if (row.kind === "split") {
          this.pressX = half === "left" ? 0 : this.diffWidth;
          this.clickSplit(row, cx);
        } else {
          this.clickUnified(row, cx);
        }
        break;
      case "comment-file":
        this.openComposer({ kind: "file", file: row.file }, cx);
        break;
      case "top":
        this.jumpToFile(row.file, cx);
        break;
      case "toggle-file":
        this.toggleFile(row.file, cx);
        break;
      case "expand": {
        const info = this.files.find((f) => f.path === row.file);
        if (info) this.toggleExpand(info, cx);
        break;
      }
      case "open":
        this.openThread(thread, cx);
        break;
      case "reply":
        this.startReply(thread.comment.comment_id, cx);
        break;
      case "edit":
        this.editDraft(thread.comment, cx);
        break;
      case "delete":
        this.deleteDraft(thread.comment, cx);
        break;
      case "resolve":
        this.respond(thread.comment.comment_id, "resolve", cx);
        break;
      case "wontfix":
        this.respond(thread.comment.comment_id, "wont-fix", cx);
        break;
      case "reopen":
        this.respond(thread.comment.comment_id, "unresolve", cx);
        break;
    }
  }

  renderMenu() {
    const t = theme();
    const { pane, key, half, items } = this.menu;
    return v_flex().id("bunkai-menu").size_full().p(6).gap(2).bg(t.popover).text_color(t.foreground).text_size(13)
      .children(items.map(([action, label, checked]) => div().id(`menu-${action}`).h(26).flex_none().px(10).gap(6).flex().items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(() => {
          setShared(MENU, { pane, key, half, action, id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
          closeOverlay(props().overlay);
        })
        .when(checked !== undefined, (e) => e.child(div().w(14).flex_none().text_color(t.accent).child(checked ? "✓" : "")))
        .child(label)));
  }

  // ---- Agents --------------------------------------------------------------

  // Herdr re-renders on every terminal, label and tab change; act only when something about this space's agents did.
  maybeReconcile(cx) {
    if (checking() || this.mode !== "review" || !this.current || !this.pane || !this.tab || !this.space) return;
    const labels = labelsByAgent();
    const mine = reviewKey(this.current.repo, this.current.review);
    const list = agentsInSpace(this.space);
    const signature = `${mine}|${this.tab}|${list.map((a) => `${a.address}@${a.tab}=${labels.get(a.address) ?? ""}`).join(",")}`;
    if (signature === this.reconciled) return;
    this.reconciled = signature;
    for (const agent of list) {
      const label = labels.get(agent.address);
      if (label === mine && agent.tab !== this.tab) this.pull(agent, cx);
      else if (label == null && agent.tab === this.tab) this.adopt(agent, mine, cx);
    }
    cx.spawn(async (cx) => {
      this.openInSpace = await this.openReviewsInSpace().catch(() => null);
      cx.notify();
    });
  }

  // An empty pane takes the review an agent in its tab assigns itself to (bunkai assign). Only labels that change
  // while the pane is empty count, so closing a review doesn't bring the agent's review straight back.
  maybeTakeAssigned(cx) {
    if (this.current) {
      this.emptyLabels = null;
      return;
    }
    if (checking() || this.mode !== "picker" || !this.pane || !this.tab || !this.space) return;
    const labels = labelsByAgent();
    const now = new Map(agentsInSpace(this.space).filter((a) => a.tab === this.tab).map((a) => [a.address, labels.get(a.address) ?? null]));
    const before = this.emptyLabels;
    this.emptyLabels = now;
    if (!before) return;
    for (const [address, label] of now) {
      if (label === before.get(address)) continue;
      const check = checkLabel(label, null, null);
      if (check.kind !== "ok" || this.openHere.has(reviewLabel(check.repo, check.review))) continue;
      this.afterRender(cx, (cx) => this.choose(check.repo, check.review, cx, { quiet: true }));
      return;
    }
  }

  // The tab of another pane in this space that has the review, read under the state lock.
  async ownerOf(repo, review) {
    let tab = null;
    await updateState((state) => {
      const other = Object.entries(state.panes)
        .find(([pane, record]) => pane !== this.pane && record.space === this.space && sameReview(record.review, { repo, review }));
      tab = other?.[1].tab ?? null;
    });
    return tab;
  }

  // Under the lock `bunkai open` uses: { taken: true } once recorded here, else { taken: false, tab } of the owner.
  // An overtaken pick's record goes back to what this pane shows, if nothing has replaced it since.
  async giveBack(repo, review) {
    await updateState((state) => {
      const record = state.panes[this.pane];
      if (record && sameReview(record.review, { repo, review }) && !sameReview(this.current, { repo, review })) {
        state.panes[this.pane] = { ...record, review: this.current };
      }
    });
  }

  // still: checked inside the locked write, so a request overtaken meanwhile records nothing.
  async takeHere(repo, review, still = () => true) {
    const claimKey = `${this.space} ${repo}/${review}`;
    // Liveness can't be checked under the lock (no awaits there), so a claim seen dead now is skipped if it's still that one.
    const seen = (await readState()).state.opening?.[claimKey];
    const dead = seen?.pid && !(await processRunning(seen.pid)) ? seen.token : null;
    let result = null;
    await updateState((state) => {
      const wanted = { repo, review };
      const other = Object.entries(state.panes)
        .find(([pane, record]) => pane !== this.pane && record.space === this.space && sameReview(record.review, wanted));
      const claim = state.opening?.[claimKey];
      if (claim && dead && claim.token === dead) delete state.opening[claimKey];
      if (!still()) result = { taken: false, superseded: true };
      else if (other) result = { taken: false, tab: other[1].tab };
      // The pane `bunkai open` is making names itself in the claim, so it alone gets through.
      else if (state.opening?.[claimKey] && state.opening[claimKey].key !== this.key) {
        result = { taken: false, tab: null };
      }
      else {
        state.panes[this.pane] = { key: this.key, space: this.space, tab: this.tab, review: wanted };
        result = { taken: true };
      }
    });
    return result;
  }

  async openReviewsInSpace() {
    const { state } = await readState();
    const live = livePanes();
    const open = new Set();
    for (const [pane, record] of Object.entries(state.panes)) {
      if (record.review && record.space === this.space && live.has(pane)) open.add(reviewKey(record.review.repo, record.review.review));
    }
    if (this.current) open.add(reviewKey(this.current.repo, this.current.review));
    return open;
  }

  pull(agent, cx) {
    if (this.moving.has(agent.address)) return;
    this.moving.add(agent.address);
    const [space, tab] = [this.space, this.tab];
    cx.spawn(async (cx) => {
      try {
        await moveAgent(cx, agent.address, space, tab);
      } catch (e) {
        this.notice = `Couldn't move ${agent.address}: ${e.message}`;
        await new Promise((resolve) => cx.timer.after(5000, () => resolve()));
        this.reconciled = null;
      }
      this.moving.delete(agent.address);
      cx.notify();
    });
  }

  // An agent started inside a review tab works on that review.
  adopt(agent, mine, cx) {
    if (this.adopting.has(agent.address)) return;
    this.adopting.add(agent.address);
    cx.spawn(async (cx) => {
      try {
        await setLabel(agent.address, mine);
        await this.messageAgents([agent.address], this.reviewNote(mine, null, "adopted"), cx);
      } catch (e) {
        this.notice = e.message;
      }
      this.adopting.delete(agent.address);
      cx.notify();
    });
  }

  // The person's Assign here, Move here and Unassign. The agent is told, since otherwise it only finds out the next
  // time it runs bunkai. An agent that assigns itself (bunkai assign) isn't told: it already knows.
  assign(agent, value, cx) {
    const before = labelsByAgent().get(agent.address) ?? null;
    cx.spawn(async (cx) => {
      try {
        await setLabel(agent.address, value);
        if (value !== before) await this.messageAgents([agent.address], this.reviewNote(value, before, "assigned"), cx);
      } catch (e) {
        this.notice = e.message;
      }
      cx.notify();
    });
  }

  // What an agent is told when its primary review changes. Informational: it carries on with what it was doing.
  reviewNote(label, before, how) {
    const named = (key) => {
      const check = checkLabel(key, null, null);
      if (check.kind !== "ok") return null;
      const title = sameReview(this.current, check) ? this.view?.manifest.name : null;
      return `${check.repo}#${check.review}${title ? ` (${title})` : ""}`;
    };
    const after = named(label);
    const was = named(before);
    const context = "Nothing to do unless asked; bunkai and the kata MCP's get_review give you its context.";
    if (!after) {
      return `[kata] The person unassigned you from ${was ?? "your kata review"}. You stay where you are. Nothing to do unless asked.`;
    }
    if (how === "adopted") return `[kata] You were started beside kata review ${after} in its tab, so it's now your primary review. ${context}`;
    return `[kata] The person made kata review ${after} your primary review${was ? ` (it was ${was})` : ""}, so you're moving to its tab. ${context}`;
  }

  // Beside the review, in the review's repo: a mod pane has no folder, so a plain split would start in ~.
  newAgent(cx) {
    if (!this.pane || !this.current) return;
    const pane = this.pane;
    const target = this.current;
    cx.spawn(async (cx) => {
      try {
        const agent = (await knownAgents()).find((a) => a.installed);
        if (!agent) {
          this.notice = "No installed agent to start";
        } else {
          this.repos ??= await kata.repos();
          const repo = this.repos.find((r) => r.name === target.repo);
          run("pane.focus", { pane });
          run("terminal.open", { argv: agent.run, place: "right", ...(repo ? { folder: repoRoot(repo) } : {}) });
        }
      } catch (e) {
        this.notice = e.message;
      }
      cx.notify();
    });
  }

  // ---- GitHub --------------------------------------------------------------

  // What GitHub should have: the latest patchset's tip and commits. The commits are only known while the latest
  // patchset is shown against the base; otherwise only the tip is checked.
  reviewForGithub() {
    const m = this.view.manifest;
    const latest = m.patchsets.find((p) => p.n === m.current_patchset) ?? m.patchsets[m.patchsets.length - 1];
    const whole = this.patchset == null && this.compare == null && !this.scope;
    const commits = whole && this.view.commits?.length ? this.view.commits : [{ commit_id: latest.tip_commit }];
    return { tip: latest.tip_commit, tipChange: latest.tip_change, commits, stale: Boolean(this.view.is_stale) };
  }

  // Look GitHub up again only when what the review says has changed, not on every draft edit.
  githubOutdated() {
    const before = this.github.review;
    if (!this.view || !before) return Boolean(this.view);
    const now = this.reviewForGithub();
    return now.tip !== before.tip || now.stale !== before.stale || now.commits.length !== before.commits.length;
  }

  refreshGithub(cx) {
    if (!this.view || !this.current || checking()) return;
    const g = this.github;
    const target = this.current;
    const gen = ++g.gen;
    const review = this.reviewForGithub();
    const manifest = this.view.manifest;
    g.loading = true;
    g.review = review;
    cx.spawn(async (cx) => {
      const live = () => gen === g.gen && this.github === g;
      try {
        this.repos ??= await kata.repos();
        const repo = this.repos.find((r) => r.name === target.repo);
        if (!repo) throw new Error(`No kata repo ${target.repo}`);
        g.root = repoRoot(repo);
        const pr = manifest.github_pr;
        g.repo ??= await githubRepo(g.root, pr ? `${pr.owner}/${pr.repo}` : null);
        const prs = await findPullRequests(g.repo, manifest, review.commits, (g.prs ?? []).map((p) => p.number));
        if (!live()) return;
        g.prs = prs;
        g.error = null;
      } catch (e) {
        if (!live()) return;
        g.error = `GitHub: ${e.message}`;
      }
      g.loading = false;
      cx.notify();
      const settling = (g.prs ?? []).some((p) => p.state === "OPEN"
        && (checksState(p) === "pending" || p.mergeable === "UNKNOWN" || p.mergeStateStatus === "UNKNOWN"));
      if (settling) this.recheckGithub(gen, cx);
    });
  }

  // GitHub doesn't tell us when checks finish: look again while they run, only while this review is on screen.
  recheckGithub(gen, cx) {
    const g = this.github;
    cx.spawn(async (cx) => {
      for (;;) {
        await new Promise((resolve) => cx.timer.after(GITHUB_RECHECK_MS, () => resolve()));
        if (gen !== g.gen || this.github !== g) return;
        if (window()?.visible === false || !this.tab || focused()?.tab !== this.tab) continue;
        this.refreshGithub(cx);
        return;
      }
    });
  }

  // The review's PR branches, to the remote the PR is on; jj leaves any that haven't moved.
  pushBranches(branches, cx) {
    const g = this.github;
    if (g.pushing || !g.root || !g.repo?.remote) return;
    g.pushing = true;
    g.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const args = ["git", "push", "--remote", g.repo.remote, ...branches.flatMap((b) => ["--bookmark", b])];
      const result = await exec("jj", args, { cwd: g.root, timeout: 120000 }).catch((e) => ({ code: 1, stderr: String(e.message ?? e) }));
      g.pushing = false;
      if (result.code !== 0) g.note = `Push failed: ${(result.stderr || result.stdout || "").split("\n").filter((l) => l.trim() && !l.startsWith("Hint")).pop() ?? ""}`;
      if (this.github === g) this.refreshGithub(cx);
      cx.notify();
    });
  }

  // Asks once, then merges, then hands the local tidy-up to an agent.
  mergePr(pr, cx) {
    const g = this.github;
    if (g.merging || this.mergeViewBlocked()) return;
    // The confirmation is for the head and base shown: if a refresh brings new ones, they have to be confirmed again.
    if (!confirming(g, pr)) {
      g.confirm = { number: pr.number, head: pr.headRefOid, base: pr.baseRefName };
      cx.notify();
      return;
    }
    g.confirm = null;
    g.merging = pr.number;
    g.note = null;
    const target = this.current;
    // Taken now, with the head that was confirmed: a live update during the merge can replace g.review.
    const info = { repo: g.repo, pr, root: g.root, tipChange: g.review.tipChange, target };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // GitHub's PR now, against what was confirmed: gh refuses a moved head itself, but takes any base.
        const now = await pullRequest(g.repo, pr.number);
        if (now.headRefOid !== pr.headRefOid || now.baseRefName !== pr.baseRefName) {
          g.note = `#${pr.number} changed on GitHub since you confirmed it (now ${now.headRefName} → ${now.baseRefName}): look again`;
          g.merging = null;
          cx.notify();
          if (this.github === g) this.refreshGithub(cx);
          return;
        }
        // The head checked against the review just now; gh refuses if the branch moved since.
        await mergePullRequest(g.repo, pr, pr.headRefOid);
        // gh also succeeds when a merge queue takes the PR, before anything is merged: tidy up only once it is. The merge
        // went through either way, so a failed look at its state is waited out like a queue, not called a failed merge.
        const state = await pullRequestState(g.repo, pr.number).catch(() => null);
        if (state === "MERGED") {
          await this.merged(info, g, cx);
        } else {
          g.note = state
            ? `#${pr.number} is queued to merge into ${g.repo.base}; the local tidy-up waits for it`
            : `Merge of #${pr.number} sent; the local tidy-up waits for GitHub to confirm it`;
          this.awaitMerge(info, g, cx);
        }
      } catch (e) {
        g.note = `Couldn't merge #${pr.number}: ${e.message}`;
      }
      g.merging = null;
      cx.notify();
      if (this.github === g) this.refreshGithub(cx);
    });
  }

  // The review's agent tidies up if it has one (it's in the repo already, so nobody else edits beside it); otherwise,
  // or without jj, the person is told what to run.
  async merged(info, g, cx) {
    // Until the refresh after the merge lands, the row would otherwise show the open PR's Merge button again.
    info.pr.state = "MERGED";
    // gh can't hold a merge to the confirmed base: a retarget after the last look still moves it. The tidy-up assumes
    // that base, so it runs only once GitHub shows the PR merged there.
    const now = await pullRequest(info.repo, info.pr.number).catch(() => null);
    const base = now?.baseRefName ?? null;
    if (base !== info.pr.baseRefName || now.headRefOid !== info.pr.headRefOid) {
      g.note = !now
        ? `Merged #${info.pr.number}, but couldn't check where`
        : base !== info.pr.baseRefName
          ? `Merged #${info.pr.number} into ${base}, not ${info.pr.baseRefName} as confirmed`
          : `#${info.pr.number} merged at ${now.headRefOid.slice(0, 8)}, not the head you confirmed`;
      g.cleanup = { state: "skipped", text: "the local repo was left as it was; tidy it up by hand" };
      return;
    }
    g.note = `Merged #${info.pr.number} into ${base}`;
    try {
      await this.handOffCleanup(info, g, cx);
    } catch (e) {
      g.cleanup = { state: "failed", text: e.message };
    }
  }

  // A queued PR is looked at every so often until GitHub merges or drops it; only a merge starts the tidy-up.
  awaitMerge(info, g, cx) {
    cx.spawn(async (cx) => {
      const deadline = Date.now() + MERGE_QUEUE_LIMIT_MS;
      while (Date.now() < deadline) {
        await new Promise((resolve) => cx.timer.after(GITHUB_RECHECK_MS, () => resolve()));
        const state = await pullRequestState(g.repo, info.pr.number).catch(() => null);
        if (state === "MERGED") {
          await this.merged(info, g, cx);
          break;
        }
        if (state === "CLOSED") {
          g.note = `#${info.pr.number} was closed without merging; the local repo was left as it was`;
          break;
        }
      }
      cx.notify();
      if (this.github === g) this.refreshGithub(cx);
    });
  }

  // Everything here is the merged review's (info.target, its GitHub state g), not the pane's: the pane may show another
  // review by the time the merge finishes.
  async handOffCleanup(info, g, cx) {
    if (!(await hasCommand("jj"))) {
      g.cleanup = { state: "skipped", text: "jj isn't installed here, so the local repo was left as it was" };
      return;
    }
    // The steps name the jj remote the PR was merged on; with none matching the repo, they'd rebase onto the wrong one.
    if (!info.repo.remote) {
      g.cleanup = { state: "skipped", text: `no single jj remote in ${info.root} is ${info.repo.slug}; tidy it up by hand` };
      return;
    }
    const agents = this.agentsOnReview(info.target);
    if (agents.length) {
      // Left in its inbox (sent or queued) counts as handed off; a note that couldn't be left falls back to the person.
      const { failed } = await this.messageAgents([agents[0]], cleanupTask(info), cx, info.target);
      g.cleanup = failed.length
        ? { state: "failed", text: `couldn't leave ${agents[0]} the note: run jj git fetch in ${info.root} and tidy up by hand` }
        : { state: "told", address: agents[0] };
      return;
    }
    // With no agent on the review, the person tidies up: the pane says how.
    g.cleanup = {
      state: "skipped",
      text: `no agent is on this review: run jj git fetch in ${info.root}, then rebase what's left of ${info.pr.headRefName} onto ${info.repo.base}`,
    };
  }

  // ---- Navigation ----------------------------------------------------------

  followScroll(cx) {
    if (this.mode !== "review" || !this.rows.length) return;
    const file = this.rows[Math.min(this.visibleStart, this.rows.length - 1)]?.file ?? null;
    if (file && file !== this.currentFile && !this.jumping) {
      this.currentFile = file;
      cx.notify();
    }
    this.jumping = false;
  }

  jumpToFile(path, cx) {
    this.currentFile = path;
    this.collapsed.delete(path);
    this.bump();
    this.currentRows();
    const index = this.rowIndex.get(`file:${path}`);
    if (index !== undefined) {
      this.jumping = true;
      this.scroll.scroll_to_item(index, "top");
    }
    cx.notify();
  }

  stepFile(by, cx) {
    if (!this.files.length) return;
    const at = Math.max(0, this.files.findIndex((f) => f.path === this.currentFile));
    const next = this.files[(at + by + this.files.length) % this.files.length];
    this.jumpToFile(next.path, cx);
  }

  toggleFile(path, cx) {
    if (this.collapsed.has(path)) this.collapsed.delete(path);
    else this.collapsed.add(path);
    this.bump();
    cx.notify();
  }

  threadStatus(thread) {
    if (thread.comment.draft) return "draft";
    return resolution(thread) === "open" ? "open" : "resolved";
  }

  shows(thread) {
    return this.statuses.has(this.threadStatus(thread)) && this.flags.has(thread.comment.flag);
  }

  toggleIn(set, value, cx) {
    if (set.has(value)) set.delete(value);
    else set.add(value);
    this.bump();
    cx.notify();
  }

  // Next or previous comment in display order, from the selected thread or else the top of the view.
  stepComment(by, cx) {
    const rows = this.currentRows();
    const stops = rows.map((row, i) => [row, i]).filter(([row]) => row.kind === "thread" || row.kind === "marker");
    if (!stops.length) return;
    const from = this.thread ? stops.findIndex(([row]) => row.thread.comment.comment_id === this.thread) : -1;
    let next;
    if (from >= 0) next = stops[(from + by + stops.length) % stops.length];
    else next = (by > 0 ? stops.find(([, i]) => i >= this.visibleStart) : [...stops].reverse().find(([, i]) => i < this.visibleStart)) ?? stops[0];
    const [row] = next;
    this.openThread(row.thread, cx);
    const index = this.currentRows().findIndex((r) => r.thread?.comment.comment_id === row.thread.comment.comment_id);
    if (index >= 0) this.scroll.scroll_to_item(index, "center");
    this.currentFile = row.file;
    cx.notify();
  }

  openSearch(cx) {
    this.searchOpen = !this.searchOpen;
    if (this.searchOpen) {
      if (!this.searchInput) {
        this.searchInput = InputState.new({ placeholder: "Search files, code and comments" });
        this.searchInput.on("change", (_e, cx) => this.runSearch(cx));
        this.searchInput.on("submit", (event, cx) => this.stepMatch(event?.shift ? -1 : 1, cx));
      }
      this.focusSoon(this.searchInput, cx);
    } else {
      this.searchQuery = "";
      this.matches = [];
      this.bump();
    }
    cx.notify();
  }

  // Case-insensitive substring over every file path, diff line and thread, collapsed files included.
  runSearch(cx) {
    const query = this.searchInput.value().trim().toLowerCase();
    this.searchQuery = query;
    this.matches = [];
    this.matchAt = -1;
    if (query) {
      const everything = reviewRows(this.files, this.activeChanges(), this.threads, this.diffLayoutWidth(), {
        selection: null, thread: null, collapsed: new Set(), unified: this.unified, openTops: new Set(this.files.map((f) => f.path)),
        mode: this.viewMode, shows: (thread) => this.shows(thread),
      });
      this.matches = everything.filter((row) => rowText(row).toLowerCase().includes(query)).map((row) => ({ key: row.key, file: row.file }));
    }
    this.bump();
    cx.notify();
  }

  stepMatch(by, cx) {
    if (!this.matches.length) return;
    this.matchAt = (this.matchAt + by + this.matches.length) % this.matches.length;
    const match = this.matches[this.matchAt];
    this.collapsed.delete(match.file);
    this.openTops.add(match.file);
    this.currentFile = match.file;
    this.bump();
    const index = this.currentRows().findIndex((row) => row.key === match.key);
    if (index >= 0) {
      this.jumping = true;
      this.scroll.scroll_to_item(index, "center");
    }
    cx.notify();
  }

  toggleTopComments(path, cx) {
    if (this.openTops.has(path)) this.openTops.delete(path);
    else this.openTops.add(path);
    this.bump();
    cx.notify();
  }

  toggleFolder(path, cx) {
    if (this.collapsedFolders.has(path)) this.collapsedFolders.delete(path);
    else this.collapsedFolders.add(path);
    cx.notify();
  }

  // ---- Clicks in the diff --------------------------------------------------

  // The click that closes the right-click menu only closes it.
  closingMenu() {
    const closed = shared(MENU_CLOSED);
    const recent = closed?.pane === this.pane && Date.now() - closed.at < MENU_CLICK_GRACE_MS;
    const open = this.menuOpen;
    this.menuOpen = false;
    return open || recent;
  }

  retryFile(path, cx) {
    if (!this.current || this.scope || !this.changes.get(path)?.error) return;
    this.changes.delete(path);
    this.bump();
    this.fetchDiffs(this.current, cx);
    cx.notify();
  }

  clickRow(key, cx) {
    if (this.closingMenu()) return;
    const row = this.rows[this.rowIndex.get(key)];
    if (!row) return;
    if (row.kind === "file") this.toggleFile(row.file, cx);
    else if (row.kind === "note" && row.error) this.retryFile(row.file, cx);
    else if (row.kind === "line") this.clickUnified(row, cx);
    else if (row.kind === "split") this.clickSplit(row, cx);
    else if (row.kind === "thread") this.clickCard(row, key, cx);
    else if (row.kind === "marker") this.openThread(row.thread, cx);
    else if (row.kind === "expand") this.revealLines(row.file, row.gap, row.dir, cx);
    else if (row.kind === "composer") this.clickComposer(row, key, cx);
    else if (row.kind === "fold") this.toggleTopComments(row.file, cx);
  }

  clickUnified(row, cx) {
    if (row.base === undefined) return;
    const side = row.origin === "removed" ? "base" : "tip";
    this.clickLine(row.file, side, side === "base" ? row.base : row.tip, cx);
  }

  // A split row is one item to the list; which half was pressed comes from where the press landed.
  clickSplit(row, cx) {
    const leftHalf = this.pressX < this.splitX();
    const half = (leftHalf ? row.left : row.right) ?? row.left ?? row.right;
    const side = half === row.left ? "base" : "tip";
    this.clickLine(row.file, side, half?.number, cx);
  }

  // Click a line to start a comment there; shift-click extends the range on the same side. A typed body survives moving.
  clickLine(file, side, line, cx) {
    if (line == null) return;
    if (!this.writable()) {
      this.notice = "Comments go on the latest patchset; switch back to comment";
      cx.notify();
      return;
    }
    const open = this.composer;
    // Shift-click extends the open range only if it's numbered against the same endpoint: after switching commits a
    // line number means something else, so a new comment starts there instead.
    const sameEndpoint = open?.anchor?.anchor_commit_id === this.anchor(side).anchor_commit_id;
    if (this.shiftPressed && this.drawer === "compose" && open?.kind === "line" && !open.editing && open.file === file && open.side === side
      && sameEndpoint) {
      open.start = Math.min(open.from, line);
      open.end = Math.max(open.from, line);
    } else {
      this.openComposer({ kind: "line", file, side, start: line, end: line, from: line }, cx);
    }
    this.currentFile = file;
    this.bump();
    cx.notify();
  }

  // Where a new comment's unsaved text belongs: its file, and for a line comment the side and the line first clicked.
  composerPlace(target) {
    return target.kind === "line" ? `${target.file}|${target.side}|${target.from ?? target.start}` : `${target.file}|file`;
  }

  openComposer(target, cx, draft = null) {
    const open = this.composer && !this.composer.editing ? this.composer : null;
    const place = draft ? null : this.composerPlace(target);
    // Text typed on one line waits there for a return; another line starts with its own, or blank.
    this.unsent ??= new Map();
    if (open && this.composerPlace(open) !== place) {
      const text = open.input.value();
      if (text.trim()) this.unsent.set(this.composerPlace(open), { text, flag: open.flag });
      else this.unsent.delete(this.composerPlace(open));
    }
    const keep = open && this.composerPlace(open) === place;
    const waiting = keep || !place ? null : this.unsent.get(place);
    const input = keep ? open.input : TextareaState.new({ placeholder: "Leave a comment", value: draft?.body ?? waiting?.text ?? "" });
    if (!keep) onCommandEnter(input, (cx) => this.saveComposer(cx));
    if (waiting) this.unsent.delete(place);
    this.composer = {
      ...target,
      // The endpoint the lines are numbered against, fixed now: the commit shown can change before the draft is saved.
      anchor: draft ? null : this.anchor(target.kind === "line" ? target.side : "tip"),
      editing: draft?.comment_id ?? null,
      original: draft,
      flag: draft?.flag ?? (keep ? open.flag : waiting?.flag) ?? "must-do",
      input,
      error: null,
    };
    this.drawer = "compose";
    this.thread = null;
    this.focusSoon(input, cx);
    this.bump();
    cx.notify();
  }

  // Selecting a thread highlights its card, and opens a resolved one out of its marker.
  openThread(thread, cx) {
    this.thread = thread.comment.comment_id;
    this.bump();
    cx.notify();
  }

  startReply(id, cx) {
    const input = TextareaState.new({ placeholder: "Reply" });
    onCommandEnter(input, (cx) => this.respond(id, "comment", cx));
    this.thread = id;
    this.replying = id;
    this.replyInput = input;
    this.focusSoon(input, cx);
    this.bump();
    cx.notify();
  }

  stopReply(cx) {
    this.replying = null;
    this.replyInput = null;
    this.bump();
    cx?.notify();
  }

  editDraft(comment, cx) {
    this.openComposer({ kind: comment.lines ? "line" : "file", file: comment.file, side: comment.side, start: comment.lines?.start, end: comment.lines?.end }, cx, comment);
  }

  closeDrawerState() {
    this.drawer = null;
    this.thread = null;
    this.replying = null;
    this.replyInput = null;
    if (this.composer?.editing) this.composer = null;
  }

  // Closing keeps an unsaved comment's text for the next line you click; Cancel in the composer drops it.
  closeDrawer(cx) {
    this.closeDrawerState();
    this.bump();
    cx.notify();
  }

  cancelComposer(cx) {
    if (this.composer && !this.composer.editing) this.unsent?.delete(this.composerPlace(this.composer));
    this.composer = null;
    this.closeDrawer(cx);
  }

  focusSoon(input, cx) {
    input.focus();
    cx.timer.after(50, () => input.focus());
  }

  // ---- Writes --------------------------------------------------------------

  // New comments in the cumulative diff anchor to the current patchset's endpoints, as in the web UI.
  anchor(side) {
    const scope = this.scope?.diff;
    if (scope) {
      if (side === "base") return { anchor_change_id: scope.base_change, anchor_commit_id: scope.base_commit };
      return { anchor_change_id: scope.tip_change, anchor_commit_id: scope.tip_commit };
    }
    const m = this.view.manifest;
    const patchset = m.patchsets.find((p) => p.n === m.current_patchset) ?? m.patchsets[m.patchsets.length - 1];
    if (side === "base") return { anchor_change_id: patchset.base_change, anchor_commit_id: this.view.diff.base };
    return { anchor_change_id: patchset.tip_change, anchor_commit_id: this.view.diff.tip };
  }

  saveComposer(cx) {
    const open = this.composer;
    if (!open || this.busy) return;
    const sent = open.input.value();
    const body = sent.trim();
    if (!body) {
      open.error = "Write something first";
      cx.notify();
      return;
    }
    // What's saved is fixed now, before awaiting anything: a click while the session starts can't change it.
    const lines = open.kind === "line" ? { start: open.start, end: open.end } : null;
    const flag = open.flag;
    this.mutate(cx, async (target) => {
      if (open.editing) {
        const d = open.original;
        await kata.updateComment(target.repo, target.review, d.session_id, d.comment_id, {
          anchor_change_id: d.anchor_change_id,
          anchor_commit_id: d.anchor_commit_id,
          file: d.file,
          side: d.side,
          lines: d.lines,
          columns: d.columns,
          review_wide: d.review_wide,
          flag,
          body,
        });
        return;
      }
      const input = { ...open.anchor, file: open.file, flag, body };
      if (lines) {
        input.side = open.side;
        input.lines = lines;
      }
      const session = await this.sessionId(target);
      await kata.createComment(target.repo, target.review, session, input);
    }, () => {
      // Text typed while the save ran isn't in it, even a new line: the composer then stays open with that text.
      if (this.composer === open && open.input.value() === sent) {
        this.composer = null;
        if (this.drawer === "compose") this.drawer = null;
      }
      // Moved to another line while saving: what was put aside for this one is saved now, unless more was typed.
      const place = open.editing ? null : this.composerPlace(open);
      if (place && this.unsent?.get(place)?.text === sent) this.unsent.delete(place);
    });
  }

  // A reply, a resolution, or both: one draft response, published with the rest of the session.
  respond(commentId, action, cx) {
    const input = this.replying === commentId ? this.replyInput : null;
    const sent = input?.value() ?? "";
    const body = sent.trim();
    if (action === "comment" && !body) return;
    this.mutate(cx, async (target) => {
      const session = await this.sessionId(target);
      await kata.createResponse(target.repo, target.review, session, { in_reply_to: commentId, action, body: body || undefined });
    }, () => {
      if (input && this.replyInput === input && input.value() === sent) this.stopReply(null);
    });
  }

  deleteDraft(item, cx) {
    this.mutate(cx, async (target) => {
      if (item.response_id) await kata.deleteResponse(target.repo, target.review, item.session_id, item.response_id);
      else await kata.deleteComment(target.repo, target.review, item.session_id, item.comment_id);
    });
  }

  // A review imported from GitHub publishes to its PR as well, as a review with this event (COMMENT, APPROVE or
  // REQUEST_CHANGES). reimport answers "PR changed on GitHub": fetch the PR's new head first, then publish.
  publish(cx, { event = "COMMENT", body = null, reimport = false } = {}) {
    const pr = this.view?.manifest.github_pr ?? null;
    // null, not undefined, when there's none: undefined would let sessionId fall back to whatever view is shown later.
    const session = this.view?.drafts?.session ?? null;
    // Verdicts are GitHub's; plain drafts go there only while Post to GitHub is on.
    const toGithub = Boolean(pr) && (this.postToGithub || event !== "COMMENT" || reimport);
    if (!session && !toGithub) return;
    if (this.sessionBlocked() || (event !== "COMMENT" && this.verdictBlocked())) return;
    const published = publishedSummary(this.view.drafts);
    // Resolutions alone give an agent nothing to address, so they don't interrupt it.
    const tell = this.tellAgents && published ? this.agentsOnReview() : [];
    this.told = null;
    this.drift = null;
    this.mutate(cx, async (target, cx, outcome) => {
      if (toGithub) {
        if (reimport) {
          await kata.importGithubPr(pr.html_url);
          this.viewsOutdated(target, outcome);
        }
        try {
          await kata.publishToGithub(target.repo, target.review, await this.sessionId(target, session), event, body);
        } catch (e) {
          if (e.kind !== "head_drift") throw e;
          // Kept with the review it's for: a reply landing after another review was opened mustn't offer it there.
          if (sameReview(this.current, target)) this.drift = { event, body, message: e.message, target };
          return;
        }
      } else {
        await kata.publishSession(target.repo, target.review, session.session_id);
      }
      await this.tellAgentsAbout(target, published, tell, cx);
    }, () => {
      this.confirmDiscard = false;
    }, { moves: reimport });
  }

  // GitHub asks for a reason with Request changes: the first press opens a field for it, the next sends it.
  requestChanges(cx) {
    if (this.verdictBlocked()) return;
    if (!this.requesting) {
      this.requesting = true;
      this.focusSoon(this.verdictInput, cx);
      cx.notify();
      return;
    }
    const body = this.verdictInput.value().trim();
    if (!body) {
      this.notice = "Say what needs to change";
      cx.notify();
      return;
    }
    this.requesting = false;
    this.verdictInput.set_value("");
    this.publish(cx, { event: "REQUEST_CHANGES", body });
  }

  // An approval or change request is for the code it was made on: bring in the moved head and let it be read first.
  reimportForVerdict(cx) {
    const pr = this.view?.manifest.github_pr;
    if (!pr) return;
    this.drift = null;
    this.mutate(cx, () => kata.importGithubPr(pr.html_url), () => {
      this.notice = "New PR head is in: read it, then send again";
    }, { moves: true });
  }

  // A reason typed for one review's PR must not go to the next one opened here.
  clearVerdict() {
    this.requesting = false;
    this.verdictInput.set_value("");
    this.postToGithub = true;
  }

  // Brings in the PR's new comments and head from GitHub; kata skips what it already imported.
  refreshFromGithub(cx) {
    const pr = this.view?.manifest.github_pr;
    if (!pr) return;
    this.mutate(cx, () => kata.importGithubPr(pr.html_url), null, { moves: true });
  }

  renderPrBar(pr, drafts, t) {
    const withDrafts = (verb) => (drafts > 0 ? `Publish ${drafts} and ${verb}` : verb[0].toUpperCase() + verb.slice(1));
    // The GitHub section looks the PR up; a merged or closed one takes no verdict.
    const state = (this.github.prs ?? []).find((p) => p.number === pr.number)?.state ?? "OPEN";
    const open = state === "OPEN";
    const blocked = this.verdictBlocked();
    const verdicts = open && !blocked;
    return v_flex().flex_none().px(14).py(6).gap(6).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_none().text_color(t.dim).child("GitHub"))
        .child(div().flex_1().min_w(0).truncate().child(`${pr.owner}/${pr.repo}#${pr.number}`))
        .child(button("pr-bar-web", "↗", () => {
          exec("open", [pr.html_url]).catch(() => null);
        }, t))
        .child(button("pr-bar-refresh", "Refresh from GitHub", (cx) => this.refreshFromGithub(cx), t))
        .when(!open, (e) => e.child(chip(state === "MERGED" ? "Merged" : "Closed", state === "MERGED" ? t.ansi5 : t.ansi1, t)))
        .when(open && !verdicts, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(blocked)))
        .when(verdicts, (e) => e.child(button("pr-bar-request", this.requesting ? "Cancel" : withDrafts("request changes"), (cx) => {
          if (this.requesting) {
            this.requesting = false;
            cx.notify();
          } else {
            this.requestChanges(cx);
          }
        }, t)))
        .when(verdicts, (e) => e.child(button("pr-bar-approve", withDrafts("approve"), (cx) => this.publish(cx, { event: "APPROVE" }), t, true))))
      .when(verdicts && this.requesting, (e) => e.child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).h(28).child(Input.new(this.verdictInput).h_full().text_size(12)))
        .child(button("pr-bar-send", "Request changes", (cx) => this.requestChanges(cx), t, true))));
  }

  // Publish and its ▾, which opens the switches. Shown greyed out with nothing to publish, so they can be set first.
  renderPublish(enabled, drafts, imported, t) {
    const where = imported && this.postToGithub ? " to GitHub" : "";
    const label = drafts > 0 ? `Publish ${drafts}${where}` : `Publish${where}`;
    return h_flex().flex_none().h(26).rounded(6).text_size(12)
      .when(enabled, (e) => e.bg(t.solid).text_color(t.solid_foreground))
      .when(!enabled, (e) => e.border_1().border_color(t.border).text_color(t.dim))
      .child(div().id("review-publish").h_full().px(10).flex().items_center()
        .when(enabled, (e) => e.cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.publish(cx)))
        .child(label))
      .child(div().id("review-publish-options").h_full().px(8).flex().items_center().cursor_pointer()
        .border_l(1).border_color(enabled ? t.solid_foreground : t.border)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => {
          if (!this.closingMenu()) this.openPublishMenu();
        })
        .child("▾"));
  }

  // The drafts a Discard click was for: the confirmation counts only while they're the ones shown.
  draftsSnapshot() {
    const d = this.view?.drafts;
    return JSON.stringify([d?.session?.session_id ?? null, d?.comments ?? [], d?.responses ?? []]);
  }

  confirmingDiscard() {
    return this.confirmDiscard === this.draftsSnapshot();
  }

  // Asks once ("Discard 3?"), then throws the draft session away.
  discard(cx) {
    const session = this.view?.drafts?.session;
    if (!session || this.sessionBlocked()) return;
    if (!this.confirmingDiscard()) {
      this.confirmDiscard = this.draftsSnapshot();
      cx.notify();
      return;
    }
    this.confirmDiscard = false;
    this.mutate(cx, (target) => kata.discardSession(target.repo, target.review, session.session_id));
  }

  agentsOnReview(review = this.current) {
    if (!this.space || !review) return [];
    const labels = labelsByAgent();
    const mine = reviewKey(review.repo, review.review);
    return agentsInSpace(this.space).filter((a) => labels.get(a.address) === mine).map((a) => a.address);
  }

  // Publishing leaves a short note for each agent on this review, so it picks the new comments up without being asked.
  async tellAgentsAbout(target, what, addresses, cx) {
    const text = `[kata] I published ${what} on ${target.repo}#${target.review}. Read them with the kata MCP (get_review, repo "${target.repo}", review ${target.review}) and address them.`;
    await this.messageAgents(addresses, text, cx);
  }

  // Leaves the note in each agent's inbox. One running bunkai wait gets it at once; the rest when they next run bunkai.
  async messageAgents(addresses, text, _cx, about = this.current) {
    if (!addresses.length) return { sent: [], queued: [], failed: [] };
    const review = about ? reviewKey(about.repo, about.review) : null;
    const sent = [];
    const queued = [];
    const failed = [];
    for (const address of addresses) {
      try {
        await queueMessage(address, { at: Date.now(), review, text });
        if (await isListening(address)) sent.push(address);
        else queued.push(address);
      } catch (e) {
        failed.push(`${address} (${e?.message ?? e})`);
      }
    }
    const parts = [];
    if (sent.length) parts.push(`Sent to ${sent.join(", ")}`);
    if (queued.length) parts.push(`Queued for ${queued.join(", ")} until it runs bunkai`);
    this.told = parts.length ? parts.join(" · ") : null;
    this.notice = failed.length ? `Couldn't leave a message for ${failed.join(", ")}` : null;
    return { sent, queued, failed };
  }

  // ---- Picker --------------------------------------------------------------

  // Close review: the pane stays, empty, and the review leaves this space's open reviews.
  closeReview(cx) {
    this.clearVerdict();
    this.unsent = new Map();
    this.current = null;
    this.listening += 1;
    this.resetReview();
    this.rename();
    cx.spawn(async (cx) => {
      await this.persist().catch(() => {});
      cx.notify();
    });
    this.openPicker("empty", cx);
  }

  // Archive and Delete in the review header. The server allows them to the review's creator and to admins
  // (kata serve --admin-email); a refusal shows in the header like any other failed change.
  toggleArchive(cx) {
    const archived = Boolean(this.view?.manifest.archived_at);
    this.mutate(cx, async (target) => {
      if (archived) await kata.unarchiveReview(target.repo, target.review);
      else await kata.archiveReview(target.repo, target.review);
    });
  }

  // Asks once ("Delete for everyone?"); once deleted, the pane goes back to its empty state.
  deleteReview(cx) {
    if (!this.current || this.busy) return;
    if (!this.confirmDelete) {
      this.confirmDelete = true;
      cx.notify();
      return;
    }
    this.confirmDelete = false;
    const mine = (this.busy = {});
    this.notice = null;
    const target = this.current;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await kata.deleteReview(target.repo, target.review);
        if (this.busy === mine) this.busy = null;
        if (sameReview(this.current, target)) this.closeReview(cx);
      } catch (e) {
        if (this.busy === mine) this.busy = null;
        this.notice = e.message;
      }
      cx.notify();
    });
  }

  openPicker(purpose, cx) {
    this.mode = "picker";
    this.picking = purpose;
    this.choosingRepo = false;
    this.error = null;
    cx.spawn(async (cx) => {
      this.githubStatus = await kata.githubStatus().catch(() => null);
      cx.notify();
    });
    cx.spawn(async (cx) => {
      try {
        const [repos, { state }] = await Promise.all([this.repos ? this.repos : kata.repos(), readState()]);
        this.repos = repos;
        const live = livePanes();
        this.openHere = new Map(
          Object.entries(state.panes)
            .filter(([pane, record]) => record.review && record.space === this.space && live.has(pane))
            .map(([pane, record]) => [reviewLabel(record.review.repo, record.review.review), { pane, tab: record.tab }]),
        );
        if (!this.repo) this.repo = this.defaultRepo();
        if (this.repo) await this.loadReviews(this.repo, cx);
      } catch (e) {
        this.fail(e, cx);
      }
      cx.notify();
    });
    cx.notify();
  }

  // The repo whose workspace holds the folder you're working in: another pane in this tab, else the space's folder.
  defaultRepo() {
    const folders = [
      ...panes().filter((p) => p.tab === this.tab && p.cwd).map((p) => p.cwd),
      spaceOfTab(this.tab)?.folder,
      focused()?.cwd,
    ].filter(Boolean);
    for (const folder of folders) {
      const match = this.repos
        .filter((r) => folder === repoRoot(r) || folder.startsWith(`${repoRoot(r)}/`))
        .sort((a, b) => repoRoot(b).length - repoRoot(a).length)[0];
      if (match) return match.name;
    }
    return this.current?.repo ?? null;
  }

  async loadReviews(repo, cx) {
    try {
      const reviews = await kata.reviews(repo);
      reviews.sort((a, b) => b.manifest.number - a.manifest.number);
      this.reviews.set(repo, reviews);
    } catch (e) {
      this.fail(e, cx);
    }
    cx.notify();
  }

  // quiet: an assignment, not the person's pick, so a review open elsewhere doesn't move their view.
  choose(repo, number, cx, { quiet = false } = {}) {
    if (sameReview(this.current, { repo, review: number })) {
      this.back(cx);
      return;
    }
    const open = this.openHere.get(reviewLabel(repo, number));
    if (open && open.pane !== this.pane) {
      if (quiet) return;
      run("tab.select", { id: open.tab });
      if (this.picking === "other") this.back(cx);
      return;
    }
    if (this.picking === "other") {
      this.back(cx);
      cx.spawn(async (cx) => {
        const owner = await this.ownerOf(repo, number).catch(() => null);
        if (owner) run("tab.select", { id: owner });
        else run("tab.new", { space: this.space ?? undefined, mod: MOD, props: { key: newKey(), repo, review: number }, focus: true });
        cx.notify();
      });
      return;
    }
    // openHere was read when the picker opened; another pane may have taken the review since.
    const before = this.current;
    const request = (this.pickRequest = {});
    const still = () => this.pickRequest === request && (before ? sameReview(this.current, before) : !this.current) && this.mode === "picker";
    cx.spawn(async (cx) => {
      const attempt = () => this.takeHere(repo, number, still).catch((e) => ({ taken: false, error: e }));
      let owner = await attempt();
      // Being opened by `bunkai open`: its tab shows up in state within a few seconds.
      for (let i = 0; i < 25 && !owner.taken && !owner.tab && !owner.error && !owner.superseded; i++) {
        await new Promise((resolve) => cx.timer.after(200, () => resolve()));
        owner = await attempt();
      }
      if (!still()) {
        if (owner.taken) await this.giveBack(repo, number).catch(() => {});
        return;
      }
      if (!owner.taken) {
        if (owner.error && !quiet) this.pickerNotice = `Couldn't open ${reviewLabel(repo, number)}: ${owner.error.message ?? owner.error}`;
        else if (owner.tab && !quiet) run("tab.select", { id: owner.tab });
        cx.notify();
        return;
      }
      this.pickerNotice = null;
      // A patchset picked on another review may not exist on this one; a reload of the same review keeps it.
      this.patchset = null;
      this.compare = null;
      this.choosingPatchset = false;
      this.clearVerdict();
    this.unsent = new Map();
      this.current = { repo, review: number };
      this.load(cx);
      await this.persist().catch(() => {});
      cx.notify();
    });
  }

  // Kata fetches the PR into the workspace whose remote matches and makes (or refreshes) its review, then it opens.
  importPr(cx) {
    const url = this.importInput.value().trim();
    if (!url || this.importing) return;
    this.importing = true;
    this.importError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const { repo_name: repo, review } = await kata.importGithubPr(url);
        this.importInput.set_value("");
        this.repo = repo;
        this.reviews.delete(repo);
        this.choose(repo, review.number, cx);
      } catch (e) {
        this.importError = e.message;
      }
      this.importing = false;
      cx.notify();
    });
  }

  back(cx) {
    if (this.current) {
      this.mode = "review";
      if (!this.view) this.load(cx);
    }
    cx.notify();
  }

  // ---- Rendering -----------------------------------------------------------

  currentRows() {
    const width = this.diffLayoutWidth();
    const memo = `${this.uiVersion}|${Math.round(width / 40)}|${this.splitRatio()}`;
    // Rows built for other files (an older commit's) are never drawn under these: rebuild them.
    if (this.rowsFor === memo && this.view && this.rows?.length) {
      const shown = new Set(this.files.map((f) => f.path));
      if (this.rows.some((row) => row.file && !shown.has(row.file))) {
        this.rowsFor = null;
        this.notice = "The diff was out of date and has been redrawn";
      }
    }
    if (this.rowsFor !== memo && this.view) {
      try {
        this.buildRows(width);
        this.rowsError = null;
      } catch (e) {
        // Never the old rows: they may be another commit's.
        this.rows = [];
        this.rowIndex = new Map();
        this.rowTops = [];
        this.rowsError = e.message ?? String(e);
      }
      this.rowsFor = memo;
    }
    return this.rows;
  }

  buildRows(width) {
    const open = this.drawer === "compose" ? this.composer : null;
    const replying = this.replying;
    const selection = open?.kind === "line" ? open : null;
    const composer = open ? { kind: open.kind, file: open.file, side: open.side, end: open.end, editing: open.editing } : null;
    this.rows = reviewRows(this.files, this.activeChanges(), this.threads, width, {
      selection, composer, replying, thread: this.thread, collapsed: this.collapsed, unified: this.unified, openTops: this.openTops,
      mode: this.viewMode, shows: (thread) => this.shows(thread), split: this.splitRatio(),
    });
    this.rowIndex = new Map(this.rows.map((row, i) => [row.key, i]));
    // Each row's top within the list, for working out where in a row a press landed (composerHit).
    let top = 0;
    this.rowTops = this.rows.map((row) => {
      const at = top;
      top += row.height;
      return at;
    });
    this.widestLine = this.rows.reduce((most, row) => Math.max(most, piecesText(row.pieces).length,
      piecesText(row.left?.pieces).length, piecesText(row.right?.pieces).length), 0);
    const current = this.matches[this.matchAt]?.key;
    const matched = new Set(this.matches.map((m) => m.key));
    for (const row of this.rows) {
      if (matched.has(row.key)) row.match = row.key === current ? "current" : "other";
    }
  }

  render(cx) {
    if (this.menu) return this.renderMenu();
    if (this.settings) return this.settings.render();
    if (this.bar) {
      if (!checking() && this.timersBuild !== BUILD) cx.spawn(async (cx) => this.startTimers(cx));
      return this.bar.render(cx);
    }
    const restart = shared(RESTART) ?? null;
    const press = shared(HEADER_PRESS);
    if (!checking() && restart !== this.restartSeen) {
      this.restartSeen = restart;
      this.afterRender(cx, (cx) => this.restart(cx));
    } else if (!checking() && this.pane && press?.mod === MOD && press.pane === this.pane && press.at !== this.pressSeen) {
      this.pressSeen = press.at;
      if (press.button === "refresh") this.afterRender(cx, (cx) => this.restart(cx));
    }
    this.takeMenuPick(cx);
    if (!checking() && !this.pane && !this.identifying && this.identifyAttempts < 5) this.identify(cx);
    this.maybeReconcile(cx);
    this.maybeTakeAssigned(cx);
    const t = theme();
    let body;
    if (this.mode === "loading") body = this.message("Loading…", t);
    else if (this.mode === "picker") body = this.renderPicker(t);
    else body = this.renderReview(t);
    return v_flex().id("bunkai").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width / zoom() - this.width) > 1) {
          this.width = size.width / zoom();
          cx.notify();
        }
      })
      .child(body);
  }

  // A KataError with status 0 means the server didn't answer at all: offer to install or start it.
  fail(e, cx) {
    this.error = e.message;
    this.offline = e?.status === 0;
    if (!this.offline) return;
    this.setup ??= new Setup();
    this.setup.check(cx);
  }

  renderSetup(t, retry) {
    const folders = [...panes().filter((p) => p.tab === this.tab && p.cwd).map((p) => p.cwd), spaceOfTab(this.tab)?.folder].filter(Boolean);
    return this.setup.render(t, { message: this.error, folders, space: this.space, retry, settings: openSettings });
  }

  message(text, t, action) {
    return v_flex().flex_1().items_center().justify_center().gap(10).p(20).text_color(t.muted)
      .child(div().child(text))
      .when(Boolean(action), (e) => e.child(action));
  }

  renderPicker(t) {
    const reviews = (this.repo && this.reviews.get(this.repo)) ?? null;
    const shown = (reviews ?? []).filter((r) => this.showArchived || !r.manifest.archived_at);
    const archived = (reviews ?? []).filter((r) => r.manifest.archived_at).length;
    const header = h_flex().h(44).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().font_semibold().child(this.picking === "empty" ? "No open review" : "Open review"))
      .child(div().flex_1())
      .when(this.picking === "other", (e) => e.child(button("picker-cancel", "Cancel", (cx) => this.back(cx), t)));
    const repoRow = h_flex().id("picker-repo").h(36).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.choosingRepo = !this.choosingRepo;
        cx.notify();
      })
      .child(div().text_color(t.dim).child("Repository"))
      .child(div().font_semibold().child(this.repo ?? "Choose…"))
      .child(div().text_color(t.dim).child(this.choosingRepo ? "▴" : "▾"));
    const status = this.githubStatus;
    const importRow = !status ? null : !status.connected
      ? h_flex().h(30).flex_none().px(14).items_center().border_b(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(`Importing GitHub PRs needs gh: ${status.error ?? "not signed in"}`)
      : v_flex().flex_none().px(14).py(6).gap(4).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_none().text_color(t.dim).child("GitHub PR"))
          .child(div().flex_1().min_w(0).h(28).child(Input.new(this.importInput).h_full().text_size(12)))
          .child(this.importing ? busy("Importing…", t) : button("picker-import", "Import", (cx) => this.importPr(cx), t, true)))
        .when(Boolean(this.importError), (e) => e.child(div().text_size(11).text_color(t.ansi1).child(this.importError)));
    const notice = this.pickerNotice
      ? div().flex_none().px(14).py(6).border_b(1).border_color(t.border).text_size(11).text_color(t.ansi1).child(this.pickerNotice)
      : null;
    let list;
    if (this.error && this.offline) {
      list = this.renderSetup(t, (cx) => this.openPicker(this.picking, cx));
    } else if (this.error) {
      list = this.message(this.error, t, h_flex().gap(8)
        .child(button("picker-retry", "Retry", (cx) => this.openPicker(this.picking, cx), t))
        .child(button("picker-settings", "Server settings", () => openSettings(), t)));
    } else if (this.choosingRepo || !this.repo) {
      list = (this.repos ?? []).map((r) =>
        h_flex().id(`repo-${r.name}`).h(30).flex_none().px(14).gap(8).items_center().cursor_pointer()
          .when(r.name === this.repo, (e) => e.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.repo = r.name;
            this.choosingRepo = false;
            cx.spawn(async (cx) => this.loadReviews(r.name, cx));
            cx.notify();
          })
          .child(div().child(r.name))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).text_size(11).child(repoRoot(r))));
    } else if (!reviews) {
      list = this.message("Loading reviews…", t);
    } else if (!shown.length) {
      list = this.message(`No ${archived ? "open " : ""}reviews in ${this.repo}`, t);
    } else {
      list = shown.map((r) => {
        const m = r.manifest;
        const open = this.openHere.get(reviewLabel(this.repo, m.number));
        const isThis = sameReview(this.current, { repo: this.repo, review: m.number });
        return v_flex().id(`review-${m.number}`).flex_none().px(14).py(7).gap(2).cursor_pointer().border_b(1).border_color(t.border)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(this.repo, m.number, cx))
          .child(h_flex().gap(8).items_center()
            .child(div().text_color(t.dim).child(`#${m.number}`))
            .child(div().flex_1().min_w(0).truncate().child(m.name ?? m.revset))
            .when(Boolean(open) || isThis, (e) => e.child(chip(isThis ? "This tab" : "Open in this space", t.accent, t)))
            .when(Boolean(m.archived_at), (e) => e.child(chip("Archived", null, t))))
          .child(h_flex().gap(10).text_size(11).text_color(t.dim)
            .child(div().child(authorName(m.created_by)))
            .child(div().child(`${r.published_comment_count} comments`))
            .child(div().child(`patchset ${m.current_patchset}`)));
      });
    }
    return v_flex().flex_1().min_h(0)
      .child(header)
      .when(Boolean(importRow), (e) => e.child(importRow))
      .when(Boolean(notice), (e) => e.child(notice))
      .child(repoRow)
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("picker-list").absolute().inset_0().overflow_y_scroll().children(Array.isArray(list) ? list : [list]))
        .child(Scrollbar.vertical("picker-list").absolute().inset_0()))
      .when(archived > 0 && !this.choosingRepo, (e) => e.child(h_flex().id("picker-archived").h(30).flex_none().px(14).items_center().border_t(1).border_color(t.border)
        .text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.showArchived = !this.showArchived;
          cx.notify();
        })
        .child(this.showArchived ? "Hide archived reviews" : `Show ${archived} archived`)));
  }

  renderReview(t) {
    if (this.error && !this.view && this.offline) return this.renderSetup(t, (cx) => this.load(cx));
    if (this.error && !this.view) {
      return this.message(this.error, t, h_flex().gap(8)
        .child(button("review-retry", "Retry", (cx) => this.load(cx), t))
        .child(button("review-settings", "Server settings", () => openSettings(), t))
        .child(button("review-close", "Close review", (cx) => this.closeReview(cx), t)));
    }
    if (!this.view) return this.message("Loading review…", t);
    const view = this.view;
    const m = view.manifest;
    const drafts = (view.drafts?.comments?.length ?? 0) + (view.drafts?.responses?.length ?? 0);
    const header = h_flex().h(44).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().text_color(t.dim).child(reviewLabel(this.current.repo, m.number)))
      .child(div().flex_1().min_w(0).truncate().font_semibold().child(m.name ?? m.revset))
      .child(button("review-version", this.versionLabel(), (cx) => {
        this.choosingPatchset = !this.choosingPatchset;
        cx.notify();
      }, t))
      .when(Boolean(m.archived_at), (e) => e.child(chip("Archived", null, t)))
      .when(Boolean(this.busy), (e) => e.child(chip("Saving…", null, t)))
      .when(Boolean(this.notice), (e) => e.child(div().max_w(260).truncate().text_size(11).text_color(t.ansi1).child(this.notice)))
      .when(view.is_stale && !this.awaitingView, (e) => e.child(button("review-patchset", "New patchset", (cx) => this.newPatchset(cx), t)))
      .when(Boolean(this.awaitingView) && !this.busy, (e) => e.child(button("review-reload", "Reload", (cx) => this.retryView(cx), t, true)))
      .child(button("review-open", "Open review", (cx) => this.openPicker("other", cx), t))
      .child(button("review-close", "Close review", (cx) => this.closeReview(cx), t))
      .child(button("review-settings-open", "Settings", () => openSettings(), t))
      .when(Boolean(this.told) && drafts === 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(this.told)))
      .when(drafts > 0 && Boolean(this.sessionBlocked()), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(`Publish from ${this.sessionBlocked()}`)))
      .when(drafts > 0 && !this.sessionBlocked(), (e) => e
        .child(button("review-discard", this.confirmingDiscard() ? `Discard ${drafts}?` : "Discard", (cx) => this.discard(cx), t)))
      .child(this.renderPublish(drafts > 0 && !this.sessionBlocked(), drafts, Boolean(m.github_pr), t))
      .when(Boolean(this.drift) && sameReview(this.drift?.target, this.current) && !this.sessionBlocked(), (e) => e
        .child(div().max_w(260).truncate().text_size(11).text_color(t.ansi1).child("PR changed on GitHub since it was imported"))
        .child(this.drift.event === "COMMENT"
          ? button("review-reimport", "Re-import and publish", (cx) => this.publish(cx, { ...this.drift, reimport: true }), t, true)
          : button("review-reimport", "Re-import to review", (cx) => this.reimportForVerdict(cx), t, true)));
    const summary = this.renderSummary(m, t);
    const content = view.diff_unavailable
      ? this.message("This review's commits are no longer in the repo, so there's no diff to show.", t)
      : h_flex().flex_1().min_h(0).child(this.renderSidebar(t)).child(this.renderSidebarDivider(t)).child(this.renderDiff(t));
    return v_flex().flex_1().min_h(0).child(header)
      .when(Boolean(m.github_pr), (e) => e.child(this.renderPrBar(m.github_pr, drafts, t)))
      .when(this.choosingPatchset, (e) => e.child(this.renderVersions(t))).child(summary).child(content);
  }

  versionLabel() {
    const shown = this.patchset ?? this.latestPatchset();
    return `PS${shown}${this.patchset == null ? " (latest)" : ""} vs ${this.compare == null ? "base" : `PS${this.compare}`} ▾`;
  }

  renderVersions(t) {
    const patchsets = [...this.view.manifest.patchsets].sort((a, b) => b.n - a.n);
    const shown = this.patchset ?? this.latestPatchset();
    const row = (label, items) => h_flex().gap(6).items_center().child(div().w(90).flex_none().text_size(11).text_color(t.dim).child(label)).children(items);
    return v_flex().flex_none().px(14).py(8).gap(6).border_b(1).border_color(t.border).bg(t.surface)
      .child(row("Patchset", patchsets.map((p) => this.toggleChip(`ps-${p.n}`, `PS${p.n}${p.n === this.latestPatchset() ? " (latest)" : ""} · ${p.recorded_at.slice(0, 10)}`,
        p.n === shown, t.accent, (cx) => this.selectVersion(p.n, this.compare, cx), t))))
      .child(row("Compared to", [
        this.toggleChip("cmp-base", "base", this.compare == null, t.accent, (cx) => this.selectVersion(shown, null, cx), t),
        ...patchsets.filter((p) => p.n < shown).map((p) => this.toggleChip(`cmp-${p.n}`, `PS${p.n}`, this.compare === p.n, t.accent, (cx) => this.selectVersion(shown, p.n, cx), t)),
      ]));
  }

  renderSummary(m, t) {
    const archived = Boolean(m.archived_at);
    const bar = h_flex().h(32).flex_none().px(14).gap(8).items_center().text_size(12)
      .child(div().flex_none().text_color(t.dim).child("Revset"))
      .child(div().min_w(0).truncate().font_family(mono()).text_size(11).child(m.revset))
      .when(Boolean(m.bookmark), (e) => e.child(chip(m.bookmark, null, t)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`by ${authorName(m.created_by)}`))
      .child(div().flex_1())
      .child(button("summary-archive", archived ? "Unarchive" : "Archive", (cx) => this.toggleArchive(cx), t))
      .child(button("summary-delete", this.confirmDelete ? "Delete for everyone?" : "Delete", (cx) => this.deleteReview(cx), t))
      .child(button("summary-toggle", this.showSummary ? "Hide description" : "Show description", (cx) => {
        this.showSummary = !this.showSummary;
        cx.notify();
      }, t));
    const commit = (this.view.commits ?? []).find((c) => c.change_id === this.wantedCommit());
    const text = commit ? commit.description.trim() : m.summary;
    const body = text
      ? TextView.markdown(commit ? `bunkai-commit-text-${commit.commit_id}` : "bunkai-summary-text", text)
      : div().text_color(t.dim).child("No description");
    return v_flex().flex_none().border_b(1).border_color(t.border).bg(t.surface)
      .child(bar)
      .when(this.showSummary, (e) => e.child(div().max_h(200).flex_none().relative()
        .child(div().id("bunkai-summary").max_h(200).overflow_y_scroll().px(14).pb(10).text_size(13)
          .when(Boolean(commit), (e) => e.child(h_flex().gap(6).pb(4).text_size(11).text_color(t.dim)
            .child(div().flex_none().child("Commit"))
            .child(div().flex_none().font_family(mono()).text_color(t.accent).child(commit.change_id.slice(0, 8)))))
          .child(body))));
  }

  // ---- Sidebar width ---------------------------------------------------------

  // At least SIDEBAR_MIN, at most half the pane (never below the minimum, however narrow the pane).
  clampSidebar(width) {
    const most = Math.max(SIDEBAR_MIN, Math.floor(this.width / 2));
    return Math.min(most, Math.max(SIDEBAR_MIN, Math.round(width)));
  }

  sidebarWidth() {
    if (this.sidebarDrag) return this.sidebarDrag.width;
    const saved = Number(shared(SIDEBAR_SHARED));
    return this.clampSidebar(Number.isFinite(saved) && saved > 0 ? saved : SIDEBAR_WIDTH);
  }

  // What the diff's rows are laid out for. While dragging they keep the width they had, and are laid out again on
  // release: doing it on every move would stutter on long reviews.
  diffLayoutWidth() {
    const sidebar = this.sidebarDrag ? this.sidebarDrag.from : this.sidebarWidth();
    return this.width - sidebar - DIVIDER_WIDTH;
  }

  // Saved once, on release: every shared write redraws every mod.
  endSidebarDrag(cx) {
    const drag = this.sidebarDrag;
    if (!drag) return;
    this.sidebarDrag = null;
    if (drag.width !== drag.from) setShared(SIDEBAR_SHARED, drag.width);
    this.rowsFor = null;
    cx.notify();
  }

  // Drag to resize the sidebar; double-click to put it back to its default width.
  renderSidebarDivider(t) {
    const dragging = Boolean(this.sidebarDrag);
    return div().id("bunkai-sidebar-divider").w(DIVIDER_WIDTH).flex_none().h_full().flex().justify_center().cursor_col_resize()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count >= 2) {
          this.sidebarDrag = null;
          setShared(SIDEBAR_SHARED, null);
          this.rowsFor = null;
          cx.notify();
          return;
        }
        const width = this.sidebarWidth();
        this.sidebarDrag = { x: e.position.x, from: width, width };
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        const drag = this.sidebarDrag;
        if (!drag) return;
        // A release outside the window never arrives: the next move without the button ends the drag.
        if (e.pressed_button !== "left") {
          this.endSidebarDrag(cx);
          return;
        }
        const width = this.clampSidebar(drag.from + (e.position.x - drag.x) / zoom());
        if (width === drag.width) return;
        drag.width = width;
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => this.endSidebarDrag(cx))
      .child(div().w(dragging ? 2 : 1).h_full().bg(dragging ? t.accent : t.border));
  }

  // ---- Sidebar sections ------------------------------------------------------

  sections() {
    const saved = shared(SECTIONS_SHARED);
    return saved && typeof saved === "object" ? saved : {};
  }

  folded(key) {
    return (this.sections().collapsed ?? []).includes(key);
  }

  toggleSection(key, cx) {
    const saved = this.sections();
    const collapsed = new Set(saved.collapsed ?? []);
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    setShared(SECTIONS_SHARED, { ...saved, collapsed: [...collapsed] });
    cx.notify();
  }

  sectionHeight(key) {
    if (this.sectionDrag?.key === key) return this.sectionDrag.height;
    const saved = Number(this.sections().heights?.[key]);
    return Math.max(SECTION_HEIGHTS[key], Number.isFinite(saved) ? saved : 0);
  }

  saveSectionHeight(key, height) {
    const saved = this.sections();
    setShared(SECTIONS_SHARED, { ...saved, heights: { ...saved.heights, [key]: height } });
  }

  // A section's title folds it; its header row and buttons stay.
  sectionTitle(key, label, t) {
    return div().id(`section-${key}`).flex_none().font_semibold().cursor_pointer().hover((s) => s.text_color(t.accent))
      .on_click((_e, cx) => this.toggleSection(key, cx))
      .child(`${this.folded(key) ? "▸" : "▾"} ${label}`);
  }

  // The line under a section: drag it down to give the section more room, double-click to put it back.
  renderSectionHandle(key, t) {
    const dragging = this.sectionDrag?.key === key;
    return div().id(`section-handle-${key}`).h(5).flex_none().w_full().flex().flex_col().justify_center().cursor_row_resize()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count >= 2) {
          this.sectionDrag = null;
          this.saveSectionHeight(key, null);
          cx.notify();
          return;
        }
        const height = this.sectionHeight(key);
        // Files can give up what it has beyond its minimum.
        this.sectionDrag = { key, y: e.position.y, from: height, height, most: height + Math.max(0, (this.filesHeight ?? 0) - FILES_MIN) };
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        const drag = this.sectionDrag;
        if (!drag || drag.key !== key) return;
        if (e.pressed_button !== "left") {
          this.endSectionDrag(cx);
          return;
        }
        const height = Math.round(Math.min(drag.most, Math.max(SECTION_HEIGHTS[key], drag.from + (e.position.y - drag.y) / zoom())));
        if (height === drag.height) return;
        drag.height = height;
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (this.sectionDrag?.key === key) this.endSectionDrag(cx);
      })
      .child(div().h(dragging ? 2 : 1).w_full().bg(dragging ? t.accent : t.border));
  }

  endSectionDrag(cx) {
    const drag = this.sectionDrag;
    if (!drag) return;
    this.sectionDrag = null;
    if (drag.height !== drag.from) this.saveSectionHeight(drag.key, drag.height);
    cx.notify();
  }

  renderSidebar(t) {
    const files = this.files;
    const at = files.findIndex((f) => f.path === this.currentFile);
    const added = files.reduce((n, f) => n + f.added, 0);
    const removed = files.reduce((n, f) => n + f.removed, 0);
    const counts = (path) => this.threads.byFile.get(path);
    const header = h_flex().h(34).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border).text_size(12)
      .child(this.sectionTitle("files", `Files (${files.length})`, t))
      .child(div().flex_1())
      .child(button("file-prev", "‹", (cx) => this.stepFile(-1, cx), t))
      .child(div().text_size(11).text_color(t.dim).child(`${at + 1}/${files.length}`))
      .child(button("file-next", "›", (cx) => this.stepFile(1, cx), t))
      .child(div().text_size(11).text_color(t.ansi2).child(`+${added}`))
      .child(div().text_size(11).text_color(t.ansi1).child(`−${removed}`));
    const rows = treeRows(this.tree, this.collapsedFolders).map((row) => {
      const indent = 8 + row.depth * 12;
      if (row.type === "folder") {
        const node = row.node;
        const open = !this.collapsedFolders.has(node.path);
        return h_flex().id(`folder-${node.path}`).h(24).flex_none().pl(indent).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleFolder(node.path, cx))
          .child(div().w(10).flex_none().text_color(t.dim).text_size(10).child(open ? "▾" : "▸"))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(node.name))
          .child(div().text_size(11).text_color(t.ansi2).child(`+${node.added}`))
          .child(div().text_size(11).text_color(t.ansi1).child(`−${node.removed}`));
      }
      const f = row.file;
      const group = counts(f.path);
      const comments = group ? group.file.length + group.elsewhere.length + [...group.inline.values()].reduce((n, l) => n + l.length, 0) : 0;
      return h_flex().id(`tree-${f.path}`).h(24).flex_none().pl(indent).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
        .when(this.currentFile === f.path, (e) => e.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.jumpToFile(f.path, cx))
        .child(div().w(10).flex_none().text_size(10).text_color(statusColor(f.status, t)).child(STATUS_LETTERS[f.status] ?? "?"))
        .child(div().flex_1().min_w(0).truncate().child(row.name))
        .when(comments > 0, (e) => e.child(chip(String(comments), t.accent, t)))
        .child(div().text_size(11).text_color(t.ansi2).child(`+${f.added}`))
        .child(div().text_size(11).text_color(t.ansi1).child(`−${f.removed}`));
    });
    return v_flex().w(this.sidebarWidth()).flex_none().h_full().text_size(12)
      .child(this.renderAgents(t))
      .child(this.renderGithub(t))
      .child(this.renderCommits(t))
      .child(header)
      .child(div().id("bunkai-files").flex_1().min_h(0).relative()
        .on_size_change((size) => {
          this.filesHeight = size.height / zoom();
        })
        .when(!this.folded("files"), (e) => e
          .child(v_flex().id("bunkai-tree").absolute().inset_0().overflow_y_scroll().p(4).children(rows))
          .child(Scrollbar.vertical("bunkai-tree").absolute().inset_0())));
  }

  renderAgents(t) {
    if (!this.space || !this.current) return div();
    const labels = labelsByAgent();
    const mine = reviewKey(this.current.repo, this.current.review);
    const here = [];
    const unassigned = [];
    const elsewhere = [];
    for (const agent of agentsInSpace(this.space)) {
      const label = labels.get(agent.address);
      if (label === mine) {
        here.push(agent);
        continue;
      }
      const check = checkLabel(label, this.repos, this.openInSpace);
      if (check.kind === "ok") elsewhere.push([agent, `on ${check.repo}#${check.review}`]);
      else unassigned.push([agent, check.kind === "error" ? check.message : null]);
    }
    const row = (agent, note, action, error) => h_flex().id(`agent-${agent.address}`).h(26).flex_none().px(10).gap(6).items_center().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => run("agent.focus", { terminal: agent.address }))
      .child(div().w(7).h(7).flex_none().rounded(4).bg(t[agent.status] ?? t.dim))
      .child(div().flex_none().child(agent.program?.name ?? agent.app ?? agent.address))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(error ? t.ansi1 : t.dim)
        .child(error ?? note ?? (this.moving.has(agent.address) ? "moving here…" : agent.title)))
      .when(Boolean(action), (e) => e.child(action));
    const group = (title, items) => (items.length ? [div().px(10).pt(4).text_size(10).text_color(t.dim).child(title), ...items] : []);
    const rows = [
      ...group("On this review", here.map((a) => row(a, a.tab === this.tab ? null : "moving here…",
        button(`unassign-${a.address}`, "Unassign", (cx) => this.assign(a, UNASSIGNED, cx), t)))),
      ...group("Unassigned", unassigned.map(([a, error]) => row(a, null, button(`assign-${a.address}`, "Assign here", (cx) => this.assign(a, mine, cx), t), error))),
      ...(elsewhere.length ? [
        div().id("agents-others").px(10).pt(4).text_size(10).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => {
            this.showOtherAgents = !this.showOtherAgents;
            cx.notify();
          })
          .child(`${this.showOtherAgents ? "▾" : "▸"} On other reviews (${elsewhere.length})`),
        ...(this.showOtherAgents ? elsewhere.map(([a, note]) => row(a, note, button(`move-${a.address}`, "Move here", (cx) => this.assign(a, mine, cx), t))) : []),
      ] : []),
    ];
    const folded = this.folded("agents");
    return v_flex().flex_none()
      .child(h_flex().h(34).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(this.sectionTitle("agents", `Agents (${here.length})`, t))
        .child(div().flex_1())
        .child(button("agent-new", "+ Agent", (cx) => this.newAgent(cx), t)))
      .when(!folded, (e) => e
        .child(v_flex().id("bunkai-agents").max_h(this.sectionHeight("agents") - 34).overflow_y_scroll().py(2)
          .children(rows.length ? rows : [div().px(10).py(6).text_size(11).text_color(t.dim).child("No agents in this space")]))
        .child(this.renderSectionHandle("agents", t)));
  }

  renderGithub(t) {
    if (!this.current || !this.view) return div();
    const g = this.github;
    const prs = g.prs ?? [];
    const sync = g.repo && g.review && g.prs ? syncProblem(prs, g.review) : null;
    const line = (text, color) => div().px(10).py(3).text_size(11).text_color(color ?? t.dim).child(text);
    const rows = [];
    if (g.error) rows.push(line(g.error, t.ansi1));
    else if (!g.prs) rows.push(line("Looking for pull requests…"));
    else if (!prs.length) rows.push(line("No pull request has this review's commits"));
    if (sync) {
      rows.push(h_flex().px(10).py(2).gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.blocked).child(sync.text))
        .when(Boolean(sync.push?.length && g.repo?.remote), (e) => e.child(g.pushing
          ? busy("Pushing…", t)
          : button("gh-push", "Push", (cx) => this.pushBranches(sync.push, cx), t))));
    }
    for (const pr of prs) rows.push(this.renderPr(pr, prs, sync, t));
    if (g.cleanup) rows.push(this.renderCleanup(g.cleanup, t));
    if (g.note) rows.push(line(g.note));
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(h_flex().h(34).flex_none().px(10).gap(6).items_center().when(!this.folded("github"), (e) => e.border_b(1).border_color(t.border))
        .child(this.sectionTitle("github", g.prs ? `GitHub (${prs.length})` : "GitHub", t))
        .when(Boolean(g.repo), (e) => e.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(g.repo.slug)))
        .child(div().flex_1())
        .child(g.loading ? busy("Refreshing…", t) : button("gh-refresh", "↻", (cx) => this.refreshGithub(cx), t)))
      .when(!this.folded("github"), (e) => e.child(v_flex().py(2).children(rows)));
  }

  renderPr(pr, prs, sync, t) {
    const g = this.github;
    const open = pr.state === "OPEN";
    const blocker = mergeBlocker(pr, prs, g.repo, sync) ?? this.mergeViewBlocked();
    const [checkText, checkColor] = {
      passing: ["checks ✓", t.ansi2], pending: ["checks …", t.blocked], failing: ["checks ✗", t.ansi1], none: ["no checks", null],
    }[checksState(pr)];
    const state = pr.state === "MERGED" ? chip("Merged", t.ansi5, t) : pr.state === "CLOSED" ? chip("Closed", t.ansi1, t)
      : pr.isDraft ? chip("Draft", null, t) : null;
    const merging = g.merging === pr.number;
    const mergeLabel = confirming(g, pr) ? `${g.repo.method} merge into ${pr.baseRefName}?` : "Merge";
    return v_flex().id(`pr-${pr.number}`).flex_none().px(10).py(4).gap(3)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_none().text_color(t.accent).child(`#${pr.number}`))
        .child(div().flex_1().min_w(0).truncate().child(pr.title))
        .when(Boolean(state), (e) => e.child(state)))
      .child(h_flex().gap(6).items_center()
        .when(open, (e) => e.child(chip(checkText, checkColor, t)))
        .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(`${pr.headRefName} → ${pr.baseRefName}`))
        .child(button(`pr-web-${pr.number}`, "↗", () => {
          exec("open", [pr.url]).catch(() => null);
        }, t))
        .when(open && !blocker, (e) => e.child(merging
          ? busy("Merging…", t)
          : button(`pr-merge-${pr.number}`, mergeLabel, (cx) => this.mergePr(pr, cx), t, true))))
      .when(open && Boolean(blocker) && blocker !== sync?.text, (e) => e.child(div().text_size(10).text_color(t.dim).child(blocker)))
      // gh can't hold a merge to a base, so say so before the click that merges.
      .when(open && confirming(g, pr), (e) => e.child(div().text_size(10).text_color(t.dim)
        .child(`If #${pr.number} is retargeted after this click, the merge follows it, and the local tidy-up won't run`)));
  }

  renderCleanup(c, t) {
    const text = {
      told: `Asked ${c.address} to tidy up the local repo`,
      skipped: `Not tidied up: ${c.text}`,
      failed: `Tidy-up failed: ${c.text}`,
    }[c.state];
    return h_flex().px(10).py(3).gap(6).items_center()
      .child(div().flex_1().min_w(0).text_size(11).text_color(c.state === "failed" ? t.ansi1 : t.dim).child(text));
  }


  renderCommits(t) {
    const commits = this.view.commits ?? [];
    if (!commits.length) return div();
    const counts = new Map();
    for (const c of [...this.view.comments, ...(this.view.drafts?.comments ?? [])]) counts.set(c.anchor_change_id, (counts.get(c.anchor_change_id) ?? 0) + 1);
    const selected = this.wantedCommit();
    const at = selected ? commits.findIndex((c) => c.change_id === selected) : -1;
    const header = h_flex().h(34).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
      .child(this.sectionTitle("commits", `Commits (${commits.length})`, t))
      .child(div().flex_1())
      .child(button("commit-prev", "‹", (cx) => this.stepCommit(-1, cx), t))
      .child(div().text_size(11).text_color(t.dim).child(at < 0 ? "All" : `${at + 1}/${commits.length}`))
      .child(button("commit-next", "›", (cx) => this.stepCommit(1, cx), t));
    const date = (stamp) => (stamp ? stamp.slice(0, 10) : "");
    const rows = commits.map((c) => {
      const comments = counts.get(c.change_id) ?? 0;
      return v_flex().id(`commit-${c.change_id}`).flex_none().px(10).py(5).gap(1).rounded(6).cursor_pointer()
        .when(selected === c.change_id, (e) => e.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.selectCommit(c, cx))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().font_family(mono()).text_size(11).text_color(t.accent).child(c.change_id.slice(0, 8)))
          .child(div().flex_1().min_w(0).truncate().child(c.description_first_line || "(no description)"))
          .when(comments > 0, (e) => e.child(chip(String(comments), t.accent, t)))
          .when((c.conflict_paths ?? []).length > 0, (e) => e.child(chip("conflict", t.ansi1, t))))
        .child(h_flex().gap(6).text_size(10).text_color(t.dim)
          .child(div().font_family(mono()).child(c.commit_id.slice(0, 8)))
          .child(div().min_w(0).truncate().child(c.author_email ?? ""))
          .child(div().flex_none().child(date(c.author_timestamp))));
    });
    return v_flex().flex_none()
      .child(header)
      .when(!this.folded("commits"), (e) => e
        .child(v_flex().id("bunkai-commits").max_h(this.sectionHeight("commits") - 34).overflow_y_scroll().p(4).children(rows))
        .child(this.renderSectionHandle("commits", t)));
  }

  toggleChip(id, label, on, color, onClick, t) {
    return div().id(id).flex_none().px(6).py(1).rounded(4).border_1().border_color(on ? color : t.border).text_size(11).cursor_pointer()
      .text_color(on ? color : t.dim)
      .when(on, (e) => e.bg(`${color}22`))
      .on_click((_e, cx) => onClick(cx))
      .child(label);
  }

  renderSearch(t) {
    const count = this.matches.length ? `${this.matchAt < 0 ? "–" : this.matchAt + 1}/${this.matches.length}` : this.searchQuery ? "No matches" : "";
    return h_flex().h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          this.openSearch(cx);
          cx.stop_propagation();
        }
      })
      .child(div().id("bunkai-search").flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent).text_size(12)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Input.new(this.searchInput).h_full().text_size(12).text_color(t.foreground)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(count))
      .child(button("match-prev", "‹", (cx) => this.stepMatch(-1, cx), t))
      .child(button("match-next", "›", (cx) => this.stepMatch(1, cx), t))
      .child(button("search-close", "Close", (cx) => this.openSearch(cx), t));
  }

  renderToolbar(t) {
    // The comments the arrows step through: what the diff shows, so a selected commit counts only its own.
    const stops = this.currentRows().filter((row) => row.kind === "thread" || row.kind === "marker");
    const at = this.thread ? stops.findIndex((row) => row.thread.comment.comment_id === this.thread) : -1;
    const position = at >= 0 ? `${at + 1}/${stops.length}` : String(stops.length);
    const statuses = [["draft", "Draft", t.ansi3], ["open", "Open", t.ansi4], ["resolved", "Resolved", t.ansi2]];
    const flags = [["must-do", "Must do", t.ansi1], ["suggestion", "Suggestion", t.ansi4], ["question", "Question", t.ansi5]];
    const modes = [["both", "Both"], ["diff", "Diff"], ["comments", "Comments"]];
    return h_flex().min_h(34).flex_none().flex_wrap().px(12).py(4).gap(6).items_center().border_b(1).border_color(t.border).text_size(11)
      .child(div().flex_none().text_color(t.dim).child("Comments"))
      .child(button("comment-prev", "‹", (cx) => this.stepComment(-1, cx), t))
      .child(div().flex_none().text_color(t.dim).child(position))
      .child(button("comment-next", "›", (cx) => this.stepComment(1, cx), t))
      .child(div().w(10).flex_none())
      .children(statuses.map(([key, label, color]) => this.toggleChip(`status-${key}`, label, this.statuses.has(key), color, (cx) => this.toggleIn(this.statuses, key, cx), t)))
      .child(div().w(10).flex_none())
      .children(flags.map(([key, label, color]) => this.toggleChip(`flag-filter-${key}`, label, this.flags.has(key), color, (cx) => this.toggleIn(this.flags, key, cx), t)))
      .child(div().flex_1().min_w(8))
      .child(this.toggleChip("search-toggle", "Search", this.searchOpen, t.accent, (cx) => this.openSearch(cx), t))
      .children(modes.map(([key, label]) => this.toggleChip(`mode-${key}`, label, this.viewMode === key, t.accent, (cx) => {
        this.viewMode = key;
        this.bump();
        cx.notify();
      }, t)));
  }

  // The current file's controls: rows inside the list can't hold buttons, so they live here, above it.
  renderFileBar(t) {
    const file = this.files.find((f) => f.path === this.currentFile);
    if (!file) return div();
    const collapsed = this.collapsed.has(file.path);
    return h_flex().h(34).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
      .child(button("bar-collapse", collapsed ? "▸" : "▾", (cx) => this.toggleFile(file.path, cx), t))
      .child(div().flex_none().text_size(11).text_color(statusColor(file.status, t)).child(STATUS_LETTERS[file.status] ?? "?"))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(file.old_path ? `${file.old_path} → ${file.path}` : file.path))
      .child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${file.added}`))
      .child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${file.removed}`))
      .child(button("bar-layout", this.unified ? "Split" : "Unified", (cx) => {
        this.unified = !this.unified;
        this.bump();
        cx.notify();
      }, t))
      .when(file.status === "modified" || file.status === "renamed", (e) => e.child(button("bar-expand",
        this.isExpanded(file.path) ? "Collapse to diff" : "Expand file", (cx) => this.toggleExpand(file, cx), t)))
      .child(button("bar-top", "Top of file", (cx) => this.jumpToFile(file.path, cx), t))
      .when(this.writable(), (e) => e.child(button("bar-comment", "Comment on file", (cx) => this.openComposer({ kind: "file", file: file.path }, cx), t)));
  }

  renderDiff(t) {
    if (this.scopeLoading) return this.message("Loading commit…", t);
    if (!this.files.length) return this.message("No files changed", t);
    const rows = this.currentRows();
    if (this.rowsError) return this.message(`Couldn't draw this diff: ${this.rowsError}`, t);
    const list = v_virtual_list("bunkai-diff", rows.length, rows.map((r) => r.height), (i) => rows[i].key, (range) => {
      this.visibleStart = range.start;
      return rows.slice(range.start, range.end).map((row) => this.safeRow(row, t));
    }).track_scroll(this.scroll)
      .on_item_click((key, cx) => this.clickRow(key, cx))
      .on_item_secondary_click((key, event, cx) => this.openMenu(key, event, cx))
      .size_full();
    return v_flex().flex_1().min_w(0).h_full()
      .child(this.renderToolbar(t))
      .when(this.searchOpen, (e) => e.child(this.renderSearch(t)))
      .child(this.renderFileBar(t))
      .child(div().id("bunkai-diff-area").flex_1().min_h(0).relative().font_family(mono()).text_size(11)
        // The press before a click carries modifiers; the list's click report doesn't.
        .on_mouse_down("left", (event) => {
          this.shiftPressed = Boolean(event.modifiers?.shift);
          this.pressX = (event.local_position?.x ?? 0) / zoom();
          this.pressY = (event.local_position?.y ?? 0) / zoom();
        })
        // Esc backs out one step: the composer, then a reply, then the selected thread.
        .on_key_down((event, cx) => {
          if (event.key !== "escape") return;
          if (this.drawer === "compose") this.cancelComposer(cx);
          else if (this.replying) this.stopReply(cx);
          else if (this.thread) this.closeDrawer(cx);
          else return;
          cx.stop_propagation();
        })
        // Rows of a virtual list don't ask for a redraw when hover changes; redraw when the pointer crosses into
        // another line's band, so the hover marker follows it. Only the visible rows rebuild.
        .on_mouse_move((event, cx) => {
          const x = (event.local_position?.x ?? 0) / zoom();
          const band = `${Math.floor((event.local_position?.y ?? 0) / zoom() / LINE_HEIGHT)}:${x < this.splitX()}`;
          if (band !== this.hoverBand) {
            this.hoverBand = band;
            cx.notify();
          }
        })
        .on_size_change((size) => {
          this.diffWidth = size.width / zoom();
        })
        // The list only scrolls vertically: sideways wheel movement (a trackpad swipe, or shift+scroll) moves every
        // line's code by one shared offset instead, leaving the line numbers in place.
        .on_scroll_wheel((event, cx) => {
          const dx = event.delta?.x ?? 0;
          const dy = event.delta?.y ?? 0;
          const by = Math.abs(dx) > Math.abs(dy) ? dx : event.modifiers?.shift ? dy : 0;
          if (!by) return;
          const split = this.rows.some((row) => row.kind === "split");
          const visible = (split ? Math.min(this.splitX(), this.diffWidth - this.splitX()) : this.diffWidth) - 120;
          const most = Math.max(0, (this.widestLine ?? 0) * CHAR_WIDTH - visible + 24);
          const current = this.scrollX ?? 0;
          const next = Math.min(most, Math.max(0, current - by));
          if (Math.abs(next - current) >= 1) {
            this.scrollX = next;
            cx.notify();
          }
        })
        .child(list)
        .child(Scrollbar.vertical("bunkai-diff").viewport_from_layout().absolute().inset_0())
        .when(this.diffWidth > 0 && (this.rows ?? []).some((row) => row.kind === "split"), (e) => e.child(this.renderSplitHandle(t))));
  }

  // An error thrown inside a virtual list's render blanks the whole list without a word; show it on the row instead.
  safeRow(row, t) {
    try {
      return this.diffRow(row, t);
    } catch (e) {
      return div().w_full().h(row.height).flex_none().px(12).text_color(t.ansi1).truncate().child(`Can't draw this ${row.kind} row: ${e}`);
    }
  }

  // Rows hold no handlers and no state: the list reports clicks by key (clickRow).
  diffRow(row, t) {
    switch (row.kind) {
      case "gap":
        return div().w_full().h(row.height).flex_none();
      case "file": {
        const f = row.info;
        return h_flex().w_full().h(row.height).flex_none().px(12).gap(8).items_center().bg(row.match ? `${t.ansi3}33` : t.raised).border_t(1).border_b(1).border_color(t.border)
          .font_family(settings().ui_font ?? "Geist").text_size(12)
          .child(div().w(10).flex_none().text_color(t.dim).child(row.collapsed ? "▸" : "▾"))
          .child(div().flex_none().text_size(11).text_color(statusColor(f.status, t)).child(STATUS_LETTERS[f.status] ?? "?"))
          .child(div().flex_1().min_w(0).truncate().child(f.old_path ? `${f.old_path} → ${f.path}` : f.path))
          .child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.added}`))
          .child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.removed}`));
      }
      // The band between hunks (their headers and the rows that show what's hidden) is tinted, so a block of code
      // visibly starts and ends.
      case "hunk":
        return div().relative().w_full().h(row.height).flex_none().px(12).flex().items_center().bg(`${t.accent}1a`).text_color(t.dim)
          .when(row.split, (e) => e.child(this.splitDivider(t)))
          .child(div().relative().child(row.text));
      case "composer":
        return this.composerRow(row, t);
      case "expand":
        return div().relative().w_full().h(row.height).flex_none().px(12).flex().items_center().bg(`${t.accent}1a`).text_color(t.accent)
          .text_size(11).cursor_pointer().hover((s) => s.bg(`${t.accent}33`)).font_family(settings().ui_font ?? "Geist")
          .when(row.split, (e) => e.child(this.splitDivider(t)))
          .child(div().relative().child(row.text));
      case "note":
        return div().w_full().h(row.height).flex_none().px(12).flex().items_center().text_color(row.error ? t.ansi1 : t.dim).child(row.text);
      case "thread":
        return this.threadCard(row, t);
      case "marker":
        return this.threadMarker(row, t);
      case "split":
        return this.splitRow(row, t);
      case "fold":
        return h_flex().w_full().h(row.height).flex_none().pl(CARD_INDENT).pr(12).gap(6).items_center().text_size(10).text_color(t.dim)
          .font_family(settings().ui_font ?? "Geist")
          .child(div().flex_none().child(row.open ? "▾" : "▸"))
          .child(div().flex_1().min_w(0).truncate().child(`${row.count} resolved comment${row.count === 1 ? "" : "s"} on this file`));
      default:
        return this.lineRow(row, t);
    }
  }

  pieces(list, origin, t) {
    const colors = diffColors(t);
    const changedBg = origin === "added" ? colors.addWord : colors.removeWord;
    return list.map((piece) => div().flex_none().whitespace_nowrap().text_color(SYNTAX_COLORS[piece.kind]?.(t) ?? t.foreground)
      .when(piece.kind === "keyword", (e) => e.font_semibold())
      .when(piece.changed, (e) => e.bg(changedBg).rounded(2))
      .child(piece.text));
  }

  lineTint(e, origin, selected, t, match) {
    if (match === "current") return e.bg(`${t.ansi3}55`);
    if (match === "other") return e.bg(`${t.ansi3}22`);
    if (selected) return e.bg(`${t.accent}33`);
    if (origin === "added") return e.bg(diffColors(t).addRow);
    if (origin === "removed") return e.bg(diffColors(t).removeRow);
    return e;
  }

  gutter(width, number, origin, t) {
    return div().w(width).flex_none().h_full().flex().items_center().justify_end().pr(4).text_color(origin === "context" ? t.dim : t.muted)
      .child(number == null ? "" : String(number));
  }

  // Behind a thread or marker under a line, the colors of that line, so the comment doesn't cut a gap in a block.
  underlay(row, t) {
    const under = row.under;
    if (!under) return null;
    const tint = (origin, empty, side = null) => {
      const box = side ? this.half(div().h_full(), side) : div().size_full();
      if (empty) return box.bg(t.raised);
      return this.lineTint(box, origin, false, t);
    };
    if (under.split) {
      return h_flex().absolute().inset_0()
        .child(tint(under.left, under.left == null, "left"))
        .child(tint(under.right, under.right == null, "right"));
    }
    return h_flex().absolute().inset_0().child(tint(under.origin, false));
  }

  // An overlay over the whole row whose hover style shows a "+" in the left gutter and tints the row, as the
  // web UI's comment icon does. Hover is a style, so it costs no handler and no script work as the pointer moves.
  // Hover may only restyle the box, not its text, so the whole overlay (tint and "+") fades in with opacity.
  hoverMark(row, t) {
    if (!this.writable()) return null;
    return h_flex().absolute().inset_0().items_center().pl(2).bg(`${t.accent}14`).text_color(t.accent).text_size(12).font_semibold()
      .opacity(0)
      .hover((s) => s.opacity(1))
      .child("+");
  }

  lineRow(row, t) {
    const marker = row.origin === "added" ? "+" : row.origin === "removed" ? "−" : " ";
    const mark = this.hoverMark(row, t);
    return this.lineTint(h_flex().relative().w_full().h(row.height).flex_none().gap(8).pl(14).overflow_hidden(), row.origin, row.selected, t, row.match)
      .child(this.gutter(38, row.base, row.origin, t))
      .child(this.gutter(38, row.tip, row.origin, t))
      .child(div().w(10).flex_none().text_color(row.origin === "added" ? diffColors(t).add : diffColors(t).remove).child(marker))
      .child(this.code(row.pieces, row.origin, t))
      .when(Boolean(mark), (e) => e.child(mark));
  }

  // A line's code, shifted left by the diff's sideways scroll.
  code(pieces, origin, t) {
    return div().flex_1().min_w(0).h_full().overflow_hidden().relative()
      .child(h_flex().absolute().top(0).bottom(0).left(-(this.scrollX ?? 0)).items_center().children(this.pieces(pieces, origin, t)));
  }

  splitHalf(half, t, divider, match) {
    // Every side-by-side row splits at the same place, the divider being the right half's left edge, so it lines up.
    const box = this.half(h_flex().relative().min_w(0).h_full().gap(6).pl(14).overflow_hidden(), divider ? "right" : "left")
      .when(divider, (e) => e.border_l(1).border_color(t.border));
    if (!half) return box.bg(`${t.raised}`);
    const marker = half.origin === "added" ? "+" : half.origin === "removed" ? "−" : " ";
    const mark = this.hoverMark(half, t);
    return this.lineTint(box, half.origin, half.selected, t, match)
      .child(this.gutter(42, half.number, half.origin, t))
      .child(div().w(10).flex_none().text_color(half.origin === "added" ? diffColors(t).add : diffColors(t).remove).child(marker))
      .child(this.code(half.pieces, half.origin, t))
      .when(Boolean(mark), (e) => e.child(mark));
  }

  // The left half's share of the diff's width side by side; while the divider is dragged, rows keep the old split.
  splitRatio() {
    if (this.splitDrag) return this.splitDrag.from;
    const saved = Number(shared(SPLIT_SHARED));
    return Number.isFinite(saved) && saved > 0 ? Math.min(SPLIT_RANGE[1], Math.max(SPLIT_RANGE[0], saved)) : 0.5;
  }

  // Where the divider is, in layout px from the diff's left edge.
  splitX() {
    return Math.round((this.diffWidth || 0) * this.splitRatio());
  }

  // One half of a side-by-side row: the left at the split, the right taking the rest, so the divider (the right half's
  // left border) lines up in every row whatever padding a half has.
  half(box, side) {
    if (!this.diffWidth) return box.w_1_2().flex_none();
    return side === "left" ? box.w(this.splitX()).flex_none() : box.flex_1().min_w(0);
  }

  // Drag the divider; double-click to put it back in the middle. Saved on release: a shared write redraws every mod.
  renderSplitHandle(t) {
    const drag = this.splitDrag;
    const x = Math.round((this.diffWidth || 0) * (drag ? drag.ratio : this.splitRatio()));
    return div().id("bunkai-split-handle").absolute().top(0).bottom(0).left(x - 3).w(7).flex().justify_center().cursor_col_resize()
      .hover((st) => st.bg(`${t.accent}22`))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count >= 2) {
          this.splitDrag = null;
          setShared(SPLIT_SHARED, null);
          cx.notify();
          return;
        }
        const ratio = this.splitRatio();
        this.splitDrag = { x: e.position.x, from: ratio, ratio };
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        const d = this.splitDrag;
        if (!d) return;
        if (e.pressed_button !== "left") {
          this.endSplitDrag(cx);
          return;
        }
        const moved = (e.position.x - d.x) / zoom() / Math.max(1, this.diffWidth);
        const ratio = Math.min(SPLIT_RANGE[1], Math.max(SPLIT_RANGE[0], d.from + moved));
        if (Math.abs(ratio - d.ratio) < 0.002) return;
        d.ratio = ratio;
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => this.endSplitDrag(cx))
      .child(div().w(drag ? 2 : 0).h_full().bg(t.accent));
  }

  endSplitDrag(cx) {
    const d = this.splitDrag;
    if (!d) return;
    this.splitDrag = null;
    if (d.ratio !== d.from) setShared(SPLIT_SHARED, Math.round(d.ratio * 1000) / 1000);
    this.rowsFor = null;
    cx.notify();
  }

  // Where a card's content is across the diff (a thread's or the composer's): the half its line is on, else past the
  // line numbers.
  cardBox(row) {
    const width = this.diffWidth || 0;
    const split = this.diffWidth ? this.splitX() : width / 2;
    const left = row.half === "right" ? split : 0;
    const right = row.half === "left" ? split : width;
    return { left: left + (row.half ? SPLIT_CARD_INDENT : CARD_INDENT) + 1 + COMPOSER.inset, right: right - 12 - 1 - COMPOSER.inset };
  }

  // What a press in the composer's row landed on, from the press position and the parts' fixed sizes:
  // "flag:<flag>", "cancel", "save", or null (the text area takes its own clicks).
  composerHit(row, key) {
    const index = this.rowIndex.get(key);
    const rowTop = (this.rowTops?.[index] ?? 0) - (this.scroll.offset()?.y ?? 0);
    const y = (this.pressY ?? 0) - rowTop - COMPOSER_TOP;
    const x = this.pressX ?? 0;
    const { right } = this.cardBox(row);
    if (y >= 0 && y < COMPOSER.header) {
      for (const [i, { flag }] of FLAGS.entries()) {
        const end = right - (FLAGS.length - 1 - i) * (COMPOSER.flag + COMPOSER.gap);
        if (x >= end - COMPOSER.flag && x < end) return `flag:${flag}`;
      }
      return null;
    }
    const footer = COMPOSER.header + COMPOSER.gap + COMPOSER.text + COMPOSER.gap;
    if (y >= footer && y < footer + COMPOSER.footer) {
      if (x >= right - COMPOSER.button && x < right) return "save";
      if (x >= right - 2 * COMPOSER.button - COMPOSER.gap && x < right - COMPOSER.button - COMPOSER.gap) return "cancel";
    }
    return null;
  }

  // A thread card's actions, left to right as its footer draws them: [id, label].
  cardActions(row) {
    const { comment, responses } = row.thread;
    const open = resolution(row.thread) === "open";
    if (row.replying) {
      const resolve = open ? ["reply-resolve", "Reply & resolve"] : ["reply-reopen", "Reply & reopen"];
      return [["cancel-reply", "Cancel"], resolve, ["send-reply", "Reply"]];
    }
    if (comment.draft) return [["edit", "Edit"], ["delete", "Delete"]];
    const actions = [["reply", "Reply"], ...(open ? [["resolve", "Resolve"], ["wontfix", "Won't fix"]] : [["reopen", "Reopen"]])];
    if (responses.some((r) => r.draft)) actions.push(["delete-reply", "Delete reply"]);
    return actions;
  }

  // Which of a card's actions a press landed on, from where its footer sits: the bottom of the card.
  cardHit(row, key) {
    const index = this.rowIndex.get(key);
    const rowTop = (this.rowTops?.[index] ?? 0) - (this.scroll.offset()?.y ?? 0);
    const bottom = rowTop + row.height - COMPOSER_TOP;
    const y = this.pressY ?? 0;
    if (y < bottom - CARD_ACTIONS.height || y >= bottom) return null;
    const x = (this.pressX ?? 0) - this.cardBox(row).left;
    const step = CARD_ACTIONS.width + CARD_ACTIONS.gap;
    const at = Math.floor(x / step);
    if (x < 0 || x - at * step >= CARD_ACTIONS.width) return null;
    return this.cardActions(row)[at]?.[0] ?? null;
  }

  // A press on a card: one of its actions, or anywhere else to select the thread.
  clickCard(row, key, cx) {
    const thread = row.thread;
    const id = thread.comment.comment_id;
    switch (this.cardHit(row, key)) {
      case "edit":
        return this.editDraft(thread.comment, cx);
      case "delete":
        return this.deleteDraft(thread.comment, cx);
      case "delete-reply":
        return this.deleteDraft(thread.responses.filter((r) => r.draft).pop(), cx);
      case "reply":
        return this.startReply(id, cx);
      case "resolve":
      case "reply-resolve":
        return this.respond(id, "resolve", cx);
      case "wontfix":
        return this.respond(id, "wont-fix", cx);
      case "reopen":
      case "reply-reopen":
        return this.respond(id, "unresolve", cx);
      case "send-reply":
        return this.respond(id, "comment", cx);
      case "cancel-reply":
        return this.stopReply(cx);
      default:
        return this.openThread(thread, cx);
    }
  }

  clickComposer(row, key, cx) {
    const hit = this.composerHit(row, key);
    if (!hit || !this.composer) return;
    if (hit === "save") this.saveComposer(cx);
    else if (hit === "cancel") this.cancelComposer(cx);
    else {
      this.composer.flag = hit.slice("flag:".length);
      this.bump();
      cx.notify();
    }
  }

  // The composer in the diff, under the line it's on (or in place of the draft it edits). Its parts keep the sizes
  // composerHit expects; the text area is a real one and takes typing and clicks itself.
  composerRow(row, t) {
    const open = this.composer;
    if (!open) return div().w_full().h(row.height).flex_none();
    let lines = "File comment";
    if (open.kind !== "file") lines = open.start === open.end ? `Line ${open.start}` : `Lines ${open.start}–${open.end}`;
    const flag = ({ flag, label, color }) => {
      const on = open.flag === flag;
      return div().w(COMPOSER.flag).h(COMPOSER.header).flex_none().flex().items_center().justify_center().rounded(4).border_1()
        .border_color(t[color]).text_size(11).text_color(on ? t.background : t[color]).when(on, (e) => e.bg(t[color])).child(label);
    };
    const pill = (text, primary) => div().w(COMPOSER.button).h(COMPOSER.footer).flex_none().flex().items_center().justify_center()
      .rounded(6).text_size(12)
      .when(primary, (e) => e.bg(t.solid).text_color(t.solid_foreground))
      .when(!primary, (e) => e.border_1().border_color(t.border).text_color(t.foreground))
      .child(text);
    const card = v_flex().size_full().px(COMPOSER.inset).py(COMPOSER.inset - 2).gap(COMPOSER.gap).rounded(6).bg(t.surface).border_1()
      .border_color(t.accent).font_family(settings().ui_font ?? "Geist").text_size(12)
      .child(h_flex().h(COMPOSER.header).flex_none().gap(COMPOSER.gap).items_center()
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(`${open.editing ? "Edit draft" : "New comment"} · ${lines}`))
        .children(FLAGS.map(flag)))
      .child(div().h(COMPOSER.text).flex_none().rounded(6).border_1().border_color(t.border).bg(t.background).px(8).py(6)
        .text_size(13).text_color(t.foreground).child(Textarea.new(open.input).size_full()))
      .child(h_flex().h(COMPOSER.footer).flex_none().gap(COMPOSER.gap).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(open.error ? t.ansi1 : t.dim)
          .child(open.error ?? "⌘↩ saves a draft · Esc cancels"))
        .child(pill("Cancel", false))
        .child(pill(open.editing ? "Save" : "Add draft", true)));
    if (row.half) {
      const slot = (mine, divider) => this.half(div().relative().min_w(0).h_full(), divider ? "right" : "left")
        .when(divider, (e) => e.border_l(1).border_color(t.border))
        .when(mine, (e) => e.pl(SPLIT_CARD_INDENT).pr(12).py(COMPOSER.pad).child(card));
      return h_flex().relative().w_full().h(row.height).flex_none()
        .child(slot(row.half === "left", false))
        .child(slot(row.half === "right", true));
    }
    return div().relative().w_full().h(row.height).flex_none().pl(CARD_INDENT).pr(12).py(COMPOSER.pad).child(card);
  }

  // The line between the halves, for a row that spans both so the divider runs unbroken down a side-by-side diff.
  splitDivider(t) {
    return h_flex().absolute().inset_0()
      .child(this.half(div().h_full(), "left"))
      .child(this.half(div().h_full(), "right").border_l(1).border_color(t.border));
  }

  splitRow(row, t) {
    return h_flex().w_full().h(row.height).flex_none()
      .child(this.splitHalf(row.left, t, false, row.match))
      .child(this.splitHalf(row.right, t, true, row.match));
  }

  threadCard(row, t) {
    const { comment, responses } = row.thread;
    const selected = this.thread === comment.comment_id;
    const state = resolution(row.thread);
    const entry = (item, first) => v_flex().gap(2).when(!first, (e) => e.pl(12).border_l(2).border_color(t.border))
      .child(h_flex().h(20).gap(6).items_center()
        .child(div().font_semibold().child(item.external_author?.login ?? authorName(item.author)))
        .when(first && Boolean(comment.flag), (e) => e.child(chip(FLAG_LABELS[comment.flag] ?? comment.flag, t[FLAG_COLORS[comment.flag]], t)))
        .when(!first && item.action && item.action !== "comment", (e) => e.child(chip(RESOLUTION_LABELS[item.action] ?? item.action, null, t)))
        .when(Boolean(item.draft), (e) => e.child(chip("Draft", t.accent, t)))
        .when(first && Boolean(row.note), (e) => e.child(div().text_color(t.dim).text_size(11).child(row.note)))
        .when(first && state !== "open", (e) => e.child(chip(state === "resolved" ? "Resolved" : "Won't fix", t.ansi2, t))))
      .when(Boolean(item.body), (e) => e.child(div().text_size(12).child(item.body)));
    const under = this.underlay(row, t);
    // The footer's pills keep the sizes cardHit expects; a reply's text area sits above them.
    const actions = this.cardActions(row);
    const pill = ([id, label], i) => {
      const primary = row.replying && i === actions.length - 1;
      return div().w(CARD_ACTIONS.width).h(CARD_ACTIONS.height).flex_none().flex().items_center().justify_center().rounded(5)
        .text_size(11).when(primary, (e) => e.bg(t.solid).text_color(t.solid_foreground))
        .when(!primary, (e) => e.border_1().border_color(t.border).text_color(id === "delete" || id === "delete-reply" ? t.ansi1 : t.muted))
        .child(label);
    };
    const card = v_flex().size_full().overflow_hidden().gap(4).px(8).py(6).rounded(6).bg(t.surface).border_1()
      .border_color(selected ? t.accent : row.match ? t.ansi3 : t.border).font_family(settings().ui_font ?? "Geist").text_size(12)
      .child(entry(comment, true))
      .children(responses.map((r) => entry(r, false)))
      .child(div().flex_1())
      .when(Boolean(row.replying && this.replyInput), (e) => e.child(div().h(CARD_ACTIONS.reply).flex_none().rounded(6).border_1()
        .border_color(t.border).bg(t.background).px(8).py(6).text_size(13).text_color(t.foreground)
        .child(Textarea.new(this.replyInput).size_full())))
      .child(h_flex().h(CARD_ACTIONS.height).flex_none().gap(CARD_ACTIONS.gap).items_center().children(actions.map(pill)));
    if (row.half) {
      // The left half has a fixed width: with flex_1 on both, the card's padding would widen its half and move the divider.
      const slot = (mine, divider) => this.half(div().relative().min_w(0).h_full(), divider ? "right" : "left")
        .when(divider, (e) => e.border_l(1).border_color(t.border))
        .when(mine, (e) => e.pl(SPLIT_CARD_INDENT).pr(12).py(3).child(card));
      return h_flex().relative().w_full().h(row.height).flex_none()
        .when(Boolean(under), (e) => e.child(under))
        .child(slot(row.half === "left", false))
        .child(slot(row.half === "right", true));
    }
    return div().relative().w_full().h(row.height).flex_none().pl(CARD_INDENT).pr(12).py(3)
      .when(Boolean(under), (e) => e.child(under))
      .child(card);
  }

  threadMarker(row, t) {
    const { comment, responses } = row.thread;
    const first = (comment.body ?? "").split("\n")[0];
    const under = this.underlay(row, t);
    return h_flex().relative().w_full().h(row.height).flex_none().pl(CARD_INDENT).pr(12).gap(6).items_center().text_size(10)
      .text_color(row.selected ? t.accent : t.dim)
      .font_family(settings().ui_font ?? "Geist")
      .when(Boolean(under), (e) => e.child(under))
      .when(row.selected, (e) => e.child(div().absolute().inset_0().bg(`${t.accent}22`)))
      .child(div().relative().flex_none().child(row.selected ? "▾" : "▸"))
      .child(div().relative().flex_1().min_w(0).truncate()
        .child(`${resolution(row.thread) === "resolved" ? "Resolved" : "Won't fix"} · ${authorName(comment.author)}: ${first}${responses.length ? ` (${responses.length})` : ""}`));
  }
}
