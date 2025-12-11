import { Manager, initializeCoco, ConsoleLogger, getEncodedToken } from "coco-cashu-core";
import { SqliteRepositories } from "coco-cashu-sqlite3";
import sqlite3 from "sqlite3";
import * as bip39 from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { getPublicKey, nip19 } from "nostr-tools";
import { CASHU_MINT_URL, NOSTR_PRIVATE_KEY } from "../config/env.ts";
import { databaseService } from "../database/service.ts";

const { Database } = sqlite3;

/**
 * Convert hex string to Uint8Array
 */
function hexToBytes(hex: string): Uint8Array {
  // Remove any whitespace and ensure even length
  hex = hex.replace(/\s/g, '');
  if (hex.length % 2 !== 0) {
    throw new Error('Hex string must have an even number of characters');
  }
  
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

export class CashuService {
  private manager!: Manager;
  private cocoDb: any = null;

  /**
   * Initialize the Cashu wallet with coco
   */
  async initialize(): Promise<void> {
    // Get or create mnemonic from our database
    const mnemonic = await this.getOrCreateMnemonic();
    const seedGetter = async () => bip39.mnemonicToSeedSync(mnemonic);

    // Create a separate SQLite database for coco (using Node.js sqlite3)
    this.cocoDb = new Database('./data/coco-wallet.db');

    // Initialize repositories
    const repo = new SqliteRepositories({ database: this.cocoDb });
    await repo.init();

    // Initialize coco manager
    this.manager = await initializeCoco({
      repo,
      seedGetter,
      logger: new ConsoleLogger("coco", { level: "info" as any }),
      // Disable watchers and processors since we'll manage tokens manually
      watchers: {
        mintQuoteWatcher: { disabled: true },
        proofStateWatcher: { disabled: true },
      },
      processors: {
        mintQuoteProcessor: { disabled: true },
      },
    });

    // Add mint if not already added
    try {
      await this.manager.mint.addMint(CASHU_MINT_URL, { trusted: true });
    } catch (error) {
      // Mint might already be added, that's okay
      console.log(`   ℹ️  Mint already added or error: ${error}`);
    }

    // Add the worker's Nostr key to the keyring for P2PK support
    await this.addWorkerKeyToKeyring();

    console.log(`✅ Cashu service initialized (coco)`);
    console.log(`   Mint: ${CASHU_MINT_URL}`);
  }

  /**
   * Add the worker's Nostr private key to the coco keyring
   * This allows the worker to receive P2PK locked tokens
   */
  private async addWorkerKeyToKeyring(): Promise<void> {
    try {
      // Decode the nsec private key to get the raw bytes
      let secretKey: Uint8Array;
      
      if (NOSTR_PRIVATE_KEY.startsWith('nsec')) {
        // Decode nsec format
        const decoded = nip19.decode(NOSTR_PRIVATE_KEY);
        if (decoded.type !== 'nsec') {
          throw new Error('Invalid nsec format');
        }
        secretKey = decoded.data;
      } else {
        // Assume hex format
        secretKey = hexToBytes(NOSTR_PRIVATE_KEY);
      }
      
      // Get the public key in Nostr format (schnorr x-only, 32 bytes)
      const nostrPubkey = getPublicKey(secretKey);
      const npub = nip19.npubEncode(nostrPubkey);
      
      // For Cashu P2PK, we need SEC1 compressed format (33 bytes with '02' prefix)
      const cashuPubkey = '02' + nostrPubkey;
      
      console.log(`   🔑 Adding worker key to keyring...`);
      console.log(`   📍 Nostr Public Key (hex): ${nostrPubkey}`);
      console.log(`   📍 Nostr Public Key (npub): ${npub}`);
      console.log(`   📍 P2PK Public Key (compressed): ${cashuPubkey}`);
      
      // Add to keyring and get the returned keypair to verify
      const keypair = await this.manager.keyring.addKeyPair(secretKey);
      
      console.log(`   ✅ Keypair added to keyring`);
      console.log(`   📍 Coco derived pubkey: ${keypair.publicKeyHex}`);
      
      // Verify the pubkey matches
      if (keypair.publicKeyHex !== cashuPubkey && keypair.publicKeyHex !== nostrPubkey && keypair.publicKeyHex !== npub) {
        console.warn(`   ⚠️  WARNING: Coco derived different pubkey format!`);
        console.warn(`   Expected one of: ${cashuPubkey}, ${nostrPubkey}, ${npub}`);
        console.warn(`   Got: ${keypair.publicKeyHex}`);
      }
    } catch (error) {
      console.error('   ⚠️  Failed to add worker key to keyring:', error);
      console.error('   ⚠️  P2PK locked tokens will not work');
      throw error;
    }
  }
  /**
   * Get or create mnemonic seed from Deno SQLite database
   */
  private async getOrCreateMnemonic(): Promise<string> {
    const existing = databaseService.getConfig('mnemonic');
    
    if (existing) {
      return existing;
    }

    // Generate new mnemonic
    const newMnemonic = bip39.generateMnemonic(wordlist);
    databaseService.setConfig('mnemonic', newMnemonic);
    console.log('   🔑 Generated new wallet mnemonic');
    
    return newMnemonic;
  }

  /**
   * Validate and redeem a payment token with retry logic for network errors
   * Returns the amount received in sats
   */
  async redeemToken(token: string, maxRetries: number = 3, timeoutSeconds: number = 30): Promise<number> {
    let lastError: Error | null = null;
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`💰 Redeeming payment token... (attempt ${attempt}/${maxRetries}, timeout: ${timeoutSeconds}s)`);
        
        // Get balance before receiving
        const balanceBefore = await this.getBalance();
        
        // Receive the token using coco with timeout
        const receivePromise = this.manager.wallet.receive(token);
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Token redemption timed out')), timeoutSeconds * 1000)
        );
        
        await Promise.race([receivePromise, timeoutPromise]);
        
        // Get balance after to calculate received amount
        const balanceAfter = await this.getBalance();
        const amount = balanceAfter - balanceBefore;
        
        console.log(`   ✅ Token received: ${amount} sats`);
        console.log(`   💼 Current balance: ${balanceAfter} sats`);
        
        return amount;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const errorMsg = lastError.message.toLowerCase();
        
        // Check if this is a definitive mint error (don't retry these)
        const isMintError =
          errorMsg.includes('already spent') ||
          errorMsg.includes('invalid token') ||
          errorMsg.includes('token not found') ||
          errorMsg.includes('insufficient balance') ||
          errorMsg.includes('quote not found');
        
        if (isMintError) {
          console.error(`   ❌ Mint rejected token (not retrying):`, lastError.message);
          throw new Error(`Token rejected by mint: ${lastError.message}`);
        }
        
        // Check if this is a network error or timeout (should retry)
        const isRetryableError =
          errorMsg.includes('network') ||
          errorMsg.includes('broken pipe') ||
          errorMsg.includes('connection') ||
          errorMsg.includes('timeout') ||
          errorMsg.includes('timed out') ||
          errorMsg.includes('econnrefused');
        
        if (isRetryableError) {
          console.error(`   ❌ Network/timeout error on attempt ${attempt}/${maxRetries}:`, lastError.message);
          
          // If this isn't the last attempt, wait before retrying
          if (attempt < maxRetries) {
            const delayMs = attempt * 1000; // Exponential backoff: 1s, 2s, 3s
            console.log(`   ⏳ Retrying in ${delayMs}ms...`);
            await new Promise(resolve => setTimeout(resolve, delayMs));
            continue;
          }
        }
        
        // Unknown error or last retry failed
        console.error(`   ❌ Failed to redeem token:`, lastError);
        throw new Error(`Payment token redemption failed: ${lastError.message}`);
      }
    }
    
    // All retries failed
    throw new Error(`Payment token redemption failed after ${maxRetries} attempts: ${lastError?.message}`);
  }

  /**
   * Create a change token for the specified amount
   */
  async createChangeToken(amount: number): Promise<string> {
    try {
      console.log(`💸 Creating change token for ${amount} sats...`);
      
      // Send creates a token from our balance
      const tokenData = await this.manager.wallet.send(CASHU_MINT_URL, amount);
      const token = getEncodedToken(tokenData);
      
      console.log(`   ✅ Change token created`);
      
      // Get updated balance
      const balance = await this.getBalance();
      console.log(`   💼 New balance: ${balance} sats`);
      
      return token;
    } catch (error) {
      console.error(`   ❌ Failed to create change token:`, error);
      throw new Error(`Failed to create change token: ${error}`);
    }
  }

  /**
   * Get current balance for the configured mint
   */
  async getBalance(): Promise<number> {
    const balances = await this.manager.wallet.getBalances();
    return (balances as any)[CASHU_MINT_URL] || 0;
  }

  /**
   * Calculate change amount
   * Returns 0 if payment is exact or insufficient
   */
  calculateChange(paidAmount: number, costAmount: number): number {
    const change = paidAmount - costAmount;
    return change > 0 ? change : 0;
  }

  /**
   * Close the database connection
   */
  close(): void {
    if (this.cocoDb) {
      this.cocoDb.close();
      this.cocoDb = null;
    }
  }
}