// Outreach core: pure helpers plus small file-backed stores.
// No dependencies; Node 22+ (global fetch).
import fs from "node:fs";
import path from "node:path";

export const RESEND_URL = "https://api.resend.com/emails";

export function normEmail(e) {
  return String(e || "").trim().toLowerCase();
}

export function isEmail(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());
}

/** Resend tag values allow only ASCII letters, numbers, underscores and dashes. */
export function tagValue(v) {
  return String(v).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256);
}

export function loadCampaign(file) {
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  const errors = [];
  for (const k of ["campaign", "from", "replyTo", "prospects"]) {
    if (!c[k]) errors.push(`missing "${k}"`);
  }
  const ids = new Set();
  for (const p of c.prospects || []) {
    if (!p.id) errors.push("prospect without id");
    if (ids.has(p.id)) errors.push(`duplicate id ${p.id}`);
    ids.add(p.id);
    if (p.email && !isEmail(p.email)) errors.push(`${p.id}: invalid email "${p.email}"`);
    if (p.email && (!p.subject || !p.body)) errors.push(`${p.id}: email set but subject/body missing`);
  }
  if (errors.length) throw new Error(`Invalid campaign file ${file}:\n - ${errors.join("\n - ")}`);
  return c;
}

export function saveCampaign(file, c) {
  fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n");
}

/** Append-only JSON-lines store. */
export class JsonlStore {
  constructor(file) {
    this.file = file;
  }
  all() {
    if (!fs.existsSync(this.file)) return [];
    return fs
      .readFileSync(this.file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
  append(rec) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(rec) + "\n");
  }
}

export function stores(stateDir) {
  return {
    ledger: new JsonlStore(path.join(stateDir, "sent-ledger.jsonl")),
    suppression: new JsonlStore(path.join(stateDir, "suppression.jsonl")),
    responses: new JsonlStore(path.join(stateDir, "responses.jsonl")),
  };
}

/**
 * Decide, per prospect, whether it may be sent now.
 * Rules: needs an email, explicit approval, not suppressed, and never emailed before
 * by ANY campaign (POPIA s69(2): one consent request per data subject).
 */
export function plan(campaign, { ledger, suppression }) {
  const contacted = new Set(ledger.all().map((r) => normEmail(r.email)));
  const suppressed = new Set(suppression.all().map((r) => normEmail(r.email)));
  return campaign.prospects.map((p) => {
    const e = normEmail(p.email);
    let reason = null;
    if (!e) reason = "no email (call first)";
    else if (suppressed.has(e)) reason = "suppressed (do not contact)";
    else if (contacted.has(e)) reason = "already contacted once";
    else if (p.hold === true) reason = "on hold (verify first)";
    else if (p.approved !== true) reason = "not approved";
    return { prospect: p, send: reason === null, reason: reason || "ready" };
  });
}

export function renderText(p, campaign) {
  return `${p.body.trim()}\n\n${campaign.signature.trim()}\n`;
}

export function buildPayload(p, campaign) {
  return {
    from: campaign.from,
    to: [p.email.trim()],
    reply_to: campaign.replyTo,
    subject: p.subject,
    text: renderText(p, campaign),
    headers: {
      "List-Unsubscribe": `<mailto:${campaign.replyTo}?subject=unsubscribe%20${encodeURIComponent(p.id)}>`,
    },
    tags: [
      { name: "campaign", value: tagValue(campaign.campaign) },
      { name: "prospect", value: tagValue(p.id) },
    ],
  };
}

export async function sendOne(p, campaign, { apiKey, fetchImpl = fetch }) {
  const res = await fetchImpl(RESEND_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      // Resend de-duplicates retries carrying the same key.
      "Idempotency-Key": `${campaign.campaign}:${p.id}`,
    },
    body: JSON.stringify(buildPayload(p, campaign)),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.message || body?.error || res.statusText;
    throw new Error(`Resend ${res.status}: ${msg}`);
  }
  return body.id;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function previewHtml(campaign, rows) {
  const cards = rows
    .map(({ prospect: p, reason }) => {
      const body = p.email ? escapeHtml(renderText(p, campaign)) : "<em>No published email: phone first.</em>";
      return `<section><h2>${escapeHtml(p.id)} · ${escapeHtml(p.business)}</h2>
<p class="meta"><b>To:</b> ${escapeHtml(p.email || "n/a")} · <b>Priority:</b> ${escapeHtml(p.priority || "")} · <b>Status:</b> ${escapeHtml(reason)}</p>
<p class="meta"><b>Subject:</b> ${escapeHtml(p.subject || "")}</p>
<pre>${body}</pre>${p.notes ? `<p class="note">${escapeHtml(p.notes)}</p>` : ""}</section>`;
    })
    .join("\n");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(campaign.campaign)} preview</title>
<style>body{font-family:Arial,sans-serif;max-width:820px;margin:32px auto;color:#1a1a1a;padding:0 16px}
section{border:1px solid #ddd;border-radius:6px;padding:16px 20px;margin:18px 0}h2{font-size:17px;margin:0 0 6px}
.meta{font-size:13px;color:#444;margin:4px 0}pre{white-space:pre-wrap;font-family:Arial,sans-serif;font-size:14px;line-height:1.5}
.note{font-size:12px;color:#666;border-top:1px solid #eee;padding-top:8px}</style></head><body>
<h1>${escapeHtml(campaign.campaign)}</h1><p>From ${escapeHtml(campaign.from)} · replies to ${escapeHtml(campaign.replyTo)}</p>
${cards}</body></html>\n`;
}
