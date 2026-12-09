# Git Panel Customizations (`my-layout`)

Personal additions on top of upstream `packages/git-panel/mods/git-panel/` (read `docs/agents/git-panel.md` for upstream invariants).

## Deliberate Personal Behaviors

- **Collapsible compacted folder tree for changed files (`tree.js`, `tree.test.mjs`):**
  - Uncommitted (staged/unstaged), commit, stash, and comparison file lists render as a nested folder tree where single-child directory chains with no direct files collapse into `a/b/c`.
  - Folder collapse state is tracked in `this.closedDirs` keyed by `<scope>:<path>`.
- **Auto-select uncommitted/staged changes (`main.js`):**
  - Whenever a repository is dirty (`staged.length + unstaged.length > 0`), `read()` automatically switches selection to `{ kind: "work" }` unless the user manually clicked a commit/stash while dirty (`this.manualSel`) or is comparing two commits (`this.sel.other`).
  - Once all changes are committed/discarded, selection returns to the branch tip commit (`st.oid`).
- **Branch delete in branch picker (`review-base.js`, `ops.js`, `branch-delete.test.mjs`):**
  - Local non-current branches can be deleted directly from the branch picker with confirmation.
- **Scroll & scrollbar fixes:**
  - Refs view rows (`section`, `line`, `git-all-tags`) use `.flex_none()` so they don't compress inside the scroll container; `review-base.js` pairs `overflow_y_scroll()` with `Scrollbar.vertical(...)`.

## Tests

```powershell
node --test packages/git-panel/mods/git-panel/*.test.mjs
```
