# Herdr Power Tools — Personal Layout (`my-layout`)

Personal fork of `stefanoginella/herdr-powertools`. All personal customizations live on branch **`my-layout`** (keep `main` tracking `upstream/main`). Also read the root `AGENTS.md` and the installed Herdr manual at `$env:USERPROFILE\.config\herdr-app\AGENTS.md`.

## Progressive Disclosure — Area Docs

Read the relevant area doc **before** editing that area, and update only that doc when changing contracts or personal defaults (keep upstream `docs/agents/*.md` untouched to avoid rebase conflicts):

| Area | Source Paths | Notes |
|---|---|---|
| Layout, sidebar & right icon rail | `layouts/herdr-powertools.json`, `packages/hide-names/mods/{side-names,tabs-names}/` | `docs/my-layout/layout-and-sidebar.md` |
| Pull Requests (`pr-list` & `pr-view`) | `packages/pr-list/mods/{pr-list,pr-view}/` | `docs/my-layout/pull-requests.md` |
| Git Panel customizations | `packages/git-panel/mods/git-panel/` | `docs/my-layout/git-panel.md` |
| Agent Usage customizations | `packages/agent-usage/mods/agent-usage/` | `docs/my-layout/agent-usage.md` |

## Workflow: Edit, Sync, Verify

1. **Edit source files in this repo** (never edit directly under `~/.config/herdr-app/`).
2. **Sync into the live Herdr home** (Windows; `spotify-mini` is macOS-only):
   ```powershell
   py -3 docs\sync-mods.py --home "$env:USERPROFILE\.config\herdr-app" --skip spotify-mini
   ```
3. **Validate before finishing**:
   - Check each modified mod: `herdr-app check "$env:USERPROFILE\.config\herdr-app\mods\<mod-name>"`
   - Confirm `"errors": []` in live state: `herdr-app status`
   - Run relevant unit tests (`node --test ...`) and `python docs/check-shared.py` before pushing.
   - For visual changes, inspect with `herdr-app shot <temp.png>` and delete the temp file afterward.

## Universal GPUI / Herdr Pitfalls

- `.when(cond, fn)` takes 2 arguments (no `else` callback) — chain `.when(cond, ...).when(!cond, ...)`.
- Never pass `"transparent"` to `.bg(...)` — GPUI only accepts `#rgb`, `#rrggbb`, `#rrggbbaa`, or `theme()` colors (use `.when(cond, el => el.bg(...))`).
- Direct children of `overflow_y_scroll()` flex containers need `.flex_none()`, or Flexbox shrinks/clips them and disables scrolling.
- Tasks spawned from `render()` must `await cx.sleep(0)` first (never `await null`); write `localStorage` in `render()`, not after `await`.
- Menus and dialogs close immediately on click — never run long `exec()` commands inside them; write a request to `shared()` and execute it in the persistent panel/view.

## Rebasing onto Upstream

```powershell
git fetch upstream
git checkout my-layout
git rebase upstream/main
```
