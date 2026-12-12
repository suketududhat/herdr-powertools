// Lightweight markdown block & inline parser for Copilot CLI plan.md rendering.

export function parseMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }

    const fence = line.match(/^\s*```(.*)$/);
    if (fence) {
      const lang = fence[1].trim();
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", lang, lines: codeLines });
      continue;
    }

    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }

    const checkbox = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (checkbox) {
      blocks.push({
        type: "checkbox",
        indent: Math.floor(checkbox[1].length / 2),
        checked: checkbox[2].toLowerCase() === "x",
        text: checkbox[3],
      });
      i++;
      continue;
    }

    const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (bullet) {
      blocks.push({
        type: "bullet",
        indent: Math.floor(bullet[1].length / 2),
        text: bullet[2],
      });
      i++;
      continue;
    }

    const numbered = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (numbered) {
      blocks.push({
        type: "numbered",
        indent: Math.floor(numbered[1].length / 2),
        num: numbered[2],
        text: numbered[3],
      });
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "quote", text: quoteLines.join(" ").trim() });
      continue;
    }

    if (/^\s*\|.+\|\s*$/.test(line)) {
      const tableLines = [];
      while (i < lines.length && /^\s*\|.+\|\s*$/.test(lines[i])) {
        tableLines.push(lines[i].trim());
        i++;
      }
      const splitCells = (row) =>
        row
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const isSep = (row) => /^\|?[\s:|-]+\|?$/.test(row) && row.includes("-");
      const parsed = tableLines.filter((r) => !isSep(r)).map(splitCells);
      if (parsed.length > 0) {
        blocks.push({ type: "table", headers: parsed[0], rows: parsed.slice(1) });
      }
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*\|.+\|\s*$/.test(lines[i]) &&
      !/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(lines[i])
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length) {
      blocks.push({ type: "paragraph", text: paraLines.join(" ") });
    }
  }

  return blocks;
}

export function parseInline(text) {
  const src = String(text ?? "");
  const parts = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let last = 0;
  let match;
  while ((match = re.exec(src)) !== null) {
    if (match.index > last) {
      parts.push({ type: "text", text: src.slice(last, match.index) });
    }
    if (match[1] !== undefined) {
      parts.push({ type: "code", text: match[1] });
    } else if (match[2] !== undefined) {
      parts.push({ type: "bold", text: match[2] });
    }
    last = re.lastIndex;
  }
  if (last < src.length) {
    parts.push({ type: "text", text: src.slice(last) });
  }
  return parts.length ? parts : [{ type: "text", text: "" }];
}

export function splitMarkdownTables(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const chunks = [];
  let buf = [];
  let inFence = false;
  let i = 0;

  const isTableRow = (line) => /^\s*\|.+\|\s*$/.test(line);
  const isSepRow = (line) => /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-");

  const flushMarkdown = () => {
    const joined = buf.join("\n").trim();
    if (joined) chunks.push({ type: "markdown", text: joined });
    buf = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      buf.push(line);
      i++;
      continue;
    }

    if (!inFence && isTableRow(line) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      flushMarkdown();
      const tbl = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) {
        tbl.push(lines[i]);
        i++;
      }
      const cols = line
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|").length;
      chunks.push({ type: "table", text: tbl.join("\n"), cols: Math.max(1, cols) });
      continue;
    }

    buf.push(line);
    i++;
  }
  flushMarkdown();
  return chunks;
}

export function summarizeProgress(todos, blocks) {
  const list = Array.isArray(todos) ? todos : [];
  if (list.length > 0) {
    let done = 0, inProgress = 0, blocked = 0, pending = 0;
    for (const item of list) {
      if (item.status === "done") done++;
      else if (item.status === "in_progress") inProgress++;
      else if (item.status === "blocked") blocked++;
      else pending++;
    }
    return { source: "todos", total: list.length, done, inProgress, blocked, pending };
  }

  const checkboxes = (Array.isArray(blocks) ? blocks : []).filter((b) => b.type === "checkbox");
  if (checkboxes.length > 0) {
    let done = 0;
    for (const c of checkboxes) if (c.checked) done++;
    return {
      source: "plan",
      total: checkboxes.length,
      done,
      inProgress: 0,
      blocked: 0,
      pending: checkboxes.length - done,
    };
  }

  return { source: "none", total: 0, done: 0, inProgress: 0, blocked: 0, pending: 0 };
}
