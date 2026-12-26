"""Offline retention/compaction fixture tests; no live service or external requests."""
import contextlib
import datetime as dt
import importlib.util
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("compact_history", ROOT / "scripts/compact-request-history.py")
compact = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(compact)
history = compact.history
FIX = importlib.util.spec_from_file_location("history_fixture", ROOT / "tests/system/test_merge_request_history.py")
fixture = importlib.util.module_from_spec(FIX)
FIX.loader.exec_module(fixture)


class CompactTest(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp").mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="compact-history-test-", dir=ROOT / ".tmp")
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.base = self.root / "target"
        self.backup = self.root / "backup"
        records = [("expired", "expired-ref", "A"), ("expired-shared", "shared-ref", "B"),
                   ("boundary", "shared-ref", "B"), ("current", "current-ref", "C")]
        fixture.fixture(self.base, records, [(r[0], i+1) for i,r in enumerate(records)])
        self.cutoff = compact.native_cutoff(3, "UTC")
        before = (dt.datetime.fromisoformat(self.cutoff.replace("Z","+00:00")) - dt.timedelta(milliseconds=1)).isoformat(timespec="milliseconds").replace("+00:00","Z")
        now = dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z")
        with contextlib.closing(history.connect(self.base / history.LOG, False)) as db:
            db.execute("ALTER TABLE request_logs ADD COLUMN created_at TEXT")
            db.executemany("UPDATE request_logs SET created_at=? WHERE request_id=?", [
                (before, "expired"), (before, "expired-shared"), (self.cutoff, "boundary"), (now, "current")])
            db.commit()

    def plan(self):
        return compact.retained_state(history.Dataset(self.base), 3, "UTC")

    def test_calendar_cutoff_in_dst_timezone(self):
        now = dt.datetime(2026, 3, 10, 12, 0, tzinfo=dt.timezone.utc)
        self.assertEqual(compact.native_cutoff(3, "America/New_York", now), "2026-03-08T05:00:00.000Z")
        self.assertEqual(compact.native_cutoff(3, "UTC", now), "2026-03-08T00:00:00.000Z")

    def test_prune_compact_boundary_shared_blob_and_usage(self):
        p = self.plan()
        self.assertEqual(p["summary"]["requests_expired"], 2)
        self.assertEqual(p["summary"]["body_refs_expired"], 1)
        result = compact.compact(history.Dataset(self.base),p,p["confirm"],self.backup)
        self.assertTrue(result["verified"])
        self.assertEqual(result["requests_now"], 2)
        self.assertEqual(result["usage_events_now"], 4)
        self.assertEqual(result["storage_after"]["free_pages"], 0)
        ds = history.Dataset(self.base)
        self.assertEqual(ds.log_by_request["boundary"]["id"], 3)
        self.assertEqual(ds.log_by_request["current"]["id"], 4)
        self.assertFalse(history.body_path(self.base,"expired-ref").exists())
        self.assertTrue(history.body_path(self.base,"shared-ref").exists())
        self.assertEqual(len(ds.data["request_route_traces"]), 2)
        self.assertEqual(len(ds.data["request_route_hops"]), 2)
        self.assertTrue(history.body_path(self.backup,"expired-ref").exists())
        restored = history.restore(self.base,self.backup)
        self.assertTrue(restored["restored"])
        self.assertEqual(len(history.Dataset(self.base).log_by_request), 4)

    def test_wrong_confirm_no_mutation(self):
        p = self.plan()
        with self.assertRaisesRegex(history.Refusal, "plan changed"):
            compact.compact(history.Dataset(self.base),p,"stale",self.backup)
        self.assertFalse(self.backup.exists())
        self.assertEqual(len(history.Dataset(self.base).log_by_request), 4)

    def test_verify_detects_duplicate_usage(self):
        p = self.plan()
        compact.compact(history.Dataset(self.base),p,p["confirm"],self.backup)
        with contextlib.closing(history.connect(self.base / history.USAGE,False)) as db:
            db.execute("INSERT INTO usage_events(request_id,cost) VALUES('expired',1)")
            db.commit()
        with self.assertRaisesRegex(history.Refusal, "Accounting history changed"):
            compact.verify(self.base,self.backup)


if __name__ == "__main__":
    unittest.main()
