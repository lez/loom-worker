![Loom](./loom-logo.png)

# Loom Worker

*Weaving Your Threads, Together.*

A Deno-based worker implementation for the Loom protocol - a decentralized generic compute marketplace built on Nostr.

## Overview

Loom Worker enables you to offer compute resources and earn sats by executing commands for clients over the Nostr network. It features:

- **Adapter-based Execution**: All jobs run in an external adapter over a Unix domain socket (Docker, VM, nix shell, or custom) — the worker itself never executes commands locally
- **Cashu Payment Integration**: Multi-mint support with per-mint pricing and automatic change
- **Automatic Payouts**: Operator earnings via Lightning or Cashu NIP-17 DMs
- **Blossom File Storage**: Decentralized stdout/stderr storage
- **Real-time Status Updates**: Live job progress via Nostr events
- **Access Control**: Optional NIP-51 whitelist support
- **Resource Management**: Concurrent job execution with queue management

## Quick Start

### Prerequisites

- [Deno](https://deno.land/) 2.x or later
- A Nostr keypair (nsec or hex format)
- One or more Cashu mint URLs
- An execution adapter (see [Execution Adapters](#execution-adapters))
 
### Installation

```bash
git clone https://github.com/loomprotocol/loom-worker
cd loom-worker

# Copy configuration template
cp config.example.yml data/config.yml

# Edit configuration
nano data/config.yml
```

### Configuration

Loom Worker is configured entirely by a YAML config file — there are no environment-variable overrides. By default it loads `./data/config.yml`; set `LOOM_CONFIG=/path/to/your.yml` to point at a different file (this only chooses the file location, not any setting).

```yaml
nostr:
  private_key: nsec1...
  relays:
    - wss://relay.damus.io
    - wss://relay.primal.net
    - wss://nos.lol

worker:
  name: My Loom Worker
  description: "2vcpu, 4gb ram, 25gb nvme. Running docker, nix & act"
  # architecture, cpu, ram, disk are auto-detected from the VM (not configured)
  max_concurrent_jobs: 3
  min_duration: 20               # seconds — minimum billable time per job
  max_duration: 7200             # seconds — hard cap on job runtime
  # geohash: u4pruydqqvj        # optional: advertise approximate location

whitelist:                       # who may use the worker at all (these users pay)
  enabled: true
  event_id: naddr1...            # naddr/nevent of the NIP-51 list
  advertise_event_id: false      # opt-in: publish the list naddr so users can check membership

freelist:                        # npubs that run jobs free of charge (no payment)
  enabled: false
  event_id: naddr1...            # naddr/nevent of the NIP-51 list
  advertise_event_id: false      # opt-in: publish the list naddr so users can check membership

pricing:
  metric: second                 # billing unit, applied globally

mints:
  - url: https://mint.minibits.cash/Bitcoin
    price: 0.1                   # sats per second
    payout_enabled: true
    payout_threshold: 1000       # sats before auto-payout triggers
    supports_lightning: true

payout:
  lightning_address: you@getalby.com
  # operator_creq: creqA...     # alternative: receive earnings as Cashu via NIP-17 DM
  fee_wiggle_percent: 2.0        # % reserved as buffer for lightning fees

blossom:
  servers:
    - https://cdn.hzrd149.com

# Software is auto-detected in the VM at startup — no manual list.
# Optionally pin the tool set with `tool_detection:` (see docs/tool_detection.md).

execution:
  default_shell: bash            # advertised to clients as the default shell
  # adapter: unix:///tmp/loom/adapter.sock   # execution adapter socket (default: /tmp/loom/adapter.sock)
```

See `config.example.yml` for a fully commented template, and
[`docs/tool_detection.md`](docs/tool_detection.md) for how software is detected.

### Running

```bash
# Run directly
deno task start

# Development mode (auto-reload)
deno task dev
```

## Architecture

### Execution Adapters

Loom Worker delegates job execution to an external adapter process via Unix domain socket (`/tmp/loom/adapter.sock` by default). This decouples the worker from any specific runtime — the adapter handles the actual execution in Docker, a VM, nix shell, or anything else.

**An adapter is required.** The worker performs no local command execution of its own — earlier versions shipped a built-in shell backend, but that has been removed. On startup the worker blocks (logging `⏳ Waiting for adapter socket…`) until the adapter socket is available, and it also probes the adapter to auto-detect installed tools for its advertisement (see [`docs/tool_detection.md`](docs/tool_detection.md)).

The adapter protocol uses line-delimited JSON:

1. Worker sends an `execute` message with `identifier`, `cmd`, `args`, `stdin`, and `env`
2. Adapter streams back `started`, `stdout`, `stderr`, and `completed` (or `error`) messages

Set `execution.adapter: unix:///path/to/socket` in the config to use a custom socket path.

See `docs/execution_adapters.md` for the full protocol specification.

### Job Flow

1. **Advertisement**: Worker publishes capabilities (software, pricing, location, whitelist policy) as a kind 10100 event
2. **Job Request**: Customer submits a kind 5100 event with command, ENV variables, and Cashu payment
3. **Validation**: Worker checks whitelist and redeems payment token
4. **Execution**: Command sent to execution adapter via Unix socket
5. **Result**: Stdout/stderr uploaded to Blossom, change token returned in kind 5101 result event

### Payment Model

- **Prepayment**: Customer pays upfront based on estimated execution time
- **Per-mint pricing**: Each mint has its own `price` (sats per metric unit)
- **Time-based billing**: `cost = price × execution_time`
- **Change**: Unused payment returned as Cashu token
- **Auto-payout**: When a mint balance exceeds `payout_threshold`, earnings are sent to the operator via Lightning or Cashu NIP-17 DM
- **Contribution**: A small portion (4.2%) of each payout supports Loom's ongoing development; the operator receives the remainder

## Event Kinds

- **0**: Worker Profile (metadata) — published on startup to outbox + indexers
- **10002**: Relay List (NIP-65 inbox/outbox) — published on startup
- **10063**: Blossom Server List (BUD-03) — published on startup
- **10100**: Worker Advertisement
- **5100**: Job Request
- **30100**: Job Status Update
- **5101**: Job Result / Cancellation

### Relays (inbox / outbox)

The worker follows the NIP-65 mailbox model, configured with two relay lists:
`nostr.inbox` (read — where clients send job requests and DMs) and `nostr.outbox`
(write — where the worker publishes advertisements and results). A relay in both
lists is advertised as read+write; `nostr.relays` is a shorthand meaning both.
The set is published as a kind 10002 relay list on startup, and a kind 10063 list
announces the Blossom servers where job logs are stored.

On startup the worker also publishes its **profile** (kind 0). Job **results** and
DMs are delivered to the requester's own NIP-65 **inbox** relays (looked up via the
`indexer_relays`) unioned with the worker's outbox, so clients receive them even on
a different relay set. The worker's profile and relay list are broadcast to the
indexer relays too, for discovery.

## Access lists (whitelist & freelist)

Two independent NIP-51 pubkey lists control access and pricing:

- **whitelist** — who may use the worker at all. When enabled, only listed pubkeys can submit jobs, and they pay the advertised price.
- **freelist** — npubs that run jobs free of charge. A freelist member is always allowed (even if not on the whitelist) and may omit payment; jobs without a payment token are free. Any request carrying a payment token is treated as a paid request (token redeemed, change returned), even for freelist members.

Payment config (`pricing`, `mints`, `payout`) is always required — paying users still pay regardless of the freelist. To run a purely free community worker, put everyone on the freelist and disable the whitelist.

The advertisement always carries `is_whitelisted` (true/false) so clients know whether access is gated. Each list's `naddr` is only advertised when the operator sets `advertise_event_id: true`, letting users check their own membership.

## Security

### Whitelist / Freelist

- Whitelist enabled by default
- Uses NIP-51 lists for access control and free-tier membership
- `is_whitelisted` is advertised; list `naddr`s are advertised only when opted in
- Real-time updates via Nostr subscription
- Only whitelisted (or freelisted) pubkeys can submit jobs

### Payment Validation

- Cashu tokens redeemed before execution
- Insufficient payments rejected immediately
- Change calculated and returned automatically

### Resource Limits

- Maximum concurrent jobs configurable
- Minimum/maximum duration limits
- Queue depth monitoring

## Development

### Project Structure

```
loom-worker/
├── main.ts                 # Worker entry point
├── config.example.yml      # Configuration template
├── src/
│   ├── config/            # YAML + env configuration loader
│   ├── types/             # TypeScript types
│   ├── execution/         # Execution adapter client
│   ├── nostr/             # Nostr service
│   ├── cashu/             # Cashu wallet + SQLite adapter
│   ├── blossom/           # File storage
│   ├── payout/            # Lightning & Cashu payout system
│   ├── database/          # SQLite persistence
│   ├── whitelist/         # Access control
│   └── utils/             # Shared utilities
├── docs/                  # Protocol specs and design docs
└── deno.json              # Deno configuration
```

### Writing a Custom Execution Adapter

1. Listen on a Unix domain socket
2. Accept connections and read line-delimited JSON messages
3. Execute the requested command and stream stdout/stderr back
4. Send a `completed` or `error` message when done

See `docs/execution_adapters.md` for the message format and protocol details.

## License

MIT

## Support

For issues and questions, contact via Nostr using the protocol repository.
