# Notify operator CLI — isolated staging

The existing authorization/replay engine now has a concrete operator surface. No public endpoint. Uses the same pinned JOSE version as Trigenys Auth with discovery/JWKS, cryptographic signature, exact audience/client/app, scope, expiry, max age, org membership, explicit grant and no default operator roles. The broker reader verifies physical queue name and immutable Cloudflare source metadata via bounded non-destructive peek, never pull or ack. The D1 adapter uses one REST batch for the audit/rearm SQL, fixed to the isolated staging database. No arbitrary SQL from input. A previously direct-inserted test fixture without CF-sourceQueueName is denied. A misrouted fixture is also denied by the existing engine. The command can fail closed when the exact record is outside the first ten peeked records; no scanning or destructive workaround.

Use an approved operator workstation and a trusted policy file (mode 600), not client-controlled data. Existing Cloudflare operator API credentials need Queues read/peek and D1 query rights; prefer a least-privilege account token. The CLI is defense in depth, not a replacement for Cloudflare IAM: a person with a raw D1 write token already has broader privileges. No token is created or copied by this work. No provider credentials involved.

From backend:
```sh
npm ci --ignore-scripts
npm run ops:async-operator:build
# Set NOTIFY_OPERATOR_POLICY_FILE, NOTIFY_OPERATOR_ACCESS_TOKEN and CLOUDFLARE_API_TOKEN via the approved secret/session mechanism.
npm run ops:async-operator -- inspect < request.json
npm run ops:async-operator -- rearm < request.json
```

Policy file: enabled=true, issuer=https://auth.trigenys.com (or verified isolated Auth issuer), audience=https://notify.trigenys.com/ops, app=trigenys-notify, grants=[{organizationId,subject,project,channel:"telegram",actions:["inspect"]}]. Exact org/subject values must come from verified Auth membership; never infer or grant every project. Add rearm only when explicitly authorized. Request is the existing ReplayRequest structure; actor identity derived from signed token. The resource URL is a proposed OAuth audience identifier, not a public HTTP route. Dedicated public PKCE client trigenys-notify-ops and loopback redirect 127.0.0.1:43952/callback proposed in Trigenys Auth; no default roles, no client secret. Actual role assignment and Auth VPS deployment require review and a controlled login. No production config in Notify changed.

Tests: generated EdDSA signed JWTs, wrong audience/client/issuer/signature/type/scope, discovery origin, real adapter flow with migrated SQLite and mocked Cloudflare control-plane APIs. Remote D1 and real DLQ metadata have been qualified separately. This is not proof of a real user's Auth token or an end-to-end remote RBAC operation. Before enablement validate a real token from the registered client, approved exact grants, credential scope and a naturally failed synthetic DLQ record. Keep production replay disabled.

Retention qualification: PR #96 CI corrected a smoke-loader bug with compound SQL triggers; merged as d731a3bdddad8c2f2e591a51efd9780245ac93ec. Migration 0016 applied to isolated D1 in three complete statements; verified archive table and two triggers. Run 1796211928007: one old synthetic accepted row compacted, original ID preserved in archive, fresh insertion blocked, attempted uncertain row deletion rejected, uncertain row retained. Workerd smoke also validated v1/v2 denial after compaction and archived status. No production deletion or cron. Historical sync-only receipts are outside this archive; policy ratification still required.
