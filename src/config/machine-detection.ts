/**
 * Machine spec detection — probes the VM for architecture, RAM, and disk.
 *
 * Same approach as tool-detection.ts: build one POSIX `sh` script, run it in the
 * VM via the ordinary `execute` message, parse the tab-delimited output. No
 * custom protocol; the adapter stays a dumb execution engine.
 *
 * NOTE: values reflect what the VM *sees*. If the adapter cgroup-caps the VM,
 * RAM here is the host-visible `MemTotal`, which can exceed the enforced limit.
 * CPU count uses `nproc` (honours affinity) but is capped by the cgroup v2 CPU
 * quota when one is set, so a throttled VM reports its real limit.
 */

const SEP = "\t";

// Values follow the Kubernetes resource.Quantity convention so clients can parse
// them with existing tooling: cpu as whole cores, memory/disk with the binary
// `Gi` suffix (1024-based).
export interface MachineSpecs {
  /** OCI/Go platform, e.g. "linux/amd64" */
  arch?: string;
  /** Logical CPUs as whole cores (cgroup-quota-capped when applicable), e.g. "8" */
  cpu?: string;
  /** Total RAM as a k8s quantity, e.g. "12Gi" */
  ram?: string;
  /** Root filesystem size as a k8s quantity, e.g. "25Gi" */
  disk?: string;
}

/**
 * Build a POSIX shell script that prints machine specs as tab-delimited
 * `key\tvalue` lines: `arch`, `cpu`, `mem_kb`, `disk_kb`. Missing sources
 * simply print nothing for that key.
 */
export function buildMachineScript(): string {
  return [
    `printf 'arch\\t%s/%s\\n' "$(uname -s)" "$(uname -m)"`,
    `awk '/^MemTotal:/ { print "mem_kb\\t" $2 }' /proc/meminfo 2>/dev/null`,
    `df -Pk / 2>/dev/null | awk 'NR==2 { print "disk_kb\\t" $2 }'`,
    // CPU: logical count (nproc honours affinity), then cap by the cgroup v2
    // quota (cpu.max = "quota period"; "max" = uncapped) if that is lower.
    `cpus=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)`,
    `if [ -r /sys/fs/cgroup/cpu.max ]; then read q p < /sys/fs/cgroup/cpu.max; if [ "$q" != "max" ] && [ "0$p" -gt 0 ] 2>/dev/null; then cq=$((q / p)); [ "$cq" -ge 1 ] && [ "$cq" -lt "\${cpus:-99999}" ] && cpus=$cq; fi; fi`,
    `[ -n "$cpus" ] && printf 'cpu\\t%s\\n' "$cpus"`,
  ].join("\n") + "\n";
}

/**
 * Normalize `uname -s`/`uname -m` to the OCI / Go `os/arch` convention
 * (e.g. "Linux/x86_64" → "linux/amd64"), matching Docker `--platform`,
 * containerd, and `GOOS/GOARCH`. Unknown machines fall through lowercased.
 */
export function normalizeArch(raw: string): string {
  const [osRaw, machineRaw] = raw.includes("/") ? raw.split("/", 2) : ["", raw];
  const os = osRaw.trim().toLowerCase();
  const m = machineRaw.trim().toLowerCase();
  const ARCH: Record<string, string> = {
    x86_64: "amd64",
    amd64: "amd64",
    aarch64: "arm64",
    arm64: "arm64",
    armv7l: "arm",
    armv7: "arm",
    armv6l: "arm",
    arm: "arm",
    i686: "386",
    i386: "386",
    x86: "386",
    riscv64: "riscv64",
    ppc64le: "ppc64le",
    s390x: "s390x",
  };
  const arch = ARCH[m] ?? m;
  return os ? `${os}/${arch}` : arch;
}

/** Convert a KiB string to a k8s binary quantity ("12Gi"), or undefined. */
function kibToGiB(kib: string): string | undefined {
  const n = Number(kib);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const gib = Math.round(n / 1024 / 1024);
  return gib > 0 ? `${gib}Gi` : undefined;
}

/** Parse the machine script's stdout into MachineSpecs. */
export function parseMachineSpecs(stdout: string): MachineSpecs {
  const specs: MachineSpecs = {};
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const [key, value] = line.split(SEP);
    if (!value) continue;
    switch (key) {
      case "arch":
        specs.arch = normalizeArch(value);
        break;
      case "cpu": {
        const n = Number(value);
        if (Number.isFinite(n) && n > 0) specs.cpu = String(Math.floor(n));
        break;
      }
      case "mem_kb":
        specs.ram = kibToGiB(value);
        break;
      case "disk_kb":
        specs.disk = kibToGiB(value);
        break;
    }
  }
  return specs;
}
