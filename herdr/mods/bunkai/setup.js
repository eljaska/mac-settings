import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, home, run } from "herdr";
import { checkServer } from "./api.js";
import { serverUrl } from "./config.js";
import { forgetCommands, hasCommand } from "./github.js";
import { busy, button } from "./ui.js";

const KATA_REPO = "https://github.com/martint/kata";
const INSTALL = {
  jj: "if command -v brew >/dev/null 2>&1; then brew install jj; else cargo install --locked --bin jj jj-cli; fi",
  kata: `cargo install --locked --git ${KATA_REPO} kata-server`,
};
// How long Start kata waits for the server to answer before leaving it to the person.
const START_WAIT_MS = 60000;
const POLL_MS = 1000;

// martint's kata, not another program called kata: its help starts "Code-review tool".
const hasKata = () => hasCommand("kata", ["--help"], (result) => result.code === 0 && /Code-review tool/.test(result.stdout));

// Only a plain-HTTP server on this computer, at an explicit port, can be started from here. kata serve's --bind takes a
// numeric address, so localhost becomes 127.0.0.1.
function localBind(url) {
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d+)(?:\/|$)/.exec(url);
  if (!match) return null;
  return `${match[1] === "localhost" ? "127.0.0.1" : match[1]}:${match[2]}`;
}

async function output(command, args, cwd) {
  try {
    const result = await exec(command, args, { cwd, timeout: 10000 });
    return result.code === 0 ? result.stdout.trim() : null;
  } catch {
    return null;
  }
}

async function jjRoot(folders) {
  for (const folder of folders) {
    const root = await output("jj", ["root"], folder);
    if (root) return root;
  }
  return null;
}

async function jjAuthor(root) {
  const [name, email] = await Promise.all([
    output("jj", ["config", "get", "user.name"], root),
    output("jj", ["config", "get", "user.email"], root),
  ]);
  if (name && email) return `${name} <${email}>`;
  return name || email || null;
}

const sleep = (cx, ms) => new Promise((resolve) => cx.timer.after(ms, () => resolve()));

// What the pane shows instead of a bare "Can't reach kata": what's missing, and buttons that install or start it in
// a terminal tab the person can watch.
export class Setup {
  constructor() {
    this.jj = null;
    this.kata = null;
    this.url = null;
    this.starting = false;
    this.note = null;
  }

  check(cx) {
    forgetCommands();
    cx.spawn(async (cx) => {
      [this.jj, this.kata, this.url] = await Promise.all([hasCommand("jj"), hasKata(), serverUrl()]);
      cx.notify();
    });
  }

  install(tool, space) {
    run("tab.new", { name: `Install ${tool}`, space: space ?? undefined, argv: ["sh", "-c", INSTALL[tool]], focus: true });
    this.note = `Installing ${tool} in its own tab; Check again once it's done`;
  }

  // kata serve for the jj repo of the first folder that has one, then waits for it and calls ready.
  start(folders, space, cx, ready) {
    if (this.starting) return;
    const bind = localBind(this.url ?? "");
    if (!bind) return;
    this.starting = true;
    this.note = "Starting kata…";
    cx.notify();
    cx.spawn(async (cx) => {
      const root = await jjRoot(folders);
      if (!root) {
        this.starting = false;
        this.note = "No jj repo in this space's folders to serve; start kata serve with --workspace yourself";
        cx.notify();
        return;
      }
      // kata serve refuses to start without an author: jj's identity, or KATA_AUTHOR from the environment.
      const author = await jjAuthor(root);
      const fromEnv = author ? null : await output("sh", ["-c", 'printf %s "$KATA_AUTHOR"'], root);
      if (!author && !fromEnv) {
        this.starting = false;
        this.note = "kata serve needs an author: set jj's user.name and user.email (jj config set --user), or KATA_AUTHOR";
        cx.notify();
        return;
      }
      const name = root.split("/").filter(Boolean).pop();
      const argv = ["kata", "serve", "--workspace", `${name}=${root}`, "--data", `${home()}/.local/share/kata`, "--bind", bind];
      if (author) argv.push("--author", author);
      run("tab.new", { name: "kata serve", space: space ?? undefined, folder: root, argv, focus: false });
      for (let waited = 0; waited < START_WAIT_MS; waited += POLL_MS) {
        await sleep(cx, POLL_MS);
        try {
          await checkServer(this.url);
          this.starting = false;
          this.note = null;
          ready(cx);
          cx.notify();
          return;
        } catch {}
      }
      this.starting = false;
      this.note = "kata serve hasn't answered yet; see its tab";
      cx.notify();
    });
  }

  render(t, { message, folders, space, retry, settings }) {
    const status = (label, ok, action) =>
      h_flex().gap(8).items_center()
        .child(div().w(40).text_color(t.foreground).child(label))
        .child(ok == null ? div().text_color(t.dim).child("checking…") : ok ? div().text_color(t.ansi2).child("installed") : action);
    const canStart = this.kata && localBind(this.url ?? "");
    return v_flex().flex_1().items_center().justify_center().gap(12).p(20).text_color(t.muted)
      .child(div().child(message))
      .child(v_flex().gap(6)
        .child(status("jj", this.jj, button("setup-jj", "Install jj", () => this.install("jj", space), t)))
        .child(status("kata", this.kata, button("setup-kata", "Install kata", () => this.install("kata", space), t))))
      .child(h_flex().gap(8)
        .when(Boolean(canStart), (e) => e.child(this.starting
          ? busy("Starting…", t)
          : button("setup-start", "Start kata", (cx) => this.start(folders, space, cx, retry), t, true)))
        .child(button("setup-check", "Check again", (cx) => this.check(cx), t))
        .child(button("setup-retry", "Retry", (cx) => retry(cx), t))
        .child(button("setup-settings", "Server settings", () => settings(), t)))
      .when(Boolean(this.note), (e) => e.child(div().text_size(11).text_color(t.dim).child(this.note)));
  }
}
