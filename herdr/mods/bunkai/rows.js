import { alignBlock, alignedRows, hunkWordDiff } from "./align.js";
import { highlights, javaTokens, newJavaState } from "./java.js";

export const LINE_HEIGHT = 20;
export const HEADER_HEIGHT = 34;
const HUNK_HEIGHT = 22;
const GAP_HEIGHT = 14;
const MARKER_HEIGHT = 16;
const TEXT_LINE = 17;
const CHAR_WIDTH = 7;
export const CARD_INDENT = 88;
// A card in one half of the split view starts past that half's line numbers.
export const SPLIT_CARD_INDENT = 72;
// The comment composer drawn in the diff. Its parts have fixed sizes so a click can be matched to them by position
// (composerHit): rows of the virtual list can't hold handlers.
// Row padding, then the card's 1px border and its padding (inset - 2), around header, text and footer.
export const COMPOSER = { pad: 3, inset: 8, gap: 6, header: 20, text: 96, footer: 26, button: 76, flag: 78 };
export const COMPOSER_TOP = COMPOSER.pad + 1 + (COMPOSER.inset - 2);
export const COMPOSER_HEIGHT = 2 * COMPOSER_TOP + COMPOSER.header + COMPOSER.gap + COMPOSER.text + COMPOSER.gap + COMPOSER.footer;
// A thread card's actions sit in a footer of fixed-width pills along its bottom edge, matched to presses by position
// (cardHit) like the composer's; replying adds a text area above them.
export const CARD_ACTIONS = { height: 22, width: 92, gap: 6, reply: 64, slack: 8 };

const raw = (content) => (content ?? "").replace(/\r?\n$/, "");

// A line as drawable pieces: { text, kind (syntax, or null), changed (a word-diff highlight) }.
// Text draws a tab as nothing, so tabs become spaces to the next 4-column stop, counted across pieces.
function pieces(text, tokens, changed) {
  if (!text.length) return [{ text: " ", kind: null, changed: false }];
  const cuts = new Set([0, text.length]);
  for (const r of [...tokens, ...changed]) {
    cuts.add(r.start);
    cuts.add(r.end);
  }
  const points = [...cuts].filter((x) => x >= 0 && x <= text.length).sort((a, b) => a - b);
  const out = [];
  let column = 0;
  for (let k = 0; k + 1 < points.length; k++) {
    const [a, b] = [points[k], points[k + 1]];
    if (b <= a) continue;
    const kind = tokens.find((r) => r.start <= a && a < r.end)?.kind ?? null;
    const isChanged = changed.some((r) => r.start <= a && a < r.end);
    let piece = "";
    for (const ch of text.slice(a, b)) {
      if (ch === "\t") {
        const pad = 4 - (column % 4);
        piece += " ".repeat(pad);
        column += pad;
      } else {
        piece += ch;
        column += 1;
      }
    }
    const last = out[out.length - 1];
    if (last && last.kind === kind && last.changed === isChanged) last.text += piece;
    else out.push({ text: piece, kind, changed: isChanged });
  }
  return out;
}

// A change block's side-by-side pairing, worked out once per hunk lines and block: rows are rebuilt on every click.
const pairings = new WeakMap();
function blockRows(lines, start, removes, adds) {
  let blocks = pairings.get(lines);
  if (!blocks) pairings.set(lines, (blocks = new Map()));
  if (!blocks.has(start)) blocks.set(start, alignedRows(alignBlock(removes.map((l) => l.text), adds.map((l) => l.text))));
  return blocks.get(start);
}

// A file's slow work (highlighting, word diffs, side-by-side pairing) done ahead of the rows that will need it.
export function warmRows(change) {
  for (const hunk of prepare(change)) {
    if (hunk.kind !== "regular") continue;
    const lines = hunk.lines;
    let index = 0;
    while (index < lines.length) {
      if (lines[index].origin === "context") {
        index++;
        continue;
      }
      const blockStart = index;
      const removes = [];
      while (index < lines.length && lines[index].origin === "removed") removes.push(lines[index++]);
      const adds = [];
      while (index < lines.length && lines[index].origin === "added") adds.push(lines[index++]);
      blockRows(lines, blockStart, removes, adds);
    }
  }
}

// Per hunk, each line's pieces: syntax per side (base: removed and context lines, tip: added and context),
// word-diff ranges for paired changes. Computed once per fetched file diff.
const prepared = new WeakMap();
function prepare(change) {
  if (prepared.has(change)) return prepared.get(change);
  const java = highlights(change.path);
  const hunks = (change.hunks ?? []).map((hunk) => {
    if (hunk.kind !== "regular") return hunk;
    const words = hunkWordDiff(hunk.lines);
    const base = newJavaState();
    const tip = newJavaState();
    const lines = hunk.lines.map((line, index) => {
      const text = raw(line.content);
      let tokens = [];
      if (java) {
        if (line.origin === "context") {
          tokens = javaTokens(text, base);
          javaTokens(text, tip);
        } else {
          tokens = javaTokens(text, line.origin === "removed" ? base : tip);
        }
      }
      return { ...line, text, pieces: pieces(text, tokens, words.get(index) ?? []) };
    });
    return { ...hunk, lines };
  });
  prepared.set(change, hunks);
  return hunks;
}
const byCreated = (a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);

function wrappedLines(text, columns) {
  return text.split("\n").reduce((count, line) => count + Math.max(1, Math.ceil(line.length / columns)), 0);
}

// "open", "resolved" or "wont-fix": the last resolution action among the thread's responses.
export function resolution(thread) {
  let state = "open";
  for (const response of thread.responses) {
    if (response.action === "resolve") state = "resolved";
    else if (response.action === "wont-fix") state = "wont-fix";
    else if (response.action === "unresolve") state = "open";
  }
  return state;
}

// A thread card's drawn height, estimated from its text so the virtual list can place it.
function cardHeight(thread, width, indent = CARD_INDENT, replying = false) {
  const columns = Math.max(20, Math.floor((width - indent - 40) / CHAR_WIDTH));
  const entries = [thread.comment, ...thread.responses];
  const text = entries.reduce((height, entry) => height + 22 + (entry.body ? wrappedLines(entry.body, columns) * TEXT_LINE : 0), 30);
  // The text is estimated, so the footer gets room to spare rather than reaching the card's border.
  return text + CARD_ACTIONS.gap + CARD_ACTIONS.height + CARD_ACTIONS.slack + (replying ? CARD_ACTIONS.reply + CARD_ACTIONS.gap : 0);
}

// Where a comment draws in the diff shown, keyed "tip:<n>" / "base:<n>"; null when it can't be placed.
// The server re-anchors comments against the review's diff: valid keeps its lines, moved and drifted carry new
// ones, outdated has none. One commit's diff uses that commit's own line numbers, so there only comments written
// on that change are placed.
function placement(comment, endpoints) {
  if (!comment.lines || !comment.side || comment.anchor?.kind === "outdated") return null;
  const side = comment.side;
  const moved = comment.anchor?.kind === "moved" || comment.anchor?.kind === "drifted";
  if (endpoints.scoped) {
    const commit = side === "tip" ? endpoints.tip : endpoints.base;
    const change = side === "tip" ? endpoints.tipChange : endpoints.baseChange;
    if (comment.anchor_commit_id !== commit && comment.anchor_change_id !== change) return null;
  }
  // moved and drifted lines count in the review's whole diff; a commit's own diff uses the lines it was written on.
  return `${side}:${(moved && !endpoints.scoped ? comment.anchor.new_lines : comment.lines).end}`;
}

// The whole file as one hunk: the diff's own lines where it has hunks, the tip's text as context between them.
// Context base numbers follow the running offset of lines added minus removed so far.
export function expandChange(change, tipText) {
  const tip = tipText.replace(/\n$/, "").split("\n");
  const lines = [];
  let next = 1;
  let offset = 0;
  const context = (upTo) => {
    for (; next < upTo && next <= tip.length; next++) {
      lines.push({ origin: "context", base_line: next - offset, tip_line: next, content: tip[next - 1] });
    }
  };
  for (const hunk of change.hunks ?? []) {
    if (hunk.kind !== "regular") return change;
    const first = hunk.lines.find((l) => l.tip_line != null)?.tip_line ?? hunk.tip_range?.start ?? next;
    context(first);
    for (const line of hunk.lines) {
      lines.push(line);
      if (line.origin === "added") offset += 1;
      if (line.origin === "removed") offset -= 1;
      if (line.tip_line != null) next = line.tip_line + 1;
    }
  }
  context(tip.length + 1);
  return { ...change, hunks: [{ kind: "regular", base_range: { start: 1, end: 1 }, tip_range: { start: 1, end: tip.length + 1 }, lines }], expanded: true };
}

// How many hidden lines one press of an expander shows.
export const REVEAL_STEP = 20;

// A file's hunks with the hidden lines between and around them as gap entries ({ kind: "gap", index, hidden }),
// and the lines reveal asks for shown as context. reveal maps a gap (index i is the one above hunk i; hunks.length
// is below the last) to { up, down }: lines shown going up from the hunk below it, and down from the hunk above it.
// Without the tip's text nothing can be shown, and the size of the gap below the last hunk is unknown (hidden: null).
export function revealGaps(change, tipText, reveal) {
  const hunks = change.hunks ?? [];
  if (change.expanded || !hunks.length || hunks.some((h) => h.kind !== "regular")) return change;
  const tip = tipText == null ? null : tipText.replace(/\n$/, "").split("\n");
  const firstTip = (h) => h.lines.find((l) => l.tip_line != null)?.tip_line ?? h.tip_range?.start ?? 1;
  const afterTip = (h) => {
    const last = [...h.lines].reverse().find((l) => l.tip_line != null);
    return last ? last.tip_line + 1 : h.tip_range?.start ?? 1;
  };
  let offset = 0;
  const context = (from, to) => {
    const lines = [];
    for (let n = from; n < to; n++) lines.push({ origin: "context", base_line: n - offset, tip_line: n, content: tip[n - 1] });
    return lines;
  };
  const out = [];
  let current = null;
  for (let g = 0; g <= hunks.length; g++) {
    const from = g === 0 ? 1 : afterTip(hunks[g - 1]);
    const to = g < hunks.length ? firstTip(hunks[g]) : tip ? tip.length + 1 : null;
    const size = to == null ? null : Math.max(0, to - from);
    const asked = reveal?.get(g) ?? {};
    const down = tip && g > 0 ? Math.min(asked.down ?? 0, size) : 0;
    const up = tip && g < hunks.length ? Math.min(asked.up ?? 0, size - down) : 0;
    const hidden = size == null ? null : size - down - up;
    if (current && down) current.lines.push(...context(from, from + down));
    if (hidden !== 0) {
      if (current) out.push(current);
      current = null;
      out.push({ kind: "gap", index: g, hidden, above: g > 0, below: g < hunks.length });
    }
    if (g === hunks.length) break;
    current ??= { kind: "regular", lines: [] };
    if (up) current.lines.push(...context(to - up, to));
    current.lines.push(...hunks[g].lines);
    for (const line of hunks[g].lines) {
      if (line.origin === "added") offset += 1;
      if (line.origin === "removed") offset -= 1;
    }
  }
  if (current) out.push(current);
  for (const hunk of out) {
    if (hunk.kind !== "regular") continue;
    const span = (key) => {
      const numbers = hunk.lines.map((l) => l[key]).filter((n) => n != null);
      return numbers.length ? { start: numbers[0], end: numbers[numbers.length - 1] + 1 } : null;
    };
    hunk.base_range = span("base_line");
    hunk.tip_range = span("tip_line");
  }
  return { ...change, hunks: out };
}

// Every thread of the review, grouped by file: { file: [...], elsewhere: [...], inline: Map } per path.
// endpoints: the { base, tip } commits of the diff shown, which decide what can be placed inline.
export function threadsByFile(view, endpoints) {
  const responses = new Map();
  const draftResponses = (view.drafts?.responses ?? []).map((r) => ({ ...r, draft: true }));
  for (const response of [...view.responses, ...draftResponses].sort(byCreated)) {
    const list = responses.get(response.in_reply_to) ?? [];
    list.push(response);
    responses.set(response.in_reply_to, list);
  }
  const comments = [...view.comments, ...(view.drafts?.comments ?? []).map((c) => ({ ...c, draft: true }))].sort(byCreated);
  const byFile = new Map();
  const all = [];
  for (const comment of comments) {
    if (!comment.file) continue;
    const thread = { comment, responses: responses.get(comment.comment_id) ?? [] };
    all.push(thread);
    if (!byFile.has(comment.file)) byFile.set(comment.file, { file: [], elsewhere: [], inline: new Map() });
    const group = byFile.get(comment.file);
    if (!comment.lines) {
      group.file.push(thread);
      continue;
    }
    const at = placement(comment, endpoints);
    if (!at) {
      group.elsewhere.push(thread);
      continue;
    }
    const list = group.inline.get(at) ?? [];
    list.push(thread);
    group.inline.set(at, list);
  }
  return { byFile, all };
}

// The whole review as one list of rows, files stacked in order. Rows hold no handlers: the list reports clicks by key.
// ui: { selection: {file, side, start, end} | null, thread: comment id | null, collapsed: Set of paths, unified: boolean,
//       openTops: Set of paths, shows(thread): boolean (the filters), mode: "both" | "diff" | "comments" }
export function reviewRows(files, changes, threads, width, ui) {
  const splitRatio = ui.split ?? 0.5;
  const rows = [];
  for (const file of files) {
    const path = file.path;
    const all = threads.byFile.get(path) ?? { file: [], elsewhere: [], inline: new Map() };
    const keep = (list) => (ui.mode === "diff" ? [] : list.filter((t) => ui.shows(t) || ui.thread === t.comment.comment_id));
    const group = {
      file: keep(all.file),
      elsewhere: keep(all.elsewhere),
      inline: new Map([...all.inline].map(([at, list]) => [at, keep(list)]).filter(([, list]) => list.length)),
    };
    const commentsOnly = ui.mode === "comments";
    if (commentsOnly && !group.file.length && !group.elsewhere.length && !group.inline.size) continue;
    if (rows.length) rows.push({ key: `gap:${path}`, kind: "gap", file: path, height: GAP_HEIGHT });
    const collapsed = ui.collapsed.has(path);
    rows.push({ key: `file:${path}`, kind: "file", file: path, info: file, collapsed, height: HEADER_HEIGHT });
    if (collapsed) continue;
    const placed = new Set();
    const composer = ui.composer?.file === path ? ui.composer : null;
    const composerRow = (half = null) => rows.push({ key: "composer", kind: "composer", file: path, half, height: COMPOSER_HEIGHT });
    const thread = (t, note, inline, under = null) => {
      const id = t.comment.comment_id;
      placed.add(id);
      if (composer?.editing === id) {
        composerRow(under?.split ? (t.comment.side === "base" ? "left" : "right") : null);
        return;
      }
      const resolved = resolution(t) !== "open";
      // A resolved thread is a one-line marker until it's selected, when it opens into a card.
      const replying = ui.replying === id;
      if (inline && resolved && ui.thread !== id) {
        rows.push({ key: `marker:${id}`, kind: "marker", file: path, thread: t, selected: ui.thread === id, under, height: MARKER_HEIGHT });
      } else if (under?.split) {
        // Side by side, a card sits in the half its comment was written on, as in kata's web view.
        const half = t.comment.side === "base" ? "left" : "right";
        rows.push({ key: `thread:${id}`, kind: "thread", file: path, thread: t, note, resolved, under, half, replying,
          height: cardHeight(t, width * (half === "left" ? splitRatio : 1 - splitRatio), SPLIT_CARD_INDENT, replying) });
      } else {
        rows.push({ key: `thread:${id}`, kind: "thread", file: path, thread: t, note, resolved, under, replying,
          height: cardHeight(t, width, CARD_INDENT, replying) });
      }
    };
    // The comments above the diff fold to one line once every one of them is resolved.
    const top = [
      ...group.file.map((t) => [t, "File"]),
      ...group.elsewhere.map((t) => [t, `Line ${t.comment.lines.start}${t.comment.anchor?.kind === "outdated" ? " · outdated" : " · another revision"}`]),
    ];
    const allResolved = top.length > 0 && top.every(([t]) => resolution(t) !== "open");
    if (allResolved) {
      const open = ui.openTops?.has(path) ?? false;
      rows.push({ key: `fold:${path}`, kind: "fold", file: path, count: top.length, open, height: MARKER_HEIGHT + 4 });
      if (open) for (const [t] of top) thread(t, null, true);
    } else {
      for (const [t, note] of top) thread(t, note, true);
    }
    if (composer?.kind === "file" && !composer.editing) composerRow();
    // A new line comment opens under the last line it covers, after the threads already there.
    const composesAt = (side, number) => Boolean(composer && composer.kind === "line" && !composer.editing
      && composer.side === side && number != null && number === composer.end);
    const change = changes.get(path);
    if (commentsOnly) {
      // Inline threads in line order, without the code around them.
      const at = [...group.inline.keys()].sort((a, b) => Number(a.split(":")[1]) - Number(b.split(":")[1]));
      for (const key of at) for (const t of group.inline.get(key)) thread(t, `Line ${t.comment.lines.start}${t.comment.side === "base" ? " (old)" : ""}`, false);
      continue;
    }
    if (!change) {
      rows.push({ key: `loading:${path}`, kind: "note", file: path, text: "Loading…", height: LINE_HEIGHT });
      continue;
    }
    if (change.error) {
      rows.push({ key: `error:${path}`, kind: "note", file: path, text: `${change.error} · click to retry`, error: true, height: LINE_HEIGHT });
      continue;
    }
    if (change.binary) {
      rows.push({ key: `binary:${path}`, kind: "note", file: path, text: "Binary file", height: LINE_HEIGHT });
      continue;
    }
    const selection = ui.selection?.file === path ? ui.selection : null;
    const isSelected = (side, number) => Boolean(selection && number != null && selection.side === side && number >= selection.start && number <= selection.end);
    const threadsAt = (side, number) => (number == null ? [] : group.inline.get(`${side}:${number}`) ?? []);
    const split = !ui.unified && file.status !== "added" && file.status !== "deleted";
    for (const [hunkIndex, hunk] of prepare(change).entries()) {
      const at = `${path}:${hunkIndex}`;
      // Expanders: one row that shows everything when little is hidden, else one per direction there's a hunk on.
      if (hunk.kind === "gap") {
        const expander = (dir, text) =>
          rows.push({ key: `expand:${path}:${hunk.index}:${dir}`, kind: "expand", file: path, gap: hunk.index, dir, text, split, height: LINE_HEIGHT });
        const few = hunk.hidden != null && hunk.hidden <= REVEAL_STEP;
        const count = (n) => `${n} hidden line${n === 1 ? "" : "s"}`;
        if (few && hunk.above && hunk.below) expander("all", `↕  Show ${count(hunk.hidden)}`);
        else if (few && hunk.above) expander("down", `↓  Show ${count(hunk.hidden)}`);
        else if (few) expander("up", `↑  Show ${count(hunk.hidden)}`);
        else {
          if (hunk.above) expander("down", `↓  Show ${REVEAL_STEP} more lines`);
          if (hunk.above && hunk.below && hunk.hidden != null) {
            rows.push({ key: `hidden:${path}:${hunk.index}`, kind: "expand", file: path, gap: hunk.index, dir: "all", text: `⋯  ${count(hunk.hidden)}`, split,
              height: LINE_HEIGHT });
          }
          if (hunk.below) expander("up", `↑  Show ${REVEAL_STEP} more lines`);
        }
        continue;
      }
      if (hunk.kind === "conflict") {
        rows.push({ key: `hunk:${at}`, kind: "hunk", file: path, text: "Conflict", height: HUNK_HEIGHT });
        for (const [termIndex, term] of hunk.terms.entries()) {
          rows.push({ key: `term:${at}:${termIndex}`, kind: "hunk", file: path, text: term.label, height: HUNK_HEIGHT });
          for (const [lineIndex, line] of (term.lines ?? []).entries()) {
            const text = raw(line.content);
            rows.push({ key: `cline:${at}:${termIndex}:${lineIndex}`, kind: "line", origin: line.origin ?? "context", file: path, pieces: pieces(text, [], []), height: LINE_HEIGHT });
          }
        }
        continue;
      }
      if (!split) {
        for (const [lineIndex, line] of hunk.lines.entries()) {
          const side = line.origin === "removed" ? "base" : "tip";
          rows.push({
            key: `line:${at}:${lineIndex}`, kind: "line", origin: line.origin, file: path, base: line.base_line, tip: line.tip_line,
            pieces: line.pieces, selected: isSelected(side, side === "base" ? line.base_line : line.tip_line), height: LINE_HEIGHT,
          });
          for (const t of [...threadsAt("tip", line.tip_line), ...(line.origin !== "added" ? threadsAt("base", line.base_line) : [])]) {
            thread(t, null, true, { origin: line.origin });
          }
          if (composesAt(side, side === "base" ? line.base_line : line.tip_line)) composerRow();
        }
        continue;
      }
      // Side by side: context lines across from themselves, change blocks paired by content (alignBlock).
      const half = (line, side) => (line ? { origin: line.origin, number: side === "base" ? line.base_line : line.tip_line, pieces: line.pieces } : null);
      let index = 0;
      let k = 0;
      const lines = hunk.lines;
      const pushSplit = (left, right) => {
        const leftHalf = half(left, "base");
        const rightHalf = half(right, "tip");
        if (leftHalf) leftHalf.selected = isSelected("base", leftHalf.number);
        if (rightHalf) rightHalf.selected = isSelected("tip", rightHalf.number);
        rows.push({ key: `split:${at}:${k++}`, kind: "split", file: path, left: leftHalf, right: rightHalf, height: LINE_HEIGHT });
        const here = [...(rightHalf ? threadsAt("tip", rightHalf.number) : []), ...(leftHalf ? threadsAt("base", leftHalf.number) : [])];
        const under = { split: true, left: leftHalf?.origin ?? null, right: rightHalf?.origin ?? null };
        for (const t of new Set(here)) thread(t, null, true, under);
        if (composesAt("base", leftHalf?.number)) composerRow("left");
        else if (composesAt("tip", rightHalf?.number)) composerRow("right");
      };
      while (index < lines.length) {
        if (lines[index].origin === "context") {
          pushSplit(lines[index], lines[index]);
          index++;
          continue;
        }
        const blockStart = index;
        const removes = [];
        while (index < lines.length && lines[index].origin === "removed") removes.push(lines[index++]);
        const adds = [];
        while (index < lines.length && lines[index].origin === "added") adds.push(lines[index++]);
        for (const pair of blockRows(lines, blockStart, removes, adds)) {
          pushSplit(pair.removeIndex == null ? null : removes[pair.removeIndex], pair.addIndex == null ? null : adds[pair.addIndex]);
        }
      }
    }
    // A comment on a line the diff doesn't show (hidden context, say) still gets a row, so stepping reaches it.
    for (const list of group.inline.values()) {
      for (const t of list) {
        if (!placed.has(t.comment.comment_id)) thread(t, `Line ${t.comment.lines.start} · not in the lines shown`, true);
      }
    }
  }
  return rows;
}
