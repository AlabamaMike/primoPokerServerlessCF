# Phase 8E | Reward points, cosmetics and tournament tickets

This release uses play money. Points are personal, cannot be transferred or cashed out and do not expire. The service never takes a payment, stores a card or renews a membership. Redemptions and new ticket registrations start paused pending commercial terms review. Existing challenges, wallets and ordinary tournament registrations continue to work.

## Player integration

Use the player origin with a bearer token. Successful responses put the result under `data`. Times are UTC milliseconds. Clear private inventory and in-flight requests when accounts change.

1. Read `GET /api/economy` on sign-in and after a change. Render `points` separately from play chips. Use `enabled` to control the store and the ticket selector. Always honor `checkout: false`.
2. Compare the cosmetic IDs in your challenge inventory with `rewards[].rewardId` and `earned`. Call `POST /api/economy/earn` with `{"rewardId":"regular"}` after unlocking that reward. Each distinct eligible challenge cosmetic earns 50 points once, even after a season resets. The server checks the unlock. Earning works while redemption is paused.
3. Render `offers` from the server. Redeem via `POST /api/economy/redeem` with `{"sku":"velvet","expectedPoints":50,"idempotencyKey":"<new UUID>"}`. Confirm the displayed price with the player before submitting. Save the receipt's `orderId`.
4. Render `items[]` using the order's `id`, `sku`, `cost`, `created`, `expires` (null for permanent items), `held` and `refundableUntil`. An account may hold 24 items. Only tickets can be held in multiples.
5. For an available item before its 24-hour deadline, send `POST /api/economy/refund` with `{"orderId":"<item UUID>","idempotencyKey":"<new UUID>"}`. A refund removes the item and returns its original points. Held, used or expired items cannot be refunded. Refunds work while the store is paused.

| Initial SKU | Points | What the player receives |
| --- | ---: | --- |
| velvet | 50 | Permanent frame |
| ocean-glass | 75 | Permanent frame |
| night-owl | 50 | Permanent title |
| premium-30 | 150 | Sunrise frame and After Hours title for 30 days |
| entry-100 | 100 | One public tournament entry worth 100 play chips, valid for 30 days |

Use `styles` for available store IDs and `premiumStyle` for the membership designs. A null `premiumUntil` means there is no active membership. Combine these choices with earned challenge cosmetics. Use `PUT /api/profiles/me/cosmetics` with both slots, for example `{"frame":"velvet","title":"premium-host"}`. Send null to clear a slot. The public profile shows only the selected, valid designs. Expiry or refund hides the design even if the client is offline. Premium changes only these cosmetic options. It has no input to shuffling, action validation, table selection, payouts or rankings.

## Tournament entry

Send `POST /api/tournaments/{id}/register` with `{"ticketId":"<item UUID>"}` to explicitly use a ticket. Omit the body or send `{}` for ordinary chip entry. A failed ticket request never falls back to chips. Never automatically retry without the ticket. Refresh the tournament and your inventory after an ambiguous result. The ticket is personal and must match a public 100-chip tournament. Club and community events are excluded. Waitlists use ordinary funding.

A ticket covers one standard buy-in. The wallet records the entry funding and buy-in together. The player's available balance stays unchanged and pending chips increase by 100. All entry limits, stacks, blinds, actions and prize rules still apply. On withdrawal or cancellation before play, the wallet reverses the funding and releases the same ticket with its original expiry. An expired ticket is removed upon release. An accepted entry remains funded through the tournament even if the ticket reaches its expiry. Settlement consumes it once and credits the ordinary prize.

## Receipts and errors

Keep a single UUID and the same payload across retries, including after a lost response. Earning uses the reward ID as its key. A replay returns the original receipt with its historical balance. Refresh the account to show the current balance. `history` lists the newest 40 entries with `id`, `time`, `kind`, signed point `amount`, resulting `balance` and optional `sku` and `orderId`. Holds, releases, use and expiry move no points.

Read `error.code` and `error.message`. Invalid requests return 400. On 401 refresh authentication. On 429 wait for `Retry-After`. Default economy limits are 60 account reads and 10 changes per minute per player. Launch restrictions may also suspend changes.

Malformed economy requests return 400 `INVALID_ECONOMY_INPUT`. A malformed tournament ticket ID returns 400 `INVALID_ENTRY`. For eligible entries the server checks the store policy before looking up the ticket. A pause leaves existing holds and settlement intact.

| Conflict (409) | Client action |
| --- | --- |
| STORE_PAUSED | Disable redemption and ticket entry |
| OFFER_CHANGED | Refresh and ask for price confirmation |
| ECONOMY_KEY_USED | Reconcile the original operation before starting a new one |
| ALREADY_OWNED, INVENTORY_FULL, INSUFFICIENT_POINTS | Refresh inventory and point balance |
| REWARD_LOCKED | The catalog ID exists. Show the challenge needed to unlock it. |
| REWARD_INVALID | Refresh the catalog and remove the unknown ID from the claim. |
| REFUND_UNAVAILABLE | Check item state and deadline |
| TICKET_INELIGIBLE | Choose a public 100-chip event. |
| TICKET_UNAVAILABLE | Refresh inventory. Missing, expired, already held and other players’ tickets share one response. Never substitute a chip buy-in. |

## Administrator operations

Use the separate staff console's **Economy** tab with an administrator account. No staff credentials belong in a player application. `GET /api/admin/economy` returns aggregate data. Changes use `POST` to the same path, the staff session and the usual CSRF protection. Every change requires a fresh UUID and a reason of 5–300 characters. Reuse the same body for retries. Staff reads, requested changes and outcomes are audited.

* Record the reviewed terms reference only after the operator has reviewed eligibility, reward values, expiration, refund rules, disclosures and applicable platform requirements. Submit `{"action":"policy","enabled":true,"revision":0,"review":"<review reference>","reason":"<reason>","idempotencyKey":"<UUID>"}` using the current policy revision and a 5–160 character reference. A stale revision returns 409. This records an attestation and enables point redemption only. It cannot enable cash checkout.
* Pause with the current revision, `enabled: false` and `review: null`. This stops new orders and new ticket holds while honoring existing ones.
* Issue 1–5,000 whole promotional points to an existing player with `{"action":"grant","player":"<player UUID>","points":50,"reason":"<reason>","idempotencyKey":"<UUID>"}`. After a timeout retry that exact request. Inspect pending audit entries before issuing any replacement grant.

### Reconciliation and recovery

The report includes lifetime `flow`, product totals, current `inventory`, `sequence`, `updated`, `lastSweep`, `reconciled` and 30 UTC days (today first). Revenue in USD cents remains zero because checkout is disabled. Never count grants, play chips or redeemed points as revenue.

* Outstanding points equal grants plus earnings and refunds minus spending.
* Inventory equals issues minus returns, expirations and uses. Holds equal holds created minus releases and uses. Ticket chip funding counts settled tickets.
* Totals reflect posted events. A scheduled scan processes 32 accounts per pass. Reads and writes check expiry on access and profiles always enforce the deadline. Aggregate expiry counts can lag until the next scan of each account.

If reconciliation fails, pause redemption, stop discretionary grants and compare receipts with the wallet journal and staff audit. Preserve all `economy:` keys in the global wallet. No D1 schema change is required. Before rolling back to a build without ticket support, drain or cancel outstanding ticket registrations and confirm zero holds. Preserve unspent balances and honor the refund window. Run expiry simulations only on the disposable staging wallet.
