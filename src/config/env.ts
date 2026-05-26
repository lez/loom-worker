import { load } from "jsr:@std/dotenv";
import { resolve } from "@std/path";
import { nip19 } from "nostr-tools";
import { DEFAULT_RELAYS } from "./constants.ts";
import { loadYamlConfig, type YamlConfig } from "./yaml.ts";

// Load .env file into Deno.env
await load({ export: true });

// Load YAML config file (path from env or default)
const CONFIG_FILE = resolve(Deno.env.get('LOOM_CONFIG') ?? './data/config.yml');
const yamlConfig: YamlConfig = await loadYamlConfig(CONFIG_FILE);

if (Object.keys(yamlConfig).length > 0) {
  console.log(`📄 Config file: ${CONFIG_FILE}`);
}

// ---------------------------------------------------------------------------
// Helpers — priority: env var > YAML value > hardcoded default
// ---------------------------------------------------------------------------

function get(envKey: string, yamlValue: string | undefined, defaultValue?: string): string {
  const env = Deno.env.get(envKey);
  if (env) return env;
  if (yamlValue !== undefined && yamlValue !== '') return yamlValue;
  if (defaultValue !== undefined) return defaultValue;
  throw new Error(`Missing required config: set ${envKey} env var or configure it in ${CONFIG_FILE}`);
}

function getNumber(envKey: string, yamlValue: number | undefined, defaultValue: number): number {
  const env = Deno.env.get(envKey);
  if (env) return parseInt(env, 10);
  if (yamlValue !== undefined) return yamlValue;
  return defaultValue;
}

function getFloat(envKey: string, yamlValue: number | undefined, defaultValue: number): number {
  const env = Deno.env.get(envKey);
  if (env) return parseFloat(env);
  if (yamlValue !== undefined) return yamlValue;
  return defaultValue;
}

function getBoolean(envKey: string, yamlValue: boolean | undefined, defaultValue: boolean): boolean {
  const env = Deno.env.get(envKey);
  if (env) return env.toLowerCase() === 'true';
  if (yamlValue !== undefined) return yamlValue;
  return defaultValue;
}

function getStringList(
  envKey: string,
  yamlValue: string[] | undefined,
  defaultValue: string[]
): string[] {
  const env = Deno.env.get(envKey);
  if (env) return env.split(',').map(s => s.trim()).filter(Boolean);
  if (yamlValue?.length) return yamlValue;
  return defaultValue;
}

// ---------------------------------------------------------------------------
// Nostr
// ---------------------------------------------------------------------------
export const NOSTR_PRIVATE_KEY = (() => {
  const key = get('NOSTR_PRIVATE_KEY', yamlConfig.nostr?.private_key);

  // Accept nsec1... bech32 format
  if (key.startsWith('nsec1')) {
    if (!/^nsec1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(key)) {
      throw new Error(`Invalid NOSTR_PRIVATE_KEY: nsec must be 63 characters (nsec1 + 58 bech32 chars). Check ${CONFIG_FILE}`);
    }
    return key;
  }

  // Accept 64-char hex format — convert to nsec
  if (/^[0-9a-fA-F]{64}$/.test(key)) {
    return nip19.nsecEncode(Uint8Array.from(key.match(/.{2}/g)!.map(b => parseInt(b, 16))));
  }

  throw new Error(
    `Invalid NOSTR_PRIVATE_KEY: must be an nsec1... bech32 string or 64-char hex string. Check ${CONFIG_FILE}`
  );
})();
export const NOSTR_RELAYS = getStringList('NOSTR_RELAYS', yamlConfig.nostr?.relays, DEFAULT_RELAYS);

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------
export const WORKER_NAME = get('WORKER_NAME', yamlConfig.worker?.name, 'Loom Worker');
export const WORKER_DESCRIPTION = get('WORKER_DESCRIPTION', yamlConfig.worker?.description, 'Generic compute worker');
export const WORKER_ARCHITECTURE = get('WORKER_ARCHITECTURE', yamlConfig.worker?.architecture, 'linux/amd64');
export const MAX_CONCURRENT_JOBS = getNumber('MAX_CONCURRENT_JOBS', yamlConfig.worker?.max_concurrent_jobs, 3);
export const MIN_DURATION = getNumber('MIN_DURATION', yamlConfig.worker?.min_duration, 10);
export const MAX_DURATION = getNumber('MAX_DURATION', yamlConfig.worker?.max_duration, 3600);
export const GEOHASH = get('GEOHASH', yamlConfig.worker?.geohash, '');

// ---------------------------------------------------------------------------
// Whitelist
// ---------------------------------------------------------------------------
export const WHITELIST_ENABLED = getBoolean('WHITELIST_ENABLED', yamlConfig.whitelist?.enabled, true);
export const WHITELIST_EVENT_ID = get('WHITELIST_EVENT_ID', yamlConfig.whitelist?.event_id, '');
export const WHITELIST_FREE_SERVICE = getBoolean('WHITELIST_FREE_SERVICE', yamlConfig.whitelist?.free_service, false);

if (WHITELIST_ENABLED && !WHITELIST_EVENT_ID) {
  throw new Error('whitelist.event_id (or WHITELIST_EVENT_ID env var) is required when whitelist is enabled');
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------
export const METRIC = WHITELIST_FREE_SERVICE ? undefined : get('METRIC', yamlConfig.pricing?.metric, 'second');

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
  if (WHITELIST_FREE_SERVICE) return [];

  // YAML mints: array takes priority
  if (yamlConfig.mints?.length) {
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

  // Fall back to legacy single-mint env vars
  const mintUrl = Deno.env.get('CASHU_MINT_URL');
  const price = parseFloat(Deno.env.get('PRICE') ?? '');
  if (!mintUrl) {
    throw new Error(
      'Missing required config: add mints: to config.yml or set CASHU_MINT_URL env var'
    );
  }
  if (isNaN(price)) {
    throw new Error('PRICE env var is required when using CASHU_MINT_URL');
  }
  return [{
    url: mintUrl,
    price,
    payout_enabled: true,
    payout_threshold: parseInt(Deno.env.get('AUTO_MELT_THRESHOLD') ?? '10000', 10),
    supports_lightning: (Deno.env.get('MINT_SUPPORTS_LIGHTNING') ?? 'true').toLowerCase() === 'true',
  }];
}

export const MINTS: MintConfig[] = resolveMints();

// ---------------------------------------------------------------------------
// Payout
// ---------------------------------------------------------------------------
export const LIGHTNING_ADDRESS = WHITELIST_FREE_SERVICE ? '' : get('LIGHTNING_ADDRESS', yamlConfig.payout?.lightning_address, '');
export const OPERATOR_CREQ = WHITELIST_FREE_SERVICE ? '' : get('OPERATOR_CREQ', yamlConfig.payout?.operator_creq, '');
export const PAYOUT_FEE_WIGGLE_PERCENT = WHITELIST_FREE_SERVICE ? 0 : getFloat('PAYOUT_FEE_WIGGLE_PERCENT', yamlConfig.payout?.fee_wiggle_percent, 2.0);

// ---------------------------------------------------------------------------
// Blossom
// ---------------------------------------------------------------------------
export const BLOSSOM_SERVERS = getStringList(
  'BLOSSOM_SERVERS',
  yamlConfig.blossom?.servers,
  ['https://cdn.sovbit.host/']
);

// ---------------------------------------------------------------------------
// Software advertisement
// ---------------------------------------------------------------------------
const defaultSoftware = 'python:3.11.0:/usr/bin/python3,node:20.10.0:/usr/bin/node,bash:5.1.16:/bin/bash';

function resolveSoftware(): string[] {
  const env = Deno.env.get('ADVERTISED_SOFTWARE');
  if (env) return env.split(',').map(s => s.trim()).filter(Boolean);
  if (yamlConfig.software?.length) {
    return yamlConfig.software.map(s => `${s.name}:${s.version}:${s.path}`);
  }
  return defaultSoftware.split(',');
}

export const ADVERTISED_SOFTWARE = resolveSoftware();

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------
export const DEFAULT_SHELL = get('DEFAULT_SHELL', yamlConfig.execution?.default_shell, 'bash');
export const WORKSPACE_DIR = get('WORKSPACE_DIR', yamlConfig.execution?.workspace_dir, './workspace');
export const CLEANUP_AFTER_JOB = getBoolean('CLEANUP_AFTER_JOB', yamlConfig.execution?.cleanup_after_job, true);

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('✅ Configuration loaded');
console.log(`   Worker: ${WORKER_NAME}`);
console.log(`   Relays: ${NOSTR_RELAYS.length}`);
console.log(`   Max Jobs: ${MAX_CONCURRENT_JOBS}`);
console.log(`   Mints: ${MINTS.length} (${MINTS.filter(m => m.payout_enabled).length} with payout enabled)`);
console.log(`   Whitelist: ${WHITELIST_ENABLED ? 'ENABLED' : 'DISABLED'}`);
console.log(`   Software: ${ADVERTISED_SOFTWARE.length} packages`);
