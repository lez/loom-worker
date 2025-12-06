import { ExecutionBackend, ExecutionResult } from "./interface.ts";

// Helper function to concatenate Uint8Arrays
function concatenateUint8Arrays(arrays: Uint8Array[]): Uint8Array {
  const totalLength = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

/**
 * Generic execution backend that runs any command as a subprocess
 * Follows the Deno.Command pattern for maximum compatibility
 */
export class ShellExecutionBackend implements ExecutionBackend {
  private defaultShell: string;

  constructor(defaultShell: string = "bash") {
    this.defaultShell = defaultShell;
  }

  async isAvailable(): Promise<boolean> {
    // This backend is always available since it just spawns processes
    return true;
  }

  getName(): string {
    return `subprocess`;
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

    try {
      // Prepare environment - merge with current environment
      const processEnv = { ...Deno.env.toObject(), ...env };

      // Create the subprocess command
      const command = new Deno.Command(cmd, {
        args: args,
        env: processEnv,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      });

      const process = command.spawn();

      // Write stdin data if provided
      if (stdin) {
        const writer = process.stdin.getWriter();
        await writer.write(new TextEncoder().encode(stdin));
        await writer.close();
      } else {
        // Close stdin immediately if no data
        process.stdin.close();
      }

      // Collect output streams as they arrive
      const stdoutChunks: Uint8Array[] = [];
      const stderrChunks: Uint8Array[] = [];
      
      const stdoutReader = process.stdout.getReader();
      const stderrReader = process.stderr.getReader();
      
      // Read stdout in background
      const readStdout = (async () => {
        try {
          while (true) {
            const { done, value } = await stdoutReader.read();
            if (done) break;
            stdoutChunks.push(value);
          }
        } catch {
          // Stream closed or error
        }
      })();
      
      // Read stderr in background
      const readStderr = (async () => {
        try {
          while (true) {
            const { done, value } = await stderrReader.read();
            if (done) break;
            stderrChunks.push(value);
          }
        } catch {
          // Stream closed or error
        }
      })();

      // Set up timeout to kill process after maxExecutionSeconds
      const timeoutMs = maxExecutionSeconds * 1000;
      let timedOut = false;
      
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(async () => {
          timedOut = true;
          try {
            process.kill("SIGTERM");
          } catch {
            // Process may have already terminated
          }
          // Give it 2 seconds to terminate gracefully, then force kill
          setTimeout(() => {
            try {
              process.kill("SIGKILL");
            } catch {
              // Process may have already terminated
            }
          }, 2000);
          
          // Wait a bit for streams to finish reading
          await Promise.race([
            Promise.all([readStdout, readStderr]),
            new Promise(resolve => setTimeout(resolve, 3000))
          ]);
          
          reject(new Error(`Process exceeded maximum execution time of ${maxExecutionSeconds}s`));
        }, timeoutMs);
      });

      // Race between process completion and timeout
      let exitCode = 0;
      try {
        const status = await Promise.race([
          process.status,
          timeoutPromise
        ]);
        exitCode = status.code;
      } catch (error) {
        // Timeout occurred - we already have the output chunks
        exitCode = 124; // Standard timeout exit code
      }
      
      // Wait for stream readers to finish
      await Promise.all([readStdout, readStderr]);

      const duration = Math.floor((Date.now() - startTime) / 1000);
      
      // Combine chunks into strings
      const decoder = new TextDecoder();
      let stdout = stdoutChunks.length > 0 
        ? decoder.decode(concatenateUint8Arrays(stdoutChunks))
        : '';
      let stderr = stderrChunks.length > 0
        ? decoder.decode(concatenateUint8Arrays(stderrChunks))
        : '';
      
      // Add timeout message to stderr if timed out
      if (timedOut) {
        stderr += `\n\n[Process killed: exceeded maximum execution time of ${maxExecutionSeconds}s]`;
      }

      return {
        exitCode,
        stdout,
        stderr,
        duration,
      };
    } catch (error) {
      const duration = Math.floor((Date.now() - startTime) / 1000);
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Execution failed: ${error}`,
        duration,
      };
    }
  }
}