export interface ExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  duration: number;
}

export interface ExecutionBackend {
  /**
   * Execute a subprocess command with stdin, args, and environment variables
   * Follows the Deno.Command / subprocess pattern for maximum compatibility
   *
   * @param identifier - Unique job identifier (typically the Nostr event ID)
   * @param cmd - The executable to run (e.g., "python3", "node", "bash")
   * @param args - Array of command arguments in order
   * @param stdin - Data to pipe to the subprocess stdin (can be empty string)
   * @param env - Environment variables to set (merged with system env)
   * @param maxExecutionSeconds - Maximum execution time (informational, based on payment)
   * @returns Execution result with stdout, stderr, exit code, and duration
   */
  execute(
    identifier: string,
    cmd: string,
    args: string[],
    stdin: string,
    env: Record<string, string>,
    maxExecutionSeconds: number
  ): Promise<ExecutionResult>;

  /**
   * Check if this backend is available on the system
   */
  isAvailable(): Promise<boolean>;

  /**
   * Get the name of this execution backend
   */
  getName(): string;
}