// usage-core.ts — data + rendering logic, no Stream Deck SDK dependency.
import {
  readFileSync,
  existsSync,
  statSync,
  readdirSync,
  writeFileSync,
  renameSync,
  mkdirSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export const ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
export const DEFAULT_UA = "claude-code/2.0.31";
const CACHE_TTL_MS = 55_000;

export const TOKEN_ENDPOINT = "https://platform.claude.com/v1/oauth/token";
// Claude Code's public OAuth client id (verified as a string in the CLI binary).
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
// Longer than the 60s poll period on purpose: reusing the 55s fetch cooldown
// would let every tick POST a known-dead refresh token to the endpoint.
const REFRESH_COOLDOWN_MS = 5 * 60_000;
const refreshing = new Map<string, Promise<{ token?: string; expired?: boolean } | null>>();
const refreshFailedAt = new Map<string, number>();

export type UsageNode = { utilization: number; resets_at: string | null };
export type UsageData = {
  five_hour?: UsageNode | null;
  seven_day?: UsageNode | null;
  [k: string]: unknown;
};

export type FetchResult = { data: UsageData | null; error?: string; stale?: boolean };

// Cache shared across key instances so 3-4 keys produce a single network call
// per minute, not 3-4 — but keyed by profile. A single slot would let a key
// pointing at the work account serve its numbers to a key pointing at the
// personal one, silently, for the rest of the cache window.
type ApiCache = { at: number; data: UsageData | null };
const caches = new Map<string, ApiCache>();
function cacheFor(key: string): ApiCache {
  let entry = caches.get(key);
  if (!entry) {
    entry = { at: 0, data: null };
    caches.set(key, entry);
  }
  return entry;
}

// How old the cached data may get before a failing refresh is surfaced as
// stale. A single failed poll out of the 60s cadence self-heals within a
// minute and shouldn't flash the keys amber; once the numbers on screen are
// ~3 missed polls old, that's worth showing. Age-based on purpose: during an
// outage every visible key retries the fetch, so counting failures would
// scale with the number of keys, not with elapsed time.
const STALE_AFTER_MS = 3 * 60_000;

// After a failed attempt, hold off further automatic retries for a full cache
// window. Without this the failure path *raises* the request rate: a failure
// leaves cache.at untouched, so every visible key's redraw fires its own
// retry — exactly when the API is asking for less (rate limits, outages).
// A manual key tap passes force=true and still retries immediately.
const failures = new Map<string, { at: number; error: string }>();

function failResult(key: string, error: string): FetchResult {
  failures.set(key, { at: Date.now(), error });
  const cache = cacheFor(key);
  return {
    data: cache.data,
    error,
    stale: cache.data != null && Date.now() - cache.at > STALE_AFTER_MS,
  };
}

/// One Claude Code config directory, i.e. one logged-in account.
export type Profile = {
  configDir: string;
  isDefault: boolean;
  email?: string;
  organization?: string;
  plan?: string;
  displayName: string;
};

export function defaultConfigDir(home = homedir()): string {
  return join(home, ".claude");
}

/** Transcripts are the only thing that makes a directory worth reading.
 *  Deliberately not requiring .credentials.json: it can be relocated by
 *  CLAUDE_SECURESTORAGE_CONFIG_DIR, or live in the macOS Keychain or Windows
 *  Credential Manager with no file at all. */
export function isProfileDir(dir: string): boolean {
  try {
    return statSync(join(dir, "projects")).isDirectory();
  } catch {
    return false;
  }
}

/** Where the account identity lives, which depends on the profile.
 *
 *  A relocated profile keeps its global config *inside* the config dir; the
 *  default keeps it as a *sibling* — ~/.claude.json, not ~/.claude/.claude.json.
 *  The sibling branch is gated to the default on purpose: ~/.claude-work's
 *  parent is also ~, so applying it everywhere would stamp the default
 *  account's email onto every relocated profile. */
export function globalConfigPath(dir: string, isDefault: boolean): string | null {
  const candidates = [join(dir, ".config.json"), join(dir, ".claude.json")];
  if (isDefault) candidates.push(join(dirname(dir), ".claude.json"));
  return candidates.find((p) => existsSync(p)) ?? null;
}

/** "default_claude_max_20x" -> "Max". Unrecognized stays undefined rather than
 *  putting a raw internal tier string in front of the user. */
export function planLabel(tier?: string): string | undefined {
  const t = (tier || "").toLowerCase();
  for (const name of ["enterprise", "team", "max", "pro", "free"]) {
    if (t.includes(name)) return name[0].toUpperCase() + name.slice(1);
  }
  return undefined;
}

function describeProfile(dir: string, isDefault: boolean): Profile {
  const p: Profile = {
    configDir: dir,
    isDefault,
    displayName: isDefault ? "Default" : (dir.split(/[\\/]/).pop() || dir),
  };
  const configPath = globalConfigPath(dir, isDefault);
  if (configPath) {
    try {
      const account = JSON.parse(readFileSync(configPath, "utf8"))?.oauthAccount || {};
      p.email = account.emailAddress || undefined;
      p.organization = account.organizationName || undefined;
      p.plan = planLabel(account.organizationRateLimitTier);
    } catch {
      /* a profile with no readable global config still has usable transcripts */
    }
  }
  if (p.email) p.displayName = `${p.displayName} — ${p.email}`;
  return p;
}

/** Every profile on this machine, default first. CLAUDE_CONFIG_DIR is honored
 *  when set, though the plugin runs as a child of the Stream Deck app and so
 *  rarely inherits a shell environment. */
export function discoverProfiles(extra: string[] = [], home = homedir()): Profile[] {
  const defaultDir = defaultConfigDir(home);
  const candidates: string[] = [];

  if (process.env.CLAUDE_CONFIG_DIR) candidates.push(process.env.CLAUDE_CONFIG_DIR);
  candidates.push(defaultDir);
  try {
    for (const name of readdirSync(home)) {
      if (name.startsWith(".claude")) candidates.push(join(home, name));
    }
  } catch {
    /* unreadable home: the default candidate still gets its chance */
  }
  candidates.push(...extra);

  const seen = new Set<string>();
  const out: Profile[] = [];
  for (const candidate of candidates) {
    const dir = resolve(candidate);
    if (seen.has(dir) || !isProfileDir(dir)) continue;
    seen.add(dir);
    out.push(describeProfile(dir, dir === resolve(defaultDir)));
  }
  return out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

/** The profile a key is configured for, falling back to the default when its
 *  directory has since gone away. */
export function resolveProfile(configDir?: string, extra: string[] = []): Profile | null {
  const all = discoverProfiles(extra);
  if (configDir) {
    const match = all.find((p) => resolve(p.configDir) === resolve(configDir));
    if (match) return match;
  }
  return all[0] ?? null;
}

export function credentialsPath(configDir = defaultConfigDir()): string {
  return join(configDir, ".credentials.json");
}

/** The Keychain item Claude Code keeps a profile's OAuth credential in.
 *
 *  Non-default profiles get their own item, suffixed with the first 8 hex
 *  chars of sha256 over the NFC-normalized config dir — so falling back to the
 *  Keychain for a relocated profile cannot show another account's numbers, the
 *  hash binds the item to the directory. Verified against the CLI binary
 *  (2.1.270), which builds the same name to write it.
 *
 *  Two known misses, both failing closed to the file: an internal CLI build
 *  inserts a suffix after "Claude Code", and the CLI treats "default" as
 *  CLAUDE_CONFIG_DIR being unset rather than the dir being ~/.claude. */
export function keychainService(configDir: string, isDefault: boolean): string {
  if (isDefault) return "Claude Code-credentials";
  const h = createHash("sha256")
    .update(resolve(configDir).normalize("NFC"))
    .digest("hex")
    .slice(0, 8);
  return `Claude Code-credentials-${h}`;
}

/** A usable file token first, Keychain second, the file's expired token last.
 *
 *  The Keychain is the CLI's live store on macOS; .credentials.json can sit
 *  there for months holding a refresh token the server has long since rotated
 *  away, which every refresh attempt then burns a cooldown on. Reaching past
 *  an expired file token is the whole point — stopping at one is what pinned
 *  relocated profiles to a permanent "--". */
export function readToken(profile?: Profile): { token?: string; expired?: boolean } {
  const dir = profile?.configDir ?? defaultConfigDir();
  const isDefault = profile ? profile.isDefault : true;

  const fromFile = readTokenFromFile(credentialsPath(dir));
  if (fromFile.token && !fromFile.expired) return fromFile;

  if (process.platform === "darwin") {
    const fromKeychain = readTokenFromKeychain(keychainService(dir, isDefault));
    if (fromKeychain.token) return fromKeychain;
  }
  // Unchanged on the failure path: the expired token still reaches the
  // refresh-then-render logic exactly as it did before.
  return fromFile;
}

function parseCred(raw: string): { token?: string; expired?: boolean } {
  const j = JSON.parse(raw);
  const o = (j && j.claudeAiOauth) || {};
  const token: string | undefined = o.accessToken;
  const expiresAt = Number(o.expiresAt || 0);
  const expired = expiresAt > 0 && Date.now() > expiresAt;
  return { token, expired };
}

function readTokenFromFile(path: string): { token?: string; expired?: boolean } {
  try {
    return parseCred(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/** Match both service and the current OS account. A service-only
 * lookup can select another user's MCP-only item with the same service name. */
export function keychainLookupArgs(service: string, account = userInfo().username): string[] {
  return ["find-generic-password", "-s", service, "-a", account, "-w"];
}

function readTokenFromKeychain(service: string): { token?: string; expired?: boolean } {
  try {
    const out = execFileSync("security", keychainLookupArgs(service), {
      encoding: "utf8",
      timeout: 4000,
    });
    return parseCred(out.trim());
  } catch {
    return {};
  }
}

/** Refresh the OAuth token ourselves instead of waiting for Claude Code.
 *
 *  Refresh tokens are single-use and rotate: the response carries a new one
 *  that supersedes ours server-side, so the rotated pair MUST be written back
 *  to .credentials.json or the CLI's next refresh fails and it gets logged
 *  out. Keychain-only setups (macOS default profile with no file) are skipped
 *  for the same reason — there is no file to persist the rotation to.
 *
 *  Returns null when refresh can't help; callers keep their readToken result
 *  so every existing failure render stays as it was. */
export async function refreshCredentials(
  profile?: Profile,
  force = false,
  badToken?: string,
): Promise<{ token?: string; expired?: boolean } | null> {
  const dir = profile?.configDir ?? defaultConfigDir();
  // One in-flight refresh per profile: two concurrent consumers of a
  // single-use rotating token would invalidate each other.
  const inflight = refreshing.get(dir);
  if (inflight) return inflight;
  if (!force && Date.now() - (refreshFailedAt.get(dir) ?? 0) < REFRESH_COOLDOWN_MS) {
    return null;
  }
  const job = doRefresh(credentialsPath(dir), badToken).then((r) => {
    if (r) refreshFailedAt.delete(dir);
    else refreshFailedAt.set(dir, Date.now());
    return r;
  });
  refreshing.set(dir, job);
  try {
    return await job;
  } finally {
    refreshing.delete(dir);
  }
}

async function doRefresh(
  path: string,
  badToken?: string,
): Promise<{ token?: string; expired?: boolean } | null> {
  // Read fresh rather than trusting the caller: another process (the CLI)
  // may have rotated the token since — its rotation supersedes ours, and a
  // POST with our stale copy is a guaranteed invalid_grant.
  let j: any;
  try {
    j = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  const o = j?.claudeAiOauth;
  if (!o?.refreshToken) return null;
  const expiresAt = Number(o.expiresAt || 0);
  if (
    o.accessToken &&
    o.accessToken !== badToken &&
    !(expiresAt > 0 && Date.now() > expiresAt)
  ) {
    // The CLI already refreshed while we were deciding to — use its token.
    // badToken is the one the server just 401'd; a file still holding it is
    // not "already refreshed", however valid its expiresAt claims to be.
    return { token: o.accessToken, expired: false };
  }
  const rtExpiresAt = Number(o.refreshTokenExpiresAt || 0);
  if (rtExpiresAt > 0 && Date.now() > rtExpiresAt) return null;

  let body: any;
  try {
    const res = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": DEFAULT_UA },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: o.refreshToken,
        client_id: OAUTH_CLIENT_ID,
      }),
    });
    if (!res.ok) {
      // invalid_grant here usually means a concurrent CLI session consumed
      // the token first and wrote fresh credentials — pick those up instead.
      const again = readTokenFromFile(path);
      return again.token && !again.expired ? again : null;
    }
    body = await res.json();
  } catch {
    return null;
  }
  const token: string | undefined = body?.access_token;
  if (!token) return null;

  // Merge the rotation into a fresh read so fields we don't know about —
  // and anything the CLI wrote meanwhile — survive the rewrite.
  let fresh: any = j;
  try {
    fresh = JSON.parse(readFileSync(path, "utf8"));
  } catch {}
  const target = (fresh.claudeAiOauth ||= {});
  target.accessToken = token;
  target.refreshToken = body.refresh_token || o.refreshToken;
  target.expiresAt = Date.now() + num(body.expires_in, 28800) * 1000;
  try {
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify(fresh), { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // The rotation is already consumed server-side; persisting non-atomically
    // beats losing it.
    try {
      writeFileSync(path, JSON.stringify(fresh), { mode: 0o600 });
    } catch {}
  }
  // The in-memory token is authoritative even if both writes failed: the old
  // access token may already be dead and the rotation is spent.
  return { token, expired: false };
}

export async function fetchUsage(
  ua: string,
  force = false,
  profile?: Profile,
): Promise<FetchResult> {
  const now = Date.now();
  const key = profile?.configDir ?? defaultConfigDir();
  const cache = cacheFor(key);
  const lastFail = failures.get(key);

  if (!force && cache.data && now - cache.at < CACHE_TTL_MS) {
    return { data: cache.data };
  }
  // Failure cooldown: serve the cache and the last error instead of retrying.
  if (!force && lastFail && now - lastFail.at < CACHE_TTL_MS) {
    return {
      data: cache.data,
      error: lastFail.error,
      stale: cache.data != null && now - cache.at > STALE_AFTER_MS,
    };
  }
  let cred = readToken(profile);
  // An expired or missing access token no longer waits for Claude Code to
  // write a refreshed one — refresh it ourselves from the rotating
  // refresh token.
  if (!cred.token || cred.expired) {
    cred = (await refreshCredentials(profile, force)) ?? cred;
  }
  if (!cred.token) return failResult(key, "no-token");
  if (cred.expired) return failResult(key, "token-expired");

  try {
    const get = (t: string) =>
      fetch(ENDPOINT, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${t}`,
          "anthropic-beta": "oauth-2025-04-20",
          // Required: without a claude-code User-Agent the endpoint serves an
          // aggressively rate-limited bucket and returns persistent 429s.
          "User-Agent": ua || DEFAULT_UA,
          "Content-Type": "application/json",
          Accept: "application/json, text/plain, */*",
        },
      });
    let res = await get(cred.token);
    if (res.status === 401) {
      // The file said the token was valid but the server disagrees (clock
      // skew, revocation) — refresh once and retry.
      const r = await refreshCredentials(profile, force, cred.token);
      if (r?.token && r.token !== cred.token) res = await get(r.token);
    }
    if (!res.ok) return failResult(key, `http-${res.status}`);
    const data = (await res.json()) as UsageData;
    cache.at = now;
    cache.data = data;
    failures.delete(key);
    recordBurnSample(key, (data.five_hour as UsageNode | null | undefined)?.utilization, now);
    return { data };
  } catch {
    return failResult(key, "network");
  }
}

export const METRICS: Record<string, { label: string; key: keyof UsageData }> = {
  session: { label: "Session", key: "five_hour" },
  weekly: { label: "Weekly", key: "seven_day" },
};

export function pickMetric(
  data: UsageData | null,
  metric: string,
): { label: string; pct: number | null; resetsAt: string | null } {
  // Per-model weekly limit ("weekly_scoped" in the limits[] array) — reported
  // for the account's primary model on some plans, absent on others.
  if (metric === "model_weekly") {
    const limits = Array.isArray(data?.limits) ? (data!.limits as any[]) : [];
    const l = limits.find((x) => x?.kind === "weekly_scoped" && typeof x?.percent === "number");
    if (!l) return { label: "Model", pct: null, resetsAt: null };
    return {
      label: l.scope?.model?.display_name || "Model",
      pct: l.percent,
      resetsAt: l.resets_at ?? null,
    };
  }
  const m = METRICS[metric] || METRICS.session;
  const node = data ? (data[m.key] as UsageNode | null | undefined) : null;
  if (!node || typeof node.utilization !== "number") {
    return { label: m.label, pct: null, resetsAt: null };
  }
  return { label: m.label, pct: node.utilization, resetsAt: node.resets_at ?? null };
}

export function untilText(iso: string | null): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  let s = Math.max(0, Math.floor((t - Date.now()) / 1000));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function num(v: unknown, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

export function color(pct: number | null, warn: number, crit: number): string {
  if (pct == null) return "#6b7280"; // gray — no data
  if (pct >= crit) return "#ef4444"; // red
  if (pct >= warn) return "#f59e0b"; // amber
  return "#22c55e"; // green
}

export function esc(s: string): string {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Rough Arial advance widths (in em) — enough to fit the title to the key width
// without measuring real glyphs. Narrow chars, the wide m/w/M/W, and capitals
// are grouped; everything else is treated as a mid-width glyph.
export function textWidthEm(s: string): number {
  let w = 0;
  for (const ch of s) {
    if (" fijltr.,:;'!|".includes(ch)) w += 0.3;
    else if ("mwMW".includes(ch)) w += 0.92;
    else if (ch >= "A" && ch <= "Z") w += 0.72;
    else w += 0.56;
  }
  return w;
}

export function svgKey(opts: {
  label: string;
  pct: number | null;
  note: string;
  col: string;
  stale: boolean;
  bg?: string; // per-key background override; default is the built-in dark
  fg?: string; // value/number color override; default white/bright
  muted?: string; // label/sub color override; default the built-in grays
}): string {
  const size = 144;
  const midX = size / 2; // 72 — canvas center, for the top title and wide status notes
  // Margins settled by side-by-side testing on hardware: the countdown ends a
  // fixed 6 units from the right edge, the ring's ink sits 3 from the left.
  // Deliberately unequal numbers that LOOK equal on a key: the ring is round —
  // only its equator reaches the margin — and its dark track all but vanishes
  // on LCDs, so the left gap reads far wider than it measures. The text is a
  // solid bright block and reads at face value.
  const cx = 41.5; // = 3 + outer radius 38.5
  const cy = 82; // gap title→ring top = gap ring bottom→key edge (A = B)
  const r = 35; // smaller ring frees a wider column on the right for the countdown
  const sw = 7; // thinner stroke → larger clear area inside for the number
  const circ = 2 * Math.PI * r;
  const p = opts.pct == null ? 0 : Math.max(0, Math.min(100, opts.pct));
  const dash = (p / 100) * circ;
  const pctText = opts.pct == null ? "--" : `${Math.round(opts.pct)}%`;
  // Shrink the number for 4-char values like "100%" so it always clears the ring.
  const pctSize = pctText.length >= 4 ? 16 : 20;
  const pctBaseline = cy + Math.round(pctSize * 0.34); // optical vertical centering
  // Countdown (and status notes) take the bright tone; the title takes the muted
  // gray — swapped from the obvious pairing so the remaining time reads first.
  const noteFill = opts.stale ? "#f59e0b" : opts.fg || "#e5e7eb";
  const titleFill = opts.muted || "#9ca3af";
  // Title and reset countdown share one "read-at-a-glance" size so the two pieces
  // of text on the key match. Fit the title by actual width, not character count,
  // so short custom titles keep the full size (matching the built-in "Session" /
  // "Weekly") and only a genuinely wide one steps down to stay inside the key.
  const glance = 21;
  let labelSize = glance;
  const labelW = textWidthEm(opts.label);
  while (labelSize > 12 && labelW * labelSize > 130) labelSize -= 1;

  // The note slot carries two very different strings: a short reset countdown
  // ("2h 14m", "4d 6h", "45m") on a live gauge, or a wider status word
  // ("open Claude", "offline", "n/a here", "--") when there's no data. Only the
  // countdown is narrow enough to sit beside the ring; place it there — big and
  // bold, stacked when it has two parts — and fall back to the old full-width
  // line under the ring for everything else, which stays readable.
  const isCountdown = /^(?:\d+d \d+h|\d+h \d+m|\d+m)$/.test(opts.note);
  let noteMarkup: string;
  if (isCountdown) {
    // Right-anchored at a fixed edge so every line ends 6 units from the key
    // edge on any renderer — a centered anchor lets a wider host font grow the
    // text into the margin (seen on Stream Deck hardware), and drifts with the
    // text's width. Anchored, all values share one right edge.
    const edgeX = size - 6;
    const parts = opts.note.split(" ");
    const lines = parts.length === 2 ? parts : [opts.note];
    // Growing left from the fixed edge must never run into the ring: fit the
    // countdown so its widest line keeps ≥6 units of air to the ring's outer
    // stroke. Host fonts render wider than the design font, hence the 1.08 on
    // the width estimate. At the shipped margins this never triggers.
    const avail = edgeX - (cx + r + sw / 2) - 6;
    const widestEm = Math.max(...lines.map(textWidthEm)) * 1.08;
    let cdSize = glance;
    while (cdSize > 15 && widestEm * cdSize > avail) cdSize -= 1;
    const aside = (t: string, y: number) =>
      `<text x="${edgeX}" y="${y}" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="${cdSize}" font-weight="700" fill="${noteFill}">${esc(t)}</text>`;
    noteMarkup =
      lines.length === 2
        ? `${aside(lines[0], cy - 5)}
  ${aside(lines[1], cy + 19)}`
        : aside(lines[0], cy + Math.round(cdSize * 0.34));
  } else {
    noteMarkup = `<text x="${midX}" y="134" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="14" fill="${noteFill}">${esc(opts.note)}</text>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" rx="20" fill="${opts.bg || "#0f1216"}"/>
  <text x="${midX}" y="20" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${labelSize}" font-weight="700" fill="${titleFill}">${esc(opts.label)}</text>
  <g transform="rotate(-90 ${cx} ${cy})">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#3a4250" stroke-width="${sw}"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${opts.col}" stroke-width="${sw}" stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${circ.toFixed(2)}"/>
  </g>
  <text x="${cx}" y="${pctBaseline}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${pctSize}" font-weight="800" fill="${opts.fg || "#ffffff"}">${pctText}</text>
  ${noteMarkup}
</svg>`;
}

export function toDataUri(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

// ---------------------------------------------------------------------------
// Local-log metrics: tokens / cost parsed from Claude Code's JSONL transcripts.
//
// Caveat: Claude Code currently under-records input_tokens/output_tokens in the
// JSONL (a known upstream bug); cache token counts are accurate. For cost we
// therefore prefer the per-entry `costUSD` Claude Code writes, and only fall
// back to computing from tokens (which makes the estimate a lower bound). For
// subscription (Pro/Max) users this cost is notional "equivalent API spend",
// not an actual charge.
// ---------------------------------------------------------------------------

export type LogStats = {
  todayTokens: number;
  todayCost: number;
  weekTokens: number; // rolling last 7 days
  weekCost: number;
  sessionTokens: number;
  sessionCost: number;
  burnTokensPerMin: number; // token velocity over the last 30 min, from log timestamps
  ok: boolean; // false when the projects directory can't be read
};

// $ per single token (list price / 1e6). Edit if Anthropic changes pricing.
// cw = 5-minute cache write (1.25x input), cw1h = 1-hour cache write (2x input).
const PRICING = {
  opus: { in: 5 / 1e6, out: 25 / 1e6, cr: 0.5 / 1e6, cw: 6.25 / 1e6, cw1h: 10 / 1e6 },
  opusLegacy: { in: 15 / 1e6, out: 75 / 1e6, cr: 1.5 / 1e6, cw: 18.75 / 1e6, cw1h: 30 / 1e6 },
  sonnet: { in: 3 / 1e6, out: 15 / 1e6, cr: 0.3 / 1e6, cw: 3.75 / 1e6, cw1h: 6 / 1e6 },
  haiku: { in: 1 / 1e6, out: 5 / 1e6, cr: 0.1 / 1e6, cw: 1.25 / 1e6, cw1h: 2 / 1e6 },
};

export type ModelFamily = "opus" | "opus-legacy" | "sonnet" | "haiku" | "unknown";

// Reduce whatever model id Claude Code recorded in its logs to just the family
// (e.g. "claude-opus-4-8-2026..." -> "opus"). Version-agnostic on purpose, so
// new releases within a family are picked up automatically without code changes.
export function modelFamily(model: string): ModelFamily {
  const m = (model || "").toLowerCase();
  if (m.includes("opus")) {
    // Opus 4.5–4.8+ (and any 5.x) use current pricing; Opus 4 / 4.0 / 4.1 cost more.
    return /opus-4-[5-9]/.test(m) || /opus-[5-9]/.test(m) ? "opus" : "opus-legacy";
  }
  if (m.includes("sonnet")) return "sonnet";
  if (m.includes("haiku")) return "haiku";
  return "unknown";
}

export function rateFor(model: string): (typeof PRICING)["opus"] {
  switch (modelFamily(model)) {
    case "opus":
      return PRICING.opus;
    case "opus-legacy":
      return PRICING.opusLegacy;
    case "haiku":
      return PRICING.haiku;
    case "sonnet":
      return PRICING.sonnet;
    default:
      return PRICING.sonnet; // unknown / future family -> assume Sonnet-class
  }
}

export function computeCost(u: Record<string, unknown>, model: string): number {
  const r = rateFor(model);
  // cache_creation_input_tokens is the total; newer entries break it down in
  // the nested cache_creation object. 1h writes bill at 2x input, 5m at 1.25x —
  // without the split, 1h-heavy sessions (the CLI's default cache) read low.
  const cc = (u.cache_creation ?? {}) as Record<string, unknown>;
  const w1h = num(cc.ephemeral_1h_input_tokens, 0);
  const w5m = Math.max(0, num(u.cache_creation_input_tokens, 0) - w1h);
  return (
    num(u.input_tokens, 0) * r.in +
    num(u.output_tokens, 0) * r.out +
    num(u.cache_read_input_tokens, 0) * r.cr +
    w5m * r.cw +
    w1h * r.cw1h
  );
}

export function projectsDir(configDir = defaultConfigDir()): string {
  return join(configDir, "projects");
}

// Keyed by config dir for the same reason the API cache is.
const logCaches = new Map<string, { at: number; data: LogStats }>();
const LOG_TTL_MS = 30_000;

async function listJsonl(dir: string): Promise<{ path: string; mtime: number; size: number }[]> {
  const res: { path: string; mtime: number; size: number }[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return res;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      res.push(...(await listJsonl(full)));
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      try {
        const s = await stat(full);
        res.push({ path: full, mtime: s.mtimeMs, size: s.size });
      } catch {
        /* skip unreadable file */
      }
    }
  }
  return res;
}

// ---------------------------------------------------------------------------
// Incremental transcript parsing. Transcripts are append-only JSONL and a
// busy week easily adds up to gigabytes, so re-reading every file on each
// 60 s tick kept a core busy. Each file's usage entries are parsed once and
// cached; later ticks read only the bytes appended since the last pass.
// ---------------------------------------------------------------------------
type LogEntry = { id: string; ts: number; tokens: number; cost: number };

type FileCache = {
  size: number;
  mtime: number;
  offset: number; // byte offset just past the last complete line parsed
  entries: LogEntry[]; // entries from complete lines only
  tail: LogEntry[]; // entries from a trailing line without "\n" yet
};

// Keyed by absolute file path, so profiles sharing nothing never collide.
const fileCaches = new Map<string, FileCache>();

function entryFromLine(line: string): LogEntry | null {
  if (!line) return null;
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (e?.type !== "assistant" || !e?.message?.usage) return null;
  const u = e.message.usage as Record<string, unknown>;
  const model = (e.message.model as string) || "";
  return {
    id: e.requestId || e.message.id || "",
    ts: e.timestamp ? Date.parse(e.timestamp) : NaN,
    tokens:
      num(u.input_tokens, 0) +
      num(u.output_tokens, 0) +
      num(u.cache_creation_input_tokens, 0) +
      num(u.cache_read_input_tokens, 0),
    cost: typeof e.costUSD === "number" ? e.costUSD : computeCost(u, model),
  };
}

function parseChunk(text: string, into: LogEntry[]): void {
  for (const line of text.split("\n")) {
    const entry = entryFromLine(line);
    if (entry) into.push(entry);
  }
}

/** Usage entries of one transcript, reading only what changed since the
 *  last call. Returns null when the file can't be read. */
async function readEntries(path: string, size: number, mtime: number): Promise<FileCache | null> {
  const cached = fileCaches.get(path);
  if (cached && cached.size === size && cached.mtime === mtime) return cached;

  let fh;
  try {
    fh = await open(path, "r");
  } catch {
    return null;
  }
  try {
    let start = 0;
    let entries: LogEntry[] = [];
    // Append-only growth: continue from the last complete line, after
    // checking the byte before it is still a newline. Anything else
    // (truncation, rewrite) falls back to a full re-parse.
    if (cached && size >= cached.offset && cached.offset > 0) {
      const probe = Buffer.alloc(1);
      const { bytesRead } = await fh.read(probe, 0, 1, cached.offset - 1);
      if (bytesRead === 1 && probe[0] === 0x0a) {
        start = cached.offset;
        // Copy: an overlapping getLogStats call may be appending to the same cache.
        entries = cached.entries.slice();
      }
    }

    const len = size - start;
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const { bytesRead } = await fh.read(buf, got, len - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const data = got === len ? buf : buf.subarray(0, got);

    // Split at the last newline byte; UTF-8 never uses 0x0a inside a
    // multi-byte sequence, so both halves decode cleanly.
    const lastNl = data.lastIndexOf(0x0a);
    const complete = lastNl >= 0 ? data.subarray(0, lastNl + 1) : data.subarray(0, 0);
    const rest = lastNl >= 0 ? data.subarray(lastNl + 1) : data;

    parseChunk(complete.toString("utf8"), entries);
    const tail: LogEntry[] = [];
    parseChunk(rest.toString("utf8"), tail);

    const next: FileCache = {
      size: start + got,
      mtime,
      offset: start + complete.length,
      entries,
      tail,
    };
    fileCaches.set(path, next);
    return next;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

function* allEntries(c: FileCache): Generator<LogEntry> {
  yield* c.entries;
  yield* c.tail;
}

export async function getLogStats(force = false, configDir?: string): Promise<LogStats> {
  const now = Date.now();
  const key = configDir ?? defaultConfigDir();
  const logCache = logCaches.get(key);
  if (!force && logCache && now - logCache.at < LOG_TTL_MS) {
    return logCache.data;
  }

  const out: LogStats = {
    todayTokens: 0,
    todayCost: 0,
    weekTokens: 0,
    weekCost: 0,
    sessionTokens: 0,
    sessionCost: 0,
    burnTokensPerMin: 0,
    ok: true,
  };

  const files = await listJsonl(projectsDir(key));
  if (files.length === 0) {
    // Could be "no logs yet" or "dir missing"; treat missing dir as not-ok.
    let dirExists = true;
    try {
      await stat(projectsDir(key));
    } catch {
      dirExists = false;
    }
    out.ok = dirExists;
    logCaches.set(key, { at: now, data: out });
    return out;
  }

  files.sort((a, b) => b.mtime - a.mtime); // newest first
  const sessionPath = files[0].path; // most-recently-active conversation
  const todayStr = new Date().toDateString();
  const startOfWeekMs = now - 7 * 86400 * 1000; // rolling 7-day window

  const seenToday = new Set<string>();
  const seenWeek = new Set<string>();
  const seenSession = new Set<string>();
  const seenDay = new Set<string>();
  const seenRecent = new Set<string>();
  const perDay: Record<string, DayStat> = {};
  // Token velocity window, same idea as ccusage's burn rate: precise and
  // instant, unlike the API's integer utilization percent.
  const recentStartMs = now - 30 * 60_000;
  let recentTokens = 0;

  const visited = new Set<string>();
  for (const f of files) {
    // We need files touched within the last 7 days (covers today + week);
    // always read the session file regardless of when it was last touched.
    if (f.mtime < startOfWeekMs && f.path !== sessionPath) continue;

    const parsed = await readEntries(f.path, f.size, f.mtime);
    if (!parsed) continue;
    visited.add(f.path);

    for (const entry of allEntries(parsed)) {
      const key = entry.id;
      const tokens = entry.tokens;
      const cost = entry.cost;
      const ts = entry.ts;
      if (!Number.isNaN(ts)) {
        const day = dayKey(ts);
        const kd = "d:" + day + ":" + key;
        if (!key || !seenDay.has(kd)) {
          if (key) seenDay.add(kd);
          const d = (perDay[day] ??= { tokens: 0, cost: 0 });
          d.tokens += tokens;
          d.cost += cost;
        }
      }
      const isToday = !Number.isNaN(ts) && new Date(ts).toDateString() === todayStr;
      if (isToday) {
        const k = "t:" + key;
        if (!key || !seenToday.has(k)) {
          if (key) seenToday.add(k);
          out.todayTokens += tokens;
          out.todayCost += cost;
        }
      }

      if (!Number.isNaN(ts) && ts >= recentStartMs) {
        const k = "r:" + key;
        if (!key || !seenRecent.has(k)) {
          if (key) seenRecent.add(k);
          recentTokens += tokens;
        }
      }

      const isThisWeek = !Number.isNaN(ts) && ts >= startOfWeekMs;
      if (isThisWeek) {
        const k = "w:" + key;
        if (!key || !seenWeek.has(k)) {
          if (key) seenWeek.add(k);
          out.weekTokens += tokens;
          out.weekCost += cost;
        }
      }

      if (f.path === sessionPath) {
        const k = "s:" + key;
        if (!key || !seenSession.has(k)) {
          if (key) seenSession.add(k);
          out.sessionTokens += tokens;
          out.sessionCost += cost;
        }
      }
    }
  }

  // Drop parsed files of this profile that aged out of the window or vanished,
  // so the cache stays bounded to what the next tick will read again.
  const root = projectsDir(key) + sep;
  for (const path of fileCaches.keys()) {
    if (path.startsWith(root) && !visited.has(path)) fileCaches.delete(path);
  }

  // Persist per-day totals so charts survive Claude Code pruning old logs.
  writeHistory(key, mergeHistory(readHistory(key), perDay, dayKey(startOfWeekMs)));

  out.burnTokensPerMin = Math.round(recentTokens / 30);
  logCaches.set(key, { at: now, data: out });
  return out;
}

export function fmtTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "K";
  return String(Math.round(n));
}

export function fmtCost(n: number): string {
  if (n >= 1000) return "$" + (n / 1000).toFixed(1) + "k";
  if (n >= 100) return "$" + n.toFixed(0);
  if (n >= 10) return "$" + n.toFixed(1);
  return "$" + n.toFixed(2);
}

// ---------------------------------------------------------------------------
// Burn rate: %/hour on the five-hour window. Utilization is an integer percent
// that ticks up every few minutes at best, so the samples are persisted in
// ~/.claude-usage — plugin restarts (updates, Stream Deck restarts) would
// otherwise reset the measurement right when the user is watching it.
// ---------------------------------------------------------------------------
const burnSamples = new Map<string, { at: number; pct: number }[]>();

function burnPath(key: string): string {
  const h = createHash("sha256").update(key).digest("hex").slice(0, 8);
  return join(dataDir(), `burn-${h}.json`);
}

/** In-memory samples for a key, seeded from disk on first touch. */
function samplesFor(key: string, now: number): { at: number; pct: number }[] {
  let s = burnSamples.get(key);
  if (!s) {
    try {
      const j = JSON.parse(readFileSync(burnPath(key), "utf8"));
      s = Array.isArray(j)
        ? j.filter((x) => typeof x?.at === "number" && typeof x?.pct === "number")
        : [];
    } catch {
      s = [];
    }
    while (s.length && now - s[0].at > BURN_WINDOW_MS) s.shift();
    burnSamples.set(key, s);
  }
  return s;
}
const BURN_WINDOW_MS = 30 * 60_000;
// The shortest gap worth measuring a slope across; below it one large turn
// reads as an implausible rate.
const BURN_MIN_GAP_MS = 120_000;
// Utilization is a slow-moving integer, so back-to-back polls are usually
// flat even mid-burn. Only a stretch this long with no climb means idle.
const BURN_IDLE_MS = 5 * 60_000;

export function recordBurnSample(key: string, pct: unknown, now = Date.now()): void {
  if (typeof pct !== "number") return;
  const s = samplesFor(key, now);
  const last = s[s.length - 1];
  // A falling reading is the window turning over; everything before it
  // describes a window that no longer exists.
  if (last && pct < last.pct) s.length = 0;
  s.push({ at: now, pct });
  while (s.length && now - s[0].at > BURN_WINDOW_MS) s.shift();
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(burnPath(key), JSON.stringify(s));
  } catch {
    /* persistence is best-effort; the in-memory copy still works */
  }
}

/** Whole %/hour, or null when idle or there's not enough data yet. */
export function burnRate(key: string, now = Date.now()): number | null {
  const s = samplesFor(key, now);
  const last = s[s.length - 1];
  const first = s[0];
  if (!last || last === first) return null;
  // When did utilization last climb? A single flat poll is normal mid-burn
  // (the API reports whole percents); only a long flat stretch means the
  // session went idle — without this the slope keeps decaying for half an
  // hour after a session ends.
  let riseAt = 0;
  for (let i = 1; i < s.length; i++) if (s[i].pct > s[i - 1].pct) riseAt = s[i].at;
  if (!riseAt || now - riseAt > BURN_IDLE_MS) return null;
  if (last.at - first.at < BURN_MIN_GAP_MS) return null;
  const delta = last.pct - first.pct;
  const elapsedH = (last.at - first.at) / 3_600_000;
  if (delta <= 0 || elapsedH <= 0) return null;
  const rate = delta / elapsedH;
  return rate < 1 ? null : Math.round(rate);
}

/** "full ~2h 10m" projection from the current pct and rate; "" when unknowable. */
export function burnNote(pct: number | null, rate: number | null): string {
  if (pct == null || rate == null || rate <= 0 || pct >= 100) return "";
  const mins = Math.round(((100 - pct) / rate) * 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return "full ~" + (h > 0 ? `${h}h ${m}m` : `${m}m`);
}

// ---------------------------------------------------------------------------
// Daily history: per-day token/cost totals persisted outside the transcripts,
// so charts survive Claude Code pruning old JSONL files. One small JSON per
// profile in ~/.claude-usage/.
// ---------------------------------------------------------------------------
export type DayStat = { tokens: number; cost: number };
const HISTORY_CAP_DAYS = 400;

export function dataDir(home = homedir()): string {
  // Overridable so tests don't touch the real per-user data.
  return process.env.CLAUDE_USAGE_DATA_DIR || join(home, ".claude-usage");
}

function historyPath(configDir: string): string {
  // Hash keeps one file per profile without leaking the path into a filename.
  const h = createHash("sha256").update(configDir).digest("hex").slice(0, 8);
  return join(dataDir(), `history-${h}.json`);
}

export function readHistory(configDir: string): Record<string, DayStat> {
  try {
    const j = JSON.parse(readFileSync(historyPath(configDir), "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}

/** Merge freshly-scanned days into the stored ones.
 *  Days inside the scan window are authoritative (the scan saw every file that
 *  feeds them); older days can only be partial re-reads of one session file,
 *  so those never shrink a stored total. */
export function mergeHistory(
  existing: Record<string, DayStat>,
  fresh: Record<string, DayStat>,
  windowStartDay: string,
): Record<string, DayStat> {
  const out: Record<string, DayStat> = { ...existing };
  for (const [day, v] of Object.entries(fresh)) {
    const old = out[day];
    out[day] =
      day >= windowStartDay || !old
        ? v
        : { tokens: Math.max(old.tokens, v.tokens), cost: Math.max(old.cost, v.cost) };
  }
  const days = Object.keys(out).sort();
  while (days.length > HISTORY_CAP_DAYS) delete out[days.shift()!];
  return out;
}

function writeHistory(configDir: string, days: Record<string, DayStat>): void {
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(historyPath(configDir), JSON.stringify(days));
  } catch {
    /* history is best-effort */
  }
}

export function dayKey(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Last `n` days (oldest first, today last) from a history map. */
export function lastDays(
  history: Record<string, DayStat>,
  n: number,
  now = Date.now(),
): DayStat[] {
  const out: DayStat[] = [];
  for (let i = n - 1; i >= 0; i--) {
    out.push(history[dayKey(now - i * 86400_000)] ?? { tokens: 0, cost: 0 });
  }
  return out;
}

// ---------------------------------------------------------------------------
// stats.json export: everything the keys know, written once per poll for
// external consumers (OBS overlays, scripts). Best-effort by design.
// ---------------------------------------------------------------------------
export function writeStatsExport(
  entries: {
    profile: string;
    displayName?: string;
    usage: UsageData | null;
    stats: LogStats | null;
    burnRatePerHour: number | null;
  }[],
): void {
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(
      join(dataDir(), "stats.json"),
      JSON.stringify({ generatedAt: new Date().toISOString(), profiles: entries }, null, 2),
    );
  } catch {
    /* export is best-effort */
  }
}

// Sparkline stat face: label on top, today's value big, a 7-bar week strip
// below it, scope note at the bottom. Bars normalize to the busiest day so the
// strip always uses its full height; zero days keep a 2px floor so the week's
// shape stays readable.
export function svgSpark(opts: {
  label: string;
  value: string;
  sub: string;
  bars: number[];
  accent: string;
  stale: boolean;
  bg?: string; // per-key background override; default is the built-in dark
  fg?: string; // value/number color override; default white/bright
  muted?: string; // label/sub color override; default the built-in grays
}): string {
  const size = 144;
  const cx = 72;
  const noteFill = opts.stale ? "#f59e0b" : opts.muted || "#9ca3af";
  const n = Math.max(1, opts.bars.length);
  const max = Math.max(...opts.bars, 1);
  const areaW = 108;
  const areaH = 30;
  const baseY = 116;
  const gap = 4;
  const barW = (areaW - gap * (n - 1)) / n;
  const x0 = cx - areaW / 2;
  const bars = opts.bars
    .map((v, i) => {
      const h = Math.max(2, Math.round((v / max) * areaH));
      const x = (x0 + i * (barW + gap)).toFixed(1);
      // Today (last bar) in the accent, the rest dimmed to keep focus.
      const fill = i === n - 1 ? opts.accent : "#4b5563";
      return `<rect x="${x}" y="${baseY - h}" width="${barW.toFixed(1)}" height="${h}" rx="1.5" fill="${fill}"/>`;
    })
    .join("");
  // Same tile chrome as svgStat (rounded #0f1216, Arial, accent underline) so a
  // chart key sits next to a stat key as one family.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" rx="20" fill="${opts.bg || "#0f1216"}"/>
  <text x="${cx}" y="30" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="17" font-weight="700" fill="${opts.muted || "#e5e7eb"}">${esc(opts.label)}</text>
  <rect x="${cx - 16}" y="38" width="32" height="3" rx="1.5" fill="${opts.accent}"/>
  <text x="${cx}" y="72" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="30" font-weight="800" fill="${opts.fg || "#ffffff"}">${esc(opts.value)}</text>
  ${bars}
  <text x="${cx}" y="136" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="14" fill="${noteFill}">${esc(opts.sub)}</text>
</svg>`;
}

// Big face for the carousel: icon + label on top in the face's signature
// accent, huge % centered (colored by the warn/crit thresholds), a slim
// progress bar, reset countdown below, page dots at the bottom. The accent
// gives each window its own identity; the % and bar keep the semantic
// green/amber/red so "how close to the limit" never changes meaning.
export type FaceIcon = "clock" | "calendar" | "badge" | "model";

/** The plugin's signature color, worn by the badge face. */
export const BADGE_COLOR = "#d97757";

function iconMarkup(icon: FaceIcon, x: number, y: number, sizePx: number, stroke: string): string {
  // Icons drawn on a 16x16 grid, scaled to sizePx, stroke-only for crispness.
  const s = sizePx / 16;
  // The badge is a fixed signature mark, not a face accent: it keeps its color.
  const col = icon === "badge" ? BADGE_COLOR : stroke;
  const g = (inner: string, attrs = `fill="none" stroke="${col}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`) =>
    `<g transform="translate(${x} ${y}) scale(${s})" ${attrs}>${inner}</g>`;
  if (icon === "clock") {
    return g(`<circle cx="8" cy="8" r="6.5"/><path d="M8 4.5V8l2.6 1.8"/>`);
  }
  if (icon === "badge") {
    // A speedometer — this plugin is a usage meter, so the dial says what the
    // key is without borrowing anyone's branding. Just the sweep, the needle
    // and its pivot: tick marks crowded the arc shut at key size. The stroke
    // thins as the mark grows, or the big badge face turns into a blob.
    const w = sizePx > 40 ? 1.5 : 2;
    return g(
      `<path d="M2.74 11.12A5.6 5.6 0 1 1 13.26 11.12"/><path d="M8.0 9.2L10.47 5.68"/>` +
        `<circle cx="8.0" cy="9.2" r="${w * 0.85}" fill="${col}" stroke="none"/>`,
      `fill="none" stroke="${col}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"`,
    );
  }
  if (icon === "model") {
    // A chip: the per-model weekly limit is the one tied to the model itself.
    return g(
      `<rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/>` +
        `<path d="M6.5 1.5v2M9.5 1.5v2M6.5 12.5v2M9.5 12.5v2M1.5 6.5h2M1.5 9.5h2M12.5 6.5h2M12.5 9.5h2"/>`,
    );
  }
  // calendar: body, binder tabs, header line
  return g(
    `<rect x="1.5" y="3" width="13" height="11.5" rx="2"/><path d="M5 1.5v3M11 1.5v3M1.5 7h13"/>`,
  );
}

// The carousel's page-dot strip, shared by every carousel face so the dots
// never drift apart between them.
function pageDots(
  face: number | undefined,
  faces: number | undefined,
  accent: string,
  cx: number,
  cy = 138,
  gap = 14,
  r = 3.5,
): string {
  if (!faces || faces <= 1) return "";
  const x0 = cx - ((faces - 1) * gap) / 2;
  let out = "";
  for (let i = 0; i < faces; i++) {
    out += `<circle cx="${x0 + i * gap}" cy="${cy}" r="${r}" fill="${i === (face ?? 0) ? accent : "#4b5563"}"/>`;
  }
  return out;
}

export function svgBig(opts: {
  label: string;
  pct: number | null;
  note: string;
  col: string;
  stale: boolean;
  bg?: string; // per-key background override; default is the built-in dark
  fg?: string; // value/number color override; default white/bright
  muted?: string; // label/sub color override; default the built-in grays
  face?: number;
  faces?: number;
  accent?: string; // signature color of this face (label, icon, active dot)
  icon?: FaceIcon;
  noteCol?: string; // countdown tint (family shade); stale amber still wins
}): string {
  const size = 144;
  const cx = 72;
  const accent = opts.accent || "#9ca3af";
  const pctNum = opts.pct == null ? "--" : `${Math.round(opts.pct)}`;
  // "100" steps down so the number never touches the key edges.
  const pctSize = pctNum.length >= 3 ? 42 : 48;
  const symSize = Math.round(pctSize * 0.5); // % symbol reads as a unit, not a digit
  const pctBaseline = 80;
  const noteFill = opts.stale ? "#f59e0b" : opts.noteCol || "#e5e7eb";
  // Fit label and note by estimated width so wide strings ("open Claude")
  // shrink instead of overflowing; the 1.08 covers wider host fonts. The
  // header reserves room for the face icon beside the label when present.
  const iconSize = 17;
  const iconGap = 6;
  const headerAvail = opts.icon ? 132 - iconSize - iconGap : 132;
  let labelSize = 22;
  while (labelSize > 12 && textWidthEm(opts.label) * labelSize * 1.08 > headerAvail) labelSize -= 1;
  let noteSize = 25;
  while (noteSize > 13 && textWidthEm(opts.note) * noteSize * 1.08 > 132) noteSize -= 1;

  // Header: icon + label rendered as one centered group, both in the accent.
  let header: string;
  if (opts.icon) {
    const labelWpx = textWidthEm(opts.label) * labelSize;
    const startX = cx - (labelWpx + iconSize + iconGap) / 2;
    const iconY = 26 - labelSize * 0.36 - iconSize / 2; // optical middle of the cap height
    header =
      iconMarkup(opts.icon, startX, iconY, iconSize, accent) +
      `<text x="${startX + iconSize + iconGap}" y="26" text-anchor="start" font-family="Arial, Helvetica, sans-serif" font-size="${labelSize}" font-weight="700" fill="${accent}">${esc(opts.label)}</text>`;
  } else {
    header = `<text x="${cx}" y="26" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${labelSize}" font-weight="700" fill="${accent}">${esc(opts.label)}</text>`;
  }

  const dots = pageDots(opts.face, opts.faces, accent, cx);

  // Slim progress bar between the % and the countdown: dark track always
  // visible, colored fill proportional to the percentage. rx stays smaller
  // than half the fill height so tiny fills (<7 units wide) still render.
  const barX = 22;
  const barW = size - 2 * barX; // 100
  const barY = 92;
  const barH = 14;
  const p = opts.pct == null ? 0 : Math.max(0, Math.min(100, opts.pct));
  const fillW = (p / 100) * barW;
  const bar =
    `<rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="${barH / 2}" fill="#2a313d"/>` +
    (fillW > 0
      ? `<rect x="${barX}" y="${barY}" width="${fillW.toFixed(1)}" height="${barH}" rx="${barH / 2}" fill="${opts.col}"/>`
      : "");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" rx="20" fill="${opts.bg || "#0f1216"}"/>
  ${header}
  <text x="${cx}" y="${pctBaseline}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${pctSize}" font-weight="800" fill="${opts.col}">${esc(pctNum)}${opts.pct == null ? "" : `<tspan font-size="${symSize}" font-weight="700">%</tspan>`}</text>
  ${bar}
  <text x="${cx}" y="${opts.faces && opts.faces > 1 ? 129 : 131}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${noteSize}" font-weight="700" fill="${noteFill}">${esc(opts.note)}</text>
  ${dots}
</svg>`;
}

// ---------------------------------------------------------------------------
// Carousel faces
//
// A carousel key rotates through a list of faces the user picks and orders.
// Everything here is pure — which faces a key shows, where it starts, how long
// each one holds — so the rendering side stays a thin wrapper over it.

export type CarouselSettings = {
  faceOrder?: string; // faces to show, in order (comma-separated ids)
  carouselStart?: string; // id of the face shown on load
  carouselSec?: number; // seconds between switches; 0 = never
  carouselAuto?: boolean; // false disables auto-rotate; key press still switches
  badgeSec?: number; // seconds the badge holds; overrides carouselSec
};

export type Face = {
  id: string; // stable key used in the face order and in settings
  metric: string; // "" for the badge, which reads no metric
  label: string;
  accent: string;
  pctCol: string;
  noteCol: string;
  icon: FaceIcon;
};

export const FACES: Face[] = [
  // Fuchsia vs sky vs indigo: far enough apart in hue that the windows never
  // blur together on the small LCD (violet vs sky proved too close side by side).
  { id: "session", metric: "session", label: "5 HOURS", accent: "#e879f9", pctCol: "#f0abfc", noteCol: "#f5d0fe", icon: "clock" }, // fuchsia family
  { id: "weekly", metric: "weekly", label: "WEEKLY", accent: "#38bdf8", pctCol: "#7dd3fc", noteCol: "#bae6fd", icon: "calendar" }, // sky family
  { id: "model_weekly", metric: "model_weekly", label: "MODEL", accent: "#818cf8", pctCol: "#a5b4fc", noteCol: "#c7d2fe", icon: "model" }, // indigo family
  { id: "badge", metric: "", label: "BADGE", accent: BADGE_COLOR, pctCol: BADGE_COLOR, noteCol: BADGE_COLOR, icon: "badge" },
];

// Absent/empty face order = the original pairing, which is what every key
// configured before this setting existed should keep doing.
export const DEFAULT_FACE_ORDER = ["session", "weekly"];

/** The faces this key rotates through, in order. */
export function faceOrder(s: CarouselSettings): Face[] {
  const raw = (s.faceOrder || "").trim();
  const ids = raw ? raw.split(",").map((t) => t.trim()).filter(Boolean) : DEFAULT_FACE_ORDER;
  const seen = new Set<string>();
  const out = ids
    .filter((id) => !seen.has(id) && seen.add(id)) // ignore accidental repeats
    .map((id) => FACES.find((f) => f.id === id))
    .filter((f): f is Face => !!f);
  // Only reachable when every id is unknown — a face removed in a later
  // version, or a hand-edited setting. Unticking every face in the inspector
  // stores "" instead, which took the default pairing above.
  return out.length ? out : [FACES[0]];
}

/** The face a key starts on when it appears — an index into its own order.
 *  With auto-rotate off this pins the key to one window for good, so two keys
 *  side by side can hold the 5-hour and the weekly face permanently without
 *  needing a second action type. */
export function startFace(s: CarouselSettings): number {
  const order = faceOrder(s);
  const i = order.findIndex((f) => f.id === s.carouselStart);
  return i < 0 ? 0 : i; // a face that was switched off falls back to the first
}

/** How many faces this key rotates through. */
export function faceCount(s: CarouselSettings): number {
  return faceOrder(s).length;
}

/** Auto-rotate is on unless the checkbox is off or the interval is dialled to
 *  0 — the slider's own "never switch" position, for pinning a key to one face
 *  without hunting for the checkbox. */
export function carouselAuto(s: CarouselSettings): boolean {
  if (numOr(s.carouselSec, 10) === 0) return false;
  return String(s.carouselAuto) !== "false"; // default on; sdpi may store bool or string
}

/** Seconds a face stays up. The badge is a quick signature between the
 *  numbers, so its dwell time overrides the carousel interval; every other
 *  face uses the interval. */
export function faceSec(s: CarouselSettings, face: number): number {
  const f = faceOrder(s)[face];
  const sec = f?.id === "badge" ? numOr(s.badgeSec, 3) : numOr(s.carouselSec, 10);
  return Math.min(3600, Math.max(1, sec));
}

/** A finite number from a setting, else the fallback. sdpi may hand back
 *  strings, so "8" has to count as 8. */
function numOr(v: unknown, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

// The carousel's badge face: a mark filling the key, so a glance at the deck
// says what this key is. No number, no bar — the numbers get their own faces;
// this one is the signature. Keeps the page dots so the rotation still reads as
// a carousel. `image` swaps the built-in gauge for the user's own picture.
export function svgBadge(opts: {
  bg?: string;
  face?: number;
  faces?: number;
  label?: string; // optional caption under the mark; empty = mark alone
  labelCol?: string;
  image?: string; // data: URI of a user-supplied image, drawn instead of the gauge
}): string {
  const size = 144;
  const cx = 72;
  const cap = (opts.label || "").trim();
  const art = cap ? 74 : 86;
  // Centered on the key, nudged up off the page dots; with a caption it lifts
  // further to leave the caption its own room.
  const artY = cap ? 26 : Math.round((144 - art) / 2) - 6;
  const dots = pageDots(opts.face, opts.faces, BADGE_COLOR, cx);
  const caption = cap
    ? `<text x="${cx}" y="122" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" fill="${opts.labelCol || BADGE_COLOR}">${esc(cap)}</text>`
    : "";
  // A custom image gets more of the key than the line icon does, and is fitted
  // whole (never cropped) so tall and wide pictures both survive.
  let artwork: string;
  if (opts.image) {
    const box = cap ? 82 : 100;
    const y = cap ? 16 : Math.round((144 - box) / 2) - 5;
    artwork = `<image href="${esc(opts.image)}" x="${cx - box / 2}" y="${y}" width="${box}" height="${box}" preserveAspectRatio="xMidYMid meet"/>`;
  } else {
    artwork = iconMarkup("badge", cx - art / 2, artY, art, BADGE_COLOR);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" rx="20" fill="${opts.bg || "#0f1216"}"/>
  ${artwork}
  ${caption}
  ${dots}
</svg>`;
}

// Stat tile: label on top, big value centered, scope subtitle below. No ring.
export function svgStat(opts: {
  label: string;
  value: string;
  sub: string;
  accent: string;
  stale: boolean;
  bg?: string; // per-key background override; default is the built-in dark
  fg?: string; // value/number color override; default white/bright
  muted?: string; // label/sub color override; default the built-in grays
}): string {
  const size = 144;
  const cx = 72;
  const len = opts.value.length;
  const valSize = len <= 4 ? 40 : len === 5 ? 34 : 28;
  const valBaseline = 82 + Math.round((40 - valSize) * 0.2);
  const noteFill = opts.stale ? "#f59e0b" : opts.muted || "#9ca3af";
  // Fit a custom title to the tile by width, mirroring svgKey, so a long override
  // doesn't overflow the canvas; the built-in "Tokens" / "Cost" stay at 18.
  let labelSize = 18;
  const labelW = textWidthEm(opts.label);
  while (labelSize > 12 && labelW * labelSize > 130) labelSize -= 1;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" rx="20" fill="${opts.bg || "#0f1216"}"/>
  <text x="${cx}" y="34" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${labelSize}" font-weight="700" fill="${opts.muted || "#e5e7eb"}">${esc(opts.label)}</text>
  <rect x="${cx - 16}" y="42" width="32" height="3" rx="1.5" fill="${opts.accent}"/>
  <text x="${cx}" y="${valBaseline}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${valSize}" font-weight="800" fill="${opts.fg || "#ffffff"}">${esc(opts.value)}</text>
  <text x="${cx}" y="120" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="16" fill="${noteFill}">${esc(opts.sub)}</text>
</svg>`;
}

/** Stream Deck + touch-strip slot (200x100): label + big value on the left, a
 *  ring gauge or 7-day bars on the right. One drawing owns the whole slot via
 *  a full-canvas pixmap layout, so the strip shares the keys' design language
 *  instead of the stock $B1 template. */
export function svgDial(opts: {
  label: string;
  value: string;
  sub: string;
  pct: number | null; // ring fill 0-100; ring is hidden when `bars` is set
  col: string; // ring arc — semantic green/amber/red for the limit metrics
  accent: string; // metric identity: hairline, tick, icon, bars
  icon?: FaceIcon;
  bars?: number[]; // 7-day mini chart replaces the ring (log metrics)
  stale: boolean;
  bg?: string; // per-key background override; default is the built-in dark
  fg?: string; // value/number color override; default white/bright
  muted?: string; // label/sub color override; default the built-in grays
}): string {
  const W = 200;
  const H = 100;
  let right = "";
  if (opts.bars && opts.bars.length) {
    const n = opts.bars.length;
    const areaX = 118;
    const areaW = 72;
    const baseY = 82;
    const maxH = 44;
    const gap = 4;
    const barW = (areaW - gap * (n - 1)) / n;
    const max = Math.max(...opts.bars, 1);
    right = opts.bars
      .map((v, i) => {
        const h = Math.max(2, Math.round((v / max) * maxH));
        const x = areaX + i * (barW + gap);
        // Today (last bar) carries the full accent; history sits back at 40%.
        return `<rect x="${x.toFixed(1)}" y="${baseY - h}" width="${barW.toFixed(1)}" height="${h}" rx="2" fill="${opts.accent}" opacity="${i === n - 1 ? 1 : 0.4}"/>`;
      })
      .join("\n  ");
  } else {
    const cx = 154;
    const cy = 50;
    const r = 32;
    const sw = 8;
    const circ = 2 * Math.PI * r;
    const p = opts.pct == null ? 0 : Math.max(0, Math.min(100, opts.pct));
    const dash = (p / 100) * circ;
    const icon = opts.icon ? iconMarkup(opts.icon, cx - 9, cy - 9, 18, opts.accent) : "";
    right = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#262626" stroke-width="${sw}"/>
  <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${opts.col}" stroke-width="${sw}" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${(circ - dash).toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>
  ${icon}`;
  }
  const len = opts.value.length;
  const valSize = len <= 4 ? 32 : len <= 6 ? 26 : 21;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="${opts.bg || "#0f0f0f"}"/>
  <text x="14" y="25" font-family="Arial, Helvetica, sans-serif" font-size="11" font-weight="700" letter-spacing="2" fill="${opts.muted || "#8b93a3"}">${esc(opts.label.slice(0, 14).toUpperCase())}</text>
  <rect x="14" y="31" width="20" height="2.5" rx="1.25" fill="${opts.accent}"/>
  <text x="14" y="66" font-family="Arial, Helvetica, sans-serif" font-size="${valSize}" font-weight="800" fill="${opts.fg || "#ffffff"}">${esc(opts.value)}</text>
  <text x="14" y="88" font-family="Arial, Helvetica, sans-serif" font-size="12" fill="${opts.stale ? "#f59e0b" : opts.muted || "#9ca3af"}">${esc(opts.sub)}</text>
  ${right}
  ${opts.stale ? `<circle cx="190" cy="11" r="3.5" fill="#f59e0b"/>` : ""}
</svg>`;
}

// ---------------------------------------------------------------------------
// Stream Deck Neo infobar
//
// The strip under the Neo's keys: 232x50 and no input. One full-size pixmap
// owns it (layouts/infobar.json), drawn here so the strip carries the key
// carousel's faces. The carousel's badge slot becomes a summary there: the
// width fits every window at once, which a key never could.

export type InfobarSettings = {
  infoIcon?: boolean; // face icon beside the label
  infoBar?: boolean; // progress bar
  infoCountdown?: boolean; // time until the window resets
  infoDots?: boolean; // carousel page dots
  infoSumSession?: boolean; // windows the summary face lays out side by side
  infoSumWeekly?: boolean;
  infoSumModel?: boolean; // the model window is opt-in
};

/** Which parts of an infobar face are drawn. */
export type InfobarShow = { icon: boolean; bar: boolean; countdown: boolean; dots: boolean };

/** A checkbox setting: unset keeps the default; sdpi may hand back "false". */
function flag(v: unknown, d: boolean): boolean {
  return v == null || v === "" ? d : String(v) !== "false";
}

export function infobarShow(s: InfobarSettings): InfobarShow {
  return {
    icon: flag(s.infoIcon, true),
    bar: flag(s.infoBar, true),
    countdown: flag(s.infoCountdown, true),
    dots: flag(s.infoDots, true),
  };
}

/** The windows the summary face lays out, in FACES order. */
export function summaryFaces(s: InfobarSettings): Face[] {
  const want: Record<string, boolean> = {
    session: flag(s.infoSumSession, true),
    weekly: flag(s.infoSumWeekly, true),
    model_weekly: flag(s.infoSumModel, false),
  };
  return FACES.filter((f) => want[f.id]);
}

/** The strip can't flash, so a window crossing Red pulls the carousel to its
 *  face instead. Every number face in the rotation is checked, not just the one
 *  on screen — the point is to surface the window that isn't showing. Fires
 *  once per crossing (the latch re-arms when the window drops below Red) and
 *  returns the face to jump to, or null. */
export function alertJump(
  order: Face[],
  pcts: Record<string, number | null>,
  crit: number,
  latch: Map<string, boolean>,
  prefix: string,
): number | null {
  let jump: number | null = null;
  order.forEach((f, i) => {
    if (!f.metric) return; // the badge reads no window
    const k = prefix + f.metric;
    const pct = pcts[f.metric];
    const above = pct != null && pct >= crit;
    if (above && !latch.get(k) && jump == null) jump = i;
    latch.set(k, above);
  });
  return jump;
}

/** Seconds a jumped-to face holds before the rotation resumes: one interval.
 *  The slider's "never" (0) would otherwise make it a blink. */
export function jumpHoldSec(s: CarouselSettings): number {
  const sec = numOr(s.carouselSec, 10);
  return sec > 0 ? Math.min(3600, Math.max(1, sec)) : 10;
}

// Page dots ride the top-right corner, last dot at x=220.
const INFOBAR_DOT_GAP = 8;
function infobarDots(face: number | undefined, faces: number | undefined, accent: string): string {
  const n = faces ?? 0;
  return pageDots(face, faces, accent, 220 - ((n - 1) * INFOBAR_DOT_GAP) / 2, 10, INFOBAR_DOT_GAP, 2);
}
/** Where text on the right has to stop so it never runs into the dots. */
function infobarTextEnd(dots: string, faces: number | undefined): number {
  return dots ? 220 - ((faces ?? 1) - 1) * INFOBAR_DOT_GAP - 8 : 224;
}

/** A number face: the % on the left; label, bar and countdown on the right. */
export function svgInfobar(opts: {
  label: string;
  pct: number | null;
  note: string;
  col: string;
  stale: boolean;
  bg?: string;
  face?: number;
  faces?: number;
  accent?: string;
  icon?: FaceIcon;
  noteCol?: string;
  show: InfobarShow;
}): string {
  const accent = opts.accent || "#9ca3af";
  const pctNum = opts.pct == null ? "--" : `${Math.round(opts.pct)}`;
  const pctSize = pctNum.length >= 3 ? 30 : 34; // "100" steps down to stay clear of the right column
  const x0 = 84;
  const barW = 224 - x0;
  const dots = opts.show.dots ? infobarDots(opts.face, opts.faces, accent) : "";
  const icon = opts.show.icon && opts.icon ? iconMarkup(opts.icon, x0, 4, 12, accent) : "";
  const labelX = icon ? x0 + 16 : x0;
  // 1.5px of letter-spacing per glyph on top of the estimated advance width.
  const labelAvail = infobarTextEnd(dots, opts.faces) - labelX;
  let labelSize = 11;
  while (labelSize > 8 && textWidthEm(opts.label) * labelSize * 1.08 + opts.label.length * 1.5 > labelAvail) labelSize -= 1;
  let noteSize = 12;
  while (noteSize > 9 && textWidthEm(opts.note) * noteSize * 1.08 > barW) noteSize -= 1;

  const p = opts.pct == null ? 0 : Math.max(0, Math.min(100, opts.pct));
  const fillW = (p / 100) * barW;
  const bar = opts.show.bar
    ? `<rect x="${x0}" y="21" width="${barW}" height="8" rx="4" fill="#2a313d"/>` +
      (fillW > 0 ? `<rect x="${x0}" y="21" width="${fillW.toFixed(1)}" height="8" rx="4" fill="${opts.col}"/>` : "")
    : "";
  const note =
    opts.show.countdown && opts.note
      ? `<text x="${x0}" y="44" font-family="Arial, Helvetica, sans-serif" font-size="${noteSize}" font-weight="700" fill="${opts.stale ? "#f59e0b" : opts.noteCol || "#e5e7eb"}">${esc(opts.note)}</text>`
      : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="232" height="50" viewBox="0 0 232 50">
  <rect width="232" height="50" fill="${opts.bg || "#0f1216"}"/>
  <text x="8" y="39" font-family="Arial, Helvetica, sans-serif" font-size="${pctSize}" font-weight="800" fill="${opts.col}">${esc(pctNum)}${opts.pct == null ? "" : `<tspan font-size="${Math.round(pctSize * 0.5)}" font-weight="700">%</tspan>`}</text>
  ${icon}
  <text x="${labelX}" y="14" font-family="Arial, Helvetica, sans-serif" font-size="${labelSize}" font-weight="700" letter-spacing="1.5" fill="${accent}">${esc(opts.label)}</text>
  ${dots}
  ${bar}
  ${note}
</svg>`;
}

/** The summary face: one column per window the user ticked (1–3), each with
 *  its label, % and bar, so every window reads at a glance. */
export function svgInfobarSummary(opts: {
  bg?: string;
  show: InfobarShow;
  cols: {
    label: string;
    pct: number | null;
    col: string;
    accent: string;
    icon: FaceIcon;
    note: string;
    noteCol: string;
    stale: boolean;
  }[];
}): string {
  const n = opts.cols.length;
  let body: string;
  if (!n) {
    // Nothing ticked: the plugin's mark, rather than an empty strip.
    body = iconMarkup("badge", 116 - 21, 4, 42, BADGE_COLOR);
  } else {
    const colW = 232 / n;
    const pad = 5;
    const w = colW - 2 * pad;
    const pctSize = n >= 3 ? 20 : 22;
    const roomForCountdown = n <= 2;
    body = opts.cols
      .map((c, i) => {
        const x0 = i * colW + pad;
        const divider = i ? `<rect x="${(i * colW - 0.5).toFixed(1)}" y="8" width="1" height="34" fill="#2a313d"/>` : "";
        const iconBesideLabel = opts.show.icon && roomForCountdown;
        const icon = !opts.show.icon
          ? ""
          : iconBesideLabel
            ? iconMarkup(c.icon, x0, 2, 13, c.accent)
            : iconMarkup(c.icon, x0, 22, 14, c.accent);
        const labelX = iconBesideLabel ? x0 + 17 : x0;
        let labelSize = roomForCountdown ? 13 : 12;
        while (labelSize > 9 && textWidthEm(c.label) * labelSize * 1.08 > x0 + w - labelX) labelSize -= 1;
        const pctX = icon && !iconBesideLabel ? x0 + 18 : x0;
        const pctNum = c.pct == null ? "--" : `${Math.round(c.pct)}`;
        const pctEnd =
          pctX + (textWidthEm(pctNum) * pctSize + (c.pct == null ? 0 : textWidthEm("%") * Math.round(pctSize * 0.5))) * 1.08;
        const note = opts.show.countdown && roomForCountdown ? c.note : "";
        let noteSize = 15;
        while (noteSize > 10 && textWidthEm(note) * noteSize * 1.08 > x0 + w - pctEnd - 6) noteSize -= 1;
        const countdown = note
          ? `<text x="${(x0 + w).toFixed(1)}" y="36" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="${noteSize}" font-weight="700" fill="${c.stale ? "#f59e0b" : c.noteCol}">${esc(note)}</text>`
          : "";
        const p = c.pct == null ? 0 : Math.max(0, Math.min(100, c.pct));
        const fillW = (p / 100) * w;
        const bar = opts.show.bar
          ? `<rect x="${x0.toFixed(1)}" y="42" width="${w.toFixed(1)}" height="4" rx="2" fill="#2a313d"/>` +
            (fillW > 0 ? `<rect x="${x0.toFixed(1)}" y="42" width="${fillW.toFixed(1)}" height="4" rx="2" fill="${c.col}"/>` : "")
          : "";
        return (
          divider +
          `<text x="${labelX.toFixed(1)}" y="13" font-family="Arial, Helvetica, sans-serif" font-size="${labelSize}" font-weight="700" fill="${c.accent}">${esc(c.label)}</text>` +
          icon +
          `<text x="${pctX.toFixed(1)}" y="36" font-family="Arial, Helvetica, sans-serif" font-size="${pctSize}" font-weight="800" fill="${c.col}">${esc(pctNum)}${c.pct == null ? "" : `<tspan font-size="${Math.round(pctSize * 0.5)}" font-weight="700">%</tspan>`}</text>` +
          countdown +
          bar
        );
      })
      .join("\n  ");
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="232" height="50" viewBox="0 0 232 50">
  <rect width="232" height="50" fill="${opts.bg || "#0f1216"}"/>
  ${body}
</svg>`;
}
