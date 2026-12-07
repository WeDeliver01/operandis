#!/usr/bin/env node
// Operandis consent-request outreach via Resend.
// Dry-run by default. See outreach/README.md before sending anything.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { loadCampaign, saveCampaign, stores, plan, sendOne, previewHtml, normEmail, isEmail } from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USAGE = `Usage: node outreach/send.mjs <command> [options]

Commands
  status                       Show each prospect and whether it would be sent
  preview                      Write an HTML preview of every draft to the state folder
  approve <ID...>              Mark prospects approved (e.g. approve P-002 P-016)
  unapprove <ID...>            Remove approval
  release <ID...>              Clear "hold" after you have verified the business
  send                         Dry run: print what would be sent (nothing leaves)
  send --live                  Send approved, uncontacted prospects via Resend
  response <ID> yes|no|unsubscribe   Record a reply; "no"/"unsubscribe" suppresses the address
  suppress <email> [reason]    Never contact this address

Options
  --file <path>     Campaign JSON (default outreach/data/prospects.json)
  --state <dir>     State folder for ledger/suppression (default outreach/state)
  --limit <n>       Max emails in one run (default 10)
  --delay <ms>      Pause between sends (default 2000)
  --yes             Skip the typed confirmation on --live (for scripted runs)

Env
  RESEND_API_KEY    Required for --live`;

function parseArgs(argv) {
  const out = { _: [], file: path.join(HERE, "data/prospects.json"), state: path.join(HERE, "state"), limit: 10, delay: 2000, live: false, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--file") out.file = argv[++i];
    else if (a === "--state") out.state = argv[++i];
    else if (a === "--limit") out.limit = Number(argv[++i]);
    else if (a === "--delay") out.delay = Number(argv[++i]);
    else if (a === "--live") out.live = true;
    else if (a === "--yes") out.yes = true;
    else if (a === "-h" || a === "--help") out.help = true;
    else out._.push(a);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function table(rows) {
  for (const { prospect: p, reason } of rows) {
    console.log(`${p.id.padEnd(6)} ${String(p.priority || "").padEnd(7)} ${(p.email || "-").padEnd(40)} ${reason.padEnd(30)} ${p.business}`);
  }
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  if (!cmd || o.help) {
    console.log(USAGE);
    return 0;
  }
  const s = stores(o.state);

  if (cmd === "suppress") {
    const email = o._[1];
    if (!isEmail(email)) throw new Error("suppress needs a valid email");
    s.suppression.append({ email: normEmail(email), reason: o._.slice(2).join(" ") || "manual", at: new Date().toISOString() });
    console.log(`Suppressed ${normEmail(email)}`);
    return 0;
  }

  const c = loadCampaign(o.file);

  if (cmd === "approve" || cmd === "unapprove" || cmd === "release") {
    const ids = new Set(o._.slice(1));
    if (!ids.size) throw new Error(`${cmd} needs at least one prospect ID`);
    let n = 0;
    for (const p of c.prospects) if (ids.has(p.id)) {
      if (cmd === "release") p.hold = false;
      else p.approved = cmd === "approve";
      n++;
    }
    const missing = [...ids].filter((id) => !c.prospects.some((p) => p.id === id));
    if (missing.length) throw new Error(`Unknown IDs: ${missing.join(", ")}`);
    saveCampaign(o.file, c);
    console.log(`${cmd === "release" ? "released" : cmd + "d"} ${n} prospect(s)`);
    return 0;
  }

  if (cmd === "response") {
    const [, id, result] = o._;
    const p = c.prospects.find((x) => x.id === id);
    if (!p || !["yes", "no", "unsubscribe"].includes(result)) throw new Error("response <ID> yes|no|unsubscribe");
    s.responses.append({ id, email: normEmail(p.email), result, campaign: c.campaign, at: new Date().toISOString() });
    if (result !== "yes") s.suppression.append({ email: normEmail(p.email), reason: result, at: new Date().toISOString() });
    console.log(`Recorded ${result} for ${id}${result === "yes" ? ": consent given, follow up with the overview" : ": address suppressed"}`);
    return 0;
  }

  const rows = plan(c, s);

  if (cmd === "status") {
    table(rows);
    console.log(`\n${rows.filter((r) => r.send).length} ready to send of ${rows.length}`);
    return 0;
  }

  if (cmd === "preview") {
    fs.mkdirSync(o.state, { recursive: true });
    const out = path.join(o.state, `preview-${c.campaign}.html`);
    fs.writeFileSync(out, previewHtml(c, rows));
    console.log(`Wrote ${out}`);
    return 0;
  }

  if (cmd === "send") {
    const ready = rows.filter((r) => r.send).slice(0, o.limit);
    if (!ready.length) {
      console.log("Nothing to send. Approve prospects first (see `status`).");
      return 0;
    }
    console.log(`${o.live ? "LIVE" : "DRY RUN"}: ${ready.length} email(s) from ${c.from}`);
    for (const { prospect: p } of ready) console.log(`  ${p.id}  ${p.email}  "${p.subject}"`);
    if (!o.live) {
      console.log("\nNothing was sent. Re-run with --live to send.");
      return 0;
    }
    const apiKey = env.RESEND_API_KEY;
    if (!apiKey) throw new Error("RESEND_API_KEY is not set");
    if (!o.yes) {
      const rl = (deps.readline || readline).createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(`Type SEND to email ${ready.length} business(es): `);
      rl.close();
      if (answer.trim() !== "SEND") {
        console.log("Cancelled. Nothing was sent.");
        return 1;
      }
    }
    let sent = 0;
    for (const [i, { prospect: p }] of ready.entries()) {
      try {
        const id = await sendOne(p, c, { apiKey, fetchImpl: deps.fetch || fetch });
        s.ledger.append({ id: p.id, email: normEmail(p.email), campaign: c.campaign, resendId: id, at: new Date().toISOString() });
        sent++;
        console.log(`  sent ${p.id} (${id})`);
      } catch (err) {
        console.error(`  FAILED ${p.id}: ${err.message}. Stopping so you can check.`);
        break;
      }
      if (i < ready.length - 1) await sleep(deps.delay ?? o.delay);
    }
    console.log(`\n${sent} sent. Ledger: ${s.ledger.file}`);
    return sent === ready.length ? 0 : 1;
  }

  throw new Error(`Unknown command "${cmd}"\n\n${USAGE}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err.message);
      process.exit(1);
    },
  );
}
