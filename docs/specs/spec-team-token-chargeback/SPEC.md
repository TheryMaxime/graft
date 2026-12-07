---
id: SPEC-team-token-chargeback
companions:
  - cost-ledger.md
  - failure-modes.md
sources: []
---

# Internal team token chargeback

## Why

Graft can estimate model spend by repository, but internal teams cannot use that data to understand or reconcile their share of usage. Billing owners need a monthly, auditable statement that attributes estimated model costs to teams without depending on a particular organization's directory, ERP, or payment provider.

## Capabilities

- **CAP-1**
  - **intent:** Operators can define billing teams and attach repositories to them independently of GitHub teams.
  - **success:** A repository can be attached to more than one billing team, and the configured membership is available when a model call is recorded.
- **CAP-2**
  - **intent:** Graft can attribute each model call's spend to the billing teams responsible for its repository.
  - **success:** The call's cost is split equally across the repository's billing teams, and that allocation remains unchanged after membership changes; calls from repositories with no team appear in a visible `unattributed` account.
- **CAP-3**
  - **intent:** Each team can inspect its monthly estimated spend by repository, model, and token usage.
  - **success:** The statement shows USD estimates and token counts by model, including input, output, and cache usage; unpriced calls are visible and counted, with no cost.
- **CAP-4**
  - **intent:** Operators can export team statements for reconciliation.
  - **success:** The console can export the same statement data as CSV and JSON.
- **CAP-5**
  - **intent:** Operators can close a billing month and correct errors without rewriting a closed statement.
  - **success:** A closed month is immutable; corrections are represented as adjustment lines in a later month.

## Constraints

- The feature is for internal team chargeback, not customer billing, and must remain generic for open-source deployments. It is opt-in (`GRAFT_BILLING`), and a ledger failure never fails an intent card.
- Use USD and estimated costs from a versioned price grid; do not treat the estimate as the provider's authoritative invoice.
- Freeze repository membership and equal-share allocation for each call when that call is recorded. Later membership changes are not retroactive.
- Offboarding (`pilot purge`) deletes an installation's billing rows like the rest of its data.
- Close months automatically in UTC. Unpriced calls do not keep a month open; they stay visible on the closed statement.
- Only authenticated console users with administrator permission on the affected repositories can change repository-to-team memberships. Managing teams, reading statements and adding corrections is limited to `GRAFT_BILLING_ADMINS`.
- Allocate at ledger precision (1e-8 USD) so shares sum to the call's cost, and round to cents once per statement line.
- Do not silently treat missing model prices as zero.

## Non-goals

- Collecting payments, issuing invoices to external customers, or integrating with an ERP or payment provider.
- Replacing or changing how model providers bill Graft's operator.
- Importing provider invoices or reconciling actual charges; invoice comparison is deferred.

## Success signal

A month closes with a USD statement for every billing team and the unattributed account. For every model call, the allocations sum to its estimate, the membership snapshot is unchanged by later edits, CSV and JSON exports match the console totals, and unpriced calls are visible.

## Resolved Decisions

- Calls without a known per-token price remain explicitly unpriced; they are never assigned a zero-dollar cost, and they do not prevent period close. A call that reports zero tokens costs zero (Graft cannot estimate it).
- A future invoice comparison is deferred; the current statement is an estimate, not a provider invoice.
- Token and cost remainders start at a team chosen from the call id, so they are spread across teams.
- `pilot purge` deletes the installation's ledger, allocations, adjustments and statement lines; teams and closed-month markers are deployment-wide and stay.
