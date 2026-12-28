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

export async function readDesktopSession(userData = join(homedir(), ".cricut-design-space", "UserData")): Promise<CricutAuth> {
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
          candidates.push(tokenAuth(entry.body.access_token));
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

export async function resolveAuth(): Promise<CricutAuth> {
  if (process.env.CRICUT_ACCESS_TOKEN) return tokenAuth(process.env.CRICUT_ACCESS_TOKEN);
  try {
    const saved = JSON.parse(await readFile(".cricut-session.json", "utf8"));
    return tokenAuth(saved.accessToken);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Invalid local Cricut session; run cricut auth login again");
  }
  return readDesktopSession(process.env.CRICUT_USER_DATA);
}

export function authStatus(auth: CricutAuth) {
  return { authenticated: Boolean(auth.accessToken), expired: auth.expiresAt !== undefined && auth.expiresAt <= Date.now(), expiresAt: auth.expiresAt ? new Date(auth.expiresAt).toISOString() : null };
}


export async function saveSession(auth: CricutAuth): Promise<void> {
  tokenAuth(auth.accessToken);
  const temporary = `.cricut-sdk-session-${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify({ accessToken: auth.accessToken }), { mode: 0o600, flag: "wx" });
    await rename(temporary, ".cricut-session.json");
  } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}

export async function login(email?: string, password?: string): Promise<CricutAuth> {
  assert((email === undefined && password === undefined) ||
    (typeof email === "string" && email.trim() && typeof password === "string" && password.length),
    "Provide both Cricut email and password, or sign in interactively");
  const { chromium } = await import("playwright-core");
  const directory = await mkdtemp(join(process.cwd(), ".cricut-sdk-session-"));
  try {
    const browser = await chromium.launchPersistentContext(directory, { channel: "chrome", headless: false,
      downloadsPath: directory, tracesDir: directory });
    try {
      const page = await browser.newPage();
      const tokenResponse = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === "https://auth.cricut.com" && url.pathname === "/oauth/token" && response.request().method() === "POST";
      }, { timeout: 180000 }).then(response => ({ response }), () => ({ response: undefined }));
      await page.goto("https://myaccount.cricut.com/", { waitUntil: "domcontentloaded" });
      if (email !== undefined && password !== undefined) {
        await page.locator('input[type="password"]').waitFor({ timeout: 30000 });
        assert(new URL(page.url()).origin === "https://auth.cricut.com", "Unexpected Cricut login origin");
        await page.locator('input[type="email"]').fill(email);
        await page.locator('input[type="password"]').fill(password);
        await page.locator('button[type="submit"]').click();
      }
      const { response } = await tokenResponse;
      assert(response && response.ok(), "Cricut sign-in did not complete. Complete any verification in the browser and try again");
      return tokenAuth((await response.json()).access_token);
    } finally { await browser.close(); }
  } catch {
    throw new Error("Cricut sign-in failed. Google Chrome must be installed. Check the account credentials and complete any verification in the browser");
  } finally { await rm(directory, { recursive: true, force: true }); }
}
