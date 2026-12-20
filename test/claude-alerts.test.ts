import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  ALERT_URL,
  EMPTY_ALERTS,
  DONE_MS,
  ENTRANCES,
  ENTRANCE_FRAMES,
  HOOK_EVENTS,
  PENDING_MAX_MS,
  alertFrame,
  alertIdleFrame,
  alertKinds,
  alertStatusText,
  alertView,
  applyHookEvent,
  connectedFolders,
  dismissAlert,
  dismissById,
  entranceOf,
  SOUNDS,
  hasAlertHooks,
  iconScaleOf,
  kindsForSurface,
  newAlerts,
  paintStep,
  pruneAlerts,
  synthSound,
  readSettings,
  savedFolders,
  sessionName,
  setAlertHooks,
  soundChoice,
  textScaleOf,
  wrapText,
  withAlertHooks,
  withoutAlertHooks,
  type AlertState,
  type HookEvent,
} from "../src/claude-alerts";
import { svgBadge } from "../src/usage-core";

const ALL = { permission: true, question: true, done: true };

function on(
  state: AlertState,
  hookEventName: string,
  session: string,
  now: number,
  extra: Partial<HookEvent> = {},
  opts: { name?: string; entrypoint?: string } = {},
): AlertState {
  return applyHookEvent(
    state,
    { hook_event_name: hookEventName, session_id: session, ...extra },
    { now, name: opts.name ?? session.toUpperCase(), entrypoint: opts.entrypoint },
  );
}

describe("alert queue", () => {
  test("permission is cleared only by PostToolUse of the same tool", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    s = on(s, "PostToolUse", "a", 1, { tool_name: "Read" });
    assert.equal(alertView(s, ALL, 2).alert?.kind, "permission");
    s = on(s, "PostToolUseFailure", "a", 3, { tool_name: "Bash" });
    assert.equal(alertView(s, ALL, 4).alert, null);
  });

  test("second session queues behind the first and counts 2", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    s = on(s, "PreToolUse", "b", 1, { tool_name: "AskUserQuestion" });
    const view = alertView(s, ALL, 2);
    assert.equal(view.alert?.session, "a");
    assert.equal(view.alert?.name, "A");
    assert.equal(view.count, 2);
  });

  test("two sessions in the same folder stay apart", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" }, { name: "repo" });
    s = on(s, "PermissionRequest", "b", 1, { tool_name: "Bash" }, { name: "repo" });
    assert.equal(alertView(s, ALL, 2).count, 2);
  });

  test("newer alert of a session keeps its place", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    const firstId = alertView(s, ALL, 0).alert?.id;
    s = on(s, "PermissionRequest", "b", 1, { tool_name: "Bash" });
    s = on(s, "PreToolUse", "a", 2, { tool_name: "AskUserQuestion" });
    const view = alertView(s, ALL, 3);
    assert.equal(view.alert?.session, "a");
    assert.equal(view.alert?.kind, "question");
    assert.notEqual(view.alert?.id, firstId);
    assert.equal(view.count, 2);
  });

  test("Stop clears pending and shows done for 6 s, then the queue", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    s = on(s, "PermissionRequest", "b", 1, { tool_name: "Bash" });
    s = on(s, "Stop", "a", 10);
    const during = alertView(s, ALL, 11);
    assert.equal(during.alert?.kind, "done");
    assert.equal(during.alert?.session, "a");
    assert.equal(during.count, 1);
    const after = alertView(s, ALL, 10 + DONE_MS);
    assert.equal(after.alert?.session, "b");
    assert.equal(after.alert?.kind, "permission");
  });

  test("UserPromptSubmit and SessionEnd clear the session", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    s = on(s, "PermissionRequest", "b", 1, { tool_name: "Bash" });
    s = on(s, "Stop", "c", 2);
    s = on(s, "UserPromptSubmit", "a", 3);
    s = on(s, "UserPromptSubmit", "c", 3);
    assert.equal(alertView(s, ALL, 4).alert?.session, "b");
    s = on(s, "SessionEnd", "b", 5);
    assert.deepEqual(alertView(s, ALL, 6), { alert: null, count: 0 });
  });

  test("sdk- entrypoint is ignored, missing entrypoint is kept", () => {
    const headless = on(EMPTY_ALERTS, "Stop", "a", 0, {}, { entrypoint: "sdk-cli" });
    assert.equal(alertView(headless, ALL, 1).alert, null);
    const vscode = on(EMPTY_ALERTS, "Stop", "a", 0, {}, { entrypoint: "claude-vscode" });
    assert.equal(alertView(vscode, ALL, 1).alert?.kind, "done");
    const unknown = on(EMPTY_ALERTS, "Stop", "a", 0);
    assert.equal(alertView(unknown, ALL, 1).alert?.kind, "done");
  });

  test("surface without done never shows it and counts only its kinds", () => {
    let s = on(EMPTY_ALERTS, "PreToolUse", "a", 0, { tool_name: "AskUserQuestion" });
    s = on(s, "PermissionRequest", "b", 1, { tool_name: "Bash" });
    s = on(s, "Stop", "c", 2);
    const view = alertView(s, { permission: true, question: false, done: false }, 3);
    assert.equal(view.alert?.session, "b");
    assert.equal(view.count, 1);
  });

  test("pending older than 2 h disappears", () => {
    const s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    assert.equal(alertView(s, ALL, PENDING_MAX_MS - 1).count, 1);
    assert.deepEqual(alertView(s, ALL, PENDING_MAX_MS + 1), { alert: null, count: 0 });
  });

  test("dismissAlert removes the shown alert", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    s = on(s, "PermissionRequest", "b", 1, { tool_name: "Bash" });
    s = dismissAlert(s, ALL, 2);
    assert.equal(alertView(s, ALL, 3).alert?.session, "b");
    assert.equal(alertView(s, ALL, 3).count, 1);
    s = on(s, "Stop", "c", 4);
    s = dismissAlert(s, ALL, 5);
    assert.equal(alertView(s, ALL, 6).alert?.kind, "permission");
  });

  test("AskUserQuestion PreToolUse queues a question cleared by its PostToolUse", () => {
    let s = on(EMPTY_ALERTS, "PreToolUse", "a", 0, { tool_name: "Bash" });
    assert.equal(alertView(s, ALL, 1).alert, null);
    s = on(s, "PreToolUse", "a", 2, { tool_name: "AskUserQuestion" });
    assert.equal(alertView(s, ALL, 3).alert?.kind, "question");
    s = on(s, "PostToolUse", "a", 4, { tool_name: "AskUserQuestion" });
    assert.equal(alertView(s, ALL, 5).alert, null);
  });

  test("the PermissionRequest that follows an AskUserQuestion keeps the question alert", () => {
    const asked = on(EMPTY_ALERTS, "PreToolUse", "a", 0, { tool_name: "AskUserQuestion", tool_input: { questions: [1] } });
    const s = on(asked, "PermissionRequest", "a", 6, { tool_name: "AskUserQuestion", tool_input: { questions: [1] } });
    assert.equal(alertView(s, ALL, 7).alert?.kind, "question");
    assert.equal(s.pending[0].id, asked.pending[0].id);
    assert.deepEqual(newAlerts(asked, s), []);
    const answered = on(s, "PostToolUse", "a", 8, { tool_name: "AskUserQuestion", tool_input: { questions: [1], answers: { x: "y" } } });
    assert.equal(alertView(answered, ALL, 9).alert, null);
  });

  test("Elicitation queues a question cleared by ElicitationResult", () => {
    let s = on(EMPTY_ALERTS, "Elicitation", "a", 0);
    assert.equal(alertView(s, ALL, 1).alert?.kind, "question");
    s = on(s, "ElicitationResult", "a", 2);
    assert.equal(alertView(s, ALL, 3).alert, null);
  });
});

describe("session name", () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-alerts-name-"));
  let n = 0;
  const transcript = (lines: object[]) => {
    const file = join(dir, `t${n++}.jsonl`);
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return file;
  };

  test("a custom title wins over the AI title", () => {
    const file = transcript([
      { type: "ai-title", aiTitle: "Old" },
      { type: "custom-title", customTitle: "Mine" },
      { type: "ai-title", aiTitle: "Newer" },
    ]);
    assert.deepEqual(sessionName(file, join(dir, "proj"), [dir], basename(file, ".jsonl")), { name: "Mine", titled: true });
  });

  test("the last AI title wins", () => {
    const file = transcript([{ type: "ai-title", aiTitle: "Old" }, { type: "user" }, { type: "ai-title", aiTitle: "Newer" }]);
    assert.deepEqual(sessionName(file, join(dir, "proj"), [dir], basename(file, ".jsonl")), { name: "Newer", titled: true });
  });

  test("no title falls back to the folder", () => {
    const file = transcript([{ type: "user" }]);
    assert.deepEqual(sessionName(file, join(dir, "my-proj"), [dir], basename(file, ".jsonl")), { name: "my-proj", titled: false });
    assert.deepEqual(sessionName(file, "C:\\work\\repo\\", [dir], basename(file, ".jsonl")), { name: "repo", titled: false });
  });

  test("missing transcript and no folder fall back to Claude Code", () => {
    assert.deepEqual(sessionName(join(dir, "nope.jsonl"), undefined, [dir], "nope"), { name: "Claude Code", titled: false });
    assert.deepEqual(sessionName(undefined, undefined, [dir], "x"), { name: "Claude Code", titled: false });
  });
});

describe("hook entries in settings.json", () => {
  const foreign = {
    model: "opus",
    hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "node hook.cjs", async: true }] }] },
  };
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
  const dir = mkdtempSync(join(tmpdir(), "cc-alerts-hooks-"));

  test("connect keeps a foreign hook and covers every event", () => {
    const out = withAlertHooks(foreign);
    assert.equal(out.model, "opus");
    assert.equal(out.hooks.Stop[0].hooks[0].command, "node hook.cjs");
    for (const { event } of HOOK_EVENTS) assert.ok(JSON.stringify(out.hooks[event]).includes(ALERT_URL), event);
    const ask = out.hooks.PreToolUse.find((g: any) => JSON.stringify(g).includes(ALERT_URL));
    assert.equal(ask.matcher, "AskUserQuestion");
    assert.ok(hasAlertHooks(out));
  });

  test("connecting twice equals connecting once", () => {
    assert.deepEqual(withAlertHooks(withAlertHooks(foreign)), withAlertHooks(foreign));
  });

  test("disconnect removes only the plugin's entries", () => {
    assert.deepEqual(withoutAlertHooks(withAlertHooks(foreign)), foreign);
    assert.deepEqual(withoutAlertHooks(withAlertHooks({})), {});
  });

  test("the settings passed in are not changed", () => {
    const before = clone(foreign);
    withoutAlertHooks(withAlertHooks(foreign));
    assert.deepEqual(foreign, before);
  });

  test("hand-written entries count as connected, a missing event does not", () => {
    const hooks: Record<string, unknown[]> = {};
    for (const { event, matcher } of HOOK_EVENTS) {
      hooks[event] = [{ ...(matcher ? { matcher } : {}), hooks: [{ type: "http", url: ALERT_URL }] }];
    }
    assert.ok(hasAlertHooks({ hooks }));
    delete hooks.SessionEnd;
    assert.equal(hasAlertHooks({ hooks }), false);
    assert.equal(hasAlertHooks({}), false);
  });

  test("invalid JSON is refused and the file is left alone", () => {
    const file = join(dir, "broken.json");
    const text = '{ "hooks": {}, // a comment\n}';
    writeFileSync(file, text);
    const res = setAlertHooks(file, true);
    assert.equal(res.ok, false);
    assert.ok(res.error);
    assert.equal(readFileSync(file, "utf8"), text);
    assert.equal(existsSync(file + ".claude-usage-backup"), false);
  });

  test("a missing settings.json is created with the hooks", () => {
    const file = join(dir, "fresh", "settings.json");
    assert.deepEqual(setAlertHooks(file, true), { ok: true });
    const read = readSettings(file);
    assert.ok(read.ok && hasAlertHooks(read.settings));
    assert.equal(existsSync(file + ".claude-usage-backup"), false);
  });

  test("the first change backs the file up, and the backup is never overwritten", () => {
    const file = join(dir, "settings.json");
    const original = JSON.stringify(foreign, null, 2);
    writeFileSync(file, original);
    assert.deepEqual(setAlertHooks(file, true), { ok: true });
    assert.equal(readFileSync(file + ".claude-usage-backup", "utf8"), original);
    assert.deepEqual(setAlertHooks(file, false), { ok: true });
    assert.equal(readFileSync(file + ".claude-usage-backup", "utf8"), original);
    const read = readSettings(file);
    assert.ok(read.ok);
    assert.deepEqual(read.settings, foreign);
  });
});

describe("alert frames", () => {
  const base = { kind: "permission" as const, name: "proj", count: 2 };

  test("every entrance draws every frame and the still frame on both surfaces", () => {
    for (const surface of ["infobar", "key"] as const) {
      const size = surface === "infobar" ? 'width="232" height="50"' : 'width="144" height="144"';
      for (const entrance of ENTRANCES) {
        for (const frame of [...Array(ENTRANCE_FRAMES).keys(), null]) {
          for (const kind of ["permission", "question", "done"] as const) {
            const svg = alertFrame({ ...base, kind, surface, entrance, frame });
            assert.ok(svg.startsWith("<svg") && svg.includes(size), `${surface} ${entrance} ${frame} ${kind}`);
          }
        }
      }
    }
  });

  test("the session name is escaped", () => {
    for (const surface of ["infobar", "key"] as const) {
      const svg = alertFrame({ ...base, surface, entrance: "slide", frame: null, name: 'a<b&"c' });
      assert.ok(!svg.includes("a<b"));
      assert.ok(svg.includes("a&lt;b&amp;"));
    }
  });

  test("the badge shows the pending count, and no badge without pending alerts", () => {
    for (const surface of ["infobar", "key"] as const) {
      assert.ok(alertFrame({ ...base, surface, entrance: "slide", frame: null, count: 7 }).includes(">7<"));
      assert.ok(!alertFrame({ ...base, surface, entrance: "slide", frame: null, count: 0 }).includes(">0<"));
    }
  });

  test("a kind word that fits is never cut", () => {
    for (const surface of ["infobar", "key"] as const) {
      for (const [kind, word] of [["permission", "PERMISSION"], ["question", "QUESTION"]] as const) {
        assert.ok(alertFrame({ ...base, kind, surface, entrance: "slide", frame: null }).includes(`>${word}<`), `${surface} ${word}`);
      }
    }
  });

  test("permission uses the warning triangle, the other kinds a disc", () => {
    for (const surface of ["infobar", "key"] as const) {
      const frame = (kind: "permission" | "question" | "done") => alertFrame({ ...base, kind, surface, entrance: "slide", frame: null });
      assert.ok(frame("permission").includes('data-glyph="triangle"'), surface);
      assert.ok(!frame("question").includes('data-glyph="triangle"'), surface);
      assert.ok(!frame("done").includes('data-glyph="triangle"'), surface);
    }
  });

  test("a smaller icon on a key draws a smaller glyph and lifts the text", () => {
    const key = (iconScale?: number) =>
      alertFrame({ ...base, kind: "question", surface: "key", entrance: "slide", frame: null, iconScale });
    const radius = (svg: string) => Number(svg.match(/<circle cx="72" cy="[\d.]+" r="([\d.]+)"/)?.[1]);
    const wordY = (svg: string) => Number(svg.match(/y="([\d.]+)"[^>]*font-weight="800" letter-spacing/)?.[1]);
    assert.equal(radius(key()), 22);
    assert.equal(radius(key(0.5)), 11);
    assert.equal(radius(key(1.3)), 29);
    assert.ok(wordY(key(0.5)) < wordY(key()), `${wordY(key(0.5))} < ${wordY(key())}`);
  });

  test("on a key the text starts right under the icon, and a smaller icon fits more lines", () => {
    const long = "Notificações visuais Stream Deck Neo para avisos do Claude Code";
    const key = (iconScale: number) =>
      alertFrame({ ...base, kind: "question", surface: "key", entrance: "slide", frame: null, name: long, iconScale });
    for (const scale of [1.3, 1, 0.6, 0.4]) {
      const svg = key(scale);
      const r = Math.round(22 * scale);
      const iconBottom = 16 + 2 * r;
      const word = svg.match(/y="([\d.]+)"[^>]*font-size="(\d+)" font-weight="800" letter-spacing/);
      const wordTop = Number(word?.[1]) - Number(word?.[2]) * 0.82;
      assert.ok(wordTop - iconBottom <= 8, `scale ${scale}: gap ${wordTop - iconBottom}`);
    }
    const lines = (svg: string) => (svg.match(/font-weight="700"/g) || []).length;
    assert.ok(lines(key(0.4)) > lines(key(1.3)), `${lines(key(0.4))} > ${lines(key(1.3))}`);
  });

  test("icon size is a percentage from 40 to 130, 100 by default", () => {
    assert.equal(iconScaleOf(undefined), 1);
    assert.equal(iconScaleOf("60"), 0.6);
    assert.equal(iconScaleOf(10), 0.4);
    assert.equal(iconScaleOf(150), 1.3);
  });

  test("an unknown entrance falls back to slide", () => {
    assert.equal(entranceOf("strobe"), "strobe");
    assert.equal(entranceOf("bogus"), "slide");
    assert.equal(entranceOf(undefined), "slide");
  });

  test("the idle key is the splash with an OK mark, or says it is not connected", () => {
    const idle = alertIdleFrame(true);
    assert.equal(idle, svgBadge({}).replace("</svg>", idle.slice(idle.indexOf("<g data-ok"))));
    assert.ok(!idle.includes("Not connected"));
    assert.ok(alertIdleFrame(false).includes("Not connected"));
    assert.ok(!alertIdleFrame(false).includes("data-ok"));
  });

  test("a splash image replaces the gauge on the idle key and keeps the OK mark", () => {
    const image = "data:image/png;base64,AAAA";
    const idle = alertIdleFrame(true, image);
    assert.ok(idle.includes(`href="${image}"`));
    assert.ok(idle.includes("data-ok"));
    assert.ok(alertIdleFrame(false, image).includes(`href="${image}"`));
  });
});

describe("surface decisions", () => {
  test("unset kinds follow the surface default, saved ones win", () => {
    assert.deepEqual(alertKinds({}, true), { permission: true, question: true, done: true });
    assert.deepEqual(alertKinds({}, false), { permission: false, question: false, done: false });
    assert.deepEqual(alertKinds({ ccPermission: true, ccQuestion: "false", ccDone: "true" }, false), {
      permission: true,
      question: false,
      done: true,
    });
    assert.deepEqual(alertKinds({ ccDone: false }, true), { permission: true, question: true, done: false });
  });

  test("a new alert enters, a rising count pulses, anything else holds still", () => {
    const alert = { id: "permission:a:0", session: "a", kind: "permission" as const, name: "A", at: 0 };
    assert.equal(paintStep(undefined, { alert: null, count: 0 }), "none");
    assert.equal(paintStep({ shownId: "x", count: 1 }, { alert: null, count: 0 }), "none");
    assert.equal(paintStep(undefined, { alert, count: 1 }), "entrance");
    assert.equal(paintStep({ shownId: "other", count: 1 }, { alert, count: 1 }), "entrance");
    assert.equal(paintStep({ shownId: alert.id, count: 1 }, { alert, count: 2 }), "pulse");
    assert.equal(paintStep({ shownId: alert.id, count: 2 }, { alert, count: 2 }), "still");
    assert.equal(paintStep({ shownId: alert.id, count: 3 }, { alert, count: 2 }), "recount");
  });
});

describe("text wrap and size", () => {
  test("a short text stays on one line", () => {
    assert.deepEqual(wrapText("claude-usage", 200, 12, 2), ["claude-usage"]);
  });

  test("a long text breaks at spaces", () => {
    const lines = wrapText("Notificações visuais Stream Deck Neo", 140, 12, 2);
    assert.equal(lines.length, 2);
    assert.equal(lines.join(" "), "Notificações visuais Stream Deck Neo");
  });

  test("a word wider than the line is cut inside the word", () => {
    const lines = wrapText("claude-usage-streamdeck-plugin", 100, 12, 3);
    assert.ok(lines.length >= 2);
    assert.equal(lines.join(""), "claude-usage-streamdeck-plugin");
  });

  test("text beyond the last allowed line ends in an ellipsis", () => {
    const lines = wrapText("one two three four five six seven eight nine ten", 60, 12, 2);
    assert.equal(lines.length, 2);
    assert.ok(lines[1].endsWith("…"));
  });

  test("text size is a percentage, clamped, 100 by default", () => {
    assert.equal(textScaleOf(undefined), 1);
    assert.equal(textScaleOf("130"), 1.3);
    assert.equal(textScaleOf(10), 0.6);
    assert.equal(textScaleOf(999), 1.6);
    assert.equal(textScaleOf("abc"), 1);
  });

  const nameLines = (svg: string) => (svg.match(/font-weight="700"/g) || []).length;
  const long = { kind: "question" as const, name: "Notificações visuais Stream Deck Neo", count: 2, entrance: "slide" as const, frame: null };

  test("the infobar wraps a long session name onto a second line", () => {
    assert.equal(nameLines(alertFrame({ ...long, surface: "infobar" })), 2);
    assert.equal(nameLines(alertFrame({ ...long, surface: "infobar", wrap: false })), 1);
    assert.ok(alertFrame({ ...long, surface: "infobar", wrap: false }).includes("…"));
  });

  test("the key wraps too", () => {
    assert.equal(nameLines(alertFrame({ ...long, surface: "key", name: "Fix the flaky login test in CI" })), 2);
  });

  test("a bigger text size draws bigger letters", () => {
    const size = (svg: string) => Number(svg.match(/font-size="(\d+)" font-weight="700"/)?.[1]);
    const normal = size(alertFrame({ ...long, surface: "key" }));
    const big = size(alertFrame({ ...long, surface: "key", textScale: 1.4 }));
    assert.ok(big > normal, `${big} > ${normal}`);
  });
});

describe("usage keys opt in, sounds fire once per new alert", () => {
  const ALL_ON = { permission: true, question: true, done: true };
  const ALL_OFF = { permission: false, question: false, done: false };

  test("a usage key shows nothing until its master box is ticked", () => {
    assert.deepEqual(kindsForSurface("meter", {}), ALL_OFF);
    assert.deepEqual(kindsForSurface("meter", { ccPermission: true }), ALL_OFF);
    assert.deepEqual(kindsForSurface("meter", { ccShow: true }), ALL_ON);
    assert.deepEqual(kindsForSurface("meter", { ccShow: "true", ccDone: false }), { ...ALL_ON, done: false });
  });

  test("the infobar and the alert key show every kind unless unticked", () => {
    assert.deepEqual(kindsForSurface("infobar", {}), ALL_ON);
    assert.deepEqual(kindsForSurface("alert", { ccQuestion: "false" }), { ...ALL_ON, question: false });
  });

  test("only alerts that were not there before count as new", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    assert.deepEqual(newAlerts(EMPTY_ALERTS, s).map((a) => a.kind), ["permission"]);
    const again = on(s, "PermissionRequest", "a", 1, { tool_name: "Bash" });
    assert.deepEqual(newAlerts(s, again), []);
    const stop = on(again, "Stop", "a", 2);
    assert.deepEqual(newAlerts(again, stop).map((a) => a.kind), ["done"]);
    const cleared = on(stop, "UserPromptSubmit", "a", 3);
    assert.deepEqual(newAlerts(stop, cleared), []);
  });

  test("every built-in sound is a short valid WAV", () => {
    for (const name of SOUNDS) {
      const wav = synthSound(name);
      assert.equal(wav.toString("ascii", 0, 4), "RIFF", name);
      assert.equal(wav.toString("ascii", 8, 12), "WAVE", name);
      assert.equal(wav.readUInt32LE(4), wav.length - 8, name);
      const seconds = wav.readUInt32LE(40) / (wav.readUInt32LE(24) * 2);
      assert.ok(seconds > 0.1 && seconds < 1.5, `${name} ${seconds}s`);
    }
  });
});

describe("review fixes", () => {
  test("a finished call of the same tool with other input leaves the permission waiting", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash", tool_input: { command: "rm build" } });
    s = on(s, "PostToolUse", "a", 1, { tool_name: "Bash", tool_input: { command: "ls" } });
    assert.equal(alertView(s, ALL, 2).alert?.kind, "permission");
    s = on(s, "PostToolUse", "a", 3, { tool_name: "Bash", tool_input: { command: "rm build" } });
    assert.equal(alertView(s, ALL, 4).alert, null);
  });

  test("an answered question clears even if its input changed", () => {
    let s = on(EMPTY_ALERTS, "PreToolUse", "a", 0, { tool_name: "AskUserQuestion", tool_input: { questions: [1] } });
    s = on(s, "PostToolUse", "a", 1, { tool_name: "AskUserQuestion", tool_input: { questions: [1], answers: { x: "y" } } });
    assert.equal(alertView(s, ALL, 2).alert, null);
  });

  test("events with the wrong field types are ignored", () => {
    const s = applyHookEvent(EMPTY_ALERTS, { hook_event_name: "Stop", session_id: 42 as unknown as string }, { now: 0, name: "x" });
    assert.equal(alertView(s, ALL, 1).alert, null);
  });

  test("a transcript outside Claude Code's projects folder is never read", () => {
    const root = mkdtempSync(join(tmpdir(), "cc-alerts-roots-"));
    const projects = join(root, "projects");
    const inside = join(projects, "p", "s.jsonl");
    const outside = join(root, "elsewhere.jsonl");
    for (const file of [inside, outside]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ type: "ai-title", aiTitle: "Titled" }) + "\n");
    }
    assert.equal(sessionName(inside, "C:\\repo", [projects], "s").name, "Titled");
    assert.equal(sessionName(outside, "C:\\repo", [projects], "elsewhere").name, "repo");
    assert.equal(sessionName("\\\\evil@80\\x.jsonl", "C:\\repo", [projects], "x").name, "repo");
    assert.equal(sessionName(3 as unknown as string, 7 as unknown as string, [projects], "x").name, "Claude Code");
  });
});

describe("sound choice", () => {
  test("each kind has a default sound, a saved choice wins, junk falls back", () => {
    assert.equal(soundChoice({}, "permission"), "knock");
    assert.equal(soundChoice({}, "question"), "chime");
    assert.equal(soundChoice({}, "done"), "ping");
    assert.equal(soundChoice({ ccSoundDone: "none" }, "done"), "none");
    assert.equal(soundChoice({ ccSoundQuestion: "alarm" }, "question"), "alarm");
    assert.equal(soundChoice({ ccSoundPermission: "custom" }, "permission"), "custom");
    assert.equal(soundChoice({ ccSoundQuestion: "rm -rf /" }, "question"), "chime");
  });
});

describe("pull request review fixes", () => {
  test("an expired request that comes back is new: fresh id, end of the queue", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash", tool_input: { command: "x" } });
    const firstId = alertView(s, ALL, 0).alert?.id;
    s = on(s, "PermissionRequest", "b", PENDING_MAX_MS - 10, { tool_name: "Bash", tool_input: { command: "y" } });
    const before = s;
    s = on(s, "PermissionRequest", "a", PENDING_MAX_MS + 1, { tool_name: "Bash", tool_input: { command: "x" } });
    const view = alertView(s, ALL, PENDING_MAX_MS + 2);
    assert.equal(view.alert?.session, "b");
    assert.equal(view.count, 2);
    assert.notEqual(s.pending.find((a) => a.session === "a")?.id, firstId);
    assert.deepEqual(newAlerts(before, s).map((a) => a.session), ["a"]);
  });

  test("pruneAlerts drops expired records", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    s = on(s, "Stop", "b", 0);
    assert.deepEqual(pruneAlerts(s, PENDING_MAX_MS + 1), EMPTY_ALERTS);
  });

  test("dismissById removes exactly the alert a key showed", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    s = on(s, "PermissionRequest", "b", 1, { tool_name: "Bash" });
    const b = s.pending[1].id;
    s = dismissById(s, b);
    assert.deepEqual(s.pending.map((a) => a.session), ["a"]);
    s = on(s, "Stop", "c", 2);
    s = dismissById(s, s.done!.id);
    assert.equal(s.done, null);
    assert.equal(dismissById(s, "gone"), s);
  });

  test("a very long title without spaces lays out fast and ends in an ellipsis", () => {
    const start = Date.now();
    const lines = wrapText("x".repeat(4000), 130, 14, 2);
    assert.ok(Date.now() - start < 300, `${Date.now() - start} ms`);
    assert.equal(lines.length, 2);
    assert.ok(lines[1].endsWith("…"));
  });

  test("only the session's own transcript is read", () => {
    const root = mkdtempSync(join(tmpdir(), "cc-alerts-own-"));
    const projects = join(root, "projects");
    const other = join(projects, "p", "other-session.jsonl");
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(other, JSON.stringify({ type: "ai-title", aiTitle: "Someone else" }) + "\n");
    assert.equal(sessionName(other, "C:\\repo", [projects], "my-session").name, "repo");
    assert.equal(sessionName(other, "C:\\repo", [projects], "other-session").name, "Someone else");
  });

  test("a transcript linked from outside projects is not read", (t) => {
    const root = mkdtempSync(join(tmpdir(), "cc-alerts-link-"));
    const projects = join(root, "projects");
    mkdirSync(join(projects, "p"), { recursive: true });
    const secret = join(root, "secret.jsonl");
    writeFileSync(secret, JSON.stringify({ type: "ai-title", aiTitle: "Outside" }) + "\n");
    const link = join(projects, "p", "s.jsonl");
    try {
      symlinkSync(secret, link);
    } catch {
      t.skip("symlinks need extra rights here");
      return;
    }
    assert.equal(sessionName(link, "C:\\repo", [projects], "s").name, "repo");
  });

  test("a truncated backup from an interrupted write is replaced", () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-alerts-backup-"));
    const file = join(dir, "settings.json");
    const original = JSON.stringify({ model: "opus" }, null, 2);
    writeFileSync(file, original);
    writeFileSync(file + ".claude-usage-backup", original.slice(0, 7));
    assert.deepEqual(setAlertHooks(file, true), { ok: true });
    assert.equal(readFileSync(file + ".claude-usage-backup", "utf8"), original);
  });

  test("settings.json keeps its permissions and the backup is private", (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX permissions");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "cc-alerts-mode-"));
    const file = join(dir, "settings.json");
    writeFileSync(file, "{}");
    chmodSync(file, 0o600);
    assert.deepEqual(setAlertHooks(file, true), { ok: true });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(file + ".claude-usage-backup").mode & 0o777, 0o600);
    assert.deepEqual(setAlertHooks(file, false), { ok: true });
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
});

describe("second review round", () => {
  test("only folders whose settings.json carries the hooks count as connected", () => {
    const linked = mkdtempSync(join(tmpdir(), "cc-alerts-linked-"));
    const plain = mkdtempSync(join(tmpdir(), "cc-alerts-plain-"));
    writeFileSync(join(linked, "settings.json"), JSON.stringify(withAlertHooks({})));
    writeFileSync(join(plain, "settings.json"), "{}");
    assert.deepEqual(connectedFolders([linked, plain, join(plain, "missing")]), [linked]);
  });

  test("saved folders come back from the global settings, junk is dropped", () => {
    assert.deepEqual(savedFolders({ ccFolders: ["C:\\a", 3, "", "  ", "/b"] }), ["C:\\a", "/b"]);
    assert.deepEqual(savedFolders({ ccFolders: "C:\\a" }), []);
    assert.deepEqual(savedFolders(null), []);
  });

  test("the status says Connecting until the port is bound", () => {
    assert.equal(alertStatusText({ listen: "starting", profiles: 1, connected: 1 }), "Connecting\u2026");
    assert.equal(alertStatusText({ listen: "on", profiles: 1, connected: 1 }), "Connected");
    assert.equal(alertStatusText({ listen: "on", profiles: 2, connected: 1 }), "Connected in 1 of 2 profiles");
    assert.equal(alertStatusText({ listen: "busy", profiles: 1, connected: 1 }), "Port 47821 is in use by another program");
    assert.equal(alertStatusText({ listen: "off", profiles: 1, connected: 0 }), "Not connected");
    assert.equal(alertStatusText({ listen: "off", profiles: 0, connected: 0 }), "No Claude Code profile found");
  });

  test("a settings-file error stays next to the listener status", () => {
    assert.equal(
      alertStatusText({ listen: "on", profiles: 2, connected: 1, error: "settings.json is not valid JSON" }),
      "settings.json is not valid JSON \u00b7 Connected in 1 of 2 profiles",
    );
  });
});

describe("owner review: interrupts and subagents", () => {
  test("Interrupt and StopFailure clear the session", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash" });
    s = on(s, "PermissionRequest", "b", 1, { tool_name: "Bash" });
    s = on(s, "Interrupt", "a", 2);
    assert.equal(alertView(s, ALL, 3).alert?.session, "b");
    s = on(s, "StopFailure", "b", 4);
    assert.deepEqual(alertView(s, ALL, 5), { alert: null, count: 0 });
  });

  test("answering one subagent leaves the other subagent's permission waiting", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash", tool_input: { command: "one" }, agent_id: "A" });
    s = on(s, "PermissionRequest", "a", 1, { tool_name: "Bash", tool_input: { command: "two" }, agent_id: "B" });
    assert.equal(alertView(s, ALL, 2).count, 2);
    s = on(s, "PostToolUse", "a", 3, { tool_name: "Bash", tool_input: { command: "two" }, agent_id: "B" });
    const view = alertView(s, ALL, 4);
    assert.equal(view.count, 1);
    assert.equal(view.alert?.kind, "permission");
  });

  test("the same command from two subagents clears only the one that ran", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash", tool_input: { command: "npm test" }, agent_id: "A" });
    s = on(s, "PermissionRequest", "a", 0, { tool_name: "Bash", tool_input: { command: "npm test" }, agent_id: "B" });
    const ids = s.pending.map((alert) => alert.id);
    assert.equal(new Set(ids).size, 2);
    s = on(s, "PostToolUse", "a", 1, { tool_name: "Bash", tool_input: { command: "npm test" }, agent_id: "A" });
    assert.equal(alertView(s, ALL, 2).count, 1);
  });

  test("a subagent's request outlives the main turn and leaves with the subagent", () => {
    let s = on(EMPTY_ALERTS, "PermissionRequest", "a", 0, { tool_name: "Bash", agent_id: "A" });
    s = on(s, "PermissionRequest", "a", 0, { tool_name: "Write" });
    s = on(s, "Stop", "a", 1);
    s = on(s, "UserPromptSubmit", "a", 2);
    assert.equal(alertView(s, ALL, 3).count, 1);
    assert.equal(alertView(s, ALL, 3).alert?.tool, "Bash");
    s = on(s, "SubagentStop", "a", 4, { agent_id: "A" });
    assert.deepEqual(alertView(s, ALL, 5), { alert: null, count: 0 });
  });

  test("the hooks also cover Interrupt, StopFailure and SubagentStop", () => {
    const events = HOOK_EVENTS.map((hook) => hook.event);
    for (const event of ["Interrupt", "StopFailure", "SubagentStop"]) assert.ok(events.includes(event), event);
  });
});
