# Kajola current state, future state and gap analysis

> This is the pre-integration assessment. The [B01–B30 register](certification/b01-b30/report.md) tracks subsequent fixes, evidence and remaining gaps.

**21 December 2026 · Marketplace release decision · Lagos, Nigeria**

**Recommendation — keep the paid pilot on hold.** Kajola can demonstrate a booking locally. The next milestone is to prove that a new provider can publish a service, a new customer can book and pay for it, and the provider can receive the correct amount. Three breaks in that journey are already visible. A signed-out provider can get stuck at login, the web app and Supabase disagree on how to reserve a slot, and a confirmed booking is rejected when the customer tries to pay the balance.

The [September certification](certification/r2-r8/R2_R8_CERTIFICATION.md) names a controlled Lagos pilot (R9) as the next decision. This assessment uses that target. The scope and owner assignments below are recommendations. The [architecture generator](../README.md) describes a wider product vision, including multiple countries, payment providers and 18 service lifecycle stages. That catalog is separate from the capabilities demonstrated by the marketplace.

## 1. Current state

### What is available today

| Area | Evidence as of 21 December | Implication |
|---|---|---|
| Marketplace | [PR #10](https://github.com/olu3242/Kajola/pull/10) is open at `e31b008`, the branch tested here. It includes discovery, booking, payment, provider fulfilment, owner and operator views, orchestration and recovery code. | These changes have yet to land on the default branch. |
| Default branch | [PR #9](https://github.com/olu3242/Kajola/pull/9) merged on 18 October. [GitHub main](https://github.com/olu3242/Kajola/commit/87251b611d140816555b4f9df5fc7692b23a2b01) contains additional runtime, workflow, contracts and agent packages. The two PRs touch five common files, including both provider pages and the lockfile. | Neither branch's passing checks establish that the combined release works. |
| Local quality | Fresh runs passed **83/83** unit tests across eight files, **7/7** uncached workspace type checks, web lint and validation of **20/20** migration files. The web app built and served the browser tests. | Pricing, permissions, availability, workflow and recovery have meaningful regression coverage. The migration validator checks files without executing SQL. |
| Browser journeys | **37/38** Chromium tests passed without retries. Local deposit, balance, fulfilment, cancellation, owner and role checks passed. The [onboarding navigation test](../apps/web/tests/e2e/frontdoor.spec.ts#L46) failed again in **5/5** repeats. | The earlier 38/38 result is historical. [Playwright runs in local mode](../apps/web/playwright.config.ts#L29), including the suite named `connected-runtime`. |
| Deployment | [PR #10 validation](https://github.com/olu3242/Kajola/actions/runs/34001357740) passed with both deployment jobs skipped. On the October main push, [staging failed](https://github.com/olu3242/Kajola/actions/runs/39168861315/job/117797895396) because `ProjectRef` was empty. Production was skipped in that run. | A read-only lookup of the [documented Supabase project](certification/rc1/R1_SUPABASE.md) returned a permission error. The actual deployed schema, functions, workers and provider activity remain unknown. |

### Where providers get stuck

The automated test signs in through an API helper after opening the homepage. To check the actual user experience, I ran two additional local Chromium journeys with the same seeded provider, a fresh browser context each time, and the visible one-time code form.

| Starting point | What the provider did | Reached the business form |
|---|---|---:|
| Signed out on the homepage | Clicked **List your business**, then completed sign-in | **0/3**. The browser remained on the login page. |
| Signed in before opening the homepage | Opened the homepage and clicked **List your business** | **3/3** |

Investigate the return from sign-in first. The [login page](../apps/web/app/auth/login/page.tsx) uses the requested redirect and [middleware](../apps/web/middleware.ts) protects the destination. The tests establish the symptom. They do not establish its cause or the percentage of real users affected.

## 2. Future state

### Recommended first release

Run an invitation-only, mobile-friendly web pilot in Lagos with approved providers, NGN pricing, one disclosed deposit policy, Paystack, one notification channel and an operator responsible for exceptions. First run the complete journey against a staging database, deployed functions and provider sandboxes.

| Participant | What success looks like |
|---|---|
| Provider | Signs in from the listing link, publishes a priced service and working hours, receives a confirmed booking, acknowledges it, checks the customer in, starts and completes the job, and sees payout status. |
| Customer | Joins the correct marketplace, finds an available provider, holds one slot for five minutes, sees the full price, pays the deposit and balance, receives confirmation, and can review or book the same provider again. |
| Owner | Can explain the price, charges and net proceeds for each booking. The agreed policy stays fixed on existing bookings when future prices change. |
| Operator | Can trace a booking from quote to settlement, handle late payments or cancellations, issue a refund, and reconcile each outcome with independent provider records. |

**Example acceptance case.** With the current 30% deposit rule and a ₦10,000 service with no customer extras, checkout shows ₦3,000 due now and ₦7,000 at service. The customer can pay the balance after the original hold expires. Replaying either payment leaves exactly ₦10,000 collected. The provider receives the agreed net amount once after completion. A separate cancellation case proves refund and payout handling.

### After the pilot

Expand owner self-service, native mobile, tips and offline payments once each passes the same connected checks. Then use observed demand, repeat bookings, provider earnings and support workload to decide whether to invest in waitlists, loyalty, multiple branches, additional payment rails or AI assistance. Maintain the architecture generator as a separate deliverable with its own examples and validation.

## 3. Gap analysis

**P0** items block the proposed paid pilot. The owners below are suggested accountable roles. Code findings describe the reviewed branch unless a link points to GitHub main. Checks in the last column are proposed acceptance criteria.

| Priority and owner | Gap and business impact | Evidence required to close |
|---|---|---|
| **P0 · Release lead** | Two implementations cover booking coordination. The [main workflow](https://github.com/olu3242/Kajola/blob/87251b611d140816555b4f9df5fc7692b23a2b01/packages/workflow-os/src/workflow-definitions.ts#L18) defaults to 15 minutes for hold expiry. The [pilot booking function](../supabase/migrations/20260904020000_r2_transaction_safe_booking.sql#L162) fixes it at five. | Integrate both test suites on one candidate. Follow the [ownership decision](architecture/ADR_UNIFIED_EXECUTION_ARCHITECTURE.md) and demonstrate one authoritative expiry, one confirmation and one notification per recipient on replay. |
| **P0 · Platform** | Staging lacks a verified target. The [initial schema](../supabase/migrations/20260424000000_init_schema.sql#L132) references bookings before creating the table. The [drift script](../scripts/migrations/check-drift.ps1#L21) fails PowerShell parsing and [deployment](../scripts/migrations/deploy.ps1#L32) calls it after pushing changes. | Identify the authorized staging project and inspect migration history. Prove a clean database setup and an upgrade from the existing baseline separately. Demonstrate drift detection and restore on disposable data. |
| **P0 · Product and web** | The sign-in return fails locally. [Web signup](../apps/web/app/auth/signup/page.tsx#L24) omits the tenant slug. The [signup handler](../supabase/functions/auth/index.ts#L159) then supplies a null tenant despite a [required tenant](../supabase/migrations/20260424000000_init_schema.sql#L62). Seeded logins miss this case. | Define pilot enrollment and tenant assignment. Both listing paths pass repeatedly. Fresh customers and providers can join, return after sign-in and access only their permitted records. |
| **P0 · Marketplace engineering** | The [provider form](../apps/web/app/artisan/onboarding/page.tsx#L16) sends `price_kobo` while [onboarding](../supabase/functions/artisan_onboarding/index.ts#L124) reads `price_cents`. The [profile route](../apps/web/app/api/artisans/%5BartisanId%5D/route.ts#L17) sends a path ID while the [function](../supabase/functions/artisans/index.ts#L8) reads a query ID. A provider may be missing or incorrectly priced. | Publish and approve a new provider with one service and working hours. A different account discovers the correct profile, exact NGN price and genuinely bookable times without preloaded slots. |
| **P0 · Booking and data** | The [slot page](../apps/web/app/discovery/%5BartisanId%5D/services/%5BserviceId%5D/slots/page.tsx#L23) reads `slots` and posts provider and time. The [slot function](../supabase/functions/booking_slots/index.ts#L36) returns `booking_slots` and [booking creation](../supabase/functions/bookings/index.ts#L221) requires slot, artisan and service IDs. The [proxy](../apps/web/app/api/_proxy.ts) passes these through unchanged. | Use one shared contract. Run groups of 2, 20 and 50 simultaneous claims, each on a fresh slot. Verify one stored winner per group, the cause of each rejection and lock times. Test expiry, cancellation and late payment recovery. |
| **P0 · Payments** | [Deposit verification](../supabase/migrations/20260904020000_r2_transaction_safe_booking.sql#L269) confirms the booking. [Payment initiation](../supabase/functions/payments/index.ts#L58) rejects confirmed or completed bookings before checking for a balance. [Settlement](../supabase/migrations/20260905000000_r3_r8_vertical_convergence.sql#L302) requires full collection. A completed service could remain unpaid. | Pass the ₦10,000 case above using signed sandbox callbacks. Cover duplicates, out-of-order events, wrong amounts and abandoned payment. Show the same paid and outstanding totals to every role. |
| **P0 · Finance operations and backend** | [Settlements](../supabase/functions/marketplace-operations/index.ts#L39) are queued and [refunds](../supabase/functions/recovery/index.ts#L39) requested. No connected caller was found to finish provider transfers or refunds. A queued request gives no assurance that money arrived. | Execute payout, failure, retry, refund and reversal in the provider sandbox. Match reference, amount and final status to the ledger. Hold exceptions for audited resolution and prove retries cannot pay twice. |
| **P0 · Operations** | The [worker](../apps/web/app/api/internal/flow-worker/route.ts#L44) claims pending or retrying events. An interruption after marking one processing may strand it. [Reminder code](../apps/web/lib/durable-flow-runtime.ts#L52) queues messages without demonstrated timed delivery. [Readiness](../apps/web/app/api/readiness/route.ts#L90) requires an AI key even though the [runbook](runbooks/R2_R8_INCIDENT_RECOVERY.md) allows commerce to continue without AI. | Schedule the worker, interrupt it after claim and recover exactly once. Show timely delivery, retry, alerting and replay of failed messages. Verify required services work, optional AI can be off and an operator can restore service. |
| **P0 · Quality and release** | [CI](../.github/workflows/database-migrations.yml) omits connected journeys. The [race harness](../scripts/certification/r2-concurrency.mjs#L11) reuses one slot and counts HTTP success. The [SQL assertions](../tests/integration/r3_r8_vertical_convergence.sql) check schema objects. The [September dependency review](certification/r2-r8/DEPENDENCY_RISK.md) left the web framework release gate open. | Exercise row-level access with real tenant roles and test records. Require a clean install, type checks, lint, build, unit, browser, Edge Function and database checks on the integrated revision. Reassess dependencies and document closure of the prior release blockers. |

### Features to keep outside the first release

These are **P1** under the proposed scope. Hide unavailable actions before inviting users. An included feature must pass its own acceptance check.

| Feature | Current limitation | Reintroduce when |
|---|---|---|
| Owner controls | [Dashboard](../apps/web/app/api/owner/dashboard/route.ts#L15) and [payment settings](../apps/web/app/api/owner/payment-settings/route.ts#L15) return 501 in connected mode. [Quotes](../supabase/functions/bookings/index.ts#L262) use a fixed 30% deposit and zero external costs. | Connected reporting reconciles to actual fees. An approved policy change affects only future quotes. Supply a reconciled owner statement during the pilot. |
| Tips and cash | The [tip page](../apps/web/app/dashboard/bookings/%5BbookingId%5D/page.tsx#L72) reports success when the [function](../supabase/functions/gratuities/index.ts#L24) can still return pending authorization. Cash attestation needs connected proof. | Verified tips reach the right provider. Cash disagreements block settlement until resolved. |
| Native app | [Mobile login](../apps/mobile/app/login.tsx#L47) expects a token while [web login](../apps/web/app/api/auth/%5Baction%5D/route.ts#L29) returns a session cookie and user. Mobile dependency edits also differ from the lockfile. | A clean device build signs in, pays the quoted amount and resumes correctly after returning from payment. |
| AI recommendations | The [marketplace handler](../supabase/functions/marketplace-operations/index.ts#L95) records submitted text. The separate model gateway on main has yet to be demonstrated in this journey. | A real recommendation, approval controls and human fallback are demonstrated without making booking depend on AI. |

## 4. Delivery sequence and decision rules

1. **Start integration and staging in parallel.** The release lead reconciles the branches and assigns a single owner for each booking event. Platform verifies the staging target, migration history and restore procedure. Web can reproduce the sign-in issue and align API contracts immediately.
2. **Prove the first booking.** Use newly enrolled accounts in staging. Publish one service, discover it, reserve it under competition, collect the deposit and verify the booking on both sides. Retain the release revision, test results and booking reference.
3. **Verify collection and payout.** Complete the service, collect the balance and reconcile the payout. Check that [Book again](../apps/web/app/dashboard/bookings/%5BbookingId%5D/page.tsx#L86) reaches the same provider using a stable ID. It currently constructs a URL from the display name. Repeat with cancellation, late payment, a failed transfer and a worker restart. Have an operator resolve each exception using the runbook.
4. **Decide on invitations.** Review all P0 evidence for the same candidate. Record the pilot owner, provider cohort, booking limits, support hours, escalation contact and rollback decision before admitting paying users.

### What to measure

No live cohort, conversion, earnings or retention baseline was available in the reviewed evidence. Establish these measures from the first cohort and report raw counts alongside rates.

| Decision | Measure | Proposed rule |
|---|---|---|
| Can participants get started? | Invited providers publishing a priced slot, customers who see a slot and then confirm, and drop-offs at sign-in, hold and payment | Review daily by step. Investigate every blocked first booking. |
| Can the team keep accepting bookings? | Duplicate confirmed slots, duplicate charges or payouts, cross-tenant data exposure and unexplained reconciliation differences | Target zero. Pause affected transactions on any occurrence and reconcile before resuming. |
| Is service reliable? | Completed appointments among those due, failed notifications, unresolved paid bookings, age of the oldest exception and time to resolution | Name a responder for every exception. Rehearse the escalation path before launch. |
| Should the pilot expand? | Provider net proceeds, platform revenue after actual external costs, support time per completion and customers booking again within 30 days | Review the first mature cohort before expanding. Agree commercial targets in advance and report outcomes against them. |

**Evidence boundary.** Local tests used the existing installation on `feat/kajola-connected-runtime-frontdoor` with the pre-existing mobile manifest edit. Testing did not cover a combined release, hosted SQL, external payments, SMS delivery or live recovery. September dependency findings are historical. This review made no deployment, database, payment or application changes.
