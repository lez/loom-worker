# Execution Adapters

## Overview

Loom Worker uses a **pluggable execution adapter architecture** that allows operators to customize how jobs are executed without modifying the worker's source code. The worker handles all business logic (Nostr, Cashu, Blossom, timeouts, queueing) and delegates the actual command execution to a simple external adapter service.

Adapters are **simple execution engines** that:
- Accept a command to execute
- Stream stdout/stderr in real-time
- Return the exit code when done
- That's it - no scheduling, no timeouts, no progress tracking

Communication happens via **Unix domain sockets** for fast, reliable local IPC that supports long-running jobs (hours/days).

## Architecture

```
┌──────────────────────────────────────────────────────────┐
│ Loom Worker (Smart)                                      │
│  • Nostr event handling                                  │
│  • Cashu payment processing                              │
│  • Job queue management                                  │
│  • Timeout enforcement (kills adapter if needed)        │
│  • Blossom uploads                                       │
│                                                          │
│  Config: EXECUTION_ADAPTER=unix:///tmp/loom-adapter.sock│
└────────────────────┬─────────────────────────────────────┘
                     │
                     │ Unix Domain Socket
                     │ Line-delimited JSON
                     │
        ┌────────────┴────────────┬────────────────────────┐
        │                         │                        │
        ▼                         ▼                        ▼
┌───────────────┐      ┌──────────────────┐    ┌─────────────────┐
│ Adapter       │      │ Adapter          │    │ Adapter         │
│               │      │                  │    │                 │
│ shell         │      │ multipass        │    │ docker          │
│ • exec cmd    │      │ • get VM         │    │ • get container │
│ • stream logs │      │ • exec in VM     │    │ • exec in it    │
│ • return code │      │ • stream logs    │    │ • stream logs   │
│               │      │ • return code    │    │ • return code   │
│               │      │ • cleanup VM     │    │ • cleanup       │
└───────────────┘      └──────────────────┘    └─────────────────┘
```

## Communication Protocol

### Canonical Schema

The protocol types, field names, and runtime validators are defined in
[`src/execution/protocol/schema.ts`](../src/execution/protocol/schema.ts).
This is the **single source of truth** — both the worker and adapter
implementations must conform to it.

Tests in [`src/execution/protocol/schema_test.ts`](../src/execution/protocol/schema_test.ts)
enforce the wire format contract and catch common bugs (snake_case vs
camelCase, missing fields, malformed JSON).

For the standalone wire specification — message catalog, field types,
validation rules, and worker/adapter responsibilities — see
[Adapter Protocol](./adapter_protocol.md).

### Socket Location

Default: `/tmp/loom-adapter.sock`

Configurable: `EXECUTION_ADAPTER=unix:///path/to/socket.sock`

### Message Format

**Line-delimited JSON** (newline-separated):

Each message is a single JSON object followed by a newline (`\n`):

```
JSON.stringify(message) + "\n"
```

JSON automatically escapes newlines in string data as `\n`, so there's no ambiguity:

```json
{"type":"stdout","data":"line1\nline2\n"}
```

Becomes on the wire:
```
{"type":"stdout","data":"line1\\nline2\\n"}\n
```

This is simple to implement and debug while handling all text output correctly.

Future versions of this software should support more efficient ways of streaming.

### Protocol Flow

```
Worker                          Adapter
  │                               │
  ├─ Connect to socket ──────────>│
  │                               │
  ├─ {"type":"execute",...}\n ───>│
  │                               │
  │<─ {"type":"started"}\n ───────┤
  │<─ {"type":"stdout",...}\n ────┤  (streaming)
  │<─ {"type":"stderr",...}\n ────┤  (streaming)
  │<─ {"type":"stdout",...}\n ────┤  (streaming)
  │<─ {"type":"completed",...}\n ─┤  (final)
  │                               │
  ├─ Close connection ───────────>│
```

## Message Types

### Worker → Adapter

#### Execute Command

```typescript
{
  "type": "execute",
  "identifier": "abc123",
  "cmd": "python3",
  "args": ["script.py", "--verbose"],
  "stdin": "input data\nmore data",
  "env": {
    "API_KEY": "secret123",
    "DEBUG": "true"
  }
}
```

The `identifier` field is a unique job identifier provided by the worker. Adapters can use it for logging, resource naming (e.g., VM names), or tracking.

### Adapter → Worker

#### Started

Sent immediately when execution begins.

```typescript
{
  "type": "started"
}
```

#### Stdout Chunk

Sent whenever stdout data is available (real-time streaming).

```typescript
{
  "type": "stdout",
  "data": "Processing item 450...\n"
}
```

#### Stderr Chunk

Sent whenever stderr data is available (real-time streaming).

```typescript
{
  "type": "stderr",
  "data": "Warning: deprecated API\n"
}
```

#### Completed

Sent when command finishes (success or failure).

```typescript
{
  "type": "completed",
  "exitCode": 0,
  "duration": 10800  // seconds
}
```

#### Error

Sent if adapter itself fails (not the command).

```typescript
{
  "type": "error",
  "error": "Failed to launch VM: multipass not found"
}
```

## Adapter Requirements

Adapters MUST:

1. **Listen on Unix socket** - Accept connections on configured socket path
2. **Parse execute message** - Read line-delimited JSON from socket
3. **Execute command** - Run `cmd` with `args`, pipe `stdin`, set `env`
4. **Stream output** - Send `stdout`/`stderr` messages as data arrives
5. **Return exit code** - Send `completed` message when done
6. **Handle errors** - Send `error` message if adapter fails
7. **Clean up** - Always cleanup resources (VMs, containers, temp files)

Adapters MUST NOT:

- Track job IDs (worker handles that)
- Enforce timeouts (worker kills the connection)
- Queue jobs (worker handles queueing)
- Report progress/status (just stream logs)
- Persist state (stateless per connection)

### Timeout Handling

The **worker** enforces timeouts by:
1. Starting a timer when it sends `execute`
2. Killing the socket connection when timeout expires
3. The adapter should detect connection close and kill the running command

The adapter doesn't need to know about timeouts at all.

### Error Handling

If the adapter can't execute the command (e.g., VM launch fails):
1. Send `error` message with details
2. Close the connection

If the command itself fails (non-zero exit code):
1. Stream stdout/stderr as normal
2. Send `completed` with the actual exit code

### Resource Management

The adapter is responsible for:
- Acquiring resources (VM, container, etc.)
- Executing the command in that resource
- Cleaning up the resource when done

The adapter can maintain internal pools (hot VMs, etc.) but the worker doesn't know or care.

## Configuration

### Worker Configuration

```bash
# Use built-in shell execution (no external adapter)
# EXECUTION_ADAPTER not set

# Use adapter via Unix domain socket
EXECUTION_ADAPTER=unix:///tmp/loom-adapter.sock
```

### Adapter Configuration

Each adapter configures itself via environment variables:

**loom-adapter-multipass:**
```bash
ADAPTER_SOCKET=/tmp/loom-adapter.sock
MULTIPASS_IMAGE=loom-worker-v1
MULTIPASS_CPUS=2
MULTIPASS_MEM=2G
MULTIPASS_DISK=10G

# Optional: internal pool management
VM_POOL_SIZE=3
VM_POOL_MAX_AGE=3600
```

The worker doesn't know about these - they're internal to the adapter.

## Worker Behavior

### Startup

1. Check if `EXECUTION_ADAPTER` is set
2. If set, verify socket exists and is connectable
3. If not connectable, exit with error

### Job Execution

1. Worker receives job request (Kind 5100)
2. Worker validates payment, whitelist, etc.
3. Worker adds job to internal queue
4. When ready to execute:
   - Connect to adapter socket
   - Send `execute` message
   - Start timeout timer
   - Stream stdout/stderr chunks (buffer them)
   - Wait for `completed` or `error`
   - If timeout expires: close connection, treat as failure
5. Upload buffered stdout/stderr to Blossom
6. Publish result event (Kind 5101)

### Timeout Enforcement

Worker enforces timeout by:
1. Starting timer when sending `execute`
2. If timer expires before `completed`:
   - Close socket connection
   - Treat job as failed with timeout error
   - Append to stderr: `"\n[Process killed: exceeded maximum execution time]"`

The adapter should detect connection close and kill the running command.

## Creating a Custom Adapter

### Minimal Example (Deno)

```typescript
// main.ts
const SOCKET_PATH = Deno.env.get("ADAPTER_SOCKET") || "/tmp/loom-adapter.sock";

async function handleConnection(conn: Deno.Conn) {
  const reader = conn.readable.getReader();
  const writer = conn.writable.getWriter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  
  const send = async (msg: any) => {
    await writer.write(encoder.encode(JSON.stringify(msg) + "\n"));
  };
  
  try {
    // Read execute message
    const { value } = await reader.read();
    const line = decoder.decode(value!).trim();
    const message = JSON.parse(line);
    
    if (message.type !== "execute") {
      await send({ type: "error", error: "Expected execute message" });
      return;
    }
    
    const { identifier, cmd, args, stdin, env } = message;
    
    // Send started
    await send({ type: "started" });
    
    const startTime = Date.now();
    
    // Execute command
    const command = new Deno.Command(cmd, {
      args,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      env,
    });
    
    const process = command.spawn();
    
    // Write stdin
    if (stdin) {
      const stdinWriter = process.stdin.getWriter();
      await stdinWriter.write(encoder.encode(stdin));
      await stdinWriter.close();
    } else {
      process.stdin.close();
    }
    
    // Stream stdout
    (async () => {
      const stdoutReader = process.stdout.getReader();
      while (true) {
        const { done, value } = await stdoutReader.read();
        if (done) break;
        await send({ type: "stdout", data: decoder.decode(value) });
      }
    })();
    
    // Stream stderr
    (async () => {
      const stderrReader = process.stderr.getReader();
      while (true) {
        const { done, value } = await stderrReader.read();
        if (done) break;
        await send({ type: "stderr", data: decoder.decode(value) });
      }
    })();
    
    // Wait for completion
    const { code } = await process.status;
    const duration = Math.floor((Date.now() - startTime) / 1000);
    
    // Send completed
    await send({ type: "completed", exitCode: code, duration });
    
  } catch (error) {
    await send({ type: "error", error: error.message });
  } finally {
    try { conn.close(); } catch {}
  }
}

// Start server
console.log(`[adapter] Starting on ${SOCKET_PATH}`);

try { await Deno.remove(SOCKET_PATH); } catch {}

const listener = Deno.listen({ path: SOCKET_PATH, transport: "unix" });

for await (const conn of listener) {
  handleConnection(conn);
}
```

### Running

```bash
# Start adapter
ADAPTER_SOCKET=/tmp/loom-adapter.sock deno run --allow-all main.ts

# Start worker
EXECUTION_ADAPTER=unix:///tmp/loom-adapter.sock loom-worker
```

### Testing

```bash
# Test with netcat
echo '{"type":"execute","identifier":"test1","cmd":"echo","args":["hello"],"stdin":"","env":{}}' | nc -U /tmp/loom-adapter.sock

# Expected output:
# {"type":"started"}
# {"type":"stdout","data":"hello\n"}
# {"type":"completed","exitCode":0,"duration":0}
```

## Available Adapters

### loom-adapter-shell

**Purpose**: Execute commands directly on host

**Socket**: `/tmp/loom-adapter-shell.sock`

**Behavior**: Direct `Deno.Command` execution

### loom-adapter-multipass

**Purpose**: Execute commands in Multipass VMs

**Socket**: `/tmp/loom-adapter-multipass.sock`

**Behavior**:
1. Get VM from pool (or launch new one)
2. Execute `multipass exec <vm> -- env ... cmd args` with stdin
3. Stream stdout/stderr from multipass
4. Return exit code
5. Return VM to pool (or delete it)

**Internal pool management** (worker doesn't know):
- Pre-launch VMs on startup
- Reuse VMs across connections
- Recycle old VMs in background

## Deployment

### Systemd Service

```ini
[Unit]
Description=Loom Multipass Adapter
After=network.target

[Service]
Type=simple
User=loom
Environment="ADAPTER_SOCKET=/tmp/loom-adapter.sock"
Environment="MULTIPASS_IMAGE=loom-worker-v1"
Environment="VM_POOL_SIZE=3"
ExecStart=/usr/local/bin/loom-adapter-multipass
Restart=always

[Install]
WantedBy=multi-user.target
```

## Best Practices

### For Adapter Developers

1. **Keep it simple** - Just execute and stream, nothing more
2. **Stream immediately** - Don't buffer, send chunks as they arrive
3. **Handle connection close** - Kill running command if worker disconnects
4. **Clean up always** - Use try/finally for resource cleanup
5. **Log to stderr** - Adapter's own logs go to stderr (not the socket)
6. **One connection = one job** - Stateless per connection
7. **Pool internally** - If you want pooling, do it inside the adapter

### For Operators

1. **Start simple** - Use built-in shell execution first
2. **Test adapters** - Validate with netcat before using with worker
3. **Monitor socket** - Check socket file exists and has correct permissions
4. **Run as service** - Use systemd to manage adapter lifecycle
5. **Watch logs** - Monitor adapter stderr for issues

## Troubleshooting

### Socket doesn't exist
```
Error: Failed to connect to adapter socket
```
**Solution**: Start the adapter service

### Permission denied
```
Error: Permission denied: /tmp/loom-adapter.sock
```
**Solution**: Check socket file permissions

### No output streaming
```
Warning: No output received from adapter
```
**Solution**: Ensure adapter sends `stdout`/`stderr` messages immediately

### Job hangs forever
```
Warning: Job running longer than expected
```
**Solution**: Worker will kill it when timeout expires, adapter should detect connection close

## See Also

- [Project Overview](./project_overview.md)
- [Technical Overview](./technical_overview.md)
- [Deployment Guide](../DEPLOYMENT.md)