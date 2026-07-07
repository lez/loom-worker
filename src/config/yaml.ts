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
    // NIP-65 mailbox model. `inbox` = read relays (receive job requests/DMs),
    // `outbox` = write relays (publish ads/results). `relays` is a shorthand for
    // "both" when inbox/outbox aren't set.
    inbox?: string[];
    outbox?: string[];
    relays?: string[];
    // Indexer/aggregator relays for discovering profiles (kind 0) and relay
    // lists (kind 10002), and for broadcasting the worker's own profile.
    indexer_relays?: string[];
  };
  worker?: {
    name?: string;
    description?: string;
    max_concurrent_jobs?: number;
    min_duration?: number;
    max_duration?: number;
    geohash?: string;
    advertisement_interval?: number; // seconds between advertisement republishes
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
    max_retries?: number;     // download retry attempts; default 3
    retry_delay_ms?: number;  // delay between retries in ms; default 1000
  };
  whitelist?: {
    enabled?: boolean;
    event_id?: string;
    advertise_event_id?: boolean; // opt-in: publish the list naddr so users can check membership
  };
  freelist?: {
    enabled?: boolean;
    event_id?: string;
    advertise_event_id?: boolean; // opt-in: publish the list naddr so users can check membership
    timeout?: number;             // max runtime (seconds) for free jobs; default 10800 (3h)
  };
  /**
   * Tool detection config. When present, overrides the default tool list.
   * On startup the worker runs one probe script in a VM via the ordinary
   * execute path, then applies preset/regex to extract each version.
   * Default preset: "semver", default version_cmd: "<name> --version".
   */
  tool_detection?: Array<{
    name: string;
    version_cmd?: string;
    preset?: "semver" | "semver-v" | "double" | "git-describe" | "raw";
    regex?: string;
  }>;
  execution?: {
    default_shell?: string;
    workspace_dir?: string;
    cleanup_after_job?: boolean;
    adapter?: string;           // adapter socket, e.g. "unix:///tmp/loom/adapter.sock"
  };
}

import { join, dirname } from "@std/path";

/**
 * Generate a default config.yml from config.example.yml.
 * Works both in dev (import.meta.dirname) and compiled binaries (--include).
 */
async function generateDefaultConfig(targetPath: string): Promise<void> {
  try {
    // import.meta.dirname resolves to the source dir in dev,
    // and to the embedded filesystem root in compiled binaries
    const configDir = dirname(dirname(dirname(import.meta.url.replace("file://", ""))));
    const examplePath = join(configDir, "config.example.yml");
    const example = await Deno.readTextFile(examplePath);

    // Ensure parent directory exists
    const dir = dirname(targetPath);
    try { await Deno.mkdir(dir, { recursive: true }); } catch { /* exists */ }
    await Deno.writeTextFile(targetPath, example);
    console.log(`📝 Generated ${targetPath} from config.example.yml — edit it with your values`);
  } catch (err) {
    console.warn(`⚠️  Could not generate config: ${err}`);
  }
}

/**
 * Load and parse the YAML config file.
 * If the file does not exist, generates a default from config.example.yml.
 * Returns an empty object if neither file exists.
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
      await generateDefaultConfig(path);
      // Try loading the newly generated file
      try {
        const text = await Deno.readTextFile(path);
        const parsed = parse(text);
        if (parsed == null || typeof parsed !== 'object') return {};
        return parsed as YamlConfig;
      } catch {
        return {};
      }
    }
    throw new Error(`Failed to parse config file ${path}: ${err}`);
  }
}
