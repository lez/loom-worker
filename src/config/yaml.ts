import { parse } from "@std/yaml";

/**
 * Per-mint configuration
 */
export interface YamlMintConfig {
  url: string;
  price: number;                // sats per metric unit; required
  payout_enabled?: boolean;     // default true
  payout_threshold?: number;    // sats; default 10000
  supports_lightning?: boolean; // default true; set false for test mints
}

/**
 * Schema for config.yml
 * All fields are optional — missing values fall back to env vars or hardcoded defaults.
 */
export interface YamlConfig {
  nostr?: {
    private_key?: string;
    relays?: string[];
  };
  worker?: {
    name?: string;
    description?: string;
    architecture?: string;
    max_concurrent_jobs?: number;
    min_duration?: number;
    max_duration?: number;
    geohash?: string;
  };
  pricing?: {
    price?: number;
    metric?: string;
  };
  mints?: YamlMintConfig[];
  payout?: {
    lightning_address?: string;
    operator_creq?: string;
    fee_wiggle_percent?: number;
  };
  blossom?: {
    servers?: string[];
  };
  whitelist?: {
    enabled?: boolean;
    event_id?: string;
  };
  software?: Array<{
    name: string;
    version: string;
    path: string;
  }>;
  execution?: {
    default_shell?: string;
    workspace_dir?: string;
    cleanup_after_job?: boolean;
  };
}

/**
 * Load and parse the YAML config file.
 * Returns an empty object if the file does not exist.
 * Throws on parse errors.
 */
export async function loadYamlConfig(path: string): Promise<YamlConfig> {
  try {
    const text = await Deno.readTextFile(path);
    const parsed = parse(text);
    if (parsed == null || typeof parsed !== 'object') return {};
    return parsed as YamlConfig;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      return {};
    }
    throw new Error(`Failed to parse config file ${path}: ${err}`);
  }
}
