// Ender's mod manager: sits in enders-layout's status bar and shapes new tabs.
//
// - "New review tab" (palette): a bunkai review pane with a terminal to its right.
// - Auto mode (the status bar toggle): a plain shell tab the person opens and
//   looks at gets a bunkai pane on its left.
//
// It never polls: Herdr re-renders it whenever tabs, panes or focus change,
// and each render compares what it sees with the tabs it already knows.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, focused, theme, run, checking, nextCommand } from "herdr";

const BUNKAI = "bunkai";
const AUTO_KEY = "auto";
// How long a just-made tab may take to show its pane before it's left alone.
const SETTLE_MS = 5000;
const newKey = () => `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// Tabs in spaces on this computer; kata only knows local repos.
const localTabs = () => spaces().filter((s) => !s.machine).flatMap((s) => s.tabs.map((t) => ({ ...t, space: s.id })));
const panesOf = (tab) => panes().filter((p) => p.tab === tab);

export default class EndersModManager extends View {
  init(_props, cx) {
    this.auto = localStorage.getItem(AUTO_KEY) === "1";
    // Tabs already decided on; those open at start are never touched.
    this.seen = new Set(localTabs().map((t) => t.id));
    // Tabs that just appeared, waiting for their first pane: id -> first seen (ms).
    this.fresh = new Map();
    // Tabs being made into review tabs, by step.
    this.jobs = new Map();
    // A "New review tab" waiting for its bunkai tab to appear.
    this.pending = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "review-tab") this.newReviewTab();
        else if (command === "toggle-auto") this.setAuto(!this.auto);
        cx.notify();
      }
    });
  }

  setAuto(on) {
    this.auto = on;
    localStorage.setItem(AUTO_KEY, on ? "1" : "0");
  }

  newReviewTab() {
    const here = focused();
    const space = spaces().find((s) => s.id === here?.space) ?? spaces().find((s) => s.active);
    if (space?.machine) return;
    this.pending = { folder: here?.cwd ?? (space?.folder || null), at: Date.now() };
    run("tab.new", { space: space?.id, mod: BUNKAI, props: { key: newKey() }, focus: true });
  }

  // Decide what to do with each tab Herdr reports, at most once per tab.
  reconcile(cx) {
    const now = Date.now();
    const tabs = localTabs();
    const live = new Set(tabs.map((t) => t.id));
    for (const t of tabs) {
      if (!this.seen.has(t.id) && !this.fresh.has(t.id)) this.fresh.set(t.id, now);
    }
    if (this.pending && now - this.pending.at > SETTLE_MS) this.pending = null;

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
      if (this.pending && only?.mod === BUNKAI) {
        const { folder } = this.pending;
        this.pending = null;
        this.act(cx, () => {
          run("pane.focus", { pane: only.pane });
          run("terminal.open", { place: "right", ...(folder ? { folder } : {}) });
        });
      } else if (this.auto && this.isPlainShellTab(tab, only)) {
        this.jobs.set(id, { shell: only.pane });
        this.act(cx, () => run("pane.split", { pane: only.pane, direction: "right", mod: BUNKAI, props: { key: newKey() } }));
      }
    }

    // Once the bunkai pane shows up beside the shell, put it on the left.
    for (const [id, job] of this.jobs) {
      if (!live.has(id)) {
        this.jobs.delete(id);
        continue;
      }
      const bunkai = panesOf(id).find((p) => p.mod === BUNKAI);
      if (!bunkai) continue;
      this.jobs.delete(id);
      this.act(cx, () => run("pane.swap", { pane: bunkai.pane, target: job.shell }));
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
      .child(
        div()
          .id("review-tab")
          .text_color(t.dim)
          .hover((s) => s.text_color(t.foreground))
          .on_click(() => this.newReviewTab())
          .child("+ review"),
      )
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
