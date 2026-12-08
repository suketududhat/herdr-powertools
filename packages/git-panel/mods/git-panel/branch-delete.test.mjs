import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom, view } from "../../../../docs/tests/mod-view.mjs";
import { READ, parseStatus } from "./git.js";

const source = name => new URL(`./${name}.js`, import.meta.url);

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "git-panel-branch-del-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bare = join(base, "origin.git");
  let root = join(base, "work");
  mkdirSync(bare);
  mkdirSync(root);
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const env = { ...own, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const exec = (command, args, { cwd }) => {
    const r = spawnSync(command, args, { cwd, env, encoding: "utf8" });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const git = (cwd, ...args) => {
    const r = exec("git", args, { cwd });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  git(bare, "init", "--bare", "-b", "main");
  git(root, "init", "-b", "main");
  root = git(root, "rev-parse", "--show-toplevel");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(root, "a.txt"), "hello\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "Initial");
  git(root, "remote", "add", "origin", bare);
  git(root, "push", "-u", "origin", "main");

  const sh = (args, options) => exec("sh", args, options);
  const { guard, probe } = functionsFrom(source("git-guard"), { exec, sh }, ["guard", "probe"]);
  const { perform } = functionsFrom(source("ops"), { exec, sh, READ, parseStatus, guard, probe }, ["perform"]);
  return { root, bare, git, perform };
}

test("branch-delete with force removes an unmerged local branch while safe delete refuses", async (t) => {
  const { root, git, perform } = fixture(t);
  git(root, "switch", "-c", "unmerged");
  writeFileSync(join(root, "u.txt"), "wip\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "Unmerged commit");
  const sha = git(root, "rev-parse", "HEAD");
  git(root, "switch", "main");

  const refused = await perform({ op: "branch-delete", root, on: null, name: "unmerged", expect: { refs: [["refs/heads/unmerged", sha]] } });
  assert.match(refused.error, /not.*other branch|git branch -D/);

  const deleted = await perform({ op: "branch-delete", root, on: null, name: "unmerged", force: true, expect: { refs: [["refs/heads/unmerged", sha]] } });
  assert.equal(deleted.error, undefined);
  assert.equal(git(root, "branch", "--list", "unmerged"), "");
});

test("remote-branch-delete removes a branch from the remote and its tracking ref", async (t) => {
  const { root, bare, git, perform } = fixture(t);
  git(root, "switch", "-c", "feat/old");
  git(root, "push", "-u", "origin", "feat/old");
  const sha = git(root, "rev-parse", "refs/remotes/origin/feat/old");
  git(root, "switch", "main");

  const deleted = await perform({
    op: "remote-branch-delete", root, on: null, remote: "origin", branch: "feat/old",
    expect: { refs: [["refs/remotes/origin/feat/old", sha]] },
  });
  assert.equal(deleted.error, undefined);
  assert.equal(git(bare, "branch", "--list", "feat/old"), "");
  assert.equal(git(root, "branch", "-r", "--list", "origin/feat/old"), "");
});

test("BranchPicker queues delete with undo and executes force/remote delete when countdown completes", async () => {
  const performed = [];
  const requested = [];
  const refs = [
    { name: "main", ref: "refs/heads/main", sha: "111", current: true, remote: false },
    { name: "wt-branch", ref: "refs/heads/wt-branch", sha: "222", current: false, checkedOut: true, remote: false },
    { name: "old-local", ref: "refs/heads/old-local", sha: "333", current: false, checkedOut: false, remote: false },
    { name: "origin/old-remote", ref: "refs/remotes/origin/old-remote", sha: "444", remote: true, remoteName: "origin", branch: "old-remote" },
  ];
  const picker = view(source("review-base"), {
    perform: async (r) => { performed.push(r); return {}; },
    request: (r) => requested.push(r),
  });
  Object.assign(picker, {
    target: { root: "/repo", on: null, branch: "main", refs },
    review: false,
    refs: [...refs],
    matches: [...refs],
    at: 0,
    deleting: new Map(),
    deleteSeq: 0,
    error: null,
  });

  assert.equal(picker.canDelete(refs[0]), false);
  assert.equal(picker.canDelete(refs[1]), false);
  assert.equal(picker.canDelete(refs[2]), true);
  assert.equal(picker.canDelete(refs[3]), true);

  let tasks = [];
  let sleeps = [];
  const cx = {
    notify() {},
    spawn(fn) { tasks.push(fn(cx)); },
    sleep() { return new Promise((resolve) => sleeps.push(resolve)); },
  };

  // Undo during countdown cancels deletion.
  picker.queueDelete(refs[2], cx);
  assert.equal(picker.deleting.get("refs/heads/old-local")?.phase, "pending");
  picker.undoDelete("refs/heads/old-local", cx);
  assert.equal(picker.deleting.has("refs/heads/old-local"), false);
  while (sleeps.length) sleeps.shift()();
  await Promise.all(tasks);
  assert.equal(performed.length, 0);

  // Letting countdown finish deletes local (force: true) and remote branches.
  tasks = [];
  let finished = 0;
  const runCx = {
    notify() {},
    spawn(fn) { tasks.push(fn(runCx).finally(() => { finished++; })); },
    sleep() { return new Promise((resolve) => sleeps.push(resolve)); },
  };
  picker.queueDelete(refs[2], runCx);
  picker.queueDelete(refs[3], runCx);
  while (finished < tasks.length) {
    while (sleeps.length) sleeps.shift()();
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all(tasks);

  assert.deepEqual(performed.map((r) => ({ op: r.op, name: r.name, force: r.force, remote: r.remote, branch: r.branch })), [
    { op: "branch-delete", name: "old-local", force: true, remote: undefined, branch: undefined },
    { op: "remote-branch-delete", name: undefined, force: undefined, remote: "origin", branch: "old-remote" },
  ]);
  assert.deepEqual(picker.refs.map((r) => r.name), ["main", "wt-branch"]);
  assert.deepEqual(picker.matches.map((r) => r.name), ["main", "wt-branch"]);
  assert.equal(requested.filter((r) => r.op === "refresh").length, 2);
});
