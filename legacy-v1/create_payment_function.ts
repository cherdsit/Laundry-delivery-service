// Edge Function: create-payment
// Customer taps "pay" -> we create (or reuse) a Stripe PromptPay PaymentIntent for the
// order's final price and return the QR code. The amount is read from the database,
// never from the request.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_KEY = Deno.env.get("STRIPE_SECRET_KEY")!;
// Customers who sign in by phone have no email. Stripe may require one for PromptPay,
// so a shared receipts address is used as a fallback. Check Stripe's current PromptPay docs.
const FALLBACK_EMAIL = Deno.env.get("PAYMENT_FALLBACK_EMAIL") ?? "receipts@example.com";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function stripe(path: string, init: RequestInit = {}) {
  const res = await fetch(`https://api.stripe.com${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${STRIPE_KEY}`, ...(init.headers ?? {}) },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? `Stripe error ${res.status}`);
  return data;
}

function qrFrom(pi: any, amount: number) {
  const qr = pi?.next_action?.promptpay_display_qr_code;
  if (!qr) return null;
  return { amount, payment_intent_id: pi.id, qr_image_url: qr.image_url_png, hosted_url: qr.hosted_instructions_url };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const auth = req.headers.get("Authorization") ?? "";
    const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } } });
    const { data: userData } = await userClient.auth.getUser();
    const user = userData?.user;
    if (!user) return json({ error: "unauthorized" }, 401);

    const { order_id } = await req.json();
    // Read through the user's own session so row level security applies.
    const { data: order } = await userClient
      .from("orders").select("id,status,final_price,customer_id").eq("id", order_id).maybeSingle();
    if (!order || order.customer_id !== user.id) return json({ error: "order not found" }, 404);
    if (order.status !== "delivered") return json({ error: "order is not ready for payment" }, 409);
    if (!order.final_price || order.final_price <= 0) return json({ error: "no final price" }, 409);

    const admin = createClient(SUPABASE_URL, SERVICE_KEY);
    const { data: prior } = await admin
      .from("payments").select("provider_ref,status").eq("order_id", order.id)
      .order("created_at", { ascending: false });
    if (prior?.some((p) => p.status === "paid")) return json({ error: "already paid" }, 409);

    // Reuse a still-valid QR instead of creating a second PaymentIntent.
    const pending = prior?.find((p) => p.status === "pending" && p.provider_ref);
    if (pending) {
      const pi = await stripe(`/v1/payment_intents/${pending.provider_ref}`);
      const reuse = pi.status === "requires_action" && pi.amount === order.final_price ? qrFrom(pi, pi.amount) : null;
      if (reuse) return json(reuse);
      await admin.from("payments").update({ status: "failed" }).eq("provider_ref", pending.provider_ref);
    }

    // Same attempt number => same idempotency key, so a double tap cannot create two charges.
    const attempt = prior?.length ?? 0;
    const form = new URLSearchParams({
      amount: String(order.final_price),            // satang, same unit Stripe uses for THB
      currency: "thb",
      "payment_method_types[]": "promptpay",
      confirm: "true",
      "payment_method_data[type]": "promptpay",
      "payment_method_data[billing_details][email]": user.email ?? FALLBACK_EMAIL,
      "metadata[order_id]": String(order.id),
    });
    const pi = await stripe("/v1/payment_intents", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": `order-${order.id}-attempt-${attempt}` },
      body: form,
    });

    await admin.from("payments").upsert(
      { order_id: order.id, method: "promptpay", amount: order.final_price, provider_ref: pi.id, status: "pending" },
      { onConflict: "provider_ref", ignoreDuplicates: true },
    );

    const out = qrFrom(pi, order.final_price);
    if (!out) return json({ error: "Stripe did not return a QR code", status: pi.status }, 502);
    return json(out);
  } catch (e) {
    console.error("create-payment failed", e);
    return json({ error: "payment could not be started" }, 500);
  }
});
