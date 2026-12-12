# Layout, Sidebar & Icon Rail (`my-layout`)

Personal customizations across `layouts/herdr-powertools.json`, `packages/hide-names/mods/side-names/`, and `packages/hide-names/mods/tabs-names/`.

## Layout (`layouts/herdr-powertools.json`)

- **No top bar or bottom status row:** `sidebar-top`, horizontal tab strip, fold-sidebar button, window min/max/close buttons, and `status-row` are removed/hidden.
- **Unfocused pane veil:** `main.content.pane.veil` is `0` (no dimming of inactive panes).
- **Compact usage bar:** `usage-side` is `32px` tall at the top of the left sidebar.
- **Right icon rail:** `right-rail` (`38px` column) stacks `tabs` (`tabs-names`, `props: { "rail": true }`, `window_drag: true`) above `quick-actions-status` (`34px`) at the bottom-right.
- **Side panel stack (`panel-body`):** `files` (`file-explorer`), `changes` (`git-panel`), `search` (`project-search`), `prs` (`pr-list`), and `plan` (`copilot-plan`).

## Left Sidebar (`side-names`)

Mounted in `spaces` with `props: { "part": "spaces", "nestedTabs": true }`:

- **Folderless spaces with nested tabs:** Spaces list their tabs directly underneath (foldable per space and via a "Collapse/Expand all" toggle in the header).
- **Copilot defaults:**
  - Header `+` ("New space") opens a native folder picker (`pickFolder`) and launches `space.new` with `argv: ["copilot"]`.
  - Space hover `+` button creates a Copilot tab (`tab.new { space, argv: ["copilot"] }`); hovering or right-clicking it opens the agent/terminal/worktree popup (`menu: "new-tab"`).
  - New worktree dialogs opened from `menus.js` pass `argv: ["copilot"]`.
- **Inline Git push/pull & menu actions:**
  - Clicking `↑N` on a space row runs `git -c credential.interactive=never push`; clicking `↓N` runs `git -c credential.interactive=never pull --ff-only`. Both stop pointer propagation so they never trigger space select/drag.
  - Right-click space menu (`menus.js`, `height: 360`) includes **Pull**, **Push**, and **Fetch**. Because menus close immediately on click, they write a request to shared `side-names.git-op` (`{ at, space, op }`), which `SpaceList.checkGitOp()` executes in `spaces.js`, showing a spinner on the row, refreshing ahead/behind counts, and posting a `notify()` toast.

## Right Icon Rail (`tabs-names`)

- Renders icon-only panel toggles (`Editor`, `Files`, `Search`, `Git`, `Pull Requests`, `Plan`) with hover tooltips while preserving per-space panel memory and shortcuts (`Alt+E`, `Alt+G`, `Alt+Shift+F`).
- `Plan` (`copilot-plan`) shows a status dot when the active Copilot CLI session has a `plan.md` or SQLite `todos`, auto-opens when `plan.md` is created/updated for the active session, and can open `plan.md` directly in `file-editor`.
