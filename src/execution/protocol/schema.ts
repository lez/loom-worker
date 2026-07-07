/**
 * Loom Adapter Protocol — Shared message schema with runtime validation.
 *
 * This is the single source of truth for the wire protocol between the
 * Loom Worker and any execution adapter (Firecracker, Lima, Docker, shell).
 * Both sides must conform to these types.
 *
 * Protocol: line-delimited JSON over Unix domain sockets.
 * Each message is a JSON object followed by a newline (\n).
 *
 * Flow:
 *   Worker  → execute
 *   Adapter → started → (stdout | stderr)* → completed | error
 *
 * @see docs/adapter_protocol.md — human-readable wire specification
 * @see docs/execution_adapters.md — adapter architecture & authoring guide
 */

// ─────────────────────────────────────────────────────────────────────────────
// Field name constants — the wire format uses camelCase throughout.
// If you change these, update the Rust adapter's serde rename attributes too.
// ─────────────────────────────────────────────────────────────────────────────

export const TYPE = "type" as const;

// Message discriminant values
export const MSG_EXECUTE = "execute" as const;
export const MSG_STARTED = "started" as const;
export const MSG_STDOUT = "stdout" as const;
export const MSG_STDERR = "stderr" as const;
export const MSG_COMPLETED = "completed" as const;
export const MSG_ERROR = "error" as const;

// Field names (all camelCase — snake_case is a bug)
export const FIELD_EXIT_CODE = "exitCode" as const;
export const FIELD_DURATION = "duration" as const;
export const FIELD_DATA = "data" as const;
export const FIELD_ERROR = "error" as const;
export const FIELD_IDENTIFIER = "identifier" as const;
export const FIELD_CMD = "cmd" as const;
export const FIELD_ARGS = "args" as const;
export const FIELD_STDIN = "stdin" as const;
export const FIELD_ENV = "env" as const;

// ─────────────────────────────────────────────────────────────────────────────
// TypeScript interfaces — the canonical type definitions
// ─────────────────────────────────────────────────────────────────────────────

/** Worker → Adapter: Execute a command */
export interface ExecuteMessage {
  readonly type: typeof MSG_EXECUTE;
  readonly identifier: string;
  readonly cmd: string;
  readonly args: string[];
  readonly stdin: string;
  readonly env: Record<string, string>;
}

/** Adapter → Worker: Execution has started */
export interface StartedMessage {
  readonly type: typeof MSG_STARTED;
}

/** Adapter → Worker: stdout chunk (streamed) */
export interface StdoutMessage {
  readonly type: typeof MSG_STDOUT;
  readonly data: string;
}

/** Adapter → Worker: stderr chunk (streamed) */
export interface StderrMessage {
  readonly type: typeof MSG_STDERR;
  readonly data: string;
}

/** Adapter → Worker: Execution finished */
export interface CompletedMessage {
  readonly type: typeof MSG_COMPLETED;
  /** Process exit code (0 = success) — MUST be camelCase on the wire */
  readonly exitCode: number;
  /** Execution duration in seconds */
  readonly duration: number;
}

/** Adapter → Worker: Adapter-level failure (not a command failure) */
export interface ErrorMessage {
  readonly type: typeof MSG_ERROR;
  readonly error: string;
}

/** Union of all messages the Adapter can send to the Worker */
export type AdapterMessage =
  | StartedMessage
  | StdoutMessage
  | StderrMessage
  | CompletedMessage
  | ErrorMessage;

/** Union of all messages the Worker can send to the Adapter */
export type WorkerMessage = ExecuteMessage;

// ─────────────────────────────────────────────────────────────────────────────
// Type guards — runtime discrimination by `type` field
// ─────────────────────────────────────────────────────────────────────────────

export function isStarted(msg: AdapterMessage): msg is StartedMessage {
  return msg.type === MSG_STARTED;
}

export function isStdout(msg: AdapterMessage): msg is StdoutMessage {
  return msg.type === MSG_STDOUT;
}

export function isStderr(msg: AdapterMessage): msg is StderrMessage {
  return msg.type === MSG_STDERR;
}

export function isCompleted(msg: AdapterMessage): msg is CompletedMessage {
  return msg.type === MSG_COMPLETED;
}

export function isError(msg: AdapterMessage): msg is ErrorMessage {
  return msg.type === MSG_ERROR;
}

// ─────────────────────────────────────────────────────────────────────────────
// Runtime validation — parse and validate raw JSON strings
// ─────────────────────────────────────────────────────────────────────────────

export class ProtocolError extends Error {
  constructor(
    message: string,
    public readonly raw?: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

const VALID_ADAPTER_TYPES: ReadonlySet<string> = new Set([
  MSG_STARTED,
  MSG_STDOUT,
  MSG_STDERR,
  MSG_COMPLETED,
  MSG_ERROR,
]);

/**
 * Parse a raw JSON line into a validated AdapterMessage.
 *
 * Throws ProtocolError if:
 *   - JSON is malformed
 *   - `type` field is missing or unknown
 *   - Required fields for the message type are missing
 *   - Field names use snake_case instead of camelCase (common bug)
 */
export function parseAdapterMessage(line: string): AdapterMessage {
  let obj: Record<string, unknown>;

  try {
    obj = JSON.parse(line);
  } catch (e) {
    throw new ProtocolError(
      `Malformed JSON: ${(e as Error).message}`,
      line,
    );
  }

  const type = obj[TYPE];
  if (typeof type !== "string" || !VALID_ADAPTER_TYPES.has(type)) {
    throw new ProtocolError(
      `Unknown or missing 'type' field: ${JSON.stringify(type)}`,
      line,
    );
  }

  switch (type) {
    case MSG_STARTED:
      return { type: MSG_STARTED };

    case MSG_STDOUT:
      if (typeof obj[FIELD_DATA] !== "string") {
        throw new ProtocolError(
          `stdout message missing 'data' field`,
          line,
        );
      }
      return { type: MSG_STDOUT, data: obj[FIELD_DATA] };

    case MSG_STDERR:
      if (typeof obj[FIELD_DATA] !== "string") {
        throw new ProtocolError(
          `stderr message missing 'data' field`,
          line,
        );
      }
      return { type: MSG_STDERR, data: obj[FIELD_DATA] };

    case MSG_COMPLETED: {
      // Check for snake_case bug (the #1 protocol regression)
      if ("exit_code" in obj && !(FIELD_EXIT_CODE in obj)) {
        throw new ProtocolError(
          `completed message uses snake_case 'exit_code' — must be camelCase 'exitCode'`,
          line,
        );
      }
      const exitCode = obj[FIELD_EXIT_CODE];
      const duration = obj[FIELD_DURATION];
      if (typeof exitCode !== "number") {
        throw new ProtocolError(
          `completed message missing 'exitCode' (number)`,
          line,
        );
      }
      if (typeof duration !== "number") {
        throw new ProtocolError(
          `completed message missing 'duration' (number)`,
          line,
        );
      }
      return { type: MSG_COMPLETED, exitCode, duration };
    }

    case MSG_ERROR:
      if (typeof obj[FIELD_ERROR] !== "string") {
        throw new ProtocolError(
          `error message missing 'error' field`,
          line,
        );
      }
      return { type: MSG_ERROR, error: obj[FIELD_ERROR] };

    default:
      // Unreachable due to VALID_ADAPTER_TYPES check above
      throw new ProtocolError(`Unhandled message type: ${type}`, line);
  }
}

/**
 * Parse a raw JSON line into a validated ExecuteMessage.
 * Used by adapters to parse incoming worker requests.
 */
export function parseWorkerMessage(line: string): ExecuteMessage {
  let obj: Record<string, unknown>;

  try {
    obj = JSON.parse(line);
  } catch (e) {
    throw new ProtocolError(
      `Malformed JSON: ${(e as Error).message}`,
      line,
    );
  }

  if (obj[TYPE] !== MSG_EXECUTE) {
    throw new ProtocolError(
      `Expected 'execute' message, got '${obj[TYPE]}'`,
      line,
    );
  }

  const required: (typeof FIELD_IDENTIFIER | typeof FIELD_CMD | typeof FIELD_ARGS | typeof FIELD_STDIN | typeof FIELD_ENV)[] = [
    FIELD_IDENTIFIER,
    FIELD_CMD,
    FIELD_ARGS,
    FIELD_STDIN,
    FIELD_ENV,
  ];

  for (const field of required) {
    if (!(field in obj)) {
      throw new ProtocolError(
        `execute message missing '${field}'`,
        line,
      );
    }
  }

  if (!Array.isArray(obj[FIELD_ARGS])) {
    throw new ProtocolError(`execute 'args' must be an array`, line);
  }

  if (typeof obj[FIELD_ENV] !== "object" || obj[FIELD_ENV] === null) {
    throw new ProtocolError(`execute 'env' must be an object`, line);
  }

  return {
    type: MSG_EXECUTE,
    identifier: obj[FIELD_IDENTIFIER] as string,
    cmd: obj[FIELD_CMD] as string,
    args: obj[FIELD_ARGS] as string[],
    stdin: obj[FIELD_STDIN] as string,
    env: obj[FIELD_ENV] as Record<string, string>,
  };
}

/**
 * Serialize a message for the wire (JSON + newline).
 * Use on both sides.
 */
export function serializeMessage(msg: WorkerMessage | AdapterMessage): string {
  return JSON.stringify(msg) + "\n";
}
