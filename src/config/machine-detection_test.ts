/**
 * Tests for machine spec detection: script generation and output parsing.
 */
import { assertEquals, assert } from "jsr:@std/assert";
import { buildMachineScript, parseMachineSpecs, normalizeArch } from "./machine-detection.ts";

Deno.test("normalizeArch: maps to OCI/Go os/arch", () => {
  assertEquals(normalizeArch("Linux/x86_64"), "linux/amd64");
  assertEquals(normalizeArch("Linux/aarch64"), "linux/arm64");
  assertEquals(normalizeArch("Darwin/arm64"), "darwin/arm64");
  assertEquals(normalizeArch("Linux/armv7l"), "linux/arm");
  assertEquals(normalizeArch("Linux/i686"), "linux/386");
});

Deno.test("normalizeArch: unknown machine falls through lowercased", () => {
  assertEquals(normalizeArch("Linux/sparc64"), "linux/sparc64");
});

Deno.test("buildMachineScript: probes arch, cpu, mem, disk", () => {
  const s = buildMachineScript();
  assert(s.includes("uname -s"));
  assert(s.includes("uname -m"));
  assert(s.includes("nproc"));
  assert(s.includes("cpu.max"));
  assert(s.includes("/proc/meminfo"));
  assert(s.includes("df -Pk /"));
});

Deno.test("parseMachineSpecs: parses arch, cpu, ram (GiB), disk (GiB)", () => {
  const stdout = [
    "arch\tLinux/x86_64",
    "cpu\t8",
    "mem_kb\t12582912", // 12 GiB
    "disk_kb\t26214400", // 25 GiB
  ].join("\n") + "\n";
  const specs = parseMachineSpecs(stdout);
  assertEquals(specs.arch, "linux/amd64");
  assertEquals(specs.cpu, "8");
  assertEquals(specs.ram, "12Gi");
  assertEquals(specs.disk, "25Gi");
});

Deno.test("parseMachineSpecs: cpu non-positive ignored", () => {
  assertEquals(parseMachineSpecs("cpu\t0\n").cpu, undefined);
  assertEquals(parseMachineSpecs("cpu\tx\n").cpu, undefined);
});

Deno.test("parseMachineSpecs: rounds RAM to nearest GiB (k8s quantity)", () => {
  // 16273916 KiB ≈ 15.52 GiB → 16Gi
  const specs = parseMachineSpecs("mem_kb\t16273916\n");
  assertEquals(specs.ram, "16Gi");
});

Deno.test("parseMachineSpecs: aarch64 arch normalized", () => {
  assertEquals(parseMachineSpecs("arch\tLinux/aarch64\n").arch, "linux/arm64");
});

Deno.test("parseMachineSpecs: missing keys stay undefined", () => {
  const specs = parseMachineSpecs("arch\tLinux/x86_64\n");
  assertEquals(specs.arch, "linux/amd64");
  assertEquals(specs.ram, undefined);
  assertEquals(specs.disk, undefined);
});

Deno.test("parseMachineSpecs: non-positive / garbage values ignored", () => {
  const specs = parseMachineSpecs("mem_kb\t0\ndisk_kb\tnotanumber\n");
  assertEquals(specs.ram, undefined);
  assertEquals(specs.disk, undefined);
});

Deno.test("parseMachineSpecs: empty output", () => {
  const specs = parseMachineSpecs("");
  assertEquals(specs.arch, undefined);
  assertEquals(specs.ram, undefined);
  assertEquals(specs.disk, undefined);
});
