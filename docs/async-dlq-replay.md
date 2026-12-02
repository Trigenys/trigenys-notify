# NTF-07 — Audited DLQ replay primitive

The broker carries references, not notification bodies. An operator must not create a new job from a DLQ record: the existing D1 job remains authoritative. A transport failure is not proof that the provider did not receive a message.

## Implemented

- Metadata-only inspection and scheduling functions in src/core/async-dlq-replay.ts.
- Require a trusted authorizer which verifies the real DLQ record and authenticates and authorizes the actor for the exact project/channel. No public route or built-in permissive authorizer.
- Require exact source DLQ and matching lane, validated reference and fixed reason code.
- Only existing due, non-expired pending jobs with attempts below the ceiling, retained ciphertext and no publisher lease can be rearmed. Never reset attempts or resurrect terminal/sending jobs.
- A transactional D1 batch writes the audit and rearms publication via the existing normal outbox publisher. Unique request IDs and unique DLQ message IDs prevent duplicate manual scheduling. A successful result means scheduled for republishing, not delivered. No direct sends.
- Keep the original DLQ item until separately verified and resolved by an authorized operator. No automatic ack, purge or replay. Existing intentional misrouting record is ineligible.
- Migration 0013 adds the audit ledger. Audit includes actor ID, job and broker reference, time and enumerated reason; no content, recipient or credentials.

## Remaining integration gates

Connect a real privileged operator surface with authenticated RBAC and actual broker-record verification; the library callback is a required dependency, not an authentication implementation. Validate D1 batch semantics and recovery on isolated remote staging; test rearm with a genuine eligible pending record. Define audit retention and DLQ acknowledgement policy; maintain a read-only inspection path and separate explicitly authorized resolution. Do not replay expired OTPs, unsafe ambiguous sends, or the existing terminal/misrouted synthetic fixture. Migration 0013 is not applied remotely by this PR. No production route or activation.

## Remote qualification — 2026-12-02

PR #91 passed CI and merged as `68bac0f8dba63cbd6ebe3a75fef806328d13b110`. Migration 0013 applied and schema verified on isolated D1 only. Worker public/preview URLs disabled and isolated bindings verified.

A synthetic due-pending job was seeded directly into D1 with attempts=1 and an encrypted fixture, and its matching reference was deliberately inserted directly into the real transactional DLQ. Non-destructive peek verified its exact reference and source message ID `aedfbccdc3f3f9f4e0ded88a1c1f7dd2`. This is a controlled fixture, not a naturally failed customer job. The original misrouted DLQ fixture was not touched.

The exact three SQL statements in scheduleReplay were extracted and executed through the authenticated Cloudflare D1 batch API. The initial extraction script was corrected after a syntax error (no successful mutation from that erroneous call). Request `38d5ec7b60b4419ebb1aa41573ab1038` produced changes [1,1,1], one scheduled audit, pending state, attempts=1 and publication time rearmed from 1796208978702 to 1796208710972. Repeated identical request and a conflicting new request ID for the same broker record each produced [0,0,0]. The audit remained unique.

For consumption, the operator test harness acquired a fenced lease on that exact audited fixture and published two references through the actual transactional queue. This manually reproduces the publisher boundary; it does not exercise the complete TypeScript replay function remotely or prove a user-facing operator auth surface. The synthetic consumer reached accepted with attempts=2 (one new attempt), encrypted payload cleared, principal queue backlog=0. The staging activation flag was then reset to false and verified. Both deliberate DLQ fixtures remain retained for evidence; no ack/purge, live provider call, or production migration.

The Cloudflare operator session was used as the privileged boundary for this isolated test; the audit actor label is a synthetic test label, not a verified application RBAC identity. An authenticated operator integration, explicit DLQ resolution, and application-level remote transaction qualification remain open.
