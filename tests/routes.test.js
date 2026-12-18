// Route-level smoke tests with a mocked Notion client, Express app and Make webhook.
// Run: node tests/routes.test.js
const fs = require("fs"), vm = require("vm"), assert = require("assert");
const env = { NOTION_DB_SUBMISSIONS: "SUBS", NOTION_DB_DRAWINGS: "DWGS", NOTION_DB_TEAM: "TEAM", NOTION_DB_TASKS: "TASKS", MAKE_ACTIONS_WEBHOOK: "https://hook.test/actions" };
const feed = [];
// Minimal Netlify Blobs stub. getWithMetadata/etag is modelled because addNotification
// compare-and-swaps on the etag (dozens of cr-ingest calls can land at once). Both reads
// hand back a *snapshot*, as a real store does over the wire — returning the live array
// would hide exactly the lost-update bug the CAS retry exists to prevent.
let feedEtag = 0;
const splitBlobs = new Map();   // the comment-splits store: split progress kept between runs
const blobs = { getStore: (name) => name === "comment-splits" ? {
  get: async (k) => splitBlobs.has(k) ? JSON.parse(splitBlobs.get(k)) : null,
  setJSON: async (k, v) => { splitBlobs.set(k, JSON.stringify(v)); },
  delete: async (k) => { splitBlobs.delete(k); },
} : ({
  get:             async () => feed.slice(),
  getWithMetadata: async () => (feed.length ? { data: feed.slice(), etag: `e${feedEtag}` } : null),
  setJSON:         async (_k, v, opts) => {
    if (opts?.onlyIfMatch && opts.onlyIfMatch !== `e${feedEtag}`) return { modified: false };
    if (opts?.onlyIfNew  && feed.length)                         return { modified: false };
    feed.splice(0, feed.length, ...v); feedEtag++;
    return { modified: true };
  },
}) };
const webhooks = [];
// Dropbox, for the moves Drawing Flow makes itself: a folder of files, calls recorded, and a
// queue of statuses to answer with first (e.g. a 429) before behaving normally.
const dbx = { files: {}, folders: new Set(), calls: [], once: {}, written: {}, content: {} };
let extraDwgs = [];   // more MDS rows for a test   // once[endpoint] = replies to give first
const dbxReply = (status, obj, headers = {}) => ({ ok: status < 300, status, headers: { get: (k) => headers[k] ?? null }, text: async () => JSON.stringify(obj), json: async () => obj });
const dropboxFake = (url, opts) => {
  if (/oauth2\/token/.test(url)) return dbxReply(200, { access_token: "tok", expires_in: 14400 });
  if (/content\.dropboxapi\.com\/2\/files\/download/.test(url)) { const b = dbx.content[JSON.parse(opts.headers["Dropbox-API-Arg"]).path]; return { ok: !!b, status: b ? 200 : 409, arrayBuffer: async () => b ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : new ArrayBuffer(0), text: async () => "" }; }
  if (/content\.dropboxapi\.com/.test(url)) { const pth = JSON.parse(opts.headers["Dropbox-API-Arg"]).path; dbx.written[pth] = String(opts.body);
    if (opts.body instanceof Uint8Array) { dbx.files[pth] = 1; dbx.content[pth] = opts.body; } return dbxReply(200, {}); }
  const ep = url.replace("https://api.dropboxapi.com/2/", ""), body = JSON.parse(opts.body);
  dbx.calls.push({ ep, body });
  if (dbx.once[ep]?.length) return dbx.once[ep].shift();
  if (ep === "files/list_folder") {
    const inside = (p) => p.startsWith(body.path + "/") && !p.slice(body.path.length + 1).includes("/");
    return dbxReply(200, { has_more: false, entries: [
      ...[...dbx.folders].filter(inside).map((p) => ({ ".tag": "folder", name: p.split("/").pop(), path_display: p })),
      ...Object.keys(dbx.files).filter(inside).map((p) => ({ ".tag": "file", name: p.split("/").pop(), path_display: p, server_modified: "2026-12-15T10:00:00Z" })),
    ] });
  }
  if (ep === "files/move_v2") {
    if (!dbx.files[body.from_path]) return dbxReply(409, { error_summary: "from_lookup/not_found/" });
    dbx.files[body.to_path] = 1; delete dbx.files[body.from_path]; return dbxReply(200, { metadata: {} });
  }
  if (ep === "files/create_folder_v2") return dbxReply(409, { error_summary: "path/conflict/folder/" });
  if (ep === "files/move_batch_v2") {
    for (const m of body.entries) { dbx.files[m.to_path] = 1; delete dbx.files[m.from_path]; }
    return dbxReply(200, { ".tag": "async_job_id", async_job_id: "job1" });
  }
  if (ep === "files/move_batch/check_v2") return dbxReply(200, { ".tag": "complete", entries: dbx.calls.filter((c) => c.ep === "files/move_batch_v2").pop().body.entries.map(() => ({ ".tag": "success" })) });
  return dbxReply(200, {});
};
const backgroundCalls = [];
const fetchMock = async (url, opts) => {
  if (/dropboxapi\.com/.test(url)) return dropboxFake(url, opts);
  if (/sort-inbox-background/.test(url)) { backgroundCalls.push(url); return { ok: true, status: 202, text: async () => "" }; }
  webhooks.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, text: async () => "Accepted" };
};
// pdf-lib checks its arguments' types, and arrays made inside the vm context are another realm's:
// hand them over as this realm's
const realPdf = require("pdf-lib");
const wrapDoc = (d) => new Proxy(d, { get(t, k) { if (k === "__real") return t; if (k === "copyPages") return (src, idx) => t.copyPages(src.__real || src, Array.from(idx)); const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
const pdfLibVm = { PDFDocument: { load: async (b, o) => wrapDoc(await realPdf.PDFDocument.load(new Uint8Array(b), { ...o })), create: async () => wrapDoc(await realPdf.PDFDocument.create()) } };
const mod = { exports: {} };
const srcPath = fs.existsSync(__dirname + "/drawing-flow.js") ? __dirname + "/drawing-flow.js" : __dirname + "/../drawing-flow.js";
vm.runInNewContext(fs.readFileSync(srcPath, "utf8"),
  { module: mod, exports: mod.exports, require: (n) => n === "pdf-lib" ? pdfLibVm : n === "@netlify/blobs" ? blobs
      : n === "./public/lanes.js" ? require(srcPath.replace(/drawing-flow\.js$/, "public/lanes.js")) : require(n), process: { env }, console: { ...console, log(){}, warn(){} }, fetch: fetchMock, setTimeout, Promise, Date, Map, Set, JSON, Math, Buffer, URLSearchParams, Uint8Array, ArrayBuffer });

// ---- Notion mock ---------------------------------------------------------
const title = (t) => ({ title: [{ plain_text: t }] });
const rt    = (t) => ({ rich_text: t ? [{ plain_text: t, text: { content: t } }] : [] });
const rel   = (...ids) => ({ relation: ids.map((id) => ({ id })) });
const sel   = (n) => ({ select: n ? { name: n } : null });
const pages = {
  task1: { id: "task1", properties: { "Item Name": title("Suffix 003 Reception desk"), "Item No.": { formula: { type: "string", string: "003" } }, "Person": rel("dtAI") } },
  task2: { id: "task2", properties: { "Item Name": title("Suffix 004 Bar"), "Item No.": { formula: { type: "string", string: "004" } }, "Person": rel() } },
  // Real pair from the Tasks DB: a base item and its derivative, whose Item No. formula reads the same.
  task200:  { id: "task200",  properties: { "Item Name": title("Suffix 200 - LIN-804 Soft Cell Wall Panelling"), "Item No.": { formula: { type: "string", string: "200" } }, "Person": rel("dtAI") } },
  task200d: { id: "task200d", properties: { "Item Name": title("Suffix 200_1 - LIN-804 Soft Cell Wall Panelling - Lobby"), "Item No.": { formula: { type: "string", string: "200" } }, "Person": rel("dtAI") } },
  // Projects. The PCSA variants are superseded by their main project, but their Items are
  // still in the Tasks DB under "Suffix NNN (PCSA)" names, so they stay findTask candidates.
  proj354:     { id: "proj354",     properties: { "Project Name": title("24-354 - EIT Auditorium") } },
  proj367:     { id: "proj367",     properties: { "Project Name": title("24-367 - EIT Observation Hall") } },
  proj354pcsa: { id: "proj354pcsa", properties: { "Project Name": title("24-354_1 - EIT Auditorium (PCSA)") } },
  // Suffix 109 lives in 24-354. Its drawings carry AA (Auditorium); a PP/Observation Hall
  // drawing landing here, or this one landing in 24-367/, is the mis-filing to catch.
  task109: { id: "task109", properties: { "Item Name": title("Suffix 109 - B2 IWS604 Glazed Curved Blinds"), "Item No.": { formula: { type: "string", string: "109" } }, "Person": rel("dtAI"), "Projects": rel("proj354") } },
  // Same suffix in the live project and its superseded PCSA twin — PCSA deliberately first,
  // so a pass that picked candidates[0] would bind to the wrong one.
  task777:     { id: "task777",     properties: { "Item Name": title("Suffix 777 - Live item"),            "Item No.": { formula: { type: "string", string: "777" } }, "Person": rel("dtAI"), "Projects": rel("proj354") } },
  task777pcsa: { id: "task777pcsa", properties: { "Item Name": title("Suffix 777 - Superseded (PCSA)"),    "Item No.": { formula: { type: "string", string: "777" } }, "Person": rel("dtAI"), "Projects": rel("proj354pcsa") } },
  dwg1:  { id: "dwg1", properties: { "Drawing Number": title("EIT-TMJ-AA-B2-D-I-45120"), "Dwg No. Assigned": sel(null) } },
  dtGF:  { id: "dtGF", properties: { "Name": title("Greig Fensome"), "Email": { email: "g@x.com" } } },
  dtAI:  { id: "dtAI", properties: { "Name": title("Andrew Isted"), "Email": { email: "a@x.com" } } },
};
let submissions = [], programme = [];
const created = [], updates = [];
// Minimal evaluator for the Notion filters drawing-flow.js uses on the Submissions DB.
const val = (page, prop) => page.properties[prop];
const match = (page, f) => {
  if (!f) return true;
  if (f.and) return f.and.every((x) => match(page, x));
  const p = val(page, f.property);
  if (f.url) {
    const v = p?.url ?? null;
    if (f.url.ends_with   !== undefined) return (v ?? "").endsWith(f.url.ends_with);
    if (f.url.contains    !== undefined) return (v ?? "").includes(f.url.contains);
    if (f.url.is_not_empty!== undefined) return f.url.is_not_empty ? !!v : !v;
    return v === f.url.equals;
  }
  if (f.select)   return (p?.select?.name ?? null) === f.select.equals;
  if (f.checkbox) return (p?.checkbox ?? false) === f.checkbox.equals;
  if (f.relation) return (p?.relation ?? []).some((r) => r.id === f.relation.contains);
  return true;
};
const notion = {
  databases: { query: async ({ database_id, filter, sorts }) => {
    const f = JSON.stringify(filter);
    if (database_id === "TASKS") return { results:
      f.includes("Suffix 003")   ? [pages.task1]
      : f.includes("Suffix 004") ? [pages.task2]
      // Notion's "contains" returns the derivative too — order deliberately puts it first.
      : f.includes("Suffix 200_1") ? [pages.task200d]
      : f.includes("Suffix 200")   ? [pages.task200d, pages.task200]
      : f.includes("Suffix 109")   ? [pages.task109]
      : f.includes("Suffix 777")   ? [pages.task777pcsa, pages.task777]
      : [] };
    if (database_id === "DWGS")  return { results: [pages.dwg1, ...extraDwgs] };
    if (database_id === "TEAM")  return { results: [pages.dtGF, pages.dtAI] };
    if (database_id === "41d210e4582e81a79051f50cb7f3c6fe") return { results: programme };
    if (database_id === "SUBS") {
      let r = submissions.filter((s) => match(s, filter));
      if (sorts?.[0]?.property === "QA Round") r = r.sort((a, b) => (b.properties["QA Round"]?.number ?? 0) - (a.properties["QA Round"]?.number ?? 0));
      return { results: r, has_more: false };
    }
    return { results: [] };
  }},
  pages: {
    create: async ({ properties }) => { const p = { id: `new${created.length + 1}`, properties }; created.push(p); return p; },
    update: async (u) => { updates.push(u); return {}; },
    retrieve: async ({ page_id }) => pages[page_id] || submissions.find((s) => s.id === page_id) || (() => { throw new Error("404"); })(),
  },
};

// ---- Express mock ----------------------------------------------------------
const routes = {};
const app = new Proxy({}, { get: (_t, m) => (path, h) => { routes[`${m.toUpperCase()} ${path}`] = h; } });
mod.exports(app, notion);
const call = async (key, { body = {}, params = {}, query = {} } = {}) => {
  let status = 200, json;
  const res = { status(c) { status = c; return res; }, json(j) { json = j; return res; } };
  await routes[key]({ body, params, query }, res);
  return { status, json };
};
const hook = (action) => webhooks.filter((w) => w.body.action === action).pop()?.body;
const R = "/DESIGN KNOW HOW/TMJ Interiors/Drawing Submissions";
const DWG = "EIT-TMJ-AA-B2-D-I-45120";
let n = 0; const ok = (name) => { n++; console.log("✓", name); };

(async () => {
  // ── Ingest ──────────────────────────────────────────────────────────────
  let r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/003_S4_P01_${DWG}_AI.pdf`, dropboxPath: `${R}/24-367/Pending/003_S4_P01_${DWG}_AI.pdf` } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.dtSource, "initials");
  let p = created[0].properties;
  assert.strictEqual(p.Stage.select.name, "S4"); assert.strictEqual(p.Revision.select.name, "P01");
  assert.strictEqual(p.DT.relation[0].id, "dtAI");
  assert.strictEqual(p["Dropbox Path"].url, `Drawing Submissions/24-367/Pending/003_S4_P01_${DWG}_AI.pdf`);
  assert.strictEqual(p.Submission.title[0].text.content, `24-367-003_${DWG}_S4_R1`);
  ok("ingest v2 → DT from initials, stage from filename");

  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/003_A4.5_C01_${DWG}_GF.pdf` } });
  assert.strictEqual(r.json.dtSource, "initials"); assert.strictEqual(created[1].properties.DT.relation[0].id, "dtGF");
  assert.strictEqual(created[1].properties.Stage.select.name, "A4.5");
  ok("ingest v2 with initials → DT from initials");

  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/004_S5_P02_${DWG}.pdf` } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.rejected, true);
  assert.match(feed[0].message, /initials missing/);
  ok("missing initials → rejected with rename hint");

  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/003_S5_P02_${DWG}_ZZ.pdf` } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.dtSource, "item");
  assert.strictEqual(created[2].properties.DT.relation[0].id, "dtAI");
  assert.match(feed[0].message, /no DT matched initials "ZZ"/);
  ok("unknown initials → falls back to Item Person + flagged");

  // Derivative items: 200 and 200_1 are different items and must not be confused
  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/01_Pending/200_S4_P01_${DWG}_AI.pdf` } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  let pi = created[created.length - 1].properties;
  assert.strictEqual(pi.Item.relation[0].id, "task200");
  assert.strictEqual(pi.Submission.title[0].text.content, `24-367-200_${DWG}_S4_R1`);
  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/01_Pending/200_1_S4_P01_${DWG}_AI.pdf` } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  pi = created[created.length - 1].properties;
  assert.strictEqual(pi.Item.relation[0].id, "task200d");
  assert.strictEqual(pi.Submission.title[0].text.content, `24-367-200_1_${DWG}_S4_R1`);
  assert.strictEqual(pi.Stage.select.name, "S4"); assert.strictEqual(pi.Revision.select.name, "P01");
  ok("ingest: 200 → Suffix 200, 200_1 → Suffix 200_1 (derivative items kept apart)");

  // ---- Wrong project folder -----------------------------------------------
  // The filename carries {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials} and no project code, so
  // the Dropbox path is the only thing saying which project a submission belongs to. Suffix
  // numbers are effectively unique, so findTask returns its one candidate without consulting
  // the project, and the submission used to be filed under whatever folder it was dropped in.
  const AA = "EIT-TMJ-AA-B2-D-I-27229";
  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-354/01_Pending/109_S5_P02_${AA}_AI.pdf` } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.ok(!r.json.rejected, "a correctly filed drawing is not rejected");
  assert.strictEqual(created[created.length - 1].properties.Item.relation[0].id, "task109");
  ok("wrong-project: suffix 109 in its own 24-354 folder ingests normally");

  feed.length = 0;
  const createdBeforeMisfile = created.length;
  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/01_Pending/109_S5_P02_${AA}_AI.pdf` } });
  assert.strictEqual(r.status, 200, "a rejection must not fail the HTTP call — stopOnHttpError would abort the whole poll");
  assert.strictEqual(r.json.rejected, true);
  assert.match(r.json.error, /Wrong project folder/);
  assert.match(r.json.detail, /24-354/);
  assert.match(r.json.detail, /24-367/);
  assert.strictEqual(created.length, createdBeforeMisfile, "no submission is created for a mis-filed drawing");
  assert.match(feed[0].message, /Wrong project folder/);
  ok("wrong-project: suffix 109 dropped in 24-367 is rejected, not filed under the wrong project");

  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-354/01_Pending/777_S4_P01_${AA}_AI.pdf` } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(created[created.length - 1].properties.Item.relation[0].id, "task777",
    "must bind to the live item, not its superseded PCSA twin listed first");
  ok("wrong-project: a suffix shared with a superseded PCSA item binds to the live project");


  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/004_S5_P02_${DWG}_ZZ.pdf` } });
  assert.strictEqual(r.status, 200); assert.ok(!created[created.length - 1].properties.DT); assert.match(feed[0].message, /set DT manually/);
  ok("unknown initials + no Item Person → created, DT flagged for manual set");

  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/S5/Pending/003_${DWG}_P03_GF.pdf` } });
  assert.strictEqual(r.status, 200); assert.strictEqual(created[created.length - 1].properties.Stage.select.name, "S5");
  ok("legacy stage-folder ingest still works");

  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/003_${DWG}_P01_GF.pdf` } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.rejected, true);
  assert.match(feed[0].message, /Old-style filename/);
  ok("old-style name in new Pending → clear error");

  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/003_S6_P01_A-101_GF.pdf` } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.rejected, true);
  assert.match(feed[0].message, /isn't a stage/);
  ok("typo'd stage → clear error");

  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/003_S4_P01_${DWG}_GF (Greig's conflicted copy).pdf` } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.rejected, true);
  assert.match(feed[0].message, /duplicate copy/);
  ok("conflicted copy rejected");

  // Drawboard save re-surfaces a still-Submitted file → skipped silently
  submissions = [{ id: "subX", properties: { "Status": sel("Submitted"), "Dropbox Path": { url: "Drawing Submissions/24-367/Pending/003_S4_P01_A-101.pdf" } } }];
  const feedLen = feed.length;
  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/003_S4_P01_A-101.pdf` } });
  assert.strictEqual(r.json.duplicate, true); assert.strictEqual(feed.length, feedLen);
  ok("Drawboard re-save of a Submitted file (even pre-initials name) → skipped, no feed noise");

  // Pending folder renamed ("Pending" → "01_Pending"): same file re-surfaces at a new path → repointed, not duplicated
  submissions = [{ id: "subP", properties: { "Status": sel("Submitted"), "Dropbox Path": { url: `Drawing Submissions/24-367/Pending/003_S4_P01_${DWG}_GF.pdf` } } }];
  updates.length = 0; const createdBefore = created.length;
  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/01_Pending/003_S4_P01_${DWG}_GF.pdf` } });
  assert.strictEqual(r.json.repointed, true); assert.strictEqual(created.length, createdBefore);
  assert.strictEqual(updates[0].properties["Dropbox Path"].url, `Drawing Submissions/24-367/01_Pending/003_S4_P01_${DWG}_GF.pdf`);
  ok("renamed Pending folder → existing row repointed, no duplicate submission");

  // Same rev re-appearing after an Approve → created but flagged
  submissions = [{ id: "subOld", properties: { "Drawing": rel("dwg1"), "Stage": sel("S4"), "QA Round": { number: 1 }, "Revision": sel("P01"), "Status": sel("Approved"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_S4_P01_${DWG}.pdf` } } }];
  r = await call("POST /api/df/ingest", { body: { filePath: `${R}/24-367/Pending/003_S4_P01_${DWG}_GF.pdf` } });
  assert.strictEqual(r.status, 200); assert.match(feed[0].message, /same Rev as QA R1 \(Approved\)/);
  ok("same-rev resubmission flagged as possible Drawboard re-sync");

  // ── Approve / Bounce ───────────────────────────────────────────────────
  const sub = (id, extra) => ({ id, properties: { "Status": sel("Submitted"), "Stage": sel("S4"), "Submission": title(`24-367-003_${DWG}_S4_R1`),
    "DT": rel("dtAI"), "Item": rel(), "Revision": sel("P01"), ...extra } });
  submissions = [sub("subA", { "Dropbox Path": { url: `Drawing Submissions/24-367/01_Pending/003_S4_P01_${DWG}_GF.pdf` } })];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/approve", { params: { id: "subA" } });
  assert.strictEqual(r.status, 200);
  let a = hook("approve");
  assert.strictEqual(a.dropboxMove.toFolderParent, `${R}/24-367`); assert.strictEqual(a.dropboxMove.toFolderName, "03_Ready For Issue");
  assert.strictEqual(a.dropboxMove.newFilename, `003_S4_P01_${DWG}_GF.pdf`);
  assert.strictEqual(a.suffixFolderPath, `${R}/24-367/03_Ready For Issue`); assert.strictEqual(a.uploadPath, `${R}/24-367/03_Ready For Issue`);
  assert.deepStrictEqual(a.approvedDrawingNos, [DWG]);
  assert.strictEqual(updates[0].properties["Dropbox Path"].url, `Drawing Submissions/24-367/03_Ready For Issue/003_S4_P01_${DWG}_GF.pdf`);
  assert.strictEqual(updates[0].properties.Status.select.name, "Approved");
  ok("approve → {Project}/03_Ready For Issue, filename unchanged, path written with status");

  submissions = [sub("subB", { "QA Round": { number: 2 }, "Revision": sel("P02"), "Dropbox Path": { url: `Drawing Submissions/24-367/Pending/003_S4_P02_${DWG}_GF.pdf` } })];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/bounce", { params: { id: "subB" }, body: {} });
  let b = hook("bounce");
  assert.strictEqual(b.bounceFolderPath, `${R}/24-367/02_Rejected`);
  assert.strictEqual(b.dropboxMove.toFolderParent, `${R}/24-367`); assert.strictEqual(b.dropboxMove.toFolderName, "02_Rejected");
  assert.strictEqual(b.dropboxMove.newFilename, `003_S4_P02_${DWG}_GF_R2.pdf`);
  assert.ok(!("hasAnnotatedPdf" in b) && !("miroLink" in b) && !("annotatedDropboxPath" in b));
  assert.strictEqual(updates[0].properties["Dropbox Path"].url, `Drawing Submissions/24-367/02_Rejected/003_S4_P02_${DWG}_GF_R2.pdf`);
  ok("bounce → {Project}/02_Rejected/…_R2.pdf, no DT Checker/Miro fields");

  submissions[0].properties.Status = sel("Rejected");
  r = await call("PATCH /api/df/submissions/:id/bounce", { params: { id: "subB" }, body: {} });
  assert.strictEqual(r.status, 409);
  r = await call("PATCH /api/df/submissions/:id/approve", { params: { id: "subB" } });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(routes["GET /api/df/submissions/:id/bounce-dest"], undefined);
  ok("approve/bounce refuse non-Submitted (double-click safe); bounce-dest removed");

  // ── Client comments ────────────────────────────────────────────────────
  const issued = (id, stage, rev, extra = {}) => ({ id, properties: { "Status": sel("Issued"), "Stage": sel(stage), "Revision": sel(rev), "QA Round": { number: 1 },
    "Drawing": rel("dwg1"), "Submission": title(`24-367-003_${DWG}_${stage}_R1`), "DT": rel("dtAI"), "Item": rel(), ...extra } });
  submissions = [issued("subI", "S5", "P02")];
  updates.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/MC_260910_${DWG}_P02.pdf`, shareLink: "https://db/x" } });
  assert.strictEqual(r.json.stage, "S5"); assert.strictEqual(r.json.submissionId, "subI");
  const subUpd = updates.find((u) => u.page_id === "subI").properties;
  assert.strictEqual(subUpd["DM Action"].select.name, "Review Comments");
  assert.strictEqual(subUpd["Comment Paths"].rich_text[0].text.content, `Drawing Submissions/24-367/05_Client Comments/MC_260910_${DWG}_P02.pdf`);
  assert.ok(updates.find((u) => u.page_id === "dwg1").properties["S5 Comments"]);
  ok("cr-ingest (project-level folder) → stage from Issued submission, path stored");

  updates.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/S4/Client Comments/AR_260910_${DWG}_P01.pdf` } });
  assert.strictEqual(r.json.stage, "S4");
  ok("cr-ingest (legacy stage folder) → stage from folder");

  // Current naming: {YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo} — stage + rev from the name
  submissions = [issued("subS4", "S4", "P01"), issued("subS5", "S5", "P02")];
  updates.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/260604_F&P_003_S4_P01_${DWG}.PDF`, filename: `260604_F&P_003_S4_P01_${DWG}.PDF` } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.stage, "S4"); assert.strictEqual(r.json.submissionId, "subS4"); assert.strictEqual(r.json.clientAcronym, "F&P");
  const s4Dwg = updates.find((u) => u.page_id === "dwg1").properties;
  assert.ok(s4Dwg["S4 Comments"]); assert.strictEqual(JSON.stringify(s4Dwg["S4 Client Reviewers"].multi_select), JSON.stringify([{ name: "F&P" }]));
  assert.ok(updates.find((u) => u.page_id === "subS4")); assert.ok(!updates.find((u) => u.page_id === "subS5"));
  ok("cr-ingest: 260604_F&P_003_S4_P01_{DrawingNo}.PDF → S4 submission (stage from filename, not the newer S5)");

  // Stage in the name with no Issued submission at that stage → logged, flagged in the feed, no card moved
  submissions = [issued("subS5", "S5", "P02")];
  updates.length = 0; feed.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/260604_F&P_003_S4_P01_${DWG}.pdf` } });
  assert.strictEqual(r.json.submissionId, null); assert.ok(!updates.find((u) => u.page_id === "subS5"));
  assert.strictEqual(feed[0].type, "error"); assert.match(feed[0].message, /no Issued S4 submission at P01/);
  ok("cr-ingest: no Issued submission at the filename's stage → flagged in the feed");

  // Late comments: the rev was graded before the scan saw the PDF. An earlier scan has
  // already logged it on the MDS (the dedupe case), so this is the tidy-up pass: attach
  // it to the graded submission, file it in Reviewed/, and warn rather than error.
  const lateName = `261123_AXS_003_S5_P02_${DWG}.pdf`;
  const gradedSub = (notified) => ({ id: "subG", properties: { ...issued("subG", "S5", "P02").properties,
    "Status": sel("Graded"), "Client Grade": sel("B"), "DT Notified": { checkbox: notified }, "Comment Paths": rt("") } });
  submissions = [gradedSub(true)];
  pages.dwg1.properties["S5 Comments"] = rt(lateName);
  updates.length = 0; feed.length = 0; webhooks.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/${lateName}` } });
  assert.strictEqual(r.json.late, true); assert.strictEqual(r.json.submissionId, "subG");
  assert.strictEqual(updates.find((u) => u.page_id === "subG").properties["Comment Paths"].rich_text[0].text.content,
    `Drawing Submissions/24-367/05_Client Comments/Reviewed/R_${lateName}`);
  assert.ok(!updates.find((u) => u.page_id === "dwg1"), "already on the MDS — not appended twice");
  const lateMove = hook("move-files");
  assert.strictEqual(lateMove.reason, "late-comments"); assert.match(lateMove.moves[0].to, /\/Reviewed\/R_261123_AXS/);
  assert.strictEqual(feed[0].type, "warning"); assert.match(feed[0].message, /after it was graded B/); assert.match(feed[0].message, /send the DT this PDF/);
  ok("cr-ingest: comments for an already-graded rev → attached, filed in Reviewed, warning not error");

  submissions = [gradedSub(false)];
  delete pages.dwg1.properties["S5 Comments"];
  updates.length = 0; feed.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/${lateName}` } });
  assert.strictEqual(r.json.late, true);
  assert.ok(updates.find((u) => u.page_id === "dwg1").properties["S5 Comments"], "first sighting is still logged on the MDS");
  assert.match(feed[0].message, /linked in the grade email/);
  ok("cr-ingest: late comments before the grade email → logged on the MDS and linked when it goes");

  // A graded rev at a different revision is not a match — still the plain error.
  submissions = [{ ...gradedSub(true), properties: { ...gradedSub(true).properties, "Revision": sel("P01") } }];
  feed.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/${lateName}` } });
  assert.ok(!r.json.late); assert.strictEqual(feed[0].type, "error");
  delete pages.dwg1.properties["S5 Comments"];
  ok("cr-ingest: graded at another rev → not treated as late comments");

  // Past comments: the drawing has moved on (MDS now at P03). With no submission record for
  // P01 (before Drawing Flow) → logged on the MDS and filed in Reviewed, a success not an error.
  pages.dwg1.properties["Rev"] = sel("P03");
  submissions = []; updates.length = 0; feed.length = 0; webhooks.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/260604_F&P_003_S4_P01_${DWG}.pdf` } });
  assert.strictEqual(r.json.past, true, JSON.stringify(r.json));
  assert.ok(updates.find((u) => u.page_id === "dwg1").properties["S4 Comments"], "logged on the MDS");
  assert.strictEqual(hook("move-files").reason, "past-comments"); assert.match(hook("move-files").moves[0].to, /\/Reviewed\/R_260604_F&P/);
  assert.strictEqual(feed[0].type, "success"); assert.match(feed[0].message, /Past comments \(F&P\).*now at P03/);
  ok("cr-ingest: past comments with no submission record → logged and filed in Reviewed");
  // With Dropbox set up, Drawing Flow moves it itself (Make moving many at once hit 429s)
  {
    const PAST = `${R}/24-367/05_Client Comments/260605_F&P_003_S4_P01_${DWG}.pdf`;
    Object.assign(env, { DROPBOX_APP_KEY: "k", DROPBOX_APP_SECRET: "s", DROPBOX_REFRESH_TOKEN: "r" });
    dbx.files = { [PAST]: 1 }; webhooks.length = 0; submissions = [];
    r = await call("POST /api/df/cr-ingest", { body: { filePath: PAST } });
    assert.strictEqual(r.json.past, true, JSON.stringify(r.json));
    assert.ok(dbx.files[`${R}/24-367/05_Client Comments/Reviewed/R_260605_F&P_003_S4_P01_${DWG}.pdf`], JSON.stringify(Object.keys(dbx.files)));
    assert.ok(!webhooks.some((w) => w.body.action === "move-files"), "no Make call");
    delete env.DROPBOX_APP_KEY; delete env.DROPBOX_APP_SECRET; delete env.DROPBOX_REFRESH_TOKEN; dbx.files = {};
  }
  ok("cr-ingest: past comments are moved to Reviewed by Drawing Flow itself when Dropbox is set up");
  // …and a graded earlier round: filed against it, for the record, not "send the DT this PDF"
  submissions = [{ ...gradedSub(true), properties: { ...gradedSub(true).properties, "Stage": sel("S4"), "Revision": sel("P01") } }];
  delete pages.dwg1.properties["S4 Comments"]; feed.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/260604_F&P_003_S4_P01_${DWG}.pdf` } });
  assert.strictEqual(r.json.late, true); assert.strictEqual(feed[0].type, "success"); assert.doesNotMatch(feed[0].message, /send the DT/);
  ok("cr-ingest: comments for a graded earlier round → filed for the record");
  delete pages.dwg1.properties["Rev"]; delete pages.dwg1.properties["S4 Comments"];

  // Bad name → clear feed message
  feed.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/260604_F&P_003_S6_P01_${DWG}.pdf` } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.rejected, true);
  assert.match(feed[0].message, /isn't a stage/);
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/260604_F&P_003_AB_P01_${DWG}.pdf` } });
  assert.match(r.json.note, /aren't tracked for AB/);
  ok("cr-ingest: bad stage / untracked stage → feed explains why");

  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/Reviewed/R_260604_F&P_003_S4_P01_${DWG}.pdf` } });
  assert.strictEqual(r.json.skipped, true);
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/Reviewed/R_MC_260910_${DWG}_P02.pdf` } });
  assert.strictEqual(r.json.skipped, true);
  ok("cr-ingest ignores Reviewed/R_ files");

  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/003_A4.5_C01_${DWG}_Rejected_260910.pdf` } });
  assert.strictEqual(r.json.skipped, true); assert.match(r.json.reason, /grade return/);
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/A4.5/Grade Returns/003_A4.5_C01_${DWG}_Rejected_260910.pdf` } });
  assert.strictEqual(r.json.skipped, true);
  ok("cr-ingest ignores C01 returns in 05_Client Comments (by filename) and legacy Grade Returns/");

  // Grade S5 with a logged comment → move-files to Reviewed/R_
  submissions = [issued("subI", "S5", "P02", { "DM Action": sel("Review Comments"),
    "Comment Paths": rt(`Drawing Submissions/24-367/05_Client Comments/MC_260910_${DWG}_P02.pdf\nDrawing Submissions/24-367/05_Client Comments/AR_260911_${DWG}_P02.pdf`),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_S5_P02_${DWG}.pdf` } })];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subI" }, body: { grade: "B", returnDate: "2026-09-09" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  let mv = hook("move-files");
  assert.strictEqual(mv.moves.length, 2);
  assert.strictEqual(mv.moves[0].toFolderParent, `${R}/24-367/05_Client Comments`); assert.strictEqual(mv.moves[0].toFolderName, "Reviewed");
  assert.strictEqual(mv.moves[0].newFilename, `R_MC_260910_${DWG}_P02.pdf`);
  const lsUpd = updates.find((u) => u.page_id === "subI").properties;
  assert.strictEqual(lsUpd["DM Action"].select.name, "Log Status");
  assert.match(lsUpd["Comment Paths"].rich_text[0].text.content, /05_Client Comments\/Reviewed\/R_MC_260910/);
  ok("S5 grade (was 'Review Comments') → allowed; comment PDFs → Client Comments/Reviewed/R_…");

  // A grade of B hands the drawing back, so it owes a revision. The clock starts at the
  // client's return date, not today — the DT should not lose days to a late grading.
  assert.ok(lsUpd["Revision Due"]?.date?.start, "grade B stamps a Revision Due date");
  assert.ok(lsUpd["Revision Due"].date.start > "2026-09-09",
    `due date must be after the 2026-09-09 return date, got ${lsUpd["Revision Due"].date.start}`);
  const gradeDue = new Date(lsUpd["Revision Due"].date.start);
  assert.ok(gradeDue.getDay() !== 0 && gradeDue.getDay() !== 6, "working days only");
  ok("log-status: grade B stamps Revision Due from the client's return date");

  // Re-grade: comments already in Reviewed → nothing to move
  submissions[0].properties["Comment Paths"] = rt(`Drawing Submissions/24-367/05_Client Comments/Reviewed/R_MC_260910_${DWG}_P02.pdf`);
  webhooks.length = 0;
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subI" }, body: { grade: "A", returnDate: "2026-09-09" } });
  assert.strictEqual(hook("move-files"), undefined);
  ok("re-grade → no duplicate moves");

  // Grade A is the client accepting as issued — but accepting S5 does not finish the
  // drawing, it hands the DT the A4.5 set. Work is still owed, so the date is stamped on
  // the same working-day rule a B gets rather than cleared. Only an outcome that ends the
  // drawing clears it (see the S3 No Action case below).
  const aUpd = updates.find((u) => u.page_id === "subI").properties;
  // Note: deepStrictEqual would fail here on prototype identity alone — these property
  // objects are built inside the vm sandbox, so they are cross-realm.
  assert.ok(aUpd["Revision Due"]?.date?.start,
    "S5 grade A still owes the A4.5 set, so it carries a due date");
  assert.ok(aUpd["Revision Due"].date.start > "2026-09-09",
    `due date must be after the 2026-09-09 return date, got ${aUpd["Revision Due"].date.start}`);
  const aDue = new Date(aUpd["Revision Due"].date.start);
  assert.ok(aDue.getDay() !== 0 && aDue.getDay() !== 6, "working days only");
  ok("log-status: S5 grade A stamps Revision Due for the next stage");

  // A late grade for an older revision (P02 graded after the drawing has moved on to P03)
  // stays on the submission but must not overwrite the drawing's S5 Status / Date / Drawing Status.
  pages.dwg1.properties["Rev"] = sel("P03");
  submissions = [issued("subOld", "S5", "P02")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subOld" }, body: { grade: "C", returnDate: "2026-11-02" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(updates.find((u) => u.page_id === "subOld").properties["Client Grade"].select.name, "C");
  const oldDwg = updates.find((u) => u.page_id === "dwg1")?.properties || {};
  assert.ok(!oldDwg["S5 Status"] && !oldDwg["S5 Status Date"] && !oldDwg["Drawing Status"], `drawing overwritten: ${JSON.stringify(oldDwg)}`);
  delete pages.dwg1.properties["Rev"];
  ok("log-status: a late grade for an older revision leaves the drawing's status alone");

  // A4.5 Rejected → 05_Client Comments with the grade-return name
  submissions = [issued("subC", "A4.5", "C01", { "Submission": title(`24-367-003_${DWG}_A4.5_R1`),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_A4.5_C01_${DWG}_GF.pdf` } })];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subC" }, body: { grade: "Rejected" } });
  mv = hook("move-files");
  assert.strictEqual(mv.moves.length, 1);
  assert.strictEqual(mv.moves[0].toFolder, `${R}/24-367/05_Client Comments`);
  assert.strictEqual(mv.moves[0].toFolderParent, `${R}/24-367`); assert.strictEqual(mv.moves[0].toFolderName, "05_Client Comments");
  assert.match(mv.moves[0].newFilename, new RegExp(`^003_A4\\.5_C01_${DWG}_Rejected_\\d{6}\\.pdf$`));
  assert.match(updates[0].properties["Dropbox Path"].url, /^Drawing Submissions\/24-367\/05_Client Comments\/003_A4\.5_C01_/);
  // …and re-grading it once it's already in 05_Client Comments moves nothing
  submissions[0].properties["Dropbox Path"] = { url: updates[0].properties["Dropbox Path"].url };
  webhooks.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subC" }, body: { grade: "Rejected" } });
  assert.strictEqual(hook("move-files"), undefined);
  ok("A4.5 Rejected → 05_Client Comments/{Item}_{Stage}_{Rev}_{DrawingNo}_Rejected_{YYMMDD}.pdf; re-grade doesn't move twice");

  // A4.5 Approved → 06_Signed Off, filename unchanged
  submissions = [issued("subD", "A4.5", "C01", { "Submission": title(`24-367-003_${DWG}_A4.5_R1`),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_A4.5_C01_${DWG}_GF.pdf` } })];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subD" }, body: { grade: "Approved" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  mv = hook("move-files");
  assert.strictEqual(mv.moves.length, 1);
  assert.strictEqual(mv.moves[0].from, `${R}/24-367/04_Issued/003_A4.5_C01_${DWG}_GF.pdf`);
  assert.strictEqual(mv.moves[0].toFolderParent, `${R}/24-367`); assert.strictEqual(mv.moves[0].toFolderName, "06_Signed Off");
  assert.strictEqual(mv.moves[0].newFilename, `003_A4.5_C01_${DWG}_GF.pdf`);
  assert.strictEqual(updates[0].properties["Dropbox Path"].url, `Drawing Submissions/24-367/06_Signed Off/003_A4.5_C01_${DWG}_GF.pdf`);
  ok("A4.5 Approved → 06_Signed Off/{filename}, path written with the grade");

  // ── PRD: approve → issue → factory grade (mirrors A4.5) ────────────────
  submissions = [{ id: "subP", properties: { "Status": sel("Submitted"), "Stage": sel("PRD"), "Submission": title(`24-367-003_${DWG}_PRD_R1`),
    "DT": rel("dtAI"), "Item": rel(), "Revision": sel("C01"), "Drawing": rel("dwg1"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/01_Pending/003_PRD_C01_${DWG}_GF.pdf` } } }];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/approve", { params: { id: "subP" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const pa = hook("approve");
  assert.strictEqual(pa.dropboxMove.toFolderName, "03_Ready For Issue");
  assert.strictEqual(pa.dropboxMove.newFilename, `003_PRD_C01_${DWG}_GF.pdf`);
  ok("PRD approve → 03_Ready For Issue, filename unchanged");

  // Issue is where the stage's approve map lands: Schedule Production (Actual) + BIC Production
  submissions = [{ id: "subPI", properties: { "Status": sel("Awaiting Issue"), "Stage": sel("PRD"), "Drawing": rel("dwg1"), "Item": rel(),
    "Submission": title(`24-367-003_${DWG}_PRD_R1`), "Revision": sel("C01"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/03_Ready For Issue/003_PRD_C01_${DWG}_GF.pdf` } } }];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subPI" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(updates[0].properties["Ball In Court"].select.name, "Production");
  const pdwg = updates.find((u) => u.page_id === "dwg1").properties;
  assert.ok(pdwg["Schedule Production (Actual)"], "PRD issue writes Schedule Production (Actual)");
  assert.ok(!pdwg["C01 Submit Date (Actual)"], "PRD issue must not touch the A4.5 date");
  ok("PRD issue → 04_Issued, BIC Production, Schedule Production (Actual) written");

  // PRD Rejected → 05_Client Comments, PRD Status + PRD Status Date both written
  submissions = [issued("subP2", "PRD", "C01", { "Submission": title(`24-367-003_${DWG}_PRD_R1`),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_PRD_C01_${DWG}_GF.pdf` } })];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subP2" }, body: { grade: "Rejected" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  mv = hook("move-files");
  assert.strictEqual(mv.moves.length, 1);
  assert.strictEqual(mv.moves[0].toFolderParent, `${R}/24-367`); assert.strictEqual(mv.moves[0].toFolderName, "05_Client Comments");
  assert.match(mv.moves[0].newFilename, new RegExp(`^003_PRD_C01_${DWG}_Rejected_\\d{6}\\.pdf$`));
  let prdDwg = updates.find((u) => u.page_id === "dwg1").properties;
  assert.strictEqual(prdDwg["PRD Status"].select.name, "Rejected");
  assert.ok(prdDwg["PRD Status Date"], "PRD Status Date is written on Rejected too (unlike C01 Sign Off)");
  assert.ok(!prdDwg["Drawing Status"], "PRD defers Drawing Status to send-grade-emails");
  ok("PRD Rejected → 05_Client Comments/…_Rejected_{YYMMDD}.pdf; PRD Status + Date written, Drawing Status deferred");

  // PRD Approved → 06_Signed Off
  submissions = [issued("subP3", "PRD", "C01", { "Submission": title(`24-367-003_${DWG}_PRD_R1`),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_PRD_C01_${DWG}_GF.pdf` } })];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subP3" }, body: { grade: "Approved" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.isA45Approved, true);
  mv = hook("move-files");
  assert.strictEqual(mv.moves[0].toFolderName, "06_Signed Off");
  assert.strictEqual(mv.moves[0].newFilename, `003_PRD_C01_${DWG}_GF.pdf`);
  assert.strictEqual(updates[0].properties["Dropbox Path"].url, `Drawing Submissions/24-367/06_Signed Off/003_PRD_C01_${DWG}_GF.pdf`);
  prdDwg = updates.find((u) => u.page_id === "dwg1").properties;
  assert.strictEqual(prdDwg["PRD Status"].select.name, "Approved");
  ok("PRD Approved → 06_Signed Off/{filename}, PRD Status Approved");

  // A PRD grade return dropped back into 05_Client Comments is ignored by cr-ingest
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/003_PRD_C01_${DWG}_Rejected_260910.pdf` } });
  assert.strictEqual(r.json.skipped, true); assert.match(r.json.reason, /grade return/);
  ok("cr-ingest ignores PRD grade returns");

  // ── Issue: 03_Ready For Issue → 04_Issued ─────────────────────────────
  submissions = [{ id: "subR", properties: { "Status": sel("Awaiting Issue"), "Stage": sel("S4"), "Drawing": rel("dwg1"), "Item": rel(),
    "Submission": title(`24-367-003_${DWG}_S4_R1`), "Revision": sel("P01"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/03_Ready For Issue/003_S4_P01_${DWG}_GF.pdf` } } }];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subR" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  mv = hook("move-files");
  assert.strictEqual(mv.reason, "issue"); assert.strictEqual(mv.moves.length, 1);
  assert.strictEqual(mv.moves[0].from, `${R}/24-367/03_Ready For Issue/003_S4_P01_${DWG}_GF.pdf`);
  assert.strictEqual(mv.moves[0].toFolderParent, `${R}/24-367`); assert.strictEqual(mv.moves[0].toFolderName, "04_Issued");
  assert.strictEqual(mv.moves[0].newFilename, `003_S4_P01_${DWG}_GF.pdf`);
  assert.strictEqual(updates[0].properties["Dropbox Path"].url, `Drawing Submissions/24-367/04_Issued/003_S4_P01_${DWG}_GF.pdf`);
  assert.strictEqual(updates[0].properties.Status.select.name, "Issued");
  ok("issue → PDF moves 03_Ready For Issue → 04_Issued, name unchanged, path written with status");

  // With the issue-files webhook configured, Make is asked for every file carrying the drawing number
  env.MAKE_ISSUE_FILES_WEBHOOK = "https://hook.test/issue-files";
  submissions = [{ id: "subR2", properties: { "Status": sel("Awaiting Issue"), "Stage": sel("S4"), "Drawing": rel("dwg1"), "Item": rel(),
    "Submission": title(`24-367-003_${DWG}_S4_R1`), "Revision": sel("P01"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/03_Ready For Issue/003_S4_P01_${DWG}_GF.pdf` } } }];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subR2" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const isf = hook("issue-files");
  assert.strictEqual(isf.drawingNo, DWG);
  assert.strictEqual(isf.fromFolder, `${R}/24-367/03_Ready For Issue`);
  assert.strictEqual(isf.toFolder, `${R}/24-367/04_Issued`);
  assert.strictEqual(isf.toFolderName, "04_Issued"); assert.strictEqual(isf.toFolderParent, `${R}/24-367`);
  assert.strictEqual(hook("move-files"), undefined);   // no separate single-file move
  assert.strictEqual(updates[0].properties["Dropbox Path"].url, `Drawing Submissions/24-367/04_Issued/003_S4_P01_${DWG}_GF.pdf`);
  ok("issue → issue-files webhook moves every file for that drawing number");

  // With Dropbox set up, Drawing Flow moves the files itself, all in one request, and Make is not asked
  Object.assign(env, { DROPBOX_APP_KEY: "k", DROPBOX_APP_SECRET: "s", DROPBOX_REFRESH_TOKEN: "r" });
  const RFI = `${R}/24-367/03_Ready For Issue`;
  const dbxReset = (names) => { dbx.files = Object.fromEntries(names.map((n) => [`${RFI}/${n}`, 1])); dbx.calls.length = 0; dbx.once = {}; };
  dbxReset([`003_S4_P01_${DWG}_GF.pdf`, `003_S4_P01_${DWG}_GF.dwg`, `003_S4_P01_${DWG}0_GF.pdf`, `004_S4_P01_EIT-OTHER_GF.pdf`]);
  submissions = [{ id: "subD1", properties: { "Status": sel("Awaiting Issue"), "Stage": sel("S4"), "Drawing": rel("dwg1"), "Item": rel(),
    "Submission": title(`24-367-003_${DWG}_S4_R1`), "Revision": sel("P01"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/03_Ready For Issue/003_S4_P01_${DWG}_GF.pdf` } } }];
  webhooks.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subD1" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const batches = dbx.calls.filter((c) => c.ep === "files/move_batch_v2");
  assert.strictEqual(batches.length, 1, "one request for all the files");
  assert.strictEqual(JSON.stringify(batches[0].body.entries.map((m) => m.to_path).sort()),
    JSON.stringify([`${R}/24-367/04_Issued/003_S4_P01_${DWG}_GF.dwg`, `${R}/24-367/04_Issued/003_S4_P01_${DWG}_GF.pdf`]),
    "the PDF and DWG move; a drawing number that only starts the same (…0) and other drawings stay");
  assert.strictEqual(hook("issue-files"), undefined, "Make is not asked");
  assert.strictEqual(r.json.filesMoved.length, 2);
  ok("issue: Drawing Flow moves the drawing's files to 04_Issued itself, in one Dropbox request");

  // Dropbox busy (429): wait and try again rather than give up
  dbxReset([`003_S4_P01_${DWG}_GF.pdf`]);
  dbx.once["files/move_batch_v2"] = [dbxReply(429, { error_summary: "too_many_write_operations/" }, { "Retry-After": "0" })];
  submissions[0].properties["Status"] = sel("Awaiting Issue"); webhooks.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subD1" } });
  assert.strictEqual(dbx.calls.filter((c) => c.ep === "files/move_batch_v2").length, 2, "tried again after the 429");
  assert.ok(dbx.files[`${R}/24-367/04_Issued/003_S4_P01_${DWG}_GF.pdf`], "and the file moved");
  assert.strictEqual(hook("issue-files"), undefined);
  ok("issue: a Dropbox 429 is waited out and retried");

  // Dropbox refusing outright: hand it to Make as before
  dbxReset([`003_S4_P01_${DWG}_GF.pdf`]);
  dbx.once["files/list_folder"] = [dbxReply(500, { error_summary: "internal_error/" })];
  submissions[0].properties["Status"] = sel("Awaiting Issue"); webhooks.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subD1" } });
  assert.strictEqual(r.status, 200);
  assert.ok(hook("issue-files"), "Make moves them instead");
  ok("issue: if Dropbox fails, Make's Issue Files scenario moves the files");

  // Comment inbox: files saved under any name are renamed and moved up into 05_Client Comments
  const CC = `${R}/24-367/05_Client Comments`, IN = `${CC}/00_Inbox`;
  dbx.folders = new Set([`${R}/24-367`, `${R}/24-354`]);
  dbx.files = { [`${IN}/F&P comments ${DWG} P01.pdf`]: 1, [`${IN}/random scan.pdf`]: 1, [`${CC}/Reviewed/R_260101_F&P_003_S4_P00_${DWG}.pdf`]: 1 };
  dbx.calls.length = 0; dbx.written = {};
  submissions = [{ id: "subC1", properties: { "Status": sel("Issued"), "Stage": sel("S4"), "Revision": sel("P01"), "QA Round": { number: 1 },
    "Submission": title(`24-367-003_${DWG}_S4_R1`), "Drawing": rel("dwg1"), "Item": rel() } }];
  r = await call("POST /api/df/sort-comment-inbox");
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.ok(dbx.files[`${CC}/251215_F&P_003_S4_P01_${DWG}.pdf`] || dbx.files[`${CC}/261215_F&P_003_S4_P01_${DWG}.pdf`], JSON.stringify(Object.keys(dbx.files)));
  assert.ok(dbx.files[`${IN}/Check/random scan.pdf`], "the unplaceable one goes to Check");
  assert.ok(Object.keys(dbx.written).some((k) => k.endsWith("random scan - why.txt")), "with a note saying why");
  assert.strictEqual(r.json.sorted.length, 1); assert.strictEqual(r.json.check.length, 1);
  ok("comment inbox: renamed into 05_Client Comments; what can't be placed goes to Check with a note");

  // An earlier round from before Drawing Flow kept submissions: the MDS is the record (S5 went
  // out on 8 Apr), so a P02 S5 comment is filed even though only A4.5 C01 is out now
  const saved = { ...pages.dwg1.properties };
  Object.assign(pages.dwg1.properties, { "Drawing Number": title(DWG), "Rev": sel("C01"), "Item": rel("task1"),
    "S5 Submit Date (Actual)": { date: { start: "2026-04-08" } } });
  dbx.files = { [`${IN}/FOS-Review_02552_${DWG}_S5_P02.pdf`]: 1, [`${IN}/FOS-Review_02552_${DWG}_S4_P01.pdf`]: 1 };
  submissions = [{ id: "subA45", properties: { "Status": sel("Issued"), "Stage": sel("A4.5"), "Revision": sel("C01"),
    "Submission": title(`24-367-003_${DWG}_A4.5_R2`), "Drawing": rel("dwg1"), "Item": rel() } }];
  r = await call("POST /api/df/sort-comment-inbox");
  assert.ok(dbx.files[`${CC}/261215_F&P_003_S5_P02_${DWG}.pdf`], JSON.stringify(r.json));
  assert.ok(dbx.files[`${IN}/Check/FOS-Review_02552_${DWG}_S4_P01.pdf`], "S4 has no submit date on the MDS → Check");
  assert.match(r.json.check[0].reason, /no S4 Submit Date on the MDS/);
  pages.dwg1.properties = saved;
  ok("comment inbox: past comments for a round before Drawing Flow are filed from the MDS record");

  // A merged PDF of comments covering two drawings: split into one PDF per drawing (pages from the
  // title blocks' drawing numbers), each named with its drawing number and the revision printed on
  // it, and sorted in the same run. The original is kept in 00_Inbox/Split.
  const DWG2 = "EIT-TMJ-AA-B2-D-I-45130", MERGED = `${IN}/Foster comments batch 3.pdf`;
  const savedP = { ...pages.dwg1.properties };
  Object.assign(pages.dwg1.properties, { "Drawing Number": title(DWG) });
  extraDwgs = [{ id: "dwg2", properties: { "Drawing Number": title(DWG2) } }];
  dbx.files = { [MERGED]: 1 }; dbx.content = { [MERGED]: new Uint8Array(fs.readFileSync(__dirname + "/fixtures/merged-comments.pdf")) };
  submissions = [DWG, DWG2].map((d, i) => ({ id: `subG${i}`, properties: { "Status": sel("Graded"), "Stage": sel("S5"), "Revision": sel("P02"),
    "Submission": title(`24-367-003_${d}_S5_R1`), "Drawing": rel("dwg1"), "Item": rel() } }));
  r = await call("POST /api/df/sort-comment-inbox");
  assert.deepEqual(r.json.split[0].parts, [{ drawingNo: DWG, pages: [1, 2] }, { drawingNo: DWG2, pages: [3] }], JSON.stringify(r.json));
  assert.ok(dbx.files[`${IN}/Split/Foster comments batch 3.pdf`], "the original is kept");
  for (const d of [DWG, DWG2]) assert.ok(dbx.files[`${CC}/261215_F&P_003_S5_P02_${d}.pdf`], `${d} sorted: ${JSON.stringify(Object.keys(dbx.files))}`);
  const { PDFDocument } = require("pdf-lib");
  const part1 = await PDFDocument.load(dbx.content[`${IN}/Foster comments batch 3_${DWG}_P02.pdf`]);
  assert.strictEqual(part1.getPageCount(), 2, "pages 1-2 in the first drawing's PDF");
  extraDwgs = []; dbx.content = {}; pages.dwg1.properties = savedP;
  ok("comment inbox: a merged PDF is split one PDF per drawing and each part is sorted");
  // Two merged PDFs and one read per run (the cockpit's button): the second waits in 00_Inbox
  {
    const bytes = new Uint8Array(fs.readFileSync(__dirname + "/fixtures/merged-comments.pdf"));
    Object.assign(pages.dwg1.properties, { "Drawing Number": title(DWG) });
    extraDwgs = [{ id: "dwg2", properties: { "Drawing Number": title(DWG2) } }];
    dbx.files = { [`${IN}/A batch S5 FOS.pdf`]: 1, [`${IN}/B batch S5 FOS.pdf`]: 1 };
    dbx.content = { [`${IN}/A batch S5 FOS.pdf`]: bytes, [`${IN}/B batch S5 FOS.pdf`]: bytes };
    env.URL = "https://df.test"; backgroundCalls.length = 0; feed.length = 0;
    r = await call("POST /api/df/sort-comment-inbox");
    delete env.URL;
    assert.strictEqual(r.json.split.length, 1, JSON.stringify(r.json));
    assert.deepEqual(r.json.waiting, ["B batch S5 FOS.pdf"]);
    assert.deepEqual(backgroundCalls, ["https://df.test/.netlify/functions/sort-inbox-background"], "the rest goes to the background function");
    assert.ok(feed.some((n) => /in the background/.test(n.message)), "and the cockpit says so");
    assert.ok(dbx.files[`${IN}/B batch S5 FOS.pdf`] && !dbx.files[`${IN}/Check/B batch S5 FOS.pdf`], "not sent to Check");
    extraDwgs = []; dbx.content = {}; pages.dwg1.properties = savedP;
  }
  ok("comment inbox: a merged PDF beyond this run's share waits for the next run instead of going to Check");
  // A split that an earlier run left half done (Netlify stopped it): this run makes the rest and
  // doesn't read the PDF again
  {
    const M = `${IN}/C batch S5 FOS.pdf`, P1 = `C batch S5 FOS_${DWG}_P02.pdf`, P2 = `C batch S5 FOS_${DWG2}_P02.pdf`;
    Object.assign(pages.dwg1.properties, { "Drawing Number": title(DWG) });
    extraDwgs = [{ id: "dwg2", properties: { "Drawing Number": title(DWG2) } }];
    dbx.files = { [M]: 1 }; dbx.content = { [M]: new Uint8Array(fs.readFileSync(__dirname + "/fixtures/merged-comments.pdf")) };
    splitBlobs.set(encodeURIComponent(M), JSON.stringify({ rev: null, parts: [
      { number: DWG, idx: [0, 1], name: P1, done: true }, { number: DWG2, idx: [2], name: P2, done: false }] }));
    dbx.calls.length = 0;
    r = await call("POST /api/df/sort-comment-inbox");
    assert.deepEqual(r.json.split[0].parts.map((p) => p.drawingNo), [DWG, DWG2], JSON.stringify(r.json));
    assert.ok(dbx.files[`${CC}/261215_F&P_003_S5_P02_${DWG2}.pdf`], "the missing part was made and sorted");
    assert.ok(dbx.files[`${IN}/Split/C batch S5 FOS.pdf`]);
    assert.strictEqual(splitBlobs.size, 0, "progress cleared");
    const { PDFDocument } = require("pdf-lib");
    assert.strictEqual((await PDFDocument.load(dbx.content[`${IN}/${P2}`])).getPageCount(), 1);
    extraDwgs = []; dbx.content = {}; pages.dwg1.properties = savedP;
  }
  ok("comment inbox: a split left half done by an earlier run is finished, not started again");

  // Tidy 05_Client Comments: comments for a round out for comment stay; a graded round's and a
  // round from before Drawing Flow go to Reviewed, logged on the MDS and attached where they belong
  {
    const keep = `261201_F&P_003_A4.5_C01_${DWG}.pdf`, graded = `260901_F&P_003_S5_P02_${DWG}.pdf`, legacy = `260101_LOR_003_S4_P01_${DWG}.pdf`, odd = "some scan.pdf";
    dbx.files = Object.fromEntries([keep, graded, legacy, odd].map((n) => [`${CC}/${n}`, 1]));
    const savedR = { ...pages.dwg1.properties };
    Object.assign(pages.dwg1.properties, { "Drawing Number": title(DWG), "S5 Comments": { rich_text: [{ type: "text", text: { content: graded }, plain_text: graded }] }, "S5 Client Reviewers": { multi_select: [{ name: "F&P" }] } });
    submissions = [
      { id: "tk1", properties: { "Status": sel("Issued"), "Stage": sel("A4.5"), "Revision": sel("C01"), "Submission": title(`24-367-003_${DWG}_A4.5_R1`) } },
      { id: "tg1", properties: { "Status": sel("Graded"), "Stage": sel("S5"), "Revision": sel("P02"), "QA Round": { number: 1 }, "Submission": title(`24-367-003_${DWG}_S5_R1`), "Comment Paths": { rich_text: [] } } },
    ];
    let plan = await call("GET /api/df/tidy-client-comments");
    assert.deepEqual([plan.json.toMove, plan.json.toKeep, plan.json.skip.length], [2, 1, 1], JSON.stringify(plan.json));
    assert.ok(dbx.files[`${CC}/${graded}`], "the dry run moves nothing");
    updates.length = 0;
    r = await call("POST /api/df/tidy-client-comments");
    assert.deepEqual(r.json.moved.sort(), [graded, legacy].sort(), JSON.stringify(r.json));
    assert.ok(dbx.files[`${CC}/${keep}`] && dbx.files[`${CC}/${odd}`], "the live round and the odd name stay");
    assert.ok(dbx.files[`${CC}/Reviewed/R_${graded}`] && dbx.files[`${CC}/Reviewed/R_${legacy}`]);
    const s4 = updates.find((u) => u.properties["S4 Comments"]);
    assert.strictEqual(s4.properties["S4 Comments"].rich_text.pop().text.content, legacy, "the legacy one is logged at S4");
    assert.deepEqual(s4.properties["S4 Client Reviewers"].multi_select, [{ name: "LOR" }]);
    assert.ok(!updates.some((u) => u.properties["S5 Comments"]), "the graded one was already logged");
    assert.match(updates.find((u) => u.page_id === "tg1").properties["Comment Paths"].rich_text[0].text.content, /Reviewed\/R_260901_F&P_003_S5_P02/);
    assert.strictEqual(r.json.kept, 1);
    pages.dwg1.properties = savedR; submissions = [];
  }
  ok("tidy 05_Client Comments: older comments go to Reviewed, logged and attached; the live round stays");

  // The comment scan without Make: Drawing Flow lists 05_Client Comments itself (Make's listing
  // stopped at 1,000 files, so new comments were never logged) and logs each one through the ingest
  {
    const fresh = `261217_AXS_003_S5_P02_${DWG}.pdf`, done = `R_260901_F&P_003_S5_P01_${DWG}.pdf`;
    dbx.files = { [`${CC}/${fresh}`]: 1, [`${CC}/${done}`]: 1, [`${CC}/notes.txt`]: 1 };
    dbx.folders.add(`${R}/24-367`);
    const savedS = { ...pages.dwg1.properties };
    Object.assign(pages.dwg1.properties, { "Drawing Number": title(DWG), "S5 Comments": rt(""), "S5 Client Reviewers": { multi_select: [] } });
    submissions = [{ id: "ts1", properties: { "Status": sel("Issued"), "Stage": sel("S5"), "Revision": sel("P02"), "QA Round": { number: 1 }, "Drawing": rel("dwg1"), "Submission": title(`24-367-003_${DWG}_S5_R1`), "Comment Paths": { rich_text: [] } } }];
    updates.length = 0;
    const r1 = await mod.exports.scanClientComments(notion);
    assert.deepEqual(r1.logged, [fresh], JSON.stringify(r1));
    assert.ok(updates.some((u) => u.page_id === "ts1" && u.properties["DM Action"]?.select?.name === "Review Comments"), "the card moves to Review Client Comments");
    assert.ok(updates.some((u) => u.properties["S5 Comments"]), "logged on the MDS");
    pages.dwg1.properties = savedS; submissions = [];
  }
  ok("comment scan: Drawing Flow reads 05_Client Comments itself and logs a new comment (not reviewed ones)");

  // A merged PDF logged whole by the earlier version: its entries come off the MDS, and it goes back
  // into 00_Inbox and is split
  const OLD = "R_261216_F&P_COMBINED_S5_2-drawings.pdf";
  const savedQ = { ...pages.dwg1.properties };
  Object.assign(pages.dwg1.properties, { "Drawing Number": title(DWG), "S5 Comments": { rich_text: [
    { type: "text", text: { content: "earlier.pdf", link: { url: "https://dl/earlier" } }, plain_text: "earlier.pdf", href: "https://dl/earlier" },
    { type: "text", text: { content: ", " }, plain_text: ", " },
    { type: "text", text: { content: `${OLD} (p.1,2)` }, plain_text: `${OLD} (p.1,2)` }] } });
  extraDwgs = [{ id: "dwg2", properties: { "Drawing Number": title(DWG2) } }];
  dbx.files = { [`${CC}/Reviewed/${OLD}`]: 1 }; dbx.content = { [`${IN}/261216_F&P merged comments S5.pdf`]: new Uint8Array(fs.readFileSync(__dirname + "/fixtures/merged-comments.pdf")) };
  updates.length = 0;
  r = await call("POST /api/df/sort-comment-inbox");
  assert.strictEqual(r.json.undone[0].file, OLD, JSON.stringify(r.json));
  assert.ok(!dbx.files[`${CC}/Reviewed/${OLD}`], "out of Reviewed");
  const cleaned = updates.find((u) => u.page_id === "dwg1" && u.properties["S5 Comments"]).properties["S5 Comments"].rich_text;
  assert.deepEqual(cleaned.map((t) => [t.text.content, t.text.link && t.text.link.url]), [["earlier.pdf", "https://dl/earlier"]], "only the combined entry goes; links kept");
  assert.deepEqual(r.json.split[0].parts.map((p) => p.drawingNo), [DWG, DWG2], "and it's split in the same run");
  assert.ok(dbx.files[`${IN}/Split/261216_F&P merged comments S5.pdf`]);
  extraDwgs = []; dbx.content = {}; pages.dwg1.properties = savedQ;
  ok("comment inbox: a merged PDF logged whole by the earlier version is taken off the MDS and split");
  delete env.DROPBOX_APP_KEY; delete env.DROPBOX_APP_SECRET; delete env.DROPBOX_REFRESH_TOKEN; delete env.MAKE_ISSUE_FILES_WEBHOOK;

  // ── No client approval: issued to a supplier, not finished ──────────────
  // The flag says the drawing goes to a supplier instead of out for client approval. It is
  // NOT a terminal state: the DM still needs to see whether it is sitting with the supplier
  // or has come back with comments, so the card stays on the board and the ball goes to
  // Supplier rather than being put down.
  pages.dwgNCA = { id: "dwgNCA", properties: { "No Client Approval": { checkbox: true } } };
  pages.dwgNorm = { id: "dwgNorm", properties: { "No Client Approval": { checkbox: false } } };
  const awaitingIssueSub = (id, drawing) => ({ id, properties: {
    "Status": sel("Awaiting Issue"), "Stage": sel("S4"), "Drawing": rel(drawing), "Item": rel(),
    "Submission": title(`24-367-003_${DWG}_S4_R1`), "Revision": sel("P01"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/03_Ready For Issue/003_S4_P01_${DWG}_GF.pdf` } } });

  env.MAKE_ISSUE_FILES_WEBHOOK = "https://hook/issue";
  submissions = [awaitingIssueSub("subNCA", "dwgNCA")];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subNCA" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.noClientApproval, true);
  const ncaSub = updates.find((u) => u.page_id === "subNCA").properties;
  assert.strictEqual(ncaSub["Status"].select.name, "Issued", "a supplier issue is still an issue, not a completion");
  assert.strictEqual(ncaSub["Ball In Court"].select.name, "Supplier", "the ball is with the supplier, not put down");
  assert.ok(ncaSub["BIC Since"].date.start, "and the clock starts, so it can be chased");
  assert.strictEqual(updates.find((u) => u.page_id === "dwgNCA").properties["Drawing Status"].select.name, "With Supplier",
    "the MDS says where it actually is, rather than claiming a client review that never happened");
  assert.ok(hook("issue-files"), "the PDF and DWGs still move to 04_Issued");
  ok("issue: No Client Approval → Issued with the ball at Supplier, still on the board");

  submissions = [awaitingIssueSub("subNorm", "dwgNorm")];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subNorm" } });
  assert.strictEqual(r.json.noClientApproval, false);
  const normSub = updates.find((u) => u.page_id === "subNorm").properties;
  assert.strictEqual(normSub["Status"].select.name, "Issued", "an ordinary drawing still goes to the client");
  assert.strictEqual(normSub["Ball In Court"].select.name, "Contractor", "and to the stage's usual party");
  assert.strictEqual(updates.find((u) => u.page_id === "dwgNorm").properties["Drawing Status"].select.name, "Client Review");
  ok("issue: without the flag the client route is unchanged");

  // Reading the flag must never be the thing that closes a drawing early.
  submissions = [awaitingIssueSub("subMissing", "dwgGone")];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subMissing" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.noClientApproval, false);
  assert.strictEqual(updates.find((u) => u.page_id === "subMissing").properties["Ball In Court"].select.name, "Contractor",
    "an unreadable drawing falls back to the client route");
  ok("issue: an unreadable MDS drawing falls back to the client route");

  // ── Sketches take coordination outcomes at any stage ────────────────────
  // The drawing number decides, not the stage: an SK-I sketch submitted at S4 is still a
  // sketch, and 103 of the 182 SK-I drawings are not tagged "Sketch" in the MDS.
  pages.dwgSk = { id: "dwgSk", properties: {} };
  const SK = "EIT-TMJ-PP-02-SK-I-34005";
  const sketchSub = (id, stage) => ({ id, properties: { "Status": sel("Issued"), "Stage": sel(stage), "Revision": sel("P01"),
    "Submission": title(`24-367-052_${SK}_${stage}_R1`), "Drawing": rel("dwgSk"), "Item": rel() } });

  submissions = [sketchSub("subSk4", "S4")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subSk4" }, body: { grade: "B", returnDate: "2026-10-09" } });
  assert.strictEqual(r.status, 400, "an S4 grade is refused on a sketch");
  assert.match(r.json.error, /Valid: Revise, No Action/);

  submissions = [sketchSub("subSk4b", "S4")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subSk4b" }, body: { grade: "Revise", returnDate: "2026-10-09" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const skDwg = updates.find((u) => u.page_id === "dwgSk").properties;
  assert.strictEqual(skDwg["Drawing Status"].select.name, "DT Review");
  assert.ok(!skDwg["S4 Status"], '"Revise" is not an A/B/C, so it never reaches S4 Status');
  assert.ok(!skDwg["S4 Status Date"]);
  ok("log-status: an SK-I sketch takes Revise / No Action even at S4, and writes no client status");

  // ...but the sketch number must not override a sign-off stage. A4.5, PRD and AB are
  // graded by the contractor, the factory and the as-built check, not the architect, so the
  // verdict is Approved / Rejected whatever the sheet is numbered. EIT-TMJ-PP-XX-SK-I-97564
  // sat ungradeable in Pending for six weeks because the number won here: Approved was
  // refused as invalid, and the only grades on offer moved no file and resolved to DT Review.
  for (const stage of ["A4.5", "PRD", "AB"]) {
    submissions = [sketchSub(`subSkSign${stage}`, stage)];
    updates.length = 0;
    r = await call("PATCH /api/df/submissions/:id/log-status",
      { params: { id: `subSkSign${stage}` }, body: { grade: "Approved", returnDate: "2026-10-09" } });
    assert.strictEqual(r.status, 200, `${stage} Approved must be accepted on a sketch-numbered sheet: ${JSON.stringify(r.json)}`);
    submissions = [sketchSub(`subSkRev${stage}`, stage)];
    r = await call("PATCH /api/df/submissions/:id/log-status",
      { params: { id: `subSkRev${stage}` }, body: { grade: "Revise", returnDate: "2026-10-09" } });
    assert.strictEqual(r.status, 400, `${stage} must not offer the sketch outcomes`);
    assert.match(r.json.error, /Valid: Approved, Rejected/);
  }
  ok("log-status: a sign-off stage keeps Approved / Rejected on an SK-I sheet");

  // The file move is the half that failed silently: it only fires on Approved / Rejected, so
  // while the sketch outcomes applied, a PRD sketch was graded and its PDF stayed in Pending.
  pages.dwgSk2 = { id: "dwgSk2", properties: {} };
  submissions = [{ id: "subSkPrd", properties: { "Status": sel("Issued"), "Stage": sel("PRD"), "Revision": sel("C01"),
    "Submission": title(`24-367-560_${SK}_PRD_R1`), "Drawing": rel("dwgSk2"), "Item": rel(), "DT": rel("dtAI"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/01_Pending/560_PRD_C01_${SK}_SB.pdf` } } }];
  webhooks.length = 0;
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subSkPrd" }, body: { grade: "Approved", returnDate: "2026-10-09" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const skPrdUpd = updates.find((u) => u.page_id === "subSkPrd").properties;
  assert.strictEqual(skPrdUpd["Client Grade"].select.name, "Approved",
    "the factory's verdict reaches the submission");
  assert.strictEqual(updates.find((u) => u.page_id === "dwgSk2").properties["PRD Status"].select.name, "Approved",
    "and the MDS PRD Status, which the sketch outcomes never wrote");
  ok("log-status: a PRD sketch records the factory sign-off on the submission and the MDS");

  // An S3 coordination sketch has no DWGs, so it never reaches Awaiting Issue on its own.
  // Without the override its three 052 submissions sat at Approved indefinitely.
  submissions = [{ id: "subS3i", properties: { "Status": sel("Approved"), "Stage": sel("S3"), "Drawing": rel("dwgNorm"), "Item": rel(),
    "Submission": title(`24-367-052_${DWG}_S3_R1`), "Revision": sel("P01"),
    "Dropbox Path": { url: `Drawing Submissions/24-367/03_Ready For Issue/052_S3_P01_${DWG}_JE.PDF` } } }];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subS3i" } });
  assert.strictEqual(r.status, 400, "an Approved card is still refused without the override");
  assert.match(r.json.error, /Expected Awaiting Issue/);
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/issue", { params: { id: "subS3i" }, body: { force: true } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(updates.find((u) => u.page_id === "subS3i").properties["Status"].select.name, "Issued");
  ok("issue: force lets the DM issue an Approved card with no DWGs; without it the guard holds");
  delete env.MAKE_ISSUE_FILES_WEBHOOK;

  // ── QA Rejected: the client's document controller, not their reviewer ────
  // The drawing never reached review \u2014 it was bounced at the gate on paperwork. It is an
  // outcome of the Awaiting Comments period, so it is logged like a grade, but it must not
  // land in {stage} Status where an A/B/C belongs.
  pages.dwgQA = { id: "dwgQA", properties: {} };
  submissions = [{ id: "subQA", properties: { "Status": sel("Issued"), "Stage": sel("S4"), "Revision": sel("P01"),
    "Submission": title(`24-367-003_${DWG}_S4_R1`), "Drawing": rel("dwgQA"), "Item": rel() } }];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subQA" }, body: { grade: "QA Rejected", returnDate: "2026-10-08", comment: "Title block revision wrong" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const qaSub = updates.find((u) => u.page_id === "subQA").properties;
  assert.strictEqual(qaSub["Client Grade"].select.name, "QA Rejected");
  assert.strictEqual(qaSub["Grade Comment"].rich_text[0].text.content, "Title block revision wrong");
  const qaDwg = updates.find((u) => u.page_id === "dwgQA").properties;
  assert.strictEqual(qaDwg["Drawing Status"].select.name, "DT Review", "it goes back to the DT");
  assert.ok(!qaDwg["S4 Status"], "a QA rejection is not a client grade \u2014 S4 Status stays untouched");
  assert.ok(!qaDwg["S4 Status Date"], "nor does it stamp the client status date");
  ok("log-status: QA Rejected returns to the DT without writing a client status");

  // A4.5 QA Rejected must not be treated as a sign-off outcome: no PDF move, no deferral.
  pages.dwgQA45 = { id: "dwgQA45", properties: {} };
  submissions = [{ id: "subQA45", properties: { "Status": sel("Issued"), "Stage": sel("A4.5"), "Revision": sel("C01"),
    "Submission": title(`24-367-003_${DWG}_A4.5_R1`), "Drawing": rel("dwgQA45"), "Item": rel(),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_A4.5_C01_${DWG}_GF.pdf` } } }];
  webhooks.length = 0; updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subQA45" }, body: { grade: "QA Rejected", returnDate: "2026-10-08" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.filesMoved.length, 0, "the issued PDF stays in 04_Issued \u2014 it was issued");
  assert.strictEqual(updates.find((u) => u.page_id === "dwgQA45").properties["Drawing Status"].select.name, "DT Review",
    "and the status is written now, not deferred to an email that would never finalise it");
  assert.ok(!updates.find((u) => u.page_id === "dwgQA45").properties["C01 Sign Off"], "a bounce is not a sign-off");
  ok("log-status: A4.5 QA Rejected moves no PDF and writes DT Review immediately");

  // ── S3 coordination: an outcome, not a grade ────────────────────────────
  pages.dwgS3 = { id: "dwgS3", properties: {} };
  const s3Sub = (id) => ({ id, properties: { "Status": sel("Issued"), "Stage": sel("S3"), "Revision": sel("P01"),
    "Submission": title(`24-367-052_${DWG}_S3_R1`), "Drawing": rel("dwgS3"), "Item": rel() } });

  submissions = [s3Sub("subS3a")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subS3a" }, body: { grade: "Revise", returnDate: "2026-10-08", comment: "Architect wants the riser moved" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(updates.find((u) => u.page_id === "dwgS3").properties["Drawing Status"].select.name, "DT Review");

  submissions = [s3Sub("subS3b")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subS3b" }, body: { grade: "No Action", returnDate: "2026-10-08" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(updates.find((u) => u.page_id === "dwgS3").properties["Drawing Status"].select.name, "Complete");
  ok("log-status: S3 Revise \u2192 DT Review, No Action \u2192 Complete, neither writes a status field");

  // No Action ends the coordination loop outright — nothing follows it, so any date left
  // over from an earlier round is cleared rather than left to read as an overdue revision.
  // This is the counterpart to the S5 grade A case above: closing is about the outcome
  // ending the drawing, not merely about asking for no new revision.
  const naUpd = updates.find((u) => u.page_id === "subS3b").properties;
  assert.ok("Revision Due" in naUpd, "a closing grade still writes the property");
  assert.strictEqual(naUpd["Revision Due"].date, null,
    "a closing grade clears Revision Due instead of leaving a stale deadline");
  ok("log-status: No Action clears Revision Due");

  // cr-ingest now accepts S3, which is what lets the architect's mark-ups be tracked at all.
  submissions = [{ id: "subS3c", properties: { "Status": sel("Issued"), "Stage": sel("S3"), "Revision": sel("P01"),
    "Submission": title(`24-367-052_${DWG}_S3_R1`), "Drawing": rel("dwg1"), "Item": rel() } }];
  updates.length = 0;
  r = await call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/261008_AXS_052_S3_P01_${DWG}.PDF`,
    filename: `261008_AXS_052_S3_P01_${DWG}.PDF` } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.stage, "S3");
  assert.ok(updates.find((u) => u.page_id === "dwg1").properties["S3 Comments"], "architect comments land in S3 Comments");
  ok("cr-ingest: S3 coordination comments are tracked like S4/S5/A4.5");

  // ── Grade emails: folder per stage ─────────────────────────────────────
  submissions = [
    { id: "g1", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("S5"), "Client Grade": sel("B"), "Revision": sel("P02"),
      "Submission": title(`24-367-003_${DWG}_S5_R1`), "DT": rel("dtAI"), "Drawing": rel(),
      "Comment Paths": rt(`Drawing Submissions/24-367/05_Client Comments/Reviewed/R_MC_260910_${DWG}_P02.pdf`) } },
    { id: "g2", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("A4.5"), "Client Grade": sel("Rejected"), "Revision": sel("C01"),
      "Submission": title(`24-367-003_${DWG}_A4.5_R1`), "DT": rel("dtAI"), "Drawing": rel(),
      "Dropbox Path": { url: `Drawing Submissions/24-367/05_Client Comments/003_A4.5_C01_${DWG}_Rejected_260910.pdf` } } },
    { id: "g3", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("A4.5"), "Client Grade": sel("Approved"), "Revision": sel("C01"),
      "Submission": title(`24-367-004_${DWG}_A4.5_R1`), "DT": rel("dtAI"), "Drawing": rel(),
      "Dropbox Path": { url: `Drawing Submissions/24-367/06_Signed Off/004_A4.5_C01_${DWG}_GF.pdf` } } },
  ];
  webhooks.length = 0;
  r = await call("POST /api/df/send-grade-emails", { body: {} });
  const gs = hook("grade-summary");
  const heads = gs.folderBlocks.map((f) => f.folderHtml);
  assert.ok(heads.includes("<strong>24-367/05_Client Comments/Reviewed</strong>"), heads.join(" | "));
  assert.ok(heads.includes("<strong>24-367/05_Client Comments</strong>"), heads.join(" | "));
  assert.ok(heads.includes("<strong>24-367/06_Signed Off</strong>"), heads.join(" | "));
  ok("grade email: S5 → 05_Client Comments/Reviewed, A4.5 Rejected → 05_Client Comments, A4.5 Approved → 06_Signed Off");

  // The DT is told the exact file to open, by name. Linking the drawing's own Share Link
  // would send them to the original submission — the document with none of the client's
  // mark-up on it — so the grade email carries no hyperlink at all, only names.
  const gsAll = gs.folderBlocks.map((f) => f.folderHtml + f.drawingsHtml).join(" | ");
  assert.ok(gsAll.includes(`R_MC_260910_${DWG}_P02.pdf`),
    "the reviewed block names the R_-prefixed mark-up as it now stands in Dropbox");
  assert.ok(gsAll.includes(`003_A4.5_C01_${DWG}_Rejected_260910.pdf`),
    "the A4.5 Rejected block names the renamed grade-return PDF");
  assert.ok(gsAll.includes(`004_A4.5_C01_${DWG}_GF.pdf`),
    "the signed-off block names the file, unchanged");
  assert.ok(!/<a href/.test(gsAll), "no hyperlink to a file, only filenames (these submissions have no item)");
  assert.ok(!/\{Item\}_\{Stage\}/.test(gsAll),
    "a naming pattern is not a filename — the DT gets the actual name");
  ok("grade email: names the exact return file per drawing, no links");

  // With an item, each row links to that item's board on the Sheet Wall, where the DM's markups are
  const item = "11111111222233334444555555555555";
  submissions = [
    { id: "g7", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("S4"), "Client Grade": sel("B"), "Revision": sel("P01"),
      "Submission": title(`24-367-003_${DWG}_S4_R1`), "DT": rel("dtAI"), "Drawing": rel(), "Item": rel(item),
      "Comment Paths": rt(`Drawing Submissions/24-367/05_Client Comments/Reviewed/R_260910_MC_003_S4_P01_${DWG}.pdf`) } },
  ];
  webhooks.length = 0;
  await call("POST /api/df/send-grade-emails", { body: {} });
  const withItem = hook("grade-summary").folderBlocks.map((f) => f.drawingsHtml).join("");
  assert.ok(withItem.includes(`href="https://sheet-wall.netlify.app/?item=${item}"`), withItem);
  ok("grade email: links each drawing to its item board on the Sheet Wall");

  // The Sheet Wall's item board asks for one item's submissions, with the grades each accepts
  submissions = [
    { id: "s1", properties: { "Status": sel("Issued"), "Stage": sel("S4"), "Revision": sel("P01"), "Submission": title(`24-367-003_${DWG}_S4_R1`), "DT": rel("dtAI"), "Drawing": rel(), "Item": rel(item) } },
    { id: "s2", properties: { "Status": sel("Issued"), "Stage": sel("S4"), "Revision": sel("P01"), "Submission": title(`24-367-004_${DWG}_S4_R1`), "DT": rel("dtAI"), "Drawing": rel(), "Item": rel("otheritem0000000000000000000000") } },
  ];
  r = await call("GET /api/df/submissions", { query: { status: "Issued", item } });
  assert.strictEqual(JSON.stringify(r.json.submissions.map((x) => x.id)), JSON.stringify(["s1"]));
  assert.strictEqual(JSON.stringify(r.json.submissions[0].grades), JSON.stringify(["A", "B", "C", "NA", "QA Rejected"]));
  ok("submissions: ?item= gives one item's, with the grades each accepts");

  // Drawing Status is finalised here, and Approved differs by stage:
  //   A4.5 → Schedule (signed off; the Production tab decides what comes next)
  //   PRD  → In Production (factory signed the sketch off; no as-built)
  // Rejected → DT Review for both.
  submissions = [
    { id: "g4", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("A4.5"), "Client Grade": sel("Approved"), "Revision": sel("C01"),
      "Submission": title(`24-367-003_${DWG}_A4.5_R1`), "DT": rel("dtAI"), "Drawing": rel("dwgA45"),
      "Dropbox Path": { url: `Drawing Submissions/24-367/06_Signed Off/003_A4.5_C01_${DWG}_GF.pdf` } } },
    { id: "g5", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("PRD"), "Client Grade": sel("Approved"), "Revision": sel("C01"),
      "Submission": title(`24-367-004_${DWG}_PRD_R1`), "DT": rel("dtAI"), "Drawing": rel("dwgPRD"),
      "Dropbox Path": { url: `Drawing Submissions/24-367/06_Signed Off/004_PRD_C01_${DWG}_GF.pdf` } } },
    { id: "g6", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("PRD"), "Client Grade": sel("Rejected"), "Revision": sel("C01"),
      "Submission": title(`24-367-005_${DWG}_PRD_R1`), "DT": rel("dtAI"), "Drawing": rel("dwgPRDrej"),
      "Dropbox Path": { url: `Drawing Submissions/24-367/05_Client Comments/005_PRD_C01_${DWG}_Rejected_260910.pdf` } } },
  ];
  webhooks.length = 0; updates.length = 0;
  r = await call("POST /api/df/send-grade-emails", { body: {} });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const dsOf = (id) => updates.find((u) => u.page_id === id)?.properties?.["Drawing Status"]?.select?.name;
  assert.strictEqual(dsOf("dwgA45"),    "Schedule");
  assert.strictEqual(dsOf("dwgPRD"),    "In Production");
  assert.strictEqual(dsOf("dwgPRDrej"), "DT Review");
  ok("grade email finalises Drawing Status: A4.5 Approved → Schedule, PRD Approved → In Production, Rejected → DT Review");

  // Grade A = client accepted as issued (no mark-ups came back, so no comment PDF and no
  // revision). Only B asks for the next revision. A used to fall through to B's label.
  submissions = [
    { id: "ga", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("S4"), "Client Grade": sel("A"), "Revision": sel("P01"),
      "Submission": title(`24-367-003_${DWG}_S4_R1`), "DT": rel("dtAI"), "Drawing": rel(),
      "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_S4_P01_${DWG}_GF.pdf` } } },
    { id: "gb", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("S4"), "Client Grade": sel("B"), "Revision": sel("P01"),
      "Submission": title(`24-367-004_${DWG}_S4_R1`), "DT": rel("dtAI"), "Drawing": rel(),
      "Comment Paths": rt(`Drawing Submissions/24-367/05_Client Comments/Reviewed/R_260910_MC_004_S4_P01_${DWG}.pdf`) } },
  ];
  webhooks.length = 0; updates.length = 0;
  r = await call("POST /api/df/send-grade-emails", { body: {} });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const rowsHtml = hook("grade-summary").folderBlocks.map((f) => f.drawingsHtml).join("");
  assert.ok(rowsHtml.includes("Accepted as issued — no revision required"), rowsHtml);
  assert.ok(rowsHtml.includes("Update to next revision"), rowsHtml);
  ok("grade email action label: A → accepted as issued, B → update to next revision");

  // ── Typed grade comment ────────────────────────────────────────
  // A client answers with a marked-up PDF or with words, rarely both. The words arrive
  // through the grading modal and land in the same `<stage> Comments` field cr-ingest
  // fills with file links — stamped with the date and grade so successive rounds stay apart.
  pages.dwgC = { id: "dwgC", properties: { "S4 Comments": rt("260811_AXS_003_S4_P01_EIT.PDF") } };
  submissions = [{ id: "subC", properties: { "Status": sel("Issued"), "Stage": sel("S4"), "Revision": sel("P01"),
    "Submission": title(`24-367-003_${DWG}_S4_R1`), "Drawing": rel("dwgC"), "Item": rel() } }];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subC" }, body: { grade: "B", returnDate: "2026-10-06", comment: "  Plinth setting-out   to be confirmed  " } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const subC = updates.find((u) => u.page_id === "subC").properties;
  assert.strictEqual(subC["Grade Comment"].rich_text[0].text.content, "Plinth setting-out   to be confirmed");
  const dwgC = updates.find((u) => u.page_id === "dwgC").properties["S4 Comments"].rich_text;
  assert.strictEqual(dwgC.map((x) => x.text.content).join(""),
    "260811_AXS_003_S4_P01_EIT.PDF, 261006 (B): Plinth setting-out to be confirmed",
    "the note is appended after what cr-ingest logged, stamped with date and grade");
  assert.strictEqual(dwgC[0].text.content, "260811_AXS_003_S4_P01_EIT.PDF", "the existing file entry survives intact");
  ok("log-status: a typed comment is stamped and appended to {stage} Comments, keeping the file entries");

  // No comment typed — nothing written, so grading never blanks the field.
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status", { params: { id: "subC" }, body: { grade: "A" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.ok(!updates.find((u) => u.page_id === "subC").properties["Grade Comment"]);
  assert.ok(!(updates.find((u) => u.page_id === "dwgC")?.properties?.["S4 Comments"]));
  ok("log-status: no comment typed → neither property is touched");

  // PRD has no `<stage> Comments` property, so the note lives on the submission alone.
  pages.dwgP = { id: "dwgP", properties: {} };
  submissions = [{ id: "subP", properties: { "Status": sel("Issued"), "Stage": sel("PRD"), "Revision": sel("C01"),
    "Submission": title(`24-367-004_${DWG}_PRD_R1`), "Drawing": rel("dwgP"), "Item": rel(),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/004_PRD_C01_${DWG}_GF.pdf` } } }];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subP" }, body: { grade: "Approved", comment: "Factory happy" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(updates.find((u) => u.page_id === "subP").properties["Grade Comment"].rich_text[0].text.content, "Factory happy");
  assert.ok(!Object.keys(updates.find((u) => u.page_id === "dwgP")?.properties || {}).some((k) => /Comments$/.test(k)));
  ok("log-status: PRD keeps the note on the submission — no MDS Comments property to write to");

  // The sign-off stages used to send no date at all, so the MDS was stamped with whenever
  // the DM got round to logging it. C01 Sign Off in particular is read by the programme.
  pages.dwgS = { id: "dwgS", properties: {} };
  const dateOf = (id, prop) => updates.find((u) => u.page_id === id)?.properties?.[prop]?.date?.start;
  const signOffSub = (id, stage, drawing) => ({ id, properties: {
    "Status": sel("Issued"), "Stage": sel(stage), "Revision": sel("C01"),
    "Submission": title(`24-367-003_${DWG}_${stage}_R1`), "Drawing": rel(drawing), "Item": rel(),
    "Dropbox Path": { url: `Drawing Submissions/24-367/04_Issued/003_${stage}_C01_${DWG}_GF.pdf` } } });

  submissions = [signOffSub("subA45", "A4.5", "dwgS")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subA45" }, body: { grade: "Approved", returnDate: "2026-09-30" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(dateOf("dwgS", "C01 Sign Off"), "2026-09-30",
    "A4.5 sign-off is dated when it was signed off, not when it was logged");

  submissions = [signOffSub("subPRD2", "PRD", "dwgS")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subPRD2" }, body: { grade: "Approved", returnDate: "2026-09-29" } });
  assert.strictEqual(dateOf("dwgS", "PRD Status Date"), "2026-09-29");

  submissions = [signOffSub("subAB2", "AB", "dwgS")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subAB2" }, body: { grade: "Approved", returnDate: "2026-09-28" } });
  assert.strictEqual(dateOf("dwgS", "AB Status Date"), "2026-09-28");
  ok("log-status: a supplied date reaches C01 Sign Off / PRD Status Date / AB Status Date");

  // Unchanged on purpose: A4.5 Rejected writes no date, so the column keeps meaning
  // "signed off" rather than "last decision". The modal still asks for one.
  submissions = [signOffSub("subA45r", "A4.5", "dwgS")];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/log-status",
    { params: { id: "subA45r" }, body: { grade: "Rejected", returnDate: "2026-09-30" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(dateOf("dwgS", "C01 Sign Off"), undefined,
    "a rejected A4.5 is not a sign-off, so C01 Sign Off stays empty");
  ok("log-status: A4.5 Rejected still writes no C01 Sign Off date");

  // The DT only learns what to change from the email when there was no mark-up to send.
  submissions = [
    { id: "gc", properties: { "Status": sel("Graded"), "DT Notified": { checkbox: false }, "Stage": sel("S4"), "Client Grade": sel("B"), "Revision": sel("P01"),
      "Submission": title(`24-367-003_${DWG}_S4_R1`), "DT": rel("dtAI"), "Drawing": rel(),
      "Grade Comment": rt('Tighten the reveal <3mm> & re-check "datum"') } },
  ];
  webhooks.length = 0;
  r = await call("POST /api/df/send-grade-emails", { body: {} });
  const gcHtml = hook("grade-summary").folderBlocks.map((f) => f.drawingsHtml).join("");
  assert.ok(gcHtml.includes("Tighten the reveal &lt;3mm&gt; &amp; re-check &quot;datum&quot;"),
    `the note reaches the DT, HTML-escaped: ${gcHtml}`);
  ok("grade email: a typed comment rides with the drawing row, escaped");

  // ── Notification feed survives a parallel batch ─────────────────────
  // Scenario 3 lists a Dropbox tree and POSTs one cr-ingest per comment PDF with Sequential
  // off, so dozens arrive at once. The feed is one blob key: a plain read-modify-write kept
  // only the last writer, so a batch of failed ingests showed up in the cockpit as silence.
  feed.length = 0;
  await Promise.all(Array.from({ length: 12 }, (_, i) =>
    call("POST /api/df/cr-ingest", { body: { filePath: `${R}/24-367/05_Client Comments/not-a-valid-name-${i}.pdf` } })));
  assert.strictEqual(feed.length, 12, `expected 12 feed entries, got ${feed.length}`);
  assert.strictEqual(new Set(feed.map((f) => f.filename)).size, 12);
  ok("notification feed: 12 concurrent cr-ingest failures all reach the cockpit, none clobbered");

  // ── DT emails: each filename links to its own file, never to a folder ──────
  // The dead-link bug: Folder Link was a snapshot of where the PDF sat when Make wrote it,
  // so every drawing from before the folder restructure mailed a link to a folder that no
  // longer existed. A Dropbox shared link is bound to the file and survives the moves, so
  // the link moved onto the filenames and Folder Link is no longer read here at all.
  submissions = [
    { id: "d1", properties: { "Status": sel("Approved"), "DT Notified": { checkbox: false }, "Stage": sel("S4"), "DM Action": sel("Approve"),
      "Submission": title(`24-354-003_${DWG}_S4_R2`), "DT": rel("dtAI"), "QA Round": { number: 2 },
      // Populated, and deliberately stale — it must not reach the email.
      "Folder Link": { url: "https://db/DEAD-folder-from-the-old-layout" },
      "Share Link":  { url: "https://db/file-d1" },
      "Dropbox Path": { url: `Drawing Submissions/24-354/03_Ready For Issue/003_S4_P01_${DWG}_AI_R1.PDF` } } },
    // No Share Link — must degrade to plain text, never a dead anchor.
    { id: "d2", properties: { "Status": sel("Rejected"), "DT Notified": { checkbox: false }, "Stage": sel("S5"), "DM Action": sel("Bounce"),
      "Submission": title(`24-354-112_${DWG}_S5_R1`), "DT": rel("dtAI"), "QA Round": { number: 1 }, "Item": rel("item-112-0000-0000-0000-000000000000"),
      "Folder Link": { url: null },
      "Share Link":  { url: null },
      "Dropbox Path": { url: `Drawing Submissions/24-354/02_Rejected/112_S5_P02_${DWG}_AI_R1.PDF` } } },
  ];
  webhooks.length = 0; updates.length = 0;
  r = await call("POST /api/df/send-dt-emails", { body: {} });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const dt = hook("dt-summary");
  const blocks = dt.folderBlocks.map((b) => b.folderHtml + b.drawingsHtml).join(" | ");

  assert.ok(blocks.includes(`003_S4_P01_${DWG}_AI_R1.PDF`), blocks);
  assert.ok(blocks.includes(`112_S5_P02_${DWG}_AI_R1.PDF`), blocks);
  // The file with a share link is clickable; the one without is bare text.
  assert.match(blocks, new RegExp(`<a href="https://db/file-d1"[^>]*><code[^>]*>003_S4_P01_${DWG}_AI_R1\\.PDF</code></a>`), blocks);
  assert.ok(!/<a href="[^"]*"[^>]*><code[^>]*>112_S5_P02/.test(blocks),
    "a submission with no Share Link must not get an anchor at all");
  // The regression itself: no folder URL in the email, stale or otherwise.
  assert.ok(!blocks.includes("DEAD-folder-from-the-old-layout"),
    "a stale Folder Link must never reach the DT email");
  assert.ok(!/<a href="[^"]*"[^>]*>24-354 \//.test(blocks), "the folder heading is text, not a link");
  // Folders are still NAMED, so the DT knows where to look and where to upload.
  assert.ok(/24-354 \/ 03_Ready For Issue/.test(blocks) && /24-354 \/ 02_Rejected/.test(blocks), blocks);
  assert.match(blocks, /<code>24-354\/03_Ready For Issue<\/code>/);
  assert.match(blocks, /<code>24-354\/01_Pending<\/code>/);
  assert.match(blocks, /dropping only a <code>_R1<\/code>/);
  ok("DT email: filenames link to the files, folders are named not linked, stale Folder Link ignored");
  // The DM reviews on the Sheet Wall: a bounced drawing links to its item's board for the comments
  assert.match(blocks, /<a href="https:\/\/sheet-wall\.netlify\.app\/\?item=item112000000000000000000000000"[^>]*>See the DM's comments on the Sheet Wall<\/a>/, blocks);
  assert.match(blocks, /comments are on the Sheet Wall/);
  ok("DT email: a bounced drawing links to the item's Sheet Wall board");

  // A bounce stamps the revision due date so the cockpit can show a real deadline.
  submissions = [
    { id: "b9", properties: { "Status": sel("Submitted"), "Stage": sel("S4"), "QA Round": { number: 1 },
      "Submission": title(`24-354-003_${DWG}_S4_R1`), "DT": rel("dtAI"),
      "Dropbox Path": { url: `Drawing Submissions/24-354/01_Pending/003_S4_P01_${DWG}_AI.pdf` } } },
  ];
  updates.length = 0;
  r = await call("PATCH /api/df/submissions/:id/bounce", { params: { id: "b9" }, body: { comments: "fix the datum" } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const bounceProps = updates.find((u) => u.page_id === "b9").properties;
  assert.ok(bounceProps["Revision Due"]?.date?.start, "bounce writes a Revision Due date");
  assert.match(bounceProps["Revision Due"].date.start, /^\d{4}-\d{2}-\d{2}$/, "as a plain date");
  ok("bounce: stamps a Revision Due date");

  // Due back the next working day, or sooner to be a working day ahead of the submission date;
  // the drawing's status follows the ball to the DT.
  const RealDate = Date, dwgSaved = { ...pages.dwg1.properties };
  const today = new RealDate().toISOString().slice(0, 10);
  const prog = (pinned, forecast, track) => ({ id: "prog", properties: { "Track": rt(track),
    "Pinned Submission": { date: pinned ? { start: pinned } : null }, "Forecast Submission": { date: forecast ? { start: forecast } : null } } });
  const bounceWith = async (rows) => {
    programme = rows; updates.length = 0;
    submissions = [{ id: "b10", properties: { "Status": sel("Submitted"), "Stage": sel("S5"), "Drawing": rel("dwg1"), "DT": rel("dtAI"),
      "Submission": title(`24-354-003_${DWG}_S5_R1`), "Dropbox Path": { url: `Drawing Submissions/24-354/01_Pending/003_S5_P03_${DWG}_AI.pdf` } } }];
    const b = await call("PATCH /api/df/submissions/:id/bounce", { params: { id: "b10" } });
    assert.strictEqual(b.status, 200, JSON.stringify(b.json));
    return { due: updates.find((u) => u.page_id === "b10").properties["Revision Due"].date.start,
             status: updates.find((u) => u.page_id === "dwg1")?.properties["Drawing Status"].select.name };
  };
  pages.dwg1.properties["Item"] = rel("task1");
  const nextWD = (await bounceWith([])).due;
  assert.ok(nextWD > today);
  assert.deepStrictEqual(await bounceWith([prog(null, "2099-01-07")]), { due: nextWD, status: "DT Review" });
  assert.strictEqual((await bounceWith([prog(today, "2099-01-07")])).due, today, "a pinned date wins; submission today means due now");
  assert.strictEqual((await bounceWith([prog(nextWD, null)])).due, today, "submission next working day means due today");
  assert.strictEqual((await bounceWith([prog(today, null, "Zone 1"), prog(null, "2099-01-07")])).due, nextWD, "another track's date is not used");
  ok("bounce: due the next working day, or today when the submission date needs it; Drawing Status → DT Review");
  pages.dwg1.properties["Lock Status"] = { checkbox: true };
  assert.strictEqual((await bounceWith([])).status, undefined);
  ok("bounce: a drawing with Lock Status ticked keeps its status");
  pages.dwg1.properties = { ...dwgSaved }; programme = [];

  submissions = [{ id: "ap1", properties: { "Status": sel("Submitted"), "Stage": sel("S5"), "Drawing": rel("dwg1"), "DT": rel("dtAI"),
    "Submission": title(`24-354-003_${DWG}_S5_R1`), "Dropbox Path": { url: `Drawing Submissions/24-354/01_Pending/003_S5_P03_${DWG}_AI.pdf` } } }];
  updates.length = 0;
  assert.strictEqual((await call("PATCH /api/df/submissions/:id/approve", { params: { id: "ap1" } })).status, 200);
  assert.strictEqual(updates.find((u) => u.page_id === "dwg1").properties["Drawing Status"].select.name, "DT Review");
  Object.assign(submissions[0].properties, { "Status": sel("Approved"), "Ball In Court": sel("DT") });
  updates.length = 0;
  r = await call("POST /api/df/stage-upload", { body: { filePath: `${R}/24-354/03_Ready For Issue/003_S5_P03_${DWG}.dwg` } });
  assert.strictEqual(r.json.updated, 1);
  assert.strictEqual(updates.find((u) => u.page_id === "dwg1").properties["Drawing Status"].select.name, "DM Review");
  ok("Drawing Status follows Ball In Court: approved → DT Review, DWGs uploaded → DM Review");

  // stage-upload still finds the stage when the DWG keeps a _R# suffix
  // ── stage-upload ───────────────────────────────────────────────────────
  const seen = []; const q = notion.databases.query;
  notion.databases.query = async (a) => { if (a.database_id === "SUBS") seen.push(JSON.stringify(a.filter)); return { results: [
    { id: "s1", properties: { "Submission": title("24-367-003_A-101_S4_R1") } },
    { id: "s2", properties: { "Submission": title("24-3670-001_A-9_S4_R1") } } ], has_more: false }; };
  r = await call("POST /api/df/stage-upload", { body: { filePath: `${R}/24-367/03_Ready For Issue/003_S4_P01_A-101.dwg` } });
  assert.strictEqual(r.json.updated, 1); assert.match(seen[0], /"S4"/);
  r = await call("POST /api/df/stage-upload", { body: { filePath: `${R}/24-367/03_Ready For Issue/003_S4_P01_A-101_GF_R2.dwg` } });
  assert.strictEqual(r.json.updated, 1); assert.match(seen[seen.length - 1], /"S4"/);
  r = await call("POST /api/df/stage-upload", { body: { filePath: `${R}/24-367/03_Ready For Issue/A-101.dwg` } });
  assert.strictEqual(r.json.updated, 1); assert.doesNotMatch(seen[seen.length - 1], /"Stage"/);
  r = await call("POST /api/df/stage-upload", { body: { filePath: `${R}/24-367/S5/Suffix 003/A-101.dwg` } });
  assert.match(seen[seen.length - 1], /"S5"/);
  notion.databases.query = q;
  ok("stage-upload: stage from DWG name (incl. a kept _R# suffix) / project-wide fallback / legacy folder");

  console.log(`\n${n} route tests passed`);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
