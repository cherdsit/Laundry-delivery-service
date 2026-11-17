// Edge Function: stripe-webhook
// Deploy with --no-verify-jwt (Stripe does not send a Supabase token). Instead the request
// is authenticated by checking Stripe's signature with the webhook signing secret.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET")!;
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verify(raw: string, header: string | null, toleranceSec = 300) {
  if (!header) return false;
  const items = header.split(",").map((p) => p.trim().split("="));
  const t = items.find(([k]) => k === "t")?.[1];
  const sigs = items.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || sigs.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${raw}`)));
  return sigs.some((s) => safeEqual(s, expected));
}

Deno.serve(async (req) => {
  const raw = await req.text();   // must be the untouched body for the signature to match
  if (!(await verify(raw, req.headers.get("Stripe-Signature")))) {
    return new Response("invalid signature", { status: 400 });
  }
  const event = JSON.parse(raw);
  const pi = event.data?.object;

  try {
    if (event.type === "payment_intent.succeeded") {
      const orderId = Number(pi.metadata?.order_id);
      if (!orderId) { console.error("succeeded event without order_id", pi.id); return new Response("ok"); }
      const { data, error } = await admin.rpc("mark_order_paid", {
        p_order_id: orderId, p_provider_ref: pi.id, p_amount: pi.amount_received ?? pi.amount,
      });
      if (error) throw error;                       // unexpected: return 500 so Stripe retries
      if (String(data).startsWith("needs_review")) console.error("PAYMENT NEEDS REVIEW", pi.id, data);
    } else if (event.type === "payment_intent.payment_failed") {
      await admin.from("payments").update({ status: "failed" }).eq("provider_ref", pi.id).eq("status", "pending");
    }
    return new Response("ok");
  } catch (e) {
    console.error("webhook handler failed", e);
    return new Response("error", { status: 500 });
  }
});
