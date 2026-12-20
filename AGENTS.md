# AGENTS.md

Read [CONTRIBUTING.md](CONTRIBUTING.md) before changing anything: layout, commands, commit style and the release flow live there.

## Before you push

- Run `npm run typecheck`, `npm test` and `npm run build`. esbuild strips types without checking them, so only `typecheck` catches a call to a function that no longer exists.
- Commit the rebuilt `com.saeedkolivand.claude-usage.sdPlugin/bin/plugin.js` together with the `src/` change. CI rebuilds the bundle but never compares it with the committed one, so a stale bundle passes CI.
- `npm test` runs a fixed list of files. A new `test/*.test.ts` goes into both lists of the `test` script in `package.json`, or it never runs.

## Releases

A contribution ends at the merged pull request. Only the maintainer starts a release (Actions → Release), and the Stream Deck Marketplace version can lag behind the latest GitHub Release.

## Claude Code alerts

`HOOK_EVENTS` in `src/claude-alerts.ts` is a contract with the user's `~/.claude/settings.json`: the plugin counts as connected only when every listed event has its hook, and it closes the alert port otherwise. Adding an event therefore turns alerts off for existing users until they press Connect again in the property inspector; say so in the pull request.

## Testing on a device

- Use `npx streamdeck stop com.saeedkolivand.claude-usage` before replacing the installed plugin files, since the running process locks them, and `npx streamdeck restart com.saeedkolivand.claude-usage` afterwards. Restarting the Stream Deck app can leave the old plugin process running the previous bundle.
- `stop` with the plugin's property inspector open can crash the Stream Deck app; close the inspector first.
