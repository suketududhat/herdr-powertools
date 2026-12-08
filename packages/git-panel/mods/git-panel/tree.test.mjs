import test from "node:test";
import assert from "node:assert/strict";
import { buildTree, collectFiles } from "./tree.js";

test("compacts single-child folder chains and aggregates stats", () => {
  const tree = buildTree([
    { path: "layouts/herdr-powertools.json", mark: "M", add: 15, del: 30 },
    { path: "packages/hide-names/mods/side-names/main.js", mark: "M", add: 4, del: 6 },
    { path: "packages/hide-names/mods/side-names/spaces.js", mark: "M", add: 100, del: 9 },
    { path: "packages/hide-names/mods/tabs-names/main.js", mark: "M", add: 33, del: 13 },
  ]);

  assert.equal(tree.length, 2);
  assert.equal(tree[0].kind, "dir");
  assert.equal(tree[0].name, "layouts");
  assert.equal(tree[0].path, "layouts");
  assert.equal(tree[0].count, 1);
  assert.equal(tree[0].add, 15);
  assert.equal(tree[0].del, 30);

  const mods = tree[1];
  assert.equal(mods.kind, "dir");
  assert.equal(mods.name, "packages/hide-names/mods");
  assert.equal(mods.path, "packages/hide-names/mods");
  assert.equal(mods.count, 3);
  assert.equal(mods.add, 137);
  assert.equal(mods.del, 28);
  assert.deepEqual(mods.dirs.map((d) => d.name), ["side-names", "tabs-names"]);
  assert.deepEqual(mods.dirs[0].files.map((f) => f.name), ["main.js", "spaces.js"]);
  assert.equal(collectFiles(mods).length, 3);
});

test("places folders before root-level files and sorts alphabetically", () => {
  const tree = buildTree([
    { path: "z.txt", mark: "A" },
    { path: "a.txt", mark: "M" },
    { path: "src/b.js", mark: "M" },
    { path: "docs/a.md", mark: "M" },
  ]);

  assert.deepEqual(
    tree.map((n) => `${n.kind}:${n.name}`),
    ["dir:docs", "dir:src", "file:a.txt", "file:z.txt"],
  );
});

test("handles empty list", () => {
  assert.deepEqual(buildTree([]), []);
});
