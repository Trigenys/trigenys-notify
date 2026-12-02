# Operator authorization — NTF-07 / NTF-12

## Reuse decision

Reuse Trigenys Auth rather than create a Notify identity store. Inspected Trigenys/trigenys-auth docs/contracts/oidc.md (1.3.0-draft), deploy/clients.production.json, and Trigenys/trigenys-studio services/api/src/auth/oidc.ts. Studio already uses jose with discovery and JWKS verification. Auth declares app-specific roles and organization membership; fine-grained authorization belongs to the resource application. Notify is not registered as an OAuth client/resource today. The draft contract explicitly forbids external consumers depending on it until ratified.

Do not reuse Studio's audience or application claims, Xeption staff sessions, producer ingestion credentials or the legacy shared NOTIFY_ADMIN_KEY for replay. No new secret, public endpoint, OAuth client registration or change to Auth/Studio made here.

## Implemented boundary

The server-side operatorReplay function depends on two trusted adapters: an RFC 9068 access-token verifier and an exact read-only broker record reader. The function requires a human identity, exact issuer/app/audience, expiry, openid/org/roles scopes, and a coarse role AND a server-owned grant matching subject, organization ID, project, channel and operation. Reviewer can inspect only; operator/admin may rearm only when granted. No role confers unrestricted tenant access. Authentication/authorization precedes broker lookup. The record must match queue, ID, reference and original source queue metadata. A missing origin (including a direct DLQ insert) is rejected. Actor ID is derived from issuer, org and subject, not request data. The existing audited replay primitive remains authoritative; no direct sending or acknowledgement.

Policy and dependency injection are server-side only. No HTTP route is exposed; no permissive runtime adapter. Tests use synthetic verified identities and simulated broker records, not real signed access tokens.

## Remaining activation gates

1. Ratify Auth OIDC contract and dedicated Notify OAuth client/resource registration (exact redirect URIs and scopes, no wildcard), vocabulary reviewer/operator/admin; adopt existing verified JOSE/JWKS implementation pattern, not a homemade signature verifier. Configure exact resource and issuer, verify access-token type, signature, algorithm, expiry, audience, issuer, rotation, user versus machine identity; fail closed. Validate real token scope claims and time/revocation semantics.
2. Implement actual read-only broker adapter with least privilege, exact source metadata and bounded inspection. No account token in browser or Notify logs. Approve operator grants and revocation process; no implicit organization-owner override. Bind current grant source to authenticated identity. 
3. Validate end-to-end with real Auth staging and a naturally routed synthetic DLQ record (the prior direct insertion has no provenance guarantee). Test cross-tenant denial, revoked grants, forged records, unavailable issuer/broker and race conditions. Actual remote replay audit SQL was tested separately, not this authorization path.
4. Keep destructive DLQ acknowledgement/retention separate. No live enablement before independent alert delivery, provider budgets and agreed canary/rollback.
