# Worker and automation evidence

This register covers B13, B14, B26, B27 and the recovery portion of B29. **Local execution passed for the tested paths. Protected Preview and provider delivery remain uncertified.** A delivered sandbox notification means that a message became visible in a test account's in-app inbox. It provides no evidence of SMS, WhatsApp or email delivery.

## Execution boundaries

The booking graph in [booking-flow.ts](../../../apps/web/lib/booking-flow.ts) owns confirmation, reminders and review requests. PostgreSQL owns the five-minute hold deadline, booking transitions, collection and settlement. The graph can evaluate settlement eligibility but cannot authorize a transfer. The Workflow OS catalog supplies the hold and reminder policies. Runtime OS authorizes notification commands. The catalog's in-memory runner is reserved for local checks. No second booking runner is scheduled.

[The worker](../../../apps/web/app/api/internal/flow-worker/route.ts) releases expired holds, claims booking events, processes leased steps and due timers, dispatches due sandbox inbox rows and invokes [process-events](../../../supabase/functions/process-events/index.ts). The two event consumers have independent leases. A graph and its new steps, receipts and audit records commit together. Outbox messages retain the same idempotency key across retries. Delivery, timestamp and downstream receipt commit together. Unknown AI actions are denied. The agent runner checks tool access and holds high-risk requests for human review. AI is optional by default.

The [execution migration](../../../supabase/migrations/20261221030000_execution_recovery.sql) records exhausted work in `workflow_dead_letters` and opens `incident_evidence`. A same-tenant active super admin can post a dead letter ID and reason to `automation/recover`. PostgreSQL records the command in `operator_commands`. The incident closes when the retried effect succeeds. Permanent failures require a repair. No automated retry invokes a live payment or notification provider.

## Trigger register

Each row identifies the actor or prerequisite, persisted outcome and recovery boundary. The evidence column distinguishes independently tested stages from work still requiring an end-to-end run. None of these rows constitutes hosted certification.

| # | Trigger and guard | Outcome, evidence and recovery | Evidence level |
|---|---|---|---|
| 1 | Invited provider registers and an authorized administrator reviews verification | Enrollment and verification events record the decision. Optional profile tips use an active tenant rule. Suspended supply remains hidden. | [Marketplace SQL fixture](../../../tests/integration/pilot_marketplace.sql). Full rule delivery pending |
| 2 | Provider publishes a service | Onboarding emits `service.published`. The optional rule resolves an artisan to its tenant user and queues hours and verification guidance. | Edge source and policy checks. Delivery pending |
| 3 | Verified payment or explicit booking confirmation reaches the graph | One confirmation checkpoint, distinct customer and provider effect keys. An early event waits for the graph. Duplicate rule sends are skipped. | Graph unit test, separate SQL delivery test |
| 4 | Active hold passes its database deadline | `release_expired_slot_holds` releases only the linked reservation. Expiry event can queue a status reminder. Late payments follow recovery. | SQL path and time policy. Scheduled expiry run pending |
| 5 | Confirmed appointment has a future reminder window | Queue 24-hour and two-hour reminders when still useful. Dispatcher checks the current appointment time and state before exposing a message. | Timing unit test and SQL inbox fixture. Reschedule journey pending |
| 6 | Verified successful collection | Payment event projects identifiers and status only. A recovering booking remains unconfirmed. Tip events cannot confirm appointments. | Graph replay test and [commercial SQL fixture](../../../tests/integration/pilot_commerce.sql). Signed callbacks pending |
| 7 | Provider transfer reaches a terminal status | Settlement events and ledger records support reconciliation. Exceptions remain under operator control. | Financial SQL paths. External provider statement pending |
| 8 | Payment provider reports failure | `payment.failed` enters the event bus. The customer may retry under the booking policy. Expiry still runs. | Trigger implemented. No autonomous charge retry |
| 9 | Customer pays outstanding balance | Only verified collection updates payment evidence. Eligibility remains blocked when collection is incomplete. | Financial SQL paths. Automated balance reminder deferred |
| 10 | Booking cancelled or refund requested | The graph stops normal fulfillment. Cancellation notice is an optional rule. Refund events belong to the financial path. | Trigger and guard implementation. Provider refund completion pending |
| 11 | Provider completes authorized fulfillment | `booking.completed` waits for confirmation effects. Completion creates a checkpoint and activates review and eligibility tasks. | Interrupted graph unit test |
| 12 | Tip is verified | Commerce accounts for the verified tip in entitlement. Booking automation ignores tip confirmation. | Financial SQL path. Provider tip callback pending |
| 13 | Completion reaches settlement preparation | A leased task asks the existing finance RPC to evaluate policy blockers. It cannot pay out. | Graph and commerce tested separately |
| 14 | Settlement attempt fails | `settlement.failed` is available for review and supervised retry. Automatic transfer retries remain disabled. | SQL trigger. Sandbox provider exercise pending |
| 15 | Completion and review-request step | A single keyed inbox message is eligible only on completed bookings. A generic rule cannot duplicate it. | Graph and inbox tests separately |
| 16 | Customer returns after service | Local follow-up records and manual rebooking exist. Automated retention outreach is deferred. | No connected outreach claim |
| 17 | Worker heartbeat ages, backlog rises or an attempt exhausts | Protected readiness reports worker and queue health. Exhaustion opens an incident for operator review. | SQL incident test. No external pager |
| 18 | A dead letter is opened | Incident evidence links the dead letter and correlation ID. Recovery requires operator identity and reason. | SQL denial, replay and incident resolution |
| 19 | Worker dies, events arrive early or integrations fail | Time-bound claims, version checks, controlled backoff and stable effect keys protect retries. Exhaustion requires supervised recovery. | SQL lease expiry and rollback, unit restart and duplicate replay. Real process kill pending |
| 20 | Graph advances or an administrator toggles a tenant rule | Atomic transition audits and receipts, immutable recovery commands and rule-change events support investigation. Logs contain counts and correlation IDs. | SQL and unit tests. Deployed logs pending |

## Local checks

Run these from the repository root with the installed dependencies and a disposable PostgreSQL toolchain. The database harness creates a fresh loopback cluster and rolls back each fixture. Its local identity functions do not certify hosted Supabase Auth.

```sh
node scripts/certification/postgres.mjs pilot_execution.sql
node node_modules/vitest/vitest.mjs run tests/unit/orchestration.test.ts tests/unit/durable-runtime.test.ts tests/kxos/agent-os.test.ts tests/unit/r3-r8-convergence.test.ts tests/unit/execution-recovery.test.ts tests/unit/worker-schedule.test.ts
```

The [SQL fixture](../../../tests/integration/pilot_execution.sql) exercises stale leases, contention, backoff, retry exhaustion, operator denial, idempotent recovery, incident resolution, version conflicts, transactional receipt persistence, independent event leases, timed inbox delivery, wrong-tenant refusal and an unknown agent action. [Graph tests](../../../tests/unit/execution-recovery.test.ts) simulate interrupted execution and duplicate events. [Runner tests](../../../tests/unit/worker-schedule.test.ts) inject synthetic HTTP responses, including failed approval and identity checks. The register does not infer a 99% success rate from those tests.

## Sandbox runner

Use a supervised operator machine. The scheduler defaults to `http://127.0.0.1:3000` and requires a loopback Supabase endpoint for local runs. Use a sandbox server with a migrated database. Supply secrets through the environment and never paste them into commands or commit their values.

| Scope | Settings |
|---|---|
| Next server | `KAJOLA_RUNTIME_MODE=sandbox`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_FUNCTIONS_URL` at the same origin under `/functions/v1`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `FLOW_WORKER_TOKEN` and `READINESS_PROBE_TOKEN`. Set `KAJOLA_APPROVED_STAGE_REF` only for a separately verified Preview database. Keep live keys out of the environment. `KAJOLA_REQUIRE_AI=true` makes AI configuration mandatory. |
| Edge Functions | `KAJOLA_RUNTIME_MODE=sandbox`, matching `FLOW_WORKER_TOKEN`, and the project's managed Supabase configuration. Enable the required tenant templates deliberately. |
| Runner | Matching `FLOW_WORKER_TOKEN` and `READINESS_PROBE_TOKEN`. For an explicitly approved staging deployment, set `KAJOLA_WORKER_ORIGIN` and `KAJOLA_APPROVED_PREVIEW_ORIGIN` to the same immutable Kajola Preview origin. Pin `KAJOLA_APPROVED_VERCEL_PROJECT_ID`, the 40-character `KAJOLA_APPROVED_PREVIEW_SHA` and `KAJOLA_APPROVED_STAGE_REF`. The project-scoped Vercel automation credential belongs only in `VERCEL_AUTOMATION_BYPASS_SECRET` on this machine. |

Run the identity check first. It sends no worker command. The runner requires a protected Preview challenge before attaching credentials, then matches the app's reported project, origin, revision and database. A mismatch, unknown origin, missing approval, redirected authenticated request or failing schema probe stops the run. A cold worker may lack a heartbeat. This check establishes target identity and database availability only.

```sh
node scripts/certification/worker.mjs --check
node scripts/certification/worker.mjs --once
node scripts/certification/worker.mjs --watch
```

Use `--once` for a supervised test tick. Use `--watch` for one tick per minute and stop with Ctrl+C. The loop skips missed intervals and exits on errors. Review the error and readiness before restarting. Verify a matching worker SHA and heartbeat, one inbox record per intended recipient, and no unexpected dead letters. No scheduler was started and no Preview command was sent during this review.
