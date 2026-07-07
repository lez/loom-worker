/**
 * Tool Detection Service
 *
 * Auto-detects installed tools inside a VM on startup and extracts version
 * strings for the worker advertisement.
 *
 * No custom wire protocol: the worker builds one POSIX shell script from the
 * tool list and runs it via the ordinary `execute` message on the first
 * available VM. The adapter stays a dumb execution engine — it needs no
 * knowledge of tools. The script probes each tool with `command -v` and its
 * version command; the worker parses the tab-delimited output and applies a
 * preset/regex to pull out the version.
 *
 * Defaults:
 *   - version_cmd: "<name> --version"
 *   - preset: "semver" (matches X.Y.Z anywhere in output)
 *
 * Operators only need to specify a tool name. They override version_cmd or
 * preset for tools that don't follow the convention.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Presets — version extraction regex patterns
// ─────────────────────────────────────────────────────────────────────────────

export type VersionPreset =
  | "semver"       // X.Y.Z (default — matches anywhere in output)
  | "semver-v"     // vX.Y.Z (keeps the v prefix)
  | "double"       // X.Y (major.minor only)
  | "git-describe" // v1.2.3-4-gabc123
  | "raw";         // first token of output

/** Regex per preset. First capture group = version string. */
export const PRESET_REGEX: Record<VersionPreset, RegExp> = {
  semver: /(\d+\.\d+\.\d+)/,
  "semver-v": /(v\d+\.\d+\.\d+)/,
  double: /(\d+\.\d+)/,
  "git-describe": /(v?\d+\.\d+\.\d+(?:-\d+-g[a-f0-9]+)?)/,
  raw: /(\S+)/,
};

// ─────────────────────────────────────────────────────────────────────────────
// Config schema
// ─────────────────────────────────────────────────────────────────────────────

export interface ToolDetectionConfig {
  /** Tool name / binary to find with `command -v` */
  name: string;
  /** Command to get version output. Default: "<name> --version" */
  version_cmd?: string;
  /** Regex preset. Default: "semver" */
  preset?: VersionPreset;
  /** Custom regex — overrides preset. First capture group = version */
  regex?: string;
}

export interface DetectedSoftware {
  name: string;
  version: string;
  path: string;
}

// Field separator emitted by the detection script. Tab is safe: paths and
// version strings never legitimately contain one, and the script strips any.
const SEP = "\t";

// ─────────────────────────────────────────────────────────────────────────────
// Script generation — one POSIX sh script probing every tool in a single VM
// ─────────────────────────────────────────────────────────────────────────────

/** Resolve the version command for a config, applying the default. */
function versionCmd(config: ToolDetectionConfig): string {
  return config.version_cmd || `${config.name} --version`;
}

/**
 * Build a POSIX shell script that probes each configured tool and prints one
 * tab-delimited line per *installed* tool:
 *
 *   <name>\t<path>\t<first line of version output>
 *
 * Tools that aren't on PATH print nothing (filtered out downstream). Run this
 * via an ordinary `execute` message (`sh -c <script>`) — no custom protocol.
 */
export function buildDetectionScript(configs: ToolDetectionConfig[]): string {
  const blocks = configs.map((c) => {
    const name = c.name.replace(/'/g, `'\\''`); // safe single-quote for `command -v`
    // `\t` / `\n` below are backslash escapes for printf/tr to interpret at
    // runtime — they emit the real tab/newline that parseDetectionOutput splits on.
    return [
      `if p=$(command -v '${name}' 2>/dev/null); then`,
      // Combine stdout+stderr (many tools print --version to stderr) and flatten
      // every line to a single space-separated string. Flattening (vs `head -n1`)
      // means the version is found no matter which line it's on — some CLIs emit
      // a leading blank line or a banner before the version. tr also removes the
      // tab/newline that would otherwise break our field-delimited output line.
      `  v=$(${versionCmd(c)} 2>&1 | tr '\\n\\t' '  ')`,
      `  printf '%s\\t%s\\t%s\\n' '${name}' "$p" "$v"`,
      `fi`,
    ].join("\n");
  });
  return blocks.join("\n") + "\n";
}

// ─────────────────────────────────────────────────────────────────────────────
// Output parsing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract a version string from raw tool output.
 * Uses the config's custom regex if provided, otherwise the preset
 * (default: "semver"). Returns "" when nothing matches.
 */
export function extractVersion(
  output: string,
  config?: ToolDetectionConfig,
): string {
  if (!output) return "";

  if (config?.regex) {
    const match = output.match(new RegExp(config.regex));
    return match?.[1] || "";
  }

  const preset = config?.preset || "semver";
  const match = output.match(PRESET_REGEX[preset]);
  return match?.[1] || "";
}

/**
 * Parse the detection script's stdout into DetectedSoftware[].
 * Each non-empty line is `<name>\t<path>\t<version-output>`; the version is
 * extracted per the tool's config. Missing tools produced no line, so the
 * result contains only what's actually installed.
 */
export function parseDetectionOutput(
  stdout: string,
  configs: ToolDetectionConfig[],
): DetectedSoftware[] {
  const configMap = new Map(configs.map((c) => [c.name, c]));
  const detected: DetectedSoftware[] = [];

  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;

    const [name, path, ...rest] = line.split(SEP);
    if (!name || !path) continue;

    const output = rest.join(SEP);
    const version = extractVersion(output, configMap.get(name));

    detected.push({ name, path, version: version || "unknown" });
  }

  return detected;
}

// ─────────────────────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Default tools to detect when no tool_detection config is specified.
 * Mostly name-only (defaults handle them); a few carry an override for tools
 * whose --version doesn't follow the plain "<name> --version → X.Y.Z" convention.
 * Tools not present in the VM are silently filtered out.
 */
export const DEFAULT_TOOLS: ToolDetectionConfig[] = [
  { name: "python3" },
  { name: "node" },
  { name: "npm" },
  { name: "bash" },
  // Go has no --version flag; the version lives behind the `go version` subcommand.
  { name: "go", version_cmd: "go version" },
  { name: "docker" },
  { name: "git" },
  // jq prints "jq-1.7.1" or, on older builds, a 2-part "jq-1.6" — accept both.
  { name: "jq", regex: "(\\d+\\.\\d+(?:\\.\\d+)?)" },
  { name: "curl" },
  { name: "ffmpeg" },
  { name: "deno" },
  { name: "bun" },
  { name: "ngit" },
  { name: "nak" },
  { name: "act" },
  { name: "socat" },
  { name: "rustc" },
  { name: "cargo" },
];
