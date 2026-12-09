import test from "node:test";
import assert from "node:assert/strict";
import { splitDiff, parseFileDiff, splitDisplayPath, summarizeChecks, changeMark } from "./pr-diff.js";
import { buildTree, filterFiles } from "./tree.js";

test("splitDiff splits multi-file unified diff including added, deleted, renamed and binary", () => {
  const sample = [
    "diff --git a/docs/guide.md b/docs/guide.md",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/docs/guide.md",
    "@@ -0,0 +1,2 @@",
    "+# Title",
    "+Body",
    "diff --git a/old/name.js b/new/name.js",
    "similarity index 95%",
    "rename from old/name.js",
    "rename to new/name.js",
    "--- a/old/name.js",
    "+++ b/new/name.js",
    "@@ -1,2 +1,2 @@",
    "-const a = 1;",
    "+const a = 2;",
    " export default a;",
    "diff --git a/removed.txt b/removed.txt",
    "deleted file mode 100644",
    "--- a/removed.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-gone",
    "diff --git a/img/logo.png b/img/logo.png",
    "Binary files a/img/logo.png and b/img/logo.png differ",
  ].join("\n");

  const map = splitDiff(sample);
  assert.equal(map.size, 4);
  assert.ok(map.has("docs/guide.md"));
  assert.ok(map.has("new/name.js"));
  assert.ok(map.has("removed.txt"));
  assert.ok(map.has("img/logo.png"));

  const added = parseFileDiff(map.get("docs/guide.md"));
  assert.equal(added.hunks.length, 1);
  assert.deepEqual(
    added.hunks[0].lines.map((l) => [l.kind, l.oldNum, l.newNum, l.text]),
    [
      ["+", null, 1, "# Title"],
      ["+", null, 2, "Body"],
    ],
  );

  const renamed = parseFileDiff(map.get("new/name.js"));
  assert.equal(renamed.renamedFrom, "old/name.js");
  assert.equal(renamed.hunks[0].lines.length, 3);

  const bin = parseFileDiff(map.get("img/logo.png"));
  assert.equal(bin.binary, true);
});

test("buildTree compacts single-child folder chains and preserves nested branches", () => {
  const files = [
    { path: "docs/guide.md", add: 60, del: 0 },
    { path: "frontend/src/pages/dashboard/styles.css", add: 4, del: 0 },
    { path: "frontend/src/pages/dashboard/index.jsx", add: 3, del: 4 },
    { path: "frontend/tests/unit/spec.js", add: 10, del: 2 },
    { path: "frontend/tests/e2e/app.jsx", add: 37, del: 1 },
  ];

  const tree = buildTree(files);
  assert.equal(tree.length, 2);
  assert.equal(tree[0].name, "docs");
  assert.equal(tree[0].files.length, 1);

  const frontend = tree[1];
  assert.equal(frontend.name, "frontend");
  assert.equal(frontend.dirs.length, 2);
  // Single-child chain src -> pages -> dashboard is compacted
  assert.equal(frontend.dirs[0].name, "src/pages/dashboard");
  assert.equal(frontend.dirs[0].files.length, 2);
  assert.equal(frontend.dirs[1].name, "tests");
  assert.equal(frontend.dirs[1].dirs.length, 2);
});

test("filterFiles matches multiple case-insensitive terms", () => {
  const files = [
    { path: "docs/guide.md" },
    { path: "frontend/src/pages/dashboard/WidgetHost.jsx" },
  ];
  assert.equal(filterFiles(files, "widget jsx").length, 1);
  assert.equal(filterFiles(files, "").length, 2);
});

test("splitDisplayPath compacts long directory prefixes", () => {
  const short = splitDisplayPath("docs/guide.md");
  assert.deepEqual(short, { dir: "docs/", name: "guide.md" });

  const long = splitDisplayPath("frontend/src/pages/dashboard/nested/WidgetHost.jsx", 35);
  assert.equal(long.name, "WidgetHost.jsx");
  assert.ok(long.dir.includes("/…/"));
});

test("summarizeChecks and changeMark classify states", () => {
  const s = summarizeChecks([
    { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "test", status: "COMPLETED", conclusion: "FAILURE" },
    { name: "build", status: "IN_PROGRESS", conclusion: "" },
  ]);
  assert.equal(s.total, 3);
  assert.equal(s.passed, 1);
  assert.equal(s.failed, 1);
  assert.equal(s.pending, 1);
  assert.equal(changeMark("ADDED"), "A");
  assert.equal(changeMark("DELETED"), "D");
  assert.equal(changeMark("RENAMED"), "R");
  assert.equal(changeMark("MODIFIED"), "M");
});
