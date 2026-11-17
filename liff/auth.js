// LIFF app sign-in: LINE Login -> Edge Function -> Supabase session.
// Dependencies are passed in so this can be tested without a browser.
export async function signInWithLine({ liff, supabase, functionUrl, anonKey, fetchFn = fetch }) {
  if (!liff.isLoggedIn()) { liff.login(); return { status: "redirecting" }; }
  const idToken = liff.getIDToken();
  if (!idToken) throw new Error("no_id_token: add the openid scope to the LIFF app");
  const res = await fetchFn(functionUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: anonKey, Authorization: `Bearer ${anonKey}` },
    body: JSON.stringify({ id_token: idToken }),
  });
  if (res.status === 401) { liff.logout(); liff.login(); return { status: "relogin" }; }   // ID token expired
  if (!res.ok) throw new Error(`login_failed_${res.status}`);
  const { token_hash, type } = await res.json();
  const { data, error } = await supabase.auth.verifyOtp({ token_hash, type });
  if (error) throw error;
  return { status: "ok", session: data.session };
}
