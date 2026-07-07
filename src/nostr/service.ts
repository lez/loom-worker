import { EventStore, mapEventsToStore, mapEventsToTimeline, withImmediateValueOrDefault } from "applesauce-core";
import { setEncryptedContentEncryptionMethod, getInboxes } from "applesauce-core/helpers";
import { RelayPool, onlyEvents } from "applesauce-relay";
import { completeWhen } from "applesauce-relay/operators/complete-when";
import type { PublishResponse } from "applesauce-relay";
import { createAddressLoader, type AddressPointerLoader } from "applesauce-loaders/loaders";
import { SimpleSigner } from "applesauce-signers";
import { ActionRunner } from "applesauce-actions";
import { SendWrappedMessage } from "applesauce-actions/actions";
import { getPublicKey, nip19 } from "nostr-tools";
import { Observable, firstValueFrom, lastValueFrom, take, timeout, scan, tap } from "rxjs";
import { distinct } from "rxjs/operators";
import {
  NOSTR_PRIVATE_KEY,
  NOSTR_RELAYS,
  READ_RELAYS,
  WRITE_RELAYS,
  RELAY_LIST,
  INDEXER_RELAYS,
  WORKER_NAME,
  WORKER_DESCRIPTION
} from "../config/env.ts";
import {
  KIND_JOB_REQUEST,
  KIND_JOB_CANCELLATION,
  KIND_WORKER_ADVERTISEMENT,
  KIND_JOB_STATUS,
  KIND_JOB_RESULT,
  KIND_RELAY_LIST,
  KIND_BLOSSOM_SERVERS
} from "../config/constants.ts";

// Configure NIP-44 encryption for job-related kinds (optional for Loom Phase 1)
setEncryptedContentEncryptionMethod(KIND_JOB_REQUEST, "nip44");
setEncryptedContentEncryptionMethod(KIND_JOB_RESULT, "nip44");

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface SoftwareInfo {
  name: string;
  version: string;
  path: string;
}

/**
 * Access policy advertised alongside the worker's capabilities.
 * `is_whitelisted` always signals whether access is gated. The list event
 * ids are only advertised when the operator opts in, so users can check
 * their own membership.
 */
export interface AccessAdvertisement {
  whitelistEnabled: boolean;
  whitelistEventId: string;
  advertiseWhitelistEvent: boolean;
  freelistEnabled: boolean;
  freelistEventId: string;
  advertiseFreelistEvent: boolean;
  freelistTimeout: number; // max runtime (seconds) for free jobs
}

export class NostrService {
  public eventStore: EventStore;
  public relayPool: RelayPool;
  public signer: InstanceType<typeof SimpleSigner>;
  private actions: ActionRunner;
  private addressLoader: AddressPointerLoader;
  private pubkey: string;
  private privateKey: Uint8Array;
  private lastJobStatusIds: Map<string, { id: string, timestamp: number }> = new Map();

  constructor() {
    // Initialize event store and relay pool
    this.eventStore = new EventStore();
    this.relayPool = new RelayPool();

    // Decode private key
    const decoded = nip19.decode(NOSTR_PRIVATE_KEY);
    if (decoded.type !== 'nsec') {
      throw new Error('Invalid NOSTR_PRIVATE_KEY format. Must be nsec...');
    }
    this.privateKey = decoded.data as Uint8Array;
    this.pubkey = getPublicKey(this.privateKey);

    // Initialize signer and action runner. In applesauce v6 the ActionRunner
    // takes the signer directly (EventFactory was removed); the third arg is the
    // publish callback, which routes to the given relays (default: outbox).
    this.signer = new SimpleSigner(this.privateKey);
    this.actions = new ActionRunner(
      this.eventStore,
      this.signer,
      (event: NostrEvent, relays?: string[]) => {
        this.publishFast(relays || WRITE_RELAYS, event);
      }
    );

    // Address loader for fetching other users' replaceable events (profile kind 0,
    // relay list kind 10002). Falls back to indexer/lookup relays when a user's
    // event isn't on our own relays. Loaded events flow into the event store.
    this.addressLoader = createAddressLoader(this.relayPool, {
      // @ts-ignore - EventStore satisfies the loader's store interface
      eventStore: this.eventStore,
      extraRelays: READ_RELAYS,
      lookupRelays: INDEXER_RELAYS,
    });

    console.log(`✅ Nostr service initialized`);
    console.log(`   Pubkey: ${this.pubkey}`);
    console.log(`   npub: ${nip19.npubEncode(this.pubkey)}`);
  }

  /**
   * Build and sign a raw event. applesauce v6 removed EventFactory, so events we
   * assemble by hand (advertisement, relay list, status, result, …) are signed
   * directly from their template.
   */
  private signRawEvent(input: { kind: number; content?: string; tags?: string[][]; created_at?: number }) {
    return this.signer.signEvent({
      kind: input.kind,
      content: input.content ?? '',
      tags: input.tags ?? [],
      created_at: input.created_at ?? Math.floor(Date.now() / 1000),
    });
  }

  /**
   * Get signer for decryption
   */
  getSigner(): InstanceType<typeof SimpleSigner> {
    return this.signer;
  }

  /**
   * Get private key for NIP-44 decryption
   */
  getPrivateKey(): Uint8Array {
    return this.privateKey;
  }

  /**
   * Subscribe to job request events addressed to this worker
   * For Loom Phase 1: content is unencrypted stdin
   * Returns an observable of individual events
   */
  subscribeToJobRequests(): Observable<NostrEvent> {
    const filter = {
      kinds: [KIND_JOB_REQUEST],
      '#p': [this.pubkey],
      since: Math.floor(Date.now() / 1000)
    };

    console.log(`👂 Subscribing to job requests on ${READ_RELAYS.length} inbox relays...`);
    
    // Create subscription - only subscribe to new events from relays
    // Don't query the store since it's empty on startup
    // @ts-ignore - RxJS version conflicts between applesauce packages
    const jobRequests$ = this.relayPool.subscription(READ_RELAYS, filter).pipe(
      onlyEvents(),
      // Add new events to store
      mapEventsToStore(this.eventStore),
      // Only take a single instance of each event based on id
      distinct((e: any) => e.id)
    );

    console.log(`   ✅ Job request subscription established`);
    return jobRequests$ as Observable<NostrEvent>;
  }

  /**
   * Subscribe to job cancellation events
   * Returns an observable of event arrays (timeline)
   */
  subscribeToJobCancellations(): Observable<NostrEvent[]> {
    const filter = {
      kinds: [KIND_JOB_CANCELLATION],
      '#p': [this.pubkey],
      since: Math.floor(Date.now() / 1000)
    };

    console.log(`👂 Subscribing to job cancellations...`);
    
    // Only subscribe to new events from relays, don't query empty store
    // @ts-ignore - RxJS version conflicts between applesauce packages
    const cancellations$ = this.relayPool.subscription(READ_RELAYS, filter).pipe(
      onlyEvents(),
      mapEventsToStore(this.eventStore),
      distinct((e: any) => e.id),
      mapEventsToTimeline(),
      withImmediateValueOrDefault([])
    );

    console.log(`   ✅ Cancellation subscription established`);
    return cancellations$ as Observable<NostrEvent[]>;
  }

  /**
   * Subscribe to whitelist updates from any replaceable event with p tags
   * Supports naddr, nevent, or kind:pubkey[:d_tag] formats
   * Returns an observable that continuously emits the latest version
   *
   * Uses the Applesauce pattern:
   * 1. Relay subscription populates the event store
   * 2. Event store subscription emits updates when newer versions arrive
   */
  subscribeToWhitelist(eventAddress: string): Observable<NostrEvent> {
    let kind: number;
    let pubkey: string;
    let identifier: string | undefined;
    let relays: string[] | undefined;

    // Try to decode as naddr first
    try {
      const decoded = nip19.decode(eventAddress);
      
      if (decoded.type === 'naddr') {
        kind = decoded.data.kind;
        pubkey = decoded.data.pubkey;
        identifier = decoded.data.identifier;
        relays = decoded.data.relays;
      } else if (decoded.type === 'nevent') {
        // For nevent, we can't use replaceable/addressable subscriptions
        // Fall back to event ID subscription
        const filter = { ids: [decoded.data.id] };
        console.log(`👂 Subscribing to whitelist by event ID: ${decoded.data.id.substring(0, 16)}...`);
        
        // Start relay subscription to populate store
        this.relayPool.subscription(decoded.data.relays || READ_RELAYS, filter).pipe(
          onlyEvents(),
          mapEventsToStore(this.eventStore)
        ).subscribe();
        
        // Return event store subscription
        return this.eventStore.event(decoded.data.id) as Observable<NostrEvent>;
      } else {
        throw new Error(`Unsupported nostr entity type: ${decoded.type}`);
      }
    } catch {
      // Fallback: parse as kind:pubkey[:d_tag] format
      const parts = eventAddress.split(':');
      if (parts.length < 2) {
        throw new Error('Invalid event address format. Expected: naddr1..., nevent1..., or kind:pubkey[:d_tag]');
      }
      
      kind = parseInt(parts[0], 10);
      pubkey = parts[1];
      identifier = parts[2];
      
      if (isNaN(kind)) {
        throw new Error('Invalid kind in event address');
      }
      relays = undefined;
    }

    // Build filter for relay subscription
    const filter: any = {
      kinds: [kind],
      authors: [pubkey]
    };
    if (identifier && kind >= 30000 && kind < 40000) {
      filter['#d'] = [identifier];
    }

    console.log(`👂 Subscribing to whitelist: kind=${kind}, pubkey=${pubkey.substring(0, 16)}...${identifier ? `, d=${identifier}` : ''}`);

    // Start relay subscription to populate the event store
    // This runs in the background and adds events to the store
    this.relayPool.subscription(relays || READ_RELAYS, filter).pipe(
      onlyEvents(),
      mapEventsToStore(this.eventStore)
    ).subscribe();

    // Return the appropriate event store subscription based on event type
    if (kind >= 30000 && kind < 40000 && identifier) {
      // Parameterized replaceable event (30000-39999) - use addressable()
      console.log(`   Using addressable subscription for kind ${kind}`);
      return this.eventStore.addressable({ kind, pubkey, identifier }) as Observable<NostrEvent>;
    } else if (kind >= 10000 && kind < 20000) {
      // Regular replaceable event (10000-19999) - use replaceable()
      console.log(`   Using replaceable subscription for kind ${kind}`);
      return this.eventStore.replaceable(kind, pubkey) as Observable<NostrEvent>;
    } else {
      // For other kinds, fall back to filters
      console.log(`   Using filters subscription for kind ${kind}`);
      return this.eventStore.filters(filter) as Observable<NostrEvent>;
    }
  }

  /**
   * Publish worker advertisement with Loom generic compute format
   * Includes software tags, TollGate pricing, and optional geohash
   */
  async publishAdvertisement(
    name: string,
    description: string,
    architecture: string,
    maxConcurrentJobs: number,
    currentQueueDepth: number,
    software: SoftwareInfo[],
    defaultShell: string,
    mints: Array<{ url: string; price: number }>,
    metric: string | undefined,
    minDuration: number,
    maxDuration: number,
    access: AccessAdvertisement,
    geohash?: string,
    specs?: { cpu?: string; ram?: string; disk?: string }
  ): Promise<string> {
    // Only advertise a list's event id when the operator has opted in.
    const showWhitelistEvent = access.whitelistEnabled && access.advertiseWhitelistEvent;
    const showFreelistEvent = access.freelistEnabled && access.advertiseFreelistEvent;

    const content = JSON.stringify({
      name,
      description,
      max_concurrent_jobs: maxConcurrentJobs,
      current_queue_depth: currentQueueDepth,
      is_whitelisted: access.whitelistEnabled,
      ...(showWhitelistEvent ? { whitelist_event: access.whitelistEventId } : {}),
      ...(access.freelistEnabled ? { freelist_timeout: access.freelistTimeout } : {}),
      ...(showFreelistEvent ? { freelist_event: access.freelistEventId } : {})
    });

    const tags: string[][] = [
      // Software tags (S tag with name, version, path)
      ...software.map(s => ['S', s.name, s.version, s.path]),
      // Architecture
      ['A', architecture],
      // Machine specs, auto-detected from the VM, in k8s resource.Quantity form:
      // cpu = whole cores ("8"); ram/disk = binary quantity ("12Gi", "25Gi").
      ...(specs?.cpu ? [['cpu', specs.cpu]] : []),
      ...(specs?.ram ? [['ram', specs.ram]] : []),
      ...(specs?.disk ? [['disk', specs.disk]] : []),
      // Default shell
      ['default_shell', defaultShell],
      // Pricing format: ["price", "cashu", pricePerSecond, "sat", mint]
      // Each mint advertises its own price and metric when payments are enabled.
      ...(metric ? [
        ...mints.map(m => ['price', 'cashu', m.price.toString(), 'sat', m.url]),
        ['metric', metric]
      ] : []),
      ['min_duration', minDuration.toString()],
      ['max_duration', maxDuration.toString()],
      // Signal whether access is gated; the event id itself is opt-in.
      ['is_whitelisted', access.whitelistEnabled.toString()],
      ...(showWhitelistEvent ? [['whitelist_event', access.whitelistEventId]] : []),
      ...(access.freelistEnabled ? [['freelist_timeout', access.freelistTimeout.toString()]] : []),
      ...(showFreelistEvent ? [['freelist_event', access.freelistEventId]] : [])
    ];

    // Add geohash if provided
    if (geohash) {
      tags.push(['g', geohash]);
    }

    const signed = await this.signRawEvent({ kind: KIND_WORKER_ADVERTISEMENT, content, tags });
    await this.publishFast(WRITE_RELAYS, signed);
    this.eventStore.add(signed);

    return signed.id;
  }

  /** Union of relays, de-duplicated (order preserved). */
  private union(...lists: string[][]): string[] {
    return [...new Set(lists.flat())];
  }

  /**
   * Publish an event and finish as soon as `minAcks` relays have accepted it
   * (default 2), rather than blocking on every relay — slow relays no longer
   * hold up the worker. Uses applesauce's `completeWhen` operator over the
   * streaming `pool.event(...)` responses: the publish completes when the
   * running ok-count reaches `minAcks`, or when all relays have responded.
   */
  private async publishFast(relays: string[], event: NostrEvent, minAcks = 2): Promise<number> {
    const need = Math.min(minAcks, relays.length) || 1;
    let acks = 0;
    try {
      await lastValueFrom(
        this.relayPool.event(relays, event as any).pipe(
          tap((r: PublishResponse) => { if (r.ok) acks++; }),
          completeWhen(
            scan((count: number, r: PublishResponse) => (r.ok ? count + 1 : count), 0),
            (count) => count >= need,
          ),
        ),
        { defaultValue: undefined },
      );
    } catch { /* relay/publish error — return whatever acks we observed */ }
    return acks;
  }

  /**
   * Discovery targets: the worker's outbox plus the indexer/aggregator relays.
   * Used to broadcast replaceable metadata (profile, relay list, blossom list)
   * so clients can find the worker wherever they look.
   */
  private discoveryTargets(): string[] {
    return this.union(NOSTR_RELAYS, INDEXER_RELAYS);
  }

  /**
   * Publish the worker's profile (kind 0) to the outbox and indexer relays so
   * clients see a name/description when browsing workers.
   */
  async publishProfile(): Promise<string> {
    const content = JSON.stringify({ name: WORKER_NAME, about: WORKER_DESCRIPTION });
    const signed = await this.signRawEvent({ kind: 0, content });
    await this.publishFast(this.discoveryTargets(), signed);
    this.eventStore.add(signed);
    return signed.id;
  }

  /**
   * Publish the worker's NIP-65 relay list (kind 10002) — its inbox (read) and
   * outbox (write) relays. Broadcast to outbox + indexer relays so clients can
   * discover where to send job requests and find the worker's events.
   */
  async publishRelayList(): Promise<string> {
    const tags = RELAY_LIST.map(r =>
      r.read && r.write ? ['r', r.url] : ['r', r.url, r.read ? 'read' : 'write']
    );
    const signed = await this.signRawEvent({ kind: KIND_RELAY_LIST, tags });
    await this.publishFast(this.discoveryTargets(), signed);
    this.eventStore.add(signed);
    return signed.id;
  }

  /**
   * Publish the worker's Blossom server list (kind 10063, BUD-03) so clients
   * know where the worker uploads job logs. Broadcast to outbox + indexers.
   */
  async publishBlossomServerList(servers: string[]): Promise<string> {
    const tags = servers.map(url => ['server', url]);
    const signed = await this.signRawEvent({ kind: KIND_BLOSSOM_SERVERS, tags });
    await this.publishFast(this.discoveryTargets(), signed);
    this.eventStore.add(signed);
    return signed.id;
  }

  /**
   * Load a user's replaceable event (e.g. kind 0 profile, kind 10002 relay list)
   * via the address loader, checking our relays then the indexer/lookup relays.
   * Returns undefined if not found within the timeout.
   */
  private async loadReplaceable(kind: number, pubkey: string): Promise<NostrEvent | undefined> {
    try {
      const event = await firstValueFrom(
        this.addressLoader({ kind, pubkey }).pipe(take(1), timeout(3000))
      );
      return event as unknown as NostrEvent;
    } catch {
      return undefined; // not found, or timed out
    }
  }

  /**
   * Fetch and parse a user's profile (kind 0) metadata from the indexer relays.
   * Returns the parsed metadata object, or undefined if unavailable.
   */
  async loadProfile(pubkey: string): Promise<Record<string, unknown> | undefined> {
    const event = await this.loadReplaceable(0, pubkey);
    if (!event) return undefined;
    try {
      return JSON.parse(event.content);
    } catch {
      return undefined;
    }
  }

  /**
   * Resolve the relays to deliver an event addressed to `pubkey`: the user's
   * NIP-65 inbox relays (from their kind 10002, looked up via indexers) unioned
   * with the worker's own outbox — so it always reaches the recipient AND is on
   * the worker's write relays.
   */
  async resolveDeliveryRelays(pubkey: string): Promise<string[]> {
    const relayList = await this.loadReplaceable(KIND_RELAY_LIST, pubkey);
    const inboxes = relayList ? getInboxes(relayList as any) : [];
    return this.union(inboxes, WRITE_RELAYS);
  }

  /**
   * Publish job status update (parameterized replaceable)
   */
  async publishJobStatus(
    jobId: string,
    status: string,
    message?: string,
    progress?: number
  ): Promise<string> {
    const content = message || '';
    let now = Math.floor(Date.now() / 1000);
    
    // Get last published event for this job
    const lastEvent = this.lastJobStatusIds.get(jobId);
    
    // If we published an event in the same second, increment timestamp
    // This ensures events are naturally ordered by time
    if (lastEvent && lastEvent.timestamp >= now) {
      now = lastEvent.timestamp + 1;
      console.log(`   ⏰ Incrementing timestamp to ${now} (last was ${lastEvent.timestamp})`);
    }
    
    // Create event with potentially incremented timestamp
    const signed = await this.signRawEvent({
      kind: KIND_JOB_STATUS,
      content,
      tags: [
        ['d', jobId],
        ['e', jobId],
        ['status', status],
        ...(progress !== undefined ? [['progress', progress.toString()]] : [])
      ],
      created_at: now
    });

    // This should never happen, but TypeScript needs the check
    if (!signed) {
      throw new Error('Failed to create signed event');
    }

    // Store this event's ID and timestamp IMMEDIATELY for mining on same-second updates
    // This must happen before publishing to ensure subsequent calls can mine properly
    this.lastJobStatusIds.set(jobId, { id: signed.id, timestamp: now });
    
    // Publish to relays asynchronously (don't block)
    this.publishFast(WRITE_RELAYS, signed).catch(error => {
      console.error(`Failed to publish job status to relays:`, error);
    });
    this.eventStore.add(signed);

    return signed.id;
  }

  /**
   * Publish job result with change token
   * For Loom Phase 1: change token is unencrypted in tags
   */
  async publishJobResult(
    jobId: string,
    jobRequestPubkey: string,
    success: boolean,
    exitCode: number,
    duration: number,
    stdoutUrl: string,
    stderrUrl: string,
    changeToken?: string,
    errorMessage?: string
  ): Promise<string> {
    const signed = await this.signRawEvent({
      kind: KIND_JOB_RESULT,
      content: '', // Empty for Phase 1 (unencrypted)
      tags: [
        ['e', jobId],
        ['p', jobRequestPubkey],
        ['success', success.toString()],
        ['exit_code', exitCode.toString()],
        ['duration', duration.toString()],
        ['stdout', stdoutUrl],
        ['stderr', stderrUrl],
        ...(changeToken ? [['change', changeToken]] : []),
        ...(errorMessage ? [['error', errorMessage]] : [])
      ]
    });

    // Deliver to the requester's NIP-65 inbox relays (looked up via indexers)
    // AND the worker's own outbox, so the client receives their result.
    const deliveryRelays = await this.resolveDeliveryRelays(jobRequestPubkey);

    // Finish as soon as 2 relays confirm (publishFast keeps going in the
    // background). Returns the number of acks observed before completing.
    const acks = await this.publishFast(deliveryRelays, signed);

    if (acks === 0) {
      throw new Error('Failed to publish job result to any relay');
    }

    console.log(`📤 Job result published to ${acks} relay(s) (${deliveryRelays.length} targeted)`);
    this.eventStore.add(signed);

    return signed.id;
  }

  /**
   * Get worker's public key
   */
  getPublicKey(): string {
    return this.pubkey;
  }

  /**
   * Get worker's npub
   */
  getNpub(): string {
    return nip19.npubEncode(this.pubkey);
  }

  /**
   * Send an encrypted NIP-17 direct message using an ephemeral signer for privacy.
   * Publishes gift-wrapped events to the specified relays (or default relays).
   */
  async sendDirectMessage(recipientPubkey: string, content: string, relays?: string[]): Promise<void> {
    // Route to the recipient's NIP-65 inbox relays (union our outbox) unless the
    // caller pinned specific relays.
    const targetRelays = relays?.length ? relays : await this.resolveDeliveryRelays(recipientPubkey);

    // Ephemeral signer — random identity per message (NIP-59 privacy)
    const ephemeralActions = new ActionRunner(
      this.eventStore,
      new SimpleSigner(),
      (event: NostrEvent, eventRelays?: string[]) => {
        this.publishFast(eventRelays || targetRelays, event);
      }
    );

    await ephemeralActions.run(SendWrappedMessage, recipientPubkey, content);
    console.log(`[nostr] NIP-17 DM sent to ${recipientPubkey.substring(0, 16)}... on ${targetRelays.length} relays`);
  }
}
