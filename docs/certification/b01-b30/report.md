# Kajola • Lagos pilot evidence and release decision

**21 December 2026 · Web-first · Integration review · No release approval**

The integrated branch builds on Vercel. Local evidence now covers a newly enrolled provider, a published service, a customer hold, separate payment and fulfillment states, ledger postings, operator intervention and rebooking. These are separate test runs. No new account has completed the entire journey through protected Preview, hosted Supabase and Paystack. The first release dependency is access to the authorized staging database.

## Release decisions

| Decision | Verdict | Evidence and boundary |
|---|---|---|
| Continued engineering | GO | Use this branch, disposable databases and test fixtures. |
| Build and CI | GO WITH CONDITIONS | The web build, local checks and first Preview succeeded. Require all PR jobs to pass on the final revision before integration. |
| Protected staging | BLOCKED | Protected compute is available. Database identity, migration history, Edge runtime and a healthy worker are unconfirmed. |
| Supervised demonstrations | GO WITH CONDITIONS | Use the isolated local web adapter with synthetic identities. Label all receipts and balances as simulated. |
| Unpaid transactional UAT | BLOCKED | Needs a protected, connected three-role sandbox with test receipts, isolated notification addresses and recovery evidence. |
| Paid Lagos pilot | NO-GO | No external reconciliation, approved transaction policy, signed operational readiness or separate authorization for money movement. |
| Production | NO-GO | No release authorization, hosted recovery rehearsal, verified provider settlement or operational history. |

## B01–B30 closure register

PASS covers the specified scope. PARTIAL means a working subset has evidence. BLOCKED names a required external dependency. FAIL records an unsuccessful gate. DEFERRED indicates work explicitly outside this pilot. Each evidence link opens the implementation, fixture or earlier assessment used in the review.

| Batch | Scope | Status | Supporting evidence | Remaining exit criterion or boundary |
|---|---|---|---|---|
| B01 | Architecture and baseline | PASS | [Prior gap assessment](../../kajola-gap-analysis.md) and branch history below | Recheck drift on any change of base |
| B02 | Build, lint and types | PASS | [Next configuration and scripts](../../../apps/web/package.json) and build results below | Re-run on each revision |
| B03 | Dependency remediation | PARTIAL | [Resolved dependency graph](../../../package-lock.json) | Mobile high findings remain. Require a device-tested SDK upgrade |
| B04 | Protected Vercel deployment | PARTIAL | [Build config](../../../apps/web/vercel.json) and deployment record below | Read health and readiness in an authenticated session |
| B05 | Regression and release gates | PARTIAL | [PR checks](../../../.github/workflows/database-migrations.yml) | Require green checks on the exact merge candidate and attach the connected run |
| B06 | Session, roles and tenant isolation | PARTIAL | [Session checks](../../../tests/unit/marketplace-session.test.ts) and [database roles](../../../tests/integration/fixtures/tenant.sql) | Verify hosted refresh, expiry, revocation and claims |
| B07 | Provider workspace | PARTIAL | [Onboarding and publication](../../../tests/integration/pilot_marketplace.sql) | Validate approval, staff coverage and availability with hosted identities |
| B08 | Discovery | PARTIAL | [Marketplace contracts](../../../tests/unit/marketplace-contract.test.ts) | Verify actual live queries, filters and stale states after suspension |
| B09 | Availability and pricing | PARTIAL | [Slot and pricing checks](../../../tests/integration/pilot_marketplace.sql) | Certify per-staff capacity, buffers, blackouts and expiry across clients |
| B10 | Booking lifecycle | PARTIAL | [Booking state transitions](../../../tests/integration/pilot_commerce.sql) | Observe persisted changes in all three connected workspaces |
| B11 | Payment arrangements | PARTIAL | [Sandbox checkout](../../../supabase/functions/payments/sandbox.ts) | Approve deposit, balance, tip and limit policy. Verify actual receipts |
| B12 | Ledger and entitlement | PARTIAL | [Financial assertions](../../../tests/integration/pilot_commerce.sql) | Match external refunds and statements to ledger and provider balances |
| B13 | Shared execution engines | PARTIAL | [Execution fixtures](../../../tests/integration/pilot_execution.sql) | Prove scheduled worker progress and cross-engine receipts on Preview |
| B14 | Automation and AI controls | PARTIAL | [Agent policy](../../../tests/kxos/agent-os.test.ts) and [20 triggers](automation.md) | Prove approved inbox delivery and manually supervised incident recovery |
| B15 | Initial vertical journey | PARTIAL | [Customer browser path](../../../apps/web/tests/e2e/customer-journey.spec.ts) | Reproduce with connected accounts and durable receipts |
| B16 | Marketplace and main integration | PASS | [Combined workspace](../../../package.json) and merge history below | Isolated branch only. Merge requires review |
| B17 | Supply chain and CI controls | PARTIAL | [Pinned migration workflow](../../../.github/workflows/database-migrations.yml) | Require a passing remote run and review residual dependencies |
| B18 | Hosted Supabase recovery | BLOCKED | [Project history](../rc1/R1_SUPABASE.md) and current denial below | Project owner grants scoped access and confirms the staging reference |
| B19 | Migration and restore | PARTIAL | [Disposable PostgreSQL harness](../../../scripts/certification/postgres.mjs) | Compare hosted history and restore a real authorized staging backup in isolation |
| B20 | Provider login and onboarding | PARTIAL | [Redirect regression](../../../apps/web/tests/e2e/provider-signin.spec.ts) | Repeat invitation, OTP, approval and reauthentication through Edge |
| B21 | Connected marketplace APIs | BLOCKED | [Gateway and actor headers](../../../apps/web/lib/edge-headers.ts) | Deploy and verify on the approved Supabase project |
| B22 | Concurrency and quote integrity | PARTIAL | [Independent cohorts](../../../tests/integration/fixtures/slots.sql) and [claim](../../../tests/integration/fixtures/claim.sql) | Repeat through the hosted booking endpoint under separate sessions |
| B23 | Fulfillment and retention | PARTIAL | [Provider browser path](../../../apps/web/tests/e2e/provider-journey.spec.ts) | Verify reschedule, expiry, no-show, review and rebook on a shared booking |
| B24 | Paystack certification | BLOCKED | [Webhook entry point](../../../supabase/functions/payments_webhook/index.ts) | Approve sandbox configuration and callback ingress, replay real signed test events |
| B25 | Financial reconciliation | PARTIAL | [Finance operations](../../../supabase/functions/marketplace-operations/finance.ts) | Verify external receipts, delayed transfers, reversals and zero net discrepancy |
| B26 | Execution recovery | PARTIAL | [Replay and interruption tests](../../../tests/unit/execution-recovery.test.ts) | Terminate and restart an actual worker and reconcile its attempts |
| B27 | Notifications and automation | PARTIAL | [Trigger matrix and runner](automation.md) | Exercise all active rules, failure and retry through an approved sandbox channel |
| B28 | Operator controls | PARTIAL | [Command center](../../../apps/web/app/admin/dashboard/Operations.tsx) and [access checks](../../../apps/web/tests/e2e/operator-oversight.spec.ts) | Verify connected decisions, dispute handling and audit export with separate actors |
| B29 | Reliability and observability | PARTIAL | [Readiness](../../../apps/web/app/api/readiness/route.ts) and [recovery](../../../tests/integration/pilot_execution.sql) | Match hosted alerts, logs, correlation IDs, receipts and restored state |
| B30 | Lagos end-to-end certification | BLOCKED | [Prior acceptance criteria](../../kajola-gap-analysis.md) | Complete one supervised three-role lifecycle, enforce thresholds and obtain founder approval |

## Verification commands

Run `npm ci --ignore-scripts`, install Playwright Chromium, and make PostgreSQL with PostGIS, pgbench, PowerShell and Deno available. Set `PG_BIN` to the database binaries if needed. The harness provisions its own temporary loopback cluster. No hosted URL is accepted.

- `npm run certify` checks all 30 rows, file links and seven decisions. `npm run --silent certify -- --json` emits machine-readable results.
- `npm run certify -- --run` runs local web audit, migration validation, types, lint, unit, SQL, build and Chromium checks. The workflow additionally checks all workspace critical findings and type-checks the 24 Deno entry points with the frozen lockfile.
- `npm run certify -- --pilot` must exit nonzero while certification remains open. A valid register confers no permission to release.

Detailed evidence follows in the integration review. See the [automation matrix](automation.md) for each trigger, guard, persisted outcome, audit path, failure response and evidence boundary.
