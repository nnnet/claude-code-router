#!/usr/bin/env python3
"""Offline, WAL-aware history merge. Never transfers config, credentials or runtime leases."""
import argparse
import collections
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile

LOG = "request-logs.sqlite"
USAGE = "usage.sqlite"
ADMISSION = LOG + ".admissions.sqlite"
BODY = "request-log-bodies"
REL = Path(".claude-code-router/app-data")
TABLES = {
    LOG: {"request_logs", "request_route_traces", "request_route_hops",
          "request_log_pending_updates", "request_log_schema_migrations", "request_log_raw_trace_events"},
    USAGE: {"usage_events", "usage_metadata"},
    ADMISSION: {"request_log_admissions", "request_log_raw_admission_pending", "request_log_admission_runtimes"},
}
VOLUME_NAME = re.compile(r"claude-code-router[-_][A-Za-z0-9._-]+$")
REF = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]+$")
ROOT = Path(__file__).resolve().parents[1]


class Refusal(Exception):
    pass


def need(condition, reason):
    if not condition:
        raise Refusal(reason)


def json_bytes(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def fingerprint(value):
    return hashlib.sha256(json_bytes(value)).hexdigest()


def file_digest(path):
    need(path.is_file() and not path.is_symlink() and not path.parent.is_symlink(), "Missing or unsafe body reference")
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def body_path(base, ref):
    need(isinstance(ref, str) and REF.fullmatch(ref), "Invalid body reference")
    need(not (base / BODY).is_symlink(), "Unsafe body directory")
    return base / BODY / ref[:2] / ref


def connect(path, readonly=True):
    need(path.is_file() and not path.is_symlink(), "Missing or unsafe SQLite database")
    db = sqlite3.connect(path.as_uri() + ("?mode=ro" if readonly else "?mode=rw"), uri=True, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


def check(db):
    need(db.execute("PRAGMA quick_check").fetchone()[0] == "ok", "SQLite integrity check failed")
    need(not db.execute("PRAGMA foreign_key_check").fetchall(), "SQLite foreign key check failed")


def rows(db, table):
    return [dict(r) for r in db.execute(f'SELECT * FROM "{table}"')]


def tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}


def columns(db, table):
    return {r[1] for r in db.execute(f'PRAGMA table_info("{table}")')}


def normalize(row, remove=()):
    return {k: v for k, v in row.items() if k not in remove}


def map_unique(items, key, label):
    result = {}
    for item in items:
        identity = key(item)
        need(identity not in result, "Ambiguous " + label)
        result[identity] = item
    return result


class Dataset:
    def __init__(self, base, *, body_base=None, require_idle=True, snapshot=False):
        self.base = base
        self.body_base = body_base or base
        self.schema = {}
        self.data = {}
        self.bookkeeping = {}
        for file in (LOG, USAGE, ADMISSION):
            with contextlib.closing(connect(base / file)) as db:
                db.execute("BEGIN")
                check(db)
                actual_tables = tables(db)
                expected_tables = TABLES[file]
                # Older upstream versions had no usage reset metadata table.
                allowed_missing = {"usage_metadata"} if file == USAGE else set()
                need(actual_tables <= expected_tables and expected_tables - actual_tables <= allowed_missing,
                     "Unknown SQLite table layout in " + file)
                for table in sorted(actual_tables):
                    self.schema[table] = columns(db, table)
                    self.data[table] = rows(db, table)
        # Replaying runtime leases, temporary admissions or stale replay receipts is unsafe.
        # Old terminal receipts remain available in the untouched source volumes.
        for table in ("request_log_pending_updates", "request_log_raw_admission_pending"):
            need(not self.data[table], "Unfinished request history: " + table)
        need(all(r["completed_at"] for r in self.data["request_logs"]), "Unfinished request logs")
        need(all(r["state"] in ("committed", "rejected") for r in self.data["request_log_admissions"]),
             "Unfinished admissions")
        if require_idle:
            import time
            need(all(int(r["lease_expires_at"]) <= int(time.time()*1000)
                     for r in self.data["request_log_admission_runtimes"]), "Active admission runtime lease")
        if not snapshot:
            spool = base / "raw-trace-spool"
            need(not spool.is_symlink(), "Unsafe raw trace spool")
            need(not any(p.is_file() or p.is_symlink() for p in spool.rglob("*")), "Unprocessed raw trace spool")
        self.bookkeeping = {k: len(self.data[k]) for k in ("request_log_admissions", "request_log_raw_trace_events")}
        self.log_by_id = map_unique(self.data["request_logs"], lambda r: r["id"], "request row id")
        self.log_by_request = map_unique(self.data["request_logs"], lambda r: r["request_id"], "request id")
        need(all(self.log_by_request) and all(r["event_id"] for r in self.log_by_id.values()), "Missing stable request/event identity")
        map_unique(self.data["request_logs"], lambda r: r["event_id"], "event id")
        need(all(r["source_usage_id"] is None for r in self.log_by_id.values()),
             "Legacy source_usage_id mapping unsupported; refusing to guess usage linkage")
        self.bodies = {}
        for r in self.log_by_id.values():
            for side in ("request", "response"):
                ref = r[side+"_body_ref"]
                if ref and ref not in self.bodies:
                    self.bodies[ref] = file_digest(body_path(self.body_base, ref))
        self.usage = collections.Counter()
        self.usage_example = {}
        for r in self.data["usage_events"]:
            need(bool(r.get("request_id")), "Usage event lacks stable request identity")
            value = normalize(r, ("id",))
            hash_ = fingerprint(value)
            self.usage[hash_] += 1
            self.usage_example[hash_] = value
        need(not self.data.get("usage_metadata"), "Usage reset metadata exists; manual accounting review required")

    def semantic(self, target):
        need(self.schema["usage_events"] == target.schema["usage_events"], "Usage schema mismatch")
        src_cols = self.schema["request_logs"]
        target_cols = target.schema["request_logs"]
        need(src_cols <= target_cols and target_cols - src_cols <= {"stream_metrics_json"}, "Unsupported request schema change")
        result = {}
        for request_id, row in self.log_by_request.items():
            value = normalize(row, ("id",))
            if "stream_metrics_json" in target_cols:
                value.setdefault("stream_metrics_json", "")
            result[request_id] = value
        for t in ("request_route_traces", "request_route_hops"):
            need(self.schema[t] == target.schema[t], "Route history schema mismatch")
        route = {}
        for row in self.data["request_route_traces"]:
            parent = self.log_by_id.get(row["request_log_id"])
            need(parent and parent["request_id"] == row["request_id"], "Route trace identity mismatch")
            key = parent["request_id"]
            need(key not in route, "Duplicate route trace")
            route[key] = normalize(row, ("request_log_id",))
        hops = {}
        for row in self.data["request_route_hops"]:
            parent = self.log_by_id.get(row["request_log_id"])
            need(parent and parent["request_id"] == row["request_id"], "Route hop identity mismatch")
            key = (parent["request_id"], row["seq"])
            need(key not in hops, "Duplicate route hop")
            hops[key] = normalize(row, ("id", "request_log_id"))
        return result, route, hops


def merge_unique(dest, src, label):
    for k, v in src.items():
        need(k not in dest or dest[k] == v, "Conflicting " + label + "; original rows preserved")
        dest[k] = v


def plan(target, sources):
    tr, tt, th = target.semantic(target)
    requests, traces, hops = tr.copy(), tt.copy(), th.copy()
    usage = target.usage.copy()
    usage_example = target.usage_example.copy()
    bodies = target.bodies.copy()
    body_source = {r: target.body_base for r in bodies}
    event_owner = {r["event_id"]: k for k, r in tr.items()}
    for ds in sources:
        rs, ts, hs = ds.semantic(target)
        for k, v in rs.items():
            e = v["event_id"]
            need(e not in event_owner or event_owner[e] == k, "Event id reused by another request")
            event_owner[e] = k
        merge_unique(requests, rs, "request content")
        merge_unique(traces, ts, "route trace")
        merge_unique(hops, hs, "route hops")
        # A usage request_id can legitimately occur in multiple accounting events.
        # Keep the largest observed multiset of exact records across copied volumes.
        usage |= ds.usage
        merge_unique(usage_example, ds.usage_example, "usage event digest")
        merge_unique(bodies, ds.bodies, "body content")
        for r in ds.bodies:
            body_source.setdefault(r, ds.body_base)
    # Verify a novel usage event with a reused request_id has simultaneous evidence
    # in a source that already records its differing sibling. No ambiguous divergent
    # update from a fork may become a second accounting event.
    sets = collections.defaultdict(set)
    evidence = collections.defaultdict(list)
    for ds in [target, *sources]:
        by_request = collections.defaultdict(set)
        for h, row in ds.usage_example.items():
            by_request[row["request_id"]].add(h)
        for k, hashes in by_request.items():
            sets[k].update(hashes)
            evidence[k].append(hashes)
    for k, hashes in sets.items():
        need(len(hashes) == 1 or any(h == hashes for h in evidence[k]),
             "Conflicting accounting events for one request across volumes")
    new_requests = sorted(set(requests) - set(tr))
    new_traces = sorted(set(traces) - set(tt))
    new_hops = sorted(set(hops) - set(th))
    new_usage = usage - target.usage
    new_bodies = sorted(set(bodies) - set(target.bodies))
    # A previously orphaned equal blob may already exist in target; it may be reused,
    # but a conflicting blob must never be overwritten.
    copy_bodies = []
    for r in new_bodies:
        path = body_path(target.body_base, r)
        if path.exists():
            need(file_digest(path) == bodies[r], "Conflicting unreferenced target body")
        else:
            copy_bodies.append(r)
    totals = {"requests": len(requests), "route_traces": len(traces), "route_hops": len(hops),
              "usage_events": sum(usage.values()), "body_refs": len(bodies)}
    added = {"requests": len(new_requests), "route_traces": len(new_traces), "route_hops": len(new_hops),
             "usage_events": sum(new_usage.values()), "body_refs": len(copy_bodies)}
    history = {
        "requests": sorted((k, fingerprint(v)) for k, v in requests.items()),
        "route_traces": sorted((k, fingerprint(v)) for k, v in traces.items()),
        "route_hops": sorted((list(k), fingerprint(v)) for k, v in hops.items()),
        "usage": sorted(usage.items()), "body_refs": sorted(bodies.items())}
    # Hash table contents (not WAL bytes) and path identities. Numeric surrogate ids
    # of existing target requests are included so their route links cannot drift.
    confirmation = fingerprint({"version": 1, "target": str(target.base), "sources": sorted(str(s.base) for s in sources),
        "history": history, "target_ids": sorted((k, v["id"]) for k,v in target.log_by_request.items()),
        "added": added, "target_usage": sorted(target.usage.items())})
    summary = {"confirm": confirmation, "before": {"requests": len(tr), "usage_events": sum(target.usage.values())},
               "added": added, "after": totals,
               "source_receipts_left_in_original_volumes": {
                   k: sum(s.bookkeeping[k] for s in sources) for k in target.bookkeeping}}
    return locals()


def insert(db, table, row, schema="main"):
    fields = sorted(row)
    db.execute(f'INSERT INTO {schema}."{table}" (' + ",".join(f'"{c}"' for c in fields) +
               ") VALUES (" + ",".join("?" for _ in fields) + ")", tuple(row[c] for c in fields))


def sqlite_backup(src, dst):
    with contextlib.closing(connect(src)) as a, contextlib.closing(sqlite3.connect(dst)) as b:
        a.backup(b)
        check(b)


def write_json(path, value):
    with path.open("xb") as f:
        os.chmod(path, 0o600)
        f.write(json_bytes(value))
        f.flush()
        os.fsync(f.fileno())


def copy_private(src, dst, sha):
    need(not dst.exists() and not dst.is_symlink(), "Snapshot destination already exists")
    dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with src.open("rb") as f, dst.open("xb") as g:
        os.chmod(dst, 0o600)
        shutil.copyfileobj(f, g)
        g.flush()
        os.fsync(g.fileno())
    need(file_digest(dst) == sha, "Private snapshot checksum mismatch")


def backup_target(target, p, backup):
    need(not backup.exists(), "Backup directory already exists; use a new release identifier")
    backup.mkdir(mode=0o700, parents=True)
    for fn in (LOG, USAGE, ADMISSION):
        sqlite_backup(target.base / fn, backup / fn)
        os.chmod(backup / fn, 0o600)
    for ref, sha in target.bodies.items():
        copy_private(body_path(target.base, ref), body_path(backup, ref), sha)
    write_json(backup / "manifest.json", {"target": str(target.base), "confirm": p["confirmation"],
        "history": p["history"], "target_bodies": target.bodies,
        "copied_bodies": {r:p["bodies"][r] for r in p["copy_bodies"]},
        "summary": p["summary"]})


def copy_body(target, p, ref):
    src = body_path(p["body_source"][ref], ref)
    dst = body_path(target.base, ref)
    need(not dst.exists() and not dst.is_symlink() and not dst.parent.is_symlink(), "Target blob appeared after planning")
    uid, gid = target.base.stat().st_uid, target.base.stat().st_gid
    dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.geteuid() == 0:
        os.chown(dst.parent, uid, gid)
    with src.open("rb") as f, tempfile.NamedTemporaryFile(dir=dst.parent, delete=False) as g:
        tmp = Path(g.name)
        try:
            shutil.copyfileobj(f, g)
            g.flush()
            os.fsync(g.fileno())
            need(file_digest(tmp) == p["bodies"][ref], "Source blob changed after approval")
            os.chmod(tmp, 0o600)
            if os.geteuid() == 0:
                os.chown(tmp, uid, gid)
            os.link(tmp, dst)  # O_EXCL semantics; never overwrite another blob
        finally:
            tmp.unlink(missing_ok=True)
    need(file_digest(dst) == p["bodies"][ref], "Target blob verification failed")


def apply(target, p, confirm, backup):
    need(confirm == p["confirmation"], "History plan changed; re-plan required")
    backup_target(target, p, backup)
    for ref in p["copy_bodies"]:
        copy_body(target, p, ref)
    with contextlib.closing(connect(target.base / LOG, False)) as db:
        db.execute("ATTACH DATABASE ? AS accounting", (str(target.base / USAGE),))
        db.execute("BEGIN IMMEDIATE")
        ids = {k:v["id"] for k,v in target.log_by_request.items()}
        for k in p["new_requests"]:
            insert(db, "request_logs", p["requests"][k])
            ids[k] = db.execute("SELECT last_insert_rowid()").fetchone()[0]
        for k in p["new_traces"]:
            insert(db, "request_route_traces", p["traces"][k] | {"request_log_id": ids[k]})
        for k in p["new_hops"]:
            insert(db, "request_route_hops", p["hops"][k] | {"request_log_id": ids[k[0]]})
        for h, count in sorted(p["new_usage"].items()):
            for _ in range(count):
                insert(db, "usage_events", p["usage_example"][h], schema="accounting")
        check(db)
        need(db.execute("PRAGMA accounting.quick_check").fetchone()[0] == "ok", "Usage integrity check failed")
        db.commit()
    # Full content verification includes active pre-merge rows and every source row.
    verify(target.base, backup)
    write_json(backup / "applied.json", {"confirm": confirm})


def verify(base, backup):
    manifest = json.loads((backup / "manifest.json").read_text())
    need(manifest["target"] == str(base), "Backup targets a different volume")
    target = Dataset(base, require_idle=False)
    current = plan(target, [])["history"]
    expected = manifest["history"]
    for field in ("requests", "route_traces", "route_hops", "body_refs"):
        available = {json_bytes(k): v for k, v in current[field]}
        need(all(available.get(json_bytes(k)) == v for k,v in expected[field]), "Merged " + field + " not fully retained")
    usage = dict(current["usage"])
    need(all(usage.get(k, 0) == n for k,n in expected["usage"]), "Merged accounting history missing or duplicated")
    # Distinct later events may be appended after startup; imported exact events
    # must preserve the approved multiplicities.
    return {"verified": True, **manifest["summary"]["after"]}


def quarantine(base, backup):
    # A failed candidate may have briefly accepted public traffic. Capture the
    # entire stop-time request/accounting state, not just planned imported rows.
    # This includes pending/rejected runtime data and all blobs/spool files so
    # that subsequent recovery can reconcile any additional requests.
    dest = backup / "failed-candidate"
    need(not dest.exists(), "Failed-candidate archive already exists; refusing overwrite")
    dest.mkdir(mode=0o700)
    for fn in (LOG, USAGE, ADMISSION):
        sqlite_backup(base / fn, dest / fn)
        os.chmod(dest / fn, 0o600)
    files = {}
    for folder in (BODY, "raw-trace-spool"):
        source = base / folder
        need(not source.is_symlink(), "Unsafe failed-candidate data directory")
        for path in sorted(source.rglob("*")):
            need(not path.is_symlink(), "Unsafe failed-candidate file")
            if path.is_file():
                relative = path.relative_to(base).as_posix()
                sha = file_digest(path)
                copy_private(path, dest / relative, sha)
                files[relative] = sha
    write_json(dest / "manifest.json", {"target": str(base),
        "database_digests": {fn: file_digest(dest / fn) for fn in (LOG, USAGE, ADMISSION)},
        "file_digests": files})
    return dest


def restore(base, backup):
    # Caller must stop all CCR processes first. Preserve even new requests made
    # by a failed candidate before restoring the pre-release state.
    manifest = json.loads((backup / "manifest.json").read_text())
    need(manifest["target"] == str(base), "Backup targets a different volume")
    old = plan(Dataset(backup, require_idle=False, snapshot=True), [])["history"]
    need(dict(old["body_refs"]) == manifest["target_bodies"], "Pre-merge backup body history mismatch")
    archive = quarantine(base, backup)
    uid, gid = base.stat().st_uid, base.stat().st_gid
    # First restore original referenced body contents. Never overwrite/remove
    # candidate data unless the complete stop-time archive has been verified.
    for ref, sha in manifest["target_bodies"].items():
        src = body_path(backup, ref)
        dst = body_path(base, ref)
        if dst.exists() and file_digest(dst) == sha:
            continue
        need(not dst.is_symlink() and not dst.parent.is_symlink(), "Unsafe target body path during restore")
        dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if os.geteuid() == 0:
            os.chown(dst.parent, uid, gid)
        with tempfile.NamedTemporaryFile(dir=dst.parent, delete=False) as g:
            tmp = Path(g.name)
        try:
            shutil.copyfile(src, tmp)
            need(file_digest(tmp) == sha, "Restore body checksum mismatch")
            os.chmod(tmp, 0o600)
            if os.geteuid() == 0:
                os.chown(tmp, uid, gid)
            os.replace(tmp, dst)
        finally:
            tmp.unlink(missing_ok=True)
    for fn in (LOG, USAGE, ADMISSION):
        with contextlib.closing(connect(backup / fn)) as src, contextlib.closing(connect(base / fn, False)) as dst:
            src.backup(dst)
            check(dst)
    for ref in manifest["copied_bodies"]:
        dst = body_path(base, ref)
        if dst.exists():
            archived = archive / dst.relative_to(base)
            need(file_digest(dst) == file_digest(archived), "Candidate blob changed after archive")
            dst.unlink()
    # Do not let pending spool files from a failed candidate be processed against
    # the restored old database. Their complete copies remain in the archive.
    spool = base / "raw-trace-spool"
    for path in spool.rglob("*"):
        if path.is_file():
            need(file_digest(path) == file_digest(archive / path.relative_to(base)), "Spool changed after archiving")
            path.unlink()
    restored = plan(Dataset(base, require_idle=False), [])["history"]
    need(old == restored, "Restored history differs from the pre-merge backup")
    return {"restored": True, "failed_candidate_archived": True}


def docker_json(*args):
    return json.loads(subprocess.check_output(["docker", *args], text=True, timeout=30))


def volumes(names, idle):
    need(all(VOLUME_NAME.fullmatch(n) for n in names) and len(set(names)) == len(names), "Invalid or duplicate volume names")
    info = docker_json("volume", "inspect", *names)
    running = subprocess.check_output(["docker", "ps", "-q"], text=True).split()
    if running:
        for c in docker_json("inspect", *running):
            for m in c.get("Mounts", []):
                if m.get("Name") in idle:
                    raise Refusal("A source or offline target volume is mounted by a running container")
    output = {}
    for v in info:
        need(v["Driver"] == "local" and v["Name"] in names, "Volume is not a local CCR named volume")
        root = Path(v["Mountpoint"])
        base = root / REL
        need(root.is_dir() and base.is_dir() and base.resolve() == base, "Unsafe volume path")
        output[v["Name"]] = base
    need(set(output) == set(names), "Missing named volume")
    return output


def safe_backup(path):
    backup = Path(path).absolute()
    need(backup.resolve().is_relative_to(ROOT.resolve()), "Backup must stay within the CCR project")
    # Prevent owner-readable private log backups in Git-tracked paths.
    rel = backup.resolve().relative_to(ROOT.resolve())
    need(rel.parts[0] == ".tmp", "Backup must be in existing project .tmp")
    return backup


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("plan", "apply", "verify", "restore"))
    parser.add_argument("--target-volume", required=True)
    parser.add_argument("--source-volume", action="append", default=[])
    parser.add_argument("--confirm")
    parser.add_argument("--backup-dir")
    args = parser.parse_args()
    names = [args.target_volume, *args.source_volume]
    idle = names if args.mode in ("apply", "restore") else args.source_volume
    try:
        os.umask(0o077)
        paths = volumes(names, idle)
        target = paths[args.target_volume]
        if args.mode == "verify":
            need(args.backup_dir, "Verification requires the pre-merge backup")
            result = verify(target, safe_backup(args.backup_dir))
        elif args.mode == "restore":
            need(args.backup_dir and args.confirm, "Restore requires backup and exact confirm")
            backup = safe_backup(args.backup_dir)
            need(json.loads((backup / "manifest.json").read_text())["confirm"] == args.confirm, "Restore confirm mismatch")
            result = restore(target, backup)
        else:
            need(args.source_volume, "At least one named source volume is required")
            target_data = Dataset(target, require_idle=args.mode == "apply")
            sources = [Dataset(paths[n]) for n in args.source_volume]
            p = plan(target_data, sources)
            result = p["summary"]
            if args.mode == "apply":
                need(args.backup_dir and args.confirm, "Apply requires exact confirmation and backup")
                apply(target_data, p, args.confirm, safe_backup(args.backup_dir))
                result = result | {"applied": True}
        print(json.dumps(result, sort_keys=True))
    except Refusal as e:
        print(json.dumps({"error": str(e)}), file=sys.stderr)
        return 2
    except Exception as e:
        # SQLite errors can echo column data; do not emit private logs or requests.
        print(json.dumps({"error": "History operation failed", "type": type(e).__name__}), file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
