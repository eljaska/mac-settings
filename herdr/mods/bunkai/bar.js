// bunkai's status bar view, for a layout block with props { "bar": true }:
// - "+ review": a review tab with a terminal to its right, opened in the focused terminal's folder.
// - Auto mode: a plain shell tab the person opens and looks at gets a review pane on its left.
// - "refresh": every review pane starts over with fresh state and the mod's current code.
//
// It never polls: Herdr re-renders it whenever tabs, panes or focus change,
// and each render compares what it sees with the tabs it already knows.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, focused, theme, run, checking, setShared } from "herdr";

export const MOD = "bunkai";
// Read by every review pane; a new value makes each one restart.
export const RESTART = "bunkai.restart";
// { pane, mod, button, at }: a press of a button bunkai lists in mod.json, on the pane-plus pane header.
export const HEADER_PRESS = "pane-plus.press";
const AUTO_KEY = "auto";
// How long a just-made tab may take to show its pane before it's left alone.
const SETTLE_MS = 5000;

export const newKey = () => `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// Whole seconds, so several copies handling the same palette command agree on one restart.
export function refreshPanes() {
  setShared(RESTART, `${Math.floor(Date.now() / 1000)}`);
}

export function newReviewTab(folder) {
  const here = focused();
  const space = spaces().find((s) => s.id === here?.space) ?? spaces().find((s) => s.active);
  if (space?.machine) return;
  const where = folder ?? here?.cwd ?? (space?.folder || null);
  run("tab.new", { space: space?.id, mod: MOD, props: { key: newKey(), terminal: true, ...(where ? { folder: where } : {}) }, focus: true });
}

// Tabs in spaces on this computer; kata only knows local repos.
const localTabs = () => spaces().filter((s) => !s.machine).flatMap((s) => s.tabs.map((t) => ({ ...t, space: s.id })));
const panesOf = (tab) => panes().filter((p) => p.tab === tab);

export class StatusBar {
  constructor() {
    this.auto = localStorage.getItem(AUTO_KEY) === "1";
    // Tabs already decided on; those open at start are never touched.
    this.seen = new Set(localTabs().map((t) => t.id));
    // Tabs that just appeared, waiting for their first pane: id -> first seen (ms).
    this.fresh = new Map();
    // Shell tabs getting a review pane, waiting for it to appear so it can move left.
    this.jobs = new Map();
  }

  command(name) {
    if (name === "toggle-auto") this.setAuto(!this.auto);
  }

  setAuto(on) {
    this.auto = on;
    localStorage.setItem(AUTO_KEY, on ? "1" : "0");
  }

  // Decide what to do with each tab Herdr reports, at most once per tab.
  reconcile(cx) {
    const now = Date.now();
    const tabs = localTabs();
    const live = new Set(tabs.map((t) => t.id));
    for (const t of tabs) {
      if (!this.seen.has(t.id) && !this.fresh.has(t.id)) this.fresh.set(t.id, now);
    }

    for (const [id, since] of this.fresh) {
      const tab = tabs.find((t) => t.id === id);
      const list = panesOf(id);
      if (!tab || (list.length === 0 && now - since < SETTLE_MS)) {
        if (!tab) this.fresh.delete(id);
        continue;
      }
      this.fresh.delete(id);
      this.seen.add(id);
      const only = list.length === 1 ? list[0] : null;
      if (this.auto && this.isPlainShellTab(tab, only)) {
        this.jobs.set(id, { shell: only.pane });
        this.act(cx, () => run("pane.split", { pane: only.pane, direction: "right", mod: MOD, props: { key: newKey() } }));
      }
    }

    for (const [id, job] of this.jobs) {
      if (!live.has(id)) {
        this.jobs.delete(id);
        continue;
      }
      const review = panesOf(id).find((p) => p.mod === MOD);
      if (!review) continue;
      this.jobs.delete(id);
      this.act(cx, () => run("pane.swap", { pane: review.pane, target: job.shell }));
    }
  }

  // A tab the person just opened for a shell and is looking at: not named
  // (agent tabs from the + menu are), one terminal pane running a shell.
  isPlainShellTab(tab, only) {
    return Boolean(
      tab && !tab.named && only && only.terminal && only.program?.shell && !only.status && focused()?.tab === tab.id,
    );
  }

  // Commands run after this render, not inside it.
  act(cx, fn) {
    cx.spawn(async () => fn());
  }

  render(cx) {
    if (!checking()) this.reconcile(cx);
    const t = theme();
    const link = (id, label, onClick) =>
      div().id(id).text_color(t.dim).hover((s) => s.text_color(t.foreground)).on_click(onClick).child(label);
    return h_flex()
      .size_full()
      .px(12)
      .gap(10)
      .items_center()
      .justify_end()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.8)
      .text_color(t.muted)
      .child(link("refresh", "refresh", () => refreshPanes()))
      .child(link("review-tab", "+ review", () => newReviewTab()))
      .child(
        h_flex()
          .id("auto")
          .gap(6)
          .items_center()
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => {
            this.setAuto(!this.auto);
            cx.notify();
          })
          .child(div().size(6).rounded(3).bg(this.auto ? t.accent : t.dim))
          .child(this.auto ? "auto review" : "auto off"),
      );
  }
}
