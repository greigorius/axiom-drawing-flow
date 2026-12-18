// drawing-flow.js — Axiom Drawing Flow API routes
// Mounted into the main Express app via:  require('./drawing-flow')(app, notion)
//
// Routes:
//   POST   /api/df/ingest
//   GET    /api/df/submissions          ?status=Submitted|Issued|Graded|Rejected|pending-notification
//   PATCH  /api/df/submissions/:id/approve
//   PATCH  /api/df/submissions/:id/issue
//   PATCH  /api/df/submissions/:id/bounce
//   PATCH  /api/df/submissions/:id/log-status
//   POST   /api/df/send-dt-emails       batch DT notification — fires action=dt-summary webhook per DT
//   GET    /api/df/drawings             ?taskId&stage&status
//   GET    /api/df/inputs/:projectId
//   GET    /api/df/inputs/:projectId/:taskId
//   POST   /api/df/inputs
//   GET    /api/df/activity-log        ?taskId&projectId&days&limit&tag&source&from&to — Item Activity Feed
//   GET    /api/df/activity-position   ?projectId&taskId — live state from A&I + RFIs (not the log)
//   GET    /api/df/activity-export     ?<same filters as activity-log> — XLSX of exactly what's on screen
//   GET    /api/df/notifications        cockpit ingest-run feed (created/skipped/error), newest first
//   POST   /api/df/notifications/clear  clears the feed once reviewed
//
// Make.com integration:
//   Scenario 1 (Ingest):      Make watches Dropbox Drawing Submissions (recursive), filters /pending/,
//                             and calls POST /api/df/ingest. One Pending folder per project;
//                             filename = {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}.pdf
//   Scenario 2 (Actions Hub): backend fires MAKE_ACTIONS_WEBHOOK with action=dt-summary|grade-summary
//                             (batch emails), action=approve|bounce (Dropbox move + folder link), or
//                             action=move-files (client comments → Reviewed/R_, A4.5/PRD Rejected → 05_Client Comments,
//                             A4.5/PRD Approved → 06_Signed Off, Issue → 04_Issued)
//   Review happens in Drawboard PDF, synced back to the same Dropbox file before the DM acts.
//                             See docs/MAKE-CONFIG-GUIDE.md for full configuration steps

"use strict";

const { getStore } = require("@netlify/blobs");

// The eight submission lanes, defined once. Lives under public/ so the same file serves the
// Netlify function bundle (this require) and the browser (/lanes.js) — see public/lanes.js.
const LANES = require("./public/lanes.js");

// --- DB IDs ---
const DRAWINGS_DB    = process.env.NOTION_DB_DRAWINGS;
const SUBMISSIONS_DB = process.env.NOTION_DB_SUBMISSIONS;
const TEAM_DB        = process.env.NOTION_DB_TEAM;
const TASKS_DB       = process.env.NOTION_DB_TASKS;
const INPUTS_DB      = () => process.env.NOTION_DB_INPUTS;
const ACTIVITY_LOG_DB = process.env.NOTION_DB_ACTIVITY_LOG;
const ACTIONS_INFO_DB = process.env.NOTION_DB_ACTIONS_INFO;
const RFIS_DB         = process.env.NOTION_DB_RFIS;
// Programme Dates: one row per item × stage, written by the Hub. Read-only here.
const PROGRAMME_DB    = process.env.NOTION_DB_PROGRAMME || "41d210e4582e81a79051f50cb7f3c6fe";

// Whether an RFI sitting at Raise/Open counts as a blocker on its item. Provisional: on by
// default so the blocker strip has real content from day one, but whether *every* open RFI
// genuinely blocks is a call to make from live data, not in advance (handoff doc §13).
// Flip this one line to drop RFIs out of the blocked count and the blocker strip.
const OPEN_RFIS_BLOCK = true;

// --- Stage constants ---

const VALID_STAGES = ["S3", "S4", "S5", "A4.5", "PRD", "AB"];

const STAGE_LABEL = {
  "S3":   "S3 - For Coordination",
  "S4":   "S4 - For Review and Authorisation",
  "S5":   "S5 - For Review and Acceptance",
  "A4.5": "A4.5 - Authorised Mfg. & Constr. Design",
  "PRD":  "PRD - For Production",
  "AB":   "AB - As Built Record Drawings",
};

const STAGE_APPROVE_MAP = {
  "S3":   { dateField: "Model Submit Date"            },
  "S4":   { dateField: "S4 Submit Date (Actual)"      },
  "S5":   { dateField: "S5 Submit Date (Actual)"      },
  "A4.5": { dateField: "C01 Submit Date (Actual)"     },
  // PRD reuses the existing production milestone date rather than a new column.
  "PRD":  { dateField: "Schedule Production (Actual)" },
  "AB":   { dateField: "AB Submit Date (Actual)"      },
};

// PRD sits with the factory, not the client — "Client Review" is the generic
// "issued, awaiting a response" bucket; Ball In Court below says who holds it.
const STAGE_APPROVE_DRAWING_STATUS = {
  "S3":   "Client Review",
  "S4":   "Client Review",
  "S5":   "Client Review",
  "A4.5": "Client Review",
  "PRD":  "Client Review",
  "AB":   "Client Review",
};

// NOTE: Add "Document Control" to Submissions DB BIC select options,
//       then change "AB" entry from "Project Team" to "Document Control".
const STAGE_APPROVE_BIC = {
  "S3":   "Architect",
  "S4":   "Contractor",   // MC & consultants review
  "S5":   "Architect",    // Client review
  "A4.5": "Contractor",   // MC sign-off
  "PRD":  "Production",   // factory reviews production drawings
  "AB":   "Project Team",
};

// A QA rejection comes from the client's document controller, not their reviewer: the
// drawing never reached review at all, it was bounced at the gate on title block, revision
// or file naming. It happens during the Awaiting Comments period and is logged like any
// other outcome — but it is NOT a client status, so it is never written into
// `{stage} Status`, which would put "QA Rejected" where an A/B/C belongs.
const QA_REJECTED = "QA Rejected";
const isQaRejected = (grade) => grade === QA_REJECTED;

// S3 is coordination, not approval: the architect marks up a sketch and the DM decides
// whether it needs redrawing. Recording that decision is the point — there is no A/B/C to
// give, so S3 carries outcomes rather than grades and writes no status field.
const S3_REVISE = "Revise";

// A sketch is a coordination document whatever stage it carries. It goes to the architect
// to be marked up, or straight to a supplier — either way nobody issues an A/B/C against
// one, so it takes the same two outcomes S3 does.
//
// The drawing number is the test, not `Dwg No. Assigned`: of the 182 drawings numbered
// SK-I only 79 are tagged "Sketch", 97 have no kind set at all and 6 are tagged "Drawing".
// Keying off the property would have missed more than half of them.
const isSketchDrawingNo = (drawingNo) => /-SK-I-/i.test(String(drawingNo ?? ""));
const SKETCH_GRADES     = [S3_REVISE, "No Action"];
// ...but only where the verdict would have been the architect's A/B/C. A4.5, PRD and AB are
// signed off by the contractor, the factory and the as-built check, and their answer is
// Approved / Rejected whatever the sheet is numbered — a sketch issued for production is
// still accepted or sent back. Letting the number win there left such a drawing ungradeable:
// log-status rejected Approved as invalid, the grade-move branch (which only fires on
// Approved / Rejected) never ran so the PDF stayed in Pending, and send-grade-emails read
// any non-"Approved" grade as DT Review — handing a factory sign-off back to the DT.
// The cockpit's own batch-grade families are keyed on stage alone, so it offered
// Approved/Rejected while the backend refused it; keying both on stage settles that too.
const SIGN_OFF_STAGES    = ["A4.5", "PRD", "AB"];
const usesSignOffGrades  = (stage) => SIGN_OFF_STAGES.includes(stage);
const usesSketchOutcomes = (stage, drawingNo) =>
  stage === "S3" || (isSketchDrawingNo(drawingNo) && !usesSignOffGrades(stage));
const gradesFor = (stage, drawingNo) =>
  usesSketchOutcomes(stage, drawingNo) ? SKETCH_GRADES : (STAGE_LOG_STATUS_MAP[stage]?.grades ?? []);

const STAGE_LOG_STATUS_MAP = {
  "S3":   { supported: true,  statusField: null,        dateField: null,             grades: [S3_REVISE,"No Action"] },
  "S4":   { supported: true,  statusField: "S4 Status", dateField: "S4 Status Date", grades: ["A","B","C","NA",QA_REJECTED] },
  "S5":   { supported: true,  statusField: "S5 Status", dateField: "S5 Status Date", grades: ["A","B","C","NA",QA_REJECTED] },
  "A4.5": { supported: true,  statusField: null,         dateField: "C01 Sign Off",    grades: ["Approved","Rejected",QA_REJECTED] },
  // PRD is graded by the factory. Rejected restarts the flow at the next revision,
  // so unlike A4.5's sign-off date, PRD Status Date is written for both outcomes.
  "PRD":  { supported: true,  statusField: "PRD Status", dateField: "PRD Status Date", grades: ["Approved","Rejected"] },
  "AB":   { supported: true,  statusField: "AB Status",  dateField: "AB Status Date",  grades: ["Approved","Rejected"] },
};

// Stages where grading moves the submitted PDF itself:
//   Rejected → {ProjectNo}/05_Client Comments/{...}_Rejected_{YYMMDD}.pdf
//   Approved → {ProjectNo}/06_Signed Off/{filename}
// A4.5 is signed off by the contractor, PRD by the factory; the mechanics are identical.
// These stages also defer their Drawing Status write to POST /api/df/send-grade-emails,
// where Ball In Court actually flips from DM to DT.
const GRADE_MOVE_STAGES = ["A4.5", "PRD"];
const movesPdfOnGrade = (stage) => GRADE_MOVE_STAGES.includes(stage);

const BIC = {
  SUBMITTED:        "DM",
  BOUNCED:          "DT",
  GRADED:           "DM",   // DM holds BIC until grade email is fired, then switches to DT
  COMMENTS_RECEIVED: "DM",  // Client comments landed on an Issued submission — DM needs to review
};

// Actions & Info shares this vocabulary as of 26 Sep 2026 — the same word means the same
// thing on both sides of a handover. (Note the spelling: Submissions has "Ball In Court"
// with a capital I, A&I has "Ball in Court". Two properties on two databases; the casing
// difference is real and reading the wrong one returns undefined rather than erroring.)
//
// Blocked and waiting-on are both derived from the ball — the hand-filled `Blocker` select
// reached 0 of 91 rows and was deleted — but they are not the same thing, and collapsing
// them is what made the blocked count mostly our own team.
//
// Eleven Ball in Court values, three courts, one/six/four plus blank, and a row sits in
// exactly one of them. DM is your own work. Six internal parties are a chase down the
// corridor. Four external ones sit outside the business: those cost programme, come out
// red in the client export, and are the ones worth raising in a meeting.
//
// The failure to guard against is the easy one — quietly widening EXTERNAL_BIC until
// "blocked" means "not with me" again.
const EXTERNAL_BIC = new Set([
  "Client", "Consultant", "Architect", "Contractor",
]);
const INTERNAL_BIC = new Set([
  "DT", "Project Team", "Production", "Site", "Supplier", "Document Control",
]);
const isExternalBIC = (bic) => !!bic && EXTERNAL_BIC.has(bic);
const isInternalBIC = (bic) => !!bic && INTERNAL_BIC.has(bic);

// ── Working-days helpers ─────────────────────────────────────────────────────
// England & Wales bank holidays for a year, as YYYY-MM-DD. One-off extra holidays are not included.
const bankHolidayCache = {};
function bankHolidays(year) {
  if (bankHolidayCache[year]) return bankHolidayCache[year];
  const iso = (d) => d.toISOString().slice(0, 10);
  const at  = (m, d) => new Date(Date.UTC(year, m, d));
  const set = new Set();
  // Fixed dates: one that lands on a weekend, or on a day already taken, moves to the next free weekday
  const fixed = (d) => {
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6 || set.has(iso(d))) d.setUTCDate(d.getUTCDate() + 1);
    set.add(iso(d));
  };
  fixed(at(0, 1)); fixed(at(11, 25)); fixed(at(11, 26));
  // Easter Sunday (Gregorian computus)
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  const easter = [Math.floor(n / 31) - 1, (n % 31) + 1];
  set.add(iso(at(easter[0], easter[1] - 2))); set.add(iso(at(easter[0], easter[1] + 1)));
  // First Monday in May, last Monday in May, last Monday in August
  const monday = (d, step) => { while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + step); set.add(iso(d)); };
  monday(at(4, 1), 1); monday(at(4, 31), -1); monday(at(7, 31), -1);
  return (bankHolidayCache[year] = set);
}
function isWorkingDay(d) {
  const dow = d.getUTCDay();
  return dow !== 0 && dow !== 6 && !bankHolidays(d.getUTCFullYear()).has(d.toISOString().slice(0, 10));
}
// `days` may be negative, to count back.
function addWorkingDays(dateStr, days) {
  const d = new Date(String(dateStr).slice(0, 10)), step = days < 0 ? -1 : 1;
  let left = Math.abs(days);
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + step);
    if (isWorkingDay(d)) left--;
  }
  return d.toISOString().slice(0, 10);
}

// When a bounced drawing is due back: the next working day, or sooner if that is what it takes
// to have it a working day before its submission date. Never before the bounce itself.
function bounceDueDate(bouncedAt, submissionDate) {
  const next = addWorkingDays(bouncedAt, 1);
  if (!submissionDate) return next;
  const dayBefore = addWorkingDays(submissionDate, -1);
  if (dayBefore >= next) return next;
  return dayBefore > bouncedAt ? dayBefore : bouncedAt;
}

// The submission date a drawing is working to: its item's current Programme Dates row for the
// stage (the drawing's own track if it has one). A pinned date wins over the forecast.
// Null when there is none, or it can't be read: the bounce then just uses the next working day.
async function getSubmissionDate(notion, drawing, stage) {
  try {
    const itemId = (getProp(drawing, "Item", "relation") || [])[0];
    if (!itemId) return null;
    const rows = await queryAll(notion, PROGRAMME_DB, { and: [
      { property: "Item",    relation: { contains: itemId } },
      { property: "Stage",   select:   { equals: stage    } },
      { property: "Current", checkbox: { equals: true     } },
    ] });
    const trackOf = (p) => (getProp(p, "Track", "rich_text") || "").trim();
    const row = rows.find((r) => trackOf(r) === trackOf(drawing)) || rows.find((r) => !trackOf(r));
    if (!row) return null;
    const date = getProp(row, "Pinned Submission", "date") || getProp(row, "Forecast Submission", "date");
    return date ? date.slice(0, 10) : null;
  } catch (err) {
    console.warn("[getSubmissionDate] no programme date:", err.message);
    return null;
  }
}

// While a drawing is in QA its MDS Drawing Status follows the submission's Ball In Court.
// From Issue onwards the status comes from the stage and grade instead.
const QA_DRAWING_STATUS = { DM: "DM Review", DT: "DT Review" };
async function syncQaDrawingStatus(notion, drawings, bic) {
  for (const drawing of drawings) {
    if (getProp(drawing, "Lock Status", "checkbox")) continue;   // the DM is holding this one by hand
    try {
      await withNotionRetry(() => notion.pages.update({ page_id: drawing.id, properties: {
        "Drawing Status": { select: { name: QA_DRAWING_STATUS[bic] } },
      }}));
    } catch (err) { console.warn(`[drawing-status] ${drawing.id}:`, err.message); }
  }
}
async function getDrawings(notion, submissionPage) {
  const out = [];
  for (const id of getProp(submissionPage, "Drawing", "relation") || []) {
    try { out.push(await withNotionRetry(() => notion.pages.retrieve({ page_id: id }))); }
    catch (err) { console.warn(`[drawing] could not read ${id}:`, err.message); }
  }
  return out;
}

// ── Resolve revision days from Projects DB via Drawing → Item → Project chain ─
async function getRevisionDays(notion, drawingPageIds) {
  try {
    if (!drawingPageIds?.length) return 7;
    const drawing    = await notion.pages.retrieve({ page_id: drawingPageIds[0] });
    const taskIds    = getProp(drawing, "Item",    "relation");
    if (!taskIds?.length) return 7;
    const task       = await notion.pages.retrieve({ page_id: taskIds[0] });
    // Same misnamed relation as above. This one failed silently rather than loudly: the
    // lookup returned null, so every programme date was computed from the hardcoded
    // 7-day fallback instead of the project's own Revision Days.
    const projectIds = getProp(task,    "Projects", "relation");
    if (!projectIds?.length) return 7;
    const project    = await notion.pages.retrieve({ page_id: projectIds[0] });
    return getProp(project, "Revision Days", "number") ?? 7;
  } catch (err) {
    console.warn("[getRevisionDays] Falling back to 7:", err.message);
    return 7;
  }
}

// Approval Days, Revision Days, C01 Sign Off Days are project-level — stored in Projects DB.
const INPUTS_FIELDS = [
  { key: "programmeStart", prop: "Programme Start",      type: "date"   },
  { key: "s3LeadTime",     prop: "S3 Lead Time (days)",  type: "number" },
  { key: "s4LeadTime",     prop: "S4 Lead Time (days)",  type: "number" },
  { key: "s4QaDays",       prop: "S4 QA Days",           type: "number" },
  { key: "s5LeadTime",     prop: "S5 Lead Time (days)",  type: "number" },
  { key: "s5QaDays",       prop: "S5 QA Days",           type: "number" },
  { key: "c01LeadTime",    prop: "C01 Lead Time (days)", type: "number" },
];

// --- Dropbox helpers ---

// Root path stripped from stored Dropbox Path to keep Notion tidy.
// Stored path starts from "Drawing Submissions/..." — full path is reconstructed on move.
const DROPBOX_ROOT = "/DESIGN KNOW HOW/TMJ Interiors";

// Project-level folder layout (Sept 2026 restructure). Every submission for a project
// goes into ONE Pending folder — the stage travels in the filename, not the folder.
// Folders are numbered so they sort in workflow order:
//
//   Drawing Submissions/{ProjectNo}/
//     01_Pending/            ← DTs upload here: {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}.pdf
//     02_Rejected/           ← Bounce moves the file here as {original name}_R{n}.pdf
//     03_Ready For Issue/    ← Approve moves the file here, filename unchanged; DTs add DWGs here
//     04_Issued/             ← Issue (cockpit) moves the PDF here, filename unchanged
//     05_Client Comments/    ← all client returns, told apart by filename:
//                               client comment PDFs  {YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo}.pdf  (graded → Reviewed/R_{name})
//                               A4.5 (C01) & PRD Rejected  {Item}_{Stage}_{Rev}_{DrawingNo}_Rejected_{YYMMDD}.pdf
//     06_Signed Off/         ← A4.5 (C01) & PRD Approved: the PDF moves here from 04_Issued, filename unchanged
//     04_Issued/ is filled by Drawing Flow itself at Issue (one Dropbox batch move), or by Make's
//                               Issue Files scenario when Drawing Flow has no Dropbox settings
//     07_Client Upload/      ← Issue also saves a copy of the PDF here as {DrawingNo}.pdf, for uploading to the
//                               client's system (not for supplier issues or PRD); a later revision replaces it
//
// Folder matching ignores the "NN_" prefix, so un-numbered folders (Pending, Rejected …)
// from before the numbering still work.
//
// LEGACY: the old per-stage layout — Drawing Submissions/{ProjectNo}/{Stage}/Pending/ with
// {Item}_{DrawingNo}_{Rev}_{Initials}.pdf filenames — is still understood, so drawings that
// were already in flight when the restructure landed keep working. Once nothing is left in
// the old stage Pending folders, the legacy branches below can be deleted.
const FOLDER = {
  PENDING:         "01_Pending",
  REJECTED:        "02_Rejected",
  READY_FOR_ISSUE: "03_Ready For Issue",
  ISSUED:          "04_Issued",
  CLIENT_COMMENTS: "05_Client Comments",
  SIGNED_OFF:      "06_Signed Off",     // A4.5 (C01) & PRD Approved
  CLIENT_UPLOAD:   "07_Client Upload",  // Issue: a copy named {DrawingNo}.pdf for the client's system
  GRADE_RETURNS:   "Grade Returns",     // LEGACY stage-folder layout only: {ProjectNo}/{Stage}/Grade Returns
  REVIEWED:        "Reviewed",          // …/Client Comments/Reviewed/R_{name} once the DM has graded
  INBOX:           "00_Inbox",          // …/05_Client Comments/00_Inbox: comment PDFs saved under any name, sorted on a schedule
  INBOX_SPLIT:     "Split",             // …/00_Inbox/Split: merged comment PDFs, kept after being split one per drawing
  INBOX_CHECK:     "Check",             // …/00_Inbox/Check: files the sorter couldn't place, each with a .txt saying why
};
const REVIEWED_PREFIX = "R_";

// Bounce appends _R1/_R2 to the rejected PDF. The DT keeps the rest of the name, so strip only
// that suffix when matching a name back to its submission (e.g. a DWG uploaded after approval).
const BOUNCE_SUFFIX_RE = /_R\d+$/i;
function stripBounceSuffix(baseName) {
  return (baseName || "").replace(BOUNCE_SUFFIX_RE, "");
}

// "01_Pending", "Pending", "pending" all match FOLDER.PENDING.
function folderBase(seg) {
  return (seg || "").trim().replace(/^\d+_/, "").toLowerCase();
}
function isFolder(seg, name) {
  return folderBase(seg) === folderBase(name);
}

function toFullDropboxPath(rawPath) {
  if (!rawPath) return null;
  // Case-insensitive check — path_lower from Make will be lowercase
  if (rawPath.toLowerCase().startsWith(DROPBOX_ROOT.toLowerCase())) return rawPath;
  return `${DROPBOX_ROOT}/${rawPath.replace(/^\//, "")}`;
}

// Inverse of toFullDropboxPath — the form stored in Notion's "Dropbox Path" property.
function toShortDropboxPath(fullPath) {
  if (!fullPath) return null;
  return fullPath.toLowerCase().startsWith(DROPBOX_ROOT.toLowerCase())
    ? fullPath.slice(DROPBOX_ROOT.length).replace(/^\//, "")
    : fullPath;
}

// DTs type the A4.5 stage various ways ("A45", "A4-5") because dots read oddly in filenames.
// Everything downstream uses the canonical "A4.5".
const STAGE_ALIASES = { "A45": "A4.5", "A4-5": "A4.5" };
function normalizeStage(seg) {
  const raw = (seg || "").trim().toUpperCase();
  return STAGE_ALIASES[raw] || raw;
}
function isStage(seg) {
  return VALID_STAGES.includes(normalizeStage(seg));
}

// Finds the Drawing Submissions/{ProjectNo} anchor in any Dropbox path.
//   projectRoot — full path to the {ProjectNo} folder (move destinations hang off this)
//   stageSeg    — set only for LEGACY paths, where a stage folder sits directly under the project
function locateProject(rawPath) {
  const full = toFullDropboxPath(rawPath);
  if (!full) return null;
  const segs  = full.replace(/\\/g, "/").split("/").filter(Boolean);
  const dsIdx = segs.findIndex((s) => s.toLowerCase() === "drawing submissions");
  if (dsIdx < 0 || dsIdx + 1 >= segs.length) return null;
  const next = segs[dsIdx + 2];
  return {
    fullPath:    "/" + segs.join("/"),
    segs,
    projectNo:   segs[dsIdx + 1],
    projectRoot: "/" + segs.slice(0, dsIdx + 2).join("/"),
    stageSeg:    isStage(next) ? next : null,
  };
}

// Where C01 (A4.5) Rejected returns for this submission live.
// New layout → {ProjectNo}/05_Client Comments itself — architect or principal contractor, it's all
// "the client". No subfolder: the filename tells a C01 return apart from a client comment PDF.
// Legacy stage-folder paths keep {ProjectNo}/{Stage}/Grade Returns.
function gradeReturnsFolder(rawPath) {
  const loc = locateProject(rawPath);
  if (!loc) return null;
  return loc.stageSeg
    ? `${loc.projectRoot}/${loc.stageSeg}/${FOLDER.GRADE_RETURNS}`
    : `${loc.projectRoot}/${FOLDER.CLIENT_COMMENTS}`;
}

// {Item}_{Stage}_{Rev}_{DrawingNo}_{Grade}_{YYMMDD}.pdf — a C01 return written by Log Status.
// Scan Comments skips these: they sit in 05_Client Comments but aren't client comment PDFs.
const GRADE_RETURN_NAME_RE = /_(Rejected|Approved)_\d{6}\.pdf$/i;
function isGradeReturnName(name) {
  return GRADE_RETURN_NAME_RE.test(name || "");
}

// Client comment PDF → {its Client Comments folder}/Reviewed/R_{name}, fired when the DM logs
// the grade in the Hub (after reviewing the PDF in Drawboard). Works for both the new
// {ProjectNo}/Client Comments/ and legacy {ProjectNo}/{Stage}/Client Comments/ locations.
// Returns null for anything already reviewed (in Reviewed/ or R_-prefixed).
function computeReviewedMove(rawPath) {
  const full = toFullDropboxPath(rawPath);
  if (!full) return null;
  const segs     = full.split("/").filter(Boolean);
  const filename = segs[segs.length - 1];
  const parent   = segs[segs.length - 2] || "";
  if (isFolder(parent, FOLDER.REVIEWED)) return null;
  if (filename.toUpperCase().startsWith(REVIEWED_PREFIX)) return null;
  const toFolderParent = "/" + segs.slice(0, -1).join("/");
  const toFolder       = `${toFolderParent}/${FOLDER.REVIEWED}`;
  const newFilename    = `${REVIEWED_PREFIX}${filename}`;
  return { from: "/" + segs.join("/"), to: `${toFolder}/${newFilename}`, toFolder, toFolderParent,
           toFolderName: FOLDER.REVIEWED, newFilename };
}

// A4.5 (C01) & PRD Rejected: the issued copy moves out of 04_Issued/ into 05_Client Comments/, renamed in
// the submission order with the grade and date appended:
//   {Item}_{Stage}_{Rev}_{DrawingNo}_{Grade}_{YYMMDD}.pdf
function computeGradeReturnMove(rawPath, { itemNo, stage, revision, drawingNo, grade, date }) {
  const full     = toFullDropboxPath(rawPath);
  const toFolder = gradeReturnsFolder(rawPath);
  if (!full || !toFolder || !itemNo || !drawingNo) return null;
  const parent = full.split("/").filter(Boolean).slice(-2, -1)[0] || "";
  // Already returned (re-grade) — nothing to move.
  if (isFolder(parent, FOLDER.CLIENT_COMMENTS) || isFolder(parent, FOLDER.GRADE_RETURNS)) return null;
  const dateTag     = (date || now()).replace(/-/g, "").slice(2);   // YYYY-MM-DD → YYMMDD
  const newFilename = `${itemNo}_${stage}_${revision}_${drawingNo}_${grade}_${dateTag}.pdf`;
  const toFolderParts  = toFolder.split("/");
  const toFolderParent = toFolderParts.slice(0, -1).join("/");
  return { from: full, to: `${toFolder}/${newFilename}`, toFolder, toFolderParent,
           toFolderName: toFolderParts[toFolderParts.length - 1], newFilename };
}

// A4.5 (C01) & PRD Approved: the issued PDF moves to {ProjectNo}/06_Signed Off/, filename unchanged.
// Only a project-level copy moves (04_Issued, or 03_Ready For Issue / "Approved" if it was never
// issued through the cockpit). Legacy {Stage}/… copies and anything already signed off stay put.
function computeSignedOffMove(rawPath) {
  const loc = locateProject(rawPath);
  if (!loc) return null;
  const { segs, fullPath, projectRoot } = loc;
  const parent = segs[segs.length - 2];
  const fromOk = isFolder(parent, FOLDER.ISSUED) || isFolder(parent, FOLDER.READY_FOR_ISSUE) || isFolder(parent, "Approved");
  if (!fromOk) return null;
  if (segs.length - 2 !== segs.findIndex((s) => s.toLowerCase() === "drawing submissions") + 2) return null;
  const filename = segs[segs.length - 1];
  const toFolder = `${projectRoot}/${FOLDER.SIGNED_OFF}`;
  return { from: fullPath, to: `${toFolder}/${filename}`, toFolder, toFolderParent: projectRoot,
           toFolderName: FOLDER.SIGNED_OFF, newFilename: filename };
}

// Notion rich_text segments are capped at 2000 chars — split long newline lists across segments.
// Whether a drawing's `<stage> Comments` text holds a comment for this revision. Comment
// files carry the rev as its own token — `260604_F&P_200_S4_P01_...` or the older
// `F&P_260721_..._P02.pdf` — so the test is the rev bounded by `_`, `.`, space or an end.
// No revision on the submission means no way to tell, so any comment counts, as before.
function hasCommentsForRev(byDrawing, drawingIds, revision) {
  if (!byDrawing || !drawingIds?.length) return false;
  const rev = String(revision || "").trim();
  const re = rev ? new RegExp(`(^|[_.\\s])${rev.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([_.\\s,]|$)`, "i") : null;
  return drawingIds.some((did) => {
    const text = byDrawing.get(did);
    return !!text && (!re || re.test(text));
  });
}
function richTextChunks(str, max = 1900) {
  const out = [];
  for (let i = 0; i < (str || "").length; i += max) out.push({ type: "text", text: { content: str.slice(i, i + max) } });
  return out;
}
// The DM's typed note is free text going into an HTML email, so it is escaped at the point
// of render. Everything else in those emails is drawn from controlled vocabularies.
function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Append one entry to a `<stage> Comments` rich_text, preserving what is already there and
// the hyperlinks on it. `link` makes the entry clickable (cr-ingest's file names); a typed
// note has none. Returns null when the entry is already recorded, so callers can skip the
// write rather than accumulate duplicates.
function appendCommentEntry(drawingPage, prop, text, link = null) {
  const existingRT = drawingPage.properties?.[prop]?.rich_text ?? [];
  const existing   = existingRT.map((r) => r.text?.content ?? "").join("");
  if (existing.toLowerCase().includes(text.toLowerCase())) return null;
  const separator = existingRT.length ? [{ type: "text", text: { content: ", " } }] : [];
  return { rich_text: [...existingRT, ...separator,
    { type: "text", text: { content: text, link: link ? { url: link } : null } }] };
}

// "261006 (B): client happy, plinth setting-out to be confirmed" — the date and grade make it
// obvious which grading round a note belongs to once there is more than one in the field.
function stampedComment(text, grade, date) {
  const dateTag = (date || now()).replace(/-/g, "").slice(2, 8);   // YYYY-MM-DD… → YYMMDD
  return `${dateTag} (${grade}): ${String(text).trim().replace(/\s+/g, " ")}`;
}

function readPathList(page, prop) {
  return (getProp(page, prop, "rich_text") || "").split("\n").map((p) => p.trim()).filter(Boolean);
}

// Issue: the approved PDF moves from 03_Ready For Issue/ to 04_Issued/, filename unchanged.
// Only files sitting in the Ready For Issue folder (or the short-lived un-numbered "Approved"
// folder) move — legacy {Stage}/Suffix NNN/ copies are left where they are.
function computeIssueMove(rawPath) {
  const loc = locateProject(rawPath);
  if (!loc) return null;
  const { segs, fullPath, projectRoot } = loc;
  const parent = segs[segs.length - 2];
  if (!isFolder(parent, FOLDER.READY_FOR_ISSUE) && !isFolder(parent, "Approved")) return null;
  if (segs.length - 2 !== segs.findIndex((s) => s.toLowerCase() === "drawing submissions") + 2) return null;
  const filename = segs[segs.length - 1];
  const toFolder = `${projectRoot}/${FOLDER.ISSUED}`;
  return { from: fullPath, to: `${toFolder}/${filename}`, toFolder, toFolderParent: projectRoot,
           toFolderName: FOLDER.ISSUED, newFilename: filename };
}

// Client upload copy (Dec 2026): Issue also copies the PDF to {ProjectNo}/07_Client Upload/{DrawingNo}.pdf,
// the name the client's system wants. 04_Issued stays the master record; the copy only saves renaming by
// hand, and it used to be kept in the item's Issued Drawings folder, which now holds merged sets only.
// Copied from Ready For Issue before the file is moved, so there is no race with the move.
function computeClientCopy(issueMove, drawingNo) {
  if (!issueMove || !drawingNo) return null;
  const toFolder = `${issueMove.toFolderParent}/${FOLDER.CLIENT_UPLOAD}`;
  return { from: issueMove.from, to: `${toFolder}/${String(drawingNo).trim().replace(/[\\/:*?"<>|]+/g, "-")}.pdf` };
}
// Supplier issues (No Client Approval) and PRD (the factory) never go on the client's system
const wantsClientCopy = (stage, noClientApproval) => !noClientApproval && !/^PRD/i.test(String(stage || ""));

// Dropbox move instruction for approve / bounce. Only a file still sitting directly in a
// Pending folder can be moved — anything else returns null (as before).
//   approve → {ProjectNo}/03_Ready For Issue/{filename}  (filename unchanged)
//   bounce  → {ProjectNo}/Rejected/{name}_R{qaRound}.pdf
// Legacy stage-folder files go to the same project-level folders, so there's one place to look.
// Field names match what the Make Actions Hub routes already map (toFolderParent/toFolderName
// for Create Folder, from/toFolder/newFilename for Move).
function computeDropboxMove(rawPath, action, qaRound) {
  const loc = locateProject(rawPath);
  if (!loc) return null;
  const { segs, fullPath, projectRoot } = loc;
  if (!isFolder(segs[segs.length - 2], FOLDER.PENDING)) return null;

  const filename  = segs[segs.length - 1];
  // Lenient parse — the file is already ingested; we only want item/drawing/stage for the payload.
  const dotIdx    = filename.lastIndexOf(".");
  const parsed    = parseSubmissionName(dotIdx > 0 ? filename.slice(0, dotIdx) : filename, { requireInitials: false });
  const itemNo    = parsed.ok ? parsed.itemNo    : (filename.split("_")[0] ?? "");
  const drawingNo = parsed.ok ? parsed.drawingNo : null;
  const stage     = (parsed.ok && parsed.stage) || (loc.stageSeg ? loc.stageSeg.toUpperCase() : null);
  const toFolderParent = projectRoot;

  if (action === "approve") {
    const toFolderName = FOLDER.READY_FOR_ISSUE;
    const toFolder     = `${toFolderParent}/${toFolderName}`;
    const newFilename  = filename;
    return { from: fullPath, to: `${toFolder}/${newFilename}`, toFolder, toFolderParent, toFolderName,
             newFilename, itemNo, drawingNo, stage };
  }
  if (action === "bounce") {
    const round        = qaRound ?? 1;
    const toFolderName = FOLDER.REJECTED;
    const toFolder     = `${toFolderParent}/${toFolderName}`;
    const dot          = filename.lastIndexOf(".");
    const newFilename  = dot > 0
      ? `${filename.slice(0, dot)}_R${round}${filename.slice(dot)}`
      : `${filename}_R${round}`;
    return { from: fullPath, to: `${toFolder}/${newFilename}`, toFolder, toFolderParent, toFolderName,
             rFolder: toFolder, newFilename, itemNo, drawingNo, stage, qaRound: round };
  }
  return null;
}

// --- Drawing type inference ---

// Infers the Dwg No. Assigned value from the drawing number pattern.
// -SK- checked before -S- to avoid partial matches.
function inferDwgType(drawingNo) {
  if (!drawingNo) return null;
  const n = drawingNo.toUpperCase();
  if (n.includes("-SK-")) return "Sketch";
  if (n.includes("-D-"))  return "Drawing";
  if (n.includes("-M-"))  return "Model";
  if (n.includes("-L-"))  return "Schedule";
  return null;
}

// --- Path / filename parsers ---

// Accepts a file sitting DIRECTLY inside a Pending folder under Drawing Submissions:
//   new:    Drawing Submissions/{ProjectNo}/Pending/{file}
//   legacy: Drawing Submissions/{ProjectNo}/{Stage}/Pending/{file}
// Returns { projectNo, folderStage (legacy only, else null), filename, layout } or null.
function parsePath(filePath) {
  const parts      = (filePath || "").replace(/\\/g, "/").split("/").filter(Boolean);
  const pendingIdx = parts.findIndex((p) => isFolder(p, FOLDER.PENDING));
  if (pendingIdx < 2 || pendingIdx !== parts.length - 2) return null;   // file must sit directly in Pending/
  const filename = parts[pendingIdx + 1];
  const above    = parts[pendingIdx - 1];

  if (isStage(above)) {
    if (pendingIdx < 3 || parts[pendingIdx - 3].toLowerCase() !== "drawing submissions") return null;
    return { projectNo: parts[pendingIdx - 2].toUpperCase(), folderStage: above.toUpperCase(), filename, layout: "legacy" };
  }
  if (parts[pendingIdx - 2].toLowerCase() !== "drawing submissions") return null;
  return { projectNo: above.toUpperCase(), folderStage: null, filename, layout: "project" };
}

// Items can have derivatives in Notion — "Suffix 200" and "Suffix 200_1" are different items.
// Filenames carry the derivative the same way: 200_1_S4_P01_{DrawingNo}_{Initials}.pdf
const ITEM_RE     = /^\d{1,4}(?:_\d{1,2})?$/;   // 003, 112, 200_1
function padItemNo(itemNo) {
  const [base, sub] = String(itemNo ?? "").trim().split("_");
  const padded = (base || "").padStart(3, "0");
  return sub ? `${padded}_${sub}` : padded;
}
// "Suffix 200_1 - LIN-804 …" → "200_1"; "Suffix 22 - …" → "022". Anything else → null.
// getProp(…, "title") concatenates Notion's rich-text runs and re-encodes bold/italic as
// markdown, so a task titled with "Suffix 112 - " in bold reads back as
// "**Suffix 112 - **B2 Glazed Screen Bulkhead". The item-number regex below is anchored at
// the start of the string, so those markers made it miss and findTask() returned "Task not
// found" for a task that plainly exists. Strip emphasis markers first.
// Asterisks never appear in an item number. Underscores do — but only between digits
// ("200_1"), so only underscores that aren't digit-flanked are emphasis and get dropped.
function stripMarkdownEmphasis(text) {
  return String(text ?? "").replace(/\*/g, "").replace(/(?<!\d)_|_(?!\d)/g, "");
}

function itemNoFromTaskName(taskName) {
  const m = /^\s*suffix\s*(\d{1,4}(?:_\d{1,2})?)(?![\d_])/i.exec(stripMarkdownEmphasis(taskName));
  return m ? padItemNo(m[1]) : null;
}
const REV_RE      = /^[A-Z]{1,2}\d{1,3}[A-Z]?$/; // P01, C01, P01A
// Is revision `a` later than `b`? Only within the same series (P vs P, C vs C); otherwise
// unknown → false. P04 > P03, P03A > P03.
function revLater(a, b) {
  const m = x => /^([A-Z]{1,2})(\d{1,3})([A-Z]?)$/.exec(String(x || "").toUpperCase());
  const ra = m(a), rb = m(b);
  if (!ra || !rb || ra[1] !== rb[1]) return false;
  return Number(ra[2]) !== Number(rb[2]) ? Number(ra[2]) > Number(rb[2]) : ra[3] > rb[3];
}
const INITIALS_RE = /^[A-Z]{2,4}$/;              // GF, AI
const DRAWING_NO_RE = /^[A-Z0-9][A-Z0-9.\-]*$/i;  // EIT-TMJ-AA-B2-D-I-45120

// Client comment PDF names (dropped into {ProjectNo}/05_Client Comments by the DM):
//   current: {YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo}   e.g. 260604_F&P_200_S4_P01_EIT-TMJ-AA-B3-D-I-24217
//            Rev may be left out, or put after the drawing number — the Issued submission fills it in.
//   older:   {Commenter}_{YYMMDD}_{DrawingNo}_{Rev}                  e.g. MC_260910_EIT-TMJ-AA-B2-D-I-45120_P02
// Returns { ok: true, format, date, commenter, itemNo, stage, revision, drawingNo } or { ok: false, error }.
const CLIENT_COMMENT_NAME_HINT = "{YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo}.pdf";
function parseClientCommentName(baseName) {
  const parts = (baseName || "").trim().split("_").filter((x) => x !== "");
  const isDate = (x) => /^\d{6}$/.test(x || "");
  const isRev  = (x) => REV_RE.test((x || "").toUpperCase());
  const bad = (error) => ({ ok: false, error });

  if (isDate(parts[0])) {
    if (parts.length < 5) return bad(`Too few sections — expected ${CLIENT_COMMENT_NAME_HINT}`);
    // Derivative item ("200_1") — glue it back together, as in submission filenames.
    if (parts.length >= 6 && !isStage(parts[3]) && /^\d{1,4}$/.test(parts[2]) && /^\d{1,2}$/.test(parts[3]) && isStage(parts[4])) {
      parts.splice(2, 2, `${parts[2]}_${parts[3]}`);
    }
    const [date, commenter, itemNo, stageRaw, ...rest] = parts;
    const stage = normalizeStage(stageRaw);
    if (!ITEM_RE.test(itemNo)) return bad(`"${itemNo}" isn't an item number — expected ${CLIENT_COMMENT_NAME_HINT}`);
    if (!VALID_STAGES.includes(stage)) return bad(`"${stageRaw}" isn't a stage (${VALID_STAGES.join(" / ")}) — expected ${CLIENT_COMMENT_NAME_HINT}`);
    let revision = null, dwgParts = rest;
    if (rest.length >= 2 && isRev(rest[0]))                    { revision = rest[0].toUpperCase();               dwgParts = rest.slice(1); }
    else if (rest.length >= 2 && isRev(rest[rest.length - 1])) { revision = rest[rest.length - 1].toUpperCase(); dwgParts = rest.slice(0, -1); }
    if (dwgParts.length !== 1 || !DRAWING_NO_RE.test(dwgParts[0])) {
      return bad(`Couldn't read the drawing number from "${dwgParts.join("_")}" — expected ${CLIENT_COMMENT_NAME_HINT}`);
    }
    return { ok: true, format: "current", date, commenter, itemNo, stage, revision, drawingNo: dwgParts[0] };
  }

  if (parts.length >= 4 && isDate(parts[1])) {
    return { ok: true, format: "older", date: parts[1], commenter: parts[0], itemNo: null, stage: null,
             revision: parts[parts.length - 1].toUpperCase(), drawingNo: parts.slice(2, -1).join("_") };
  }
  return bad(`Client comment filename should be ${CLIENT_COMMENT_NAME_HINT}`);
}

// Stages whose client comments are tracked on the MDS (`<stage> Comments` / `<stage> Client Reviewers`).
// `<stage> Comments` holds whichever form the client's response took — a hyperlinked mark-up
// PDF written by cr-ingest, or a note the DM typed into the grading modal. In practice it is
// one or the other, not both: a client who marks up a drawing rarely also writes prose.
// PRD is deliberately absent: the factory grades Approved/Rejected in the Hub rather than
// returning marked-up PDFs, so there are no `PRD Comments` / `PRD Client Reviewers`
// properties. A PRD comment PDF dropped into 05_Client Comments is rejected by cr-ingest
// with a clear message. Add "PRD" here (and both MDS properties) if that changes.
// PRD grade returns written by log-status are unaffected — isGradeReturnName() skips them.
const COMMENT_STAGES = ["S3", "S4", "S5", "A4.5"];

// Parses a submission name WITHOUT caring about the extension (so it also works for DWGs).
//   new:    {Item}_{Stage}_{Rev}_{DrawingNo}_{DTInitials}   e.g. 003_S4_P01_EIT-TMJ-AA-B2-D-I-45120_GF
//           (initials are required for PDF submissions — they set the DT on the Notion row;
//            pass { requireInitials: false } for DWGs, which may omit them)
//   legacy: {Item}_{DrawingNo}_{Rev}_{DTInitials}           e.g. 003_A-101_P01_GF   (no stage — comes from folder)
// Returns { ok: true, format, itemNo, stage, revision, drawingNo, dtInitials }
//      or { ok: false, error } with a message written for the DT, shown in the cockpit feed.
function parseSubmissionName(baseName, { requireInitials = true } = {}) {
  const fail  = (error) => ({ ok: false, error });
  // Dropbox / Drawboard duplicate copies: "… (1)", "… (Greig's conflicted copy 2026-09-10)".
  if (/\((?:\d+|[^)]*conflicted copy[^)]*|[^)]*copy)\)\s*$/i.test(baseName || "")) {
    return fail("Looks like a duplicate copy (\"(1)\" / \"conflicted copy\") — check which version is current, then delete or rename it");
  }
  const parts = (baseName || "").trim().split("_").map((s) => s.trim());
  if (parts.length < 2 || parts.some((p) => !p)) {
    return fail("Filename should be {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials} — check for missing sections or double/trailing underscores");
  }
  // Derivative item ("200_1"): the underscore inside it looks like a separator, so glue the
  // first two sections back together when the stage turns up one section later than expected.
  if (parts.length >= 5 && !isStage(parts[1]) && /^\d{1,4}$/.test(parts[0]) && /^\d{1,2}$/.test(parts[1]) && isStage(parts[2])) {
    parts.splice(0, 2, `${parts[0]}_${parts[1]}`);
  }

  // New convention — the stage is the 2nd section.
  if (isStage(parts[1])) {
    if (parts.length < 4) return fail(`Only ${parts.length} sections — expected {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}`);
    if (parts.length === 4 && requireInitials) return fail("DT initials missing — add them at the end: {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}.pdf (e.g. …_GF.pdf)");
    if (parts.length > 5) return fail("Too many underscores — use hyphens inside the drawing number; the 5th section is your initials");
    const [itemNo, stageRaw, revRaw, drawingRaw, initialsRaw] = parts;
    if (!ITEM_RE.test(itemNo)) return fail(`Item "${itemNo}" should be the item number in digits, e.g. 003 (or 200_1 for a derivative item)`);
    const revision = revRaw.toUpperCase();
    if (!REV_RE.test(revision)) return fail(`Rev "${revRaw}" not recognised — expected e.g. P01 or C01`);
    if (!DRAWING_NO_RE.test(drawingRaw)) return fail(`Drawing number "${drawingRaw}" has spaces or odd characters — letters, digits, hyphens and dots only`);
    let dtInitials = null;
    if (initialsRaw !== undefined) {
      dtInitials = initialsRaw.toUpperCase();
      if (!INITIALS_RE.test(dtInitials)) return fail(`5th section "${initialsRaw}" should be your initials (2–4 letters, e.g. GF)`);
    }
    return { ok: true, format: "v2", itemNo, stage: normalizeStage(stageRaw), revision, drawingNo: drawingRaw.toUpperCase(), dtInitials };
  }

  // Legacy convention — only valid in the old per-stage Pending folders (ingest enforces that).
  if (parts.length >= 4) {
    const [itemNo, drawingNoRaw, revisionRaw, ...dtParts] = parts;
    const revision = revisionRaw.toUpperCase();
    // Drawing numbers always contain hyphens — this stops a mistyped stage (e.g. "S6") being
    // read as an old-style drawing number.
    if (ITEM_RE.test(itemNo) && drawingNoRaw.includes("-") && REV_RE.test(revision)) {
      return { ok: true, format: "legacy", itemNo, stage: null, revision,
               drawingNo: drawingNoRaw.toUpperCase(), dtInitials: dtParts.join("_").toUpperCase() || null };
    }
  }
  return fail(`2nd section "${parts[1]}" isn't a stage — expected {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials} with stage ${VALID_STAGES.join("/")}`);
}

function parseFilename(filename) {
  const name = (filename || "").trim();
  const dot  = name.lastIndexOf(".");
  const ext  = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (ext !== "pdf") return { ok: false, error: "Not a PDF" };
  return parseSubmissionName(name.slice(0, dot));
}

// Titles are {ProjectNo}-{Item}_{DrawingNo}_{Stage}_R{n}. The item can itself contain an
// underscore ("200_1"), so work back from the stage marker instead of forward from the first
// underscore; fall back to the old forward read when the stage isn't in the title.
// Excel caps a worksheet name at 31 characters and rejects : \ / ? * [ ] outright. A blank
// name or a duplicate does not raise a friendly error — it produces a workbook Excel refuses
// to open. Sheet names in the combined export come from item titles the DM typed, so all
// three cases turn up. Dedupe appends " (2)" *inside* the 31-character budget rather than
// past it, which would reintroduce the length problem it is solving.
function safeSheetName(raw, used) {
  let name = String(raw ?? "").replace(/[:\\/?*\[\]]/g, " ").replace(/\s+/g, " ").trim();
  if (!name) name = "Item";
  if (name.length > 31) name = name.slice(0, 31).trim();
  if (!used) return name;
  if (!used.has(name)) { used.add(name); return name; }
  for (let n = 2; n < 1000; n++) {
    const suffix = ` (${n})`;
    const candidate = name.slice(0, 31 - suffix.length).trim() + suffix;
    if (!used.has(candidate)) { used.add(candidate); return candidate; }
  }
  const fallback = String(Date.now()).slice(-10);
  used.add(fallback);
  return fallback;
}

function parseSubmissionTitle(title, stage) {
  if (!title) return { taskCode: null, drawingNo: null };
  const firstUnder = title.indexOf("_");
  if (firstUnder < 0) return { taskCode: title, drawingNo: null };
  const stageIdx = stage ? title.lastIndexOf(`_${stage}_`) : -1;
  if (stageIdx > 0) {
    const head      = title.slice(0, stageIdx);        // {ProjectNo}-{Item}_{DrawingNo}
    const lastUnder = head.lastIndexOf("_");
    if (lastUnder > 0) return { taskCode: head.slice(0, lastUnder), drawingNo: head.slice(lastUnder + 1) };
  }
  const taskCode = title.slice(0, firstUnder);
  const rest     = title.slice(firstUnder + 1);
  const restIdx  = stage ? rest.lastIndexOf(`_${stage}_`) : -1;
  return { taskCode, drawingNo: restIdx >= 0 ? rest.slice(0, restIdx) : rest.split("_")[0] };
}

// --- Notion utilities ---

// Notion's API returns 429 ("You have been rate limited...") once its ~3 req/s limit is
// exceeded — easy to trip when several status groups' worth of DT/drawing lookups land at
// once, and near-guaranteed if more than one cockpit tab (e.g. a Netlify tab left open plus
// a local dev tab) is polling against the same integration token at the same time. None of
// the Notion calls in this file retried on that before, so a single 429 surfaced straight to
// the client as an uncaught 500. This retries up to 3 times with backoff, honoring Notion's
// Retry-After header when present, before giving up for real.
async function withNotionRetry(fn, retries = 3) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const isRateLimited = err?.status === 429 || err?.code === "rate_limited";
      if (!isRateLimited || attempt >= retries) throw err;
      const retryAfterSec = Number(err?.headers?.["retry-after"]) || (attempt + 1) * 1.5;
      await new Promise((r) => setTimeout(r, retryAfterSec * 1000));
    }
  }
}

async function queryAll(notion, database_id, filter, sorts) {
  const results = [];
  let cursor;
  do {
    const res = await withNotionRetry(() => notion.databases.query({
      database_id, filter, sorts,
      ...(cursor ? { start_cursor: cursor } : {}),
      page_size: 100,
    }));
    results.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return results;
}

// Notion's API is limited to ~3 requests/second. A bare Promise.all over a large
// list (e.g. every Issued submission needing its own drawing lookup) fires everything
// at once and trips that limit — Notion returns 429s that this codebase doesn't retry,
// so they surface as unhandled rejections → 500s. This runs `fn` over `items` with only
// `limit` in flight at a time, so any one status-group request stays under the rate limit
// even when the group has 50+ rows.
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Notion's REST API represents bold, italic, etc. as an `annotations` flag on each
// rich_text segment — never as literal characters. Wrap bold segments in "**...**" here
// so the frontend's lightweight markdown renderer (which just looks for "**text**") can
// show real Notion bold formatting without needing a separate structured text format.
// Real line breaks need no special handling — Notion preserves them as literal "\n"
// inside a segment's plain_text, and that comes straight through the join below.
function richTextToMarkdown(t) {
  const text = t.plain_text ?? "";
  return t.annotations?.bold ? `**${text}**` : text;
}

function getProp(page, name, type) {
  const prop = page.properties?.[name];
  if (!prop) return null;
  switch (type) {
    // Notion splits title/rich_text into multiple array segments whenever formatting
    // changes (bold, links, etc.) — reading only [0] silently truncates at the first
    // formatting run. Concatenate every segment instead (via richTextToMarkdown, which
    // also re-encodes bold annotations as "**...**" for the frontend to parse).
    case "title":     return prop.title?.map(richTextToMarkdown).join("") || null;
    case "rich_text": return prop.rich_text?.map(richTextToMarkdown).join("") || null;
    case "select":    return prop.select?.name ?? null;
    case "status":    return prop.status?.name ?? null;
    case "number":    return prop.number ?? null;
    case "date":      return prop.date?.start ?? null;
    case "checkbox":  return prop.checkbox ?? false;
    case "email":     return prop.email ?? null;
    case "url":       return prop.url ?? null;
    case "relation":  return prop.relation?.map((r) => r.id) ?? [];
    case "rollup":    return prop.rollup ?? null;
    // Internal Notion-hosted files ("file") carry a presigned S3 URL that expires after
    // ~1hr — fine for opening right after a fresh API fetch (which is all this app does),
    // but the URL must not be cached or reused past that window. External files (pasted
    // links) don't expire.
    case "files":
      return prop.files?.map((f) => ({
        name: f.name ?? null,
        url:  f.type === "external" ? (f.external?.url ?? null) : (f.file?.url ?? null),
      })).filter((f) => f.url) ?? [];
    case "formula": {
      const f = prop.formula;
      if (!f) return null;
      if (f.type === "string")  return f.string  ?? null;
      if (f.type === "number")  return f.number  ?? null;
      if (f.type === "boolean") return f.boolean ?? null;
      if (f.type === "date")    return f.date?.start ?? null;
      return null;
    }
    default: return null;
  }
}

function now() {
  return new Date().toISOString().slice(0, 10);
}

// --- Notion lookups ---

// ── Project ownership ────────────────────────────────────────────────────────────────────
// The Dropbox path is the ONLY thing that says which project a submission belongs to: the
// filename is {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials} and carries no project code. So a
// PDF dropped in the wrong project's 01_Pending still resolves to the right Task — suffix
// numbers are effectively unique, so findTask returns its single candidate without ever
// consulting the project — and the submission is then recorded under the WRONG project in
// its title and Dropbox Path. That happened twice in eight days, silently both times:
// 97564 S5_R5 filed under 24-354, and 27221/27229 S5_R3 filed under 24-367.
//
// Project Name reads "24-367 - EIT Observation Hall", so the code is the part before " - ".
// Codes are compared EXACTLY, never by substring: "24-354" is a prefix of "24-354_1" (the
// PCSA project), and an `includes` test would call that a match.
function projectCodeFromName(name) {
  const text = String(name ?? "").trim();
  if (!text) return null;
  const dash = text.indexOf(" - ");
  return (dash > 0 ? text.slice(0, dash) : text).trim() || null;
}

// Compared EXACTLY. The PCSA projects ("24-354_1 - EIT Auditorium (PCSA)") are superseded by
// their main project, but their Items still sit in the Tasks DB under "Suffix NNN (PCSA)"
// names, so they remain findTask candidates. Suffix 003 alone resolves to four projects:
// 24-354, 24-354_1 (PCSA), 24-334 and 24-367. Treating "24-354_1" as a match for a file in
// 24-354/ would let a live submission bind to the superseded PCSA item depending on the order
// Notion happened to return candidates. An exact comparison keeps PCSA items out entirely,
// which is what "superseded" should mean.
const sameProjectCode = (a, b) => {
  const left  = String(a ?? "").trim().toLowerCase();
  const right = String(b ?? "").trim().toLowerCase();
  return Boolean(left) && left === right;
};

// The project codes a Task actually belongs to. Returns [] when the relation is empty or a
// lookup fails — callers must read that as "unknown" and NOT block, because a false
// rejection stops a legitimate submission at the door, which is worse than the mis-filing
// this guards against.
async function taskProjectCodes(notion, taskPage) {
  const ids = getProp(taskPage, "Projects", "relation");
  if (!ids?.length) return [];
  const codes = await Promise.all(ids.map(async (pid) => {
    try {
      const page = await withNotionRetry(() => notion.pages.retrieve({ page_id: pid }));
      return projectCodeFromName(getProp(page, "Project Name", "title"));
    } catch { return null; }
  }));
  return codes.filter(Boolean);
}

async function findTask(notion, projectNo, itemNo) {
  // "Item No." is a formula property — cannot be used as a query filter.
  // Search for "Suffix NNN" to avoid false matches (e.g. "CLG-111" would match a search for "111").
  const paddedItemNo = padItemNo(itemNo);
  const res = await notion.databases.query({
    database_id: TASKS_DB,
    filter: { property: "Item Name", title: { contains: `Suffix ${paddedItemNo}` } },
    page_size: 50,
  });
  if (!res.results.length) return null;

  // "Suffix 200" must not match "Suffix 200_1" — they're separate items, and the Item No.
  // formula reads the same for both. Read the number off the title instead, and only fall
  // back to the formula when the title doesn't follow the convention at all.
  const byName = res.results.filter(
    (page) => itemNoFromTaskName(getProp(page, "Item Name", "title")) === paddedItemNo
  );
  // "Item No." is a formula: it can come back as a number (112) rather than a string,
  // so normalise both sides before comparing — a strict === against "112" never matched.
  const byFormula = res.results.filter(
    (page) => padItemNo(getProp(page, "Item No.", "formula")) === paddedItemNo
  );
  const candidates = byName.length ? byName : byFormula.length ? byFormula : [];
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];

  // Several items share this suffix across projects — the folder's project decides which one.
  // "Projects" is a RELATION on Tasks, not a rollup: this asked for a rollup, always got
  // undefined, and so fell through to candidates[0] every time, picking an arbitrary
  // project's item. Resolve the relation properly instead.
  for (const page of candidates) {
    const codes = await taskProjectCodes(notion, page);
    if (codes.some((c) => sameProjectCode(c, projectNo))) return page;
  }
  // Nothing matched the folder's project. Guessing is how a submission ends up filed against
  // another project's item, so report no match and let the caller reject the file.
  return null;
}

// Email subjects only ever give us an item number, never a project — unlike findTask()
// above (used by Drawing Flow, which always knows the project from the Dropbox folder
// path already), so there's no way to disambiguate if the same item number happens to
// exist in more than one project. Guessing wrong would mis-link an email to someone
// else's item, which is worse than leaving it unlinked for manual review — so, unlike
// findTask(), this returns null whenever the match isn't unique instead of falling back
// to a best guess.
async function findTaskByItemNo(notion, itemNo) {
  const paddedItemNo = padItemNo(itemNo);
  const res = await notion.databases.query({
    database_id: TASKS_DB,
    filter: { property: "Item Name", title: { contains: `Suffix ${paddedItemNo}` } },
    page_size: 50,
  });
  if (!res.results.length) return null;
  const byName = res.results.filter(
    (page) => itemNoFromTaskName(getProp(page, "Item Name", "title")) === paddedItemNo
  );
  // "Item No." is a formula: it can come back as a number (112) rather than a string,
  // so normalise both sides before comparing — a strict === against "112" never matched.
  const byFormula = res.results.filter(
    (page) => padItemNo(getProp(page, "Item No.", "formula")) === paddedItemNo
  );
  const candidates = byName.length ? byName : byFormula.length ? byFormula : [];
  return candidates.length === 1 ? candidates[0] : null;
}

// Looks for an item number the same way Drawing Flow filenames already encode one
// ("Suffix 022") — the one convention already used consistently across this codebase.
// Bare numbers, drawing numbers, or client references aren't attempted; a false-positive
// match is worse than no match, so this is deliberately conservative.
function parseItemNoFromSubject(subject) {
  const m = /suffix\s*0*(\d{1,4}(?:_\d{1,2})?)/i.exec(subject || "");
  return m ? m[1] : null;
}

async function findDrawing(notion, drawingNo, taskPageId) {
  // First try: match by drawing number AND task relation (precise)
  const res1 = await notion.databases.query({
    database_id: DRAWINGS_DB,
    filter: {
      and: [
        { property: "Drawing Number", title:    { contains: drawingNo  } },
        { property: "Item",           relation: { contains: taskPageId } },
      ],
    },
    page_size: 10,
  });
  if (res1.results.length) return res1.results[0];

  // Fallback: drawing number only (relation filter may fail if task ID mismatch)
  const res2 = await notion.databases.query({
    database_id: DRAWINGS_DB,
    filter: { property: "Drawing Number", title: { contains: drawingNo } },
    page_size: 10,
  });
  return res2.results[0] ?? null;
}

async function findDT(notion, initials) {
  // No Initials property — derive from Name (first letter of each word, e.g. "Greig Fensome" → "GF").
  const res = await notion.databases.query({ database_id: TEAM_DB, page_size: 50 });
  const target = initials.toUpperCase();
  return res.results.find((page) => {
    const name = getProp(page, "Name", "title") ?? "";
    const derived = name.trim().split(/\s+/).map((w) => w[0] ?? "").join("").toUpperCase();
    return derived === target;
  }) ?? null;
}

// Returns the most recent submission for this drawing+stage regardless of status.
// Used in ingest to determine the current QA round and whether a supersede is needed.
async function findLatestSubmission(notion, drawingPageId, stage) {
  const res = await notion.databases.query({
    database_id: SUBMISSIONS_DB,
    filter: {
      and: [
        { property: "Drawing", relation: { contains: drawingPageId } },
        { property: "Stage",   select:   { equals: stage }          },
      ],
    },
    sorts: [{ property: "QA Round", direction: "descending" }],
    page_size: 1,
  });
  return res.results[0] ?? null;
}

// Finds an existing Submission whose Dropbox Path exactly matches — used by ingest to guard
// against re-processing the same physical file. Make's Watch Files trigger can re-surface a
// file still sitting in Pending (a manual "Run once", a trigger reset, an at-least-once
// retry); without this check that would mint a brand-new Submission — and QA Round — every
// time, even though nothing about the file changed. A genuine resubmission after a bounce
// always carries a new revision code in its filename, so its Dropbox Path always differs
// from the previous one — this only catches true re-sends of the identical file.
async function findSubmissionByDropboxPath(notion, shortPath) {
  if (!shortPath) return null;
  const res = await notion.databases.query({
    database_id: SUBMISSIONS_DB,
    filter: { property: "Dropbox Path", url: { equals: shortPath } },
    page_size: 1,
  });
  return res.results[0] ?? null;
}

// Same file, new path: if a Pending folder was renamed (e.g. "Pending" → "01_Pending"),
// Make re-surfaces every file in it at its new path and the exact-path check above misses.
// A still-Submitted row in the same project whose file has the same name and also sat in a
// Pending folder is that file — return it so ingest can repoint it instead of duplicating it.
async function findMovedPendingSubmission(notion, shortPath) {
  const loc = locateProject(shortPath);
  if (!loc) return null;
  const filename = loc.segs[loc.segs.length - 1];
  const res = await notion.databases.query({
    database_id: SUBMISSIONS_DB,
    filter: { and: [
      { property: "Dropbox Path", url:    { ends_with: `/${filename}` } },
      { property: "Status",       select: { equals: "Submitted" } },
    ] },
    page_size: 10,
  });
  return res.results.find((page) => {
    const other = locateProject(getProp(page, "Dropbox Path", "url"));
    return other
      && other.projectNo.toLowerCase() === loc.projectNo.toLowerCase()
      && isFolder(other.segs[other.segs.length - 2], FOLDER.PENDING);
  }) ?? null;
}

// Resolve DT name and email from the Team DB.
async function resolveDT(notion, dtIds) {
  if (!dtIds?.length) return { name: null, email: null };
  try {
    const dtPage = await withNotionRetry(() => notion.pages.retrieve({ page_id: dtIds[0] }));
    return {
      name:  getProp(dtPage, "Name",  "title"),
      email: getProp(dtPage, "Email", "email") ?? getProp(dtPage, "Email", "rich_text"),
    };
  } catch { return { name: null, email: null }; }
}

// Convenience wrapper for the submissions list endpoint.
async function resolveDTName(notion, dtIds) {
  return (await resolveDT(notion, dtIds)).name;
}

// Request-scoped DT resolver — dedupes concurrent lookups for the same DT id so a
// status list with many submissions from the same handful of DTs only hits Notion
// once per unique DT, not once per submission. Cuts Notion API load substantially
// on endpoints that map an array of pages in parallel (Promise.all).
function makeDTResolver(notion) {
  const cache = new Map(); // dtId -> Promise<{ name, email }>
  return function resolveCached(dtIds) {
    const id = dtIds?.[0];
    if (!id) return Promise.resolve({ name: null, email: null });
    if (!cache.has(id)) cache.set(id, resolveDT(notion, [id]));
    return cache.get(id);
  };
}

// POST to a Make.com webhook URL. Never throws (logged on error) — callers don't need
// try/catch — but IS awaited by every call site. This must not be true fire-and-forget:
// Netlify freezes the Lambda's execution environment the instant res.json() is sent, which
// kills any still-in-flight promise that wasn't awaited first. An un-awaited webhook call
// here would race the response and frequently get cut off mid-request, silently dropping
// the trigger to Make. (This was confirmed as the cause of "Scan Comments" intermittently
// not triggering — the request usually didn't get a chance to leave before the function froze.)
// The item's board on the Sheet Wall, where the DM reviews client comments and marks them up.
// The DT grade email links to it; the Sheet Wall opens the board linked to that Notion item.
const SHEET_WALL_URL = (process.env.SHEET_WALL_URL || "https://sheet-wall.netlify.app").replace(/\/+$/, "");
const sheetWallItemUrl = (itemId) => `${SHEET_WALL_URL}/?item=${encodeURIComponent(String(itemId).replace(/-/g, ""))}`;

// Direct Dropbox calls, for the few file jobs that don't go through Make (the client upload copy).
// Uses the same Dropbox app settings as the Sheet Wall: DROPBOX_APP_KEY, DROPBOX_APP_SECRET and
// DROPBOX_REFRESH_TOKEN. Without them, nothing is copied and Issue carries on as before.
let dbxToken = null;
async function dropboxCall(endpoint, body) {
  const { DROPBOX_APP_KEY: key, DROPBOX_APP_SECRET: secret, DROPBOX_REFRESH_TOKEN: refresh } = process.env;
  if (!key || !secret || !refresh) return { skipped: true };
  if (!dbxToken || dbxToken.exp < Date.now()) {
    const r = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded",
                 Authorization: "Basic " + Buffer.from(`${key}:${secret}`).toString("base64") },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }).toString(),
    });
    if (!r.ok) throw new Error(`Dropbox sign-in failed (${r.status})`);
    const j = await r.json();
    dbxToken = { v: j.access_token, exp: Date.now() + (Number(j.expires_in || 3600) - 60) * 1000 };
  }
  // Dropbox answers 429 (too many writes at once) when other writes to the account are under
  // way; it says how long to wait. Wait and try again, a few times, within the function's time.
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, {
      method: "POST", headers: { Authorization: `Bearer ${dbxToken.v}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await r.text();
    if (r.status === 429 && attempt < 3) {
      // Kept short: Netlify gives the whole request about 10 seconds
      const wait = Math.min(Number(r.headers?.get?.("Retry-After")) || 1, 1);
      await new Promise((ok) => setTimeout(ok, wait * 1000));
      continue;
    }
    if (!r.ok) { const e = new Error(`Dropbox ${endpoint} ${r.status}: ${text.slice(0, 200)}`); e.body = text; e.status = r.status; throw e; }
    return text ? JSON.parse(text) : {};
  }
}

// A drawing number inside a filename, as a whole token: "…-4513" must not pick up "…-45130"
const drawingNoIn = (name, drawingNo) =>
  new RegExp(`(^|[^A-Za-z0-9])${String(drawingNo).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9]|$)`, "i").test(name);

// ── Comment inbox (Dec 2026) ──────────────────────────────────────────────────
// Client comment PDFs can be saved into {ProjectNo}/05_Client Comments/00_Inbox under whatever
// name they came with. The drawing number is always in the name; the revision and who commented
// usually are. sortCommentInbox() (run on the comment-scan schedule, and from the cockpit) works
// out the rest from the submissions waiting for comments, renames each file to
// {YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo}.pdf and moves it up into 05_Client
// Comments, where the normal scan picks it up. Anything it can't place with confidence goes to
// 00_Inbox/Check with a note saying why.
const INBOX_REV_RE = /^[PC]\d{2,3}[A-Z]?$/;              // P01, C02, P03A (not S4, B2, …)
const INBOX_NOISE  = new Set(["COMMENT", "COMMENTS", "COMMENTED", "MARKUP", "MARKUPS", "MARKED", "UP", "REV", "REVISION",
  "DRAWING", "DRAWINGS", "DWG", "REVIEW", "REVIEWED", "RESPONSE", "STATUS", "SHEET", "FINAL", "COPY", "PDF", "AND", "THE",
  "ON", "FOR", "BY", "TO", "OF", "FROM", "RE", "FW", "FWD", "ISSUE", "ISSUED", "RETURN", "RETURNED", "CLIENT", "CONSULTANT"]);
// The usual commenters and how they appear in comment file names (Dec 2026). Any of the spellings
// on the right, in a file name, gives the short name on the left.
const COMMENTERS = [
  { name: "F&P", seen: ["F&P", "FP", "FOS", "F+P", "FOSTER", "FOSTERS", "FOSTER & PARTNERS", "FOSTER AND PARTNERS", "FOSTER + PARTNERS", "FOSTER+PARTNERS"] },  // Foster & Partners
  { name: "AXS", seen: ["AXS", "AXIS"] },                                                                                     // Axis
  { name: "LOR", seen: ["LOR", "LAING", "LAING O ROURKE", "LAING O'ROURKE", "LAINGOROURKE"] },               // Laing O'Rourke
  { name: "WSP", seen: ["WSP"] },
];
const tokenIn = (text, tok) => new RegExp(`(^|[^A-Z0-9])${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Z0-9]|$)`, "i").test(text);
const drawingShort = (dwg) => { const m = String(dwg).match(/(\d{4,})(?!.*\d)/); return m ? m[1] : null; };

// One file → { ok, name, sub, past } or { ok:false, reason }. `waiting` are the project's
// submissions out for comment: { itemNo, drawingNo, stage, revision }. `past` are earlier rounds
// (graded or complete, or known only from the MDS), for comments filed after the event: those
// need the revision in the name. `known` are commenters already used in the project's names.
const revRank = (rev) => { const m = String(rev || "").toUpperCase().match(/^([A-Z]+)(\d+)/); return m ? (m[1] === "P" ? 0 : m[1] === "C" ? 1000 : 2000) + Number(m[2]) : -1; };
// The full drawing number wins; the short number (…34070) only when no full number matches at
// all, so PP-XX-…34070's comments don't land on PP-ZZ-…34070 because it's the one out now
function matchDrawing(base, list, allowShort = true) {
  let hits = list.filter((w) => tokenIn(base, w.drawingNo));
  if (!hits.length && allowShort) hits = list.filter((w) => { const sh = drawingShort(w.drawingNo); return sh && tokenIn(base, sh); });
  return hits;
}
// A drawing-number range in a name, e.g. …-34070-71 (34070 and 34071). Not a sheet suffix like
// …-34070-01, where the number after the dash is lower.
function rangeIn(base) {
  for (const t of String(base).toUpperCase().match(/[A-Z0-9]{2,}(?:-[A-Z0-9]{1,8}){3,}/g) || []) {
    const m = t.match(/-(\d{3,})-(\d{1,3})$/);
    if (m && m[2].length < m[1].length && Number(m[1].slice(-m[2].length)) < Number(m[2])) return t;
  }
  return null;
}
function placeInboxFile(filename, { waiting, past = [], known = [], date }) {
  const base = filename.replace(/\.pdf$/i, "");
  const range = rangeIn(base);
  if (range) return { ok: false, reason: `The name covers more than one drawing (${range}). Save one PDF per drawing.` };
  const tokens = base.toUpperCase().split(/[\s_()\[\],+]+|(?<=[A-Z0-9])-(?=[PC]\d)/).filter(Boolean);
  const revs = [...new Set(tokens.filter((t) => INBOX_REV_RE.test(t)))];
  if (revs.length > 1) return { ok: false, reason: `The name has more than one revision (${revs.join(", ")}).` };
  const named = [...new Set(tokens.map((t) => normalizeStage(t)).filter((t) => COMMENT_STAGES.includes(t)))];
  const newest = (a, b) => VALID_STAGES.indexOf(b.stage) - VALID_STAGES.indexOf(a.stage) || revRank(b.revision) - revRank(a.revision);

  // Out for comment now: the drawing must match one waiting submission
  let sub = null, isPast = false, drawingNo = null;
  const allowShort = ![...waiting, ...past].some((w) => tokenIn(base, w.drawingNo));
  const hits = matchDrawing(base, waiting, allowShort);
  const drawings = [...new Set(hits.map((w) => w.drawingNo))];
  if (drawings.length > 1) return { ok: false, reason: `The name matches more than one drawing waiting for comments (${drawings.join(", ")}). Save one PDF per drawing.` };
  if (drawings.length === 1) {
    drawingNo = drawings[0];
    const forDrawing = hits.filter((w) => w.drawingNo === drawingNo && (named.length !== 1 || w.stage === named[0])).sort(newest);
    sub = revs.length ? forDrawing.find((w) => String(w.revision || "").toUpperCase() === revs[0]) : forDrawing[0];
  }
  // Otherwise an earlier round: past comments, filed for the record. The revision must be named.
  if (!sub) {
    const pHits = matchDrawing(base, past, allowShort);
    const pDrawings = [...new Set(pHits.map((w) => w.drawingNo))];
    if (pDrawings.length > 1) return { ok: false, reason: `The name matches more than one drawing (${pDrawings.join(", ")}). Save one PDF per drawing.` };
    if (!drawingNo && !pDrawings.length) return { ok: false, reason: "No drawing on this project matches the name. Check the drawing number." };
    drawingNo = drawingNo || pDrawings[0];
    if (!revs.length) {
      const out = waiting.filter((w) => w.drawingNo === drawingNo).map((w) => `${w.stage} ${w.revision}`);
      return { ok: false, reason: out.length
        ? `${drawingNo} has nothing out for comment at ${named[0]}.`
        : `${drawingNo} isn't out for comment, so these look like past comments. Add the revision (e.g. P02) to the name so they can be filed against the right round.` };
    }
    const pFor = pHits.filter((w) => w.drawingNo === drawingNo && String(w.revision || "").toUpperCase() === revs[0] && (named.length !== 1 || w.stage === named[0])).sort(newest);
    if (!pFor.length) {
      const out = waiting.filter((w) => w.drawingNo === drawingNo).map((w) => `${w.stage} ${w.revision}`);
      return { ok: false, reason: `${drawingNo} ${revs[0]} isn't out for comment${out.length ? ` (waiting: ${out.join(", ")})` : ""} and there's no record of it being issued. Check the revision${named.length ? "" : ", or add the stage (S4/S5)"}.` };
    }
    const stages = [...new Set(pFor.map((w) => w.stage))];
    if (stages.length > 1) return { ok: false, reason: `${drawingNo} ${revs[0]} went out at ${stages.join(" and ")}. Add the stage to the name.` };
    sub = pFor[0]; isPast = true;
  }
  // Commenter: one of the usual commenters by any of their spellings; else a name already used on
  // the project; else the one word left that isn't the drawing number, revision, a date or a
  // common word
  const usual = COMMENTERS.filter((c) => c.seen.some((sp) => tokenIn(base, sp))).map((c) => c.name);
  if (usual.length > 1) return { ok: false, reason: `The name mentions more than one commenter (${usual.join(", ")}). Save one PDF per commenter.` };
  const dwgBits = new Set([...waiting, ...past].flatMap((w) => String(w.drawingNo).toUpperCase().split(/[-.]/)));
  const words = base.split(/[\s_()\[\],+]+/).flatMap((t) => (tokenIn(t, drawingNo) ? [] : t.split("-"))).filter(Boolean)
    .filter((t) => { const u = t.toUpperCase(); return !INBOX_NOISE.has(u) && !dwgBits.has(u) && !INBOX_REV_RE.test(u) && !/^\d+$/.test(u)
      && !/^\d{1,2}[.]\d{1,2}[.]\d{2,4}$/.test(u) && !VALID_STAGES.includes(normalizeStage(u)) && !/^V\d+$/.test(u) && /[A-Z]/.test(u); });
  const knownHit = known.find((k) => words.some((w) => w.toUpperCase() === k.toUpperCase()));
  const commenter = usual[0] || knownHit || (words.length === 1 && /^[A-Za-z0-9&]{2,10}$/.test(words[0]) ? words[0].toUpperCase() : null);
  if (!commenter) return { ok: false, reason: words.length ? `Couldn't tell who commented from: ${words.join(", ")}. Put their short name (e.g. F&P) in the file name.` : "Couldn't find who commented in the name. Put their short name (e.g. F&P) in the file name." };
  return { ok: true, sub, past: isPast, name: `${date}_${commenter}_${sub.itemNo}_${sub.stage}_${sub.revision}_${drawingNo}.pdf` };
}

async function dropboxList(path) {
  try {
    const first = await dropboxCall("files/list_folder", { path, limit: 2000 });
    if (first.skipped) return null;
    const out = [...(first.entries || [])];
    for (let page = first; page.has_more; ) { page = await dropboxCall("files/list_folder/continue", { cursor: page.cursor }); out.push(...(page.entries || [])); }
    return out;
  } catch (e) { if (/not_found/.test(e.body || "")) return []; throw e; }
}
async function dropboxWriteText(path, text) {
  const { DROPBOX_APP_KEY: key } = process.env;
  if (!key || !dbxToken) return;
  await fetch("https://content.dropboxapi.com/2/files/upload", { method: "POST", headers: {
    Authorization: `Bearer ${dbxToken.v}`, "Content-Type": "application/octet-stream",
    "Dropbox-API-Arg": JSON.stringify({ path, mode: "overwrite", mute: true }).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
  }, body: text });
}
const yymmdd = (iso) => { const d = new Date(iso || Date.now()); return d.toISOString().slice(2, 10).replace(/-/g, ""); };

// A round with no submission record (it went out before Drawing Flow kept submissions): the MDS
// is the record — its {S4|S5|C01} Submit Date (Actual) says the stage went out, and its Item
// gives the item. The name must give the revision, and the stage unless the revision says it
// (C01… is A4.5); the revision must be earlier than the drawing's current one.
async function pastFromMds(notion, filename) {
  const base = filename.replace(/\.pdf$/i, "").toUpperCase();
  const tokens = base.split(/[\s_()\[\],+]+/).filter(Boolean);
  const numbers = [...new Set(tokens.filter((t) => /^[A-Z0-9]{2,}(-[A-Z0-9]{1,8}){3,}$/.test(t)))];
  if (numbers.length !== 1) return {};
  const rev = tokens.find((t) => INBOX_REV_RE.test(t));
  const pages = await queryAll(notion, DRAWINGS_DB, { property: "Drawing Number", title: { equals: numbers[0] } });
  const page = pages[0];
  if (!page) return {};
  if (!rev) return { reason: `${numbers[0]} isn't out for comment, so these look like past comments. Add the revision (e.g. P02) to the name so they can be filed against the right round.` };
  const stageNamed = tokens.map((t) => normalizeStage(t)).find((t) => COMMENT_STAGES.includes(t));
  const stage = stageNamed || (/^C/.test(rev) ? "A4.5" : null);
  if (!stage) return { reason: `${numbers[0]} ${rev} has no record of which stage it went out at. Add the stage (S4 or S5) to the name.` };
  const dateKey = stage === "A4.5" ? "C01" : stage;
  const sent = page.properties?.[`${dateKey} Submit Date (Actual)`]?.date?.start;
  if (!sent) return { reason: `${numbers[0]} has no ${dateKey} Submit Date on the MDS, so there's no record of it going out at ${stage}. Check the stage and revision.` };
  const current = getProp(page, "Rev", "select");
  if (current && revRank(rev) > revRank(current)) return { reason: `${numbers[0]} ${rev} is later than the drawing's current revision (${current}). Check the revision.` };
  const itemId = (getProp(page, "Item", "relation") || [])[0];
  if (!itemId) return { reason: `${numbers[0]} isn't linked to an item on the MDS, so it can't be filed.` };
  const itemPage = await notion.pages.retrieve({ page_id: itemId });
  const item = (Object.values(itemPage.properties || {}).find((p) => Array.isArray(p.title))?.title || []).map((t) => t.plain_text || t.text?.content || "").join("");
  const m = String(item).match(/suffix\s*(\d{1,4}(?:_\d{1,2})?)/i);
  if (!m) return { reason: `${numbers[0]}'s item ("${item}") has no Suffix number.` };
  return { entry: { itemNo: m[1], drawingNo: numbers[0], stage, revision: rev } };
}

// ── Merged comment PDFs (Dec 2026) ───────────────────────────────────────────
// Comments sometimes come as one PDF covering several drawings. When a file's name doesn't place
// it, the drawing numbers are read off its pages (the title blocks' text), and a PDF covering
// several drawings on the MDS is split: one PDF per drawing, named {original name}_{DrawingNo}
// (plus the revision printed on its sheets when the name has none), saved back into 00_Inbox and
// sorted like any other file. The original goes to 00_Inbox/Split. A PDF whose pages show one
// drawing is placed under that name without being touched. Scans with no text go to Check.
const PAGE_DWG_RE = /[A-Z0-9]{2,}(?:-[A-Z0-9]{1,8}){3,}/g;
const MERGED_MAX_BYTES = 40 * 1024 * 1024;
const dbxArg = (o) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
async function dropboxDownload(path) {
  await dropboxCall("files/get_metadata", { path });   // refreshes the token when it needs it
  const r = await fetch("https://content.dropboxapi.com/2/files/download", { method: "POST", headers: { Authorization: `Bearer ${dbxToken.v}`, "Dropbox-API-Arg": dbxArg({ path }) } });
  if (!r.ok) throw new Error(`Dropbox download ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
async function dropboxUploadBytes(path, bytes) {
  const r = await fetch("https://content.dropboxapi.com/2/files/upload", { method: "POST", headers: {
    Authorization: `Bearer ${dbxToken.v}`, "Content-Type": "application/octet-stream", "Dropbox-API-Arg": dbxArg({ path, mode: "add", autorename: false, mute: true }),
  }, body: bytes });
  if (!r.ok) throw new Error(`Dropbox couldn't save ${path.split("/").pop()} (${r.status})`);
}
// Text of each page: [string]
async function pdfPagesText(bytes) {
  const { extractText, getDocumentProxy } = require("unpdf");
  const pdf = await getDocumentProxy(bytes.slice());   // pdf.js takes over the buffer it's given
  const { text } = await extractText(pdf, { mergePages: false });
  return Array.isArray(text) ? text : [String(text || "")];
}
// The drawing numbers a page shows as its own: not the ones it refers to ("REF: …-34300+",
// "SEE …"), which on a busy sheet can outnumber its title block's
const pageNumbers = (text) => {
  const up = String(text || "").toUpperCase(), out = [];
  for (const m of up.matchAll(PAGE_DWG_RE)) {
    const before = up.slice(Math.max(0, m.index - 12), m.index), after = up[m.index + m[0].length] || "";
    if (/(REF|SEE|REFER TO|REFERENCE)\s*[:.]?\s*$/.test(before) || after === "+") continue;
    out.push(m[0]);
  }
  return out;
};
const revsIn = (text) => [...new Set(String(text || "").toUpperCase().match(/(?<![A-Z0-9])[PC]\d{2,3}(?![A-Z0-9])/g) || [])].sort((a, b) => revRank(a) - revRank(b));
// Which drawing each page belongs to: the MDS drawing number printed on it most often (the last
// one printed if tied, usually the title block's). A page with none is a continuation of the page
// before (or, at the start, goes with the first drawing).
function assignPages(perPage, onMds) {
  const owner = perPage.map((nums) => {
    const counts = new Map(); let last = null;
    for (const n of nums) if (onMds.has(n)) { counts.set(n, (counts.get(n) || 0) + 1); last = n; }
    if (!counts.size) return null;
    const max = Math.max(...counts.values());
    return counts.get(last) === max ? last : [...counts].find(([, c]) => c === max)[0];
  });
  let prev = owner.find(Boolean) || null;
  for (let i = 0; i < owner.length; i++) { owner[i] = owner[i] || prev; prev = owner[i]; }
  const groups = new Map();
  owner.forEach((n, i) => { if (n) { if (!groups.has(n)) groups.set(n, []); groups.get(n).push(i); } });
  return groups;   // number → [page index], in order of first appearance
}
async function onMdsOf(notion, numbers) {
  const out = new Set(), list = [...new Set(numbers)].slice(0, 60);
  for (let i = 0; i < list.length; i += 20) {
    const rows = await queryAll(notion, DRAWINGS_DB, { or: list.slice(i, i + 20).map((n) => ({ property: "Drawing Number", title: { equals: n } })) });
    for (const pg of rows) out.add(String(getProp(pg, "Drawing Number", "title") || "").toUpperCase());
  }
  return out;
}
async function splitPdf(src, groups) {
  const { PDFDocument } = require("pdf-lib");
  const out = [];
  for (const [number, idx] of groups) {
    const doc = await PDFDocument.create();
    (await doc.copyPages(src, idx)).forEach((pg) => doc.addPage(pg));
    out.push({ number, pages: idx.map((i) => i + 1), bytes: await doc.save() });
  }
  return out;
}

// Undo for merged PDFs that an earlier version (16 Dec 2026) logged whole against each drawing as
// R_{date}_{Commenter}_COMBINED_{Stage}_{n}-drawings.pdf in Reviewed: take its entries off the MDS
// and move it back into 00_Inbox, where it is now split one PDF per drawing.
const COMBINED_RE = /^R_(\d{6})_(.+?)_COMBINED_(S3|S4|S5|A4\.5)_\d+-drawings\.pdf$/i;
async function undoCombined(notion, folder, inbox, timeLeft = () => Infinity) {
  const undone = [];
  for (const e of await dropboxList(`${folder}/${FOLDER.REVIEWED}`)) {
    const m = e[".tag"] === "file" && e.name.match(COMBINED_RE);
    if (!m || timeLeft() < 6000) continue;
    const stage = normalizeStage(m[3]), prop = `${stage} Comments`;
    const rows = await queryAll(notion, DRAWINGS_DB, { property: prop, rich_text: { contains: e.name } });
    for (const pg of rows) {
      const rt = pg.properties?.[prop]?.rich_text ?? [];
      const kept = rt.filter((r) => !(r.plain_text ?? r.text?.content ?? "").includes(e.name));
      // drop separators left dangling at the ends or doubled up
      const clean = kept.filter((r, i, a) => { const t = (r.plain_text ?? r.text?.content ?? "").trim(); if (t !== ",") return true; const prev = a[i - 1], next = a[i + 1];
        return prev && next && (prev.plain_text ?? prev.text?.content ?? "").trim() !== "," && (next.plain_text ?? next.text?.content ?? "").trim() !== ","; });
      await notion.pages.update({ page_id: pg.id, properties: { [prop]: { rich_text: clean.map((r) => ({ type: "text", text: { content: r.plain_text ?? r.text?.content ?? "", link: r.href ? { url: r.href } : r.text?.link || null } })) } } });
    }
    const back = `${m[1]}_${m[2]} merged comments ${stage}.pdf`;   // keeps the date, so the parts carry it
    await dropboxCall("files/move_v2", { from_path: e.path_display, to_path: `${inbox}/${back}`, autorename: true });
    undone.push({ file: e.name, drawings: rows.length, back });
  }
  return undone;
}

// A split in progress, kept between runs (Netlify Blobs): { rev, parts: [{ number, idx, name, done }] }
const SPLIT_STORE = "comment-splits";
const splitKey = (f) => encodeURIComponent(f.id || f.path_display || f.name);
const splitJob = {
  async get(key) { try { return await getStore(SPLIT_STORE).get(key, { type: "json" }); } catch { return null; } },
  async set(key, v) { try { await getStore(SPLIT_STORE).setJSON(key, v); } catch (e) { console.warn("[inbox] could not save split progress:", e.message); } },
  async del(key) { try { await getStore(SPLIT_STORE).delete(key); } catch {} },
};

// budgetMs: how long this run may spend before leaving the rest for the next one (Netlify stops a
// function after 10 s on the button's route, 30 s on the schedule)
async function sortCommentInbox(notion, { maxMerged = 2, budgetMs = 20000, background = false } = {}) {
  const started = Date.now(), timeLeft = () => budgetMs - (Date.now() - started);
  // While the background run works through merged PDFs, quick runs leave those to it
  const RUNNING = "__background-running";
  const bgBusy = !background && ((await splitJob.get(RUNNING))?.until || 0) > Date.now();
  if (background) await splitJob.set(RUNNING, { until: Date.now() + budgetMs + 60000 });
  if (bgBusy) maxMerged = 0;
  const projects = await dropboxList(`${DROPBOX_ROOT}/Drawing Submissions`);
  if (projects === null) return { skipped: true, reason: "Dropbox isn't set up for Drawing Flow" };
  const summary = { sorted: [], check: [] };
  const inboxes = (await Promise.all(projects.filter((p) => p[".tag"] === "folder").map(async (p) => {
    const inbox = `${p.path_display}/${FOLDER.CLIENT_COMMENTS}/${FOLDER.INBOX}`;
    try {
      const undone = await undoCombined(notion, `${p.path_display}/${FOLDER.CLIENT_COMMENTS}`, inbox, timeLeft);
      if (undone.length) {
        (summary.undone ||= []).push(...undone);
        for (const u of undone) await addNotification({ type: "success", filename: u.file,
          message: `Comment inbox (${p.name}): ${u.file} was logged whole against ${u.drawings} drawings. Those entries are off the MDS and it's back in 00_Inbox as ${u.back}, to be split one PDF per drawing.` }).catch(() => {});
      }
    } catch (err) { console.warn(`[inbox] undoing combined files in ${p.name}:`, err.message); }
    const files = (await dropboxList(inbox)).filter((e) => e[".tag"] === "file" && /\.pdf$/i.test(e.name));
    return files.length ? { projectNo: p.name, folder: `${p.path_display}/${FOLDER.CLIENT_COMMENTS}`, inbox, files } : null;
  }))).filter(Boolean);
  if (!inboxes.length) return summary;
  for (const box of inboxes) {
    // The project's submissions: those out for comment now, and earlier rounds (graded or
    // complete) so past comments can be filed against them
    const subs = await queryAll(notion, SUBMISSIONS_DB, { and: [
      { property: "Submission", title: { starts_with: `${box.projectNo}-` } },
      { or: ["Issued", "Graded", "Complete"].map((st) => ({ property: "Status", select: { equals: st } })) },
    ] });
    const rows = subs.map((pg) => {
      const stage = getProp(pg, "Stage", "select");
      const { taskCode, drawingNo } = parseSubmissionTitle(getProp(pg, "Submission", "title"), stage);
      const m = String(taskCode || "").match(/^(.*)-(\d{1,4}(?:_\d{1,2})?)$/);
      return { id: pg.id, status: getProp(pg, "Status", "select"), itemNo: m ? m[2] : null, drawingNo, stage,
               revision: getProp(pg, "Revision", "select"), noClient: !!getProp(pg, "No Client Approval", "checkbox") };
    }).filter((w) => w.itemNo && w.drawingNo && w.revision && COMMENT_STAGES.includes(w.stage) && !w.noClient);
    const waiting = rows.filter((w) => w.status === "Issued");
    const past    = rows.filter((w) => w.status !== "Issued");
    // Commenters already used on this project, so "f&p" in a name becomes "F&P"
    const named = [...(await dropboxList(box.folder)), ...(await dropboxList(`${box.folder}/${FOLDER.REVIEWED}`))];
    const known = [...new Set(named.map((e) => parseClientCommentName(e.name.replace(/^R_/i, "").replace(/\.pdf$/i, ""))).filter((x) => x.ok).map((x) => x.commenter))];
    const taken = new Set(named.map((e) => e.name.toLowerCase()));
    const queue = [...box.files];
    for (let qi = 0; qi < queue.length; qi++) {
      const f = queue[qi];
      if (timeLeft() < 1500) { (summary.waiting ||= []).push(...queue.slice(qi).map((e) => e.name)); break; }
      // the comments' date: a YYMMDD at the start of the name, else when the file reached Dropbox
      const named = f.name.match(/^(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=[_\s-])/);
      const date = named ? named[0] : yymmdd(f.server_modified);
      let r = placeInboxFile(f.name, { waiting, past, known, date }), parts = null;
      // Comments from before Drawing Flow kept submissions: the drawing is only on the MDS
      if (!r.ok && (/^No drawing on this project/.test(r.reason) || /no record of it being issued/.test(r.reason))) {
        const fromMds = await pastFromMds(notion, f.name);
        if (fromMds.entry) r = placeInboxFile(f.name, { waiting, past: [...past, fromMds.entry], known, date });
        else if (fromMds.reason) r = { ok: false, reason: fromMds.reason };
      }
      // The name doesn't place it: read the drawing numbers off its pages (a merged PDF, or a name
      // without the drawing number). Netlify gives a run a few seconds, so this is done in steps that
      // fit: reading (at most `maxMerged` PDFs a run), then making and saving the parts one at a
      // time, with the progress kept between runs. Whatever doesn't fit waits for the next run.
      const readable = !r.ok && !f.fromSplit && (f.size || 0) <= MERGED_MAX_BYTES;
      if (readable) {
        const key = splitKey(f);
        if (bgBusy) { (summary.waiting ||= []).push(f.name); continue; }
        let job = await splitJob.get(key);
        if (job && job.rev !== (f.rev || null)) job = null;   // the file changed since: start again
        let bytes = null;
        if (!job) {
          if (maxMerged <= 0 || timeLeft() < 4000) { (summary.waiting ||= []).push(f.name); continue; }
          maxMerged--;
          let texts = [];
          try { bytes = await dropboxDownload(f.path_display); texts = await pdfPagesText(bytes); }
          catch (err) { console.warn(`[inbox] could not read ${f.name}:`, err.message); }
          const perPage = texts.map(pageNumbers), printed = [...new Set(perPage.flat())];
          const groups = printed.length ? assignPages(perPage, await onMdsOf(notion, printed)) : new Map();
          if (!printed.length) r = { ok: false, reason: `${r.reason} No drawing numbers could be read from the PDF either (it may be a scan).` };
          else if (!groups.size) r = { ok: false, reason: `${r.reason} None of the drawing numbers on its pages (${printed.slice(0, 5).join(", ")}${printed.length > 5 ? "…" : ""}) are on the MDS.` };
          else {
            // Named after the original without its drawing numbers, plus the drawing number (and the
            // revision printed on its sheets, when the name has none)
            const stem = f.name.replace(/\.pdf$/i, "").replace(/[A-Z0-9]{2,}(?:-[A-Z0-9]{1,8}){3,}/gi, "").replace(/[_\s]{2,}/g, "_").replace(/^[_\s]+|[_\s]+$/g, "").slice(0, 120) || "Comments";
            const namedRev = /(^|[^A-Z0-9])[PC]\d{2,3}([^A-Z0-9]|$)/i.test(stem);
            const inInbox = new Set(queue.map((e) => e.name.toLowerCase()));
            const parts = [...groups].map(([number, idx]) => {
              const rv = revsIn(idx.map((i) => texts[i]).join("\n"));
              const want = `${stem}_${number}${namedRev || !rv.length ? "" : "_" + rv[rv.length - 1]}.pdf`;
              let name = want; for (let k = 2; inInbox.has(name.toLowerCase()); k++) name = want.replace(/\.pdf$/i, ` (${k}).pdf`);
              inInbox.add(name.toLowerCase());
              return { number, idx, name, done: false };
            });
            if (parts.length === 1) {
              // One drawing: place it under the new name; the file itself stays whole
              const p = parts[0];
              let r2 = placeInboxFile(p.name, { waiting, past, known, date });
              if (!r2.ok && (/^No drawing on this project/.test(r2.reason) || /no record of it being issued/.test(r2.reason))) {
                const fromMds = await pastFromMds(notion, p.name);
                if (fromMds.entry) r2 = placeInboxFile(p.name, { waiting, past: [...past, fromMds.entry], known, date });
                else if (fromMds.reason) r2 = { ok: false, reason: fromMds.reason };
              }
              r = r2.ok ? r2 : { ok: false, reason: `Its pages show ${p.number}. ${r2.reason}` };
            } else {
              job = { rev: f.rev || null, parts };
              await splitJob.set(key, job);
            }
          }
        }
        if (job) {
          // Several drawings: make and save the parts that fit in this run, each sorted with the rest
          let src = null;
          try {
            for (const p of job.parts) {
              if (p.done) continue;
              if (timeLeft() < 2500) break;
              if (!src) { const { PDFDocument } = require("pdf-lib"); src = await PDFDocument.load(bytes || await dropboxDownload(f.path_display), { ignoreEncryption: true }); }
              const [made] = await splitPdf(src, new Map([[p.number, p.idx]]));
              try { await dropboxUploadBytes(`${box.inbox}/${p.name}`, made.bytes); }
              catch (err) { if (!/\(409\)/.test(err.message)) throw err; }   // saved by an earlier run that stopped short
              p.done = true;
              await splitJob.set(key, job);
              queue.push({ name: p.name, path_display: `${box.inbox}/${p.name}`, server_modified: f.server_modified, size: made.bytes.length, fromSplit: true });
            }
            if (job.parts.every((p) => p.done)) {
              await dropboxCall("files/move_v2", { from_path: f.path_display, to_path: `${box.inbox}/${FOLDER.INBOX_SPLIT}/${f.name}`, autorename: true });
              await splitJob.del(key);
              (summary.split ||= []).push({ file: f.name, parts: job.parts.map((p) => ({ drawingNo: p.number, pages: p.idx.map((i) => i + 1) })) });
              try { await addNotification({ type: "success", filename: f.name,
                message: `Comment inbox (${box.projectNo}): split ${f.name} into ${job.parts.length} PDFs, one per drawing (${job.parts.map((p) => `${p.number} p.${p.idx.map((i) => i + 1).join(",")}`).join("; ")}). The original is in 00_Inbox/Split.` }); } catch {}
            } else (summary.waiting ||= []).push(`${f.name} (${job.parts.filter((p) => p.done).length} of ${job.parts.length} parts made)`);
            continue;
          } catch (err) {
            await splitJob.del(key);
            r = { ok: false, reason: `It covers ${job.parts.length} drawings (${job.parts.map((p) => p.number).join(", ")}) but couldn't be split: ${err.message}` };
          }
        }
      }
      if (r.ok && (taken.has(r.name.toLowerCase()) || taken.has(("R_" + r.name).toLowerCase()))) r = { ok: false, reason: `05_Client Comments already has ${r.name}. If these are new comments, rename one of them.` };
      try {
        if (r.ok) {
          await dropboxCall("files/move_v2", { from_path: f.path_display, to_path: `${box.folder}/${r.name}`, autorename: false });
          taken.add(r.name.toLowerCase());
          summary.sorted.push({ from: f.name, to: r.name, ...(r.past ? { past: true } : {}) });
        } else {
          await dropboxCall("files/move_v2", { from_path: f.path_display, to_path: `${box.inbox}/${FOLDER.INBOX_CHECK}/${f.name}`, autorename: true });
          await dropboxWriteText(`${box.inbox}/${FOLDER.INBOX_CHECK}/${f.name.replace(/\.pdf$/i, "")} - why.txt`, `${f.name}\n\n${r.reason}\n\nFix the name and save it back into 00_Inbox.\n`);
          summary.check.push({ file: f.name, reason: r.reason });
          try { await addNotification({ type: "warning", filename: f.name, message: `Comment inbox (${box.projectNo}): ${r.reason} Moved to 00_Inbox/Check.` }); } catch {}
        }
      } catch (err) { summary.check.push({ file: f.name, reason: err.message }); }
    }
  }
  if (background) await splitJob.del(RUNNING);
  if (summary.waiting?.length && !bgBusy) {
    // Hand the rest to the background function (up to 15 minutes) rather than wait for the next scan
    let handed = false;
    if (!background && process.env.URL) {
      try { handed = (await fetch(`${process.env.URL}/.netlify/functions/sort-inbox-background`, { method: "POST" })).status === 202; }
      catch (e) { console.warn("[inbox] could not start the background sort:", e.message); }
    }
    summary.background = handed;
    try { await addNotification({ type: handed ? "success" : "warning", filename: null,
      message: handed ? `Comment inbox: working through ${summary.waiting.join("; ")} in the background. Give it a minute or two; the parts are sorted and scanned when it's done.`
                      : `Comment inbox: still working through ${summary.waiting.join("; ")}. It carries on at the next scan: click Scan Comments again, or leave it for the scheduled scan.` }); } catch {}
  }
  return summary;
}

// ── Tidy 05_Client Comments (Dec 2026) ───────────────────────────────────────
// 05_Client Comments should hold only comments still waiting for the DM: rounds out for comment
// (an Issued submission). Everything else there — graded or complete rounds, rounds from before
// Drawing Flow, comments the two-day scan window never reached — goes to Reviewed as R_{name},
// logged on the MDS ({Stage} Comments, {Stage} Client Reviewers) if it isn't already, and added to
// the Comment Paths of its graded or complete submission when there is one. GET plans it (nothing
// changes); POST runs it in the background function.
async function planTidyComments(notion) {
  const projects = await dropboxList(`${DROPBOX_ROOT}/Drawing Submissions`);
  if (projects === null) return { skipped: true, reason: "Dropbox isn't set up for Drawing Flow" };
  const plan = { move: [], keep: [], skip: [] };
  for (const p of projects.filter((e) => e[".tag"] === "folder")) {
    const folder = `${p.path_display}/${FOLDER.CLIENT_COMMENTS}`;
    const files = (await dropboxList(folder)).filter((e) => e[".tag"] === "file" && /\.pdf$/i.test(e.name));
    if (!files.length) continue;
    const subs = (await queryAll(notion, SUBMISSIONS_DB, { property: "Submission", title: { starts_with: `${p.name}-` } })).map((pg) => {
      const stage = getProp(pg, "Stage", "select");
      const { drawingNo } = parseSubmissionTitle(getProp(pg, "Submission", "title"), stage);
      return { id: pg.id, page: pg, stage, drawingNo: String(drawingNo || "").toUpperCase(), revision: String(getProp(pg, "Revision", "select") || "").toUpperCase(),
               status: getProp(pg, "Status", "select"), round: getProp(pg, "QA Round", "number") || 0 };
    });
    for (const f of files) {
      if (isGradeReturnName(f.name)) { plan.skip.push({ project: p.name, file: f.name, reason: "a grade return, not comments" }); continue; }
      const c = parseClientCommentName(f.name.replace(/\.pdf$/i, ""));
      if (!c.ok || !c.stage || !c.revision) { plan.skip.push({ project: p.name, file: f.name, reason: c.ok ? "no stage or revision in the name" : c.error }); continue; }
      const same = subs.filter((s) => s.drawingNo === c.drawingNo.toUpperCase() && s.stage === c.stage && s.revision === c.revision);
      if (same.some((s) => s.status === "Issued")) { plan.keep.push({ project: p.name, file: f.name, reason: `${c.stage} ${c.revision} is out for comment (waiting for your review)` }); continue; }
      const graded = same.filter((s) => s.status === "Graded" || s.status === "Complete").sort((a, b) => b.round - a.round)[0] || null;
      plan.move.push({ project: p.name, file: f.name, path: f.path_display, ...c, why: graded ? `${c.stage} ${c.revision} is ${graded.status.toLowerCase()}` : `no ${c.stage} ${c.revision} out for comment`, submissionId: graded?.id || null });
    }
  }
  return plan;
}
async function tidyClientComments(notion, { timeLeft = () => Infinity } = {}) {
  const plan = await planTidyComments(notion);
  if (plan.skipped) return plan;
  const done = { moved: [], logged: 0, attached: 0, left: [], problems: [] };
  for (const m of plan.move) {
    if (timeLeft() < 4000) { done.left.push(m.file); continue; }
    try {
      const move = computeReviewedMove(m.path);
      if (!move) { done.problems.push({ file: m.file, reason: "couldn't work out where Reviewed is" }); continue; }
      // On the MDS, if it isn't there yet
      const dwg = (await queryAll(notion, DRAWINGS_DB, { property: "Drawing Number", title: { equals: m.drawingNo } }))[0];
      if (dwg && COMMENT_STAGES.includes(m.stage)) {
        const prop = `${m.stage} Comments`, rprop = `${m.stage} Client Reviewers`;
        const rt = dwg.properties?.[prop]?.rich_text ?? [];
        const ms = dwg.properties?.[rprop]?.multi_select ?? [];
        const text = rt.map((r) => r.plain_text ?? r.text?.content ?? "").join("").toLowerCase();
        const props = {};
        if (!text.includes(m.file.toLowerCase())) {
          props[prop] = { rich_text: [...rt.map((r) => ({ type: "text", text: { content: r.plain_text ?? r.text?.content ?? "", link: r.href ? { url: r.href } : r.text?.link || null } })),
            ...(rt.length ? [{ type: "text", text: { content: ", " } }] : []), { type: "text", text: { content: m.file } }] };
          done.logged++;
        }
        if (!ms.some((o) => o.name === m.commenter)) props[rprop] = { multi_select: [...ms.map((o) => ({ name: o.name })), { name: m.commenter }] };
        if (Object.keys(props).length) await notion.pages.update({ page_id: dwg.id, properties: props });
      }
      // Moved before the submission is told where it is
      try { await dropboxCall("files/move_v2", { from_path: move.from, to_path: move.to, autorename: false }); }
      catch (e) {
        if (/to\/conflict/.test(e.body || "")) { done.problems.push({ file: m.file, reason: `Reviewed already has ${move.newFilename}; left in 05_Client Comments` }); continue; }
        throw e;
      }
      if (m.submissionId) {
        const sub = await notion.pages.retrieve({ page_id: m.submissionId });
        const paths = readPathList(sub, "Comment Paths"), short = toShortDropboxPath(move.to), base = m.file.toLowerCase();
        if (!paths.some((x) => x.toLowerCase().replace(/^.*\//, "").replace(/^r_/, "") === base)) {
          paths.push(short);
          await notion.pages.update({ page_id: m.submissionId, properties: { "Comment Paths": { rich_text: richTextChunks(paths.join("\n")) } } });
          done.attached++;
        }
      }
      done.moved.push(m.file);
    } catch (err) { done.problems.push({ file: m.file, reason: err.message }); }
  }
  return { ...done, kept: plan.keep.length, skipped: plan.skip };
}

// Issue (Dec 2026): Drawing Flow moves the drawing's files itself — the PDF, DWGs and anything
// else carrying the drawing number in Ready For Issue — to 04_Issued in ONE Dropbox request
// (move_batch_v2). Make's Issue Files scenario moved them one call per file, and when several
// went at once Dropbox refused all but the first with a 429. Returns null when Dropbox isn't
// set up here, so the caller falls back to Make.
async function moveIssuedFiles({ fromFolder, toFolder, drawingNo }) {
  const first = await dropboxCall("files/list_folder", { path: fromFolder, limit: 2000 });
  if (first.skipped) return null;
  const entries = [...(first.entries || [])];
  for (let page = first; page.has_more; ) { page = await dropboxCall("files/list_folder/continue", { cursor: page.cursor }); entries.push(...(page.entries || [])); }
  const files = entries.filter((e) => e[".tag"] === "file" && drawingNoIn(e.name, drawingNo));
  if (!files.length) return { moved: [], failed: [] };
  try { await dropboxCall("files/create_folder_v2", { path: toFolder, autorename: false }); }
  catch (e) { if (!/conflict/.test(e.body || "")) throw e; }   // already there
  const moves = files.map((f) => ({ from_path: f.path_display, to_path: `${toFolder}/${f.name}` }));
  let res = await dropboxCall("files/move_batch_v2", { entries: moves, autorename: false });
  // Dropbox may finish the batch in the background: check on it briefly. If it is still going,
  // it carries on regardless; say so rather than keep the cockpit waiting.
  const jobId = res.async_job_id;
  for (let i = 0; res[".tag"] === "async_job_id" || res[".tag"] === "in_progress"; i++) {
    if (i >= 6) return { moved: moves.map((m) => m.to_path), failed: [], pending: true };
    await new Promise((ok) => setTimeout(ok, 400));
    res = await dropboxCall("files/move_batch/check_v2", { async_job_id: jobId });
  }
  if (res[".tag"] === "failed") throw new Error("Dropbox could not move the files");
  const moved = [], failed = [];
  (res.entries || []).forEach((e, i) => (e[".tag"] === "success" ? moved : failed).push(e[".tag"] === "success"
    ? moves[i].to_path : `${files[i].name}: ${JSON.stringify(e.failure || {}).slice(0, 120)}`));
  return { moved, failed };
}
// Move a comment PDF to Reviewed: Dropbox directly (one call, retried on 429), Make's move-files
// as the fallback when Dropbox isn't set up here or refuses. Several at once through Make hit 429s.
async function moveToReviewed(move, reason, extra = {}) {
  try {
    const r = await dropboxCall("files/move_v2", { from_path: move.from, to_path: move.to, autorename: false });
    if (!r.skipped) return "dropbox";
  } catch (e) {
    if (/to\/conflict/.test(e.body || "")) return "already";   // already filed
    console.warn(`[reviewed] Dropbox move failed, asking Make: ${e.message}`);
  }
  await fireWebhook(process.env.MAKE_ACTIONS_WEBHOOK, { action: "move-files", reason, ...extra, moves: [move] });
  return "make";
}
// Replace any earlier revision's copy, then copy. Returns false when Dropbox isn't set up.
async function saveClientCopy(copy) {
  try { if ((await dropboxCall("files/delete_v2", { path: copy.to })).skipped) return false; }
  catch (e) { if (!/not_found/.test(e.body || "")) throw e; }
  await dropboxCall("files/copy_v2", { from_path: copy.from, to_path: copy.to, autorename: false });
  return true;
}

async function fireWebhook(url, payload) {
  if (!url) return;
  try {
    const r = await fetch(url, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify(payload),
    });
    if (!r.ok) console.warn(`[make] Webhook returned ${r.status} — ${url}`);
  } catch (err) {
    console.warn(`[make] Webhook POST failed:`, err.message);
  }
}

// --- Activity Log lookups ---

// Resolve all Task page IDs belonging to a Project — the Activity Log DB only relates
// to Tasks, not Projects directly, so "all activity for this project" is built by first
// finding its tasks, then OR-ing the Task relation filter across all of their IDs.
async function findTaskIdsForProject(notion, projectId) {
  // The Tasks → Projects relation is named "Projects" (plural). There is no "Project"
  // property on the Tasks DB at all: filtering on one made Notion 400, which surfaced as a
  // 500 on every project-scoped feed and position call. /api/tasks in app.js has always
  // used the correct name — this was the odd one out. Verified against the live schema
  // 18 Sep 2026; the Projects side of the same relation is called "Tasks".
  const results = await queryAll(notion, TASKS_DB, { property: "Projects", relation: { contains: projectId } });
  return results.map((p) => p.id);
}

// Request-scoped Task/Project resolver — dedupes repeated lookups so a feed spanning many
// entries against the same handful of items (a global or project-scoped view) only hits
// Notion once per unique Task and once per unique Project, not once per entry. Same
// pattern as makeDTResolver above. Returns { taskName, projectName } per Task id.
function makeTaskNameResolver(notion) {
  const taskCache    = new Map(); // taskId -> Promise<{taskName, projectName}>
  const projectCache = new Map(); // projectId -> Promise<string|null>

  function resolveProjectName(projectId) {
    if (!projectId) return Promise.resolve(null);
    if (!projectCache.has(projectId)) {
      projectCache.set(projectId, withNotionRetry(() => notion.pages.retrieve({ page_id: projectId }))
        .then((page) => getProp(page, "Project Name", "title"))
        .catch(() => null));
    }
    return projectCache.get(projectId);
  }

  return function resolveCached(taskId) {
    if (!taskId) return Promise.resolve({ taskName: null, projectName: null });
    if (!taskCache.has(taskId)) {
      taskCache.set(taskId, withNotionRetry(() => notion.pages.retrieve({ page_id: taskId }))
        .then(async (page) => {
          const taskName    = getProp(page, "Item Name", "title");
          const projectId   = getProp(page, "Projects", "relation")?.[0] ?? null;
          const projectName = await resolveProjectName(projectId);
          return { taskName, projectName };
        })
        .catch(() => ({ taskName: null, projectName: null })));
    }
    return taskCache.get(taskId);
  };
}

// --- Activity Log helper ---

// Notion hard-limits a single rich_text `text.content` string to 2000 characters — every
// entry every existing call site produces is short (code-generated summaries), so this
// never mattered before. Email bodies routinely will exceed it, and Notion 400s on the
// whole request if it's over, which createActivityLogEntry's catch below would otherwise
// swallow silently (entry just never gets written, no visible error anywhere).
function truncateForNotion(str, max = 1900) {
  if (!str) return str;
  return str.length > max ? str.slice(0, max) + "… (truncated)" : str;
}

// Writes one entry to the Item Activity Log DB. Never throws — errors are logged and
// swallowed so a logging failure can never break the calling submission endpoint.
// IMPORTANT: still call this with `await`, same as fireWebhook above. Netlify freezes the
// Lambda the instant res.json() is sent, so an un-awaited "fire and forget" call here would
// frequently get cut off mid-write before it reaches Notion, silently dropping the entry.
// Do NOT write Projects here. On 24 Sep 2026 the Log's Projects became a ROLLUP through
// Task, so the project is computed from the item and cannot be written, cannot drift, and
// cannot be edited by hand into disagreeing with the Task relation. Two fields that must
// correlate are a defect waiting to happen; this removes the second field.
async function createActivityLogEntry(notion, { taskId, source, tag, author, entry, detail, link }) {
  if (!ACTIVITY_LOG_DB) {
    console.warn("[activity-log] NOTION_DB_ACTIVITY_LOG not configured — skipping entry:", entry);
    return;
  }
  try {
    const properties = {
      "Entry":  { title:    [{ text: { content: truncateForNotion(entry) } }] },
      "Source": { select:   { name: source } },
      "Tag":    { select:   { name: tag } },
      "Author": { rich_text: [{ text: { content: truncateForNotion(author || "System") } }] },
    };
    if (taskId) properties["Task"]   = { relation: [{ id: taskId }] };
    if (detail) properties["Detail"] = { rich_text: [{ text: { content: truncateForNotion(detail) } }] };
    if (link)   properties["Link"]   = { url: link };

    await notion.pages.create({ parent: { database_id: ACTIVITY_LOG_DB }, properties });
  } catch (err) {
    console.warn("[activity-log] write failed:", err.message);
  }
}

// --- Actions & Info queue helpers ---
//
// Every submission needs a DM decision — approve, bounce, grade, issue — so every submission
// opens a row in the Actions & Info queue and closes it again once that decision is made.
// A&I is the queue: it is supposed to empty as work is done. The Activity Log is the ledger:
// it never forgets. A row vanishing from A&I is the queue working, not history being lost.
// See ITEM-ACTIVITY-FEED-HANDOFF.md §6.1.
//
// These rows carry Source: "Submission" precisely so the Make.com A&I watch scenario can skip
// them. Without that filter every submission would land in the feed twice — once from
// createActivityLogEntry above, once from Make reacting to the row's Track Status changing.
//
// Same non-blocking contract as createActivityLogEntry: never throws, always awaited. A
// submission whose queue row fails to open still submits; it just will not show in the open
// queue, and its Activity Log entry is written regardless.
async function createActionRow(notion, { taskId, personId, received, note, category, context, link }) {
  if (!ACTIONS_INFO_DB) {
    console.warn("[a&i] NOTION_DB_ACTIONS_INFO not configured — skipping action row:", note);
    return null;
  }
  try {
    const properties = {
      "Note":          { title:  [{ text: { content: truncateForNotion(note) } }] },
      "Source":        { select: { name: "Submission" } },
      // Ball in Court is what marks a row as live work, and it is the ONLY thing that does.
      //
      // `Status` used to carry that job. It was filled on 15 of 91 rows and only ever held
      // one of its three values, while gating both the Tracked view and the position header
      // — so 76 rows were invisible to the tracker meant to be showing them. It also said
      // the same thing as this field twice over: "Waiting" means someone else holds it,
      // "Open" means you do. Deleted 26 Sep 2026; do not reinstate it.
      //
      // "DM", not "Me": the vocabulary now matches the Submissions DB's own Ball In Court
      // (note the capital I there — they are different properties on different databases)
      // so the same word means the same thing on both sides of a handover.
      "Ball in Court": { select: { name: BIC.SUBMITTED } },
    };
    if (category)  properties["Category"] = { select:   { name: category } };
    if (taskId)    properties["Items"]    = { relation: [{ id: taskId }] };
    // Projects is NOT written: it became a rollup through Items on 24 Sep 2026, for the same
    // reason as the Log's. Person IS written — "whose submission is waiting on me" is the
    // question that column answers, and it comes off the Submission, not the Item.
    if (personId)  properties["Person"]   = { relation: [{ id: personId }] };
    // Received is the date A&I is sorted and filtered by. For a submission, the information
    // arrived when the drawing landed — which is now. Email rows set it from the original
    // message header; manual rows fall back to their creation date.
    properties["Received"] = { date: { start: received || new Date().toISOString() } };
    // Context is A&I's own general-purpose text field. The submission URL goes here rather
    // than in "Email Link", which belongs to the Email Task Tracker — additive only, and
    // that includes not quietly repurposing someone else's property.
    const ctx = [context, link].filter(Boolean).join("\n");
    if (ctx) properties["Context"] = { rich_text: [{ text: { content: truncateForNotion(ctx) } }] };

    const page = await notion.pages.create({ parent: { database_id: ACTIONS_INFO_DB }, properties });
    return page.id;
  } catch (err) {
    console.warn("[a&i] action row create failed:", err.message);
    return null;
  }
}

// Close the queue row a submission opened. Safe to call with nothing, and safe to call twice:
// submissions that predate this, or whose row never got created, simply have nothing to close.
async function resolveActionRow(notion, actionRowId) {
  if (!actionRowId) return;
  try {
    // Done is a single flag, and closing touches NOTHING ELSE. A&I used to carry three —
    // Checked (the human tick), Archived (the automated one) and Track Status="Resolved" —
    // which let views disagree about whether a row was finished. Checked is the one that
    // survived, and it is the same tick a human uses, so a row closed here and a row closed
    // by hand end up in the same state.
    //
    // This deliberately does NOT clear Ball in Court, for two reasons:
    //
    //   1. Unticking has to put the row back exactly as it was. Open work is
    //      `Ball in Court is not empty AND Checked is false` — the Checked half excludes a
    //      ticked row on its own, so clearing the ball buys nothing and costs the undo:
    //      a row closed in error and then unticked would come back with no ball, landing in
    //      Unfiled instead of back where it was.
    //   2. Who held it at the point it closed is worth keeping. "Closed while with the
    //      contractor" is a different fact from "closed while with me", and the export's
    //      Current Position and the client summary both read that column.
    //
    // Idempotent: closing an already-closed row writes the same true again.
    await notion.pages.update({ page_id: actionRowId, properties: {
      "Checked": { checkbox: true },
    }});
  } catch (err) {
    console.warn("[a&i] action row resolve failed:", err.message);
  }
}

// --- Cockpit notifications ---
//
// A separate, disposable feed from the Activity Log above — this is not project history,
// it's an operational heads-up so whoever has the cockpit open knows the ingest trigger
// actually ran and what it did (created / skipped / errored), without having to go digging
// through Make execution logs or Netlify function logs. The cockpit polls this, toasts new
// entries, and lets the user clear the list once they're happy everything's been reviewed.
//
// Backed by Netlify Blobs (zero setup — auto-provisioned per site) rather than a new Notion
// database, since this is deliberately ephemeral and shouldn't need sharing/schema work.
// getStore() only resolves automatically inside a deployed Netlify Function or `netlify dev`
// — plain `node server.js` locally has no Blobs context, so every call is wrapped and just
// warns rather than breaking ingest if it fails.
const NOTIFICATIONS_STORE = "cockpit-notifications";
const NOTIFICATIONS_KEY   = "feed";
const NOTIFICATIONS_MAX   = 200;
const NOTIFICATIONS_CAS_TRIES = 8;

// type: "success" | "skip" | "error"
//
// The feed is one JSON array under one blob key, so concurrent writers have to coordinate.
// This used to be a plain read-modify-write, on the assumption that only a handful of
// ingests land per poll window. That assumption is wrong: the Make scenarios list a whole
// Dropbox tree and then POST one request per file with Sequential off, so dozens of calls
// arrive inside the same second, each reads the same array and the last one to write wins.
// A batch where most files failed therefore looked like silence in the cockpit — which is
// exactly how a stalled comment ingest hides. Compare-and-swap on the blob's etag instead
// and retry on a clash, so every entry survives however they interleave.
async function addNotification({ type, filename, message }) {
  const entry = {
    id:       `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ts:       new Date().toISOString(),
    type,
    filename: filename ?? null,
    message,
  };
  try {
    const store = getStore(NOTIFICATIONS_STORE);
    for (let attempt = 0; attempt < NOTIFICATIONS_CAS_TRIES; attempt++) {
      const { data, etag } = (await store.getWithMetadata(NOTIFICATIONS_KEY, { type: "json" })) ?? {};
      const current = Array.isArray(data) ? data : [];
      const result  = await store.setJSON(
        NOTIFICATIONS_KEY,
        [entry, ...current].slice(0, NOTIFICATIONS_MAX),
        etag ? { onlyIfMatch: etag } : { onlyIfNew: true },
      );
      // modified === false means someone else wrote in between — re-read and try again.
      if (result?.modified !== false) return;
      await new Promise((r) => setTimeout(r, 40 + Math.random() * 160));
    }
    console.warn(`[notifications] dropped after ${NOTIFICATIONS_CAS_TRIES} contended writes:`, message);
  } catch (err) {
    console.warn("[notifications] write failed:", err.message);
  }
}

async function getNotifications() {
  try {
    const store = getStore(NOTIFICATIONS_STORE);
    return (await store.get(NOTIFICATIONS_KEY, { type: "json" })) || [];
  } catch (err) {
    console.warn("[notifications] read failed:", err.message);
    return [];
  }
}

async function clearNotifications() {
  const store = getStore(NOTIFICATIONS_STORE);
  await store.setJSON(NOTIFICATIONS_KEY, []);
}

// --- Inputs helpers ---

function extractInputsFromPage(page) {
  const out = { id: page.id };
  for (const { key, prop, type } of INPUTS_FIELDS) out[key] = getProp(page, prop, type);
  return out;
}

function buildInputsProps(data) {
  const props = {};
  for (const { key, prop, type } of INPUTS_FIELDS) {
    if (data[key] === undefined) continue;
    const v = data[key];
    if (v === null) {
      if (type === "number") props[prop] = { number: null };
      else if (type === "date") props[prop] = { date: null };
    } else {
      if (type === "number") props[prop] = { number: Number(v) };
      else if (type === "date") props[prop] = { date: { start: v } };
    }
  }
  return props;
}

async function findInputsRow(notion, projectId, taskId) {
  const db = INPUTS_DB();
  if (!db) throw new Error("NOTION_DB_INPUTS not set");
  const filter = taskId
    ? { and: [{ property: "Task",    relation: { contains: taskId    } }, { property: "Scope", select: { equals: "Task"    } }] }
    : { and: [{ property: "Project", relation: { contains: projectId } }, { property: "Scope", select: { equals: "Project" } }] };
  const res = await notion.databases.query({ database_id: db, filter, page_size: 1 });
  return res.results[0] ?? null;
}

// --- Route factory ---

// The comment ingest (POST /api/df/cr-ingest): logs one client-comment PDF on the MDS and its
// submission. Made outside the Express app so the comment scan below can call it directly.
function makeCrIngest(notion) {
  function rejectedFile(res, { error, detail = null, received = null }) {
    const body = { ok: true, rejected: true, error };
    if (detail   !== null) body.detail   = detail;
    if (received !== null) body.received = received;
    return res.json(body);
  }
  return async (req, res) => {
    try {
      const { filePath, dropboxPath, shareLink, filename } = req.body || {};
      const pathStr = (filePath || dropboxPath || "").replace(/\\/g, "/");
      const name = filename || pathStr.split("/").pop();
      if (!name) return res.status(400).json({ ok: false, error: "filename required" });

      // Already-reviewed files (moved to Reviewed/ with R_) are never re-ingested, and C01 returns
      // ({Item}_{Stage}_{Rev}_{DrawingNo}_{Grade}_{YYMMDD}.pdf in 05_Client Comments, or a legacy
      // Grade Returns/ folder) aren't client comments at all.
      // The inbox is sorted (renamed and moved up) before the scan; nothing there is ingested as-is
      if (/\/00_inbox\//i.test(pathStr)) return res.json({ ok: true, skipped: true, reason: "in 00_Inbox, waiting to be sorted" });
      if (name.toUpperCase().startsWith(REVIEWED_PREFIX) || /\/reviewed\//i.test(pathStr)) {
        return res.json({ ok: true, skipped: true, reason: "already reviewed" });
      }
      if (isGradeReturnName(name) || /\/grade returns\//i.test(pathStr)) {
        return res.json({ ok: true, skipped: true, reason: "grade return, not a client comment" });
      }

      const parsed = parseClientCommentName(name.replace(/\.pdf$/i, ""));
      if (!parsed.ok) {
        await addNotification({ type: "error", filename: name, message: parsed.error });
        return rejectedFile(res, { error: `Could not parse filename: ${name} — ${parsed.error}`, received: name });
      }
      const { drawingNo, revision, itemNo } = parsed;
      const clientAcronym = parsed.commenter;

      const matches = await queryAll(notion, DRAWINGS_DB, {
        property: "Drawing Number", title: { contains: drawingNo },
      });
      // "contains" also matches longer numbers (…-2421 inside …-24217) — prefer the exact one.
      const drawing = matches.find((m) => (getProp(m, "Drawing Number", "title") || "").trim().toUpperCase() === drawingNo.toUpperCase())
                   ?? (matches.length === 1 ? matches[0] : null);
      if (!drawing) {
        const message = matches.length ? `${matches.length} MDS drawings partly match ${drawingNo}, none exactly — check the drawing number` : `No MDS drawing for ${drawingNo}`;
        await addNotification({ type: "error", filename: name, message });
        return res.json({ ok: true, matched: false, note: message });
      }

      // Stage: the filename says (current naming); else a legacy stage folder; else the drawing's
      // Issued submission (matching the comment's rev when there's more than one).
      const loc         = locateProject(pathStr);
      const folderStage = loc?.stageSeg ? normalizeStage(loc.stageSeg) : null;
      const knownStage  = parsed.stage || folderStage;
      if (knownStage && !COMMENT_STAGES.includes(knownStage)) {
        const message = `Client comments aren't tracked for ${knownStage} — only ${COMMENT_STAGES.join(" / ")}`;
        await addNotification({ type: "error", filename: name, message });
        return res.json({ ok: true, matched: false, note: message });
      }
      const issued = await queryAll(notion, SUBMISSIONS_DB, {
        and: [
          { property: "Drawing", relation: { contains: drawing.id } },
          { property: "Status",  select:   { equals: "Issued"     } },
          ...(knownStage ? [{ property: "Stage", select: { equals: knownStage } }] : []),
        ],
      });
      const byRound  = (a, b) => (getProp(b, "QA Round", "number") ?? 0) - (getProp(a, "QA Round", "number") ?? 0);
      const revMatch = revision ? issued.filter((p) => (getProp(p, "Revision", "select") || "").toUpperCase() === revision) : [];
      const target   = (revMatch.length ? revMatch : issued).sort(byRound)[0] ?? null;
      const stage    = knownStage || (target ? getProp(target, "Stage", "select") : null);

      if (!stage) {
        const message = `No Issued submission for ${drawingNo} — can't tell which stage these comments belong to`;
        await addNotification({ type: "error", filename: name, message });
        return res.json({ ok: true, matched: false, note: message });
      }
      if (!COMMENT_STAGES.includes(stage)) {
        const message = `Client comments aren't tracked for ${stage} — only ${COMMENT_STAGES.join(" / ")}`;
        await addNotification({ type: "error", filename: name, message });
        return res.json({ ok: true, matched: false, note: message });
      }

      // Late comments: the PDF names a revision that is no longer out with the client
      // because the DM has already graded it (often straight from the client's email,
      // before the scan picked the file up). There is no card to move, but the comments
      // still belong to that submission. Attach them to it, file the PDF in Reviewed/ the
      // way Log Status would have, and tell the DM whether the DT has seen them yet.
      // This runs before the dedupe below on purpose: a file that an earlier scan logged
      // to the MDS but left loose in 05_Client Comments gets tidied on the next scan.
      if (!target && revision) {
        const graded = (await queryAll(notion, SUBMISSIONS_DB, {
          and: [
            { property: "Drawing",  relation: { contains: drawing.id } },
            // Graded, or Complete: past comments for an earlier round are filed the same way
            { or: [{ property: "Status", select: { equals: "Graded" } }, { property: "Status", select: { equals: "Complete" } }] },
            { property: "Stage",    select:   { equals: stage        } },
            { property: "Revision", select:   { equals: revision     } },
          ],
        })).sort(byRound)[0] ?? null;
        const move = graded ? computeReviewedMove(pathStr) : null;
        if (graded && move) {
          const lateProp = `${stage} Comments`;
          const lateRT   = drawing.properties?.[lateProp]?.rich_text ?? [];
          const lateText = lateRT.map((r) => r.text?.content ?? "").join("").toLowerCase();
          if (!lateText.includes(name.replace(/^R_/i, "").toLowerCase())) {
            const sep = lateRT.length ? [{ type: "text", text: { content: ", " } }] : [];
            const seg = { type: "text", text: { content: name, link: shareLink ? { url: shareLink } : null } };
            const revProp = `${stage} Client Reviewers`;
            const ms = drawing.properties?.[revProp]?.multi_select ?? [];
            await notion.pages.update({ page_id: drawing.id, properties: {
              [lateProp]: { rich_text: [...lateRT, ...sep, seg] },
              [revProp]:  { multi_select: ms.some((o) => o.name === clientAcronym)
                ? ms.map((o) => ({ name: o.name }))
                : [...ms.map((o) => ({ name: o.name })), { name: clientAcronym }] },
            }});
          }
          const reviewedShort = toShortDropboxPath(move.to);
          const paths = readPathList(graded, "Comment Paths");
          const base  = name.replace(/^R_/i, "").toLowerCase();
          if (!paths.some((p) => p.toLowerCase().replace(/^.*\//, "").replace(/^r_/, "") === base)) paths.push(reviewedShort);
          await notion.pages.update({ page_id: graded.id, properties: {
            "Comment Paths": { rich_text: richTextChunks(paths.join("\n")) },
          }});
          await moveToReviewed(move, "late-comments", { submissionId: graded.id });
          const lateGrade = getProp(graded, "Client Grade", "select") || "NA";
          const notified  = getProp(graded, "DT Notified", "checkbox") ?? false;
          // Past comments: the drawing has moved on to a later revision (or the round is
          // complete), so this is filing for the record, not something for the DT to act on
          const currentRev = getProp(drawing, "Rev", "select");
          const pastRound  = getProp(graded, "Status", "select") === "Complete" || (currentRev && revRank(revision) < revRank(currentRev));
          const message   = pastRound
            ? `Past comments (${clientAcronym}) for ${drawingNo} ${stage} ${revision} logged and filed in Reviewed${currentRev ? ` (the drawing is now at ${currentRev})` : ""}.`
            : `Client comments (${clientAcronym}) for ${drawingNo} ${stage} ${revision} arrived after it was graded ${lateGrade} — ` +
              `attached to that submission and filed in Reviewed. ` +
              (notified ? "The grade email has already gone, so send the DT this PDF."
                        : "They'll be linked in the grade email when you send it.");
          await addNotification({ type: pastRound ? "success" : "warning", filename: name, message });
          console.log(`[cr-ingest] late comments ${name} → graded ${drawingNo} ${stage} ${revision}`);
          return res.json({ ok: true, matched: true, late: true, drawingId: drawing.id, submissionId: graded.id,
                            stage, clientAcronym, drawingNo, itemNo, revision, dtNotified: notified, moved: move.to });
        }
      }

      const commentProp  = `${stage} Comments`;
      const reviewerProp = `${stage} Client Reviewers`;

      // Deduplicate — skip if this filename (with or without R_ prefix) is already recorded.
      // Case-insensitive: Dropbox/Make can return the same file's extension in a different
      // case on different list passes ("_P01.pdf" vs "_P01.PDF").
      const existingRT   = drawing.properties?.[commentProp]?.rich_text ?? [];
      const existingText = existingRT.map((r) => r.text?.content ?? "").join("").toLowerCase();
      const baseScanName = name.replace(/^R_/i, "").toLowerCase();
      if (existingText.includes(baseScanName)) {
        console.log(`[cr-ingest] already ingested, skipping: ${name}`);
        return res.json({ ok: true, matched: true, skipped: true, drawingId: drawing.id, stage, drawingNo });
      }

      const separator  = existingRT.length ? [{ type: "text", text: { content: ", " } }] : [];
      const newSegment = { type: "text", text: { content: name, link: shareLink ? { url: shareLink } : null } };

      const existingMS  = drawing.properties?.[reviewerProp]?.multi_select ?? [];
      const multiSelect = existingMS.some((o) => o.name === clientAcronym)
        ? existingMS.map((o) => ({ name: o.name }))
        : [...existingMS.map((o) => ({ name: o.name })), { name: clientAcronym }];

      await notion.pages.update({ page_id: drawing.id, properties: {
        [commentProp]:  { rich_text: [...existingRT, ...separator, newSegment] },
        [reviewerProp]: { multi_select: multiSelect },
      }});

      // Hand the submission back to the DM for comment review. Status stays "Issued".
      let submissionId = null;
      if (target) {
        submissionId = target.id;
        const shortPath = toShortDropboxPath(pathStr);
        const paths = readPathList(target, "Comment Paths");
        if (shortPath && !paths.some((p) => p.toLowerCase() === shortPath.toLowerCase())) paths.push(shortPath);
        const receivedAt = now();
        try {
          await notion.pages.update({ page_id: target.id, properties: {
            "Ball In Court": { select: { name: BIC.COMMENTS_RECEIVED } },
            "BIC Since":     { date:   { start: receivedAt           } },
            // Prescriptive, unlike Approve/Bounce/Log Status: flags that reviewing the
            // comments is the action now required. Cleared when the DM logs the grade.
            "DM Action":     { select: { name: "Review Comments"    } },
            "Comment Paths": { rich_text: richTextChunks(paths.join("\n")) },
          }});
        } catch (err) {
          console.warn(`[cr-ingest] Submission update failed for ${drawingNo} ${stage}:`, err.message);
        }
      } else {
        console.warn(`[cr-ingest] no Issued submission found for ${drawingNo} ${stage} — ${stage} Comments written but Ball In Court not updated`);
        // Past comments for a round with no submission record (before Drawing Flow): logged on
        // the MDS above; file the PDF in Reviewed so 05_Client Comments only holds live ones
        const currentRev = getProp(drawing, "Rev", "select");
        if (revision && currentRev && revRank(revision) < revRank(currentRev)) {
          const move = computeReviewedMove(pathStr);
          if (move) await moveToReviewed(move, "past-comments");
          await addNotification({ type: "success", filename: name,
            message: `Past comments (${clientAcronym}) for ${drawingNo} ${stage} ${revision} logged on the MDS and filed in Reviewed (the drawing is now at ${currentRev}).` });
          return res.json({ ok: true, matched: true, past: true, drawingId: drawing.id, stage, clientAcronym, drawingNo, itemNo, revision, moved: move?.to || null });
        }
      }

      console.log(`[cr-ingest] ${name} → ${drawingNo} ${stage} (${clientAcronym})`);
      const noCard = target ? "" : ` — no Issued ${stage} submission${revision ? ` at ${revision}` : ""}, so no card moved; check the stage/rev in the filename`;
      await addNotification({ type: target ? "success" : "error", filename: name,
        message: `Client comments (${clientAcronym}) logged against ${drawingNo} ${stage}${noCard}` });
      res.json({ ok: true, matched: true, drawingId: drawing.id, submissionId, stage, clientAcronym, drawingNo, itemNo, revision });
    } catch (err) {
      console.error("[cr-ingest]", err);
      res.status(500).json({ ok: false, error: err.message });
    }
};
}

// ── Comment scan, without Make (Dec 2026) ───────────────────────────────────
// Make's scan listed the whole Drawing Submissions tree with a 1,000-file cap; once the tree grew
// past that, the newest comments were never listed and never logged. This lists each project's
// 05_Client Comments folder itself (no cap, nothing else) and logs every comment PDF there through
// the same ingest. Re-running is safe: the ingest skips files already recorded on the MDS.
async function scanClientComments(notion, { timeLeft = () => Infinity } = {}) {
  const projects = await dropboxList(`${DROPBOX_ROOT}/Drawing Submissions`);
  if (projects === null) return { skipped: true, reason: "Dropbox isn't set up for Drawing Flow" };
  const ingest = makeCrIngest(notion), out = { logged: [], already: 0, notMatched: [], rejected: [], left: [] };
  for (const p of projects.filter((e) => e[".tag"] === "folder")) {
    const files = (await dropboxList(`${p.path_display}/${FOLDER.CLIENT_COMMENTS}`))
      .filter((e) => e[".tag"] === "file" && /\.pdf$/i.test(e.name) && !e.name.toUpperCase().startsWith(REVIEWED_PREFIX));
    for (const f of files) {
      if (timeLeft() < 3000) { out.left.push(f.name); continue; }
      const r = await new Promise((resolve, reject) => {
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, ...b }); return this; } };
        Promise.resolve(ingest({ body: { filePath: f.path_display, dropboxPath: f.path_display, filename: f.name } }, res)).catch(reject);
      }).catch((e) => ({ status: 500, ok: false, error: e.message }));
      if (r.rejected || r.status >= 400) out.rejected.push({ file: f.name, error: r.error || r.reason || `HTTP ${r.status}` });
      else if (r.matched === false) out.notMatched.push({ file: f.name, note: r.note || null });
      else if (r.skipped) out.already++;
      else out.logged.push(f.name);
    }
  }
  return out;
}

module.exports = function mountDrawingFlow(app, notion) {

  // POST /api/df/ingest
  // Triggered by Make Scenario 1: Make watches Dropbox /Pending/ and calls this endpoint.

  // A per-file DATA problem (unparseable name, unknown item, unknown drawing) must not fail the
  // HTTP call. Scenario 1's ingest route runs with stopOnHttpError = true, so a 4xx aborts the
  // entire poll run and every file queued behind this one is silently dropped until the next
  // poll. Answer 200 with rejected:true so Make carries on to the next file; the notification
  // feed is what surfaces the rejection to the DM. Genuine infrastructure failures (Notion
  // lookup/create errors) still return 5xx on purpose, so the bundle fails and can be retried.
  function rejectedFile(res, { error, detail = null, received = null }) {
    const body = { ok: true, rejected: true, error };
    if (detail   !== null) body.detail   = detail;
    if (received !== null) body.received = received;
    return res.json(body);
  }

  app.post("/api/df/ingest", async (req, res) => {
    const { filePath, dropboxLink, dropboxPath, shareLink } = req.body;
    if (!filePath) {
      await addNotification({ type: "error", filename: null, message: "Ingest call missing filePath" });
      return res.status(400).json({ ok: false, error: "Missing filePath" });
    }

    const pathParts = parsePath(filePath);
    if (!pathParts) {
      await addNotification({ type: "error", filename: filePath, message: "Not directly inside a project 01_Pending folder (Drawing Submissions/{Project}/01_Pending/)" });
      return rejectedFile(res, { error: "Path does not match protocol", received: filePath });
    }
    const { projectNo, folderStage, filename, layout } = pathParts;

    // Duplicate guard runs BEFORE filename validation, so a Drawboard re-save of a file that's
    // already recorded (even one named under an older convention) is skipped quietly.
    // Strip DROPBOX_ROOT prefix up front — used both by the duplicate-ingest guard below and
    // for the Dropbox Path property written on create. Case-insensitive comparison since
    // path_lower from Make will be lowercase.
    const shortPath = toShortDropboxPath(dropboxPath ?? filePath);

    try {
      const dupe = await findSubmissionByDropboxPath(notion, shortPath);
      if (dupe) {
        console.log(`[ingest] Duplicate ingest for ${shortPath} — already recorded as ${dupe.id}, skipping.`);
        // A still-Submitted duplicate is expected: saving Drawboard markup back to Pending
        // modifies the file and Make re-surfaces it. Don't clutter the feed with those.
        if (getProp(dupe, "Status", "select") !== "Submitted") {
          await addNotification({ type: "skip", filename, message: "Duplicate ingest — already recorded as an existing Submission, skipped." });
        }
        return res.json({ ok: true, skipped: true, duplicate: true, submissionId: dupe.id });
      }
      const moved = await findMovedPendingSubmission(notion, shortPath);
      if (moved) {
        await notion.pages.update({ page_id: moved.id, properties: { "Dropbox Path": { url: shortPath } } });
        console.log(`[ingest] ${filename}: Pending folder renamed/moved — repointed ${moved.id} to ${shortPath}`);
        return res.json({ ok: true, skipped: true, duplicate: true, repointed: true, submissionId: moved.id });
      }
    } catch (err) { console.warn("[ingest] Duplicate check failed:", err.message); }

    const fileParts = parseFilename(filename);
    if (!fileParts.ok) {
      await addNotification({ type: "error", filename, message: fileParts.error });
      return rejectedFile(res, { error: "Filename does not match convention", detail: fileParts.error, received: filename });
    }
    // Old-style names carry no stage, so they only work in the legacy per-stage Pending folders.
    if (fileParts.format === "legacy" && !folderStage) {
      const message = "Old-style filename — rename to {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}.pdf (e.g. 003_S4_P01_A-101_GF.pdf)";
      await addNotification({ type: "error", filename, message });
      return rejectedFile(res, { error: "Filename does not match convention", detail: message, received: filename });
    }
    const { itemNo, drawingNo, revision, dtInitials } = fileParts;
    // Filename stage wins; the legacy folder stage is only a fallback for old-style names.
    const stage = fileParts.stage || folderStage;
    if (fileParts.stage && folderStage && fileParts.stage !== folderStage) {
      console.warn(`[ingest] ${filename}: filename stage ${fileParts.stage} differs from legacy folder ${folderStage} — using filename`);
    }

    console.log(`[ingest] ${projectNo}/${stage}/${filename} (${layout} layout, ${fileParts.format} name)`);

    let taskPage, drawingPage, dtPage;

    try { taskPage = await findTask(notion, projectNo, itemNo); }
    catch (err) {
      await addNotification({ type: "error", filename, message: `Task lookup failed: ${err.message}` });
      return res.status(500).json({ ok: false, error: "Task lookup failed", detail: err.message });
    }
    if (!taskPage) {
      await addNotification({ type: "error", filename, message: `Task not found for item "${itemNo}" in ${projectNo}` });
      return rejectedFile(res, { error: "Task not found", detail: `No Task for item "${itemNo}" in ${projectNo}` });
    }

    // The Task exists — but does it belong to the project whose folder this file sits in?
    // An empty result means "unknown", which never blocks (see taskProjectCodes).
    let taskProjects = [];
    try { taskProjects = await taskProjectCodes(notion, taskPage); }
    catch (err) { console.warn("[ingest] project check skipped:", err.message); }
    if (taskProjects.length && !taskProjects.some((c) => sameProjectCode(c, projectNo))) {
      const belongsTo = taskProjects.join(" / ");
      const message = `Wrong project folder — item ${padItemNo(itemNo)} belongs to ${belongsTo}, but this file is in ${projectNo}. Move it to ${taskProjects[0]}/01_Pending and the next scan will pick it up.`;
      await addNotification({ type: "error", filename, message });
      return rejectedFile(res, { error: "Wrong project folder", detail: message, received: filePath });
    }

    try { drawingPage = await findDrawing(notion, drawingNo, taskPage.id); }
    catch (err) {
      await addNotification({ type: "error", filename, message: `Drawing lookup failed: ${err.message}` });
      return res.status(500).json({ ok: false, error: "Drawing lookup failed", detail: err.message });
    }
    if (!drawingPage) {
      await addNotification({ type: "error", filename, message: `Drawing not found in MDS for "${drawingNo}"` });
      return rejectedFile(res, { error: "Drawing not found in MDS", detail: `No MDS row for "${drawingNo}"` });
    }

    // DT: the initials in the (required) 5th filename section set the DT. If they don't match
    // anyone in the Team DB, fall back to the Person assigned on the Item and flag it.
    let dtSource = null;
    if (dtInitials) {
      try { dtPage = await findDT(notion, dtInitials); if (dtPage) dtSource = "initials"; }
      catch (err) { console.warn(`[ingest] DT lookup failed for "${dtInitials}":`, err.message); }
    }
    if (!dtPage) {
      const personIds = getProp(taskPage, "Person", "relation");
      if (personIds?.length) {
        try {
          dtPage = await withNotionRetry(() => notion.pages.retrieve({ page_id: personIds[0] }));
          dtSource = "item";
        } catch (err) { console.warn("[ingest] Item Person lookup failed:", err.message); }
      }
    }

    let qaRound = 1;
    let sameRevNote = "";
    try {
      const prev = await findLatestSubmission(notion, drawingPage.id, stage);
      if (prev) {
        qaRound = (getProp(prev, "QA Round", "number") ?? 1) + 1;
        // Same rev as last time is either a DT resubmitting without bumping the rev, or a
        // Drawboard sync recreating a file that Approve/Bounce already moved out of Pending.
        const prevRev = getProp(prev, "Revision", "select");
        if (prevRev && prevRev.toUpperCase() === revision) {
          sameRevNote = ` — ⚠ same Rev as QA R${qaRound - 1} (${getProp(prev, "Status", "select") ?? "?"}); if that was just actioned, this may be a Drawboard re-sync`;
        }
        // Only supersede a still-open submission — a Rejected one is already closed
        const prevStatus = getProp(prev, "Status", "select");
        if (prevStatus === "Submitted") {
          notion.pages.update({ page_id: prev.id, properties: { "Status": { select: { name: "Rejected" } } } })
            .catch((e) => console.warn("[ingest] Supersede failed:", e.message));
        }
      }
    } catch (err) { console.warn("[ingest] Resubmission check:", err.message); }

    const submissionTitle = `${projectNo}-${padItemNo(itemNo)}_${drawingNo}_${stage}_R${qaRound}`;

    const submissionProps = {
      "Submission":    { title:    [{ text: { content: submissionTitle } }] },
      "Drawing":       { relation: [{ id: drawingPage.id }] },
      "Item":          { relation: [{ id: taskPage.id    }] },
      "Stage":         { select:   { name: stage         } },
      "Revision":      { select:   { name: revision      } },
      "QA Round":      { number:   qaRound                 },
      "Status":        { select:   { name: "Submitted"   } },
      "Submitted":     { date:     { start: now()         } },
      "Ball In Court": { select:   { name: BIC.SUBMITTED  } },
      "BIC Since":     { date:     { start: now()         } },
    };
    submissionProps["Dropbox Path"] = { url: shortPath };
    if (dtPage) submissionProps["DT"] = { relation: [{ id: dtPage.id }] };
    if (shareLink) submissionProps["Share Link"] = { url: shareLink };

    let newSubmission;
    try {
      newSubmission = await notion.pages.create({ parent: { database_id: SUBMISSIONS_DB }, properties: submissionProps });
    } catch (err) {
      await addNotification({ type: "error", filename, message: `Failed to create Submission: ${err.message}` });
      return res.status(500).json({ ok: false, error: "Failed to create Submission", detail: err.message });
    }

    try {
      const mdsProps = {
        "Drawing Status":   { select: { name: "DM Review"        } },
        "Submission Stage": { select: { name: STAGE_LABEL[stage]  } },
        "Rev":              { select: { name: revision            } },
      };
      // Populate Dwg No. Assigned if empty — infer from drawing number pattern
      if (!getProp(drawingPage, "Dwg No. Assigned", "select")) {
        const inferred = inferDwgType(drawingNo);
        if (inferred) mdsProps["Dwg No. Assigned"] = { select: { name: inferred } };
      }
      await notion.pages.update({ page_id: drawingPage.id, properties: mdsProps });
    } catch (err) { console.warn("[ingest] MDS update failed:", err.message); }

    const dtName = dtPage ? (getProp(dtPage, "Name", "title") ?? dtInitials) : (dtInitials || "Unknown DT");
    await createActivityLogEntry(notion, {
      taskId: taskPage.id,
      source: "Drawing Flow",
      tag:    "#submitted",
      author: dtName || "System",
      entry:  `Drawing ${drawingNo} Rev ${revision} submitted by ${dtName}. (QA Round ${qaRound})`,
    });

    // Open the queue row for the DM decision this submission needs. The row id is written
    // back onto the Submission so close-out can find it directly instead of searching A&I.
    const actionRowId = await createActionRow(notion, {
      taskId:    taskPage.id,
      personId:  dtPage?.id ?? null,
      received:  new Date().toISOString(),
      note:     `Review ${drawingNo} Rev ${revision} — Suffix ${padItemNo(itemNo)}`,
      category: "Drawing Update",
      context:  `Stage ${stage} · QA Round ${qaRound}${dtName ? ` · submitted by ${dtName}` : ""}`,
      link:     newSubmission.url,
    });
    if (actionRowId) {
      try {
        await notion.pages.update({ page_id: newSubmission.id, properties: {
          "A&I Row": { rich_text: [{ text: { content: actionRowId } }] },
        }});
      } catch (err) {
        console.warn("[ingest] could not record A&I row id on the submission:", err.message);
      }
    }

    console.log(`[ingest] created ${submissionTitle} (${newSubmission.id})`);
    const dtNote = dtPage
      ? (dtInitials && dtSource === "item"
          ? ` — no DT matched initials "${dtInitials}"; used the Item's Person (${getProp(dtPage, "Name", "title") ?? "?"}) — check the initials`
          : "")
      : dtInitials
        ? ` — no DT matched initials "${dtInitials}" and no Person on the Item; set DT manually`
        : " — no DT assigned (no initials in filename, no Person on the Item); set DT manually";
    await addNotification({ type: "success", filename, message: `Created ${submissionTitle} (QA Round ${qaRound})${dtNote}${sameRevNote}` });
    return res.json({ ok: true, submissionId: newSubmission.id, submissionTitle, qaRound, isResubmission: qaRound > 1, dtSource });
  });

  // GET /api/df/notifications
  // Cockpit ingest-run feed — newest first. Purely operational, not project history.
  app.get("/api/df/notifications", async (req, res) => {
    try {
      const notifications = await getNotifications();
      res.json({ ok: true, notifications });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/df/notifications/clear
  app.post("/api/df/notifications/clear", async (req, res) => {
    try {
      await clearNotifications();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/df/queue
  // Returns all cockpit queues in a single request, with sequential Notion calls
  // to avoid hitting the ~3 req/s rate limit when multiple Lambda invocations run in parallel.

  app.get("/api/df/queue", async (req, res) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    try {
      // ── 1. Fetch all status groups with 200ms gaps (sequential, one Notion call each) ──
      const STATUSES = ["Submitted", "Rejected", "Approved", "Awaiting Issue", "Issued", "Graded"];
      const rawByStatus = {};
      for (const s of STATUSES) {
        rawByStatus[s] = await queryAll(notion, SUBMISSIONS_DB,
          { property: "Status", select: { equals: s } },
          [{ property: "BIC Since", direction: "ascending" }]
        );
        await sleep(200);
      }

      // ── 2. Pending-notification: 4 filter queries with 200ms gaps ──
      // Every status that can be awaiting a DT email. These were split into "folder" and
      // "instant" groups when Approved/Rejected had to wait for a Folder Link; nothing
      // waits now, so the split is gone and the names no longer imply a gate.
      const NOTIFIABLE = ["Approved", "Rejected", "Issued", "Graded"];
      const pendingRaw = [];
      for (const s of NOTIFIABLE) {
        const pages = await queryAll(notion, SUBMISSIONS_DB, {
          and: [
            { property: "Status",      select:   { equals: s     } },
            { property: "DT Notified", checkbox: { equals: false } },
          ]
        }, [{ property: "BIC Since", direction: "ascending" }]);
        pendingRaw.push(...pages);
        await sleep(200);
      }

      // ── 3. Resolve all unique DT IDs in one pass (a handful of people, not per-submission) ──
      const allPages = [...Object.values(rawByStatus).flat(), ...pendingRaw];
      const dtIdSet  = new Set();
      for (const p of allPages) {
        const ids = getProp(p, "DT", "relation") || [];
        if (ids[0]) dtIdSet.add(ids[0]);
      }
      const dtCache = {}; // dtId → { name, email }
      for (const dtId of dtIdSet) {
        dtCache[dtId] = await resolveDT(notion, [dtId]);
        await sleep(100);
      }
      const getDT     = (dtIds) => dtCache[dtIds?.[0]] ?? { name: null, email: null };
      const getDTName = (dtIds) => getDT(dtIds).name;

      // ── 4. Map raw pages → submission objects ──
      const mapSub = (page, { hasComments = false } = {}) => {
        const title  = getProp(page, "Submission", "title");
        const stage  = getProp(page, "Stage",      "select");
        const dtIds  = getProp(page, "DT",         "relation");
        const { taskCode, drawingNo } = parseSubmissionTitle(title, stage);
        return {
          id: page.id, title, taskCode, drawingNo, stage,
          dtName:      getDTName(dtIds),
          revision:    getProp(page, "Revision",      "select"),
          qaRound:     getProp(page, "QA Round",      "number"),
          status:      getProp(page, "Status",        "select"),
          bic:         getProp(page, "Ball In Court", "select"),
          bicSince:    getProp(page, "BIC Since",     "date"),
          submitted:   getProp(page, "Submitted",     "date"),
          reviewed:    getProp(page, "Reviewed",      "date"),
          dropboxPath: getProp(page, "Dropbox Path",  "url"),
          shareLink:   getProp(page, "Share Link",    "url"),
          drawingIds:  getProp(page, "Drawing",       "relation"),
          taskIds:     getProp(page, "Item",          "relation"),
          blocked:     getProp(page, "Blocked",       "checkbox") ?? false,
          clientGrade: getProp(page, "Client Grade",  "select"),
          dtNotified:  getProp(page, "DT Notified",   "checkbox") ?? false,
          hasComments,
        };
      };

      // For issued submissions, check comment files on the related MDS drawing
      const issuedMapped = [];
      for (const page of rawByStatus["Issued"]) {
        let hasComments = false;
        const drawingIds = getProp(page, "Drawing", "relation");
        if (drawingIds?.length) {
          try {
            const dwg = await notion.pages.retrieve({ page_id: drawingIds[0] });
            const stage = getProp(page, "Stage", "select");
            hasComments = !!getProp(dwg, `${stage} Comments`, "rich_text");
          } catch { /* ignore */ }
          await sleep(100);
        }
        issuedMapped.push(mapSub(page, { hasComments }));
      }

      // Map pending-notification pages. Approved and Rejected rows used to be withheld
      // until Make had PATCHed a Folder Link back, because the email's only hyperlink was
      // that folder. The email links the files themselves now, so the gate did nothing but
      // strand drawings whose Make run failed — a notification the DM could never send.
      const pending = pendingRaw.map((page) => {
        const dtIds      = getProp(page, "DT",         "relation");
        const title      = getProp(page, "Submission", "title");
        const stage      = getProp(page, "Stage",      "select");
        const { taskCode, drawingNo } = parseSubmissionTitle(title, stage);
        const rawPath    = getProp(page, "Dropbox Path", "url");
        const folderLink = getProp(page, "Folder Link",  "url");
        const folderPath = rawPath ? toFullDropboxPath(rawPath).split("/").slice(0, -1).join("/") : null;
        const folderSegs = folderPath ? folderPath.split("/").filter(Boolean) : [];
        return {
          id: page.id, title, taskCode, drawingNo, stage,
          dtName:    getDTName(dtIds),
          dtEmail:   getDT(dtIds).email,
          status:    getProp(page, "Status",     "select"),
          dmAction:  getProp(page, "DM Action",  "select"),
          revision:  getProp(page, "Revision",   "select"),
          qaRound:   getProp(page, "QA Round",   "number"),
          grade:     getProp(page, "Client Grade","select"),
          bicSince:  getProp(page, "BIC Since",  "date"),
          reviewed:  getProp(page, "Reviewed",   "date"),
          folderPath, folderLink,
          folderName: folderSegs.slice(-1).join("") || null,
        };
      });

      res.json({
        submitted:     rawByStatus["Submitted"].map(mapSub),
        rejected:      rawByStatus["Rejected"].map(mapSub),
        approved:      rawByStatus["Approved"].map(mapSub),
        awaitingIssue: rawByStatus["Awaiting Issue"].map(mapSub),
        issued:        issuedMapped,
        graded:        rawByStatus["Graded"].map(mapSub),
        pending,
      });
    } catch (err) {
      console.error("[queue]", err.message);
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/df/submissions
  // ?status=Submitted|Approved|Awaiting Issue|Issued|Rejected|Graded
  // ?status=pending-notification  → actioned items where DT Notified = false

  app.get("/api/df/submissions", async (req, res) => {
    const statusFilter = req.query.status || "Submitted";

    // ── pending-notification filter ────────────────────────────────────────
    // Returns actioned submissions (DT Notified = false) ready for the batch email.
    //
    // Gating logic:
    //   Approved / Rejected  → only shown once Make has written Folder Link back via
    //                          PATCH /api/df/submissions/:id/folder-link. This ensures
    //                          the Suffix/Rejected folder is live before the DM can send.
    //   Issued / Graded      → no folder involved, shown immediately (DT Notified = false).
    if (statusFilter === "pending-notification") {
      try {
        // Every status that can be awaiting a DT email. Approved and Rejected used to be
        // queried separately and then filtered on Folder Link being populated; the email
        // links the files now, so they are fetched on the same terms as the rest.
        const NOTIFIABLE = ["Approved", "Rejected", "Issued", "Graded"];

        const results = (await Promise.all(NOTIFIABLE.map((s) =>
          queryAll(notion, SUBMISSIONS_DB, {
            and: [
              { property: "Status",      select:   { equals: s     } },
              { property: "DT Notified", checkbox: { equals: false } },
            ]
          }, [{ property: "BIC Since", direction: "ascending" }])
        ))).flat();

        // Dedupe DT lookups — a handful of DTs may own many of these submissions.
        const resolveCached = makeDTResolver(notion);

        const submissions = await Promise.all(results.map(async (page) => {
          const title    = getProp(page, "Submission", "title");
          const stage    = getProp(page, "Stage",      "select");
          const dtIds    = getProp(page, "DT",         "relation");
          const status   = getProp(page, "Status",     "select");
          const dmAction = getProp(page, "DM Action",  "select");
          const { taskCode, drawingNo } = parseSubmissionTitle(title, stage);
          const dt       = await resolveCached(dtIds);
          const dtName   = dt.name;
          const rawPath  = getProp(page, "Dropbox Path", "url");
          const folderLink = status === "Issued" ? null : getProp(page, "Folder Link", "url");
          const folderPath = rawPath
            ? toFullDropboxPath(rawPath).split("/").slice(0, -1).join("/")
            : null;
          const folderSegs = folderPath ? folderPath.split("/").filter(Boolean) : [];
          const folderName = folderSegs.slice(-2).join(" / ") || null;   // e.g. "24-367 / Approved"
          return {
            id: page.id, title, taskCode, drawingNo, dtName, dtEmail: dt.email, stage,
            status, dmAction,
            revision:    getProp(page, "Revision",     "select"),
            qaRound:     getProp(page, "QA Round",     "number"),
            grade:       getProp(page, "Client Grade", "select"),
            bicSince:    getProp(page, "BIC Since",    "date"),
            reviewed:    getProp(page, "Reviewed",     "date"),
            folderPath,
            folderName,
            folderLink,
          };
        }));

        return res.json({ submissions });
      } catch (err) {
        console.error("GET /api/df/submissions pending-notification", err);
        return res.status(500).json({ error: err.message });
      }
    }

    // ── standard status filter ─────────────────────────────────────────────
    // Schedule and Complete feed the Production tab (old-flow sign-offs, manual moves).
    const validStatuses = ["Submitted", "Approved", "Awaiting Issue", "Issued", "Rejected", "Graded", "Schedule", "Complete"];
    if (!validStatuses.includes(statusFilter)) return res.status(400).json({ error: `Invalid status: ${statusFilter}` });

    // ?item={taskId} narrows the list to one item (the Sheet Wall's item board asks this way)
    const itemFilter = typeof req.query.item === "string" && /^[0-9a-f-]{32,36}$/i.test(req.query.item) ? req.query.item : null;
    try {
      const statusQuery = { property: "Status", select: { equals: statusFilter } };
      const results = await queryAll(notion, SUBMISSIONS_DB,
        itemFilter ? { and: [statusQuery, { property: "Item", relation: { contains: itemFilter } }] } : statusQuery,
        [{ property: "BIC Since", direction: "ascending" }]
      );

      const resolveCached = makeDTResolver(notion);

      // The two MDS facts this queue needs used to be one pages.retrieve PER DRAWING —
      // ~97 requests for the Issued queue alone, every 30-second poll, against Notion's
      // ~3/sec limit. That is what 429'd the cockpit into 500s. Both are now fetched as
      // SETS: ask the MDS once which drawings carry comments and which are supplier-only,
      // then look each submission up in memory. ~125 retrieves become ~4 queries, with no
      // cache and so no staleness. Each set is small enough to fit one page (the largest,
      // S4 Comments, is under 60 rows).
      const stagesPresent = [...new Set(results.map((pg) => getProp(pg, "Stage", "select")).filter(Boolean))];

      // Keyed by stage, and holding the comment text rather than a bare id. It used to be one
      // flat Set across every stage, so a drawing carrying S4 or S5 comments was flagged the
      // moment its A4.5 went out — both 233 C01s landed in Review Comments on the day they
      // were issued. A flag now needs comments logged at the submission's own stage AND
      // naming its own revision; an earlier rev's comments at the same stage don't count.
      const commentsByStage = new Map(); // stage → Map(drawingId → comment text)
      if (statusFilter === "Issued" && DRAWINGS_DB) {
        for (const st of stagesPresent.filter((x) => COMMENT_STAGES.includes(x))) {
          try {
            const byDrawing = new Map();
            (await queryAll(notion, DRAWINGS_DB, { property: `${st} Comments`, rich_text: { is_not_empty: true } }))
              .forEach((d) => {
                const text = (getProp(d, `${st} Comments`, "rich_text") || "").trim();
                if (text) byDrawing.set(d.id, text);
              });
            commentsByStage.set(st, byDrawing);
          } catch (err) {
            // A failed lookup means no badge on those cards, not a failed queue.
            console.warn(`[submissions] ${st} Comments lookup failed:`, err.message);
          }
        }
      }

      const supplierOnlyDrawings = new Set();
      if ((statusFilter === "Awaiting Issue" || statusFilter === "Issued") && DRAWINGS_DB) {
        try {
          (await queryAll(notion, DRAWINGS_DB, { property: "No Client Approval", checkbox: { equals: true } }))
            .forEach((d) => supplierOnlyDrawings.add(d.id));
        } catch (err) {
          // Fall through to the normal client route rather than mislabelling a drawing.
          console.warn("[submissions] No Client Approval lookup failed:", err.message);
        }
      }

      const submissions = await mapWithConcurrency(results, 4, async (page) => {
        const title = getProp(page, "Submission", "title");
        const stage = getProp(page, "Stage",      "select");
        const dtIds = getProp(page, "DT",         "relation");
        const { taskCode, drawingNo } = parseSubmissionTitle(title, stage);
        const dtName = (await resolveCached(dtIds)).name;

        const drawingIds = getProp(page, "Drawing", "relation");
        const taskIds    = getProp(page, "Item",    "relation");

        // Whether client comments have landed on the related MDS drawing for this stage
        // (drives the cockpit comment badge). cr-ingest flips Ball In Court to "DM" on the
        // submission itself when a comment arrives, so most rows are answered without
        // consulting the MDS at all; the set covers the rest.
        const hasComments = statusFilter === "Issued" &&
          (getProp(page, "Ball In Court", "select") === "DM" ||
           hasCommentsForRev(commentsByStage.get(stage), drawingIds, getProp(page, "Revision", "select")));

        // Sketches issued straight to a supplier never go out for client approval. The card
        // needs this *before* Issue is pressed (it says where the drawing is going) and
        // after it (it says the drawing is with a supplier, not awaiting client comments).
        const noClientApproval = (statusFilter === "Awaiting Issue" || statusFilter === "Issued") &&
          drawingIds.some((did) => supplierOnlyDrawings.has(did));

        return {
          id: page.id, title, taskCode, drawingNo, dtName, stage, noClientApproval,
          revision:    getProp(page, "Revision",     "select"),
          qaRound:     getProp(page, "QA Round",     "number"),
          status:      getProp(page, "Status",       "select"),
          bic:         getProp(page, "Ball In Court","select"),
          bicSince:    getProp(page, "BIC Since",    "date"),
          submitted:   getProp(page, "Submitted",    "date"),
          reviewed:    getProp(page, "Reviewed",     "date"),
          revisionDue: getProp(page, "Revision Due", "date"),
          dropboxPath: getProp(page, "Dropbox Path", "url"),
          shareLink:   getProp(page, "Share Link",   "url"),
          drawingIds,
          taskIds,
          blocked:     getProp(page, "Blocked",      "checkbox") ?? false,
          clientGrade: getProp(page, "Client Grade", "select"),
          dtNotified:  getProp(page, "DT Notified",  "checkbox") ?? false,
          hasComments,
          // The grades Log Status accepts for this one (sketches have their own outcomes)
          grades:      gradesFor(stage, drawingNo),
        };
      });

      res.json({ submissions });
    } catch (err) {
      console.error("GET /api/df/submissions", err);
      res.status(500).json({ error: err.message });
    }
  });

  // PATCH /api/df/submissions/:id/folder-link
  // Called by Make after it creates a Dropbox shared link for the Suffix/Rejected folder.
  // Writes the URL to Folder Link on this submission AND all siblings in the same folder
  // (same task + stage + DM action) so all drawings in a Suffix appear together in the
  // pending-notification queue once the folder is confirmed live.

  app.patch("/api/df/submissions/:id/folder-link", async (req, res) => {
    const { id } = req.params;
    const { folderLink } = req.body || {};
    if (!folderLink) return res.status(400).json({ ok: false, error: "Missing folderLink in body" });

    let submissionPage;
    try { submissionPage = await notion.pages.retrieve({ page_id: id }); }
    catch { return res.status(404).json({ ok: false, error: "Submission not found" }); }

    const stage    = getProp(submissionPage, "Stage",    "select");
    const dmAction = getProp(submissionPage, "DM Action","select");
    const taskIds  = getProp(submissionPage, "Item",     "relation");

    // Write to this submission first
    try {
      await notion.pages.update({ page_id: id, properties: {
        "Folder Link": { url: folderLink },
      }});
    } catch (err) {
      return res.status(500).json({ ok: false, error: "Notion update failed", detail: err.message });
    }

    // The fan-out that used to copy this link onto every sibling in the Suffix is gone.
    // It existed so the DT email would find a Folder Link on whichever row it rendered;
    // the email links the files now, so the copies bought nothing and cost one Notion
    // write per sibling on every approve and bounce. The endpoint still records the link
    // on the submission Make PATCHed, so Make needs no change and nothing 404s.
    console.log(`[folder-link] ${id} → ${folderLink}`);
    res.json({ ok: true, siblingsUpdated: 0 });
  });

  // POST /api/df/send-dt-emails
  // Groups all pending-notification submissions by DT, fires one webhook per DT
  // with the full list, then marks each submission DT Notified = true in Notion.

  app.post("/api/df/send-dt-emails", async (req, res) => {
    try {
      // Optional: scope to a specific selection from the cockpit (checkbox-selected cards).
      // Without this, the button processed every eligible submission regardless of what
      // was checked — checkboxes existed in the UI but nothing downstream read them.
      const { submissionIds } = req.body || {};
      const idFilter = Array.isArray(submissionIds) && submissionIds.length ? new Set(submissionIds) : null;

      const NOTIFIABLE_STATUSES = ["Approved", "Rejected", "Issued", "Graded"];
      let results = (await Promise.all(
        NOTIFIABLE_STATUSES.map((s) =>
          queryAll(notion, SUBMISSIONS_DB, {
            and: [
              { property: "Status",       select:   { equals: s     } },
              { property: "DT Notified",  checkbox: { equals: false } },
            ]
          })
        )
      )).flat();
      if (idFilter) results = results.filter((page) => idFilter.has(page.id));

      if (!results.length) {
        return res.json({ ok: true, emailsSent: 0, submissionsNotified: 0, message: "Nothing pending" });
      }

      // Resolve DT info + build per-submission data
      const enriched = await Promise.all(results.map(async (page) => {
        const title    = getProp(page, "Submission", "title");
        const stage    = getProp(page, "Stage",      "select");
        const status   = getProp(page, "Status",     "select");
        const dmAction = getProp(page, "DM Action",  "select");
        const dtIds    = getProp(page, "DT",         "relation");
        const rawPath  = getProp(page, "Dropbox Path", "url");
        // The DT gets a link to the FILE, not to its folder. A Dropbox shared link is bound
        // to the file itself, so it keeps working when the flow moves the PDF between
        // 01_Pending / 02_Rejected / 03_Ready For Issue / 04_Issued. Folder Link does not:
        // it was a snapshot of wherever the file sat when Make wrote it, so every drawing
        // from before the folder restructure mailed out a link to a folder that no longer
        // exists. That is the dead-link bug; this is the fix.
        const shareLink = getProp(page, "Share Link", "url");
        const { drawingNo } = parseSubmissionTitle(title, stage);
        const dt = await resolveDT(notion, dtIds);

        // Derive folder path and name
        const fullPath   = toFullDropboxPath(rawPath);
        // The DT needs the exact filename to find it in the folder — including the _R1/_R2
        // suffix bounce adds, since every project's files now sit in one folder per status.
        const fileName   = fullPath ? fullPath.split("/").pop() : null;
        const folderPath = fullPath ? fullPath.split("/").slice(0, -1).join("/") : null;
        const folderSegs = folderPath ? folderPath.split("/").filter(Boolean) : [];
        const folderName = folderSegs.slice(-2).join(" / ") || null;   // e.g. "24-367 / Approved"

        // Human-readable action label
        const actionLabel = (() => {
          if (dmAction === "Bounce")     return "Bounced — returned for revision";
          if (dmAction === "Approve")    return status === "Issued" ? "Issued to client" : "QA Approved";
          if (dmAction === "Log Status") return `Grade: ${getProp(page, "Client Grade", "select") ?? "—"}`;
          return dmAction ?? status;
        })();

        return {
          pageId:    page.id,
          dtName:    dt.name,
          dtEmail:   dt.email,
          folderPath,
          folderName,
          shareLink,
          fileName,
          drawingNo,
          stage,
          status,
          dmAction,
          actionLabel,
          qaRound:   getProp(page, "QA Round",     "number"),
          grade:     getProp(page, "Client Grade", "select"),
          reviewed:  getProp(page, "Reviewed",     "date"),
          // The DM reviews on the item's Sheet Wall board; the email links there for the comments
          itemId:    (getProp(page, "Item", "relation") || [])[0] || null,
        };
      }));

      // Group by DT → then by folder within each DT
      // Structure: byDT[dtEmail] = { dtName, dtEmail, folders: { folderKey: { folderName, folderLink, drawings[] } }, pageIds[] }
      const byDT = {};
      for (const item of enriched) {
        const dtKey = item.dtEmail || item.dtName || "unknown";
        if (!byDT[dtKey]) byDT[dtKey] = { dtName: item.dtName, dtEmail: item.dtEmail, folders: {}, pageIds: [] };

        // Folder key: use folderPath if available, else a per-action fallback key
        const folderKey = item.folderPath || `_no_folder_${item.dmAction}_${item.stage}`;
        if (!byDT[dtKey].folders[folderKey]) {
          byDT[dtKey].folders[folderKey] = {
            folderName:  item.folderName || null,
            folderPath:  item.folderPath || null,
            drawings:    [],
          };
        }
        byDT[dtKey].folders[folderKey].drawings.push({
          fileName:     item.fileName,
          drawingNo:    item.drawingNo,
          shareLink:    item.shareLink,
          stage:        item.stage,
          actionLabel:  item.actionLabel,
          qaRound:      item.qaRound,
          grade:        item.grade,
          itemId:       item.itemId,
        });
        byDT[dtKey].pageIds.push(item.pageId);
      }

      // (A folder-link borrow pass used to sit here, hunting a sibling submission with a
      // populated Folder Link whenever Make had not written one. Now that the email links
      // the file instead of its folder, there is nothing to borrow and nothing to go stale.)

      // Build the folders array for each DT group, with pre-rendered folderHtml
      // and a drawingsHtml block listing all drawings under that folder.
      // All HTML is built here — the Text Aggregator receives a single folderBlockHtml token.
      for (const group of Object.values(byDT)) {
        group.folderBlocks = Object.values(group.folders).map((folder) => {
          // The heading names the folder in text. It used to be the one hyperlink in the
          // email, which is exactly why a stale Folder Link broke the whole thing; the links
          // now live on the filenames below, one per file, and cannot rot.
          const linkHtml = folder.folderName
            ? `<strong>${folder.folderName}</strong>`
            : "<em>No folder</em>";

          // Column 1 is the file as it is named in that folder (bounced files keep their
          // _R#), linked straight to the PDF, with the drawing number underneath for
          // scanning. A row with no Share Link degrades to plain text rather than a dead
          // anchor — the DT can still find it by name in the folder named above.
          const drawingRows = folder.drawings.map((d) => {
            const nameText = d.fileName || d.drawingNo || "—";
            const nameCell = d.shareLink
              ? `<a href="${d.shareLink}" style="color:#4f7fff;font-weight:600;text-decoration:none;"><code style="font-size:12px;">${nameText}</code></a>`
              : `<code style="font-size:12px;">${nameText}</code>`;
            return `<tr>
              <td style="padding:4px 8px;color:#333;">
                ${nameCell}
                ${d.fileName && d.drawingNo ? `<div style="font-size:11px;color:#888;">${d.drawingNo}</div>` : ""}
                ${d.itemId && (d.actionLabel.startsWith("Bounced") || d.actionLabel === "QA Approved")
                  ? `<div style="font-size:11px;margin-top:2px;"><a href="${sheetWallItemUrl(d.itemId)}" style="color:#3b5bdb;">See the DM's comments on the Sheet Wall</a></div>` : ""}
              </td>
              <td style="padding:4px 8px;color:#555;">${d.stage}</td>
              <td style="padding:4px 8px;color:#555;">${d.actionLabel}</td>
            </tr>`;
          }).join("");

          // Instruction row — derive from the first drawing's actionLabel (all drawings in a folder share the same action)
          const firstAction = folder.drawings[0]?.actionLabel ?? "";
          // Named folders, not "the folder link above" — the heading is no longer a link.
          const projectFolder = (folder.folderName || "").split(" / ")[0] || "the project";
          const instruction = firstAction === "QA Approved"
            ? `Click a filename above to open the approved PDF. Upload the DWGs (and any other approved files) to <code>${projectFolder}/03_Ready For Issue</code>, keeping the filename exactly as listed and dropping only a <code>_R1</code>/<code>_R2</code> suffix if the drawing was bounced along the way.`
            : firstAction.startsWith("Bounced")
              ? `The DM's comments are on the Sheet Wall (the link under each drawing). Revise to them and upload the revised PDF to <code>${projectFolder}/01_Pending</code>, named {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}.pdf (no _R# suffix).`
              : null;
          const instructionRow = instruction
            ? `<tr><td colspan="3" style="padding:4px 8px 10px;font-size:12px;color:#888;font-style:italic;">${instruction}</td></tr>`
            : "";

          return {
            folderHtml: linkHtml,
            drawingsHtml: drawingRows + instructionRow,
            drawingCount: folder.drawings.length,
          };
        });
      }

      // Fire one webhook per DT — awaited so we can log Make's response status
      let emailsSent = 0;
      const webhookResults = [];
      const webhookUrl = process.env.MAKE_ACTIONS_WEBHOOK;

      console.log(`[send-dt-emails] Webhook URL: ${webhookUrl ? webhookUrl.slice(0, 60) + "…" : "NOT SET"}`);
      console.log(`[send-dt-emails] DT groups: ${Object.keys(byDT).join(", ") || "none"}`);

      for (const group of Object.values(byDT)) {
        if (!group.dtEmail) {
          console.warn(`[send-dt-emails] Skipping DT "${group.dtName}" — no email address resolved`);
          webhookResults.push({ dtName: group.dtName, skipped: true, reason: "no email" });
          continue;
        }
        // Total drawing count across all folder groups for this DT
        const totalCount = group.folderBlocks.reduce((n, b) => n + b.drawingCount, 0);
        const payload = {
          action:       "dt-summary",
          dtName:       group.dtName,
          dtEmail:      group.dtEmail,
          folderBlocks: group.folderBlocks,  // array of { folderHtml, drawingsHtml, drawingCount }
          count:        totalCount,
        };
        console.log(`[send-dt-emails] Firing webhook → ${group.dtEmail} (${group.pageIds.length} submission(s))`);
        try {
          const r = await fetch(webhookUrl, {
            method:  "POST",
            headers: { "Content-Type": "application/json" },
            body:    JSON.stringify(payload),
          });
          const responseText = await r.text().catch(() => "");
          console.log(`[send-dt-emails] Make response: ${r.status} — "${responseText}"`);
          webhookResults.push({ dtEmail: group.dtEmail, status: r.status, response: responseText, ok: r.ok });
          if (r.ok) emailsSent++;
        } catch (err) {
          console.error(`[send-dt-emails] Webhook POST failed for ${group.dtEmail}:`, err.message);
          webhookResults.push({ dtEmail: group.dtEmail, error: err.message });
        }
      }

      // Mark all included submissions as DT Notified = true
      const allPageIds = Object.values(byDT).flatMap((g) => g.pageIds);
      await Promise.all(allPageIds.map((pid) =>
        notion.pages.update({ page_id: pid, properties: {
          "DT Notified": { checkbox: true },
        }}).catch((e) => console.warn(`[send-dt-emails] Notion update failed ${pid}:`, e.message))
      ));

      console.log(`[send-dt-emails] Done — ${emailsSent} webhook(s) accepted, ${allPageIds.length} submission(s) marked notified`);
      res.json({ ok: true, emailsSent, submissionsNotified: allPageIds.length, webhookResults });
    } catch (err) {
      console.error("[send-dt-emails]", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/df/send-grade-emails
  // Groups all Graded + DT Notified=false submissions by DT, fires one grade-summary
  // webhook per DT, then sets BIC→DT and DT Notified=true on each submission.

  app.post("/api/df/send-grade-emails", async (req, res) => {
    try {
      // Optional: scope to a specific selection from the cockpit (checkbox-selected cards).
      // Without this, the button processed every eligible submission regardless of what
      // was checked — checkboxes existed in the UI but nothing downstream read them.
      const { submissionIds } = req.body || {};
      const idFilter = Array.isArray(submissionIds) && submissionIds.length ? new Set(submissionIds) : null;

      let results = await queryAll(notion, SUBMISSIONS_DB, {
        and: [
          { property: "Status",      select:   { equals: "Graded" } },
          { property: "DT Notified", checkbox: { equals: false    } },
        ],
      });
      if (idFilter) results = results.filter((page) => idFilter.has(page.id));

      if (!results.length) {
        return res.json({ ok: true, emailsSent: 0, submissionsNotified: 0, message: "Nothing pending" });
      }

      const enriched = await Promise.all(results.map(async (page) => {
        const title      = getProp(page, "Submission",   "title");
        const stage      = getProp(page, "Stage",        "select");
        const grade      = getProp(page, "Client Grade", "select") ?? "—";
        const revision   = getProp(page, "Revision",     "select") ?? "";
        const reviewed   = getProp(page, "Reviewed",     "date");
        const dtIds      = getProp(page, "DT",           "relation");
        const drawingIds = getProp(page, "Drawing",      "relation");
        const rawPath    = getProp(page, "Dropbox Path", "url");

        const { drawingNo } = parseSubmissionTitle(title, stage);
        const dt = await resolveDT(notion, dtIds);

        // Where the DT finds the returned file:
        //   A4.5/PRD Rejected → {ProjectNo}/05_Client Comments/ (moved there at Log Status)
        //   A4.5/PRD Approved → {ProjectNo}/06_Signed Off/ (if the PDF was moved there at Log Status)
        //   S4/S5 etc.       → the Reviewed/ folder the client comment PDFs were moved into
        //   otherwise        → no file (e.g. graded without client comments)
        let returnFolder = null, returnKind = null;
        if (movesPdfOnGrade(stage)) {
          if (grade === "Rejected") { returnFolder = gradeReturnsFolder(rawPath); returnKind = "grade-returns"; }
          if (grade === "Approved") {
            const segs = (toFullDropboxPath(rawPath) || "").split("/");
            if (isFolder(segs[segs.length - 2], FOLDER.SIGNED_OFF)) {
              returnFolder = segs.slice(0, -1).join("/"); returnKind = "signed-off";
            }
          }
        } else {
          const reviewedPath = readPathList(page, "Comment Paths").find((p) => /\/reviewed\//i.test(p));
          if (reviewedPath) {
            returnFolder = toFullDropboxPath(reviewedPath).split("/").slice(0, -1).join("/");
            returnKind   = "reviewed";
          }
        }

        // Comment Paths has already been rewritten to the Reviewed/ paths by log-status, so
        // these are the names as they now stand in Dropbox, not as the client sent them.
        const returnFiles = returnKind === "reviewed"
          ? readPathList(page, "Comment Paths")
              .filter((pth) => /\/reviewed\//i.test(pth))
              .map((pth) => pth.split("/").pop())
              .filter(Boolean)
          : returnKind
            ? [(toFullDropboxPath(rawPath) || "").split("/").pop()].filter(Boolean)
            : [];

        // Action label based on grade and revision
        const isProductionRev = revision.toUpperCase().startsWith("C");
        const action = isQaRejected(grade)
          ? "Rejected by the client's document control — correct the drawing and resubmit"
          : usesSketchOutcomes(stage, drawingNo)
            ? (grade === S3_REVISE
                ? "Update the sketch to the coordination comments and resubmit"
                : "Coordination closed — no further action")
          : grade === "C"
          ? "Review this drawing with the DM — do not revise independently"
          : grade === "NA"
            ? "Not applicable — no action required"
            : grade === "Rejected"
              ? "Revise to the returned comments and resubmit"
              : grade === "Approved" && movesPdfOnGrade(stage)
                ? "Approved — proceed with production"
                // Grade A is the client accepting the drawing as issued — no mark-ups came
                // back, so there is nothing to revise. Only B asks for the next revision.
                : grade === "A"
                  ? "Accepted as issued — no revision required"
                  : isProductionRev
                    ? "Update drawings for production"
                    : "Update to next revision";

        // Completion date: return date + revision days from Projects DB
        // Falls back to today if "Reviewed" was never set on this submission (there is no
        // separate "graded date" property — this previously referenced an undefined
        // `gradedAt` variable, which threw inside Promise.all and 500'd the whole batch
        // whenever any pending submission was missing a Reviewed date).
        // log-status stored this when it graded the drawing, so prefer it: the DT and the
        // cockpit then quote the same date, and most rows skip the drawing→item→project
        // walk entirely. Older rows graded before Revision Due existed still compute.
        const returnDate     = reviewed || now();
        const storedRevDue   = getProp(page, "Revision Due", "date");
        const revisionDays   = storedRevDue ? null : await getRevisionDays(notion, drawingIds);
        const completionDate = storedRevDue || addWorkingDays(returnDate, revisionDays);

        return {
          pageId: page.id,
          dtName: dt.name,
          dtEmail: dt.email,
          returnFolder,
          returnKind,
          drawingNo,
          // The exact file(s) the DT has to open, named in full. NOT a link to the drawing's
          // own PDF — that is the original they submitted, with none of the client's mark-up
          // on it, so linking it sends them to the wrong document. For a reviewed set these
          // are the R_-prefixed comment PDFs; for an A4.5/PRD return it is the renamed PDF
          // that log-status moved into 05_Client Comments.
          returnFiles,
          stage,
          grade,
          revision,
          action,
          // The note the DM typed when grading. When the client sent words instead of a
          // marked-up PDF this is the only thing telling the DT what to change, so it
          // travels with the row rather than sitting unseen in Notion.
          comment: getProp(page, "Grade Comment", "rich_text") || null,
          returnDate,
          completionDate,
          revisionDays,
          drawingIds,
          itemId: (getProp(page, "Item", "relation") || [])[0] || null,
        };
      }));

      // Group by DT → by the folder the returned files are in
      const byDT = {};
      for (const item of enriched) {
        const dtKey = item.dtEmail || item.dtName || "unknown";
        if (!byDT[dtKey]) byDT[dtKey] = { dtName: item.dtName, dtEmail: item.dtEmail, buckets: {}, pageIds: [] };
        const bucketKey = item.returnFolder || "_no_file";
        if (!byDT[dtKey].buckets[bucketKey]) {
          byDT[dtKey].buckets[bucketKey] = { returnFolder: item.returnFolder, returnKind: item.returnKind, drawings: [] };
        }
        byDT[dtKey].buckets[bucketKey].drawings.push(item);
        byDT[dtKey].pageIds.push(item.pageId);
      }

      // Build folderBlocks per DT (matches dt-summary email structure)
      for (const group of Object.values(byDT)) {
        group.folderBlocks = Object.values(group.buckets).map((bucket) => {
          const shortFolder = bucket.returnFolder
            ? toShortDropboxPath(bucket.returnFolder).replace(/^Drawing Submissions\//i, "")
            : null;
          const folderHtml  = shortFolder ? `<strong>${shortFolder}</strong>` : "<strong>No return file</strong>";

          // The filename under each drawing number is the file to open, in the folder named
          // above. No hyperlink: the only link we could mint here pointed at the drawing's
          // own PDF, which carries none of the client's mark-up.
          const note = bucket.returnKind === "grade-returns"
            ? "Open the file named under each drawing number, in the folder above."
            : bucket.returnKind === "signed-off"
            ? "Signed-off C01 drawings — filename unchanged, in the folder above."
            : bucket.returnKind === "reviewed"
              ? "Open the file named under each drawing number, in the folder above. These are the client's mark-ups, prefixed <code>R_</code> once reviewed."
              : "No marked-up file for these — see the grade and action.";
          const filenameFormatNote =
            `<tr><td colspan="6" style="padding:4px 8px 10px;font-size:11px;color:#888;font-style:italic;">${note}</td></tr>`;

          const drawingRows = bucket.drawings.map((d) =>
            `<tr>
              <td style="padding:4px 8px;color:#333;">${d.drawingNo || "—"}${
                (d.returnFiles || []).map((f) =>
                  `<div style="font-size:11px;color:#888;font-family:monospace;">${escapeHtml(f)}</div>`
                ).join("")}${d.itemId
                ? `<div style="font-size:11px;margin-top:2px;"><a href="${sheetWallItemUrl(d.itemId)}" style="color:#3b5bdb;">See the DM's markups on the Sheet Wall</a></div>`
                : ""}</td>
              <td style="padding:4px 8px;color:#555;">${d.stage}</td>
              <td style="padding:4px 8px;color:#555;">${d.revision}</td>
              <td style="padding:4px 8px;font-weight:600;color:#333;">${d.grade}</td>
              <td style="padding:4px 8px;color:#555;">${d.action}${d.comment
                ? `<div style="margin-top:4px;padding:4px 8px;border-left:2px solid #d0d0d0;color:#333;font-size:12px;">${escapeHtml(d.comment)}</div>`
                : ""}</td>
              <td style="padding:4px 8px;color:#555;">${d.completionDate}</td>
            </tr>`
          ).join("") + filenameFormatNote;

          return {
            folderHtml,
            drawingsHtml: drawingRows,
            drawingCount: bucket.drawings.length,
          };
        });
      }

      // Fire one webhook per DT
      let emailsSent = 0;
      const webhookResults = [];
      const webhookUrl = process.env.MAKE_ACTIONS_WEBHOOK;

      for (const group of Object.values(byDT)) {
        if (!group.dtEmail) {
          console.warn(`[send-grade-emails] Skipping DT "${group.dtName}" — no email`);
          webhookResults.push({ dtName: group.dtName, skipped: true, reason: "no email" });
          continue;
        }
        const totalCount = group.folderBlocks.reduce((n, b) => n + b.drawingCount, 0);
        const payload = {
          action:       "grade-summary",
          dtName:       group.dtName,
          dtEmail:      group.dtEmail,
          folderBlocks: group.folderBlocks,
          count:        totalCount,
        };
        try {
          const r = await fetch(webhookUrl, {
            method:  "POST",
            headers: { "Content-Type": "application/json" },
            body:    JSON.stringify(payload),
          });
          const responseText = await r.text().catch(() => "");
          webhookResults.push({ dtEmail: group.dtEmail, status: r.status, ok: r.ok });
          if (r.ok) emailsSent++;
        } catch (err) {
          console.error(`[send-grade-emails] Webhook failed for ${group.dtEmail}:`, err.message);
          webhookResults.push({ dtEmail: group.dtEmail, error: err.message });
        }
      }

      // Mark notified: BIC → DT, DT Notified → true
      const allPageIds = Object.values(byDT).flatMap((g) => g.pageIds);
      const notifiedAt = now();
      await Promise.all(allPageIds.map((pid) =>
        notion.pages.update({ page_id: pid, properties: {
          "DT Notified":   { checkbox: true                    },
          "Ball In Court": { select:   { name: "DT"           } },
          "BIC Since":     { date:     { start: notifiedAt    } },
        }}).catch((e) => console.warn(`[send-grade-emails] Notion update failed ${pid}:`, e.message))
      ));

      // A4.5's and PRD's Drawing Status is finalized here, at the same moment Ball In Court
      // above actually flips to DT. Rejected → DT Review for both (the drawing starts its
      // submission journey again at the next revision). Approved differs by stage:
      //   A4.5 → Production Updates — contractor has signed off, DT now draws the PRD set
      //   PRD  → Schedule — factory has signed off, the item is scheduled for production
      //                     (procurement / production supporting docs), then As Built Updates
      // Every other stage already got its Drawing Status written immediately at log-status.
      // Only the stages that deferred their status reach here (see log-status). A QA
      // rejection never defers, so it is already DT Review by this point.
      // Approved: A4.5 → Schedule (signed off; the Production tab decides what happens
      // next), PRD → In Production (factory / supplier signed the sketch off; no as-built).
      const gradeDrawingStatus = (stage, grade) =>
        grade !== "Approved" ? "DT Review"
        : stage === "PRD"    ? "In Production"
        : "Schedule";
      await Promise.all(
        enriched
          .filter((item) => movesPdfOnGrade(item.stage))
          .flatMap((item) => (item.drawingIds || []).map((drawingId) =>
            notion.pages.update({ page_id: drawingId, properties: {
              "Drawing Status": { select: { name: gradeDrawingStatus(item.stage, item.grade) } },
            }}).catch((e) => console.warn(`[send-grade-emails] ${item.stage} MDS update failed ${drawingId}:`, e.message))
          ))
      );

      console.log(`[send-grade-emails] Done — ${emailsSent} webhook(s), ${allPageIds.length} submission(s) notified`);
      res.json({ ok: true, emailsSent, submissionsNotified: allPageIds.length, webhookResults });
    } catch (err) {
      console.error("[send-grade-emails]", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/df/submissions/:id/hold
  // Reads/writes the Blocked checkbox on a submission. The `DM Action` transition
  // (→ Unblock while held, reverting to its original state when cleared) is driven by a
  // Notion automation off the Blocked property — so it is intentionally NOT written here.
  //
  // blocked=true  → put on hold.
  // blocked=false → unblock ("coordinate the hold items"): hand the drawing back to the DT,
  //                 roll the related MDS drawing(s) status forward (Approval Updates, or
  //                 Production Updates for C-revisions) and clear Hold Notes.

  app.patch("/api/df/submissions/:id/hold", async (req, res) => {
    const { id } = req.params;
    const { blocked } = req.body;   // boolean
    try {
      const subProps = { "Blocked": { checkbox: !!blocked } };
      // On unblock, hand back to the DT.
      if (!blocked) subProps["Ball In Court"] = { select: { name: "DT" } };
      await notion.pages.update({ page_id: id, properties: subProps });

      // On unblock, roll the related MDS drawing(s) forward and clear Hold Notes.
      if (!blocked) {
        const submissionPage = await notion.pages.retrieve({ page_id: id });
        const drawingIds = getProp(submissionPage, "Drawing", "relation") || [];
        const revision   = getProp(submissionPage, "Revision", "select") ?? "";
        const nextStatus = revision.toUpperCase().startsWith("C") ? "Production Updates" : "Approval Updates";
        for (const drawingId of drawingIds) {
          try {
            await notion.pages.update({ page_id: drawingId, properties: {
              "Drawing Status": { select: { name: nextStatus } },
              "Hold Notes":     { rich_text: [] },
            }});
          } catch (err) {
            console.warn(`[hold:unblock] MDS update failed for ${drawingId}:`, err.message);
          }
        }
      }

      res.json({ ok: true, blocked: !!blocked });
    } catch (err) {
      console.error("[hold]", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── Production tab: where each signed-off drawing is (MDS Production Stage) ──────────
  // GET  /api/df/production-stages → { stages: { <drawingId>: { stage, log } } }
  //      Only drawings with a Production Stage set, one MDS query.
  // POST /api/df/drawings/:drawingId/production { to }
  //      to = a Production Stage ("Awaiting Supply Drawings" | "To Be Scheduled" |
  //      "In Production" | "Awaiting Install" | "Awaiting As Built" | "Complete"), or "back".
  //      Writes Production Stage and the matching Drawing Status, and appends one line to
  //      Production Log. Scheduled (To Be Scheduled → In Production) needs { woDate }: it
  //      writes the drawing's Schedule Production (Actual) and the item's WO Raised.
  //      "back" undoes the last line: stage, Drawing Status and any dates it wrote (WO
  //      Raised goes back to what it was).
  // POST /api/df/items/:itemId/route { route } — the item's Contract Route (blank clears).
  const PRODUCTION_STAGES = ["Awaiting Supply Drawings", "To Be Scheduled", "In Production", "Awaiting Install", "Awaiting As Built", "Complete"];
  const CONTRACT_ROUTES = ["In-house", "Supply Only", "Supply & Install", "Install Only"];
  const STAGE_DRAWING_STATUS = {
    "Awaiting Supply Drawings": "Schedule", "To Be Scheduled": "Schedule", "Awaiting Install": "Schedule",
    "In Production": "In Production", "Awaiting As Built": "As Built Updates", "Complete": "Complete",
  };
  const isIsoDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
  const logLines = (log) => String(log || "").split("\n").map((l) => l.trim()).filter(Boolean);

  app.get("/api/df/production-stages", async (req, res) => {
    try {
      const pages = await queryAll(notion, DRAWINGS_DB, { property: "Production Stage", select: { is_not_empty: true } });
      const stages = {};
      for (const p of pages) stages[p.id] = { stage: getProp(p, "Production Stage", "select"), log: getProp(p, "Production Log", "rich_text") };
      // Contract Route per item; a failed lookup only loses the route chips.
      const routes = {};
      try {
        for (const p of await queryAll(notion, TASKS_DB, { property: "Contract Route", select: { is_not_empty: true } }))
          routes[p.id] = getProp(p, "Contract Route", "select");
      } catch (err) { console.warn("[production-stages] routes:", err.message); }
      res.json({ stages, routes });
    } catch (err) {
      console.error("[production-stages]", err.message);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/df/drawings/:drawingId/production", async (req, res) => {
    const { drawingId } = req.params;
    const to = req.body?.to;
    if (to !== "back" && !PRODUCTION_STAGES.includes(to)) return res.status(400).json({ ok: false, error: `Unknown stage: ${to}` });
    try {
      const dwg   = await notion.pages.retrieve({ page_id: drawingId });
      const from  = getProp(dwg, "Production Stage", "select") || null;
      const lines = logLines(getProp(dwg, "Production Log", "rich_text"));
      const props = {};
      const today = now();

      if (to === "back") {
        const last = lines.pop();
        if (!last) return res.status(400).json({ ok: false, error: "Nothing to move back" });
        // "2026-11-20 | To Be Scheduled → In Production | Drawing Status was: Schedule | set: Schedule Production, WO Raised"
        const parts  = last.split("|").map((x) => x.trim());
        const prev   = (parts[1] || "").split("→")[0].trim();
        const was    = (parts[2] || "").replace(/^Drawing Status was:\s*/, "").trim();
        const set    = (parts[3] || "").replace(/^set:\s*/, "").split(",").map((x) => x.trim()).filter(Boolean);
        props["Production Stage"] = { select: prev && prev !== "—" ? { name: prev } : null };
        props["Drawing Status"]   = { select: was && was !== "blank" ? { name: was } : null };
        props["Production Log"]   = { rich_text: lines.length ? [{ text: { content: lines.join("\n") } }] : [] };
        if (set.includes("Schedule Production")) props["Schedule Production (Actual)"] = { date: null };
        await notion.pages.update({ page_id: drawingId, properties: props });
        const wo = set.find((x) => x.startsWith("WO Raised"));
        if (wo) {
          const prevWo = (wo.match(/was ([0-9-]+)/) || [])[1] || null;
          for (const itemId of getProp(dwg, "Item", "relation") || []) {
            await notion.pages.update({ page_id: itemId, properties: { "WO Raised": { date: prevWo ? { start: prevWo } : null } } })
              .catch((e) => console.warn(`[production:back] item ${itemId}:`, e.message));
          }
        }
        return res.json({ ok: true, stage: prev && prev !== "—" ? prev : null });
      }

      const was = getProp(dwg, "Drawing Status", "select") || "blank";
      const wrote = [];
      props["Production Stage"] = { select: { name: to } };
      props["Drawing Status"]   = { select: { name: STAGE_DRAWING_STATUS[to] } };
      // Scheduled: from To be scheduled, or straight from Awaiting supply drawings once the
      // supply drawings are all signed off (the board shows those in To be scheduled).
      if (to === "In Production" && (from === "To Be Scheduled" || from === "Awaiting Supply Drawings")) {
        const woDate = req.body?.woDate;
        if (!isIsoDate(woDate)) return res.status(400).json({ ok: false, error: "Scheduled needs the date the WO was raised (woDate, YYYY-MM-DD)" });
        props["Schedule Production (Actual)"] = { date: { start: woDate } };
        wrote.push("Schedule Production");
        for (const itemId of getProp(dwg, "Item", "relation") || []) {
          try {
            const item = await notion.pages.retrieve({ page_id: itemId });
            const prevWo = getProp(item, "WO Raised", "date");
            if (prevWo !== woDate) {
              await notion.pages.update({ page_id: itemId, properties: { "WO Raised": { date: { start: woDate } } } });
              wrote.push(`WO Raised (was ${prevWo || "blank"})`);
            }
          } catch (e) { console.warn(`[production] WO Raised on ${itemId}:`, e.message); }
        }
      }
      lines.push(`${today} | ${from || "—"} → ${to} | Drawing Status was: ${was} | set: ${wrote.join(", ")}`);
      props["Production Log"] = { rich_text: [{ text: { content: lines.join("\n").slice(-1900) } }] };
      await notion.pages.update({ page_id: drawingId, properties: props });
      res.json({ ok: true, stage: to, wrote });
    } catch (err) {
      console.error("[production]", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/df/items/:itemId/route", async (req, res) => {
    const route = req.body?.route || null;
    if (route && !CONTRACT_ROUTES.includes(route)) return res.status(400).json({ ok: false, error: `Unknown route: ${route}` });
    try {
      await notion.pages.update({ page_id: req.params.itemId, properties: { "Contract Route": { select: route ? { name: route } : null } } });
      res.json({ ok: true, route });
    } catch (err) {
      console.error("[route]", err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/df/scan-comments
  // On-demand client-comment ingest. The DM uploads marked-up PDFs into the Dropbox
  // `Client Comments/` folders, then clicks the cockpit trigger. This fires the Make
  // "cr-ingest" action, which lists those folders, and for each new file POSTs to
  // /api/df/cr-ingest (below) to populate Notion. The file is NOT renamed at this point —
  // the filename only changes once a human has actually reviewed it. Re-running this scan is
  // safe: /api/df/cr-ingest dedupes by checking whether the filename is already recorded in
  // Notion's {Stage} Comments field, independent of any `R_` prefix on disk. Replaces continuous
  // folder-watching (saves Make credits).

  // POST /api/df/sort-comment-inbox — sort every project's 00_Inbox now (also runs before each
  // scheduled scan). Returns what was renamed and what went to Check.
  // Tidy 05_Client Comments: GET shows what would move to Reviewed (nothing changes); POST does it,
  // in the background function when deployed (it can take a few minutes), else right here
  app.get("/api/df/tidy-client-comments", async (req, res) => {
    try {
      // ?run=yes from the address bar does it (in the background); without it, it only shows the plan
      if (req.query?.run === "yes" && process.env.URL) {
        const r = await fetch(`${process.env.URL}/.netlify/functions/sort-inbox-background`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task: "tidy" }) });
        return res.json({ ok: r.status === 202, started: r.status === 202, note: "Running in the background: a notification in the cockpit says what moved when it's done." });
      }
      const plan = await planTidyComments(notion);
      const list = (xs) => (xs || []).map(({ file, project, why, reason }) => ({ project, file, ...(why ? { why } : {}), ...(reason ? { reason } : {}) }));
      res.json({ ok: true, dryRun: true, toMove: (plan.move || []).length, toKeep: (plan.keep || []).length, move: list(plan.move), keep: list(plan.keep), skip: list(plan.skip) });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });
  app.post("/api/df/tidy-client-comments", async (req, res) => {
    try {
      if (process.env.URL) {
        const r = await fetch(`${process.env.URL}/.netlify/functions/sort-inbox-background`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task: "tidy" }) });
        return res.json({ ok: r.status === 202, background: true });
      }
      res.json({ ok: true, ...(await runTidyComments(notion, 8000)) });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/df/sort-comment-inbox", async (req, res) => {
    try { res.json({ ok: true, ...(await sortCommentInbox(notion, { maxMerged: 1, budgetMs: 7000 })) }); }
    catch (err) { console.error("[sort-comment-inbox]", err); res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/df/scan-comments", async (req, res) => {
    // Sort the inboxes first, so their files are in place in 05_Client Comments
    let inbox = null;
    try { inbox = await sortCommentInbox(notion, { maxMerged: 1, budgetMs: 6000 }); } catch (err) { console.warn("[scan-comments] inbox sort failed:", err.message); }
    // Drawing Flow reads 05_Client Comments itself (in the background function when deployed: it
    // can take a minute); Make's scan is only the fallback when Drawing Flow has no Dropbox access
    if (process.env.DROPBOX_APP_KEY && process.env.URL) {
      try {
        const r = await fetch(`${process.env.URL}/.netlify/functions/sort-inbox-background`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task: "scan" }) });
        return res.json({ ok: r.status === 202, inbox, scan: "started", note: "Comments are being logged in the background: the cards move in a minute or two." });
      } catch (err) { console.warn("[scan-comments] background scan failed to start:", err.message); }
    }
    if (process.env.DROPBOX_APP_KEY) return res.json({ ok: true, inbox, scan: await scanClientComments(notion, { timeLeft: () => 8000 }) });
    const webhookUrl = process.env.MAKE_CR_INGEST_WEBHOOK || process.env.MAKE_ACTIONS_WEBHOOK;
    if (!webhookUrl) return res.status(500).json({ ok: false, error: "MAKE_CR_INGEST_WEBHOOK / MAKE_ACTIONS_WEBHOOK env var not set" });
    await fireWebhook(webhookUrl, { action: "cr-ingest", requestedAt: now() });
    res.json({ ok: true, inbox });
  });

  // POST /api/df/cr-ingest
  // Called by the Make cr-ingest scenario (Scenario 3) once per client-comment PDF found in a
  // Client Comments/ folder. Body: { filePath | dropboxPath, shareLink, filename }
  //
  // Filename: {YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo}.pdf  — stage (and rev) from the name
  //           {Commenter}_{YYMMDD}_{DrawingNo}_{Rev}.pdf                  — older names still work
  // Folder:   {ProjectNo}/05_Client Comments/         (stage from the filename, else the Issued submission)
  //           {ProjectNo}/{Stage}/Client Comments/    (legacy — stage from the folder)
  //
  // Effects:
  //   MDS drawing   → appends the file (hyperlinked) to `<stage> Comments` and the client to
  //                   `<stage> Client Reviewers` (existing values preserved)
  //   Submission    → Ball In Court = DM, DM Action = "Review Comments" (drives the cockpit's
  //                   Review Client Comments column), and the file's Dropbox path is added to
  //                   `Comment Paths` so Log Status can move it to Reviewed/R_… afterwards.
  // The DM reviews the PDF in Drawboard (synced back in place), then grades in the Hub.

  app.post("/api/df/cr-ingest", makeCrIngest(notion));

  // POST /api/df/test-webhook
  // Diagnostic endpoint — fires a minimal dt-summary test payload to MAKE_ACTIONS_WEBHOOK
  // and returns Make's raw response. Use to confirm the webhook URL and Make route are working
  // independently of real submission data.
  // Usage: POST /api/df/test-webhook   (no body required)

  app.post("/api/df/test-webhook", async (req, res) => {
    const webhookUrl = process.env.MAKE_ACTIONS_WEBHOOK;
    if (!webhookUrl) return res.status(500).json({ ok: false, error: "MAKE_ACTIONS_WEBHOOK env var not set" });

    const testPayload = {
      action:       "dt-summary",
      dtName:       req.body?.testName  || "Test DT",
      dtEmail:      req.body?.testEmail || "test@example.com",
      folderBlocks: [
        {
          folderHtml:   "<strong>24-367 / 03_Ready For Issue</strong>",
          drawingsHtml: "<tr><td style=\"padding:4px 8px;color:#333;\">A-101</td><td style=\"padding:4px 8px;color:#555;\">S4</td><td style=\"padding:4px 8px;color:#555;\">QA Approved</td></tr><tr><td style=\"padding:4px 8px;color:#333;\">A-102</td><td style=\"padding:4px 8px;color:#555;\">S4</td><td style=\"padding:4px 8px;color:#555;\">QA Approved</td></tr>",
          drawingCount: 2,
        },
        {
          folderHtml:   "<strong>24-367 / 02_Rejected</strong>",
          drawingsHtml: "<tr><td style=\"padding:4px 8px;color:#333;\">A-103</td><td style=\"padding:4px 8px;color:#555;\">S5</td><td style=\"padding:4px 8px;color:#555;\">Bounced — returned for revision</td></tr>",
          drawingCount: 1,
        },
      ],
      count: 3,
    };

    try {
      console.log(`[test-webhook] Firing test payload to ${webhookUrl.slice(0, 60)}…`);
      const r = await fetch(webhookUrl, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify(testPayload),
      });
      const responseText = await r.text().catch(() => "");
      console.log(`[test-webhook] Make response: ${r.status} — "${responseText}"`);
      res.json({ ok: r.ok, status: r.status, makeResponse: responseText, payloadSent: testPayload });
    } catch (err) {
      console.error("[test-webhook]", err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/df/submissions/:id/approve
  // DM passes QA review — moves to "Approved", DT gets instructions to produce PDF+DWG.
  // Dropbox move fires (PDF out of /Pending/). MDS updates happen at /issue instead.

  app.patch("/api/df/submissions/:id/approve", async (req, res) => {
    const { id } = req.params;
    let submissionPage;
    try { submissionPage = await notion.pages.retrieve({ page_id: id }); }
    catch { return res.status(404).json({ ok: false, error: "Submission not found" }); }

    const stage      = getProp(submissionPage, "Stage",        "select");
    const rawPath    = getProp(submissionPage, "Dropbox Path", "url");
    const reviewedAt = now();

    if (!VALID_STAGES.includes(stage)) return res.status(400).json({ ok: false, error: `Unknown stage: ${stage}` });
    const currentStatus = getProp(submissionPage, "Status", "select");
    if (currentStatus !== "Submitted") {
      return res.status(409).json({ ok: false, error: `Only Submitted drawings can be approved (this one is ${currentStatus})` });
    }

    // The file Make moves is whatever sits at the Pending path — i.e. the Drawboard-marked
    // copy, provided Drawboard has synced before Approve is clicked.
    const dropboxMove = computeDropboxMove(rawPath, "approve", null);

    try {
      await notion.pages.update({ page_id: id, properties: {
        "Status":        { select: { name: "Approved" } },
        "DM Action":     { select: { name: "Approve"        } },
        "Reviewed":      { date:   { start: reviewedAt      } },
        "Ball In Court": { select: { name: "DT"             } },
        "BIC Since":     { date:   { start: reviewedAt      } },
        // Same awaited call as the status write (see /bounce for why).
        ...(dropboxMove ? { "Dropbox Path": { url: toShortDropboxPath(dropboxMove.to) } } : {}),
      }});
    } catch (err) {
      return res.status(500).json({ ok: false, error: "Submission update failed", detail: err.message });
    }
    await syncQaDrawingStatus(notion, await getDrawings(notion, submissionPage), "DT");   // DWGs to upload

    const submissionTitle = getProp(submissionPage, "Submission", "title");
    const dtIds           = getProp(submissionPage, "DT",         "relation");
    const taskIds         = getProp(submissionPage, "Item",        "relation");
    const dt              = await resolveDT(notion, dtIds);

    const { taskCode } = parseSubmissionTitle(submissionTitle, stage);
    const taskParts    = taskCode ? taskCode.split("-") : [];
    const projectNo    = taskParts.slice(0, -1).join("-");           // "24-367"
    const itemNo       = dropboxMove?.itemNo ?? taskParts[taskParts.length - 1]; // "022"
    const suffixRef    = projectNo && itemNo ? `${projectNo}-${itemNo}` : submissionTitle;
    // Approved drawings (and the DT's DWGs) live in the project's 03_Ready For Issue folder.
    const uploadPath   = dropboxMove?.toFolder
      ?? (projectNo ? `${DROPBOX_ROOT}/Drawing Submissions/${projectNo}/${FOLDER.READY_FOR_ISSUE}` : null);


    // Collect all drawing numbers approved so far in this suffix
    let approvedDrawingNos = [dropboxMove?.drawingNo].filter(Boolean);
    if (taskIds?.length) {
      try {
        const siblings = await notion.databases.query({
          database_id: SUBMISSIONS_DB,
          filter: {
            and: [
              { property: "Item",   relation: { contains: taskIds[0] } },
              { property: "Stage",  select:   { equals: stage        } },
              { property: "Status", select:   { equals: "Approved"   } },
            ]
          }
        });
        const siblingNos = siblings.results.map(page => {
          const t = getProp(page, "Submission", "title") ?? "";
          return parseSubmissionTitle(t, stage).drawingNo;
        }).filter(Boolean);
        // Merge with current drawing (Notion update may not be reflected yet)
        approvedDrawingNos = [...new Set([...siblingNos, ...(dropboxMove?.drawingNo ? [dropboxMove.drawingNo] : [])])];
      } catch (err) {
        console.warn("[approve] Drawing list lookup failed:", err.message);
      }
    }

    // Fire webhook so Make can: (1) move the file, (2) create shared link,
    // (3) POST the link back via /api/df/submissions/:id/folder-link.
    // Email is NOT sent here — handled by POST /api/df/send-dt-emails.
    await fireWebhook(process.env.MAKE_ACTIONS_WEBHOOK, {
      action:       "approve",
      submissionId: id,
      submissionTitle,
      stage,
      projectNo,
      itemNo,
      suffixRef,
      reviewedAt,
      approvedDrawingNos,
      suffixFolderPath: dropboxMove?.toFolder ?? null,   // now {ProjectNo}/Approved — name kept for the Make mapping
      ...(uploadPath  ? { uploadPath }  : {}),
      ...(dropboxMove ? { dropboxMove } : {}),
      dtName:  dt.name,
      dtEmail: dt.email,
    });

    const revision = getProp(submissionPage, "Revision", "select") ?? "";
    const approveDrawingNo = dropboxMove?.drawingNo ?? parseSubmissionTitle(submissionTitle, stage).drawingNo;
    await createActivityLogEntry(notion, {
      taskId: taskIds?.[0],
      source: "Drawing Flow",
      tag:    "#approved",
      author: "DM",
      entry:  `Drawing ${approveDrawingNo} Rev ${revision} approved by DM. Queued for issue.`,
    });

    // The DM decision this submission was queued for has been made — close the A&I row.
    await resolveActionRow(notion, getProp(submissionPage, "A&I Row", "rich_text"));

    console.log(`[approve] ${id} => Awaiting Issue (suffix ${suffixRef})`);
    res.json({ ok: true, reviewedAt, suffixRef, ...(dropboxMove ? { dropboxMove } : {}) });
  });

  // PATCH /api/df/submissions/:id/issue
  // DM has issued drawings to client externally — updates Notion + MDS, fires DT notification.

  app.patch("/api/df/submissions/:id/issue", async (req, res) => {
    const { id } = req.params;
    console.log(`[issue] retrieving page: ${id}`);
    let submissionPage;
    try { submissionPage = await notion.pages.retrieve({ page_id: id }); }
    catch (err) {
      console.error(`[issue] retrieve failed for ${id}:`, err?.status, err?.code, err?.message);
      return res.status(404).json({ ok: false, error: "Submission not found", detail: `${err?.code ?? ""}: ${err?.message ?? err}` });
    }

    // A drawing normally reaches Awaiting Issue when the DT uploads its DWGs. Some never
    // have any — an S3 coordination sketch goes to the architect as a PDF and that is the
    // whole deliverable — so those sit at Approved forever with the Issue button greyed
    // out. `force` is the DM saying there is nothing to wait for.
    const { force } = req.body || {};
    const currentStatus = getProp(submissionPage, "Status", "select");
    console.log(`[issue] page retrieved, status: ${currentStatus}${force ? " (forced)" : ""}`);
    const issuableFrom = force ? ["Awaiting Issue", "Approved"] : ["Awaiting Issue"];
    if (!issuableFrom.includes(currentStatus)) {
      return res.status(400).json({ ok: false,
        error: `Expected ${issuableFrom.join(" or ")}, got: ${currentStatus}` });
    }

    const stage         = getProp(submissionPage, "Stage",   "select");
    const drawingIds    = getProp(submissionPage, "Drawing", "relation");
    const stageMap      = STAGE_APPROVE_MAP[stage];
    const drawingStatus = STAGE_APPROVE_DRAWING_STATUS[stage];
    const bicValue      = STAGE_APPROVE_BIC[stage];
    const issuedDate    = now();
    const errors        = [];

    if (!stageMap) return res.status(400).json({ ok: false, error: `Unknown stage: ${stage}` });

    // Everything for this drawing moves 03_Ready For Issue/ → 04_Issued/, filenames unchanged:
    // the PDF (which Notion tracks) plus the DWGs and anything else the DT uploaded alongside it.
    // The PDF's new path is written in the same Notion call; Make matches the rest by drawing number.
    // `No Client Approval` on the MDS means the drawing goes to a supplier rather than out
    // for client approval. It does NOT mean the drawing is finished: issuing it is the
    // start of a wait, not the end of one, and the DM still needs to see where it sits —
    // out with the supplier, or back with comments. So the card stays on the board and is
    // closed off with Revise / No Action like any other sketch. What the flag changes is
    // who holds it: the ball goes to the Supplier instead of the stage's usual party.
    let noClientApproval = false;
    if (drawingIds?.[0]) {
      try {
        const dwg = await notion.pages.retrieve({ page_id: drawingIds[0] });
        noClientApproval = getProp(dwg, "No Client Approval", "checkbox") === true;
      } catch (err) {
        // Reading it failed, so fall through to the normal client route: leaving a drawing
        // in the queue is recoverable, closing one that still needs approval is not.
        console.warn(`[issue] could not read No Client Approval for ${drawingIds[0]}:`, err.message);
      }
    }
    const issueBIC = noClientApproval ? "Supplier" : bicValue;
    // "Client Review" would be a lie on a drawing that never went to the client. The MDS
    // now carries `With Supplier` for exactly this, so the schedule reads true on its own
    // rather than relying on Ball In Court to carry the distinction.
    const issueDrawingStatus = noClientApproval ? "With Supplier" : drawingStatus;

    const issueMove       = computeIssueMove(getProp(submissionPage, "Dropbox Path", "url"));
    const issueFilesHook  = process.env.MAKE_ISSUE_FILES_WEBHOOK;
    const issueDrawingNo  = parseSubmissionTitle(getProp(submissionPage, "Submission", "title"), stage).drawingNo;

    try {
      await notion.pages.update({ page_id: id, properties: {
        "Status":        { select: { name: "Issued"   } },
        "DM Action":     { select: { name: "Approve"   } },
        "Issued":        { date:   { start: issuedDate } },
        "Ball In Court": { select: { name: issueBIC    } },
        "BIC Since":     { date:   { start: issuedDate } },
        ...(issueMove ? { "Dropbox Path": { url: toShortDropboxPath(issueMove.to) } } : {}),
      }});
    } catch (err) {
      return res.status(500).json({ ok: false, error: "Submission update failed", detail: err.message });
    }

    // The client upload copy is made before Make moves the PDF out of Ready For Issue
    let clientCopy = null;
    const copy = wantsClientCopy(stage, noClientApproval) ? computeClientCopy(issueMove, issueDrawingNo) : null;
    if (copy) {
      try {
        if (await saveClientCopy(copy)) clientCopy = copy.to;
        else console.warn("[issue] Dropbox app settings not set — no 07_Client Upload copy");
      } catch (err) {
        console.warn(`[issue] 07_Client Upload copy failed for ${id}:`, err.message);
        errors.push(`Client upload copy: ${err.message}`);
      }
    }

    // Move the drawing's files to 04_Issued here, in one Dropbox request; Make only if that
    // isn't set up, or as a second try if Dropbox refused (Make re-lists the folder, so files
    // already moved are not moved twice).
    let issueFiles = null;
    if (issueMove && issueDrawingNo) {
      try {
        issueFiles = await moveIssuedFiles({ fromFolder: issueMove.from.split("/").slice(0, -1).join("/"), toFolder: issueMove.toFolder, drawingNo: issueDrawingNo });
        if (issueFiles && issueFiles.failed.length) errors.push(`Not moved to 04_Issued: ${issueFiles.failed.join("; ")}`);
        if (issueFiles && !issueFiles.moved.length && !issueFiles.failed.length) console.warn(`[issue] ${id}: no files for ${issueDrawingNo} in Ready For Issue`);
      } catch (err) {
        console.warn(`[issue] direct move failed for ${id}, handing it to Make:`, err.message);
        issueFiles = null;
      }
    }
    if (issueFiles) {
      // done above
    } else if (issueMove && issueFilesHook && issueDrawingNo) {
      // Scenario 4 lists the Ready For Issue folder and moves every file whose name carries
      // this drawing number — PDF, DWGs, anything else the DT put beside it.
      await fireWebhook(issueFilesHook, {
        action:         "issue-files",
        submissionId:   id,
        drawingNo:      issueDrawingNo,
        fromFolder:     issueMove.from.split("/").slice(0, -1).join("/"),
        toFolder:       issueMove.toFolder,
        toFolderParent: issueMove.toFolderParent,
        toFolderName:   issueMove.toFolderName,
      });
    } else if (issueMove) {
      // No issue-files webhook configured — fall back to moving the PDF on its own.
      if (!issueFilesHook) console.warn("[issue] MAKE_ISSUE_FILES_WEBHOOK not set — moving the PDF only, DWGs stay in Ready For Issue");
      await fireWebhook(process.env.MAKE_ACTIONS_WEBHOOK, {
        action:       "move-files",
        reason:       "issue",
        submissionId: id,
        moves:        [issueMove],
      });
    } else {
      console.warn(`[issue] ${id}: PDF not in a Ready For Issue folder — no file move`);
    }

    for (const drawingId of drawingIds) {
      try {
        await notion.pages.update({ page_id: drawingId, properties: {
          "Drawing Status":     { select: { name: issueDrawingStatus } },
          [stageMap.dateField]: { date:   { start: issuedDate  } },
        }});
      } catch (err) {
        console.warn(`[issue] MDS update failed for ${drawingId}:`, err.message);
        errors.push(`MDS: ${drawingId}`);
      }
    }

    const submissionTitle = getProp(submissionPage, "Submission", "title");
    const taskIds  = getProp(submissionPage, "Item",     "relation");
    const revision = getProp(submissionPage, "Revision", "select") ?? "";
    await createActivityLogEntry(notion, {
      taskId: taskIds?.[0],
      source: "Drawing Flow",
      tag:    "#issued",
      author: "DM",
      entry:  noClientApproval
        ? `Drawing ${issueDrawingNo} Rev ${revision} issued to supplier — no client approval required.`
        : `Drawing ${issueDrawingNo} Rev ${revision} issued to client.`,
    });

    // The DM decision this submission was queued for has been made — close the A&I row.
    await resolveActionRow(notion, getProp(submissionPage, "A&I Row", "rich_text"));

    // DT email is batched via POST /api/df/send-dt-emails
    console.log(`[issue] ${id} => ${issueDrawingStatus}${issueMove ? ` · moved to ${issueMove.to}` : ""}`);
    res.json({ ok: true, issuedDate, drawingStatus: issueDrawingStatus, noClientApproval, ballInCourt: issueBIC,
               ...(issueMove ? { movedTo: issueMove.to } : {}), ...(clientCopy ? { clientCopy } : {}),
               ...(issueFiles ? { filesMoved: issueFiles.moved, ...(issueFiles.pending ? { movePending: true } : {}) } : {}),
               ...(errors.length ? { errors } : {}) });
  });

  // POST /api/df/stage-upload
  // Triggered by Make Scenario 1 when DT uploads DWG to the stage folder.
  // Finds "Approved" submissions with BIC=DT for that project/stage,
  // sets Status → "Awaiting Issue" and BIC → DM so the DM is notified to act.

  app.post("/api/df/stage-upload", async (req, res) => {
    const { filePath } = req.body;
    if (!filePath) return res.status(400).json({ ok: false, error: "Missing filePath" });

    const parts  = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
    const dsIdx  = parts.findIndex((p) => p.toLowerCase() === "drawing submissions");
    if (dsIdx < 0) return res.status(400).json({ ok: false, error: "Path not under Drawing Submissions" });

    const projectNo = parts[dsIdx + 1];
    if (!projectNo) return res.status(400).json({ ok: false, error: "Could not parse project" });

    // Stage: legacy DWGs sat in a {ProjectNo}/{Stage}/... folder; in the new layout DWGs go
    // into {ProjectNo}/03_Ready For Issue/, so take the stage from the filename if it follows
    // {Item}_{Stage}_{Rev}_{DrawingNo}[_{Initials}]. If neither gives a stage, match every Approved
    // submission with BIC=DT for the project.
    let stage = isStage(parts[dsIdx + 2]) ? normalizeStage(parts[dsIdx + 2]) : null;
    if (!stage) {
      const fname = parts[parts.length - 1] || "";
      const dot   = fname.lastIndexOf(".");
      const named = parseSubmissionName(stripBounceSuffix(dot > 0 ? fname.slice(0, dot) : fname), { requireInitials: false });
      if (named.ok && named.stage) stage = named.stage;
    }

    console.log(`[stage-upload] ${projectNo}/${stage || "any stage"} — BIC update DT → DM`);

    try {
      const results = await queryAll(notion, SUBMISSIONS_DB, {
        and: [
          ...(stage ? [{ property: "Stage", select: { equals: stage } }] : []),
          { property: "Status",        select: { equals: "Approved" } },
          { property: "Ball In Court", select: { equals: "DT"       } },
        ],
      });

      // Titles are "{ProjectNo}-{Item}_..." — match on "{ProjectNo}-" so 24-36 doesn't catch 24-367.
      const matching = results.filter((page) =>
        (getProp(page, "Submission", "title") ?? "").toUpperCase().startsWith(`${projectNo.toUpperCase()}-`)
      );

      if (!matching.length) {
        return res.json({ ok: true, updated: 0, message: "No matching submissions found" });
      }

      await Promise.all(matching.map((page) =>
        notion.pages.update({ page_id: page.id, properties: {
          "Status":        { select: { name: "Awaiting Issue" } },
          "Ball In Court": { select: { name: "DM"             } },
          "BIC Since":     { date:   { start: now()           } },
        }}).catch((e) => console.warn(`[stage-upload] update failed ${page.id}:`, e.message))
      ));
      for (const page of matching) await syncQaDrawingStatus(notion, await getDrawings(notion, page), "DM");

      console.log(`[stage-upload] Updated ${matching.length} submission(s) → Awaiting Issue, BIC: DM`);
      res.json({ ok: true, updated: matching.length });
    } catch (err) {
      console.error("[stage-upload]", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/df/submissions/:id/bounce
  // DM has marked up the PDF in Drawboard (synced back to the same file in Pending) and
  // bounces it. Make moves that marked-up file to {ProjectNo}/Rejected/{name}_R{n}.pdf,
  // creates a shared link on Rejected/ and PATCHes it back via /folder-link. The DT email
  // is batched later via POST /api/df/send-dt-emails.
  //
  // (Sept 2026: the DT Drawing Checker's annotated-PDF upload path, /bounce-dest and the
  // Miro link were removed — the markup now lives in the PDF itself.)

  app.patch("/api/df/submissions/:id/bounce", async (req, res) => {
    const { id } = req.params;

    let submissionPage;
    try { submissionPage = await notion.pages.retrieve({ page_id: id }); }
    catch { return res.status(404).json({ ok: false, error: "Submission not found" }); }

    const currentStatus = getProp(submissionPage, "Status", "select");
    if (currentStatus !== "Submitted") {
      return res.status(409).json({ ok: false, error: `Only Submitted drawings can be bounced (this one is ${currentStatus})` });
    }

    const qaRound     = getProp(submissionPage, "QA Round",     "number") ?? 1;
    const rawPath     = getProp(submissionPage, "Dropbox Path", "url");
    const dropboxMove = computeDropboxMove(rawPath, "bounce", qaRound);
    const bouncedAt   = now();

    // Stored on the submission so the cockpit can show a real per-drawing deadline.
    const bounceDrawings = await getDrawings(notion, submissionPage);
    const submissionDue  = bounceDrawings[0]
      ? await getSubmissionDate(notion, bounceDrawings[0], getProp(submissionPage, "Stage", "select"))
      : null;
    const bounceRevDue   = bounceDueDate(bouncedAt, submissionDue);

    try {
      await notion.pages.update({ page_id: id, properties: {
        "Status":        { select: { name: "Rejected"  } },
        "DM Action":     { select: { name: "Bounce"    } },
        "Reviewed":      { date:   { start: bouncedAt  } },
        "Revision Due":  { date:   { start: bounceRevDue } },
        "Ball In Court": { select: { name: BIC.BOUNCED } },
        "BIC Since":     { date:   { start: bouncedAt  } },
        // Written in the same (awaited) call — Netlify freezes un-awaited promises once the
        // response is sent, which could silently drop a separate path update.
        ...(dropboxMove ? { "Dropbox Path": { url: toShortDropboxPath(dropboxMove.to) } } : {}),
      }});
    } catch (err) {
      return res.status(500).json({ ok: false, error: "Submission update failed", detail: err.message });
    }
    await syncQaDrawingStatus(notion, bounceDrawings, BIC.BOUNCED);
    if (!dropboxMove) console.warn(`[bounce] ${id}: no Dropbox move — Dropbox Path "${rawPath}" is not in a Pending folder`);

    const submissionTitle = getProp(submissionPage, "Submission", "title");
    const stage           = getProp(submissionPage, "Stage",      "select");
    const dtIds           = getProp(submissionPage, "DT",         "relation");
    const taskIds         = getProp(submissionPage, "Item",        "relation");
    const dt              = await resolveDT(notion, dtIds);

    await fireWebhook(process.env.MAKE_ACTIONS_WEBHOOK, {
      action:           "bounce",
      submissionId:     id,
      submissionTitle,
      stage,
      qaRound,
      bouncedAt,
      bounceFolderPath: dropboxMove?.toFolder ?? null,
      ...(dropboxMove ? { dropboxMove } : {}),
      dtName:  dt.name,
      dtEmail: dt.email,
    });

    const bounceRevision  = getProp(submissionPage, "Revision", "select") ?? "";
    const bounceDrawingNo = dropboxMove?.drawingNo ?? parseSubmissionTitle(submissionTitle, stage).drawingNo;
    await createActivityLogEntry(notion, {
      taskId: taskIds?.[0],
      source: "Drawing Flow",
      tag:    "#returned",
      author: "DM",
      entry:  `Drawing ${bounceDrawingNo} Rev ${bounceRevision} bounced — QA Round ${qaRound}. BIC returned to ${dt.name || "DT"}.`,
    });

    // The DM decision this submission was queued for has been made — close the A&I row.
    await resolveActionRow(notion, getProp(submissionPage, "A&I Row", "rich_text"));

    console.log(`[bounce] ${id} → ${dropboxMove?.to ?? "no move"}`);
    res.json({ ok: true, bouncedAt, revisionDue: bounceRevDue, ...(dropboxMove ? { dropboxMove } : {}) });
  });

  // PATCH /api/df/submissions/:id/log-status
  // DM logs the client grade in the Hub — A/B/C/NA for S4/S5, Approved/Rejected for A4.5/AB.
  // Client comments are reviewed in Drawboard first (no separate reviewer app any more).
  //
  // File moves (one Make "move-files" webhook, only if there's something to move):
  //   • every client comment PDF logged on this submission (Comment Paths)
  //       → {its Client Comments folder}/Reviewed/R_{name}
  //   • A4.5 Rejected: the issued copy in 04_Issued/
  //       → {ProjectNo}/05_Client Comments/{Item}_{Stage}_{Rev}_{DrawingNo}_Rejected_{YYMMDD}.pdf
  //   • A4.5 Approved: the issued copy in 04_Issued/ → {ProjectNo}/06_Signed Off/{filename}

  app.patch("/api/df/submissions/:id/log-status", async (req, res) => {
    const { id } = req.params;
    // `comment` is the optional note the DM types in the grading modal. A client responds
    // either by marking up a PDF or by writing a line in an email — rarely both — so this is
    // the typed half of the same field cr-ingest fills with file links.
    const { grade, returnDate, comment } = req.body;   // returnDate = date filed on project system (YYYY-MM-DD)
    const gradeComment = String(comment ?? "").trim();
    let submissionPage;
    try { submissionPage = await notion.pages.retrieve({ page_id: id }); }
    catch (_e) { return res.status(404).json({ ok: false, error: "Submission not found" }); }

    const stage    = getProp(submissionPage, "Stage",     "select");
    const revision = getProp(submissionPage, "Revision",  "select") ?? "";
    const stageMap = STAGE_LOG_STATUS_MAP[stage];

    if (!stageMap || !stageMap.supported) {
      return res.status(400).json({ ok: false, error: `Log Status not supported for stage: ${stage}` });
    }
    // The drawing number decides whether this is a sketch, so parse the title before
    // validating rather than trusting the stage alone.
    const titleForGrades = getProp(submissionPage, "Submission", "title");
    const dwgNoForGrades = parseSubmissionTitle(titleForGrades, stage).drawingNo;
    const sketchFlow     = usesSketchOutcomes(stage, dwgNoForGrades);
    const validGrades    = gradesFor(stage, dwgNoForGrades);
    if (!validGrades.includes(grade)) {
      return res.status(400).json({ ok: false, error: `Invalid grade "${grade}" for ${stage}. Valid: ${validGrades.join(", ")}` });
    }

    const drawingIds       = getProp(submissionPage, "Drawing", "relation");
    const gradedAt         = now();
    const statusDate       = returnDate || gradedAt;   // prefer project-system date over today

    // A grade that leaves work with the DT gets a due date, computed from the client's
    // return date rather than today — the DT's clock starts when the comments came in.
    // Two kinds of grade leave work behind: one that asks for a new revision (B / C /
    // Rejected), and a clean one below the final stage, which does not end the drawing but
    // hands it forward for the DT to draw the next stage. Only an outcome that finishes the
    // drawing (AB / PRD Approved, or a sketch's No Action) clears any date left over from
    // an earlier round, so nothing shows as owed when it is not.
    const gradeNeedsRevision = LANES.needsRevision(grade);
    const gradeOwesWork      = gradeNeedsRevision || !LANES.isFinal({ stage, clientGrade: grade });
    const gradeRevDue = gradeOwesWork
      ? addWorkingDays(statusDate, await getRevisionDays(notion, drawingIds))
      : null;

    const isTerminalAB     = stage === "AB"   && grade === "Approved";
    const isA45Approved    = movesPdfOnGrade(stage) && grade === "Approved";
    const isProductionRev  = revision.toUpperCase().startsWith("C");

    // A4.5's and PRD's Drawing Status is finalized later, in POST /api/df/send-grade-emails,
    // at the same moment Ball In Court actually flips to DT (Approved → Schedule for A4.5 / In Production for PRD,
    // Rejected → DT Review) — not here, since BIC sits with DM until the notify email
    // fires. Skip writing Drawing Status at this step for those stages; every other stage
    // keeps the immediate write.
    // A QA rejection moves no PDF, so there is nothing for send-grade-emails to finalise
    // later — write the status now rather than leaving the drawing in limbo.
    const deferDrawingStatus = movesPdfOnGrade(stage) && !isQaRejected(grade);

    // Drawing Status: terminal stages override; otherwise use revision prefix.
    //   QA Rejected — back to the DT to correct the paperwork, whatever the stage.
    //   S3         — Revise sends the sketch back; No Action closes the coordination loop.
    const drawingStatus = isTerminalAB      ? "Complete"
                        : isQaRejected(grade) ? "DT Review"
                        : sketchFlow        ? (grade === S3_REVISE ? "DT Review" : "Complete")
                        : isProductionRev   ? "Production Updates"
                        : "Approval Updates";

    // BIC: terminal AB → clear; graded → DM until email fired
    const newBIC = isTerminalAB ? null : BIC.GRADED;   // BIC.GRADED is now "DM"

    const submissionStatus = isTerminalAB ? "Complete" : "Graded";

    const logStatusTitle = getProp(submissionPage, "Submission", "title");
    const taskIds = getProp(submissionPage, "Item", "relation");
    const { taskCode: logStatusTaskCode, drawingNo: logStatusDrawingNo } = parseSubmissionTitle(logStatusTitle, stage);
    const taskParts = logStatusTaskCode ? logStatusTaskCode.split("-") : [];
    const itemNo    = taskParts[taskParts.length - 1] ?? "";

    // ── Work out the Dropbox moves up front so their new paths go into the same Notion write.
    const commentPaths  = readPathList(submissionPage, "Comment Paths");
    const commentMoves  = commentPaths.map((p) => ({ p, move: computeReviewedMove(p) }));
    const moves         = commentMoves.map((c) => c.move).filter(Boolean);
    const newCommentPaths = commentMoves.map((c) => c.move ? toShortDropboxPath(c.move.to) : c.p);

    // A4.5 / PRD: the submitted PDF itself moves — Rejected → 05_Client Comments (renamed),
    // Approved → 06_Signed Off.
    // QA Rejected is not a sign-off outcome: the issued PDF stays in 04_Issued because it
    // was issued — the client's document controller bounced the paperwork, not the design.
    let pdfMove = null;
    if (movesPdfOnGrade(stage) && !isQaRejected(grade)) {
      const pdfPath = getProp(submissionPage, "Dropbox Path", "url");
      pdfMove = grade === "Rejected"
        ? computeGradeReturnMove(pdfPath, { itemNo, stage, revision, drawingNo: logStatusDrawingNo, grade, date: gradedAt })
        : computeSignedOffMove(pdfPath);
      if (pdfMove) moves.push(pdfMove);
      else console.warn(`[log-status] No ${stage} PDF move for submission ${id} (${grade}) — path: ${pdfPath || "none"}`);
    }

    try {
      await notion.pages.update({ page_id: id, properties: {
        "Status":        { select: { name: submissionStatus } },
        // Also clears a "Review Comments" DM Action set by cr-ingest.
        "DM Action":     { select: { name: "Log Status"     } },
        "Client Grade":  { select: { name: grade            } },
        ...(gradeComment ? { "Grade Comment": { rich_text: richTextChunks(gradeComment) } } : {}),
        "Reviewed":      { date:   { start: gradedAt        } },
        "Revision Due":  gradeRevDue ? { date: { start: gradeRevDue } } : { date: null },
        "DT Notified":   { checkbox: false                   },
        "Ball In Court": newBIC ? { select: { name: newBIC    } } : { select: null },
        "BIC Since":     newBIC ? { date:   { start: gradedAt } } : { date:   null },
        ...(commentPaths.length ? { "Comment Paths": { rich_text: richTextChunks(newCommentPaths.join("\n")) } } : {}),
        ...(pdfMove ? { "Dropbox Path": { url: toShortDropboxPath(pdfMove.to) } } : {}),
      }});
    } catch (err) {
      return res.status(500).json({ ok: false, error: "Submission update failed", detail: err.message });
    }

    // Only the three stages with a `<stage> Comments` property get the note mirrored onto
    // the drawing. PRD and AB have no such property — the note still reaches the submission
    // and the DT's grade email, it just has nowhere to live on the MDS row.
    const commentProp  = COMMENT_STAGES.includes(stage) ? `${stage} Comments` : null;
    const stampedNote  = gradeComment ? stampedComment(gradeComment, grade, statusDate) : null;

    for (const drawingId of drawingIds) {
      try {
        const mdsProps = {};
        // A grade logged late for an older revision (e.g. P03 graded after P04 has gone out)
        // must not overwrite the drawing's current status: the grade stays on the submission,
        // and only the comment note is added to the drawing.
        let superseded = false;
        try {
          const cur = getProp(await notion.pages.retrieve({ page_id: drawingId }), "Rev", "select");
          superseded = !!revision && revLater(cur, revision);
          if (superseded) console.warn(`[log-status] ${revision} graded after ${cur} on ${drawingId}: drawing status left as is`);
        } catch (_e) { /* can't read the drawing: write as before */ }
        if (!deferDrawingStatus && !superseded) mdsProps["Drawing Status"] = { select: { name: drawingStatus } };
        // The as-built is accepted: the drawing's production journey is over too.
        if (isTerminalAB) mdsProps["Production Stage"] = { select: { name: "Complete" } };
        if (commentProp && stampedNote) {
          // Read-modify-write: the property already holds whatever cr-ingest logged, and
          // those entries carry links, so the existing runs are reused rather than rebuilt.
          try {
            const dwg      = await notion.pages.retrieve({ page_id: drawingId });
            const appended = appendCommentEntry(dwg, commentProp, stampedNote);
            if (appended) mdsProps[commentProp] = appended;
          } catch (err) {
            console.warn(`[log-status] could not append the note to ${commentProp} on ${drawingId}:`, err.message);
          }
        }
        // Never for a QA rejection: `{stage} Status` holds the client's A/B/C verdict and
        // the drawing never reached the reviewer.
        // Nor for a sketch outcome: "Revise" is not an A/B/C and has no business in the
        // stage's client-status column, even when the sketch carries an S4 number.
        if (stageMap.statusField && !isQaRejected(grade) && !sketchFlow && !superseded) {
          mdsProps[stageMap.statusField] = { select: { name: grade } };
        }
        // Status Date uses the project-system return date (or today if not provided).
        // A4.5 is the exception: C01 Sign Off is a sign-off date, so it is only set when
        // Approved. PRD Status Date is a plain status date and writes on both outcomes.
        if (stageMap.dateField && !isQaRejected(grade) && !sketchFlow && !superseded && !(stage === "A4.5" && grade !== "Approved")) {
          mdsProps[stageMap.dateField] = { date: { start: statusDate } };
        }
        if (Object.keys(mdsProps).length) {
          await notion.pages.update({ page_id: drawingId, properties: mdsProps });
        }
      } catch (err) {
        console.warn(`[log-status] MDS failed for ${drawingId}:`, err.message);
      }
    }

    if (moves.length) {
      await fireWebhook(process.env.MAKE_ACTIONS_WEBHOOK, {
        action:       "move-files",
        reason:       "log-status",
        submissionId: id,
        moves,        // [{ from, to, toFolder, toFolderParent, toFolderName, newFilename }]
      });
    }

    await createActivityLogEntry(notion, {
      taskId: taskIds?.[0],
      source: "Drawing Flow",
      tag:    "#graded",
      author: "System",
      entry:  isQaRejected(grade)
        ? `${logStatusDrawingNo} Rev ${revision} rejected by the client's document control — returned to the DT to correct.`
        : sketchFlow
          ? `Coordination comments on ${logStatusDrawingNo} Rev ${revision} closed: ${grade}.`
          : `${stage === "PRD" ? "Factory" : "Client"} grade ${grade} recorded for ${logStatusDrawingNo} Rev ${revision}.`,
    });

    // The DM decision this submission was queued for has been made — close the A&I row.
    await resolveActionRow(notion, getProp(submissionPage, "A&I Row", "rich_text"));

    console.log(`[log-status] ${id} => ${grade} (Rev ${revision}) => ${drawingStatus}; ${moves.length} file move(s)`);
    res.json({ ok: true, grade, gradedAt, statusDate, drawingStatus, submissionStatus, isTerminal: isTerminalAB, isA45Approved,
               filesMoved: moves.map((m) => m.to) });
  });

  // GET /api/df/drawings

  app.get("/api/df/drawings", async (req, res) => {
    const { taskId, stage, status } = req.query;
    const filters = [];
    if (taskId)  filters.push({ property: "Item",             relation: { contains: taskId } });
    if (stage)   filters.push({ property: "Submission Stage", select:   { equals: STAGE_LABEL[stage] ?? stage } });
    if (status)  filters.push({ property: "Drawing Status",   select:   { equals: status  } });

    const filter = filters.length === 1 ? filters[0] : filters.length > 1 ? { and: filters } : undefined;

    try {
      const results  = await queryAll(notion, DRAWINGS_DB, filter);
      const drawings = results.map((page) => ({
        id:              page.id,
        drawingNumber:   getProp(page, "Drawing Number",           "title"),
        drawingStatus:   getProp(page, "Drawing Status",           "select"),
        submissionStage: getProp(page, "Submission Stage",         "select"),
        revision:        getProp(page, "Rev",                      "select"),
        s5Status:        getProp(page, "S5 Status",                "select"),
        abStatus:        getProp(page, "AB Status",                "select"),
        s4SubmitActual:  getProp(page, "S4 Submit Date (Actual)",  "date"),
        s5SubmitActual:  getProp(page, "S5 Submit Date (Actual)",  "date"),
        c01SubmitActual: getProp(page, "C01 Submit Date (Actual)", "date"),
        abSubmitActual:  getProp(page, "AB Submit Date (Actual)",  "date"),
        taskIds:         getProp(page, "Item",                     "relation"),
      }));
      res.json({ drawings });
    } catch (err) {
      console.error("GET /api/df/drawings", err);
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/df/inputs/:projectId

  app.get("/api/df/inputs/:projectId", async (req, res) => {
    const { projectId } = req.params;
    try {
      const page = await findInputsRow(notion, projectId, null);
      if (!page) return res.json({ inputs: null, id: null });
      res.json({ inputs: extractInputsFromPage(page), id: page.id });
    } catch (err) {
      console.error("GET /api/df/inputs/:projectId", err);
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/df/inputs/:projectId/:taskId

  app.get("/api/df/inputs/:projectId/:taskId", async (req, res) => {
    const { projectId, taskId } = req.params;
    try {
      const [projectPage, taskPage] = await Promise.all([
        findInputsRow(notion, projectId, null),
        findInputsRow(notion, projectId, taskId),
      ]);
      const projectInputs = projectPage ? extractInputsFromPage(projectPage) : {};
      const taskInputs    = taskPage    ? extractInputsFromPage(taskPage)    : {};
      const resolved = {};
      for (const { key } of INPUTS_FIELDS) {
        resolved[key] = (taskInputs[key] !== null && taskInputs[key] !== undefined)
          ? taskInputs[key] : projectInputs[key] ?? null;
      }
      res.json({
        projectId: projectPage?.id ?? null,
        taskId:    taskPage?.id    ?? null,
        project:   projectInputs,
        task:      taskInputs,
        resolved,
      });
    } catch (err) {
      console.error("GET /api/df/inputs/:projectId/:taskId", err);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/df/inputs

  app.post("/api/df/inputs", async (req, res) => {
    const { projectId, taskId, scope, ...fieldData } = req.body;
    const db = INPUTS_DB();

    if (!db)        return res.status(503).json({ ok: false, error: "NOTION_DB_INPUTS not configured" });
    if (!projectId) return res.status(400).json({ ok: false, error: "projectId required" });

    const resolvedScope = scope ?? (taskId ? "Task" : "Project");
    if (resolvedScope === "Task" && !taskId) {
      return res.status(400).json({ ok: false, error: "taskId required for Task scope" });
    }

    try {
      const inputProps = buildInputsProps(fieldData);
      const existing   = await findInputsRow(notion, projectId, taskId ?? null);

      if (existing) {
        await notion.pages.update({ page_id: existing.id, properties: inputProps });
        return res.json({ ok: true, id: existing.id, created: false });
      }

      let projectName = projectId;
      try {
        const projPage = await notion.pages.retrieve({ page_id: projectId });
        projectName = getProp(projPage, "Project Name", "title") ?? projectId;
      } catch { /* fall back to ID */ }

      let rowName = `${projectName} — Project defaults`;
      if (resolvedScope === "Task" && taskId) {
        try {
          const taskPageData = await notion.pages.retrieve({ page_id: taskId });
          rowName = `${projectName} — ${getProp(taskPageData, "Item Name", "title") ?? taskId}`;
        } catch { rowName = `${projectName} — Task`; }
      }

      const createProps = {
        "Name":    { title:    [{ text: { content: rowName } }] },
        "Scope":   { select:   { name: resolvedScope } },
        "Project": { relation: [{ id: projectId }] },
        ...inputProps,
      };
      if (resolvedScope === "Task" && taskId) createProps["Task"] = { relation: [{ id: taskId }] };

      const newPage = await notion.pages.create({ parent: { database_id: db }, properties: createProps });
      return res.json({ ok: true, id: newPage.id, created: true });

    } catch (err) {
      console.error("POST /api/df/inputs", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/df/scan-pending
  // Triggers Make Scenario 1 (Ingest) to run immediately via the Make API.
  // Called by the cockpit "Scan Pending" button.

  app.post("/api/df/scan-pending", async (req, res) => {
    const scenarioId = process.env.MAKE_SCENARIO_ID;
    const apiKey     = process.env.MAKE_API_KEY;
    const apiZone    = process.env.MAKE_API_ZONE || "eu1";

    if (!scenarioId || !apiKey) {
      return res.status(503).json({ ok: false, error: "MAKE_SCENARIO_ID or MAKE_API_KEY not configured" });
    }

    try {
      const r = await fetch(`https://${apiZone}.make.com/api/v2/scenarios/${scenarioId}/run`, {
        method:  "POST",
        headers: { "Authorization": `Token ${apiKey}`, "Content-Type": "application/json" },
      });
      if (!r.ok) {
        const body = await r.text();
        let detail = body;
        try { detail = JSON.parse(body)?.message || JSON.parse(body)?.error || body; } catch (_e) {}
        return res.status(502).json({ ok: false, error: `Make ${r.status}: ${detail}` });
      }
      const data = await r.json();
      console.log(`[scan-pending] Triggered scenario ${scenarioId}`);
      return res.json({ ok: true, executionId: data.executionId ?? null });
    } catch (err) {
      console.error("[scan-pending]", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Scope a query to one or many Task ids. Notion caps filter nesting at two levels, so
  // this returns a bare property filter for the single-id case rather than a pointless
  // one-element `or` that would burn a level when nested inside an `and`.
  const taskScopeFilter = (prop, ids) => ids.length === 1
    ? { property: prop, relation: { contains: ids[0] } }
    : { or: ids.map((id) => ({ property: prop, relation: { contains: id } })) };

  // Comma-separated multi-value select filter ("#issue,#query"), same nesting care.
  const selectAnyOf = (prop, raw) => {
    const vals = String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!vals.length) return null;
    return vals.length === 1
      ? { property: prop, select: { equals: vals[0] } }
      : { or: vals.map((v) => ({ property: prop, select: { equals: v } })) };
  };

  // A date arrives as YYYY-MM-DD from the UI's range picker. Anchor both ends to the whole
  // day, or "to = today" silently drops everything logged today.
  const dayStart = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00.000Z`).getTime();
  const dayEnd   = (d) => new Date(`${String(d).slice(0, 10)}T23:59:59.999Z`).getTime();

  // An entry's effective date is Event Date when set (backfilled history), else Created.
  const effectiveDate = (e) => e.eventDate || e.created;

  const daysOpen = (since) => since
    ? Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 86400000))
    : null;

  // --- Shared fetchers -------------------------------------------------------
  //
  // The feed, the position header and the export must never be three different queries —
  // "the export is exactly what is on screen" is a hard requirement (handoff doc §7.5), and
  // the only way to keep it true as the filters grow is for all three routes to go through
  // the same two functions. Add a filter here, not in a route.

  // Date range is deliberately split between Notion and here. Event Date is always <=
  // Created — you can backfill the past, not the future — so `Created >= from` is a safe
  // superset of `effective >= from` and can go to Notion. The upper bound cannot: an entry
  // created today can carry an Event Date from last month and must still fall inside a
  // range that ended last month. Both bounds are therefore re-applied exactly, below.
  async function fetchActivityEntries(q = {}) {
    const { taskId, projectId, days, limit, tag, source, from, to } = q;
    const pageSize = Math.min(Number(limit) || (taskId || projectId ? 50 : 100), 200);
    const clauses = [];

    if (taskId) {
      clauses.push({ property: "Task", relation: { contains: taskId } });
    } else if (projectId) {
      const projectTaskIds = await findTaskIdsForProject(notion, projectId);
      if (!projectTaskIds.length) return [];
      clauses.push(taskScopeFilter("Task", projectTaskIds));
    } else if (!from && !to) {
      const windowDays = Number(days) || 7;
      clauses.push({ property: "Created", created_time: {
        on_or_after: new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString() } });
    }

    const tagFilter    = selectAnyOf("Tag", tag);
    const sourceFilter = selectAnyOf("Source", source);
    if (tagFilter)    clauses.push(tagFilter);
    if (sourceFilter) clauses.push(sourceFilter);
    if (from) clauses.push({ property: "Created", created_time: { on_or_after: new Date(dayStart(from)).toISOString() } });

    const filter = clauses.length === 0 ? undefined
                 : clauses.length === 1 ? clauses[0]
                 : { and: clauses };

    const result = await notion.databases.query({
      database_id: ACTIVITY_LOG_DB,
      ...(filter ? { filter } : {}),
      sorts:     [{ property: "Created", direction: "descending" }],
      page_size: pageSize,
    });

    // Enrich with which item each entry belongs to — needed once a feed can span more than
    // one Task. Cached per unique Task id, so a feed full of entries from the same handful
    // of items costs one lookup each, not one per entry.
    const resolveTaskName = makeTaskNameResolver(notion);
    let entries = await Promise.all(result.results.map(async (page) => {
      const entryTaskId = getProp(page, "Task", "relation")?.[0] ?? null;
      const { taskName, projectName } = entryTaskId
        ? await resolveTaskName(entryTaskId)
        : { taskName: null, projectName: null };
      return {
        id:        page.id,
        created:   page.created_time,
        eventDate: getProp(page, "Event Date", "date"),
        entry:     getProp(page, "Entry",  "title"),
        source:    getProp(page, "Source", "select"),
        tag:       getProp(page, "Tag",    "select"),
        author:    getProp(page, "Author", "rich_text"),
        detail:    getProp(page, "Detail", "rich_text") ?? "",
        link:      getProp(page, "Link",   "url") ?? "",
        files:     getProp(page, "Files & media", "files") ?? [],
        taskId:    entryTaskId,
        taskName,
        projectName,
      };
    }));

    if (from || to) {
      const lo = from ? dayStart(from) : -Infinity;
      const hi = to   ? dayEnd(to)     :  Infinity;
      entries = entries.filter((e) => {
        const t = new Date(effectiveDate(e)).getTime();
        return t >= lo && t <= hi;
      });
    }

    // Notion's own sort covers Created order; re-sort here so any row with an Event Date
    // slots into true chronological position instead of clustering at the top by the time
    // it happened to be typed up.
    entries.sort((a, b) => new Date(effectiveDate(b)) - new Date(effectiveDate(a)));
    return entries;
  }

  // Current state, not history. Reads the trackers live and never touches the Activity Log:
  // the feed answers "how did we get here", this answers "where are we now", and deriving
  // either from the other makes both wrong (handoff doc §7.2).
  //
  // Reads TWO sources, not three. Every submission carries its own A&I action row (§6.1),
  // so querying the Submissions DB as well would count every submission twice.
  async function fetchPosition(q = {}) {
    const { projectId, taskId } = q;
    const errors = [];
    const empty = { open: 0, blocked: 0, waiting: 0, withDM: 0, unassigned: 0,
                    blockers: [], waitingRows: [], items: { ai: [], rfis: [] } };

    // null scope = global (no relation filter at all).
    let scopeIds = null;
    if (taskId) {
      scopeIds = [taskId];
    } else if (projectId) {
      scopeIds = await findTaskIdsForProject(notion, projectId);
      if (!scopeIds.length) return empty;
    }

    // A row is live work when someone holds it and it has not been ticked off. Both halves
    // matter: Ball in Court alone would keep resolved rows in the count, and Checked alone
    // would sweep in every unclassified note in A&I — a majority of the database was never
    // meant to show in a position header.
    //
    // This gated on `Status` until 26 Sep 2026. Status was filled on 15 of 91 rows and only
    // ever held one of its three values, so 76 rows — including 31 of the 33 typed by hand —
    // were invisible here. Ball in Court is the field that was actually being used, and it
    // says the same thing: "Waiting" meant someone else held it, "Open" meant the DM did.
    const aiClauses = [
      { property: "Ball in Court", select:   { is_not_empty: true } },
      { property: "Checked",       checkbox: { equals: false } },
    ];
    if (scopeIds) aiClauses.push(taskScopeFilter("Items", scopeIds));
    const aiRows = await queryAll(notion, ACTIONS_INFO_DB, { and: aiClauses });

    // A failing RFI query degrades to A&I-only rather than blanking the whole header — a
    // partial blocker strip beats an error page.
    let rfiRows = [];
    if (RFIS_DB) {
      const rfiClauses = [{ or: [
        { property: "RFI Status", select: { equals: "Raise" } },
        { property: "RFI Status", select: { equals: "Open"  } },
      ]}];
      if (scopeIds) rfiClauses.push(taskScopeFilter("Related Item(s)", scopeIds));
      try {
        rfiRows = await queryAll(notion, RFIS_DB, { and: rfiClauses });
      } catch (err) {
        console.warn("[activity-position] RFI query failed:", err.message);
        errors.push(`RFIs unavailable: ${err.message}`);
      }
    }

    const resolveTaskName = makeTaskNameResolver(notion);

    const ai = await Promise.all(aiRows.map(async (page) => {
      const itemId = getProp(page, "Items", "relation")?.[0] ?? null;
      const { taskName, projectName } = itemId
        ? await resolveTaskName(itemId)
        : { taskName: null, projectName: null };
      // Blocked is DERIVED from who holds the row, not typed. The old `Blocker` select was
      // filled on 0 of 91 rows a month after it was added — a fourth field nobody was ever
      // going to complete — so the concept moved to something already being maintained:
      // if the ball is with someone outside the team, you are waiting on them.
      // What is lost is the reason ("Design conflict" vs "Commercial"); what is gained is a
      // blocker list that is actually populated.
      const bic     = getProp(page, "Ball in Court", "select");
      const blocker = isExternalBIC(bic) ? `Blocked — with ${bic}` : null;
      const waiting = isInternalBIC(bic) ? `Waiting on ${bic}`       : null;
      return {
        id:       page.id,
        title:    getProp(page, "Note", "title"),
        bic,
        category: getProp(page, "Category",      "select"),
        blocker,
        waiting,
        created:  page.created_time,
        // When the Email Tracker set a Received date, that — not the row's creation time —
        // is when the clock started on this action.
        received: getProp(page, "Received", "date"),
        url:      page.url,
        taskId:   itemId,
        taskName,
        projectName,
      };
    }));

    const rfis = await Promise.all(rfiRows.map(async (page) => {
      const itemId = getProp(page, "Related Item(s)", "relation")?.[0] ?? null;
      const { taskName, projectName } = itemId
        ? await resolveTaskName(itemId)
        : { taskName: null, projectName: null };
      const n = getProp(page, "RFI Number", "number");
      return {
        id:      page.id,
        ref:     (n === null || n === undefined) ? "RFI-?" : `RFI-${String(n).padStart(3, "0")}`,
        title:   getProp(page, "RFI Description", "title"),
        status:  getProp(page, "RFI Status", "select"),
        bic:     getProp(page, "TBC by",     "select"),
        raised:  getProp(page, "Date Raised", "date"),
        created: page.created_time,
        url:     page.url,
        taskId:  itemId,
        taskName,
        projectName,
      };
    }));

    const blockers = [
      ...ai.filter((r) => r.blocker).map((r) => ({
        source: "A&I", ref: null, id: r.id, title: r.title,
        item: r.taskName, reason: r.blocker, bic: r.bic || "—", url: r.url,
      })),
      ...(OPEN_RFIS_BLOCK ? rfis.map((r) => ({
        source: "RFI", ref: r.ref, id: r.id, title: r.title,
        item: r.taskName, reason: "Awaiting RFI response", bic: r.bic || "—", url: r.url,
      })) : []),
    ];

    // The other half of the fork, same shape so both lists render alike — but counted
    // apart, because an internal hold must never reach the blocked number.
    const waitingRows = ai.filter((r) => r.waiting).map((r) => ({
      source: "A&I", ref: null, id: r.id, title: r.title,
      item: r.taskName, reason: r.waiting, bic: r.bic, url: r.url,
    }));

    // An untethered tracked row can never reach an item feed. Surfaced, not swallowed — it
    // is a data-quality problem and hiding it is worse than showing it (§6.4).
    const unassigned = [...ai, ...rfis].filter((r) => !r.taskId).length;

    return {
      open:    ai.length + rfis.length,
      blocked: blockers.length,
      waiting: waitingRows.length,
      withDM:  ai.filter((r) => r.bic === BIC.SUBMITTED).length,   // BIC.SUBMITTED === "DM"
      unassigned,
      blockers,
      waitingRows,
      items: { ai, rfis },
      ...(errors.length ? { errors } : {}),
    };
  }

  // fetchSummary — the executive-summary counterpart to fetchPosition.
  //
  // The feed answers "what happened"; this answers "where does each item stand". One row per
  // item, carrying three badge groups: drawings by lane, open blockers, open RFIs.
  //
  // Everything here is machine-written. `Item Status` on the Tasks DB is deliberately NOT
  // read: it is a hand-maintained Notion status property (formulas cannot write to a status
  // property, so it cannot be made correct by construction the way `Projects` was), and it
  // lags the drawings. A card that showed it would put a stale claim in front of a client.
  // An item with no evidence gets no drawing badge rather than a guess — see handoff §7.5.
  async function fetchSummary(q = {}) {
    const { projectId, taskId } = q;
    const errors = [];

    let scopeIds = null;
    if (taskId) {
      scopeIds = [taskId];
    } else if (projectId) {
      scopeIds = await findTaskIdsForProject(notion, projectId);
      if (!scopeIds.length) return { items: [], unlinked: { drawings: 0, position: 0 } };
    }

    // One pass over the whole Submissions DB rather than the cockpit's six per-status
    // fetches. The badge needs terminal rows (Graded + DT Notified) that the board never
    // asks for, and the per-status endpoints do DT and drawing lookups this does not need.
    let drawings = { byItem: {}, unlinked: 0 };
    if (SUBMISSIONS_DB) {
      try {
        const rows = await queryAll(notion, SUBMISSIONS_DB,
          scopeIds ? { and: [taskScopeFilter("Item", scopeIds)] } : undefined);
        drawings = LANES.summarise(rows.map((page) => {
          const title = getProp(page, "Submission", "title");
          const stage = getProp(page, "Stage", "select");
          const { taskCode } = parseSubmissionTitle(title, stage);
          // Comments are waiting when cr-ingest has flipped Ball In Court to DM, or when a
          // logged comment path has not yet been moved under /Reviewed/ by Log Status.
          const unreviewed = readPathList(page, "Comment Paths")
            .some((path) => !/\/reviewed\//i.test(path));
          return {
            id:          page.id,
            taskCode,
            stage,
            status:      getProp(page, "Status",       "select"),
            qaRound:     getProp(page, "QA Round",     "number"),
            submitted:   getProp(page, "Submitted",    "date"),
            drawingIds:  getProp(page, "Drawing",      "relation"),
            taskIds:     getProp(page, "Item",         "relation"),
            dtNotified:  getProp(page, "DT Notified",  "checkbox") ?? false,
            // laneOf needs the grade to tell a drawing that came back from one that is
            // signed off. Omitting it sent every Graded row to "closed", so the client card
            // reported B and C grades — drawings sitting with the DT — as signed off.
            clientGrade: getProp(page, "Client Grade",  "select"),
            hasComments: getProp(page, "Ball In Court", "select") === "DM" || unreviewed,
          };
        }));
      } catch (err) {
        console.warn("[activity-summary] Submissions query failed:", err.message);
        errors.push(`Drawings unavailable: ${err.message}`);
      }
    }

    // Blockers and open RFIs come straight from fetchPosition — the same numbers the feed
    // header shows, regrouped by item. Two fetchers, never two definitions of "blocked".
    const position = await fetchPosition(q);

    const byItem = new Map();
    const ensure = (id, name, project) => {
      if (!byItem.has(id)) {
        byItem.set(id, {
          taskId: id, taskName: name || null, projectName: project || null, taskCode: null,
          drawings: [], drawingTotal: 0, blockers: [], waiting: [], rfis: [],
        });
      }
      const e = byItem.get(id);
      if (!e.taskName && name) e.taskName = name;
      if (!e.projectName && project) e.projectName = project;
      return e;
    };

    for (const [id, d] of Object.entries(drawings.byItem)) {
      const e = ensure(id);
      e.taskCode     = d.taskCode;
      e.drawings     = d.lanes;
      e.drawingTotal = d.total;
    }
    for (const r of position.items.ai) {
      if (!r.taskId) continue;
      const e = ensure(r.taskId, r.taskName, r.projectName);
      if (r.blocker) e.blockers.push({ id: r.id, title: r.title, reason: r.blocker, bic: r.bic || "—", url: r.url });
      if (r.waiting) e.waiting.push({  id: r.id, title: r.title, reason: r.waiting, bic: r.bic || "—", url: r.url });
    }
    for (const r of position.items.rfis) {
      if (!r.taskId) continue;
      const e = ensure(r.taskId, r.taskName, r.projectName);
      e.rfis.push({ id: r.id, ref: r.ref, title: r.title, status: r.status, bic: r.bic || "—", url: r.url });
    }

    // Names are only known for items that surfaced through A&I or RFIs; a drawings-only item
    // arrives with just its page id, so fill the gaps from the Tasks DB.
    const resolveTaskName = makeTaskNameResolver(notion);
    await Promise.all([...byItem.values()].filter((e) => !e.taskName).map(async (e) => {
      try {
        const { taskName, projectName } = await resolveTaskName(e.taskId);
        e.taskName    = taskName;
        e.projectName = projectName;
      } catch { /* leave unnamed rather than fail the whole summary */ }
    }));

    // Most pressing first: blocked items, then most drawings needing attention.
    const attention = (e) => e.drawings
      .filter((l) => l.id === "resubmission" || l.id === "comments" || l.id === "reviewed")
      .reduce((n, l) => n + l.n, 0);
    const items = [...byItem.values()].sort((a, b) =>
      (b.blockers.length - a.blockers.length) ||
      (b.rfis.length - a.rfis.length) ||
      (attention(b) - attention(a)) ||
      String(a.taskCode || a.taskName || "").localeCompare(String(b.taskCode || b.taskName || "")));

    return {
      items,
      lanes: LANES.LANES,
      unlinked: { drawings: drawings.unlinked, position: position.unassigned },
      ...(errors.length ? { errors } : {}),
    };
  }

  // GET /api/df/activity-log?taskId=&projectId=&days=&limit=&tag=&source=&from=&to=
  // Scope, in priority order:
  //   taskId given    -> full history for that one item, unbounded by date.
  //   projectId given -> all activity across every item in that project, unbounded by date.
  //   neither given   -> global feed, capped to the last `days` (default 7) — the default
  //                      page-load view. Skipped when an explicit from/to supersedes it.
  // tag and source accept comma-separated lists and compose with the scope and each other.
  app.get("/api/df/activity-log", async (req, res) => {
    if (!ACTIVITY_LOG_DB) return res.status(503).json({ ok: false, error: "NOTION_DB_ACTIVITY_LOG not configured" });
    try {
      res.json({ entries: await fetchActivityEntries(req.query) });
    } catch (err) {
      console.error("GET /api/df/activity-log", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/df/activity-position?projectId=&taskId=
  app.get("/api/df/activity-position", async (req, res) => {
    if (!ACTIONS_INFO_DB) return res.status(503).json({ ok: false, error: "NOTION_DB_ACTIONS_INFO not configured" });
    try {
      res.json(await fetchPosition(req.query));
    } catch (err) {
      console.error("GET /api/df/activity-position", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/df/activity-summary?projectId=&taskId=
  // One row per item: drawing lanes (zeros dropped), open blockers, open RFIs.
  app.get("/api/df/activity-summary", async (req, res) => {
    if (!ACTIONS_INFO_DB) return res.status(503).json({ ok: false, error: "NOTION_DB_ACTIONS_INFO not configured" });
    try {
      res.json(await fetchSummary(req.query));
    } catch (err) {
      console.error("GET /api/df/activity-summary", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/df/activity-export?mode=summary|detail|combined&<same filters as activity-log>
  //
  // Three deliverables, not one workbook with everything in it. They have different readers:
  //
  //   summary   One sheet, one row per item: where each item's drawings stand, its blockers
  //             and its open RFIs. This is what goes to a client. It does NOT list the
  //             submissions — that detail is noise to them (handoff §7.6).
  //   detail    The evidence behind the summary: the full filtered log, plus the open items
  //             from both trackers. This is the old export, unchanged, and the default so
  //             that any saved link keeps working.
  //   combined  Summary first, then one sheet per item carrying that item's own log. For
  //             handing over a project in a single file.
  //
  // Semantics worth knowing before reading a combined workbook: the summary sheet is
  // SCOPE-only — it states where things stand now, and a tag or date filter has nothing to
  // narrow in that. The log sheets are filter-driven. So narrowing to "#query, last 7 days"
  // thins the log sheets and leaves the summary alone. That is intentional; the alternative
  // is a position statement that changes depending on which slice of history you asked for.
  const EXPORT_MODES = ["summary", "detail", "combined"];
  // A client-facing workbook with 150 tabs is not a deliverable, and building it would run
  // the Lambda past its timeout. Combined is in practice always scoped to a project.
  const MAX_ITEM_SHEETS = 50;

  app.get("/api/df/activity-export", async (req, res) => {
    if (!ACTIVITY_LOG_DB) return res.status(503).json({ ok: false, error: "NOTION_DB_ACTIVITY_LOG not configured" });
    const mode = String(req.query.mode || "detail").toLowerCase();
    if (!EXPORT_MODES.includes(mode)) {
      return res.status(400).json({ ok: false, error: `Invalid mode: ${mode}. One of ${EXPORT_MODES.join(", ")}.` });
    }
    try {
      const ExcelJS = require("exceljs");

      // Fetch only what this mode actually prints. A summary export does not read the
      // Activity Log at all, which makes it the cheapest of the three despite being the one
      // most often run.
      const wantsFeed    = mode !== "summary";
      const wantsSummary = mode !== "detail";
      const [entries, position, summary] = await Promise.all([
        wantsFeed    ? fetchActivityEntries(req.query)      : Promise.resolve([]),
        (wantsFeed && ACTIONS_INFO_DB) ? fetchPosition(req.query) : Promise.resolve(null),
        wantsSummary ? fetchSummary(req.query)              : Promise.resolve(null),
      ]);

      const wb = new ExcelJS.Workbook();
      wb.creator = "Axiom Drawing Flow";
      wb.created = new Date();

      // Real Date cells with a UK number format, not pre-formatted strings — a string
      // column sorts alphabetically in Excel, which puts 01/12 before 02/03.
      const UK_DATETIME = "dd/mm/yyyy hh:mm";
      const UK_DATE     = "dd/mm/yyyy";

      // Blocked rows go red so a glance finds what needs resolving. Excel's "Bad" pairing —
      // light red fill, dark red text — because these workbooks are read and printed on
      // white, not in the app's dark theme.
      //
      // The visible colour of a DIFFERENTIAL fill lives in bgColor, not fgColor. That is the
      // opposite of an ordinary cell fill, and getting it wrong renders as no fill at all —
      // indistinguishable from the rule never matching. Verified against the emitted
      // styles.xml: <dxf><fill><patternFill patternType="solid"><bgColor rgb="FFF8D7DA"/>.
      const BLOCKED_STYLE = {
        fill: { type: "pattern", pattern: "solid", bgColor: { argb: "FFF8D7DA" } },
        font: { color: { argb: "FF9C0006" } },
      };

      // Paint the whole row wherever `formula` holds. The column reference must be absolute
      // and the row relative ($D2), or the rule tests one single cell for the entire range.
      const highlightBlocked = (ws, colCount, formula) => {
        // Header-only sheet: "A2:R1" is not a range Excel will accept.
        if (ws.rowCount < 2) return;
        const lastCol = ws.getColumn(colCount).letter;
        ws.addConditionalFormatting({
          ref: `A2:${lastCol}${ws.rowCount}`,
          rules: [{ type: "expression", priority: 1, formulae: [formula], style: BLOCKED_STYLE }],
        });
      };

      // On a log sheet there is no blockers column — the log's way of saying an item is
      // stuck is the #blocked tag, which is column D.
      const BLOCKED_TAG_RULE = '$D2="#blocked"';

      const finish = (ws, widths, opts = {}) => {
        const { freezeCols = 0, fitWide = false } = opts;
        // Per cell, not ws.getRow(1).font — a row-level font is not what Excel stores and
        // does not survive a write/read round-trip.
        ws.getRow(1).eachCell((c) => { c.font = { bold: true }; });
        ws.views = [{ state: "frozen", ySplit: 1, ...(freezeCols ? { xSplit: freezeCols } : {}) }];
        ws.columns.forEach((c, i) => { c.width = widths[i]; });
        ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: widths.length } };
        // Repeat the header on every printed page. A five-page log whose pages 2–5 have no
        // column headings is a printout nobody can read.
        ws.pageSetup = { ...(ws.pageSetup || {}), printTitlesRow: "1:1" };
        if (fitWide) {
          // A one-column-per-lane sheet runs to 18 columns. Left to itself it breaks across
          // pages and page 2 arrives as a block of counts with no item name against them —
          // the opposite of a sheet you can glance at. Landscape, one page wide, any number
          // of pages long, with the identifying columns repeated on each.
          ws.pageSetup = {
            ...ws.pageSetup,
            orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0,
            ...(freezeCols ? { printTitlesColumn: `A:${ws.getColumn(freezeCols).letter}` } : {}),
          };
        }
      };

      // ── Summary: one row per item, one column per lane ─────────────────
      const addSummarySheet = () => {
        const ws = wb.addWorksheet("Summary");
        // Lane columns come from LANE_ORDER, so a lane added to lanes.js appears here
        // without anyone remembering to widen this header.
        const laneIds = LANES.LANE_ORDER;
        ws.addRow([
          "Project", "Item", "Code",
          ...laneIds.map((id) => LANES.LANE_SHORT[id]),
          "Drawings", "Blockers", "Blocker detail", "Open RFIs", "RFI refs",
        ]);
        for (const it of (summary?.items || [])) {
          const counts = Object.fromEntries((it.drawings || []).map((l) => [l.id, l.n]));
          ws.addRow([
            it.projectName || "", it.taskName || "(unnamed item)", it.taskCode || "",
            // null, not 0 — "exclude any that equal 0" (Greig, 25 Sep). A blank cell also
            // keeps the column sortable and filterable, which "0" would clutter.
            ...laneIds.map((id) => counts[id] || null),
            it.drawingTotal || null,
            it.blockers.length || null,
            it.blockers.map((b) => b.reason).join("; "),
            it.rfis.length || null,
            it.rfis.map((r) => r.ref).join(", "),
          ]);
        }
        // Blockers sits at 3 (Project/Item/Code) + one per lane + 2 (Drawings, Blockers).
        // Blank means none — the count column writes null rather than 0 — so "not blank" is
        // exactly "has something holding it up".
        const blockersCol = ws.getColumn(5 + laneIds.length).letter;
        highlightBlocked(ws, 8 + laneIds.length, `$${blockersCol}2<>""`);
        // Freeze Project/Item/Code so scrolling right across the lanes keeps the item in
        // view — the same problem on screen that printTitlesColumn solves on paper.
        finish(ws, [20, 32, 12, ...laneIds.map(() => 12), 10, 10, 40, 10, 22],
          { freezeCols: 3, fitWide: true });
        return ws;
      };

      // ── Activity Log: the filtered feed, exactly as shown ──────────────
      const LOG_HEADER = ["Date", "Project", "Item", "Tag", "Source", "Author", "Entry", "Detail", "Link"];
      const LOG_WIDTHS = [18, 20, 32, 14, 14, 14, 70, 60, 10];
      const addLogRows = (ws, rows, { withItem = true } = {}) => {
        for (const e of rows) {
          const row = ws.addRow([
            new Date(effectiveDate(e)),
            e.projectName || "", withItem ? (e.taskName || "(unassigned)") : "",
            e.tag || "", e.source || "", e.author || "",
            e.entry || "", e.detail || "", null,
          ]);
          row.getCell(1).numFmt = UK_DATETIME;
          if (e.link) row.getCell(9).value = { text: "Open", hyperlink: e.link };
        }
      };

      const addActivityLogSheet = () => {
        const ws = wb.addWorksheet("Activity Log");
        ws.addRow(LOG_HEADER);
        addLogRows(ws, entries);
        highlightBlocked(ws, LOG_HEADER.length, BLOCKED_TAG_RULE);
        finish(ws, LOG_WIDTHS);
      };

      // ── Current Position: open rows across both trackers ───────────────
      const addCurrentPositionSheet = () => {
        const ws = wb.addWorksheet("Current Position");
        ws.addRow(["Source", "Ref", "Project", "Item", "Title", "Status", "Ball in Court",
                   "Blocked", "Waiting on", "Opened", "Days Open"]);
        if (position) {
          const rows = [
            ...position.items.ai.map((r) => ({
              // A&I no longer has a Status property — Ball in Court carries that meaning now
              // (§5.3). Every row reaching this sheet is by definition open, so say so,
              // rather than leaving the column blank beside the RFI rows' Raise/Open.
              source: "A&I", ref: "", project: r.projectName, item: r.taskName, title: r.title,
              status: "Open", bic: r.bic, blocker: r.blocker, waiting: r.waiting,
              since: r.received || r.created,
            })),
            ...position.items.rfis.map((r) => ({
              source: "RFI", ref: r.ref, project: r.projectName, item: r.taskName, title: r.title,
              status: r.status, bic: r.bic, blocker: OPEN_RFIS_BLOCK ? "Awaiting RFI response" : null,
              waiting: null, since: r.raised || r.created,
            })),
          ].sort((a, b) => new Date(a.since) - new Date(b.since)); // oldest first — what to chase
          for (const r of rows) {
            const row = ws.addRow([
              r.source, r.ref || "", r.project || "", r.item || "(unassigned)", r.title || "",
              r.status || "", r.bic || "", r.blocker || "", r.waiting || "",
              r.since ? new Date(r.since) : null, daysOpen(r.since),
            ]);
            row.getCell(10).numFmt = UK_DATE;
          }
        }
        // Blocked is column H and the red rule tests it alone — an internally-held row
        // lands in I (Waiting on) and must not redden a client's copy of the sheet. The
        // two columns are exclusive by construction: one ball, one court.
        highlightBlocked(ws, 11, '$H2<>""');
        finish(ws, [10, 10, 20, 32, 50, 14, 16, 24, 24, 12, 11]);
      };

      // ── One log sheet per item ─────────────────────────────────────────
      // Costs no extra Notion calls: this regroups the entries the feed already fetched.
      const addPerItemSheets = () => {
        const byTask = new Map();
        for (const e of entries) {
          const key = e.taskId || "__unassigned__";
          if (!byTask.has(key)) byTask.set(key, []);
          byTask.get(key).push(e);
        }
        // Follow the summary's order — most pressing first — so tab order and the summary
        // sheet agree. Items with entries but no summary row follow, unassigned last.
        const ordered = [];
        for (const it of (summary?.items || [])) {
          if (byTask.has(it.taskId)) { ordered.push([it.taskCode || it.taskName, byTask.get(it.taskId)]); byTask.delete(it.taskId); }
        }
        for (const [key, rows] of byTask) {
          if (key === "__unassigned__") continue;
          ordered.push([rows[0].taskName || rows[0].taskId, rows]);
        }
        if (byTask.has("__unassigned__")) ordered.push(["Unassigned", byTask.get("__unassigned__")]);

        const used = new Set(wb.worksheets.map((w) => w.name));
        for (const [label, rows] of ordered.slice(0, MAX_ITEM_SHEETS)) {
          const ws = wb.addWorksheet(safeSheetName(label, used));
          ws.addRow(LOG_HEADER);
          addLogRows(ws, rows);
          highlightBlocked(ws, LOG_HEADER.length, BLOCKED_TAG_RULE);
          finish(ws, LOG_WIDTHS);
        }
        return { total: ordered.length, written: Math.min(ordered.length, MAX_ITEM_SHEETS) };
      };

      let truncated = null;
      if (mode === "summary") {
        addSummarySheet();
      } else if (mode === "detail") {
        addActivityLogSheet();
        addCurrentPositionSheet();
      } else {
        addSummarySheet();
        const { total, written } = addPerItemSheets();
        if (total > written) truncated = { total, written };
      }

      const buf = await wb.xlsx.writeBuffer();
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="activity-${mode}_${stamp}.xlsx"`);
      // A silently shortened workbook is the kind of thing nobody notices until a client
      // asks where their item went, so say so in a header the UI can surface.
      if (truncated) res.setHeader("X-Export-Truncated", `${truncated.written}/${truncated.total}`);
      res.send(Buffer.from(buf));
    } catch (err) {
      console.error("GET /api/df/activity-export", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

};

// The comment inbox sorter, for the scheduled scan (netlify/functions/scan-comments-cron.js)
module.exports.sortCommentInbox = sortCommentInbox;
// Tidy 05_Client Comments and say so in the cockpit (the background function calls this)
async function runTidyComments(notion, budgetMs = 12 * 60 * 1000) {
  const started = Date.now();
  const r = await tidyClientComments(notion, { timeLeft: () => budgetMs - (Date.now() - started) });
  if (r.skipped) return r;
  try {
    await addNotification({ type: r.problems.length ? "warning" : "success", filename: null,
      message: `05_Client Comments tidied: ${r.moved.length} moved to Reviewed (${r.logged} newly logged on the MDS, ${r.attached} added to their graded submissions); ${r.kept} left for review.` +
        (r.left.length ? ` ${r.left.length} still to do: run it again.` : "") +
        (r.problems.length ? ` Not moved: ${r.problems.map((x) => `${x.file} (${x.reason})`).join("; ")}.` : "") +
        (r.skipped.length ? ` Skipped (name not in the comment format): ${r.skipped.map((x) => x.file).join(", ")}.` : "") });
  } catch {}
  return r;
}
module.exports.runTidyComments = runTidyComments;
module.exports.scanClientComments = scanClientComments;

