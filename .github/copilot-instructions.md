# Herdr Power Tools — Personal Layout (`my-layout`)

This is a personal fork of `stefanoginella/herdr-powertools`. All personal layout customizations live on branch **`my-layout`** (keep `main` tracking `upstream/main`).

## Workflow: Edit, Sync, Verify

1. **Edit source files in this repo** (never edit directly under `~/.config/herdr-app/`):
   - Layout tree: `layouts/herdr-powertools.json`
   - Sidebar spaces + nested tabs: `packages/hide-names/mods/side-names/`
   - Right vertical icon rail + panel/shortcut controller: `packages/hide-names/mods/tabs-names/`
   - Reference Herdr manual: `C:\Users\sdudhat\.config\herdr-app\AGENTS.md`

2. **Sync changes into the live Herdr config** (Windows):
   ```powershell
   py -3 docs\sync-mods.py --home "$env:USERPROFILE\.config\herdr-app" --skip spotify-mini
   ```
   (`spotify-mini` is macOS-only and always skipped on Windows.)

3. **Validate before finishing**:
   - Check each modified mod:
     ```powershell
     herdr-app check "$env:USERPROFILE\.config\herdr-app\mods\<mod-name>"
     ```
   - Confirm `"errors": []` in live state:
     ```powershell
     herdr-app status
     ```
   - For visual layout changes, capture and inspect a screenshot (`herdr-app shot <temp.png>`) and delete the temp file afterward.

## Current Customizations on `my-layout`

- **Folderless spaces with nested tabs** in the left sidebar (`side-names` with `props: { "part": "spaces", "nestedTabs": true }`).
- **No top bar**: `sidebar-top`, horizontal tab strip, fold-sidebar button, and window min/max/close buttons are removed.
- **Thin right icon rail** (`38px`, `window_drag: true`): `tabs-names` with `props: { "rail": true }` renders icon-only `Editor`, `Files`, `Search`, and `Git`/`Changes` buttons with hover tooltips while keeping panel state and shortcuts (`Alt+E`, `Alt+G`, `Alt+Shift+F`).

## Notes & Pitfalls

- `gpui-kit` `.when(cond, fn)` takes 2 arguments (no `else` callback) — chain `.when(cond, ...).when(!cond, ...)`.
- To pull upstream updates without losing customizations:
  ```powershell
  git fetch upstream
  git checkout my-layout
  git rebase upstream/main
  ```
