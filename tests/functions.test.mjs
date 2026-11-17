// Run:  node --test tests/functions.test.mjs   (after bundling the handlers; see README)
import test from "node:test";
import assert from "node:assert/strict";
const dir = process.env.FN_BUILD ?? "/tmp/fnbuild";
const { makeHandler } = await import(`${dir}/line-login.mjs`);
const { makeWorker, buildText } = await import(`${dir}/send-line-notifications.mjs`);
const { signInWithLine } = await import(`${dir}/auth.mjs`);

const CHAN = "1234567890", SUB = "U" + "ab12".repeat(8), SUB2 = "U" + "0f".repeat(16);
const goodClaims = (o = {}) => ({ iss: "https://access.line.me", sub: SUB, aud: CHAN, exp: Math.floor(Date.now() / 1000) + 600, name: "สมชาย", ...o });
function mkAdmin(o = {}) {
  const calls = [];
  return {
    calls,
    from: (t) => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: o.profile ?? null, error: o.profileError ?? null }),
      update: (v) => ({ eq: async (c, val) => { calls.push(["update", t, v, c, val]); return { error: null }; } }) }),
    rpc: async (n, a) => { calls.push(["rpc", n, a]); return o.rpcError ? { data: null, error: { message: "boom" } } : { data: o.rows ?? [], error: null }; },
    auth: { admin: {
      getUserById: async (id) => { calls.push(["getUserById", id]); return { data: { user: { email: o.email ?? "existing@line.example" } }, error: null }; },
      createUser: async (a) => { calls.push(["createUser", a]); return o.createErr ? { data: null, error: o.createErr } : { data: { user: { id: "new" } }, error: null }; },
      generateLink: async (a) => { calls.push(["generateLink", a]); return o.linkErr ? { data: null, error: o.linkErr } : { data: { properties: { hashed_token: "HASH123" } }, error: null }; },
    } },
  };
}
const lineFetch = (claims, status = 200) => { const log = []; const f = async (url, init) => { log.push({ url, init }); return new Response(JSON.stringify(claims), { status }); }; f.log = log; return f; };
const req = (body, method = "POST", headers = {}) => new Request("https://x.test/fn", { method, headers: { "Content-Type": "application/json", ...headers }, body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined });
const env = (x = {}) => ({ LINE_LOGIN_CHANNEL_ID: CHAN, EMAIL_DOMAIN: "line.shop.example", ...x });
const TOKEN = "a".repeat(40);

test("login: CORS preflight, wrong origin, wrong method", async () => {
  const h = makeHandler({ env: env({ ALLOWED_ORIGIN: "https://liff.shop.example" }), fetch: lineFetch({}), admin: mkAdmin() });
  const pre = await h(new Request("https://x.test", { method: "OPTIONS", headers: { Origin: "https://liff.shop.example" } }));
  assert.equal(pre.status, 204); assert.equal(pre.headers.get("Access-Control-Allow-Origin"), "https://liff.shop.example");
  assert.equal((await h(new Request("https://x.test", { method: "POST", headers: { Origin: "https://evil.example" }, body: "{}" }))).status, 403);
  assert.equal((await h(new Request("https://x.test", { method: "GET" }))).status, 405);
});
test("login: rejects missing, malformed or oversized id_token without calling LINE", async () => {
  const f = lineFetch(goodClaims()); const h = makeHandler({ env: env(), fetch: f, admin: mkAdmin() });
  for (const b of [{}, "not json", { id_token: 5 }, { id_token: "short" }, { id_token: "x".repeat(5000) }]) assert.equal((await h(req(b))).status, 400);
  assert.equal(f.log.length, 0);
});
test("login: LINE says the token is invalid, wrong audience, expired, wrong issuer or odd user id → 401, no user touched", async () => {
  for (const c of [goodClaims({ aud: "999" }), goodClaims({ exp: 1 }), goodClaims({ iss: "https://evil.example" }), goodClaims({ sub: "not-a-line-id" })]) {
    const a = mkAdmin(); const h = makeHandler({ env: env(), fetch: lineFetch(c), admin: a });
    assert.equal((await h(req({ id_token: TOKEN }))).status, 401); assert.equal(a.calls.length, 0);
  }
  const a = mkAdmin(); const h = makeHandler({ env: env(), fetch: lineFetch({ error: "invalid_request" }, 400), admin: a });
  assert.equal((await h(req({ id_token: TOKEN }))).status, 401); assert.equal(a.calls.length, 0);
});
test("login: sends the id_token and our channel id to LINE's verify endpoint", async () => {
  const f = lineFetch(goodClaims()); await makeHandler({ env: env(), fetch: f, admin: mkAdmin() })(req({ id_token: TOKEN }));
  assert.equal(f.log[0].url, "https://api.line.me/oauth2/v2.1/verify"); assert.equal(f.log[0].init.method, "POST");
  const p = new URLSearchParams(f.log[0].init.body); assert.equal(p.get("id_token"), TOKEN); assert.equal(p.get("client_id"), CHAN);
});
test("login: new LINE user → created confirmed with LINE id in metadata, then a magic-link token is returned", async () => {
  const a = mkAdmin(); const r = await makeHandler({ env: env(), fetch: lineFetch(goodClaims()), admin: a })(req({ id_token: TOKEN }));
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { token_hash: "HASH123", type: "magiclink" });
  const cu = a.calls.find((c) => c[0] === "createUser")[1];
  assert.equal(cu.email, `${SUB.toLowerCase()}@line.shop.example`); assert.equal(cu.email_confirm, true);
  assert.deepEqual(cu.user_metadata, { display_name: "สมชาย", line_user_id: SUB });
  assert.deepEqual(a.calls.find((c) => c[0] === "generateLink")[1], { type: "magiclink", email: cu.email });
});
test("login: returning user → no new user, link made for the stored email, display name refreshed only when it changed", async () => {
  let a = mkAdmin({ profile: { id: "u1", display_name: "ชื่อเก่า" }, email: "kept@line.example" });
  assert.equal((await makeHandler({ env: env(), fetch: lineFetch(goodClaims()), admin: a })(req({ id_token: TOKEN }))).status, 200);
  assert.equal(a.calls.some((c) => c[0] === "createUser"), false);
  assert.deepEqual(a.calls.find((c) => c[0] === "generateLink")[1], { type: "magiclink", email: "kept@line.example" });
  assert.deepEqual(a.calls.find((c) => c[0] === "update")[2], { display_name: "สมชาย" });
  a = mkAdmin({ profile: { id: "u1", display_name: "สมชาย" } });
  await makeHandler({ env: env(), fetch: lineFetch(goodClaims()), admin: a })(req({ id_token: TOKEN }));
  assert.equal(a.calls.some((c) => c[0] === "update"), false);
});
test("login: two first-time logins at once ('already registered') still succeed", async () => {
  const a = mkAdmin({ createErr: { message: "A user with this email address has already been registered" } });
  const r = await makeHandler({ env: env(), fetch: lineFetch(goodClaims({ sub: SUB2 })), admin: a })(req({ id_token: TOKEN }));
  assert.equal(r.status, 200); assert.equal((await r.json()).token_hash, "HASH123");
});
test("login: real failures return a generic 500 that leaks nothing", async () => {
  for (const o of [{ createErr: { message: "db password is hunter2" } }, { linkErr: { message: "secret detail" } }]) {
    const r = await makeHandler({ env: env(), fetch: lineFetch(goodClaims()), admin: mkAdmin(o) })(req({ id_token: TOKEN }));
    const t = await r.text(); assert.equal(r.status, 500); assert.ok(!/hunter2|secret detail|HASH123/.test(t)); assert.equal(JSON.parse(t).error, "login_failed");
  }
  const h = makeHandler({ env: env(), fetch: async () => { throw new Error("net"); }, admin: mkAdmin() });
  assert.equal((await h(req({ id_token: TOKEN }))).status, 502);
});

// ---------- notification worker -------------------------------------------
const row = (id, o = {}) => ({ id, order_id: 100 + id, recipient_line_id: "Ucust" + id, kind: "status", retry_key: `00000000-0000-4000-8000-00000000000${id}`, payload: { text: `ข้อความ ${id}` }, ...o });
const wenv = (x = {}) => ({ WORKER_SECRET: "s3cret", LINE_CHANNEL_ACCESS_TOKEN: "TOK", LIFF_ID: "1234-abcd", ...x });
const wreq = (secret) => new Request("https://x.test/w", { method: "POST", headers: secret === undefined ? {} : { "x-worker-secret": secret } });
function pushFetch(statuses) { const log = []; let i = 0; const f = async (url, init) => { log.push({ url, init, body: JSON.parse(init.body) }); const s = statuses[i++] ?? 200; if (s === 0) throw new Error("timeout"); return new Response(s === 200 ? "{}" : JSON.stringify({ message: "m" + s }), { status: s }); }; f.log = log; return f; }
const sentIds = (a) => a.calls.filter((c) => c[0] === "update" && c[2].sent_at).map((c) => c[4]);

test("worker: refuses callers without the shared secret", async () => {
  for (const s of [undefined, "", "wrong", "s3cre", "s3cretx"]) assert.equal((await makeWorker({ env: wenv(), fetch: pushFetch([]), admin: mkAdmin() })(wreq(s))).status, 401);
  assert.equal((await makeWorker({ env: wenv({ WORKER_SECRET: "" }), fetch: pushFetch([]), admin: mkAdmin() })(wreq(""))).status, 401);
});
test("worker: claim failure → 500 and nothing is sent", async () => {
  const f = pushFetch([]); assert.equal((await makeWorker({ env: wenv(), fetch: f, admin: mkAdmin({ rpcError: true }) })(wreq("s3cret"))).status, 500); assert.equal(f.log.length, 0);
});
test("worker: pushes in id order with the retry key, token, recipient and a LIFF link; marks rows sent", async () => {
  const a = mkAdmin({ rows: [row(2), row(1, { kind: "new_job", payload: { text: "มีงานใหม่" } })] }); const f = pushFetch([200, 200]);
  const r = await makeWorker({ env: wenv(), fetch: f, admin: a })(wreq("s3cret")); const j = await r.json();
  assert.deepEqual([j.claimed, j.sent, j.retry, j.failed], [2, 2, 0, 0]);
  assert.deepEqual(f.log.map((x) => x.body.to), ["Ucust1", "Ucust2"]);
  assert.equal(f.log[0].url, "https://api.line.me/v2/bot/message/push");
  assert.equal(f.log[0].init.headers.Authorization, "Bearer TOK"); assert.equal(f.log[0].init.headers["X-Line-Retry-Key"], row(1).retry_key);
  assert.equal(f.log[0].body.messages[0].text, "มีงานใหม่\nhttps://liff.line.me/1234-abcd?page=jobs");
  assert.equal(f.log[1].body.messages[0].text, "ข้อความ 2\nhttps://liff.line.me/1234-abcd?order=102");
  assert.deepEqual(sentIds(a), [1, 2]);
});
test("worker: 409 (retry key already accepted) counts as sent", async () => {
  const a = mkAdmin({ rows: [row(1)] }); const j = await (await makeWorker({ env: wenv(), fetch: pushFetch([409]), admin: a })(wreq("s3cret"))).json();
  assert.equal(j.sent, 1); assert.deepEqual(sentIds(a), [1]);
});
test("worker: 400 is a permanent failure (not retried), 500 and network errors are retried, batch continues", async () => {
  const a = mkAdmin({ rows: [row(1), row(2), row(3), row(4)] });
  const j = await (await makeWorker({ env: wenv(), fetch: pushFetch([400, 500, 0, 200]), admin: a })(wreq("s3cret"))).json();
  assert.deepEqual([j.sent, j.retry, j.failed, j.halted], [1, 2, 1, false]);
  assert.equal(a.calls.find((c) => c[0] === "update" && c[4] === 1)[2].attempts, 99);
  const r2 = a.calls.find((c) => c[0] === "update" && c[4] === 2)[2]; assert.ok(!r2.sent_at && r2.attempts === undefined && /500/.test(r2.last_error));
  assert.deepEqual(sentIds(a), [4]);
});
test("worker: 429 or auth errors stop the batch so LINE is not hammered", async () => {
  for (const s of [429, 401, 403]) {
    const f = pushFetch([200, s, 200]); const a = mkAdmin({ rows: [row(1), row(2), row(3)] });
    const j = await (await makeWorker({ env: wenv(), fetch: f, admin: a })(wreq("s3cret"))).json();
    assert.deepEqual([j.sent, j.retry, j.halted], [1, 1, true]); assert.equal(f.log.length, 2);
  }
});
test("buildText falls back to a default sentence", () => assert.match(buildText({ kind: "status", order_id: 7, payload: {} }, "L"), /มีการอัปเดตออเดอร์\nhttps:\/\/liff.line.me\/L\?order=7/));

// ---------- LIFF sign-in ---------------------------------------------------
const liffMock = (o = {}) => { const c = { login: 0, logout: 0 }; return { c, isLoggedIn: () => o.loggedIn ?? true, getIDToken: () => (o.noToken ? null : "IDTOK"), login: () => c.login++, logout: () => c.logout++ }; };
const sbMock = (err) => { const c = []; return { c, auth: { verifyOtp: async (a) => { c.push(a); return err ? { data: null, error: err } : { data: { session: { access_token: "AT" } }, error: null }; } } }; };
test("liff: not logged in → starts LINE login and does nothing else", async () => {
  const l = liffMock({ loggedIn: false }); let called = false;
  const r = await signInWithLine({ liff: l, supabase: sbMock(), functionUrl: "u", anonKey: "k", fetchFn: async () => { called = true; } });
  assert.deepEqual([r.status, l.c.login, called], ["redirecting", 1, false]);
});
test("liff: missing ID token explains the scope problem", async () => {
  await assert.rejects(signInWithLine({ liff: liffMock({ noToken: true }), supabase: sbMock(), functionUrl: "u", anonKey: "k", fetchFn: async () => {} }), /openid/);
});
test("liff: expired token (401) → logs out and logs in again", async () => {
  const l = liffMock(); const r = await signInWithLine({ liff: l, supabase: sbMock(), functionUrl: "u", anonKey: "k", fetchFn: async () => new Response("{}", { status: 401 }) });
  assert.deepEqual([r.status, l.c.logout, l.c.login], ["relogin", 1, 1]);
});
test("liff: server error is reported, success exchanges the token for a session", async () => {
  await assert.rejects(signInWithLine({ liff: liffMock(), supabase: sbMock(), functionUrl: "u", anonKey: "k", fetchFn: async () => new Response("{}", { status: 500 }) }), /login_failed_500/);
  let seen; const sb = sbMock();
  const r = await signInWithLine({ liff: liffMock(), supabase: sb, functionUrl: "https://fn", anonKey: "ANON", fetchFn: async (u, i) => { seen = { u, i }; return new Response(JSON.stringify({ token_hash: "H", type: "magiclink" }), { status: 200 }); } });
  assert.equal(seen.u, "https://fn"); assert.equal(seen.i.headers.apikey, "ANON"); assert.equal(JSON.parse(seen.i.body).id_token, "IDTOK");
  assert.deepEqual(sb.c, [{ token_hash: "H", type: "magiclink" }]); assert.equal(r.session.access_token, "AT");
  await assert.rejects(signInWithLine({ liff: liffMock(), supabase: sbMock(new Error("otp expired")), functionUrl: "u", anonKey: "k", fetchFn: async () => new Response(JSON.stringify({ token_hash: "H", type: "magiclink" }), { status: 200 }) }), /otp expired/);
});
