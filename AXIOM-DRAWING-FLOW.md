# Axiom Drawing Flow

**Owner:** Greig Fensome (Design Manager, Axiom DL)
**Repo:** `axiom-drawing-flow`
**Live URL:** https://axiom-drawing-flow.netlify.app
**Last updated:** September 2026

---

## Purpose

Axiom Drawing Flow is a drawing submission and QA automation system for Axiom DL, a UK joinery and fit-out company. The Design Manager (DM) oversees multiple remote Design Technicians (DTs) who submit architectural PDF drawings for staged ISO-19650 review. Without this tool, tracking submissions, QA rounds, file moves, and DT notifications was entirely manual.

**Review tool:** all drawing review — DM QA of DT submissions and DM review of client
comments — happens in **Drawboard PDF**, opened straight from Dropbox and synced back to the
same file. The Hub is where the DM then acts (Approve / Bounce / Grade); the backend and Make
rename and move the reviewed files. (The DT Drawing Checker, Client Comment Reviewer and Miro
are retired as of Sept 2026.)

The system automates:
- **Ingestion** — Make.com detects new PDFs in Dropbox and registers them in Notion
- **QA review** — the DM approves, bounces, or logs a client grade via a browser cockpit
- **File management** — Make.com moves files in Dropbox (01_Pending → 02_Rejected / 03_Ready For Issue → 04_Issued) based on backend instructions
- **Notifications** — batch email to DTs on review outcomes, and grade notifications after client sign-off
- **Master Drawing Schedule (MDS) sync** — all submission events automatically update the Notion drawings database

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 18 + Babel Standalone (no build step — JSX transpiled in-browser) |
| Backend | Express.js (Node 18+), wrapped as a Netlify serverless function |
| Database | Notion (via `@notionhq/client` SDK) |
| Automation | Make.com (formerly Integromat) for Dropbox watch + file moves + email dispatch |
| Deployment | Netlify (auto-deploys from GitHub `main` branch) |
| Source control | GitHub → `push-to-github.bat` for Windows |

All `.jsx` files live in `public/` and are loaded as `<script type="text/babel">` tags in `index.html`. There is no webpack, Vite, or bundler.

---

## File Structure

```
axiom-drawing-flow/
├── app.js                      ← Express app; mounts drawing-flow routes + static files
├── server.js                   ← Local dev launcher (node server.js on port 3000)
├── drawing-flow.js             ← All API routes (the main backend module)
├── netlify.toml                ← Netlify config; routes /api/* to the Lambda function
├── netlify/
│   └── functions/api.js        ← Serverless wrapper (serverless-http@3.2.0)
├── public/
│   ├── index.html              ← SPA shell; loads React + Babel + all JSX files
│   ├── app.jsx                 ← Client-side router (hash-based)
│   ├── cockpit.jsx             ← Main DM view — Kanban queue + all actions
│   ├── inputs.jsx              ← Programme Inputs form (per-project schedule settings)
│   ├── styles.css              ← Global dark-theme styles
│   └── cockpit-kanban.css      ← Kanban-specific styles
├── docs/                       ← Architecture and spec documents
├── push-to-github.bat          ← Windows git commit + push helper
└── package.json
```

---

## The Cockpit (Main UI)

Accessed at the app root (`/`). Designed to sit open permanently on the DM's desktop.

### Kanban Columns (left → right)

| Column | Source | Description |
|--------|--------|-------------|
| **Resubmission — With DT** | `Status = Rejected` **or** `Status = Graded` with `Client Grade` in B / C / Rejected / QA Rejected — in both cases `DT Notified = true` | Everything awaiting a new revision from the DT, whether it was bounced at QA or graded back by the client. One card per drawing, at its current submission only, so a card clears itself as soon as the revision lands. Cards carry days-waiting (from `BIC Since`) and the item's next-delivery due date. |
| **For Review** | `Status = Submitted` | New submissions awaiting DM QA. Longest waiting shown first (BIC Since). Grouped by task/item. |
| **Awaiting Issue** | `Status = Approved` + `Status = Awaiting Issue` | Approved drawings waiting for DM to confirm official issue to client. |
| **Issued** | `Status = Issued` | Drawings issued to client, awaiting client grade (A/B/C/NA). Shows comment file indicator. |
| **Graded** | `Status = Graded`, `DT Notified = false` | Client grades logged but DT not yet notified. |

### Actions

| Action | Trigger | What it does |
|--------|---------|-------------|
| **Approve** | Button on For Review card | Status → Approved; Make moves the (Drawboard-reviewed) PDF to `{Project}/03_Ready For Issue/`, name unchanged |
| **Bounce** | Button on For Review card | Confirm modal → status Rejected, BIC → DT; Make moves the marked-up PDF to `{Project}/02_Rejected/{name}_R{n}.pdf` |
| **Issue** | Button on Awaiting Issue card | Sets status to Issued, updates MDS, fires Make.com issue webhook |
| **Grade (Log Status)** | Button on any Issued card, incl. Review Client Comments | Records the grade (A/B/C/NA for S4/S5, Approved/Rejected for A4.5/PRD/AB — PRD is graded by the factory). Moves logged client comment PDFs to `Client Comments/Reviewed/R_…`; A4.5/PRD Rejected moves the PDF to `05_Client Comments/` (renamed `…_Rejected_{YYMMDD}.pdf`); A4.5/PRD Approved moves it to `06_Signed Off/`. The modal also takes an optional **comment** — a client who replies in words rather than markup — stamped `{YYMMDD} ({Grade}): …` and appended to the MDS `{Stage} Comments`, alongside any PDFs cr-ingest logged there. It is kept on the submission as `Grade Comment` and shown to the DT in the grade email. |
| **Send DT Emails** | Batch button | Fires one summary email per DT covering all their pending notifications |
| **Send Grade Emails** | Batch button | Fires grade notification emails to DTs for all graded submissions |
| **DT filter** | Toolbar dropdown | Filters the whole board to one DT (plus "— No DT —"), so every drawing they're on is visible in the column it currently sits in; the chip beside it shows their total and clears the filter |
| **Scan Comments** | Button | Triggers Make Scenario 3 to find new client comment PDFs in `Client Comments/` folders → MDS comment files + card moves to Review Client Comments |
| **Scan Pending** | Button | Triggers Make.com Scenario 1 to re-process any missed Dropbox uploads |

### Other UI Features

- **Search** — filters all columns by drawing number, task code, or DT name
- **Density toggle** — compact / comfortable card spacing
- **Auto-refresh** — polls every 30 seconds; backs off to 5-minute intervals after 3 consecutive API errors
- **Desktop notifications** — browser push notification when new submissions arrive
- **Multi-select** — select cards across sections for batch actions

---

## Backend API Routes

All routes are mounted from `drawing-flow.js` under `/api/df/`.

### Queue

| Method | Route | Description |
|--------|-------|-------------|
| `GET` | `/api/df/queue` | Single endpoint fetching all queue data in one Lambda invocation. Returns: `submitted`, `rejected`, `approved`, `awaitingIssue`, `issued`, `graded`, `pending`. Runs all Notion queries sequentially to avoid rate limiting. |

### Submissions

| Method | Route | Description |
|--------|-------|-------------|
| `POST` | `/api/df/ingest` | Called by Make.com when a new PDF lands in a project's `01_Pending/`. Parses the file path and filename, creates a Submission row in Notion, and updates the MDS. |
| `PATCH` | `/api/df/submissions/:id/approve` | Approves a submission. Updates Notion status + MDS, returns Dropbox move instructions. |
| `PATCH` | `/api/df/submissions/:id/issue` | Confirms official issue. Updates status to Issued and fires `move-files` to move the PDF from `03_Ready For Issue/` to `04_Issued/` (name unchanged). |
| `PATCH` | `/api/df/submissions/:id/bounce` | Bounces a submission back to DT. Increments QA round, returns Dropbox move instructions. |
| `PATCH` | `/api/df/submissions/:id/log-status` | Logs the client (or, for PRD, factory) grade. Updates MDS grade fields; fires `move-files` for client comments (→ Reviewed/R_), A4.5/PRD Rejected (→ 05_Client Comments, renamed) and A4.5/PRD Approved (→ 06_Signed Off). |
| `POST` | `/api/df/cr-ingest` | Called by Make Scenario 3 per client comment PDF named `{YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo}.pdf` (e.g. `260604_F&P_200_S4_P01_EIT-TMJ-AA-B3-D-I-24217.PDF`). Stage and rev come from the name and pick the Issued submission; Rev may be omitted. Older `{Client}_{YYMMDD}_{DrawingNo}_{Rev}.pdf` names still work (stage from the Issued submission or legacy stage folder). Comments are tracked for S4 / S5 / A4.5 only — PRD is graded in the Hub, not by returned markup. Stores the path in `Comment Paths`; problems show in the ingest feed. Hyperlinked file names go into the MDS `{Stage} Comments` (renamed from `{Stage} Comment Files` on 6 Oct 2026, since the field now holds a file link **or** a typed note — in practice one or the other). |

### Notifications

| Method | Route | Description |
|--------|-------|-------------|
| `POST` | `/api/df/send-dt-emails` | Fires batch DT notification webhook to Make.com — one `dt-summary` action per DT covering all their pending items. Each row shows the file's **current filename** (bounced files keep their `_R#`) above the drawing number, **hyperlinked to that file's own `Share Link`**. Rows are grouped under the folder they sit in, named as plain text. Approved blocks tell the DT to upload DWGs to the named `03_Ready For Issue` folder under the same name, minus any `_R#`. A row with no `Share Link` degrades to plain text, never a dead anchor. |
| `POST` | `/api/df/send-grade-emails` | Fires grade notification emails to DTs via Make.com webhook. |

### Drawings & Inputs

| Method | Route | Description |
|--------|-------|-------------|
| `GET` | `/api/df/drawings` | Query MDS drawings. Accepts `?taskId`, `?stage`, `?status`. |
| `GET` | `/api/df/inputs/:projectId` | Fetch project-level programme inputs (schedule settings). |
| `GET` | `/api/df/inputs/:projectId/:taskId` | Fetch task-level inputs with project defaults as fallback. |
| `POST` | `/api/df/inputs` | Create or update a programme inputs row. |

### Utilities

| Method | Route | Description |
|--------|-------|-------------|
| `POST` | `/api/df/scan-pending` | Triggers Make.com Scenario 1 to re-process the Dropbox Pending folder. |

---

## Notion Databases

### Database IDs

| Env Variable | Database ID | Purpose |
|-------------|-------------|---------|
| `NOTION_DB_SUBMISSIONS` | `36f210e4-582e-80ed-8b2c-e9e245bda433` | One row per submission/QA event (the core log) |
| `NOTION_DB_DRAWINGS` | `13b210e4-582e-8168-923f-f79fa8628b59` | Master Drawing Schedule (MDS) |
| `NOTION_DB_TASKS` | `bb783a35-a407-4637-89c6-78ebc76c8699` | Task/item packages |
| `NOTION_DB_TEAM` | `348210e4-582e-8050-ac70-fd18982185cc` | DT profiles (name, email, initials) |
| `NOTION_DB_PROJECTS` | `5c689434-c2b0-4766-9831-d2b31ef0f8de` | Projects |
| `NOTION_DB_INPUTS` | (set in env) | Programme inputs / schedule settings per project |

### Submissions DB — Key Properties

| Property | Type | Notes |
|----------|------|-------|
| `Submission` | title | Format: `{TaskCode}_{DrawingNo}_{Stage}_{Rev}_{R1}` e.g. `CLG-001_A-101_S4_P01_R1` |
| `Status` | select | `Submitted` → `Approved` / `Rejected` → `Awaiting Issue` → `Issued` → `Graded` |
| `Stage` | select | `S3`, `S4`, `S5`, `A4.5`, `PRD`, `AB` |
| `QA Round` | number | Increments on each bounce; resets when entering a new stage |
| `DT` | relation | Links to Team DB |
| `DT Notified` | checkbox | Set true after batch email sent; used to filter Pending Notification section |
| `Ball In Court` | select | Who currently holds the drawing: `DM`, `DT`, `Architect`, `Contractor`, etc. |
| `BIC Since` | date | When BIC last changed — drives the age indicator and sort order |
| `DM Action` | select | `Approve`, `Bounce`, `Log Status` — records what the DM did |
| `Client Grade` | select | `A`, `B`, `C`, `NA`, `Approved`, `Rejected` |
| `Dropbox Path` | url | Relative path (from `Drawing Submissions/`) — backend reconstructs full path |
| `Folder Link` | url | Dropbox shared folder link, written back by Make at approve/bounce. **No longer read by anything** — see "Why the DT emails link files, not folders" below. Kept so Make's PATCH keeps working. |
| `Revision Due` | date | When the DT's revised submission is due back. At bounce: the next working day, or sooner if needed to land a working day before the stage's submission date (Programme Dates: pinned, else forecast), never before the bounce. At grade: return date + the project's `Revision Days`, in working days. Working days skip weekends and bank holidays. Cleared by a grade that closes the drawing. Drives the due-date chip on cockpit column 1. |
| `Blocked` | checkbox | Manually flag a submission as blocked (excluded from normal queue logic) |
| `Comment Paths` | rich text | Dropbox paths of client comment PDFs logged by cr-ingest (one per line); rewritten to their `Reviewed/R_…` paths at Log Status |

### MDS (Drawings DB) — Fields Written by the Backend

The backend writes to these MDS properties on Approve, Bounce, and Log Status:

| Property | Written on |
|----------|-----------|
| `S4 Submit Date (Actual)` | Approve (S4) |
| `S5 Submit Date (Actual)` | Approve (S5) |
| `C01 Submit Date (Actual)` | Approve (A4.5) |
| `Schedule Production (Actual)` | Approve (PRD) |
| `Model Submit Date` | Approve (S3) |
| `AB Submit Date (Actual)` | Approve (AB) |
| `S4 Status` / `S5 Status` / `PRD Status` / `AB Status` | Log Status |
| `S4 Status Date` / `S5 Status Date` / `PRD Status Date` / `AB Status Date` | Log Status |
| `C01 Sign Off` | Log Status (A4.5, Approved only) |
| Drawing Status | All actions. During QA it follows Ball In Court: DM → DM Review (submitted, DWGs uploaded), DT → DT Review (bounced, approved and awaiting DWGs), unless the drawing's Lock Status is ticked |

**Critical:** Never write to `(Plan)`, `(Adj)`, or formula properties — these will throw Notion API errors.

---

## Submission Stages

| Stage | Label | Approval BIC | Drawing Status on Approve |
|-------|-------|-------------|--------------------------|
| `S3` | S3 - For Coordination | Architect | Client Review |
| `S4` | S4 - For Review and Authorisation | Contractor | Client Review |
| `S5` | S5 - For Review and Acceptance | Architect | Client Review |
| `A4.5` | A4.5 - Authorised Mfg. & Constr. Design | Contractor | Production Updates |
| `PRD` | PRD - For Production | Production | Client Review |

After grading, `POST /api/df/send-grade-emails` finalises Drawing Status for the two sign-off stages: **A4.5 Approved → Production Updates** (DT draws the PRD set), **PRD Approved → Schedule** (factory signed off — the item goes for production scheduling), **either Rejected → DT Review**.
| `AB` | AB - As Built Record Drawings | Project Team | Client Review |

---

## Dropbox & Make.com Integration

### Dropbox Folder Structure (Sept 2026 — project-level Pending)

```
/DESIGN KNOW HOW/TMJ Interiors/
  └── Drawing Submissions/
        └── {ProjectNo}/            e.g. 24-367
              ├── 01_Pending/           ← DTs upload ALL stages here: {Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}.pdf
              ├── 02_Rejected/          ← Bounce moves the PDF here as {original name}_R{n}.pdf
              ├── 03_Ready For Issue/   ← Approve moves the PDF here (filename unchanged); DT email links here; DTs add DWGs here
              ├── 04_Issued/            ← Issue (cockpit) moves the PDF here, filename unchanged (DWGs stay in 03)
              ├── 05_Client Comments/   ← all client returns (architect or principal contractor), told apart by filename:
              │     │                     client comment PDFs (DM drops in): {YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo}.pdf
              │     │                     A4.5 (C01) & PRD Rejected (Log Status):  {Item}_{Stage}_{Rev}_{DrawingNo}_Rejected_{YYMMDD}.pdf
              │     └── Reviewed/       ← graded comment PDFs moved here as R_{original name}
              └── 06_Signed Off/        ← A4.5 (C01) & PRD Approved: Log Status moves the PDF here from 04_Issued, filename unchanged
```

Folder matching ignores the `NN_` prefix, so un-numbered folders (`Pending`, `Rejected`, …) still work.
If a Pending folder is renamed, files that re-surface at the new path are matched to their existing
Submitted row by filename and repointed — not ingested twice.

Stage in a filename may be written `A45` or `A4-5` as well as `A4.5` — all three are read as A4.5. `PRD` has no aliases.

Derivative items (`Suffix 200` and `Suffix 200_1` are separate items in Tasks) are written the same way in
a filename: `200_1_S4_P01_{DrawingNo}_{Initials}.pdf`, and in a client comment name
`{YYMMDD}_{Commenter}_200_1_{Stage}_{Rev}_{DrawingNo}.pdf`. The item is read off the Tasks title
(`Suffix 200` never matches `Suffix 200_1`), so a submission can no longer land on the wrong item; if the
number in the filename doesn't exist as an item, ingest reports it rather than guessing.

C01 return file name: `{Item}_{Stage}_{Rev}_{DrawingNo}_{Grade}_{YYMMDD}.pdf`. Scan Comments skips any file
named like this (backend and Make filter), so it's never mistaken for a client comment.
Legacy stage-level `{Project}/{Stage}/Client Comments/` folders still work (stage taken from the folder).

`01_Pending/`, `02_Rejected/` and `05_Client Comments/` are set up per project by hand (the Bounce
route moves straight into `02_Rejected/` without creating it). `03_Ready For Issue/`, `04_Issued/`,
`06_Signed Off/` and `Reviewed/` are created by Make on first use if missing.

The `DROPBOX_ROOT` constant in `drawing-flow.js` is set to `/DESIGN KNOW HOW/TMJ Interiors`. Notion stores only the relative path from `Drawing Submissions/` onward; the backend reconstructs the full path when returning move instructions.

**Legacy:** the old per-stage layout (`{ProjectNo}/{Stage}/Pending/`, approved files in
`{ProjectNo}/{Stage}/Suffix NNN/`) is still understood by the backend so drawings already in
flight keep working. In-flight legacy files are moved to the new project-level `03_Ready For Issue/` /
`02_Rejected/` folders when actioned. Legacy branches are marked `LEGACY` in `drawing-flow.js`.

### Filename Convention

```
{Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}.pdf     e.g. 003_S4_P01_EIT-TMJ-AA-B2-D-I-45120_GF.pdf
```

- `Item` — item number in digits, matching "Suffix NNN" in the Tasks DB (e.g. `003`)
- `Stage` — `S3`, `S4`, `S5`, `A4.5`, `PRD` or `AB` (case-insensitive)
- `Rev` — e.g. `P01`–`P03` (preliminary) or `C01`–`C03` (construction)
- `DrawingNo` — full drawing number; hyphens only, **no underscores**
- `Initials` — **required**; the DT's initials, matched against the Team DB name (e.g. Greig
  Fensome → `GF`) to set the `DT` relation on the Submission. A file without initials is rejected.
  If the initials don't match anyone, the DT falls back to the Item's `Person` (Tasks DB) and the
  cockpit feed flags it; if that's empty too, the Submission is created with no DT and flagged.
- Bounced files keep the full name plus `_R{n}`, e.g. `003_S4_P01_…_GF_R1.pdf`.

Files that don't match are rejected at ingest with a specific reason in the cockpit feed
(wrong section count, unknown stage, bad rev, old-style name, etc.).

### Make.com Scenarios

| Scenario | Trigger | What it does |
|----------|---------|-------------|
| **Scenario 1 — Ingest** | New PDF in any project `01_Pending/` folder (filter: path contains `pending/`) (recursive watch on `Drawing Submissions`) | Calls `POST /api/df/ingest`; backend parses path and filename, creates Submission row |
| **Scenario 2 — Actions Hub** | Webhook from backend (`MAKE_ACTIONS_WEBHOOK`) | Handles Dropbox file moves (approve/bounce), sends DT notification emails, triggers client review ingest |
| **Scenario 3 — Client Comment Ingest** | Webhook (`MAKE_CR_INGEST_WEBHOOK`), fired by the cockpit’s Scan Comments button **and** by the `scan-comments-cron` Netlify scheduled function (08:05/12:05/16:05/20:05 UTC) | Lists `Drawing Submissions` recursively and POSTs each unreviewed comment PDF to `POST /api/df/cr-ingest`. Filtered to `client comments/` paths, non-`R_` names, and files modified in the **last 7 days** — the window keeps a long-standing unreviewed backlog from being re-POSTed on every run, which is what the operations budget actually pays for (one op per file, per run). |
| **Scenario 4 — Issue Files** | Webhook from backend (`MAKE_ISSUE_FILES_WEBHOOK`), action `issue-files` | Lists the project’s `03_Ready For Issue/`, moves **every** file whose name carries the issued drawing number (PDF, DWGs, anything else) into `04_Issued/`. Without the env var the backend falls back to moving the PDF alone. **A file that can’t move is _not_ skipped:** the move module carries `builtin:Break` (retry 3×, 2 min apart) and the scenario is `sequential`, so a failure parks in the DLQ and every later payload queues behind it indefinitely. This stalled from 8–13 Oct 2026 — ten drawings showed as Issued in Notion while their PDFs sat in `03_Ready For Issue`. Clear the incomplete executions to release the queue. |

### Make.com Webhook Actions

The backend fires `MAKE_ACTIONS_WEBHOOK` with an `action` field. Make.com routes based on this:

| Action | Triggered by | Payload |
|--------|-------------|---------|
| `approve` | Approve endpoint | `dropboxMove` (`from`, `toFolderParent`, `toFolderName`, `toFolder`, `newFilename`) |
| `bounce` | Bounce endpoint | `dropboxMove` (same shape — Make **moves**, never deletes) |
| `move-files` | Log Status, Issue | `moves[]` of the same shape — client comments → Reviewed/R_, A4.5/PRD Rejected → 05_Client Comments, A4.5/PRD Approved → 06_Signed Off, Issue → 04_Issued |
| `dt-summary` | Send DT Emails button | Per-DT summary of actioned submissions for email |
| `issue` | Issue endpoint | Submission details for issue notification |
| `grade-summary` | Send Grade Emails button | Per-DT summary; folder block per return folder (Reviewed, 05_Client Comments for C01 rejections, or 06_Signed Off) |
| `cr-ingest` | Client Review ingest | Triggers Scenario 1 equivalent for comment PDFs |

---

## Environment Variables

Set these in Netlify → Site Settings → Environment Variables, and in a local `.env` file for development.

```env
# Notion
NOTION_TOKEN=ntn_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Notion Database IDs
NOTION_DB_SUBMISSIONS=36f210e4-582e-80ed-8b2c-e9e245bda433
NOTION_DB_DRAWINGS=13b210e4-582e-8168-923f-f79fa8628b59
NOTION_DB_TASKS=bb783a35-a407-4637-89c6-78ebc76c8699
NOTION_DB_TEAM=348210e4-582e-8050-ac70-fd18982185cc
NOTION_DB_PROJECTS=5c689434-c2b0-4766-9831-d2b31ef0f8de
NOTION_DB_INPUTS=                              # Set once Inputs DB is created in Notion

# Make.com
MAKE_ACTIONS_WEBHOOK=                          # Scenario 2 webhook URL
MAKE_CR_INGEST_WEBHOOK=https://hook.eu1.make.com/xxxx      # Client-review ingest webhook URL (Scenario 3)
MAKE_ISSUE_FILES_WEBHOOK=https://hook.eu1.make.com/xxxx    # Issue-files webhook URL (Scenario 4)
MAKE_SCENARIO_ID=                              # Scenario 1 ID (for Scan Pending button)
MAKE_API_KEY=                                  # Make.com API key
MAKE_API_ZONE=eu1                              # Make.com region

# Local dev only
PORT=3000
```

---

## Deployment

**Platform:** Netlify
**Auto-deploy:** Yes — any push to GitHub `main` branch triggers a build

### Netlify Configuration (`netlify.toml`)

```toml
[build]
  functions = "netlify/functions"
  publish   = "public"

[[redirects]]
  from = "/api/*"
  to   = "/.netlify/functions/api/:splat"
  status = 200

[[redirects]]
  from = "/*"
  to   = "/index.html"
  status = 200

[functions."scan-comments-cron"]
  schedule = "5 8,12,16,20 * * *"
```

All `/api/*` requests are routed to the single Lambda function at `netlify/functions/api.js`, which wraps the Express app via `serverless-http@3.2.0`. The `public/` folder is served as static files.

`netlify/functions/scan-comments-cron.js` is a **scheduled function**, not part of the Express app. It fires Scenario 3’s webhook four times a day, a few minutes after each Scenario 1 ingest poll, so client comments are picked up without anyone pressing Scan Comments. Driving the schedule from Netlify rather than from a Make scenario keeps the trigger off the Make operations budget entirely.

### Local Development

```bash
# Install dependencies
npm install

# Start local server (port 3000)
node server.js
# or
start.bat
```

### Deploy to Production

```bat
# From Windows — commits and pushes to GitHub (Netlify auto-deploys)
push-to-github.bat
```

---

## Rate Limiting Notes

Notion's API is limited to approximately 3 requests/second per integration token. The `GET /api/df/queue` endpoint is designed to handle this:

1. All 6 status group queries run sequentially with 200ms gaps
2. All unique DT IDs are resolved in one pass (cached in memory per request)
3. The issued-comment check runs sequentially with 100ms gaps
4. Total Notion API calls per queue load: ~10–15 (regardless of submission volume)

If the cockpit gets repeated 502 errors (Lambda crash), check for syntax errors in `drawing-flow.js` first — the file is vulnerable to tail truncation when large edits are made via AI tooling. Always run `node --check drawing-flow.js` before pushing.

---

## Key Business Logic

### QA Round Counter

Each time a drawing is bounced, `QA Round` increments. It resets to 1 when a drawing enters a new stage (S3 → S4 → S5 etc.). This means a drawing can be R3 in S4 and R1 in S5 simultaneously.

### Bounced Column Filter

The "Resubmission — With DT" cockpit column answers one question: is the ball with the DT? Two routes get it there — a QA bounce (`Status = Rejected`) and a client grade that asks for a new revision (`Status = Graded` with `Client Grade` B, C, Rejected or QA Rejected). Grades A and NA ask for nothing further, so they close instead.

The column is built by running `DFLanes.latestPerDrawing()` over every fetched status and keeping the rows whose lane is `resubmission`, so a card clears itself the moment the revision lands. Superseding ranks **stage before QA round**: a drawing graded at S4 R2 and resubmitted at A4.5 R1 has left the DT even though `1 < 2`, which a QA-round comparison alone gets wrong. This replaced an earlier client-side `maxQaByDrawing` check that only compared rounds.

Before this, `laneOf()` sent every graded, DT-notified row to the terminal `closed` lane, which never renders on the board — so a grade of B or C vanished from the cockpit the instant the grade emails went out, despite the DT still owing a new rev. That was ~39 live drawings of invisible work.

Two dates appear on each card:

- **Days waiting** — the existing `k-age` chip, from `BIC Since`, amber past 7 days and red past 14.
- **Due date** — from the Item (not the drawing): `2nd DT Delivery (Adj)`, falling back to `2nd Submission Date (Plan)` then `Constr. DT Delivery (Plan)`. Red when overdue, amber within 3 days. It is a per-item programme date, so it is the same for every drawing on that item and does not advance round to round — a chase date, not a per-drawing deadline. `2nd DT Delivery (Adj)` is used first because it is the field actually maintained: it is set on ~90% of the items that currently have work with a DT, where the per-stage fields are set on under a fifth.

### Blocked is its own lane

A drawing can be parked at any stage, so `blocked` is not a position in the pipeline — `laneOf()` checks it before everything except `Schedule` placeholders and overrides whatever lane the drawing would otherwise sit in. The point is that a parked drawing stops inflating a queue that reads as "someone owes us this": it leaves the pipeline column it was parked from and is counted once, in "Blocked — Awaiting Info".

It sits at the end of the active lanes rather than among them, because the board reads left to right as the flow and parked work is not part of that flow. It stays visible (rather than going terminal like `closed`) because a blocked drawing is the one most easily forgotten.

The flag is the `Blocked` checkbox on the submission, set and cleared by Hold / Unblock in the cockpit. **It only works if Hold is actually used** — at the time this landed it was set on 1 of the 72 drawings in column 1, so drawings genuinely waiting on information were reading as chases.

### Why the DT emails link files, not folders

The DT emails used to carry exactly one hyperlink per folder block, built from the submission's `Folder Link`. That property is a **snapshot of wherever the PDF sat when Make wrote it**, so every drawing actioned before the folder restructure mailed out a link to a `{Project}/{Stage}/Suffix {NNN}/` folder that no longer exists. Newer drawings linked fine, which is why the symptom looked random until it was pinned to the age of the file.

A Dropbox shared link is bound to the **file**, not to a path, so it keeps working when the flow moves the PDF between `01_Pending`, `02_Rejected`, `03_Ready For Issue` and `04_Issued`. So the link moved onto the filenames — one per file, in both `dt-summary` and `grade-summary` — and the folder heading became plain text. 162 of the 186 legacy-layout submissions already have a `Share Link`.

Three things went with it:

- **`folderLinkFor()` and its borrow pass** — a lookup that hunted a sibling submission with a populated `Folder Link` whenever Make had not written one. Nothing to borrow now.
- **The sibling fan-out** in `PATCH /api/df/submissions/:id/folder-link` — it copied the link onto every other submission in the Suffix so the email would find one. That was a Notion write per sibling on every approve and bounce. The endpoint still records the link on the row Make PATCHes, so Make needs no change.
- **The `Folder Link` gate** on pending notifications. Approved and Rejected rows were withheld from the notify queue until Make had PATCHed a link back. With the link gone from the email the gate only stranded drawings whose Make run had failed — a notification the DM could never send.

`grade-summary` is the exception, and it carries **no hyperlink at all**. Linking the drawing's own `Share Link` there sends the DT to the original submission — the document with none of the client's mark-up on it — which is worse than no link. Instead each drawing row names **the exact file to open**, in full, under the folder named in the heading:

| Return kind | Filename shown | Source |
|---|---|---|
| `reviewed` (S3/S4/S5) | the `R_`-prefixed mark-up as it now stands | `Comment Paths`, already rewritten to the Reviewed paths by log-status |
| `grade-returns` (A4.5/PRD Rejected) | the renamed grade-return PDF | basename of `Dropbox Path` after the log-status move |
| `signed-off` (A4.5/PRD Approved) | the file, name unchanged | basename of `Dropbox Path` |

A real link to the Reviewed *folder* would need Make to mint a Dropbox shared link for it and PATCH it back, which is a Scenario 2 change and a new property. Not done — the filename plus the folder name was judged enough.

### One source for the lanes

`public/lanes.js` is now loaded in the browser too (a `<script>` in `index.html`, ahead of the components), which is what its header always claimed. Before this it was only ever required by the Netlify function bundle, and the cockpit kept its own duplicate bucket logic.

### Revision Days

On Approve, the backend calculates a due date for the client review period using working days. The number of revision days is read from the Project record in Notion (defaults to 7 working days if not set).

### Drawing Type Inference

The backend infers the drawing type (Drawing / Sketch / Model / Schedule) from the drawing number pattern: `-D-`, `-SK-`, `-M-`, `-L-`. This is written to the MDS `Dwg No. Assigned` field on first submission.

---

### Rejected files must not fail the HTTP call

`POST /api/df/ingest` and `POST /api/df/cr-ingest` both run behind Make HTTP modules configured
with **`stopOnHttpError: true`**. On that setting a 4xx does not just fail one file — it aborts the
whole execution, so every file queued behind it in that poll is dropped until the next run. One
DT typo could silently stall everyone else’s submissions for four hours.

So the two routes distinguish two kinds of failure:

- **Per-file data problems** — unparseable filename, path not inside a project `01_Pending/`,
  unknown item, drawing missing from the MDS — return **200** with `{ ok: true, rejected: true,
  error, detail, received }` via the `rejectedFile()` helper. Make carries on to the next file;
  the rejection surfaces to the DM in the ingest notification feed, which is where it belongs.
- **Infrastructure failures** — a Notion lookup or page-create error — still return **5xx** on
  purpose, so the bundle fails loudly and can be retried.

A malformed request from Make itself (no `filePath` / no `filename`) also still returns 400: it
would fail on the very first bundle, which makes a broken mapping obvious rather than silent.


### A drawing filed in the wrong project folder

The filename is `{Item}_{Stage}_{Rev}_{DrawingNo}_{Initials}` and carries **no project code**, so
the Dropbox path is the only thing that says which project a submission belongs to. Suffix
numbers are effectively unique across projects, so `findTask` returned its single candidate
without ever consulting the project, and the submission was filed under whatever folder the
PDF happened to be dropped in — right Item, right MDS drawing, wrong project in the title and
`Dropbox Path`. It happened twice in eight days, silently both times: `97564` S5_R5 under
24-354, and `27221`/`27229` S5_R3 under 24-367.

For EIT the drawing number does encode the project — `AA` is the Auditorium (24-354), `PP` the
Observation Hall (24-367) — which is what makes these obvious to a human reading the filename.
The code does not rely on that mapping, since it only holds for EIT. Instead ingest resolves
the Task's `Projects` relation and compares the project code against the folder:

- Codes come from `Project Name` (`"24-367 - EIT Observation Hall"` → `24-367`) and are
  compared **exactly**. The PCSA projects are superseded, but their Items are still in the
  Tasks DB under `Suffix NNN (PCSA)` names and remain `findTask` candidates — suffix 003 alone
  resolves to four projects (24-354, 24-354_1, 24-334, 24-367). Treating `24-354_1` as a match
  for a file in `24-354/` would let live work bind to a superseded item.
- A mismatch is a **per-file rejection**, not an error: 200 with `rejected: true` and a feed
  message naming both projects, so the rest of the poll continues.
- A Task with no resolvable project yields `[]`, which **never blocks** — a false rejection
  stops legitimate work, which is worse than the mis-filing being guarded against.

`findTask`'s own disambiguation was also broken: it read `Projects` as a **rollup** when it is a
**relation**, so the lookup always returned `undefined`, the project test never matched, and it
fell through to `candidates[0]` — picking an arbitrary project's item whenever a suffix was
shared. It now resolves the relation, and returns no match rather than guessing.


## Future Development

- **Workflow 2 (commercial control)** — contract hours vs allocated vs actual, variation handling — see `docs/WORKFLOW-2-BRIEFING.md`. Do not build until explicitly scoped.
- **Programme Inputs form** — the `/inputs` route has placeholder UI; backend routes exist but the form UI (`inputs.jsx`) is not fully wired

Tests: `node tests/parsing.test.js` and `node tests/routes.test.js` (no dependencies — Notion, Make and
Netlify Blobs are mocked). Run both plus `node --check drawing-flow.js` before every push.

When extending the backend, mount new routes in `drawing-flow.js` following the existing pattern. All routes receive `(app, notion)` via the module export. Never add routes directly to `app.js` — that file only mounts the drawing-flow module and the static file server.


### Drawings with no client approval

Tick **No Client Approval** on the MDS drawing and the drawing goes to a supplier rather than out for client approval. It is not a terminal state: Issue moves the PDF `03_Ready For Issue` → `04_Issued` as normal and the submission goes to **Issued**, but **Ball In Court becomes Supplier** and **Drawing Status becomes With Supplier** rather than Client Review, so both the board and the MDS say where the drawing actually is. The card stays on the board under Awaiting Comments reading **With Supplier**. Close it off with Revise / No Action when the supplier is done or comments come back. The cockpit shows these as **Issue → Supplier** before you press anything, and the Issue modal says it will complete the drawing. Without the tick nothing changes. If the MDS drawing can't be read the normal client route is used, since parking a drawing is recoverable and closing one is not.


### QA rejection by the client's document controller

A drawing can come back during the Awaiting Comments period without ever reaching the reviewer — bounced at the client's document control gate on title block, revision or file naming. **QA Rejected** is a fourth button in the grading modal on **S4, S5 and A4.5**; the date and comment box apply as normal and the reason rides out to the DT in the grade email as *"Rejected by the client's document control — correct the drawing and resubmit"*.

It is logged like a grade but it is not one: `{Stage} Status` and its date are left untouched, since the client never gave a verdict. Drawing Status goes to **DT Review**, and for A4.5 the issued PDF stays in `04_Issued` — it was issued; it was the paperwork that failed. The DT corrects it and resubmits at the next revision.

### S3 — coordination sketches to the architect

S3 sketches carry an official drawing number but often have no DWGs, which used to park them at Approved forever because only a DWG upload reaches Awaiting Issue. The Issue button now opens from an Approved card too and offers **Issue anyway**, with a warning that no DWGs have been uploaded.

S3 is in `COMMENT_STAGES`, so cr-ingest logs the architect's mark-ups into **S3 Comments** and moves the card to Review Client Comments. Closing it off records the date and comments against two outcomes rather than a grade — **Revise** sends the sketch back to the DT (Drawing Status *DT Review*), **No Action** closes the loop (*Complete*). Neither writes a status field, because coordination feedback is not an approval.


**Sketches take coordination outcomes at any stage.** A drawing numbered `-SK-I-`, or anything at stage S3, is closed off with **Revise** / **No Action** rather than A/B/C — whatever stage it was submitted at. The drawing number is the test rather than `Dwg No. Assigned`, because only 79 of the 182 SK-I drawings are tagged *Sketch* (97 have no kind set, 6 are tagged *Drawing*). A sketch outcome never writes `{Stage} Status` or its date.

## Production tab (20 Nov 2026)
Toolbar toggle **Design | Production**. A4.5 drawings are the client-facing manufacturing drawings; PRD drawings are separate supporting sketches that go through the normal flow. Rules: `phaseOf` / `productionLaneOf` / `supplyDoneFor` in `public/lanes.js`; tests in `tests/production-lanes.test.js`.
- Where a drawing is after sign-off lives on its MDS row: **Production Stage** (Awaiting Supply Drawings / To Be Scheduled / In Production / Awaiting As Built / Complete) plus **Production Log** (one line per move).
- Columns: A4.5 signed off — decide → Awaiting supply drawings → To be scheduled → In production → Awaiting install → Awaiting as-built → As-built review.
- **Contract Route** (Tasks DB, set per item from the card or in batch) decides the moves offered on a signed-off A4.5: In-house / Supply Only → Supply dwgs or To schedule; Supply & Install → To supplier (In production); Install Only (also site-only drawings) → Awaiting install. Cards drawn by an Outsourced / By Supplier DT show an Outsourced badge.
- **Scheduled…** asks for the date the WO was raised: written to the drawing's Schedule Production (Actual) and the item's WO Raised (previous value kept in the log for Move back). Then **Installed** (from In production or Awaiting install), **Complete**, **Move back**.
- Batch bar on the Production tab: Move to (any stage), Scheduled (one WO date for all ticked To be scheduled cards), Set route, Move back. Runs one card at a time; failures listed at the end.
- Awaiting supply drawings moves itself to To be scheduled once every PRD on the item is signed off.
- PRD signed off (factory / supplier) → In production, **Complete** closes it; no as-built.
- Sign-off Drawing Status at send-grade-emails: A4.5 Approved → Schedule, PRD Approved → In Production. AB Approved also sets Production Stage Complete.
- `GET /api/df/production-stages` (stages + routes), `POST /api/df/drawings/:drawingId/production {to, woDate?}`, `POST /api/df/items/:itemId/route {route}`. `/api/df/submissions` also serves `Schedule` and `Complete`.
- The Submissions **Manual Move** checkbox from the first version is unused and can be deleted.


### Comment inbox (15 Dec 2026)

Client comment PDFs can be saved into `{ProjectNo}/05_Client Comments/00_Inbox` under whatever
name they came with. Before each comment scan (the 08:05/12:05/16:05/20:05 schedule, and the
cockpit's Scan Comments) Drawing Flow sorts every project's inbox:

- **Drawing**: the full drawing number in the name, or its last run of 4+ digits (`34260`),
  matched only against that project's submissions out for comment (Status Issued, client
  approval). A name matching two drawings goes to Check.
- **Revision / stage**: from the name if there (`P03`, `S5`); otherwise the latest one out for
  comment for that drawing.
- **Commenter**: the usual commenters by any of their spellings — `F&P` (FOS, Foster & Partners),
  `AXS` (Axis), `LOR` (Laing O'Rourke), `WSP` — set in `COMMENTERS` in drawing-flow.js; else a short name already used in that project's comment files (`F&P`, `LOR`), or
  else the one word left once the drawing number, revision, dates and words like "comments" are
  taken out. If that isn't clear, Check.
- **Date**: the day the file was saved.
- **Past comments** (Dec 2026): a file for a drawing that isn't out for comment, or for an earlier
  revision, is filed against that earlier round — a graded or complete submission at the
  revision in the name, or, for rounds from before Drawing Flow, the MDS drawing: its
  `{S4|S5|C01} Submit Date (Actual)` is the record that the stage went out, its Item relation gives
  the item, the stage comes from the name (A4.5 for a C revision), and the revision must be earlier
  than the drawing's current Rev. The revision must be in the
  name. At the scan, comments for a round the drawing has moved past (MDS Rev is later) are
  logged on the MDS and filed in `Reviewed/` with a success message, not a warning.

The file is renamed `{YYMMDD}_{Commenter}_{Item}_{Stage}_{Rev}_{DrawingNo}.pdf` and moved up into
05_Client Comments, where the scan picks it up as usual. Anything it can't place goes to
`00_Inbox/Check` with a `… - why.txt` beside it and a cockpit notification; fix the name and save
it back into 00_Inbox. Needs Drawing Flow's Dropbox settings (`DROPBOX_APP_KEY`,
`DROPBOX_APP_SECRET`, `DROPBOX_REFRESH_TOKEN`). `POST /api/df/sort-comment-inbox` runs it on demand.

### Comments that arrive after the grade (2 Dec 2026)

If a client comment PDF lands for a revision that has already been graded (graded from the client's email before the scan saw the file), cr-ingest no longer stops at "no Issued submission". It finds the **Graded** submission at the same stage and revision, logs the PDF on the MDS `{Stage} Comments` if it isn't there yet, adds the `Reviewed/R_` path to the submission's `Comment Paths`, and fires `move-files` (`reason: "late-comments"`) to file it in `Reviewed/`. The feed shows a **warning** saying whether the grade email has already gone (forward the PDF to the DT) or not (it will be linked when sent). This check runs before the dedupe, so a file an earlier scan logged but left loose in `05_Client Comments` is tidied on the next scan.

The Review Comments column now uses comments logged at the submission's **own stage and revision**. It used to treat a drawing as commented if any comment stage had entries, so an A4.5 went straight to Review Comments on the strength of its S4/S5 comments.

### Merged comment PDFs (16 Dec 2026)

When a file's name doesn't place it, the sorter reads the drawing numbers off its pages (the PDF's
text; scans with no text can't be read and go to Check). Up to two such PDFs a scheduled run, one
from the cockpit's Scan Comments; the rest wait for the next run.

- **Each page belongs to one drawing:** the MDS drawing number printed on it most often (the last
  printed if tied, usually the title block's). A page with none goes with the page before.
- **One drawing:** the file is placed under its name plus the drawing number (and the latest
  revision printed on it, if the name has none); the PDF itself isn't changed.
- **Several drawings:** split into one PDF per drawing, `{original name}_{DrawingNo}[_{Rev}].pdf`,
  saved back into 00_Inbox and sorted in the same run like any other file (renamed into
  05_Client Comments, or to Check with a note). The original goes to `00_Inbox/Split`. A
  notification lists the parts and their pages.

**Time.** A normal Netlify function gets seconds, and reading and splitting a set of drawings can
take longer. So the sort works to a time budget (6–7 s from the cockpit, 20 s on the schedule):
it reads at most one or two PDFs a run, makes the parts one at a time, and keeps a split's
progress between runs (Netlify Blobs store `comment-splits`). Whatever is left is handed to
`netlify/functions/sort-inbox-background.js`, a Background Function (up to 15 minutes, available on
Personal plans), which works through the rest and then fires the comment scan. While it runs, the
quick runs leave merged PDFs to it. The cockpit gets a notification either way.

### Tidy 05_Client Comments (16 Dec 2026)

`GET /api/df/tidy-client-comments` lists what would happen (nothing changes): every comment PDF in a
project's `05_Client Comments` whose round is not out for comment (no Issued submission for that
drawing, stage and revision) would go to `Reviewed/R_{name}`; the rest stay. Add `?run=yes` (or POST)
to do it, in the background function: each moved file is logged on the MDS (`{Stage} Comments`,
`{Stage} Client Reviewers`) if it isn't already, and added to the Comment Paths of its graded or
complete submission. A cockpit notification reports what moved, what stayed and what was skipped
(names not in the comment format, grade returns).

