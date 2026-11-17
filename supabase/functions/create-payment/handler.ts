// create-payment: the customer taps "pay" on a delivered order. We charge the amount stored in the database
// (never an amount sent by the app), create or reuse a Stripe PromptPay PaymentIntent, and return its QR code.
export interface Deps {
  env: { STRIPE_SECRET_KEY: string; PAYMENT_EMAIL: string; ALLOWED_ORIGIN?: string };
  fetch: typeof fetch;
  userClientFor: (authHeader: string) => any;   // Supabase client acting as the signed-in customer (row level security applies)
  admin: any;                                   // Supabase client with the service role key
}

export function makeHandler(d: Deps) {
  const cors = (): Record<string, string> => ({
    "Access-Control-Allow-Origin": d.env.ALLOWED_ORIGIN ?? "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" });
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", ...cors() } });
  async function stripe(path: string, init: RequestInit = {}) {
    const r = await d.fetch(`https://api.stripe.com${path}`, { ...init, headers: { Authorization: `Bearer ${d.env.STRIPE_SECRET_KEY}`, ...(init.headers ?? {}) } });
    const data = await r.json();
    if (!r.ok) throw new Error(data?.error?.message ?? `stripe ${r.status}`);
    return data;
  }
  const qrOf = (pi: any, amount: number) => {
    const qr = pi?.next_action?.promptpay_display_qr_code;
    return qr ? { amount, payment_intent_id: pi.id, qr_image_url: qr.image_url_png, hosted_url: qr.hosted_instructions_url } : null;
  };

  return async (req: Request): Promise<Response> => {
    const origin = req.headers.get("Origin");
    if (d.env.ALLOWED_ORIGIN && origin && origin !== d.env.ALLOWED_ORIGIN) return json({ error: "origin_not_allowed" }, 403);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    try {
      const user = (await d.userClientFor(req.headers.get("Authorization") ?? "").auth.getUser())?.data?.user;
      if (!user) return json({ error: "unauthorized" }, 401);
      let orderId: unknown; try { orderId = (await req.json())?.order_id; } catch { return json({ error: "bad_request" }, 400); }
      if (!Number.isInteger(orderId) || (orderId as number) <= 0) return json({ error: "bad_request" }, 400);

      const { data: order } = await d.userClientFor(req.headers.get("Authorization") ?? "").from("orders")
        .select("id,status,total_satang,customer_id").eq("id", orderId).maybeSingle();
      if (!order || order.customer_id !== user.id) return json({ error: "order_not_found" }, 404);
      if (order.status !== "delivered") return json({ error: "not_ready_for_payment" }, 409);
      if (!(order.total_satang > 0)) return json({ error: "no_amount" }, 409);

      const { data: prior } = await d.admin.from("payments").select("provider_ref,status,amount_satang").eq("order_id", order.id).order("created_at", { ascending: false });
      const rows: any[] = prior ?? [];
      if (rows.some((p) => p.status === "paid")) return json({ error: "already_paid" }, 409);

      const pending = rows.find((p) => p.status === "pending" && p.provider_ref);
      if (pending) {                                    // reuse a still-valid QR instead of creating a second charge
        const pi = await stripe(`/v1/payment_intents/${pending.provider_ref}`);
        const again = pi.status === "requires_action" && pi.amount === order.total_satang ? qrOf(pi, pi.amount) : null;
        if (again) return json(again);
        await d.admin.from("payments").update({ status: "failed" }).eq("provider_ref", pending.provider_ref);
      }
      const form = new URLSearchParams({
        amount: String(order.total_satang), currency: "thb", "payment_method_types[]": "promptpay", confirm: "true",
        "payment_method_data[type]": "promptpay", "payment_method_data[billing_details][email]": d.env.PAYMENT_EMAIL, "metadata[order_id]": String(order.id) });
      const pi = await stripe("/v1/payment_intents", {   // same attempt number => same key, so a double tap cannot create two charges
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": `order-${order.id}-attempt-${rows.length}` }, body: form });
      await d.admin.from("payments").upsert({ order_id: order.id, provider_ref: pi.id, amount_satang: order.total_satang, status: "pending" }, { onConflict: "provider_ref", ignoreDuplicates: true });
      const out = qrOf(pi, order.total_satang);
      return out ? json(out) : json({ error: "no_qr_returned", status: pi.status }, 502);
    } catch (e) {
      console.error("create-payment failed", (e as Error)?.message);
      return json({ error: "payment_could_not_be_started" }, 500);
    }
  };
}
