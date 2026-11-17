import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
const dir = process.env.FN_BUILD ?? "/tmp/fnbuild";
const { makeHandler: makePay } = await import(`${dir}/create-payment.mjs`);
const { makeHandler: makeHook, verifySignature } = await import(`${dir}/stripe-webhook.mjs`);

const USER = { id: "u1" }, ORDER = (o = {}) => ({ id: 5, status: "delivered", total_satang: 14000, customer_id: "u1", ...o });
function builder(rows, log, table) {
  const rec = { table, eq: [] }; log.push(rec);
  const b = { select() { return b; }, eq(c, v) { rec.eq.push([c, v]); return b; }, order() { return b; }, maybeSingle: async () => ({ data: rows ?? null, error: null }),
    update(v) { rec.update = v; return b; }, upsert(v, opts) { rec.upsert = [v, opts]; return Promise.resolve({ error: null }); }, then(res, rej) { return Promise.resolve({ data: rows ?? [], error: null }).then(res, rej); } };
  return b;
}
function mkPay(o = {}) {
  const log = { user: [], admin: [], stripe: [] };
  const userClient = { auth: { getUser: async () => ({ data: { user: o.noUser ? null : USER } }) }, from: (t) => builder(o.order === undefined ? ORDER() : o.order, log.user, t) };
  const admin = { from: (t) => builder(o.prior ?? [], log.admin, t) };
  const piNew = { id: "pi_new", status: "requires_action", amount: 14000, next_action: { promptpay_display_qr_code: { image_url_png: "https://qr/png", hosted_instructions_url: "https://qr/page" } } };
  const f = async (url, init = {}) => {
    log.stripe.push({ url, method: init.method ?? "GET", headers: init.headers, body: init.body ? new URLSearchParams(init.body) : null });
    if (o.stripeErr) return new Response(JSON.stringify({ error: { message: "card details leaked sk_live_123" } }), { status: 402 });
    if (init.method === "POST") return new Response(JSON.stringify(o.noQr ? { id: "pi_new", status: "succeeded" } : piNew), { status: 200 });
    return new Response(JSON.stringify(o.existing ?? piNew), { status: 200 });
  };
  const h = makePay({ env: { STRIPE_SECRET_KEY: "sk_test_x", PAYMENT_EMAIL: "shop@example.com", ...(o.env ?? {}) }, fetch: f, userClientFor: () => userClient, admin });
  return { h, log };
}
const preq = (body = { order_id: 5 }, o = {}) => new Request("https://x.test/p", { method: o.method ?? "POST", headers: { Authorization: "Bearer T", "Content-Type": "application/json", ...(o.headers ?? {}) }, body: o.method === "OPTIONS" ? undefined : typeof body === "string" ? body : JSON.stringify(body) });

test("pay: not signed in, bad body, wrong method, wrong origin", async () => {
  assert.equal((await mkPay({ noUser: true }).h(preq())).status, 401);
  for (const b of ["nope", {}, { order_id: "5" }, { order_id: -1 }, { order_id: 1.5 }]) assert.equal((await mkPay().h(preq(b))).status, 400);
  assert.equal((await mkPay().h(new Request("https://x.test", { method: "GET" }))).status, 405);
  assert.equal((await mkPay({ env: { ALLOWED_ORIGIN: "https://liff.example" } }).h(preq({ order_id: 5 }, { headers: { Origin: "https://evil.example" } }))).status, 403);
  assert.equal((await mkPay().h(preq(null, { method: "OPTIONS" }))).status, 204);
});
test("pay: someone else's order or a missing order → 404; not delivered → 409; already paid → 409", async () => {
  assert.equal((await mkPay({ order: ORDER({ customer_id: "other" }) }).h(preq())).status, 404);
  assert.equal((await mkPay({ order: null }).h(preq())).status, 404);
  for (const s of ["booked", "washing", "completed", "cancelled"]) assert.equal((await mkPay({ order: ORDER({ status: s }) }).h(preq())).status, 409, s);
  assert.equal((await mkPay({ order: ORDER({ total_satang: 0 }) }).h(preq())).status, 409);
  const r = await mkPay({ prior: [{ provider_ref: "pi_old", status: "paid" }] }).h(preq()); assert.equal(r.status, 409); assert.equal((await r.json()).error, "already_paid");
});
test("pay: creates a PromptPay charge for the amount in the database, with an idempotency key, and records it", async () => {
  const { h, log } = mkPay(); const r = await h(preq({ order_id: 5, amount: 1 })); const j = await r.json();   // an amount sent by the app is ignored
  assert.equal(r.status, 200); assert.deepEqual(j, { amount: 14000, payment_intent_id: "pi_new", qr_image_url: "https://qr/png", hosted_url: "https://qr/page" });
  const s = log.stripe[0]; assert.equal(s.url, "https://api.stripe.com/v1/payment_intents"); assert.equal(s.method, "POST");
  assert.equal(s.headers.Authorization, "Bearer sk_test_x"); assert.equal(s.headers["Idempotency-Key"], "order-5-attempt-0");
  assert.equal(s.body.get("amount"), "14000"); assert.equal(s.body.get("currency"), "thb"); assert.equal(s.body.get("payment_method_types[]"), "promptpay");
  assert.equal(s.body.get("confirm"), "true"); assert.equal(s.body.get("metadata[order_id]"), "5"); assert.equal(s.body.get("payment_method_data[billing_details][email]"), "shop@example.com");
  const up = log.admin.find((x) => x.upsert); assert.deepEqual(up.upsert[0], { order_id: 5, provider_ref: "pi_new", amount_satang: 14000, status: "pending" }); assert.deepEqual(up.upsert[1], { onConflict: "provider_ref", ignoreDuplicates: true });
});
test("pay: a still-valid pending QR is reused (no second charge); a stale one is marked failed and replaced with a new attempt number", async () => {
  const a = mkPay({ prior: [{ provider_ref: "pi_new", status: "pending" }] }); const ra = await a.h(preq()); assert.equal(ra.status, 200);
  assert.deepEqual(a.log.stripe.map((x) => x.method), ["GET"]); assert.equal((await ra.json()).payment_intent_id, "pi_new");
  const b = mkPay({ prior: [{ provider_ref: "pi_old", status: "pending" }], existing: { id: "pi_old", status: "canceled", amount: 14000 } }); await b.h(preq());
  assert.deepEqual(b.log.stripe.map((x) => x.method), ["GET", "POST"]); assert.equal(b.log.stripe[1].headers["Idempotency-Key"], "order-5-attempt-1");
  assert.deepEqual(b.log.admin.find((x) => x.update).update, { status: "failed" });
  const c = mkPay({ prior: [{ provider_ref: "pi_old", status: "pending" }], existing: { id: "pi_old", status: "requires_action", amount: 9999, next_action: {} } }); await c.h(preq());
  assert.deepEqual(c.log.stripe.map((x) => x.method), ["GET", "POST"]);   // amount no longer matches the order total
});
test("pay: Stripe errors and a response without a QR give generic messages that leak nothing", async () => {
  const a = await mkPay({ stripeErr: true }).h(preq()); const t = await a.text(); assert.equal(a.status, 500); assert.ok(!/sk_live|card details/.test(t));
  const b = await mkPay({ noQr: true }).h(preq()); assert.equal(b.status, 502);
});

// ---------------- webhook ----------------
const SECRET = "whsec_test", NOW = 1_800_000_000_000;
const sign = (raw, t = Math.floor(NOW / 1000), secret = SECRET) => `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;
function mkHook(o = {}) {
  const calls = []; const admin = { rpc: async (n, a) => { calls.push(["rpc", n, a]); return o.rpcErr ? { data: null, error: { message: "db down" } } : { data: o.result ?? "completed", error: null }; },
    from: (t) => { const b = { update(v) { calls.push(["update", t, v]); return b; }, eq(c, v) { calls.push(["eq", c, v]); return b; }, then(r, j) { return Promise.resolve({}).then(r, j); } }; return b; } };
  return { calls, h: makeHook({ env: { WEBHOOK_SECRET: SECRET }, admin, now: () => NOW }) };
}
const evt = (type, obj) => JSON.stringify({ type, data: { object: obj } });
const hreq = (raw, sig) => new Request("https://x.test/w", { method: "POST", headers: sig === undefined ? {} : { "Stripe-Signature": sig }, body: raw });
test("webhook: signature rules (missing, wrong secret, tampered body, too old, future, second valid v1)", async () => {
  const raw = evt("payment_intent.succeeded", { id: "pi", amount: 1, metadata: { order_id: "5" } });
  assert.equal(await verifySignature(raw, sign(raw), SECRET, NOW), true);
  for (const s of [null, "", "garbage", sign(raw, undefined, "other"), sign(raw + " "), sign(raw, Math.floor(NOW / 1000) - 400), sign(raw, Math.floor(NOW / 1000) + 400)]) assert.equal(await verifySignature(raw, s, SECRET, NOW), false);
  assert.equal(await verifySignature(raw, `${sign(raw)},v1=deadbeef`, SECRET, NOW), true);
  assert.equal(await verifySignature(raw, sign(raw), "", NOW), false);
  assert.equal((await mkHook().h(hreq(raw, "bad"))).status, 400); assert.equal((await mkHook().h(hreq(raw))).status, 400);
});
test("webhook: success calls mark_order_paid with the SQL parameter names and the amount actually received", async () => {
  const { h, calls } = mkHook(); const raw = evt("payment_intent.succeeded", { id: "pi_9", amount: 14000, amount_received: 14000, metadata: { order_id: "5" } });
  assert.equal((await h(hreq(raw, sign(raw)))).status, 200); assert.deepEqual(calls[0], ["rpc", "mark_order_paid", { p_order_id: 5, p_provider_ref: "pi_9", p_amount_satang: 14000 }]);
});
test("webhook: needs_review still answers 200 (money is recorded), a database error answers 500 so Stripe retries, no order id is ignored", async () => {
  const raw = evt("payment_intent.succeeded", { id: "pi_9", amount: 14000, metadata: { order_id: "5" } });
  assert.equal((await mkHook({ result: "needs_review:amount mismatch" }).h(hreq(raw, sign(raw)))).status, 200);
  assert.equal((await mkHook({ rpcErr: true }).h(hreq(raw, sign(raw)))).status, 500);
  const none = evt("payment_intent.succeeded", { id: "pi_9", amount: 1, metadata: {} }); const m = mkHook(); assert.equal((await m.h(hreq(none, sign(none)))).status, 200); assert.equal(m.calls.length, 0);
});
test("webhook: failed payments are marked failed (only pending ones); other events are ignored", async () => {
  const m = mkHook(); const raw = evt("payment_intent.payment_failed", { id: "pi_f" }); assert.equal((await m.h(hreq(raw, sign(raw)))).status, 200);
  assert.deepEqual(m.calls, [["update", "payments", { status: "failed" }], ["eq", "provider_ref", "pi_f"], ["eq", "status", "pending"]]);
  const o = mkHook(); const other = evt("charge.refunded", { id: "x" }); assert.equal((await o.h(hreq(other, sign(other)))).status, 200); assert.equal(o.calls.length, 0);
});
