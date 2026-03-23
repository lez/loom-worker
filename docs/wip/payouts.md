# Lightning Payout System

## Context

The loom-worker collects Cashu tokens as payment for compute jobs. After execution, change is returned to the customer, and earnings accumulate in the wallet. This system adds automatic payouts — splitting earnings between the operator and the developer (4.2%).

## Payout Methods

### Operator
Configured via environment variables — one of:
- **Lightning** (`LIGHTNING_ADDRESS`): Melt Cashu tokens to pay a bolt11 invoice
- **NIP-17 DM** (`OPERATOR_PUBKEY`): Send a Cashu token as an encrypted NIP-17 direct message

If both are set, lightning takes precedence. If `MINT_SUPPORTS_LIGHTNING=false`, lightning is unavailable.

### Developer (4.2%)
Always NIP-17 DM. The dev lightning address (`iwillnot@getalby.com`) is hardcoded. At startup, the service resolves the corresponding nostr pubkey via the LNURL-pay `nostrPubkey` metadata field, then caches it.

## Key Design Decisions

### Reserved Balance
Jobs in progress may require change to be returned. The maximum possible change per job is `paidAmount - ceil(PRICE * MIN_DURATION)`. This amount is excluded from payout calculations.

### Fee Handling (Lightning only)
The mint returns a `fee_reserve` in the melt quote. An additional `PAYOUT_FEE_WIGGLE_PERCENT` (default 2%) is deducted from the payout pool upfront.

### Atomic Split Safety
**Pay operator first:**
1. Create operator payment — if it fails, abort entirely, retry next cycle
2. Record state as `operator_paid` in DB
3. Create dev payment — if it fails, state stays `operator_paid`
4. Next cycle sees `operator_paid` → retries dev only
5. On dev success, state → `completed`

For NIP-17 DM payouts: the Cashu token is created first (removing proofs from wallet), stored in the DB, then the DM is sent. If DM delivery fails, the token is in the DB and the DM can be retried.

### Retry Backoff
When an `operator_paid` record exists (dev payment failed), retries use exponential backoff on each job completion trigger: 1min → 5min → 15min → 30min → 1hr (capped). In-memory mutex prevents concurrent payout cycles.

### Test Mints
Set `MINT_SUPPORTS_LIGHTNING=false` to disable lightning payouts (for test/dev mints that don't support melting). Operator must configure `OPERATOR_PUBKEY` as fallback.

## Files

### New
- `src/payout/types.ts` — PayoutState, PayoutRecord, OperatorPayoutMethod
- `src/payout/lnurl.ts` — LNURL-pay resolution: bolt11 invoices + nostr pubkey lookup
- `src/payout/service.ts` — PayoutService: state machine, balance calculation, DM/lightning dispatch

### Modified
- `src/nostr/service.ts` — add `sendDirectMessage(recipientPubkey, content)` using NIP-59 gift wrap
- `src/cashu/service.ts` — add `createMeltQuote()`, `payMeltQuote()`, `createPayoutToken()`
- `src/database/service.ts` — add payouts table + CRUD methods
- `src/config/env.ts` — add `OPERATOR_PUBKEY`, `PAYOUT_FEE_WIGGLE_PERCENT`, `MINT_SUPPORTS_LIGHTNING`; make `LIGHTNING_ADDRESS` or `OPERATOR_PUBKEY` required
- `main.ts` — instantiate PayoutService, call after each job completion

## Payout Flow

```
1. Trigger: job completion
2. If MINT_SUPPORTS_LIGHTNING=false AND no OPERATOR_PUBKEY → skip
3. Check mutex (payoutInProgress) → skip if already running
4. Check for incomplete payout (state='operator_paid') → resume at step 12 with backoff
5. Calculate: available = walletBalance - reservedForActiveJobs
6. If available < AUTO_MELT_THRESHOLD → skip
7. Calculate splits:
   - payoutPool = available - ceil(available * wigglePercent / 100)   [lightning only]
                = available                                            [DM only]
   - devAmount = floor(payoutPool * 0.042)
   - operatorAmount = payoutPool - devAmount
8. Determine operator method: lightning or nip17_dm
9. DB: insert payout record (state='pending', operator_method=...)
10. Execute operator payment:
    - Lightning: createMeltQuote → verify fees → payMeltQuote
    - DM: createPayoutToken(operatorAmount) → store token in DB → sendDirectMessage
11. DB: update state → 'operator_paid'
12. Execute dev payment:
    - createPayoutToken(devAmount) → store dev_token in DB → sendDirectMessage to dev pubkey
13. DB: update state → 'completed'
```

Error at step 10 → update state='failed', retry both next cycle
Error at step 12 → state stays 'operator_paid', retry dev-only with backoff

## Database Schema

```sql
CREATE TABLE IF NOT EXISTS payouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  operator_method TEXT NOT NULL,
  total_amount INTEGER NOT NULL,
  dev_amount INTEGER NOT NULL,
  operator_amount INTEGER NOT NULL,
  operator_quote_id TEXT,
  operator_token TEXT,
  dev_token TEXT,
  operator_paid_at INTEGER,
  dev_paid_at INTEGER,
  error TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  completed_at INTEGER
);
```

## Reserved Balance Formula

```
For each active job:
  minCost = ceil(PRICE * MIN_DURATION)
  maxChange = max(0, job.paidAmount - minCost)

totalReserved = sum of maxChange
availableBalance = walletBalance - totalReserved
```

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `LIGHTNING_ADDRESS` | `''` (existing) | Operator lightning address (lightning payouts) |
| `OPERATOR_PUBKEY` | `''` (new) | Operator nostr pubkey (DM payouts; npub or hex) |
| `AUTO_MELT_THRESHOLD` | `10000` (existing) | Min available sats before triggering payout |
| `PAYOUT_FEE_WIGGLE_PERCENT` | `2.0` (new) | % buffer for lightning fees |
| `MINT_SUPPORTS_LIGHTNING` | `true` (new) | Set `false` for test mints |

Startup fails if neither `LIGHTNING_ADDRESS` (with `MINT_SUPPORTS_LIGHTNING=true`) nor `OPERATOR_PUBKEY` is configured.
