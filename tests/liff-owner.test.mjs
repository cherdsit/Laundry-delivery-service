import test from "node:test";
import assert from "node:assert/strict";
import loose from "node:assert";
import fs from "node:fs";
import { JSDOM } from "jsdom";
const HTML = fs.readFileSync(process.env.ROOT ? process.env.ROOT + "/liff/owner/index.html" : new URL("../liff/owner/index.html", import.meta.url), "utf8");
const DOMS = [], REAL = []; test.after(() => { DOMS.forEach((d) => d.window.close()); });
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const Q = (w, s) => w.document.querySelector(s), text = (w) => w.document.getElementById("app").textContent, toastTxt = (w) => w.document.getElementById("toast").textContent;
const click = async (w, act, v, on) => { const el = Q(w, `[data-act="${act}"]` + (v !== undefined ? `[data-v="${v}"]` : "") + (on !== undefined ? `[data-on="${on}"]` : "")); assert.ok(el, `no button ${act} ${v} ${on}`); el.click(); await tick(40); return el; };
const input = async (w, sel, val) => { const el = Q(w, sel); assert.ok(el, sel); if (el.type === "checkbox") el.checked = val; else el.value = val; el.dispatchEvent(new w.Event("input", { bubbles: true })); await tick(40); };
async function mockApp() { const dom = new JSDOM(HTML, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://shop.test/?mock=1" }); DOMS.push(dom); await tick(90); return dom.window; }
const baht = (n) => "฿" + (n / 100).toLocaleString("th-TH", { maximumFractionDigits: 2 });

test("mock: summary shows today's numbers, a 7-day total, the 14-day table and the warning", async () => {
  const w = await mockApp(); assert.match(text(w), /โหมดทดลอง/);
  const sum = await w.api.summary(); const rev7 = sum.slice(0, 7).reduce((a, d) => a + d.revenue_satang, 0);
  assert.match(text(w), /ออเดอร์วันนี้5/); assert.match(text(w), new RegExp("รับเงิน 7 วัน" + baht(rev7).replace("฿", "฿"))); assert.equal(w.document.querySelectorAll("table tr").length, 15);
  assert.match(text(w), /มี 1 ออเดอร์ที่ยอดเงินที่รับไม่ตรงกับยอดสั่ง/); assert.ok(!/ส่งไม่สำเร็จ/.test(text(w)));
});
test("mock: machines can be turned off and on; a machine with bookings refuses in Thai", async () => {
  const w = await mockApp(); await click(w, "tab", "mach"); assert.equal(w.document.querySelectorAll("table tr").length, 6);
  await click(w, "machine", 2, 0); assert.match(toastTxt(w), /ปิดเครื่องแล้ว/); assert.match(Q(w, '[data-act="machine"][data-v="2"]').textContent, /เปิดเครื่อง/);
  await click(w, "machine", 2, 1); assert.match(Q(w, '[data-act="machine"][data-v="2"]').textContent, /ปิดเครื่อง/);
  await click(w, "machine", 4, 0); assert.match(toastTxt(w), /ยังมีการจองอยู่/);
});
test("mock: prices table has all 12 options; valid edits save, invalid ones are blocked", async () => {
  const w = await mockApp(); await click(w, "tab", "price"); assert.equal(w.document.querySelectorAll("table tr").length, 13);
  const k = "dry|17|1"; await input(w, `[data-in="baht"][data-k="${k}"]`, "25"); await input(w, `[data-in="dur"][data-k="${k}"]`, "35"); await click(w, "saveprice", k);
  assert.match(toastTxt(w), /บันทึกราคาแล้ว/); assert.equal(Q(w, `[data-in="baht"][data-k="${k}"]`).value, "25"); assert.equal(Q(w, `[data-in="dur"][data-k="${k}"]`).value, "35");
  for (const [d, b] of [["0", "20"], ["30", "-5"], ["30", "1.234"], ["30.5", "20"], ["601", "20"]]) { await input(w, `[data-in="dur"][data-k="${k}"]`, d); await input(w, `[data-in="baht"][data-k="${k}"]`, b); await click(w, "saveprice", k); assert.match(text(w), /นาทีต้องเป็นจำนวนเต็ม/, d + "/" + b); }
});
test("mock: roles can be changed for others but not for yourself", async () => {
  const w = await mockApp(); await click(w, "tab", "people"); assert.equal(w.document.querySelectorAll('[data-in="role"]').length, 3);
  await input(w, '[data-in="role"][data-k="u3"]', "staff"); assert.match(toastTxt(w), /เปลี่ยนบทบาทแล้ว/); assert.equal(Q(w, '[data-in="role"][data-k="u3"]').value, "staff");
  await input(w, '[data-in="role"][data-k="o1"]', "customer"); assert.match(toastTxt(w), /เปลี่ยนบทบาทของตัวเองไม่ได้/); assert.equal(Q(w, '[data-in="role"][data-k="o1"]').value, "owner");   // shows the true role again
});
test("mock: settings: validation messages and a successful save", async () => {
  const w = await mockApp(); await click(w, "tab", "set"); assert.equal(Q(w, '[data-in="s_fee"]').value, "40");
  const set = async (sel, v) => input(w, sel, v), save = async () => click(w, "savesettings");
  await set('[data-in="s_name"]', "  "); await save(); assert.match(text(w), /กรุณาใส่ชื่อร้าน/); await set('[data-in="s_name"]', "ตรงกมล ซัก-อบ-รีด");
  await set('[data-in="s_lat"]', "95"); await save(); assert.match(text(w), /พิกัดไม่ถูกต้อง/); await set('[data-in="s_lat"]', "13.7563");
  await set('[data-in="s_fee"]', "5000"); await save(); assert.match(text(w), /ค่ารับส่งไม่ถูกต้อง/); await set('[data-in="s_fee"]', "-1"); await save(); assert.match(text(w), /ค่ารับส่งไม่ถูกต้อง/);
  await set('[data-in="s_fee"]', "50"); await set('[data-in="s_max"]', "0"); await save(); assert.match(text(w), /1-20/); await set('[data-in="s_max"]', "4");
  await set('[data-in="s_photo"]', true); await save(); assert.match(toastTxt(w), /บันทึกการตั้งค่าแล้ว/);
  const st = await w.api.settings(); assert.deepEqual([st.delivery_fee_satang, st.max_active_orders_per_customer, st.require_photos], [5000, 4, true]);
});

function realApp(o = {}) {
  const calls = { rpc: [], from: [], liff: [] };
  const data = { machines: [{ id: 1, name: "เครื่อง 1", capacity_kg: 27, is_active: true }], service_prices: [{ service: "dry", capacity_kg: 17, tier: 1, duration_min: 30, price_satang: 2000 }],
    shop_settings: { name: "ร้าน", address_text: "ที่อยู่", lat: 13.7, lng: 100.5, delivery_fee_satang: 4000, require_photos: false, max_active_orders_per_customer: 3 } };
  const chain = (t) => { const rec = { table: t }; calls.from.push(rec); const b = { select(c) { rec.select = c; return b; }, eq(c, v) { (rec.eq = rec.eq || []).push([c, v]); return b; }, order() { return b; },
    single() { return Promise.resolve({ data: t === "profiles" ? { role: o.role ?? "owner", display_name: "เจ้าของ" } : data[t], error: null }); }, then(res, rej) { return Promise.resolve({ data: data[t], error: null }).then(res, rej); } }; return b; };
  const sb = { from: chain, rpc: (n, a) => { calls.rpc.push([n, a]); if (o.rpcErr?.[n]) return Promise.resolve({ data: null, error: { message: o.rpcErr[n] } });
      const D = { owner_summary: [{ day: "2026-11-13", orders: 1, completed: 1, cancelled: 0, revenue_satang: 6000 }], owner_attention: [{ stuck_notifications: 0, payments_to_review: 0, long_unpaid: 0 }],
        get_machine_board: [{ machine_id: 1, name: "เครื่อง 1", capacity_kg: 27, state: "free", free_in_min: 0, mine: false }],
        owner_list_people: o.people ?? [{ id: "p1", display_name: "<img src=x onerror=\"window.pwned=1\">", role: "customer", phone: "<script>window.pwned=2</script>", has_line: true, created_at: "2026-11-01T00:00:00Z" }] };
      return Promise.resolve({ data: D[n] ?? null, error: null }); },
    auth: { verifyOtp: async () => ({ data: { session: {} }, error: null }), getUser: async () => ({ data: { user: { id: "uid-o" } } }) } };
  const html = HTML.replace("https://YOUR-PROJECT.supabase.co\", SUPABASE_ANON_KEY: \"YOUR-ANON-KEY\"", "https://abc.supabase.co\", SUPABASE_ANON_KEY: \"anon\"").replace("YOUR-LIFF-ID", "1-x").replace("https://YOUR-PROJECT.supabase.co/functions/v1/line-login", "https://abc.supabase.co/functions/v1/line-login");
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://shop.test/", beforeParse(w) {
    w.liff = { init: async () => calls.liff.push("init"), isLoggedIn: () => true, getIDToken: () => "ID", login() {}, logout() {} }; w.supabase = { createClient: () => sb };
    w.fetch = async () => new Response(JSON.stringify({ token_hash: "T", type: "magiclink" }), { status: o.loginStatus ?? 200 }); } });
  DOMS.push(dom); REAL.push(calls); return { w: dom.window, calls };
}
test("real: loads with the right calls; text from the database is escaped", async () => {
  const { w, calls } = realApp(); await tick(120);
  assert.deepEqual(new Set(calls.rpc.map((r) => r[0])), new Set(["owner_summary", "owner_attention", "get_machine_board", "owner_list_people"]));
  loose.deepEqual(calls.rpc.find((r) => r[0] === "owner_summary"), ["owner_summary", { p_days: 14 }]);
  await click(w, "tab", "people"); assert.equal(Q(w, "#app img"), null); assert.equal(Q(w, "#app script"), null); assert.equal(w.pwned, undefined); assert.match(text(w), /<script>window.pwned=2/);
});
test("real: every owner action sends exactly the SQL parameter names", async () => {
  const { w, calls } = realApp(); await tick(120);
  await click(w, "tab", "mach"); await click(w, "machine", 1, 0); loose.deepEqual(calls.rpc.find((r) => r[0] === "owner_set_machine_active"), ["owner_set_machine_active", { p_machine: 1, p_active: false }]);
  await click(w, "tab", "price"); await input(w, '[data-in="baht"][data-k="dry|17|1"]', "25.5"); await click(w, "saveprice", "dry|17|1");
  loose.deepEqual(calls.rpc.find((r) => r[0] === "owner_update_price"), ["owner_update_price", { p_service: "dry", p_capacity: 17, p_tier: 1, p_duration: 30, p_price_satang: 2550 }]);
  await click(w, "tab", "people"); await input(w, '[data-in="role"][data-k="p1"]', "rider"); loose.deepEqual(calls.rpc.find((r) => r[0] === "owner_set_role"), ["owner_set_role", { p_user: "p1", p_role: "rider" }]);
  await click(w, "tab", "set"); await input(w, '[data-in="s_fee"]', "45"); await click(w, "savesettings");
  loose.deepEqual(calls.rpc.find((r) => r[0] === "owner_update_settings"), ["owner_update_settings", { p_name: "ร้าน", p_address: "ที่อยู่", p_lat: 13.7, p_lng: 100.5, p_fee_satang: 4500, p_require_photos: false, p_max_active: 3 }]);
});
test("real: database refusals are shown in Thai; a non-owner sees the message and no owner call is made; failed login is explained", async () => {
  const a = realApp({ rpcErr: { owner_set_machine_active: "machine has active bookings" } }); await tick(120); await click(a.w, "tab", "mach"); await click(a.w, "machine", 1, 0); assert.match(toastTxt(a.w), /ยังมีการจองอยู่/);
  const b = realApp({ role: "staff" }); await tick(120); assert.match(text(b.w), /ไม่ใช่เจ้าของร้าน/); assert.ok(!b.calls.rpc.length);
  const c = realApp({ loginStatus: 500 }); await tick(120); assert.match(text(c.w), /เข้าสู่ระบบไม่สำเร็จ[\s\S]*login_failed_500/);
});
test.after(() => {
  const rpc = new Map(), from = new Map();
  REAL.forEach((c) => { c.rpc.forEach((r) => rpc.set(r[0], Object.keys(r[1] ?? {}))); c.from.forEach((f) => from.set(f.table + "|" + (f.select ?? ""), [f.table, f.select ?? null])); });
  fs.writeFileSync("/tmp/contract_owner.json", JSON.stringify({ rpc: [...rpc.entries()], from: [...from.values()], inserts: [] }));
});
