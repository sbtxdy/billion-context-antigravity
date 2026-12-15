/**
 * Minimal native `node:sqlite` driver seam for the unified storage layer.
 *
 * Requires Node.js >= 22.13 (built-in synchronous `node:sqlite` DatabaseSync).
 * Emulates `.transaction()` (BEGIN IMMEDIATE) and `.readTransaction()`
 * (BEGIN DEFERRED) with SAVEPOINT nesting so concurrent multi-process writers
 * queue cleanly on busy_timeout instead of hitting SQLITE_BUSY_SNAPSHOT.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

interface SqliteRunResult {
    readonly changes: number;
    readonly lastInsertRowid: number | bigint;
}

interface SqliteStatement {
    run(...args: unknown[]): SqliteRunResult;
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
}

export interface SqliteDatabase {
    exec(sql: string): void;
    prepare(sql: string): SqliteStatement;
    /** Runs fn inside BEGIN IMMEDIATE/COMMIT; rolls back on throw (nested calls use savepoints). */
    transaction<T>(fn: () => T): T;
    /** Deferred snapshot: readers do not reserve the writer lock. */
    readTransaction<T>(fn: () => T): T;
    close(): void;
    readonly open: boolean;
}

interface NodeSqliteStatement {
    run(...args: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | undefined;
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
}

export interface NodeSqliteDatabase {
    exec(sql: string): unknown;
    prepare(sql: string): NodeSqliteStatement;
    getAutoCommit(): boolean;
    isOpen?: boolean;
    open?: boolean | (() => void);
    close(): void;
}

export type SqliteEngineName = "node:sqlite";
export type SqliteEngineSource = "builtin";

interface ResolvedEngine {
    readonly name: SqliteEngineName;
    readonly source: SqliteEngineSource;
}

interface OpenedDatabase {
    readonly db: SqliteDatabase;
    readonly engine: SqliteEngineName;
    readonly source: SqliteEngineSource;
}

class SqliteDriverError extends Error {
    readonly engine: SqliteEngineName;
    constructor(message: string, engine: SqliteEngineName) {
        super(`[storage:${engine}] ${message}`);
        this.engine = engine;
    }
}

let databaseSyncFactoryForTests: ((path: string) => NodeSqliteDatabase) | null = null;
let enginesUnavailableForTests = false;
let cachedEngine: ResolvedEngine | null = null;

/** Test seam: substitute how openNodeSqlite obtains its DatabaseSync handle (#4949). */
export function setDatabaseSyncFactoryForTests(factory: ((path: string) => NodeSqliteDatabase) | null): void {
    databaseSyncFactoryForTests = factory;
}

/** Test seam: force openSqliteDatabase to fail as if node:sqlite were absent. */
export function setSqliteEnginesUnavailableForTests(unavailable: boolean): void {
    enginesUnavailableForTests = unavailable;
}

export function probeBuiltinSqlite(): boolean {
    if (enginesUnavailableForTests) return false;
    try {
        require("node:sqlite");
        return true;
    } catch {
        return false;
    }
}

/** Last resolved engine info for diagnostics (#5108). */
export function resolvedSqliteEngineInfo(): ResolvedEngine | null {
    return cachedEngine;
}

function adaptNodeSqliteStatement(stmt: NodeSqliteStatement): SqliteStatement {
    return {
        run: (...args: unknown[]) => {
            const res = stmt.run(...args);
            return {
                changes: Number(res?.changes ?? 0),
                lastInsertRowid: Number(res?.lastInsertRowid ?? 0),
            };
        },
        get: (...args: unknown[]) => stmt.get(...args),
        all: (...args: unknown[]) => stmt.all(...args),
    };
}

function openNodeSqlite(path: string, readOnly = false): SqliteDatabase {
    // #8167: readOnly helper connections must open read-only — SQLite's
    // close-time WAL deletion is gated on taking the main file's EXCLUSIVE
    // lock, and a read-only open can never reach that path, so a read-only
    // close cannot unlink -wal/-shm out from under a live peer. The factory
    // seam ignores readOnly by design.
    const db = databaseSyncFactoryForTests
        ? databaseSyncFactoryForTests(path)
        : (() => {
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              const { DatabaseSync } = require("node:sqlite") as {
                  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDatabase;
              };
              return readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
          })();
    let closed = false;
    let depth = 0;
    const begin = (readOnly: boolean) => db.exec(depth === 0 ? (readOnly ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE") : `SAVEPOINT sp${depth}`);
    const commit = () => db.exec(depth === 1 ? "COMMIT" : `RELEASE sp${depth - 1}`);
    const rollback = () => db.exec(depth === 1 ? "ROLLBACK" : `ROLLBACK TO sp${depth - 1}`);
    const transaction = <T>(fn: () => T, readOnly: boolean): T => {
        if (db.getAutoCommit?.() === false && depth === 0) {
            return fn();
        }
        begin(readOnly);
        depth++;
        try {
            const out = fn();
            commit();
            return out;
        } catch (err) {
            // #4949: SQLite auto-aborts on I/O errors (e.g. disk full); swallow
            // secondary rollback errors so the original error remains authoritative.
            try {
                rollback();
            } catch {
                /* original error wins (#4949) */
            }
            throw err;
        } finally {
            depth--;
        }
    };
    return {
        exec: (sql) => void db.exec(sql),
        prepare: (sql) => adaptNodeSqliteStatement(db.prepare(sql)),
        transaction: (fn) => transaction(fn, false),
        readTransaction: (fn) => transaction(fn, true),
        close: () => {
            try {
                db.close();
            } finally {
                closed = true;
            }
        },
        get open() {
            if (typeof db.isOpen === "boolean") return db.isOpen;
            if (typeof db.open === "boolean") return db.open;
            return !closed;
        },
    };
}

/** #8167: `readOnly` opens the handle read-only so helper readers can never
 *  trigger close-time WAL checkpoint+unlink out from under a live peer. */
export function openSqliteDatabase(path: string, _engine?: SqliteEngineName, options?: { readOnly?: boolean }): OpenedDatabase {
    if (enginesUnavailableForTests) {
        throw new SqliteDriverError("no SQLite engine available (requires Node.js >= 22.13 with built-in node:sqlite)", "node:sqlite");
    }
    const readOnly = options?.readOnly === true;
    cachedEngine = { name: "node:sqlite", source: "builtin" };
    try {
        return { db: openNodeSqlite(path, readOnly), engine: "node:sqlite", source: "builtin" };
    } catch (err) {
        throw new SqliteDriverError(String(err), "node:sqlite");
    }
}
