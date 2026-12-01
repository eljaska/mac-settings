// herdr-app do tab.new '{"mod":"enders-experimental-webview","props":{"url":"https://example.com"}}'
import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { WebSocket } from "websocket";
import { Buffer } from "buffer";
import * as fs from "fs/promises";
import { exec, props, theme, appHome, home, checking, nextCommand } from "herdr";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADER = 32;
const SCALE = 2;
const FRAMES = "webview-frames";
// Herdr loads images asynchronously with no load callback; stacking a few keeps a loaded one underneath.
const STACKED_FRAMES = 4;

const hash = (text) => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

// GPUI key name -> what CDP needs to synthesize it.
const SPECIAL_KEYS = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

const cdpModifiers = (m) => (m.alt ? 1 : 0) | (m.control ? 2 : 0) | (m.platform ? 4 : 0) | (m.shift ? 8 : 0);
const cdpButtons = { left: 1, right: 2, middle: 4 };

// Takes what a person types: a URL, an absolute or ~ path, or a bare host.
function toUrl(text) {
  const typed = text.trim();
  if (typed.startsWith("~/")) return toUrl(`${home()}${typed.slice(1)}`);
  if (typed.startsWith("/")) return `file://${encodeURI(typed)}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(typed)) return typed;
  return `https://${typed}`;
}

function startUrl(p) {
  if (p.url) return toUrl(p.url);
  if (p.file) return toUrl(p.file);
  return "https://example.com";
}

export default class ExperimentalWebview extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.key = String(p.key ?? "default").replace(/[^A-Za-z0-9_-]/g, "_");
    this.url = startUrl(p);
    this.port = 9300 + (hash(this.key) % 500);
    this.profile = `/tmp/herdr-webview-${this.key}`;
    this.frameDir = `${FRAMES}/${this.key}`;
    this.status = "Starting Chrome…";
    this.size = null;
    this.frames = [];
    this.frameCount = 0;
    // Herdr caches images by path, so a reused frame name would show a stale page.
    this.run = Date.now().toString(36);
    this.moving = false;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.focus = cx.focus_handle();
    this.editing = false;
    this.address = InputState.new({ placeholder: "URL or file path", value: this.url });
    this.address.on("focus", (_e, cx) => { this.editing = true; cx.notify(); });
    this.address.on("blur", (_e, cx) => {
      this.editing = false;
      this.address.set_value(this.url);
      cx.notify();
    });
    this.address.on("submit", (_e, cx) => {
      this.navigate(this.address.value());
      this.focus.focus();
      cx.notify();
    });
    if (checking()) return;

    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) === "focus") this.focus.focus();
      }
    });
    cx.spawn(async (cx) => {
      for (let attempt = 0; ; attempt++) {
        try {
          await this.connect(cx);
          attempt = 0;
          await this.readLoop(cx);
        } catch (error) {
          this.log(`socket: ${error?.message ?? error}`);
          this.status = `Web view stopped: ${error?.message ?? error}`;
        }
        this.socket = null;
        cx.notify();
        await cx.sleep(Math.min(5000, 500 * 2 ** attempt));
      }
    });
  }

  log(line) {
    this.debug = [...(this.debug ?? []).slice(-200), `${new Date().toISOString().slice(11, 23)} ${line}`];
    if (this.writingLog) return;
    this.writingLog = true;
    fs.writeFile(`${appHome()}/${this.frameDir}/debug.log`, `${this.debug.join("\n")}\n`)
      .catch(() => {})
      .finally(() => { this.writingLog = false; });
  }

  async connect(cx) {
    await fs.mkdir(`${appHome()}/${this.frameDir}`, { recursive: true });
    await this.removeStaleFrames();
    let pages = await this.listPages();
    if (!pages) {
      await exec("sh", ["-c", '"$@" >/dev/null 2>&1 &', "sh", CHROME,
        "--headless=new", `--remote-debugging-port=${this.port}`, "--remote-allow-origins=*",
        `--user-data-dir=${this.profile}`, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars",
        this.url]);
      for (let i = 0; i < 50 && !pages; i++) {
        await cx.sleep(200);
        pages = await this.listPages();
      }
    }
    const page = pages?.find((target) => target.type === "page");
    if (!page) throw new Error(`no Chrome page on port ${this.port}`);
    this.showUrl(page.url);
    this.socket = await WebSocket.connect(page.webSocketDebuggerUrl);
    this.status = "Connected";
    this.send("Page.enable");
    if (this.size) this.applySize();
    cx.notify();
  }

  async removeStaleFrames() {
    const dir = `${appHome()}/${this.frameDir}`;
    const shown = new Set(this.frames.map((name) => name.split("/").pop()));
    for (const name of await fs.readdir(dir)) {
      if (name.endsWith(".jpg") && !shown.has(name)) await fs.unlink(`${dir}/${name}`).catch(() => {});
    }
  }

  async listPages() {
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/json/list`);
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  send(method, params = {}) {
    if (!this.socket) return Promise.resolve(null);
    const id = this.nextId++;
    const reply = new Promise((resolve) => this.pending.set(id, resolve));
    this.socket.write(JSON.stringify({ id, method, params }))
      .catch((error) => this.log(`write ${id} ${method} failed: ${error?.message ?? error}`));
    return reply;
  }

  async readLoop(cx) {
    for (;;) {
      const raw = await this.socket.read();
      if (raw === null || raw === undefined) throw new Error("closed");
      const message = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
      if (message.id) {
        this.pending.get(message.id)?.(message.result ?? null);
        this.pending.delete(message.id);
      } else if (message.method === "Page.screencastFrame") {
        await this.showFrame(message.params);
        cx.notify();
      } else if (message.method === "Page.frameNavigated" && !message.params.frame.parentId) {
        this.showUrl(message.params.frame.url);
        cx.notify();
      }
    }
  }

  showUrl(url) {
    this.url = url;
    if (!this.editing) this.address.set_value(url);
  }

  navigate(text) {
    if (!text.trim()) return;
    this.showUrl(toUrl(text));
    this.send("Page.navigate", { url: this.url });
  }

  // Acked only after the frame is on disk, so Chrome never outruns the pane.
  async showFrame({ data, sessionId, metadata }) {
    this.checkViewport(metadata);
    const name = `${this.frameDir}/${this.run}-${this.frameCount++}.jpg`;
    await fs.writeFile(`${appHome()}/${name}`, Buffer.from(data, "base64"));
    this.frames.push(name);
    while (this.frames.length > STACKED_FRAMES) {
      fs.unlink(`${appHome()}/${this.frames.shift()}`).catch(() => {});
    }
    this.send("Page.screencastFrameAck", { sessionId });
  }

  // Chrome drops the viewport for every session when any one detaches (an old copy after a reload, say).
  checkViewport(metadata) {
    const view = this.viewport();
    if (!view || !metadata) return;
    const matches = Math.round(metadata.deviceWidth) === view.width && Math.round(metadata.deviceHeight) === view.height;
    if (matches) {
      this.reapplied = false;
    } else if (!this.reapplied) {
      this.reapplied = true;
      this.log(`frame ${metadata.deviceWidth}x${metadata.deviceHeight} != ${view.width}x${view.height}; reapplying`);
      this.applySize();
    }
  }

  viewport() {
    if (!this.size) return null;
    return { width: Math.floor(this.size.width), height: Math.max(1, Math.floor(this.size.height - HEADER)) };
  }

  applySize() {
    const view = this.viewport();
    if (!view || !this.socket) return;
    this.send("Emulation.setDeviceMetricsOverride", { ...view, deviceScaleFactor: SCALE, mobile: false });
    this.send("Page.stopScreencast");
    this.send("Page.startScreencast", {
      format: "jpeg", quality: 80, maxWidth: view.width * SCALE, maxHeight: view.height * SCALE,
    });
  }

  mouse(type, event, extra = {}) {
    const at = event.local_position;
    if (!at) return;
    return this.send("Input.dispatchMouseEvent", {
      type, x: at.x, y: at.y, modifiers: cdpModifiers(event.modifiers), ...extra,
    });
  }

  onKey(event) {
    const modifiers = cdpModifiers(event.modifiers);
    const special = SPECIAL_KEYS[event.key];
    if (special) {
      const { keyCode, ...rest } = special;
      const base = { ...rest, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
      this.send("Input.dispatchKeyEvent", { type: special.text ? "keyDown" : "rawKeyDown", ...base });
      this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    } else if (event.key_char && !event.modifiers.platform && !event.modifiers.control) {
      const text = event.key_char;
      this.send("Input.dispatchKeyEvent", { type: "keyDown", key: text, text, unmodifiedText: text, modifiers });
      this.send("Input.dispatchKeyEvent", { type: "keyUp", key: text, modifiers });
    }
  }

  async close() {
    await exec("pkill", ["-f", `user-data-dir=${this.profile}`]);
  }

  header(t) {
    const button = (id, label, onClick) =>
      div().id(id).px(6).rounded(4).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_, cx) => { onClick(); cx.stop_propagation(); })
        .child(label);
    return h_flex().h(HEADER).px(8).gap(6).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .text_size(12)
      .child(button("back", "←", () => this.send("Runtime.evaluate", { expression: "history.back()" })))
      .child(button("forward", "→", () => this.send("Runtime.evaluate", { expression: "history.forward()" })))
      .child(button("reload", "↻", () => this.send("Page.reload")))
      .child(Input.new(this.address).flex_1().h(24).px(8).items_center().rounded(6).border_1()
        .border_color(this.editing ? t.accent : t.input).bg(t.background).text_color(t.foreground));
  }

  page(t) {
    const view = this.viewport();
    if (!view || this.frames.length === 0) {
      return div().flex_1().flex().items_center().justify_center().text_color(t.muted).child(this.status);
    }
    const frame = (name) => image(name).absolute().top(0).left(0).w(view.width).h(view.height);
    return div().id("page").relative().w(view.width).h(view.height).bg(t.background)
      .track_focus(this.focus)
      .children(this.frames.map(frame))
      .on_mouse_down("left", (event) => {
        this.mouse("mouseMoved", event, { button: "none", buttons: 0 });
        this.mouse("mousePressed", event, { button: "left", buttons: 1, clickCount: event.click_count });
        try {
          this.focus.focus();
        } catch (error) {
          this.log(`focus: ${error?.message ?? error}`);
        }
      })
      .on_mouse_up("left", (event) => {
        this.mouse("mouseReleased", event, { button: "left", buttons: 0, clickCount: event.click_count });
      })
      .on_mouse_move((event) => {
        // Moves are dropped while one is in flight; only the latest matters.
        if (this.moving) return;
        this.moving = true;
        const button = event.pressed_button ?? "none";
        Promise.resolve(this.mouse("mouseMoved", event, { button, buttons: cdpButtons[button] ?? 0 }))
          .finally(() => { this.moving = false; });
      })
      .on_scroll_wheel((event) => {
        this.mouse("mouseWheel", event, { deltaX: -event.delta.x, deltaY: -event.delta.y });
      })
      .on_key_down((event, cx) => {
        this.onKey(event);
        cx.stop_propagation();
      });
  }

  render(_cx) {
    const t = theme();
    return v_flex().id("root").size_full().bg(t.background)
      .on_size_change((size, cx) => {
        this.size = size;
        this.applySize();
        cx.notify();
      })
      .child(this.header(t))
      .child(this.page(t));
  }
}
