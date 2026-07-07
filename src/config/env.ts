import { resolve } from "@std/path";
import { nip19 } from "nostr-tools";
import { loadYamlConfig, type YamlConfig } from "./yaml.ts";

// Fallback relays used only when config.yml sets no nostr.relays.
const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://nos.lol',
];

// All worker configuration comes from the YAML config file — there are no
// environment-variable overrides. LOOM_CONFIG only chooses WHERE that file
// lives; it is not itself a setting.
const CONFIG_FILE = resolve(Deno.env.get('LOOM_CONFIG') ?? './data/config.yml');
const yamlConfig: YamlConfig = await loadYamlConfig(CONFIG_FILE);

if (Object.keys(yamlConfig).length > 0) {
  console.log(`📄 Config file: ${CONFIG_FILE}`);
}

// ---------------------------------------------------------------------------
// Helpers — priority: YAML value > hardcoded default
// ---------------------------------------------------------------------------

function requireString(yamlValue: string | undefined, key: string): string {
  if (yamlValue !== undefined && yamlValue !== '') return yamlValue;
  throw new Error(`Missing required config: set ${key} in ${CONFIG_FILE}`);
}

function getString(yamlValue: string | undefined, defaultValue: string): string {
  return yamlValue !== undefined && yamlValue !== '' ? yamlValue : defaultValue;
}

function getNumber(yamlValue: number | undefined, defaultValue: number): number {
  return yamlValue !== undefined ? yamlValue : defaultValue;
}

function getBoolean(yamlValue: boolean | undefined, defaultValue: boolean): boolean {
  return yamlValue !== undefined ? yamlValue : defaultValue;
}

function getStringList(yamlValue: string[] | undefined, defaultValue: string[]): string[] {
  return yamlValue?.length ? yamlValue : defaultValue;
}

// ---------------------------------------------------------------------------
// Nostr
// ---------------------------------------------------------------------------
export const NOSTR_PRIVATE_KEY = (() => {
  const key = requireString(yamlConfig.nostr?.private_key, 'nostr.private_key');

  // Accept nsec1... bech32 format
  if (key.startsWith('nsec1')) {
    if (!/^nsec1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(key)) {
      throw new Error(`Invalid nostr.private_key: nsec must be 63 characters (nsec1 + 58 bech32 chars). Check ${CONFIG_FILE}`);
    }
    return key;
  }

  // Accept 64-char hex format — convert to nsec
  if (/^[0-9a-fA-F]{64}$/.test(key)) {
    return nip19.nsecEncode(Uint8Array.from(key.match(/.{2}/g)!.map(b => parseInt(b, 16))));
  }

  throw new Error(
    `Invalid nostr.private_key: must be an nsec1... bech32 string or 64-char hex string. Check ${CONFIG_FILE}`
  );
})();
// NIP-65 relay list: each relay is inbox (read), outbox (write), or both.
export interface RelayEntry {
  url: string;
  read: boolean;   // inbox — where the worker receives job requests / DMs
  write: boolean;  // outbox — where the worker publishes ads / results
}

function resolveRelays(): RelayEntry[] {
  const raw = yamlConfig.nostr?.relays;
  const source: Array<string | { url: string; marker?: 'read' | 'write' | 'both' }> =
    raw?.length ? raw : DEFAULT_RELAYS;

  const byUrl = new Map<string, RelayEntry>();
  for (const r of source) {
    if (typeof r === 'string') {
      if (r) byUrl.set(r, { url: r, read: true, write: true });
    } else if (r?.url) {
      const marker = r.marker ?? 'both';
      byUrl.set(r.url, { url: r.url, read: marker !== 'write', write: marker !== 'read' });
    }
  }
  const entries = [...byUrl.values()];
  if (entries.length === 0) throw new Error(`No valid nostr.relays configured in ${CONFIG_FILE}`);
  return entries;
}

export const RELAY_LIST: RelayEntry[] = resolveRelays();
// All relay urls (union). Kept for generic use and as a fallback.
export const NOSTR_RELAYS = RELAY_LIST.map(r => r.url);
// Inbox relays (read). Fall back to all if none are marked read.
export const READ_RELAYS = (() => {
  const r = RELAY_LIST.filter(e => e.read).map(e => e.url);
  return r.length ? r : NOSTR_RELAYS;
})();
// Outbox relays (write). Fall back to all if none are marked write.
export const WRITE_RELAYS = (() => {
  const w = RELAY_LIST.filter(e => e.write).map(e => e.url);
  return w.length ? w : NOSTR_RELAYS;
})();
// Indexer / lookup relays: aggregators used to discover other users' profiles
// (kind 0) and relay lists (kind 10002), and to broadcast the worker's own
// profile/relay-list for discoverability.
const DEFAULT_INDEXER_RELAYS = ['wss://purplepag.es', 'wss://relay.nostr.band'];
export const INDEXER_RELAYS = getStringList(yamlConfig.nostr?.indexer_relays, DEFAULT_INDEXER_RELAYS);

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------
export const WORKER_NAME = getString(yamlConfig.worker?.name, 'Loom Worker');
export const WORKER_DESCRIPTION = getString(yamlConfig.worker?.description, 'Generic compute worker');
// architecture is auto-detected from the VM, not configured — see machine-detection.ts
export const MAX_CONCURRENT_JOBS = getNumber(yamlConfig.worker?.max_concurrent_jobs, 3);
export const MIN_DURATION = getNumber(yamlConfig.worker?.min_duration, 10);
export const MAX_DURATION = getNumber(yamlConfig.worker?.max_duration, 3600);
export const GEOHASH = getString(yamlConfig.worker?.geohash, '');
// Seconds between advertisement republishes → exported as milliseconds.
export const ADVERTISEMENT_INTERVAL_MS = getNumber(yamlConfig.worker?.advertisement_interval, 60) * 1000;

// ---------------------------------------------------------------------------
// Whitelist
// ---------------------------------------------------------------------------
export const WHITELIST_ENABLED = getBoolean(yamlConfig.whitelist?.enabled, true);
export const WHITELIST_EVENT_ID = getString(yamlConfig.whitelist?.event_id, '');
export const WHITELIST_ADVERTISE_EVENT_ID = getBoolean(yamlConfig.whitelist?.advertise_event_id, false);

if (WHITELIST_ENABLED && !WHITELIST_EVENT_ID) {
  throw new Error('whitelist.event_id is required when whitelist is enabled');
}

// ---------------------------------------------------------------------------
// Freelist — pubkeys that may run jobs free of charge
// ---------------------------------------------------------------------------
export const FREELIST_ENABLED = getBoolean(yamlConfig.freelist?.enabled, false);
export const FREELIST_EVENT_ID = getString(yamlConfig.freelist?.event_id, '');
export const FREELIST_ADVERTISE_EVENT_ID = getBoolean(yamlConfig.freelist?.advertise_event_id, false);
// Free jobs carry no payment to cap their runtime, so bound them explicitly. Default 3h.
export const FREELIST_TIMEOUT = getNumber(yamlConfig.freelist?.timeout, 10800);

if (FREELIST_ENABLED && !FREELIST_EVENT_ID) {
  throw new Error('freelist.event_id is required when freelist is enabled');
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------
export const METRIC = getString(yamlConfig.pricing?.metric, 'second');

// ---------------------------------------------------------------------------
// Mints
// MintConfig is the resolved, normalized form used throughout the app.
// ---------------------------------------------------------------------------
export interface MintConfig {
  url: string;
  price: number;               // sats per metric unit (required)
  payout_enabled: boolean;
  payout_threshold: number;    // sats
  supports_lightning: boolean;
}

function resolveMints(): MintConfig[] {
  if (!yamlConfig.mints?.length) {
    throw new Error(`Missing required config: add a mints: list to ${CONFIG_FILE}`);
  }

  return yamlConfig.mints.map(m => {
    if (m.price === undefined) {
      throw new Error(`Mint ${m.url} is missing required field: price`);
    }
    return {
      url: m.url,
      price: m.price,
      payout_enabled: m.payout_enabled ?? true,
      payout_threshold: m.payout_threshold ?? 10000,
      supports_lightning: m.supports_lightning ?? true,
    };
  });
}

export const MINTS: MintConfig[] = resolveMints();

// ---------------------------------------------------------------------------
// Payout
// ---------------------------------------------------------------------------
export const LIGHTNING_ADDRESS = getString(yamlConfig.payout?.lightning_address, '');
export const OPERATOR_CREQ = getString(yamlConfig.payout?.operator_creq, '');
export const PAYOUT_FEE_WIGGLE_PERCENT = getNumber(yamlConfig.payout?.fee_wiggle_percent, 2.0);

// ---------------------------------------------------------------------------
// Blossom
// ---------------------------------------------------------------------------
export const BLOSSOM_SERVERS = getStringList(
  yamlConfig.blossom?.servers,
  ['https://cdn.hzrd149.com', 'https://nostrcheck.me']
);
export const BLOSSOM_MAX_RETRIES = getNumber(yamlConfig.blossom?.max_retries, 3);
export const BLOSSOM_RETRY_DELAY_MS = getNumber(yamlConfig.blossom?.retry_delay_ms, 1000);

// ---------------------------------------------------------------------------
// Tool detection (auto-detect installed tools from VMs)
// Replaces the old static ADVERTISED_SOFTWARE env var.
// Defaults to a standard tool list; operator can override via config.yml.
// ---------------------------------------------------------------------------
import type { ToolDetectionConfig } from './tool-detection.ts';
import { DEFAULT_TOOLS } from './tool-detection.ts';

export const TOOL_DETECTION_CONFIG: ToolDetectionConfig[] =
  yamlConfig.tool_detection?.length ? yamlConfig.tool_detection : DEFAULT_TOOLS;

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------
export const DEFAULT_SHELL = getString(yamlConfig.execution?.default_shell, 'bash');
export const WORKSPACE_DIR = getString(yamlConfig.execution?.workspace_dir, './workspace');
export const CLEANUP_AFTER_JOB = getBoolean(yamlConfig.execution?.cleanup_after_job, true);
// Adapter socket, e.g. "unix:///tmp/loom/adapter.sock" (empty → adapter default)
export const EXECUTION_ADAPTER = getString(yamlConfig.execution?.adapter, '');

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('✅ Configuration loaded');
console.log(`   Worker: ${WORKER_NAME}`);
console.log(`   Relays: ${NOSTR_RELAYS.length}`);
console.log(`   Max Jobs: ${MAX_CONCURRENT_JOBS}`);
console.log(`   Mints: ${MINTS.length} (${MINTS.filter(m => m.payout_enabled).length} with payout enabled)`);
console.log(`   Whitelist: ${WHITELIST_ENABLED ? 'ENABLED' : 'DISABLED'}`);
console.log(`   Freelist: ${FREELIST_ENABLED ? 'ENABLED' : 'DISABLED'}`);
console.log(`   Software: auto-detect ${TOOL_DETECTION_CONFIG.length} tools from VM`);
