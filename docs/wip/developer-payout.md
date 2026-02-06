# Developer Payout System

## Overview

This feature implements an automatic payout system that splits operator earnings with developers. When the operator's balance reaches a configurable threshold, the system automatically pays out to the operator and sends a developer split (4.2% of the payout amount) to a hardcoded Cashu payment request.

## Motivation

To sustainably support the development of Loom Worker, a small percentage of operator earnings should be automatically shared with developers. This creates a transparent, automated funding mechanism that doesn't require manual intervention.

## Scope

### Core Functionality

1. **Threshold-Based Payouts** - Trigger payouts when operator balance exceeds threshold
2. **Developer Split** - Calculate and send 4.2% of payout to developers
3. **Reserved Balance** - Exclude pending job payments from available balance
4. **Dual Transport** - Support HTTP and Nostr DM delivery with failover
5. **Atomic Operations** - Only send developer split if operator payout succeeds

## Technical Design

### Balance Calculation

The available balance for payout must exclude funds reserved for pending jobs:

```typescript
interface BalanceCalculation {
  totalBalance: number;        // Total wallet balance
  reservedForJobs: number;     // Sum of all pending job prepayments
  availableBalance: number;    // totalBalance - reservedForJobs
  payoutThreshold: number;     // Configured threshold (default 1000 sats)
  canPayout: boolean;          // availableBalance >= payoutThreshold
}
```

### Payout Flow

```
1. Check if availableBalance >= threshold
2. If yes, calculate payout amounts:
   - operatorAmount = availableBalance
   - devAmount = Math.floor(operatorAmount * 0.042) // 4.2% rounded down
3. Execute operator payout
4. If operator payout succeeds:
   - Execute developer payout (HTTP first, DM fallback)
5. Log all payout results
```

### Payout Service

Create a new service [`src/payout/service.ts`](src/payout/service.ts):

```typescript
import { CashuWallet } from '@cashu/cashu-ts';
import { processPaymentRequest, preparePaymentRequestTransaction, handleHttpPaymentRequest, handleInbandPaymentRequest } from 'coco';

interface PayoutConfig {
  threshold: number;              // Minimum balance for payout (default: 1000 sats)
  devSplitPercent: number;        // Developer split percentage (hardcoded: 4.2%)
  devPaymentRequest: string;      // Cashu payment request for dev split
  operatorPayoutAddress: string;  // Operator's payout destination
}

interface PayoutResult {
  success: boolean;
  operatorAmount: number;
  devAmount: number;
  operatorPaid: boolean;
  devPaid: boolean;
  error?: string;
}

class PayoutService {
  private wallet: CashuWallet;
  private config: PayoutConfig;
  private nostrService: NostrService; // For DM fallback
  private payoutInProgress: boolean = false; // Concurrency protection
  
  constructor(wallet: CashuWallet, config: PayoutConfig, nostrService: NostrService) {
    this.wallet = wallet;
    this.config = config;
    this.nostrService = nostrService;
  }
  
  /**
   * Calculate available balance excluding reserved job funds
   */
  async getAvailableBalance(): Promise<BalanceCalculation> {
    const totalBalance = await this.wallet.getBalance();
    const reservedForJobs = await this.getReservedBalance();
    const availableBalance = totalBalance - reservedForJobs;
    
    return {
      totalBalance,
      reservedForJobs,
      availableBalance,
      payoutThreshold: this.config.threshold,
      canPayout: availableBalance >= this.config.threshold
    };
  }
  
  /**
   * Get sum of all pending job prepayments
   */
  private async getReservedBalance(): Promise<number> {
    // Query database for all jobs in 'queued' or 'running' status
    const pendingJobs = await db.getPendingJobs();
    return pendingJobs.reduce((sum, job) => sum + job.prepaidAmount, 0);
  }
  
  /**
   * Execute payout if threshold is met
   * Protected against concurrent execution
   */
  async executePayout(): Promise<PayoutResult | null> {
    // Prevent concurrent payout execution
    if (this.payoutInProgress) {
      console.log('[PAYOUT] Payout already in progress, skipping');
      return null;
    }
    
    this.payoutInProgress = true;
    
    try {
      const balance = await this.getAvailableBalance();
      
      if (!balance.canPayout) {
        return null; // Below threshold
      }
    
    const operatorAmount = balance.availableBalance;
    const devAmount = Math.floor(operatorAmount * this.config.devSplitPercent);
    
    console.log(`[PAYOUT] Initiating payout: operator=${operatorAmount} sats, dev=${devAmount} sats`);
    
    // Step 1: Pay operator
    const operatorPaid = await this.payOperator(operatorAmount);
    
    if (!operatorPaid) {
      console.error('[PAYOUT] Operator payout failed, skipping dev split');
      return {
        success: false,
        operatorAmount,
        devAmount,
        operatorPaid: false,
        devPaid: false,
        error: 'Operator payout failed'
      };
    }
    
    // Step 2: Pay developer (only if operator succeeded)
    const devPaid = await this.payDeveloper(devAmount);
    
      return {
        success: operatorPaid && devPaid,
        operatorAmount,
        devAmount,
        operatorPaid,
        devPaid,
        error: devPaid ? undefined : 'Developer payout failed'
      };
    } finally {
      // Always release lock
      this.payoutInProgress = false;
    }
  }
  
  /**
   * Pay operator via Cashu payment request with retry
   */
  private async payOperator(amount: number): Promise<boolean> {
    try {
      console.log(`[PAYOUT] Paying operator ${amount} sats`);
      
      // Parse operator's payment request (REQUIRED)
      const prepared = await processPaymentRequest(this.config.operatorPayoutAddress);
      
      // Select appropriate mint
      const mintUrl = prepared.matchingMints[0];
      if (!mintUrl) {
        console.error('[PAYOUT] No suitable mint for operator payment');
        return false;
      }
      
      // Prepare transaction
      const transaction = await preparePaymentRequestTransaction(
        mintUrl,
        prepared,
        amount
      );
      
      // Try HTTP with retry (exponential back-off)
      if (prepared.transport.type === 'http') {
        const httpSuccess = await this.tryHttpPaymentWithRetry(transaction);
        if (httpSuccess) {
          console.log(`[PAYOUT] Operator payment sent via HTTP: ${amount} sats`);
          return true;
        }
        console.warn('[PAYOUT] Operator HTTP payment failed after retries, trying DM fallback');
      }
      
      // Fallback to Nostr DM
      const dmSuccess = await this.tryDmPayment(transaction, amount, 'operator');
      if (dmSuccess) {
        console.log(`[PAYOUT] Operator payment sent via DM: ${amount} sats`);
        return true;
      }
      
      console.error('[PAYOUT] Both HTTP and DM payment methods failed for operator');
      return false;
      
    } catch (error) {
      console.error('[PAYOUT] Operator payout error:', error);
      return false;
    }
  }
  
  /**
   * Pay developer via Cashu payment request with HTTP/DM failover
   */
  private async payDeveloper(amount: number): Promise<boolean> {
    try {
      // Parse payment request
      const prepared = await processPaymentRequest(this.config.devPaymentRequest);
      
      // Select appropriate mint
      const mintUrl = prepared.matchingMints[0];
      if (!mintUrl) {
        console.error('[PAYOUT] No suitable mint for dev payment');
        return false;
      }
      
      // Prepare transaction
      const transaction = await preparePaymentRequestTransaction(
        mintUrl,
        prepared,
        amount
      );
      
      // Try HTTP transport first with retry
      if (prepared.transport.type === 'http') {
        const httpSuccess = await this.tryHttpPaymentWithRetry(transaction);
        if (httpSuccess) {
          console.log(`[PAYOUT] Dev payment sent via HTTP: ${amount} sats`);
          return true;
        }
        console.warn('[PAYOUT] HTTP payment failed after retries, trying DM fallback');
      }
      
      // Fallback to Nostr DM
      const dmSuccess = await this.tryDmPayment(transaction, amount, 'developer');
      if (dmSuccess) {
        console.log(`[PAYOUT] Dev payment sent via DM: ${amount} sats`);
        return true;
      }
      
      console.error('[PAYOUT] Both HTTP and DM payment methods failed');
      return false;
      
    } catch (error) {
      console.error('[PAYOUT] Dev payment error:', error);
      return false;
    }
  }
  
  /**
   * Try HTTP transport with exponential back-off retry
   */
  private async tryHttpPaymentWithRetry(transaction: any): Promise<boolean> {
    const maxRetries = 5;
    const delays = [1000, 2000, 4000, 8000, 16000]; // 1s, 2s, 4s, 8s, 16s
    
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await handleHttpPaymentRequest(transaction);
        if (response.ok) {
          return true;
        }
        
        if (attempt < maxRetries) {
          const delay = delays[attempt];
          console.warn(`[PAYOUT] HTTP payment retry ${attempt + 1}/${maxRetries} after ${delay}ms`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      } catch (error) {
        if (attempt < maxRetries) {
          const delay = delays[attempt];
          console.warn(`[PAYOUT] HTTP payment error, retry ${attempt + 1}/${maxRetries}:`, error);
          await new Promise(resolve => setTimeout(resolve, delay));
        } else {
          console.error('[PAYOUT] HTTP payment failed after all retries:', error);
        }
      }
    }
    
    return false;
  }
  
  /**
   * Try Nostr DM transport for payment
   */
  private async tryDmPayment(transaction: any, amount: number, recipient: 'operator' | 'developer'): Promise<boolean> {
    try {
      let token: string | undefined;
      
      await handleInbandPaymentRequest(transaction, async (cashuToken) => {
        token = cashuToken;
      });
      
      if (!token) {
        return false;
      }
      
      // Extract recipient pubkey from payment request
      const recipientPubkey = this.extractPubkeyFromPaymentRequest(
        recipient === 'operator' ? this.config.operatorPayoutAddress : this.config.devPaymentRequest
      );
      
      await this.nostrService.sendDM(
        recipientPubkey,
        `${recipient === 'operator' ? 'Operator' : 'Developer'} payout: ${amount} sats\n\n${token}`
      );
      
      return true;
    } catch (error) {
      console.warn(`[PAYOUT] DM payment failed for ${recipient}:`, error);
      return false;
    }
  }
  
  /**
   * Extract pubkey from Cashu payment request
   */
  private extractPubkeyFromPaymentRequest(paymentRequest: string): string {
    // TODO: Parse payment request and extract pubkey
    // Payment requests may contain pubkey in metadata
    return 'npub1...'; // Placeholder
  }
}
```

### Integration Points

#### Job Processing

Update job completion flow to trigger payout check:

```typescript
// After job completes and change is returned
async function onJobComplete(jobId: string) {
  // ... existing job completion logic ...
  
  // Check if payout threshold is met
  const payoutResult = await payoutService.executePayout();
  
  if (payoutResult) {
    console.log('[PAYOUT] Automatic payout executed:', payoutResult);
  }
}
```

#### Periodic Check

Add a periodic payout check (e.g., every hour) in case jobs are infrequent:

```typescript
// In main worker loop
setInterval(async () => {
  const balance = await payoutService.getAvailableBalance();
  
  if (balance.canPayout) {
    console.log('[PAYOUT] Threshold met, executing payout');
    await payoutService.executePayout();
  }
}, 60 * 60 * 1000); // Check every hour
```

## Configuration

Environment variables:

```bash
# Payout threshold (default: 1000 sats)
PAYOUT_THRESHOLD=1000

# Operator payout destination (REQUIRED: Cashu payment request)
# The operator MUST provide a Cashu payment request for receiving payouts
# The payment request may or may not specify allowed mints
OPERATOR_PAYOUT_REQUEST=creqA...

# Developer payment request (hardcoded in code)
# DEV_PAYMENT_REQUEST=creqA...
```

**Important**: The operator must provide a valid Cashu payment request. The payment request can optionally specify allowed mints, but if no mints are specified, the worker will use any available mint from its wallet.

## Developer Split Details

- **Percentage**: 4.2% (hardcoded)
- **Rounding**: Rounded down using `Math.floor()`
- **Minimum**: No minimum, even 1 sat will be sent if calculated
- **Payment Request**: Hardcoded Cashu payment request (to be provided)
- **Transport**: HTTP first, Nostr DM fallback

## Reserved Balance Logic

The system must track pending jobs to avoid paying out funds that are owed as change:

```typescript
// Example: Job lifecycle and reserved balance

// When job is accepted:
await db.createJob({
  id: jobId,
  status: 'queued',
  prepaidAmount: 1000, // This is reserved
});

// Reserved balance = sum of all prepaidAmount where status IN ('queued', 'running')

// When job completes:
await db.updateJob(jobId, {
  status: 'completed',
  actualCost: 600,
  changeAmount: 400
});

// Now this job's prepaidAmount is no longer reserved
```

## Error Handling

### Operator Payout Failure

If operator payout fails:
1. Log error with full details
2. Do NOT attempt developer payout
3. Retry on next payout check
4. Alert operator via logs

### Developer Payout Failure

If developer payout fails (after operator succeeds):
1. Log error with full details
2. Store failed payout for manual retry
3. Continue normal operation
4. Operator keeps full amount (dev split is lost)

### Insufficient Balance

If balance drops below threshold during payout:
1. Abort payout
2. Log warning
3. Wait for next check

## Concurrency Protection

**Critical**: The payout system includes protection against concurrent execution to prevent race conditions when multiple jobs complete simultaneously.

### Implementation

- Uses a `payoutInProgress` boolean flag
- Set to `true` at the start of `executePayout()`
- Released in a `finally` block to ensure cleanup even on errors
- Subsequent payout attempts are skipped while one is in progress

### Behavior

```typescript
// Job 1 completes and triggers payout
await payoutService.executePayout(); // Acquires lock, executes

// Job 2 completes simultaneously
await payoutService.executePayout(); // Sees lock, returns null immediately

// Job 3 completes after Job 1 finishes
await payoutService.executePayout(); // Lock released, can execute
```

This ensures:
- Only one payout executes at a time
- No double-spending of available balance
- Clean state management across concurrent job completions

## Monitoring

Add logging for:

- Payout threshold checks
- Available vs reserved balance
- Successful payouts (operator and dev amounts)
- Failed payouts with reasons
- Transport method used (HTTP vs DM)
- Concurrent payout attempts (skipped due to lock)

Example log output:

```
[PAYOUT] Balance check: total=5000, reserved=500, available=4500, threshold=1000
[PAYOUT] Initiating payout: operator=4500 sats, dev=189 sats
[PAYOUT] Operator payout successful: 4500 sats
[PAYOUT] HTTP payment retry 1/5 after 1000ms
[PAYOUT] Dev payment sent via HTTP: 189 sats
[PAYOUT] Payout complete: operator=4500, dev=189, total=4689
[PAYOUT] Payout already in progress, skipping
```

## Testing Strategy

### Unit Tests

- Test balance calculation with various reserved amounts
- Test dev split calculation (4.2% rounding)
- Test threshold logic
- Test transport failover (HTTP → DM)

### Integration Tests

- Test full payout flow with mock wallet
- Test reserved balance exclusion
- Test operator payout failure (dev split not sent)
- Test dev payout failure (operator still paid)

### Manual Testing

- Test with real Cashu payment request
- Verify HTTP transport works
- Verify DM fallback works
- Verify reserved balance is respected

## Implementation Steps

1. Create [`src/payout/service.ts`](src/payout/service.ts) with `PayoutService` class
2. Add balance calculation logic with reserved funds
3. Implement operator payout method
4. Implement developer payout with HTTP/DM failover
5. Integrate with job completion flow
6. Add periodic payout check
7. Add comprehensive logging
8. Update database schema if needed for payout tracking
9. Add configuration via environment variables
10. Write tests for all payout scenarios

## Security Considerations

- **Payment Request Validation**: Verify payment request is well-formed
- **Amount Limits**: Consider max payout amount to prevent accidental large transfers
- **Mint Verification**: Only use trusted mints for dev payouts
- **DM Privacy**: Encrypt DM content when sending tokens
- **Audit Trail**: Log all payout attempts for accountability

## Future Enhancements

- Configurable dev split percentage
- Multiple developer payment requests (split among team)
- Payout scheduling (daily, weekly, etc.)
- Manual payout trigger via CLI
- Payout history dashboard
- Automatic retry queue for failed dev payouts
- Support for multiple payout destinations