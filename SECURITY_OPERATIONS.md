# Audinoo — Security Operations Runbook

This document describes the safe rollout order for security changes. It contains names of configuration variables only; never place secret values in this repository, issues, pull requests, or chat messages.

## Current safeguards to preserve

- Keep Firebase Admin credentials, SunoAPI credentials, FedaPay secret API keys, and webhook secrets in Cloudflare Worker Secrets.
- Keep `.dev.vars`, `.env*` local files, service-account JSON files, private keys, and Wrangler local state out of Git.
- Continue verifying every FedaPay transaction server-to-server before granting credits or unlocking purchases. The webhook body alone must never grant a purchase.
- Keep Firestore rules restrictive. Do not use broad public read/write rules as a debugging shortcut.
- Do not expose provider credentials in browser code or API responses.

## Required secret inventory

| Secret / variable | Purpose | Storage |
|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Firebase Admin REST authentication | Worker Secret |
| `SUNOAPI_KEY` | SunoAPI server authentication | Worker Secret |
| `FEDAPAY_SECRET_KEY` | FedaPay server API authentication | Worker Secret |
| `FEDAPAY_WEBHOOK_SECRET` | FedaPay endpoint signature verification | Worker Secret; copy from the exact webhook endpoint in the FedaPay dashboard |

Use separate webhook secrets for sandbox and live endpoints. Never reuse or publish them.

## Safe rollout plan

1. Run the repository build and Cloudflare dry-run from a non-production branch.
2. Configure and verify the FedaPay webhook signing secret in Cloudflare without sharing its value.
3. Confirm the exact signature format against the official FedaPay SDK or a signed sandbox event before enabling strict signature rejection.
4. Test approved, canceled, declined, duplicate, malformed, and unsigned events in sandbox. Confirm no duplicate credit or voice-pack unlock occurs.
5. Add provider callback authentication only after confirming the provider's supported mechanism and testing callback delivery/retries.
6. Deploy to a staging Worker first. Verify music generation, video generation, payment confirmation, voice packs, downloads, and refunds.
7. Promote to production only after all critical flows pass and a rollback commit is ready.

## Callback security notes

### FedaPay

FedaPay documents the `X-FEDAPAY-SIGNATURE` header and a per-endpoint webhook secret. Audinoo currently performs an additional server-side transaction lookup and validates amount/currency before crediting. Preserve that defense in depth. Do not implement a guessed signature algorithm: validate against FedaPay's official SDK or a real sandbox signature first.

### SunoAPI

SunoAPI callback documentation recommends HTTPS, validating callback structure/source, idempotent processing, and supports polling as an alternative. The currently configured callback endpoints should not trust arbitrary callback payloads as proof of provider completion. Before changing them, confirm the exact status-query endpoint and response contract for every callback task type.

## Incident response

If a credential may have entered Git history:

1. Revoke/rotate it at the issuing provider immediately.
2. Update the Cloudflare Worker Secret and deploy only after verifying the new credential.
3. Review provider access logs and usage.
4. Consider Git history rewriting only after coordinating with every collaborator; rewriting history does not revoke a credential.
5. Never paste the leaked value into an issue or remediation commit.

## Production safety

Never run `wrangler deploy` from this hardening branch. The validation workflow uses build and dry-run checks only. Production changes must be reviewed, tested in staging, and explicitly promoted.
