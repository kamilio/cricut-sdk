import assert from "node:assert/strict";
import { cp, mkdtemp, chmod, rm, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ClassicLevel } from "classic-level";
import { randomUUID } from "node:crypto";
import type { CricutAuth } from "./types.js";

export function tokenAuth(accessToken: string): CricutAuth {
  assert(typeof accessToken === "string" && accessToken.length > 0 && !/\s/.test(accessToken), "Cricut access token is missing or malformed");
  const parts = accessToken.split(".");
  assert(parts.length === 1 || parts.length === 3, "Malformed Cricut access token");
  let claims: Record<string, unknown> = {};
  if (parts.length === 3) {
    try {
      assert(parts.every(part => /^[A-Za-z0-9_-]+$/.test(part)));
      claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
      assert(claims && typeof claims === "object" && !Array.isArray(claims));
    } catch { throw new Error("Malformed Cricut access token claims"); }
  }
  const expiry = claims.exp, userUuid = claims["https://apis.cricut.com/claims/cricut-user-guid"];
  assert(expiry === undefined || (typeof expiry === "number" && Number.isFinite(expiry) && expiry > 0 && expiry <= 8.64e12), "Invalid Cricut token expiry");
  assert(userUuid === undefined || (typeof userUuid === "string" && userUuid.length > 0), "Invalid Cricut user identity");
  return { accessToken, expiresAt: expiry === undefined ? undefined : expiry * 1000, userUuid };
}

export async function readDesktopSession(userData = join(homedir(), ".cricut-design-space", "UserData"), userUuid?: string): Promise<CricutAuth> {
  const directory = await mkdtemp(join(process.cwd(), ".cricut-sdk-session-"));
  await chmod(directory, 0o700);
  const candidates: CricutAuth[] = [];
  try {
    await cp(join(userData, "Local Storage", "leveldb"), directory, { recursive: true });
    const db = new ClassicLevel<Buffer, Buffer>(directory, { keyEncoding: "buffer", valueEncoding: "buffer" });
    try {
      for await (const [key, value] of db.iterator()) {
        if (!key.toString().includes("@@auth0spajs@@") || !key.toString().includes("::https://apis.cricut.com/public::")) continue;
        try {
          assert(value[0] === 0 || value[0] === 1);
          const entry = JSON.parse(value.subarray(1).toString(value[0] === 0 ? "utf16le" : "utf8"));
          const auth = tokenAuth(entry.body.access_token);
          if (entry.body.refresh_token) {
            const clientId = key.toString().split("@@auth0spajs@@::")[1]?.split("::")[0];
            if (clientId) { auth.refreshToken = entry.body.refresh_token; auth.clientId = clientId; }
          }
          if (!userUuid || auth.userUuid === userUuid) candidates.push(sessionAuth(auth));
        } catch { /* Ignore corrupt or non-token Auth0 entries without logging their contents. */ }
      }
    } finally { await db.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("No Cricut desktop session found; run cricut auth login or set CRICUT_ACCESS_TOKEN");
    throw error;
  } finally { await rm(directory, { recursive: true, force: true }); }
  assert(candidates.length, "No valid Cricut desktop session found; run cricut auth login or set CRICUT_ACCESS_TOKEN");
  const now = Date.now();
  candidates.sort((a, b) => Number(a.expiresAt !== undefined && a.expiresAt <= now) -
    Number(b.expiresAt !== undefined && b.expiresAt <= now) || (b.expiresAt ?? 0) - (a.expiresAt ?? 0));
  return candidates[0];
}

const pendingSessions = new Map<string, Promise<CricutAuth>>();

export async function resolveAuth(): Promise<CricutAuth> {
  if (process.env.CRICUT_ACCESS_TOKEN) return tokenAuth(process.env.CRICUT_ACCESS_TOKEN);
  const directory = process.cwd(), key = directory + "\n" + (process.env.CRICUT_USER_DATA || "");
  let pending = pendingSessions.get(key);
  if (!pending) {
    pending = resolveSavedSession(directory).finally(() => { pendingSessions.delete(key); });
    pendingSessions.set(key, pending);
  }
  return pending;
}

function sessionAuth(session: CricutAuth): CricutAuth {
  const auth = tokenAuth(session.accessToken);
  if (session.refreshToken !== undefined || session.clientId !== undefined) {
    assert(typeof session.refreshToken === "string" && session.refreshToken.length > 0 &&
      typeof session.clientId === "string" && session.clientId.length > 0, "Invalid Cricut refresh session");
    auth.refreshToken = session.refreshToken; auth.clientId = session.clientId;
  }
  return auth;
}

async function resolveSavedSession(directory: string): Promise<CricutAuth> {
  let auth: CricutAuth;
  try { auth = sessionAuth(JSON.parse(await readFile(join(directory, ".cricut-session.json"), "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Invalid local Cricut session; import a valid session with cricut auth login --file");
    auth = await readDesktopSession(process.env.CRICUT_USER_DATA);
  }
  if (auth.expiresAt === undefined || auth.expiresAt > Date.now() + 60_000) return auth;
  if (auth.refreshToken) {
    try {
      const refreshed = await refreshAuth(auth);
      await saveSession(refreshed, directory);
      return refreshed;
    } catch {
      // A simultaneous CLI may have rotated and saved the refresh token.
      try {
        const saved = sessionAuth(JSON.parse(await readFile(join(directory, ".cricut-session.json"), "utf8")));
        if (saved.accessToken !== auth.accessToken && saved.userUuid === auth.userUuid && saved.expiresAt! > Date.now()) return saved;
      } catch { /* Continue with same-account desktop recovery. */ }
    }
  }
  let desktop: CricutAuth;
  try { desktop = await readDesktopSession(process.env.CRICUT_USER_DATA, auth.userUuid); }
  catch { throw new Error("Cricut session expired and could not refresh; import a fresh session with cricut auth login --file"); }
  assert(auth.userUuid && desktop.userUuid === auth.userUuid, "Desktop session belongs to a different or unknown account; import it explicitly");
  if (desktop.expiresAt !== undefined && desktop.expiresAt <= Date.now() && desktop.refreshToken) desktop = await refreshAuth(desktop);
  assert(desktop.expiresAt !== undefined && desktop.expiresAt > Date.now(), "Cricut session expired; import a fresh session with cricut auth login --file");
  await saveSession(desktop, directory);
  return desktop;
}

export async function refreshAuth(session: CricutAuth, fetcher: typeof fetch = fetch): Promise<CricutAuth> {
  assert(session.refreshToken && session.clientId && session.userUuid, "A refresh token, client ID and account identity are required");
  try {
    const response = await fetcher("https://auth.cricut.com/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ grant_type: "refresh_token", client_id: session.clientId, refresh_token: session.refreshToken }),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(); }
    const result = await response.json();
    const auth = sessionAuth({ accessToken: result.access_token, refreshToken: result.refresh_token ?? session.refreshToken, clientId: session.clientId });
    assert(auth.userUuid === session.userUuid && auth.expiresAt !== undefined && auth.expiresAt > Date.now());
    return auth;
  } catch { throw new Error("Cricut session refresh failed or returned an invalid account; import a fresh session"); }
}

export function authStatus(auth: CricutAuth) {
  return { authenticated: Boolean(auth.accessToken), expired: auth.expiresAt !== undefined && auth.expiresAt <= Date.now(), expiresAt: auth.expiresAt ? new Date(auth.expiresAt).toISOString() : null };
}


export async function saveSession(auth: CricutAuth, directory = process.cwd()): Promise<void> {
  const session = sessionAuth(auth);
  const temporary = join(directory, `.cricut-sdk-session-${randomUUID()}`);
  try {
    await writeFile(temporary, JSON.stringify(session), { mode: 0o600, flag: "wx" });
    await rename(temporary, join(directory, ".cricut-session.json"));
  } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}

/** Import a private token/session file or an existing desktop session. Never opens a browser. */
export async function login(file?: string): Promise<CricutAuth> {
  let auth: CricutAuth;
  if (file) {
    try { auth = sessionAuth(JSON.parse(await readFile(file, "utf8"))); }
    catch { throw new Error("Could not import the private Cricut session JSON file"); }
  } else if (process.env.CRICUT_ACCESS_TOKEN) auth = tokenAuth(process.env.CRICUT_ACCESS_TOKEN);
  else auth = await readDesktopSession(process.env.CRICUT_USER_DATA);
  if (auth.expiresAt !== undefined && auth.expiresAt <= Date.now() && auth.refreshToken) auth = await refreshAuth(auth);
  assert(auth.expiresAt === undefined || auth.expiresAt > Date.now(), "Imported Cricut session has expired");
  return auth;
}
