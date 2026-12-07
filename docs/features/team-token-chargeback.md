# Team token chargeback

[Docs index](../README.md) · [Operator console](../console.md) · [Model providers](../model-providers.md)

Graft can attribute its estimated model spend to internal billing teams, month by month. This is a
chargeback report for reconciliation, not customer billing: it does not collect payments, create
invoices or import provider invoices. It is **off by default**.

## Turn it on

1. Set `GRAFT_BILLING=on` on the server and on every worker, and list the people who manage billing
   in `GRAFT_BILLING_ADMINS` (GitHub logins, comma-separated). See
   [configuration](../configuration.md#team-token-chargeback).
2. Start the updated server (or run `pnpm db:migrate`): migration `0019_team_chargeback` adds the
   billing tables. They stay empty while the feature is off.
3. Connect the console to Graft (`CONSOLE_GRAFT_URL`, `CONSOLE_GRAFT_SECRET`, and the matching
   `GRAFT_CONSOLE_SECRET` on Graft). See [console configuration](../console.md#configuration). The
   **Billing** tab appears once Graft reports the feature on.
4. A billing administrator creates the teams. Repository administrators (or billing administrators
   who also administer the repository) attach repositories to them. A repository can belong to
   several teams.

With `GRAFT_BILLING=off`, nothing is written to the ledger, the month-close job is unscheduled, and
the console's billing routes answer 404. Turning it off later keeps what was recorded.

## Who can do what

| Action | Who |
| --- | --- |
| See the teams and their repositories | Any signed-in console user |
| Attach or detach a repository | A user with **admin** permission on that repository, checked live on GitHub |
| Create, rename or archive a team | `GRAFT_BILLING_ADMINS` |
| Read statements, export them, add corrections | `GRAFT_BILLING_ADMINS` |

Statements cover every repository Graft serves; they are not scoped to the reader's repositories,
which is why they are limited to billing administrators.

## What is recorded and allocated

Every model call of an intent card is recorded, retries and fallback calls included: the
provider-qualified model that answered, the repository, the time, input, output, cache-read and
cache-write tokens, the estimated USD cost and the price entry it was computed with (`price_version`
and a copy of the rates). The calls are written when the card's generation ends, before the card is
saved. If that write fails, Graft logs a warning and the card goes on: the calls were paid for, and
a card is never failed, or generated and paid for again, because of the ledger. The daily token
budget keeps using `intent_spend` (one row per run), unchanged.

When a call is recorded, Graft takes the repository's active billing teams and splits each token
count and the cost equally between them, or gives it all to the **Unattributed** account when the
repository has no team. The split is kept to 1e-8 USD, so shares always add up to the call's cost;
the leftover unit goes to a team chosen from the call's id, so it does not always land on the same
team. Later membership changes, renames and archives never move recorded spend.

A statement groups the shares by team, repository and model, and rounds each line to cents once.
Ten calls of $0.002 show as $0.02, not $0.00.

## Prices and unpriced calls

Prices are estimates in USD per million tokens, not provider invoices. They come from the same
place as the card's cost: a provider's `prices` in the [model registry](../configuration.md#model-providers),
or the built-in Claude table for Anthropic providers.

- A call whose model has no price is **unpriced**: it stays on the statement with its tokens, is
  counted in the line's unpriced calls, and adds nothing to the cost. Adding a price later does not
  reprice it.
- A call that reports **zero tokens** costs $0. Some providers (a CLI on a subscription, for example)
  report no usage at all: their calls show at $0 because Graft cannot estimate them, not because they
  are free.

## Monthly statements and corrections

Months are UTC. The `billing.close-periods` job (`GRAFT_BILLING_CLOSE_CRON`, default `5 0 * * *`)
closes every past month with activity into a snapshot that never changes. Unpriced calls do not keep
a month open: they are listed on the closed statement with no cost, and the job logs how many there
were.

A call recorded after its month closed (a generation that ran across midnight on the 1st) becomes an
adjustment in the next open month, with its frozen split. A billing administrator can also add a
USD correction, with a reason, against a usage line of a closed month; it too lands in the next open
month. Submitting the same correction twice adds it once. Statements export as JSON or CSV.

## Offboarding

`pnpm graft pilot purge` deletes the installation's billing rows with everything else: memberships,
ledger calls and their allocations, adjustments and closed statement lines for its repositories.
Teams and the list of closed months are deployment-wide and stay. A closed month's statement then
no longer shows the purged repositories.
