import { appHome, readTextFile, writeTextFile, shared, setShared } from "herdr";
import * as fs from "fs/promises";

// kata serve's default.
export const DEFAULT_URL = "http://127.0.0.1:7878";
// Bumped on save so every copy of the mod reads the file again.
const CHANGED = "bunkai.config";

const directory = () => `${appHome()}/data/bunkai`;
const file = () => `${directory()}/config.json`;

export const normalizeUrl = (url) => (url ?? "").trim().replace(/\/+$/, "");
export const validUrl = (url) => /^https?:\/\/[^/\s]+/.test(url);

async function readConfig() {
  const text = await readTextFile(file()).catch(() => null);
  try {
    const config = text ? JSON.parse(text) : {};
    return { text, config: config && typeof config === "object" ? config : {} };
  } catch {
    return { text, config: {} };
  }
}

let cached = null;
let cachedFor;
export function serverUrl() {
  const version = shared(CHANGED) ?? null;
  if (!cached || cachedFor !== version) {
    cachedFor = version;
    cached = readConfig()
      .then(({ config }) => normalizeUrl(config.url) || DEFAULT_URL)
      .catch(() => DEFAULT_URL);
  }
  return cached;
}

// The default isn't written down, so a later change to kata serve's default still applies.
export async function saveServerUrl(url) {
  await fs.mkdir(directory(), { recursive: true });
  const { text, config } = await readConfig();
  const next = { ...config };
  const normalized = normalizeUrl(url);
  if (!normalized || normalized === DEFAULT_URL) delete next.url;
  else next.url = normalized;
  await writeTextFile(file(), `${JSON.stringify(next, null, 2)}\n`, text);
  setShared(CHANGED, `${Date.now()}`);
}
