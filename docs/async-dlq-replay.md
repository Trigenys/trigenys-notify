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
