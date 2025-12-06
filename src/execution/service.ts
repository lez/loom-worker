import { ExecutionBackend, ExecutionResult } from "./interface.ts";
import { ShellExecutionBackend } from "./shell-backend.ts";
import { AdapterExecutionBackend } from "./adapter-backend.ts";

export class ExecutionService {
  private backend: ExecutionBackend;

  constructor(backend?: ExecutionBackend) {
    if (backend) {
      this.backend = backend;
    } else {
      // Auto-detect adapter or fall back to shell
      this.backend = this.detectBackend();
    }
  }

  /**
   * Auto-detect execution backend:
   * 1. Check EXECUTION_ADAPTER env var (explicit config)
   * 2. Check for socket at /tmp/loom-adapter.sock (auto-detect)
   * 3. Fall back to shell execution
   */
  private detectBackend(): ExecutionBackend {
    // Check explicit config first
    const adapterConfig = Deno.env.get("EXECUTION_ADAPTER");
    if (adapterConfig) {
      if (adapterConfig.startsWith("unix://")) {
        const socketPath = adapterConfig.replace("unix://", "");
        console.log(`   🔌 Using adapter at ${socketPath}`);
        return new AdapterExecutionBackend(socketPath);
      }
    }

    // Auto-detect socket at default location
    const defaultSocketPath = "/tmp/loom-adapter.sock";
    try {
      // Check if socket file exists (Unix sockets show up as files in stat)
      Deno.statSync(defaultSocketPath);
      // If stat succeeds, the socket exists
      console.log(`   🔌 Auto-detected adapter at ${defaultSocketPath}`);
      return new AdapterExecutionBackend(defaultSocketPath);
    } catch {
      // Socket doesn't exist, fall through to shell
    }

    // Default to shell execution
    console.log(`   🐚 Using built-in shell execution`);
    return new ShellExecutionBackend();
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
    identifier: string,
    cmd: string,
    args: string[],
    stdin: string,
    env: Record<string, string>,
    maxExecutionSeconds: number
  ): Promise<ExecutionResult> {
    console.log(`   ⚙️  Executing with ${this.backend.getName()}...`);
    console.log(`   📝 Command: ${cmd} ${args.join(' ')}`);
    console.log(`   ⏱️  Max execution time: ${maxExecutionSeconds}s (based on payment)`);
    return await this.backend.execute(identifier, cmd, args, stdin, env, maxExecutionSeconds);
  }

  /**
   * Check if the backend is available
   */
  async isAvailable(): Promise<boolean> {
    return await this.backend.isAvailable();
  }
}