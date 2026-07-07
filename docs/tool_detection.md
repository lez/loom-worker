# Tool Detection

The worker advertises the software available to jobs (name, version, path). Instead
of hand-maintaining that list, it **auto-detects tools at startup** by probing the
VM and reading back real versions and paths.

## How it works

No custom protocol. On startup the worker:

1. Builds one POSIX `sh` script from the configured tool list.
2. Runs it in the first available VM via the ordinary `execute` message — the same
   path jobs use. The adapter needs no knowledge of tools; it stays a dumb execution
   engine (see [Execution Adapters](./execution_adapters.md)).
3. Parses the script's tab-delimited output and extracts each version with a
   preset or regex.
4. Feeds the result into the Kind 10100 advertisement.

For each tool the script does roughly:

```sh
if p=$(command -v 'python3' 2>/dev/null); then
  v=$(python3 --version 2>&1 | tr '\n\t' '  ')   # combine stdout+stderr, flatten to one line
  printf '%s\t%s\t%s\n' 'python3' "$p" "$v"
fi
```

- `command -v` finds the binary; a tool that isn't on `PATH` prints nothing and is
  silently omitted from the advertisement.
- Output is **flattened to a single line** (not just `head -n1`), so the version is
  found no matter which line it lands on — some CLIs emit a leading blank line or a
  banner before the version.
- The worker then runs a regex over that string to pull out the version.

Detection runs once at startup, right after the adapter socket appears. Because the
adapter's VM pool is often still warming at that moment (`Pool exhausted`), the worker
retries with backoff until a VM frees up, so a slow-starting pool doesn't leave the
advertisement with an empty software list.

## Configuration

`tool_detection` in `config.yml` is **optional**.

- **Omit it** → a sensible default set is probed (see [Defaults](#defaults)).
- **Set it** → your list **replaces** the defaults entirely. Include every tool you
  want detected.

Each entry needs only a `name`. Add an override when a tool doesn't print a plain
`X.Y.Z` in response to `<name> --version`:

| Field         | Purpose                                                                 | Default              |
| ------------- | ----------------------------------------------------------------------- | -------------------- |
| `name`        | Binary to locate with `command -v`                                      | — (required)         |
| `version_cmd` | Command that prints the version                                         | `<name> --version`   |
| `preset`      | Named version-shape regex (see below)                                   | `semver`             |
| `regex`       | Custom extraction; **first capture group** is the version. Overrides `preset`. | —              |

```yaml
tool_detection:
  - name: python3                      # "Python 3.12.3" → 3.12.3 (default semver)
  - name: node
  - name: go
    version_cmd: go version            # go has no --version flag; "go version go1.22.2 ..." → 1.22.2
  - name: jq
    regex: '(\d+\.\d+(?:\.\d+)?)'       # "jq-1.7.1" or older "jq-1.6" → captures either
  - name: nak
    preset: semver-v                   # keep the v: "nak version v0.19.7" → v0.19.7
```

### Presets

| Preset         | Matches            | Example in → out                          |
| -------------- | ------------------ | ----------------------------------------- |
| `semver`       | `X.Y.Z`            | `Python 3.12.3` → `3.12.3`                 |
| `semver-v`     | `vX.Y.Z`           | `v20.10.0` → `v20.10.0`                    |
| `double`       | `X.Y`              | `OpenSSL 3.0.13` → `3.0`                   |
| `git-describe` | `vX.Y.Z-N-gHASH`   | `v1.2.3-4-gabc123` → `v1.2.3-4-gabc123`    |
| `raw`          | first token        | `nak 0.18.1` → `nak`                       |

The default `semver` matches `X.Y.Z` **anywhere** in the (flattened) output, which
covers the large majority of tools.

## Defaults

When `tool_detection` is absent, the worker probes:

`python3`, `node`, `npm`, `bash`, `go`*, `docker`, `git`, `jq`*, `curl`, `ffmpeg`,
`deno`, `bun`, `ngit`, `nak`, `act`, `socat`, `rustc`, `cargo`

Tools not installed are skipped. `go` and `jq` (`*`) carry built-in overrides because
their `--version` output doesn't follow the plain convention (`go version` subcommand;
`jq-X.Y` prefix). The list lives in [`src/config/tool-detection.ts`](../src/config/tool-detection.ts).

## Version shows as `unknown`

If a tool is found (has a path) but no version can be extracted, it's advertised with
`version: unknown`. Common causes:

- **Dev / source build.** A binary built without its version stamped reports a
  placeholder — e.g. `nak version debug` — which contains no `X.Y.Z`. This is honest:
  the tool really has no version string. Install a release build (or rebuild with the
  version ldflag) to get a real number.
- **Non-standard output.** The version is present but in a shape the preset misses —
  set a `preset` or `regex` override for that tool.

## Requirements

The VM must have a POSIX shell plus `command -v`, `printf`, and `tr` — all standard.
This is already implied by the worker running shell jobs there.

## See also

- [`src/config/tool-detection.ts`](../src/config/tool-detection.ts) — implementation
- [Execution Adapters](./execution_adapters.md) — the `execute` path detection rides on
- [`config.example.yml`](../config.example.yml) — commented `tool_detection` template
