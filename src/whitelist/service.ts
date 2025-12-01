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

      // Extract pubkeys from p tags
      const pubkeys = event.tags
        .filter((tag: string[]) => tag[0] === 'p')
        .map((tag: string[]) => tag[1]);

      this.whitelistedPubkeys = new Set(pubkeys);
      
      console.log(`📋 Whitelist updated: ${pubkeys.length} pubkeys allowed`);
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