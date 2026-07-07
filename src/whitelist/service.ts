import { EventStore } from "applesauce-core";
import { Observable } from "rxjs";

/**
 * A Nostr NIP-51 pubkey list (kind:pubkey[:d_tag]) that continuously syncs
 * from a replaceable event. Used for both the paid-access whitelist and the
 * free-of-charge freelist — the `label` distinguishes them in logs.
 */
export class WhitelistService {
  private enabled: boolean;
  private eventAddress: string; // format: kind:pubkey:d_tag
  private eventStore: EventStore;
  private label: string;
  private whitelistedPubkeys: Set<string> = new Set();

  constructor(
    enabled: boolean,
    eventAddress: string,
    eventStore: EventStore,
    label: string = 'Whitelist'
  ) {
    this.enabled = enabled;
    this.eventAddress = eventAddress;
    this.eventStore = eventStore;
    this.label = label;

    if (!enabled) {
      console.log(`⚠️  ${this.label} is DISABLED`);
      return;
    }

    if (!eventAddress) {
      throw new Error(`${this.label} event id must be provided when ${this.label.toLowerCase()} is enabled`);
    }

    // Event address will be parsed by NostrService.subscribeToWhitelist()
    // We just store it as-is for reference
    console.log(`✅ ${this.label} enabled: ${this.eventAddress}`);
  }

  /**
   * Check if whitelist is enabled
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Subscribe to whitelist updates
   * This should be called during worker initialization
   */
  subscribeToWhitelist(whitelistEvents$: Observable<any>): void {
    if (!this.enabled) {
      return;
    }

    whitelistEvents$.subscribe((event) => {
      this.updateWhitelist(event);
    });

    console.log(`👂 Subscribed to ${this.label.toLowerCase()} updates`);
  }

  /**
   * Update the whitelist from an event
   */
  private updateWhitelist(event: any): void {
    try {
      if (!event || !event.tags) {
        console.warn('⚠️  Invalid whitelist event received');
        return;
      }

      // Log event details for debugging
      console.log(`📋 Processing ${this.label.toLowerCase()} event:`);
      console.log(`   Event ID: ${event.id.substring(0, 16)}...`);
      console.log(`   Created: ${new Date(event.created_at * 1000).toISOString()}`);
      console.log(`   Kind: ${event.kind}`);

      // Extract pubkeys from p tags
      const pubkeys = event.tags
        .filter((tag: string[]) => tag[0] === 'p')
        .map((tag: string[]) => tag[1]);

      const previousSize = this.whitelistedPubkeys.size;
      this.whitelistedPubkeys = new Set(pubkeys);
      
      if (previousSize === 0) {
        console.log(`   Status: ${this.label} loaded with ${pubkeys.length} pubkeys`);
      } else if (previousSize !== pubkeys.length) {
        console.log(`   Status: ${this.label} updated: ${previousSize} → ${pubkeys.length} pubkeys`);
      } else {
        console.log(`   Status: ${this.label} refreshed (same ${pubkeys.length} pubkeys)`);
      }
    } catch (error) {
      console.error(`❌ Failed to update ${this.label.toLowerCase()}:`, error);
    }
  }

  /**
   * Access-control check: is this pubkey allowed?
   * A disabled list allows all (used by the paid-access whitelist).
   */
  isWhitelisted(pubkey: string): boolean {
    if (!this.enabled) {
      return true; // If whitelist is disabled, allow all
    }

    return this.whitelistedPubkeys.has(pubkey);
  }

  /**
   * Membership check: is this pubkey actually on the list?
   * Unlike isWhitelisted(), a disabled list matches nobody — used by the
   * freelist, where "disabled" must NOT make every job free.
   */
  isListed(pubkey: string): boolean {
    return this.enabled && this.whitelistedPubkeys.has(pubkey);
  }

  /**
   * Get the current whitelist size
   */
  getWhitelistSize(): number {
    return this.whitelistedPubkeys.size;
  }

  /**
   * Get all whitelisted pubkeys (for debugging)
   */
  getWhitelistedPubkeys(): string[] {
    return Array.from(this.whitelistedPubkeys);
  }
}