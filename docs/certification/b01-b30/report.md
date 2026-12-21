# Kajola • Lagos pilot evidence and release decision

**21 December 2026 · Web-first · Integration review · No release approval**

**Four batches passed, 22 remain partial and four are blocked.** The branch builds on Vercel. A single local PostgreSQL test took fresh accounts through a ₦10,000 service, a ₦500 tip, a simulated ₦9,500 provider transfer and a new unpaid booking. The journal balanced. Browser and adapter checks ran separately. No new account has completed the entire journey through protected Preview, hosted Supabase and Paystack. The first release dependency is access to the authorized staging database.

## Release decisions

| Decision | Verdict | Evidence and boundary |
|---|---|---|
| Continued engineering | GO | Use this branch, disposable databases and test fixtures. |
| Build and CI | GO | Local and remote checks passed on the tested application revision. Require a fresh green run on any later revision before integration. |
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
| B05 | Regression and release gates | PASS | [PR checks](../../../.github/workflows/database-migrations.yml) | Local and CI checks execute. Hosted transactional release requires separate evidence |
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
| B17 | Supply chain and CI controls | PARTIAL | [Pinned migration workflow](../../../.github/workflows/database-migrations.yml) | Review residual tooling and mobile findings before distribution |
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
- `npm run certify -- --run` runs local web audit, migration validation, types, lint, unit, SQL, build and Chromium checks. The workflow additionally checks all workspace critical findings and type-checks the 25 Deno entry points with the frozen lockfile.
- `npm run certify -- --pilot` must exit nonzero while certification remains open. A valid register confers no permission to release.

## Current state, future state and remaining gaps

| Area | Current evidence | Future state and gap |
|---|---|---|
| Customer | Local browser tests cover sign-in, Lagos discovery, service and slot selection, a hold, simulated deposit, history, cancellation, review and tip forms, and navigation back to slots. SQL tests exercise review, tip and a second reservation. | A fresh invited customer must see the provider’s actual publication and the same quote and reference after logout. Observe deposit, completion, balance, tip and a second hold through connected APIs. |
| Provider | The login handler now waits for the session cookie and starts a new document at the role-validated destination. This removes reliance on a potentially stale prefetched route. The previously failing signed-out path, including logout, passes. Database tests cover enrollment, verification, inventory, overlap and suspension. | Use a new hosted provider identity and real Edge role resolution. Verify operating hours, staff capacity, buffers and blackout dates after edits. Confirm entitlement and a provider-specific sandbox recipient. |
| Operator | The dashboard reads booking, verification, payment, dispute, refund, settlement and failed-work queues. Consequential operations require server-side permissions. A reason and idempotency key accompany supervised decisions. | Exercise each decision with separate hosted actors, confirm it reaches the correct workspace and audit record, then rehearse dispute escalation, handoff and recovery. |
| Runtime | Durable leases, attempts, deadline handling, graph receipts, outbox, inbox, recovery commands and incident recording share PostgreSQL. | Start an approved supervised worker on the exact deployed revision. Observe heartbeat, backlog, retries, one effect per recipient and no orphaned work after a restart. |
| Release | Clean builds and isolated SQL checks run in GitHub. The Preview requires Vercel sign-in. | Establish the staging identity, secrets, actual migration history, protected readiness and test-provider delivery before inviting anyone. |

### Implementation and inventory

The candidate contains 24 web pages, 58 route handlers and 25 Edge entry points. The counts describe scope. Browser and SQL evidence below cover particular operations, leaving exhaustive per-control verification open.

| Surface | Implementation | Boundary |
|---|---|---|
| Home, information, auth and logout | [Navigation rules](../../../apps/web/lib/navigation.ts), [proxy](../../../apps/web/proxy.ts), [Edge auth](../../../supabase/functions/auth/index.ts) | Invitation scope, HTTP-only session, role-safe return route, refresh and active membership. Google sign-in is outside this pilot. Hosted OTP delivery remains open. |
| Discovery, details, services, slots | [Discovery](../../../supabase/functions/discovery/index.ts), [inventory](../../../supabase/migrations/20261221010000_marketplace_enrollment_and_inventory.sql) | Filters, location, published price, duration, buffer, blackout dates, availability and eligibility. Verify empty, stale and suspended states with two real clients. |
| Customer history, booking, checkout and callback | [Booking API](../../../supabase/functions/bookings/index.ts), [Paystack adapter](../../../supabase/functions/payments/sandbox.ts), [reviews](../../../supabase/functions/reviews/index.ts) | Durable hold and quote, payment references, verification and recovery, completion, review and rebooking. The callback alone cannot mark payment successful. |
| Provider onboarding, dashboard, workspace and billing | [Provider onboarding](../../../supabase/functions/artisan_onboarding/index.ts), [services](../../../supabase/functions/services/index.ts), [commerce migration](../../../supabase/migrations/20261221020000_pilot_commerce.sql) | Verification, publication, availability, service actions and accounting. Validate staff rosters, billing and provider settlement statements before expanding the pilot. |
| Owner dashboard and payment settings | [Owner checks](../../../apps/web/tests/e2e/owner-dashboard.spec.ts) | Local access and isolation regression. No owner authorization for live payouts. |
| Operator, trust and support | [API](../../../apps/web/app/api/operator/cases/route.ts), [operations](../../../supabase/functions/marketplace-operations/index.ts) | Verification, holds, refunds, finance and incident handling. Operator review is required for ambiguous outcomes. |
| Workflow OS | [Definitions and transitions](../../../tests/kxos/workflow-os.test.ts), [commerce state](../../../tests/integration/pilot_commerce.sql) | Versioned transitions and policy checks have local evidence. Cross-workspace state must converge on the hosted transaction. |
| Runtime OS | [Runtime tests](../../../tests/kxos/runtime-os.test.ts), [execution migration](../../../supabase/migrations/20261221030000_execution_recovery.sql) | Attempts, stale leases, backoff, exhaustion and replay. SQL controls time and lease loss in tests. |
| Flow Orchestration OS | [Graph](../../../tests/unit/orchestration.test.ts), [recovery](../../../tests/unit/execution-recovery.test.ts) | Commands, correlation IDs, dependency ordering, transactional receipts, duplicate events, compensating recovery and outbox handling. Verify real delivery order. |
| Automation, notification and observability | [Worker](../../../apps/web/app/api/internal/flow-worker/route.ts), [readiness](../../../apps/web/app/api/readiness/route.ts), [matrix](automation.md) | Test inbox only. Persisted outcomes, logs and access controls are separate from external delivery. |
| Agentic OS, generator and mobile | [Agent tests](../../../tests/kxos/agent-os.test.ts), [mobile manifest](../../../apps/mobile/package.json) | Bounded advice, deterministic policy and human authorization. No agent financial execution. Native sign-in, device validation and advanced AI expansion are deferred. |
| Certification | [Release check](../../../scripts/certification/closure.mjs), [SQL harness](../../../scripts/certification/postgres.mjs), [CI](../../../.github/workflows/database-migrations.yml) | The register checks evidence links and decisions. Only the corresponding test runs establish behavior. |

## Branch, changes and database history

[Draft PR #11](https://github.com/olu3242/Kajola/pull/11) targets `main` from `integration/kajola-b01-b30`. At the application snapshot [621cf8a](https://github.com/olu3242/Kajola/commit/621cf8aa3e441041a59dddc9dcac2659c5a3d7ae) the comparison against main covered 243 paths. The [PR file list](https://github.com/olu3242/Kajola/pull/11/files) is the current manifest, including subsequent evidence and tests. Both main and the setup commit passed Git ancestry checks. No merge to main, production promotion or hosted migration was performed.

| Revision | Decision and affected files |
|---|---|
| `87251b6`, `e31b008`, `71a71a3` | Reconciled main’s execution packages and the connected marketplace history on the isolated branch. Retained prior tests, contracts and historical evidence. |
| `8bd161e`, `d7b21cb` | The failed setup branch differed from `2fa25a0` in the root manifest, lockfile and web ignores. Ported the applicable React hoist, regenerated the lock and retained ignores before recording setup ancestry with the integrated tree. |
| `d793db1`, `283050c` | Included the user-approved existing Expo companion updates and preserved the original gap assessment. |
| `8289d14`, `944afae`, `5f85b8d`, `e555478` | Commerce RPCs, invitations, inventory, Next routes, provider redirect, checkout and rebooking regression. |
| `4f0ad0f`, `e648b0c` | Execution recovery, SQL bootstrap fixes, real PostgreSQL replay, restore, claims and race harness. |
| `86a5b18`, `853e990`, `74612d6` | Dependency alignment, TypeScript, operator controls, deployment identity, frozen Deno dependencies and guarded staging workflow. |
| `8c30ad0`, `73e2d97` | Split Edge gateway authorization from application identity. Added Preview isolation, CI and the executable register. |
| `13d95ea`, `ccaedd9`, `60b28a7`, `621cf8a` | Financial replay consistency, cancellation and job recovery, keyboard navigation, signed synthetic webhooks, orphaned checkout reconciliation and configuration probes. |
| `7d4b044` | Recognize the observed Vercel sign-in challenge only when it names the approved readiness URL. No redirects followed or worker started. |

The 20-file pre-integration chain needed replay corrections in the original init, payment state machine, flexible modes, revenue and SORF convergence files. [The exact changes](https://github.com/olu3242/Kajola/commit/e648b0c) retain ordering and filenames. The local restore used that corrected baseline. Previously deployed copies may differ. Compare the actual applied SQL, grants, data and indexes and prepare any needed forward repair before authorizing staging. Never reset a hosted history to match the test.

| Forward migration | Purpose |
|---|---|
| `20261221010000_marketplace_enrollment_and_inventory.sql` | Invitation, challenges, actor enrollment, provider verification and slot inventory |
| `20261221020000_pilot_commerce.sql` | Holds, immutable quotes, collection, financial evidence, fulfillment, settlement and operator controls |
| `20261221030000_execution_recovery.sql` | Event leases, graph receipts, retries, sandbox inbox and incident recovery |
| `20261221213812_certification_invariants.sql` | [Database invariants and readiness marker](../../../supabase/migrations/20261221213812_certification_invariants.sql) |

## Verification record

| Check | Actual result | What it establishes |
|---|---|---|
| Earlier snapshot | 83 unit passes, 7 workspaces, 20 validated files, lint pass, 37/38 browser checks | [Historical comparison](../../kajola-gap-analysis.md). The provider redirect and the earlier failed Vercel build at `8bd161e` were distinct failures. |
| Installation and build | Clean `npm ci --ignore-scripts`, 11/11 uncached type tasks, 6/6 uncached build tasks, ESLint with zero warnings and all 25 Edge entry points checked | Node 24, npm workspaces, Next webpack production build, Turborepo and frozen Deno graph. |
| Unit and API contracts | 171/171 across 20 Vitest files after the worker challenge check | Includes synthetic checkout, raw-body signature, duplicate events, proof mismatch, Edge configuration, role and execution tests. The provider and network calls are simulated. |
| Browser | 45/45 Chromium scenarios, no retries, local mode | Signed-out provider, customer and provider paths, role denial and four 320 px keyboard scenarios. Operator focus test intercepts a queue response and cancels the decision. No general accessibility or real-device certification. |
| SQL | 24/24 file validations. PostgreSQL 18.3 with PostGIS locally and PostgreSQL 16.16 in CI | Replay of the corrected baseline, dump/restore with a sentinel tenant, four forward migrations and matching schema dumps. Six rollback fixtures plus claim and role checks. Local Supabase claim functions are stand-ins. |
| Concurrency | 2, 20 and 50 independent clients produced 1 winner and 1, 19 and 49 expected slot conflicts respectively | Each cohort uses a new slot, the same customer and distinct request keys. The test verifies stored holds and rejects unexpected exceptions. Latency and capacity need separate measurements. |
| Access | Authenticated owner could read its bookings. Peer, other tenant and missing actor saw none. Direct update was denied. | Local PostgreSQL grants and row policies plus actor and browser checks. Hosted identity mapping remains unproven. |
| GitHub | [Validation](https://github.com/olu3242/Kajola/actions/runs/50909294678) and [skill checks](https://github.com/olu3242/Kajola/actions/runs/50909294571) passed on `621cf8a`. The staging deployment job was skipped as designed. | The initial PR checks at `73e2d97` also passed. [Current head checks](https://github.com/olu3242/Kajola/pull/11/checks) are authoritative for any later changes. |
| Pilot gate | `npm run certify` passed structural checks. Adding `--pilot` returned exit code 1. | The register cannot close the pilot while external evidence or approval is missing. |

### Dependency findings

These are counts from npm on the assessed dependency graph. Scopes overlap. The older historical count of 54 with 8 critical and 30 high was not reproduced. A root audit with `--omit=dev` returned the same counts as the full workspace in both runs. Use the explicit web and mobile filters to attribute exposure.

| Scope | Before, low / moderate / high / critical | After, low / moderate / high / critical | Decision |
|---|---|---|---|
| Full workspace | 1 / 19 / 24 / 7 = 51 | 0 / 5 / 18 / 0 = 23 | CI blocks any critical result |
| Web production | 0 / 2 / 4 / 2 = 8 | 0 / 0 / 0 / 0 = 0 | CI blocks high or critical findings |
| Mobile production | 1 / 12 / 21 / 2 = 36 | 0 / 4 / 18 / 0 = 22 | Keep native distribution on hold |

Upgraded Next 14.2.5 to 16.5.3, web React to 19.3.1, lint configuration and Vitest. The [Next support policy](https://nextjs.org/support-policy) and [version 16 migration guide](https://nextjs.org/docs/app/guides/upgrading/version-16) informed the framework choice. The approved Expo 54 dependency changes are in the shared lock. The remaining mobile findings comprise two direct packages, Expo and Expo Router, and 20 inherited results. Turbo accounts for the additional moderate development finding. The next migration needs an SDK-compatible dependency set, device checks and Turbo workspace regression checks. No forced audit fix was used.

The lockfile flagged an install script for optional `fsevents`. CI and Preview install with package scripts disabled. Remaining deprecation warnings include ESLint 9 and legacy tooling such as glob, rimraf and inflight. Recheck these on each SDK and build-tool upgrade. The audit is a point-in-time package check.

### Protected environment

**[Application Preview](https://kajola-60undh4je-eduradiusllc.vercel.app)** · `eduradiusllc/kajola-web` · Vercel Preview · [621cf8aa3e441041a59dddc9dcac2659c5a3d7ae](https://github.com/olu3242/Kajola/commit/621cf8aa3e441041a59dddc9dcac2659c5a3d7ae) · `dpl_f9Y2uHtAGTtXEeaDG9if7WpXGHPG`.

Vercel reported READY for this Git revision, with root `apps/web`, Next.js and Node 24.x. Anonymous GETs to `/`, `/api/health` and `/api/readiness` each returned HTTP 302 to Vercel sign-in. The readiness challenge named the same requested URL. No redirects were followed. The deployment log query returned no runtime entries in the 30-minute window. These observations verify the platform deployment and its access challenge only.

The metadata query found no applicable Preview entries for the ten checked names. They cover runtime mode, approved staging reference, database URL, functions URL, anon and service-role credentials, readiness and worker tokens, and two test payment keys. Values were not requested in clear text. The proxy blocks application requests on an unverified Preview. The basic health route is separate from protected readiness. Automatic approval review rejected the connector’s authenticated fetch because it creates or reuses a temporary share link. The browser access host was unavailable. No authenticated response, hosted worker or real receipt was observed.

The Supabase project lookup through both available connections returned **“You do not have permission to perform this action.”** There was no substitution, remote schema apply, Edge deploy or hosted backup. This is the first external dependency. Use the [configuration template](../../../.env.example) for operator provisioning. Never commit credentials or place them in the report.

## One linked financial journey

The [fresh-account SQL test](../../../tests/integration/pilot_marketplace.sql) at `325d991` keeps the same invited customer, provider, tenant and booking through the transaction. The provider becomes visible only after approval. The customer selects a published 45-minute service with a 15-minute buffer. The hold removes overlaps, snapshots the price and creates no settlement. After deposit confirmation the provider proceeds through fulfillment. Balance and tip are separate receipts. An operator approves the test recipient. The test completes the simulated transfer, checks financial entries and events, records a review, then holds another slot with a new quote and no charge. Suspension removes remaining inventory.

| Stage | Amount in kobo | Amount in naira | Verified consequence |
|---|---:|---:|---|
| Service | 1,000,000 | ₦10,000 | Immutable price at hold |
| Deposit | 300,000 | ₦3,000 | Partial collection, no early payout |
| Balance | 700,000 | ₦7,000 | Service value covered |
| Tip | 50,000 | ₦500 | Entire tip credited to provider |
| Platform fee | 100,000 | ₦1,000 | Fee applies to service only |
| Provider transfer | 950,000 | ₦9,500 | ₦9,000 service entitlement plus ₦500 tip |

**Reconciliation** — ₦10,500 collected equals ₦1,000 fee plus ₦9,500 provider entitlement. Debits and credits each total ₦10,500 before the transfer and ₦20,000 after recording both sides of the ₦9,500 settlement. The second figure includes settlement entries. Customer spending remains ₦10,500. The test uses service-role database calls, synthetic OTP and provider evidence and rolls back all fixture data. Real gateway verification and external statement matching remain mandatory.

The proposed 30% deposit and 10% service fee are test policy assumptions pending approval. The separate [commerce fixture](../../../tests/integration/pilot_commerce.sql) checks rounding on 100,001 kobo, a 30,001 kobo deposit, 5,000 kobo tip, 10,000 kobo fee and 95,001 kobo entitlement. It exercises failed deposit and balance replacement, stale quote and over-refund refusal, cancellation on either side of a receipt, late collection, full and partial refunds, settlement hold, transfer failure, reversal and duplicate or contradictory evidence. Booking, payment, service fulfillment and settlement remain separate.

[Handler tests](../../../tests/unit/sandbox-webhook.test.ts) use signed local requests and simulated storage and provider responses. [Checkout recovery](../../../tests/unit/checkout-recovery.test.ts) verifies an orphaned reference before allowing another attempt. Unknown outcomes remain under review. No autonomous repeat charge, payout or refund is permitted. Test card, transfer and payment-link checkout are in scope. Cash, pay-at-service, arbitrary partial plans and additional providers lack approval. The sandbox uses one test recipient. Individual payout ownership and recipient onboarding must be proven before real settlement.

## Automation and recovery

The [20-row automation register](automation.md) is the detailed appendix to this report. It records triggers, conditions, effects, evidence level and the supervised runner. A worker tick, successful API response or generated notification alone is insufficient evidence of delivery.

| Triggers | Persisted outcome and recovery | Evidence still needed |
|---|---|---|
| 1–2 · Enrollment, verification and publication | Invited actor, verification decision, published supply and deduplicated events. Suspension removes inventory. | Hosted actor, delivery rule and inbox receipt |
| 3–5 · Confirmation, expiry and reminders | Checkpoint and recipient keys, hold deadline, guarded reminders. Reject stale reminders and route late money to recovery. | Real wall-clock expiry, reschedule and reminder run |
| 6–10 · Payment, transfer, failure, balance and cancellation | Verified receipts, ledger, held exceptions, pending refunds and supervised resolution. No blind retry after timeout. | Sandbox statements and signed delayed callbacks. Automatic balance reminder remains open |
| 11–16 · Fulfillment, tip, eligibility, failure, review and rebooking | Completion, entitlement, eligibility, supervised settlement, review and independent second quote. | Hosted review request and failed-transfer recovery. Retention outreach deferred |
| 17–20 · Alerting, escalation, retries and evidence | Dead letters create incidents. Authorized replay, attempt receipts, graph audits and inbox backoff preserve correlation. | Real process termination, restart, correlated hosted logs, incident drill and delivery rates |

The [execution fixture](../../../tests/integration/pilot_execution.sql) exercises three lease losses, stale-owner rollback, separate event claims, notification backoff, repaired delivery, exhaustion and incident resolution. The tests control lease time. They do not establish the reliability of an unattended scheduler. Keep the worker supervised, start with an identity check, authorize a single tick and inspect the event, attempt, heartbeat and inbox records before scheduling. No worker ran against a hosted project.

## Sequenced exit plan and operating decisions

| Priority and owner | Required action | Evidence needed for closure |
|---|---|---|
| P0 · Supabase project owner and database lead | Restore scoped access to the specific Kajola staging project, verify identity and compare applied history. Obtain a staging restore point and separate approval before any remote change. | Matching project, reviewed dry run, backup identifier, isolated restore with retained data, grants, indexes, no drift and approved Edge functions |
| P0 · Platform lead | Provision Preview and Edge settings through their secret stores. Pin the exact deployment, approved reference and callback URL. Use an authorized session. | Sign-in enforced, health SHA matches Vercel, readiness reports the correct schema and a recent matching worker heartbeat. Confirm test-only settings at both ends |
| P0 · Payments and finance leads | Approve the sandbox policy and ceiling, including tips. Establish a provider-accessible, signed webhook path without exposing Preview. Exercise deposits, balances, tips, transfer delays, refund failures and reversals. | Statements match each reference, journal, fee, entitlement and transfer. No unresolved exception or duplicate effect. One test recipient cannot establish ownership for a cohort |
| P0 · QA and operations | Run a fresh invitation-to-rebook journey using separate customer, provider and operator sessions. Include expired sessions, stale slots, duplicate callbacks, cancellation, worker interruption, failed delivery and recovery. | Record anonymized IDs, timestamps, revision, correlation, audit, receipts and post-refresh state. Repeat on narrow screens with keyboard and assistive technology |
| P0 · Founder and pilot operations | Approve categories, roster, invitation criteria, limits, charge and refund terms, support owner, one notification channel and incident policy. | Written decision before invitations. Separate authorization before live money movement or production |
| P1 · Mobile and developer tooling | Upgrade Expo and Router as a compatible set and migrate Turbo with device and build regression coverage. | Repeat scoped audits, native builds, sign-in and device tests before distribution |

### Operating runbook

1. **Admit supply** only after identity, category, service price, availability, cancellation policy and payout ownership are reviewed. Invite test customers explicitly. An invitation is not consent for marketing.
2. **Reconcile each operating day** by booking ID, purpose, reference and currency. Match successful receipts and refunds to the provider statement and both journal sides. Compare net entitlement with transfer status. Record any unresolved difference as a held exception.
3. **Contain incidents** immediately for tenant leakage, duplicate money movement, unexplained ledger differences, double-booking or a failed critical dependency. Stop new invitations and affected checkouts, pause the relevant automation, hold settlement, retain correlation IDs and escalate to the operations lead and the appropriate engineering or finance owner.
4. **Recover under supervision.** Use a restricted manual case log and verified references. A browser return or customer screenshot cannot authorize a status change. Replay only the intended idempotent command after reconciling its prior effects. Restore a known-good protected build if needed. For data loss, obtain approval, restore the verified backup in isolation, compare balances and history and sign off before cutover. Resume only after independent review and a passing critical journey.

### FDE decisions and pilot metrics

The branch keeps the shared execution packages and PostgreSQL as the durable source. Explicit local fixtures are isolated from Preview. A supervised sandbox worker and operator-approved finance commands limit irreversible effects while hosted dependencies remain unverified. AI is optional and cannot authorize customer, financial or administrative actions. The earlier integration PR and main remain untouched.

The proposed Lagos cohort of **10–15 providers, 50–100 invited customers, two categories and 30 days** needs founder approval. Before launch require every critical connected scenario to pass, every confirmed receipt to reconcile, and zero critical release incidents, critical production dependency findings, ledger differences, duplicate financial effects, double-bookings or unauthorized tenant reads. Outstanding evidence keeps the pilot closed.

During an approved pilot, report successful onboarding divided by valid invited provider starts, successful bookings divided by valid booking attempts, and completed on-time automation effects divided by due eligible effects. Count retries once by effect key and report exclusions and failures separately. Targets are at least 95% for onboarding and booking, 99% for automation, and 100% reconciliation with the zero-tolerance conditions maintained. No pilot observation period has occurred.
