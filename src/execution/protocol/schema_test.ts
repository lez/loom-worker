/**
 * Tests for the shared adapter protocol schema.
 *
 * These tests enforce the wire format contract between the worker and
 * all adapter implementations (Firecracker, Lima, Docker, shell).
 * Any adapter that conforms to docs/execution_adapters.md must pass these.
 */

import {
  parseAdapterMessage,
  parseWorkerMessage,
  serializeMessage,
  ProtocolError,
  isCompleted,
  isStdout,
  isError,
  isStarted,
  isStderr,
  type ExecuteMessage,
} from "./schema.ts";
import { LineReader, writeLine } from "./line-reader.ts";
import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";

// ─────────────────────────────────────────────────────────────────────────────
// Serialization (wire format) tests
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("serializeMessage: execute produces correct JSON + newline", () => {
  const msg: ExecuteMessage = {
    type: "execute",
    identifier: "job-1",
    cmd: "echo",
    args: ["hi"],
    stdin: "",
    env: {},
  };
  const wire = serializeMessage(msg);
  assertEquals(wire.endsWith("\n"), true);
  assertEquals(JSON.parse(wire.trim()), {
    type: "execute",
    identifier: "job-1",
    cmd: "echo",
    args: ["hi"],
    stdin: "",
    env: {},
  });
});

Deno.test("serializeMessage: started", () => {
  assertEquals(serializeMessage({ type: "started" }).trim(), '{"type":"started"}');
});

Deno.test("serializeMessage: stdout with newline in data", () => {
  const wire = serializeMessage({ type: "stdout", data: "line1\nline2\n" });
  const parsed = JSON.parse(wire.trim());
  assertEquals(parsed.type, "stdout");
  assertEquals(parsed.data, "line1\nline2\n");
});

Deno.test("serializeMessage: completed uses camelCase exitCode", () => {
  // Regression test: the Rust adapter used snake_case "exit_code" which
  // caused the worker to never see the completion message.
  const wire = serializeMessage({ type: "completed", exitCode: 0, duration: 5 });
  assertEquals(wire.includes('"exitCode"'), true);
  assertEquals(wire.includes('"exit_code"'), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// Parsing tests
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("parseAdapterMessage: started", () => {
  const msg = parseAdapterMessage('{"type":"started"}');
  assertEquals(isStarted(msg), true);
});

Deno.test("parseAdapterMessage: stdout", () => {
  const msg = parseAdapterMessage('{"type":"stdout","data":"hello"}');
  assertEquals(isStdout(msg), true);
  if (isStdout(msg)) assertEquals(msg.data, "hello");
});

Deno.test("parseAdapterMessage: stderr", () => {
  const msg = parseAdapterMessage('{"type":"stderr","data":"warn"}');
  assertEquals(isStderr(msg), true);
  if (isStderr(msg)) assertEquals(msg.data, "warn");
});

Deno.test("parseAdapterMessage: completed with exitCode", () => {
  const msg = parseAdapterMessage('{"type":"completed","exitCode":0,"duration":10}');
  assertEquals(isCompleted(msg), true);
  if (isCompleted(msg)) {
    assertEquals(msg.exitCode, 0);
    assertEquals(msg.duration, 10);
  }
});

Deno.test("parseAdapterMessage: completed nonzero exit", () => {
  const msg = parseAdapterMessage('{"type":"completed","exitCode":127,"duration":3}');
  assertEquals(isCompleted(msg), true);
  if (isCompleted(msg)) assertEquals(msg.exitCode, 127);
});

Deno.test("parseAdapterMessage: error", () => {
  const msg = parseAdapterMessage('{"type":"error","error":"boom"}');
  assertEquals(isError(msg), true);
  if (isError(msg)) assertEquals(msg.error, "boom");
});

// ─────────────────────────────────────────────────────────────────────────────
// Validation / error tests — these catch the bugs we hit
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("parseAdapterMessage: rejects snake_case exit_code", () => {
  // This is the exact bug that caused "Connection closed after 2 messages"
  assertThrows(
    () => parseAdapterMessage('{"type":"completed","exit_code":0,"duration":5}'),
    ProtocolError,
    "snake_case",
  );
});

Deno.test("parseAdapterMessage: rejects missing type", () => {
  assertThrows(
    () => parseAdapterMessage('{"data":"nope"}'),
    ProtocolError,
    "type",
  );
});

Deno.test("parseAdapterMessage: rejects unknown type", () => {
  assertThrows(
    () => parseAdapterMessage('{"type":"frobnicate"}'),
    ProtocolError,
    "Unknown",
  );
});

Deno.test("parseAdapterMessage: rejects completed without exitCode", () => {
  assertThrows(
    () => parseAdapterMessage('{"type":"completed","duration":5}'),
    ProtocolError,
    "exitCode",
  );
});

Deno.test("parseAdapterMessage: rejects stdout without data", () => {
  assertThrows(
    () => parseAdapterMessage('{"type":"stdout"}'),
    ProtocolError,
    "data",
  );
});

Deno.test("parseAdapterMessage: rejects malformed JSON", () => {
  assertThrows(
    () => parseAdapterMessage('{not json'),
    ProtocolError,
    "Malformed",
  );
});

Deno.test("parseWorkerMessage: parses valid execute", () => {
  const msg = parseWorkerMessage(
    '{"type":"execute","identifier":"abc","cmd":"python3","args":["-c","print(1)"],"stdin":"","env":{"PATH":"/usr/bin"}}',
  );
  assertEquals(msg.identifier, "abc");
  assertEquals(msg.cmd, "python3");
  assertEquals(msg.args, ["-c", "print(1)"]);
  assertEquals(msg.env.PATH, "/usr/bin");
});

Deno.test("parseWorkerMessage: rejects non-execute type", () => {
  assertThrows(
    () => parseWorkerMessage('{"type":"started"}'),
    ProtocolError,
    "execute",
  );
});

Deno.test("parseWorkerMessage: rejects missing fields", () => {
  assertThrows(
    () => parseWorkerMessage('{"type":"execute","cmd":"echo"}'),
    ProtocolError,
    "identifier",
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// LineReader tests — the buffer drain bug
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("LineReader: handles multiple lines in single read", async () => {
  // Simulates the adapter sending started+stdout+completed in one TCP segment.
  // The old code would block on the second readLine() because it didn't
  // check the buffer before calling conn.read().
  const fullPayload =
    '{"type":"started"}\n' +
    '{"type":"stdout","data":"hello\\n"}\n' +
    '{"type":"completed","exitCode":0,"duration":1}\n';

  // Create a fake conn that returns all data in one read, then null
  let readCount = 0;
  const fakeConn = {
    read(p: Uint8Array): Promise<number | null> {
      readCount++;
      if (readCount === 1) {
        const encoded = new TextEncoder().encode(fullPayload);
        p.set(encoded);
        return Promise.resolve(encoded.length);
      }
      return Promise.resolve(null);
    },
    close(): void {},
  } as unknown as Deno.Conn;

  const reader = new LineReader(fakeConn);

  const lines: string[] = [];
  let line: string | null;
  while ((line = await reader.readLine()) !== null) {
    lines.push(line);
  }

  assertEquals(lines.length, 3);
  assertEquals(readCount, 2); // 1 data read + 1 close read
  assertEquals(JSON.parse(lines[0]).type, "started");
  assertEquals(JSON.parse(lines[1]).type, "stdout");
  assertEquals(JSON.parse(lines[2]).type, "completed");
});

Deno.test("LineReader: handles partial lines across reads", async () => {
  const part1 = '{"type":"stdo';
  const part2 = 'ut","data":"hi"}\n';

  let readIndex = 0;
  const chunks = [
    new TextEncoder().encode(part1),
    new TextEncoder().encode(part2),
  ];

  const fakeConn = {
    read(p: Uint8Array): Promise<number | null> {
      if (readIndex < chunks.length) {
        const chunk = chunks[readIndex++];
        p.set(chunk);
        return Promise.resolve(chunk.length);
      }
      return Promise.resolve(null);
    },
    close(): void {},
  } as unknown as Deno.Conn;

  const reader = new LineReader(fakeConn);
  const line = await reader.readLine();
  assertEquals(line, '{"type":"stdout","data":"hi"}');
});

Deno.test("LineReader: returns remaining buffer on close", async () => {
  // No trailing newline — should still return the remaining data once,
  // then null on subsequent reads.
  let readCount = 0;
  const fakeConn = {
    read(p: Uint8Array): Promise<number | null> {
      readCount++;
      if (readCount === 1) {
        const data = new TextEncoder().encode('{"type":"started"}');
        p.set(data);
        return Promise.resolve(data.length);
      }
      return Promise.resolve(null); // closed on second read
    },
    close(): void {},
  } as unknown as Deno.Conn;

  const reader = new LineReader(fakeConn);
  // First readLine gets the data but no newline
  const line1 = await reader.readLine();
  assertEquals(line1, '{"type":"started"}');
  // Second readLine gets null (connection closed, buffer empty)
  const line2 = await reader.readLine();
  assertEquals(line2, null);
});

Deno.test("LineReader: full protocol simulation", async () => {
  // End-to-end: simulate a complete adapter conversation
  const messages = [
    '{"type":"started"}',
    '{"type":"stdout","data":"PING 1.1.1.1\\n"}',
    '{"type":"stdout","data":"64 bytes\\n"}',
    '{"type":"completed","exitCode":0,"duration":1}',
  ];
  const payload = messages.join("\n") + "\n";

  let readCount = 0;
  const fakeConn = {
    read(p: Uint8Array): Promise<number | null> {
      readCount++;
      if (readCount === 1) {
        const data = new TextEncoder().encode(payload);
        p.set(data);
        return Promise.resolve(data.length);
      }
      return Promise.resolve(null); // closed after first read
    },
    close(): void {},
  } as unknown as Deno.Conn;

  const reader = new LineReader(fakeConn);
  const parsed: any[] = [];
  let line: string | null;
  while ((line = await reader.readLine()) !== null) {
    if (line.trim()) parsed.push(parseAdapterMessage(line));
  }

  assertEquals(parsed.length, 4);
  assertEquals(isStarted(parsed[0]), true);
  assertEquals(isStdout(parsed[1]), true);
  assertEquals(isStdout(parsed[2]), true);
  assertEquals(isCompleted(parsed[3]), true);
  if (isCompleted(parsed[3])) assertEquals(parsed[3].exitCode, 0);
});
