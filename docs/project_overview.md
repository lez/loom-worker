# Loom Worker - Project Overview

## Purpose

Loom Worker is a compute worker node for the Loom generic compute marketplace. It advertises available compute resources on the Nostr network, accepts job requests from clients, executes arbitrary commands in a controlled environment, and returns results with automatic payment handling.

## What It Does

Loom Worker provides compute-as-a-service by:

1. **Advertising Capabilities** - Broadcasts available software, pricing, capacity, and whitelist policy to the Nostr network
2. **Accepting Jobs** - Receives and validates job requests with Cashu payment verification, or free of charge for freelisted pubkeys
3. **Executing Commands** - Runs arbitrary commands with stdin, arguments, and environment variables
4. **Managing Resources** - Enforces execution time limits from payment amount, or `MAX_DURATION` for free jobs
5. **Returning Results** - Uploads output logs to Blossom and publishes results to Nostr
6. **Handling Payments** - Redeems prepayments and issues change tokens for unused compute time

## Key Features

- **Decentralized Operation** - No central coordination; operates autonomously on Nostr
- **Flexible Execution** - Pluggable backend system (shell, Docker, VMs, etc.)
- **Pay-Per-Second Billing** - Charges only for actual execution time with minimum duration
- **Free Tier** - A separate freelist of npubs that run jobs free of charge alongside paying users
- **Automatic Change** - Returns unused funds as Cashu tokens
- **Whitelist Support** - Optional pubkey whitelisting for access control
- **Real-Time Status** - Publishes live status updates during job execution
- **Queue Management** - Handles concurrent jobs with configurable capacity limits

## Operator Experience

Operators deploy Loom Worker by:

1. Configuring worker identity (Nostr private key)
2. Setting pricing (sats per second) and capacity limits
3. Specifying available software and capabilities
4. Connecting to Cashu mint(s) for payment handling
5. Optionally enabling whitelist for access control
6. Running the worker daemon to start accepting jobs

The worker then operates autonomously, advertising itself, accepting jobs, executing commands, and handling all payment flows automatically.

## Use Cases

- **On-Demand Compute** - Provide compute resources for arbitrary workloads
- **CI/CD Services** - Run build, test, and deployment pipelines
- **Data Processing** - Execute data transformation and analysis scripts
- **Batch Jobs** - Process queued tasks with automatic scaling
- **Specialized Software** - Offer access to specific tools or environments

## Target Operators

- Infrastructure providers wanting to monetize spare compute capacity
- Developers offering specialized compute environments
- Organizations providing internal compute services
- Anyone wanting to participate in decentralized compute marketplace

## Technology Foundation

Built with Deno runtime and communicates through:
- **Nostr** - For job discovery, status updates, and result publishing
- **Cashu** - For payment redemption and change token creation
- **Blossom** - For uploading job output logs

The worker runs as a long-lived daemon process that maintains persistent connections to Nostr relays and continuously monitors for job requests.