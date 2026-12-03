import importlib.util
import pathlib
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "exporter", pathlib.Path(__file__).resolve().parents[2] / "scripts/vps/notify_d1_export.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

def fixture():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    for name in m.TABLES:
        db.execute("CREATE TABLE " + name + "(id TEXT PRIMARY KEY,value INTEGER)")
        db.execute("INSERT INTO " + name + " VALUES('synthetic',7)")
    db.commit()
    db.execute("CREATE INDEX idx_fixture_value ON notify_async_jobs(value)")
    schema = db.execute(m.SCHEMA_SQL).fetchall()
    expected = m.manifest(schema, {name: db.execute("SELECT * FROM " + name).fetchall()
                                  for name in m.TABLES})
    dump = "\n".join(db.iterdump()).encode()
    db.close()
    return dump, expected

class ExportTests(unittest.TestCase):
    def test_round_trip_and_data_schema_tampering(self):
        dump, expected = fixture()
        self.assertEqual(m.verify_sql(dump, expected), expected)
        with self.assertRaises(ValueError):
            m.verify_sql(dump.replace(b"'synthetic',7", b"'synthetic',8", 1), expected)
        with self.assertRaises(ValueError):
            m.verify_sql(dump + b"\nDROP INDEX idx_fixture_value;", expected)
        with self.assertRaises(sqlite3.DatabaseError):
            m.verify_sql(dump + b"\nATTACH DATABASE ':memory:' AS other;", expected)

    def test_signed_download_never_forwards_bearer_or_redirects(self):
        calls = []
        def read(url, **kw):
            calls.append((url, kw))
            return b"synthetic"
        url = "https://" + "a"*32 + ".r2.cloudflarestorage.com/test.sql?signature=fixture"
        self.assertEqual(m.download_signed(url, read), b"synthetic")
        self.assertEqual(calls[0][1]["headers"], {})
        for bad in ("http://"+ "a"*32 + ".r2.cloudflarestorage.com/x?q=a",
                    "https://evil.example/x?q=a",
                    "https://user@"+ "a"*32 + ".r2.cloudflarestorage.com/x?q=a",
                    "https://"+ "a"*32 + ".r2.cloudflarestorage.com:444/x?q=a"):
            with self.assertRaises(ValueError):
                m.download_signed(bad, read)
        self.assertEqual(len(calls), 1)

    def test_export_polls_then_validates_and_rechecks_source(self):
        dump, expected = fixture()
        calls = []
        def api(path, body):
            calls.append((path, dict(body)))
            return ({"status": "active", "at_bookmark": "before"} if len(calls) == 1 else
                    {"status": "complete", "success": True, "at_bookmark": "before",
                     "result": {"filename": "fixture.sql", "signed_url": "private-fixture"}})
        with patch.object(m, "idle") as idle, patch.object(m, "bookmark", return_value="before"), \
             patch.object(m, "source_manifest", return_value=expected):
            data, evidence = m.acquire(api, lambda _: dump, lambda _: None)
            self.assertEqual(idle.call_count, 2)
            self.assertEqual(data, dump)
            self.assertTrue(evidence["restoreVerified"])
            self.assertEqual(evidence["sha256"], m.sha(dump))
            self.assertEqual(calls[1][1]["current_bookmark"], "before")
            self.assertEqual(calls[0][1]["dump_options"]["tables"], list(m.TABLES))
            self.assertNotIn("private-fixture", str(evidence))
        calls.clear()
        with patch.object(m, "idle"), patch.object(m, "bookmark", side_effect=["before", "before", "after"]), \
             patch.object(m, "source_manifest", return_value=expected):
            with self.assertRaises(ValueError):
                m.acquire(api, lambda _: dump, lambda _: None)

    def test_output_is_new_and_private(self):
        import os
        old = os.umask(0o077)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out = pathlib.Path(tmp) / "backup"
                m.write_private(out, b"fixture", {"verified": True})
                self.assertEqual((out / "notify-staging.sql").read_bytes(), b"fixture")
                self.assertEqual(out.stat().st_mode & 0o777, 0o700)
                self.assertEqual((out / "notify-staging.sql").stat().st_mode & 0o777, 0o600)
                with self.assertRaises(FileExistsError):
                    m.write_private(out, b"replacement", {})
                self.assertEqual((out / "notify-staging.sql").read_bytes(), b"fixture")
        finally:
            os.umask(old)

if __name__ == "__main__":
    unittest.main()
