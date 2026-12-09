// Create Pull Request dialog opened from `pr-list`.
// Defaults base to `origin/main` (or `origin/master`), lets you pick any `origin/*` branch for
// base and compare, checks mergeability via `git merge-tree --write-tree` without touching the
// working tree, and creates the PR with `gh pr create`.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Scrollbar } from "gpui-base";
import { exec, theme, closeOverlay, setShared, run, panes, focused, spaces } from "herdr";

const MOD = "pr-list";
const VIEW_MOD = "pr-view";
const VIEW_OPEN = `${VIEW_MOD}.open`;
const REFRESH_KEY = `${MOD}.refresh`;
const GIT_READ = ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false"];
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;

function cleanError(err) {
  const msg = String(err?.message ?? err ?? "").trim();
  if (/not logged into any github hosts|gh auth login/i.test(msg)) return "GitHub CLI is not logged in. Run `gh auth login`.";
  if (/ENOENT|program not found|cannot find/i.test(msg)) return "GitHub CLI (`gh`) or `git` was not found on PATH.";
  return msg || "Command failed.";
}

function parseOriginBranches(stdout) {
  const out = [];
  for (const raw of (stdout || "").split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const [ref, ago = "", subject = ""] = raw.split("\t");
    if (!ref || ref === "origin/HEAD" || !ref.startsWith("origin/")) continue;
    const name = ref.slice("origin/".length);
    if (!name || name === "HEAD") continue;
    out.push({ name, ref, ago, subject });
  }
  return out;
}

export default class CreatePrDialog {
  init(p, cx) {
    this.overlay = p.overlay;
    this.target = p.createPr; // { cwd, on, tab }
    this.branches = [];
    this.base = "main";
    this.compare = "";
    this.picker = null; // null | "base" | "compare"
    this.filterText = "";
    this.draft = false;
    this.titleTouched = false;

    this.loadingBranches = true;
    this.fetching = false;
    this.checking = false;
    this.submitting = false;
    this.error = null;

    this.ahead = null; // number | null
    this.mergeStatus = null; // null | "clean" | "conflicts" | "empty" | "same" | "unknown"
    this.checkToken = 0;

    this.titleInput = InputState.new({ placeholder: "Pull request title" });
    this.titleInput.on("change", (_e, cx) => {
      this.titleTouched = Boolean(this.titleInput.value().trim());
      cx.notify();
    });

    this.bodyInput = TextareaState.new({ placeholder: "Add a description (optional)..." });
    this.branchFilter = InputState.new({ placeholder: "Filter origin branches..." });
    this.branchFilter.on("change", (_e, cx) => {
      this.filterText = this.branchFilter.value();
      cx.notify();
    });

    this.loadBranches(cx, false);
  }

  git(args, timeout = 20000) {
    return exec("git", [...GIT_READ, ...args], {
      cwd: this.target.cwd,
      on: this.target.on ?? null,
      timeout,
    });
  }

  loadBranches(cx, doFetch = false) {
    this.loadingBranches = true;
    if (doFetch) this.fetching = true;
    this.error = null;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      cx.notify();
      try {
        if (doFetch) {
          await exec("git", ["--no-optional-locks", "fetch", "origin", "--prune"], {
            cwd: this.target.cwd,
            on: this.target.on ?? null,
            timeout: 30000,
          });
        }
        const [refsRes, headRes] = await Promise.all([
          this.git([
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)%09%(committerdate:relative)%09%(subject)",
            "refs/remotes/origin",
          ]),
          this.git(["symbolic-ref", "--short", "HEAD"]).catch(() => ({ code: 1, stdout: "" })),
        ]);
        if (refsRes.code !== 0) throw new Error(refsRes.stderr || "Could not list origin branches.");
        this.branches = parseOriginBranches(refsRes.stdout);
        const names = new Set(this.branches.map((b) => b.name));

        if (!this.base || !names.has(this.base)) {
          if (names.has("main")) this.base = "main";
          else if (names.has("master")) this.base = "master";
          else this.base = this.branches[0]?.name ?? "";
        }

        if (!this.compare || !names.has(this.compare)) {
          const current = headRes.code === 0 ? headRes.stdout.trim() : "";
          if (current && names.has(current) && current !== this.base) {
            this.compare = current;
          } else {
            this.compare = "";
          }
        }
      } catch (e) {
        this.error = cleanError(e);
      } finally {
        this.loadingBranches = false;
        this.fetching = false;
        cx.notify();
        if (this.base && this.compare) this.checkComparison(cx);
      }
    });
  }

  checkComparison(cx) {
    const token = ++this.checkToken;
    this.error = null;
    if (!this.base || !this.compare) {
      this.ahead = null;
      this.mergeStatus = null;
      this.checking = false;
      return;
    }
    if (this.base === this.compare) {
      this.ahead = 0;
      this.mergeStatus = "same";
      this.checking = false;
      return;
    }

    const baseRef = `origin/${this.base}`;
    const compareRef = `origin/${this.compare}`;
    this.checking = true;
    this.mergeStatus = null;
    this.ahead = null;

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (token !== this.checkToken) return;
      cx.notify();

      try {
        const [countRes, subjectRes] = await Promise.all([
          this.git(["rev-list", "--count", `${baseRef}..${compareRef}`]),
          this.git(["log", "-1", "--format=%s", compareRef]),
        ]);
        if (token !== this.checkToken) return;

        const ahead = countRes.code === 0 ? Number(countRes.stdout.trim()) || 0 : 0;
        this.ahead = ahead;

        if (!this.titleTouched) {
          const suggested = subjectRes.code === 0 ? subjectRes.stdout.trim() : "";
          this.titleInput.set_value(suggested || this.compare);
        }

        if (ahead === 0) {
          this.mergeStatus = "empty";
          this.checking = false;
          cx.notify();
          return;
        }

        const mergeRes = await this.git(["merge-tree", "--write-tree", "--no-messages", baseRef, compareRef], 30000);
        if (token !== this.checkToken) return;

        if (mergeRes.code === 0) this.mergeStatus = "clean";
        else if (mergeRes.code === 1) this.mergeStatus = "conflicts";
        else this.mergeStatus = "unknown";
      } catch {
        if (token !== this.checkToken) return;
        this.mergeStatus = "unknown";
      } finally {
        if (token === this.checkToken) {
          this.checking = false;
          cx.notify();
        }
      }
    });
  }

  openPicker(which) {
    if (this.picker === which) {
      this.picker = null;
      return;
    }
    this.picker = which;
    this.filterText = "";
    this.branchFilter.set_value("");
    this.branchFilter.focus();
  }

  pickBranch(name, cx) {
    if (this.picker === "base") {
      this.base = name;
    } else if (this.picker === "compare") {
      this.compare = name;
      this.titleTouched = false;
    }
    this.picker = null;
    this.filterText = "";
    this.branchFilter.set_value("");
    this.checkComparison(cx);
    cx.notify();
  }

  submit(cx) {
    if (this.submitting) return;
    const title = this.titleInput.value().trim();
    const body = this.bodyInput.value();
    if (!this.base || !this.compare || this.base === this.compare || !title) return;

    this.submitting = true;
    this.error = null;
    cx.notify();

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      try {
        const args = [
          "pr",
          "create",
          "--base",
          this.base,
          "--head",
          this.compare,
          "--title",
          title,
          "--body",
          body,
        ];
        if (this.draft) args.push("--draft");
        const res = await exec("gh", args, {
          cwd: this.target.cwd,
          on: this.target.on ?? null,
          timeout: 30000,
        });
        if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Failed to create pull request.");

        setShared(REFRESH_KEY, { at: Date.now(), cwd: this.target.cwd, on: this.target.on ?? null });

        const urlMatch = /https?:\/\/\S+\/pull\/(\d+)/.exec(res.stdout || "");
        if (urlMatch) {
          const prNumber = Number(urlMatch[1]);
          const prUrl = urlMatch[0];
          const space = spaces().find((s) => s.active);
          const f = focused();
          const tab = this.target.tab ?? f?.tab ?? space?.tabs?.find((t) => t.active)?.id ?? space?.tabs?.[0]?.id;
          if (tab) {
            const here = panes().filter((pane) => pane.tab === tab);
            const existing = here.find((pane) => pane.mod === VIEW_MOD);
            const beside = here.find((pane) => pane.pane === f?.pane) ?? here[0];
            if (existing || beside) {
              setShared(VIEW_OPEN, {
                tab,
                cwd: this.target.cwd,
                on: this.target.on ?? null,
                number: prNumber,
                url: prUrl,
                preview: { number: prNumber, title, url: prUrl, isDraft: this.draft },
                at: Date.now(),
              });
              if (existing) run("pane.focus", { pane: existing.pane });
              else run("pane.split", { pane: beside.pane, direction: "right", mod: VIEW_MOD, props: { tab } });
            }
          }
        }

        closeOverlay(this.overlay);
      } catch (e) {
        this.error = cleanError(e);
        this.submitting = false;
        cx.notify();
      }
    });
  }

  statusRow(t) {
    if (!this.compare) {
      return div().text_size(11.5).text_color(t.dim).child("Choose an origin branch to compare.");
    }
    if (this.checking) {
      return h_flex()
        .gap(6)
        .items_center()
        .child(svg(CHROME("spinner")).size(12).text_color(t.muted).spin(900))
        .child(div().text_size(11.5).text_color(t.muted).child("Checking mergeability…"));
    }
    if (this.mergeStatus === "same") {
      return div().text_size(11.5).text_color(t.dim).child("Base and compare branches are identical.");
    }
    if (this.mergeStatus === "empty") {
      return div()
        .text_size(11.5)
        .text_color(t.dim)
        .child(`Nothing to compare — ${this.base} is up to date with ${this.compare}.`);
    }
    if (this.mergeStatus === "clean") {
      return h_flex()
        .gap(6)
        .items_center()
        .child(div().text_size(12).font_semibold().text_color(t.ansi2).child("✓ Able to merge."))
        .child(
          div()
            .text_size(11.5)
            .text_color(t.muted)
            .child(
              `${this.ahead} ${this.ahead === 1 ? "commit" : "commits"} · These branches can be automatically merged.`,
            ),
        );
    }
    if (this.mergeStatus === "conflicts") {
      return h_flex()
        .flex_wrap()
        .gap(5)
        .items_center()
        .child(div().text_size(12).font_semibold().text_color(t.ansi1).child("✕ Can't automatically merge."))
        .child(
          div()
            .text_size(11.5)
            .text_color(t.muted)
            .child(
              `${this.ahead} ${this.ahead === 1 ? "commit" : "commits"} · Don't worry, you can still create the pull request.`,
            ),
        );
    }
    return div()
      .text_size(11.5)
      .text_color(t.dim)
      .child(this.ahead != null ? `${this.ahead} ${this.ahead === 1 ? "commit" : "commits"} ahead of ${this.base}.` : "");
  }

  branchPickerList(t) {
    const q = this.filterText.trim().toLowerCase();
    const matches = this.branches.filter((b) => !q || b.name.toLowerCase().includes(q));
    const activeName = this.picker === "base" ? this.base : this.compare;

    return v_flex()
      .w_full()
      .flex_none()
      .rounded(8)
      .border_1()
      .border_color(t.accent)
      .bg(t.background)
      .overflow_hidden()
      .child(
        h_flex()
          .p(6)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(
            Input.new(this.branchFilter)
              .flex_1()
              .min_w(0)
              .h(26)
              .px(8)
              .rounded(5)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(12),
          )
          .child(
            div()
              .id("cpr-picker-close")
              .px(6)
              .py(2)
              .rounded(4)
              .cursor_pointer()
              .text_size(11.5)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.picker = null;
                cx.notify();
              })
              .child("×"),
          ),
      )
      .child(
        div()
          .relative()
          .w_full()
          .h(170)
          .child(
            v_flex()
              .id("cpr-branch-scroll")
              .absolute()
              .inset_0()
              .overflow_y_scroll()
              .p(4)
              .gap(1)
              .when(matches.length > 0, (el) =>
                el.children(
                  matches.map((b) => {
                    const selected = b.name === activeName;
                    return h_flex()
                      .id(`cpr-br-${b.name}`)
                      .w_full()
                      .flex_none()
                      .h(28)
                      .px(8)
                      .gap(8)
                      .items_center()
                      .rounded(5)
                      .cursor_pointer()
                      .when(selected, (e) => e.bg(t.selected))
                      .hover((s) => s.bg(selected ? t.selected : t.hover))
                      .on_click((_e, cx) => this.pickBranch(b.name, cx))
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .truncate()
                          .text_size(12)
                          .font_medium()
                          .text_color(selected ? t.accent : t.foreground)
                          .child(b.name),
                      )
                      .when(Boolean(b.ago), (e) =>
                        e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(b.ago)),
                      );
                  }),
                ),
              )
              .when(matches.length === 0, (el) =>
                el.child(
                  div()
                    .p(10)
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child(this.loadingBranches ? "Loading origin branches…" : "No matching origin branches."),
                ),
              ),
          )
          .child(Scrollbar.vertical("cpr-branch-scroll").viewport_from_layout().absolute().top(0).bottom(0).right(0).w(8)),
      );
  }

  render(cx) {
    const t = theme();
    const titleVal = this.titleInput.value().trim();
    const canCreate = Boolean(
      this.base &&
      this.compare &&
      this.base !== this.compare &&
      this.mergeStatus !== "empty" &&
      this.mergeStatus !== "same" &&
      !this.checking &&
      !this.submitting &&
      titleVal,
    );

    const branchBtn = (id, label, value, active, onClick) =>
      h_flex()
        .id(id)
        .h(28)
        .px(9)
        .gap(5)
        .items_center()
        .rounded(6)
        .border_1()
        .border_color(active ? t.accent : t.border)
        .bg(t.raised)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(div().text_size(11.5).text_color(t.dim).child(`${label}:`))
        .child(
          div()
            .max_w(190)
            .truncate()
            .text_size(12)
            .font_semibold()
            .text_color(value ? t.foreground : t.muted)
            .child(value || "choose branch"),
        )
        .child(svg(CHROME("chevron-down")).size(10).flex_none().text_color(t.dim));

    return v_flex()
      .id("create-pr-dialog")
      .size_full()
      .min_h(0)
      .p(16)
      .gap(12)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .gap(8)
          .child(svg(`mods/${MOD}/pull-request.svg`).size(15).text_color(t.ansi2))
          .child(div().flex_1().text_size(14).font_semibold().child("New Pull Request"))
          .child(
            h_flex()
              .id("cpr-fetch")
              .h(24)
              .px(7)
              .gap(4)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .text_size(11)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Fetch origin branches")
              .on_click((_e, cx) => {
                if (!this.fetching) this.loadBranches(cx, true);
              })
              .child(svg(`mods/${MOD}/refresh.svg`).size(11).when(this.fetching, (e) => e.spin(900)))
              .child(div().child("Fetch")),
          )
          .child(
            div()
              .id("cpr-close")
              .px(6)
              .py(2)
              .rounded(4)
              .cursor_pointer()
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => closeOverlay(this.overlay))
              .child("×"),
          ),
      )
      .child(
        v_flex()
          .flex_none()
          .p(10)
          .gap(8)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.surface)
          .child(
            h_flex()
              .flex_wrap()
              .gap(8)
              .items_center()
              .child(
                branchBtn("cpr-base", "base", this.base, this.picker === "base", (_e, cx) => {
                  this.openPicker("base");
                  cx.notify();
                }),
              )
              .child(div().text_size(12).text_color(t.dim).child("←"))
              .child(
                branchBtn("cpr-compare", "compare", this.compare, this.picker === "compare", (_e, cx) => {
                  this.openPicker("compare");
                  cx.notify();
                }),
              ),
          )
          .child(this.statusRow(t)),
      )
      .when(Boolean(this.picker), (el) => el.child(this.branchPickerList(t)))
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .flex_none()
            .px(10)
            .py(6)
            .rounded(6)
            .bg(t.ansi1 + "20")
            .text_size(11.5)
            .text_color(t.ansi1)
            .child(this.error),
        ),
      )
      .child(
        v_flex()
          .flex_none()
          .gap(4)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Title"))
          .child(
            Input.new(this.titleInput)
              .w_full()
              .h(32)
              .px(10)
              .rounded(6)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_size(12.5),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(80)
          .gap(4)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Description"))
          .child(
            Textarea.new(this.bodyInput)
              .flex_1()
              .w_full()
              .min_h(70)
              .p(8)
              .rounded(6)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_size(12),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .gap(10)
          .child(
            h_flex()
              .id("cpr-draft")
              .gap(6)
              .items_center()
              .cursor_pointer()
              .on_click((_e, cx) => {
                this.draft = !this.draft;
                cx.notify();
              })
              .child(
                h_flex()
                  .size(14)
                  .items_center()
                  .justify_center()
                  .rounded(3)
                  .border_1()
                  .border_color(this.draft ? t.accent : t.border)
                  .when(this.draft, (e) => e.bg(t.accent + "33").child(div().text_size(10).text_color(t.accent).child("✓"))),
              )
              .child(div().text_size(12).text_color(t.muted).child("Create as draft")),
          )
          .child(div().flex_1())
          .child(
            h_flex()
              .id("cpr-cancel")
              .h(30)
              .px(12)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.raised)
              .cursor_pointer()
              .text_size(12)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => closeOverlay(this.overlay))
              .child("Cancel"),
          )
          .child(
            h_flex()
              .id("cpr-submit")
              .h(30)
              .px(14)
              .gap(6)
              .items_center()
              .rounded(6)
              .bg(canCreate ? t.ansi2 : t.raised)
              .text_size(12)
              .font_semibold()
              .text_color(canCreate ? t.background : t.dim)
              .when(canCreate, (el) =>
                el
                  .cursor_pointer()
                  .hover((s) => s.opacity(0.9))
                  .on_click((_e, cx) => this.submit(cx)),
              )
              .when(this.submitting, (el) => el.child(svg(CHROME("spinner")).size(12).spin(900)))
              .child(div().child(this.submitting ? "Creating…" : this.draft ? "Create draft PR" : "Create pull request")),
          ),
      );
  }
}
