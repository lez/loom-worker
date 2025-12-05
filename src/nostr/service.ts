import { EventStore, mapEventsToStore, mapEventsToTimeline, withImmediateValueOrDefault } from "applesauce-core";
import { setEncryptedContentEncryptionMethod } from "applesauce-core/helpers";
import { RelayPool, onlyEvents } from "applesauce-relay";
import { SimpleSigner } from "applesauce-signers";
import { EventFactory } from "applesauce-factory";
import { getPublicKey, nip19 } from "nostr-tools";
import { Observable, merge } from "rxjs";
import { distinct, mergeMap, take } from "rxjs/operators";
import {
  NOSTR_PRIVATE_KEY,
  NOSTR_RELAYS
} from "../config/env.ts";
import {
  KIND_JOB_REQUEST,
  KIND_JOB_CANCELLATION,
  KIND_WORKER_ADVERTISEMENT,
  KIND_JOB_STATUS,
  KIND_JOB_RESULT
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

export class NostrService {
  public eventStore: EventStore;
  public relayPool: RelayPool;
  public signer: InstanceType<typeof SimpleSigner>;
  private factory: EventFactory;
  private pubkey: string;

  constructor() {
    // Initialize event store and relay pool
    this.eventStore = new EventStore();
    this.relayPool = new RelayPool();

    // Decode private key
    const decoded = nip19.decode(NOSTR_PRIVATE_KEY);
    if (decoded.type !== 'nsec') {
      throw new Error('Invalid NOSTR_PRIVATE_KEY format. Must be nsec...');
    }
    const privateKey = decoded.data as Uint8Array;
    this.pubkey = getPublicKey(privateKey);

    // Initialize signer and factory
    this.signer = new SimpleSigner(privateKey);
    this.factory = new EventFactory({ signer: this.signer });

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

    console.log(`👂 Subscribing to job requests on ${NOSTR_RELAYS.length} relays...`);
    
    // Create subscription - only subscribe to new events from relays
    // Don't query the store since it's empty on startup
    // @ts-ignore - RxJS version conflicts between applesauce packages
    const jobRequests$ = this.relayPool.subscription(NOSTR_RELAYS, filter).pipe(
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
    const cancellations$ = this.relayPool.subscription(NOSTR_RELAYS, filter).pipe(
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
   * Subscribe to whitelist updates (NIP-51 list)
   * Returns an observable of whitelist events
   */
  subscribeToWhitelist(eventAddress: string): Observable<NostrEvent> {
    // Parse event address - support both naddr and kind:pubkey:d_tag formats
    let kind: number;
    let pubkey: string;
    let dTag: string;
    let relays: string[] | undefined;

    if (eventAddress.startsWith('naddr1')) {
      // Decode naddr format using nostr-tools
      try {
        const decoded = nip19.decode(eventAddress);
        if (decoded.type !== 'naddr') {
          throw new Error('Expected naddr format');
        }
        kind = decoded.data.kind;
        pubkey = decoded.data.pubkey;
        dTag = decoded.data.identifier;
        relays = decoded.data.relays;
      } catch (error) {
        throw new Error(`Failed to decode naddr: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    } else {
      // Parse kind:pubkey:d_tag format
      const [kindStr, pubkeyStr, dTagStr] = eventAddress.split(':');
      if (!kindStr || !pubkeyStr || !dTagStr) {
        throw new Error('Invalid event address format. Expected: naddr1... or kind:pubkey:d_tag');
      }
      kind = parseInt(kindStr, 10);
      pubkey = pubkeyStr;
      dTag = dTagStr;
      relays = undefined;
    }

    const filter = {
      kinds: [kind],
      authors: [pubkey],
      '#d': [dTag]
    };

    console.log(`👂 Subscribing to whitelist: ${JSON.stringify(filter)}`);

    // Create subscription using Applesauce pattern
    // This will emit immediately with any existing events from the store
    // @ts-ignore - RxJS version conflicts between applesauce packages
    const whitelist$ = merge(
      this.eventStore.filters(filter),
      this.relayPool.subscription(relays ? relays : NOSTR_RELAYS, filter).pipe(onlyEvents())
    ).pipe(
      onlyEvents(),
      mapEventsToStore(this.eventStore),
      distinct((e: any) => e.id),
      mapEventsToTimeline(),
      withImmediateValueOrDefault([]),
      // Since it's a replaceable event, only keep the latest (last in sorted timeline)
      mergeMap((events: any[]) => events.length > 0 ? [events[events.length - 1]] : []),
      take(1)
    );

    return whitelist$ as Observable<NostrEvent>;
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
    price: number,
    metric: string,
    mints: string[],
    minDuration: number,
    maxDuration: number,
    geohash?: string
  ): Promise<string> {
    const content = JSON.stringify({
      name,
      description,
      max_concurrent_jobs: maxConcurrentJobs,
      current_queue_depth: currentQueueDepth
    });

    const tags: string[][] = [
      // Software tags (S tag with name, version, path)
      ...software.map(s => ['S', s.name, s.version, s.path]),
      // Architecture
      ['A', architecture],
      // Default shell
      ['default_shell', defaultShell],
      // Pricing format: ["price", "cashu", pricePerSecond, "sat", mint]
      ...mints.map(m => ['price', 'cashu', price.toString(), 'sat', m]),
      ['metric', metric],
      ['min_duration', minDuration.toString()],
      ['max_duration', maxDuration.toString()]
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

    const draft = await this.factory.build({
      kind: KIND_JOB_STATUS,
      content,
      tags: [
        ['d', jobId], // Makes it parameterized replaceable
        ['e', jobId],
        ['status', status],
        ...(progress !== undefined ? [['progress', progress.toString()]] : [])
      ]
    });

    const signed = await this.factory.sign(draft);
    await this.relayPool.publish(NOSTR_RELAYS, signed);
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
    const responses = await this.relayPool.publish(NOSTR_RELAYS, signed);
    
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
}