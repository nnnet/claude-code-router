"""Deterministic release-history checks; no Docker, real accounts or model calls."""
import contextlib
import importlib.util
import pathlib
import sqlite3
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("merge_history", ROOT / "scripts/merge-request-history.py")
merge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(merge)


def fixture(base, records, usage, *, legacy=False):
    base.mkdir(mode=0o700)
    with contextlib.closing(sqlite3.connect(base / merge.LOG)) as db:
        db.executescript("""
        CREATE TABLE request_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, event_id TEXT NOT NULL UNIQUE,
          completed_at TEXT, source_usage_id INTEGER, request_body_ref TEXT, response_body_ref TEXT, value TEXT);
        CREATE TABLE request_route_traces(request_log_id INTEGER PRIMARY KEY REFERENCES request_logs(id) ON DELETE CASCADE, request_id TEXT, trace_json TEXT);
        CREATE TABLE request_route_hops(id INTEGER PRIMARY KEY, request_log_id INTEGER REFERENCES request_logs(id) ON DELETE CASCADE, request_id TEXT, seq INTEGER, value TEXT, UNIQUE(request_log_id,seq));
        CREATE TABLE request_log_pending_updates(request_id TEXT);
        CREATE TABLE request_log_schema_migrations(migration TEXT);
        CREATE TABLE request_log_raw_trace_events(bundle_id TEXT);
        """)
        if not legacy:
            db.execute("ALTER TABLE request_logs ADD COLUMN stream_metrics_json TEXT DEFAULT ''")
        for idx, (request, ref, value) in enumerate(records, 1):
            db.execute("INSERT INTO request_logs(id,request_id,event_id,completed_at,request_body_ref,response_body_ref,value) VALUES(?,?,?,'time',?,'',?)",
                       (idx, request, request+"-event", ref, value))
            db.execute("INSERT INTO request_route_traces VALUES(?,?,?)", (idx, request, value))
            db.execute("INSERT INTO request_route_hops VALUES(?,?,?,?,?)", (idx, idx, request, 1, value))
            if ref:
                body = merge.body_path(base, ref)
                body.parent.mkdir(parents=True, exist_ok=True)
                body.write_text(value)
        db.commit()
    with contextlib.closing(sqlite3.connect(base / merge.USAGE)) as db:
        db.execute("CREATE TABLE usage_events(id INTEGER PRIMARY KEY, request_id TEXT, cost INTEGER)")
        if not legacy:
            db.execute("CREATE TABLE usage_metadata(key TEXT, value TEXT)")
        db.executemany("INSERT INTO usage_events(request_id,cost) VALUES(?,?)", usage)
        db.commit()
    with contextlib.closing(sqlite3.connect(base / merge.ADMISSION)) as db:
        db.executescript("""
          CREATE TABLE request_log_admissions(state TEXT);
          CREATE TABLE request_log_raw_admission_pending(request_id TEXT);
          CREATE TABLE request_log_admission_runtimes(lease_expires_at INTEGER);
        """)


class HistoryTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="history-test-", dir=ROOT / ".tmp")
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.target, self.source, self.clone = [self.root / p for p in ("target", "source", "clone")]
        fixture(self.target, [("old", "abc", "A")], [("old", 2)])
        fixture(self.source, [("new", "def", "B"), ("old", "abc", "A")],
                [("new", 3), ("old", 2)], legacy=True)
        fixture(self.clone, [("old", "abc", "A")], [("old", 2)])

    def plan(self):
        return merge.plan(merge.Dataset(self.target), [merge.Dataset(self.source), merge.Dataset(self.clone)])

    def test_merge_overlap_surrogates_idempotency_rollback(self):
        p = self.plan()
        self.assertEqual(p["summary"]["added"], dict(requests=1, route_traces=1, route_hops=1, usage_events=1, body_refs=1))
        backup = self.root / "backup"
        merge.apply(merge.Dataset(self.target), p, p["confirmation"], backup)
        self.assertEqual(merge.verify(self.target, backup)["requests"], 2)
        self.assertTrue(all(v == 0 for v in self.plan()["summary"]["added"].values()))
        with contextlib.closing(merge.connect(self.target / merge.LOG, False)) as db:
            db.execute("INSERT INTO request_logs(request_id,event_id,completed_at,request_body_ref,response_body_ref,value) VALUES('candidate','candidate-event','time','','','C')")
            db.commit()
        self.assertTrue(merge.restore(self.target, backup)["failed_candidate_archived"])
        self.assertEqual(len(merge.Dataset(self.target).log_by_request), 1)
        self.assertEqual(len(merge.Dataset(backup / "failed-candidate", snapshot=True).log_by_request), 3)
        self.assertEqual(len(merge.Dataset(self.source).log_by_request), 2)

    def test_conflicting_body_ref_rejected_without_writes(self):
        merge.body_path(self.source, "abc").write_text("different")
        with self.assertRaisesRegex(merge.Refusal, "Conflicting body content"): self.plan()
        self.assertEqual(len(merge.Dataset(self.target).log_by_request), 1)

    def test_conflicting_request_value(self):
        with contextlib.closing(merge.connect(self.source / merge.LOG, False)) as db:
            db.execute("UPDATE request_logs SET value='replacement' WHERE request_id='old'")
            db.commit()
        with self.assertRaisesRegex(merge.Refusal, "Conflicting request content"): self.plan()

    def test_conflicting_usage_not_counted_twice(self):
        with contextlib.closing(merge.connect(self.source / merge.USAGE, False)) as db:
            db.execute("UPDATE usage_events SET cost=11 WHERE request_id='old'")
            db.commit()
        with self.assertRaisesRegex(merge.Refusal, "Conflicting accounting events"): self.plan()

    def test_missing_body_and_stale_confirm(self):
        p = self.plan()
        with self.assertRaisesRegex(merge.Refusal, "plan changed"):
            merge.apply(merge.Dataset(self.target), p, "bad", self.root / "backup")
        self.assertFalse((self.root / "backup").exists())
        merge.body_path(self.source, "def").unlink()
        with self.assertRaisesRegex(merge.Refusal, "Missing or unsafe body"): self.plan()


if __name__ == "__main__":
    unittest.main()
