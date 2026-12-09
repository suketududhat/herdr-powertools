// The two branch pickers use the refs the panel has already read on the checkout's machine.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, ScrollHandle } from "gpui-base";
import { props, closeOverlay, theme, nextCommand, keys } from "herdr";
import { request, perform } from "./ops.js";

const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
const TRASH = "mods/git-panel/trash.svg";
const ROW = 44;
const UNDO_SECONDS = 4;
let bound;

function bind(cx) {
  const signature = JSON.stringify(keys());
  if (bound === signature) return;
  cx.bind_keys([["up", "prev"], ["down", "next"]].map(([keystroke, direction]) => ({
    keystroke, action: `git-panel.picker-${direction}`, context: "mod == git-panel > GitBranchPicker > Input",
  })));
  bound = signature;
}

const label = (ref) => ref.replace(/^refs\/(heads|remotes)\//, "");

export function missingUpstreamBadge(t, branch) {
  const tip = branch.upstream ? `Git can no longer find ${branch.upstream}` : "Git can no longer find the configured upstream";
  return div().flex_none().text_size(10.5).text_color(t.ansi1).tooltip(tip).child("Upstream missing");
}

export default class BranchPicker {
  init(cx) {
    const p = props();
    this.id = p.overlay;
    this.target = p.reviewBase ?? p.branchPicker;
    this.review = Boolean(p.reviewBase);
    this.refs = this.target.refs.filter(({ ref }) => !this.review || ref !== this.target.branch);
    this.deleting = new Map();
    this.deleteSeq = 0;
    this.error = null;
    this.input = InputState.new({ placeholder: this.review ? "Find a base branch" : "Find a branch" });
    this.scroll = ScrollHandle.new();
    this.match("");
    this.input.on("change", (_e, cx) => { this.match(this.input.value()); cx.notify(); });
    this.input.on("submit", () => this.pick(this.matches[this.at]));
    bind(cx);
    this.input.focus();
    cx.spawn(async (cx) => {
      for (;;) {
        const name = await nextCommand();
        if ((name === "picker-prev" || name === "picker-next") && this.matches.length) {
          const n = this.matches.length;
          this.at = (this.at + (name === "picker-prev" ? -1 : 1) + n) % n;
          this.scroll.scroll_to_item(this.at);
          cx.notify();
        }
      }
    });
  }

  match(query) {
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    this.matches = this.refs.filter((row) => words.every((word) => row.name.toLowerCase().includes(word)));
    this.at = 0;
    this.scroll.scroll_to_item(0);
  }

  canDelete(row) {
    if (this.review || !row) return false;
    if (row.remote) return Boolean(row.remoteName && row.branch);
    return !row.current && !row.checkedOut;
  }

  queueDelete(row, cx) {
    if (!this.canDelete(row) || this.deleting.has(row.ref)) return;
    const token = ++this.deleteSeq;
    const state = { phase: "pending", seconds: UNDO_SECONDS, token };
    this.deleting.set(row.ref, state);
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      for (let s = UNDO_SECONDS; s > 0; s--) {
        if (this.deleting.get(row.ref)?.token !== token) return;
        state.seconds = s;
        cx.notify();
        await cx.sleep(1000);
      }
      if (this.deleting.get(row.ref)?.token !== token) return;
      state.phase = "running";
      cx.notify();
      const { root, on } = this.target;
      const req = row.remote
        ? { root, on, op: "remote-branch-delete", remote: row.remoteName, branch: row.branch, expect: { refs: [[row.ref, row.sha]] } }
        : { root, on, op: "branch-delete", name: row.name, force: true, expect: { refs: [[row.ref, row.sha]] } };
      const done = await perform(req);
      if (this.deleting.get(row.ref)?.token !== token) return;
      this.deleting.delete(row.ref);
      if (done.error) {
        this.error = done.error;
      } else {
        this.refs = this.refs.filter((r) => r.ref !== row.ref);
        this.matches = this.matches.filter((r) => r.ref !== row.ref);
        if (this.at >= this.matches.length) this.at = Math.max(0, this.matches.length - 1);
        request({ root, on, op: "refresh" });
      }
      cx.notify();
    });
  }

  undoDelete(ref, cx) {
    const state = this.deleting.get(ref);
    if (state?.phase !== "pending") return;
    this.deleting.delete(ref);
    cx.notify();
  }

  pick(row) {
    if (!row || this.deleting.has(row.ref)) return;
    const { root, on, tab, branch } = this.target;
    closeOverlay(this.id);
    if (this.review) request({ root, on, tab, branch, base: row.ref, op: "review-branch" });
    else if (!row.current) request({ root, on, row, op: "pick-branch", expect: { branch, refs: [[row.ref, row.sha]] } });
  }

  row(t, row, selected) {
    const del = this.deleting.get(row.ref);
    const state = row.current ? "Current" : row.checkedOut ? "In a worktree" : row.remote ? "Remote" : "";
    const deletable = this.canDelete(row);
    return h_flex().id(`git-branch-row-${row.ref}`).w_full().h(ROW).flex_none().px(8).gap(8).items_center().rounded(6)
      .bg(selected ? t.selected : t.popover)
      .when(!del, (e) => e.cursor_pointer().hover((s) => s.bg(selected ? t.selected : t.hover)).on_click(() => this.pick(row)))
      .child(svg(CHROME(row.current ? "check" : "git-branch")).size(13).flex_none().text_color(del ? t.ansi1 : selected ? t.accent : t.dim))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12.5).text_color(del ? t.dim : t.foreground).child(row.name))
        .when(Boolean(row.subject), (e) => e.child(div().truncate().text_size(11).text_color(del ? t.dim : t.muted).child(row.subject))))
      .when(Boolean(del), (e) => e.child(h_flex().flex_none().gap(8).items_center().text_size(11)
        .child(div().text_color(t.ansi1).child(del.phase === "running" ? "Deleting…" : `Deleting in ${del.seconds}s`))
        .when(del.phase === "pending", (b) => b.child(
          h_flex().id(`git-branch-undo-${row.ref}`).h(22).px(8).items_center().rounded(5).border_1().border_color(t.input).bg(t.raised)
            .text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => { cx.stop_propagation(); this.undoDelete(row.ref, cx); })
            .child("Undo"),
        ))))
      .when(!del, (e) => e.child(h_flex().flex_none().gap(6).items_center().text_size(11)
        .when(Boolean(row.gone), (el) => el.child(missingUpstreamBadge(t, row)))
        .when(Boolean(row.ahead), (el) => el.child(div().text_color(t.ansi2).child(`↑${row.ahead}`)))
        .when(Boolean(row.behind), (el) => el.child(div().text_color(t.muted).child(`↓${row.behind}`)))
        .when(Boolean(state), (el) => el.child(div().text_color(t.dim).child(state)))
        .when(deletable, (el) => el.child(
          h_flex().id(`git-branch-del-${row.ref}`).size(24).items_center().justify_center().rounded(5)
            .text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.ansi1))
            .tooltip(row.remote ? `Delete remote branch ${row.name}` : `Delete local branch ${row.name}`)
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => { cx.stop_propagation(); this.queueDelete(row, cx); })
            .child(svg(TRASH).size(13)),
        ))));
  }

  render(cx) {
    if (bound !== JSON.stringify(keys())) cx.spawn(async (cx) => { await cx.sleep(0); bind(cx); });
    const t = theme(), rows = this.matches, selected = this.at;
    const active = rows[selected];
    const action = this.review ? "compare" : active?.checkedOut && !active.current ? "go to checkout" : "switch";
    return v_flex().id("git-branch-picker").key_context("GitBranchPicker").size_full().min_h(0).items_stretch().p(14).gap(8).bg(t.popover).text_color(t.foreground)
      .child(div().truncate().font_semibold().child(this.review ? "Review " + label(this.target.branch) : "Switch branch"))
      .child(Input.new(this.input).w_full().h(32).px(8).rounded(6).border_1().border_color(t.input).bg(t.background))
      .child(div().flex_1().min_h(0).relative()
        .child(rows.length
          ? v_flex().id("git-branch-matches").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll)
            .children(rows.map((row, i) => this.row(t, row, i === selected)))
          : div().p(6).text_color(t.dim).child("No matching branches"))
        .when(rows.length > 0, (e) => e.child(Scrollbar.vertical("git-branch-matches").absolute().inset_0())))
      .when(Boolean(this.error), (e) => e.child(h_flex().px(8).py(5).gap(8).items_center().rounded(6).bg(t.raised).text_size(11).text_color(t.ansi1)
        .child(div().flex_1().min_w(0).truncate().tooltip(this.error).child(this.error))
        .child(div().id("git-branch-err-close").flex_none().cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground))
          .on_click((_ev, cx) => { this.error = null; cx.notify(); }).child("✕"))))
      .child(div().px(6).text_size(11).text_color(t.dim).child(this.review
        ? "↑ ↓  Navigate   ·   Enter to compare from the common ancestor"
        : `↑ ↓  Navigate   ·   Enter to ${action}`));
  }
}
