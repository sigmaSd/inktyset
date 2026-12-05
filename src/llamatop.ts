// llamatop (https://github.com/sigmaSd/llamatop), a separate app, runs llama.cpp the way the user sets each run up
// (its build, context, expert cache, load mode…) and serves every run at one address, its gateway: an
// OpenAI-style API on 127.0.0.1 (port 9931 unless changed) that starts a run on the first request naming it.
// Inktyset reads pages with a run there as with its own engine (src/model.ts, kind "llamatop"), so engine options
// are set in one place, llamatop's. Its gateway's port and key are in llamatop's settings, read when they can be
// (the Flatpak's sandbox can't: the key is then typed in).

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { msg } from "./i18n.ts";

/**
 * llamatop's settings file: Electron's userData for an app named llamatop (or LLAMATOP_USERDATA, as llamatop takes
 * it, when set), then state/settings.json.
 */
export function llamatopSettingsFile(): string {
  if (process.env.LLAMATOP_USERDATA) return join(process.env.LLAMATOP_USERDATA, "state", "settings.json");
  const home = homedir();
  const base =
    process.platform === "win32"
      ? (process.env.APPDATA ?? join(home, "AppData", "Roaming"))
      : process.platform === "darwin"
        ? join(home, "Library", "Application Support")
        : (process.env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return join(base, "llamatop", "state", "settings.json");
}

export interface Gateway {
  /** Its API, ".../v1". */
  url: string;
  key: string;
  /** The key was read from llamatop's settings (else it's the one typed, or none). */
  keyFound: boolean;
}

/** Where llamatop's gateway is, and its key: the ones given (Settings, tests) before llamatop's own settings. */
export async function gateway(given: { url?: string; key?: string } = {}): Promise<Gateway> {
  let port = 9931,
    found = "";
  try {
    const s = JSON.parse(await readFile(llamatopSettingsFile(), "utf8")) as {
      gatewayPort?: unknown;
      gatewayKey?: unknown;
    };
    if (typeof s.gatewayPort === "number" && s.gatewayPort > 0) port = s.gatewayPort;
    if (typeof s.gatewayKey === "string") found = s.gatewayKey;
  } catch {
    /* not installed, never started, or out of the sandbox's sight */
  }
  const url =
    (given.url?.trim() || `http://127.0.0.1:${port}`).replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1";
  return { url, key: given.key?.trim() || found, keyFound: !given.key?.trim() && !!found };
}

export interface Run {
  name: string;
  /** Loaded now (a request is answered at once; else the first one starts it). */
  ready: boolean;
  /** Its context in tokens (0: not said). */
  ctx: number;
}

/** llamatop's runs, from its gateway. */
export async function runs(gw: Gateway): Promise<Run[]> {
  let r: Response;
  try {
    r = await fetch(`${gw.url}/models`, {
      headers: gw.key ? { authorization: `Bearer ${gw.key}` } : {},
      signal: AbortSignal.timeout(5000),
    });
  } catch (e) {
    throw new Error(msg("llamatopNotRunning", { url: gw.url, error: (e as Error).message }), { cause: e });
  }
  if (r.status === 401) throw new Error(msg("llamatopKey"));
  if (!r.ok) throw new Error(msg("serverNoAnswer", { url: gw.url, error: `${r.status} ${r.statusText}` }));
  const data = (await r.json()) as { data?: { id: string; meta?: { ready?: boolean; n_ctx?: number } }[] };
  return (data.data ?? []).map((m) => ({ name: m.id, ready: !!m.meta?.ready, ctx: m.meta?.n_ctx ?? 0 }));
}

/** Stop a run (its memory given back): only one Inktyset started. */
export async function unload(gw: Gateway, name: string): Promise<void> {
  await fetch(`${gw.url.replace(/\/v1$/, "")}/models/unload`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(gw.key ? { authorization: `Bearer ${gw.key}` } : {}) },
    body: JSON.stringify({ model: name }),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {}); // an older llamatop, or already gone: it stays as it is
}

/** A run's chat template (to know how it turns thinking off): asking starts the run if it isn't. */
export async function chatTemplate(gw: Gateway, name: string, signal?: AbortSignal): Promise<string> {
  const r = await fetch(`${gw.url.replace(/\/v1$/, "")}/props?model=${encodeURIComponent(name)}`, {
    headers: gw.key ? { authorization: `Bearer ${gw.key}` } : {},
    signal,
  });
  if (!r.ok) return "";
  return String(((await r.json()) as { chat_template?: unknown }).chat_template ?? "");
}
