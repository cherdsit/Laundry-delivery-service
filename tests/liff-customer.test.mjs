import test from "node:test";
import assert from "node:assert/strict";
import loose from "node:assert";   // page objects come from another JS realm, so compare structurally, not by prototype
import fs from "node:fs";
import { JSDOM } from "jsdom";
const HTML = fs.readFileSync(process.env.ROOT ? process.env.ROOT + "/liff/customer/index.html" : new URL("../liff/customer/index.html", import.meta.url), "utf8");
const DOMS = []; const REAL = []; test.after(() => { DOMS.forEach((d) => d.window.close()); });
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
async function mockApp() {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://shop.test/?mock=1" });
  DOMS.push(dom); await tick(60); return dom.window;
}
const Q = (w, sel) => w.document.querySelector(sel);
const click = async (w, act, v) => { const el = Q(w, v === undefined ? `[data-act="${act}"]` : `[data-act="${act}"][data-v="${v}"]`); assert.ok(el, `no button ${act} ${v}`); el.click(); await tick(30); return el; };
const type = async (w, key, val) => { const el = Q(w, `[data-in="${key}"]`); el.value = val; el.dispatchEvent(new w.Event("input", { bubbles: true })); await tick(10); };
const text = (w) => w.document.getElementById("app").textContent;
const toastTxt = (w) => w.document.getElementById("toast").textContent;
async function pick(w, svc, size, tier) { await click(w, "svc", svc); await click(w, "size", size); await click(w, "tier", tier); }
async function addAddr(w, t = "123 ซอยทดสอบ", lat = "13.7383", lng = "100.5018") {
  await click(w, "addrform"); await type(w, "ftext", t); await type(w, "flat", lat); await type(w, "flng", lng); await click(w, "saveaddr");
}

test("mock: opens with shop name, demo banner, tabs, and later steps locked", async () => {
  const w = await mockApp();
  assert.match(text(w), /ตรงกมล ซัก-อบ-รีด/); assert.match(text(w), /โหมดทดลอง/);
  assert.equal(w.document.querySelectorAll(".stp").length, 5); assert.equal(w.document.querySelectorAll(".stp.lock").length, 4);
  assert.equal(w.document.querySelectorAll(".mc").length, 0);
});
test("mock: step flow shows the right sizes, durations and prices for every option", async () => {
  const exp = { "washdry-27": "60 นาที ฿120|90 นาที ฿140|120 นาที ฿160", "washdry-17": "60 นาที ฿100|90 นาที ฿120|120 นาที ฿140", "dry-27": "30 นาที ฿30|45 นาที ฿50|60 นาที ฿70", "dry-17": "30 นาที ฿20|45 นาที ฿40|60 นาที ฿60" };
  const w = await mockApp();
  for (const [k, v] of Object.entries(exp)) {
    const [svc, size] = k.split("-"); await click(w, "svc", svc); await click(w, "size", size);
    const got = [...w.document.querySelectorAll('[data-act="tier"]')].map((b) => b.textContent.replace(/\s+/g, " ").replace("นาที ", "นาที ").trim()).join("|");
    assert.equal(got.replace(/นาที(?=฿)/g, "นาที "), v, k);
  }
});
test("mock: machine list shows only the chosen size, with live-style states", async () => {
  const w = await mockApp(); await pick(w, "washdry", 17, 2);
  const cards = [...w.document.querySelectorAll(".mc")];
  assert.equal(cards.length, 4);                                   // machines 3-6 are 17 kg
  const m4 = Q(w, '[data-act="machine"][data-v="4"]'), m6 = Q(w, '[data-act="machine"][data-v="6"]');
  assert.match(m4.textContent, /กำลังใช้งาน/); assert.match(m4.textContent, /ว่างอีก ~\d+ นาที/);
  assert.match(m6.textContent, /งดบริการ/); assert.ok(m6.disabled);
  await click(w, "size", 27); assert.equal(w.document.querySelectorAll(".mc").length, 0);   // changing size resets the price choice
  await click(w, "tier", 1); assert.equal(w.document.querySelectorAll(".mc").length, 2);
});
test("mock: weight above capacity disables machines; refresh keeps the typed value and input element", async () => {
  const w = await mockApp(); await pick(w, "dry", 17, 1);
  await type(w, "kg", "20"); assert.ok([...w.document.querySelectorAll(".mc")].every((c) => c.disabled));
  await type(w, "kg", "8"); assert.ok(![...w.document.querySelectorAll(".mc")].every((c) => c.disabled));
  const input = Q(w, '[data-in="kg"]'); w.refreshBoard(); assert.equal(Q(w, '[data-in="kg"]'), input); assert.equal(input.value, "8");
});
test("mock: address form validates, saves, selects, and escapes HTML", async () => {
  const w = await mockApp(); await pick(w, "washdry", 17, 2); await click(w, "machine", 3);
  await click(w, "addrform"); await click(w, "saveaddr"); assert.match(text(w), /กรอกที่อยู่และพิกัดให้ครบ/);
  await type(w, "ftext", '<img src=x onerror="window.pwned=1">บ้าน'); await type(w, "flat", "999"); await type(w, "flng", "100"); await click(w, "saveaddr");
  assert.match(text(w), /กรอกที่อยู่และพิกัดให้ครบและถูกต้อง/);
  await type(w, "flat", "13.7383"); await click(w, "saveaddr");
  assert.equal(w.document.querySelectorAll('[data-act="addr"].on').length, 1);
  assert.equal(w.document.querySelector("#app img"), null); assert.equal(w.pwned, undefined); assert.match(text(w), /<img src=x/);
  await click(w, "addrform"); await click(w, "useloc"); assert.match(toastTxt(w), /ไม่รองรับ/);
});
test("mock: incomplete booking is refused with a clear message", async () => {
  const w = await mockApp(); await click(w, "book"); assert.match(text(w), /เลือกให้ครบทุกขั้นตอน/);
});
test("mock: booking → orders tab with total, queue on the same machine, cancel, 3-order limit, timeline, delivery and payment", async () => {
  const w = await mockApp(); await pick(w, "washdry", 17, 2); await click(w, "machine", 3); await addAddr(w);
  await click(w, "book"); await tick(60);
  assert.match(toastTxt(w), /จองสำเร็จ/); assert.ok(!/ต่อคิว/.test(toastTxt(w)));
  assert.match(text(w), /ออเดอร์ #1000/); assert.match(text(w), /จองแล้ว รอไรเดอร์/); assert.match(text(w), /฿160/);
  await click(w, "tab", "book"); await pick(w, "washdry", 17, 1); await click(w, "machine", 3); await click(w, "book"); await tick(60);
  assert.match(toastTxt(w), /ต่อคิว ~\d+ นาที/);
  await click(w, "cancel", 1001); assert.match(text(w), /ยกเลิกแล้ว/);
  await click(w, "timeline", 1001); assert.match(Q(w, ".tl").textContent, /จองแล้ว รอไรเดอร์[\s\S]*ยกเลิกแล้ว/);
  for (let i = 0; i < 8; i++) await click(w, "adv", 1000);           // booked → delivered
  assert.match(text(w), /ส่งถึงแล้ว รอชำระเงิน/); assert.ok(Q(w, '[data-act="pay"]'));
  await click(w, "pay", 1000); assert.match(toastTxt(w), /โหมดทดลอง/);
  await click(w, "adv", 1000); assert.match(text(w), /เสร็จสิ้น/); assert.equal(Q(w, '[data-act="adv"][data-v="1000"]'), null);
});
test("mock: a 4th active order is refused in Thai", async () => {
  const w = await mockApp();
  for (const [i, m] of [1, 2, 3, 5].entries()) {
    await click(w, "tab", "book"); await pick(w, "dry", m <= 2 ? 27 : 17, 1); await click(w, "machine", m);
    if (i === 0) await addAddr(w);
    await click(w, "book"); await tick(50);
  }
  assert.match(text(w), /มีออเดอร์ที่ยังไม่เสร็จครบ 3 รายการแล้ว/);   // shown right after the 4th attempt
});

// ---------------- real mode with fake LIFF / Supabase / fetch ----------------
function realApp(o = {}) {
  const calls = { rpc: [], from: [], inserts: [], verify: [], fetch: [], liff: [] };
  const data = { shop_settings: { name: "ตรงกมล ซัก-อบ-รีด", delivery_fee_satang: 4000, lat: 13.7563, lng: 100.5018, fold_min: 10, ...(o.shop ?? {}) }, order_status_history: o.hist ?? [], profiles: { role: o.role ?? "customer", display_name: "ก" },
    service_prices: [{ service: "washdry", capacity_kg: 17, tier: 2, duration_min: 90, price_satang: 12000 }, { service: "washdry", capacity_kg: 17, tier: 1, duration_min: 60, price_satang: 10000 }, { service: "washdry", capacity_kg: 17, tier: 3, duration_min: 120, price_satang: 14000 }],
    addresses: o.addresses ?? [{ id: 7, label: "x", address_text: "บ้านเก่า", lat: 13.7, lng: 100.5 }], orders: o.orders ?? [] };
  const chain = (t) => { const rec = { table: t }; calls.from.push(rec); const b = { select(c) { rec.select = c; return b; }, eq(c, v) { (rec.eq = rec.eq || []).push([c, v]); return b; }, order() { return b; }, limit() { return b; },
    single() { return Promise.resolve({ data: data[t], error: null }); }, insert(v) { calls.inserts.push([t, v]); return { select: () => ({ single: () => Promise.resolve({ data: { id: 8, ...v }, error: null }) }) }; },
    then(res, rej) { return Promise.resolve({ data: data[t], error: null }).then(res, rej); } }; return b; };
  const sb = { from: chain, rpc: (n, a) => { calls.rpc.push([n, a]); if (n === "get_machine_board") return Promise.resolve({ data: o.board ?? [{ machine_id: 3, name: "เครื่อง 3", capacity_kg: 17, state: "free", free_in_min: 0, mine: false }], error: null });
      if (n === "create_booking") return Promise.resolve(o.bookErr ? { data: null, error: { message: o.bookErr } } : { data: [{ new_order_id: 55, start_at: new Date().toISOString(), end_at: new Date().toISOString(), wait_min: 0 }], error: null });
      if (n === "get_rider_position") return Promise.resolve(o.posErr ? { data: null, error: { message: o.posErr } } : { data: o.pos?.[a.p_order_id] ?? [], error: null });
      return Promise.resolve({ data: null, error: null }); },
    auth: { verifyOtp: async (a) => { calls.verify.push(a); return { data: { session: { access_token: "AT" } }, error: null }; }, getUser: async () => ({ data: { user: { id: "uid-1" } } }), getSession: async () => ({ data: { session: { access_token: "AT" } } }) },
    channel: () => { const c = { on: () => c, subscribe: () => { calls.subscribed = true; return c; } }; return c; }, removeChannel() {} };
  const html = HTML.replace("https://YOUR-PROJECT.supabase.co\",\n  SUPABASE_ANON_KEY: \"YOUR-ANON-KEY\"", "https://abc.supabase.co\",\n  SUPABASE_ANON_KEY: \"anon-key\"").replace("https://YOUR-PROJECT.supabase.co/functions/v1/create-payment", o.payUrl ?? "https://YOUR-PROJECT.supabase.co/functions/v1/create-payment").replace("YOUR-LIFF-ID", "1234-abcd").replace("https://YOUR-PROJECT.supabase.co/functions/v1/line-login", "https://abc.supabase.co/functions/v1/line-login");
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://shop.test/", beforeParse(w) {
    w.liff = { init: async (a) => calls.liff.push(["init", a]), isLoggedIn: () => o.loggedIn ?? true, getIDToken: () => "IDTOK", login: () => calls.liff.push(["login"]), logout: () => calls.liff.push(["logout"]) };
    w.supabase = { createClient: (u, k) => { calls.client = [u, k]; return sb; } };
    w.fetch = async (u, i) => { calls.fetch.push([u, i]); if (String(u).includes("create-payment")) return o.payFetch(u, i); const s = o.loginStatus ?? 200; return new Response(JSON.stringify({ token_hash: "TH", type: "magiclink" }), { status: s }); }; } });
  DOMS.push(dom); REAL.push(calls); return { dom, w: dom.window, calls };
}
test("real: signs in through the LINE login function and loads the shop data", async () => {
  const { w, calls } = realApp(); await tick(80);
  loose.deepEqual(calls.liff[0], ["init", { liffId: "1234-abcd" }]); loose.deepEqual(calls.client, ["https://abc.supabase.co", "anon-key"]);
  assert.equal(calls.fetch[0][0], "https://abc.supabase.co/functions/v1/line-login"); assert.equal(JSON.parse(calls.fetch[0][1].body).id_token, "IDTOK");
  loose.deepEqual(calls.verify, [{ token_hash: "TH", type: "magiclink" }]);
  loose.deepEqual(new Set(calls.from.map((c) => c.table)), new Set(["shop_settings", "service_prices", "addresses", "orders", "profiles"]));
  assert.ok(calls.rpc.some((r) => r[0] === "get_machine_board")); assert.ok(calls.subscribed); assert.ok(!/โหมดทดลอง/.test(text(w)));
  loose.deepEqual(calls.from.find((c) => c.table === "profiles").eq, [["id", "uid-1"]]);
});
test("real: create_booking is called with exactly the SQL parameter names and number types, errors shown in Thai", async () => {
  const { w, calls } = realApp({ bookErr: "machine unavailable" }); await tick(80);
  await click(w, "svc", "washdry"); await click(w, "size", 17); await click(w, "tier", 2); await click(w, "machine", 3);
  await click(w, "book"); await tick(40);
  const [name, args] = calls.rpc.find((r) => r[0] === "create_booking");
  assert.equal(name, "create_booking"); loose.deepEqual(args, { p_service: "washdry", p_capacity: 17, p_tier: 2, p_machine: 3, p_est_kg: 5, p_address: 7 });
  assert.match(text(w), /เครื่องนี้ใช้ไม่ได้แล้ว/); assert.ok(calls.rpc.filter((r) => r[0] === "get_machine_board").length >= 2);
  const { w: w2, calls: c2 } = realApp(); await tick(80);
  await click(w2, "svc", "washdry"); await click(w2, "size", 17); await click(w2, "tier", 2); await click(w2, "machine", 3); await addAddr(w2, "บ้านใหม่", "13.7", "100.5"); await click(w2, "book"); await tick(60);
  assert.equal(c2.rpc.find((r) => r[0] === "create_booking")[1].p_address, 8); assert.equal(c2.inserts[0][1].customer_id, "uid-1");
  assert.match(toastTxt(w2), /จองสำเร็จ/); assert.ok(c2.rpc.find((r) => r[0] === "get_machine_board"));
});
test("real: cancel uses p_order_id; a staff account sees the role warning; payment without a function URL says it is not open", async () => {
  const order = { id: 9, status: "booked", service: "dry", capacity_kg: 17, tier: 1, duration_min: 30, est_kg: 5, price_satang: 2000, delivery_fee_satang: 4000, total_satang: 6000, created_at: new Date().toISOString(), machines: { name: "เครื่อง 3" } };
  const { w, calls } = realApp({ orders: [order, { ...order, id: 10, status: "delivered" }], role: "staff" }); await tick(80);
  assert.match(text(w), /บัญชีนี้เป็นบทบาท staff/);
  await click(w, "tab", "orders"); await click(w, "timeline", 9); await click(w, "cancel", 9); loose.deepEqual(calls.rpc.find((r) => r[0] === "cancel_order"), ["cancel_order", { p_order_id: 9 }]);
  await click(w, "pay", 10); assert.match(toastTxt(w), /ยังไม่เปิดใช้งาน/);
});
test("real: failed login shows the reason; expired LINE token restarts login; not logged in redirects to LINE", async () => {
  const a = realApp({ loginStatus: 500 }); await tick(80); assert.match(text(a.w), /เข้าสู่ระบบไม่สำเร็จ[\s\S]*login_failed_500/);
  const b = realApp({ loginStatus: 401 }); await tick(80); loose.deepEqual(b.calls.liff.slice(1).map((x) => x[0]), ["logout", "login"]);
  const c = realApp({ loggedIn: false }); await tick(80); loose.deepEqual(c.calls.liff.slice(1).map((x) => x[0]), ["login"]); assert.equal(c.calls.fetch.length, 0);
});


const ORDER = (o = {}) => ({ address_id: 7, id: 12, status: "delivered", service: "dry", capacity_kg: 17, tier: 1, duration_min: 30, est_kg: 5, price_satang: 2000, delivery_fee_satang: 4000, total_satang: 6000, created_at: new Date().toISOString(), machines: { name: "เครื่อง 3" }, ...o });
const jr = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
test("real: pay shows the QR (amount from the order), sends the token, closes by itself when the order is completed", async () => {
  const orders = [ORDER()]; const { w, calls } = realApp({ orders, payUrl: "https://abc.supabase.co/functions/v1/create-payment", payFetch: async () => jr({ amount: 6000, payment_intent_id: "pi_1", qr_image_url: "https://qr.example/p.png", hosted_url: "https://pay.example/h" }) }); await tick(90);
  await click(w, "tab", "orders"); await click(w, "pay", 12);
  const f = calls.fetch.find((x) => String(x[0]).includes("create-payment")); assert.equal(f[1].headers.Authorization, "Bearer AT"); assert.equal(f[1].headers.apikey, "anon-key"); loose.deepEqual(JSON.parse(f[1].body), { order_id: 12 });
  assert.match(text(w), /ชำระเงิน ออเดอร์ #12 · ฿60/); assert.equal(Q(w, '#app img[alt="QR PromptPay"]').getAttribute("src"), "https://qr.example/p.png"); assert.ok([...w.document.querySelectorAll("#app a")].some((a) => a.href === "https://pay.example/h"));
  await click(w, "closepay"); assert.ok(!/QR PromptPay/.test(w.document.getElementById("app").innerHTML));
  await click(w, "pay", 12); assert.ok(Q(w, '#app img[alt="QR PromptPay"]')); orders[0].status = "completed"; await w.reloadOrders(); await tick(30);
  assert.equal(Q(w, '#app img[alt="QR PromptPay"]'), null); assert.match(toastTxt(w), /ชำระเงินเรียบร้อย/);
});
test("real: unsafe QR/page URLs from the payment function are never rendered; known payment errors are shown in Thai", async () => {
  const a = realApp({ orders: [ORDER()], payUrl: "https://abc.supabase.co/functions/v1/create-payment", payFetch: async () => jr({ qr_image_url: "javascript:alert(1)", hosted_url: "http://insecure.example" }) }); await tick(90);
  await click(a.w, "tab", "orders"); await click(a.w, "pay", 12); assert.match(text(a.w), /ชำระเงิน ออเดอร์ #12/); assert.equal(Q(a.w, "#app img"), null); assert.ok(![...a.w.document.querySelectorAll("#app a")].some((x) => /insecure|javascript/.test(x.href)));
  for (const [code, status, re] of [["already_paid", 409, /ชำระเงินแล้ว/], ["not_ready_for_payment", 409, /ยังไม่ถึงขั้นตอนชำระเงิน/], ["payment_could_not_be_started", 500, /เริ่มชำระเงินไม่สำเร็จ/]]) {
    const b = realApp({ orders: [ORDER()], payUrl: "https://abc.supabase.co/functions/v1/create-payment", payFetch: async () => jr({ error: code }, status) }); await tick(90); await click(b.w, "tab", "orders"); await click(b.w, "pay", 12); assert.match(toastTxt(b.w), re, code);
  }
});
test("real: rider position is asked only while the rider is on the road, shown with age and a map link, and handles missing or old data", async () => {
  const orders = [ORDER({ id: 20, status: "picking_up" }), ORDER({ id: 21, status: "loading" }), ORDER({ id: 22, status: "out_for_delivery" }), ORDER({ id: 23, status: "picked_up" })];
  const { w, calls } = realApp({ orders, pos: { 20: [{ lat: 13.76, lng: 100.52, accuracy_m: 10, updated_at: "x", age_sec: 30 }], 23: [{ lat: 13.7, lng: 100.5, accuracy_m: 5, updated_at: "x", age_sec: 300 }] } }); await tick(110);
  await click(w, "tab", "orders"); await tick(40);
  const asked = calls.rpc.filter((r) => r[0] === "get_rider_position").map((r) => r[1].p_order_id).sort(); loose.deepEqual(asked, [20, 22, 23]);
  const card = (id) => [...w.document.querySelectorAll("#app .card")].find((c) => c.textContent.includes("ออเดอร์ #" + id));
  assert.match(card(20).textContent, /ตำแหน่งไรเดอร์ล่าสุด 30 วินาทีที่แล้ว/); assert.ok([...card(20).querySelectorAll("a")].some((a) => a.href === "https://www.openstreetmap.org/?mlat=13.76&mlon=100.52#map=17/13.76/100.52"));
  assert.match(card(22).textContent, /ยังไม่ได้รับตำแหน่งจากไรเดอร์/); assert.ok(!/ตำแหน่งไรเดอร์|ยังไม่ได้รับตำแหน่ง/.test(card(21).textContent));
  assert.match(card(23).textContent, /5 นาทีที่แล้ว \(อาจไม่เป็นปัจจุบัน\)/);
  const e = realApp({ orders: [ORDER({ id: 30, status: "picking_up" })], posErr: "not allowed" }); await tick(110); await click(e.w, "tab", "orders"); assert.match(text(e.w), /ยังไม่ได้รับตำแหน่งจากไรเดอร์/);
});
test("mock: while the rider is on the road the order shows a position line", async () => {
  const w = await mockApp(); await pick(w, "dry", 17, 1); await click(w, "machine", 3); await addAddr(w); await click(w, "book"); await tick(60);
  assert.ok(!/ตำแหน่งไรเดอร์/.test(text(w))); await click(w, "adv", 1000); await click(w, "adv", 1000); await tick(60);
  assert.match(text(w), /ตำแหน่งไรเดอร์ล่าสุด 2 วินาทีที่แล้ว/);
});


const HOME = [{ id: 7, label: "x", address_text: "บ้าน", lat: 13.7383, lng: 100.5018 }];       // 2 km due south of the shop (13.7563, 100.5018)
const xy = (w, sel) => { const m = Q(w, sel).style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return [Number(m[1]), Number(m[2])]; };
const wellFormed = (w, svgText) => !new w.DOMParser().parseFromString(svgText.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" '), "image/svg+xml").getElementsByTagName("parsererror").length;
test("mock: the shop cover is drawn with the shop name, valid SVG, a live free-machine count; names with HTML are escaped", async () => {
  const w = await mockApp(); const cover = Q(w, ".cover svg"); assert.ok(cover); assert.match(cover.getAttribute("aria-label"), /ตรงกมล ซัก-อบ-รีด/); assert.match(cover.textContent, /ตรงกมล ซัก-อบ-รีด/);
  assert.ok(wellFormed(w, w.shopCover("ร้าน"))); assert.match(Q(w, ".cchips").textContent, /เครื่องว่าง \d\/6/);
  const free0 = Number(Q(w, "#freecnt").textContent); await pick(w, "dry", 17, 1); await click(w, "machine", 3); await addAddr(w); await click(w, "book"); await tick(80);
  await click(w, "tab", "book"); await w.reloadBoard(); await tick(30); assert.equal(Number(Q(w, "#freecnt").textContent), free0 - 1);   // the booked machine is no longer free
  w.S.settings.name = '"><img src=x onerror="window.pwned=1"><script>window.pwned=2</script>'; w.render();
  assert.equal(Q(w, ".cover img"), null); assert.equal(Q(w, ".cover script"), null); assert.equal(w.pwned, undefined); assert.equal(Q(w, ".cover svg").getAttribute("aria-label"), 'ภาพปกร้านซักผ้า ' + w.S.settings.name);
});
test("mock: each stage of an order shows a banner and the matching picture; the rider sits on the route where the position says", async () => {
  const w = await mockApp(); await pick(w, "dry", 17, 1); await click(w, "machine", 3); await addAddr(w, "บ้านทดสอบ", "13.7383", "100.5018"); await click(w, "book"); await tick(80);
  assert.match(text(w), /จองแล้ว รอไรเดอร์/); assert.ok(Q(w, "svg.vis .ring")); assert.equal(Q(w, "svg.vis [data-r]"), null);                       // calling riders: pulsing rings, no rider yet
  await click(w, "adv", 1000); assert.match(text(w), /ไรเดอร์ของร้านรับงานแล้ว/); assert.ok(Q(w, "svg.vis [data-r]"));
  await click(w, "adv", 1000); assert.match(text(w), /ไรเดอร์กำลังไปรับผ้าที่บ้านคุณ/); await tick(60);
  const f = w.fracOnRoute(w.S.orders[0], w.S.pos[1000]), [x, y] = w.posAt(f), [rx, ry] = xy(w, "svg.vis [data-r]");                                  // the demo rider has just left the shop
  assert.ok(Math.abs(rx - x) < 1.5 && Math.abs(ry - y) < 1.5, `rider at ${rx},${ry} expected ${x.toFixed(1)},${y.toFixed(1)}`);
  assert.match(text(w), /ห่างบ้านคุณ ~\d\.\d กม\./); assert.ok(wellFormed(w, Q(w, "svg.vis").outerHTML));
  await click(w, "adv", 1000); assert.match(text(w), /ไรเดอร์รับผ้าแล้ว กำลังนำไปที่ร้าน/); assert.match(text(w), /ห่างร้าน ~/);
});
test("mock: while the machine runs the card shows the stages and the time left, counted from when staff pressed start", async () => {
  const w = await mockApp(); await pick(w, "washdry", 17, 2); await click(w, "machine", 3); await addAddr(w); await click(w, "book"); await tick(80);
  for (let i = 0; i < 5; i++) await click(w, "adv", 1000);                                       // booked → … → washing
  assert.match(text(w), /เครื่องกำลังทำงานให้ผ้าของคุณ/); assert.equal(Q(w, "svg.vis"), null);   // no map while the machine runs
  const set = async (minAgo) => { w.S.hist[1000] = [{ status: "washing", created_at: new Date(Date.now() - minAgo * 60000).toISOString() }]; w.render(); await tick(20); };
  await set(5); assert.match(text(w), /ซัก 41 น\./); assert.match(text(w), /อบแห้ง 49 น\./); assert.match(text(w), /พับ\/ตรวจคุณภาพ 10 น\./); assert.match(text(w), /ตอนนี้: ซัก · เหลือประมาณ 95 นาที/);
  await set(50); assert.match(text(w), /ตอนนี้: อบแห้ง · เหลือประมาณ 50 นาที/); assert.equal(w.document.querySelectorAll(".chip2.done").length, 1); assert.equal(w.document.querySelectorAll(".chip2.cur").length, 1);
  await set(95); assert.match(text(w), /ตอนนี้: พับ\/ตรวจคุณภาพ · เหลือประมาณ 5 นาที/); await set(120); assert.match(text(w), /ครบเวลาแล้ว รอพนักงานพับและตรวจคุณภาพ/); assert.equal(w.document.querySelectorAll(".chip2.done").length, 3);
});
test("real: the rider is drawn at the projected spot (midpoint → halfway), distances come from real coordinates, clamped when off the route", async () => {
  const mid = { lat: 13.7473, lng: 100.5018, accuracy_m: 5, updated_at: "x", age_sec: 10 };
  const a = realApp({ addresses: HOME, orders: [ORDER({ id: 40, status: "out_for_delivery" })], pos: { 40: [mid] } }); await tick(120); await click(a.w, "tab", "orders"); await tick(60);
  const [x, y] = a.w.posAt(0.5), [rx, ry] = xy(a.w, "svg.vis [data-r]"); assert.ok(Math.abs(rx - x) < 1.5 && Math.abs(ry - y) < 1.5); assert.match(text(a.w), /ห่างบ้านคุณ ~1\.0 กม\./);
  const b = realApp({ addresses: HOME, orders: [ORDER({ id: 41, status: "picked_up" })], pos: { 41: [mid] } }); await tick(120); await click(b.w, "tab", "orders"); await tick(60);
  assert.match(text(b.w), /ห่างร้าน ~1\.0 กม\./); const [bx] = xy(b.w, "svg.vis [data-r]"); assert.ok(Math.abs(bx - b.w.posAt(0.5)[0]) < 1.5);
  const behind = realApp({ addresses: HOME, orders: [ORDER({ id: 42, status: "picking_up" })], pos: { 42: [{ ...mid, lat: 13.80 }] } }); await tick(120); await click(behind.w, "tab", "orders"); await tick(60);
  assert.ok(Math.abs(xy(behind.w, "svg.vis [data-r]")[1] - behind.w.posAt(0)[1]) < 1.5);                // far behind the shop: shown at the shop
  const past = realApp({ addresses: HOME, orders: [ORDER({ id: 43, status: "picking_up" })], pos: { 43: [{ ...mid, lat: 13.70 }] } }); await tick(120); await click(past.w, "tab", "orders"); await tick(60);
  assert.ok(Math.abs(xy(past.w, "svg.vis [data-r]")[1] - past.w.posAt(1)[1]) < 1.5);                   // beyond the home: shown at the home
  const none = realApp({ addresses: HOME, orders: [ORDER({ id: 44, status: "picking_up" })] }); await tick(120); await click(none.w, "tab", "orders"); await tick(60);
  assert.match(text(none.w), /ยังไม่ได้รับตำแหน่งจากไรเดอร์/); assert.ok(Q(none.w, "svg.vis [data-r]"));    // unknown position: rider waits at the start
});
test("real: the machine-time panel uses the server timestamp of the 'washing' step and the shop's fold minutes", async () => {
  const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
  const a = realApp({ orders: [ORDER({ id: 50, status: "washing", service: "dry", duration_min: 30 })], hist: [{ status: "booked", created_at: ago(200) }, { status: "washing", created_at: ago(20) }], shop: { fold_min: 15 } }); await tick(130); await click(a.w, "tab", "orders"); await tick(60);
  assert.match(text(a.w), /อบแห้ง 30 น\./); assert.match(text(a.w), /พับ\/ตรวจคุณภาพ 15 น\./); assert.match(text(a.w), /ตอนนี้: อบแห้ง · เหลือประมาณ 25 นาที/);
  assert.ok(a.calls.from.some((c) => c.table === "order_status_history" && c.eq?.some((e) => e[0] === "order_id" && e[1] === 50)));
  const b = realApp({ orders: [ORDER({ id: 51, status: "washing" })], hist: [] }); await tick(130); await click(b.w, "tab", "orders"); await tick(60); assert.match(text(b.w), /กำลังโหลดเวลา|เครื่องกำลังทำงาน/);
});

test.after(() => {   // what the app asked the database for, checked against the real schema by tests/contract.py
  const rpc = new Map(), from = new Map(), ins = new Map();
  REAL.forEach((c) => { c.rpc.forEach((r) => rpc.set(r[0], Object.keys(r[1] ?? {}))); c.from.forEach((f) => from.set(f.table + "|" + (f.select ?? ""), [f.table, f.select ?? null])); c.inserts.forEach((i) => ins.set(i[0], Object.keys(i[1]))); });
  fs.writeFileSync("/tmp/contract.json", JSON.stringify({ rpc: [...rpc.entries()], from: [...from.values()], inserts: [...ins.entries()] }));
});

// ---- OpenStreetMap (Leaflet) ----
const LEAFLET = (() => { for (const d of [process.env.NODE_DIR, "/tmp/jt", "."]) { try { return fs.readFileSync(`${d}/node_modules/leaflet/dist/leaflet.js`, "utf8"); } catch {} } return null; })();
async function osmApp() {
  const html = HTML.replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/leaflet[^>]*><\/script>/, () => `<script>${LEAFLET}</script>`);
  assert.notEqual(html, HTML, "leaflet tag not found");
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://shop.test/?mock=1" }); DOMS.push(dom); await tick(80); return dom.window;
}
test("page loads Leaflet from a pinned CDN URL with integrity and OSM tiles/attribution", () => {
  assert.match(HTML, /leaflet@1\.9\.4\/dist\/leaflet\.js" integrity="sha256-/); assert.match(HTML, /leaflet@1\.9\.4\/dist\/leaflet\.css" integrity="sha256-/);
  assert.match(HTML, /tile\.openstreetmap\.org\/\{z\}\/\{x\}\/\{y\}\.png/); assert.match(HTML, /openstreetmap\.org\/copyright/); assert.doesNotMatch(HTML, /google\.com\/maps/);
});
test("osm: without Leaflet (blocked CDN) the schematic map is the fallback", async () => {
  const w = await mockApp(); await pick(w, "dry", 17, 1); await click(w, "machine", 3); await addAddr(w); await click(w, "book"); await tick(80);
  assert.equal(Q(w, ".osm"), null); assert.ok(Q(w, "svg.vis"));
});
test("osm: with Leaflet an OpenStreetMap map replaces the drawing; markers sit at the real shop, home and rider coordinates", { skip: !LEAFLET }, async () => {
  const w = await osmApp(); await pick(w, "dry", 17, 1); await click(w, "machine", 3); await click(w, "addrform"); await type(w, "ftext", "บ้านทดสอบ"); w.PICK.map.fire("click", { latlng: w.L.latLng(13.7383, 100.5018) }); await click(w, "saveaddr"); await click(w, "book"); await tick(80);
  const box = Q(w, ".osm"); assert.ok(box); assert.equal(Q(w, "svg.vis"), null); assert.ok(box.querySelector(".leaflet-tile-pane")); assert.match(box.textContent, /OpenStreetMap/);
  const e = w.MAPS["1000"]; assert.ok(e); assert.equal(box, e.el);
  const ll = (m) => [m.getLatLng().lat, m.getLatLng().lng];
  assert.deepEqual(ll(e.shop), [13.7563, 100.5018]); assert.deepEqual(ll(e.home), [13.7383, 100.5018]); assert.deepEqual(ll(e.rider), [13.7563, 100.5018]);   // calling riders: waiting at the shop
  await click(w, "adv", 1000); await click(w, "adv", 1000); await tick(60);                      // picking_up: the demo rider has just left the shop
  assert.ok(Math.abs(e.to[0] - 13.7563) < 0.0005 && Math.abs(e.to[1] - 100.5018) < 0.0005, "just left the shop"); assert.equal(w.MAPS["1000"], e); assert.equal(Q(w, ".osm"), e.el);   // same map object kept across re-renders
  assert.equal(e.done.getLatLngs().length, 2); assert.match(text(w), /ดูบน OpenStreetMap/);
  await click(w, "adv", 1000); await click(w, "adv", 1000); await click(w, "adv", 1000); await tick(60);   // → washing: no map, instance released
  assert.equal(Q(w, ".osm"), null); assert.equal(w.MAPS["1000"], undefined);
});
test("osm: the address is set by dropping a pin on the map (no latitude/longitude typing); the pin can be moved; saved coordinates are the pin's", { skip: !LEAFLET }, async () => {
  const w = await osmApp(); await pick(w, "dry", 17, 1); await click(w, "machine", 3); await click(w, "addrform");
  assert.ok(Q(w, "#pickmap")); assert.equal(Q(w, '[data-in="flat"]'), null); assert.equal(Q(w, '[data-in="flng"]'), null); assert.match(text(w), /แตะบนแผนที่เพื่อปักหมุด/);
  await type(w, "ftext", "บ้านปักหมุด"); await click(w, "saveaddr"); assert.match(text(w), /ปักหมุดบนแผนที่/);   // no pin yet → refused
  const pin = (lat, lng) => { w.PICK.map.fire("click", { latlng: w.L.latLng(lat, lng) }); };
  const box = Q(w, "#pickmap"); pin(13.7383, 100.5018); assert.equal(w.S.form.lat, "13.738300"); assert.equal(w.S.form.lng, "100.501800"); assert.match(text(w), /ปักหมุดแล้ว/);
  pin(13.74, 100.51); assert.equal(w.S.form.lat, "13.740000");                                   // tapping elsewhere moves the single pin
  w.PICK.marker.setLatLng(w.L.latLng(13.745, 100.52)); w.PICK.marker.fire("dragend"); assert.equal(w.S.form.lat, "13.745000"); assert.equal(w.S.form.lng, "100.520000");
  w.render(); await tick(20); assert.equal(Q(w, "#pickmap"), box); assert.equal(w.document.querySelectorAll("#pickmap").length, 1);   // same map survives a re-render
  assert.equal(Q(w, '[data-in="ftext"]').value, "บ้านปักหมุด");
  await click(w, "saveaddr"); await tick(40);
  assert.deepEqual([w.S.addresses[0].lat, w.S.addresses[0].lng], [13.745, 100.52]); assert.equal(Q(w, "#pickmap"), null); assert.equal(w.PICK, null);   // form closed → picker released
});

test("osm motion: the demo rider travels the route, glides between fixes, faces its direction, and the route flows only while moving", { skip: !LEAFLET }, async () => {
  const w = await osmApp(); await pick(w, "dry", 17, 1); await click(w, "machine", 3); await click(w, "addrform"); await type(w, "ftext", "บ้าน"); w.PICK.map.fire("click", { latlng: w.L.latLng(13.7383, 100.5018) }); await click(w, "saveaddr"); await click(w, "book"); await tick(60);
  await click(w, "adv", 1000); await click(w, "adv", 1000); await tick(60);                     // picking_up
  const e = w.MAPS["1000"], t0 = w.performance.now();
  assert.ok(Q(w, ".mk .pin.go"), "rider icon bobs while moving"); assert.ok(e.line.getElement().classList.contains("flow")); assert.ok(!e.line.getElement().classList.contains("rev"));
  const start = e.to[0];
  // move the demo clock: pretend the order entered "picking_up" 20 s ago (halfway), then take a fresh fix
  const real = w.Date.now; w.Date.now = () => real() + 20000; await w.reloadPositions(); await tick(30);
  assert.ok(e.to[0] < start - 0.003 && e.to[0] > 13.7383, `rider moved toward home: ${start} → ${e.to[0]}`);   // latitude falls from the shop (13.7563) toward home (13.7383)
  const mid = e.rider.getLatLng().lat; await tick(1200); const later = e.rider.getLatLng().lat; assert.ok(later <= mid);   // glides, never jumps back
  assert.equal(e.done.getLatLngs().length, 2);
  await click(w, "adv", 1000); await tick(60);                                                    // picked_up: carrying laundry back to the shop
  assert.ok(e.line.getElement().classList.contains("rev"), "route flows back toward the shop"); assert.ok(Q(w, ".mk .pin.go"));
  await click(w, "adv", 1000); await click(w, "adv", 1000); await tick(60);   // loading, washing → no map
  assert.equal(Q(w, ".mk"), null); w.Date.now = real;
});

// ---- road-following route (OSRM) ----
const ROAD = { routes: [{ geometry: { coordinates: [[100.5018, 13.7563], [100.5018, 13.7500], [100.5120, 13.7500], [100.5120, 13.7383], [100.5018, 13.7383]] } }] };   // [lng,lat]: south, east, south, west — a detour, not the straight line
async function roadApp(fetchImpl) {
  const w = await osmApp(); if (fetchImpl) w.fetch = fetchImpl;
  await pick(w, "dry", 17, 1); await click(w, "machine", 3); await click(w, "addrform"); await type(w, "ftext", "บ้าน"); w.PICK.map.fire("click", { latlng: w.L.latLng(13.7383, 100.5018) }); await click(w, "saveaddr"); await click(w, "book"); await tick(80);
  return w;
}
test("road route: the route line follows the streets returned by OSRM and the rider stays on it", { skip: !LEAFLET }, async () => {
  const urls = []; const w = await roadApp(async (u) => { urls.push(String(u)); return { ok: true, json: async () => ROAD }; });
  await tick(60); const e = w.MAPS["1000"];
  assert.equal(urls.length, 1); assert.match(urls[0], /router\.project-osrm\.org\/route\/v1\/driving\/100\.5018,13\.7563;100\.5018,13\.7383\?overview=full&geometries=geojson/);
  assert.equal(e.line.getLatLngs().length, 5); assert.ok(e.route.real);
  await click(w, "adv", 1000); await click(w, "adv", 1000); await tick(60);
  const real = w.Date.now; w.Date.now = () => real() + 20000; await w.reloadPositions(); await tick(1700);     // halfway along the road
  const p = e.rider.getLatLng(), off = w.snapTo(e.route, [p.lat, p.lng]).off; assert.ok(off < 3, `rider is on the road (off by ${off} m)`);
  assert.ok(Math.abs(p.lng - 100.5018) > 0.002 || Math.abs(p.lat - 13.7563) > 0.002, "left the shop");
  assert.equal(e.done.getLatLngs().length, w.pointAt(e.route, e.d).i + 2, "trail is the road travelled so far, bends included"); await tick(15500); assert.ok(e.done.getLatLngs().length >= 4, "by the end of the glide the trail has turned the corners"); w.Date.now = real;
  assert.equal(urls.length, 1, "route fetched once per order, not on every update");
});
test("road route: when routing fails the straight line is the fallback and nothing breaks", { skip: !LEAFLET }, async () => {
  const w = await roadApp(async () => { throw new Error("offline"); }); await tick(60); const e = w.MAPS["1000"];
  assert.equal(e.line.getLatLngs().length, 2); assert.ok(!e.route.real); await click(w, "adv", 1000); await click(w, "adv", 1000); await tick(60); assert.ok(Q(w, ".mk .pin.go"));
  const w2 = await roadApp(async () => ({ ok: false, status: 503, json: async () => ({}) })); await tick(40); assert.equal(w2.MAPS["1000"].line.getLatLngs().length, 2);
});
test("road route: a GPS fix beside the road is snapped onto it; carrying laundry back runs the same road in reverse", { skip: !LEAFLET }, async () => {
  const w = await roadApp(async () => ({ ok: true, json: async () => ROAD })); await tick(60); const e = w.MAPS["1000"];
  const r = e.route, mid = w.pointAt(r, r.tot / 2).ll, near = [mid[0] + 0.00004, mid[1] + 0.00004];   // ~5 m off the road
  const s = w.snapTo(r, near); assert.ok(s.off < 8); const back = w.pointAt(r, s.d).ll; assert.ok(Math.abs(back[0] - mid[0]) < 0.0001 && Math.abs(back[1] - mid[1]) < 0.0001);
  await click(w, "adv", 1000); await click(w, "adv", 1000); await click(w, "adv", 1000); await tick(60);     // picked_up
  assert.ok(e.line.getElement().classList.contains("rev")); assert.equal(e.mode, "back");
  const q = e.rider.getLatLng(); assert.ok(w.snapTo(r, [q.lat, q.lng]).off < 3);
});
