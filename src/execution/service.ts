import { ExecutionResult } from "./interface.ts";
import { AdapterExecutionBackend } from "./adapter-backend.ts";
import { EXECUTION_ADAPTER } from "../config/env.ts";

const DEFAULT_SOCKET_PATH = "/tmp/loom/adapter.sock";

export class ExecutionService {
  private backend: AdapterExecutionBackend;

  constructor() {
    const socketPath = EXECUTION_ADAPTER.startsWith("unix://")
      ? EXECUTION_ADAPTER.replace("unix://", "")
      : DEFAULT_SOCKET_PATH;

    this.backend = new AdapterExecutionBackend(socketPath);
  }

  /**
   * Wait for the adapter socket to become available.
   * Logs every second until the socket is detected.
   */
  async waitForSocket(): Promise<void> {
    const socketPath = this.backend.getSocketPath();
    let permWarned = false;
    while (true) {
      try {
        const stat = Deno.statSync(socketPath);
        // Verify we can actually connect to the socket
        try {
          const conn = await Deno.connect({ path: socketPath, transport: "unix" });
          conn.close();
          console.log(`   🔌 Adapter socket found: ${socketPath}`);
          return;
        } catch (e) {
          if (e instanceof Deno.errors.PermissionDenied) {
            if (!permWarned) {
              const uid = Deno.uid();
              const gids = new Deno.Command("id", { args: ["-Gn"] });
              const groups = new TextDecoder().decode((await gids.output()).stdout).trim();
              console.error(`   ❌ Permission denied on ${socketPath} (uid=${uid}, groups=${groups})`);
              console.error(`      Ensure this user is in the 'loom' group: sudo usermod -aG loom $(whoami)`);
              permWarned = true;
            }
            await new Promise(resolve => setTimeout(resolve, 5000));
          } else {
            // Socket exists but adapter may not be ready yet (connection refused)
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
        }
      } catch {
        console.log(`   ⏳ Waiting for adapter socket at ${socketPath}...`);
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  }

  async execute(
    identifier: string,
    cmd: string,
    args: string[],
    stdin: string,
    env: Record<string, string>,
    maxExecutionSeconds: number
  ): Promise<ExecutionResult> {
    console.log(`   ⚙️  Executing with ${this.backend.getName()}...`);
    // Collapse whitespace and cap length — some commands (e.g. the startup tool
    // probe) are long multi-line scripts and would flood the log otherwise.
    const cmdLine = `${cmd} ${args.join(' ')}`.replace(/\s+/g, ' ').trim();
    const shownCmd = cmdLine.length > 120 ? `${cmdLine.slice(0, 120)}… (${cmdLine.length} chars)` : cmdLine;
    console.log(`   📝 Command: ${shownCmd}`);
    console.log(`   ⏱️  Max execution time: ${maxExecutionSeconds}s (based on payment)`);
    return await this.backend.execute(identifier, cmd, args, stdin, env, maxExecutionSeconds);
  }
}
