import { Database } from "@db/sqlite";

/**
 * Adapts Deno's @db/sqlite (synchronous FFI) to the callback-based
 * DatabaseLike interface expected by coco-cashu-sqlite3.
 */
// Known string literal values used in coco-cashu-sqlite3 SQL queries.
// These appear double-quoted (e.g. "ready") which @db/sqlite interprets
// as column identifiers per strict SQL. We rewrite them to single quotes.
const DQS_VALUES = new Set([
  "ready", "pending", "finalized", "prepared", "executing",
  "rolled_back", "mint", "melt", "send", "receive",
]);

function fixDqs(sql: string): string {
  return sql.replace(/"(\w+)"/g, (match, word) =>
    DQS_VALUES.has(word) ? `'${word}'` : match
  );
}

export class DenoSqliteAdapter {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.exec("PRAGMA journal_mode=WAL");
  }

  exec(sql: string, cb: (err: Error | null) => void): void {
    try {
      this.db.exec(fixDqs(sql));
      cb(null);
    } catch (err) {
      cb(err instanceof Error ? err : new Error(String(err)));
    }
  }

  run(
    sql: string,
    params: any[],
    cb: (this: { lastID: number; changes: number }, err: Error | null) => void,
  ): void {
    try {
      this.db.exec(fixDqs(sql), ...params);
      const lastID = this.db.lastInsertRowId;
      const changes = this.db.changes;
      cb.call({ lastID, changes }, null);
    } catch (err) {
      cb.call(
        { lastID: 0, changes: 0 },
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }

  get(sql: string, params: any[], cb: (err: Error | null, row: any) => void): void {
    try {
      const stmt = this.db.prepare(fixDqs(sql));
      const row = stmt.get(...params);
      cb(null, row ?? undefined);
    } catch (err) {
      cb(err instanceof Error ? err : new Error(String(err)), undefined);
    }
  }

  all(sql: string, params: any[], cb: (err: Error | null, rows: any[]) => void): void {
    try {
      const stmt = this.db.prepare(fixDqs(sql));
      const rows = stmt.all(...params);
      cb(null, rows);
    } catch (err) {
      cb(err instanceof Error ? err : new Error(String(err)), []);
    }
  }

  close(cb?: (err: Error | null) => void): void {
    // cb is optional: cashu-ts passes one, but our own shutdown calls close()
    // bare. Guard every invocation so a missing cb (or a double-close throw)
    // can't crash shutdown with "cb is not a function".
    try {
      this.db.close();
      cb?.(null);
    } catch (err) {
      cb?.(err instanceof Error ? err : new Error(String(err)));
    }
  }
}
