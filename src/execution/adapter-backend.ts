import { ExecutionBackend, ExecutionResult } from "./interface.ts";
import {
  type AdapterMessage,
  type ExecuteMessage,
  type CompletedMessage,
  type ErrorMessage,
  parseAdapterMessage,
  serializeMessage,
  ProtocolError,
  isCompleted,
  isError,
  isStdout,
  isStderr,
} from "./protocol/mod.ts";
import { LineReader, writeLine } from "./protocol/mod.ts";

/**
 * Execution backend that delegates to an external adapter service via Unix domain socket.
 *
 * Uses the shared protocol schema (src/execution/protocol/) for type safety
 * and runtime validation. Both the worker and adapter implementations must
 * conform to the same schema — see protocol/schema.ts for the canonical types.
 *
 * @see docs/execution_adapters.md
 */
export class AdapterExecutionBackend implements ExecutionBackend {
  private socketPath: string;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const conn = await Deno.connect({
        path: this.socketPath,
        transport: "unix",
      });
      conn.close();
      return true;
    } catch {
      return false;
    }
  }

  getName(): string {
    return `adapter:${this.socketPath}`;
  }

  async execute(
    identifier: string,
    cmd: string,
    args: string[],
    stdin: string,
    env: Record<string, string>,
    maxExecutionSeconds: number,
  ): Promise<ExecutionResult> {
    const startTime = Date.now();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let timedOut = false;

    try {
      const conn = await Deno.connect({
        path: this.socketPath,
        transport: "unix",
      });

      const reader = new LineReader(conn);

      // Send execute message using the shared serializer
      const executeMsg: ExecuteMessage = {
        type: "execute",
        identifier,
        cmd,
        args,
        stdin,
        env,
      };
      await writeLine(conn, serializeMessage(executeMsg).trimEnd());

      // Set up timeout — worker enforces this, not the adapter
      const timeoutMs = maxExecutionSeconds * 1000;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        try { conn.close(); } catch { /* ignore */ }
      }, timeoutMs);

      try {
        let messageCount = 0;

        while (true) {
          const line = await reader.readLine();

          if (line === null) {
            // Connection closed without completion message
            console.log(
              `   ⚠️  Connection closed after ${messageCount} messages (no completion received)`,
            );
            break;
          }

          if (line.trim() === "") continue;

          // Use the shared parser with runtime validation
          let message: AdapterMessage;
          try {
            message = parseAdapterMessage(line);
          } catch (e) {
            if (e instanceof ProtocolError) {
              console.error(`   ⚠️  Protocol error: ${e.message}`);
              if (e.raw) console.error(`      Raw: ${e.raw.slice(0, 200)}`);
              // Don't crash on a single bad message — skip and continue
              continue;
            }
            throw e;
          }

          messageCount++;

          if (isStdout(message)) {
            stdoutChunks.push(message.data);
            if (messageCount % 10 === 0) {
              await new Promise((r) => setTimeout(r, 0));
            }
          } else if (isStderr(message)) {
            stderrChunks.push(message.data);
            if (messageCount % 10 === 0) {
              await new Promise((r) => setTimeout(r, 0));
            }
          } else if (isCompleted(message)) {
            clearTimeout(timeoutId);
            console.log(
              `   ✓ Received completion message (exit=${message.exitCode}, duration=${message.duration}s)`,
            );
            conn.close();
            return {
              exitCode: message.exitCode,
              stdout: stdoutChunks.join(""),
              stderr: stderrChunks.join(""),
              duration: message.duration,
            };
          } else if (isError(message)) {
            clearTimeout(timeoutId);
            conn.close();
            return {
              exitCode: 1,
              stdout: stdoutChunks.join(""),
              stderr: `Adapter error: ${message.error}`,
              duration: Math.floor((Date.now() - startTime) / 1000),
            };
          }
          // 'started' message: implicitly handled (we just count it)
        }

        // Connection closed without completion
        clearTimeout(timeoutId);

        if (timedOut) {
          return {
            exitCode: 124,
            stdout: stdoutChunks.join(""),
            stderr: stderrChunks.join("") +
              `\n\n[Process killed: exceeded maximum execution time of ${maxExecutionSeconds}s]`,
            duration: maxExecutionSeconds,
          };
        }

        return {
          exitCode: 1,
          stdout: stdoutChunks.join(""),
          stderr: stderrChunks.join("") + "\n\nAdapter connection closed unexpectedly",
          duration: Math.floor((Date.now() - startTime) / 1000),
        };
      } finally {
        clearTimeout(timeoutId);
        try { conn.close(); } catch { /* ignore */ }
      }
    } catch (error) {
      const duration = Math.floor((Date.now() - startTime) / 1000);

      if (timedOut) {
        return {
          exitCode: 124,
          stdout: stdoutChunks.join(""),
          stderr: stderrChunks.join("") +
            `\n\n[Process killed: exceeded maximum execution time of ${maxExecutionSeconds}s]`,
          duration: maxExecutionSeconds,
        };
      }

      return {
        exitCode: 1,
        stdout: stdoutChunks.join(""),
        stderr: `Failed to communicate with adapter: ${error}`,
        duration,
      };
    }
  }
}
