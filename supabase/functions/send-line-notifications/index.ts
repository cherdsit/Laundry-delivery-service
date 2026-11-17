// Deploy:  supabase functions deploy send-line-notifications --no-verify-jwt
// Secrets: supabase secrets set WORKER_SECRET=<long random> LINE_CHANNEL_ACCESS_TOKEN=... LIFF_ID=...
// Call it with the header  x-worker-secret: <WORKER_SECRET>  from a database webhook and/or a 1-minute schedule.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { makeWorker } from "./handler.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { autoRefreshToken: false, persistSession: false },
});
Deno.serve(makeWorker({
  env: {
    WORKER_SECRET: Deno.env.get("WORKER_SECRET")!,
    LINE_CHANNEL_ACCESS_TOKEN: Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN")!,
    LIFF_ID: Deno.env.get("LIFF_ID")!,
  },
  fetch, admin,
}));
