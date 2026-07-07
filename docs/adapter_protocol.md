# Loom Adapter Protocol

Canonical wire specification for communication between the **Loom Worker** and
any **execution adapter** (shell, Lima, Multipass, Firecracker, Docker, …).

This document is the human-readable companion to the machine-enforced schema in
[`src/execution/protocol/schema.ts`](../src/execution/protocol/schema.ts). The
schema is the single source of truth; if the two ever disagree, the schema wins
and this document is the bug. The contract tests in
[`src/execution/protocol/schema_test.ts`](../src/execution/protocol/schema_test.ts)
pin every rule stated here.

## Transport

- **Medium:** Unix domain socket.
- **Framing:** line-delimited JSON. Each message is a single JSON object
  serialized with no embedded raw newlines, followed by one `\n`:

  ```
  JSON.stringify(message) + "\n"
  ```

- `JSON.stringify` escapes newlines inside string fields as `\n`, so message
  boundaries are unambiguous. Example — the logical message
  `{"type":"stdout","data":"line1\nline2\n"}` appears on the wire as:

  ```
  {"type":"stdout","data":"line1\nline2\n"}\n
  ```

- **One connection = one job.** The worker opens a connection, sends exactly one
  `execute`, consumes the adapter's stream, and closes. Adapters are stateless
  per connection.

## Flow

```
Worker                          Adapter
  │                               │
  ├─ connect ────────────────────>│
  ├─ execute ────────────────────>│
  │                               │
  │<──────────────── started ─────┤
  │<──────────────── stdout ──────┤  ┐
  │<──────────────── stderr ──────┤  ├─ zero or more, interleaved, streamed
  │<──────────────── stdout ──────┤  ┘
  │<─────── completed | error ────┤  (terminal)
  │                               │
  ├─ close ──────────────────────>│
```

Formally:

```
Worker  → execute
Adapter → started → (stdout | stderr)* → (completed | error)
```

`started` is optional in practice — the worker counts it but does not require
it. Exactly one terminal message (`completed` or `error`) is expected; the
worker also tolerates the connection closing without one (treated as failure).

## Field-name contract

**All field names are camelCase on the wire.** `snake_case` is a bug — most
notably `exit_code`, a historical regression from a Rust adapter using default
serde naming. The worker's validator explicitly rejects a `completed` message
carrying `exit_code` instead of `exitCode`.

If you change any field name, update every adapter implementation (including
Rust `serde` `rename` attributes) and the schema constants together.

## Messages: Worker → Adapter

### `execute`

Sole message the worker sends. Instructs the adapter to run a command.

| Field        | Type                      | Notes                                             |
| ------------ | ------------------------- | ------------------------------------------------- |
| `type`       | `"execute"`               | Discriminant.                                     |
| `identifier` | `string`                  | Unique job id. Adapters may use it for logs/naming. |
| `cmd`        | `string`                  | Executable to run.                                |
| `args`       | `string[]`                | Arguments. Must be an array (may be empty).       |
| `stdin`      | `string`                  | Data piped to the process stdin (may be empty).   |
| `env`        | `Record<string, string>`  | Environment variables. Must be an object.         |

```json
{
  "type": "execute",
  "identifier": "abc123",
  "cmd": "python3",
  "args": ["script.py", "--verbose"],
  "stdin": "input data\nmore data",
  "env": { "API_KEY": "secret123", "DEBUG": "true" }
}
```

Validation (`parseWorkerMessage`): `type` must equal `execute`; all five fields
must be present; `args` must be an array; `env` must be a non-null object.

## Messages: Adapter → Worker

### `started`

Sent once when execution begins. Carries no payload. Optional.

```json
{ "type": "started" }
```

### `stdout`

A chunk of process stdout, streamed as it arrives.

| Field  | Type       | Notes                    |
| ------ | ---------- | ------------------------ |
| `type` | `"stdout"` | Discriminant.            |
| `data` | `string`   | Required. UTF-8 chunk.   |

```json
{ "type": "stdout", "data": "Processing item 450...\n" }
```

### `stderr`

A chunk of process stderr, streamed as it arrives. Same shape as `stdout`.

```json
{ "type": "stderr", "data": "Warning: deprecated API\n" }
```

### `completed`

Terminal. The command finished (success **or** non-zero exit).

| Field      | Type          | Notes                                          |
| ---------- | ------------- | ---------------------------------------------- |
| `type`     | `"completed"` | Discriminant.                                  |
| `exitCode` | `number`      | Required. Process exit code (0 = success). camelCase. |
| `duration` | `number`      | Required. Execution time in **seconds**.       |

```json
{ "type": "completed", "exitCode": 0, "duration": 10800 }
```

Validation (`parseAdapterMessage`): rejects `exit_code`; requires both
`exitCode` and `duration` to be numbers.

### `error`

Terminal. The **adapter itself** failed (e.g. VM launch failed) — distinct from
a command that ran and exited non-zero (that is `completed`).

| Field   | Type      | Notes                       |
| ------- | --------- | --------------------------- |
| `type`  | `"error"` | Discriminant.               |
| `error` | `string`  | Required. Failure message.  |

```json
{ "type": "error", "error": "Failed to launch VM: multipass not found" }
```

The worker maps this to exit code `1` with `Adapter error: <error>` on stderr.

## Validation & error tolerance

The worker validates every inbound line through `parseAdapterMessage` before
acting on it. Failure modes and behavior:

- **Malformed JSON, unknown/missing `type`, missing required field, or
  `snake_case` field** → the line raises a `ProtocolError`. The worker logs it
  (with a truncated raw preview) and **skips that single line**, then keeps
  reading. One bad message does not abort the job.
- **Blank lines** are ignored.
- **Connection closes before a terminal message** → job treated as failed with
  `Adapter connection closed unexpectedly`.

Adapters should validate incoming `execute` messages with `parseWorkerMessage`
and reply with an `error` message (not a crash) on bad input.

## Responsibilities

The worker owns all policy; the adapter is a dumb execution engine.

| Concern             | Owner   | Notes                                                          |
| ------------------- | ------- | -------------------------------------------------------------- |
| Timeouts            | Worker  | Arms a timer, **closes the socket** on expiry. Adapter must detect close and kill the command. Adapters do not implement timeouts. |
| Payment / whitelist | Worker  | Adapter never sees Nostr/Cashu.                                |
| Job queueing        | Worker  | Adapter runs one job per connection.                           |
| Output buffering    | Worker  | Adapter streams immediately; worker aggregates for Blossom.    |
| Resource lifecycle  | Adapter | Acquire/pool/cleanup VMs or containers. Worker is unaware.     |
| Exit code           | Adapter | Reported via `completed.exitCode`.                             |

On timeout the worker returns exit code `124` and appends
`[Process killed: exceeded maximum execution time of <n>s]` to stderr.

## Quick manual test

```bash
echo '{"type":"execute","identifier":"test1","cmd":"echo","args":["hello"],"stdin":"","env":{}}' \
  | nc -U /tmp/loom-adapter.sock

# Expected:
# {"type":"started"}
# {"type":"stdout","data":"hello\n"}
# {"type":"completed","exitCode":0,"duration":0}
```

## See also

- [`src/execution/protocol/schema.ts`](../src/execution/protocol/schema.ts) — canonical types + validators
- [`src/execution/protocol/schema_test.ts`](../src/execution/protocol/schema_test.ts) — contract tests
- [Execution Adapters](./execution_adapters.md) — full adapter architecture & authoring guide
