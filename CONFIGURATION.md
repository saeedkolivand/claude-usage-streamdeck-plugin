# Configuration

Select the key, then open its property inspector (panel below the canvas):

| Field | What it does |
| --- | --- |
| **Profile** | Which Claude account this key reads. One account? Leave it. Several — kept apart with `CLAUDE_CONFIG_DIR` — set it per key so work and personal sit side by side. |
| **Custom folder** | A config folder discovery can't see. Only shown when no profile is picked. |
| **Metric** | Which value the key shows: Carousel / Session / Weekly (live limits), or Tokens / Cost for today / 7 days / session. |
| **Faces** (Carousel) | Which faces this key rotates through, and in what order — tick to include, arrows to reorder. Every face keeps its row whether ticked or not, so ticking one adds it to the rotation without shuffling the list. The **Badge** sits at the top, unticked by default: switch it on and the key opens with it, like a splash before the numbers. |
| **Starts on** (Carousel) | Which of those faces the key shows when it loads. With **Auto-rotate** off the key stays on it, so two carousel keys side by side can each hold one window permanently — no second action type needed. |
| **Auto-rotate & Interval** (Carousel) | Whether the carousel flips between the 5-hour and weekly faces on its own, and every how many seconds (default `10`). Dragging the interval to `0` ("never") also pins the face. Pressing the key always flips immediately. |
| **5h / Weekly / Model label & color** (Carousel) | Per-face label (defaults `5 HOURS` / `WEEKLY`, and the model's own name for the model face — localize freely) and base color; the % / bar / countdown tints derive from the base color. |
| **Badge** (Carousel) | A picture-only face: a gauge mark by default, or any image you point **Badge image** at (PNG/JPG/GIF/WebP/SVG, up to 256 KB, fitted whole). **Badge for** sets how long it holds, overriding the carousel interval, and **Badge caption** adds a word under it. |
| **Subtitle** (Tokens / Cost) | Overrides the scope line under the value (`today` / `7 days` / `session`) — handy for localization. |
| **Amber threshold** | % where a live limit metric turns amber (default `50`). |
| **Red threshold** | % where a live limit metric turns red (default `80`). |
| **User-Agent** (Advanced) | Sent to the usage endpoint; must start with `claude-code/` (default `claude-code/2.0.31`). Bump it if Anthropic ever tightens the check. |

## Claude Code alerts

The Usage Infobar, every Usage Meter key and the **Claude Code Alert** key have
a collapsible **Claude Code notifications** section:

| Field | What it does |
| --- | --- |
| **Also show Claude Code notifications** (Usage Meter only) | Lets a usage key show alerts too. Off by default. |
| **Show** | Which alerts this key shows: **Permission requests**, **Questions**, **Finished turns**, all on by default. Each one has a preview of the alert as this key draws it and, under it, its sound; ▶ or a click on the preview plays the alert, with that sound, on the key. |
| **Entrance** | How an alert arrives: **Slide & breathe** (default), **Strobe**, **Sweep** or **Marquee**. |
| **Text size** | 60 % to 160 % of the built-in size (default 100 %). |
| **Icon size** (keys only) | 40 % to 130 % of the alert's icon (default 100 %). A smaller icon leaves the session's name more lines. |
| **Wrap** | Long session names wrap onto the next line (two lines on the infobar, more on a key). Off, they are cut with `…`. |
| **Sound** (under each preview) | **Knock** for permission requests, **Chime** for questions and **Ping** for finished turns by default; also **Alarm**, **Bubble**, a custom `.wav` or **No sound**. Sounds play on this computer, once per alert, and are the same in every key's settings. |
| **Status** | `Connected`, `Connected in N of M profiles`, `Connecting…` (while the port opens), `Not connected`, `No Claude Code profile found`, or `Port 47821 is in use by another program`. An error from the last Connect or Disconnect stays in front of it. |
| **Connect to Claude Code** | Adds the plugin's hooks to `settings.json` in every Claude Code profile found, including any **Custom folder** a key points at. The first change keeps a private copy as `settings.json.claude-usage-backup`, and the file keeps its permissions; a file that is not valid JSON is left alone and the status says so. |
| **Disconnect** | Removes only the plugin's own hook entries. |

How alerts behave:

- **Permission requests** and **questions** stay until you act in that Claude
  Code session. A **finished turn** shows for 6 seconds.
- Subagents of one session that wait at the same time are separate alerts, each
  cleared when its own request is answered or the subagent ends. Pressing Esc,
  or an API error that ends the turn, clears the session's alerts.
- With several sessions, one alert shows at a time, oldest first, and a badge
  counts the ones waiting. A new one pulses the badge instead of taking over;
  when the alert on screen is answered, the next one enters.
- The alert names the session by the title Claude Code shows for it, or its
  folder while it has none.
- Colors: yellow for permission requests, orange for questions, green for
  finished turns.
- The Claude Code Alert key shows the plugin's splash with a green check while
  nothing is waiting, and `Not connected` while the hooks are missing. Its
  **Splash image** field swaps the gauge for any image you pick (PNG, JPG, GIF,
  WebP or SVG, up to 256 KB), Claude Code's logo for instance.
- An alert covers the usage face while it shows; the carousel keeps going
  underneath. Pressing a key dismisses the alert that key shows, everywhere.
- Runs nobody watches (`claude -p`, Agent SDK scripts) never alert, on Claude
  Code versions that report how a run was started (checked on 2.1.348).
- A waiting alert left for two hours is dropped.

The hooks are `http` entries posting to `http://127.0.0.1:47821/claude-code-alerts`:

```json
{
  "type": "http",
  "url": "http://127.0.0.1:47821/claude-code-alerts",
  "timeout": 2,
  "headers": { "X-Claude-Entrypoint": "$CLAUDE_CODE_ENTRYPOINT" },
  "allowedEnvVars": ["CLAUDE_CODE_ENTRYPOINT"]
}
```

on `PermissionRequest`, `PreToolUse` (matcher `AskUserQuestion`),
`Elicitation`, `ElicitationResult`, `PostToolUse`, `PostToolUseFailure`,
`UserPromptSubmit`, `Stop`, `StopFailure`, `Interrupt`, `SubagentStop` and
`SessionEnd`. `Interrupt` needs Claude Code 2.1.335 or later; older versions
warn that they ignored it and keep the other entries. If your `settings.json` is
generated from another file, add them there; the status line still reports
them. With the Stream Deck app closed the hooks cost nothing: Claude Code
neither waits nor shows an error.

## Multiple Claude accounts

A "profile" is a Claude Code config folder — one logged-in account. Relocating it
with `CLAUDE_CONFIG_DIR` is the only way Claude Code supports more than one, so
that is what the dropdown lists: `~/.claude`, anything beside it whose name
starts with `.claude`, and whatever you type under **Custom folder**. A folder
counts as a profile when it contains a `projects` directory.

Each profile caches independently, so a key on one account can never serve
another's numbers.

**macOS caveat.** Claude Code keeps its token in the login Keychain under a
single name with no per-account variant, so only the default profile can read a
token from there. A second profile needs its own `.credentials.json` inside its
config folder. Without one, its limit gauges show `open Claude` — deliberately,
rather than silently borrowing the default account's token and showing you the
wrong percentages. Tokens and cost still work either way, since those come from
the transcripts on disk.
