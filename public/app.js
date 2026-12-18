const $ = (id) => document.getElementById(id);

const TABS = ["overview", "picks", "training", "locks", "tools", "roadmap"];
const METHOD_LABELS = {
  spp: "Single pin picking", raking: "Raking", rocking: "Rocking", zipping: "Zipping", bypass: "Bypass",
  shimming: "Shimming", decoding: "Decoding", impressioning: "Impressioning", other: "Other"
};
const KIND_LABELS = {
  "pin-tumbler": "Pin tumbler", dimple: "Dimple", "disc-detainer": "Disc detainer", wafer: "Wafer", lever: "Lever",
  tubular: "Tubular", combination: "Combination", magnetic: "Magnetic", other: "Other"
};
const TOOL_LABELS = {
  hook: "Hook", "deep-hook": "Deep hook", "half-diamond": "Half diamond", rake: "Rake", ball: "Ball",
  "tension-bop": "Tension wrench, bottom of keyway", "tension-top": "Tension wrench / pry bar, top of keyway",
  "dimple-pick": "Dimple pick", "disc-detainer": "Disc detainer pick", decoder: "Decoder", shim: "Shim",
  "plug-spinner": "Plug spinner", other: "Other"
};
const STATUS_LABELS = { owned: "Owned", wanted: "Wishlist", gone: "Gone" };
// The Belt Explorer has no search link: a web search limited to the site finds a model's page.
const LPU_ALL = "https://lpubelts.com/locks/all-locks.html";
const lpuSearch = (query) => `https://duckduckgo.com/?q=${encodeURIComponent(`site:lpubelts.com ${query}`)}`;

let data = null;
let tab = "overview";

// ---------------------------------------------------------------- helpers

function make(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

function button(label, className, handler, attributes = {}) {
  const node = make("button", className, label);
  node.type = "button";
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.addEventListener("click", handler);
  return node;
}

function link(label, href, className = "") {
  const node = make("a", className, label);
  node.href = href;
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  return node;
}

async function request(path, { method = "GET", body, raw, type } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "Content-Type": "application/json" } : raw ? { "Content-Type": type } : {},
    body: body !== undefined ? JSON.stringify(body) : raw
  });
  const result = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  if (!response.ok) throw new Error(result?.error ?? `Request failed (${response.status}).`);
  return result;
}

async function change(path, options) {
  const result = await request(path, options);
  data = result;
  render();
  return result;
}

function showError(message) {
  $("page-error").textContent = message;
  $("page-error").hidden = !message;
}

function today() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

const thisYear = () => new Date().getFullYear();
const formatDay = (day) => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
  .format(new Date(`${day}T12:00:00Z`));
const beltLabel = (belt) => belt ? `${belt[0].toUpperCase()}${belt.slice(1)} belt` : "No belt yet";
const lockName = (lock) => lock ? `${lock.brand} ${lock.model}` : "A removed lock";
const lockById = (id) => data.locks.find((lock) => lock.id === id);
const toolById = (id) => data.tools.find((tool) => tool.id === id);

function beltChip(belt, extra = "") {
  return make("span", `belt belt-${belt ?? "none"} ${extra}`.trim(), belt ? beltLabel(belt) : "Unranked");
}

function duration(seconds) {
  if (!seconds) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return hours ? `${hours} h ${String(minutes).padStart(2, "0")}` : `${minutes}:${String(rest).padStart(2, "0")}`;
}

// "1:35", "95", "1:02:00" -> seconds; "" -> null.
function parseDuration(value) {
  const text = value.trim();
  if (!text) return null;
  if (!/^\d+(:\d{1,2}){0,2}$/.test(text)) throw new Error("Write the time as seconds, m:ss or h:mm:ss.");
  return text.split(":").map(Number).reduce((total, part) => total * 60 + part, 0) || null;
}

const lockOptions = (filter = () => true) => data.locks.filter(filter)
  .map((lock) => [lock.id, `${lockName(lock)}${lock.belt ? ` (${lock.belt})` : ""}`]);

// ---------------------------------------------------------------- the form dialog

let formSubmit = null;
let formRemove = null;

// fields: { name, label, type: text|textarea|select|date|number|checks|checkbox, options: [[value, label]],
// required, max, placeholder, hint }
function openForm({ title, fields, values = {}, submit, remove = null, submitLabel = "Save" }) {
  $("editor-heading").textContent = title;
  $("editor-error").textContent = "";
  $("editor-submit").textContent = submitLabel;
  $("editor-delete").hidden = !remove;
  const box = $("editor-fields");
  box.replaceChildren();
  for (const field of fields) {
    const value = values[field.name];
    if (field.type === "checkbox") {
      const label = make("label", "check");
      const input = make("input");
      input.type = "checkbox";
      input.name = field.name;
      input.checked = Boolean(value);
      label.append(input, ` ${field.label}`);
      box.append(label);
      continue;
    }
    if (field.type === "checks") {
      const set = make("fieldset", "checks");
      set.append(make("legend", "", field.label));
      if (!field.options.length) set.append(make("p", "muted", field.empty ?? "Nothing to choose yet."));
      for (const [optionValue, optionLabel] of field.options) {
        const label = make("label", "check");
        const input = make("input");
        input.type = "checkbox";
        input.name = field.name;
        input.value = optionValue;
        input.checked = (value ?? []).includes(optionValue);
        label.append(input, ` ${optionLabel}`);
        set.append(label);
      }
      box.append(set);
      continue;
    }
    const label = make("label");
    const caption = make("span", "", field.label);
    if (!field.required && field.type !== "select") caption.append(" ", make("small", "", "(optional)"));
    label.append(caption);
    let input;
    if (field.type === "textarea") {
      input = make("textarea");
      input.rows = field.rows ?? 3;
    } else if (field.type === "select") {
      input = make("select");
      if (!field.required) input.append(new Option(field.none ?? "—", ""));
      for (const [optionValue, optionLabel] of field.options) input.append(new Option(optionLabel, optionValue));
    } else {
      input = make("input");
      input.type = field.type ?? "text";
      if (field.type === "number") {
        input.inputMode = "numeric";
        input.step = "1";
        if (field.min !== undefined) input.min = String(field.min);
        if (field.maxValue !== undefined) input.max = String(field.maxValue);
      }
    }
    input.name = field.name;
    if (field.max) input.maxLength = field.max;
    if (field.placeholder) input.placeholder = field.placeholder;
    if (field.required) input.required = true;
    input.value = value ?? "";
    label.append(input);
    if (field.hint) label.append(field.hint instanceof Node ? field.hint : make("span", "hint", field.hint));
    box.append(label);
  }
  formSubmit = async () => {
    const result = {};
    for (const field of fields) {
      if (field.type === "checks") {
        result[field.name] = [...box.querySelectorAll(`input[name="${field.name}"]:checked`)].map((input) => input.value);
      } else if (field.type === "checkbox") {
        result[field.name] = box.querySelector(`input[name="${field.name}"]`).checked;
      } else {
        const raw = box.querySelector(`[name="${field.name}"]`).value;
        result[field.name] = field.type === "number" ? (raw === "" ? null : Number(raw))
          : field.type === "select" || field.type === "date" ? (raw === "" ? null : raw) : raw;
      }
    }
    await submit(result);
  };
  formRemove = remove;
  $("editor").showModal();
  box.querySelector("input:not([type=checkbox]), textarea, select")?.focus();
}

function setupForm() {
  $("editor-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("editor-submit").disabled = true;
    try {
      await formSubmit();
      $("editor").close();
    } catch (error) {
      $("editor-error").textContent = error.message;
    } finally {
      $("editor-submit").disabled = false;
    }
  });
  $("editor-cancel").addEventListener("click", () => $("editor").close());
  $("editor-delete").addEventListener("click", async () => {
    if (!formRemove || !confirm("Delete it for good?")) return;
    try {
      await formRemove();
      $("editor").close();
    } catch (error) {
      $("editor-error").textContent = error.message;
    }
  });
}

// ---------------------------------------------------------------- photos

// The photo is drawn again at most 2000 px wide or high and saved as JPEG: smaller to send and
// store, and without the camera's metadata (place, phone).
async function shrink(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const factor = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * factor);
  canvas.height = Math.round(bitmap.height * factor);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  for (const quality of [0.85, 0.75, 0.6]) {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= 3.8 * 1024 * 1024) return blob;
  }
  throw new Error("This photo is too large, even made smaller.");
}

async function uploadPhoto(pick, file) {
  let blob;
  try {
    blob = await shrink(file);
  } catch (error) {
    throw new Error(error.message?.includes("too large") ? error.message : "This file could not be read as a photo.");
  }
  await change(`/api/picks/${encodeURIComponent(pick.id)}/photos`, { method: "POST", raw: blob, type: "image/jpeg" });
}

let shownPhoto = null;

function openPhoto(photo) {
  shownPhoto = photo;
  $("photo-full").src = photo.url;
  $("photo-full").alt = photo.caption || "Proof photo";
  $("photo-caption").textContent = photo.caption;
  $("photo-dialog").showModal();
}

function setupPhotos() {
  $("photo-close").addEventListener("click", () => $("photo-dialog").close());
  $("photo-delete").addEventListener("click", async () => {
    if (!shownPhoto || !confirm("Delete this proof photo?")) return;
    try {
      await change(`/api/photos/${encodeURIComponent(shownPhoto.id)}`, { method: "DELETE" });
      $("photo-dialog").close();
    } catch (error) {
      showError(error.message);
    }
  });
}

// ---------------------------------------------------------------- forms per kind

function lockForm(lock = null, preset = {}) {
  const values = lock ?? { kind: "pin-tumbler", status: "owned", ...preset };
  const hint = make("span", "hint");
  hint.append("Find the model's belt: ", link("search the Belt Explorer", lpuSearch(`${values.brand ?? ""} ${values.model ?? ""}`.trim())),
    " or ", link("the full list", LPU_ALL), ", then paste its page here.");
  openForm({
    title: lock ? lockName(lock) : preset.status === "wanted" ? "A lock to buy" : "New lock",
    values,
    fields: [
      { name: "brand", label: "Brand", required: true, max: 60, placeholder: "Master Lock" },
      { name: "model", label: "Model", required: true, max: 80, placeholder: "140" },
      { name: "status", label: "Status", type: "select", required: true, options: Object.entries(STATUS_LABELS) },
      { name: "belt", label: "Belt", type: "select", none: "Unranked / not sure", options: data.belts.map((belt) => [belt, beltLabel(belt)]) },
      { name: "lpuUrl", label: "Belt Explorer page", type: "url", max: 200, placeholder: "https://lpubelts.com/locks/….html", hint },
      { name: "kind", label: "Kind", type: "select", required: true, options: Object.entries(KIND_LABELS) },
      { name: "pins", label: "Pins", max: 80, placeholder: "5 pins, 2 spools, 1 serrated" },
      { name: "acquiredOn", label: "Arrived on", type: "date" },
      { name: "notes", label: "Notes", type: "textarea", max: 1000 }
    ],
    submit: (body) => change(lock ? `/api/locks/${encodeURIComponent(lock.id)}` : "/api/locks", { method: lock ? "PUT" : "POST", body }),
    remove: lock ? () => change(`/api/locks/${encodeURIComponent(lock.id)}`, { method: "DELETE" }) : null
  });
}

function toolForm(tool = null) {
  openForm({
    title: tool ? tool.name : "New tool",
    values: tool ?? { kind: "hook" },
    fields: [
      { name: "name", label: "Name", required: true, max: 80, placeholder: "Short hook 0.025" },
      { name: "kind", label: "Kind", type: "select", required: true, options: Object.entries(TOOL_LABELS) },
      { name: "maker", label: "Maker", max: 60, placeholder: "Sparrows, Peterson, Multipick…" },
      { name: "bestUse", label: "Best use", type: "textarea", max: 300, placeholder: "Standard pins in open keyways; light tension" },
      { name: "notes", label: "Notes", type: "textarea", max: 1000 },
      { name: "retired", label: "Retired (broken, lost, replaced)", type: "checkbox" }
    ],
    submit: (body) => change(tool ? `/api/tools/${encodeURIComponent(tool.id)}` : "/api/tools", { method: tool ? "PUT" : "POST", body }),
    remove: tool ? () => change(`/api/tools/${encodeURIComponent(tool.id)}`, { method: "DELETE" }) : null
  });
}

function pickForm(pick = null, preset = {}) {
  const values = pick ? { ...pick, time: duration(pick.seconds) } : { pickedOn: today(), method: "spp", ...preset };
  openForm({
    title: pick ? `Opened: ${lockName(lockById(pick.lockId))}` : "A lock opened",
    values,
    fields: [
      { name: "lockId", label: "Lock", type: "select", required: true, options: lockOptions((lock) => lock.status !== "wanted" || lock.id === values.lockId) },
      { name: "pickedOn", label: "Day", type: "date", required: true },
      { name: "method", label: "How", type: "select", required: true, options: Object.entries(METHOD_LABELS) },
      { name: "time", label: "Time to open", placeholder: "1:35" },
      { name: "toolIds", label: "Tools used", type: "checks", options: data.tools.filter((tool) => !tool.retired || values.toolIds?.includes(tool.id)).map((tool) => [tool.id, tool.name]), empty: "Register your tools in the Tools tab." },
      { name: "videoUrl", label: "Proof video link", type: "url", max: 300, placeholder: "https://…" },
      { name: "notes", label: "Notes", type: "textarea", max: 1000, placeholder: "Binding order, false sets, what made it give" }
    ],
    submit: async ({ time, ...body }) => {
      body.seconds = parseDuration(time);
      await change(pick ? `/api/picks/${encodeURIComponent(pick.id)}` : "/api/picks", { method: pick ? "PUT" : "POST", body });
    },
    remove: pick ? () => change(`/api/picks/${encodeURIComponent(pick.id)}`, { method: "DELETE" }) : null
  });
}

function sessionForm(session = null) {
  openForm({
    title: session ? `Session of ${formatDay(session.practicedOn)}` : "A training session",
    values: session ?? { practicedOn: today(), minutes: 20, method: "spp" },
    fields: [
      { name: "practicedOn", label: "Day", type: "date", required: true },
      { name: "minutes", label: "Minutes", type: "number", required: true, min: 1, maxValue: 720 },
      { name: "method", label: "Technique", type: "select", none: "Mixed", options: Object.entries(METHOD_LABELS) },
      { name: "focus", label: "Focus", max: 120, placeholder: "Feeling spools, lighter tension" },
      { name: "lockIds", label: "Locks practised on", type: "checks", options: lockOptions((lock) => lock.status === "owned" || session?.lockIds.includes(lock.id)), empty: "Add your locks in the Locks tab." },
      { name: "notes", label: "Notes", type: "textarea", max: 1000 }
    ],
    submit: (body) => change(session ? `/api/sessions/${encodeURIComponent(session.id)}` : "/api/sessions", { method: session ? "PUT" : "POST", body }),
    remove: session ? () => change(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" }) : null
  });
}

function roadmapForm(entry = null) {
  const years = new Set(data.roadmap.map(({ year }) => year));
  let nextYear = thisYear();
  while (years.has(nextYear)) nextYear += 1;
  openForm({
    title: entry ? `Goal for ${entry.year}` : "A year's goal",
    values: entry ?? { year: nextYear },
    fields: [
      ...(entry ? [] : [{ name: "year", label: "Year", type: "number", required: true, min: 2000, maxValue: 2100 }]),
      { name: "belt", label: "Belt to reach this year", type: "select", none: "None (practice, maintenance)", options: data.belts.map((belt) => [belt, beltLabel(belt)]) },
      { name: "goal", label: "Goal", type: "textarea", required: true, max: 400 },
      { name: "targetLock", label: "The lock to aim to open", max: 120, placeholder: "A lock from the Green list" },
      { name: "lockId", label: "Linked to one of your locks", type: "select", none: "Not chosen yet", options: lockOptions() }
    ],
    submit: (body) => change(entry ? `/api/roadmap/${entry.year}` : "/api/roadmap", { method: entry ? "PUT" : "POST", body }),
    remove: entry ? () => change(`/api/roadmap/${entry.year}`, { method: "DELETE" }) : null
  });
}

// ---------------------------------------------------------------- rendering

function heading(title, actionLabel, action) {
  const row = make("div", "panel-heading");
  row.append(make("h2", "", title));
  if (actionLabel) row.append(button(actionLabel, "button button-primary", action));
  return row;
}

function empty(text) {
  return make("p", "empty", text);
}

function stat(value, label) {
  const box = make("div", "stat");
  box.append(make("strong", "", String(value)), make("span", "", label));
  return box;
}

function roadmapCard(entry, { compact = false } = {}) {
  const card = make("article", `goal${entry.done ? " goal-done" : ""}${entry.year === thisYear() ? " goal-now" : ""}${entry.year < thisYear() && !entry.done ? " goal-missed" : ""}`);
  const top = make("div", "goal-top");
  top.append(make("span", "goal-year", String(entry.year)));
  if (entry.belt) top.append(beltChip(entry.belt));
  card.append(top, make("p", "goal-text", entry.goal));
  const lock = entry.lockId ? lockById(entry.lockId) : null;
  if (entry.targetLock || lock) {
    const target = make("p", "goal-lock");
    target.append(make("span", "label", "Lock to open: "), lock ? lockName(lock) : entry.targetLock);
    if (entry.openedOn) target.append(make("span", "opened", ` opened ${formatDay(entry.openedOn)}`));
    card.append(target);
  }
  if (!compact) {
    const actions = make("div", "goal-actions");
    const toggle = make("label", "check");
    const box = make("input");
    box.type = "checkbox";
    box.checked = entry.done;
    box.addEventListener("change", () => change(`/api/roadmap/${entry.year}`, { method: "PUT", body: { done: box.checked } }).catch((error) => showError(error.message)));
    toggle.append(box, " Done");
    actions.append(toggle, button("Edit", "text-button", () => roadmapForm(entry)));
    card.append(actions);
  }
  return card;
}

function renderOverview(panel) {
  const { stats, settings } = data;
  const ladder = make("div", "ladder");
  for (const belt of data.belts) {
    const counts = stats.beltCounts[belt];
    const step = make("div", `step belt-${belt}${settings.beltHeld === belt ? " step-held" : ""}`);
    step.append(make("span", "step-name", belt), make("span", "step-count", `${counts.opened} opened`));
    step.title = `${beltLabel(belt)}: ${counts.owned} owned, ${counts.opened} opened`;
    ladder.append(step);
  }
  const held = make("div", "held");
  const select = make("select");
  select.id = "belt-held";
  select.append(new Option("No belt yet", ""));
  for (const belt of data.belts) select.append(new Option(beltLabel(belt), belt));
  select.value = settings.beltHeld ?? "";
  select.addEventListener("change", () => change("/api/settings", { method: "PUT", body: { beltHeld: select.value || null } }).catch((error) => showError(error.message)));
  const label = make("label", "", "Belt held ");
  label.htmlFor = "belt-held";
  held.append(label, select, make("span", "muted", stats.highestOpened ? ` · hardest lock opened: ${beltLabel(stats.highestOpened)}` : " · no lock opened yet"));

  const stats_ = make("div", "stats");
  stats_.append(
    stat(stats.locksOpened, "locks opened"),
    stat(stats.picksThisYear, `openings in ${thisYear()}`),
    stat(stats.sessionsThisYear, `sessions in ${thisYear()}`),
    stat(`${Math.round(stats.minutesThisYear / 6) / 10} h`, `training in ${thisYear()}`)
  );

  panel.append(make("h2", "", "Belts"), ladder, held, stats_);

  const now = data.roadmap.filter((entry) => entry.year === thisYear() || entry.year === thisYear() + 1);
  panel.append(make("h2", "", "This year's aim"));
  if (now.length) {
    const grid = make("div", "goals");
    for (const entry of now) grid.append(roadmapCard(entry));
    panel.append(grid);
  } else {
    panel.append(empty("No goal for this year in the roadmap yet."));
  }

  panel.append(heading("Latest openings", "Log an opening", () => pickForm()));
  const recent = data.picks.slice(0, 3);
  if (recent.length) {
    const list = make("div", "cards");
    for (const pick of recent) list.append(pickCard(pick));
    panel.append(list);
  } else {
    panel.append(empty("Nothing opened yet. The first lock is the white belt."));
  }
}

function pickCard(pick) {
  const lock = lockById(pick.lockId);
  const card = make("article", "card");
  const top = make("div", "card-top");
  const title = make("h3", "", lockName(lock));
  top.append(title, beltChip(lock?.belt));
  card.append(top);
  const facts = [formatDay(pick.pickedOn), METHOD_LABELS[pick.method]];
  if (pick.seconds) facts.push(`in ${duration(pick.seconds)}`);
  const meta = make("p", "meta", facts.join(" · "));
  if (pick.first) meta.prepend(make("span", "badge", "First open"), " ");
  card.append(meta);
  if (pick.toolIds.length) card.append(make("p", "meta", `With ${pick.toolIds.map((id) => toolById(id)?.name ?? "?").join(", ")}`));
  if (pick.notes) card.append(make("p", "notes", pick.notes));
  const proof = make("div", "proof");
  for (const photo of pick.photos) {
    const thumb = button("", "thumb", () => openPhoto(photo), { "aria-label": photo.caption || "Open the proof photo" });
    const image = make("img");
    image.src = photo.url;
    image.alt = "";
    image.loading = "lazy";
    thumb.append(image);
    proof.append(thumb);
  }
  if (pick.videoUrl) proof.append(link("▶ Video", pick.videoUrl, "video-link"));
  const pickFile = make("label", "file-pick", "📷 Add a photo");
  const file = make("input");
  file.type = "file";
  file.accept = "image/*";
  file.addEventListener("change", async () => {
    if (!file.files[0]) return;
    pickFile.firstChild.textContent = "Uploading…";
    try {
      await uploadPhoto(pick, file.files[0]);
    } catch (error) {
      showError(error.message);
      pickFile.firstChild.textContent = "📷 Add a photo";
    }
  });
  pickFile.append(file);
  proof.append(pickFile);
  card.append(proof);
  card.append(button("Edit", "text-button card-edit", () => pickForm(pick)));
  return card;
}

function renderPicks(panel) {
  panel.append(heading("Locks opened", "Log an opening", () => pickForm()));
  panel.append(make("p", "muted", "Each opening keeps its proof: photos of the open lock and a video link, as belt submissions ask."));
  if (!data.picks.length) return panel.append(empty("No opening logged yet."));
  const list = make("div", "cards");
  for (const pick of data.picks) list.append(pickCard(pick));
  panel.append(list);
}

function renderTraining(panel) {
  panel.append(heading("Training", "Log a session", () => sessionForm()));
  const month = today().slice(0, 7);
  const minutesThisMonth = data.sessions.filter((session) => session.practicedOn.startsWith(month)).reduce((total, session) => total + session.minutes, 0);
  const stats = make("div", "stats");
  stats.append(stat(`${minutesThisMonth} min`, "this month"), stat(data.stats.sessionsThisYear, `sessions in ${thisYear()}`),
    stat(`${Math.round(data.stats.minutesThisYear / 6) / 10} h`, `in ${thisYear()}`));
  panel.append(stats);

  // Minutes per month over the last 12 months.
  const months = [];
  const start = new Date();
  start.setDate(1);
  for (let index = 11; index >= 0; index -= 1) {
    const day = new Date(start.getFullYear(), start.getMonth() - index, 1);
    const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}`;
    months.push({ key, label: day.toLocaleString(undefined, { month: "short" }), minutes: 0 });
  }
  for (const session of data.sessions) {
    const entry = months.find(({ key }) => session.practicedOn.startsWith(key));
    if (entry) entry.minutes += session.minutes;
  }
  const most = Math.max(60, ...months.map(({ minutes }) => minutes));
  const chart = make("div", "months");
  chart.setAttribute("role", "img");
  chart.setAttribute("aria-label", `Training minutes per month: ${months.map(({ label, minutes }) => `${label} ${minutes}`).join(", ")}`);
  for (const { label, minutes } of months) {
    const column = make("div", "month");
    const bar = make("span", "month-bar");
    bar.style.height = `${Math.round((minutes / most) * 100)}%`;
    bar.title = `${minutes} min`;
    const holder = make("div", "month-track");
    holder.append(bar);
    column.append(holder, make("span", "month-label", label));
    chart.append(column);
  }
  panel.append(chart);

  if (!data.sessions.length) return panel.append(empty("No session yet. Short and regular beats long and rare."));
  const list = make("ul", "sessions");
  for (const session of data.sessions) {
    const item = make("li");
    const main = make("div");
    main.append(make("strong", "", `${formatDay(session.practicedOn)} · ${session.minutes} min`),
      make("span", "muted", ` ${session.method ? METHOD_LABELS[session.method] : "Mixed"}${session.focus ? ` · ${session.focus}` : ""}`));
    if (session.lockIds.length) main.append(make("p", "meta", session.lockIds.map((id) => lockName(lockById(id))).join(", ")));
    if (session.notes) main.append(make("p", "notes", session.notes));
    item.append(main, button("Edit", "text-button", () => sessionForm(session)));
    list.append(item);
  }
  panel.append(list);
}

// Looks a model up among my locks (owned, wishlist, gone), else points to the Belt Explorer.
function renderLookup(panel) {
  const box = make("div", "lookup");
  box.append(make("h2", "", "Planning a buy? Look up a model"));
  const input = make("input");
  input.type = "search";
  input.placeholder = "Abus 55/40, Master Lock 140…";
  input.setAttribute("aria-label", "Lock model");
  const results = make("div", "lookup-results");
  const words = (text) => text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
  const update = () => {
    results.replaceChildren();
    const query = input.value.trim();
    if (!query) return;
    const wanted = words(query);
    const matches = data.locks.filter((lock) => {
      const have = words(`${lock.brand} ${lock.model}`);
      return wanted.every((word) => have.some((part) => part.startsWith(word)));
    });
    for (const lock of matches) {
      const row = make("div", "match");
      row.append(beltChip(lock.belt), make("strong", "", lockName(lock)), make("span", "muted", STATUS_LABELS[lock.status]));
      if (lock.lpuUrl) row.append(link("Belt Explorer", lock.lpuUrl));
      row.append(button("Open", "text-button", () => lockForm(lock)));
      results.append(row);
    }
    const other = make("div", "match-new");
    other.append(make("span", "", matches.length ? "Another model? " : "Not in your journal yet. "),
      link("Search it on the Belt Explorer", lpuSearch(query)), " · ", link("full belt list", LPU_ALL), " · ",
      button("Save it to the wishlist…", "text-button", () => {
        const [brand, ...rest] = query.split(/\s+/);
        lockForm(null, { status: "wanted", brand, model: rest.join(" ") || brand });
      }));
    results.append(other);
  };
  input.addEventListener("input", update);
  box.append(input, results);
  panel.append(box);
}

function lockCard(lock) {
  const card = make("article", "card lock");
  const top = make("div", "card-top");
  top.append(make("h3", "", lockName(lock)), beltChip(lock.belt));
  card.append(top);
  const facts = [KIND_LABELS[lock.kind]];
  if (lock.pins) facts.push(lock.pins);
  card.append(make("p", "meta", facts.join(" · ")));
  if (lock.status !== "wanted") {
    card.append(make("p", lock.timesOpened ? "meta opened" : "meta", lock.timesOpened
      ? `Opened ${lock.timesOpened}× · first ${formatDay(lock.firstOpenedOn)}` : "Not opened yet"));
  }
  if (lock.notes) card.append(make("p", "notes", lock.notes));
  const actions = make("div", "card-actions");
  if (lock.lpuUrl) actions.append(link("Belt Explorer", lock.lpuUrl, "text-button"));
  if (lock.status === "owned") actions.append(button("Opened it!", "text-button", () => pickForm(null, { lockId: lock.id })));
  if (lock.status === "wanted") actions.append(button("Bought it", "text-button", () => change(`/api/locks/${encodeURIComponent(lock.id)}`, { method: "PUT", body: { status: "owned", acquiredOn: today() } }).catch((error) => showError(error.message))));
  actions.append(button("Edit", "text-button", () => lockForm(lock)));
  card.append(actions);
  return card;
}

function renderLocks(panel) {
  renderLookup(panel);
  panel.append(heading("My locks", "Add a lock", () => lockForm()));
  const beltOrder = (lock) => lock.belt ? data.belts.indexOf(lock.belt) : -1;
  for (const status of ["owned", "wanted", "gone"]) {
    const locks = data.locks.filter((lock) => lock.status === status).sort((a, b) => beltOrder(a) - beltOrder(b));
    if (!locks.length && status !== "owned") continue;
    panel.append(make("h3", "group-title", `${STATUS_LABELS[status]} (${locks.length})`));
    if (!locks.length) {
      panel.append(empty("No lock yet: a clear practice lock and a cheap padlock make a good start."));
      continue;
    }
    const list = make("div", "cards");
    for (const lock of locks) list.append(lockCard(lock));
    panel.append(list);
  }
}

function renderTools(panel) {
  panel.append(heading("Tools", "Add a tool", () => toolForm()));
  if (!data.tools.length) return panel.append(empty("No tool yet. A short hook and two tension wrenches (bottom and top of keyway) go a long way."));
  const list = make("div", "cards");
  for (const tool of data.tools) {
    const card = make("article", `card${tool.retired ? " retired" : ""}`);
    const top = make("div", "card-top");
    top.append(make("h3", "", tool.name), make("span", "tag", TOOL_LABELS[tool.kind]));
    card.append(top);
    const facts = [];
    if (tool.maker) facts.push(tool.maker);
    facts.push(tool.timesUsed ? `used on ${tool.timesUsed} opening${tool.timesUsed > 1 ? "s" : ""}` : "not used on an opening yet");
    if (tool.retired) facts.push("retired");
    card.append(make("p", "meta", facts.join(" · ")));
    if (tool.bestUse) {
      const best = make("p", "best");
      best.append(make("span", "label", "Best for: "), tool.bestUse);
      card.append(best);
    }
    if (tool.notes) card.append(make("p", "notes", tool.notes));
    card.append(button("Edit", "text-button card-edit", () => toolForm(tool)));
    list.append(card);
  }
  panel.append(list);
}

function renderRoadmap(panel) {
  panel.append(heading("Roadmap", "Add a year", () => roadmapForm()));
  if (!data.roadmap.length) return panel.append(empty("No roadmap yet: add a goal per year, with the belt and the lock to aim for."));
  const done = data.roadmap.filter((entry) => entry.done).length;
  const bar = make("div", "bar");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", String(data.roadmap.length));
  bar.setAttribute("aria-valuenow", String(done));
  bar.setAttribute("aria-label", `${done} of ${data.roadmap.length} years done`);
  const fill = make("span");
  fill.style.width = `${Math.round((done / data.roadmap.length) * 100)}%`;
  bar.append(fill);
  panel.append(bar, make("p", "muted", `${done} of ${data.roadmap.length} years done.`));
  const list = make("div", "goals timeline");
  for (const entry of data.roadmap) list.append(roadmapCard(entry));
  panel.append(list);
  list.querySelector(".goal-now")?.scrollIntoView?.({ block: "nearest" });
}

const RENDER = { overview: renderOverview, picks: renderPicks, training: renderTraining, locks: renderLocks, tools: renderTools, roadmap: renderRoadmap };

function render() {
  $("summary").textContent = data.settings.summary || "Log the locks you open, your training and your tools, and keep a yearly aim.";
  $("headline").textContent = data.settings.beltHeld ? `${beltLabel(data.settings.beltHeld)}, and onwards` : "Towards the black belt";
  for (const button_ of document.querySelectorAll(".tab")) {
    const active = button_.dataset.tab === tab;
    button_.setAttribute("aria-selected", String(active));
    button_.classList.toggle("tab-active", active);
  }
  for (const name of TABS) {
    const panel = $(`panel-${name}`);
    panel.hidden = name !== tab;
    if (name === tab) {
      panel.replaceChildren();
      RENDER[name](panel);
    }
  }
}

function selectTab(name) {
  tab = TABS.includes(name) ? name : "overview";
  if (location.hash !== `#${tab}`) history.replaceState(null, "", `#${tab}`);
  render();
}

async function start() {
  setupForm();
  setupPhotos();
  for (const node of document.querySelectorAll(".tab")) node.addEventListener("click", () => selectTab(node.dataset.tab));
  window.addEventListener("hashchange", () => selectTab(location.hash.slice(1)));
  $("edit-summary").addEventListener("click", () => openForm({
    title: "The long aim",
    values: { summary: data.settings.summary },
    fields: [{ name: "summary", label: "Summary", type: "textarea", max: 1000, rows: 5 }],
    submit: (body) => change("/api/settings", { method: "PUT", body })
  }));
  try {
    data = await request("/api/state");
  } catch (error) {
    showError(error.message);
    return;
  }
  $("app").hidden = false;
  selectTab(location.hash.slice(1));
}

start();
