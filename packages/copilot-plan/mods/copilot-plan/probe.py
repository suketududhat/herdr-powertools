"""Probe the active Copilot CLI session for a Herdr terminal PID.

Maps a terminal PID to its active `~/.copilot/session-state/<id>/` folder via
`inuse.<pid>.lock` process-tree ancestry, then reads `workspace.yaml`, `plan.md`,
and `session.db` (`todos`, `todo_deps`) in read-only mode.
"""

import argparse
import json
import os
import sqlite3
import subprocess
import sys

MAX_PLAN_BYTES = 256 * 1024


def ppid_map():
    if os.name == "nt":
        import ctypes
        import ctypes.wintypes as w

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", w.DWORD),
                ("cntUsage", w.DWORD),
                ("th32ProcessID", w.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t),
                ("th32ModuleID", w.DWORD),
                ("cntThreads", w.DWORD),
                ("th32ParentProcessID", w.DWORD),
                ("pcPriClassBase", w.LONG),
                ("dwFlags", w.DWORD),
                ("szExeFile", w.WCHAR * 260),
            ]

        k32 = ctypes.windll.kernel32
        snap = k32.CreateToolhelp32Snapshot(0x00000002, 0)
        res = {}
        if snap == -1:
            return res
        try:
            pe = PROCESSENTRY32W()
            pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            if k32.Process32FirstW(snap, ctypes.byref(pe)):
                while True:
                    res[int(pe.th32ProcessID)] = int(pe.th32ParentProcessID)
                    if not k32.Process32NextW(snap, ctypes.byref(pe)):
                        break
        finally:
            k32.CloseHandle(snap)
        return res

    res = {}
    try:
        out = subprocess.check_output(
            ["ps", "-eo", "pid=,ppid="], text=True, stderr=subprocess.DEVNULL
        )
        for line in out.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                res[int(parts[0])] = int(parts[1])
    except Exception:
        pass
    return res


def is_descendant(pid, ancestor, pmap):
    cur = pid
    seen = set()
    while cur and cur not in seen:
        if cur == ancestor:
            return True
        seen.add(cur)
        cur = pmap.get(cur)
    return False


def lock_pids(session_dir):
    pids = []
    try:
        for entry in os.scandir(session_dir):
            if entry.name.startswith("inuse.") and entry.name.endswith(".lock"):
                parts = entry.name.split(".")
                if len(parts) == 3 and parts[1].isdigit():
                    pids.append(int(parts[1]))
    except OSError:
        pass
    return pids


def find_session_by_pid(root, target_pid, cached_id=None):
    pmap = ppid_map()
    if cached_id:
        cached_dir = os.path.join(root, cached_id)
        if os.path.isdir(cached_dir):
            for lpid in lock_pids(cached_dir):
                if is_descendant(lpid, target_pid, pmap):
                    return cached_id, lpid

    try:
        entries = list(os.scandir(root))
    except OSError:
        return None, None

    for entry in entries:
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        for lpid in lock_pids(entry.path):
            if is_descendant(lpid, target_pid, pmap):
                return entry.name, lpid
    return None, None


def read_workspace_yaml(path):
    meta = {}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if not line or line[0].isspace() or ":" not in line:
                    continue
                key, val = line.split(":", 1)
                key = key.strip()
                val = val.strip()
                if key in ("id", "cwd", "git_root", "repository", "branch", "name", "updated_at"):
                    if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                        val = val[1:-1]
                    meta[key] = val
    except OSError:
        pass
    return meta


def read_plan(path):
    try:
        st = os.stat(path)
    except OSError:
        return {"exists": False, "path": path, "mtimeMs": 0, "content": ""}
    try:
        with open(path, "rb") as f:
            raw = f.read(MAX_PLAN_BYTES)
        text = raw.decode("utf-8", errors="replace")
        return {
            "exists": True,
            "path": path,
            "mtimeMs": int(st.st_mtime * 1000),
            "size": st.st_size,
            "truncated": st.st_size > MAX_PLAN_BYTES,
            "content": text,
        }
    except OSError:
        return {"exists": False, "path": path, "mtimeMs": 0, "content": ""}


def read_todos(db_path):
    if not os.path.isfile(db_path):
        return [], []
    uri = "file:" + db_path.replace("\\", "/") + "?mode=ro"
    conn = None
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=0.5)
        conn.row_factory = sqlite3.Row
        tables = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        todos = []
        deps = []
        if "todos" in tables:
            for row in conn.execute(
                "SELECT id, title, description, status, created_at, updated_at FROM todos ORDER BY rowid ASC"
            ).fetchall():
                todos.append(
                    {
                        "id": row["id"],
                        "title": row["title"] or "",
                        "description": row["description"] or "",
                        "status": row["status"] or "pending",
                        "createdAt": row["created_at"] or "",
                        "updatedAt": row["updated_at"] or "",
                    }
                )
        if "todo_deps" in tables:
            for row in conn.execute("SELECT todo_id, depends_on FROM todo_deps").fetchall():
                deps.append({"todoId": row["todo_id"], "dependsOn": row["depends_on"]})
        return todos, deps
    except Exception:
        return [], []
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pid", type=int, default=0)
    parser.add_argument("--session-root", default=os.path.expanduser("~/.copilot/session-state"))
    parser.add_argument("--session-id", default="")
    args = parser.parse_args()

    if not args.pid or not os.path.isdir(args.session_root):
        print(json.dumps({"found": False}))
        return

    session_id, lock_pid = find_session_by_pid(
        args.session_root, args.pid, cached_id=args.session_id or None
    )
    if not session_id:
        print(json.dumps({"found": False}))
        return

    session_dir = os.path.join(args.session_root, session_id)
    meta = read_workspace_yaml(os.path.join(session_dir, "workspace.yaml"))
    plan = read_plan(os.path.join(session_dir, "plan.md"))
    todos, deps = read_todos(os.path.join(session_dir, "session.db"))

    print(
        json.dumps(
            {
                "found": True,
                "sessionId": session_id,
                "lockPid": lock_pid,
                "meta": meta,
                "plan": plan,
                "todos": todos,
                "deps": deps,
            }
        )
    )


if __name__ == "__main__":
    main()
