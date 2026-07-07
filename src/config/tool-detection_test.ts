/**
 * Tests for tool detection: script generation, version extraction, parsing.
 */
import { assertEquals, assert } from "jsr:@std/assert";
import {
  buildDetectionScript,
  extractVersion,
  parseDetectionOutput,
  type ToolDetectionConfig,
  PRESET_REGEX,
  DEFAULT_TOOLS,
} from "./tool-detection.ts";

// ─────────────────────────────────────────────────────────────────────────────
// extractVersion — default preset is always "semver"
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("extractVersion: python3 semver (default)", () => {
  assertEquals(extractVersion("Python 3.12.3"), "3.12.3");
});

Deno.test("extractVersion: node --version → v20.10.0 (semver strips v)", () => {
  // Default preset is semver which matches digits, so v20.10.0 → 20.10.0
  assertEquals(extractVersion("v20.10.0"), "20.10.0");
});

Deno.test("extractVersion: node with semver-v preset keeps v prefix", () => {
  const config: ToolDetectionConfig = { name: "node", preset: "semver-v" };
  assertEquals(extractVersion("v20.10.0", config), "v20.10.0");
});

Deno.test("extractVersion: go version → go1.22.2 (default semver)", () => {
  assertEquals(extractVersion("go version go1.22.2 linux/amd64"), "1.22.2");
});

Deno.test("extractVersion: bash --version (multi-line output)", () => {
  const output =
    "GNU bash, version 5.1.16(1)-release\nCopyright (C) 2020 Free Software Foundation, Inc.";
  assertEquals(extractVersion(output), "5.1.16");
});

Deno.test("extractVersion: docker --version", () => {
  assertEquals(extractVersion("Docker version 24.0.7, build afdd53b"), "24.0.7");
});

Deno.test("extractVersion: custom regex", () => {
  const config: ToolDetectionConfig = {
    name: "custom-tool",
    regex: "revision (\\d+)",
  };
  assertEquals(extractVersion("custom-tool revision 42 build 99", config), "42");
});

Deno.test("extractVersion: preset double (major.minor only)", () => {
  const config: ToolDetectionConfig = { name: "openssl", preset: "double" };
  assertEquals(extractVersion("OpenSSL 3.0.13 30 Jan 2024", config), "3.0");
});

Deno.test("extractVersion: preset raw (first token)", () => {
  const config: ToolDetectionConfig = { name: "nak", preset: "raw" };
  assertEquals(extractVersion("nak 0.18.1", config), "nak");
});

Deno.test("extractVersion: empty output returns empty", () => {
  assertEquals(extractVersion(""), "");
});

Deno.test("extractVersion: no semver match returns empty", () => {
  assertEquals(extractVersion("no version here"), "");
});

// ─────────────────────────────────────────────────────────────────────────────
// buildDetectionScript — one POSIX sh script, no custom protocol
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("buildDetectionScript: probes each tool with command -v", () => {
  const script = buildDetectionScript([{ name: "python3" }, { name: "node" }]);
  assert(script.includes("command -v 'python3'"));
  assert(script.includes("command -v 'node'"));
});

Deno.test("buildDetectionScript: defaults version_cmd to <name> --version", () => {
  const script = buildDetectionScript([{ name: "python3" }]);
  assert(script.includes("python3 --version"));
});

Deno.test("buildDetectionScript: uses custom version_cmd when provided", () => {
  const script = buildDetectionScript([{ name: "go", version_cmd: "go version" }]);
  assert(script.includes("go version"));
  assert(!script.includes("go --version"));
});

Deno.test("buildDetectionScript: emits tab-delimited printf per tool", () => {
  const script = buildDetectionScript([{ name: "git" }]);
  // printf format with two literal tabs between three %s
  assert(script.includes("printf '%s\\t%s\\t%s\\n'"));
});

// ─────────────────────────────────────────────────────────────────────────────
// parseDetectionOutput — parse the script's tab-delimited stdout
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("parseDetectionOutput: parses installed tools", () => {
  const stdout = [
    "python3\t/usr/bin/python3\tPython 3.12.3",
    "node\t/usr/bin/node\tv20.10.0",
  ].join("\n") + "\n";
  const detected = parseDetectionOutput(stdout, [{ name: "python3" }, { name: "node" }]);
  assertEquals(detected.length, 2);
  assertEquals(detected[0], { name: "python3", version: "3.12.3", path: "/usr/bin/python3" });
  assertEquals(detected[1], { name: "node", version: "20.10.0", path: "/usr/bin/node" });
});

Deno.test("parseDetectionOutput: missing tools produce no line, so absent", () => {
  // rustc not installed → script printed nothing for it
  const stdout = "python3\t/usr/bin/python3\tPython 3.12.3\n";
  const detected = parseDetectionOutput(stdout, [{ name: "python3" }, { name: "rustc" }]);
  assertEquals(detected.length, 1);
  assertEquals(detected[0].name, "python3");
});

Deno.test("parseDetectionOutput: empty output", () => {
  assertEquals(parseDetectionOutput("", []).length, 0);
});

Deno.test("parseDetectionOutput: unknown version gets 'unknown'", () => {
  const stdout = "weird\t/usr/bin/weird\tsomething without a version\n";
  const detected = parseDetectionOutput(stdout, [{ name: "weird" }]);
  assertEquals(detected.length, 1);
  assertEquals(detected[0].version, "unknown");
});

Deno.test("parseDetectionOutput: applies per-tool preset", () => {
  const stdout = "node\t/usr/bin/node\tv20.10.0\n";
  const detected = parseDetectionOutput(stdout, [{ name: "node", preset: "semver-v" }]);
  assertEquals(detected[0].version, "v20.10.0");
});

Deno.test("parseDetectionOutput: skips blank and malformed lines", () => {
  const stdout = "\npython3\t/usr/bin/python3\tPython 3.12.3\ngarbage-no-tabs\n";
  const detected = parseDetectionOutput(stdout, [{ name: "python3" }]);
  assertEquals(detected.length, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// DEFAULT_TOOLS — sane defaults, no special cases
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("DEFAULT_TOOLS: includes common tools", () => {
  const names = DEFAULT_TOOLS.map((t) => t.name);
  assert(names.includes("python3"));
  assert(names.includes("node"));
  assert(names.includes("docker"));
  assert(names.includes("git"));
});

Deno.test("DEFAULT_TOOLS: go uses the `go version` subcommand, not --version", () => {
  const go = DEFAULT_TOOLS.find((t) => t.name === "go");
  assertEquals(go?.version_cmd, "go version");
  assertEquals(extractVersion("go version go1.22.2 linux/amd64", go), "1.22.2");
});

Deno.test("DEFAULT_TOOLS: jq override accepts 2- and 3-part versions", () => {
  const jq = DEFAULT_TOOLS.find((t) => t.name === "jq");
  assert(jq?.regex);
  assertEquals(extractVersion("jq-1.6", jq), "1.6");
  assertEquals(extractVersion("jq-1.7.1", jq), "1.7.1");
});

Deno.test("DEFAULT_TOOLS: tools without known quirks stay name-only", () => {
  const quirky = new Set(["go", "jq"]);
  for (const tool of DEFAULT_TOOLS) {
    if (quirky.has(tool.name)) continue;
    assertEquals(tool.version_cmd, undefined, `${tool.name} should not have version_cmd`);
    assertEquals(tool.preset, undefined, `${tool.name} should not have preset`);
    assertEquals(tool.regex, undefined, `${tool.name} should not have regex`);
  }
});

Deno.test("PRESET_REGEX: git-describe keeps the full describe string", () => {
  const m = "v1.2.3-4-gabc123".match(PRESET_REGEX["git-describe"]);
  assertEquals(m?.[1], "v1.2.3-4-gabc123");
});
