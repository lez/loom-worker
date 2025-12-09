import { EventStore } from "applesauce-core";
import { Observable } from "rxjs";

export class WhitelistService {
  private enabled: boolean;
  private eventAddress: string; // format: kind:pubkey:d_tag
  private eventStore: EventStore;
  private whitelistedPubkeys: Set<string> = new Set();

  constructor(
    enabled: boolean,
    eventAddress: string,
    eventStore: EventStore
  ) {
    this.enabled = enabled;
    this.eventAddress = eventAddress;
    this.eventStore = eventStore;

    if (!enabled) {
      console.log('⚠️  Whitelist is DISABLED - all pubkeys will be accepted');
      return;
    }

    if (!eventAddress) {
      throw new Error('WHITELIST_EVENT_ID must be provided when whitelist is enabled');
    }

    // Event address will be parsed by NostrService.subscribeToWhitelist()
    // We just store it as-is for reference
    console.log(`✅ Whitelist enabled: ${this.eventAddress}`);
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

    console.log('👂 Subscribed to whitelist updates');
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
      console.log(`📋 Processing whitelist event:`);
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
        console.log(`   Status: Whitelist loaded with ${pubkeys.length} pubkeys`);
      } else if (previousSize !== pubkeys.length) {
        console.log(`   Status: Whitelist updated: ${previousSize} → ${pubkeys.length} pubkeys`);
      } else {
        console.log(`   Status: Whitelist refreshed (same ${pubkeys.length} pubkeys)`);
      }
    } catch (error) {
      console.error('❌ Failed to update whitelist:', error);
    }
  }

  /**
   * Check if a pubkey is whitelisted
   * Uses the latest known version from the subscription
   */
  isWhitelisted(pubkey: string): boolean {
    if (!this.enabled) {
      return true; // If whitelist is disabled, allow all
    }

    return this.whitelistedPubkeys.has(pubkey);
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