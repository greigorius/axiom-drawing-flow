// Comment inbox, the slow part (Dec 2026).
//
// Reading merged comment PDFs and splitting them one PDF per drawing can take longer than a normal
// Netlify function is allowed (seconds). A Background Function (the "-background" name) runs for up
// to 15 minutes, on all plans now including Personal. Scan Comments and the schedule sort what they
// can in their own few seconds, then POST here when anything is left; this works through the rest
// and fires the comment scan so the new parts are picked up. Netlify answers the caller with 202
// straight away. It retries a failed run twice; the sort is safe to repeat (split progress is
// kept, and files already sorted have left the inbox).

const WEBHOOK = process.env.MAKE_CR_INGEST_WEBHOOK || process.env.MAKE_ACTIONS_WEBHOOK;

exports.handler = async (event) => {
  try { require("@netlify/blobs").connectLambda(event); } catch {}
  const { Client } = require("@notionhq/client");
  const { sortCommentInbox, runTidyComments } = require("../../drawing-flow");
  let task = null; try { task = JSON.parse(event.body || "{}").task || null; } catch {}
  if (task === "tidy") {   // move the older comments in 05_Client Comments to Reviewed
    try { console.log("[tidy-background]", JSON.stringify(await runTidyComments(new Client({ auth: process.env.NOTION_TOKEN })))); }
    catch (err) { console.error("[tidy-background] failed:", err.message); return { statusCode: 500 }; }
    return { statusCode: 200 };
  }
  let r;
  try {
    r = await sortCommentInbox(new Client({ auth: process.env.NOTION_TOKEN }), { maxMerged: 20, budgetMs: 12 * 60 * 1000, background: true });
    console.log("[sort-inbox-background]", JSON.stringify(r));
  } catch (err) {
    console.error("[sort-inbox-background] failed:", err.message);
    return { statusCode: 500 };
  }
  // New files in 05_Client Comments: have the comment scan log them
  if (WEBHOOK && r && r.sorted && r.sorted.length) {
    try {
      await fetch(WEBHOOK, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cr-ingest", requestedAt: new Date().toISOString().slice(0, 10), source: "inbox-background" }) });
    } catch (err) { console.error("[sort-inbox-background] scan hook failed:", err.message); }
  }
  return { statusCode: 200 };
};
