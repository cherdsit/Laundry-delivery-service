// LINE Login -> Supabase session.
// The LIFF app sends the LINE ID token. We verify it with LINE, find or create the matching
// Supabase user, and return a one-time token_hash. The app then calls
// supabase.auth.verifyOtp({ token_hash, type: "magiclink" }) to get a normal session.
// No email is ever sent: the address is only an internal identifier.

export interface Deps {
  env: { LINE_LOGIN_CHANNEL_ID: string; EMAIL_DOMAIN: string; ALLOWED_ORIGIN?: string };
  fetch: typeof fetch;
  admin: any; // Supabase client created with the service role key
}

const LINE_USER_ID = /^U[0-9a-f]{32}$/;

export function makeHandler(d: Deps) {
  const json = (body: unknown, status: number, origin: string | null) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(origin) } });
  const cors = (origin: string | null): Record<string, string> => ({
    "Access-Control-Allow-Origin": d.env.ALLOWED_ORIGIN ?? "*",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  });

  return async (req: Request): Promise<Response> => {
    const origin = req.headers.get("Origin");
    if (d.env.ALLOWED_ORIGIN && origin && origin !== d.env.ALLOWED_ORIGIN) return json({ error: "origin_not_allowed" }, 403, origin);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, origin);

    let idToken: unknown;
    try { idToken = (await req.json())?.id_token; } catch { return json({ error: "bad_request" }, 400, origin); }
    if (typeof idToken !== "string" || idToken.length < 10 || idToken.length > 4096) return json({ error: "bad_request" }, 400, origin);

    // 1) Ask LINE whether the token is genuine and who it belongs to.
    let claims: any;
    try {
      const r = await d.fetch("https://api.line.me/oauth2/v2.1/verify", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ id_token: idToken, client_id: d.env.LINE_LOGIN_CHANNEL_ID }).toString(),
      });
      if (!r.ok) return json({ error: "invalid_id_token" }, 401, origin);
      claims = await r.json();
    } catch { return json({ error: "line_unreachable" }, 502, origin); }
    if (claims?.aud !== d.env.LINE_LOGIN_CHANNEL_ID || claims?.iss !== "https://access.line.me"
        || !(claims?.exp * 1000 > Date.now()) || !LINE_USER_ID.test(String(claims?.sub))) {
      return json({ error: "invalid_id_token" }, 401, origin);
    }
    const sub: string = claims.sub;
    const name: string | null = typeof claims.name === "string" ? claims.name.slice(0, 100) : null;

    try {
      // 2) Find the user for this LINE account, or create one.
      let { data: prof, error: pe } = await d.admin.from("profiles").select("id, display_name").eq("line_user_id", sub).maybeSingle();
      if (pe) throw pe;
      let email: string | undefined;
      if (prof) {
        const { data: u, error: ue } = await d.admin.auth.admin.getUserById(prof.id);
        if (ue || !u?.user?.email) throw ue ?? new Error("user without email");
        email = u.user.email;
        if (name && name !== prof.display_name) await d.admin.from("profiles").update({ display_name: name }).eq("id", prof.id); // best effort
      } else {
        email = `${sub.toLowerCase()}@${d.env.EMAIL_DOMAIN}`;
        const { error: ce } = await d.admin.auth.admin.createUser({
          email, email_confirm: true, user_metadata: { display_name: name, line_user_id: sub },
        });
        // A parallel first login may have created the same user a moment ago: that is fine.
        if (ce && !/already|exists|registered/i.test(String(ce.message))) throw ce;
      }
      // 3) One-time token the app exchanges for a session.
      const { data: link, error: le } = await d.admin.auth.admin.generateLink({ type: "magiclink", email });
      const token_hash = link?.properties?.hashed_token;
      if (le || !token_hash) throw le ?? new Error("no token");
      return json({ token_hash, type: "magiclink" }, 200, origin);
    } catch (e) {
      console.error("line-login failed", (e as Error)?.message);   // never log tokens
      return json({ error: "login_failed" }, 500, origin);
    }
  };
}
