import { ExecutionBackend, ExecutionResult } from "./interface.ts";
import { ShellExecutionBackend } from "./shell-backend.ts";

export class ExecutionService {
  private backend: ExecutionBackend;

  constructor(backend?: ExecutionBackend) {
    // Use provided backend or default to shell
    this.backend = backend || new ShellExecutionBackend();
  }

  /**
   * Set a custom execution backend
   * This allows operators to plug in their own execution logic
   * (e.g., Docker containers, VMs, Kubernetes pods, etc.)
   */
  setBackend(backend: ExecutionBackend): void {
    this.backend = backend;
  }

  /**
   * Get the current backend
   */
  getBackend(): ExecutionBackend {
    return this.backend;
  }

  /**
   * Execute a job with the configured backend
   * Follows the subprocess pattern: cmd + args + stdin + env
   */
  async execute(
    cmd: string,
    args: string[],
    stdin: string,
    env: Record<string, string>,
    maxExecutionSeconds: number
  ): Promise<ExecutionResult> {
    console.log(`   ⚙️  Executing with ${this.backend.getName()}...`);
    console.log(`   📝 Command: ${cmd} ${args.join(' ')}`);
    console.log(`   ⏱️  Max execution time: ${maxExecutionSeconds}s (based on payment)`);
    return await this.backend.execute(cmd, args, stdin, env, maxExecutionSeconds);
  }

  /**
   * Check if the backend is available
   */
  async isAvailable(): Promise<boolean> {
    return await this.backend.isAvailable();
  }
}