# Claude Code alerts

Status: built. User-facing description: `CONFIGURATION.md`, section Claude Code alerts.

## What it is

The Stream Deck becomes a notification device for Claude Code. When a session
asks for permission, asks you a question or finishes its turn, the Neo infobar
and the keys you pick flash and say which project called. Each kind can be
switched on or off per surface.

## Why

Sound alerts for Claude Code already exist, and they are gone in a second. The
deck sits in view all day: it can hold "a session is waiting for you" until you
act, and it can tell several parallel sessions apart.

## Goals

- Show permission requests, questions and finished turns on the Neo infobar, on
  ordinary usage keys and on a dedicated alert key.
- Tell which project each alert comes from, and how many are waiting.
- Make the arrival of an alert hard to miss: an animated entrance, a color and a
  sound per kind.
- Keep the feature self-contained, so it reads as one module in the codebase and
  does nothing until the user turns it on.

## Non-goals

- Sound volume, and sounds per key: one sound per kind for the whole computer.
- Focusing the terminal or VS Code window when a key is pressed.
- Telling a turn that ends with a question in prose from one that is done. A
  finished turn is `done`.
- The Stream Deck + dial and touch strip.
- Sessions running on other machines or in the cloud.

## Anti-goals

- Slowing Claude Code down, or showing it an error, when the Stream Deck app is
  closed.
- Touching any hook the plugin did not add.
- An alert stuck on screen for good.
- Hiding the usage numbers most of the day: only blocking alerts stay up.

## Terms

| Term | Meaning |
| --- | --- |
| Claude Code alert (alert) | One event a Claude Code session raises for the user. Kinds: `permission`, `question`, `done`. Distinct from the existing **Red threshold flash**, which the UI keeps calling "Alert". |
| Pending alert | A `permission` or `question`: the session is blocked until the user acts. |
| Passing alert | A `done`: shown briefly, never waits. |
| Queue | The pending alerts of every session, oldest first. |
| Surface | Anything that shows alerts: the Neo infobar, a usage key with alerts ticked, a Claude Code Alert key. |
| Session | One Claude Code conversation, identified by `session_id`. Its name is its title (the one Claude Code shows in its session list), or the last folder of its `cwd` while it has none. |
| Headless run | A session nobody is watching: `claude -p`, Agent SDK scripts, scheduled jobs. Claude Code reports these with an entrypoint starting with `sdk-`. |

## How an alert reaches the plugin

Claude Code hooks of type `http` POST each event's JSON to a listener the plugin
runs on `http://127.0.0.1:47821/claude-code-alerts`. No script, shell or Node
sits in between, on Windows or macOS.

Measured on Claude Code 2.1.348, Windows: the events arrive with `session_id`,
`cwd` and `hook_event_name`. With nothing listening on the port, a run took 5 s
against 6 s without the hook, and Claude Code showed no error.

Each hook entry:

```json
{
  "type": "http",
  "url": "http://127.0.0.1:47821/claude-code-alerts",
  "timeout": 2,
  "headers": { "X-Claude-Entrypoint": "$CLAUDE_CODE_ENTRYPOINT" },
  "allowedEnvVars": ["CLAUDE_CODE_ENTRYPOINT"]
}
```

The header carries how the session was started. Measured: a `claude -p` run
sends `sdk-cli`, a VS Code session `claude-vscode`. Events from headless runs
(an entrypoint starting with `sdk-`) are dropped. An event with no header (an
older Claude Code) counts as attended.

The listener:

- binds `127.0.0.1` only, accepts `POST` on that exact path, and answers
  `200` with an empty JSON object before doing any work. An empty object makes
  no permission decision, so the hook never changes what Claude Code does;
- accepts only `content-type: application/json`, so a web page cannot post
  without a preflight, which gets a 404;
- keeps only `session_id`, the session's name, the kind, `tool_name`, a hash of
  `tool_input` and the time. The rest of the payload (prompt text, tool input) is dropped and never
  written to disk or to the log;
- reads the session's name once per session from `transcript_path`, only when it
  is the session's own file (`<session_id>.jsonl`) and its real path, links
  resolved, is a regular file under a profile's `projects` folder: the last
  `custom-title` line, else the last `ai-title` line, else the `cwd` folder. A
  session that gets its title later is read again on its next event;
- runs only while at least one discovered profile has the plugin's hook entries,
  checked at start, after Connect and Disconnect, and on the 60-second refresh
  tick. An install that never connected opens no port;
- if the port is taken, stays off, the panel says so, and the plugin tries again
  on the next tick.

### Events and what they do

| Event | Matcher | Effect on the session's state |
| --- | --- | --- |
| `PermissionRequest` | any | pending `permission` (detail: `tool_name`) |
| `PreToolUse` | `AskUserQuestion` | pending `question` |
| `Elicitation` | any | pending `question` (an MCP server asks for input) |
| `PostToolUse`, `PostToolUseFailure` | any | clears the same agent's pending permission whose `tool_name` and `tool_input` match (measured identical in both events; `PermissionRequest` carries no `tool_use_id`), and its pending `AskUserQuestion` by name |
| `ElicitationResult` | any | clears the same agent's pending `question` |
| `UserPromptSubmit` | any | clears the main conversation's pending alert (a background subagent that finishes sends one too) |
| `Stop` | any | clears the main conversation's pending alert, raises a passing `done` |
| `SubagentStop` | any | clears that subagent's pending alert |
| `Interrupt`, `StopFailure` | any | clear everything for the session (Esc, needs 2.1.335+; an API error ended the turn) |
| `SessionEnd` | any | clears everything for the session |

`Notification` is not used: `permission_prompt` duplicates `PermissionRequest`
about 6 s later, and `idle_prompt` duplicates `Stop` a minute later.

Each agent of a session, the main conversation and every subagent by its
`agent_id` (present in a subagent's `PermissionRequest`, `PostToolUse` and
`SubagentStop`, measured on 2.1.348), holds at most one pending alert; a newer
one replaces it and keeps its place in the queue. A pending alert older than two hours is dropped, since a
killed terminal never sends `SessionEnd`: expired records are pruned before each
event and on the 60-second tick, so a request that comes back after expiring is
a new alert, with its sound, at the end of the queue. Session titles are laid
out in time linear in their length and stop at the visible line budget.

## The queue

- A surface shows one alert at a time. Pending alerts come first, oldest first.
  A badge shows how many alerts are pending for that surface.
- A new pending alert does not take over the screen: the badge pulses and counts
  up. When the alert on screen is cleared, the next one enters with the full
  animation.
- A passing `done` plays over whatever is on screen for 6 seconds, then the
  surface goes back to the queue, or to its usage face when the queue is empty.
  A newer `done` replaces the one on screen and restarts the 6 seconds.
- Each surface filters by the kinds it has ticked: its badge counts only those,
  and an unticked kind never shows on it.
- Every surface shows every session's alerts, whatever Claude account its
  Profile setting reads.
- Pressing a key dismisses the alert that key last painted, everywhere, and not
  whatever the queue would show next; the next one enters. The infobar takes no input: its alerts clear from Claude Code's
  events or the two-hour limit.

## Surfaces

| Surface | Kinds shown | Default | Press while an alert shows |
| --- | --- | --- | --- |
| Usage Infobar (Neo) | Permission, Question, Done | all on | — |
| Usage Meter key | Permission, Question, Done, behind **Also show Claude Code notifications** | master off, kinds on | dismisses it |
| Claude Code Alert key (new action) | Permission, Question, Done | all on | dismisses it |

Every surface also has **Entrance**, **Text size** (60–160 %, default 100 %)
and **Wrap** (default on) settings, keys also **Icon size** (40–130 %, default
100 %, the text starting right under the icon and gaining lines as it shrinks), and a preview per kind: the still frame as
that surface draws it, which plays the alert and its sound on the surface when
clicked. The panel section is collapsible; usage keys start with it closed.

The Claude Code Alert key shows the plugin's splash with a green check while
nothing waits, and the splash with `Not connected` while no profile has the
hooks. Its **Splash image** (the carousel badge's `badgeImage` setting and
loader) replaces the gauge; the plugin ships no third-party logo.

On the infobar and the usage keys, an alert covers the usage face while it
shows; the carousel and the Red-threshold jump keep running underneath and
resume where they are when it ends.

The Claude Code Alert key shows a quiet idle face when nothing is waiting. A
press with nothing to dismiss does nothing.

## Look

Each kind has its color and glyph: `permission` yellow `#facc15` with a warning
triangle,
`question` orange `#f97316` with `?`, `done` green `#22c55e` with a check. The
surface shows the kind in words, the session's name (wrapped when **Wrap** is on)
and the pending badge.

## Sound

One choice per kind for the whole computer, kept in the plugin's global
settings and picked under each kind's preview: Knock (permission), Chime
(question) and Ping (done) by default, or Alarm, Bubble, a custom `.wav` or no
sound. The built-in sounds are synthesized by the plugin and written once to
`~/.claude-usage/sounds/`. A sound plays once when an alert is raised, whether or
not a surface shows it, and when a preview is played, with the choice shown
next to it at that moment. Windows plays it through PowerShell's `Media.SoundPlayer`,
macOS through `afplay`.

The entrance is animated for about 2.5 seconds, pushed frame by frame at 8
frames per second, then the surface holds a still frame: dark background, a
border in the kind's color, the glyph, the kind in words, the session's name and
the pending badge. The badge pulse lasts about a second.

The **Entrance** setting picks the animation per surface. The four were tried on
a real Neo:

| Entrance | What it does |
| --- | --- |
| Slide & breathe (default) | Slides in from the right, then the background glows and fades three times in the kind's color. |
| Strobe | The whole strip flips three times between the full color and dark. |
| Sweep | A band of light crosses the strip twice over a tinted background. |
| Marquee | Dots along the border light in turns, like theatre lights, over a pulsing background. |

On a 144-pixel key the same four play in the key's square.

## Connecting to Claude Code

Every alert surface's panel has a **Claude Code alerts** section with a status
line and two buttons.

- **Connect** adds the hook entries to `settings.json` in every Claude Code
  profile the plugin discovers, plus the **Custom folder** of any key on screen.
  It reads the file, refuses to touch it if it is not valid JSON, removes any
  entry whose `url` is the plugin's own, appends the entries above and writes
  through a temporary file, with the original's permissions, and a rename; if
  the file changed since it was read, it gives up and asks for another try.
  Before its first change it keeps a private (`0600`) copy as
  `settings.json.claude-usage-backup`, written to a temporary name first, so a
  half-written copy is never taken for a complete one. A missing file is created
  private, with just the hooks.
- **Disconnect** removes only the entries whose `url` is the plugin's own. When
  no profile has the hooks any more, the listener stops and the queue empties.
- **Status** reads "Connected" when every event above has the plugin's entry in
  every discovered profile, whoever put it there, "Not connected" otherwise,
  "Connecting…" while the port opens, and "Port 47821 is in use" when the
  listener could not start. An error from the last Connect or Disconnect stays
  in front of it.
- Connect and Disconnect save the custom folders whose `settings.json` has the
  hooks (global setting `ccFolders`), so a profile found only through a key's
  **Custom folder** keeps its listener, title lookup and Disconnect when that key
  is off screen.

Managed setups, where `settings.json` is generated from another file, add the
same entries at their source and leave the buttons alone; the status line still
reports them.

## Code layout

- `src/claude-alerts.ts`, no Stream Deck import: the event reducer, the queue
  view per surface, the `settings.json` transforms (add, remove, check), the
  title lookup and the SVG frames for the infobar and the key.
- `src/plugin.ts`: starts the listener, schedules the animation frames, puts the
  alert over `draw()`, registers the new action and answers the panel's buttons.
  Repaints triggered by an alert use a copy of each visible action's settings,
  kept from its appear and settings events, since `getSettings()` is a round
  trip and frames come eight times a second.
- `com.saeedkolivand.claude-usage.sdPlugin/ui/inspector.html`: the section.
- `manifest.json`: the new action.
- `test/claude-alerts.test.ts`: reducer, queue and transform cases.
- `README.md`, `CONFIGURATION.md`, `TROUBLESHOOTING.md` and `PRIVACY.md`
  describe the feature, its fields, the busy port and managed setups, the local
  port and the `settings.json` edit.

## Approaches considered

1. **HTTP hook to a local listener (chosen).** Claude Code sends the events
   itself; nothing to install besides the hook entries, identical on Windows and
   macOS, and measured to cost nothing when the plugin is not running.
2. **Command hook writing a file the plugin watches.** Needs a command that runs
   in Git Bash, PowerShell and zsh without Node or `jq`: brittle, and it spawns a
   process per event.
3. **Read the transcripts the plugin already parses.** A permission prompt is
   not in the transcript until it is answered, so "waiting for permission" looks
   like "tool running".
4. **Ship the hooks as a Claude Code plugin.** A second install outside the
   Stream Deck app, and it still needs the listener. Could come later as an
   alternative to the Connect button.

## To verify while building

- `PermissionRequest` fires only when the user is actually prompted, not when a
  rule or the auto-mode classifier approves.
- `PreToolUse` for `AskUserQuestion` fires before the dialog shows, and
  `PostToolUse` for it fires once it is answered.
- The Neo takes 8 frames per second through `setFeedback` without lag; lower the
  rate if it does not.
- The oldest Claude Code version with `http` hooks, and what an older one does
  with an entry it does not know.
- Whether a running session picks up hooks that Connect adds, or only sessions
  started afterwards, and whether it warns about the change.
- The entrypoint a terminal session sends (expected `cli`).
