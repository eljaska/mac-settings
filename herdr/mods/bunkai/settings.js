import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, props, openOverlay, closeOverlay } from "herdr";
import { checkServer } from "./api.js";
import { DEFAULT_URL, normalizeUrl, saveServerUrl, serverUrl, validUrl } from "./config.js";
import { MOD, refreshPanes } from "./bar.js";
import { button } from "./ui.js";

// A window, not a dialog: several copies may answer the same palette command, and a window's key keeps it to one.
export function openSettings() {
  openOverlay({ mod: MOD, kind: "window", key: "bunkai-settings", width: 480, height: 200, props: { settings: true } });
}

export class Settings {
  constructor(cx) {
    this.input = InputState.new({ placeholder: DEFAULT_URL });
    this.input.on("change", (_e, cx) => {
      this.status = null;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.save(cx));
    // null, { kind: "busy" | "ok" | "error", text }
    this.status = null;
    cx.spawn(async (cx) => {
      const url = await serverUrl();
      if (url !== DEFAULT_URL) this.input.set_value(url);
      this.input.focus();
      cx.notify();
    });
  }

  url() {
    return normalizeUrl(this.input.value()) || DEFAULT_URL;
  }

  test(cx) {
    const url = this.url();
    if (!validUrl(url)) return this.show({ kind: "error", text: "Use an http:// or https:// address" }, cx);
    this.show({ kind: "busy", text: `Checking ${url}…` }, cx);
    cx.spawn(async (cx) => {
      try {
        const repos = await checkServer(url);
        this.show({ kind: "ok", text: `Connected: ${repos} ${repos === 1 ? "repo" : "repos"}` }, cx);
      } catch (e) {
        this.show({ kind: "error", text: e.message }, cx);
      }
    });
  }

  save(cx) {
    const url = this.url();
    if (!validUrl(url)) return this.show({ kind: "error", text: "Use an http:// or https:// address" }, cx);
    cx.spawn(async (cx) => {
      try {
        await saveServerUrl(url);
        refreshPanes();
        closeOverlay(props().overlay);
      } catch (e) {
        this.show({ kind: "error", text: `Couldn't save: ${e.message ?? e}` }, cx);
      }
    });
  }

  show(status, cx) {
    this.status = status;
    cx.notify();
  }

  render() {
    const t = theme();
    const colors = { busy: t.muted, ok: t.ansi2, error: t.ansi1 };
    return v_flex().size_full().p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(div().font_semibold().child("bunkai settings"))
      .child(v_flex().gap(4)
        .child(div().text_size(12).text_color(t.muted).child("kata server"))
        .child(div().h(30).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12)))
        .child(div().text_size(11).text_color(this.status ? colors[this.status.kind] : t.dim)
          .child(this.status?.text ?? `Empty means kata serve's default, ${DEFAULT_URL}`)))
      .child(div().flex_1())
      .child(h_flex().gap(8)
        .child(button("settings-test", "Test", (cx) => this.test(cx), t))
        .child(button("settings-reset", "Use default", (cx) => {
          this.input.set_value("");
          this.show(null, cx);
        }, t))
        .child(div().flex_1())
        .child(button("settings-cancel", "Cancel", () => closeOverlay(props().overlay), t))
        .child(button("settings-save", "Save", (cx) => this.save(cx), t, true)));
  }
}
