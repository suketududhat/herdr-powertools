# Pull Requests (`pr-list` & `pr-view`)

Personal mods under `packages/pr-list/mods/pr-list/` and `packages/pr-list/mods/pr-view/`.

## Shared State Contracts

| Key | Producer → Consumer | Purpose |
|---|---|---|
| `pr-view.open` | `pr-list` / `create-pr.js` → `pr-view` | `{ tab, cwd, on, number, url, preview, at }` — opens/updates the tab's `pr-view` split pane |
| `pr-list.refresh` | `pr-view` / `create-pr.js` → `pr-list` | `{ at, cwd, on }` — triggers immediate reload after approve, merge, or PR creation |

## `pr-list` Sidebar (`packages/pr-list/mods/pr-list/`)

- Lists open PRs for the active terminal's repo via `gh pr list` (refreshes on focus/visibility change and every 60s).
- **Caching:** In-memory `Map` + `localStorage` (`pr-list:v1:<key>`) for instant render on folder switch or restart.
- **Interactions:** Left-click splits/focuses `pr-view` to the left of the panel (`pane.split { direction: "right", mod: "pr-view", props: { tab } }`); right-click opens the PR URL in the browser.
- **Create PR (`create-pr.js`):** Opened via the header `+` button as a `dialog` overlay on `pr-list` (`props: { createPr: { cwd, on, tab } }`).
  - Lists `refs/remotes/origin` branches sorted by committer date; **base** defaults to `main` (fallback `master`); **compare** pre-selects the current branch if it exists on `origin` and differs from `base`.
  - Runs read-only `git merge-tree --write-tree --no-messages origin/<base> origin/<compare>` (never touches working tree/index) to report clean merge vs conflicts.
  - Submits via `gh pr create`, refreshes `pr-list`, and opens the newly created PR in `pr-view`.

## `pr-view` Pane (`packages/pr-list/mods/pr-view/`)

- **Data:** Fetches metadata/files/commits/reviews via `gh pr view <num> --json ...`, full check runs via `gh pr checks <num> --json name,state,bucket,link,workflow`, and unified diff via `gh pr diff <num>` (re-fetched only when `headRefOid` changes). Pure parsing and tree helpers live in `pr-diff.js`, `tree.js`, and `syntax.js` (tested with `node --test packages/pr-list/mods/pr-view/pr-diff.test.mjs`).
- **Auto-refresh:** Adaptive polling while the pane is active and the PR is open (`15s` when checks are pending/unknown, `60s` when settled), plus a stale refresh on switching to **Overview**.
- **Caching:** Stale-while-revalidate — in-memory LRU (up to 16 PRs, including parsed hunks) + bounded `localStorage` cache (up to 8 PRs, raw diffs ≤ 120 KB under `pr-view:cache:v1:*`).
- **Changes tab:** Filterable compacted folder tree (`tree.js`, single-child chains merged like `a/b/c`) on the left; virtualized (`v_virtual_list` + `VirtualListScrollHandle`, `on_size_change` width tracking, lazily cached tokenized diff lines) inline-expandable file cards on the right with jump-to-card on tree click and persisted **Reviewed** checkboxes (`pr-view:reviewed:v1:*`).
- **Approve & Merge defaults:**
  - **Approve:** One-click `gh pr review <num> --approve`.
  - **Merge:** Always `--merge` and **never `--delete-branch`** (repos auto-delete branches on merge). Uses inline two-click confirmation (`Confirm Merge` / `Cancel`).
  - When blocked by branch protection (`REVIEW_REQUIRED`, `CHANGES_REQUESTED`, or `mergeStateStatus === "BLOCKED"`), regular **Merge** is disabled and a red **Admin** button appears beside it (`Confirm Admin Merge` → `gh pr merge <num> --merge --admin`). Both stay disabled for drafts and merge conflicts.
