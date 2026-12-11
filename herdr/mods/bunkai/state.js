import { appHome, exec, panes, readTextFile, writeTextFile } from "herdr";
import * as fs from "fs/promises";

// The mod's own record of review panes, readable by agents: { version, panes: { <pane>: { key, space, tab, repo, review } } }.
const directory = () => `${appHome()}/data/bunkai`;
const file = () => `${directory()}/state.json`;

function parse(text) {
  try {
    const state = JSON.parse(text);
    if (state && typeof state.panes === "object") return state;
  } catch {}
  return { version: 1, panes: {} };
}

export async function readState() {
  const text = await readTextFile(file()).catch(() => null);
  return { text, state: parse(text) };
}

// The pane and bin/bunkai both change state.json, each holding .state.lock while it reads, changes and writes.
// The lock is a folder, because making one either succeeds or fails at once in both languages; the holder puts
// the time it took it inside. One older than STALE_MS was left by a writer that died, and is broken only if it still
// holds that time, so a lock just taken by someone else isn't. A lock with no time yet is never broken: its holder
// may be between its two steps.
const lock = () => `${directory()}/.state.lock`;
const STALE_MS = 10000;

const since = () => readTextFile(`${lock()}/since`).catch(() => null);

async function acquire() {
  for (let attempt = 0; attempt < 300; attempt++) {
    try {
      await fs.mkdir(lock());
      await fs.writeFile(`${lock()}/since`, `${Date.now()}`);
      return;
    } catch {
      const stamp = await since();
      if (stamp && Date.now() - Number(stamp) > STALE_MS && (await since()) === stamp) await release();
      else await exec("sleep", ["0.05"]).catch(() => null);
    }
  }
  throw new Error(`state.json stayed locked; if no bunkai is running, remove ${lock()}`);
}

async function release() {
  await fs.unlink(`${lock()}/since`).catch(() => {});
  await fs.rmdir(lock()).catch(() => {});
}

// Records of panes that are gone are pruned against the panes open now, under the lock: a list taken before it could
// miss a pane opened meanwhile and drop its record. An empty list means "unknown", and nothing is pruned.
export async function updateState(change) {
  await fs.mkdir(directory(), { recursive: true });
  await acquire();
  try {
    return await changeState(change);
  } finally {
    await release();
  }
}

async function changeState(change) {
  for (let attempt = 0; ; attempt++) {
    const { text, state } = await readState();
    const livePanes = new Set(panes().map((p) => p.pane));
    if (livePanes.size > 0) {
      for (const pane of Object.keys(state.panes)) {
        if (!livePanes.has(pane)) delete state.panes[pane];
      }
    }
    change(state);
    try {
      await writeTextFile(file(), `${JSON.stringify(state, null, 2)}\n`, text);
      return state;
    } catch (e) {
      if (attempt >= 4) throw e;
    }
  }
}
