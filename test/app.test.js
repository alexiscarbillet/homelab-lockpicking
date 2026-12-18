import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer } from "../src/app.js";
import { resetAuthzMetrics } from "../src/identity.js";

// What Traefik's passTLSClientCert middleware sends for a personal certificate.
const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const as = (user, role) => ({ "X-Forwarded-Tls-Client-Cert-Info": cert(role, user) });
const admin = as("alice", "admin");
const member = as("bob", "member");

// The smallest file the server takes as a JPEG: FF D8 FF … FF D9, at least 100 bytes.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(120), Buffer.from([0xff, 0xd9])]);

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function startApp(t, env = {}, seed = null) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-lockpicking-test-"));
  if (seed) {
    await writeFile(join(directory, "seed.json"), JSON.stringify(seed));
    env = { ...env, ROADMAP_SEED: join(directory, "seed.json") };
  }
  const server = createApp({
    dbPath: join(directory, "lockpicking.sqlite"),
    photosDir: join(directory, "photos"),
    env: { IDENTITY_REQUIRED: "true", ...env },
    clock: () => new Date("2027-03-01T12:00:00Z")
  });
  // One hook: Windows cannot delete an open database, so close the server first.
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, directory, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function call(baseUrl, path, identity = admin, { method = "GET", body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...identity },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  return { status: response.status, data };
}

test("only the admin certificate opens the journal", async (t) => {
  resetAuthzMetrics();
  const { baseUrl, server } = await startApp(t);
  assert.equal((await call(baseUrl, "/api/state")).status, 200);
  const refused = await call(baseUrl, "/api/state", member);
  assert.equal(refused.status, 403);
  assert.equal(refused.data.error, "This journal is private.");
  assert.equal((await call(baseUrl, "/api/locks", member, { method: "POST", body: { brand: "A", model: "B", kind: "wafer", status: "owned" } })).status, 403);
  assert.equal((await call(baseUrl, "/api/state", {})).status, 401);
  // The page itself is static (behind Traefik's mTLS) and tells a member it is private.
  assert.equal((await fetch(`${baseUrl}/`)).status, 200);

  const metrics = createMetricsServer(server);
  metrics.listen(0, "127.0.0.1");
  await once(metrics, "listening");
  t.after(() => closeServer(metrics));
  const text = await (await fetch(`http://127.0.0.1:${metrics.address().port}/metrics`)).text();
  assert.match(text, /homelab_authz_denied_total\{reason="forbidden",action="lockpicking.open",user="bob",role="member"\} 2/);
  assert.match(text, /homelab_lockpicking_locks\{status="owned"\} 0/);
});

test("locks, tools, openings with proof, and the belt stats", async (t) => {
  const { baseUrl, directory } = await startApp(t);
  let { status, data } = await call(baseUrl, "/api/locks", admin, { method: "POST", body: {
    brand: "Master Lock", model: "140", kind: "pin-tumbler", belt: "yellow", status: "owned", pins: "4 standard",
    lpuUrl: "https://lpubelts.com/locks/2455f0ae.html?name=Master_Lock_140_Series"
  } });
  assert.equal(status, 201);
  const lock = data.locks[0];
  assert.equal(lock.belt, "yellow");
  assert.equal(lock.timesOpened, 0);

  assert.equal((await call(baseUrl, "/api/locks", admin, { method: "POST", body: {
    brand: "X", model: "Y", kind: "pin-tumbler", status: "owned", lpuUrl: "https://example.com/lock"
  } })).status, 400);
  assert.equal((await call(baseUrl, "/api/locks", admin, { method: "POST", body: {
    brand: "X", model: "Y", kind: "pin-tumbler", status: "owned", belt: "pink"
  } })).status, 400);

  ({ data } = await call(baseUrl, "/api/tools", admin, { method: "POST", body: {
    name: "Short hook", kind: "hook", maker: "Sparrows", bestUse: "Standard pins, open keyways"
  } }));
  const tool = data.tools[0];
  assert.equal(tool.bestUse, "Standard pins, open keyways");

  ({ status, data } = await call(baseUrl, "/api/picks", admin, { method: "POST", body: {
    lockId: lock.id, pickedOn: "2027-02-14", method: "spp", seconds: 95, toolIds: [tool.id],
    videoUrl: "https://youtu.be/example"
  } }));
  assert.equal(status, 201);
  const pickId = data.id;
  assert.equal(data.picks[0].first, true);
  assert.deepEqual(data.picks[0].toolIds, [tool.id]);
  assert.equal(data.locks[0].firstOpenedOn, "2027-02-14");
  assert.equal(data.tools[0].timesUsed, 1);
  assert.equal(data.stats.highestOpened, "yellow");
  assert.deepEqual(data.stats.beltCounts.yellow, { owned: 1, opened: 1 });

  assert.equal((await call(baseUrl, "/api/picks", admin, { method: "POST", body: {
    lockId: lock.id, pickedOn: "2027-02-30", method: "spp"
  } })).status, 400);
  assert.equal((await call(baseUrl, "/api/picks", admin, { method: "POST", body: {
    lockId: lock.id, pickedOn: "2027-02-20", method: "spp", videoUrl: "javascript:alert(1)"
  } })).status, 400);

  // A proof photo, served only to the admin, removed with its opening.
  const upload = await fetch(`${baseUrl}/api/picks/${pickId}/photos?caption=Open`, {
    method: "POST", headers: { "Content-Type": "image/jpeg", ...admin }, body: JPEG
  });
  assert.equal(upload.status, 201);
  const photo = (await upload.json()).picks[0].photos[0];
  assert.equal(photo.caption, "Open");
  assert.equal((await fetch(`${baseUrl}${photo.url}`, { headers: admin })).status, 200);
  assert.equal((await fetch(`${baseUrl}${photo.url}`, { headers: member })).status, 403);
  const notJpeg = await fetch(`${baseUrl}/api/picks/${pickId}/photos`, {
    method: "POST", headers: { "Content-Type": "image/jpeg", ...admin }, body: Buffer.alloc(200)
  });
  assert.equal(notJpeg.status, 400);

  // A lock with openings is kept (the proof): it can be marked gone.
  assert.equal((await call(baseUrl, `/api/locks/${lock.id}`, admin, { method: "DELETE" })).status, 409);
  ({ data } = await call(baseUrl, `/api/locks/${lock.id}`, admin, { method: "PUT", body: { status: "gone" } }));
  assert.equal(data.locks[0].status, "gone");
  assert.equal(data.locks[0].model, "140");

  assert.equal((await call(baseUrl, `/api/picks/${pickId}`, admin, { method: "DELETE" })).status, 200);
  assert.deepEqual(await readdir(join(directory, "photos")), []);
  assert.equal((await call(baseUrl, `/api/locks/${lock.id}`, admin, { method: "DELETE" })).status, 200);
});

test("training sessions and their locks", async (t) => {
  const { baseUrl } = await startApp(t);
  let { data } = await call(baseUrl, "/api/locks", admin, { method: "POST", body: {
    brand: "Covert Instruments", model: "Practice lock", kind: "pin-tumbler", belt: "white", status: "owned"
  } });
  const lock = data.locks[0];
  ({ data } = await call(baseUrl, "/api/sessions", admin, { method: "POST", body: {
    practicedOn: "2027-02-27", minutes: 25, method: "spp", focus: "Light tension", lockIds: [lock.id]
  } }));
  assert.equal(data.sessions[0].minutes, 25);
  assert.deepEqual(data.sessions[0].lockIds, [lock.id]);
  assert.equal(data.stats.minutesThisYear, 25);
  assert.equal((await call(baseUrl, "/api/sessions", admin, { method: "POST", body: {
    practicedOn: "2027-02-27", minutes: 0
  } })).status, 400);
  assert.equal((await call(baseUrl, "/api/sessions", admin, { method: "POST", body: {
    practicedOn: "2027-02-27", minutes: 10, lockIds: ["nope"]
  } })).status, 400);
  ({ data } = await call(baseUrl, `/api/sessions/${data.sessions[0].id}`, admin, { method: "PUT", body: { minutes: 40, lockIds: [] } }));
  assert.equal(data.sessions[0].minutes, 40);
  assert.deepEqual(data.sessions[0].lockIds, []);
});

test("the roadmap is seeded once from the private file, then edited in the app", async (t) => {
  const seed = {
    summary: "Black belt one day.",
    years: [
      { year: 2027, belt: "white", goal: "Open a first real lock", targetLock: "A clear practice lock" },
      { year: 2028, belt: "yellow", goal: "Single-pin pick standard locks" }
    ]
  };
  const { baseUrl, server } = await startApp(t, {}, seed);
  let { data } = await call(baseUrl, "/api/state");
  assert.equal(data.settings.summary, "Black belt one day.");
  assert.deepEqual(data.roadmap.map(({ year, belt }) => [year, belt]), [[2027, "white"], [2028, "yellow"]]);
  assert.equal(data.roadmap[0].targetLock, "A clear practice lock");

  // Delete a year: a restart does not import the seed again.
  await call(baseUrl, "/api/roadmap/2028", admin, { method: "DELETE" });
  const second = createApp({ dbPath: server.dbPath, photosDir: join(server.dbPath, "..", "photos"),
    env: { IDENTITY_REQUIRED: "true", ROADMAP_SEED: join(server.dbPath, "..", "seed.json") } });
  assert.equal(second.database.prepare("SELECT COUNT(*) AS count FROM roadmap").get().count, 1);
  second.database.close();

  ({ data } = await call(baseUrl, "/api/locks", admin, { method: "POST", body: {
    brand: "Brinks", model: "Padlock", kind: "pin-tumbler", belt: "white", status: "owned"
  } }));
  const lock = data.locks[0];
  ({ data } = await call(baseUrl, "/api/roadmap/2027", admin, { method: "PUT", body: { lockId: lock.id, done: true } }));
  assert.equal(data.roadmap[0].lockId, lock.id);
  assert.equal(data.roadmap[0].done, true);
  assert.equal(data.roadmap[0].openedOn, null);
  ({ data } = await call(baseUrl, "/api/picks", admin, { method: "POST", body: { lockId: lock.id, pickedOn: "2027-02-28", method: "raking" } }));
  assert.equal(data.roadmap[0].openedOn, "2027-02-28");

  assert.equal((await call(baseUrl, "/api/roadmap", admin, { method: "POST", body: { year: 2027, goal: "Again" } })).status, 409);
  assert.equal((await call(baseUrl, "/api/roadmap", admin, { method: "POST", body: { year: 2029, belt: null, goal: "Maintenance" } })).status, 201);
  ({ data } = await call(baseUrl, "/api/settings", admin, { method: "PUT", body: { beltHeld: "white", summary: "Changed" } }));
  assert.equal(data.settings.beltHeld, "white");
  assert.equal(data.settings.summary, "Changed");
});

test("without a seed file the roadmap starts empty", async (t) => {
  const { baseUrl } = await startApp(t, { ROADMAP_SEED: "/does/not/exist.json" });
  const { data } = await call(baseUrl, "/api/state");
  assert.deepEqual(data.roadmap, []);
  assert.equal(existsSync("/does/not/exist.json"), false);
});
