import type { CashuService } from "../cashu/service.ts";
import type { NostrService } from "../nostr/service.ts";
import type { DatabaseService } from "../database/service.ts";
import type { Job } from "../types/job.ts";
import type { MintConfig } from "../config/env.ts";
import { LIGHTNING_ADDRESS, OPERATOR_CREQ, PAYOUT_FEE_WIGGLE_PERCENT, MIN_DURATION } from "../config/env.ts";
import { resolveInvoice } from "./lnurl.ts";
import type { PayoutRecord } from "./types.ts";
import { PaymentRequest, PaymentRequestTransportType } from "@cashu/cashu-ts";
import { nip19 } from "nostr-tools";

// Hardcoded developer Cashu payment request (creq) — replace with real value
const DEV_CREQ = "creqAo2F0gaNhdGVub3N0cmFheQEBbnByb2ZpbGUxcXkyOHd1bW44Z2hqN3VuOWQzc2hqdG55djlraDJ1ZXdkOWhzejltaHdkZW41dGUwd2Zqa2NjdGU5Y3VyeHZlbjllZWhxY3RydjVoc3pydGh3ZGVuNXRlMGRlaGh4dG52ZGFrcXpkdGh3ZGVuNXRlMHZka2t5ZXQ1ZHBjeHhlZXN4cWN4MmR0OWRzY3gyNnJnZHY2bmp2ZW45NDV4emFuOWRjaHgyZW04d2Q2OHl0bnJkYWtqN2NtZ3Y5NnFxZ3h2NnpkdWoyYWZyZnBnMjduNDMwOGw3YWdrc2t1ZjhzdDRnNjZnYTA3M3lhNWh1M3RyY2M2cXN5ZWxhZ4GCYW5iMTdhaWgwODJiYjg1MmF1Y3NhdA";
const DEV_SPLIT = 0.042;

// Exponential backoff intervals in seconds: 1m, 5m, 15m, 30m, 1h (capped)
const BACKOFF_SCHEDULE = [60, 300, 900, 1800, 3600];

export class PayoutService {
  private cashu: CashuService;
  private nostr: NostrService;
  private db: DatabaseService;
  /** Per-mint mutex to prevent concurrent payout runs */
  private inProgress = new Set<string>();
  /** Cached dev creq info decoded once at first use */
  private devCreqCache: { pubkey: string; relays: string[]; id?: string; unit?: string } | null | undefined = undefined;

  constructor(cashu: CashuService, nostr: NostrService, db: DatabaseService) {
    this.cashu = cashu;
    this.nostr = nostr;
    this.db = db;
  }

  /**
   * Entry point: called after each job completion.
   * Runs payout checks for all payout-enabled mints.
   */
  async checkAndExecutePayout(jobQueue: Job[]): Promise<void> {
    const mints = this.cashu.getPayoutMints();
    if (mints.length === 0) {
      console.log(`[payout] No payout-enabled mints configured — skipping`);
      return;
    }
    for (const mint of mints) {
      this.runMintCycle(mint, jobQueue).catch(err => {
        console.error(`[payout] Unhandled error for mint ${mint.url}:`, err);
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Per-mint cycle
  // ---------------------------------------------------------------------------

  private async runMintCycle(mint: MintConfig, jobQueue: Job[]): Promise<void> {
    if (this.inProgress.has(mint.url)) {
      console.log(`[payout] Skipping ${mint.url} — payout already in progress`);
      return;
    }

    this.inProgress.add(mint.url);
    try {
      await this.runMintCycleInner(mint, jobQueue);
    } finally {
      this.inProgress.delete(mint.url);
    }
  }

  private async runMintCycleInner(mint: MintConfig, jobQueue: Job[]): Promise<void> {
    // Check for an incomplete payout that needs recovery
    const incomplete = this.db.getIncompletePayout();
    if (incomplete && incomplete.mint_url === mint.url) {
      if (incomplete.state === 'operator_paid') {
        if (this.shouldRetry(incomplete)) {
          console.log(`[payout] Recovering incomplete payout #${incomplete.id} for ${mint.url} — retrying dev payment`);
          await this.payDev(incomplete, mint);
        } else {
          console.log(`[payout] Skipping incomplete payout #${incomplete.id} — backoff not elapsed`);
        }
      }
      // If state is 'pending', it means operator payment failed last time — retry full cycle below
      else if (incomplete.state === 'pending') {
        if (this.shouldRetry(incomplete)) {
          console.log(`[payout] Retrying failed payout #${incomplete.id} for ${mint.url}`);
          await this.executePayoutCycle(mint, incomplete.total_amount, incomplete);
        } else {
          console.log(`[payout] Skipping failed payout #${incomplete.id} — backoff not elapsed`);
        }
      }
      return;
    }

    // Fresh cycle: check if threshold is met
    const balance = await this.cashu.getBalance(mint.url);
    const reserved = this.calculateReserved(mint, jobQueue);
    const available = balance - reserved;

    console.log(`[payout] ${mint.url}: balance=${balance}, reserved=${reserved}, available=${available}, threshold=${mint.payout_threshold}`);

    if (available < mint.payout_threshold) {
      return;
    }

    await this.executePayoutCycle(mint, available, null);
  }

  // ---------------------------------------------------------------------------
  // Payout cycle — operator then dev
  // ---------------------------------------------------------------------------

  private async executePayoutCycle(
    mint: MintConfig,
    available: number,
    existingRecord: PayoutRecord | null
  ): Promise<void> {
    const operatorMethod = this.resolveOperatorMethod(mint);
    if (!operatorMethod) {
      console.warn(`[payout] No payout method configured for ${mint.url} — set lightning_address or operator_pubkey`);
      return;
    }

    // Calculate amounts
    const wiggle = Math.ceil(available * PAYOUT_FEE_WIGGLE_PERCENT / 100);
    const payoutPool = available - wiggle;
    const devAmount = Math.floor(payoutPool * DEV_SPLIT);
    const operatorAmount = payoutPool - devAmount;

    console.log(`[payout] ${mint.url}: pool=${payoutPool}, operator=${operatorAmount}, dev=${devAmount} (method: ${operatorMethod})`);

    let record: PayoutRecord;

    if (existingRecord) {
      // Re-use existing record (retry of 'pending' state)
      record = existingRecord;
      this.db.updatePayout(record.id, {
        attempt_count: record.attempt_count + 1,
        last_attempt_at: Date.now(),
        error: null
      });
    } else {
      // Create new payout record
      const id = this.db.createPayout({
        created_at: Date.now(),
        state: 'pending',
        operator_method: operatorMethod,
        mint_url: mint.url,
        total_amount: available,
        dev_amount: devAmount,
        operator_amount: operatorAmount,
        operator_quote_id: null,
        operator_token: null,
        dev_token: null,
        operator_paid_at: null,
        dev_paid_at: null,
        error: null,
        attempt_count: 1,
        last_attempt_at: Date.now(),
        completed_at: null
      });
      // Fetch the created record
      record = {
        id, created_at: Date.now(), state: 'pending',
        operator_method: operatorMethod, mint_url: mint.url,
        total_amount: available, dev_amount: devAmount, operator_amount: operatorAmount,
        operator_quote_id: null, operator_token: null, dev_token: null,
        operator_paid_at: null, dev_paid_at: null, error: null,
        attempt_count: 1, last_attempt_at: Date.now(), completed_at: null
      };
    }

    // For lightning payouts, pre-create the dev token before melting so the
    // melt doesn't consume the dev's sats (fee reserve eats into remaining balance).
    if (operatorMethod === 'lightning' && !record.dev_token && record.dev_amount > 0) {
      const devToken = await this.cashu.createPayoutToken(record.dev_amount, record.mint_url);
      this.db.updatePayout(record.id, { dev_token: devToken });
      record = { ...record, dev_token: devToken };
      console.log(`[payout] Dev token pre-created (${record.dev_amount} sats) before lightning melt`);
    }

    // Pay operator first
    const operatorOk = await this.payOperator(record, mint);
    if (!operatorOk) return;

    // Pay dev
    await this.payDev(record, mint);
  }

  // ---------------------------------------------------------------------------
  // Operator payment
  // ---------------------------------------------------------------------------

  private async payOperator(record: PayoutRecord, mint: MintConfig): Promise<boolean> {
    try {
      if (record.operator_method === 'lightning') {
        await this.payOperatorLightning(record, mint);
      } else {
        await this.payOperatorDm(record, mint);
      }
      this.db.updatePayout(record.id, {
        state: 'operator_paid',
        operator_paid_at: Date.now()
      });
      console.log(`[payout] Operator paid (${record.operator_method}) — payout #${record.id}`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[payout] Operator payment failed for payout #${record.id}: ${msg}`);
      this.db.updatePayout(record.id, {
        state: 'failed',
        error: msg
      });
      return false;
    }
  }

  private async payOperatorLightning(record: PayoutRecord, mint: MintConfig): Promise<void> {
    if (!mint.supports_lightning) {
      throw new Error(`Mint ${mint.url} does not support Lightning melts`);
    }

    const walletBalance = await this.cashu.getBalance(mint.url);
    let amount = record.operator_amount;

    // Get quote to check actual fee_reserve
    console.log(`[payout] Resolving Lightning invoice for operator (${amount} sats)...`);
    let invoice = await resolveInvoice(LIGHTNING_ADDRESS, amount);
    let quote = await this.cashu.createMeltQuote(mint.url, invoice);

    const totalNeeded = quote.amount + quote.fee_reserve;
    if (totalNeeded > walletBalance) {
      // Reduce operator amount to fit within balance after fees
      amount = walletBalance - quote.fee_reserve;
      if (amount <= 0) {
        throw new Error(`Insufficient balance to cover melt fees (balance=${walletBalance}, fee_reserve=${quote.fee_reserve})`);
      }
      console.log(`[payout] Reducing operator payout: ${record.operator_amount} → ${amount} sats (fee_reserve=${quote.fee_reserve})`);
      invoice = await resolveInvoice(LIGHTNING_ADDRESS, amount);
      quote = await this.cashu.createMeltQuote(mint.url, invoice);
    }

    console.log(`[payout] Melt quote: amount=${quote.amount}, fee_reserve=${quote.fee_reserve}, wallet=${walletBalance}`);
    this.db.updatePayout(record.id, { operator_quote_id: quote.quote });
    await this.cashu.payMeltQuote(mint.url, quote.quote);
  }

  private async payOperatorDm(record: PayoutRecord, _mint: MintConfig): Promise<void> {
    // Get or create the encoded token (persisted for retry safety)
    let token = record.operator_token;
    if (!token) {
      token = await this.cashu.createPayoutToken(record.operator_amount, record.mint_url);
      this.db.updatePayout(record.id, { operator_token: token });
    }

    // Decode creq for pubkey, relays, and payment request ID
    const { pubkey, relays, id: requestId, unit } = this.decodeCreq(OPERATOR_CREQ);

    // Decode token to raw proofs for the NUT-18 payment message
    const { proofs, mintUrl } = this.cashu.decodeToken(token);
    const message = JSON.stringify({ id: requestId, mint: mintUrl, unit: unit ?? 'sat', proofs });

    await this.nostr.sendDirectMessage(pubkey, message, relays);
  }

  // ---------------------------------------------------------------------------
  // Dev payment
  // ---------------------------------------------------------------------------

  private async payDev(record: PayoutRecord, _mint: MintConfig): Promise<void> {
    if (record.dev_amount <= 0) {
      this.db.updatePayout(record.id, { dev_paid_at: Date.now() });
      return;
    }

    try {
      // Get or create the encoded token (persisted for retry safety)
      let devToken = record.dev_token;
      if (!devToken) {
        devToken = await this.cashu.createPayoutToken(record.dev_amount, record.mint_url);
        this.db.updatePayout(record.id, { dev_token: devToken });
      }

      const { pubkey: devPubkey, relays, id: requestId, unit } = this.getDevCreqInfo();

      this.db.updatePayout(record.id, {
        attempt_count: record.attempt_count + 1,
        last_attempt_at: Date.now()
      });

      // Decode token to raw proofs for the NUT-18 payment message
      const { proofs, mintUrl } = this.cashu.decodeToken(devToken);
      const message = JSON.stringify({ id: requestId, mint: mintUrl, unit: unit ?? 'sat', proofs });

      await this.nostr.sendDirectMessage(devPubkey, message, relays);

      this.db.updatePayout(record.id, {
        state: 'completed',
        dev_paid_at: Date.now(),
        completed_at: Date.now()
      });
      console.log(`[payout] Dev paid via NIP-17 DM — payout #${record.id} complete`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[payout] Dev payment failed for payout #${record.id}: ${msg}`);
      this.db.updatePayout(record.id, { error: msg });
      // State remains 'operator_paid' so next trigger retries dev only
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private resolveOperatorMethod(mint: MintConfig): 'lightning' | 'nip17_dm' | null {
    if (LIGHTNING_ADDRESS && mint.supports_lightning) return 'lightning';
    if (OPERATOR_CREQ) return 'nip17_dm';
    return null;
  }

  /**
   * Calculate the total balance that must be reserved for in-progress jobs.
   * Max possible change per job = paidAmount - ceil(price * MIN_DURATION)
   */
  private calculateReserved(mint: MintConfig, jobQueue: Job[]): number {
    let reserved = 0;
    for (const job of jobQueue) {
      if (job.mintUrl !== mint.url) continue;
      if (job.status !== 'running' && job.status !== 'queued') continue;
      if (!job.paidAmount) continue;
      const minCost = Math.ceil(mint.price * MIN_DURATION);
      const maxChange = Math.max(0, job.paidAmount - minCost);
      reserved += maxChange;
    }
    return reserved;
  }

  /**
   * Decide whether enough time has elapsed since the last attempt.
   */
  private shouldRetry(record: PayoutRecord): boolean {
    if (!record.last_attempt_at) return true;
    const attempt = Math.max(0, record.attempt_count - 1);
    const backoffSec = BACKOFF_SCHEDULE[Math.min(attempt, BACKOFF_SCHEDULE.length - 1)];
    const elapsed = (Date.now() - record.last_attempt_at) / 1000;
    return elapsed >= backoffSec;
  }

  private getDevCreqInfo(): { pubkey: string; relays: string[]; id?: string; unit?: string } {
    if (this.devCreqCache !== undefined) return this.devCreqCache!;
    this.devCreqCache = this.decodeCreq(DEV_CREQ);
    return this.devCreqCache;
  }

  /**
   * Decode a Cashu payment request (creqA...) and extract the NOSTR transport pubkey + relays.
   */
  private decodeCreq(creq: string): { pubkey: string; relays: string[]; id?: string; unit?: string } {
    const req = PaymentRequest.fromEncodedRequest(creq);
    const transport = req.getTransport(PaymentRequestTransportType.NOSTR);
    if (!transport) {
      throw new Error(`Cashu payment request has no NOSTR transport: ${creq.substring(0, 20)}...`);
    }
    const relays = (transport.tags ?? [])
      .filter(t => t[0] === 'relay')
      .map(t => t[1]);

    // transport.target may be hex, npub, or nprofile — normalize to hex
    let pubkey = transport.target;
    if (pubkey.startsWith('npub') || pubkey.startsWith('nprofile')) {
      const decoded = nip19.decode(pubkey);
      if (decoded.type === 'npub') {
        pubkey = decoded.data;
      } else if (decoded.type === 'nprofile') {
        pubkey = decoded.data.pubkey;
        if (!relays.length && decoded.data.relays?.length) {
          relays.push(...decoded.data.relays);
        }
      }
    }
    return { pubkey, relays, id: req.id, unit: req.unit };
  }
}
