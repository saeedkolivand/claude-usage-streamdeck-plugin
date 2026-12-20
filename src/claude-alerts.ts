import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { esc, svgBadge, textWidthEm } from "./usage-core";

export type AlertKind = "permission" | "question" | "done";
export type AlertKinds = Record<AlertKind, boolean>;
export type Alert = { id: string; session: string; agent?: string; kind: AlertKind; name: string; tool?: string; match?: string; at: number };
export type AlertState = { pending: Alert[]; done: Alert | null };
export type HookEvent = {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  cwd?: string;
  transcript_path?: string;
  tool_name?: string;
  tool_input?: unknown;
};

export const EMPTY_ALERTS: AlertState = { pending: [], done: null };
export const PENDING_MAX_MS = 2 * 60 * 60 * 1000;
export const DONE_MS = 6000;
const ASK_TOOL = "AskUserQuestion";

function fingerprint(tool: string, input: unknown): string {
  let hash = 0x811c9dc5;
  for (const ch of `${tool}\u0000${JSON.stringify(input ?? null)}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return hash.toString(16);
}

function raise(
  state: AlertState,
  session: string,
  agent: string | undefined,
  kind: AlertKind,
  name: string,
  tool: string | undefined,
  match: string | undefined,
  now: number,
): AlertState {
  const at = state.pending.findIndex((a) => a.session === session && a.agent === agent);
  const old = at >= 0 ? state.pending[at] : undefined;
  const id = old && old.kind === kind && old.tool === tool && old.match === match ? old.id : `${kind}:${session}:${agent ?? ""}:${now}`;
  const alert: Alert = { id, session, agent, kind, name, tool, match, at: now };
  const pending = old ? state.pending.map((a, i) => (i === at ? alert : a)) : [...state.pending, alert];
  return { ...state, pending };
}

function dropPending(state: AlertState, session: string, match: (a: Alert) => boolean = () => true): AlertState {
  return { ...state, pending: state.pending.filter((a) => a.session !== session || !match(a)) };
}

function dropDone(state: AlertState, session: string): AlertState {
  return state.done?.session === session ? { ...state, done: null } : state;
}

export function applyHookEvent(
  state: AlertState,
  ev: HookEvent,
  opts: { now: number; name: string; entrypoint?: string },
): AlertState {
  const session = ev.session_id;
  if (typeof session !== "string" || !session || opts.entrypoint?.startsWith("sdk-")) return state;
  const tool = typeof ev.tool_name === "string" ? ev.tool_name : undefined;
  const agent = typeof ev.agent_id === "string" && ev.agent_id ? ev.agent_id : undefined;
  const ownAgent = (a: Alert) => a.agent === agent;
  const { now, name } = opts;
  state = pruneAlerts(state, now);
  switch (ev.hook_event_name) {
    case "PermissionRequest":
      if (tool === ASK_TOOL) return raise(state, session, agent, "question", name, ASK_TOOL, undefined, now);
      return raise(state, session, agent, "permission", name, tool, tool && fingerprint(tool, ev.tool_input), now);
    case "PreToolUse":
      return tool === ASK_TOOL ? raise(state, session, agent, "question", name, ASK_TOOL, undefined, now) : state;
    case "Elicitation":
      return raise(state, session, agent, "question", name, undefined, undefined, now);
    case "ElicitationResult":
      return dropPending(state, session, (a) => ownAgent(a) && a.kind === "question" && a.tool === undefined);
    case "PostToolUse":
    case "PostToolUseFailure": {
      if (!tool) return state;
      const done = fingerprint(tool, ev.tool_input);
      return dropPending(state, session, (a) => ownAgent(a) && (a.tool === ASK_TOOL ? tool === ASK_TOOL : a.match === done));
    }
    case "SubagentStop":
      return agent ? dropPending(state, session, ownAgent) : state;
    case "UserPromptSubmit":
      return dropDone(dropPending(state, session, ownAgent), session);
    case "SessionEnd":
    case "Interrupt":
    case "StopFailure":
      return dropDone(dropPending(state, session), session);
    case "Stop":
      return {
        pending: dropPending(state, session, ownAgent).pending,
        done: { id: `done:${session}:${now}`, session, kind: "done", name, at: now },
      };
    default:
      return state;
  }
}

export function alertView(state: AlertState, kinds: AlertKinds, now: number): { alert: Alert | null; count: number } {
  const pending = state.pending.filter((a) => kinds[a.kind] && now - a.at < PENDING_MAX_MS);
  const done = state.done && kinds.done && now - state.done.at < DONE_MS ? state.done : null;
  return { alert: done ?? pending[0] ?? null, count: pending.length };
}

export function pruneAlerts(state: AlertState, now: number): AlertState {
  const pending = state.pending.filter((a) => now - a.at < PENDING_MAX_MS);
  const done = state.done && now - state.done.at < DONE_MS ? state.done : null;
  return pending.length === state.pending.length && done === state.done ? state : { pending, done };
}

export function dismissById(state: AlertState, id: string): AlertState {
  if (state.done?.id === id) return { ...state, done: null };
  const pending = state.pending.filter((a) => a.id !== id);
  return pending.length === state.pending.length ? state : { ...state, pending };
}

export function dismissAlert(state: AlertState, kinds: AlertKinds, now: number): AlertState {
  const { alert } = alertView(state, kinds, now);
  if (!alert) return state;
  if (alert === state.done) return { ...state, done: null };
  return { ...state, pending: state.pending.filter((a) => a !== alert) };
}

export type AlertSettings = {
  ccShow?: boolean | string;
  ccPermission?: boolean | string;
  ccQuestion?: boolean | string;
  ccDone?: boolean | string;
  ccEntrance?: string;
  ccTextSize?: number | string;
  ccIconSize?: number | string;
  ccWrap?: boolean | string;
};

export function textScaleOf(v?: number | string): number {
  const pct = Number(v);
  if (v == null || v === "" || !Number.isFinite(pct)) return 1;
  return Math.min(160, Math.max(60, pct)) / 100;
}

export function iconScaleOf(v?: number | string): number {
  const pct = Number(v);
  if (v == null || v === "" || !Number.isFinite(pct)) return 1;
  return Math.min(130, Math.max(40, pct)) / 100;
}

export const wrapOf = (v?: boolean | string) => v == null || v === "" || String(v) !== "false";

const flagOf = (v: boolean | string | undefined, fallback: boolean) => (v == null || v === "" ? fallback : String(v) !== "false");

export function alertKinds(s: AlertSettings, defaultOn: boolean): AlertKinds {
  return {
    permission: flagOf(s.ccPermission, defaultOn),
    question: flagOf(s.ccQuestion, defaultOn),
    done: flagOf(s.ccDone, defaultOn),
  };
}

export type SurfaceRole = "infobar" | "meter" | "alert";

export function kindsForSurface(role: SurfaceRole, s: AlertSettings): AlertKinds {
  if (role === "meter" && !flagOf(s.ccShow, false)) return { permission: false, question: false, done: false };
  return alertKinds(s, true);
}

export function newAlerts(prev: AlertState, next: AlertState): Alert[] {
  const known = new Set([...prev.pending.map((a) => a.id), prev.done?.id]);
  return [...next.pending, ...(next.done ? [next.done] : [])].filter((a) => !known.has(a.id));
}

export const SOUNDS = ["chime", "ping", "knock", "alarm", "bubble"] as const;
export type SoundName = (typeof SOUNDS)[number];

export const SOUND_SETTING: Record<AlertKind, { choice: string; file: string; fallback: SoundName }> = {
  permission: { choice: "ccSoundPermission", file: "ccSoundFilePermission", fallback: "knock" },
  question: { choice: "ccSoundQuestion", file: "ccSoundFileQuestion", fallback: "chime" },
  done: { choice: "ccSoundDone", file: "ccSoundFileDone", fallback: "ping" },
};

export function soundChoice(globals: Record<string, unknown>, kind: AlertKind): SoundName | "none" | "custom" {
  const raw = String(globals[SOUND_SETTING[kind].choice] ?? "");
  if (raw === "none" || raw === "custom" || (SOUNDS as readonly string[]).includes(raw)) return raw as SoundName | "none" | "custom";
  return SOUND_SETTING[kind].fallback;
}
type Tone = { at: number; dur: number; from: number; to?: number; decay: number; gain: number; overtone?: number };

const TONES: Record<SoundName, Tone[]> = {
  chime: [
    { at: 0, dur: 0.45, from: 1318.5, decay: 6, gain: 0.5, overtone: 0.25 },
    { at: 0.13, dur: 0.6, from: 1760, decay: 5, gain: 0.5, overtone: 0.25 },
  ],
  ping: [{ at: 0, dur: 0.7, from: 1568, decay: 7, gain: 0.7, overtone: 0.2 }],
  knock: [
    { at: 0, dur: 0.12, from: 190, to: 120, decay: 28, gain: 1 },
    { at: 0.17, dur: 0.12, from: 190, to: 120, decay: 28, gain: 1 },
  ],
  alarm: [
    { at: 0, dur: 0.1, from: 988, decay: 0, gain: 0.45, overtone: 0.3 },
    { at: 0.16, dur: 0.1, from: 988, decay: 0, gain: 0.45, overtone: 0.3 },
    { at: 0.32, dur: 0.1, from: 988, decay: 0, gain: 0.45, overtone: 0.3 },
  ],
  bubble: [
    { at: 0, dur: 0.12, from: 420, to: 1250, decay: 4, gain: 0.6 },
    { at: 0.15, dur: 0.12, from: 520, to: 1500, decay: 4, gain: 0.6 },
  ],
};

export function synthSound(name: SoundName): Buffer {
  const rate = 22050;
  const tones = TONES[name];
  const length = Math.ceil((Math.max(...tones.map((t) => t.at + t.dur)) + 0.05) * rate);
  const mix = new Float64Array(length);
  for (const t of tones) {
    const n = Math.floor(t.dur * rate);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const time = i / rate;
      const freq = t.from + ((t.to ?? t.from) - t.from) * (i / n);
      phase += (2 * Math.PI * freq) / rate;
      const attack = Math.min(1, time / 0.005);
      const release = Math.min(1, (t.dur - time) / 0.01);
      const env = attack * release * Math.exp(-t.decay * time);
      mix[Math.floor(t.at * rate) + i] += t.gain * env * (Math.sin(phase) + (t.overtone ?? 0) * Math.sin(2 * phase));
    }
  }
  const peak = Math.max(...mix.map(Math.abs)) || 1;
  const data = Buffer.alloc(length * 2);
  mix.forEach((v, i) => data.writeInt16LE(Math.round((v / peak) * 0.6 * 32767), i * 2));
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVE", 8, "ascii");
  head.write("fmt ", 12, "ascii");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "ascii");
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

export function paintStep(
  prev: { shownId?: string; count: number } | undefined,
  view: { alert: Alert | null; count: number },
): "none" | "entrance" | "pulse" | "recount" | "still" {
  if (!view.alert) return "none";
  if (prev?.shownId !== view.alert.id) return "entrance";
  if (view.count > prev.count) return "pulse";
  return view.count < prev.count ? "recount" : "still";
}

const FALLBACK_NAME = "Claude Code";

const folded = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

function isTranscript(path: unknown, roots: string[], session: unknown): path is string {
  if (typeof path !== "string" || typeof session !== "string" || !session) return false;
  if (basename(path) !== `${session}.jsonl` || path.startsWith("\\\\") || path.startsWith("//")) return false;
  try {
    const real = realpathSync(path);
    if (!statSync(real).isFile()) return false;
    return roots.some((root) => {
      try {
        return folded(real).startsWith(folded(realpathSync(root)) + sep);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export function sessionName(
  transcriptPath: unknown,
  cwd: unknown,
  roots: string[],
  session: unknown,
): { name: string; titled: boolean } {
  let custom: string | undefined;
  let ai: string | undefined;
  try {
    const lines = isTranscript(transcriptPath, roots, session) ? readFileSync(transcriptPath, "utf8").split("\n") : [];
    for (let i = lines.length - 1; i >= 0 && !custom; i--) {
      if (!lines[i].includes('-title"')) continue;
      try {
        const row = JSON.parse(lines[i]);
        if (row.type === "custom-title" && typeof row.customTitle === "string") custom = row.customTitle;
        else if (row.type === "ai-title" && typeof row.aiTitle === "string" && !ai) ai = row.aiTitle;
      } catch {}
    }
  } catch {}
  const title = (custom || ai || "").trim();
  if (title) return { name: title, titled: true };
  const folder = (typeof cwd === "string" ? cwd : "").split(/[\\/]/).filter(Boolean).pop();
  return { name: folder || FALLBACK_NAME, titled: false };
}

export const ALERT_PORT = 47821;
export const ALERT_PATH = "/claude-code-alerts";
export const ALERT_URL = `http://127.0.0.1:${ALERT_PORT}${ALERT_PATH}`;
export const HOOK_EVENTS: { event: string; matcher?: string }[] = [
  { event: "PermissionRequest" },
  { event: "PreToolUse", matcher: ASK_TOOL },
  { event: "Elicitation" },
  { event: "ElicitationResult" },
  { event: "PostToolUse" },
  { event: "PostToolUseFailure" },
  { event: "UserPromptSubmit" },
  { event: "Stop" },
  { event: "StopFailure" },
  { event: "Interrupt" },
  { event: "SubagentStop" },
  { event: "SessionEnd" },
];

function alertHookEntry() {
  return {
    type: "http",
    url: ALERT_URL,
    timeout: 2,
    headers: { "X-Claude-Entrypoint": "$CLAUDE_CODE_ENTRYPOINT" },
    allowedEnvVars: ["CLAUDE_CODE_ENTRYPOINT"],
  };
}

const isOurs = (hook: any) => hook?.url === ALERT_URL;

export function withoutAlertHooks(settings: any): any {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== "object") return settings;
  const kept: Record<string, unknown> = {};
  let removed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      kept[event] = groups;
      continue;
    }
    const left = groups.flatMap((g: any) => {
      if (!Array.isArray(g?.hooks) || !g.hooks.some(isOurs)) return [g];
      removed = true;
      const rest = g.hooks.filter((h: any) => !isOurs(h));
      return rest.length ? [{ ...g, hooks: rest }] : [];
    });
    if (left.length || !groups.length) kept[event] = left;
  }
  if (!removed) return settings;
  const { hooks: _dropped, ...rest } = settings;
  return Object.keys(kept).length ? { ...rest, hooks: kept } : rest;
}

export function withAlertHooks(settings: any): any {
  const base = withoutAlertHooks(settings ?? {});
  const hooks: Record<string, any[]> = { ...(base.hooks ?? {}) };
  for (const { event, matcher } of HOOK_EVENTS) {
    const group = matcher ? { matcher, hooks: [alertHookEntry()] } : { hooks: [alertHookEntry()] };
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), group];
  }
  return { ...base, hooks };
}

function matcherCovers(pattern: unknown, tool: string): boolean {
  if (pattern == null || pattern === "" || pattern === "*") return true;
  try {
    return new RegExp(`^(?:${String(pattern)})$`).test(tool);
  } catch {
    return false;
  }
}

export function hasAlertHooks(settings: any): boolean {
  return HOOK_EVENTS.every(({ event, matcher }) => {
    const groups = settings?.hooks?.[event];
    return (
      Array.isArray(groups) &&
      groups.some((g: any) => (!matcher || matcherCovers(g?.matcher, matcher)) && Array.isArray(g?.hooks) && g.hooks.some(isOurs))
    );
  });
}

export function readSettings(
  path: string,
): { ok: true; settings: any; existed: boolean; text: string } | { ok: false; error: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return { ok: true, settings: {}, existed: false, text: "" };
    return { ok: false, error: `${path}: ${e?.message || "unreadable"}` };
  }
  try {
    const settings = JSON.parse(text);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error();
    return { ok: true, settings, existed: true, text };
  } catch {
    return { ok: false, error: `${path} is not valid JSON; left untouched` };
  }
}

function keepBackup(backup: string, text: string): void {
  try {
    JSON.parse(readFileSync(backup, "utf8"));
    return;
  } catch {}
  const tmp = `${backup}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, backup);
}

export function setAlertHooks(path: string, on: boolean): { ok: boolean; error?: string } {
  const read = readSettings(path);
  if (!read.ok) return { ok: false, error: read.error };
  const next = on ? withAlertHooks(read.settings) : withoutAlertHooks(read.settings);
  if (next === read.settings) return { ok: true };
  try {
    const mode = read.existed ? statSync(path).mode & 0o777 : 0o600;
    if (read.existed) keepBackup(`${path}.claude-usage-backup`, read.text);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.claude-usage-tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode });
    chmodSync(tmp, mode);
    if (read.existed && readFileSync(path, "utf8") !== read.text) {
      rmSync(tmp, { force: true });
      return { ok: false, error: `${basename(path)} changed while it was being updated; try again` };
    }
    renameSync(tmp, path);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: `${basename(path)}: ${e?.message || "write failed"}` };
  }
}

export function isConnected(settingsFile: string): boolean {
  const read = readSettings(settingsFile);
  return read.ok && hasAlertHooks(read.settings);
}

export const connectedFolders = (dirs: string[]) => dirs.filter((dir) => isConnected(join(dir, "settings.json")));

export function savedFolders(globals: unknown): string[] {
  const list = (globals as { ccFolders?: unknown } | null)?.ccFolders;
  return Array.isArray(list) ? list.filter((dir): dir is string => typeof dir === "string" && dir.trim() !== "") : [];
}

export type ListenState = "off" | "starting" | "on" | "busy";

export function alertStatusText(o: { listen: ListenState; profiles: number; connected: number; error?: string }): string {
  const state =
    o.listen === "busy"
      ? `Port ${ALERT_PORT} is in use by another program`
      : !o.profiles
        ? "No Claude Code profile found"
        : !o.connected
          ? "Not connected"
          : o.listen === "starting"
            ? "Connecting\u2026"
            : o.connected === o.profiles
              ? "Connected"
              : `Connected in ${o.connected} of ${o.profiles} profiles`;
  return [o.error, state].filter(Boolean).join(" \u00b7 ");
}

const KIND_LOOK: Record<AlertKind, { word: string; color: string; deep: string; ink: string }> = {
  permission: { word: "PERMISSION", color: "#facc15", deep: "#3a2f05", ink: "#1f1900" },
  question: { word: "QUESTION", color: "#f97316", deep: "#3b1a06", ink: "#220d02" },
  done: { word: "DONE", color: "#22c55e", deep: "#0b2e18", ink: "#06180c" },
};

export type Entrance = "slide" | "strobe" | "sweep" | "marquee";
export const ENTRANCES: Entrance[] = ["slide", "strobe", "sweep", "marquee"];
export const entranceOf = (v?: string): Entrance => (ENTRANCES.includes(v as Entrance) ? (v as Entrance) : "slide");

export const ENTRANCE_FRAMES = 20;
export const FRAME_MS = 125;
export const BADGE_PULSE = [1.45, 1.2, 1.5, 1.15, 1];

const DARK = "#0f1216";
const FONT = 'font-family="Arial, Helvetica, sans-serif"';
const SLIDE = [1, 0.65, 0.3, 0.04, -0.035, 0.013, 0];

type Surface = "infobar" | "key";
type Look = { kind: AlertKind; name: string; count: number; inverted: boolean; dx: number; badgeScale: number; scale: number; iconScale: number; wrap: boolean };

const BOX: Record<Surface, { w: number; h: number; border: number; radius: number; dotGap: number; dotR: number }> = {
  infobar: { w: 232, h: 50, border: 2, radius: 5, dotGap: 9, dotR: 2 },
  key: { w: 144, h: 144, border: 4, radius: 18, dotGap: 12, dotR: 3 },
};

function fitText(text: string, avail: number, max: number, min: number, spacing = 0): { text: string; size: number } {
  const width = (t: string, size: number) => textWidthEm(t) * size * 1.08 + spacing * t.length;
  let size = max;
  while (size > min && width(text, size) > avail) size -= 1;
  if (width(text, size) <= avail) return { text, size };
  let shown = text;
  while (shown.length > 1 && width(shown + "…", size) > avail) shown = shown.slice(0, -1);
  return { text: shown + "…", size };
}

export function wrapText(text: string, avail: number, size: number, maxLines: number, spacing = 0): string[] {
  const width = (t: string) => textWidthEm(t) * size * 1.08 + spacing * t.length;
  const lines: string[] = [];
  let cur = "";
  for (const raw of text.trim().split(/\s+/)) {
    if (lines.length > maxLines) break;
    let word = raw;
    if (cur && width(`${cur} ${word}`) <= avail) {
      cur = `${cur} ${word}`;
      continue;
    }
    if (cur) lines.push(cur);
    while (word.length > 1 && lines.length <= maxLines && width(word) > avail) {
      let used = 0;
      let cut = 0;
      for (const ch of word) {
        const w = width(ch);
        if (cut > 0 && used + w > avail) break;
        used += w;
        cut += ch.length;
      }
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    cur = word;
  }
  if (cur) lines.push(cur);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1];
  while (last.length > 1 && width(last + "…") > avail) last = last.slice(0, -1);
  kept[maxLines - 1] = last.trimEnd() + "…";
  return kept;
}

function textBlock(o: {
  word: string;
  name: string;
  scale: number;
  wrap: boolean;
  avail: number;
  top: number;
  bottom: number;
  wordBase: number;
  nameBase: number;
  align: "center" | "top";
}) {
  const word = fitText(o.word, o.avail, Math.round(o.wordBase * o.scale), 8, 1.5);
  const nameSize = Math.round(o.nameBase * o.scale);
  const lineH = Math.round(nameSize * 1.1);
  const gap = 1;
  const room = Math.max(1, Math.floor((o.bottom - o.top - word.size - gap) / lineH));
  const lines = wrapText(o.name, o.avail, nameSize, o.wrap ? room : 1);
  const height = word.size + gap + lines.length * lineH;
  const start = o.align === "top" ? o.top : o.top + Math.max(0, (o.bottom - o.top - height) / 2);
  return {
    word,
    nameSize,
    wordY: Math.round(start + word.size * 0.82),
    lines: lines.map((text, i) => ({ text, y: Math.round(start + word.size + gap + i * lineH + nameSize * 0.85) })),
  };
}

function glyph(kind: AlertKind, cx: number, cy: number, r: number, fill: string, ink: string): string {
  if (kind === "permission") {
    const top = cy - r * 0.98;
    const base = cy + r * 0.82;
    const half = r * 1.08;
    return (
      `<g data-glyph="triangle"><path d="M ${cx} ${top.toFixed(1)} L ${(cx + half).toFixed(1)} ${base.toFixed(1)} L ${(cx - half).toFixed(1)} ${base.toFixed(1)} Z" ` +
      `fill="${fill}" stroke="${fill}" stroke-width="${(r * 0.28).toFixed(1)}" stroke-linejoin="round"/>` +
      `<rect x="${(cx - r * 0.1).toFixed(1)}" y="${(cy - r * 0.38).toFixed(1)}" width="${(r * 0.2).toFixed(1)}" height="${(r * 0.66).toFixed(1)}" rx="${(r * 0.1).toFixed(1)}" fill="${ink}"/>` +
      `<circle cx="${cx}" cy="${(cy + r * 0.5).toFixed(1)}" r="${(r * 0.12).toFixed(1)}" fill="${ink}"/></g>`
    );
  }
  const disc = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`;
  if (kind === "done") {
    const s = r / 17;
    return (
      disc +
      `<path d="M ${cx - 8 * s} ${cy + 1 * s} L ${cx - 2 * s} ${cy + 7 * s} L ${cx + 9 * s} ${cy - 6 * s}" fill="none" stroke="${ink}" stroke-width="${4 * s}" stroke-linecap="round" stroke-linejoin="round"/>`
    );
  }
  return disc + `<text x="${cx}" y="${cy + r * 0.42}" text-anchor="middle" ${FONT} font-size="${Math.round(r * 1.35)}" font-weight="800" fill="${ink}">?</text>`;
}

function badge(count: number, cx: number, cy: number, r: number, scale: number, fill: string, ink: string): string {
  if (count <= 0) return "";
  const size = Math.round(r * (count > 9 ? 1 : 1.2));
  return (
    `<g transform="translate(${cx} ${cy}) scale(${scale})"><circle r="${r}" fill="${fill}"/>` +
    `<text y="${(size * 0.36).toFixed(1)}" text-anchor="middle" ${FONT} font-size="${size}" font-weight="800" fill="${ink}">${Math.min(count, 99)}</text></g>`
  );
}

function colors(o: Look) {
  const look = KIND_LOOK[o.kind];
  return {
    word: o.inverted ? look.ink : look.color,
    text: o.inverted ? look.ink : "#e5e7eb",
    fill: o.inverted ? look.ink : look.color,
    ink: o.inverted ? look.color : look.ink,
  };
}

function textMarkup(block: ReturnType<typeof textBlock>, x: number, anchor: string, c: ReturnType<typeof colors>): string {
  return (
    `<text x="${x}" y="${block.wordY}"${anchor} ${FONT} font-size="${block.word.size}" font-weight="800" letter-spacing="1.5" fill="${c.word}">${esc(block.word.text)}</text>` +
    block.lines
      .map((l) => `<text x="${x}" y="${l.y}"${anchor} ${FONT} font-size="${block.nameSize}" font-weight="700" fill="${c.text}">${esc(l.text)}</text>`)
      .join("")
  );
}

function infobarContent(o: Look): string {
  const c = colors(o);
  const right = o.count > 0 ? 196 : 224;
  const block = textBlock({
    word: KIND_LOOK[o.kind].word,
    name: o.name,
    scale: o.scale,
    wrap: o.wrap,
    avail: right - 50,
    top: 3,
    bottom: 48,
    wordBase: 14,
    nameBase: 12,
    align: "center",
  });
  return (
    `<g transform="translate(${o.dx} 0)">` +
    glyph(o.kind, 25, 25, 17, c.fill, c.ink) +
    textMarkup(block, 50, "", c) +
    badge(o.count, 213, 25, 13, o.badgeScale, c.fill, c.ink) +
    `</g>`
  );
}

function keyContent(o: Look): string {
  const c = colors(o);
  const r = Math.round(22 * o.iconScale);
  const cy = 16 + r;
  const block = textBlock({
    word: KIND_LOOK[o.kind].word,
    name: o.name,
    scale: o.scale,
    wrap: o.wrap,
    avail: 130,
    top: cy + r + 4,
    bottom: 140,
    wordBase: 18,
    nameBase: 14,
    align: "top",
  });
  return (
    `<g transform="translate(${o.dx} 0)">` +
    glyph(o.kind, 72, cy, r, c.fill, c.ink) +
    textMarkup(block, 72, ' text-anchor="middle"', c) +
    badge(o.count, 120, 24, 17, o.badgeScale, c.fill, c.ink) +
    `</g>`
  );
}

function marqueeDots(surface: Surface, color: string, phase: number): string {
  const { w, h, dotGap, dotR } = BOX[surface];
  const inset = dotR + 1;
  const pts: [number, number][] = [];
  for (let x = inset; x <= w - inset; x += dotGap) pts.push([x, inset], [x, h - inset]);
  for (let y = inset + dotGap; y <= h - inset - dotGap; y += dotGap) pts.push([inset, y], [w - inset, y]);
  return pts
    .map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${dotR}" fill="${color}" opacity="${(i + phase) % 2 ? 1 : 0.18}"/>`)
    .join("");
}

export function alertFrame(o: {
  surface: Surface;
  entrance: Entrance;
  frame: number | null;
  kind: AlertKind;
  name: string;
  count: number;
  badgeScale?: number;
  textScale?: number;
  iconScale?: number;
  wrap?: boolean;
}): string {
  const { w, h, border, radius } = BOX[o.surface];
  const look = KIND_LOOK[o.kind];
  const content = o.surface === "infobar" ? infobarContent : keyContent;
  const base: Look = {
    kind: o.kind,
    name: o.name,
    count: o.count,
    inverted: false,
    dx: 0,
    badgeScale: o.badgeScale ?? 1,
    scale: o.textScale ?? 1,
    iconScale: o.iconScale ?? 1,
    wrap: o.wrap ?? true,
  };
  const rect = (fill: string, extra = "") => `<rect width="${w}" height="${h}" fill="${fill}"${extra}/>`;
  const edge = `<rect x="${border / 2}" y="${border / 2}" width="${w - border}" height="${h - border}" rx="${radius}" fill="none" stroke="${look.color}" stroke-width="${border}"/>`;
  const svg = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${inner}</svg>`;
  const still = () => svg(rect(DARK) + edge + content(base));
  const f = o.frame;
  if (f == null) return still();

  if (o.entrance === "strobe") {
    return f < 14 && Math.floor(f / 2) % 2 === 0 ? svg(rect(look.color) + content({ ...base, inverted: true })) : still();
  }
  if (o.entrance === "sweep") {
    const band = w * 0.4;
    const x = -band + (f % 10) * ((w + band) / 9);
    const grad =
      `<defs><linearGradient id="sweep" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0" stop-color="${look.color}" stop-opacity="0"/>` +
      `<stop offset="0.5" stop-color="${look.color}" stop-opacity="0.95"/>` +
      `<stop offset="1" stop-color="${look.color}" stop-opacity="0"/></linearGradient></defs>`;
    return svg(grad + rect(look.deep) + `<rect x="${x.toFixed(1)}" y="0" width="${band}" height="${h}" fill="url(#sweep)"/>` + edge + content(base));
  }
  if (o.entrance === "marquee") {
    return svg(rect(f % 4 < 2 ? look.deep : DARK) + marqueeDots(o.surface, look.color, f) + content(base));
  }
  if (f < SLIDE.length) return svg(rect(DARK) + content({ ...base, dx: Math.round(SLIDE[f] * w) }));
  const t = (f - SLIDE.length) / (ENTRANCE_FRAMES - SLIDE.length);
  const glow = Math.abs(Math.sin(t * Math.PI * 3));
  return svg(rect(look.deep) + rect(look.color, ` opacity="${(glow * 0.85).toFixed(2)}"`) + edge + content({ ...base, inverted: glow > 0.55 }));
}

export function alertIdleFrame(connected: boolean, image?: string): string {
  if (!connected) return svgBadge({ label: "Not connected", labelCol: "#f59e0b", image });
  const ok =
    `<g data-ok="1"><circle cx="106" cy="104" r="21" fill="#22c55e" stroke="#0f1216" stroke-width="4"/>` +
    `<path d="M 96 104 L 103 111 L 117 97" fill="none" stroke="#0f1216" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></g>`;
  return svgBadge({ image }).replace("</svg>", ok + "</svg>");
}
