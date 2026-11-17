// Outbox worker: claims unsent rows, pushes them with the LINE Messaging API, records the result.
// Safe to call as often as you like (cron or database webhook); rows are claimed with a 2-minute lease.

export interface WDeps {
  env: { WORKER_SECRET: string; LINE_CHANNEL_ACCESS_TOKEN: string; LIFF_ID: string; BATCH?: number };
  fetch: typeof fetch;
  admin: any; // Supabase client with the service role key
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function buildText(row: any, liffId: string): string {
  const base = `https://liff.line.me/${liffId}`;
  const link = row.kind === "new_job" ? `${base}?page=jobs` : `${base}?order=${row.order_id}`;
  return `${row.payload?.text ?? "มีการอัปเดตออเดอร์"}\n${link}`;
}

export function makeWorker(d: WDeps) {
  return async (req: Request): Promise<Response> => {
    if (!d.env.WORKER_SECRET || !safeEqual(req.headers.get("x-worker-secret") ?? "", d.env.WORKER_SECRET)) {
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    }
    const { data, error } = await d.admin.rpc("claim_outbox", { p_limit: d.env.BATCH ?? 50 });
    if (error) { console.error("claim failed", error.message); return new Response(JSON.stringify({ error: "claim_failed" }), { status: 500 }); }
    const rows = [...(data ?? [])].sort((a: any, b: any) => a.id - b.id);
    const out = { claimed: rows.length, sent: 0, retry: 0, failed: 0, halted: false };

    for (const row of rows) {
      let status = 0, note = "";
      try {
        const r = await d.fetch("https://api.line.me/v2/bot/message/push", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${d.env.LINE_CHANNEL_ACCESS_TOKEN}`,
            "X-Line-Retry-Key": row.retry_key,           // same key on every retry: LINE will not duplicate the message
          },
          body: JSON.stringify({ to: row.recipient_line_id, messages: [{ type: "text", text: buildText(row, d.env.LIFF_ID) }] }),
        });
        status = r.status;
        if (status !== 200 && status !== 409) note = (await r.text().catch(() => "")).slice(0, 300);
      } catch (e) { status = 0; note = String((e as Error)?.message ?? e).slice(0, 300); }

      if (status === 200 || status === 409) {            // 409 = LINE already accepted this retry key
        await d.admin.from("notification_outbox").update({ sent_at: new Date().toISOString(), last_error: null }).eq("id", row.id);
        out.sent++;
      } else if (status === 400) {                        // bad request: retrying the same content cannot help
        await d.admin.from("notification_outbox").update({ attempts: 99, last_error: `400 ${note}` }).eq("id", row.id);
        out.failed++;
      } else {                                            // 401/403 config, 429 limit, 5xx or network: try again later
        await d.admin.from("notification_outbox").update({ last_error: `${status || "network"} ${note}` }).eq("id", row.id);
        out.retry++;
        if (status === 401 || status === 403 || status === 429) { out.halted = true; break; }   // do not hammer LINE
      }
    }
    return new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
  };
}
