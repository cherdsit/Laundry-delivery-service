// Deploy:  supabase functions deploy stripe-webhook --no-verify-jwt
// Secrets: supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
// Stripe dashboard: add endpoint https://<ref>.supabase.co/functions/v1/stripe-webhook for payment_intent.succeeded and payment_intent.payment_failed
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { makeHandler } from "./handler.ts";
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { autoRefreshToken: false, persistSession: false } });
Deno.serve(makeHandler({ env: { WEBHOOK_SECRET: Deno.env.get("STRIPE_WEBHOOK_SECRET")! }, admin }));
