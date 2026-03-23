import { Database } from "@db/sqlite";
import { ensureDir } from "@std/fs";
import { dirname } from "@std/path";
import type { PayoutRecord, PayoutState, OperatorPayoutMethod } from "../payout/types.ts";

export class DatabaseService {
  private db: Database | null = null;
  private dbPath = "./data/loom.db";

  async initialize(dbPath?: string): Promise<void> {
    if (dbPath) {
      this.dbPath = dbPath;
    }

    await ensureDir(dirname(this.dbPath));
    this.db = new Database(this.dbPath);
    await this.createTables();

    console.log(`✅ Database initialized: ${this.dbPath}`);
  }

  private async createTables(): Promise<void> {
    if (!this.db) throw new Error("Database not initialized");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        operator_method TEXT NOT NULL,
        mint_url TEXT NOT NULL,
        total_amount INTEGER NOT NULL,
        dev_amount INTEGER NOT NULL,
        operator_amount INTEGER NOT NULL,
        operator_quote_id TEXT,
        operator_token TEXT,
        dev_token TEXT,
        operator_paid_at INTEGER,
        dev_paid_at INTEGER,
        error TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER,
        completed_at INTEGER
      )
    `);
  }

  getConnection(): Database {
    if (!this.db) throw new Error("Database not initialized");
    return this.db;
  }

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------

  getConfig(key: string): string | null {
    const db = this.getConnection();
    const result = db.prepare("SELECT value FROM config WHERE key = ?").get(key) as [string] | undefined;
    return result?.[0] ?? null;
  }

  setConfig(key: string, value: string): void {
    const db = this.getConnection();
    db.prepare(`
      INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, ?)
    `).run(key, value, Date.now());
  }

  // ---------------------------------------------------------------------------
  // Payouts
  // ---------------------------------------------------------------------------

  createPayout(record: Omit<PayoutRecord, 'id'>): number {
    const db = this.getConnection();
    db.prepare(`
      INSERT INTO payouts (
        created_at, state, operator_method, mint_url,
        total_amount, dev_amount, operator_amount,
        operator_quote_id, operator_token, dev_token,
        operator_paid_at, dev_paid_at,
        error, attempt_count, last_attempt_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.created_at, record.state, record.operator_method, record.mint_url,
      record.total_amount, record.dev_amount, record.operator_amount,
      record.operator_quote_id, record.operator_token, record.dev_token,
      record.operator_paid_at, record.dev_paid_at,
      record.error, record.attempt_count, record.last_attempt_at, record.completed_at
    );
    const row = db.prepare("SELECT last_insert_rowid() as id").get() as { id: number };
    return row.id;
  }

  updatePayout(id: number, fields: Partial<Omit<PayoutRecord, 'id'>>): void {
    const db = this.getConnection();
    const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    const setClauses = entries.map(([k]) => `${k} = ?`).join(', ');
    const values = entries.map(([, v]) => v);
    db.prepare(`UPDATE payouts SET ${setClauses} WHERE id = ?`).run(...values, id);
  }

  /**
   * Return all payouts that haven't reached a terminal state.
   * These are candidates for recovery on startup or retry on the next trigger.
   */
  getIncompletePayout(): PayoutRecord | null {
    const db = this.getConnection();
    const row = db.prepare(`
      SELECT * FROM payouts WHERE state NOT IN ('completed', 'failed')
      ORDER BY created_at ASC LIMIT 1
    `).get() as Record<string, unknown> | undefined;
    return row ? (row as unknown as PayoutRecord) : null;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

export const databaseService = new DatabaseService();
export default databaseService;
