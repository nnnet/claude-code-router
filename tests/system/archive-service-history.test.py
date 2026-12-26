import gzip, hashlib, importlib.util, io, pathlib, tempfile, unittest
from unittest.mock import patch
ROOT=pathlib.Path(__file__).resolve().parents[2]
spec=importlib.util.spec_from_file_location("archive_service_history", ROOT/"scripts/archive-service-history.py")
mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
class ArchiveTest(unittest.TestCase):
    def test_exact_hash_dedupe_and_corruption(self):
        with tempfile.TemporaryDirectory(dir=ROOT/".tmp") as p, patch.object(mod,"private",lambda p,m:p.chmod(m)):
            d=pathlib.Path(p);data=b"fixture\n"*100
            a=mod.archive(io.BytesIO(data),d,"old-nginx")
            self.assertEqual(a["sha256"],hashlib.sha256(data).hexdigest())
            f=d/a["archive"];self.assertEqual(gzip.decompress(f.read_bytes()),data)
            self.assertEqual(mod.archive(io.BytesIO(data),d,"old-nginx"),a)
            self.assertEqual(len(list(d.iterdir())),1)
            f.write_bytes(gzip.compress(b"not original"))
            with self.assertRaises(ValueError):mod.archive(io.BytesIO(data),d,"old-nginx")
    def test_ceiling_leaves_existing_untouched(self):
        with tempfile.TemporaryDirectory(dir=ROOT/".tmp") as p, patch.object(mod,"private",lambda p,m:p.chmod(m)), patch.object(mod,"LIMIT",10):
            d=pathlib.Path(p);kept=d/"existing.gz";kept.write_bytes(b"fixture")
            with self.assertRaises(ValueError):mod.archive(io.BytesIO(b"12345678901"),d,"new")
            self.assertEqual(list(d.iterdir()),[kept]);self.assertEqual(kept.read_bytes(),b"fixture")
if __name__=="__main__":unittest.main()
