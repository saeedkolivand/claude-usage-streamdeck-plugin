# Contributing

Thanks for your interest in improving the Claude Usage Stream Deck plugin!
This is a small, focused project, so the workflow is light.

## Ways to help

- **Report a bug** or **request a metric/feature** via the issue templates.
- **Improve the docs** (README, CONFIGURATION, TROUBLESHOOTING, this file).
- **Send a pull request** for a fix or a new metric.

By participating you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Project layout

```
src/usage-core.ts   data + rendering logic (no Stream Deck SDK dependency):
                    API fetch (cached), metric/threshold logic, the local-log
                    token/cost parser, and the SVG renderers
src/plugin.ts       Stream Deck wiring: the action, the 60s refresh loop, and
                    force-refresh-on-press
src/claude-alerts.ts Claude Code alerts (no SDK import): the alert queue, the
                    hook entries in settings.json and the alert frames
scripts/
  make-preview.ts   renders docs/preview.png (README banner) from the real key faces
com.saeedkolivand.claude-usage.sdPlugin/
  manifest.json     plugin + action definition (Node 24 runtime, Windows + macOS)
  bin/plugin.js     bundled output — generated, committed, do not hand-edit
  ui/inspector.html the settings panel (metric, thresholds, advanced)
  imgs/             icons
```

Keep logic in `usage-core.ts` and Stream Deck glue in `plugin.ts`. `usage-core.ts`
has no SDK import on purpose, which keeps it easy to unit-test in plain Node.

## Development setup

Requires Node 20+.

```bash
npm install
npm run typecheck  # tsc -p tsconfig.json (esbuild strips types without checking them)
npm test           # node:test
npm run build      # esbuild bundles src/plugin.ts -> bin/plugin.js
npm run preview    # regenerate docs/preview.png (README banner) from the real key faces
python3 make_icons.py   # only if you change the icon art (needs Pillow: pip install pillow)
```

The commands are identical on Windows (PowerShell), macOS, and Linux.

To tweak the gauge look edit `svgKey`, the token/cost tiles edit `svgStat`, and
the cost fallback rates edit `PRICING`, all in `src/usage-core.ts`. Metric
definitions live in `METRICS` there and the `LOG_METRICS` set in `src/plugin.ts`.

`bin/plugin.js` is the artifact the Stream Deck app actually runs, and it **is
committed**. Always edit the TypeScript in `src/`, then re-run `npm run build` so
the bundle stays in sync. PRs that change `src/` but not the rebuilt `bin/plugin.js`
will be asked to rebuild.

Run `npm run typecheck` before pushing: esbuild only strips types, so it happily
bundles a reference to a function that no longer exists — which surfaces as the
plugin crash-looping on the Stream Deck rather than as a build error.

Validate and (optionally) package the plugin:

```bash
npx streamdeck validate com.saeedkolivand.claude-usage.sdPlugin
npx streamdeck pack com.saeedkolivand.claude-usage.sdPlugin --output dist --force
```

## Adding a new metric

A metric usually touches four places — keep them consistent:

1. `src/usage-core.ts` — add the data (a `METRICS` entry for a live limit, or a
   field on `LogStats` for a local-log stat).
2. `src/plugin.ts` — add it to `LOG_METRICS` (if it's a local-log stat) and to the
   `drawStat`/`drawGauge` branch.
3. `com.saeedkolivand.claude-usage.sdPlugin/ui/inspector.html` — add the `<option>`.
4. `README.md` — add it to the metric list.

## Testing

Unit tests live in `test/*.test.ts` and run on `node:test` with `npm test`, which
bundles them with esbuild first. The `test` script lists every file twice (the
esbuild input and the `node --test` run), so add a new test file to both lists.
`getLogStats(force, configDir)` takes an optional Claude config folder, so a test
can point it at a temporary one with synthetic `projects/**/*.jsonl` transcripts
and assert the totals (see `test/logstats.test.ts`).
Please sanity-check rendering changes against an actual key when you can.

## Style

- Match the surrounding code: small focused functions, explanatory comments where
  the *why* isn't obvious, no new dependencies unless necessary.
- TypeScript, ES modules, 2-space indent.

## Pull requests

- Branch off `main`, keep PRs focused.
- Fill in the PR template checklist (rebuilt bundle, `validate` clean, platforms
  tested).
- Note which OS you tested on — ideally both **Windows** and **macOS**, since the
  plugin supports both.

## Commits & releases

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)
(`feat:`, `fix:`, `chore:`, `docs:`, …) because releases are automated with
**semantic-release**:

- Every push/PR runs **CI** (`.github/workflows/ci.yml`): build → `validate` →
  `pack`, with the `.streamDeckPlugin` uploaded as a build artifact.
- **Release** (`.github/workflows/release.yml`) runs only when a maintainer
  starts it from **Actions → Release → Run workflow** on `main`.
  semantic-release reads the commits since the last tag, picks the next version, syncs it into
  `package.json` and `manifest.json` (4-part numeric) via
  `scripts/sync-version.mjs`, rebuilds, packs, and publishes a **GitHub Release**
  with the `.streamDeckPlugin` attached.

So `feat:` → minor, a `BREAKING CHANGE:` footer → major, and every other type
(`fix:`, `chore:`, `docs:`, …) → patch. The `feat!:` shorthand isn't recognized by
the angular preset, so use the footer for breaking changes.
No manual version bumps — just write conventional commits.
