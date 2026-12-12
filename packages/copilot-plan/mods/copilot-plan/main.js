// Copilot Plan & Progress panel: tracks the active Copilot CLI session's
// `plan.md` and SQLite `todos`/`todo_deps` in a single stacked scroll view,
// auto-opens when Plan Mode writes `plan.md`, and opens `plan.md` in `file-editor`.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView } from "gpui-base";
import {
  appHome,
  checking,
  exec,
  focused,
  hc,
  home,
  layout,
  nextCommand,
  panes,
  props,
  run,
  setShared,
  spaces,
  terminals,
  theme,
  window,
} from "herdr";
import { parseMarkdown, splitMarkdownTables, summarizeProgress } from "./markdown.js";

const MOD = "copilot-plan";
const EDITOR = "file-editor";
const BADGE_KEY = `${MOD}.badge`;
const POLL_MS = 2000;
const FRESH_PLAN_MS = 120000;
const PROBE_TIMEOUT_MS = 8000;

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

function activeCopilotTarget() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const allPanes = panes();
  const allTerms = terminals();
  const byAddr = new Map(allTerms.map((t) => [t.address, t]));

  const isCopilot = (pane) => {
    if (!pane?.terminal) return false;
    const term = byAddr.get(pane.terminal);
    if (pane.app === "copilot" || pane.program?.key === "copilot") return true;
    if (term?.agent === "copilot" || term?.status?.app === "copilot") return true;
    return false;
  };

  const focusedPane = f?.pane ? allPanes.find((p) => p.pane === f.pane) : null;
  if (focusedPane && isCopilot(focusedPane)) {
    const term = byAddr.get(focusedPane.terminal);
    return {
      terminal: focusedPane.terminal,
      tab: focusedPane.tab,
      pid: typeof term?.pid === "number" ? term.pid : null,
      remote: focusedPane.terminal.includes("/"),
    };
  }

  const activeTab = f?.tab ?? space?.tabs?.find((t) => t.active)?.id ?? null;
  if (activeTab) {
    const inTab = allPanes.find((p) => p.tab === activeTab && isCopilot(p));
    if (inTab) {
      const term = byAddr.get(inTab.terminal);
      return {
        terminal: inTab.terminal,
        tab: inTab.tab,
        pid: typeof term?.pid === "number" ? term.pid : null,
        remote: inTab.terminal.includes("/"),
      };
    }
  }

  return null;
}

function openInEditor(tab, filePath) {
  if (!tab || !filePath) return;
  const selected = focused()?.pane;
  const here = panes().filter((p) => p.tab === tab);
  const existing = here.find((p) => p.mod === EDITOR);
  const beside = here.find((p) => p.pane === selected) ?? here[0];
  if (!beside) return;
  setShared(`${EDITOR}.open`, { path: filePath, on: null, temporary: false, tab, at: Date.now() });
  if (existing) run("pane.focus", { pane: existing.pane });
  else run("pane.split", { pane: beside.pane, direction: "right", mod: EDITOR, props: { tab } });
}

export default class CopilotPlan extends View {
  init(_props, cx) {
    this.target = null;
    this.terminalKey = null;
    this.loading = false;
    this.token = 0;
    this.error = null;
    this.data = null;
    this.blocks = [];
    this.progress = summarizeProgress([], []);
    this.tasksCollapsed = false;
    this.expandedTodos = new Set();

    this.pidCache = new Map();
    this.sessionCache = new Map();
    this.seenPlanMtime = new Map();
    this.autoOpened = new Set();
    this.lastBadgeJson = "";

    if (!checking()) {
      cx.timer.every(POLL_MS, (cx) => {
        if (window()?.visible === false) return;
        const target = activeCopilotTarget();
        this.syncTarget(target, false, cx);
      });
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "refresh") {
            const target = activeCopilotTarget();
            this.syncTarget(target, true, cx);
          }
        }
      });
    }
  }

  publishBadge(badge) {
    const json = JSON.stringify(badge ?? null);
    if (json === this.lastBadgeJson) return;
    this.lastBadgeJson = json;
    setShared(BADGE_KEY, badge ?? null);
  }

  syncTarget(target, force, cx) {
    const key = target ? `${target.terminal}\n${target.tab}` : "";
    const changed = key !== this.terminalKey;
    this.target = target;
    if (changed) {
      this.terminalKey = key;
      this.token++;
      this.loading = false;
      this.error = null;
      this.data = null;
      this.blocks = [];
      this.progress = summarizeProgress([], []);
      this.expandedTodos.clear();
      if (!target || target.remote) {
        this.publishBadge(null);
        cx.notify();
        return;
      }
      this.probe(target, cx);
      return;
    }
    if (!target || target.remote) {
      this.publishBadge(null);
      return;
    }
    if ((force || !this.loading) && !checking()) {
      this.probe(target, cx);
    }
  }

  probe(target, cx) {
    if (!target || target.remote || checking()) return;
    const token = ++this.token;
    const isWindows = window()?.platform === "windows";
    const scriptPath = `${appHome()}/mods/${MOD}/probe.py`;
    const sessionRoot = `${home()}/.copilot/session-state`;
    this.loading = true;

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (token !== this.token) return;
      try {
        let pid = target.pid ?? this.pidCache.get(target.terminal) ?? null;
        if (!pid) {
          const info = await hc(["get", target.terminal, "--json"]);
          if (token !== this.token) return;
          if (info.code === 0 && info.stdout) {
            const parsed = JSON.parse(info.stdout);
            if (typeof parsed?.pid === "number" && parsed.pid > 0) {
              pid = parsed.pid;
              this.pidCache.set(target.terminal, pid);
            }
          }
        }
        if (!pid) {
          this.data = null;
          this.blocks = [];
          this.progress = summarizeProgress([], []);
          this.publishBadge(null);
          return;
        }

        const cachedSession = this.sessionCache.get(target.terminal) ?? "";
        const pyCmd = isWindows ? "py" : "python3";
        const pyArgs = [
          ...(isWindows ? ["-3"] : []),
          scriptPath,
          "--pid",
          String(pid),
          "--session-root",
          sessionRoot,
          ...(cachedSession ? ["--session-id", cachedSession] : []),
        ];

        const res = await exec(pyCmd, pyArgs, { timeout: PROBE_TIMEOUT_MS });
        if (token !== this.token) return;
        if (res.code !== 0) {
          throw new Error((res.stderr || "Could not probe Copilot session").trim());
        }

        const payload = JSON.parse(res.stdout || '{"found":false}');
        if (!payload?.found) {
          this.sessionCache.delete(target.terminal);
          this.data = null;
          this.blocks = [];
          this.progress = summarizeProgress([], []);
          this.publishBadge(null);
          return;
        }

        this.sessionCache.set(target.terminal, payload.sessionId);
        const blocks = payload.plan?.exists ? parseMarkdown(payload.plan.content) : [];
        const progress = summarizeProgress(payload.todos, blocks);
        this.data = payload;
        this.blocks = blocks;
        this.progress = progress;
        this.error = null;

        const hasPlan = Boolean(payload.plan?.exists);
        this.publishBadge({
          terminal: target.terminal,
          sessionId: payload.sessionId,
          hasPlan,
          total: progress.total,
          done: progress.done,
          inProgress: progress.inProgress,
          blocked: progress.blocked,
        });

        this.maybeAutoOpen(payload.sessionId, payload.plan);
      } catch (e) {
        if (token !== this.token) return;
        this.error = String(e?.message ?? e ?? "Failed to read Copilot session");
      } finally {
        if (token === this.token) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  maybeAutoOpen(sessionId, plan) {
    if (!sessionId) return;
    const exists = Boolean(plan?.exists);
    const mtimeMs = exists ? Number(plan.mtimeMs) || 0 : 0;
    const prev = this.seenPlanMtime.get(sessionId);
    this.seenPlanMtime.set(sessionId, mtimeMs);

    if (!exists || this.autoOpened.has(sessionId)) return;

    const freshOnFirstSight = prev === undefined && mtimeMs > 0 && Date.now() - mtimeMs < FRESH_PLAN_MS;
    const newlyWritten = prev !== undefined && mtimeMs !== prev;
    if (!freshOnFirstSight && !newlyWritten) return;

    this.autoOpened.add(sessionId);
    if (!visible()) {
      run("layout.select", { stack: "panel-body", child: "plan" });
      run("layout.show", { id: "panel" });
    }
  }

  renderProgressBar(t) {
    const p = this.progress;
    if (p.total <= 0) return null;
    const pct = Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100)));
    const summaryParts = [`${p.done}/${p.total} done`];
    if (p.inProgress > 0) summaryParts.push(`${p.inProgress} active`);
    if (p.blocked > 0) summaryParts.push(`${p.blocked} blocked`);

    return v_flex()
      .id("plan-progress")
      .flex_none()
      .px(14)
      .py(8)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child(summaryParts.join(" · ")))
          .child(div().text_size(11).text_color(t.dim).child(`${pct}%`)),
      )
      .child(
        div()
          .relative()
          .h(5)
          .w_full()
          .flex_none()
          .rounded(3)
          .bg(t.raised)
          .overflow_hidden()
          .when(pct > 0, (el) =>
            el.child(
              div()
                .absolute()
                .left(0)
                .top(0)
                .h_full()
                .w(`${pct}%`)
                .rounded(3)
                .bg(p.blocked > 0 ? t.ansi3 : p.done === p.total ? t.ansi2 : t.accent),
            ),
          ),
      );
  }

  renderTasksSection(t, cx) {
    const todos = this.data?.todos ?? [];
    if (todos.length === 0) return null;

    const depsByTodo = new Map();
    const titleById = new Map(todos.map((item) => [item.id, item.title || item.id]));
    for (const d of this.data?.deps ?? []) {
      if (!depsByTodo.has(d.todoId)) depsByTodo.set(d.todoId, []);
      depsByTodo.get(d.todoId).push(titleById.get(d.dependsOn) ?? d.dependsOn);
    }

    const section = v_flex().id("plan-tasks").flex_none().border_b(1).border_color(t.border);
    section.child(
      h_flex()
        .id("plan-tasks-head")
        .flex_none()
        .px(14)
        .py(8)
        .gap(6)
        .items_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.tasksCollapsed = !this.tasksCollapsed;
          cx.notify();
        })
        .child(div().text_size(10.5).text_color(t.dim).child(this.tasksCollapsed ? "▸" : "▾"))
        .child(div().text_size(11.5).font_semibold().text_color(t.muted).child("TASKS"))
        .child(div().text_size(11).text_color(t.dim).child(`${this.progress.done}/${todos.length}`)),
    );

    if (this.tasksCollapsed) return section;

    const list = v_flex().id("plan-tasks-list").flex_none().pb(6);
    for (const todo of todos) {
      const expanded = this.expandedTodos.has(todo.id);
      const deps = depsByTodo.get(todo.id) ?? [];
      const hasDetails = Boolean(todo.description || deps.length);
      const isDone = todo.status === "done";
      const isActive = todo.status === "in_progress";
      const isBlocked = todo.status === "blocked";

      const glyph = isDone ? "✓" : isActive ? "●" : isBlocked ? "!" : "○";
      const glyphColor = isDone ? t.ansi2 : isActive ? t.accent : isBlocked ? t.ansi1 : t.dim;
      const titleColor = isDone ? t.dim : isActive ? t.foreground : t.muted;

      list.child(
        v_flex()
          .id(`todo-${todo.id}`)
          .flex_none()
          .px(14)
          .py(5)
          .gap(4)
          .when(isActive, (el) => el.bg(t.selected))
          .when(hasDetails, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
          .when(hasDetails, (el) =>
            el.on_click((_e, cx) => {
              if (this.expandedTodos.has(todo.id)) this.expandedTodos.delete(todo.id);
              else this.expandedTodos.add(todo.id);
              cx.notify();
            }),
          )
          .child(
            h_flex()
              .items_start()
              .gap(8)
              .child(div().flex_none().w(12).text_size(12).font_semibold().text_color(glyphColor).child(glyph))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .text_size(12)
                  .when(isActive, (el) => el.font_medium())
                  .text_color(titleColor)
                  .child(todo.title || todo.id),
              ),
          )
          .when(expanded && Boolean(todo.description), (el) =>
            el.child(
              div()
                .pl(20)
                .text_size(11.5)
                .text_color(t.muted)
                .child(todo.description),
            ),
          )
          .when(expanded && deps.length > 0, (el) =>
            el.child(
              div()
                .pl(20)
                .text_size(11)
                .text_color(t.dim)
                .child(`Depends on: ${deps.join(", ")}`),
            ),
          ),
      );
    }

    section.child(list);
    return section;
  }

  renderPlanSection(t) {
    if (!this.data?.plan?.exists) return null;
    const content = this.data.plan.content ?? "";
    const section = v_flex().id("plan-doc").flex_none().px(14).py(10).gap(8);

    section.child(
      h_flex()
        .flex_none()
        .items_center()
        .justify_between()
        .child(div().text_size(11.5).font_semibold().text_color(t.muted).child("PLAN.MD"))
        .when(Boolean(this.data.plan.truncated), (el) =>
          el.child(div().text_size(10.5).text_color(t.ansi3).child("Truncated")),
        ),
    );

    if (!content.trim()) {
      section.child(div().text_size(12).text_color(t.dim).child("Plan file is empty."));
      return section;
    }

    const chunks = splitMarkdownTables(content);
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const mdId = `copilot-plan-md-${this.data.sessionId}-${i}`;
      if (chunk.type === "table") {
        const minW = Math.max(320, chunk.cols * 125);
        const scrollId = `copilot-plan-tbl-${this.data.sessionId}-${i}`;
        section.child(
          div()
            .relative()
            .flex_none()
            .w_full()
            .min_w(0)
            .on_scroll_wheel((e, cx) => {
              const dx = Math.abs(e.delta?.x ?? 0);
              const dy = Math.abs(e.delta?.y ?? 0);
              if (dx > dy || (e.modifiers?.shift && dy > 0)) {
                cx.stop_propagation();
              }
            })
            .child(
              div()
                .id(scrollId)
                .w_full()
                .overflow_scroll()
                .pb(10)
                .child(
                  div()
                    .w_full()
                    .min_w(minW)
                    .text_size(13)
                    .text_color(t.foreground)
                    .child(
                      TextView.markdown(mdId, chunk.text)
                        .raw_html(false)
                        .selectable(true)
                        .scrollable(false),
                    ),
                ),
            )
            .child(
              Scrollbar.horizontal(scrollId)
                .viewport_from_layout()
                .absolute()
                .left(0)
                .right(0)
                .bottom(0)
                .h(8),
            ),
        );
      } else {
        section.child(
          div()
            .flex_none()
            .w_full()
            .min_w(0)
            .text_size(13)
            .text_color(t.foreground)
            .child(
              TextView.markdown(mdId, chunk.text)
                .raw_html(false)
                .selectable(true)
                .scrollable(false),
            ),
        );
      }
    }

    return section;
  }

  render(cx) {
    const t = theme();
    if (!checking()) {
      const target = activeCopilotTarget();
      const key = target ? `${target.terminal}\n${target.tab}` : "";
      if (key !== this.terminalKey) {
        this.syncTarget(target, false, cx);
      }
    }

    const p = props();
    const bare = p?.bare === true || (!p?.overlay && inSheet());
    const hasPlan = Boolean(this.data?.plan?.exists);
    const hasTodos = (this.data?.todos?.length ?? 0) > 0;

    const editBtn = h_flex()
      .id("plan-edit")
      .size(24)
      .items_center()
      .justify_center()
      .rounded(6)
      .cursor_pointer()
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("Open plan.md in File Editor")
      .on_click(() => {
        if (this.data?.plan?.path && this.target?.tab) {
          openInEditor(this.target.tab, this.data.plan.path);
        }
      })
      .child(svg(`mods/${MOD}/edit.svg`).size(13));

    const refreshBtn = h_flex()
      .id("plan-refresh")
      .size(24)
      .items_center()
      .justify_center()
      .rounded(6)
      .cursor_pointer()
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("Refresh plan & progress")
      .on_click((_e, cx) => {
        const target = activeCopilotTarget();
        this.syncTarget(target, true, cx);
      })
      .child(
        svg(`mods/${MOD}/refresh.svg`)
          .size(13)
          .when(this.loading, (el) => el.spin(900)),
      );

    const header = h_flex()
      .id("plan-head")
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
          .child("Plan"),
      )
      .child(div().flex_1())
      .when(hasPlan, (el) => el.child(editBtn))
      .child(refreshBtn);

    let body;
    if (!this.target) {
      body = v_flex()
        .flex_1()
        .p(16)
        .gap(4)
        .child(div().text_size(12.5).font_medium().text_color(t.muted).child("No active Copilot session"))
        .child(
          div()
            .text_size(11.5)
            .text_color(t.dim)
            .child("Focus a Copilot CLI pane to see its plan and task progress."),
        );
    } else if (this.target.remote) {
      body = v_flex()
        .flex_1()
        .p(16)
        .gap(4)
        .child(div().text_size(12.5).font_medium().text_color(t.muted).child("Remote Copilot session"))
        .child(
          div()
            .text_size(11.5)
            .text_color(t.dim)
            .child("Plan tracking currently reads local ~/.copilot/session-state files."),
        );
    } else if (this.error) {
      body = v_flex()
        .flex_1()
        .p(16)
        .gap(4)
        .child(div().text_size(12.5).font_medium().text_color(t.ansi1).child("Could not load plan"))
        .child(div().text_size(11.5).text_color(t.muted).child(this.error));
    } else if (!hasPlan && !hasTodos) {
      body = v_flex()
        .flex_1()
        .p(16)
        .gap(4)
        .child(div().text_size(12.5).font_medium().text_color(t.muted).child("No plan or tasks yet"))
        .child(
          div()
            .text_size(11.5)
            .text_color(t.dim)
            .child("Enter Plan Mode in Copilot CLI (Shift+Tab) or start a multi-step task to track progress here."),
        );
    } else {
      const progressBar = this.renderProgressBar(t);
      const tasksSection = this.renderTasksSection(t, cx);
      const planSection = this.renderPlanSection(t);

      const scrollContent = div()
        .relative()
        .flex_1()
        .min_h(0)
        .child(
          v_flex()
            .id("plan-scroll")
            .size_full()
            .overflow_y_scroll()
            .when(Boolean(tasksSection), (el) => el.child(tasksSection))
            .when(Boolean(planSection), (el) => el.child(planSection)),
        )
        .child(Scrollbar.vertical("plan-scroll").viewport_from_layout().absolute().top(0).bottom(0).right(0).w(9));

      body = v_flex()
        .flex_1()
        .min_h(0)
        .when(Boolean(progressBar), (el) => el.child(progressBar))
        .child(scrollContent);
    }

    return v_flex()
      .id("copilot-plan")
      .size_full()
      .bg(t.background)
      .child(header)
      .child(body);
  }
}
