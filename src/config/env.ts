import { load } from "jsr:@std/dotenv";
import { DEFAULT_RELAYS } from "./constants.ts";

// Load environment variables
await load({ export: true });

function getEnv(key: string, defaultValue?: string): string {
  const value = Deno.env.get(key);
  if (!value && defaultValue === undefined) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value || defaultValue!;
}

function getEnvNumber(key: string, defaultValue: number): number {
  const value = Deno.env.get(key);
  return value ? parseInt(value, 10) : defaultValue;
}

function getEnvFloat(key: string, defaultValue: number): number {
  const value = Deno.env.get(key);
  return value ? parseFloat(value) : defaultValue;
}

function getEnvBoolean(key: string, defaultValue: boolean): boolean {
  const value = Deno.env.get(key);
  return value ? value.toLowerCase() === 'true' : defaultValue;
}

// Nostr Configuration
export const NOSTR_PRIVATE_KEY = getEnv('NOSTR_PRIVATE_KEY');
export const NOSTR_RELAYS = getEnv('NOSTR_RELAYS', DEFAULT_RELAYS.join(',')).split(',');

// Worker Configuration
export const WORKER_NAME = getEnv('WORKER_NAME', 'Loom Worker');
export const WORKER_DESCRIPTION = getEnv('WORKER_DESCRIPTION', 'Generic compute worker');
export const WORKER_ARCHITECTURE = getEnv('WORKER_ARCHITECTURE', 'linux/amd64');
export const MAX_CONCURRENT_JOBS = getEnvNumber('MAX_CONCURRENT_JOBS', 3);
export const MIN_DURATION = getEnvNumber('MIN_DURATION', 10);
export const MAX_DURATION = getEnvNumber('MAX_DURATION', 3600);

// Geohash Location (optional)
export const GEOHASH = getEnv('GEOHASH', '');

// Pricing (per-second rate, min_duration acts as base fee)
export const PRICE = getEnvFloat('PRICE', 10); // sats per second (supports decimals)
export const METRIC = getEnv('METRIC', 'second');

// Cashu Configuration
export const CASHU_MINT_URL = getEnv('CASHU_MINT_URL');
export const AUTO_MELT_THRESHOLD = getEnvNumber('AUTO_MELT_THRESHOLD', 10000);
export const LIGHTNING_ADDRESS = getEnv('LIGHTNING_ADDRESS', '');

// Blossom Configuration
export const BLOSSOM_SERVERS = getEnv('BLOSSOM_SERVERS', 'https://cdn.sovbit.host/').split(',');

// Whitelist Configuration (enabled by default for security)
export const WHITELIST_ENABLED = getEnvBoolean('WHITELIST_ENABLED', true);
export const WHITELIST_EVENT_ID = getEnv('WHITELIST_EVENT_ID', '');

// Validate whitelist configuration
if (WHITELIST_ENABLED && !WHITELIST_EVENT_ID) {
  throw new Error('WHITELIST_EVENT_ID must be provided when WHITELIST_ENABLED=true');
}

// Software Advertisement
export const ADVERTISED_SOFTWARE = getEnv(
  'ADVERTISED_SOFTWARE',
  'python:3.11.0:/usr/bin/python3,node:20.10.0:/usr/bin/node,bash:5.1.16:/bin/bash'
).split(',');

// Default Shell
export const DEFAULT_SHELL = getEnv('DEFAULT_SHELL', 'bash');

// Workspace Configuration
export const WORKSPACE_DIR = getEnv('WORKSPACE_DIR', './workspace');
export const CLEANUP_AFTER_JOB = getEnvBoolean('CLEANUP_AFTER_JOB', true);

console.log('✅ Configuration loaded');
console.log(`   Worker: ${WORKER_NAME}`);
console.log(`   Relays: ${NOSTR_RELAYS.length}`);
console.log(`   Max Jobs: ${MAX_CONCURRENT_JOBS}`);
console.log(`   Mint: ${CASHU_MINT_URL}`);
console.log(`   Whitelist: ${WHITELIST_ENABLED ? 'ENABLED' : 'DISABLED'}`);
console.log(`   Software: ${ADVERTISED_SOFTWARE.length} packages`);