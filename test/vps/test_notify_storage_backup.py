import importlib.util
import json
import os
import pathlib
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

root = pathlib.Path(__file__).resolve().parents[2] / "scripts/vps"
sys.path.insert(0, str(root))
import notify_storage_backup as m
from test_notify_d1_export import fixture

class StorageCompositionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.out = self.root / "export"
        dump, expected = fixture()
        manifest = {"database": m.exporter.DATABASE, "scope": "synthetic-staging-only",
                    "bytes": len(dump), "sha256": m.exporter.sha(dump),
                    "restoreVerified": True, **expected}
        old = os.umask(0o077)
        try:
            m.exporter.write_private(self.out, dump, manifest)
            self.client = self.root / "client.py"
            self.client.write_text("# fixture only\n")
            self.config = self.root / "config.json"
            self.config.write_text(json.dumps({"schema": 1, "tenant": "notify", "repository": "d1-staging"}))
        finally:
            os.umask(old)

    def test_exact_export_and_mocked_shared_roundtrip(self):
        files = m.verified_export(self.out)
        expected = {str(p): m.exporter.sha(p.read_bytes()) for p in files}
        def run(args, **kwargs):
            self.assertIn("--full-check", args)
            self.assertNotIn("--init", args)
            self.assertNotIn("CLOUDFLARE_API_TOKEN", kwargs["env"])
            proof = {"byteRoundTrip": True, "fullRepositoryCheck": True,
                     "sha256": expected, "snapshot": "0123456789abcdef"}
            return types.SimpleNamespace(returncode=0, stdout=json.dumps(proof) + "\nTRIGENYS_OFFSITE_BACKUP_VERIFIED\n")
        with patch.object(m, "CLIENT_SHA256", m.exporter.sha(self.client.read_bytes())):
            proof = m.backup(self.out, self.client, self.config, run=run)
        self.assertEqual(proof["sqlSha256"], expected[str(files[0])])

    def test_wrong_client_or_repository_fails_before_network(self):
        with self.assertRaises(ValueError):
            m.check_client(self.client, self.config)
        self.config.write_text(json.dumps({"schema": 1, "tenant": "insight", "repository": "d1-staging"}))
        with patch.object(m, "CLIENT_SHA256", m.exporter.sha(self.client.read_bytes())):
            with self.assertRaises(ValueError):
                m.check_client(self.client, self.config)

    def test_tampered_dump_and_false_proof_rejected(self):
        with patch.object(m, "CLIENT_SHA256", m.exporter.sha(self.client.read_bytes())):
            with self.assertRaises(ValueError):
                m.backup(self.out, self.client, self.config,
                         run=lambda *a, **k: types.SimpleNamespace(returncode=0, stdout="{}\nTRIGENYS_OFFSITE_BACKUP_VERIFIED\n"))
        (self.out / "notify-staging.sql").write_bytes(b"tampered")
        with self.assertRaises(ValueError):
            m.verified_export(self.out)

    def test_public_export_refused(self):
        self.out.chmod(0o755)
        with self.assertRaises(ValueError):
            m.verified_export(self.out)

if __name__ == "__main__":
    unittest.main()
