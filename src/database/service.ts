import { Database } from "@db/sqlite";
import { ensureDir } from "@std/fs";
import { dirname } from "@std/path";

export class DatabaseService {
  private db: Database | null = null;
  private dbPath = "./data/loom.db";

  async initialize(dbPath?: string): Promise<void> {
    if (dbPath) {
      this.dbPath = dbPath;
    }

    // Ensure database directory exists
    await ensureDir(dirname(this.dbPath));

    // Open database
    this.db = new Database(this.dbPath);

    // Create tables
    await this.createTables();

    console.log(`✅ Database initialized: ${this.dbPath}`);
  }

  private async createTables(): Promise<void> {
    if (!this.db) throw new Error("Database not initialized");

    // Create config table for storing mnemonic
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
  }

  getConnection(): Database {
    if (!this.db) throw new Error("Database not initialized");
    return this.db;
  }

  /**
   * Get a config value
   */
  getConfig(key: string): string | null {
    const db = this.getConnection();
    const stmt = db.prepare("SELECT value FROM config WHERE key = ?");
    const result = stmt.get(key) as [string] | undefined;
    return result?.[0] || null;
  }

  /**
   * Set a config value
   */
  setConfig(key: string, value: string): void {
    const db = this.getConnection();
    const now = Date.now();

    db.prepare(`
      INSERT OR REPLACE INTO config (key, value, updated_at)
      VALUES (?, ?, ?)
    `).run(key, value, now);
  }

  /**
   * Close the database
   */
  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

export const databaseService = new DatabaseService();
export default databaseService;