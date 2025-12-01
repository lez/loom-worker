![Loom](./loom-logo.png)

# Loom Worker

*Weaving Your Threads, Together.*

A Deno-based worker implementation for the Loom protocol - a decentralized generic compute marketplace built on Nostr.

## Overview

Loom Worker enables you to offer compute resources and earn sats by executing commands for clients over the Nostr network. It features:

- **Pluggable Execution Backends**: Shell, Docker, VMs, or custom implementations
- **Cashu Payment Integration**: Automatic payment validation and change generation
- **Blossom File Storage**: Decentralized stdout/stderr storage
- **Real-time Status Updates**: Live job progress via Nostr events
- **Access Control**: Optional NIP-51 whitelist support
- **Resource Management**: Concurrent job execution with queue management

## Motivation

Traditional compute platforms require centralized infrastructure and complex billing systems. Loom Worker provides a simple way to monetize spare compute capacity while maintaining full control over:

- Who can use your worker
- How much you charge
- Where jobs are executed

## Quick Start

### Prerequisites

- [Deno](https://deno.land/) 2.x or later
- A Nostr keypair (nsec format)
- A Cashu mint URL
- A Blossom server for file uploads

### Installation

```bash
# Clone the repository
git clone https://github.com/loomprotocol/loom-worker
cd loom-worker

# Copy environment template
cp .env.example .env

# Edit configuration
nano .env
```

### Configuration

Edit `.env` with your settings:

```bash
# Nostr Configuration
NOSTR_PRIVATE_KEY=nsec1...
NOSTR_RELAYS=wss://relay.damus.io,wss://relay.nostr.band

# Cashu Configuration  
CASHU_MINT_URL=https://mint.example.com

# Blossom Configuration
BLOSSOM_SERVER_URL=https://blossom.example.com
BLOSSOM_AUTH_KEY=your_auth_key

# Worker Configuration
MAX_CONCURRENT_JOBS=3
MIN_JOB_DURATION=10
MAX_JOB_DURATION=3600
PRICE_PER_SECOND=10
PRICE_UNIT=sat

# Optional: Whitelist (NIP-51 list naddr)
WHITELIST=naddr1...
```

### Running

```bash
# Run with all permissions
deno run --allow-all main.ts

# Or use the task
deno task start
```

## Architecture

### Execution Backends

Loom Worker uses a pluggable execution system. The default shell backend executes commands directly, but you can implement custom backends:

```typescript
import { ExecutionBackend, ExecutionResult } from "./src/execution/interface.ts";

class CustomBackend implements ExecutionBackend {
  async execute(
    cmd: string,
    args: string[],
    stdin: string,
    env: Record<string, string>,
    timeoutSeconds: number
  ): Promise<ExecutionResult> {
    // Your custom execution logic
    return {
      exitCode: 0,
      stdout: "output",
      stderr: "",
      duration: 10
    };
  }
  
  async isAvailable(): Promise<boolean> {
    return true;
  }
  
  getName(): string {
    return "custom";
  }
}
```

### Job Lifecycle

1. **Advertisement**: Worker publishes Kind 10100 event with capabilities
2. **Job Request**: Client publishes Kind 5100 event with command and payment
3. **Validation**: Worker validates payment and checks whitelist
4. **Queueing**: Job added to queue if worker is busy
5. **Execution**: Command executed with timeout enforcement
6. **Status Updates**: Kind 30100 events published during execution
7. **Result Upload**: Stdout/stderr uploaded to Blossom
8. **Result Publication**: Kind 5101 event with results and change token

### Payment Flow

1. Client prepays based on desired timeout: `payment = timeout * price_per_second`
2. Worker validates Cashu token is pubkey-locked and sufficient
3. After execution, unused payment returned: `change = payment - (duration * price_per_second)`
4. Change token is pubkey-locked to client

## Configuration Options

### Worker Settings

- `MAX_CONCURRENT_JOBS`: Maximum simultaneous job executions
- `MIN_JOB_DURATION`: Minimum billable seconds
- `MAX_JOB_DURATION`: Maximum allowed execution time
- `PRICE_PER_SECOND`: Rate in specified unit
- `PRICE_UNIT`: Currency unit (sat, msat, etc.)

### Security

- `WHITELIST`: NIP-51 list naddr for access control
- Execution isolation via backend implementation
- Resource limits enforced by backend
- Payment validation before execution

## Development

```bash
# Run tests
deno test --allow-all

# Format code
deno fmt

# Lint code
deno lint

# Type check
deno check main.ts
```

## Protocol

Loom Worker implements the [Loom Protocol Specification](https://github.com/loomprotocol/loom-protocol).

### Event Kinds

- **10100**: Worker Advertisement (published on startup)
- **5100**: Job Request (subscribed)
- **30100**: Job Status Update (published during execution)
- **5101**: Job Result (published on completion)
- **5102**: Job Cancellation (subscribed)

## Troubleshooting

### Worker not receiving jobs

- Check NOSTR_RELAYS are accessible
- Verify NOSTR_PRIVATE_KEY is valid nsec format
- Ensure worker advertisement is being published

### Payment validation failing

- Verify CASHU_MINT_URL matches client's mint
- Check token is pubkey-locked to worker
- Ensure payment amount covers minimum duration

### Jobs timing out

- Increase MAX_JOB_DURATION if needed
- Check execution backend is working
- Monitor system resources

## Contributing

Contributions welcome! Please:

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Submit a pull request

## License

GPLv3 License - see [LICENSE](./LICENSE) for details

## Resources

- [Loom Protocol](https://github.com/loomprotocol/loom-protocol)
- [Loom Site](https://github.com/loomprotocol/loom-site)
- [Nostr Protocol](https://github.com/nostr-protocol/nips)
- [Cashu Protocol](https://github.com/cashubtc/nuts)
- [Blossom Protocol](https://github.com/hzrd149/blossom)

---

**Status**: Active Development

**Version**: 0.1.0

**Last Updated**: 2025-12-01