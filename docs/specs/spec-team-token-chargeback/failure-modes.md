# Billing failure modes

| Failure or dispute | Required handling |
| --- | --- |
| A model has no known price | Keep the call visible as unpriced on the statement; do not record a zero-dollar estimate. The month still closes. |
| Pricing changes after a call | Keep the price version and estimate used at call time; do not recalculate closed periods. |
| A repository changes team membership | Use the membership snapshot recorded for each call; never reattribute historical calls. |
| A repository has no billing team | Report its spend in the visible unattributed account instead of silently assigning it. |
| An installation is purged | Delete its memberships, ledger calls, allocations, adjustments and statement lines; teams and closed-month markers stay. |
| Equal division produces fractional cents | Allocate at 1e-8 USD so shares sum to the call's cost, start the remainder at a team chosen from the call id, and round once per statement line. |
| A retry, refusal fallback, or regeneration uses tokens | Record every model call as a separate spend line so repeated work is visible and not collapsed into the surviving card. |
| A provider invoice differs from Graft's estimate | Label the amount as an estimate. Invoice import and comparison are non-goals and are not implemented. |
| A provider charges a subscription or has no token price | Keep the call visible as unpriced (or at zero when it reports no tokens); do not imply that token counts are a provider invoice. |
| A closed month needs correction | Keep the closed statement unchanged and add a traceable adjustment in a later month. |
| The ledger write fails | Log it and publish the card anyway; the calls were paid for and must not be paid for again. |
