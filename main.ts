#!/usr/bin/env -S deno run --allow-all

import { NostrService } from "./src/nostr/service.ts";
import { CashuService } from "./src/cashu/service.ts";
import { BlossomService } from "./src/blossom/service.ts";
import { ExecutionService } from "./src/execution/service.ts";
import { WhitelistService } from "./src/whitelist/service.ts";
import { databaseService } from "./src/database/service.ts";
import { PayoutService } from "./src/payout/service.ts";
import { decryptSecrets } from "./src/utils/crypto.ts";
import { firstValueFrom } from "rxjs";

import {
  WORKER_NAME,
  WORKER_DESCRIPTION,
  MAX_CONCURRENT_JOBS,
  MIN_DURATION,
  MAX_DURATION,
  MINTS,
  METRIC,
  NOSTR_RELAYS,
  READ_RELAYS,
  WRITE_RELAYS,
  INDEXER_RELAYS,
  BLOSSOM_SERVERS,
  TOOL_DETECTION_CONFIG,
  DEFAULT_SHELL,
  GEOHASH,
  WHITELIST_ENABLED,
  WHITELIST_EVENT_ID,
  WHITELIST_ADVERTISE_EVENT_ID,
  FREELIST_ENABLED,
  FREELIST_EVENT_ID,
  FREELIST_ADVERTISE_EVENT_ID,
  FREELIST_TIMEOUT,
  ADVERTISEMENT_INTERVAL_MS
} from "./src/config/env.ts";
import {
  STATUS_QUEUED,
  STATUS_RUNNING,
  STATUS_COMPLETED,
  STATUS_FAILED
} from "./src/config/constants.ts";
import type { Job, JobRequest } from "./src/types/job.ts";
import type { MachineSpecs } from "./src/config/machine-detection.ts";

console.log(`
╔═══════════════════════════════════════╗
║         Loom Worker v0.1.0            ║
║     Generic Compute Marketplace       ║
╚═══════════════════════════════════════╝
`);

// Initialize services
await databaseService.initialize();
const nostrService = new NostrService();
const cashuService = new CashuService();
await cashuService.initialize();
const blossomService = new BlossomService(nostrService.signer);
const executionService = new ExecutionService();

// Announce the worker: its profile (kind 0), where to reach it (NIP-65
// inbox/outbox), and where it stores logs (BUD-03 Blossom servers). Profile and
// relay list also go to the indexer relays so clients can discover the worker.
try {
  await nostrService.publishProfile();
  console.log(`🪪 Published profile to outbox + ${INDEXER_RELAYS.length} indexer relays`);
  await nostrService.publishRelayList();
  console.log(`📡 Published relay list: ${READ_RELAYS.length} inbox, ${WRITE_RELAYS.length} outbox`);
  if (BLOSSOM_SERVERS.length) {
    await nostrService.publishBlossomServerList(BLOSSOM_SERVERS);
    console.log(`🌸 Published Blossom server list: ${BLOSSOM_SERVERS.length} servers`);
  }
} catch (error) {
  console.error('⚠️  Failed to publish worker metadata:', error);
}

await executionService.waitForSocket();

// Auto-detect installed tools AND machine specs in a VM (replaces static
// ADVERTISED_SOFTWARE). Both probes run in ONE execute — the tool script and the
// machine script are concatenated, separated by a marker line, and the combined
// stdout is split back apart. One VM grab, one retry loop.
//
// Retries: right after the socket appears the adapter's VM pool is often still
// warming ("Pool exhausted" → adapter error, exit 1), which would otherwise
// leave the advertisement empty until the next restart. Retry with backoff.
const SPEC_MARKER = "===SPECS===";
let detectedSoftware: Array<{ name: string; version: string; path: string }> = [];
let detectedSpecs: MachineSpecs = {};
{
  const { buildDetectionScript, parseDetectionOutput } = await import("./src/config/tool-detection.ts");
  const { buildMachineScript, parseMachineSpecs } = await import("./src/config/machine-detection.ts");
  const script =
    buildDetectionScript(TOOL_DETECTION_CONFIG) +
    `printf '${SPEC_MARKER}\\n'\n` +
    buildMachineScript();
  const MAX_ATTEMPTS = 10;
  const RETRY_MS = 3000;

  console.log(`🔍 Detecting ${TOOL_DETECTION_CONFIG.length} tools + machine specs in VM...`);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const result = await executionService.execute("detect", "sh", ["-c", script], "", {}, 30);

    if (result.exitCode === 0) {
      const [toolOut, machineOut] = result.stdout.split(`${SPEC_MARKER}\n`);
      detectedSoftware = parseDetectionOutput(toolOut ?? "", TOOL_DETECTION_CONFIG);
      detectedSpecs = parseMachineSpecs(machineOut ?? "");

      console.log(`   ✅ Detected ${detectedSoftware.length}/${TOOL_DETECTION_CONFIG.length} tools:`);
      for (const s of detectedSoftware) {
        console.log(`      ${s.name} ${s.version} (${s.path})`);
      }
      const parts = [
        detectedSpecs.arch,
        detectedSpecs.cpu && `${detectedSpecs.cpu} CPU`,
        detectedSpecs.ram && `${detectedSpecs.ram} RAM`,
        detectedSpecs.disk && `${detectedSpecs.disk} disk`,
      ].filter(Boolean);
      console.log(`   🖥️  Machine: ${parts.join(", ") || "unknown"}`);
      break;
    }

    const reason = result.stderr.trim().split("\n")[0] || `exit ${result.exitCode}`;
    if (attempt < MAX_ATTEMPTS) {
      console.log(`   ⏳ Detection attempt ${attempt}/${MAX_ATTEMPTS} failed (${reason}) — retrying in ${RETRY_MS / 1000}s`);
      await new Promise((r) => setTimeout(r, RETRY_MS));
    } else {
      console.log(`   ⚠️  Detection failed after ${MAX_ATTEMPTS} attempts (${reason}) — advertisement will omit software/specs`);
    }
  }
}

const payoutService = new PayoutService(cashuService, nostrService, databaseService);

// Initialize whitelist service (paid access control)
const whitelistService = new WhitelistService(
  WHITELIST_ENABLED,
  WHITELIST_EVENT_ID,
  nostrService.eventStore,
  'Whitelist'
);

// Initialize freelist service (pubkeys that run jobs free of charge)
const freelistService = new WhitelistService(
  FREELIST_ENABLED,
  FREELIST_EVENT_ID,
  nostrService.eventStore,
  'Freelist'
);

// Subscribe to whitelist updates if enabled
if (WHITELIST_ENABLED) {
  console.log('⏳ Loading whitelist...');
  const whitelist$ = nostrService.subscribeToWhitelist(WHITELIST_EVENT_ID);

  // Subscribe to continuous updates
  whitelistService.subscribeToWhitelist(whitelist$);

  try {
    // Wait for the first whitelist event to ensure we have initial data
    await firstValueFrom(whitelist$);

    console.log(`✅ Whitelist loaded: ${whitelistService.getWhitelistSize()} pubkeys`);
  } catch (error) {
    console.error('❌ Failed to load initial whitelist:', error);
    console.warn('⚠️  Continuing without initial whitelist (will update if events arrive)...');
  }
} else {
  console.log('⚠️  Whitelist is DISABLED - all pubkeys will be accepted');
}

// Subscribe to freelist updates if enabled
if (FREELIST_ENABLED) {
  console.log('⏳ Loading freelist...');
  const freelist$ = nostrService.subscribeToWhitelist(FREELIST_EVENT_ID);

  // Subscribe to continuous updates
  freelistService.subscribeToWhitelist(freelist$);

  try {
    // Wait for the first freelist event to ensure we have initial data
    await firstValueFrom(freelist$);

    console.log(`✅ Freelist loaded: ${freelistService.getWhitelistSize()} pubkeys (run jobs free of charge)`);
  } catch (error) {
    console.error('❌ Failed to load initial freelist:', error);
    console.warn('⚠️  Continuing without initial freelist (will update if events arrive)...');
  }
}

// Job queue
const jobQueue: Job[] = [];
let currentQueueDepth = 0;

/**
 * Look up the MintConfig for a given mint URL.
 * Falls back to the first configured mint if the URL isn't found.
 */
function getMintConfig(mintUrl: string) {
  return MINTS.find(m => m.url === mintUrl) ?? MINTS[0];
}

/**
 * Get software for advertisement.
 * Always comes from auto-detection at startup — no static config fallback.
 */
function getAdvertisedSoftware() {
  return detectedSoftware;
}

/**
 * Parse job request event (Loom subprocess format)
 */
function parseJobRequest(event: any, nostrService: NostrService): JobRequest | null {
  try {
    // Get required tags
    const workerPubkey = event.tags.find((t: string[]) => t[0] === 'p')?.[1];
    const paymentToken = event.tags.find((t: string[]) => t[0] === 'payment')?.[1];
    const cmd = event.tags.find((t: string[]) => t[0] === 'cmd')?.[1];
    
    // Get args from args tag (all values after the tag name)
    const argsTag = event.tags.find((t: string[]) => t[0] === 'args');
    const args = argsTag ? argsTag.slice(1) : [];
    
    // Get ENV variables from tags
    const env = event.tags
      .filter((t: string[]) => t[0] === 'env')
      .reduce((acc: Record<string, string>, t: string[]) => {
        acc[t[1]] = t[2];
        return acc;
      }, {});

    // Get and decrypt secret tags
    const secretTags = event.tags.filter((t: string[]) => t[0] === 'secret');
    let secrets: Record<string, string> = {};
    
    if (secretTags.length > 0) {
      try {
        // Get worker's private key for decryption
        const privateKey = nostrService.getPrivateKey();
        secrets = decryptSecrets(secretTags, event.pubkey, privateKey);
        console.log(`   🔓 Decrypted ${Object.keys(secrets).length} secret(s)`);
      } catch (error) {
        console.error('   ❌ Failed to decrypt secrets:', error);
        // Continue without secrets rather than failing the entire job
      }
    }

    // Stdin data is in content (can be empty string)
    const stdin = event.content || '';

    // Payment presence is validated per-request in processJobRequest, since
    // whether payment is required depends on freelist membership.
    if (!workerPubkey || !cmd) {
      console.error('Invalid job request: missing required fields (p, cmd)');
      return null;
    }

    return {
      id: event.id,
      pubkey: event.pubkey,
      workerPubkey,
      cmd,
      args,
      stdin,
      env,
      secrets,
      paymentToken,
      timestamp: event.created_at
    };
  } catch (error) {
    console.error('Failed to parse job request:', error);
    return null;
  }
}

/**
 * Calculate maximum execution time from payment amount and the mint's price.
 */
function calculateMaxExecutionTime(paidAmount: number, price: number): number {
  return Math.floor(paidAmount / price);
}

/**
 * Process a job request
 */
async function processJobRequest(request: JobRequest): Promise<void> {
  console.log(`\n📋 New job request: ${request.id.substring(0, 8)}...`);
  console.log(`   🔗 View job: https://loom.treegaze.com/job/${request.id}`);
  console.log(`   From: ${request.pubkey.substring(0, 16)}...`);
  // Best-effort: resolve the customer's profile from the indexer relays (async,
  // non-blocking) just for nicer logging.
  nostrService.loadProfile(request.pubkey)
    .then(p => {
      const name = (p?.name || p?.display_name) as string | undefined;
      if (name) console.log(`   👤 Customer: ${name}`);
    })
    .catch(() => {});
  console.log(`   Command: ${request.cmd} ${request.args.join(' ')}`);
  console.log(`   Stdin length: ${request.stdin.length} chars`);
  console.log(`   ENV vars: ${Object.keys(request.env).length}`);
  console.log(`   Secrets: ${Object.keys(request.secrets).length}`);

  // Freelist members run jobs free of charge; everyone else pays. However, a
  // request carrying a payment token is always treated as a paid request
  // (redeem the token, return change) — even for freelist members.
  const isFreelisted = freelistService.isListed(request.pubkey);
  const isFree = isFreelisted && !request.paymentToken;
  if (isFree) {
    console.log(`   🆓 Pubkey on freelist — running free of charge`);
  } else if (isFreelisted) {
    console.log(`   💰 Pubkey on freelist, but payment token provided — treating as paid request`);
  }

  // Check whitelist (paid access). Freelist members are always allowed.
  if (whitelistService.isEnabled() && !isFreelisted) {
    const isWhitelisted = whitelistService.isWhitelisted(request.pubkey);

    if (!isWhitelisted) {
      console.log(`   ❌ Pubkey not whitelisted: ${request.pubkey.substring(0, 16)}...`);

      await nostrService.publishJobStatus(
        request.id,
        STATUS_FAILED,
        'Pubkey not whitelisted for this worker'
      );

      await nostrService.publishJobResult(
        request.id,
        request.pubkey,
        false,
        1,
        0,
        '',
        '',
        undefined,
        'Pubkey not whitelisted for this worker'
      );
      return;
    }

    console.log(`   ✅ Pubkey whitelisted`);
  }

  let paidAmount: number = 0;
  let mintUrl: string = '';
  if (!isFree) {
    // A paying request must carry a payment token
    if (!request.paymentToken) {
      console.log(`   ❌ Missing payment token`);

      await nostrService.publishJobStatus(
        request.id,
        STATUS_FAILED,
        'Missing payment token'
      );

      await nostrService.publishJobResult(
        request.id,
        request.pubkey,
        false,
        1,
        0,
        '',
        '',
        undefined,
        'Missing payment token'
      );
      return;
    }

    // Validate and redeem payment
    try {
      ({ amount: paidAmount, mintUrl } = await cashuService.redeemToken(request.paymentToken));
      console.log(`   💰 Payment received: ${paidAmount} sats`);
      
      // Calculate max execution time using this mint's price
      const maxExecutionTime = calculateMaxExecutionTime(paidAmount, getMintConfig(mintUrl).price);
      console.log(`   ⏱️  Max execution time: ${maxExecutionTime}s`);
      
      if (maxExecutionTime < MIN_DURATION) {
        console.log(`   ❌ Insufficient payment for minimum duration`);
        
        await nostrService.publishJobStatus(
          request.id,
          STATUS_FAILED,
          `Insufficient payment: need at least ${MIN_DURATION}s, got ${maxExecutionTime}s`
        );
        
        await nostrService.publishJobResult(
          request.id,
          request.pubkey,
          false,
          1,
          0,
          '',
          '',
          undefined,
          `Insufficient payment for minimum duration`
        );
        return;
      }
      
      console.log(`   ✅ Payment validated`);
    } catch (error) {
      console.error(`   ❌ Payment validation failed:`, error);
      
      await nostrService.publishJobStatus(
        request.id,
        STATUS_FAILED,
        `Payment validation failed: ${error}`
      );
      
      await nostrService.publishJobResult(
        request.id,
        request.pubkey,
        false,
        1,
        0,
        '',
        '',
        undefined,
        `Payment validation failed: ${error}`
      );
      return;
    }
  }

  // Check queue capacity
  if (currentQueueDepth >= MAX_CONCURRENT_JOBS) {
    console.log(`   ⚠️  Queue full, rejecting job`);
    
    await nostrService.publishJobStatus(
      request.id,
      STATUS_FAILED,
      'Worker queue is full'
    );
    
    await nostrService.publishJobResult(
      request.id,
      request.pubkey,
      false,
      1,
      0,
      '',
      '',
      undefined,
      'Worker queue is full'
    );
    return;
  }

  // Create job
  const job: Job = {
    id: request.id,
    request,
    status: STATUS_QUEUED,
    free: isFree,
    paidAmount,
    mintUrl,
  };

  // Add to queue
  jobQueue.push(job);
  currentQueueDepth++;

  console.log(`   ✅ Job queued (${currentQueueDepth}/${MAX_CONCURRENT_JOBS})`);

  // Publish queued status
  await nostrService.publishJobStatus(
    job.id,
    STATUS_QUEUED,
    'Job queued for execution'
  );

  // Process job
  await executeJob(job);
}

/**
 * Execute a job
 */
async function executeJob(job: Job): Promise<void> {
  try {
    console.log(`\n🚀 Executing job: ${job.id.substring(0, 8)}...`);
    
    // Update status to running
    job.status = STATUS_RUNNING;
    job.startTime = Date.now();
    
    // Publish running status asynchronously (don't block execution)
    // The NostrService handles event ID mining to ensure proper ordering
    await nostrService.publishJobStatus(
      job.id,
      STATUS_RUNNING,
      'Executing command...'
    ).catch(error => {
      console.warn(`   ⚠️  Failed to publish running status:`, error);
    });

    const mintConfig = getMintConfig(job.mintUrl!);
    const maxExecutionSeconds = job.free
      ? FREELIST_TIMEOUT
      : calculateMaxExecutionTime(job.paidAmount || 0, mintConfig.price);

    // Merge secrets with environment variables
    // Secrets take precedence if there's a key conflict
    const mergedEnv = {
      ...job.request.env,
      ...job.request.secrets
    };

    // Execute with generic backend (subprocess pattern)
    const result = await executionService.execute(
      job.id,
      job.request.cmd,
      job.request.args,
      job.request.stdin,
      mergedEnv,
      maxExecutionSeconds
    );

    // Job completed
    job.endTime = Date.now();
    job.duration = result.duration;
    job.exitCode = result.exitCode;
    job.status = result.exitCode === 0 ? STATUS_COMPLETED : STATUS_FAILED;

    console.log(`   ${job.exitCode === 0 ? '✅' : '❌'} Job ${job.status} in ${job.duration}s (exit code: ${job.exitCode})`);

    let changeToken: string | undefined;
    if (job.paidAmount) {
      // Calculate actual cost (charge at least MIN_DURATION)
      const billableDuration = Math.max(job.duration, MIN_DURATION);
      const actualCost = Math.ceil(mintConfig.price * billableDuration);
      console.log(`   💰 Actual cost: ${actualCost} sats for ${billableDuration}s (min: ${MIN_DURATION}s)`);

      // Calculate change (round down to whole number)
      const paidAmount = job.paidAmount || 0;
      const changeAmount = Math.floor(paidAmount - actualCost);
      
      if (changeAmount > 0) {
        try {
          changeToken = await cashuService.createChangeToken(changeAmount, job.mintUrl!);
          console.log(`   💸 Change token created: ${changeAmount} sats`);
        } catch (error) {
          console.error(`   ⚠️  Failed to create change token:`, error);
        }
      }
    }

    // Upload stdout and stderr (handle empty outputs gracefully)
    let stdoutUrl = '';
    let stderrUrl = '';
    
    if (result.stdout && result.stdout.trim().length > 0) {
      try {
        stdoutUrl = await blossomService.uploadFile(result.stdout, `${job.id}-stdout.log`);
      } catch (error) {
        console.warn(`   ⚠️  Failed to upload stdout:`, error);
        stdoutUrl = '';
      }
    } else {
      console.log(`   ℹ️  No stdout output to upload`);
    }
    
    if (result.stderr && result.stderr.trim().length > 0) {
      try {
        stderrUrl = await blossomService.uploadFile(result.stderr, `${job.id}-stderr.log`);
      } catch (error) {
        console.warn(`   ⚠️  Failed to upload stderr:`, error);
        stderrUrl = '';
      }
    } else {
      console.log(`   ℹ️  No stderr output to upload`);
    }
    
    console.log(`   📤 Logs uploaded to Blossom`);

    // Wait 1 second to ensure final status has a newer timestamp than "running" status
    // This is necessary because relays use created_at for replaceable event replacement
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Publish final status
    await nostrService.publishJobStatus(
      job.id,
      job.status,
      job.status === STATUS_COMPLETED ? `Job completed in ${job.duration}s` : `Job failed with exit code ${job.exitCode}`
    );

    // Determine error message for failed jobs
    let errorMessage: string | undefined;
    if (job.status === STATUS_FAILED) {
      if (job.exitCode === 124) {
        // Timeout error - exit code 124 is standard for timeout
        const maxExecutionSeconds = job.free
          ? FREELIST_TIMEOUT
          : calculateMaxExecutionTime(job.paidAmount || 0, mintConfig.price);
        errorMessage = job.free
          ? `Job exceeded the free-tier maximum execution time of ${maxExecutionSeconds}s.`
          : `Job exceeded maximum execution time of ${maxExecutionSeconds}s. Insufficient payment provided - please increase payment amount to allow longer execution.`;
      } else {
        errorMessage = `Command failed with exit code ${job.exitCode}`;
      }
    }
    
    await nostrService.publishJobResult(
      job.id,
      job.request.pubkey,
      job.exitCode === 0,
      job.exitCode,
      job.duration,
      stdoutUrl,
      stderrUrl,
      changeToken,
      errorMessage
    );

    console.log(`   📤 Result published`);

  } catch (error) {
    console.error(`   ❌ Job failed:`, error);

    job.status = STATUS_FAILED;
    job.endTime = Date.now();
    job.duration = job.startTime ? Math.floor((job.endTime - job.startTime) / 1000) : 0;
    job.errorMessage = error instanceof Error ? error.message : String(error);

    // Calculate change even for exception failures (round down to whole number)
    const billableDuration = Math.max(job.duration, MIN_DURATION);
    const actualCost = job.paidAmount ? Math.ceil(getMintConfig(job.mintUrl!).price * billableDuration) : 0;
    const paidAmount = job.paidAmount || 0;
    const changeAmount = Math.floor(paidAmount - actualCost);
    
    let changeToken: string | undefined;
    if (changeAmount > 0) {
      try {
        changeToken = await cashuService.createChangeToken(changeAmount, job.mintUrl!);
        console.log(`   💸 Change token created for failed job: ${changeAmount} sats`);
      } catch (changeError) {
        console.error(`   ⚠️  Failed to create change token:`, changeError);
      }
    }

    // Wait 1 second to ensure final status has a newer timestamp than "running" status
    await new Promise(resolve => setTimeout(resolve, 1000));

    await nostrService.publishJobStatus(
      job.id,
      STATUS_FAILED,
      `Job execution failed: ${job.errorMessage}`
    );

    await nostrService.publishJobResult(
      job.id,
      job.request.pubkey,
      false,
      1,
      job.duration,
      '',
      '',
      changeToken,
      job.errorMessage
    );
  } finally {
    // Remove from queue
    const index = jobQueue.findIndex(j => j.id === job.id);
    if (index !== -1) {
      jobQueue.splice(index, 1);
    }
    currentQueueDepth--;

    // Trigger payout check after each job completes
    payoutService.checkAndExecutePayout(jobQueue).catch(err => {
      console.error('[payout] Error during payout check:', err);
    });
  }
}

/**
 * Publish worker advertisement
 */
async function advertise(): Promise<void> {
  try {
    const software = getAdvertisedSoftware();
    
    // Always from detection — never config. The A tag is required by clients,
    // so fall back to "unknown" (not a config value) if detection fully failed.
    const architecture = detectedSpecs.arch ?? "unknown";

    await nostrService.publishAdvertisement(
      WORKER_NAME,
      WORKER_DESCRIPTION,
      architecture,
      MAX_CONCURRENT_JOBS,
      currentQueueDepth,
      software,
      DEFAULT_SHELL,
      MINTS,
      METRIC,
      MIN_DURATION,
      MAX_DURATION,
      {
        whitelistEnabled: WHITELIST_ENABLED,
        whitelistEventId: WHITELIST_EVENT_ID,
        advertiseWhitelistEvent: WHITELIST_ADVERTISE_EVENT_ID,
        freelistEnabled: FREELIST_ENABLED,
        freelistEventId: FREELIST_EVENT_ID,
        advertiseFreelistEvent: FREELIST_ADVERTISE_EVENT_ID,
        freelistTimeout: FREELIST_TIMEOUT
      },
      GEOHASH || undefined,
      { cpu: detectedSpecs.cpu, ram: detectedSpecs.ram, disk: detectedSpecs.disk }
    );
    console.log(`📢 Advertisement published (queue: ${currentQueueDepth}/${MAX_CONCURRENT_JOBS})`);
    console.log(`   Software: ${software.map(s => `${s.name}@${s.version}`).join(', ')}`);
  } catch (error) {
    console.error('Failed to publish advertisement:', error);
  }
}

/**
 * Main function
 */
async function main() {
  try {
    console.log(`🔌 Initializing subscriptions on ${READ_RELAYS.length} inbox relays...`);

    // Subscribe to job requests
    const jobRequests$ = nostrService.subscribeToJobRequests();
    jobRequests$.subscribe(async (event) => {
      const request = parseJobRequest(event, nostrService);
      if (request) {
        await processJobRequest(request);
      }
    });

    // Subscribe to cancellations
    const cancellations$ = nostrService.subscribeToJobCancellations();
    cancellations$.subscribe((events) => {
      for (const event of events) {
        console.log(`🚫 Cancellation request: ${event.id}`);
        // TODO: Implement job cancellation
      }
    });

    // Publish initial advertisement
    await advertise();

    // Set up periodic advertisement
    setInterval(advertise, ADVERTISEMENT_INTERVAL_MS);
    setInterval(async () => { const b = await cashuService.getAllBalances(); console.log(`💰 Balances: ${[...b.entries()].map(([u, v]) => `${v} sats @ ${new URL(u).hostname}`).join(' | ')}`); }, 60_000);

    console.log(`\n✅ Loom worker is running`);
    console.log(`   Pubkey: ${nostrService.getPublicKey()}`);
    console.log(`   npub: ${nostrService.getNpub()}`);
    console.log(`   Relays: ${NOSTR_RELAYS.join(', ')}`);
    console.log(`   Max Jobs: ${MAX_CONCURRENT_JOBS}`);
    console.log(`   Whitelist: ${WHITELIST_ENABLED ? 'ENABLED' : 'DISABLED'}`);
    console.log(`   Freelist: ${FREELIST_ENABLED ? 'ENABLED' : 'DISABLED'}`);
    const initBalances = await cashuService.getAllBalances();
    console.log(`💰 Balances: ${[...initBalances.entries()].map(([u, v]) => `${v} sats @ ${new URL(u).hostname}`).join(' | ')}`);

    // Check for payouts on startup (recover incomplete or trigger if threshold already met)
    payoutService.checkAndExecutePayout(jobQueue).catch(err => {
      console.error('[payout] Error during startup payout check:', err);
    });

    console.log(`\n👂 Listening for job requests...\n`);

    // Keep process alive
    await new Promise(() => {});

  } catch (error) {
    console.error('Fatal error:', error);
    Deno.exit(1);
  }
}

// Handle shutdown gracefully
Deno.addSignalListener("SIGINT", () => {
  console.log('\n\n🛑 Shutting down...');
  cashuService.close();
  Deno.exit(0);
});

// Run
if (import.meta.main) {
  main();
}
