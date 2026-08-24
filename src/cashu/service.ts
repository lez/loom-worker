import { Manager, initializeCoco, ConsoleLogger, getEncodedToken } from "coco-cashu-core";
import { SqliteRepositories } from "coco-cashu-sqlite3";
import { getTokenMetadata, handleTokens, type MeltQuoteResponse } from "@cashu/cashu-ts";
import { DenoSqliteAdapter } from "./sqlite-adapter.ts";
import * as bip39 from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { getPublicKey, nip19 } from "nostr-tools";
import { MINTS, NOSTR_PRIVATE_KEY, type MintConfig } from "../config/env.ts";
import { databaseService } from "../database/service.ts";

// handleTokens (used in decodeToken) expects the token string without any URI
// prefix, unlike getDecodedToken/getTokenMetadata which strip it internally.
// Prefixes mirror cashu-ts's own stripping (longest first).
function stripTokenUriPrefix(token: string): string {
  for (const prefix of ['web+cashu://', 'cashu://', 'cashu:', 'cashu']) {
    if (token.startsWith(prefix)) return token.slice(prefix.length);
  }
  return token;
}

function hexToBytes(hex: string): Uint8Array {
  hex = hex.replace(/\s/g, '');
  if (hex.length % 2 !== 0) throw new Error('Hex string must have an even number of characters');
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

export class CashuService {
  private manager!: Manager;
  private cocoDb: any = null;
  private mints: MintConfig[];

  constructor(mints: MintConfig[] = MINTS) {
    this.mints = mints;
  }

  async initialize(): Promise<void> {
    const mnemonic = await this.getOrCreateMnemonic();
    const seedGetter = async () => bip39.mnemonicToSeedSync(mnemonic);

    this.cocoDb = new DenoSqliteAdapter('./data/coco-wallet.db');

    const repo = new SqliteRepositories({ database: this.cocoDb });
    await repo.init();

    this.manager = await initializeCoco({
      repo,
      seedGetter,
      logger: new ConsoleLogger("coco", { level: "info" as any }),
      watchers: {
        mintQuoteWatcher: { disabled: true },
        proofStateWatcher: { disabled: true },
      },
      processors: {
        mintQuoteProcessor: { disabled: true },
      },
    });

    // Register all configured mints
    for (const mint of this.mints) {
      try {
        await this.manager.mint.addMint(mint.url, { trusted: true });
        console.log(`   ✅ Mint added: ${mint.url}`);
      } catch {
        console.log(`   ℹ️  Mint already registered: ${mint.url}`);
      }
    }

    await this.addWorkerKeyToKeyring();

    console.log(`✅ Cashu service initialized (${this.mints.length} mint${this.mints.length !== 1 ? 's' : ''})`);
  }

  private async addWorkerKeyToKeyring(): Promise<void> {
    try {
      let secretKey: Uint8Array;
      if (NOSTR_PRIVATE_KEY.startsWith('nsec')) {
        const decoded = nip19.decode(NOSTR_PRIVATE_KEY);
        if (decoded.type !== 'nsec') throw new Error('Invalid nsec format');
        secretKey = decoded.data;
      } else {
        secretKey = hexToBytes(NOSTR_PRIVATE_KEY);
      }

      const nostrPubkey = getPublicKey(secretKey);
      const cashuPubkey = '02' + nostrPubkey;
      const keypair = await this.manager.keyring.addKeyPair(secretKey);

      if (keypair.publicKeyHex !== cashuPubkey && keypair.publicKeyHex !== nostrPubkey) {
        console.warn(`   ⚠️  Coco derived different pubkey format — P2PK may not work correctly`);
      }
    } catch (error) {
      console.error('   ⚠️  Failed to add worker key to keyring:', error);
      throw error;
    }
  }

  private async getOrCreateMnemonic(): Promise<string> {
    const existing = databaseService.getConfig('mnemonic');
    if (existing) return existing;
    const newMnemonic = bip39.generateMnemonic(wordlist);
    databaseService.setConfig('mnemonic', newMnemonic);
    console.log('   🔑 Generated new wallet mnemonic');
    return newMnemonic;
  }

  /**
   * Validate and redeem a payment token.
   * Returns the amount received (sats) and the mint URL the token was issued by.
   */
  async redeemToken(
    token: string,
    maxRetries = 3,
    timeoutSeconds = 30
  ): Promise<{ amount: number; mintUrl: string }> {
    // Extract mint URL from the token before attempting redemption.
    // getTokenMetadata decodes without keyset-ID mapping, so tokens with
    // v2 (short) keyset IDs don't require the mint's keysets here — coco's
    // receive() fetches keysets and re-decodes properly on its own.
    let mintUrl: string;
    try {
      mintUrl = getTokenMetadata(token).mint ?? '';
      if (!mintUrl) throw new Error('Token has no mint URL');
    } catch (err) {
      throw new Error(`Cannot decode token: ${err}`);
    }

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`💰 Redeeming token from ${mintUrl} (attempt ${attempt}/${maxRetries})...`);

        const balanceBefore = await this.getBalance(mintUrl);

        const receivePromise = this.manager.wallet.receive(token);
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Token redemption timed out')), timeoutSeconds * 1000)
        );

        await Promise.race([receivePromise, timeoutPromise]);

        const balanceAfter = await this.getBalance(mintUrl);
        const amount = balanceAfter - balanceBefore;

        console.log(`   ✅ Token received: ${amount} sats from ${mintUrl}`);
        console.log(`   💼 Mint balance: ${balanceAfter} sats`);

        return { amount, mintUrl };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const errorMsg = lastError.message.toLowerCase();

        const isMintError =
          errorMsg.includes('already spent') ||
          errorMsg.includes('invalid token') ||
          errorMsg.includes('token not found') ||
          errorMsg.includes('insufficient balance') ||
          errorMsg.includes('quote not found');

        if (isMintError) {
          throw new Error(`Token rejected by mint: ${lastError.message}`);
        }

        const isRetryable =
          errorMsg.includes('network') ||
          errorMsg.includes('broken pipe') ||
          errorMsg.includes('connection') ||
          errorMsg.includes('timeout') ||
          errorMsg.includes('timed out') ||
          errorMsg.includes('econnrefused');

        if (isRetryable && attempt < maxRetries) {
          const delay = attempt * 1000;
          console.log(`   ⏳ Retrying in ${delay}ms...`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }

        throw new Error(`Payment token redemption failed: ${lastError.message}`);
      }
    }

    throw new Error(`Payment token redemption failed after ${maxRetries} attempts: ${lastError?.message}`);
  }

  /**
   * Create a change token from the given mint's balance.
   */
  async createChangeToken(amount: number, mintUrl: string): Promise<string> {
    console.log(`💸 Creating change token for ${amount} sats from ${mintUrl}...`);
    const tokenData = await this.manager.wallet.send(mintUrl, amount);
    const token = getEncodedToken(tokenData);
    const balance = await this.getBalance(mintUrl);
    console.log(`   ✅ Change token created — new balance: ${balance} sats`);
    return token;
  }

  /**
   * Create a payout token (same as change token, but semantically for payouts).
   */
  async createPayoutToken(amount: number, mintUrl: string): Promise<string> {
    return this.createChangeToken(amount, mintUrl);
  }

  /**
   * Create payout proofs — returns raw proofs + mint URL for NUT-18 payment messages.
   */
  async createPayoutProofs(amount: number, mintUrl: string): Promise<{ proofs: any[]; mintUrl: string }> {
    console.log(`💸 Creating payout proofs for ${amount} sats from ${mintUrl}...`);
    const tokenData = await this.manager.wallet.send(mintUrl, amount);
    // tokenData is a Token: { mint, proofs, unit?, memo? }
    const proofs = (tokenData as any).proofs ?? (tokenData as any).token?.[0]?.proofs ?? [];
    const balance = await this.getBalance(mintUrl);
    console.log(`   ✅ Payout proofs created (${proofs.length} proofs) — new balance: ${balance} sats`);
    return { proofs, mintUrl };
  }

  /**
   * Decode an encoded Cashu token to extract proofs and mint URL.
   */
  decodeToken(token: string): { proofs: any[]; mintUrl: string } {
    // handleTokens decodes without keyset-ID mapping (getDecodedToken would
    // throw on v2/short keyset IDs when called without the mint's keysets),
    // but requires the URI prefix to be stripped first
    const decoded = handleTokens(stripTokenUriPrefix(token));
    const mint = decoded.mint ?? (decoded as any).token?.[0]?.mint ?? '';
    const proofs = (decoded as any).proofs ?? (decoded as any).token?.[0]?.proofs ?? [];
    return { proofs, mintUrl: mint };
  }

  /**
   * Get balance for a specific mint.
   */
  async getBalance(mintUrl: string): Promise<number> {
    const balances = await this.manager.wallet.getBalances();
    return (balances as Record<string, number>)[mintUrl] ?? 0;
  }

  /**
   * Get balance for all configured mints.
   */
  async getAllBalances(): Promise<Map<string, number>> {
    const balances = await this.manager.wallet.getBalances() as Record<string, number>;
    const result = new Map<string, number>();
    for (const mint of this.mints) {
      result.set(mint.url, balances[mint.url] ?? 0);
    }
    return result;
  }

  /**
   * Create a melt quote for a Lightning invoice against a specific mint.
   */
  async createMeltQuote(mintUrl: string, invoice: string): Promise<MeltQuoteResponse> {
    return await this.manager.quotes.createMeltQuote(mintUrl, invoice) as MeltQuoteResponse;
  }

  /**
   * Pay a melt quote (executes the Lightning payment).
   */
  async payMeltQuote(mintUrl: string, quoteId: string): Promise<void> {
    await this.manager.quotes.payMeltQuote(mintUrl, quoteId);
  }

  /**
   * Return the list of mints with payout enabled.
   */
  getPayoutMints(): MintConfig[] {
    return this.mints.filter(m => m.payout_enabled);
  }

  calculateChange(paidAmount: number, costAmount: number): number {
    const change = paidAmount - costAmount;
    return change > 0 ? change : 0;
  }

  close(): void {
    if (this.cocoDb) {
      this.cocoDb.close();
      this.cocoDb = null;
    }
  }
}
