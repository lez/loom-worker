# Retry Mechanism with Exponential Back-off

## Overview

This feature adds robust retry logic with exponential back-off for critical operations that may fail due to network issues or temporary service unavailability. The goal is to ensure maximum reliability in uploading job results and publishing outcomes to users.

## Motivation

Currently, if Blossom uploads or result publishing fail, the job may fail without providing users their results or change tokens. This creates a poor user experience and potential loss of funds. By implementing retries with exponential back-off, we can handle transient failures gracefully.

## Scope

### Operations Requiring Retries

1. **Blossom Uploads** (stdout/stderr logs)
2. **Result Publishing** (Nostr Kind 5101 events)

### Retry Parameters

- **Max Retries**: 5 attempts
- **Delay Sequence**: 1s, 2s, 4s, 8s, 16s (exponential back-off)
- **Total Max Time**: 31 seconds across all retries

## Technical Design

### Retry Utility Function

Create a generic retry utility that can be used across different services:

```typescript
// src/utils/retry.ts

interface RetryOptions {
  maxRetries: number;
  delays: number[]; // in milliseconds
  onRetry?: (attempt: number, error: Error) => void;
}

async function withRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions
): Promise<T> {
  let lastError: Error;
  
  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error as Error;
      
      if (attempt < options.maxRetries) {
        const delay = options.delays[attempt] || options.delays[options.delays.length - 1];
        options.onRetry?.(attempt + 1, lastError);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  
  throw lastError!;
}

// Default retry configuration
export const DEFAULT_RETRY_CONFIG: RetryOptions = {
  maxRetries: 5,
  delays: [1000, 2000, 4000, 8000, 16000], // 1s, 2s, 4s, 8s, 16s
};
```

### Blossom Service Updates

Update [`src/blossom/service.ts`](src/blossom/service.ts) to use retry logic:

```typescript
import { withRetry, DEFAULT_RETRY_CONFIG } from '../utils/retry.ts';

async function uploadWithRetry(
  content: string,
  filename: string
): Promise<string> {
  return withRetry(
    async () => {
      // Existing upload logic
      return await this.upload(content, filename);
    },
    {
      ...DEFAULT_RETRY_CONFIG,
      onRetry: (attempt, error) => {
        console.warn(`Blossom upload retry ${attempt}/5 for ${filename}:`, error.message);
      }
    }
  );
}
```

### Nostr Service Updates

Update [`src/nostr/service.ts`](src/nostr/service.ts) to retry result publishing:

```typescript
import { withRetry, DEFAULT_RETRY_CONFIG } from '../utils/retry.ts';

async function publishResultWithRetry(
  jobId: string,
  result: JobResult
): Promise<void> {
  return withRetry(
    async () => {
      // Existing publish logic
      await this.publishResult(jobId, result);
    },
    {
      ...DEFAULT_RETRY_CONFIG,
      onRetry: (attempt, error) => {
        console.warn(`Result publish retry ${attempt}/5 for job ${jobId}:`, error.message);
      }
    }
  );
}
```

## Failure Handling

### Blossom Upload Failure

If Blossom uploads fail after all retries:

1. **Log the failure** with full error details
2. **Proceed to publish result** without log URLs
3. **Include error message** in the result event explaining upload failure
4. **Still return change tokens** to the user

Example result event structure on upload failure:

```typescript
{
  kind: 5101,
  tags: [
    ["request", jobRequestEventId],
    ["status", "failed"],
    ["error", "Internal error: Failed to upload job logs after 5 retry attempts"],
    // No stdout/stderr URLs
    ["change", changeToken] // Still include change
  ],
  content: "Job completed but log upload failed"
}
```

### Result Publishing Failure

If result publishing fails after all retries:

1. **Log the critical failure** locally
2. **Store result in database** for manual recovery
3. **Alert operator** via console/logs
4. **Attempt to publish status update** indicating internal error

The user's change tokens should still be created and stored locally for manual delivery if needed.

## Error Messages

### User-Facing Errors

- **Blossom Upload Failure**: `"Internal error: Failed to upload job output logs. Job completed successfully but logs are unavailable."`
- **Result Publishing Failure**: `"Internal error: Failed to publish job result. Please contact operator with job ID: {jobId}"`

### Operator Logs

- **Retry Attempts**: `"[RETRY] Attempt {n}/5 for {operation}: {error}"`
- **Final Failure**: `"[CRITICAL] {operation} failed after 5 retries for job {jobId}: {error}"`

## Implementation Steps

1. Create [`src/utils/retry.ts`](src/utils/retry.ts) with retry utility
2. Update [`src/blossom/service.ts`](src/blossom/service.ts) to use retry for uploads
3. Update [`src/nostr/service.ts`](src/nostr/service.ts) to use retry for result publishing
4. Update job processing flow in execution service to handle upload failures gracefully
5. Add comprehensive error logging
6. Update result event structure to handle missing log URLs
7. Add tests for retry logic and failure scenarios

## Testing Strategy

### Unit Tests

- Test retry utility with various failure scenarios
- Test exponential back-off timing
- Test max retry limit enforcement

### Integration Tests

- Simulate Blossom server failures
- Simulate Nostr relay failures
- Verify change tokens are still created on upload failure
- Verify result events are published without URLs on upload failure

### Manual Testing

- Test with actual network interruptions
- Verify operator logs are clear and actionable
- Verify user receives appropriate error messages

## Configuration

The retry behavior is hardcoded with the following parameters:

- Max attempts: 5 retries
- Delay sequence: 1s, 2s, 4s, 8s, 16s (exponential back-off)
- Total max time: 31 seconds

No configuration is needed as these values are fixed.

## Monitoring

Add metrics for:

- Number of retry attempts per operation
- Success rate after retries
- Operations that fail after all retries
- Average retry duration

## Future Enhancements

- Configurable retry strategies (linear, exponential, custom)
- Circuit breaker pattern for persistent failures
- Retry queue for deferred operations
- Webhook notifications for critical failures