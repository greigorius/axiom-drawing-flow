// Scheduled client-comment scan.
//
// Scenario 3 (Client Comment Ingest) is webhook-only: it has no trigger of its own and runs
// solely when something POSTs its hook. That was a deliberate choice to save Make credits over
// continuous folder-watching — see the note on /api/df/scan-comments — but it meant comments
// were only picked up when someone remembered to press Scan Comments in the cockpit. Between
// 6 and 14 October 2026 nobody did, and a week of client comments went un-ingested.
//
// This fires the same hook on a schedule from Netlify instead of from Make, so the trigger
// itself costs no Make operations. The schedule lives in netlify.toml and runs a few minutes
// after each Scenario 1 ingest poll, so a drawing is in Notion before its comments arrive.
//
// Scenario 3 only forwards PDFs modified in the last two days, and /api/df/cr-ingest dedupes
// against what is already recorded in Notion, so running this repeatedly is safe and cheap.

const WEBHOOK = process.env.MAKE_CR_INGEST_WEBHOOK || process.env.MAKE_ACTIONS_WEBHOOK;

// Before the scan, sort each project's 05_Client Comments/00_Inbox: comment PDFs saved under any
// name are renamed to the comment naming and moved up, so the scan finds them (see
// sortCommentInbox in drawing-flow.js). Needs Drawing Flow's Dropbox settings; skipped without.
async function sortInbox(event) {
  try {
    try { require("@netlify/blobs").connectLambda(event); } catch {}
    const { Client } = require("@notionhq/client");
    const { sortCommentInbox } = require("../../drawing-flow");
    const r = await sortCommentInbox(new Client({ auth: process.env.NOTION_TOKEN }));
    console.log("[scan-comments-cron] inbox:", JSON.stringify(r));
  } catch (err) { console.error("[scan-comments-cron] inbox sort failed:", err.message); }
}

exports.handler = async (event) => {
  // Drawing Flow lists 05_Client Comments itself now (Make's listing stopped at 1,000 files, so the
  // newest comments were missed): hand the sort and the scan to the background function
  if (process.env.DROPBOX_APP_KEY && process.env.URL) {
    try {
      const r = await fetch(`${process.env.URL}/.netlify/functions/sort-inbox-background`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task: "scan" }) });
      console.log(`[scan-comments-cron] background scan started (${r.status})`);
      return { statusCode: 200, body: JSON.stringify({ ok: r.status === 202 }) };
    } catch (err) { console.error("[scan-comments-cron] background scan failed to start:", err.message); }
  }
  await sortInbox(event);
  if (!WEBHOOK) {
    console.error("[scan-comments-cron] MAKE_CR_INGEST_WEBHOOK / MAKE_ACTIONS_WEBHOOK not set — nothing fired.");
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "webhook env var not set" }) };
  }

  const requestedAt = new Date().toISOString().slice(0, 10);
  try {
    const resp = await fetch(WEBHOOK, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ action: "cr-ingest", requestedAt, source: "netlify-schedule" }),
    });
    // Make answers 200 on receipt, which says nothing about whether the scan succeeded — the
    // scenario's own DLQ is what catches that now. Log the status so a rejected hook is visible.
    if (!resp.ok) {
      console.error(`[scan-comments-cron] hook returned ${resp.status}`);
      return { statusCode: 502, body: JSON.stringify({ ok: false, status: resp.status }) };
    }
    console.log(`[scan-comments-cron] cr-ingest fired (${requestedAt})`);
    return { statusCode: 200, body: JSON.stringify({ ok: true, requestedAt }) };
  } catch (err) {
    console.error("[scan-comments-cron] hook failed:", err.message);
    return { statusCode: 502, body: JSON.stringify({ ok: false, error: err.message }) };
  }
};
