#!/usr/bin/env node
// One-time helper: gets a Google Ads API refresh token for GOOGLE_ADS_REFRESH_TOKEN.
// Run it on YOUR computer (it opens a browser sign-in), not on the server:
//
//   GOOGLE_ADS_CLIENT_ID=... GOOGLE_ADS_CLIENT_SECRET=... node scripts/google-ads-auth.mjs
//
// Use an OAuth client of type "Desktop app" from Google Cloud (APIs & Services → Credentials), in a project where the
// Google Ads API is enabled. Sign in with a Google user that can access the Ads account. The refresh token is printed
// in this terminal only: copy it into the server's environment variables, never into chat, code or the database.
import http from "node:http";
import crypto from "node:crypto";

const clientId = process.env.GOOGLE_ADS_CLIENT_ID?.trim();
const clientSecret = process.env.GOOGLE_ADS_CLIENT_SECRET?.trim();
if (!clientId || !clientSecret) {
  console.error("Set GOOGLE_ADS_CLIENT_ID and GOOGLE_ADS_CLIENT_SECRET in this terminal first (Desktop app OAuth client).");
  process.exit(1);
}

const state = crypto.randomBytes(16).toString("hex");
const verifier = crypto.randomBytes(32).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/") { res.writeHead(404).end(); return; }
  const done = (msg) => { res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(msg); server.close(); };
  if (url.searchParams.get("state") !== state) return done("State mismatch: start again.");
  if (url.searchParams.get("error")) { console.error("Google said:", url.searchParams.get("error")); return done("Sign-in was cancelled or refused."); }
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: url.searchParams.get("code") ?? "", client_id: clientId,
      client_secret: clientSecret, redirect_uri: redirectUri, code_verifier: verifier }),
  });
  const body = await r.json();
  if (!body.refresh_token) {
    console.error("No refresh token returned:", body.error ?? r.status, body.error_description ?? "");
    console.error("If you signed in before, remove the app's access at https://myaccount.google.com/permissions and run this again.");
    return done("No refresh token: see the terminal.");
  }
  console.log("\nGOOGLE_ADS_REFRESH_TOKEN=" + body.refresh_token + "\n");
  console.log("Add it to the server's environment variables (Hostinger), then restart the app. Do not paste it anywhere else.");
  done("Done. You can close this tab and go back to the terminal.");
});

let redirectUri = "";
server.listen(0, "127.0.0.1", () => {
  redirectUri = `http://127.0.0.1:${server.address().port}`;
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  for (const [k, v] of Object.entries({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "https://www.googleapis.com/auth/adwords",
    access_type: "offline", prompt: "consent", state, code_challenge: challenge, code_challenge_method: "S256" })) auth.searchParams.set(k, v);
  console.log("Open this link, sign in with a Google user of the manager account (GOOGLE_ADS_LOGIN_CUSTOMER_ID) or, without a manager, of the advertising account, and allow access:\n\n" + auth + "\n");
});
