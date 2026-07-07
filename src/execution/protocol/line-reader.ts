/**
 * Line-delimited JSON reader for Unix socket streams.
 *
 * Reads chunks from a Deno.Conn, buffers them, and yields complete
 * newline-delimited lines. This is the transport layer for the adapter protocol.
 *
 * CRITICAL: checks the buffer for existing complete lines BEFORE reading
 * more data. Without this, when the adapter sends started + stdout + completed
 * in rapid succession (all arriving in one TCP read), only the first line
 * is returned and subsequent calls block on conn.read() while complete
 * messages sit unprocessed in the buffer.
 */

export class LineReader {
  private buffer = "";
  private decoder = new TextDecoder();

  constructor(private conn: Deno.Conn) {}

  /**
   * Read the next complete line. Returns null when the connection closes.
   * Throws on malformed JSON if `parse` is true (default).
   */
  async readLine(): Promise<string | null> {
    // Check buffer first — there may be a complete line from a previous read
    const existing = this.buffer.indexOf("\n");
    if (existing >= 0) {
      const line = this.buffer.slice(0, existing);
      this.buffer = this.buffer.slice(existing + 1);
      return line;
    }

    // Read more data
    while (true) {
      const chunk = new Uint8Array(65536);
      const n = await this.conn.read(chunk);

      if (n === null) {
        // Connection closed — return any remaining buffered data
        if (this.buffer.trim()) {
          const remaining = this.buffer;
          this.buffer = "";
          return remaining;
        }
        return null;
      }

      this.buffer += this.decoder.decode(chunk.subarray(0, n));

      const newlineIndex = this.buffer.indexOf("\n");
      if (newlineIndex >= 0) {
        const line = this.buffer.slice(0, newlineIndex);
        this.buffer = this.buffer.slice(newlineIndex + 1);
        return line;
      }
    }
  }
}

/**
 * Write a line (with trailing newline) to a Deno.Conn.
 */
export async function writeLine(conn: Deno.Conn, data: string): Promise<void> {
  const encoder = new TextEncoder();
  await conn.write(encoder.encode(data + "\n"));
}
