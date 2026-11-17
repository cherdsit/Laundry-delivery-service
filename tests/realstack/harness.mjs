// Runs the real app pages (jsdom) with the real supabase-js against a real PostgREST + PostgreSQL.
// Not simulated: LINE (login is faked), GoTrue auth, Storage, Realtime, Edge Functions, Stripe.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { JSDOM } from "jsdom";
export const SECRET = "super-secret-jwt-token-with-at-least-32-characters-long";
const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
export const jwt = (claims) => { const h = b64({ alg: "HS256", typ: "JWT" }), p = b64({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims }); return `${h}.${p}.${crypto.createHmac("sha256", SECRET).update(`${h}.${p}`).digest("base64url")}`; };
export const sql = (q) => execFileSync("su", ["postgres", "-c", `psql -d laundry_v2 -At -v ON_ERROR_STOP=1 -c ${JSON.stringify(q)}`], { encoding: "utf8" }).trim();
export function startProxy(port = 8000) {      // supabase-js talks to <url>/rest/v1/...; PostgREST serves at its root
  const srv = http.createServer((req, res) => {
    const path = req.url.replace(/^\/rest\/v1/, "") || "/";
    const up = http.request({ host: "127.0.0.1", port: 3000, path, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on("error", () => { res.writeHead(502); res.end("upstream"); }); req.pipe(up);
  }); return new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv)));
}
export function mkUser(name, role = "customer", line = null) {
  const meta = JSON.stringify({ display_name: name, ...(line ? { line_user_id: line } : {}) }).replace(/'/g, "''");
  const id = sql(`insert into auth.users (email, raw_user_meta_data) values ('${name}@t.dev', '${meta}'::jsonb) returning id`).split("\n")[0];
  if (role !== "customer") sql(`update profiles set role='${role}' where id='${id}'`);
  return { id, name, role, token: jwt({ sub: id, role: "authenticated" }) };
}
export const serviceToken = jwt({ role: "service_role" });
const UMD = fs.readFileSync((process.env.NODE_DIR ?? "/tmp/jt") + "/node_modules/@supabase/supabase-js/dist/umd/supabase.js", "utf8");
export function openApp(htmlPath, user, { phone } = {}) {
  const html = fs.readFileSync(htmlPath, "utf8").replace(/"https:\/\/YOUR-PROJECT\.supabase\.co"/, '"http://127.0.0.1:8000"').replace(/"YOUR-ANON-KEY"/, '"anon-placeholder"').replace(/"YOUR-LIFF-ID"/, '"1-x"')
    .replace(/https:\/\/YOUR-PROJECT\.supabase\.co\/functions\/v1\/line-login/, "http://127.0.0.1:8000/functions/v1/line-login");
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true, url: "https://shop.test/" });
  const w = dom.window; const logs = [];
  w.fetch = (u, i) => String(u).includes("/functions/v1/line-login") ? Promise.resolve(new Response(JSON.stringify({ token_hash: "T", type: "magiclink" }), { status: 200 })) : fetch(u, i);
  w.Response = Response; w.eval(UMD);
  const real = w.supabase.createClient;
  w.supabase.createClient = (url, key) => {            // real client; only the parts that need GoTrue/Realtime are stood in for
    const c = real(url, key, { global: { headers: { Authorization: "Bearer " + user.token } }, auth: { persistSession: false, autoRefreshToken: false } });
    c.auth.verifyOtp = async () => ({ data: { session: { access_token: user.token } }, error: null });
    c.auth.getUser = async () => ({ data: { user: { id: user.id } } }); c.auth.getSession = async () => ({ data: { session: { access_token: user.token } } });
    c.channel = () => ({ on() { return this; }, subscribe() { return this; } }); c.removeChannel = () => {}; return c;
  };
  w.liff = { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "ID", login() {}, logout() {} };
  w.console.error = (...a) => logs.push(a.join(" "));
  w.addEventListener("error", (e) => logs.push(String(e.message)));
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  scripts.forEach((code) => w.eval(code));              // the page's own script, unchanged
  return { w, dom, logs };
}
export const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
export const waitFor = async (fn, ms = 4000, step = 50) => { const t0 = Date.now(); for (;;) { try { const v = fn(); if (v) return v; } catch {} if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition: " + String(fn).slice(0, 120)); await tick(step); } };
