import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "lockpicking.sqlite");
}

// The community belt ranking (Lock Pickers United, r/lockpicking), easiest first.
export const BELTS = ["white", "yellow", "orange", "green", "blue", "purple", "brown", "red", "black"];
export const LOCK_KINDS = ["pin-tumbler", "dimple", "disc-detainer", "wafer", "lever", "tubular", "combination", "magnetic", "other"];
export const LOCK_STATUSES = ["owned", "wanted", "gone"];
export const METHODS = ["spp", "raking", "rocking", "zipping", "bypass", "shimming", "decoding", "impressioning", "other"];
export const TOOL_KINDS = ["hook", "deep-hook", "half-diamond", "rake", "ball", "tension-bop", "tension-top", "dimple-pick", "disc-detainer", "decoder", "shim", "plug-spinner", "other"];

const list = (values) => values.map((value) => `'${value}'`).join(", ");

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    -- Small values: the roadmap summary, the belt held, whether the roadmap seed was imported.
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    -- Locks: owned, wanted (a model to buy, with the belt confirmed on the Belt Explorer: that is
    -- the "remembered" belt of the model) or gone (sold, given away).
    CREATE TABLE IF NOT EXISTS locks (
      id TEXT PRIMARY KEY,
      brand TEXT NOT NULL CHECK (length(brand) BETWEEN 1 AND 60),
      model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 80),
      kind TEXT NOT NULL CHECK (kind IN (${list(LOCK_KINDS)})),
      belt TEXT CHECK (belt IS NULL OR belt IN (${list(BELTS)})),
      status TEXT NOT NULL CHECK (status IN (${list(LOCK_STATUSES)})),
      pins TEXT NOT NULL DEFAULT '' CHECK (length(pins) <= 80),
      lpu_url TEXT NOT NULL DEFAULT '' CHECK (length(lpu_url) <= 200),
      acquired_on TEXT,
      notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    -- Picking tools and what each one is best at.
    CREATE TABLE IF NOT EXISTS tools (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
      kind TEXT NOT NULL CHECK (kind IN (${list(TOOL_KINDS)})),
      maker TEXT NOT NULL DEFAULT '' CHECK (length(maker) <= 60),
      best_use TEXT NOT NULL DEFAULT '' CHECK (length(best_use) <= 300),
      notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
      retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    -- A lock opened: the proof (photos, a video link), how and with what.
    CREATE TABLE IF NOT EXISTS picks (
      id TEXT PRIMARY KEY,
      lock_id TEXT NOT NULL REFERENCES locks(id),
      picked_on TEXT NOT NULL,
      method TEXT NOT NULL CHECK (method IN (${list(METHODS)})),
      seconds INTEGER CHECK (seconds IS NULL OR seconds BETWEEN 1 AND 86400),
      video_url TEXT NOT NULL DEFAULT '' CHECK (length(video_url) <= 300),
      notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS pick_tools (
      pick_id TEXT NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
      tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
      PRIMARY KEY (pick_id, tool_id)
    ) STRICT;

    -- Proof photos of a pick (JPEG files in the photos folder, named <id>.jpg).
    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      pick_id TEXT NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
      caption TEXT NOT NULL DEFAULT '' CHECK (length(caption) <= 200),
      bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;

    -- Training sessions and the locks practised on.
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      practiced_on TEXT NOT NULL,
      minutes INTEGER NOT NULL CHECK (minutes BETWEEN 1 AND 720),
      method TEXT CHECK (method IS NULL OR method IN (${list(METHODS)})),
      focus TEXT NOT NULL DEFAULT '' CHECK (length(focus) <= 120),
      notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS session_locks (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      lock_id TEXT NOT NULL REFERENCES locks(id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, lock_id)
    ) STRICT;

    -- The long plan: one goal per year, a belt to reach and the lock to aim to open.
    CREATE TABLE IF NOT EXISTS roadmap (
      year INTEGER PRIMARY KEY CHECK (year BETWEEN 2000 AND 2100),
      belt TEXT CHECK (belt IS NULL OR belt IN (${list(BELTS)})),
      goal TEXT NOT NULL CHECK (length(goal) BETWEEN 1 AND 400),
      target_lock TEXT NOT NULL DEFAULT '' CHECK (length(target_lock) <= 120),
      lock_id TEXT REFERENCES locks(id) ON DELETE SET NULL,
      done_at TEXT,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS picks_lock_idx ON picks(lock_id, picked_on);
    CREATE INDEX IF NOT EXISTS picks_day_idx ON picks(picked_on);
    CREATE INDEX IF NOT EXISTS sessions_day_idx ON sessions(practiced_on);
    CREATE INDEX IF NOT EXISTS photos_pick_idx ON photos(pick_id);
  `);
  return database;
}

export function getSetting(database, key, fallback = "") {
  return database.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value ?? fallback;
}

export function setSetting(database, key, value) {
  database.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, value);
}
