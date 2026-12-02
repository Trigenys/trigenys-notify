import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {migrationStatements} from '../scripts/migration-statements.mjs';
test('compound trigger migration keeps full trigger bodies',()=>{
 const raw=readFileSync(new URL('../migrations/0016_async_dedup_archive.sql',import.meta.url),'utf8');
 const statements=migrationStatements(raw);
 assert.equal(statements.length,3);
 assert.match(statements[1],/RAISE\(ABORT,'PROTECTED_ASYNC_JOB'\) END;\s+INSERT/);
 assert.match(statements[1],/END;$/);
 assert.match(statements[2],/SELECT RAISE\(IGNORE\);\s+END;$/);
 assert.throws(()=>migrationStatements(raw.replaceAll('-- statement-breakpoint','')),/COMPOUND_MIGRATION_REQUIRES_BREAKPOINTS/);
 assert.deepEqual(migrationStatements('-- legacy\nCREATE TABLE a(x);\nCREATE TABLE b(x);'),['CREATE TABLE a(x)','CREATE TABLE b(x)']);
});
