import test from "node:test";
import assert from "node:assert/strict";
import loose from "node:assert";
import fs from "node:fs";
import { JSDOM } from "jsdom";
const HTML = fs.readFileSync(process.env.ROOT ? process.env.ROOT + "/liff/rider/index.html" : new URL("../liff/rider/index.html", import.meta.url), "utf8");
const DOMS = [], REAL = []; test.after(() => { DOMS.forEach((d) => d.window.close()); });
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const Q = (w, s) => w.document.querySelector(s), text = (w) => w.document.getElementById("app").textContent, toastTxt = (w) => w.document.getElementById("toast").textContent;
const click = async (w, act, v) => { const el = Q(w, v === undefined ? `[data-act="${act}"]` : `[data-act="${act}"][data-v="${v}"]`); assert.ok(el, `no button ${act} ${v}`); el.click(); await tick(35); return el; };
function fakeGeo(w) { const g = { watch: null, cleared: null }; Object.defineProperty(w.navigator, "geolocation", { configurable: true, value: { watchPosition: (ok, err) => { g.watch = { ok, err }; return 7; }, clearWatch: (id) => { g.cleared = id; } } }); return g; }
async function mockApp(geo = true) {
  let g; const dom = new JSDOM(HTML, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://shop.test/?mock=1", beforeParse(w) { if (geo) g = fakeGeo(w); } });
  DOMS.push(dom); await tick(70); return { w: dom.window, g };
}
async function photo(w, orderId, stage, file) {
  await click(w, "photo", orderId); const inp = Q(w, "#photo"); const f = file ?? new w.File(["x"], "p.jpg", { type: "image/jpeg" });
  Object.defineProperty(inp, "files", { configurable: true, value: [f] }); inp.dispatchEvent(new w.Event("change", { bubbles: true })); await tick(60);
}

test("mock: opens with demo banner, GPS card, tabs with counts and two new jobs", async () => {
  const { w } = await mockApp(); assert.match(text(w), /โหมดทดลอง/); assert.match(text(w), /งานใหม่ \(2\)/); assert.match(text(w), /งานของฉัน \(0\)/);
  assert.equal(w.document.querySelectorAll('[data-act="accept"]').length, 2);
  const nav = [...w.document.querySelectorAll("a.lnk")].find((a) => /maps/.test(a.href)); assert.equal(nav.href, "https://www.google.com/maps/dir/?api=1&destination=13.7383,100.5018");
  assert.equal(Q(w, 'a[href^="tel:"]').getAttribute("href"), "tel:0812345678");
});
test("mock: accepting moves the job to 'mine'; a second accept of the same job is refused in Thai", async () => {
  const { w } = await mockApp(); await click(w, "accept", 2001); assert.match(toastTxt(w), /รับงานแล้ว/);
  assert.match(text(w), /งานของฉัน \(1\)/); assert.match(text(w), /งานใหม่ \(1\)/); assert.match(text(w), /รับงานแล้ว/); assert.ok(Q(w, '[data-act="next"]'));
  w.act("accept", "2001"); await tick(60); assert.match(toastTxt(w), /มีไรเดอร์คนอื่นรับไปแล้ว/);
});
test("mock: full rider journey with the photo rules, shop steps in between, and the final wait state", async () => {
  const { w } = await mockApp(); await click(w, "accept", 2001);
  await click(w, "next", 2001); assert.match(text(w), /กำลังไปรับผ้า/); assert.match(text(w), /ต้องถ่ายรูปก่อนกดปุ่มนี้/);
  await click(w, "next", 2001); assert.match(toastTxt(w), /ต้องถ่ายรูปตอนรับผ้าก่อน/);
  await photo(w, 2001, "pickup"); assert.match(toastTxt(w), /อัปโหลดรูปแล้ว/); assert.match(text(w), /ถ่ายรูปตอนรับผ้า \(1\)/);
  await click(w, "next", 2001); assert.match(text(w), /รับผ้าแล้ว/); assert.equal(Q(w, '[data-act="next"]'), null); assert.match(text(w), /รอพนักงานรับของ/);
  for (let i = 0; i < 3; i++) await click(w, "staff", 2001);                       // picked_up → loading → washing → ready (shop side)
  assert.match(text(w), /ผ้าเสร็จแล้ว รอไปส่ง/); await click(w, "next", 2001); assert.match(text(w), /กำลังนำส่ง/);
  await click(w, "next", 2001); assert.match(toastTxt(w), /ต้องถ่ายรูปตอนส่งผ้าก่อน/);
  await photo(w, 2001, "delivery"); await click(w, "next", 2001);
  assert.match(text(w), /ส่งแล้ว รอลูกค้าชำระเงิน/); assert.equal(Q(w, '[data-act="next"]'), null);
});
test("mock: only image files are accepted for photos", async () => {
  const { w } = await mockApp(); await click(w, "accept", 2001); await click(w, "next", 2001);
  await photo(w, 2001, "pickup", new w.File(["hello"], "a.txt", { type: "text/plain" })); assert.match(toastTxt(w), /เลือกไฟล์รูปภาพเท่านั้น/); assert.match(text(w), /ถ่ายรูปตอนรับผ้า \(0\)/);
});
test("mock: location sharing starts/stops, stays silent without a job, and is throttled", async () => {
  const { w, g } = await mockApp(); w.CONFIG.GPS_MIN_MS = 80;
  await click(w, "gps"); assert.ok(g.watch); assert.match(text(w), /กำลังแชร์/);
  const pos = (lat, lng) => g.watch.ok({ coords: { latitude: lat, longitude: lng, accuracy: 9 } });
  pos(13.7, 100.5); await tick(20); assert.equal(w.api.reports.length, 0);          // no job yet: nothing is sent
  await click(w, "accept", 2001); pos(13.71, 100.51); await tick(30); assert.equal(w.api.reports.length, 1);
  pos(13.72, 100.52); await tick(10); assert.equal(w.api.reports.length, 1);        // inside the throttle window
  await tick(90); pos(13.73, 100.53); await tick(30); assert.equal(w.api.reports.length, 2); loose.deepEqual(w.api.reports[1], [13.73, 100.53, 9]);
  assert.match(text(w), /ส่งล่าสุด/); await click(w, "gps"); assert.equal(g.cleared, 7); assert.match(text(w), /เริ่มแชร์ตำแหน่ง/);
  await click(w, "gps"); g.watch.err({ code: 1 }); await tick(20); assert.match(text(w), /ขอตำแหน่งไม่สำเร็จ/); assert.match(text(w), /เริ่มแชร์ตำแหน่ง/);
});
test("mock: no geolocation support is reported", async () => {
  const { w } = await mockApp(false); await click(w, "gps"); assert.match(text(w), /ไม่รองรับการระบุตำแหน่ง/);
});

// ---------------- real mode with fake LIFF / Supabase ----------------
const JOB = (o = {}) => ({ order_id: 2001, status: "driver_assigned", service: "washdry", capacity_kg: 17, duration_min: 90, total_satang: 16000, machine_name: "เครื่อง 3", customer_name: "สมชาย", phone: "081-234-5678", address_text: "บ้าน", lat: 13.7383, lng: 100.5018, ...o });
function realApp(o = {}) {
  const calls = { rpc: [], from: [], inserts: [], uploads: [], liff: [], fetch: [] };
  const data = { profiles: { role: o.role ?? "rider", display_name: "ไรเดอร์" }, shop_settings: { require_photos: o.requirePhotos ?? false }, order_photos: o.photos ?? [] };
  const chain = (t) => { const rec = { table: t }; calls.from.push(rec); const b = { select(c) { rec.select = c; return b; }, eq(c, v) { (rec.eq = rec.eq || []).push([c, v]); return b; }, single() { return Promise.resolve({ data: data[t], error: null }); },
    insert(v) { calls.inserts.push([t, v]); return Promise.resolve({ data: null, error: null }); }, then(res, rej) { return Promise.resolve({ data: data[t], error: null }).then(res, rej); } }; return b; };
  const sb = { from: chain, rpc: (n, a) => { calls.rpc.push([n, a]); if (n === "rider_job_list") return Promise.resolve({ data: o.jobs ?? [], error: null }); return Promise.resolve(o.rpcErr?.[n] ? { data: null, error: { message: o.rpcErr[n] } } : { data: null, error: null }); },
    storage: { from: (b) => ({ upload: async (path, blob, opts) => { calls.uploads.push([b, path, opts]); return { data: { path }, error: null }; } }) },
    auth: { verifyOtp: async () => ({ data: { session: {} }, error: null }), getUser: async () => ({ data: { user: { id: "uid-1" } } }) },
    channel: () => { const c = { on: () => c, subscribe: () => { calls.subscribed = true; return c; } }; return c; }, removeChannel() {} };
  const html = HTML.replace("https://YOUR-PROJECT.supabase.co\", SUPABASE_ANON_KEY: \"YOUR-ANON-KEY\"", "https://abc.supabase.co\", SUPABASE_ANON_KEY: \"anon\"").replace("YOUR-LIFF-ID", "1-x").replace("https://YOUR-PROJECT.supabase.co/functions/v1/line-login", "https://abc.supabase.co/functions/v1/line-login");
  let g; const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: o.url ?? "https://shop.test/", beforeParse(w) {
    g = fakeGeo(w);
    w.liff = { init: async () => calls.liff.push("init"), isLoggedIn: () => true, getIDToken: () => "ID", login: () => calls.liff.push("login"), logout: () => calls.liff.push("logout") };
    w.supabase = { createClient: () => sb }; w.fetch = async (u) => { calls.fetch.push(u); return new Response(JSON.stringify({ token_hash: "T", type: "magiclink" }), { status: o.loginStatus ?? 200 }); }; } });
  DOMS.push(dom); REAL.push(calls); return { w: dom.window, calls, g };
}
test("real: loads the job list with the right calls and shows escaped text only", async () => {
  const bad = JOB({ customer_name: '<img src=x onerror="window.pwned=1">', phone: "+66<b>81</b>", address_text: "<script>window.pwned=2</script>บ้าน" });
  const { w, calls } = realApp({ jobs: [bad], photos: [{ order_id: 2001, stage: "pickup" }] }); await tick(90);
  assert.ok(calls.rpc.some((r) => r[0] === "rider_job_list")); assert.ok(calls.subscribed);
  loose.deepEqual(calls.from.find((c) => c.table === "profiles").eq, [["id", "uid-1"]]);
  await click(w, "tab", "mine");   // the job is already accepted, so it is listed under "mine"
  assert.equal(Q(w, "#app img"), null); assert.equal(Q(w, "#app script"), null); assert.equal(w.pwned, undefined); assert.match(text(w), /<script>window.pwned=2/);
  assert.equal(Q(w, 'a[href^="tel:"]').getAttribute("href"), "tel:+6681");
});
test("real: photo counts from order_photos are shown on the job card", async () => {
  const { w } = realApp({ jobs: [JOB({ status: "picking_up" })], photos: [{ order_id: 2001, stage: "pickup" }, { order_id: 2001, stage: "pickup" }] }); await tick(90); await click(w, "tab", "mine"); assert.match(text(w), /ถ่ายรูปตอนรับผ้า \(2\)/);
});
test("real: accept and advance send exactly p_order_id; known errors are shown in Thai", async () => {
  const { w, calls } = realApp({ jobs: [JOB({ status: "booked" }), JOB({ order_id: 2002, status: "ready" })], rpcErr: { advance_order: "pickup photo required", rider_accept_job: "job already taken" } }); await tick(90);
  await click(w, "accept", 2001); loose.deepEqual(calls.rpc.find((r) => r[0] === "rider_accept_job"), ["rider_accept_job", { p_order_id: 2001 }]); assert.match(toastTxt(w), /มีไรเดอร์คนอื่นรับไปแล้ว/);
  await click(w, "tab", "mine"); await click(w, "next", 2002); loose.deepEqual(calls.rpc.find((r) => r[0] === "advance_order"), ["advance_order", { p_order_id: 2002 }]); assert.match(toastTxt(w), /ต้องถ่ายรูปตอนรับผ้าก่อน/);
});
test("real: photo goes to the private bucket under <order id>/<stage>-<time>.jpg, then is recorded in order_photos; oversized files are refused", async () => {
  const { w, calls } = realApp({ jobs: [JOB({ status: "picking_up" })] }); await tick(90); await click(w, "tab", "mine");
  await photo(w, 2001, "pickup");
  const [bucket, path, opts] = calls.uploads[0]; assert.equal(bucket, "order-photos"); assert.match(path, /^2001\/pickup-\d+\.jpg$/); loose.deepEqual(opts, { contentType: "image/jpeg", upsert: false });
  loose.deepEqual(calls.inserts[0], ["order_photos", { order_id: 2001, stage: "pickup", storage_path: path, taken_by: "uid-1" }]);
  const big = new w.File([new Uint8Array(6 * 1024 * 1024)], "big.jpg", { type: "image/jpeg" }); await photo(w, 2001, "pickup", big);
  assert.match(toastTxt(w), /รูปใหญ่เกินไป/); assert.equal(calls.uploads.length, 1);
});
test("real: location report uses the SQL parameter names; a refusal ('no active job') is explained", async () => {
  const { w, calls, g } = realApp({ jobs: [JOB()], rpcErr: {} }); await tick(90); w.CONFIG.GPS_MIN_MS = 0;
  await click(w, "gps"); g.watch.ok({ coords: { latitude: 13.7, longitude: 100.5, accuracy: 11 } }); await tick(30);
  loose.deepEqual(calls.rpc.find((r) => r[0] === "rider_report_location"), ["rider_report_location", { p_lat: 13.7, p_lng: 100.5, p_accuracy: 11 }]);
  const b = realApp({ jobs: [JOB()], rpcErr: { rider_report_location: "no active job" } }); await tick(90); b.w.CONFIG.GPS_MIN_MS = 0;
  await click(b.w, "gps"); b.g.watch.ok({ coords: { latitude: 1, longitude: 2, accuracy: 3 } }); await tick(30); assert.match(text(b.w), /ไม่มีงานที่รับอยู่/);
});
test("real: wrong role, failed login and the ?page=jobs link", async () => {
  const a = realApp({ role: "customer" }); await tick(90); assert.match(text(a.w), /ยังไม่ได้ตั้งเป็นไรเดอร์/); assert.ok(!a.calls.rpc.some((r) => r[0] === "rider_job_list"));
  const b = realApp({ loginStatus: 500 }); await tick(90); assert.match(text(b.w), /เข้าสู่ระบบไม่สำเร็จ[\s\S]*login_failed_500/);
  const c = realApp({ jobs: [JOB({ status: "booked" })], url: "https://shop.test/?page=jobs" }); await tick(90); assert.equal(Q(c.w, ".tab.on").textContent.includes("งานใหม่"), true);
});
test.after(() => {
  const rpc = new Map(), from = new Map(), ins = new Map(), up = [];
  REAL.forEach((c) => { c.rpc.forEach((r) => rpc.set(r[0], Object.keys(r[1] ?? {}))); c.from.forEach((f) => from.set(f.table + "|" + (f.select ?? ""), [f.table, f.select ?? null])); c.inserts.forEach((i) => ins.set(i[0], Object.keys(i[1]))); c.uploads.forEach((u) => up.push(u[1])); });
  fs.writeFileSync("/tmp/contract_rider.json", JSON.stringify({ rpc: [...rpc.entries()], from: [...from.values()], inserts: [...ins.entries()], uploads: up }));
});
