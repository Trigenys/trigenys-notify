#!/usr/bin/env python3
"""Staging-only composition of verified Notify D1 export and shared Storage client."""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

import notify_d1_export as exporter

# Reviewed shared client used by Virtual Learn and Insight. Do not vendor or fork.
CLIENT_REVISION = "0bbd2ab7c1fe3a653eda0265b9cd707186928d87"
CLIENT_SHA256 = "2f9d35f7653312cbfeddfd60065c420350d2d0e13fb379e7e91b521fc8aee986"
# Proposed dedicated synthetic repository; not a provisioned grant.
TENANT = "notify"
REPOSITORY = "d1-staging"
require = exporter.require

def checked_file(path, *, private=True, max_bytes=None):
    require(path.is_absolute() and path.resolve() == path, "absolute non-symlink file required")
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "regular single-link file required")
    if private:
        require(st.st_uid == os.getuid() and not st.st_mode & 0o077, "owner-only file required")
    else:
        require(st.st_uid in (0, os.getuid()) and not st.st_mode & 0o022, "trusted client required")
    if max_bytes is not None:
        require(0 < st.st_size <= max_bytes, "file size limit")
    return path

def verified_export(directory):
    require(directory.is_absolute() and directory.resolve() == directory, "absolute private directory required")
    st = directory.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and not st.st_mode & 0o077,
            "owner-only export directory required")
    require({p.name for p in directory.iterdir()} == {"notify-staging.sql", "manifest.json"},
            "unexpected export directory contents")
    sql = checked_file(directory / "notify-staging.sql", max_bytes=exporter.MAX_BYTES)
    metadata = checked_file(directory / "manifest.json", max_bytes=32768)
    data = sql.read_bytes()
    manifest = json.loads(metadata.read_bytes())
    require(set(manifest) == {"database", "scope", "bytes", "sha256", "restoreVerified",
                              "schemaObjects", "schemaHash", "tables"}, "manifest schema")
    require(manifest["database"] == exporter.DATABASE
            and manifest["scope"] == "synthetic-staging-only"
            and manifest["restoreVerified"] is True
            and manifest["bytes"] == len(data)
            and manifest["sha256"] == exporter.sha(data), "staging export mismatch")
    exporter.verify_sql(data, {key: manifest[key] for key in ("schemaObjects", "schemaHash", "tables")})
    return (sql, metadata)

def check_client(client, config):
    checked_file(client, private=False, max_bytes=128 * 1024)
    require(exporter.sha(client.read_bytes()) == CLIENT_SHA256, "reviewed Storage client required")
    checked_file(config, max_bytes=8192)
    identity = json.loads(config.read_bytes())
    require(identity.get("schema") == 1 and identity.get("tenant") == TENANT
            and identity.get("repository") == REPOSITORY, "dedicated staging repository required")
    # Remaining config, binary, HTTPS, credentials and resource guards belong to Storage.

def backup(directory, client, config, *, run=subprocess.run):
    files = verified_export(directory)
    check_client(client, config)
    expected = {str(p): exporter.sha(p.read_bytes()) for p in files}
    env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG", "LC_ALL", "SSL_CERT_FILE",
           "SSL_CERT_DIR", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS") if k in os.environ}
    result = run([sys.executable, str(client), "--config", str(config), "--backup",
                  *expected, "--tag", "notify-d1-staging", "--full-check"],
                 env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=510)
    require(result.returncode == 0, "shared backup failed; private output withheld")
    lines = result.stdout.splitlines()
    require(len(lines) == 2 and lines[1] == "TRIGENYS_OFFSITE_BACKUP_VERIFIED", "shared proof unavailable")
    proof = json.loads(lines[0])
    require(proof.get("byteRoundTrip") is True and proof.get("fullRepositoryCheck") is True
            and proof.get("sha256") == expected and isinstance(proof.get("snapshot"), str)
            and re.fullmatch(r"[a-f0-9]{8,64}", proof["snapshot"]), "shared proof mismatch")
    require(verified_export(directory) == files
            and {str(p): exporter.sha(p.read_bytes()) for p in files} == expected, "source changed")
    return {"scope": "synthetic-staging-only", "snapshot": proof["snapshot"],
            "sqlSha256": expected[str(files[0])], "manifestSha256": expected[str(files[1])],
            "byteRoundTrip": True, "fullRepositoryCheck": True}

def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--export-dir", required=True, type=Path)
    p.add_argument("--storage-client", required=True, type=Path)
    p.add_argument("--storage-config", required=True, type=Path)
    p.add_argument("--execute", action="store_true", help="Only after hosted synthetic grant approval")
    a = p.parse_args()
    if not a.execute:
        verified_export(a.export_dir)
        check_client(a.storage_client, a.storage_config)
        print("NOTIFY_STORAGE_LOCAL_PLAN_OK (no remote write)")
        return
    print(json.dumps(backup(a.export_dir, a.storage_client, a.storage_config), sort_keys=True))
    print("NOTIFY_STAGING_STORAGE_ROUNDTRIP_VERIFIED")

if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("NOTIFY_STORAGE_STOPPED (private details withheld)", file=sys.stderr)
        sys.exit(1)
