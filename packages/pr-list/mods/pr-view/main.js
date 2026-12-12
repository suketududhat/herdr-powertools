// Pull Request Viewer pane: opened beside the terminal when clicking a PR in `pr-list`.
// Shows PR overview (description, checks, reviews, commits), a collapsible compacted file tree
// with filter, inline-expandable file diff cards with syntax highlighting and Reviewed ticks,
// one-click Approve, and Merge (default merge commit, repo auto-deletes branch).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { spaces, panes, exec, theme, settings, props, run, shared, setShared, checking } from "herdr";
import { buildTree, filterFiles } from "./tree.js";
import {
  splitDiff,
  parseFileDiff,
  splitDisplayPath,
  fileBadge,
  changeMark,
  summarizeChecks,
  relativeTime,
} from "./pr-diff.js";
import { language, tokenize } from "./syntax.js";

const MOD = "pr-view";
const OPEN = `${MOD}.open`;
const REFRESH_LIST = "pr-list.refresh";
const FRESH = 10000;
const TIMEOUT_MS = 30000;
const DIFF_TIMEOUT_MS = 45000;
const POLL_TICK_MS = 5000;
const POLL_FAST_MS = 15000;
const POLL_IDLE_MS = 60000;
const OVERVIEW_STALE_MS = 15000;
const MEM_CACHE_MAX = 16;
const DISK_CACHE_MAX = 8;
const DISK_DIFF_MAX = 120000;
const CACHE_INDEX_KEY = "pr-view:cache-index:v1";

const ICON = (name) => `mods/${MOD}/${name}.svg`;
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;

const PR_FIELDS = [
  "number",
  "title",
  "body",
  "state",
  "isDraft",
  "url",
  "author",
  "headRefName",
  "headRefOid",
  "baseRefName",
  "additions",
  "deletions",
  "changedFiles",
  "mergeable",
  "mergeStateStatus",
  "reviewDecision",
  "reviews",
  "commits",
  "files",
  "statusCheckRollup",
  "createdAt",
  "updatedAt",
].join(",");

const toneColor = { keyword: "ansi5", string: "ansi2", number: "ansi6", comment: "muted" };
const hard = (s) => (s ? s.replace(/ /g, "\u00a0") : "\u00a0");

function markColor(t, mark) {
  if (mark === "A") return t.ansi2;
  if (mark === "D") return t.ansi1;
  if (mark === "R" || mark === "C") return t.accent;
  return t.blocked;
}

function cleanError(err) {
  const msg = String(err?.message ?? err ?? "").trim();
  if (/not logged into any github hosts|gh auth login/i.test(msg)) return "GitHub CLI is not logged in. Run `gh auth login`.";
  if (/ENOENT|program not found|cannot find/i.test(msg)) return "GitHub CLI (`gh`) was not found on PATH.";
  return msg || "GitHub CLI request failed.";
}

function prCacheKey(req) {
  return `${req?.on ?? ""}\n${req?.cwd ?? ""}\n${req?.number ?? ""}`;
}

function diskCacheKey(key) {
  return `pr-view:cache:v1:${key}`;
}

function readDiskCache(key) {
  try {
    const raw = JSON.parse(localStorage.getItem(diskCacheKey(key)) ?? "null");
    if (raw && raw.pr && Array.isArray(raw.files)) {
      const diffs = typeof raw.rawDiff === "string" && raw.rawDiff ? splitDiff(raw.rawDiff) : new Map();
      return {
        pr: raw.pr,
        checks: Array.isArray(raw.checks) ? raw.checks : null,
        files: raw.files,
        diffs,
        parsedCache: new Map(),
        rawDiff: typeof raw.rawDiff === "string" ? raw.rawDiff : null,
        at: Number(raw.at) || 0,
      };
    }
  } catch {}
  return null;
}

// `gh pr checks --json` exits 0 (pass/skip), 1 (fail), or 8 (pending) while still printing JSON.
function parseChecksOutput(res) {
  try {
    const parsed = JSON.parse(res?.stdout || "null");
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function reviewKey(req) {
  return `pr-view:reviewed:v1:${req?.on ?? ""}:${req?.cwd ?? ""}:${req?.number ?? ""}`;
}

function readReviewed(req) {
  try {
    const arr = JSON.parse(localStorage.getItem(reviewKey(req)) ?? "[]");
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

export default class PullRequestView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.tab = p.tab ?? null;
    this.pending = {};
    this.seen = 0;
    this.token = 0;
    this.req = null;
    this.pr = null;
    this.checks = null;
    this.files = [];
    this.diffs = new Map();
    this.parsedCache = new Map();
    this.cache = new Map();
    this.loading = false;
    this.metaLoading = false;
    this.diffLoading = false;
    this.metaAt = 0;
    this.metaToken = 0;
    this.error = null;
    this.actionError = null;
    this.actionNotice = null;
    this.busyAction = null; // "approve" | "merge" | "admin-merge" | null
    this.confirmMerge = null; // null | "merge" | "admin"

    this.activeTab = "changes"; // "overview" | "changes"
    this.showTree = true;
    this.closedDirs = new Set();
    this.expanded = new Set();
    this.reviewed = new Set();
    this.selectedPath = null;
    this.pendingScrollPath = null;
    this.lastClickX = null;
    this.cardsWidth = 0;
    this.filterText = "";
    this.lastTitled = null;
    this.cardsScroll = VirtualListScrollHandle.new();

    this.filterInput = InputState.new({ placeholder: "Filter files..." });
    this.filterInput.on("change", (_e, cx) => {
      this.filterText = this.filterInput.value();
      cx.notify();
    });

    if (checking()) return;

    cx.timer.every(POLL_TICK_MS, (cx) => this.maybePoll(cx));

    try {
      const last = JSON.parse(localStorage.getItem("pr-view:last") ?? "null");
      if (last?.cwd && last?.number) {
        this.take(last, cx);
      }
    } catch {
      /* nothing to restore */
    }
  }

  isActivePane() {
    if (!this.tab) return false;
    const activeSpace = spaces().find((s) => s.active);
    if (!activeSpace) return false;
    const activeTab = activeSpace.tabs?.find((tb) => tb.active);
    if (!activeTab || activeTab.id !== this.tab) return false;
    return panes().some((p) => p.mod === MOD && p.tab === this.tab);
  }

  maybePoll(cx) {
    if (!this.req?.cwd || !this.req?.number || this.loading || this.metaLoading || this.busyAction) return;
    if (!this.isActivePane()) return;
    const state = String(this.pr?.state ?? "OPEN").toUpperCase();
    if (state === "MERGED" || state === "CLOSED") return;
    const checks = summarizeChecks(this.checks ?? this.pr?.statusCheckRollup);
    const fast = checks.pending > 0 || this.pr?.mergeable === "UNKNOWN" || this.pr?.mergeStateStatus === "UNKNOWN";
    const interval = fast ? POLL_FAST_MS : POLL_IDLE_MS;
    if (Date.now() - this.metaAt >= interval) {
      this.refreshMeta(cx);
    }
  }

  remember(name, value) {
    this.pending[name] = value;
  }

  updateTitle(cx) {
    if (!this.tab || checking()) return;
    const desired = this.req?.number ? `PR #${this.req.number}` : "Pull Request";
    if (this.lastTitled === desired) return;
    const me = panes().find((p) => p.mod === MOD && p.tab === this.tab);
    if (!me) return;
    this.lastTitled = desired;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      run("pane.rename", { pane: me.pane, name: desired });
    });
  }

  requests(cx) {
    const o = shared(OPEN);
    if (!o || o.tab !== this.tab || o.at === this.seen || typeof o.cwd !== "string" || !o.number) return;
    this.seen = o.at;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared(OPEN)?.at === o.at) setShared(OPEN, null);
      if (Date.now() - o.at < FRESH) this.take(o, cx);
      cx.notify();
    });
  }

  saveCache(req, patch) {
    const key = prCacheKey(req);
    const prev = this.cache.get(key) ?? { pr: null, checks: null, files: [], diffs: new Map(), parsedCache: new Map(), rawDiff: null, at: 0 };
    const next = { ...prev, ...patch, at: Date.now() };
    this.cache.delete(key);
    this.cache.set(key, next);
    while (this.cache.size > MEM_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
    if (next.pr) {
      const storedDiff = typeof next.rawDiff === "string" && next.rawDiff.length <= DISK_DIFF_MAX ? next.rawDiff : null;
      this.remember(diskCacheKey(key), JSON.stringify({ pr: next.pr, checks: next.checks, files: next.files, rawDiff: storedDiff, at: next.at }));
      try {
        const idx = JSON.parse(localStorage.getItem(CACHE_INDEX_KEY) ?? "[]");
        const list = Array.isArray(idx) ? idx.filter((k) => k !== key) : [];
        list.push(key);
        while (list.length > DISK_CACHE_MAX) {
          const evicted = list.shift();
          this.remember(diskCacheKey(evicted), null);
        }
        this.remember(CACHE_INDEX_KEY, JSON.stringify(list));
      } catch {}
    }
  }

  take(o, cx) {
    const samePr =
      this.req &&
      this.req.cwd === o.cwd &&
      (this.req.on ?? null) === (o.on ?? null) &&
      Number(this.req.number) === Number(o.number);

    this.req = { cwd: o.cwd, on: o.on ?? null, number: Number(o.number), url: o.url ?? null };
    this.remember("pr-view:last", JSON.stringify(this.req));
    this.actionError = null;
    this.actionNotice = null;
    this.confirmMerge = null;

    if (!samePr) {
      const key = prCacheKey(this.req);
      let cached = this.cache.get(key);
      if (!cached) {
        cached = readDiskCache(key);
        if (cached) this.cache.set(key, cached);
      }
      if (cached) {
        this.pr = cached.pr;
        this.checks = cached.checks ?? null;
        this.files = cached.files;
        this.diffs = cached.diffs;
        this.parsedCache = cached.parsedCache;
      } else {
        this.pr = o.preview ?? null;
        this.checks = null;
        this.files = [];
        this.diffs = new Map();
        this.parsedCache = new Map();
      }
      this.metaAt = 0;
      this.metaLoading = false;
      this.expanded = new Set();
      this.closedDirs = new Set();
      this.selectedPath = null;
      this.reviewed = readReviewed(this.req);
      this.activeTab = "changes";
      this.lastTitled = null;
    }

    this.load(cx);
  }

  load(cx) {
    if (!this.req?.cwd || !this.req?.number || checking()) return;
    const req = this.req;
    const token = ++this.token;
    const metaToken = ++this.metaToken;
    this.loading = true;
    this.metaLoading = true;
    this.diffLoading = true;
    this.error = null;

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (token !== this.token) return;
      cx.notify();

      const viewPromise = exec(
        "gh",
        ["pr", "view", String(req.number), "--json", PR_FIELDS],
        { cwd: req.cwd, on: req.on, timeout: TIMEOUT_MS },
      );
      const checksPromise = exec(
        "gh",
        ["pr", "checks", String(req.number), "--json", "name,state,bucket,link,workflow"],
        { cwd: req.cwd, on: req.on, timeout: TIMEOUT_MS },
      ).catch(() => null);
      const diffPromise = exec(
        "gh",
        ["pr", "diff", String(req.number)],
        { cwd: req.cwd, on: req.on, timeout: DIFF_TIMEOUT_MS },
      );

      try {
        const [res, checksRes] = await Promise.all([viewPromise, checksPromise]);
        if (token !== this.token) return;
        if (res.code !== 0) throw new Error(res.stderr || "gh pr view failed");
        const data = JSON.parse(res.stdout || "null");
        if (!data) throw new Error("Empty pull request response.");
        const parsedChecks = parseChecksOutput(checksRes);
        this.pr = data;
        if (parsedChecks) this.checks = parsedChecks;
        this.files = (Array.isArray(data.files) ? data.files : []).map((f) => ({
          path: f.path,
          add: Number(f.additions) || 0,
          del: Number(f.deletions) || 0,
          mark: changeMark(f.changeType),
          changeType: f.changeType || "MODIFIED",
        }));
        this.metaAt = Date.now();
        this.loading = false;
        if (metaToken === this.metaToken) this.metaLoading = false;
        this.error = null;
        this.saveCache(req, { pr: this.pr, checks: this.checks, files: this.files });
        cx.notify();
      } catch (e) {
        if (token !== this.token) return;
        this.loading = false;
        if (metaToken === this.metaToken) this.metaLoading = false;
        this.error = cleanError(e);
        cx.notify();
      }

      try {
        const diffRes = await diffPromise;
        if (token !== this.token) return;
        if (diffRes.code === 0) {
          const rawDiff = diffRes.stdout || "";
          this.diffs = splitDiff(rawDiff);
          this.parsedCache = new Map();
          this.saveCache(req, { diffs: this.diffs, parsedCache: this.parsedCache, rawDiff });
        }
      } catch {
        /* diff load errors are surfaced per-card if missing */
      } finally {
        if (token === this.token) {
          this.diffLoading = false;
          cx.notify();
        }
      }
    });
  }

  refreshMeta(cx) {
    if (!this.req?.cwd || !this.req?.number || checking() || this.loading || this.metaLoading) return;
    const req = this.req;
    const token = this.token;
    const metaToken = ++this.metaToken;
    const prevSha = this.pr?.headRefOid ?? null;
    this.metaLoading = true;

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (token !== this.token || metaToken !== this.metaToken) return;
      cx.notify();

      const viewPromise = exec(
        "gh",
        ["pr", "view", String(req.number), "--json", PR_FIELDS],
        { cwd: req.cwd, on: req.on, timeout: TIMEOUT_MS },
      );
      const checksPromise = exec(
        "gh",
        ["pr", "checks", String(req.number), "--json", "name,state,bucket,link,workflow"],
        { cwd: req.cwd, on: req.on, timeout: TIMEOUT_MS },
      ).catch(() => null);

      let headChanged = false;
      try {
        const [res, checksRes] = await Promise.all([viewPromise, checksPromise]);
        if (token !== this.token || metaToken !== this.metaToken) return;
        if (res.code === 0) {
          const data = JSON.parse(res.stdout || "null");
          if (data) {
            headChanged = Boolean(prevSha && data.headRefOid && data.headRefOid !== prevSha);
            this.pr = data;
            this.files = (Array.isArray(data.files) ? data.files : []).map((f) => ({
              path: f.path,
              add: Number(f.additions) || 0,
              del: Number(f.deletions) || 0,
              mark: changeMark(f.changeType),
              changeType: f.changeType || "MODIFIED",
            }));
          }
        }
        const parsedChecks = parseChecksOutput(checksRes);
        if (parsedChecks) this.checks = parsedChecks;
        this.metaAt = Date.now();
        if (this.pr) this.saveCache(req, { pr: this.pr, checks: this.checks, files: this.files });
      } catch {
        /* keep existing data on background refresh failure */
      } finally {
        if (token === this.token && metaToken === this.metaToken) {
          this.metaLoading = false;
          cx.notify();
        }
      }

      if (headChanged && token === this.token) {
        this.diffLoading = true;
        cx.notify();
        try {
          const diffRes = await exec(
            "gh",
            ["pr", "diff", String(req.number)],
            { cwd: req.cwd, on: req.on, timeout: DIFF_TIMEOUT_MS },
          );
          if (token !== this.token) return;
          if (diffRes.code === 0) {
            const rawDiff = diffRes.stdout || "";
            this.diffs = splitDiff(rawDiff);
            this.parsedCache = new Map();
            this.saveCache(req, { diffs: this.diffs, parsedCache: this.parsedCache, rawDiff });
          }
        } catch {
          /* diff load errors are surfaced per-card if missing */
        } finally {
          if (token === this.token) {
            this.diffLoading = false;
            cx.notify();
          }
        }
      }
    });
  }

  approve(cx) {
    if (!this.req?.cwd || !this.req?.number || this.busyAction) return;
    const req = this.req;
    this.busyAction = "approve";
    this.actionError = null;
    this.actionNotice = null;
    this.confirmMerge = null;
    cx.notify();

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      try {
        const res = await exec(
          "gh",
          ["pr", "review", String(req.number), "--approve"],
          { cwd: req.cwd, on: req.on, timeout: TIMEOUT_MS },
        );
        if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Failed to approve PR.");
        this.actionNotice = `Approved PR #${req.number}`;
        setShared(REFRESH_LIST, { at: Date.now(), cwd: req.cwd, on: req.on ?? null });
        this.load(cx);
      } catch (e) {
        this.actionError = cleanError(e);
      } finally {
        this.busyAction = null;
        cx.notify();
      }
    });
  }

  merge(cx, admin = false) {
    if (!this.req?.cwd || !this.req?.number || this.busyAction) return;
    const req = this.req;
    this.busyAction = admin ? "admin-merge" : "merge";
    this.confirmMerge = null;
    this.actionError = null;
    this.actionNotice = null;
    cx.notify();

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      try {
        const args = ["pr", "merge", String(req.number), "--merge"];
        if (admin) args.push("--admin");
        const res = await exec(
          "gh",
          args,
          { cwd: req.cwd, on: req.on, timeout: TIMEOUT_MS },
        );
        if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Failed to merge PR.");
        this.actionNotice = admin ? `Merged PR #${req.number} (admin)` : `Merged PR #${req.number}`;
        setShared(REFRESH_LIST, { at: Date.now(), cwd: req.cwd, on: req.on ?? null });
        this.load(cx);
      } catch (e) {
        this.actionError = cleanError(e);
      } finally {
        this.busyAction = null;
        cx.notify();
      }
    });
  }

  toggleReviewed(path) {
    if (this.reviewed.has(path)) {
      this.reviewed.delete(path);
    } else {
      this.reviewed.add(path);
      this.expanded.delete(path);
    }
    if (this.req) this.remember(reviewKey(this.req), JSON.stringify([...this.reviewed]));
  }

  toggleCard(path) {
    if (this.expanded.has(path)) this.expanded.delete(path);
    else this.expanded.add(path);
    this.selectedPath = path;
  }

  selectFromTree(path) {
    this.selectedPath = path;
    this.expanded.add(path);
    this.activeTab = "changes";
    this.pendingScrollPath = path;
  }

  parsedDiff(path) {
    if (this.parsedCache.has(path)) return this.parsedCache.get(path);
    const parsed = parseFileDiff(this.diffs.get(path) ?? "");
    this.parsedCache.set(path, parsed);
    return parsed;
  }

  statusBadge(t) {
    const pr = this.pr;
    if (!pr) return null;
    const state = String(pr.state ?? "OPEN").toUpperCase();
    if (state === "MERGED") return { label: "Merged", color: t.ansi5, bg: t.ansi5 + "24", border: t.ansi5 + "55" };
    if (state === "CLOSED") return { label: "Closed", color: t.ansi1, bg: t.ansi1 + "24", border: t.ansi1 + "55" };
    if (pr.isDraft) return { label: "Draft", color: t.dim, bg: t.raised, border: t.border };
    if (pr.mergeable === "CONFLICTING") return { label: "Conflicts", color: t.ansi1, bg: t.ansi1 + "24", border: t.ansi1 + "55" };
    const dec = String(pr.reviewDecision ?? "").toUpperCase();
    if (dec === "APPROVED") return { label: "Approved", color: t.ansi2, bg: t.ansi2 + "24", border: t.ansi2 + "55" };
    if (dec === "CHANGES_REQUESTED") return { label: "Changes requested", color: t.ansi1, bg: t.ansi1 + "24", border: t.ansi1 + "55" };
    if (dec === "REVIEW_REQUIRED") return { label: "Review required", color: t.blocked, bg: t.blocked + "22", border: t.blocked + "55" };
    return { label: "Open", color: t.ansi2, bg: t.ansi2 + "20", border: t.ansi2 + "44" };
  }

  headerBar(t) {
    const pr = this.pr;
    const state = String(pr?.state ?? "OPEN").toUpperCase();
    const isOpen = state === "OPEN";
    const isDraft = Boolean(pr?.isDraft);
    const hasConflicts = pr?.mergeable === "CONFLICTING";
    const reviewDec = String(pr?.reviewDecision ?? "").toUpperCase();
    const mergeStatus = String(pr?.mergeStateStatus ?? "").toUpperCase();
    const policyBlocked =
      reviewDec === "REVIEW_REQUIRED" ||
      reviewDec === "CHANGES_REQUESTED" ||
      mergeStatus === "BLOCKED";
    const canApprove = Boolean(pr && isOpen && !this.busyAction);
    const canMerge = Boolean(pr && isOpen && !isDraft && !hasConflicts && !policyBlocked && !this.busyAction);
    const canAdminMerge = Boolean(pr && isOpen && !isDraft && !hasConflicts && policyBlocked && !this.busyAction);
    const badge = this.statusBadge(t);
    const url = pr?.url || this.req?.url || "";

    const iconBtn = (id, iconName, tip, onClick, spin = false) =>
      h_flex()
        .id(id)
        .size(26)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(6)
        .cursor_pointer()
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(tip)
        .on_click(onClick)
        .child(svg(ICON(iconName)).size(13).when(spin, (el) => el.spin(900)));

    const approveBtn = h_flex()
      .id("pv-approve")
      .h(26)
      .px(9)
      .gap(5)
      .flex_none()
      .items_center()
      .rounded(6)
      .border_1()
      .border_color(canApprove ? t.ansi2 + "66" : t.border)
      .bg(canApprove ? t.ansi2 + "22" : t.raised)
      .text_size(11.5)
      .font_medium()
      .text_color(canApprove ? t.ansi2 : t.dim)
      .when(canApprove, (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.bg(t.ansi2 + "38"))
          .tooltip("Approve this pull request")
          .on_click((_e, cx) => this.approve(cx)),
      )
      .child(
        this.busyAction === "approve"
          ? svg(CHROME("spinner")).size(12).spin(900)
          : svg(ICON("check")).size(12),
      )
      .child(div().child(this.busyAction === "approve" ? "Approving…" : "Approve"));

    const mergeTip = isDraft
      ? "Cannot merge a draft pull request"
      : hasConflicts
        ? "Cannot merge while there are merge conflicts"
        : reviewDec === "CHANGES_REQUESTED"
          ? "Blocked: changes requested"
          : reviewDec === "REVIEW_REQUIRED"
            ? "Blocked: review required"
            : mergeStatus === "BLOCKED"
              ? "Blocked by branch protection"
              : !isOpen
                ? "Pull request is not open"
                : "Merge pull request";

    const isAdminConfirm = this.confirmMerge === "admin";
    const mergeControl = this.confirmMerge
      ? h_flex()
          .flex_none()
          .gap(4)
          .items_center()
          .child(
            h_flex()
              .id("pv-merge-confirm")
              .h(26)
              .px(9)
              .gap(5)
              .items_center()
              .rounded(6)
              .bg(isAdminConfirm ? t.ansi1 : t.ansi5)
              .text_size(11.5)
              .font_semibold()
              .text_color(t.background)
              .cursor_pointer()
              .hover((s) => s.opacity(0.9))
              .tooltip(isAdminConfirm ? "Click to confirm admin merge (--admin)" : "Click to confirm merge")
              .on_click((_e, cx) => this.merge(cx, isAdminConfirm))
              .child(svg(ICON("merge")).size(12))
              .child(div().child(isAdminConfirm ? "Confirm Admin Merge" : "Confirm Merge")),
          )
          .child(
            h_flex()
              .id("pv-merge-cancel")
              .h(26)
              .px(7)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.raised)
              .text_size(11.5)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.confirmMerge = null;
                cx.notify();
              })
              .child("Cancel"),
          )
      : h_flex()
          .flex_none()
          .gap(4)
          .items_center()
          .child(
            h_flex()
              .id("pv-merge")
              .h(26)
              .px(9)
              .gap(5)
              .flex_none()
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(canMerge ? t.ansi5 + "66" : t.border)
              .bg(canMerge ? t.ansi5 + "24" : t.raised)
              .text_size(11.5)
              .font_medium()
              .text_color(canMerge ? t.ansi5 : t.dim)
              .tooltip(mergeTip)
              .when(canMerge, (el) =>
                el
                  .cursor_pointer()
                  .hover((s) => s.bg(t.ansi5 + "3a"))
                  .on_click((_e, cx) => {
                    this.confirmMerge = "merge";
                    cx.notify();
                  }),
              )
              .child(
                this.busyAction === "merge"
                  ? svg(CHROME("spinner")).size(12).spin(900)
                  : svg(ICON("merge")).size(12),
              )
              .child(div().child(this.busyAction === "merge" ? "Merging…" : "Merge")),
          )
          .when(canAdminMerge || this.busyAction === "admin-merge", (el) =>
            el.child(
              h_flex()
                .id("pv-admin-merge")
                .h(26)
                .px(8)
                .gap(5)
                .flex_none()
                .items_center()
                .rounded(6)
                .border_1()
                .border_color(t.ansi1 + "66")
                .bg(t.ansi1 + "20")
                .text_size(11.5)
                .font_medium()
                .text_color(t.ansi1)
                .tooltip("Merge with --admin (bypass branch protection)")
                .when(canAdminMerge, (e) =>
                  e
                    .cursor_pointer()
                    .hover((s) => s.bg(t.ansi1 + "36"))
                    .on_click((_e, cx) => {
                      this.confirmMerge = "admin";
                      cx.notify();
                    }),
                )
                .when(this.busyAction === "admin-merge", (e) =>
                  e.child(svg(CHROME("spinner")).size(12).spin(900)),
                )
                .child(div().child(this.busyAction === "admin-merge" ? "Merging…" : "Admin")),
            ),
          );

    return h_flex()
      .id("pv-header")
      .flex_none()
      .h(44)
      .px(14)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(
        svg(ICON("pull-request"))
          .size(14)
          .flex_none()
          .text_color(state === "MERGED" ? t.ansi5 : isDraft ? t.dim : t.ansi2),
      )
      .when(Boolean(this.req?.number), (el) =>
        el.child(
          div()
            .flex_none()
            .text_size(12.5)
            .text_color(t.muted)
            .child(`#${this.req.number}`),
        ),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(13.5)
          .font_semibold()
          .text_color(t.foreground)
          .tooltip(pr?.title || "")
          .child(pr?.title || (this.loading ? "Loading pull request…" : "Pull Request")),
      )
      .when(Boolean(badge), (el) =>
        el.child(
          div()
            .flex_none()
            .px(8)
            .py(3)
            .rounded(12)
            .border_1()
            .border_color(badge.border)
            .bg(badge.bg)
            .text_size(11)
            .font_medium()
            .text_color(badge.color)
            .child(badge.label),
        ),
      )
      .when(Boolean(pr && isOpen), (el) => el.child(approveBtn).child(mergeControl))
      .child(iconBtn("pv-refresh", "refresh", "Refresh pull request", (_e, cx) => this.load(cx), this.loading))
      .when(/^https?:\/\//i.test(url), (el) =>
        el.child(iconBtn("pv-open-url", "external", "Open in browser", (_e, cx) => cx.open_url(url))),
      );
  }

  tabBar(t, visibleFiles) {
    const pr = this.pr;
    const totalAdd = pr?.additions ?? this.files.reduce((n, f) => n + f.add, 0);
    const totalDel = pr?.deletions ?? this.files.reduce((n, f) => n + f.del, 0);
    const commitsCount = pr?.commits?.length ?? 0;
    const totalFiles = this.files.length;
    const reviewedCount = this.files.filter((f) => this.reviewed.has(f.path)).length;
    const allExpanded = visibleFiles.length > 0 && visibleFiles.every((f) => this.expanded.has(f.path));

    const tabBtn = (id, active, label, extra = null) =>
      h_flex()
        .id(id)
        .h(26)
        .px(10)
        .gap(6)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .when(active, (el) => el.bg(t.raised))
        .text_size(12)
        .font_medium()
        .text_color(active ? t.foreground : t.muted)
        .hover((s) => s.bg(active ? t.raised : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          const next = id === "pv-tab-overview" ? "overview" : "changes";
          this.activeTab = next;
          if (next === "overview" && Date.now() - this.metaAt >= OVERVIEW_STALE_MS) {
            this.refreshMeta(cx);
          }
          cx.notify();
        })
        .child(div().child(label))
        .when(Boolean(extra), (el) => el.child(extra));

    const diffCounts = h_flex()
      .gap(4)
      .items_center()
      .text_size(11)
      .when(totalAdd > 0, (el) => el.child(div().text_color(t.ansi2).child(`+${totalAdd}`)))
      .when(totalDel > 0, (el) => el.child(div().text_color(t.ansi1).child(`-${totalDel}`)));

    return h_flex()
      .id("pv-tabbar")
      .flex_none()
      .h(36)
      .px(12)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.surface)
      .child(tabBtn("pv-tab-overview", this.activeTab === "overview", "Overview"))
      .child(tabBtn("pv-tab-changes", this.activeTab === "changes", "Changes", totalAdd || totalDel ? diffCounts : null))
      .when(this.activeTab === "changes", (el) =>
        el
          .child(div().w(1).h(14).mx(4).bg(t.border))
          .child(
            h_flex()
              .id("pv-toggle-tree")
              .size(24)
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(this.showTree ? t.foreground : t.muted)
              .when(this.showTree, (el) => el.bg(t.raised))
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(this.showTree ? "Hide file tree" : "Show file tree")
              .on_click((_e, cx) => {
                this.showTree = !this.showTree;
                cx.notify();
              })
              .child(svg(ICON("sidebar")).size(13)),
          )
          .when(commitsCount > 0, (e) =>
            e.child(
              h_flex()
                .id("pv-commits-jump")
                .h(24)
                .px(7)
                .gap(5)
                .items_center()
                .rounded(6)
                .cursor_pointer()
                .text_size(11.5)
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("View commits in Overview")
                .on_click((_e, cx) => {
                  this.activeTab = "overview";
                  cx.notify();
                })
                .child(svg(ICON("commit")).size(13))
                .child(div().child(`Commits ${commitsCount}`)),
            ),
          )
          .child(div().flex_1())
          .when(totalFiles > 0, (e) =>
            e.child(
              div()
                .flex_none()
                .text_size(11.5)
                .text_color(reviewedCount === totalFiles ? t.ansi2 : t.muted)
                .child(`${reviewedCount} of ${totalFiles} reviewed`),
            ),
          )
          .when(visibleFiles.length > 0, (e) =>
            e.child(
              h_flex()
                .id("pv-expand-all")
                .size(24)
                .items_center()
                .justify_center()
                .rounded(6)
                .cursor_pointer()
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip(allExpanded ? "Collapse all files" : "Expand all files")
                .on_click((_e, cx) => {
                  if (allExpanded) {
                    for (const f of visibleFiles) this.expanded.delete(f.path);
                  } else {
                    for (const f of visibleFiles) this.expanded.add(f.path);
                  }
                  cx.notify();
                })
                .child(svg(ICON(allExpanded ? "collapse" : "expand")).size(13)),
            ),
          ),
      );
  }

  banner(t) {
    if (!this.actionError && !this.actionNotice) return null;
    const isErr = Boolean(this.actionError);
    return h_flex()
      .flex_none()
      .px(14)
      .py(6)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(isErr ? t.ansi1 + "1a" : t.ansi2 + "1a")
      .child(
        div()
          .flex_1()
          .min_w(0)
          .text_size(11.5)
          .text_color(isErr ? t.ansi1 : t.ansi2)
          .child(isErr ? this.actionError : this.actionNotice),
      )
      .child(
        div()
          .id("pv-dismiss-banner")
          .px(6)
          .cursor_pointer()
          .text_color(t.muted)
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => {
            this.actionError = null;
            this.actionNotice = null;
            cx.notify();
          })
          .child("×"),
      );
  }

  treeSidebar(t, visibleFiles) {
    const tree = buildTree(visibleFiles);
    const filtering = Boolean(this.filterText.trim());
    const rows = [];

    const walk = (nodes, depth) => {
      for (const node of nodes) {
        if (node.kind === "dir") {
          const closed = !filtering && this.closedDirs.has(node.path);
          rows.push(
            h_flex()
              .id(`pv-dir-${node.path}`)
              .h(25)
              .flex_none()
              .pl(8 + depth * 14)
              .pr(8)
              .gap(5)
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .tooltip(node.path)
              .on_click((_e, cx) => {
                if (this.closedDirs.has(node.path)) this.closedDirs.delete(node.path);
                else this.closedDirs.add(node.path);
                cx.notify();
              })
              .child(svg(CHROME(closed ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
              .child(svg(CHROME("folder")).size(12).flex_none().text_color(t.dim))
              .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(node.name))
              .when(closed, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(String(node.count)))),
          );
          if (!closed) {
            walk(node.dirs, depth + 1);
            for (const f of node.files) walk([f], depth + 1);
          }
        } else {
          const f = node.file;
          const selected = this.selectedPath === f.path;
          const isReviewed = this.reviewed.has(f.path);
          rows.push(
            h_flex()
              .id(`pv-tf-${f.path}`)
              .h(25)
              .flex_none()
              .pl(8 + depth * 14)
              .pr(8)
              .gap(6)
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .when(selected, (el) => el.bg(t.selected))
              .hover((s) => s.bg(selected ? t.selected : t.hover))
              .tooltip(f.path)
              .on_click((_e, cx) => {
                this.selectFromTree(f.path, visibleFiles);
                cx.notify();
              })
              .child(
                div()
                  .w(10)
                  .flex_none()
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(markColor(t, f.mark))
                  .child(f.mark),
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12)
                  .text_color(isReviewed ? t.dim : t.foreground)
                  .child(node.name),
              )
              .when(isReviewed, (e) =>
                e.child(svg(ICON("check")).size(11).flex_none().text_color(t.ansi2)),
              )
              .when(!isReviewed && selected, (e) =>
                e.child(div().w(6).h(6).flex_none().rounded(3).bg(t.blocked)),
              ),
          );
        }
      }
    };

    walk(tree, 0);

    return v_flex()
      .id("pv-tree-pane")
      .w(260)
      .flex_none()
      .min_h(0)
      .border_r(1)
      .border_color(t.border)
      .bg(t.background)
      .child(
        h_flex()
          .flex_none()
          .p(8)
          .gap(4)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(
            Input.new(this.filterInput)
              .flex_1()
              .min_w(0)
              .h(28)
              .px(8)
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(12),
          )
          .when(filtering, (el) =>
            el.child(
              h_flex()
                .id("pv-clear-filter")
                .size(22)
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(4)
                .cursor_pointer()
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.filterInput.set_value("");
                  this.filterText = "";
                  cx.notify();
                })
                .child("×"),
            ),
          ),
      )
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .child(
            v_flex()
              .id("pv-tree-scroll")
              .absolute()
              .inset_0()
              .overflow_y_scroll()
              .p(6)
              .gap(1)
              .when(rows.length > 0, (e) => e.children(rows))
              .when(rows.length === 0, (e) =>
                e.child(
                  div()
                    .p(10)
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child(filtering ? "No matching files." : "No changed files."),
                ),
              ),
          )
          .child(Scrollbar.vertical("pv-tree-scroll").viewport_from_layout().absolute().top(0).bottom(0).right(0).w(8)),
      );
  }

  renderDiffLine(t, line, lang, fontSize, fontFamily, rowH, borderCol, isLast, wide) {
    const bg = line.kind === "+" ? t.ansi2 + "2e" : line.kind === "-" ? t.ansi1 + "2e" : null;
    const signColor = line.kind === "+" ? t.ansi2 : line.kind === "-" ? t.ansi1 : t.dim;
    if (line._pieces === undefined) {
      const raw = tokenize(line.text, lang);
      line._pieces = raw ? raw.map((p) => ({ tone: p.tone, text: hard(p.text) })) : null;
      line._plain = line._pieces ? null : hard(line.text);
    }
    const pieces = line._pieces;

    return h_flex()
      .when(wide > 0, (e) => e.w(wide))
      .when(wide <= 0, (e) => e.w_full())
      .h(rowH)
      .flex_none()
      .px(12)
      .child(
        h_flex()
          .size_full()
          .items_center()
          .overflow_hidden()
          .bg(t.background)
          .border_l(1)
          .border_r(1)
          .when(isLast, (e) => e.border_b(1).rounded_b(8))
          .border_color(borderCol)
          .font_family(fontFamily)
          .when(Boolean(bg), (e) => e.bg(bg))
          .child(
            div()
              .w(42)
              .flex_none()
              .pr(6)
              .text_right()
              .text_size(fontSize - 1)
              .text_color(t.dim)
              .child(line.oldNum != null ? String(line.oldNum) : ""),
          )
          .child(
            div()
              .w(42)
              .flex_none()
              .pr(6)
              .text_right()
              .text_size(fontSize - 1)
              .text_color(t.dim)
              .child(line.newNum != null ? String(line.newNum) : ""),
          )
          .child(
            div()
              .w(16)
              .flex_none()
              .text_center()
              .text_size(fontSize)
              .text_color(signColor)
              .child(line.kind === " " ? "\u00a0" : line.kind),
          )
          .child(
            pieces
              ? h_flex()
                  .flex_1()
                  .min_w(0)
                  .overflow_hidden()
                  .whitespace_nowrap()
                  .text_size(fontSize)
                  .children(
                    pieces.map((p) =>
                      div()
                        .flex_none()
                        .whitespace_nowrap()
                        .text_color(p.tone ? t[toneColor[p.tone]] : t.foreground)
                        .child(p.text),
                    ),
                  )
              : div()
                  .flex_1()
                  .min_w(0)
                  .overflow_hidden()
                  .whitespace_nowrap()
                  .text_size(fontSize)
                  .text_color(t.foreground)
                  .child(line._plain),
          ),
      );
  }

  fileHeadRow(t, f, isExpanded, isReviewed, isSelected, wide) {
    const { dir, name } = splitDisplayPath(f.path);
    const badge = fileBadge(f.path);
    const badgeColor = t[badge.slot] || t.muted;
    const borderCol = isSelected ? t.accent : t.border;

    return h_flex()
      .when(wide > 0, (e) => e.w(wide))
      .when(wide <= 0, (e) => e.w_full())
      .h(36)
      .flex_none()
      .px(12)
      .child(
        h_flex()
          .size_full()
          .px(12)
          .gap(8)
          .items_center()
          .bg(t.surface)
          .border_1()
          .border_color(borderCol)
          .when(isExpanded, (e) => e.rounded_t(8))
          .when(!isExpanded, (e) => e.rounded(8))
          .cursor_pointer()
          .child(svg(CHROME(isExpanded ? "chevron-down" : "chevron-right")).size(11).flex_none().text_color(t.dim))
          .child(
            div()
              .w(24)
              .flex_none()
              .text_center()
              .text_size(10)
              .font_bold()
              .text_color(badgeColor)
              .child(badge.label),
          )
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .items_center()
              .overflow_hidden()
              .when(Boolean(dir), (el) =>
                el.child(div().truncate().text_size(12).text_color(t.muted).child(dir)),
              )
              .child(
                div()
                  .flex_none()
                  .text_size(12.5)
                  .font_semibold()
                  .text_color(isReviewed ? t.dim : t.foreground)
                  .child(name),
              ),
          )
          .child(
            h_flex()
              .flex_none()
              .gap(5)
              .items_center()
              .text_size(11.5)
              .when(f.add > 0, (e) => e.child(div().text_color(t.ansi2).child(`+${f.add}`)))
              .when(f.del > 0, (e) => e.child(div().text_color(t.ansi1).child(`-${f.del}`))),
          )
          .child(
            h_flex()
              .flex_none()
              .ml(6)
              .px(6)
              .py(2)
              .gap(5)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .child(
                h_flex()
                  .size(13)
                  .items_center()
                  .justify_center()
                  .rounded(3)
                  .border_1()
                  .border_color(isReviewed ? t.ansi2 : t.border)
                  .when(isReviewed, (e) => e.bg(t.ansi2 + "33").child(svg(ICON("check")).size(9).text_color(t.ansi2))),
              )
              .child(
                div()
                  .text_size(11.5)
                  .text_color(isReviewed ? t.ansi2 : t.muted)
                  .child("Reviewed"),
              ),
          ),
      );
  }

  changesView(t, visibleFiles) {
    const fontFamily = settings()?.font_family ?? "JetBrains Mono";
    const fontSize = Math.max(11, Math.min(14, Number(settings()?.font_size) || 12));
    const lineH = Math.round(fontSize * 1.6);

    const rows = [];
    const sizes = [];
    const fileIndex = new Map();
    const push = (row, size) => {
      rows.push(row);
      sizes.push(size);
    };

    for (const f of visibleFiles) {
      const isExpanded = this.expanded.has(f.path);
      const isReviewed = this.reviewed.has(f.path);
      const isSelected = this.selectedPath === f.path;
      const borderCol = isSelected ? t.accent : t.border;
      fileIndex.set(f.path, rows.length);
      push({ kind: "head", key: `h:${f.path}`, f, isExpanded, isReviewed, isSelected }, 36);

      if (isExpanded) {
        if (this.diffLoading && !this.diffs.has(f.path)) {
          push({ kind: "notice", key: `n:${f.path}`, borderCol, loading: true, text: "Loading diff…", isLast: true }, 38);
        } else {
          const parsed = this.parsedDiff(f.path);
          if (parsed.binary) {
            push({ kind: "notice", key: `n:${f.path}`, borderCol, text: "Binary file not shown.", isLast: true }, 38);
          } else if (parsed.empty) {
            const msg = parsed.renamedFrom
              ? `Renamed from ${parsed.renamedFrom} (no content changes).`
              : "No diff lines available for this file.";
            push({ kind: "notice", key: `n:${f.path}`, borderCol, text: msg, isLast: true }, 38);
          } else {
            const lang = language(f.path);
            let lineIdx = 0;
            for (let hi = 0; hi < parsed.hunks.length; hi++) {
              const h = parsed.hunks[hi];
              push({ kind: "hunk", key: `k:${f.path}:${hi}`, borderCol, h, first: hi === 0, isLast: false }, 26);
              for (let li = 0; li < h.lines.length; li++) {
                push({ kind: "line", key: `l:${f.path}:${lineIdx++}`, borderCol, line: h.lines[li], lang, isLast: false }, lineH);
              }
            }
            if (parsed.cut) {
              push({
                kind: "notice",
                key: `c:${f.path}`,
                borderCol,
                text: "Diff truncated for performance. Open in browser to view the full file.",
                isLast: true,
              }, 32);
            } else if (rows.length > 0) {
              rows[rows.length - 1].isLast = true;
            }
          }
        }
      }
      push({ kind: "gap", key: `g:${f.path}` }, 8);
    }

    if (this.pendingScrollPath && fileIndex.has(this.pendingScrollPath)) {
      this.cardsScroll.scroll_to_item(fileIndex.get(this.pendingScrollPath), "top");
      this.pendingScrollPath = null;
    }

    const wide = this.cardsWidth || this.cardsScroll?.viewport_size?.().width || 0;
    const renderRow = (r) => {
      if (r.kind === "gap") return h_flex().when(wide > 0, (e) => e.w(wide)).when(wide <= 0, (e) => e.w_full()).h(8).flex_none();
      if (r.kind === "head") return this.fileHeadRow(t, r.f, r.isExpanded, r.isReviewed, r.isSelected, wide);
      if (r.kind === "hunk") {
        const h = r.h;
        return h_flex()
          .when(wide > 0, (e) => e.w(wide))
          .when(wide <= 0, (e) => e.w_full())
          .h(26)
          .flex_none()
          .px(12)
          .child(
            h_flex()
              .size_full()
              .px(10)
              .gap(8)
              .items_center()
              .bg(t.surface)
              .border_l(1)
              .border_r(1)
              .border_t(r.first ? 0 : 1)
              .border_b(1)
              .when(r.isLast, (e) => e.rounded_b(8))
              .border_color(r.borderCol)
              .font_family(fontFamily)
              .text_size(fontSize - 1)
              .text_color(t.muted)
              .child(div().flex_none().child(`@@ -${h.old},${h.oldCount} +${h.next},${h.nextCount} @@`))
              .when(Boolean(h.note), (el) => el.child(div().min_w(0).truncate().text_color(t.dim).child(h.note))),
          );
      }
      if (r.kind === "notice") {
        return h_flex()
          .when(wide > 0, (e) => e.w(wide))
          .when(wide <= 0, (e) => e.w_full())
          .h(r.loading || r.text !== "Diff truncated for performance. Open in browser to view the full file." ? 38 : 32)
          .flex_none()
          .px(12)
          .child(
            h_flex()
              .size_full()
              .px(12)
              .gap(8)
              .items_center()
              .bg(t.surface)
              .border_l(1)
              .border_r(1)
              .border_b(1)
              .rounded_b(8)
              .border_color(r.borderCol)
              .when(Boolean(r.loading), (e) => e.child(svg(CHROME("spinner")).size(13).text_color(t.muted).spin(900)))
              .child(div().text_size(11.5).text_color(t.dim).child(r.text)),
          );
      }
      return this.renderDiffLine(t, r.line, r.lang, fontSize, fontFamily, lineH, r.borderCol, r.isLast, wide);
    };

    const content =
      visibleFiles.length > 0
        ? v_virtual_list(
            "pv-cards-scroll",
            rows.length,
            sizes,
            (i) => rows[i].key,
            (range) => {
              const out = [];
              for (let i = range.start; i < range.end; i++) out.push(renderRow(rows[i]));
              return out;
            },
          )
            .track_scroll(this.cardsScroll)
            .size_full()
            .on_item_click((key, cx) => {
              if (key.startsWith("h:")) {
                const path = key.slice(2);
                const w = this.cardsWidth || this.cardsScroll?.viewport_size?.().width || 0;
                if (w > 0 && this.lastClickX != null && this.lastClickX >= w - 108) {
                  this.toggleReviewed(path);
                } else {
                  this.toggleCard(path);
                }
                this.lastClickX = null;
                cx.notify();
              }
            })
        : v_flex()
            .size_full()
            .py(32)
            .items_center()
            .justify_center()
            .child(
              div()
                .text_size(12.5)
                .text_color(t.dim)
                .child(this.filterText.trim() ? "No files match your filter." : "No changed files in this pull request."),
            );

    return h_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .items_stretch()
      .when(this.showTree, (el) => el.child(this.treeSidebar(t, visibleFiles)))
      .child(
        div()
          .relative()
          .flex_1()
          .h_full()
          .min_w(0)
          .min_h(0)
          .on_size_change((size, cx) => {
            const zoom = Number(settings()?.zoom) || 1;
            const w = Math.floor(size.width / zoom);
            if (w > 0 && w !== this.cardsWidth) {
              this.cardsWidth = w;
              cx.notify();
            }
          })
          .on_mouse_down("left", (e) => {
            const zoom = Number(settings()?.zoom) || 1;
            this.lastClickX = e.local_position ? e.local_position.x / zoom : null;
          })
          .child(div().absolute().inset_0().pt(12).child(content))
          .when(visibleFiles.length > 0, (el) =>
            el.child(Scrollbar.vertical("pv-cards-scroll").viewport_from_layout().absolute().inset_0()),
          ),
      );
  }

  overviewView(t) {
    const pr = this.pr;
    if (!pr) return div().flex_1();
    const author = pr.author?.login || pr.author?.name || "unknown";
    const checks = summarizeChecks(this.checks ?? pr.statusCheckRollup);
    const commits = Array.isArray(pr.commits) ? pr.commits : [];
    const reviews = Array.isArray(pr.reviews) ? pr.reviews : [];
    const isOpen = String(pr.state ?? "OPEN").toUpperCase() === "OPEN";
    const mergeState = String(pr.mergeStateStatus ?? "").toUpperCase();
    const mergeStateInfo =
      mergeState === "BLOCKED" ? { label: "Blocked", color: t.blocked }
      : mergeState === "DIRTY" ? { label: "Conflicts", color: t.ansi1 }
      : mergeState === "UNSTABLE" ? { label: "Unstable", color: t.ansi1 }
      : mergeState === "BEHIND" ? { label: "Behind base", color: t.blocked }
      : mergeState === "CLEAN" ? { label: "Ready", color: t.ansi2 }
      : null;

    // Keep latest meaningful review per reviewer
    const latestReviews = new Map();
    for (const r of reviews) {
      const who = r.author?.login;
      if (!who) continue;
      if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "COMMENTED") {
        latestReviews.set(who, r);
      }
    }
    const reviewList = [...latestReviews.values()];

    const section = (title, count, content, extra = null) =>
      v_flex()
        .w_full()
        .flex_none()
        .rounded(8)
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .overflow_hidden()
        .child(
          h_flex()
            .px(12)
            .py(8)
            .gap(6)
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(12).font_semibold().text_color(t.foreground).child(title))
            .when(count != null, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(String(count))))
            .child(div().flex_1())
            .when(Boolean(extra), (el) => el.child(extra)),
        )
        .child(content);

    const checkColor = (bucket) =>
      bucket === "pass" ? t.ansi2 : bucket === "fail" ? t.ansi1 : bucket === "pending" ? t.blocked : t.dim;

    const checksSummary =
      checks.total === 0
        ? "none reported"
        : [
            checks.passed ? `${checks.passed} passed` : null,
            checks.failed ? `${checks.failed} failed` : null,
            checks.pending ? `${checks.pending} pending` : null,
            checks.skipped ? `${checks.skipped} skipped` : null,
          ]
            .filter(Boolean)
            .join(" · ") + ` (${checks.total})`;

    const checksHeaderExtra = h_flex()
      .gap(6)
      .items_center()
      .when(Boolean(isOpen && mergeStateInfo), (el) =>
        el.child(
          div()
            .px(6)
            .py(1)
            .rounded(4)
            .bg(t.raised)
            .text_size(10.5)
            .font_medium()
            .text_color(mergeStateInfo.color)
            .child(mergeStateInfo.label),
        ),
      )
      .when(this.metaLoading, (el) =>
        el.child(svg(CHROME("spinner")).size(11).text_color(t.muted).spin(900)),
      );

    return div()
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        v_flex()
          .id("pv-overview-scroll")
          .absolute()
          .inset_0()
          .overflow_y_scroll()
          .p(16)
          .gap(12)
          .child(
            h_flex()
              .flex_wrap()
              .gap(8)
              .items_center()
              .text_size(12)
              .text_color(t.muted)
              .child(div().font_medium().text_color(t.foreground).child(`@${author}`))
              .child(div().child("wants to merge"))
              .child(
                div()
                  .px(7)
                  .py(2)
                  .rounded(5)
                  .bg(t.raised)
                  .text_size(11.5)
                  .text_color(t.accent)
                  .child(pr.headRefName || "head"),
              )
              .child(div().child("→"))
              .child(
                div()
                  .px(7)
                  .py(2)
                  .rounded(5)
                  .bg(t.raised)
                  .text_size(11.5)
                  .text_color(t.foreground)
                  .child(pr.baseRefName || "base"),
              )
              .when(Boolean(pr.createdAt), (el) =>
                el.child(div().text_color(t.dim).child(`· opened ${relativeTime(pr.createdAt)}`)),
              ),
          )
          .child(
            section(
              "Description",
              null,
              div()
                .p(12)
                .text_size(12.5)
                .text_color(pr.body?.trim() ? t.foreground : t.dim)
                .child(pr.body?.trim() || "No description provided."),
            ),
          )
          .when(checks.total > 0 || isOpen, (el) =>
            el.child(
              section(
                "Checks",
                checksSummary,
                checks.total > 0
                  ? v_flex()
                      .p(6)
                      .gap(2)
                      .children(
                        checks.items.map((c, idx) =>
                          h_flex()
                            .id(`pv-chk-${idx}`)
                            .px(8)
                            .py(5)
                            .gap(8)
                            .items_center()
                            .rounded(6)
                            .when(/^https?:\/\//i.test(c.url), (e) =>
                              e
                                .cursor_pointer()
                                .hover((s) => s.bg(t.hover))
                                .on_click((_e, cx) => cx.open_url(c.url)),
                            )
                            .child(div().w(7).h(7).flex_none().rounded(4).bg(checkColor(c.bucket)))
                            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(c.name))
                            .when(Boolean(c.workflow && c.workflow !== c.name), (e) =>
                              e.child(div().text_size(11).text_color(t.dim).child(c.workflow)),
                            )
                            .child(div().text_size(11).text_color(checkColor(c.bucket)).child(c.bucket)),
                        ),
                      )
                  : div().p(12).text_size(12).text_color(t.dim).child("No checks reported yet."),
                checksHeaderExtra,
              ),
            ),
          )
          .when(reviewList.length > 0, (el) =>
            el.child(
              section(
                "Reviews",
                reviewList.length,
                v_flex()
                  .p(8)
                  .gap(6)
                  .children(
                    reviewList.map((r) => {
                      const col =
                        r.state === "APPROVED" ? t.ansi2 : r.state === "CHANGES_REQUESTED" ? t.ansi1 : t.muted;
                      return h_flex()
                        .gap(8)
                        .items_center()
                        .child(div().text_size(12).font_medium().text_color(t.foreground).child(`@${r.author.login}`))
                        .child(div().text_size(11).text_color(col).child(r.state.replace(/_/g, " ").toLowerCase()))
                        .when(Boolean(r.submittedAt), (e) =>
                          e.child(div().text_size(11).text_color(t.dim).child(relativeTime(r.submittedAt))),
                        );
                    }),
                  ),
              ),
            ),
          )
          .when(commits.length > 0, (el) =>
            el.child(
              section(
                "Commits",
                commits.length,
                v_flex()
                  .p(6)
                  .gap(2)
                  .children(
                    commits.map((c) => {
                      const sha = String(c.oid || "").slice(0, 7);
                      const who = c.authors?.[0]?.login || c.authors?.[0]?.name || "";
                      return h_flex()
                        .px(8)
                        .py(5)
                        .gap(8)
                        .items_center()
                        .rounded(6)
                        .child(svg(ICON("commit")).size(12).flex_none().text_color(t.dim))
                        .child(div().flex_none().text_size(11.5).text_color(t.accent).child(sha))
                        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(c.messageHeadline || ""))
                        .when(Boolean(who), (e) => e.child(div().text_size(11).text_color(t.dim).child(who)))
                        .when(Boolean(c.committedDate), (e) =>
                          e.child(div().text_size(11).text_color(t.dim).child(relativeTime(c.committedDate))),
                        );
                    }),
                  ),
              ),
            ),
          ),
      )
      .child(Scrollbar.vertical("pv-overview-scroll").viewport_from_layout().absolute().top(0).bottom(0).right(0).w(9));
  }

  render(cx) {
    this.updateTitle(cx);
    for (const [name, value] of Object.entries(this.pending)) {
      try {
        if (value === null) localStorage.removeItem(name);
        else localStorage.setItem(name, value);
      } catch {}
    }
    this.pending = {};
    this.requests(cx);

    const t = theme();
    const visibleFiles = filterFiles(this.files, this.filterText);
    const bannerEl = this.banner(t);

    let content;
    if (!this.req) {
      content = v_flex()
        .flex_1()
        .items_center()
        .justify_center()
        .child(div().text_size(12.5).text_color(t.dim).child("Select a pull request from the Pull Requests panel."));
    } else if (this.loading && !this.pr) {
      content = v_flex()
        .flex_1()
        .items_center()
        .justify_center()
        .gap(10)
        .child(svg(CHROME("spinner")).size(18).text_color(t.muted).spin(900))
        .child(div().text_size(12.5).text_color(t.dim).child(`Loading PR #${this.req.number}…`));
    } else if (this.error && !this.pr) {
      content = v_flex()
        .flex_1()
        .items_center()
        .justify_center()
        .px(24)
        .gap(10)
        .child(div().text_size(12.5).text_color(t.ansi1).child(this.error))
        .child(
          div()
            .id("pv-retry")
            .px(12)
            .py(6)
            .rounded(6)
            .bg(t.raised)
            .hover((s) => s.bg(t.hover))
            .cursor_pointer()
            .text_size(12)
            .text_color(t.foreground)
            .on_click((_e, cx) => this.load(cx))
            .child("Try again"),
        );
    } else {
      content = this.activeTab === "overview" ? this.overviewView(t) : this.changesView(t, visibleFiles);
    }

    return v_flex()
      .id("pr-view-root")
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .child(this.headerBar(t))
      .when(Boolean(this.pr), (el) => el.child(this.tabBar(t, visibleFiles)))
      .when(Boolean(bannerEl), (el) => el.child(bannerEl))
      .child(content);
  }
}
