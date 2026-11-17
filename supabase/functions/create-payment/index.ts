// Deploy:  supabase functions deploy create-payment --no-verify-jwt   (the function checks the customer's token itself)
// Secrets: supabase secrets set STRIPE_SECRET_KEY=sk_test_... PAYMENT_EMAIL=receipts@yourshop.example ALLOWED_ORIGIN=https://your-liff-site.example
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { makeHandler } from "./handler.ts";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { autoRefreshToken: false, persistSession: false } });
Deno.serve(makeHandler({
  env: { STRIPE_SECRET_KEY: Deno.env.get("STRIPE_SECRET_KEY")!, PAYMENT_EMAIL: Deno.env.get("PAYMENT_EMAIL")!, ALLOWED_ORIGIN: Deno.env.get("ALLOWED_ORIGIN") ?? undefined },
  fetch,
  userClientFor: (auth: string) => createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } }),
  admin,
}));
