// plugin.ts — Stream Deck wiring around usage-core.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import streamDeck, {
  action,
  SingletonAction,
  type WillAppearEvent,
  type WillDisappearEvent,
  type KeyDownEvent,
  type DidReceiveSettingsEvent,
} from "@elgato/streamdeck";

import {
  DEFAULT_UA,
  defaultConfigDir,
  discoverProfiles,
  resolveProfile,
  type Profile,
  type LogStats,
  type FetchResult,
  fetchUsage,
  pickMetric,
  untilText,
  color,
  svgKey,
  toDataUri,
  num,
  getLogStats,
  fmtTokens,
  fmtCost,
  svgStat,
  type Face,
  carouselAuto,
  faceCount,
  faceOrder,
  faceSec,
  startFace,
  svgBig,
  svgBadge,
  svgSpark,
  svgDial,
  type InfobarSettings,
  infobarShow,
  summaryFaces,
  alertJump,
  jumpHoldSec,
  svgInfobar,
  svgInfobarSummary,
  burnRate,
  burnNote,
  readHistory,
  lastDays,
  writeStatsExport,
  dataDir,
} from "./usage-core";
import {
  ALERT_PATH,
  ALERT_PORT,
  BADGE_PULSE,
  DONE_MS,
  EMPTY_ALERTS,
  ENTRANCE_FRAMES,
  FRAME_MS,
  alertFrame,
  alertIdleFrame,
  alertStatusText,
  alertView,
  applyHookEvent,
  connectedFolders,
  dismissById,
  entranceOf,
  isConnected,
  kindsForSurface,
  newAlerts,
  paintStep,
  pruneAlerts,
  savedFolders,
  sessionName,
  setAlertHooks,
  SOUND_SETTING,
  soundChoice,
  synthSound,
  textScaleOf,
  iconScaleOf,
  wrapOf,
  type Alert,
  type AlertKind,
  type AlertSettings,
  type AlertState,
  type HookEvent,
  type ListenState,
  type SoundName,
  type SurfaceRole,
} from "./claude-alerts";

type Settings = {
  metric?: string;
  profile?: string; // config dir of the Claude account this key reads; empty = default
  profilePath?: string; // a config dir discovery wouldn't find on its own
  warn?: number;
  crit?: number;
  userAgent?: string;
  title?: string; // optional custom key title; overrides the metric's default label
  subtitle?: string; // stat tiles: overrides the scope line ("today" / "7 days" / "session")
  carouselSec?: number; // seconds between automatic face switches (default 10)
  carouselAuto?: boolean; // false disables auto-rotate; key press still switches
  carouselStart?: string; // face shown on load: "session" (default) or "weekly"
  faceOrder?: string; // carousel faces to show, in order (comma-separated ids)
  badgeSec?: number; // seconds the badge face stays up; overrides the interval
  badgeLabel?: string; // optional caption under the badge; empty = mark alone
  badgeImage?: string; // path to a user-supplied image shown instead of the gauge
  labelSession?: string; // carousel face label override (default "5 HOURS")
  labelWeekly?: string; // carousel face label override (default "WEEKLY")
  labelModel?: string; // carousel face label override (default: the model's name)
  colorModel?: string; // carousel face base color override (default indigo)
  colorSession?: string; // carousel face base color override (default fuchsia)
  colorWeekly?: string; // carousel face base color override (default sky)
  alertFlash?: boolean; // false disables the key flash on crossing the Red threshold
  bg?: string; // background color for this key's faces (and the Deck+ strip)
  accentColor?: string; // identity accent (ticks, bars, icons) override
  textColor?: string; // big value / number color override
  labelColor?: string; // label and sub-line color override
} & InfobarSettings &
  AlertSettings;

/** A user color when it's a valid hex, else undefined (= built-in default). */
function hexOf(v?: string): string | undefined {
  const t = (v || "").trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(t) ? t : undefined;
}
const bgOf = (s: Settings) => hexOf(s.bg);
/** The four appearance overrides for the plain (non-carousel) faces. */
function themeOf(s: Settings): { bg?: string; fg?: string; muted?: string } {
  return { bg: hexOf(s.bg), fg: hexOf(s.textColor), muted: hexOf(s.labelColor) };
}

const ACCENT = "#d97757"; // Claude coral, used on stat tiles
const LOG_METRICS = new Set([
  "tokens_today",
  "cost_today",
  "tokens_week",
  "cost_week",
  "tokens_session",
  "cost_session",
]);

// Every visible key instance, so the refresh loop can repaint all of them.
const visible = new Set<any>();

// Carousel faces, in rotation order: window label + the metric it reads,
// plus each face's visual identity (signature accent + icon). The accent is
// deliberately distinct from the semantic green/amber/red of the % and bar.
// "Monochrome until the alarm": while below the warn threshold the whole face
// lives in its color family (accent 400 for header/dot, 300 for % and bar,
// 200 for the countdown); past warn/crit the % and bar switch to the semantic
// amber/red, which pops against the cool family tones.
// Blend a #rrggbb toward white by t (0..1) — derives the lighter family
// shades (% / countdown) from a user-picked base color.
function tint(hex: string, t: number): string {
  const h = hex.replace("#", "");
  const ch = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  return "#" + ch.map((v) => Math.round(v + (255 - v) * t).toString(16).padStart(2, "0")).join("");
}

/** This key's custom label for a face, if any. */
function faceLabelOf(f: Face, s: Settings): string | undefined {
  if (f.id === "session") return s.labelSession;
  if (f.id === "weekly") return s.labelWeekly;
  if (f.id === "model_weekly") return s.labelModel;
  return undefined;
}

/** This key's custom base color for a face, if any. */
function faceColorOf(f: Face, s: Settings): string | undefined {
  if (f.id === "session") return s.colorSession;
  if (f.id === "weekly") return s.colorWeekly;
  if (f.id === "model_weekly") return s.colorModel;
  return undefined;
}

// The face's palette: the preset family, or one derived from the per-key
// custom base color (tint ratios matched to the preset 400→300→200 steps).
function facePalette(f: Face, s: Settings): { accent: string; pctCol: string; noteCol: string } {
  const custom = (faceColorOf(f, s) || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(custom)) {
    return { accent: custom, pctCol: tint(custom, 0.38), noteCol: tint(custom, 0.65) };
  }
  return { accent: f.accent, pctCol: f.pctCol, noteCol: f.noteCol };
}

// Per-key carousel state (current face + auto-rotate timer), keyed by action id.
const carousel = new Map<
  string,
  { face: number; start?: string; timer?: ReturnType<typeof setTimeout> }
>();

// A user-supplied badge image, inlined as a data URI so it can go straight into
// the SVG. Cached by path + mtime + size: the carousel repaints on every
// rotation and on every refresh tick, and re-reading the file each time would
// be pure waste — but editing the picture in place still takes effect.
// The whole image is base64'd into the SVG and pushed over the websocket on
// every repaint, so the cap is sized to the key (144px) rather than to what a
// disk can hold. 256 KB is a generous PNG at that size.
const MAX_BADGE_BYTES = 256 * 1024;
// ponytail: clear-all when full, since a deck rarely has more than a few badge
// keys. Swap for real LRU eviction if that stops being true.
const MAX_BADGE_CACHE = 8;
const badgeCache = new Map<string, { key: string; uri: string }>();
const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

function badgeImage(path?: string): string | undefined {
  const file = (path || "").trim();
  if (!file) return undefined;
  const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
  const mime = MIME[ext];
  if (!mime) return undefined; // an unreadable pick falls back to the built-in mark
  try {
    const st = statSync(file);
    if (st.size > MAX_BADGE_BYTES) return undefined;
    const key = `${st.mtimeMs}:${st.size}`;
    const hit = badgeCache.get(file);
    if (hit?.key === key) return hit.uri;
    const uri = `data:${mime};base64,${readFileSync(file).toString("base64")}`;
    if (badgeCache.size >= MAX_BADGE_CACHE) badgeCache.clear();
    badgeCache.set(file, { key, uri });
    return uri;
  } catch {
    return undefined; // missing file, no permission — draw the gauge instead
  }
}

// (Re)arm the auto-rotate timer to match the key's settings; tears everything
// down when the key is no longer a carousel.
function syncCarousel(act: any, s: Settings): void {
  // The Neo infobar has no metric picker: it is always a carousel.
  const isCarousel = act.isNeoInfobar?.() || (s.metric || "session") === "carousel";
  const st = carousel.get(act.id);
  if (st?.timer) clearTimeout(st.timer);
  if (!isCarousel) {
    carousel.delete(act.id);
    return;
  }
  const cur = st ?? { face: startFace(s), start: s.carouselStart };
  // Changing the starting face in the inspector jumps the key there right away,
  // so the setting can be previewed without waiting for a rotation or a press.
  if (cur.start !== s.carouselStart) {
    cur.start = s.carouselStart;
    cur.face = startFace(s);
  }
  // Turning a face off while it is on screen would otherwise leave the key
  // parked on a face that no longer exists.
  if (cur.face >= faceCount(s)) cur.face = startFace(s);
  cur.timer = undefined;
  if (carouselAuto(s)) {
    // Faces hold for different lengths (the badge is a quick signature, the
    // numbers stay up longer), so each step schedules the next one itself
    // instead of running on one fixed interval.
    const step = () => {
      cur.face = (cur.face + 1) % faceCount(s);
      draw(act, s).catch(() => {});
      cur.timer = setTimeout(step, faceSec(s, cur.face) * 1000);
    };
    cur.timer = setTimeout(step, faceSec(s, cur.face) * 1000);
  }
  carousel.set(act.id, cur);
}

/** Which Claude account this key reads. Settings are per action instance, so
 *  one key can show work and the next personal. */
function profileFor(s: Settings): Profile | null {
  const extra = (s.profilePath || "").trim();
  return resolveProfile(s.profile, extra ? [extra] : []);
}

const ALERT_ACTION = "com.saeedkolivand.claude-usage.alert";
const MAX_HOOK_BODY = 16 * 1024 * 1024;
const RAISING_EVENTS = new Set(["PermissionRequest", "PreToolUse", "Elicitation", "Stop"]);
const PREVIEW_NAME = "Fix the flaky login test in CI";
const PREVIEW_MS = ENTRANCE_FRAMES * FRAME_MS + 2500;
const KINDS: AlertKind[] = ["permission", "question", "done"];

let alerts: AlertState = EMPTY_ALERTS;
let listener: Server | null = null;
let listenState: ListenState = "off";
let hookError = "";
let globals: Record<string, unknown> | null = null;
const latest = new Map<string, Settings>();
const sessionNames = new Map<string, { name: string; titled: boolean }>();
const painted = new Map<string, { shownId?: string; count: number; timer?: ReturnType<typeof setTimeout> }>();
const previews = new Map<string, { alert: Alert; timer: ReturnType<typeof setTimeout> }>();
const soundFiles = new Map<SoundName, string>();

const customFolders = () => {
  const onScreen = [...latest.values()].map((s) => (s.profilePath || "").trim()).filter(Boolean);
  return [...new Set([...onScreen, ...savedFolders(globals)])];
};
const profileDirs = () => discoverProfiles(customFolders()).map((p) => p.configDir);
const publishStatus = () => streamDeck.ui.sendToPropertyInspector({ event: "ccStatus", text: alertStatus() });

function showSurface(act: any): void {
  forgetVisible(act.id);
  visible.add(act);
}

function forgetVisible(id: string): void {
  for (const known of visible) if (known.id === id) visible.delete(known);
}
const settingsFiles = () => profileDirs().map((dir) => join(dir, "settings.json"));
const connectedFiles = () => settingsFiles().filter(isConnected);

function saveConnectedFolders(): void {
  const ccFolders = connectedFolders(customFolders());
  streamDeck.settings
    .getGlobalSettings()
    .then((current) => {
      const next = { ...current, ccFolders };
      globals = next;
      return streamDeck.settings.setGlobalSettings(next);
    })
    .catch(() => {});
}

function syncListener(): void {
  const want = connectedFiles().length > 0;
  if (want && !listener) startListener();
  if (want) return;
  listener?.close();
  listener = null;
  if (listenState === "off" && alerts === EMPTY_ALERTS) return;
  listenState = "off";
  alerts = EMPTY_ALERTS;
  repaintAlerts(true);
}

function startListener(): void {
  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== ALERT_PATH) {
      res.writeHead(404).end();
      return;
    }
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      req.resume();
      res.writeHead(415).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_HOOK_BODY) chunks.push(chunk);
    });
    req.on("error", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      if (size > MAX_HOOK_BODY || listener !== server) return;
      try {
        onHookEvent(JSON.parse(Buffer.concat(chunks).toString("utf8")), String(req.headers["x-claude-entrypoint"] ?? ""));
      } catch {}
    });
  });
  server.on("error", () => {
    if (listener !== server) return;
    listener = null;
    listenState = "busy";
    repaintAlerts(true);
    publishStatus();
  });
  listenState = "starting";
  server.listen(ALERT_PORT, "127.0.0.1", () => {
    if (listener !== server) return;
    listenState = "on";
    repaintAlerts(true);
    publishStatus();
  });
  listener = server;
}

function onHookEvent(ev: HookEvent, entrypoint: string): void {
  const session = ev?.session_id;
  if (typeof session !== "string" || entrypoint.startsWith("sdk-")) return;
  let known = sessionNames.get(session);
  if (RAISING_EVENTS.has(String(ev.hook_event_name)) && !known?.titled) {
    known = sessionName(ev.transcript_path, ev.cwd, profileDirs().map((dir) => join(dir, "projects")), session);
    sessionNames.set(session, known);
  }
  if (ev.hook_event_name === "SessionEnd") sessionNames.delete(session);
  const before = alerts;
  alerts = applyHookEvent(alerts, ev, { now: Date.now(), name: known?.name ?? "Claude Code", entrypoint });
  for (const fresh of newAlerts(before, alerts)) playKindSound(fresh.kind);
  if (ev.hook_event_name === "Stop") setTimeout(() => repaintAlerts(), DONE_MS + 50);
  repaintAlerts();
}

function builtInSound(name: SoundName): string {
  const known = soundFiles.get(name);
  if (known) return known;
  try {
    const dir = join(dataDir(), "sounds");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.wav`);
    writeFileSync(file, synthSound(name));
    soundFiles.set(name, file);
    return file;
  } catch {
    return "";
  }
}

function playKindSound(kind: AlertKind, picked?: unknown): void {
  if (picked == null && globals === null) return;
  const saved = globals ?? {};
  const choice = soundChoice(picked == null ? saved : { [SOUND_SETTING[kind].choice]: picked }, kind);
  const file =
    choice === "custom"
      ? String(saved[SOUND_SETTING[kind].file] ?? "").trim()
      : choice === "none"
        ? ""
        : builtInSound(choice);
  if (!file) return;
  try {
    const child =
      process.platform === "win32"
        ? spawn(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", "(New-Object Media.SoundPlayer $env:CLAUDE_USAGE_SOUND).PlaySync()"],
            { env: { ...process.env, CLAUDE_USAGE_SOUND: file }, windowsHide: true, stdio: "ignore" },
          )
        : spawn("afplay", [file], { stdio: "ignore" });
    child.on("error", () => {});
  } catch {}
}

function surfaceOf(act: any): { surface: "infobar" | "key"; role: SurfaceRole } | null {
  if (act.isNeoInfobar?.()) return { surface: "infobar", role: "infobar" };
  if (act.manifestId === ALERT_ACTION) return { surface: "key", role: "alert" };
  if (typeof act.setFeedback === "function") return null;
  return { surface: "key", role: "meter" };
}

function viewFor(act: any, s: Settings) {
  const surf = surfaceOf(act);
  const preview = previews.get(act.id);
  if (!surf) return { surf, view: { alert: null, count: 0 } };
  if (preview) return { surf, view: { alert: preview.alert, count: 2 } };
  return { surf, view: alertView(alerts, kindsForSurface(surf.role, s), Date.now()) };
}

function repaintAlerts(all = false): void {
  for (const act of visible) {
    const s = latest.get(act.id);
    if (!s) continue;
    const { view } = viewFor(act, s);
    const step = paintStep(painted.get(act.id), view);
    const idleKey = act.manifestId === ALERT_ACTION;
    if (!all && (step === "still" || (step === "none" && !painted.has(act.id) && !idleKey))) continue;
    draw(act, s).catch(() => {});
  }
}

function pushFrame(act: any, surface: "infobar" | "key", svg: string): void {
  const uri = toDataUri(svg);
  const sent = surface === "infobar" ? act.setFeedback({ canvas: uri }) : act.setImage(uri);
  sent?.catch?.(() => {});
}

function paintAlert(act: any, s: Settings): boolean {
  const { surf, view } = viewFor(act, s);
  const prev = painted.get(act.id);
  const step = paintStep(prev, view);
  if (!surf || !view.alert || step === "none") {
    if (prev?.timer) clearTimeout(prev.timer);
    painted.delete(act.id);
    return false;
  }
  if (prev?.timer && step !== "entrance") return true;
  if (prev?.timer) clearTimeout(prev.timer);
  const alert = view.alert;
  const frame = (f: number | null, badgeScale?: number) =>
    alertFrame({
      surface: surf.surface,
      entrance: entranceOf(s.ccEntrance),
      frame: f,
      kind: alert.kind,
      name: alert.name,
      count: view.count,
      badgeScale,
      textScale: textScaleOf(s.ccTextSize),
      iconScale: iconScaleOf(s.ccIconSize),
      wrap: wrapOf(s.ccWrap),
    });
  const state: { shownId: string; count: number; timer?: ReturnType<typeof setTimeout> } = { shownId: alert.id, count: view.count };
  painted.set(act.id, state);
  const frames =
    step === "entrance"
      ? Array.from({ length: ENTRANCE_FRAMES }, (_, f) => frame(f))
      : step === "pulse"
        ? BADGE_PULSE.map((scale) => frame(null, scale))
        : [];
  if (!frames.length) {
    pushFrame(act, surf.surface, frame(null));
    return true;
  }
  const play = (i: number) => {
    if (i >= frames.length) {
      state.timer = undefined;
      if (painted.get(act.id) === state) draw(act, latest.get(act.id) ?? s).catch(() => {});
      return;
    }
    pushFrame(act, surf.surface, frames[i]);
    state.timer = setTimeout(() => play(i + 1), FRAME_MS);
  };
  play(0);
  return true;
}

function endPreview(id: string): void {
  const preview = previews.get(id);
  if (preview) clearTimeout(preview.timer);
  previews.delete(id);
}

function startPreview(act: any, kind: AlertKind, sound?: unknown): void {
  endPreview(act.id);
  const timer = setTimeout(() => {
    previews.delete(act.id);
    const s = latest.get(act.id);
    if (s) draw(act, s).catch(() => {});
  }, PREVIEW_MS);
  previews.set(act.id, { alert: { id: `preview:${kind}:${Date.now()}`, session: "preview", kind, name: PREVIEW_NAME, at: Date.now() }, timer });
  playKindSound(kind, sound);
  const s = latest.get(act.id);
  if (s) draw(act, s).catch(() => {});
}

function sendPreviewFrames(act: any, s: Settings): void {
  const surf = surfaceOf(act);
  if (!surf) return;
  const frames = Object.fromEntries(
    KINDS.map((kind) => [
      kind,
      toDataUri(
        alertFrame({
          surface: surf.surface,
          entrance: "slide",
          frame: null,
          kind,
          name: PREVIEW_NAME,
          count: 2,
          textScale: textScaleOf(s.ccTextSize),
          iconScale: iconScaleOf(s.ccIconSize),
          wrap: wrapOf(s.ccWrap),
        }),
      ),
    ]),
  );
  streamDeck.ui.sendToPropertyInspector({ event: "ccPreviewFrames", context: act.id, surface: surf.surface, frames });
}

function forgetAlertSurface(id: string): void {
  latest.delete(id);
  endPreview(id);
  const state = painted.get(id);
  if (state?.timer) clearTimeout(state.timer);
  painted.delete(id);
}

function dismissOnPress(act: any, s: Settings): boolean {
  const surf = surfaceOf(act);
  if (!surf) return false;
  if (previews.has(act.id)) {
    endPreview(act.id);
    draw(act, s).catch(() => {});
    return true;
  }
  const shown = painted.get(act.id)?.shownId;
  if (!shown) return false;
  alerts = dismissById(alerts, shown);
  repaintAlerts();
  return true;
}

function alertStatus(): string {
  const files = settingsFiles();
  return alertStatusText({ listen: listenState, profiles: files.length, connected: files.filter(isConnected).length, error: hookError });
}

function answerAlertPanel(ev: any): void {
  const asked = ev?.payload?.event;
  const act = ev?.action;
  if (asked === "ccPreview") {
    if (KINDS.includes(ev.payload.kind)) startPreview(act, ev.payload.kind, ev.payload.sound);
    return;
  }
  if (asked === "ccPreviewFrames") {
    const s = latest.get(act?.id);
    if (s) sendPreviewFrames(act, s);
    return;
  }
  if (asked !== "ccStatus" && asked !== "ccConnect" && asked !== "ccDisconnect") return;
  const errors: string[] = [];
  if (asked !== "ccStatus") {
    for (const file of settingsFiles()) {
      const done = setAlertHooks(file, asked === "ccConnect");
      if (!done.ok && done.error) errors.push(done.error);
    }
    hookError = errors.join(" · ");
    saveConnectedFolders();
    syncListener();
    repaintAlerts(true);
  }
  publishStatus();
}

async function draw(act: any, s: Settings): Promise<void> {
  if (paintAlert(act, latest.get(act.id) ?? s)) return;
  if (act.manifestId === ALERT_ACTION) {
    await act.setImage(toDataUri(alertIdleFrame(listenState === "on", badgeImage(s.badgeImage))));
    return;
  }
  await drawUsage(act, s);
  if (painted.has(act.id)) paintAlert(act, latest.get(act.id) ?? s);
}

async function drawUsage(act: any, s: Settings): Promise<void> {
  // The Neo infobar has setFeedback too, so it has to be told apart first.
  if (act.isNeoInfobar?.()) return drawInfobar(act, s);
  // Encoders (Stream Deck + dials) render to the touch strip, not a key face.
  if (typeof act.setFeedback === "function") return drawDial(act, s);
  const metric = s.metric || "session";
  if (metric === "carousel") return drawCarousel(act, s);
  if (metric === "burn") return drawBurn(act, s);
  if (metric.startsWith("hist_")) return drawHist(act, s, metric);
  if (LOG_METRICS.has(metric)) return drawStat(act, s, metric);
  return drawGauge(act, s, metric);
}

// Per-key above-Red latch: flash once on the way up, re-arm when the window
// resets. Keyed by action id + metric so a carousel face can't flap it.
const alerted = new Map<string, boolean>();

function maybeAlert(act: any, s: Settings, metricKey: string, pct: number | null, crit: number): void {
  if (String(s.alertFlash) === "false") return;
  const k = act.id + ":" + metricKey;
  const above = pct != null && pct >= crit;
  if (above && !alerted.get(k)) act.showAlert?.()?.catch?.(() => {});
  alerted.set(k, above);
}

async function drawBurn(act: any, s: Settings): Promise<void> {
  const ua = (s.userAgent && s.userAgent.trim()) || DEFAULT_UA;
  const p = profileFor(s);
  const { data, stale } = await fetchUsage(ua, false, p ?? undefined);
  const key = p?.configDir ?? defaultConfigDir();
  const pct = data ? pickMetric(data, "session").pct : null;
  const rate = burnRate(key);
  // The %/h slope needs the API's integer utilization to tick, which takes
  // minutes; until then show live token velocity from the logs so an active
  // session never reads as idle.
  const stats = await getLogStats(false, key);
  const tpm = stats.ok ? stats.burnTokensPerMin : 0;
  const title = (s.title || "").trim();
  const value = rate != null ? `${rate}%/h` : tpm > 0 ? `${fmtTokens(tpm)}/m` : "idle";
  const sub =
    (s.subtitle || "").trim() ||
    (rate != null ? burnNote(pct, rate) || "5h window" : tpm > 0 ? "tokens/min" : "5h window");
  await act.setImage(
    toDataUri(svgStat({ label: title || "Burn", value, sub, accent: hexOf(s.accentColor) || ACCENT, stale: !!stale, ...themeOf(s) })),
  );
}

async function drawHist(act: any, s: Settings, metric: string): Promise<void> {
  const p = profileFor(s);
  const dir = p?.configDir ?? defaultConfigDir();
  await getLogStats(false, dir); // refreshes today's totals and persists history
  const days = lastDays(readHistory(dir), 7);
  const cost = metric === "hist_cost";
  const bars = days.map((d) => (cost ? d.cost : d.tokens));
  const today = days[days.length - 1];
  const title = (s.title || "").trim();
  await act.setImage(
    toDataUri(
      svgSpark({
        label: title || (cost ? "Cost" : "Tokens"),
        value: cost ? fmtCost(today.cost) : fmtTokens(today.tokens),
        sub: (s.subtitle || "").trim() || "7 days",
        bars,
        accent: hexOf(s.accentColor) || ACCENT,
        stale: false,
        ...themeOf(s),
      }),
    ),
  );
}

// What a log metric shows, shared between key faces and the dial strip.
function statValue(stats: LogStats, metric: string): { label: string; value: string; sub: string } {
  switch (metric) {
    case "cost_today": return { label: "Cost", value: fmtCost(stats.todayCost), sub: "today" };
    case "tokens_week": return { label: "Tokens", value: fmtTokens(stats.weekTokens), sub: "7 days" };
    case "cost_week": return { label: "Cost", value: fmtCost(stats.weekCost), sub: "7 days" };
    case "tokens_session": return { label: "Tokens", value: fmtTokens(stats.sessionTokens), sub: "session" };
    case "cost_session": return { label: "Cost", value: fmtCost(stats.sessionCost), sub: "session" };
    default: return { label: "Tokens", value: fmtTokens(stats.todayTokens), sub: "today" };
  }
}

// Touch-strip identity accents: distinct hue per metric family, matching the
// carousel's fuchsia/sky pairing; burn takes flame orange, logs the coral.
const DIAL_ACCENTS: Record<string, string> = {
  session: "#e879f9",
  weekly: "#38bdf8",
  model_weekly: "#818cf8",
  burn: "#fb923c",
};

async function drawDial(act: any, s: Settings): Promise<void> {
  const metric = s.metric === "carousel" ? "session" : s.metric || "session";
  const p = profileFor(s);
  const ua = (s.userAgent && s.userAgent.trim()) || DEFAULT_UA;
  const dir = p?.configDir ?? defaultConfigDir();
  const title = (s.title || "").trim();
  const push = (o: Parameters<typeof svgDial>[0]) =>
    act.setFeedback({
      canvas: toDataUri(
        svgDial({ ...o, ...themeOf(s), accent: hexOf(s.accentColor) || o.accent }),
      ),
    });

  if (metric === "burn") {
    const { data, stale } = await fetchUsage(ua, false, p ?? undefined);
    const pct = data ? pickMetric(data, "session").pct : null;
    const rate = burnRate(dir);
    const stats = await getLogStats(false, dir);
    const tpm = stats.ok ? stats.burnTokensPerMin : 0;
    await push({
      label: title || "Burn",
      value: rate != null ? `${rate}%/h` : tpm > 0 ? `${fmtTokens(tpm)}/m` : "idle",
      sub: rate != null ? burnNote(pct, rate) || "5h window" : tpm > 0 ? "tokens/min" : "5h window",
      pct,
      col: DIAL_ACCENTS.burn,
      accent: DIAL_ACCENTS.burn,
      icon: "clock",
      stale: !!stale,
    });
    return;
  }
  if (LOG_METRICS.has(metric) || metric.startsWith("hist_")) {
    const stats = await getLogStats(false, dir);
    const base = metric.startsWith("hist_") ? metric.replace("hist_", "") + "_today" : metric;
    const m = statValue(stats, base);
    const cost = base.startsWith("cost");
    const bars = lastDays(readHistory(dir), 7).map((d) => (cost ? d.cost : d.tokens));
    await push({
      label: title || m.label,
      value: stats.ok ? m.value : "--",
      sub: stats.ok ? m.sub : "no logs",
      pct: null,
      col: ACCENT,
      accent: ACCENT,
      bars,
      stale: false,
    });
    return;
  }
  const { data, error, stale } = await fetchUsage(ua, false, p ?? undefined);
  const accent = DIAL_ACCENTS[metric] ?? DIAL_ACCENTS.session;
  const icon = metric === "session" ? ("clock" as const) : ("calendar" as const);
  if (!data) {
    await push({
      label: title || "Claude",
      value: "--",
      sub: error === "network" ? "offline" : "open Claude",
      pct: null,
      col: color(null, 50, 80),
      accent,
      icon,
      stale: true,
    });
    return;
  }
  const { label, pct, resetsAt } = pickMetric(data, metric);
  await push({
    label: title || label,
    value: pct == null ? "--" : `${Math.round(pct)}%`,
    sub: pct == null ? "n/a here" : untilText(resetsAt),
    pct,
    col: color(pct, num(s.warn, 50), num(s.crit, 80)),
    accent,
    icon,
    stale: !!stale,
  });
}

// What a carousel number face reads — shared by the key and the Neo infobar.
function numberFace(f: Face, s: Settings, res: FetchResult) {
  const warn = num(s.warn, 50);
  const crit = num(s.crit, 80);
  // Per-key label and color overrides for each face; empty = built-in default.
  const label = (faceLabelOf(f, s) || "").trim() || f.label;
  const pal = facePalette(f, s);
  const look = { accent: pal.accent, icon: f.icon, noteCol: pal.noteCol };

  if (!res.data) {
    const note =
      res.error === "no-token" || res.error === "token-expired"
        ? "open Claude"
        : res.error === "network"
          ? "offline"
          : "…";
    return { label, pct: null, note, col: color(null, warn, crit), stale: true, ...look };
  }

  const { label: apiLabel, pct, resetsAt } = pickMetric(res.data, f.metric);
  // The model face is named by the API after the account's model ("Fable"),
  // which beats a generic "MODEL" — a custom label still wins over both.
  const shown =
    f.id === "model_weekly" && !(faceLabelOf(f, s) || "").trim() && apiLabel
      ? apiLabel.toUpperCase()
      : label;
  const note = pct == null ? "n/a here" : untilText(resetsAt);
  // Family tone while healthy; semantic amber/red once past the thresholds.
  const col = pct != null && pct >= warn ? color(pct, warn, crit) : pal.pctCol;
  return { label: shown, pct, note, col, stale: !!res.stale, ...look };
}

async function drawCarousel(act: any, s: Settings): Promise<void> {
  const ua = (s.userAgent && s.userAgent.trim()) || DEFAULT_UA;
  const res = await fetchUsage(ua, false, profileFor(s) ?? undefined); // per-profile cache
  const order = faceOrder(s);
  const faces = order.length;
  const face = (carousel.get(act.id)?.face ?? startFace(s)) % faces;
  const f = order[face];
  // The badge face carries no metric — it's the signature between numbers.
  if (f.id === "badge") {
    await act.setImage(
      toDataUri(
        svgBadge({
          bg: bgOf(s),
          face,
          faces,
          label: (s.badgeLabel || "").trim(),
          image: badgeImage(s.badgeImage),
        }),
      ),
    );
    return;
  }
  const v = numberFace(f, s, res);
  if (res.data) maybeAlert(act, s, f.metric, v.pct, num(s.crit, 80));
  await act.setImage(toDataUri(svgBig({ ...v, bg: bgOf(s), face, faces })));
}

// Show `face` for one interval after a Red crossing, then hand back to the
// rotation as configured: auto-rotate carries on from there, a pinned infobar
// returns to its own face.
function holdFace(act: any, s: Settings, face: number): void {
  const st = carousel.get(act.id) ?? { face: startFace(s), start: s.carouselStart };
  if (st.timer) clearTimeout(st.timer);
  st.face = face;
  carousel.set(act.id, st);
  if (carouselAuto(s)) {
    syncCarousel(act, s); // arms the next step a face-interval from now
    return;
  }
  st.timer = setTimeout(() => {
    st.timer = undefined;
    st.face = startFace(s);
    draw(act, s).catch(() => {});
  }, jumpHoldSec(s) * 1000);
}

// Stream Deck Neo infobar: the key carousel, on the 232x50 strip.
async function drawInfobar(act: any, s: Settings): Promise<void> {
  const ua = (s.userAgent && s.userAgent.trim()) || DEFAULT_UA;
  const res = await fetchUsage(ua, false, profileFor(s) ?? undefined); // per-profile cache
  const order = faceOrder(s);
  const data = res.data;
  // The strip can't flash; a window crossing Red pulls the rotation to it.
  if (data && String(s.alertFlash) !== "false") {
    const pcts = Object.fromEntries(
      order.filter((f) => f.metric).map((f) => [f.metric, pickMetric(data, f.metric).pct]),
    );
    const jump = alertJump(order, pcts, num(s.crit, 80), alerted, act.id + ":");
    if (jump != null) holdFace(act, s, jump);
  }
  const faces = order.length;
  const face = (carousel.get(act.id)?.face ?? startFace(s)) % faces;
  const f = order[face];
  // The carousel's badge slot is the summary here: every ticked window at once.
  const svg =
    f.id === "badge"
      ? svgInfobarSummary({ bg: bgOf(s), show: infobarShow(s), cols: summaryFaces(s).map((sf) => numberFace(sf, s, res)) })
      : svgInfobar({ ...numberFace(f, s, res), bg: bgOf(s), face, faces, show: infobarShow(s) });
  await act.setFeedback({ canvas: toDataUri(svg) });
}

async function drawGauge(act: any, s: Settings, metric: string): Promise<void> {
  const ua = (s.userAgent && s.userAgent.trim()) || DEFAULT_UA;
  const { data, error, stale } = await fetchUsage(ua, false, profileFor(s) ?? undefined); // per-profile cache
  const warn = num(s.warn, 50);
  const crit = num(s.crit, 80);
  const title = (s.title || "").trim(); // custom label; empty = use the metric default

  if (!data) {
    const note =
      error === "no-token" || error === "token-expired"
        ? "open Claude"
        : error === "network"
          ? "offline"
          : "…";
    await act.setImage(
      toDataUri(svgKey({ label: title || "Claude", pct: null, note, col: color(null, warn, crit), stale: true, ...themeOf(s) })),
    );
    return;
  }

  const { label, pct, resetsAt } = pickMetric(data, metric);
  maybeAlert(act, s, metric, pct, crit);
  const note = pct == null ? "n/a here" : untilText(resetsAt);
  // stale comes from fetchUsage: cached data older than its debounce window,
  // not merely "the latest refresh failed" — a single blip stays bright.
  await act.setImage(
    toDataUri(svgKey({ label: title || label, pct, note, col: color(pct, warn, crit), stale: !!stale, ...themeOf(s) })),
  );
}

async function drawStat(act: any, s: Settings, metric: string): Promise<void> {
  const stats = await getLogStats(false, profileFor(s)?.configDir); // per-profile 30s cache
  const title = (s.title || "").trim(); // custom label; empty = use the metric default
  if (!stats.ok) {
    await act.setImage(
      toDataUri(svgStat({ label: title || "Claude", value: "--", sub: "no logs", accent: hexOf(s.accentColor) || ACCENT, stale: true, ...themeOf(s) })),
    );
    return;
  }

  let label = "Tokens";
  let value = "--";
  let sub = "today";
  if (metric === "tokens_today") {
    label = "Tokens"; value = fmtTokens(stats.todayTokens); sub = "today";
  } else if (metric === "cost_today") {
    label = "Cost"; value = fmtCost(stats.todayCost); sub = "today";
  } else if (metric === "tokens_week") {
    label = "Tokens"; value = fmtTokens(stats.weekTokens); sub = "7 days";
  } else if (metric === "cost_week") {
    label = "Cost"; value = fmtCost(stats.weekCost); sub = "7 days";
  } else if (metric === "tokens_session") {
    label = "Tokens"; value = fmtTokens(stats.sessionTokens); sub = "session";
  } else if (metric === "cost_session") {
    label = "Cost"; value = fmtCost(stats.sessionCost); sub = "session";
  }
  const subtitle = (s.subtitle || "").trim(); // custom scope line; empty = default
  await act.setImage(
    toDataUri(svgStat({ label: title || label, value, sub: subtitle || sub, accent: hexOf(s.accentColor) || ACCENT, stale: false, ...themeOf(s) })),
  );
}

async function refreshAll(force: boolean): Promise<void> {
  // Refresh each data source once per *distinct profile* in play, then repaint
  // every visible key from cache. Four keys on one account still make one call;
  // two accounts make two.
  const pending: [any, Settings][] = [];
  const profiles = new Map<string, { p: Profile | null; ua: string }>();

  for (const act of visible) {
    try {
      const s = (await act.getSettings()) as Settings;
      pending.push([act, s]);
      if (act.manifestId === ALERT_ACTION) continue;
      const p = profileFor(s);
      const key = p?.configDir ?? "";
      // Poll with the profile's custom User-Agent (first key that sets one
      // wins). Priming the cache with DEFAULT_UA here would mean a per-key UA
      // never reaches the network — the draw path always hits this cache.
      const ua = (s.userAgent || "").trim();
      const cur = profiles.get(key);
      if (!cur) profiles.set(key, { p, ua: ua || DEFAULT_UA });
      else if (cur.ua === DEFAULT_UA && ua) cur.ua = ua;
    } catch {
      /* ignore a single bad key */
    }
  }

  await Promise.allSettled(
    [...profiles.values()].flatMap(({ p, ua }) => [
      fetchUsage(ua, force, p ?? undefined),
      getLogStats(force, p?.configDir),
    ]),
  );

  // Everything the keys know, exported for scripts/overlays. Cache hits only —
  // the fetches above already populated every profile's caches.
  try {
    const entries = [];
    for (const { p, ua } of profiles.values()) {
      const dir = p?.configDir ?? defaultConfigDir();
      const u = await fetchUsage(ua, false, p ?? undefined);
      const st = await getLogStats(false, dir);
      entries.push({
        profile: dir,
        displayName: p?.displayName,
        usage: u.data,
        stats: st.ok ? st : null,
        burnRatePerHour: burnRate(dir),
      });
    }
    writeStatsExport(entries);
  } catch {
    /* export is best-effort */
  }

  for (const [act, s] of pending) {
    try {
      await draw(act, s);
    } catch {
      /* ignore a single bad key */
    }
  }
}

/** The property inspector is a sandboxed webview with no filesystem access,
 *  so the profile dropdown can't enumerate config dirs itself. sdpi-components
 *  asks for its options over this channel (`datasource="profiles"`). */
function sendProfiles(ev: any): void {
  if (ev?.payload?.event !== "profiles") return;
  const items = discoverProfiles().map((p) => ({
    label: p.plan ? `${p.displayName} (${p.plan})` : p.displayName,
    value: p.configDir,
  }));
  streamDeck.ui.sendToPropertyInspector({
    event: "profiles",
    // An empty list would leave the dropdown blank with no explanation.
    items: items.length ? items : [{ label: "No Claude data found", value: "" }],
  });
}

@action({ UUID: "com.saeedkolivand.claude-usage.meter" })
class UsageMeter extends SingletonAction<Settings> {
  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    showSurface(ev.action);
    latest.set(ev.action.id, ev.payload.settings);
    syncCarousel(ev.action, ev.payload.settings);
    await draw(ev.action, ev.payload.settings);
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    forgetVisible(ev.action.id);
    forgetAlertSurface(ev.action.id);
    const st = carousel.get(ev.action.id);
    if (st?.timer) clearTimeout(st.timer);
    carousel.delete(ev.action.id);
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): Promise<void> {
    latest.set(ev.action.id, ev.payload.settings);
    sendPreviewFrames(ev.action, ev.payload.settings);
    syncCarousel(ev.action, ev.payload.settings);
    await draw(ev.action, ev.payload.settings);
  }

  override onSendToPlugin(ev: any): void {
    sendProfiles(ev);
    answerAlertPanel(ev);
  }

  override async onKeyDown(ev: KeyDownEvent<Settings>): Promise<void> {
    const s = ev.payload.settings;
    if (dismissOnPress(ev.action, s)) return;
    if ((s.metric || "session") === "carousel") {
      // Tap = flip to the other face right away (from cache, so it's instant)
      // and restart the auto timer so it doesn't flip again a moment later.
      const st = carousel.get(ev.action.id) ?? { face: startFace(s), start: s.carouselStart };
      st.face = (st.face + 1) % faceCount(s);
      carousel.set(ev.action.id, st);
      syncCarousel(ev.action, s);
      await draw(ev.action, s);
      return;
    }
    await refreshAll(true); // tap any other key = force-refresh all keys
  }
}

// Stream Deck + dial: the touch strip shows the metric, turning cycles
// through them, pressing forces a refresh of every key.
const DIAL_METRICS = ["session", "weekly", "model_weekly", "burn", "tokens_today", "cost_today"];

@action({ UUID: "com.saeedkolivand.claude-usage.dial" })
class UsageDial extends SingletonAction<Settings> {
  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    showSurface(ev.action);
    latest.set(ev.action.id, ev.payload.settings);
    await draw(ev.action, ev.payload.settings);
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    forgetVisible(ev.action.id);
    forgetAlertSurface(ev.action.id);
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): Promise<void> {
    latest.set(ev.action.id, ev.payload.settings);
    await draw(ev.action, ev.payload.settings);
  }

  override onSendToPlugin(ev: any): void {
    sendProfiles(ev);
  }

  override async onDialRotate(ev: any): Promise<void> {
    const s = (ev.payload?.settings ?? {}) as Settings;
    const cur = Math.max(0, DIAL_METRICS.indexOf(s.metric || "session"));
    const step = (ev.payload?.ticks ?? 1) > 0 ? 1 : DIAL_METRICS.length - 1;
    const next = { ...s, metric: DIAL_METRICS[(cur + step) % DIAL_METRICS.length] };
    await ev.action.setSettings(next);
    await draw(ev.action, next);
  }

  override async onDialDown(): Promise<void> {
    await refreshAll(true);
  }

  override async onTouchTap(): Promise<void> {
    await refreshAll(true);
  }
}

// Stream Deck Neo infobar: the meter's carousel on the strip under the keys.
// The strip takes no input, so the meter's key press never reaches it; all it
// adds is the layout, which the manifest can't declare for a Neo controller.
@action({ UUID: "com.saeedkolivand.claude-usage.infobar" })
class UsageInfobar extends UsageMeter {
  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    if (ev.action.isNeoInfobar()) await ev.action.setFeedbackLayout("layouts/infobar.json");
    await super.onWillAppear(ev);
  }
}

@action({ UUID: ALERT_ACTION })
class ClaudeCodeAlert extends SingletonAction<Settings> {
  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    showSurface(ev.action);
    latest.set(ev.action.id, ev.payload.settings);
    await draw(ev.action, ev.payload.settings);
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    forgetVisible(ev.action.id);
    forgetAlertSurface(ev.action.id);
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): Promise<void> {
    latest.set(ev.action.id, ev.payload.settings);
    sendPreviewFrames(ev.action, ev.payload.settings);
    await draw(ev.action, ev.payload.settings);
  }

  override onSendToPlugin(ev: any): void {
    answerAlertPanel(ev);
  }

  override onKeyDown(ev: KeyDownEvent<Settings>): void {
    dismissOnPress(ev.action, ev.payload.settings);
  }
}

streamDeck.actions.registerAction(new UsageMeter());
streamDeck.actions.registerAction(new UsageDial());
streamDeck.actions.registerAction(new UsageInfobar());
streamDeck.actions.registerAction(new ClaudeCodeAlert());
streamDeck.connect();

// Populate shortly after connect, then poll once a minute.
streamDeck.settings.onDidReceiveGlobalSettings((ev) => {
  globals = ev.settings;
});

setTimeout(() => {
  streamDeck.settings
    .getGlobalSettings()
    .then((settings) => {
      globals = settings;
    })
    .catch(() => {})
    .then(syncListener);
  refreshAll(false).catch(() => {});
}, 1500);
setInterval(() => {
  alerts = pruneAlerts(alerts, Date.now());
  repaintAlerts();
  syncListener();
  refreshAll(false).catch(() => {});
}, 60_000);
