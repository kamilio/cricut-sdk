import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createAuthorizationInteractionSecurity, verifyAuthorizationInteractionCsrf } from "toolcraft/http";
import type { HostedOAuthInteractionAdapter, HostedOAuthStorage } from "toolcraft/http/hosted-oauth";
import { tokenAuth } from "./auth.js";
import type { CricutAuth } from "./types.js";

export type StoredAccount = { accountId: string; auth?: CricutAuth };
export const OWNER_RECORD = "cricut-owner";
// Public desktop client and registered callback from Design Space 10.16.114.
const clientId = "RueSyWNI5K4vYT9xw7hcBVuKPj22BmvF";
const redirectUri = "https://cricut.com/callback";
const path = "/oauth/cricut";

export function createCricutInteraction(storage: HostedOAuthStorage<StoredAccount>, key: Uint8Array, publicUrl: string): HostedOAuthInteractionAdapter<StoredAccount> {
  const origin = new URL(publicUrl).origin;
  const pending = new Set<string>();
  const derive = (purpose: string, transaction: string, csrf: string) => createHmac("sha256", key)
    .update(JSON.stringify(["cricut-link-v1", purpose, transaction, csrf])).digest("base64url");
  const cookieName = (transaction: string) => `__Host-cricut_${createHash("sha256").update(transaction).digest("base64url").slice(0, 22)}`;
  const authorizationUrl = (transaction: string, csrf: string) => {
    const url = new URL("https://auth.cricut.com/authorize");
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: "code", response_mode: "query",
      scope: "openid profile email offline_access", audience: "https://apis.cricut.com/public", appName: "design3.appdesign",
      code_challenge: createHash("sha256").update(derive("verifier", transaction, csrf)).digest("base64url"),
      code_challenge_method: "S256", state: derive("state", transaction, csrf), prompt: "login"
    }).toString();
    return url.href;
  };
  return {
    paths: [path],
    start({ transaction }) {
      const security = createAuthorizationInteractionSecurity({ cookieName: cookieName(transaction.id),
        maxAgeSeconds: Math.max(1, Math.ceil((transaction.expiresAt - Date.now()) / 1000)) });
      return page(transaction.id, security.csrfToken, authorizationUrl(transaction.id, security.csrfToken), transaction.redirectUri,
        undefined, { "set-cookie": security.setCookie });
    },
    async handle({ request, complete }) {
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      if (request.headers.get("origin") !== origin || request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
        return expired();
      }
      const form = new URLSearchParams(await request.text());
      const transactionId = form.get("transaction") ?? "";
      const csrf = form.get("csrf") ?? "";
      const transaction = await storage.interactions.get(transactionId);
      if (!transaction || transaction.expiresAt <= Date.now() || !verifyAuthorizationInteractionCsrf({
        cookieHeader: request.headers.get("cookie"), submittedToken: csrf, cookieName: cookieName(transactionId)
      })) return expired();
      const retry = (message: string) => page(transactionId, csrf, authorizationUrl(transactionId, csrf), transaction.redirectUri, message);
      let callback: URL;
      try {
        callback = new URL((form.get("callback") ?? "").trim());
        assert(callback.origin + callback.pathname === redirectUri && !callback.username && !callback.password && !callback.hash);
        assert(callback.searchParams.getAll("state").length === 1 && callback.searchParams.get("state") === derive("state", transactionId, csrf));
        assert(!callback.searchParams.has("error"));
        assert(callback.searchParams.getAll("code").length === 1 && callback.searchParams.get("code"));
      } catch {
        return retry("Paste the complete return address from this sign-in attempt. If sign-in was cancelled, open Cricut sign-in again.");
      }
      if (pending.has(transactionId)) return retry("This sign-in is already being completed. Wait for the first request to finish.");
      pending.add(transactionId);
      try {
        let auth: CricutAuth;
        try {
          const response = await fetch("https://auth.cricut.com/oauth/token", {
            method: "POST", redirect: "error", signal: request.signal,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri,
              code: callback.searchParams.get("code"), code_verifier: derive("verifier", transactionId, csrf) })
          });
          if (!response.ok) { await response.body?.cancel(); throw new Error(); }
          const tokens = await response.json();
          auth = { ...tokenAuth(tokens.access_token), refreshToken: tokens.refresh_token, clientId };
          assert(auth.userUuid && auth.expiresAt && auth.expiresAt > Date.now());
          assert(typeof auth.refreshToken === "string" && auth.refreshToken.length > 0);
        } catch {
          return retry("Cricut could not complete this sign-in. Open Cricut sign-in again and paste the new return address.");
        }
        const owner = await storage.credentials.get(OWNER_RECORD);
        if (!owner || owner.accountId !== auth.userUuid) {
          return retry("Sign in to the Cricut account assigned to this private server.");
        }
        await storage.credentials.update(OWNER_RECORD, current => {
          assert(current.accountId === auth.userUuid, "Cricut owner changed during sign-in");
          return { accountId: current.accountId, auth };
        });
        return await complete({ transactionId, accountId: owner.accountId, credential: { accountId: owner.accountId } });
      } finally { pending.delete(transactionId); }
    }
  };
}

function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function page(transaction: string, csrf: string, login: string, clientCallback: string, error?: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Cricut</title><style>
    :root{font-family:system-ui,sans-serif;color:#193324;background:#f3f6f1}*{box-sizing:border-box}body{margin:0;padding:3rem 1.2rem}main{max-width:36rem;margin:auto;background:white;border:1px solid #dce5d8;border-radius:1.2rem;padding:2rem}h1{font-size:2rem;letter-spacing:-.04em;margin:0 0 .8rem}h2{font-size:1.1rem;margin:1.6rem 0 .7rem}p{line-height:1.6;color:#46594c}a.button,button{display:inline-block;font:inherit;font-weight:650;background:#237544;color:white;border:0;border-radius:.6rem;padding:.85rem 1.2rem;text-decoration:none;cursor:pointer}label{display:block;font-weight:600;margin:1rem 0 .5rem}textarea{width:100%;min-height:7rem;padding:.8rem;font:inherit;border:1px solid #9eafa1;border-radius:.6rem;resize:vertical}button{margin-top:.8rem}.hint{font-size:.9rem}.error{padding:.8rem;background:#fff0ed;color:#982d1c;border-radius:.5rem}code{overflow-wrap:anywhere;font-size:.85rem}footer{border-top:1px solid #e3e9df;margin-top:1.8rem;padding-top:.6rem}
    </style></head><body><main><h1>Connect Cricut</h1><p>Sign in with your Cricut account to work on artwork and save projects.</p>
    ${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}
    <h2>1. Sign in on Cricut</h2><p>Your password stays on Cricut’s sign-in page.</p><a class="button" href="${escape(login)}" target="_blank" rel="noopener noreferrer">Open Cricut sign-in ↗</a>
    <h2>2. Copy the return address</h2><p>After signing in, copy the <strong>full address</strong> from the new tab. It starts with <code>https://cricut.com/callback?</code></p><p class="hint">That page may say it couldn’t be found. That’s expected. Copy its address, then return here.</p>
    <form method="post" action="${path}"><input type="hidden" name="transaction" value="${escape(transaction)}"><input type="hidden" name="csrf" value="${escape(csrf)}"><label for="callback">3. Paste the return address</label><textarea id="callback" name="callback" required autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://cricut.com/callback?code=…&amp;state=…"></textarea><button type="submit">Connect Cricut</button></form>
    <footer><p class="hint">Only the Cricut account assigned to this private server can connect. You’ll return to the app that started this connection.</p></footer></main></body></html>`, {
    status: error ? 400 : 200,
    // Chrome sends Origin: null on form POSTs under no-referrer, failing our origin check.
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${new URL(clientCallback).origin}; base-uri 'none'; frame-ancestors 'none'`,
      "x-content-type-options": "nosniff", ...extraHeaders }
  });
}

function expired(): Response {
  return new Response("This connection attempt has expired or is not valid. Return to the app and start Connect again.", {
    status: 400, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" }
  });
}
