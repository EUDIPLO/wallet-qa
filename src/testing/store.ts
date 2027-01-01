import { mkdir, readFile, rename, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PublishedResult } from './published.js';
import type { Run, Workspace } from './types.js';

/** Writes JSON to a file by atomic rename, readable only by the owner. */
export async function writeJsonAtomic(file: string, data: unknown) {
  const temporary = `${file}.tmp`;
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(data));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

export interface RunStore {
  create(run: Run): Promise<Run>;
  get(id: string): Promise<Run | undefined>;
  list(): Promise<Run[]>;
  /** The runs of one workspace, deleted and expired ones included. */
  listByOwner(owner: string): Promise<Run[]>;
  /** Runs the sweep has to look at: unfinished, deleted, or expired at `now` (ISO time). */
  listDue(now: string): Promise<Run[]>;
  /** The run with a step that holds this EUDIPLO session. */
  findBySession(sessionId: string): Promise<Run | undefined>;
  count(): Promise<number>;
  /**
   * Changes a run. Operations run one after another, so keep them short: no network
   * calls inside, or every other writer waits for them.
   */
  update<T>(id: string, operation: (run: Run) => Promise<T>): Promise<T>;
  delete(id: string): Promise<void>;
  close(): Promise<void>;
}
export class MissingRun extends Error {}

// Lock files this process holds. In a container Wallet QA runs as PID 1 after every
// restart, so a lock left by a killed container names the new process's own PID; it
// is stale unless this process took it.
const heldLocks = new Set<string>();

// Whether the process named in a lock file is another live holder.
function lockHolderAlive(pid: number, lockPath: string) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return heldLocks.has(lockPath);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

// A single-process store: one SQLite row per run, so a change writes that run and nothing
// else. A PID lock keeps a second Wallet QA process (and its sweep) off the same database.
export class SqliteRunStore implements RunStore {
  private queue: Promise<unknown> = Promise.resolve();
  private db?: DatabaseSync;
  private lockPath?: string;
  /**
   * @param file The database file; without it the runs live in memory.
   * @param legacyFile The runs.json of older versions, imported once into an empty database.
   */
  constructor(
    private file?: string,
    private legacyFile?: string,
  ) {}
  async init() {
    if (this.file) {
      await mkdir(path.dirname(this.file), { recursive: true });
      this.lockPath = `${this.file}.lock`;
      try {
        const pid = Number(await readFile(this.lockPath, 'utf8'));
        if (lockHolderAlive(pid, this.lockPath)) {
          throw new Error(
            'Local run store is already in use. Stop the other Wallet QA process first.',
          );
        }
        await unlink(this.lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const lock = await open(this.lockPath, 'wx', 0o600);
      await lock.writeFile(String(process.pid));
      await lock.close();
      heldLocks.add(this.lockPath);
    }
    try {
      if (this.file) {
        // Create the file readable only by the owner before SQLite opens it.
        await (await open(this.file, 'a', 0o600)).close();
      }
      const db = new DatabaseSync(this.file ?? ':memory:');
      this.db = db;
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          finished INTEGER NOT NULL,
          deleted INTEGER NOT NULL,
          expires_at TEXT NOT NULL,
          data TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS runs_owner ON runs (owner);
        CREATE INDEX IF NOT EXISTS runs_due ON runs (finished, deleted, expires_at);
        CREATE TABLE IF NOT EXISTS run_sessions (
          session_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE
        ) STRICT;
        PRAGMA foreign_keys = ON;
      `);
      await this.importLegacy();
    } catch (error) {
      await this.close();
      throw error;
    }
    return this;
  }
  /** Moves the runs of a runs.json into an empty database and renames the file. */
  private async importLegacy() {
    if (!this.legacyFile || (await this.count()) > 0) return;
    let runs: Run[];
    try {
      runs = JSON.parse(await readFile(this.legacyFile, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    this.database.exec('BEGIN');
    try {
      for (const run of runs) this.write(run);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
    await rename(this.legacyFile, `${this.legacyFile}.imported`);
    console.log(`Imported ${runs.length} runs from ${path.basename(this.legacyFile)}`);
  }
  private get database() {
    if (!this.db) throw new Error('Run store is closed');
    return this.db;
  }
  private write(run: Run) {
    this.database
      .prepare(
        `INSERT INTO runs (id, owner, finished, deleted, expires_at, data) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, finished = excluded.finished,
           deleted = excluded.deleted, expires_at = excluded.expires_at, data = excluded.data`,
      )
      .run(
        run.id,
        run.owner,
        Number(run.state === 'finished'),
        Number(!!run.deleted),
        run.expiresAt,
        JSON.stringify(run),
      );
    const session = this.database.prepare(
      'INSERT OR IGNORE INTO run_sessions (session_id, run_id) VALUES (?, ?)',
    );
    for (const step of run.steps) if (step.sessionId) session.run(step.sessionId, run.id);
  }
  private read(sql: string, ...parameters: (string | number)[]): Run[] {
    return this.database
      .prepare(sql)
      .all(...parameters)
      .map((row) => JSON.parse(String(row.data)));
  }
  private async serialize<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => undefined);
    return result;
  }
  async create(run: Run) {
    return this.serialize(async () => {
      this.write(run);
      return structuredClone(run);
    });
  }
  async get(id: string) {
    return this.read('SELECT data FROM runs WHERE id = ?', id)[0];
  }
  async list() {
    return this.read('SELECT data FROM runs ORDER BY rowid');
  }
  async listByOwner(owner: string) {
    return this.read('SELECT data FROM runs WHERE owner = ? ORDER BY rowid', owner);
  }
  async listDue(now: string) {
    return this.read(
      'SELECT data FROM runs WHERE finished = 0 OR deleted = 1 OR expires_at <= ? ORDER BY rowid',
      now,
    );
  }
  async findBySession(sessionId: string) {
    return this.read(
      'SELECT data FROM runs JOIN run_sessions ON run_id = id WHERE session_id = ?',
      sessionId,
    )[0];
  }
  async count() {
    return Number(this.database.prepare('SELECT count(*) AS n FROM runs').get()!.n);
  }
  async update<T>(id: string, operation: (run: Run) => Promise<T>) {
    return this.serialize(async () => {
      const before = this.database.prepare('SELECT data FROM runs WHERE id = ?').get(id);
      if (!before) throw new MissingRun();
      const run: Run = JSON.parse(String(before.data));
      const result = await operation(run);
      if (JSON.stringify(run) !== before.data) this.write(run);
      return result;
    });
  }
  async delete(id: string) {
    await this.serialize(async () => {
      this.database.prepare('DELETE FROM runs WHERE id = ?').run(id);
    });
  }
  async close() {
    await this.queue;
    this.db?.close();
    this.db = undefined;
    if (this.lockPath) {
      await unlink(this.lockPath);
      heldLocks.delete(this.lockPath);
      this.lockPath = undefined;
    }
  }
}

export interface WorkspaceStore {
  get(id: string): Promise<Workspace | undefined>;
  put(workspace: Workspace): Promise<void>;
  list(): Promise<Workspace[]>;
  delete(id: string): Promise<void>;
}

// Workspaces are few and small; one JSON file next to the runs, written by atomic rename.
export class FileWorkspaceStore implements WorkspaceStore {
  private queue: Promise<unknown> = Promise.resolve();
  private items = new Map<string, Workspace>();
  constructor(private file?: string) {}
  async init() {
    if (!this.file) return this;
    await mkdir(path.dirname(this.file), { recursive: true });
    try {
      const data: Workspace[] = JSON.parse(await readFile(this.file, 'utf8'));
      this.items = new Map(data.map((w) => [w.id, w]));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return this;
  }
  // Every change is built and committed inside the queue, so concurrent writers never lose updates.
  private change(mutate: (next: Map<string, Workspace>) => void) {
    const result = this.queue.then(async () => {
      const next = new Map(this.items);
      mutate(next);
      if (this.file) await writeJsonAtomic(this.file, [...next.values()]);
      this.items = next;
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
  async get(id: string) {
    const item = this.items.get(id);
    return item && structuredClone(item);
  }
  async put(workspace: Workspace) {
    await this.change((next) => next.set(workspace.id, structuredClone(workspace)));
  }
  async list() {
    return structuredClone([...this.items.values()]);
  }
  async delete(id: string) {
    await this.change((next) => next.delete(id));
  }
}

export class PublishedStoreFull extends Error {}

export interface PublishedStore {
  /** Throws PublishedStoreFull when the store holds its maximum number of results. */
  add(result: PublishedResult): Promise<void>;
  list(): Promise<PublishedResult[]>;
  delete(id: string): Promise<boolean>;
}

/**
 * Published results in one JSON file next to the runs. Not subject to the
 * workspace retention: a result stays until an operator removes it.
 */
export class FilePublishedStore implements PublishedStore {
  private queue: Promise<unknown> = Promise.resolve();
  private items: PublishedResult[] = [];
  constructor(
    private file?: string,
    /** Published results are kept until removed; the cap bounds the file and the public feed. */
    private max = 1000,
  ) {}
  async init() {
    if (!this.file) return this;
    await mkdir(path.dirname(this.file), { recursive: true });
    try {
      this.items = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return this;
  }
  private change<T>(mutate: (next: PublishedResult[]) => T) {
    const result = this.queue.then(async () => {
      const next = structuredClone(this.items);
      const value = mutate(next);
      if (this.file) await writeJsonAtomic(this.file, next);
      this.items = next;
      return value;
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
  async add(item: PublishedResult) {
    await this.change((next) => {
      if (next.length >= this.max) throw new PublishedStoreFull();
      next.push(structuredClone(item));
    });
  }
  async list() {
    return structuredClone(this.items);
  }
  async delete(id: string) {
    return this.change((next) => {
      const index = next.findIndex((item) => item.id === id);
      if (index >= 0) next.splice(index, 1);
      return index >= 0;
    });
  }
}
