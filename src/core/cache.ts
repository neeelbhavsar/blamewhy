import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export interface Cache {
  get<T>(key: string): T | null;
  set(key: string, value: unknown, ttlMs: number): void;
  close(): void;
  readonly backend: "sqlite" | "json" | "none";
}

/** Merged PRs never change; cache them effectively forever. */
export const FOREVER = 100 * 365 * 24 * 60 * 60 * 1000;
/** Open PRs can gain comments at any time. */
export const SHORT_TTL = 5 * 60 * 1000;

interface Row {
  value: string;
  expires: number;
}

class NullCache implements Cache {
  readonly backend = "none" as const;
  get<T>(): T | null {
    return null;
  }
  set(): void {}
  close(): void {}
}

class JsonCache implements Cache {
  readonly backend = "json" as const;
  private data: Record<string, Row> = {};
  private dirty = false;

  constructor(private readonly file: string) {
    try {
      this.data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Row>;
    } catch {
      this.data = {};
    }
  }

  get<T>(key: string): T | null {
    const row = this.data[key];
    if (!row) return null;
    if (row.expires < Date.now()) {
      delete this.data[key];
      this.dirty = true;
      return null;
    }
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  set(key: string, value: unknown, ttlMs: number): void {
    this.data[key] = { value: JSON.stringify(value), expires: Date.now() + ttlMs };
    this.dirty = true;
  }

  close(): void {
    if (!this.dirty) return;
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}
interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  pragma(sql: string): unknown;
  close(): void;
}

class SqliteCache implements Cache {
  readonly backend = "sqlite" as const;
  private readonly db: SqliteDb;

  constructor(file: string, Database: new (f: string) => SqliteDb) {
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)",
    );
  }

  get<T>(key: string): T | null {
    const row = this.db
      .prepare("SELECT value, expires FROM entries WHERE key = ?")
      .get(key) as Row | undefined;
    if (!row) return null;
    if (row.expires < Date.now()) {
      this.db.prepare("DELETE FROM entries WHERE key = ?").run(key);
      return null;
    }
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  set(key: string, value: unknown, ttlMs: number): void {
    this.db
      .prepare(
        "INSERT INTO entries (key, value, expires) VALUES (?, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires = excluded.expires",
      )
      .run(key, JSON.stringify(value), Date.now() + ttlMs);
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Cache lives in `.git/blamewhy/`, which git never tracks, so there is nothing to
 * add to .gitignore. SQLite when better-sqlite3 built successfully, otherwise a
 * JSON file — the point is that `npx blamewhy` works either way.
 */
export function openCache(gitDir: string, enabled = true): Cache {
  if (!enabled) return new NullCache();
  const dir = path.join(gitDir, "blamewhy");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return new NullCache();
  }
  try {
    const Database = require("better-sqlite3") as new (f: string) => SqliteDb;
    return new SqliteCache(path.join(dir, "cache.db"), Database);
  } catch {
    return new JsonCache(path.join(dir, "cache.json"));
  }
}
