// Deploy:  supabase functions deploy line-login --no-verify-jwt
// Secrets: supabase secrets set LINE_LOGIN_CHANNEL_ID=... EMAIL_DOMAIN=line.yourdomain.com ALLOWED_ORIGIN=https://your-liff-site.example
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { makeHandler } from "./handler.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { autoRefreshToken: false, persistSession: false },
});
Deno.serve(makeHandler({
  env: {
    LINE_LOGIN_CHANNEL_ID: Deno.env.get("LINE_LOGIN_CHANNEL_ID")!,
    EMAIL_DOMAIN: Deno.env.get("EMAIL_DOMAIN")!,       // a domain you control; the address is never emailed
    ALLOWED_ORIGIN: Deno.env.get("ALLOWED_ORIGIN") ?? undefined,
  },
  fetch, admin,
}));
