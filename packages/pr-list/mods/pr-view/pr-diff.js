// Pure helpers for parsing `gh pr diff` output, formatting file paths, and summarizing PR state.
// Nothing here touches the app, so it runs under `node --test`.

export const MAX_LINES_PER_FILE = 2000;
export const MAX_LINE_LEN = 1200;

export const untab = (text) =>
  text.includes("\t")
    ? text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - ((s.length - 1) % 4) + 4))
    : text;

export const showLine = (text) => untab(text.length > MAX_LINE_LEN ? `${text.slice(0, MAX_LINE_LEN)}…` : text);

function unquoteGitPath(raw) {
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1).replace(/\\(["\\tnr])/g, (_, ch) => {
      if (ch === "t") return "\t";
      if (ch === "n") return "\n";
      if (ch === "r") return "\r";
      return ch;
    });
  }
  if (s.startsWith("a/") || s.startsWith("b/")) return s.slice(2);
  return s;
}

// Splits a full `gh pr diff` output into a Map<filePath, rawSectionText>.
export function splitDiff(text) {
  const map = new Map();
  if (!text) return map;
  const lines = text.split("\n");
  let current = [];
  const flush = () => {
    if (!current.length) return;
    let bPath = null;
    let aPath = null;
    let renameTo = null;
    for (const raw of current) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.startsWith("rename to ")) renameTo = unquoteGitPath(line.slice(10));
      else if (line.startsWith("+++ ") && line !== "+++ /dev/null") bPath = unquoteGitPath(line.slice(4));
      else if (line.startsWith("--- ") && line !== "--- /dev/null") aPath = unquoteGitPath(line.slice(4));
      else if (line.startsWith("@@")) break;
    }
    if (!bPath && !aPath && !renameTo) {
      const head = (current[0] || "").replace(/\r$/, "");
      const m = /^diff --git ("(?:\\.|[^"])*"|\S+) ("(?:\\.|[^"])*"|\S+)$/.exec(head);
      if (m) {
        aPath = unquoteGitPath(m[1]);
        bPath = unquoteGitPath(m[2]);
      }
    }
    const key = renameTo || bPath || aPath;
    if (key) map.set(key, current.join("\n"));
    current = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) flush();
    if (current.length || line.startsWith("diff --git ")) current.push(line);
  }
  flush();
  return map;
}

// Parses a single file's unified diff section into hunks with old/new line numbers.
export function parseFileDiff(raw) {
  const out = { hunks: [], binary: false, cut: false, renamedFrom: null, empty: false };
  if (!raw) {
    out.empty = true;
    return out;
  }
  let hunk = null;
  let oldNum = 0;
  let newNum = 0;
  let count = 0;
  for (const line of raw.split("\n")) {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (clean.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(clean);
      if (!m) continue;
      oldNum = Number(m[1]);
      newNum = Number(m[3]);
      hunk = {
        old: oldNum,
        oldCount: Number(m[2] ?? 1),
        next: newNum,
        nextCount: Number(m[4] ?? 1),
        note: m[5] || "",
        lines: [],
      };
      out.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (clean.startsWith("Binary files ") || clean.startsWith("GIT binary patch")) out.binary = true;
      if (clean.startsWith("rename from ")) out.renamedFrom = unquoteGitPath(clean.slice(12));
      continue;
    }
    const kind = clean[0];
    if (kind !== " " && kind !== "+" && kind !== "-") continue;
    if (++count > MAX_LINES_PER_FILE) {
      out.cut = true;
      break;
    }
    const text = showLine(clean.slice(1));
    if (kind === " ") {
      hunk.lines.push({ kind, oldNum: oldNum++, newNum: newNum++, text });
    } else if (kind === "-") {
      hunk.lines.push({ kind, oldNum: oldNum++, newNum: null, text });
    } else {
      hunk.lines.push({ kind, oldNum: null, newNum: newNum++, text });
    }
  }
  if (!out.hunks.length && !out.binary) out.empty = true;
  return out;
}

// Splits a path into { dir, name } and compacts long directory prefixes with `/…/` like GitHub.
export function splitDisplayPath(path, maxDirLen = 46) {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: path };
  const name = path.slice(idx + 1);
  const fullDir = path.slice(0, idx + 1);
  if (fullDir.length <= maxDirLen) return { dir: fullDir, name };
  const parts = path.slice(0, idx).split("/");
  if (parts.length <= 2) return { dir: fullDir, name };
  const head = parts.slice(0, 2).join("/");
  const tail = parts[parts.length - 1];
  const candidate = `${head}/…/${tail}/`;
  if (candidate.length < fullDir.length) return { dir: candidate, name };
  return { dir: `${parts[0]}/…/`, name };
}

// Maps file extension to a compact badge label and theme color slot.
export function fileBadge(path) {
  const ext = (path.includes(".") ? path.slice(path.lastIndexOf(".") + 1) : "").toLowerCase();
  switch (ext) {
    case "js": case "mjs": case "cjs": return { label: "JS", slot: "blocked" };
    case "jsx": return { label: "JSX", slot: "accent" };
    case "ts": case "mts": case "cts": return { label: "TS", slot: "accent" };
    case "tsx": return { label: "TSX", slot: "accent" };
    case "css": case "scss": case "less": return { label: "#", slot: "accent" };
    case "html": case "htm": case "xml": case "svg": return { label: "<>", slot: "ansi3" };
    case "json": case "jsonc": return { label: "{}", slot: "blocked" };
    case "md": case "mdx": return { label: "MD", slot: "accent" };
    case "py": return { label: "PY", slot: "ansi2" };
    case "rs": return { label: "RS", slot: "ansi1" };
    case "go": return { label: "GO", slot: "accent" };
    case "yml": case "yaml": case "toml": return { label: "CFG", slot: "muted" };
    case "sh": case "bash": case "zsh": case "ps1": return { label: "$_", slot: "ansi2" };
    default: return { label: "•", slot: "dim" };
  }
}

export function changeMark(changeType) {
  const c = String(changeType ?? "").toUpperCase();
  if (c === "ADDED") return "A";
  if (c === "DELETED") return "D";
  if (c === "RENAMED") return "R";
  if (c === "COPIED") return "C";
  return "M";
}

export function summarizeChecks(rollup) {
  const list = Array.isArray(rollup) ? rollup : [];
  let passed = 0, failed = 0, skipped = 0, pending = 0;
  const items = [];
  for (const c of list) {
    let bucket = "pending";
    const ghBucket = typeof c.bucket === "string" ? c.bucket.toLowerCase() : "";
    if (ghBucket) {
      if (ghBucket === "pass") { passed++; bucket = "pass"; }
      else if (ghBucket === "fail" || ghBucket === "cancel") { failed++; bucket = "fail"; }
      else if (ghBucket === "skipping") { skipped++; bucket = "skip"; }
      else { pending++; bucket = "pending"; }
    } else {
      const s = String(c.status ?? c.state ?? "").toUpperCase();
      const conc = String(c.conclusion ?? "").toUpperCase();
      const val = conc || s;
      if (val === "SUCCESS") { passed++; bucket = "pass"; }
      else if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(val)) { failed++; bucket = "fail"; }
      else if (["SKIPPED", "NEUTRAL", "STALE"].includes(val)) { skipped++; bucket = "skip"; }
      else { pending++; bucket = "pending"; }
    }
    items.push({
      name: c.name || c.context || c.workflow || c.workflowName || "Check",
      workflow: c.workflow || c.workflowName || "",
      bucket,
      url: c.link || c.detailsUrl || c.targetUrl || "",
    });
  }
  const order = { fail: 0, pending: 1, pass: 2, skip: 3 };
  items.sort((a, b) => (order[a.bucket] ?? 9) - (order[b.bucket] ?? 9));
  return { total: list.length, passed, failed, skipped, pending, items };
}

export function relativeTime(iso) {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.floor(ms / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  return `${mo}mo ago`;
}
