// Builds a compacted folder tree from a flat list of file entries ({ path, add?, del?, ... }).
// Single-child directory chains with no direct files are merged into one node ("a/b/c").

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.name.localeCompare(b.name);

function compact(dir) {
  let node = dir;
  while (node.files.length === 0 && node.dirs.length === 1) {
    const only = node.dirs[0];
    node = {
      kind: "dir",
      name: `${node.name}/${only.name}`,
      path: only.path,
      dirs: only.dirs,
      files: only.files,
      count: 0,
      add: 0,
      del: 0,
    };
  }
  node.dirs = node.dirs.map(compact).sort(byName);
  node.files.sort(byName);
  let count = node.files.length, add = 0, del = 0;
  for (const f of node.files) {
    add += f.file.add || 0;
    del += f.file.del || 0;
  }
  for (const d of node.dirs) {
    count += d.count;
    add += d.add;
    del += d.del;
  }
  node.count = count;
  node.add = add;
  node.del = del;
  return node;
}

export function buildTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts.pop();
    let cur = root;
    let prefix = "";
    for (const seg of parts) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { kind: "dir", name: seg, path: prefix, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.files.push({ kind: "file", name, file });
  }
  const toArray = (node) => ({
    kind: "dir",
    name: node.name,
    path: node.path,
    dirs: [...node.dirs.values()].map(toArray),
    files: node.files,
    count: 0,
    add: 0,
    del: 0,
  });
  const dirs = [...root.dirs.values()].map((d) => compact(toArray(d))).sort(byName);
  const topFiles = root.files.sort(byName);
  return [...dirs, ...topFiles];
}

export function filterFiles(files, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return files;
  const terms = q.split(/\s+/).filter(Boolean);
  return files.filter((f) => {
    const lower = f.path.toLowerCase();
    return terms.every((t) => lower.includes(t));
  });
}
