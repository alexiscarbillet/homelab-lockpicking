# homelab-lockpicking

A personal lockpicking journal: the locks opened, with proof; training sessions; the tools and
what each one is best at; the locks owned and wanted, with their belt; and a long roadmap with a
goal and a lock to aim for each year. Belts follow the community ranking of Lock Pickers United
(white, yellow, orange, green, blue, purple, brown, red, black). Only pick locks you own.

## Features

- **Opened:** a lock, the day, how (single pin picking, raking, bypass…), the time it took, the
  tools used, notes, proof photos (re-encoded in the browser to at most 2000 px, without camera
  metadata) and a proof video link. The first opening of each lock is marked.
- **Training:** sessions with the day, minutes, technique, focus and the locks practised on, and
  minutes per month over the last year.
- **Locks:** owned, wishlist or gone, with brand, model, kind, pins, belt and the lock's page on
  the [LPU Belt Explorer](https://lpubelts.com/). A lock with openings cannot be deleted (it holds
  the proof): mark it as gone.
- **Planning a buy:** type a model to find it among your locks and wishlist. If it is not there,
  one click searches the Belt Explorer (a web search limited to lpubelts.com, which has no search
  link of its own) or opens its full list; save the model to the wishlist with the belt you read
  there, and it is found next time. The app itself never calls the internet and ships no belt
  list.
- **Tools:** name, kind, maker, best use, notes, retired; how many openings each one was used on.
- **Roadmap:** one goal per year, with a belt to reach, the lock to aim to open (as text, or linked
  to one of your locks, which then shows when it was opened that year) and a done tick.
- **Overview:** the belt ladder (locks opened per belt), the belt held, this year's and next
  year's aims, and the latest openings.

## Access

Signed in by the household client certificate (no passwords). The journal is private: only a
certificate with the `admin` role opens it; any other one is refused (403) on every API call and
photo, and the refusal is counted in `homelab_authz_denied_total`.

## The roadmap seed

The roadmap is personal, so it is not in this repository. `ROADMAP_SEED` names a JSON file (in
the homelab, a private ConfigMap) that is imported once, into an empty roadmap; afterwards the
roadmap lives in the database and is changed in the app:

```json
{
  "summary": "Earn a black belt one day.",
  "years": [
    { "year": 2027, "belt": "white", "goal": "Open a first real lock", "targetLock": "A clear practice lock" }
  ]
}
```

## Run locally

Requires Node.js 24 or newer. No package install is needed.

```sh
DEV_IDENTITY=admin:alice npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/lockpicking.sqlite` and photos go to `./data/photos`; set `PORT`, `HOST`, `DB_PATH`,
`PHOTOS_DIR` or `ROADMAP_SEED` to change them. With `METRICS_PORT` set, `/metrics` is served only
on that port.

In the homelab, Traefik checks the household client certificate and passes its name (CN) and
role (OU) to the app; `src/identity.js` (the same file in every homelab app) reads them only when
`IDENTITY_REQUIRED=true`.

Run the tests with `npm test`.

## API

All under the admin certificate. Every change answers with the whole journal (`GET /api/state`).

- `GET /api/me`, `GET /api/state`; `PUT /api/settings` (`summary`, `beltHeld`).
- `POST /api/locks`, `PUT|DELETE /api/locks/:id` (`brand`, `model`, `kind`, `belt`, `status`,
  `pins`, `lpuUrl`, `acquiredOn`, `notes`).
- `POST /api/tools`, `PUT|DELETE /api/tools/:id` (`name`, `kind`, `maker`, `bestUse`, `notes`,
  `retired`).
- `POST /api/picks`, `PUT|DELETE /api/picks/:id` (`lockId`, `pickedOn`, `method`, `seconds`,
  `toolIds`, `videoUrl`, `notes`); `POST /api/picks/:id/photos?caption=` (a JPEG body, 4 MB at
  most, 10 per opening), `DELETE /api/photos/:id`, `GET /uploads/:id.jpg`.
- `POST /api/sessions`, `PUT|DELETE /api/sessions/:id` (`practicedOn`, `minutes`, `method`,
  `focus`, `lockIds`, `notes`).
- `POST /api/roadmap` (`year`, …), `PUT|DELETE /api/roadmap/:year` (`belt`, `goal`, `targetLock`,
  `lockId`, `done`).

## Operations

- `GET /healthz` checks the database. `/metrics`: `homelab_lockpicking_locks{status}`, picks,
  sessions, tools, photos and their size, `homelab_lockpicking_db_up`, database and WAL size,
  health query duration (no lock names or notes), and `homelab_authz_denied_total`.
- The container runs as UID/GID `1000:1000`, listens on port `8080` and keeps the database and
  the photos in `/data`; mount persistent storage there. Only Traefik may reach the app port: the
  identity header is trusted because of that network policy (`homelab-app` chart,
  `identity.enabled`).
- Logs are JSON and never contain notes or lock names.

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set, as
the `homelab-app` chart does, and sends the spans to VictoriaTraces. Without it, it does nothing.
The OpenTelemetry packages are the only runtime dependencies; CI scans them and the image with
Trivy.
