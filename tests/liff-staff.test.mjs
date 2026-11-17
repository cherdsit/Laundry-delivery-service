import test from "node:test";
import assert from "node:assert/strict";
import loose from "node:assert";
import fs from "node:fs";
import { JSDOM } from "jsdom";
const HTML = fs.readFileSync(process.env.ROOT ? process.env.ROOT + "/liff/staff/index.html" : new URL("../liff/staff/index.html", import.meta.url), "utf8");
const DOMS = [], REAL = []; test.after(() => { DOMS.forEach((d) => d.window.close()); });
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const Q = (w, s) => w.document.querySelector(s), text = (w) => w.document.getElementById("app").textContent, toastTxt = (w) => w.document.getElementById("toast").textContent;
const click = async (w, act, v) => { const el = Q(w, v === undefined ? `[data-act="${act}"]` : `[data-act="${act}"][data-v="${v}"]`); assert.ok(el, `no button ${act} ${v}`); el.click(); await tick(35); return el; };
const input = async (w, key, val) => { const el = Q(w, `[data-in="${key}"]`); el.value = val; el.dispatchEvent(new w.Event("input", { bubbles: true })); await tick(10); };
async function mockApp() { const dom = new JSDOM(HTML, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://shop.test/?mock=1" }); DOMS.push(dom); await tick(80); return dom.window; }

test("mock: opens with the in-shop task list, counts, customers and the incoming list", async () => {
  const w = await mockApp(); assert.match(text(w), /โหมดทดลอง/); assert.match(text(w), /งานในร้าน \(3\)/); assert.match(text(w), /ต้องทำที่ร้าน \(3\)/); assert.match(text(w), /กำลังเดินทางมา \/ รอไรเดอร์ \(1\)/);
  assert.match(text(w), /คุณสมชาย · 081-111-2222/); assert.match(text(w), /ผ้าถึงร้านแล้ว/); assert.match(text(w), /ใส่ผ้าแล้ว เริ่มเครื่อง/); assert.match(text(w), /เครื่องทำงานเสร็จแล้ว/);
});
test("mock: each shop step moves the order forward and the finished one leaves the task list", async () => {
  const w = await mockApp();
  await click(w, "next", 3001); assert.match(toastTxt(w), /อัปเดตเป็น: รอใส่ผ้าลงเครื่อง/); assert.match(text(w), /รอใส่ผ้าลงเครื่อง/);
  await click(w, "next", 3002); assert.match(toastTxt(w), /เครื่องกำลังทำงาน/);
  await click(w, "next", 3003); assert.match(text(w), /งานในร้าน \(2\)/);          // 3003 finished: only 3001 (loading) and 3002 (washing) remain
  assert.equal(Q(w, '[data-act="next"][data-v="3003"]'), null);
  await click(w, "tab", "all"); assert.match(text(w), /เสร็จ รอไรเดอร์ส่ง/);
});
test("mock: machine board shows states and which orders are on each machine", async () => {
  const w = await mockApp(); await click(w, "tab", "mach"); const cards = [...w.document.querySelectorAll(".mc")]; assert.equal(cards.length, 6);
  assert.match(cards[0].textContent, /กำลังใช้งาน/); assert.match(cards[0].textContent, /#3003/); assert.match(cards[3].textContent, /จองแล้ว/); assert.match(cards[3].textContent, /#3002/);
  assert.match(cards[5].textContent, /งดบริการ/); assert.match(cards[1].textContent, /ว่าง/);
});
test("mock: walk-in customers: validation, start, board change, conflicts in Thai, end", async () => {
  const w = await mockApp(); await click(w, "tab", "mach");
  await click(w, "wstart"); assert.match(text(w), /เลือกเครื่องก่อน/);
  assert.ok(![...w.document.querySelectorAll('[data-in="wm"] option')].some((o) => /เครื่อง 6/.test(o.textContent)));       // out-of-service machine is not offered
  await input(w, "wm", "2"); await input(w, "wt", "0"); await click(w, "wstart"); assert.match(text(w), /1-240/);
  await input(w, "wt", "40"); await click(w, "wstart"); assert.match(toastTxt(w), /บันทึกลูกค้าหน้าร้านแล้ว/);
  assert.match(text(w), /เครื่อง 2 · เริ่ม/); assert.match([...w.document.querySelectorAll(".mc")][1].textContent, /กำลังใช้งาน/);
  await input(w, "wm", "2"); await click(w, "wstart"); assert.match(toastTxt(w), /ถูกจองหรือใช้งานอยู่/);
  await input(w, "wm", "4"); await click(w, "wstart"); assert.match(toastTxt(w), /ถูกจองหรือใช้งานอยู่/);               // machine 4 already has an order loading
  await click(w, "wend", 71); assert.match(toastTxt(w), /จบการใช้งานแล้ว/); assert.match(text(w), /ไม่มีลูกค้าหน้าร้านตอนนี้/);
});
test("mock: all-orders tab lists everything", async () => {
  const w = await mockApp(); await click(w, "tab", "all"); assert.equal(w.document.querySelectorAll(".card").length, 4); assert.match(text(w), /#3004/);
});

const ORD = (o = {}) => ({ id: 7, status: "loading", service: "dry", capacity_kg: 17, duration_min: 30, est_kg: 5, total_satang: 6000, machine_id: 3, customer_id: "c1", created_at: new Date().toISOString(), machines: { name: "เครื่อง 3" }, ...o });
function realApp(o = {}) {
  const calls = { rpc: [], from: [], liff: [], fetch: [] };
  const data = { profiles: o.people ?? [{ id: "c1", display_name: "ลูกค้า", phone: null }], orders: o.orders ?? [] };
  const chain = (t) => { const rec = { table: t }; calls.from.push(rec); const b = { select(c) { rec.select = c; return b; }, eq(c, v) { (rec.eq = rec.eq || []).push([c, v]); return b; }, order() { return b; }, limit() { return b; },
    single() { return Promise.resolve({ data: { role: o.role ?? "staff", display_name: "พนักงาน" }, error: null }); }, then(res, rej) { return Promise.resolve({ data: data[t], error: null }).then(res, rej); } }; return b; };
  const sb = { from: chain, rpc: (n, a) => { calls.rpc.push([n, a]); if (o.rpcErr?.[n]) return Promise.resolve({ data: null, error: { message: o.rpcErr[n] } });
      if (n === "get_machine_board") return Promise.resolve({ data: [{ machine_id: 3, name: "เครื่อง 3", capacity_kg: 17, state: "reserved", free_in_min: 30, mine: false }], error: null });
      if (n === "staff_walkins") return Promise.resolve({ data: o.walkins ?? [], error: null }); return Promise.resolve({ data: "loading", error: null }); },
    auth: { verifyOtp: async () => ({ data: { session: {} }, error: null }), getUser: async () => ({ data: { user: { id: "uid-s" } } }) },
    channel: () => { const c = { on: () => c, subscribe: () => { calls.subscribed = true; return c; } }; return c; }, removeChannel() {} };
  const html = HTML.replace("https://YOUR-PROJECT.supabase.co\", SUPABASE_ANON_KEY: \"YOUR-ANON-KEY\"", "https://abc.supabase.co\", SUPABASE_ANON_KEY: \"anon\"").replace("YOUR-LIFF-ID", "1-x").replace("https://YOUR-PROJECT.supabase.co/functions/v1/line-login", "https://abc.supabase.co/functions/v1/line-login");
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://shop.test/", beforeParse(w) {
    w.liff = { init: async () => calls.liff.push("init"), isLoggedIn: () => true, getIDToken: () => "ID", login: () => calls.liff.push("login"), logout: () => calls.liff.push("logout") };
    w.supabase = { createClient: () => sb }; w.fetch = async (u) => { calls.fetch.push(u); return new Response(JSON.stringify({ token_hash: "T", type: "magiclink" }), { status: o.loginStatus ?? 200 }); }; } });
  DOMS.push(dom); REAL.push(calls); return { w: dom.window, calls };
}
test("real: loads orders, board, walk-ins and names with the right calls; text from the database is escaped", async () => {
  const { w, calls } = realApp({ orders: [ORD({ machines: { name: '<img src=x onerror="window.pwned=1">' } })], people: [{ id: "c1", display_name: "<script>window.pwned=2</script>", phone: '"><b>x' }] }); await tick(100);
  assert.deepEqual(new Set(calls.rpc.map((r) => r[0])), new Set(["get_machine_board", "staff_walkins"])); assert.ok(calls.subscribed);
  assert.equal(Q(w, "#app img"), null); assert.equal(Q(w, "#app script"), null); assert.equal(w.pwned, undefined); assert.match(text(w), /<script>window.pwned=2/);
});
test("real: advance and walk-in calls use exactly the SQL parameter names; known errors are shown in Thai", async () => {
  const { w, calls } = realApp({ orders: [ORD()], rpcErr: {} }); await tick(100);
  await click(w, "next", 7); loose.deepEqual(calls.rpc.find((r) => r[0] === "advance_order"), ["advance_order", { p_order_id: 7 }]);
  await click(w, "tab", "mach"); await input(w, "wm", "3"); await input(w, "wt", "25"); await click(w, "wstart"); loose.deepEqual(calls.rpc.find((r) => r[0] === "staff_start_walkin"), ["staff_start_walkin", { p_machine: 3, p_minutes: 25 }]);
  const b = realApp({ orders: [ORD({ status: "picked_up" })], walkins: [{ booking_id: 12, machine_id: 3, started_at: new Date().toISOString(), ends_at: new Date(Date.now() + 600000).toISOString() }], rpcErr: { advance_order: "machine still in use by a previous booking" } }); await tick(100);
  await click(b.w, "next", 7); assert.match(toastTxt(b.w), /ยังมีออเดอร์ก่อนหน้าใช้อยู่/);
  await click(b.w, "tab", "mach"); await click(b.w, "wend", 12); loose.deepEqual(b.calls.rpc.find((r) => r[0] === "staff_end_walkin"), ["staff_end_walkin", { p_booking: 12 }]);
});
test("real: a customer or rider account sees the 'not staff' message and nothing is loaded; an owner is allowed; failed login is explained", async () => {
  const a = realApp({ role: "customer" }); await tick(100); assert.match(text(a.w), /ไม่ได้เป็นพนักงาน/); assert.ok(!a.calls.rpc.length);
  const b = realApp({ role: "owner", orders: [ORD()] }); await tick(100); assert.match(text(b.w), /งานในร้าน/); assert.ok(b.calls.rpc.length);
  const c = realApp({ loginStatus: 500 }); await tick(100); assert.match(text(c.w), /เข้าสู่ระบบไม่สำเร็จ[\s\S]*login_failed_500/);
});
test.after(() => {
  const rpc = new Map(), from = new Map();
  REAL.forEach((c) => { c.rpc.forEach((r) => rpc.set(r[0], Object.keys(r[1] ?? {}))); c.from.forEach((f) => from.set(f.table + "|" + (f.select ?? ""), [f.table, f.select ?? null])); });
  fs.writeFileSync("/tmp/contract_staff.json", JSON.stringify({ rpc: [...rpc.entries()], from: [...from.values()], inserts: [] }));
});
