import { ExecutionBackend, ExecutionResult } from "./interface.ts";

/**
 * Adapter message types for the protocol
 */
interface ExecuteMessage {
  type: "execute";
  identifier: string;
  cmd: string;
  args: string[];
  stdin: string;
  env: Record<string, string>;
}

interface StartedMessage {
  type: "started";
}

interface StdoutMessage {
  type: "stdout";
  data: string;
}

interface StderrMessage {
  type: "stderr";
  data: string;
}

interface CompletedMessage {
  type: "completed";
  exitCode: number;
  duration: number;
}

interface ErrorMessage {
  type: "error";
  error: string;
}

type AdapterMessage =
  | StartedMessage
  | StdoutMessage
  | StderrMessage
  | CompletedMessage
  | ErrorMessage;

/**
 * Execution backend that delegates to an external adapter service via Unix domain socket
 * Follows the adapter protocol documented in docs/execution_adapters.md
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
      // Try to connect to the socket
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
    maxExecutionSeconds: number
  ): Promise<ExecutionResult> {
    const startTime = Date.now();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let exitCode = 1;
    let duration = 0;
    let timedOut = false;

    try{
      // Connect to adapter socket
      const conn = await Deno.connect({
        path: this.socketPath,
        transport: "unix",
      });

      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      // Helper to send line-delimited JSON
      const send = async (msg: ExecuteMessage) => {
        const line = JSON.stringify(msg) + "\n";
        await conn.write(encoder.encode(line));
      };

      // Helper to read line-delimited JSON with larger buffer to handle high-volume output
      let buffer = "";
      const receive = async (): Promise<AdapterMessage | null> => {
        // CRITICAL: Check buffer for an existing complete line BEFORE reading more data.
        // The adapter sends started + stdout + completed in rapid succession after job
        // completion. Without this check, all messages arrive in one read, only the first
        // line is returned, and subsequent receive() calls block on conn.read() while
        // complete messages sit unprocessed in the buffer.
        const existingNewline = buffer.indexOf("\n");
        if (existingNewline >= 0) {
          const line = buffer.slice(0, existingNewline);
          buffer = buffer.slice(existingNewline + 1);
          if (line.trim()) {
            return JSON.parse(line);
          }
        }

        while (true) {
          // Use 64KB buffer instead of 4KB to reduce backpressure on high-volume output
          const chunk = new Uint8Array(65536);
          const n = await conn.read(chunk);

          if (n === null) {
            // Connection closed — process any remaining buffered lines
            if (buffer.trim()) {
              const lines = buffer.trim().split("\n");
              const first = lines[0];
              buffer = lines.slice(1).join("\n");
              if (first.trim()) {
                try {
                  return JSON.parse(first);
                } catch {
                  return null;
                }
              }
            }
            return null;
          }

          buffer += decoder.decode(chunk.subarray(0, n));

          const newlineIndex = buffer.indexOf("\n");
          if (newlineIndex >= 0) {
            const line = buffer.slice(0, newlineIndex);
            buffer = buffer.slice(newlineIndex + 1);

            if (line.trim()) {
              return JSON.parse(line);
            }
          }
        }
      };

      // Set up timeout
      const timeoutMs = maxExecutionSeconds * 1000;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        try {
          conn.close();
        } catch {
          // Ignore close errors
        }
      }, timeoutMs);

      try {
        // Send execute message
        await send({
          type: "execute",
          identifier,
          cmd,
          args,
          stdin,
          env,
        });

        // Read responses
        let started = false;
        let messageCount = 0;
        while (true) {
          const message = await receive();
          
          if (!message) {
            // Connection closed without completion message
            console.log(`   ⚠️  Connection closed after ${messageCount} messages (no completion received)`);
            break;
          }

          messageCount++;

          switch (message.type) {
            case "started":
              started = true;
              console.log(`   ✓ Adapter started execution`);
              break;

            case "stdout":
              stdoutChunks.push(message.data);
              // Yield to event loop every 10 messages to prevent blocking
              if (messageCount % 10 === 0) {
                await new Promise(resolve => setTimeout(resolve, 0));
              }
              break;

            case "stderr":
              stderrChunks.push(message.data);
              // Yield to event loop every 10 messages to prevent blocking
              if (messageCount % 10 === 0) {
                await new Promise(resolve => setTimeout(resolve, 0));
              }
              break;

            case "completed":
              exitCode = message.exitCode;
              duration = message.duration;
              clearTimeout(timeoutId);
              console.log(`   ✓ Received completion message (exit=${exitCode}, duration=${duration}s)`);
              conn.close();
              
              return {
                exitCode,
                stdout: stdoutChunks.join(""),
                stderr: stderrChunks.join(""),
                duration,
              };

            case "error":
              clearTimeout(timeoutId);
              conn.close();
              
              return {
                exitCode: 1,
                stdout: stdoutChunks.join(""),
                stderr: `Adapter error: ${message.error}`,
                duration: Math.floor((Date.now() - startTime) / 1000),
              };
          }
        }

        // Connection closed without completion message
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
        try {
          conn.close();
        } catch {
          // Ignore close errors
        }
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