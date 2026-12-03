#!/usr/bin/env python3
"""One-shot, staging-only D1 export acquisition. No upload or production restore."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import urllib.request
from urllib.parse import urlsplit

ACCOUNT = "28007ba3301ed34cfeb04c2a19b68e9f"
DATABASE = "6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad"
WORKER = "trigenys-notify-async-staging"
QUEUES = {
    "critical": "68219d148849479bbb2f5d79dc42c885",
    "transactional": "fde8a896f94843f59c24fd72f509bdeb",
    "bulk": "fa8f9ba1ae7f4d6f8283c1e93abbd2b8",
}
TABLES = (
    "notify_async_dedup_archive", "notify_async_jobs",
    "notify_async_replay_audit", "notify_telegram_attempts",
    "notify_telegram_bot_cooldown", "notify_telegram_deliveries",
    "notify_transport_attempts",
)
SCHEMA_SQL = ("SELECT type,name,tbl_name,sql FROM sqlite_master "
              "WHERE tbl_name LIKE 'notify_%' ORDER BY type,name")
MAX_BYTES = 4 * 1024 * 1024
API = "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT
DB = "/d1/database/" + DATABASE
W = "/workers/scripts/" + WORKER

def require(condition, message):
    if not condition:
        raise ValueError(message)

def sha(data):
    return hashlib.sha256(data).hexdigest()

def canonical(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True,
                      separators=(",", ":"), allow_nan=False)

def fingerprint(rows):
    return sha(canonical(sorted(canonical(dict(r)) for r in rows)).encode())

def manifest(schema, tables):
    require(set(tables) == set(TABLES), "unexpected table set")
    require(all(len(rows) <= 2000 for rows in tables.values()), "row limit")
    return {
        "schemaObjects": len(schema),
        "schemaHash": fingerprint(schema),
        "tables": {name: {"rows": len(tables[name]),
                          "sha256": fingerprint(tables[name])} for name in TABLES},
    }

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def read_bounded(url, *, body=None, headers=None):
    req = urllib.request.Request(url, data=body, headers=headers or {})
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=15) as response:
        data = response.read(MAX_BYTES + 1)
    require(len(data) <= MAX_BYTES, "response size limit")
    return data

def make_api(token, read=read_bounded):
    require(isinstance(token, str) and bool(token.strip()), "existing API credential required")
    def call(path, body=None):
        require(path.startswith("/") and not path.startswith("//"), "invalid API path")
        headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        raw = read(API + path, body=None if body is None else canonical(body).encode(),
                   headers=headers)
        result = json.loads(raw)
        require(result.get("success") is True, "Cloudflare operation unavailable")
        return result["result"]
    return call

def download_signed(url, read=read_bounded):
    u = urlsplit(url)
    require(u.scheme == "https" and re.fullmatch(r"[a-f0-9]{32}\.r2\.cloudflarestorage\.com", u.hostname or "")
            and u.port in (None, 443) and not u.username and not u.password
            and bool(u.query) and bool(u.path) and not u.fragment, "unexpected signed download host")
    # Deliberately no Cloudflare API Authorization header on the signed object URL.
    return read(url, headers={})

def query(api, sql):
    results = api(DB + "/query", {"sql": sql})
    require(len(results) == 1 and results[0].get("success") is True, "D1 query failed")
    return results[0]["results"]

def bookmark(api):
    value = api(DB + "/time_travel/bookmark").get("bookmark")
    require(isinstance(value, str) and bool(value) and len(value) <= 256, "bookmark unavailable")
    return value

def idle(api):
    bindings = api(W + "/settings")["bindings"]
    expected = {
        "NOTIFY_DB": ("d1", "id", DATABASE),
        "NOTIFY_ASYNC_STAGING_ENABLED": ("plain_text", "text", "false"),
        **{"NOTIFY_ASYNC_" + p.upper(): ("queue", "queue_name", "notify-async-" + p + "-staging")
           for p in QUEUES},
    }
    require(len(bindings) == len(expected) and set(b["name"] for b in bindings) == set(expected),
            "staging bindings mismatch")
    for binding in bindings:
        kind, key, value = expected[binding["name"]]
        require(binding["type"] == kind and binding.get(key) == value, "staging bindings mismatch")
    require(api(W + "/schedules").get("schedules") == [], "staging cron active")
    subdomain = api(W + "/subdomain")
    require(subdomain.get("enabled") is False and subdomain.get("previews_enabled") is False,
            "staging publicly accessible")
    for p, queue in QUEUES.items():
        meta = api("/queues/" + queue)
        require(meta.get("queue_name") == "notify-async-" + p + "-staging"
                and len(meta.get("consumers", [])) == 1
                and meta["consumers"][0].get("script") == WORKER, "queue topology mismatch")
        require(api("/queues/" + queue + "/metrics").get("backlog_count") == 0, "source queue busy")
    require(query(api, "SELECT count(*) AS n FROM notify_async_jobs WHERE state IN ('pending','sending')") == [{"n": 0}],
            "active jobs")

def source_manifest(api):
    names = query(api, "SELECT name FROM sqlite_master WHERE type='table' "
                       "AND name NOT LIKE 'sqlite_%' AND name<>'_cf_KV' ORDER BY name")
    require(tuple(r["name"] for r in names) == TABLES, "staging schema mismatch")
    schema = query(api, SCHEMA_SQL)
    tables = {}
    for name in TABLES:
        count = query(api, "SELECT count(*) AS n FROM " + name)[0]["n"]
        require(type(count) is int and 0 <= count <= 2000, "row limit")
        rows = query(api, "SELECT * FROM " + name)
        require(len(rows) == count, "incomplete source read")
        tables[name] = rows
    return manifest(schema, tables)

def verify_sql(data, expected):
    require(isinstance(data, bytes) and 0 < len(data) <= MAX_BYTES, "dump size")
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.enable_load_extension(False)
    try:
        # Never allow attaching a disk database, loading extensions, virtual tables,
        # or arbitrary PRAGMAs. The dump is sourced from the isolated D1 export only.
        blocked = {sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH,
                   sqlite3.SQLITE_CREATE_VTABLE, sqlite3.SQLITE_DROP_VTABLE}
        def authorize(action, arg1, arg2, _database, _source):
            if action in blocked:
                return sqlite3.SQLITE_DENY
            if action == sqlite3.SQLITE_FUNCTION and (arg2 or "").lower() == "load_extension":
                return sqlite3.SQLITE_DENY
            if action == sqlite3.SQLITE_PRAGMA and (arg1 or "").lower() not in (
                    "foreign_keys", "defer_foreign_keys", "integrity_check", "foreign_key_check"):
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK
        db.set_authorizer(authorize)
        # Bound expensive SQL in the local restore as well as the downloaded bytes.
        deadline = time.monotonic() + 20
        db.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        db.executescript(data.decode("utf-8", errors="strict"))
        require(db.execute("PRAGMA integrity_check").fetchall()[0][0] == "ok", "SQLite integrity check failed")
        require(not db.execute("PRAGMA foreign_key_check").fetchall(), "foreign key integrity failed")
        names = tuple(r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' "
                                               "AND name NOT LIKE 'sqlite_%' ORDER BY name"))
        require(names == TABLES, "restored schema mismatch")
        restored = manifest(db.execute(SCHEMA_SQL).fetchall(),
                            {name: db.execute("SELECT * FROM " + name).fetchall() for name in TABLES})
        require(restored == expected, "source and restored fingerprints differ")
        return restored
    finally:
        db.close()

def acquire(api, download=download_signed, sleep=time.sleep):
    idle(api)
    initial = bookmark(api)
    expected = source_manifest(api)
    require(bookmark(api) == initial, "source changed during manifest")
    body = {"output_format": "polling", "dump_options": {
        "compatibility": "d1", "tables": list(TABLES)}}
    for attempt in range(8):
        result = api(DB + "/export", body)
        if result.get("status") == "complete":
            require(result.get("success") is True and result.get("at_bookmark") == initial,
                    "export snapshot not confirmed")
            meta = result.get("result", {})
            require(isinstance(meta.get("filename"), str) and meta["filename"].endswith(".sql")
                    and isinstance(meta.get("signed_url"), str), "export download unavailable")
            data = download(meta["signed_url"])
            break
        require(result.get("status") == "active" or result.get("status") == "pending",
                "export failed")
        cursor = result.get("at_bookmark")
        require(isinstance(cursor, str) and bool(cursor) and len(cursor) <= 256, "export cursor unavailable")
        body["current_bookmark"] = cursor
        sleep(1)
    else:
        raise ValueError("export polling limit")
    verified = verify_sql(data, expected)
    require(bookmark(api) == initial, "source changed during export")
    idle(api)
    return data, {"database": DATABASE, "scope": "synthetic-staging-only", "bytes": len(data),
                  "sha256": sha(data), "restoreVerified": True, **verified}

def write_private(directory, data, evidence):
    # A fresh owner-only directory; never overwrite an existing backup.
    require(directory.is_absolute() and directory.parent.resolve() == directory.parent,
            "absolute non-symlink parent required")
    parent = directory.parent.stat()
    require(parent.st_uid == os.getuid() and not parent.st_mode & 0o077, "owner-only parent required")
    directory.mkdir(mode=0o700)
    try:
        for name, content in (("notify-staging.sql", data), ("manifest.json", canonical(evidence).encode())):
            with (directory / name).open("xb") as stream:
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
    except BaseException:
        for name in ("notify-staging.sql", "manifest.json"):
            (directory / name).unlink(missing_ok=True)
        directory.rmdir()
        raise

def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--output-dir", required=True, type=Path)
    args = p.parse_args()
    data, evidence = acquire(make_api(os.environ.get("CLOUDFLARE_API_TOKEN")))
    write_private(args.output_dir, data, evidence)
    print("NOTIFY_STAGING_EXPORT_RESTORE_VERIFIED")
    print(canonical(evidence))

if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Signed URLs, raw SQL, tokens, filenames and remote exception text remain private.
        print("NOTIFY_STAGING_EXPORT_STOPPED (private details withheld)", file=sys.stderr)
        sys.exit(1)
