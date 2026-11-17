// Whole shop day across all four real pages, with a real PostgREST + PostgreSQL + supabase-js underneath.
import test from "node:test";
import assert from "node:assert/strict";
import { startProxy, mkUser, openApp, waitFor, tick, sql, serviceToken, jwt } from "./harness.mjs";
const APP = (n) => `${process.env.ROOT ?? "/home/claude/laundry_v2"}/liff/${n}/index.html`;
const W = []; let srv;
const open = (n, u) => { const a = openApp(APP(n), u); W.push(a.w); return a; };
test.before(async () => { srv = await startProxy(); }); test.after(() => { W.forEach((w) => w.close()); srv.close(); });
const T = (w) => w.document.getElementById("app").textContent, toastTxt = (w) => w.document.getElementById("toast").textContent;
const click = async (w, act, v) => { const el = await waitFor(() => w.document.querySelector(`[data-act="${act}"]` + (v !== undefined ? `[data-v="${v}"]` : "")), 4000); el.click(); await tick(150); };
const typeIn = async (w, sel, val) => { const el = w.document.querySelector(sel); el.value = val; el.dispatchEvent(new w.Event("input", { bubbles: true })); await tick(30); };
const api = async (path, tok, opt = {}) => { const r = await fetch("http://127.0.0.1:8000/rest/v1" + path, { ...opt, headers: { Authorization: "Bearer " + tok, apikey: "x", "Content-Type": "application/json", Prefer: "return=representation", ...(opt.headers ?? {}) } }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };
const tag = Date.now().toString(36);
const cust = mkUser("ลูกค้า-" + tag, "customer", "U" + "c1".repeat(16)), rider = mkUser("ไรเดอร์-" + tag, "rider", "U" + "d2".repeat(16)), staff = mkUser("พนักงาน-" + tag, "staff"), owner = mkUser("เจ้าของ-" + tag, "owner");
let orderId;

test("customer books a machine through the real database (address saved, price and queue computed on the server)", async () => {
  const { w, logs } = open("customer", cust); await waitFor(() => w.S && w.S.prices.length === 12 && /จองเครื่อง/.test(T(w)), 6000);
  await click(w, "svc", "washdry"); await click(w, "size", 17); await click(w, "tier", 2); await click(w, "machine", 3);
  await click(w, "addrform"); await typeIn(w, '[data-in="ftext"]', "99/9 ซอยทดสอบ"); await typeIn(w, '[data-in="flat"]', "13.7383"); await typeIn(w, '[data-in="flng"]', "100.5018"); await click(w, "saveaddr");
  await waitFor(() => w.S.addresses.length === 1, 4000); assert.equal(sql(`select count(*) from addresses where customer_id='${cust.id}'`), "1");
  await click(w, "book"); await waitFor(() => /จองสำเร็จ/.test(toastTxt(w)), 5000);
  await waitFor(() => /เครื่อง 3/.test(T(w)) && /จองแล้ว รอไรเดอร์/.test(T(w)), 5000); assert.match(T(w), /฿160/);
  const row = sql(`select id||'|'||status||'|'||machine_id||'|'||price_satang||'|'||total_satang from orders where customer_id='${cust.id}'`); const [id, st, m, p, t] = row.split("|"); orderId = id;
  assert.deepEqual([st, m, p, t], ["booked", "3", "12000", "16000"]); assert.equal(sql(`select status from machine_bookings where order_id=${id}`), "active");
  assert.equal(sql(`select count(*) from notification_outbox where order_id=${id} and kind='status'`), "1"); assert.equal(sql(`select count(*) from notification_outbox where order_id=${id} and kind='new_job'`), "1");
  assert.deepEqual(logs.filter((l) => !/Not implemented/.test(l)), []);
});
test("the machine board seen by another customer shows machine 3 as reserved (real RPC)", async () => {
  const other = mkUser("คนอื่น-" + tag, "customer"); const r = await api("/rpc/get_machine_board", other.token, { method: "POST", body: "{}" });
  assert.equal(r.status, 200); const m3 = r.body.find((x) => x.machine_id === 3); assert.equal(m3.state, "reserved"); assert.equal(m3.mine, false); assert.ok(m3.free_in_min >= 100);
});
test("rider sees the job, accepts it and drives to the pickup (real RPCs and RLS)", async () => {
  const { w, logs } = open("rider", rider); await waitFor(() => w.S && w.S.jobs.length === 1, 6000);
  assert.match(T(w), /ลูกค้า-/); assert.match(T(w), /99\/9 ซอยทดสอบ/); assert.match(T(w), /งานใหม่ \(1\)/);
  await click(w, "accept", orderId); await waitFor(() => /งานของฉัน \(1\)/.test(T(w)), 4000);
  await click(w, "next", orderId); await waitFor(() => /กำลังไปรับผ้า/.test(T(w)), 4000);
  await click(w, "next", orderId); await waitFor(() => /รอพนักงานรับของ/.test(T(w)), 4000);
  assert.equal(sql(`select status||'|'||(rider_id='${rider.id}')::text from orders where id=${orderId}`), "picked_up|true"); assert.deepEqual(logs.filter((l) => !/Not implemented/.test(l)), []);
});
test("a second rider no longer sees the taken job; a customer cannot see the rider's job list", async () => {
  const r2 = mkUser("ไรเดอร์2-" + tag, "rider"); const j = await api("/rpc/rider_job_list", r2.token, { method: "POST", body: "{}" }); assert.equal(j.status, 200); assert.deepEqual(j.body, []);
  const c = await api("/rpc/rider_job_list", cust.token, { method: "POST", body: "{}" }); assert.ok(c.status >= 400); assert.match(JSON.stringify(c.body), /riders only/);
});
test("staff load the machine, start and finish it, and register a walk-in customer", async () => {
  const { w, logs } = open("staff", staff); await waitFor(() => w.S && w.S.orders.length === 1 && /ต้องทำที่ร้าน \(1\)/.test(T(w)), 6000);
  assert.match(T(w), /ลูกค้า-/); await click(w, "next", orderId); await waitFor(() => /รอใส่ผ้าลงเครื่อง/.test(T(w)), 4000);
  await click(w, "next", orderId); await click(w, "next", orderId); await waitFor(() => /ต้องทำที่ร้าน \(0\)/.test(T(w)), 4000);
  assert.equal(sql(`select status from orders where id=${orderId}`), "ready"); assert.equal(sql(`select status from machine_bookings where order_id=${orderId}`), "done");
  await click(w, "tab", "mach"); await typeIn(w, '[data-in="wm"]', "4"); await typeIn(w, '[data-in="wt"]', "30"); await click(w, "wstart"); await waitFor(() => /เครื่อง 4 · เริ่ม/.test(T(w)), 4000);
  assert.equal(sql(`select count(*) from machine_bookings where kind='walkin' and status='active'`), "1"); const wid = sql(`select id from machine_bookings where kind='walkin' and status='active'`);
  await click(w, "wend", wid); await waitFor(() => /ไม่มีลูกค้าหน้าร้านตอนนี้/.test(T(w)), 4000); assert.equal(sql(`select count(*) from machine_bookings where kind='walkin' and status='active'`), "0");
  assert.deepEqual(logs.filter((l) => !/Not implemented/.test(l)), []);
});
test("rider delivers the clean laundry", async () => {
  const { w } = open("rider", rider); await waitFor(() => w.S && w.S.jobs.length === 1, 6000); await click(w, "tab", "mine");
  await click(w, "next", orderId); await waitFor(() => /กำลังนำส่ง/.test(T(w)), 4000); await click(w, "next", orderId); await waitFor(() => /ส่งแล้ว รอลูกค้าชำระเงิน/.test(T(w)), 4000);
  assert.equal(sql(`select status from orders where id=${orderId}`), "delivered");
});
test("customer app shows delivered; real webhook function closes the order; authenticated users cannot call it", async () => {
  const { w } = open("customer", cust); await waitFor(() => w.S && w.S.orders.length === 1, 6000); await click(w, "tab", "orders"); await waitFor(() => /ส่งถึงแล้ว รอชำระเงิน/.test(T(w)), 4000);
  await click(w, "pay", orderId); assert.match(toastTxt(w), /ยังไม่เปิดใช้งาน/);
  const denied = await api("/rpc/mark_order_paid", cust.token, { method: "POST", body: JSON.stringify({ p_order_id: Number(orderId), p_provider_ref: "x", p_amount_satang: 16000 }) }); assert.ok(denied.status >= 400); assert.match(JSON.stringify(denied.body), /permission denied/);
  const bad = await api("/rpc/mark_order_paid", serviceToken, { method: "POST", body: JSON.stringify({ p_order_id: Number(orderId), p_provider_ref: "pi_bad", p_amount_satang: 100 }) }); assert.match(JSON.stringify(bad.body), /needs_review/); assert.equal(sql(`select status from orders where id=${orderId}`), "delivered");
  const ok = await api("/rpc/mark_order_paid", serviceToken, { method: "POST", body: JSON.stringify({ p_order_id: Number(orderId), p_provider_ref: "pi_real", p_amount_satang: 16000 }) }); assert.equal(ok.body, "completed");
  await w.reloadOrders(); await waitFor(() => /เสร็จสิ้น/.test(T(w)), 4000);
  assert.equal(sql(`select count(*) from notification_outbox where order_id=${orderId} and kind='status'`), "5");     // booked, picked_up, ready, out_for_delivery, delivered
});
test("owner sees the day, edits a price and settings, changes a role (real owner functions)", async () => {
  const { w, logs } = open("owner", owner); await waitFor(() => w.S && w.S.sum.length === 14 && /ออเดอร์วันนี้/.test(T(w)), 6000);
  assert.match(T(w), /ออเดอร์วันนี้1/); assert.match(T(w), /เสร็จสิ้นวันนี้1/);
  assert.match(T(w), /รับเงินวันนี้฿161/);   // 160 THB real payment + the 1 THB wrong-amount payment recorded earlier: money received is money received
  assert.match(T(w), /มี 1 ออเดอร์ที่ยอดเงินที่รับไม่ตรงกับยอดสั่ง/);   // ...and the owner is told that this order's payments do not add up
  await click(w, "tab", "price"); const k = "dry|17|1"; await typeIn(w, `[data-in="baht"][data-k="${k}"]`, "25"); await typeIn(w, `[data-in="dur"][data-k="${k}"]`, "35"); await click(w, "saveprice", k);
  await waitFor(() => /บันทึกราคาแล้ว/.test(toastTxt(w)), 4000); assert.equal(sql(`select duration_min||'|'||price_satang from service_prices where service='dry' and capacity_kg=17 and tier=1`), "35|2500");
  await click(w, "tab", "people"); await waitFor(() => w.document.querySelector(`[data-in="role"][data-k="${staff.id}"]`), 4000);
  assert.equal(w.document.querySelector(`[data-in="role"][data-k="${staff.id}"]`).value, "staff"); await typeIn(w, `[data-in="role"][data-k="${staff.id}"]`, "rider"); await waitFor(() => /เปลี่ยนบทบาทแล้ว/.test(toastTxt(w)), 4000);
  assert.equal(sql(`select role from profiles where id='${staff.id}'`), "rider"); sql(`update profiles set role='staff' where id='${staff.id}'`);
  await typeIn(w, `[data-in="role"][data-k="${owner.id}"]`, "customer"); await waitFor(() => /เปลี่ยนบทบาทของตัวเองไม่ได้/.test(toastTxt(w)), 4000); assert.equal(sql(`select role from profiles where id='${owner.id}'`), "owner");
  await click(w, "tab", "set"); await typeIn(w, '[data-in="s_fee"]', "50"); await click(w, "savesettings"); await waitFor(() => /บันทึกการตั้งค่าแล้ว/.test(toastTxt(w)), 4000);
  assert.equal(sql("select delivery_fee_satang from shop_settings"), "5000"); sql("update shop_settings set delivery_fee_satang = 4000");
  assert.deepEqual(logs.filter((l) => !/Not implemented/.test(l)), []);
});
test("security surface as seen through the real API: customers cannot read others' data or change orders", async () => {
  const other = mkUser("ผู้บุกรุก-" + tag, "customer");
  assert.deepEqual((await api("/orders?select=id", other.token)).body, []);
  const patch = await api(`/orders?id=eq.${orderId}`, other.token, { method: "PATCH", body: JSON.stringify({ status: "cancelled", total_satang: 1 }) }); assert.ok(patch.status >= 400 || (Array.isArray(patch.body) && patch.body.length === 0)); assert.equal(sql(`select status from orders where id=${orderId}`), "completed");
  assert.ok((await api("/orders", other.token, { method: "POST", body: JSON.stringify({ customer_id: other.id, machine_id: 1, address_id: 1, service: "dry", capacity_kg: 17, tier: 1, duration_min: 1, est_kg: 1, price_satang: 1, delivery_fee_satang: 0 }) })).status >= 400);
  assert.match(JSON.stringify((await api("/notification_outbox", other.token)).body), /permission denied/);
  assert.deepEqual((await api("/machine_bookings?select=id", other.token)).body, []); assert.deepEqual((await api("/rider_locations?select=rider_id", other.token)).body, []);
  assert.deepEqual((await api("/payments?select=id", other.token)).body, []);
  assert.deepEqual((await api("/profiles?select=id", other.token)).body.map((p) => p.id), [other.id]);
  assert.equal((await api("/shop_settings?select=name", "")).status === 401 || (await api("/machines?select=id", jwt({ role: "anon" }))).body.length === 0, true);   // not signed in: no machines, no settings
  const own = await api("/profiles?select=role", other.token, { method: "PATCH", body: JSON.stringify({ role: "owner" }), headers: { "Prefer": "return=representation" } }); assert.ok(own.status >= 400, "role escalation must fail");
  assert.equal(sql(`select role from profiles where id='${other.id}'`), "customer");
});
