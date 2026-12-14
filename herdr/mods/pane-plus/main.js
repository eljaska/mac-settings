// Herdr's pane header, plus the buttons the pane's mod lists as "headerButtons" in its mod.json:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "pane-plus" } } } }
// A press sets shared "pane-plus.press" to { pane, mod, button, at }; the mod acts on presses for its own panes.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, home, layout, panes, props, readTextFile, run, setShared, theme } from "herdr";

const PRESS = "pane-plus.press";

function frameOf(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const shown = children.filter((child) => !child.hidden);
    children = [shown.find((child) => child.id === node.active) ?? shown[0]];
  }
  for (const child of children) {
    const frame = frameOf(child);
    if (frame) return frame;
  }
  return null;
}

function programIcon(program, size, color) {
  if (!program?.icon) return null;
  return program.tint ? svg(program.icon).size(size).flex_none().text_color(color) : image(program.icon).w(size).h(size).flex_none();
}

function shortFolder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(`${h}/`) ? `~${cwd.slice(h.length)}` : cwd;
}

// A mod's header buttons: [{ id, label, title? }], or none if its mod.json lists none or doesn't parse.
async function headerButtons(mod) {
  if (!/^[\w.-]+$/.test(mod)) return [];
  const text = await readTextFile(`${appHome()}/mods/${mod}/mod.json`).catch(() => null);
  try {
    const list = JSON.parse(text ?? "{}").headerButtons;
    return Array.isArray(list) ? list.filter((b) => b && typeof b.id === "string" && typeof b.label === "string") : [];
  } catch {
    return [];
  }
}

export default class PanePlus extends View {
  init() {
    this.hovered = false;
    this.buttonsFor = null;
    this.buttons = [];
  }

  iconButton(t, id, child, title, onClick) {
    return div().id(id).p(3).rounded(4).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(Boolean(title), (e) => e.tooltip(title))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick();
      })
      .child(child);
  }

  render(cx) {
    const t = theme();
    const p = panes().find((x) => x.pane === props()?.pane);
    if (!p) return div();
    const pane = p.pane;
    if ((p.mod ?? null) !== this.buttonsFor) {
      const mod = p.mod ?? null;
      this.buttonsFor = mod;
      this.buttons = [];
      if (mod) {
        cx.spawn(async (cx) => {
          const buttons = await headerButtons(mod);
          if (this.buttonsFor !== mod) return;
          this.buttons = buttons;
          cx.notify();
        });
      }
    }
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const pic = programIcon(p.program, 14, t.dim);
    const bottom = frameOf(layout())?.header?.position === "bottom";
    const command = (id, icon, cmd, args) => this.iconButton(t, id, svg(`mods/pane/${icon}.svg`).size(14), null, () => run(cmd, args));
    const own = this.buttons.map((b) => this.iconButton(t, `pp-${b.id}-${pane}`,
      div().min_w(14).h(14).flex().items_center().justify_center().text_size(13).child(b.label), b.title ?? null,
      () => setShared(PRESS, { pane, mod: p.mod, button: b.id, at: Date.now() })));
    return h_flex().id(`pane-plus-${pane}`).size_full().px(10).gap(8).items_center().bg(t.background)
      .when(bottom, (e) => e.border_t(1))
      .when(!bottom, (e) => e.border_b(1))
      .border_color(t.border).text_size(12)
      .on_hover((hovered, cx) => {
        this.hovered = hovered;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (e) => e.child(pic))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(t.foreground).child(name))
      .child(div().flex_1().truncate().text_color(t.dim).child(shortFolder(p.cwd)))
      .when(p.status === "working", (e) => e.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(p.status === "blocked", (e) => e.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(`${t.blocked}26`)
        .text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(p.status === "done", (e) => e.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, (e) => e
        .children(own)
        .child(command(`pp-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(command(`pp-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(command(`pp-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(command(`pp-x-${pane}`, "close", "pane.close", { pane })));
  }
}
