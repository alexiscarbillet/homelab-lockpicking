import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  BELTS, createDatabase, defaultDatabasePath, getSetting, LOCK_KINDS, LOCK_STATUSES, METHODS, setSetting, TOOL_KINDS
} from "./database.js";
import { authzMetrics, identityFromRequest, recordDenied } from "./identity.js";

const MAX_BODY_BYTES = 16384;
// Proof photos: JPEG only (the page re-encodes them to at most 2000 px), 4 MiB each.
const MAX_PHOTO_UPLOAD = 4 * 1024 * 1024;
const MAX_PHOTOS_PER_PICK = 10;
const MAX_ROWS = 5000;
const PHOTO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
};
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value, request = null) {
  const body = Buffer.from(JSON.stringify(value));
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  };
  if (request && body.length > 4096 && /\bgzip\b/.test(request.headers["accept-encoding"] ?? "")) {
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    response.writeHead(status, headers);
    response.end(gzipSync(body));
    return;
  }
  response.writeHead(status, headers);
  response.end(body);
}

// Static files are small and fixed per image: kept in memory with a gzip copy and a content ETag,
// so browsers revalidate with a 304. Outside production they are re-read on each request.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    ...SECURITY_HEADERS,
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

function readBody(request, { type, max, tooLarge }) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = (request.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.startsWith(type)) {
      request.resume();
      rejectBody(new HttpError(415, `Content-Type must be ${type}.`));
      return;
    }
    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > max) {
        if (!oversized) {
          oversized = true;
          rejectBody(new HttpError(413, tooLarge));
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!oversized) {
        resolveBody(Buffer.concat(chunks));
      }
    });
    request.on("error", rejectBody);
  });
}

async function readJson(request) {
  const bytes = await readBody(request, { type: "application/json", max: MAX_BODY_BYTES, tooLarge: "Request body is too large." });
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value;
  } catch {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
}

async function readPhoto(request) {
  const bytes = await readBody(request, { type: "image/jpeg", max: MAX_PHOTO_UPLOAD, tooLarge: "The photo is too large (4 MB at most)." });
  // A JPEG starts with FF D8 FF and ends with FF D9.
  if (bytes.length < 100 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff
    || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
    throw new HttpError(400, "The photo must be a JPEG image.");
  }
  return bytes;
}

function routeId(pathname, pattern) {
  const match = pathname.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Resource ID is not valid URL encoding.");
  }
}

function withTransaction(database, callback) {
  database.exec("BEGIN");
  try {
    const value = callback();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

// ---------------------------------------------------------------- input checks

// Text without control characters. singleLine: spaces and line breaks become one space.
function text(value, { field, max, required = false, singleLine = true }) {
  if (value === undefined || value === null) {
    value = "";
  }
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} must be text.`);
  }
  let cleaned = value.normalize("NFC").replace(/\r\n?/g, "\n");
  cleaned = singleLine ? cleaned.replace(/\s+/g, " ") : cleaned.replace(/[^\S\n]+/g, " ");
  cleaned = cleaned.replace(/[\p{Cc}\p{Cf}]/gu, (character) => character === "\n" ? "\n" : "").trim();
  if ((required && cleaned.length === 0) || cleaned.length > max) {
    throw new HttpError(400, required
      ? `${field} must be between 1 and ${max} characters.`
      : `${field} can be at most ${max} characters.`);
  }
  return cleaned;
}

function choice(value, values, field, { optional = false } = {}) {
  if (optional && (value === null || value === undefined || value === "")) {
    return null;
  }
  if (!values.includes(value)) {
    throw new HttpError(400, `${field} must be one of: ${values.join(", ")}.`);
  }
  return value;
}

function integer(value, { field, min, max, optional = false }) {
  if (optional && (value === null || value === undefined || value === "")) {
    return null;
  }
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${field} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function dayInput(value, field, { optional = false } = {}) {
  if (optional && (value === null || value === undefined || value === "")) {
    return null;
  }
  const match = typeof value === "string" ? value.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  const date = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!date || date.toISOString().slice(0, 10) !== value || date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2100) {
    throw new HttpError(400, `${field} must be a valid date (YYYY-MM-DD).`);
  }
  return value;
}

function yearInput(value) {
  const year = typeof value === "string" && /^\d{4}$/.test(value) ? Number(value) : value;
  return integer(year, { field: "The year", min: 2000, max: 2100 });
}

// A Belt Explorer lock page, e.g. https://lpubelts.com/locks/2455f0ae.html?name=Master_Lock_140.
export function lpuUrlInput(value) {
  const url = text(value, { field: "The Belt Explorer link", max: 200 });
  if (url === "") {
    return "";
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== "https:" || !["lpubelts.com", "www.lpubelts.com"].includes(parsed.hostname)) {
    throw new HttpError(400, "The Belt Explorer link must be an https://lpubelts.com/ page.");
  }
  return parsed.href;
}

// A proof video: any https link (YouTube, Imgur, Reddit…).
function videoInput(value) {
  const url = text(value, { field: "The video link", max: 300 });
  if (url === "") {
    return "";
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== "https:") {
    throw new HttpError(400, "The video link must start with https://.");
  }
  return parsed.href;
}

function idList(value, field) {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 50 || !value.every((id) => typeof id === "string" && id.length <= 64)) {
    throw new HttpError(400, `${field} must be a list of IDs.`);
  }
  return [...new Set(value)];
}

// A field of a change: unchanged when left out of an update; checked (with its default) on a new entry.
const MERGE = (payload, row, key, column, check) => payload[key] === undefined && column in row ? row[column] : check(payload[key]);

// ---------------------------------------------------------------- the roadmap seed

// The roadmap starts from a private file (ROADMAP_SEED, a ConfigMap in homelab-gitops), imported
// once: afterwards it lives in the database and is changed in the app. The file:
//   { "summary": "…", "years": [ { "year": 2027, "belt": "white", "goal": "…", "targetLock": "…" } ] }
export function importRoadmapSeed(database, seedPath, clock = () => new Date()) {
  if (!seedPath || getSetting(database, "roadmap_seeded") || !existsSync(seedPath)) {
    return 0;
  }
  const seed = JSON.parse(readFileSync(seedPath, "utf8"));
  const years = Array.isArray(seed.years) ? seed.years : [];
  const at = clock().toISOString();
  let imported = 0;
  withTransaction(database, () => {
    const insert = database.prepare(`
      INSERT OR IGNORE INTO roadmap (year, belt, goal, target_lock, updated_at) VALUES (?, ?, ?, ?, ?)
    `);
    for (const entry of years.slice(0, 200)) {
      imported += Number(insert.run(
        yearInput(entry.year),
        choice(entry.belt ?? null, BELTS, "The belt", { optional: true }),
        text(entry.goal, { field: "The goal", max: 400, required: true }),
        text(entry.targetLock, { field: "The lock to aim for", max: 120 }),
        at
      ).changes);
    }
    if (typeof seed.summary === "string" && !getSetting(database, "summary")) {
      setSetting(database, "summary", text(seed.summary, { field: "The summary", max: 1000, singleLine: false }));
    }
    setSetting(database, "roadmap_seeded", at);
  });
  return imported;
}

// ---------------------------------------------------------------- reading

function readState(database, clock) {
  const locks = database.prepare("SELECT * FROM locks ORDER BY status, brand COLLATE NOCASE, model COLLATE NOCASE").all();
  const tools = database.prepare("SELECT * FROM tools ORDER BY retired, kind, name COLLATE NOCASE").all();
  const picks = database.prepare("SELECT * FROM picks ORDER BY picked_on DESC, created_at DESC").all();
  const sessions = database.prepare("SELECT * FROM sessions ORDER BY practiced_on DESC, created_at DESC").all();
  const roadmap = database.prepare("SELECT * FROM roadmap ORDER BY year").all();

  const pickTools = new Map();
  for (const { pick_id: pickId, tool_id: toolId } of database.prepare("SELECT * FROM pick_tools").all()) {
    pickTools.set(pickId, [...(pickTools.get(pickId) ?? []), toolId]);
  }
  const photos = new Map();
  for (const photo of database.prepare("SELECT * FROM photos ORDER BY created_at").all()) {
    photos.set(photo.pick_id, [...(photos.get(photo.pick_id) ?? []),
      { id: photo.id, url: `/uploads/${photo.id}.jpg`, caption: photo.caption }]);
  }
  const sessionLocks = new Map();
  for (const { session_id: sessionId, lock_id: lockId } of database.prepare("SELECT * FROM session_locks").all()) {
    sessionLocks.set(sessionId, [...(sessionLocks.get(sessionId) ?? []), lockId]);
  }

  // The first opening of each lock, and how often each one was opened and each tool used.
  const firstPick = new Map();
  const pickCount = new Map();
  const toolUse = new Map();
  for (const pick of [...picks].reverse()) {
    if (!firstPick.has(pick.lock_id)) firstPick.set(pick.lock_id, pick);
    pickCount.set(pick.lock_id, (pickCount.get(pick.lock_id) ?? 0) + 1);
    for (const toolId of pickTools.get(pick.id) ?? []) toolUse.set(toolId, (toolUse.get(toolId) ?? 0) + 1);
  }

  const lockById = new Map(locks.map((lock) => [lock.id, lock]));
  const year = String(clock().getUTCFullYear());
  const beltCounts = Object.fromEntries(BELTS.map((belt) => [belt, { owned: 0, opened: 0 }]));
  for (const lock of locks) {
    if (lock.belt && lock.status !== "wanted") {
      beltCounts[lock.belt].owned += lock.status === "owned" ? 1 : 0;
      beltCounts[lock.belt].opened += firstPick.has(lock.id) ? 1 : 0;
    }
  }
  const highestOpened = [...BELTS].reverse().find((belt) => beltCounts[belt].opened > 0) ?? null;
  const thisYear = sessions.filter((session) => session.practiced_on.startsWith(year));

  return {
    belts: BELTS,
    lockKinds: LOCK_KINDS,
    lockStatuses: LOCK_STATUSES,
    methods: METHODS,
    toolKinds: TOOL_KINDS,
    settings: {
      summary: getSetting(database, "summary"),
      beltHeld: getSetting(database, "belt_held") || null
    },
    stats: {
      highestOpened,
      beltCounts,
      picks: picks.length,
      locksOpened: firstPick.size,
      sessionsThisYear: thisYear.length,
      minutesThisYear: thisYear.reduce((total, session) => total + session.minutes, 0),
      picksThisYear: picks.filter((pick) => pick.picked_on.startsWith(year)).length
    },
    locks: locks.map((lock) => ({
      id: lock.id,
      brand: lock.brand,
      model: lock.model,
      kind: lock.kind,
      belt: lock.belt,
      status: lock.status,
      pins: lock.pins,
      lpuUrl: lock.lpu_url,
      acquiredOn: lock.acquired_on,
      notes: lock.notes,
      firstOpenedOn: firstPick.get(lock.id)?.picked_on ?? null,
      timesOpened: pickCount.get(lock.id) ?? 0
    })),
    tools: tools.map((tool) => ({
      id: tool.id,
      name: tool.name,
      kind: tool.kind,
      maker: tool.maker,
      bestUse: tool.best_use,
      notes: tool.notes,
      retired: tool.retired === 1,
      timesUsed: toolUse.get(tool.id) ?? 0
    })),
    picks: picks.map((pick) => ({
      id: pick.id,
      lockId: pick.lock_id,
      pickedOn: pick.picked_on,
      method: pick.method,
      seconds: pick.seconds,
      videoUrl: pick.video_url,
      notes: pick.notes,
      first: firstPick.get(pick.lock_id)?.id === pick.id,
      toolIds: pickTools.get(pick.id) ?? [],
      photos: photos.get(pick.id) ?? []
    })),
    sessions: sessions.map((session) => ({
      id: session.id,
      practicedOn: session.practiced_on,
      minutes: session.minutes,
      method: session.method,
      focus: session.focus,
      notes: session.notes,
      lockIds: sessionLocks.get(session.id) ?? []
    })),
    roadmap: roadmap.map((entry) => {
      const lock = entry.lock_id ? lockById.get(entry.lock_id) : null;
      const opened = lock ? picks.find((pick) => pick.lock_id === lock.id && pick.picked_on.startsWith(String(entry.year))) : null;
      return {
        year: entry.year,
        belt: entry.belt,
        goal: entry.goal,
        targetLock: entry.target_lock,
        lockId: entry.lock_id,
        openedOn: opened?.picked_on ?? null,
        done: entry.done_at !== null,
        doneAt: entry.done_at
      };
    })
  };
}

// ---------------------------------------------------------------- metrics

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function metricsText(database, dbPath) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const count = (table) => database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  const byStatus = Object.fromEntries(LOCK_STATUSES.map((status) => [status, 0]));
  for (const { status, count: number } of database.prepare("SELECT status, COUNT(*) AS count FROM locks GROUP BY status").all()) {
    byStatus[status] = number;
  }
  const photoBytes = database.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM photos").get().bytes;
  const dbSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(dbPath));
  const walSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}-wal`));
  return [
    "# HELP homelab_lockpicking_locks Locks in the journal, by status.",
    "# TYPE homelab_lockpicking_locks gauge",
    ...LOCK_STATUSES.map((status) => `homelab_lockpicking_locks{status="${status}"} ${byStatus[status]}`),
    "# HELP homelab_lockpicking_picks Locks opened (picks logged).",
    "# TYPE homelab_lockpicking_picks gauge",
    `homelab_lockpicking_picks ${count("picks")}`,
    "# HELP homelab_lockpicking_sessions Training sessions logged.",
    "# TYPE homelab_lockpicking_sessions gauge",
    `homelab_lockpicking_sessions ${count("sessions")}`,
    "# HELP homelab_lockpicking_tools Tools registered.",
    "# TYPE homelab_lockpicking_tools gauge",
    `homelab_lockpicking_tools ${count("tools")}`,
    "# HELP homelab_lockpicking_photos Proof photos uploaded.",
    "# TYPE homelab_lockpicking_photos gauge",
    `homelab_lockpicking_photos ${count("photos")}`,
    "# HELP homelab_lockpicking_photos_size_bytes Size of the proof photos.",
    "# TYPE homelab_lockpicking_photos_size_bytes gauge",
    `homelab_lockpicking_photos_size_bytes ${photoBytes}`,
    "# HELP homelab_lockpicking_db_up Whether the SQLite database can answer a query.",
    "# TYPE homelab_lockpicking_db_up gauge",
    "homelab_lockpicking_db_up 1",
    "# HELP homelab_lockpicking_db_size_bytes Size of the SQLite database file.",
    "# TYPE homelab_lockpicking_db_size_bytes gauge",
    `homelab_lockpicking_db_size_bytes ${dbSize}`,
    "# HELP homelab_lockpicking_db_wal_size_bytes Size of the SQLite write-ahead log.",
    "# TYPE homelab_lockpicking_db_wal_size_bytes gauge",
    `homelab_lockpicking_db_wal_size_bytes ${walSize}`,
    "# HELP homelab_lockpicking_db_query_duration_seconds Duration of a simple SQLite health query.",
    "# TYPE homelab_lockpicking_db_query_duration_seconds gauge",
    `homelab_lockpicking_db_query_duration_seconds ${queryDuration}`,
    ""
  ].join("\n") + authzMetrics();
}

function sendMetrics(response, database, dbPath) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(metricsText(database, dbPath));
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the app port can stay reachable
// from Traefik only.
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    try {
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app.database, app.dbPath);
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      return sendJson(response, 500, { error: "Internal server error." });
    }
  });
}

// ---------------------------------------------------------------- the app

export function createApp({
  dbPath = defaultDatabasePath(),
  photosDir = process.env.PHOTOS_DIR || join(dirname(resolve(dbPath === ":memory:" ? "./data/x" : dbPath)), "photos"),
  env = process.env,
  clock = () => new Date()
} = {}) {
  const database = createDatabase(dbPath);
  const separateMetrics = Boolean(env.METRICS_PORT);
  mkdirSync(photosDir, { recursive: true });
  const photoFile = (id) => join(photosDir, `${id}.jpg`);

  try {
    const imported = importRoadmapSeed(database, env.ROADMAP_SEED, clock);
    if (imported) {
      console.log(JSON.stringify({ level: "info", event: "roadmap_seeded", years: imported }));
    }
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "roadmap_seed_failed", message: error.message }));
  }

  // A personal journal: only the admin certificate opens it (homelab-docs app-identity.md). A
  // member certificate is refused on every API call and photo, like the cluster tools.
  function owner(request, pathname) {
    const identity = identityFromRequest(request, env);
    if (!identity) {
      recordDenied({ reason: "unauthenticated", action: "lockpicking.api", path: pathname });
      throw new HttpError(401, "Open this page with your personal lab certificate.");
    }
    if (identity.role !== "admin") {
      recordDenied({ reason: "forbidden", action: "lockpicking.open", identity, path: pathname });
      throw new HttpError(403, "This journal is private.");
    }
    return identity;
  }

  const lockRow = (id) => database.prepare("SELECT * FROM locks WHERE id = ?").get(id);
  const state = () => readState(database, clock);

  function requireRow(table, id, label) {
    const row = database.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    if (!row) {
      throw new HttpError(404, `${label} not found.`);
    }
    return row;
  }

  function checkIds(table, ids, label) {
    for (const id of ids) {
      if (!database.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) {
        throw new HttpError(400, `${label} ${id} does not exist.`);
      }
    }
    return ids;
  }

  function roomFor(table, label) {
    if (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count >= MAX_ROWS) {
      throw new HttpError(400, `The journal keeps at most ${MAX_ROWS} ${label}.`);
    }
  }

  function lockValues(payload, row = {}) {
    return {
      brand: MERGE(payload, row, "brand", "brand", (value) => text(value, { field: "The brand", max: 60, required: true })),
      model: MERGE(payload, row, "model", "model", (value) => text(value, { field: "The model", max: 80, required: true })),
      kind: MERGE(payload, row, "kind", "kind", (value) => choice(value, LOCK_KINDS, "The kind")),
      belt: MERGE(payload, row, "belt", "belt", (value) => choice(value, BELTS, "The belt", { optional: true })),
      status: MERGE(payload, row, "status", "status", (value) => choice(value, LOCK_STATUSES, "The status")),
      pins: MERGE(payload, row, "pins", "pins", (value) => text(value, { field: "The pins", max: 80 })),
      lpuUrl: MERGE(payload, row, "lpuUrl", "lpu_url", lpuUrlInput),
      acquiredOn: MERGE(payload, row, "acquiredOn", "acquired_on", (value) => dayInput(value, "The day it came", { optional: true })),
      notes: MERGE(payload, row, "notes", "notes", (value) => text(value, { field: "The notes", max: 1000, singleLine: false }))
    };
  }

  function toolValues(payload, row = {}) {
    return {
      name: MERGE(payload, row, "name", "name", (value) => text(value, { field: "The name", max: 80, required: true })),
      kind: MERGE(payload, row, "kind", "kind", (value) => choice(value, TOOL_KINDS, "The kind")),
      maker: MERGE(payload, row, "maker", "maker", (value) => text(value, { field: "The maker", max: 60 })),
      bestUse: MERGE(payload, row, "bestUse", "best_use", (value) => text(value, { field: "The best use", max: 300, singleLine: false })),
      notes: MERGE(payload, row, "notes", "notes", (value) => text(value, { field: "The notes", max: 1000, singleLine: false })),
      retired: payload.retired === undefined ? row.retired ?? 0 : (() => {
        if (typeof payload.retired !== "boolean") throw new HttpError(400, "Retired must be true or false.");
        return payload.retired ? 1 : 0;
      })()
    };
  }

  function pickValues(payload, row = {}) {
    return {
      lockId: MERGE(payload, row, "lockId", "lock_id", (value) => {
        if (typeof value !== "string" || !lockRow(value)) throw new HttpError(400, "Choose one of your locks.");
        return value;
      }),
      pickedOn: MERGE(payload, row, "pickedOn", "picked_on", (value) => dayInput(value, "The day")),
      method: MERGE(payload, row, "method", "method", (value) => choice(value, METHODS, "The method")),
      seconds: MERGE(payload, row, "seconds", "seconds", (value) => integer(value, { field: "The time (seconds)", min: 1, max: 86400, optional: true })),
      videoUrl: MERGE(payload, row, "videoUrl", "video_url", videoInput),
      notes: MERGE(payload, row, "notes", "notes", (value) => text(value, { field: "The notes", max: 1000, singleLine: false }))
    };
  }

  function sessionValues(payload, row = {}) {
    return {
      practicedOn: MERGE(payload, row, "practicedOn", "practiced_on", (value) => dayInput(value, "The day")),
      minutes: MERGE(payload, row, "minutes", "minutes", (value) => integer(value, { field: "The minutes", min: 1, max: 720 })),
      method: MERGE(payload, row, "method", "method", (value) => choice(value, METHODS, "The method", { optional: true })),
      focus: MERGE(payload, row, "focus", "focus", (value) => text(value, { field: "The focus", max: 120 })),
      notes: MERGE(payload, row, "notes", "notes", (value) => text(value, { field: "The notes", max: 1000, singleLine: false }))
    };
  }

  function roadmapValues(payload, row = {}) {
    return {
      belt: MERGE(payload, row, "belt", "belt", (value) => choice(value, BELTS, "The belt", { optional: true })),
      goal: MERGE(payload, row, "goal", "goal", (value) => text(value, { field: "The goal", max: 400, required: true, singleLine: false })),
      targetLock: MERGE(payload, row, "targetLock", "target_lock", (value) => text(value, { field: "The lock to aim for", max: 120 })),
      lockId: MERGE(payload, row, "lockId", "lock_id", (value) => {
        if (value === undefined || value === null || value === "") return null;
        if (typeof value !== "string" || !lockRow(value)) throw new HttpError(400, "Choose one of your locks, or none.");
        return value;
      }),
      doneAt: payload.done === undefined ? row.done_at ?? null : (() => {
        if (typeof payload.done !== "boolean") throw new HttpError(400, "Done must be true or false.");
        return payload.done ? (row.done_at ?? clock().toISOString()) : null;
      })()
    };
  }

  async function handleApi(request, response, url) {
    const { pathname } = url;
    const { method } = request;
    const identity = owner(request, pathname);
    const reply = (status = 200) => sendJson(response, status, state(), request);
    const at = () => clock().toISOString();

    if (method === "GET" && pathname === "/api/me") {
      return sendJson(response, 200, { user: { username: identity.user, role: identity.role }, today: at().slice(0, 10) });
    }
    if (method === "GET" && pathname === "/api/state") {
      return reply();
    }

    if (method === "PUT" && pathname === "/api/settings") {
      const payload = await readJson(request);
      if (payload.summary !== undefined) {
        setSetting(database, "summary", text(payload.summary, { field: "The summary", max: 1000, singleLine: false }));
      }
      if (payload.beltHeld !== undefined) {
        setSetting(database, "belt_held", choice(payload.beltHeld, BELTS, "The belt held", { optional: true }) ?? "");
      }
      return reply();
    }

    // ---- locks
    if (method === "POST" && pathname === "/api/locks") {
      roomFor("locks", "locks");
      const values = lockValues(await readJson(request));
      const time = at();
      database.prepare(`
        INSERT INTO locks (id, brand, model, kind, belt, status, pins, lpu_url, acquired_on, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), values.brand, values.model, values.kind, values.belt, values.status, values.pins,
        values.lpuUrl, values.acquiredOn, values.notes, time, time);
      return reply(201);
    }
    const lockId = routeId(pathname, /^\/api\/locks\/([^/]+)$/);
    if (lockId && method === "PUT") {
      const row = requireRow("locks", lockId, "Lock");
      const values = lockValues(await readJson(request), row);
      database.prepare(`
        UPDATE locks SET brand = ?, model = ?, kind = ?, belt = ?, status = ?, pins = ?, lpu_url = ?, acquired_on = ?,
          notes = ?, updated_at = ? WHERE id = ?
      `).run(values.brand, values.model, values.kind, values.belt, values.status, values.pins, values.lpuUrl,
        values.acquiredOn, values.notes, at(), lockId);
      return reply();
    }
    if (lockId && method === "DELETE") {
      requireRow("locks", lockId, "Lock");
      if (database.prepare("SELECT 1 FROM picks WHERE lock_id = ?").get(lockId)) {
        throw new HttpError(409, "This lock has openings logged: mark it as gone instead, to keep the proof.");
      }
      database.prepare("DELETE FROM locks WHERE id = ?").run(lockId);
      return reply();
    }

    // ---- tools
    if (method === "POST" && pathname === "/api/tools") {
      roomFor("tools", "tools");
      const values = toolValues(await readJson(request));
      const time = at();
      database.prepare(`
        INSERT INTO tools (id, name, kind, maker, best_use, notes, retired, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), values.name, values.kind, values.maker, values.bestUse, values.notes, values.retired, time, time);
      return reply(201);
    }
    const toolId = routeId(pathname, /^\/api\/tools\/([^/]+)$/);
    if (toolId && method === "PUT") {
      const row = requireRow("tools", toolId, "Tool");
      const values = toolValues(await readJson(request), row);
      database.prepare(`
        UPDATE tools SET name = ?, kind = ?, maker = ?, best_use = ?, notes = ?, retired = ?, updated_at = ? WHERE id = ?
      `).run(values.name, values.kind, values.maker, values.bestUse, values.notes, values.retired, at(), toolId);
      return reply();
    }
    if (toolId && method === "DELETE") {
      requireRow("tools", toolId, "Tool");
      database.prepare("DELETE FROM tools WHERE id = ?").run(toolId);
      return reply();
    }

    // ---- picks (locks opened)
    if (method === "POST" && pathname === "/api/picks") {
      roomFor("picks", "openings");
      const payload = await readJson(request);
      const values = pickValues(payload);
      const tools = checkIds("tools", idList(payload.toolIds, "The tools"), "Tool");
      const id = randomUUID();
      withTransaction(database, () => {
        database.prepare(`
          INSERT INTO picks (id, lock_id, picked_on, method, seconds, video_url, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, values.lockId, values.pickedOn, values.method, values.seconds, values.videoUrl, values.notes, at());
        for (const tool of tools) database.prepare("INSERT INTO pick_tools (pick_id, tool_id) VALUES (?, ?)").run(id, tool);
      });
      return sendJson(response, 201, { id, ...state() }, request);
    }
    const pickId = routeId(pathname, /^\/api\/picks\/([^/]+)$/);
    if (pickId && method === "PUT") {
      const row = requireRow("picks", pickId, "Opening");
      const payload = await readJson(request);
      const values = pickValues(payload, row);
      const tools = payload.toolIds === undefined ? null : checkIds("tools", idList(payload.toolIds, "The tools"), "Tool");
      withTransaction(database, () => {
        database.prepare(`
          UPDATE picks SET lock_id = ?, picked_on = ?, method = ?, seconds = ?, video_url = ?, notes = ? WHERE id = ?
        `).run(values.lockId, values.pickedOn, values.method, values.seconds, values.videoUrl, values.notes, pickId);
        if (tools) {
          database.prepare("DELETE FROM pick_tools WHERE pick_id = ?").run(pickId);
          for (const tool of tools) database.prepare("INSERT INTO pick_tools (pick_id, tool_id) VALUES (?, ?)").run(pickId, tool);
        }
      });
      return reply();
    }
    if (pickId && method === "DELETE") {
      requireRow("picks", pickId, "Opening");
      const photos = database.prepare("SELECT id FROM photos WHERE pick_id = ?").all(pickId).map((photo) => photo.id);
      database.prepare("DELETE FROM picks WHERE id = ?").run(pickId);
      for (const photo of photos) rmSync(photoFile(photo), { force: true });
      return reply();
    }

    const photoPickId = routeId(pathname, /^\/api\/picks\/([^/]+)\/photos$/);
    if (photoPickId && method === "POST") {
      requireRow("picks", photoPickId, "Opening");
      const caption = text(url.searchParams.get("caption"), { field: "The caption", max: 200 });
      if (database.prepare("SELECT COUNT(*) AS count FROM photos WHERE pick_id = ?").get(photoPickId).count >= MAX_PHOTOS_PER_PICK) {
        throw new HttpError(400, `An opening keeps at most ${MAX_PHOTOS_PER_PICK} photos.`);
      }
      roomFor("photos", "photos");
      const bytes = await readPhoto(request);
      const id = randomUUID();
      const temporary = `${photoFile(id)}.part`;
      writeFileSync(temporary, bytes);
      renameSync(temporary, photoFile(id));
      database.prepare("INSERT INTO photos (id, pick_id, caption, bytes, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, photoPickId, caption, bytes.length, at());
      return reply(201);
    }
    const photoId = routeId(pathname, /^\/api\/photos\/([^/]+)$/);
    if (photoId && method === "DELETE") {
      requireRow("photos", photoId, "Photo");
      database.prepare("DELETE FROM photos WHERE id = ?").run(photoId);
      rmSync(photoFile(photoId), { force: true });
      return reply();
    }

    // ---- training sessions
    if (method === "POST" && pathname === "/api/sessions") {
      roomFor("sessions", "sessions");
      const payload = await readJson(request);
      const values = sessionValues(payload);
      const locks = checkIds("locks", idList(payload.lockIds, "The locks"), "Lock");
      const id = randomUUID();
      withTransaction(database, () => {
        database.prepare(`
          INSERT INTO sessions (id, practiced_on, minutes, method, focus, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, values.practicedOn, values.minutes, values.method, values.focus, values.notes, at());
        for (const lock of locks) database.prepare("INSERT INTO session_locks (session_id, lock_id) VALUES (?, ?)").run(id, lock);
      });
      return reply(201);
    }
    const sessionId = routeId(pathname, /^\/api\/sessions\/([^/]+)$/);
    if (sessionId && method === "PUT") {
      const row = requireRow("sessions", sessionId, "Session");
      const payload = await readJson(request);
      const values = sessionValues(payload, row);
      const locks = payload.lockIds === undefined ? null : checkIds("locks", idList(payload.lockIds, "The locks"), "Lock");
      withTransaction(database, () => {
        database.prepare(`
          UPDATE sessions SET practiced_on = ?, minutes = ?, method = ?, focus = ?, notes = ? WHERE id = ?
        `).run(values.practicedOn, values.minutes, values.method, values.focus, values.notes, sessionId);
        if (locks) {
          database.prepare("DELETE FROM session_locks WHERE session_id = ?").run(sessionId);
          for (const lock of locks) database.prepare("INSERT INTO session_locks (session_id, lock_id) VALUES (?, ?)").run(sessionId, lock);
        }
      });
      return reply();
    }
    if (sessionId && method === "DELETE") {
      requireRow("sessions", sessionId, "Session");
      database.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
      return reply();
    }

    // ---- the roadmap
    if (method === "POST" && pathname === "/api/roadmap") {
      const payload = await readJson(request);
      const year = yearInput(payload.year);
      if (database.prepare("SELECT 1 FROM roadmap WHERE year = ?").get(year)) {
        throw new HttpError(409, `${year} already has a goal: change it instead.`);
      }
      const values = roadmapValues(payload);
      database.prepare(`
        INSERT INTO roadmap (year, belt, goal, target_lock, lock_id, done_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(year, values.belt, values.goal, values.targetLock, values.lockId, values.doneAt, at());
      return reply(201);
    }
    const roadmapYear = routeId(pathname, /^\/api\/roadmap\/(\d{4})$/);
    if (roadmapYear && (method === "PUT" || method === "DELETE")) {
      const year = yearInput(roadmapYear);
      const row = database.prepare("SELECT * FROM roadmap WHERE year = ?").get(year);
      if (!row) {
        throw new HttpError(404, "No goal for this year.");
      }
      if (method === "DELETE") {
        database.prepare("DELETE FROM roadmap WHERE year = ?").run(year);
        return reply();
      }
      const values = roadmapValues(await readJson(request), row);
      database.prepare(`
        UPDATE roadmap SET belt = ?, goal = ?, target_lock = ?, lock_id = ?, done_at = ?, updated_at = ? WHERE year = ?
      `).run(values.belt, values.goal, values.targetLock, values.lockId, values.doneAt, at(), year);
      return reply();
    }

    return sendJson(response, 404, { error: "Not found." });
  }

  // A proof photo: only for the owner, like the API.
  function sendUpload(request, response, id, pathname) {
    owner(request, pathname);
    if (!PHOTO_ID.test(id) || !database.prepare("SELECT 1 FROM photos WHERE id = ?").get(id)) {
      return sendJson(response, 404, { error: "Not found." });
    }
    const headers = { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=31536000, immutable", ...SECURITY_HEADERS, "ETag": `"${id}"` };
    if (request.headers["if-none-match"] === `"${id}"`) {
      response.writeHead(304, headers);
      return response.end();
    }
    let size;
    try {
      size = statSync(photoFile(id)).size;
    } catch {
      return sendJson(response, 404, { error: "Not found." });
    }
    headers["Content-Length"] = size;
    response.writeHead(200, headers);
    createReadStream(photoFile(id)).pipe(response);
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;
      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics" && !separateMetrics) {
        return sendMetrics(response, database, dbPath);
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }
      const upload = pathname.match(/^\/uploads\/([0-9a-f-]{36})\.jpg$/);
      if (upload && request.method === "GET") {
        return sendUpload(request, response, upload[1], pathname);
      }
      // Unknown paths answer 404 without asking for a certificate.
      if (!pathname.startsWith("/api/")) {
        return sendJson(response, 404, { error: "Not found." });
      }
      return await handleApi(request, response, url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        logError("request_failed", error, request);
      }
      if (!response.headersSent) {
        return sendJson(response, status, { error: status === 500 ? "Internal server error." : error.message });
      }
      response.destroy();
    }
  });

  server.database = database;
  server.dbPath = dbPath;
  server.on("close", () => database.close());
  return server;
}
