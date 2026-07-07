# Loom Worker - Technical Overview

## Architecture

Loom Worker is a Deno-based daemon that operates as an autonomous compute node in the Loom marketplace. It follows a service-oriented architecture with pluggable execution backends.

### Core Technologies

- **Deno** runtime with TypeScript
- **RxJS** for reactive event streams
- **SQLite** (via `@db/sqlite`) for local state management
- **Adapter-based execution** over a Unix domain socket (no local subprocess execution)

### Key Dependencies

- Custom Nostr client implementation for relay communication
- Cashu wallet integration for payment handling
- Blossom client for file uploads
- External execution adapter over a Unix domain socket (Docker, VM, nix shell, custom)

## Application Structure

### Services Layer

**Nostr Service** (`src/nostr/service.ts`)
- Manages relay connections and subscriptions
- Publishes worker advertisements (Kind 10100)
- Publishes job status updates (Kind 30100)
- Publishes job results (Kind 5101)
- Subscribes to job requests (Kind 5100)
- Handles event signing with worker's private key

**Cashu Service** (`src/cashu/service.ts`)
- Initializes wallet with configured mint(s)
- Redeems payment tokens from job requests
- Creates change tokens for unused compute time
- Manages token validation and verification

**Blossom Service** (`src/blossom/service.ts`)
- Uploads stdout/stderr logs as files
- Generates signed upload authorization
- Returns public URLs for log access

**Execution Service** (`src/execution/service.ts`)
- Delegates all execution to an external adapter over a Unix domain socket (no local execution)
- Blocks at startup until the adapter socket is available
- Enforces timeout limits based on payment
- Captures streamed stdout/stderr output
- Returns execution results (exit code, duration, output)

**Whitelist Service** (`src/whitelist/service.ts`)
- Manages optional pubkey whitelist
- Subscribes to whitelist events (Kind 30078)
- Validates job requests against whitelist
- Supports dynamic whitelist updates

**Database Service** (`src/database/service.ts`)
- SQLite-based persistence for job history
- Stores job metadata and execution results
- Provides query interface for historical data

### Execution Backend

**Adapter Backend** (`src/execution/adapter-backend.ts`)
- The only backend: connects to an external adapter over a Unix domain socket
- Sends an `execute` message (`cmd + args + stdin + env`) and streams back `stdout`/`stderr`/`completed`
- Worker-side timeout: closes the socket when the paid time is exceeded
- Speaks the line-delimited JSON protocol in `src/execution/protocol/` (see [Adapter Protocol](./adapter_protocol.md))

**Pluggable Interface** (`src/execution/interface.ts`)
- Defines the `ExecutionBackend` interface
- The actual runtime (Docker, VM, nix shell, Kubernetes, …) lives entirely in the external adapter, not the worker

## Data Flow

### Advertisement Flow

1. Worker starts and loads configuration
2. Auto-detects installed software by probing the VM (see [Tool Detection](./tool_detection.md))
3. Publishes Kind 10100 advertisement event with:
   - Worker name, description, architecture
   - `S` tags for each software (name, version, path)
   - `price` tags for each supported mint
   - `metric` tag (billing unit)
   - `is_whitelisted` to signal whether access is gated by a whitelist
   - `whitelist_event` / `freelist_event` references to the NIP-51 lists (only when the operator opts in via `advertise_event_id`)
   - Queue depth and capacity
4. Re-publishes advertisement periodically (every 5 minutes)

### Job Processing Flow

1. Subscribe to Kind 5100 job request events
2. Parse job request:
   - Extract `cmd`, `args`, `env` tags
   - Extract `payment` token (optional)
   - Extract stdin from content field
3. Validate whitelist (if enabled) — freelist members are always allowed
4. Redeem Cashu payment token (skipped for freelist members)
5. Calculate max execution time from payment amount, or use `MAX_DURATION` for freelist members
6. Add job to queue
7. Publish "queued" status (Kind 30100)
8. Execute command with timeout:
   - Run: `cmd args... < stdin` with env vars
   - Capture stdout/stderr
   - Monitor execution time
9. Upload logs to Blossom
10. Calculate actual cost and create change token when applicable
11. Publish "completed/failed" status (Kind 30100)
12. Publish result event (Kind 5101) with:
    - Exit code, duration
    - Blossom URLs for logs
    - Change token (if any)
    - Error message (if failed)

### Payment Flow

1. Receive Cashu token in job request
2. Verify token is valid and pubkey-locked
3. Redeem token to worker's wallet
4. Calculate billable duration (max of actual or minimum)
5. Calculate actual cost: `duration * price_per_second`
6. Calculate change: `paid_amount - actual_cost`
7. Create change token if change > 0
8. Include change token in result event

For a request from a pubkey on the **freelist**, payment is skipped entirely: the worker does not require a payment token, does not redeem Cashu tokens, and issues no change. The job runs up to `MAX_DURATION`. Payment configuration is still required for the worker as a whole, since non-freelist users pay normally.

## Configuration

All worker behavior is set in the YAML config file (`./data/config.yml`, or `LOOM_CONFIG` to point elsewhere). There are no environment-variable overrides. Key sections:

- **Identity** - `nostr.private_key` for worker identity
- **Pricing** - `mints[].price` (sats/second), `worker.min_duration`, `worker.max_duration`
- **Capacity** - `worker.max_concurrent_jobs`
- **Software** - auto-detected in the VM; optional `tool_detection:` list to pin the tool set
- **Payment** - `mints:` list of Cashu mints
- **Network** - `nostr.relays` for relay connections
- **Access Control** - `whitelist.enabled`, `whitelist.event_id`, `whitelist.advertise_event_id`
- **Free Tier** - `freelist.enabled`, `freelist.event_id`, `freelist.advertise_event_id`, `freelist.timeout`
- **Execution** - `execution.adapter` for a custom adapter socket

## Event Kinds Used

- **Kind 10100** - Worker advertisements (replaceable)
- **Kind 5100** - Job requests (ephemeral, subscribed)
- **Kind 30100** - Job status updates (parameterized replaceable)
- **Kind 5101** - Job results (ephemeral)
- **Kind 30078** - Whitelist events (parameterized replaceable)

## Security Features

- **Whitelist Control** - Optional pubkey-based access control
- **Payment Verification** - Validates Cashu tokens before execution
- **Timeout Enforcement** - Kills processes exceeding paid time
- **Isolated Execution** - Commands run inside the external adapter (VM/container isolation), never on the worker host
- **Token Locking** - Only accepts pubkey-locked payment tokens

## Execution Model

Jobs use a subprocess-style shape (similar to `Deno.Command`). The worker forwards it to the adapter, which runs it in its VM/container:

```typescript
// Job request specifies:
{
  cmd: "python3",
  args: ["script.py", "--verbose"],
  stdin: "input data",
  env: { "API_KEY": "secret" }
}

// Adapter executes (inside its runtime):
python3 script.py --verbose < stdin
// with environment variables set
```

This provides maximum flexibility for any command-line tool or script.

## Deployment

- Runs as a long-lived daemon process
- Requires Deno runtime
- Can be containerized with Docker
- Supports systemd service management
- Logs to stdout for monitoring
- Graceful shutdown handling

## Extensibility

Operators can customize:

- **Execution Backend** - Implement custom `ExecutionBackend` interface
- **Payment Handling** - Extend Cashu service for different mints
- **Access Control** - Implement custom whitelist logic
- **Monitoring** - Add custom metrics and logging
- **Resource Limits** - Adjust memory, CPU, disk constraints
