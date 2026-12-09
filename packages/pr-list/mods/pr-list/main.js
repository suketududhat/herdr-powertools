// Pull Requests sidebar panel: lists open GitHub PRs for the active
// terminal's repository via `gh pr list` and opens a clicked PR in the `pr-view` pane.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, panes, focused, exec, theme, props, layout, checking, nextCommand, run, shared, setShared, openOverlay } from "herdr";
import CreatePrDialog from "./create-pr.js";

const MOD = "pr-list";
const VIEW_MOD = "pr-view";
const VIEW_OPEN = `${VIEW_MOD}.open`;
const REFRESH_KEY = `${MOD}.refresh`;
const REFRESH_MS = 60000;
const TIMEOUT_MS = 20000;
const LIMIT = 50;

const held = new Map();
function terminalFolder(space, tab) {
  const all = panes().filter((p) => p.terminal && p.cwd);
  const tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  return (all.find((p) => p.tab === tab) ?? all.find((p) => tabs.has(p.tab)))?.cwd ?? null;
}

function location() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  if (pane?.mod && held.has(pane.tab)) return held.get(pane.tab);
  const on = f?.pane === null
    ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null)
    : (space?.machine ?? null);
  const at = {
    cwd: pane?.cwd || f?.cwd || terminalFolder(space, pane?.tab ?? f?.tab) || space?.folder || null,
    on,
  };
  if (pane && !pane.mod && at.cwd) held.set(pane.tab, at);
  return at;
}

const placeKey = (loc) => `${loc?.on ?? ""}\n${loc?.cwd ?? ""}`;
const storeKey = (key) => `pr-list:v1:${key}`;

function readCache(key) {
  try {
    const raw = JSON.parse(localStorage.getItem(storeKey(key)) ?? "null");
    if (raw && Array.isArray(raw.items)) return { items: raw.items, at: Number(raw.at) || 0 };
  } catch {}
  return null;
}

function writeCache(key, entry) {
  try {
    localStorage.setItem(storeKey(key), JSON.stringify(entry));
  } catch {}
}

function visible() {
  const walk = (node, shown) => {
    if (!node || typeof node !== "object") return false;
    const here = shown && !node.hidden;
    if (node.type === "block") return here && node.content?.mod === MOD;
    if (node.type === "stack") {
      return (node.children ?? []).some((c) => walk(c, here && c.id === node.active));
    }
    return (node.children ?? []).some((c) => walk(c, here));
  };
  return walk(layout(), true);
}

function inSheet() {
  const find = (node, id) => {
    if (!node || typeof node !== "object") return null;
    if (node.id === id) return node;
    for (const c of node.children ?? []) {
      const m = find(c, id);
      if (m) return m;
    }
    return null;
  };
  const hasMod = (node) => {
    if (!node || typeof node !== "object") return false;
    if (node.type === "block") return node.content?.mod === MOD;
    return (node.children ?? []).some(hasMod);
  };
  const sheet = find(layout(), "sheet");
  return Boolean(sheet && hasMod(sheet));
}

function summarizeChecks(rollup) {
  const list = Array.isArray(rollup) ? rollup : [];
  let passed = 0, failed = 0, skipped = 0, pending = 0;
  for (const c of list) {
    const s = String(c.status ?? c.state ?? "").toUpperCase();
    const conc = String(c.conclusion ?? "").toUpperCase();
    const val = conc || s;
    if (val === "SUCCESS") passed++;
    else if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(val)) failed++;
    else if (["SKIPPED", "NEUTRAL", "STALE"].includes(val)) skipped++;
    else pending++;
  }
  return { total: list.length, passed, failed, skipped, pending };
}

function cleanError(err) {
  const msg = String(err?.message ?? err ?? "").trim();
  if (/not a git repository/i.test(msg)) return "Not a Git repository.";
  if (/not logged into any github hosts|gh auth login/i.test(msg)) return "GitHub CLI is not logged in. Run `gh auth login`.";
  if (/none of the git remotes|could not determine base repository/i.test(msg)) return "No GitHub remote found for this repository.";
  if (/ENOENT|program not found|cannot find/i.test(msg)) return "GitHub CLI (`gh`) was not found on PATH.";
  return msg || "Could not load pull requests.";
}

export default class PullRequests extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.createPr) {
      this.dialog = new CreatePrDialog();
      this.dialog.init(p, cx);
      return;
    }
    this.cache = new Map();
    this.loc = null;
    this.key = "";
    this.items = [];
    this.loaded = false;
    this.loading = false;
    this.error = null;
    this.fetchedAt = 0;
    this.token = 0;
    this.wasVisible = false;
    this.seenRefresh = 0;

    if (!checking()) {
      cx.timer.every(1000, () => {
        if (!visible()) this.wasVisible = false;
      });
      cx.timer.every(REFRESH_MS, (cx) => {
        if (visible() && this.loc?.cwd && !this.loading) this.load(this.loc, cx);
      });
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "refresh") {
            const loc = this.loc?.cwd ? this.loc : location();
            if (loc?.cwd && !this.loading) this.load(loc, cx);
          }
        }
      });
    }
  }

  load(loc, cx) {
    if (!loc?.cwd || checking()) return;
    const key = placeKey(loc);
    const token = ++this.token;
    this.loading = true;
    this.error = null;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (token !== this.token) return;
      cx.notify();
      try {
        const res = await exec(
          "gh",
          ["pr", "list", "--state", "open", "--limit", String(LIMIT), "--json", "number,title,author,url,isDraft,mergeable,statusCheckRollup"],
          { cwd: loc.cwd, on: loc.on, timeout: TIMEOUT_MS },
        );
        if (token !== this.token) return;
        if (res.code !== 0) throw new Error(res.stderr || "gh pr list failed");
        const parsed = JSON.parse(res.stdout || "[]");
        const items = Array.isArray(parsed) ? parsed : [];
        const entry = { items, at: Date.now() };
        this.cache.set(key, entry);
        writeCache(key, entry);
        if (this.key === key) {
          this.items = items;
          this.loaded = true;
          this.fetchedAt = entry.at;
          this.error = null;
        }
      } catch (e) {
        if (token !== this.token) return;
        if (this.key === key) {
          this.error = cleanError(e);
          this.loaded = true;
        }
      } finally {
        if (token === this.token) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  syncContext(shown, cx) {
    const loc = location();
    const key = placeKey(loc);
    const becameVisible = shown && !this.wasVisible;
    this.wasVisible = shown;

    if (key !== this.key) {
      this.key = key;
      this.loc = loc;
      this.token++;
      this.loading = false;
      this.error = null;
      const cached = this.cache.get(key) ?? readCache(key);
      if (cached) {
        this.cache.set(key, cached);
        this.items = cached.items;
        this.loaded = true;
        this.fetchedAt = cached.at;
      } else {
        this.items = [];
        this.loaded = false;
        this.fetchedAt = 0;
      }
      if (shown && loc.cwd) this.load(loc, cx);
      return;
    }

    if (becameVisible && loc.cwd && !this.loading) {
      this.load(loc, cx);
    }
  }

  openPr(pr) {
    if (!this.loc?.cwd || !pr?.number) return;
    const space = spaces().find((s) => s.active);
    const f = focused();
    const tab = f?.tab ?? space?.tabs?.find((t) => t.active)?.id ?? space?.tabs?.[0]?.id;
    if (!tab) return;
    const here = panes().filter((p) => p.tab === tab);
    const existing = here.find((p) => p.mod === VIEW_MOD);
    const beside = here.find((p) => p.pane === f?.pane) ?? here[0];
    if (!existing && !beside) return;
    setShared(VIEW_OPEN, {
      tab,
      cwd: this.loc.cwd,
      on: this.loc.on ?? null,
      number: pr.number,
      url: typeof pr.url === "string" ? pr.url : null,
      preview: pr,
      at: Date.now(),
    });
    if (existing) run("pane.focus", { pane: existing.pane });
    else run("pane.split", { pane: beside.pane, direction: "right", mod: VIEW_MOD, props: { tab } });
  }

  checkRefresh(cx) {
    const sig = shared(REFRESH_KEY);
    if (!sig || !sig.at || sig.at === this.seenRefresh) return;
    this.seenRefresh = sig.at;
    if (this.loc?.cwd && sig.cwd === this.loc.cwd && (sig.on ?? null) === (this.loc.on ?? null) && !this.loading) {
      this.load(this.loc, cx);
    }
  }

  openCreateDialog() {
    if (!this.loc?.cwd) return;
    const space = spaces().find((s) => s.active);
    const f = focused();
    const tab = f?.tab ?? space?.tabs?.find((t) => t.active)?.id ?? space?.tabs?.[0]?.id ?? null;
    openOverlay({
      mod: MOD,
      kind: "dialog",
      width: 560,
      height: 520,
      props: { createPr: { cwd: this.loc.cwd, on: this.loc.on ?? null, tab } },
    });
  }

  render(cx) {
    if (this.dialog) return this.dialog.render(cx);
    const t = theme();
    const shown = visible();
    if (!checking()) {
      this.syncContext(shown, cx);
      this.checkRefresh(cx);
    }

    const p = props();
    const bare = p?.bare === true || (!p?.overlay && inSheet());

    const newBtn = h_flex()
      .id("pr-new")
      .size(24)
      .items_center()
      .justify_center()
      .rounded(6)
      .cursor_pointer()
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("New pull request")
      .on_click(() => this.openCreateDialog())
      .child(svg(`mods/${MOD}/plus.svg`).size(13));

    const refreshBtn = h_flex()
      .id("pr-refresh")
      .size(24)
      .items_center()
      .justify_center()
      .rounded(6)
      .cursor_pointer()
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("Refresh pull requests")
      .on_click((_e, cx) => {
        if (this.loc?.cwd) this.load(this.loc, cx);
      })
      .child(
        svg(`mods/${MOD}/refresh.svg`)
          .size(13)
          .when(this.loading, (el) => el.spin(900)),
      );

    const header = h_flex()
      .id("pr-head")
      .flex_none()
      .h(bare ? 32 : 42)
      .px(14)
      .gap(6)
      .items_center()
      .when(!bare, (el) => el.border_b(1).border_color(t.border))
      .child(
        div()
          .text_size(12.5)
          .text_color(t.foreground)
          .when(bare, (el) => el.font_medium())
          .when(!bare, (el) => el.font_semibold())
          .child("Pull Requests"),
      )
      .when(this.loaded && !this.error, (el) =>
        el.child(
          div()
            .text_size(11.5)
            .text_color(t.dim)
            .child(String(this.items.length)),
        ),
      )
      .child(div().flex_1())
      .when(Boolean(this.loc?.cwd), (el) => el.child(newBtn))
      .child(refreshBtn);

    const row = (pr) => {
      const author = pr.author?.login || pr.author?.name || "unknown";
      const draft = Boolean(pr.isDraft);
      const conflicts = pr.mergeable === "CONFLICTING";
      const checks = summarizeChecks(pr.statusCheckRollup);
      const url = typeof pr.url === "string" ? pr.url : "";

      const checkParts = [];
      if (checks.total > 0) {
        const onlyOneKind =
          [checks.passed, checks.failed, checks.skipped, checks.pending].filter((n) => n > 0).length === 1;
        if (onlyOneKind) {
          if (checks.passed) checkParts.push({ text: `${checks.passed}/${checks.total} pass`, color: t.ansi2 });
          else if (checks.failed) checkParts.push({ text: `${checks.failed}/${checks.total} fail`, color: t.ansi1 });
          else if (checks.skipped) checkParts.push({ text: `${checks.skipped}/${checks.total} skip`, color: t.dim });
          else checkParts.push({ text: `${checks.pending}/${checks.total} run`, color: t.blocked });
        } else {
          if (checks.passed) checkParts.push({ text: `${checks.passed} pass`, color: t.ansi2 });
          if (checks.failed) checkParts.push({ text: `${checks.failed} fail`, color: t.ansi1 });
          if (checks.skipped) checkParts.push({ text: `${checks.skipped} skip`, color: t.dim });
          if (checks.pending) checkParts.push({ text: `${checks.pending} run`, color: t.blocked });
          checkParts.push({ text: `/${checks.total}`, color: t.dim });
        }
      }
      const checkTip = checks.total > 0
        ? `Checks: ${checks.passed} passed, ${checks.failed} failed, ${checks.skipped} skipped${checks.pending ? `, ${checks.pending} running` : ""} (${checks.total} total)`
        : "";

      return v_flex()
        .id(`pr-${pr.number}`)
        .w_full()
        .px(12)
        .py(8)
        .gap(3)
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(`#${pr.number} ${pr.title} — click to inspect`)
        .on_click(() => {
          this.openPr(pr);
        })
        .on_mouse_down("right", (_e, cx) => {
          if (/^https?:\/\//i.test(url)) cx.open_url(url);
        })
        .child(
          h_flex()
            .w_full()
            .min_w(0)
            .gap(6)
            .items_center()
            .child(
              svg(`mods/${MOD}/pull-request.svg`)
                .size(13)
                .flex_none()
                .text_color(draft ? t.dim : t.ansi2),
            )
            .child(
              div()
                .flex_none()
                .text_size(11.5)
                .text_color(t.muted)
                .child(`#${pr.number}`),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12.5)
                .font_medium()
                .text_color(t.foreground)
                .child(pr.title || "(untitled)"),
            ),
        )
        .child(
          h_flex()
            .w_full()
            .min_w(0)
            .pl(19)
            .gap(6)
            .items_center()
            .child(
              div()
                .text_size(11.5)
                .text_color(t.dim)
                .truncate()
                .child(`@${author}`),
            )
            .when(draft, (el) =>
              el.child(
                div()
                  .flex_none()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .bg(t.raised)
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child("Draft"),
              ),
            )
            .when(checkParts.length > 0, (el) =>
              el.child(
                h_flex()
                  .flex_none()
                  .gap(4)
                  .items_center()
                  .tooltip(checkTip)
                  .children(
                    checkParts.map((part) =>
                      div().text_size(11).text_color(part.color).child(part.text),
                    ),
                  ),
              ),
            )
            .when(conflicts, (el) =>
              el.child(
                div()
                  .flex_none()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .bg(t.raised)
                  .text_size(10.5)
                  .font_medium()
                  .text_color(t.ansi1)
                  .tooltip("This branch has merge conflicts")
                  .child("Conflicts"),
              ),
            ),
        );
    };

    const body = () => {
      if (!this.loc?.cwd) {
        return v_flex()
          .flex_1()
          .items_center()
          .justify_center()
          .px(16)
          .child(div().text_size(12).text_color(t.dim).child("No active folder."));
      }
      if (this.loading && !this.items.length) {
        return v_flex()
          .flex_1()
          .items_center()
          .justify_center()
          .gap(8)
          .child(svg("mods/workspace-chrome/spinner.svg").size(16).text_color(t.muted).spin(900))
          .child(div().text_size(12).text_color(t.dim).child("Loading pull requests…"));
      }
      if (this.error && !this.items.length) {
        return v_flex()
          .flex_1()
          .items_center()
          .justify_center()
          .px(18)
          .gap(10)
          .child(div().text_size(12).text_color(t.muted).child(this.error))
          .child(
            div()
              .id("pr-retry")
              .px(10)
              .py(5)
              .rounded(6)
              .bg(t.raised)
              .hover((s) => s.bg(t.hover))
              .cursor_pointer()
              .text_size(12)
              .text_color(t.foreground)
              .on_click((_e, cx) => this.load(this.loc, cx))
              .child("Try again"),
          );
      }
      if (!this.items.length) {
        return v_flex()
          .flex_1()
          .items_center()
          .justify_center()
          .px(16)
          .child(div().text_size(12).text_color(t.dim).child("No open pull requests."));
      }
      return div()
        .relative()
        .flex_1()
        .min_h(0)
        .w_full()
        .child(
          v_flex()
            .id("pr-list-scroll")
            .size_full()
            .overflow_y_scroll()
            .px(6)
            .py(4)
            .gap(2)
            .when(Boolean(this.error), (el) =>
              el.child(
                div()
                  .px(10)
                  .py(6)
                  .mb(4)
                  .rounded(6)
                  .bg(t.raised)
                  .text_size(11.5)
                  .text_color(t.ansi1)
                  .child(this.error),
              ),
            )
            .children(this.items.map(row)),
        )
        .child(Scrollbar.vertical("pr-list-scroll").viewport_from_layout().absolute().top(0).bottom(0).right(0).w(9));
    };

    return v_flex()
      .id("pr-list-panel")
      .size_full()
      .min_w(0)
      .min_h(0)
      .text_color(t.foreground)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(header)
      .child(body());
  }
}
