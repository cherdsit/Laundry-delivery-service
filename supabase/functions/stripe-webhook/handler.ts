// stripe-webhook: Stripe tells us a payment succeeded or failed. The request is trusted only if its signature checks out.
export interface Deps { env: { WEBHOOK_SECRET: string; TOLERANCE_SEC?: number }; admin: any; now?: () => number }
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
function safeEqual(a: string, b: string) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }

export async function verifySignature(raw: string, header: string | null, secret: string, nowMs: number, tolerance = 300) {
  if (!header || !secret) return false;
  const items = header.split(",").map((p) => p.trim().split("="));
  const t = items.find(([k]) => k === "t")?.[1]; const sigs = items.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || sigs.length === 0 || !(Math.abs(nowMs / 1000 - Number(t)) <= tolerance)) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${raw}`)));
  return sigs.some((s) => safeEqual(s, expected));
}

export function makeHandler(d: Deps) {
  return async (req: Request): Promise<Response> => {
    const raw = await req.text();                       // must be the untouched body for the signature to match
    if (!(await verifySignature(raw, req.headers.get("Stripe-Signature"), d.env.WEBHOOK_SECRET, (d.now ?? Date.now)(), d.env.TOLERANCE_SEC ?? 300))) return new Response("invalid signature", { status: 400 });
    let event: any; try { event = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
    const pi = event?.data?.object;
    try {
      if (event.type === "payment_intent.succeeded") {
        const orderId = Number(pi?.metadata?.order_id);
        if (!Number.isInteger(orderId) || orderId <= 0) { console.error("succeeded event without order_id", pi?.id); return new Response("ok"); }
        const { data, error } = await d.admin.rpc("mark_order_paid", { p_order_id: orderId, p_provider_ref: pi.id, p_amount_satang: pi.amount_received ?? pi.amount });
        if (error) throw error;                         // unexpected: 500 makes Stripe retry
        if (String(data).startsWith("needs_review")) console.error("PAYMENT NEEDS REVIEW", pi.id, data);   // money received but the order could not be closed
      } else if (event.type === "payment_intent.payment_failed") {
        await d.admin.from("payments").update({ status: "failed" }).eq("provider_ref", pi?.id).eq("status", "pending");
      }
      return new Response("ok");
    } catch (e) { console.error("webhook failed", (e as Error)?.message); return new Response("error", { status: 500 }); }
  };
}
