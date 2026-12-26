#!/usr/bin/env python3
"""Compact request history offline, keeping the native calendar-day retention and all usage."""
import argparse
import contextlib
import datetime as dt
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
from zoneinfo import ZoneInfo

# Reuse the release's existing WAL-aware snapshot, exact content comparisons,
# private backup, failed candidate quarantine, and Docker volume safety guard.
sys.dont_write_bytecode = True
_SPEC = importlib.util.spec_from_file_location("ccr_history", Path(__file__).with_name("merge-request-history.py"))
history = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(history)
need = history.need


def native_cutoff(days, timezone, now=None):
    need(type(days) is int and 1 <= days <= 36500, "Retention must be a positive integer in calendar days")
    tz = ZoneInfo(timezone)
    now = now or dt.datetime.now(dt.timezone.utc)
    local_date = now.astimezone(tz).date() - dt.timedelta(days=days - 1)
    return dt.datetime.combine(local_date, dt.time.min, tz).astimezone(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def sizes(base):
    db_path = base / history.LOG
    with contextlib.closing(history.connect(db_path)) as db:
        page_size = int(db.execute("PRAGMA page_size").fetchone()[0])
        page_count = int(db.execute("PRAGMA page_count").fetchone()[0])
        free_pages = int(db.execute("PRAGMA freelist_count").fetchone()[0])
    def size(p): return p.stat().st_size if p.exists() else 0
    return {"db_bytes": size(db_path), "wal_bytes": size(base / (history.LOG + "-wal")),
            "page_size": page_size, "page_count": page_count, "free_pages": free_pages,
            "body_bytes": sum(p.stat().st_size for p in (base / history.BODY).rglob("*") if p.is_file()),
            "usage_db_bytes": size(base / history.USAGE)}


def retained_state(ds, days, timezone, now=None):
    cutoff = native_cutoff(days, timezone, now)
    prior = history.plan(ds, [])
    old = prior["history"]
    stale = {k for k, r in ds.log_by_request.items()
             if r["source_usage_id"] is None and r["created_at"] < cutoff}
    refs = {r[side + "_body_ref"] for k, r in ds.log_by_request.items() if k not in stale
            for side in ("request", "response") if r[side + "_body_ref"]}
    removed_refs = sorted(set(ds.bodies) - refs)
    kept = {
        "requests": [(k, v) for k,v in old["requests"] if k not in stale],
        "route_traces": [(k, v) for k,v in old["route_traces"] if k not in stale],
        "route_hops": [(k, v) for k,v in old["route_hops"] if k[0] not in stale],
        "usage": old["usage"],
        "body_refs": [(r, v) for r,v in old["body_refs"] if r in refs],
    }
    # VACUUM must not change rowid references used by the UI and trace FKs.
    retained_ids = sorted((k, row["id"]) for k,row in ds.log_by_request.items() if k not in stale)
    archived_ids = sorted((k, row["id"]) for k,row in ds.log_by_request.items() if k in stale)
    summary = {
        "target": str(ds.base), "days": days, "timezone": timezone, "cutoff": cutoff,
        "requests_before": len(ds.log_by_request), "requests_expired": len(stale),
        "requests_retained": len(kept["requests"]), "route_traces_retained": len(kept["route_traces"]),
        "route_hops_retained": len(kept["route_hops"]), "body_refs_retained": len(refs),
        "body_refs_expired": len(removed_refs), "usage_events_retained": sum(ds.usage.values()),
        "storage_before": sizes(ds.base),
    }
    confirm = history.fingerprint({"version": 1, "before": prior["confirmation"], "cutoff": cutoff,
        "days": days, "timezone": timezone, "stale": sorted(stale), "ids_retained": retained_ids,
        "ids_expired": archived_ids, "retained": kept})
    summary["confirm"] = confirm
    return {"summary": summary, "confirm": confirm, "cutoff": cutoff, "old": prior, "stale": stale,
            "removed_refs": removed_refs, "retained": kept, "retained_ids": retained_ids}


def compact(ds, planned, confirm, backup):
    need(confirm == planned["confirm"], "Compaction plan changed; re-plan required")
    # SQLite VACUUM is intentionally offline; no service-level latency penalty.
    need(shutil.disk_usage(ds.base).free > 2 * planned["summary"]["storage_before"]["db_bytes"] + 16 * 1024**2,
         "Insufficient volume free space for safe VACUUM")
    # The existing private backup helper preserves every prior row/body and the
    # accounting files, so retention never deletes the older archive copies.
    old_plan = planned["old"] | {"confirmation": confirm}
    history.backup_target(ds, old_plan, backup)
    history.write_json(backup / "compaction.json", {"summary": planned["summary"],
        "history": planned["retained"], "retained_ids": planned["retained_ids"],
        "stale": sorted(planned["stale"]), "expired_body_refs": planned["removed_refs"]})
    with contextlib.closing(history.connect(ds.base / history.LOG, False)) as db:
        db.execute("BEGIN IMMEDIATE")
        count = db.execute("DELETE FROM request_logs WHERE source_usage_id IS NULL AND created_at < ?", (planned["cutoff"],)).rowcount
        need(count == len(planned["stale"]), "Eligible request count changed after backup")
        history.check(db)
        db.commit()
        # The exact same refs native cleanup considers, and only refs verified
        # absent from retained rows, may be removed from the live body directory.
        for ref in planned["removed_refs"]:
            path = history.body_path(ds.base, ref)
            need(history.file_digest(path) == ds.bodies[ref], "Expired body changed after backup")
            need(db.execute("SELECT COUNT(*) FROM request_logs WHERE request_body_ref=? OR response_body_ref=?",
                            (ref, ref)).fetchone()[0] == 0, "Expired body remains referenced")
            path.unlink()
        need(db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0, "Cannot checkpoint request log WAL")
        db.execute("VACUUM")
        need(db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0, "Cannot checkpoint compacted request log WAL")
        history.check(db)
    report = verify(ds.base, backup)
    history.write_json(backup / "compacted.json", report)
    return report


def verify(base, backup, now=None):
    rec = json.loads((backup / "compaction.json").read_text())
    summary = rec["summary"]
    need(summary["target"] == str(base), "Backup targets a different volume")
    need(native_cutoff(summary["days"], summary["timezone"], now) == summary["cutoff"],
         "Retention calendar day changed during release; re-plan required")
    ds = history.Dataset(base, require_idle=False)
    current = history.plan(ds, [])["history"]
    expected = rec["history"]
    for field in ("requests", "route_traces", "route_hops", "body_refs"):
        available = {history.json_bytes(k): v for k,v in current[field]}
        need(all(available.get(history.json_bytes(k)) == v for k,v in expected[field]), "Retained history differs: " + field)
    usage = dict(current["usage"])
    need(all(usage.get(k, 0) == n for k,n in expected["usage"]), "Accounting history changed or duplicated")
    need(all(k in ds.log_by_request and ds.log_by_request[k]["id"] == rowid for k,rowid in rec["retained_ids"]),
         "Request rowid changed during compaction")
    need(not any(k in ds.log_by_request for k in rec["stale"]), "Expired request id remains")
    need(not any(r["source_usage_id"] is None and r["created_at"] < summary["cutoff"]
                 for r in ds.log_by_request.values()), "Expired request rows remain")
    need(not any(history.body_path(base,r).exists() for r in rec["expired_body_refs"]),
         "Unreferenced expired bodies remain")
    return {"verified": True, **summary,
            "requests_now": len(ds.log_by_request), "usage_events_now": sum(ds.usage.values()),
            "body_refs_now": len(ds.bodies), "storage_after": sizes(base)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("plan", "apply", "verify", "restore"))
    parser.add_argument("--target-volume", required=True)
    parser.add_argument("--days", type=int)
    parser.add_argument("--timezone")
    parser.add_argument("--confirm")
    parser.add_argument("--backup-dir")
    args = parser.parse_args()
    try:
        os.umask(0o077)
        names = [args.target_volume]
        base = history.volumes(names, names if args.mode in ("apply", "restore") else [])[args.target_volume]
        if args.mode == "plan":
            need(args.days and args.timezone, "Plan requires days and verified gateway timezone")
            result = retained_state(history.Dataset(base, require_idle=False), args.days, args.timezone)["summary"]
        elif args.mode == "apply":
            need(args.days and args.timezone and args.confirm and args.backup_dir, "Apply requires exact confirmation, days, timezone and private backup")
            ds = history.Dataset(base)
            result = compact(ds, retained_state(ds,args.days,args.timezone),args.confirm,history.safe_backup(args.backup_dir))
        elif args.mode == "verify":
            need(args.backup_dir, "Verify requires the pre-compaction backup")
            result = verify(base, history.safe_backup(args.backup_dir))
        else:
            need(args.backup_dir and args.confirm, "Restore requires backup and exact confirmation")
            backup = history.safe_backup(args.backup_dir)
            need(json.loads((backup / "manifest.json").read_text())["confirm"] == args.confirm, "Restore confirm mismatch")
            result = history.restore(base, backup)
        print(json.dumps(result, sort_keys=True))
    except history.Refusal as e:
        print(json.dumps({"error": str(e)}), file=sys.stderr)
        return 2
    except Exception as e:
        # Never echo SQLite payloads, private body refs or request IDs in task logs.
        print(json.dumps({"error": "History compaction failed", "type": type(e).__name__}), file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
