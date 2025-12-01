import { ExecutionBackend, ExecutionResult } from "./interface.ts";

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
      // Note: We don't enforce timeout artificially - the worker tracks time
      // and stops billing after maxExecutionSeconds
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

      // Wait for process to complete
      const { code, stdout, stderr } = await process.output();

      const duration = Math.floor((Date.now() - startTime) / 1000);

      return {
        exitCode: code,
        stdout: new TextDecoder().decode(stdout),
        stderr: new TextDecoder().decode(stderr),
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