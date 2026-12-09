// Workspace spaces adapted from Herdr's shipped spaces mod. Worktrees sit under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, closeOverlay, exec, hc, shared, setShared, watchFolder, window, checking, layoutOptions, notify } from "herdr";
import * as alias from "./alias.js";

const cleanTabTitle = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function tabLabel(tab, lead) {
  const prog = lead?.program?.name;
  const baseName = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return baseName;
  const live = cleanTabTitle(lead.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : baseName;
}

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
export function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

function spaceLocations(sp, ps) {
  const spaceByTab = new Map();
  const cwdBySpace = new Map();
  for (const s of sp) for (const tab of s.tabs ?? []) spaceByTab.set(tab.id, s.id);
  // Pane order decides the first live folder, even for a space with multiple tabs.
  for (const pane of ps) {
    const id = spaceByTab.get(pane.tab);
    if (id && pane.cwd && !cwdBySpace.has(id)) cwdBySpace.set(id, pane.cwd);
  }
  const locations = sp.map(s => {
    const machine = s.machine ?? null;
    const cwd = cwdBySpace.get(s.id) ?? s.folder;
    return { machine, cwd, key: JSON.stringify([machine, cwd]) };
  });
  return { spaceByTab, locations };
}
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

export const PALETTE = [
  ["ansi6", "Cyan"], ["ansi3", "Yellow"], ["ansi4", "Blue"],
  ["ansi5", "Magenta"], ["ansi2", "Green"], ["ansi1", "Red"],
];
export const DEFAULT_COLOR = PALETTE[0][0];
// A colored square with the space's first letter, or its leading emoji. Theme colors can be
// too pale under a letter, so color names map to one strong color per hue, light and dark alike.
const STRONG = { ansi6: "#1b8a7e", ansi3: "#c8653a", ansi4: "#3f74d9", ansi5: "#7461e0", ansi2: "#2f8f55", ansi1: "#c24f84" };
const lettersOn = () => layoutOptions().space_marks === "letter";
// The color a space shows: the swatches in its menu use the same one.
export const markFill = (t, color) => lettersOn() && STRONG[color ?? DEFAULT_COLOR] || colorFill(t, color);
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const letterMark = (name, fill, size, text) => h_flex().size(size).flex_none().rounded(5).bg(fill)
  .items_center().justify_center().text_size(text).font_bold()
  // White on the strong colors; on a custom color, whichever of white or near-black reads better.
  .text_color(/^#[0-9a-f]{6}$/i.test(fill) && !Object.values(STRONG).includes(fill) && luminance(fill) > 0.18 ? "#1b1b1b" : "#ffffff")
  .child(EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?"));

const colorFill = (t, color) => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)
  ? color : t[color ?? DEFAULT_COLOR] ?? t[DEFAULT_COLOR];

// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

// A space speaks up only when something in it needs you.
function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

function tone(t, status) {
  return t[status] ?? t.unknown;
}

export async function coreMachines() {
  const result = await hc(["machine", "ls", "--json"]);
  return result.code === 0 ? (JSON.parse(result.stdout).machines ?? []).filter(m => !m.temporary) : null;
}

export class SpaceList {
  constructor(cx, persist, nestedTabs = false) {
    this.persist = persist;
    this.nestedTabs = nestedTabs;
    this.git = {}; // location key -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // location key -> when it was last looked at
    this.unsure = new Set(); // locations git couldn't answer for (a machine away)
    this.pending = new Set(); // locations to look at next
    this.gitBusy = {}; // space id -> "pull" | "push" | "fetch"
    this.seenGitOp = 0;
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its location key at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.hoverTab = null;
    this.hoverSpace = null;
    this.hoverNewTab = null;
    this.newTabAt = null;
    this.newTabOverlayId = null;
    this.newTabHoverToken = 0;
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.collapsibleIds = [];
    this.machines = [];
    this.machinesLoaded = false;
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    try { this.foldedSpaces = new Set(JSON.parse(localStorage.getItem("spaces.folded") ?? "[]")); } catch { this.foldedSpaces = new Set(); }
    if (checking()) return;
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => { if (window()?.visible) this.refreshMachines(cx); });
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, cx => { if (window()?.visible) this.checkNew(cx); });
  }

  save(key, value) {
    if (this.persist) localStorage.setItem(key, JSON.stringify(value));
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces(), ms = machines();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes(), ms);
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now, ms)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps, ms) {
    // Moved there: what it knew of that place may be old.
    const { spaceByTab, locations } = spaceLocations(sp, ps);
    const at = Object.fromEntries(sp.map((s, i) => [s.id, locations[i].key]));
    const placeByKey = new Map();
    for (const loc of locations) if (loc.cwd) placeByKey.set(loc.key, loc.machine);
    const keys = new Set(placeByKey.keys());
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const busy = {};
    for (const p of ps) {
      const space = spaceByTab.get(p.tab);
      if (!p.terminal || !space) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[space], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    const returned = new Set();
    for (const m of ms) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) returned.add(m.name);
      this.ready[m.name] = ready;
    }
    const active = window()?.active;
    for (const [key, machine] of placeByKey) {
      if (returned.has(machine)) due.add(key);
      if (active && (this.git[key] || this.unsure.has(key)) && !this.folded.has(machine)
        && now - (this.checked[key] ?? 0) > FALLBACK) due.add(key);
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try {
        const known = await coreMachines();
        if (known) {
          this.machines = known;
          this.machinesLoaded = true;
          // Another version may have re-paired the machine while this store was inactive.
          let repaired = false;
          for (const machine of known) {
            if (machine.state !== "connected" || !Object.hasOwn(this.reconnecting, machine.name)) continue;
            if (this.reconnecting[machine.name].busy) continue;
            delete this.reconnecting[machine.name];
            repaired = true;
          }
          if (repaired) this.save("machines.reconnecting", this.reconnecting);
        }
      } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    this.save("machines.reconnecting", this.reconnecting);
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          this.save("machines.reconnecting", this.reconnecting);
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        this.save("machines.folded", [...this.folded]);
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      this.save("machines.reconnecting", this.reconnecting);
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    openOverlay({ mod: "side-names", kind: "popup", width: 216, height: 360, props: { menu: "space", space: w.id } });
  }

  orderingDue(now, ms) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => ms.some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered(sp, ms) {
    const { locations } = spaceLocations(sp, panes());
    const now = Date.now();
    const list = sp.map((w, i) => {
      const key = locations[i].key;
      if (!this.shown.has(w.id) && (key in this.git || now - (this.born[w.id] ??= now) > 1500))
        this.shown.add(w.id);
      return { w, i, g: this.git[key] ?? null };
    });
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const worktrees = new Map();
    for (const r of list) {
      if (!nested(r)) continue;
      if (!worktrees.has(r.g.repo)) worktrees.set(r.g.repo, []);
      worktrees.get(r.g.repo).push({ ...r, tree: true });
    }
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      const kids = (!r.g || r.g.linked || placed.has(r.g.repo)) ? [] : (worktrees.get(r.g.repo) ?? []);
      const shownKidIds = kids.filter(k => this.shown.has(k.w.id)).map(k => k.w.id);
      out.push({ ...r, tree: false, parentId: null, kidIds: shownKidIds });
      if (!kids.length) continue;
      placed.add(r.g.repo);
      for (const k of kids) out.push({ ...k, parentId: r.w.id, kidIds: [] });
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, ms]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(now, ms)) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  toggleSpaceFold(id, cx) {
    if (this.foldedSpaces.has(id)) this.foldedSpaces.delete(id);
    else this.foldedSpaces.add(id);
    this.save("spaces.folded", [...this.foldedSpaces]);
    cx.notify();
  }

  allSpacesFolded() {
    return this.collapsibleIds.length > 0 && this.collapsibleIds.every(id => this.foldedSpaces.has(id));
  }

  toggleAllSpacesFold(cx) {
    if (this.allSpacesFolded()) {
      for (const id of this.collapsibleIds) this.foldedSpaces.delete(id);
    } else {
      for (const id of this.collapsibleIds) this.foldedSpaces.add(id);
    }
    this.save("spaces.folded", [...this.foldedSpaces]);
    cx.notify();
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed, sp, ms, colors) {
    const rows = this.ordered(sp, ms);
    this.collapsibleIds = rows
      .filter(r => (this.nestedTabs && (r.w.tabs?.length ?? 0) > 0) || (r.kidIds?.length ?? 0) > 0)
      .map(r => r.w.id);
    const visible = collapsed ? rows : rows.filter(r => !r.parentId || !this.foldedSpaces.has(r.parentId));
    const allPanes = this.nestedTabs && !collapsed ? panes() : [];
    const fromIndex = this.pressed === null ? -1 : sp.findIndex(s => s.id === this.pressed);
    const draw = r => {
      const fill = markFill(t, colors[r.w.id]);
      return collapsed ? this.compact(r, t, fill) : this.row(r, t, fill, fromIndex, sp, allPanes);
    };
    const activeIndexIn = list => list.findIndex(r => r.w.active
      || (!collapsed && this.foldedSpaces.has(r.w.id) && (r.kidIds ?? []).some(id => sp.find(s => s.id === id)?.active)));
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = ms.find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || sp.some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) {
      if (loading(null) && !visible.length) return [loadingRow(null)];
      this.activeAt = activeIndexIn(visible);
      return visible.map(draw);
    }
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = visible.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
        .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded(6).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          this.save("machines.folded", [...this.folded]);
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .when(!collapsed, el => el.child(icon))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, el => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New space on ${m ?? "this computer"}`)
          .child(h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center()
            .child(svg("mods/workspace-chrome/plus.svg").size(10))))
        .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"));
      if (!collapsed && rebuilt) { before += 1; return [head]; }
      const cell = collapsed ? railCell : (el) => el;
      const guidance = !collapsed && login ? [v_flex().px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      const items = [cell(head), ...guidance, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : cell(empty)])];
      const first = folded ? -1 : activeIndexIn(mine);
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
  }

  runGitOp(w, op, cx) {
    if (!w || this.gitBusy[w.id]) return;
    const allPanes = panes();
    const cwd = place(w, allPanes);
    if (!cwd) return;
    const on = w.machine ?? null;
    const key = `${on ?? ""}\0${cwd}`;
    this.gitBusy[w.id] = op;
    cx.notify();

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      try {
        const args =
          op === "pull"
            ? ["-c", "credential.interactive=never", "pull", "--ff-only"]
            : op === "push"
              ? ["-c", "credential.interactive=never", "push"]
              : ["-c", "credential.interactive=never", "fetch", "--prune"];
        const res = await exec("git", args, { cwd, on, timeout: 60000 });
        if (res.code !== 0) {
          const msg = (res.stderr || res.stdout || `git ${op} failed`).trim().split(/\r?\n/)[0];
          notify({ title: `${w.name}: git ${op} failed`, body: msg, level: "error" });
        } else {
          const verb = op === "pull" ? "Pulled" : op === "push" ? "Pushed" : "Fetched";
          notify({ title: `${verb} ${w.name}`, level: "success", timeout: 2500 });
        }
      } catch (e) {
        notify({ title: `${w.name}: git ${op} failed`, body: String(e?.message ?? e), level: "error" });
      } finally {
        delete this.gitBusy[w.id];
        this.refreshGit([key], cx);
        cx.notify();
      }
    });
  }

  checkGitOp(sp, cx) {
    const req = shared("side-names.git-op");
    if (!req || !req.at || req.at === this.seenGitOp) return;
    this.seenGitOp = req.at;
    const w = sp.find((s) => s.id === req.space);
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared("side-names.git-op")?.at === req.at) setShared("side-names.git-op", null);
      if (w && ["pull", "push", "fetch"].includes(req.op)) this.runGitOp(w, req.op, cx);
    });
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(w, g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    const busy = this.gitBusy[w.id];
    const stop = (_e, cx) => cx.stop_propagation();

    return h_flex()
      .flex_auto()
      .min_w(where ? SIDE_MIN : 0)
      .gap(4)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).max_w(110).truncate().tooltip(where).child(where)))
      .when(Boolean(busy), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .gap(3)
            .items_center()
            .text_color(t.accent)
            .tooltip(busy === "pull" ? "Pulling…" : busy === "push" ? "Pushing…" : "Fetching…")
            .child(svg("mods/workspace-chrome/spinner.svg").size(10).spin(900)),
        ),
      )
      .when(!busy && g.ahead > 0, (el) =>
        el.child(
          div()
            .id(`space-push-${w.id}`)
            .flex_none()
            .px(4)
            .py(1)
            .rounded(4)
            .cursor_pointer()
            .hover((s) => s.bg(t.selected).text_color(t.foreground))
            .tooltip(`Push ${g.ahead} ${g.ahead === 1 ? "commit" : "commits"} (git push)`)
            .on_mouse_down("left", stop)
            .on_mouse_up("left", stop)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.runGitOp(w, "push", cx);
            })
            .child(`\u2191${g.ahead}`),
        ),
      )
      .when(!busy && g.behind > 0, (el) =>
        el.child(
          div()
            .id(`space-pull-${w.id}`)
            .flex_none()
            .px(4)
            .py(1)
            .rounded(4)
            .cursor_pointer()
            .hover((s) => s.bg(t.selected).text_color(t.foreground))
            .tooltip(`Pull ${g.behind} ${g.behind === 1 ? "commit" : "commits"} (git pull --ff-only)`)
            .on_mouse_down("left", stop)
            .on_mouse_up("left", stop)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.runGitOp(w, "pull", cx);
            })
            .child(`\u2193${g.behind}`),
        ),
      );
  }

  tabRow(w, tab, t, allPanes) {
    const activeTab = w.active && tab.active;
    const lead = allPanes.find(p => p.tab === tab.id && p.program?.agent) ?? allPanes.find(p => p.tab === tab.id);
    const program = lead?.program;
    const hidden = shared("names.hidden") === true;
    const rawName = tabLabel(tab, lead);
    const name = hidden ? alias.label(rawName, program?.name) : rawName;
    const ink = activeTab ? t.foreground : t.muted;
    const hot = this.hoverTab === tab.id;
    const stop = (_e, cx) => cx.stop_propagation();
    return h_flex()
      .id(`sidebar-tab-${tab.id}`)
      .h(26)
      .px(7)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(6)
      .text_size(12)
      .cursor_pointer()
      .when(activeTab, el => el.bg(t.selected).font_medium())
      .when(!activeTab, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
      .text_color(ink)
      .tooltip(name)
      .on_hover((hovered, cx) => {
        if (hovered) this.hoverTab = tab.id;
        else if (this.hoverTab === tab.id) this.hoverTab = null;
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count === 2) {
          run("tab.rename", { id: tab.id });
          return;
        }
        if (!w.active) run("space.select", { id: w.id });
        run("tab.select", { id: tab.id });
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: tab.id, space: w.id } } });
      })
      .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(activeTab ? 1 : 0.65)
        .child(program.tint ? svg(program.icon).size(13).text_color(ink) : image(program.icon).size(13))))
      .child(div().flex_1().min_w(0).truncate().child(name))
      .when(Boolean(tab.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(11).flex_none().text_color(t.accent)))
      .when(tab.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)))
      .when(tab.status === "blocked" || tab.status === "done", el => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])))
      .when(hot, el => el.child(div().id(`sidebar-tab-close-${tab.id}`).flex_none().text_color(t.dim).hover(s => s.text_color(t.foreground))
        .accessibility_label("Close tab").tooltip("Close tab")
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: tab.id }); })
        .child(svg("mods/pane/close.svg").size(11))));
  }

  row({ w, i, g, tree, kidIds = [] }, t, fill, fromIndex, sp, allPanes = []) {
    const on = w.active;
    const hot = this.hoverSpace === w.id;
    const emoji = EMOJI.exec(w.name)?.[0];
    const letters = lettersOn();
    const stop = (_e, cx) => cx.stop_propagation();
    const tabs = this.nestedTabs ? (w.tabs ?? []) : [];
    const kids = kidIds.map(id => sp.find(s => s.id === id)).filter(Boolean);
    const collapsible = tabs.length > 0 || kids.length > 0;
    const folded = collapsible && this.foldedSpaces.has(w.id);
    const hasActiveKid = folded && kids.some(k => k.active);
    const highlight = (on && (!this.nestedTabs || folded || tabs.length === 0)) || hasActiveKid;
    const rank = { blocked: 3, done: 2, working: 1 };
    const foldedStatus = folded
      ? [w.status, ...kids.map(k => k.status)].reduce((best, s) => (rank[s] ?? 0) > (rank[best] ?? 0) ? s : best, null)
      : null;
    const chevron = collapsible
      ? h_flex()
        .id(`space-fold-${w.id}`)
        .size(16)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(4)
        .text_color(t.dim)
        .hover(s => s.bg(t.selected).text_color(t.foreground))
        .cursor_pointer()
        .tooltip(folded ? "Expand" : "Collapse")
        .on_mouse_down("left", stop)
        .on_mouse_up("left", stop)
        .on_click((_e, cx) => { cx.stop_propagation(); this.toggleSpaceFold(w.id, cx); })
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none())
      : div().w(16).flex_none();
    const spaceRow = v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(6)
      .h(tree ? 28 : 30)
      .flex_none()
      .justify_center()
      .rounded(7)
      .when(highlight, (el) => el.bg(t.selected))
      .when(!highlight, (el) => el.hover((s) => s.bg(t.hover)))
      .on_hover((hovered, cx) => {
        if (hovered) this.hoverSpace = w.id;
        else if (this.hoverSpace === w.id) this.hoverSpace = null;
        cx.notify();
      })
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((e, cx) => {
        if (e?.position) this.newTabAt = { x: Math.round(e.position.x + 2), y: Math.round(e.position.y + 6) };
        if (this.pressed === null) return;
        const source = sp.find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .when(Boolean(tree), el => el.pl(16))
          .child(
            h_flex()
              .gap(4)
              .flex_none()
              .items_center()
              .child(chevron)
              .when(Boolean(tree), el => el.child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
              .when(!tree && letters, el => el.child(letterMark(w.name, fill, 18, 10.5)))
              .when(!tree && !letters, el => el.child(h_flex().w(15).flex_none().items_center().justify_center()
                .child(emoji ? div().text_size(13).child(emoji) : div().size(9).rounded(3).bg(fill)))),
          )
          .child(div().flex_initial().min_w(SIDE_MIN).truncate().when((on || hasActiveKid) && this.nestedTabs, el => el.font_medium()).text_color(on || hasActiveKid ? t.foreground : t.muted).child(emoji && !tree ? w.name.slice(emoji.length).trimStart() : w.name))
          .child(g ? this.gitTail(w, g, tree, w.name, t) : div().flex_1())
          .when(foldedStatus === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)))
          .when(foldedStatus === "blocked" || foldedStatus === "done", el => el.child(div().size(6).rounded(3).flex_none().bg(t[foldedStatus])))
          .when(this.nestedTabs && hot, el => el.child(h_flex().id(`space-new-tab-${w.id}`).size(20).flex_none().items_center().justify_center().rounded(5)
            .text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
            .accessibility_label("New Copilot tab")
            .on_mouse_move((e) => {
              if (e?.position) this.newTabAt = { x: Math.round(e.position.x + 2), y: Math.round(e.position.y + 6) };
            })
            .on_hover((hovered, cx) => {
              const token = ++this.newTabHoverToken;
              const prev = shared("side-names.new-tab-hover") ?? {};
              setShared("side-names.new-tab-hover", { ...prev, btn: hovered });
              if (!hovered) {
                if (this.hoverNewTab === w.id) this.hoverNewTab = null;
                const id = this.newTabOverlayId;
                if (id) {
                  cx.spawn(async cx => {
                    await cx.sleep(200);
                    const st = shared("side-names.new-tab-hover") ?? {};
                    if (!st.btn && !st.menu && this.newTabOverlayId === id) {
                      this.newTabOverlayId = null;
                      closeOverlay(id);
                    }
                  });
                }
                return;
              }
              this.hoverNewTab = w.id;
              cx.spawn(async cx => {
                await cx.sleep(350);
                if (this.newTabHoverToken !== token || this.hoverNewTab !== w.id) return;
                if (this.newTabOverlayId) closeOverlay(this.newTabOverlayId);
                setShared("side-names.new-tab-hover", { btn: true, menu: false });
                this.newTabOverlayId = openOverlay({ mod: "side-names", kind: "popup", width: 240, height: 340, at: this.newTabAt ?? "pointer", props: { menu: "new-tab", space: w.id, hover: true } });
              });
            })
            .on_mouse_down("left", stop)
            .on_mouse_down("right", (e, cx) => {
              cx.stop_propagation();
              this.newTabHoverToken++;
              this.newTabOverlayId = null;
              const at = e?.position ? { x: Math.round(e.position.x + 2), y: Math.round(e.position.y + 6) } : (this.newTabAt ?? "pointer");
              openOverlay({ mod: "side-names", kind: "popup", width: 240, height: 340, at, props: { menu: "new-tab", space: w.id } });
            })
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.newTabHoverToken++;
              if (this.newTabOverlayId) { closeOverlay(this.newTabOverlayId); this.newTabOverlayId = null; }
              run("tab.new", { space: w.id, argv: ["copilot"] });
            })
            .child(svg("mods/workspace-chrome/plus.svg").size(12)))),
      );
    if (!this.nestedTabs || folded) return spaceRow;
    return v_flex()
      .id(`space-group-${w.id}`)
      .flex_none()
      .child(spaceRow)
      .when(tabs.length > 0, el => el.child(
        v_flex()
          .ml(tree ? 36 : 20)
          .pl(8)
          .mb(3)
          .gap(1)
          .border_l(1)
          .border_color(t.border)
          .children(tabs.map(tab => this.tabRow(w, tab, t, allPanes))),
      ));
  }

  compact({ w }, t, fill) {
    const emoji = EMOJI.exec(w.name)?.[0];
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(26)
      .rounded(6)
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", () => this.menu(w))
      .tooltip(w.name)
      // The same mark as the open list (the color dot a size up), so a folded space is still recognised.
      .child(lettersOn() ? letterMark(w.name, fill, 18, 10.5)
        : emoji ? div().text_size(14).child(emoji)
        : div().size(12).rounded(4).bg(fill).opacity(w.active ? 1 : 0.75))
      .child(div().absolute().right(2).text_size(10).text_color(tone(t, w.status)).child(glyph(w.status))));
  }

  rows(t, collapsed, sp) {
    const ms = machines();
    const colors = { ...(shared("space.colors") ?? {}) };
    let changed = false;
    // Absent spaces can be on a machine whose layout has not loaded yet.
    if (sp.length && this.machinesLoaded && ms.length && ms.every(m => m.layout === "ready")
      && this.machines.every(m => m.state === "connected" && ms.some(slot => slot.name === m.name))) {
      const ids = new Set(sp.map(p => p.id));
      for (const id of Object.keys(colors)) {
        if (ids.has(id)) continue;
        delete colors[id];
        changed = true;
      }
    }
    const counts = new Map(PALETTE.map(([token]) => [token, 0]));
    for (const color of Object.values(colors)) if (counts.has(color)) counts.set(color, counts.get(color) + 1);
    for (const p of sp) {
      if (colors[p.id] || p.name === "~") continue;
      let color = DEFAULT_COLOR;
      for (const [token, count] of counts) if (count < counts.get(color)) color = token;
      colors[p.id] = color;
      counts.set(color, counts.get(color) + 1);
      changed = true;
    }
    if (changed) setShared("space.colors", colors);
    return this.grouped(t, collapsed, sp, ms, colors);
  }
}
