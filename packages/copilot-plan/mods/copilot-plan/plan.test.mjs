import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseInline, parseMarkdown, splitMarkdownTables, summarizeProgress } from "./markdown.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBE = path.join(__dirname, "probe.py");

test("parseMarkdown parses headings, checkboxes, bullets, numbered lists, quotes, code, and paragraphs", () => {
  const md = [
    "# Release Plan",
    "",
    "Overview paragraph",
    "continued on next line.",
    "",
    "## Steps",
    "- [x] Build probe",
    "- [ ] Wire UI",
    "  - Nested bullet",
    "1. First step",
    "> Important note",
    "---",
    "```js",
    "const x = 1;",
    "```",
    "| Item | Status |",
    "| --- | --- |",
    "| Probe | Done |",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["heading", "paragraph", "heading", "checkbox", "checkbox", "bullet", "numbered", "quote", "hr", "code", "table"],
  );
  assert.deepEqual(blocks[10].headers, ["Item", "Status"]);
  assert.deepEqual(blocks[10].rows, [["Probe", "Done"]]);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[0].text, "Release Plan");
  assert.equal(blocks[1].text, "Overview paragraph continued on next line.");
  assert.equal(blocks[3].checked, true);
  assert.equal(blocks[4].checked, false);
  assert.equal(blocks[5].indent, 1);
  assert.equal(blocks[6].num, "1");
  assert.equal(blocks[7].text, "Important note");
  assert.deepEqual(blocks[9].lines, ["const x = 1;"]);
});

test("parseInline splits inline code and bold spans", () => {
  const parts = parseInline("Run `probe.py` for **active** session");
  assert.deepEqual(parts, [
    { type: "text", text: "Run " },
    { type: "code", text: "probe.py" },
    { type: "text", text: " for " },
    { type: "bold", text: "active" },
    { type: "text", text: " session" },
  ]);
});

test("splitMarkdownTables isolates tables with column counts while ignoring fenced code", () => {
  const md = [
    "# Intro",
    "",
    "| A | B | C |",
    "| --- | --- | --- |",
    "| 1 | 2 | 3 |",
    "",
    "```md",
    "| not | a | table |",
    "| --- | --- | --- |",
    "```",
  ].join("\n");

  const chunks = splitMarkdownTables(md);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["markdown", "table", "markdown"],
  );
  assert.equal(chunks[1].cols, 3);
  assert.match(chunks[2].text, /not \| a \| table/);
});

test("summarizeProgress prefers SQLite todos and falls back to plan.md checkboxes", () => {
  const fromTodos = summarizeProgress(
    [
      { id: "a", status: "done" },
      { id: "b", status: "in_progress" },
      { id: "c", status: "blocked" },
      { id: "d", status: "pending" },
    ],
    [{ type: "checkbox", checked: true }],
  );
  assert.deepEqual(fromTodos, {
    source: "todos",
    total: 4,
    done: 1,
    inProgress: 1,
    blocked: 1,
    pending: 1,
  });

  const fromPlan = summarizeProgress([], [
    { type: "checkbox", checked: true },
    { type: "checkbox", checked: false },
  ]);
  assert.deepEqual(fromPlan, {
    source: "plan",
    total: 2,
    done: 1,
    inProgress: 0,
    blocked: 0,
    pending: 1,
  });
});

test("probe.py matches the current process PID lock and reads plan.md and session.db", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-plan-test-"));
  try {
    const sessDir = path.join(tmp, "test-session-123");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(path.join(sessDir, `inuse.${process.pid}.lock`), String(process.pid));
    fs.writeFileSync(path.join(sessDir, "workspace.yaml"), "id: test-session-123\nbranch: my-layout\nname: Test Plan\n");
    fs.writeFileSync(path.join(sessDir, "plan.md"), "# Plan\n- [x] Done\n- [ ] Next\n");

    const dbPath = path.join(sessDir, "session.db");
    const pyCmd = process.platform === "win32" ? "py" : "python3";
    const pyPrefix = process.platform === "win32" ? ["-3"] : [];

    execFileSync(pyCmd, [
      ...pyPrefix,
      "-c",
      [
        "import sqlite3, sys",
        "c = sqlite3.connect(sys.argv[1])",
        "c.execute('CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, description TEXT, status TEXT, created_at TEXT, updated_at TEXT)')",
        "c.execute('CREATE TABLE todo_deps (todo_id TEXT, depends_on TEXT)')",
        "c.execute(\"INSERT INTO todos VALUES ('t1','First','Desc 1','done','','')\")",
        "c.execute(\"INSERT INTO todos VALUES ('t2','Second','Desc 2','in_progress','','')\")",
        "c.execute(\"INSERT INTO todo_deps VALUES ('t2','t1')\")",
        "c.commit(); c.close()",
      ].join("; "),
      dbPath,
    ]);

    const out = execFileSync(
      pyCmd,
      [...pyPrefix, PROBE, "--pid", String(process.pid), "--session-root", tmp],
      { encoding: "utf8" },
    );
    const data = JSON.parse(out);
    assert.equal(data.found, true);
    assert.equal(data.sessionId, "test-session-123");
    assert.equal(data.meta.branch, "my-layout");
    assert.equal(data.plan.exists, true);
    assert.match(data.plan.content, /# Plan/);
    assert.equal(data.todos.length, 2);
    assert.equal(data.todos[1].status, "in_progress");
    assert.deepEqual(data.deps, [{ todoId: "t2", dependsOn: "t1" }]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
