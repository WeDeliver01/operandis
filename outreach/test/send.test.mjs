import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../send.mjs";
import { buildPayload, loadCampaign, plan, stores } from "../lib.mjs";

const EXAMPLE = path.join(import.meta.dirname, "..", "data", "example-campaign.json");

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outreach-"));
  const file = path.join(dir, "c.json");
  fs.copyFileSync(EXAMPLE, file);
  return { dir, file, state: path.join(dir, "state") };
}

function fakeFetch() {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ id: `re_${calls.length}` }) };
  };
  fn.calls = calls;
  return fn;
}

const quiet = async (f) => {
  const log = console.log;
  console.log = () => {};
  try { return await f(); } finally { console.log = log; }
};

test("nothing is sendable until approved; no-email prospects never are", async () => {
  const { file, state } = setup();
  const rows = plan(loadCampaign(file), stores(state));
  assert.equal(rows.filter((r) => r.send).length, 0);
  assert.equal(rows.find((r) => r.prospect.id === "X-003").reason, "no email (call first)");
});

test("dry run never calls the API", async () => {
  const { file, state } = setup();
  const f = fakeFetch();
  await quiet(() => main(["approve", "X-001", "--file", file, "--state", state]));
  await quiet(() => main(["send", "--file", file, "--state", state], {}, { fetch: f }));
  assert.equal(f.calls.length, 0);
});

test("live send emails approved prospects once, then never again", async () => {
  const { file, state } = setup();
  const f = fakeFetch();
  await quiet(() => main(["approve", "X-001", "X-002", "--file", file, "--state", state]));
  await quiet(() => main(["send", "--live", "--yes", "--file", file, "--state", state], { RESEND_API_KEY: "k" }, { fetch: f, delay: 0 }));
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].init.headers["Idempotency-Key"], "example-campaign:X-001");
  await quiet(() => main(["send", "--live", "--yes", "--file", file, "--state", state], { RESEND_API_KEY: "k" }, { fetch: f, delay: 0 }));
  assert.equal(f.calls.length, 2, "second run must not resend");
});

test("an address contacted by another campaign is not contacted again", async () => {
  const { file, state } = setup();
  stores(state).ledger.append({ id: "OLD-1", email: "OWNER@example-plumbing.co.za", campaign: "older" });
  await quiet(() => main(["approve", "X-001", "--file", file, "--state", state]));
  const row = plan(loadCampaign(file), stores(state)).find((r) => r.prospect.id === "X-001");
  assert.equal(row.send, false);
  assert.equal(row.reason, "already contacted once");
});

test("a 'no' reply suppresses the address", async () => {
  const { file, state } = setup();
  await quiet(() => main(["response", "X-002", "no", "--file", file, "--state", state]));
  await quiet(() => main(["approve", "X-002", "--file", file, "--state", state]));
  const row = plan(loadCampaign(file), stores(state)).find((r) => r.prospect.id === "X-002");
  assert.equal(row.reason, "suppressed (do not contact)");
});

test("live send refuses without an API key", async () => {
  const { file, state } = setup();
  await quiet(() => main(["approve", "X-001", "--file", file, "--state", state]));
  await assert.rejects(() => quiet(() => main(["send", "--live", "--yes", "--file", file, "--state", state], {}, { fetch: fakeFetch() })), /RESEND_API_KEY/);
});

test("payload is plain text with reply-to, unsubscribe header and safe tags", () => {
  const c = loadCampaign(EXAMPLE);
  const p = buildPayload(c.prospects[0], c);
  assert.equal(p.reply_to, c.replyTo);
  assert.match(p.text, /Kind regards/);
  assert.match(p.headers["List-Unsubscribe"], /^<mailto:/);
  for (const t of p.tags) assert.match(t.value, /^[A-Za-z0-9_-]+$/);
});

test("a prospect on hold is never sent, even when approved", async () => {
  const { file, state } = setup();
  const c = loadCampaign(file);
  c.prospects[0].hold = true;
  fs.writeFileSync(file, JSON.stringify(c));
  await quiet(() => main(["approve", "X-001", "--file", file, "--state", state]));
  const row = plan(loadCampaign(file), stores(state)).find((r) => r.prospect.id === "X-001");
  assert.equal(row.send, false);
  assert.equal(row.reason, "on hold (verify first)");
});
