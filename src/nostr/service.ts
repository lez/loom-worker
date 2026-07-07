import { EventStore, mapEventsToStore, mapEventsToTimeline, withImmediateValueOrDefault } from "applesauce-core";
import { setEncryptedContentEncryptionMethod } from "applesauce-core/helpers";
import { RelayPool, onlyEvents } from "applesauce-relay";
import { SimpleSigner } from "applesauce-signers";
import { EventFactory } from "applesauce-factory";
import { ActionRunner } from "applesauce-actions";
import { SendWrappedMessage } from "applesauce-actions/actions";
import { getPublicKey, nip19 } from "nostr-tools";
import { Observable } from "rxjs";
import { distinct } from "rxjs/operators";
import {
  NOSTR_PRIVATE_KEY,
  NOSTR_RELAYS,
  READ_RELAYS,
  WRITE_RELAYS,
  RELAY_LIST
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
  private factory: EventFactory;
  private actions: ActionRunner;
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

    // Initialize signer, factory, and action runner
    this.signer = new SimpleSigner(this.privateKey);
    this.factory = new EventFactory({ signer: this.signer });
    this.actions = new ActionRunner(
      this.eventStore,
      // @ts-ignore - applesauce-factory@4.x lacks poll/torrent vs core@5 interface; safe for SendWrappedMessage
      this.factory,
      (event: NostrEvent, relays?: string[]) => {
        this.relayPool.publish(relays || WRITE_RELAYS, event as any);
      }
    );
    console.log(`✅ Nostr service initialized`);
    console.log(`   Pubkey: ${this.pubkey}`);
    console.log(`   npub: ${nip19.npubEncode(this.pubkey)}`);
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

    const draft = await this.factory.build({
      kind: KIND_WORKER_ADVERTISEMENT,
      content,
      tags
    });

    const signed = await this.factory.sign(draft);
    await this.relayPool.publish(WRITE_RELAYS, signed);
    this.eventStore.add(signed);

    return signed.id;
  }

  /**
   * Publish the worker's NIP-65 relay list (kind 10002) — its inbox (read) and
   * outbox (write) relays. Broadcast to every configured relay so clients can
   * discover where to send job requests and find the worker's events.
   */
  async publishRelayList(): Promise<string> {
    const tags = RELAY_LIST.map(r =>
      r.read && r.write ? ['r', r.url] : ['r', r.url, r.read ? 'read' : 'write']
    );
    const draft = await this.factory.build({ kind: KIND_RELAY_LIST, content: '', tags });
    const signed = await this.factory.sign(draft);
    await this.relayPool.publish(NOSTR_RELAYS, signed);
    this.eventStore.add(signed);
    return signed.id;
  }

  /**
   * Publish the worker's Blossom server list (kind 10063, BUD-03) so clients
   * know where the worker uploads job logs. Broadcast to all configured relays.
   */
  async publishBlossomServerList(servers: string[]): Promise<string> {
    const tags = servers.map(url => ['server', url]);
    const draft = await this.factory.build({ kind: KIND_BLOSSOM_SERVERS, content: '', tags });
    const signed = await this.factory.sign(draft);
    await this.relayPool.publish(NOSTR_RELAYS, signed);
    this.eventStore.add(signed);
    return signed.id;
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
    const draft = await this.factory.build({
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

    const signed = await this.factory.sign(draft);

    // This should never happen, but TypeScript needs the check
    if (!signed) {
      throw new Error('Failed to create signed event');
    }

    // Store this event's ID and timestamp IMMEDIATELY for mining on same-second updates
    // This must happen before publishing to ensure subsequent calls can mine properly
    this.lastJobStatusIds.set(jobId, { id: signed.id, timestamp: now });
    
    // Publish to relays asynchronously (don't block)
    this.relayPool.publish(WRITE_RELAYS, signed).catch(error => {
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
    const draft = await this.factory.build({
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

    const signed = await this.factory.sign(draft);
    
    // Publish to relays with detailed logging
    const responses = await this.relayPool.publish(WRITE_RELAYS, signed);
    
    let successCount = 0;
    responses.forEach((response) => {
      if (response.ok) {
        successCount++;
        console.log(`✅ Job result published successfully to ${response.from}`);
      } else {
        console.error(`❌ Failed to publish job result to ${response.from}: ${response.message}`);
      }
    });

    if (successCount === 0) {
      throw new Error('Failed to publish job result to any relay');
    }

    console.log(`📤 Job result published to ${successCount}/${responses.length} relays`);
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
    const targetRelays = relays?.length ? relays : WRITE_RELAYS;

    // Ephemeral signer — random identity per message (NIP-59 privacy)
    const ephemeralFactory = new EventFactory({ signer: new SimpleSigner() });
    const ephemeralActions = new ActionRunner(
      this.eventStore,
      // @ts-ignore - applesauce-factory@4.x vs core@5 interface mismatch
      ephemeralFactory,
      (event: NostrEvent, eventRelays?: string[]) => {
        this.relayPool.publish(eventRelays || targetRelays, event as any);
      }
    );

    await ephemeralActions.run(SendWrappedMessage, recipientPubkey, content);
    console.log(`[nostr] NIP-17 DM sent to ${recipientPubkey.substring(0, 16)}... on ${targetRelays.length} relays`);
  }
}
