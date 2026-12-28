import assert from "node:assert/strict";
import { cp, mkdtemp, chmod, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ClassicLevel } from "classic-level";
import type { CricutAuth } from "./types.js";

export function tokenAuth(accessToken: string): CricutAuth {
  assert(accessToken, "Set CRICUT_ACCESS_TOKEN or sign in to Cricut Design Space");
  const parts = accessToken.split(".");
  const claims = parts.length === 3 ? JSON.parse(Buffer.from(parts[1], "base64url").toString()) : {};
  return { accessToken, expiresAt: claims.exp ? claims.exp * 1000 : undefined, userUuid: claims["https://apis.cricut.com/claims/cricut-user-guid"] };
}

export async function readDesktopSession(userData = join(homedir(), ".cricut-design-space", "UserData")): Promise<CricutAuth> {
  const directory = await mkdtemp(join(tmpdir(), "cricut-sdk-session-"));
  await chmod(directory, 0o700);
  let bytes: Buffer | undefined;
  try {
    await cp(join(userData, "Local Storage", "leveldb"), directory, { recursive: true });
    const db = new ClassicLevel<Buffer, Buffer>(directory, { keyEncoding: "buffer", valueEncoding: "buffer" });
    try {
      for await (const [key, value] of db.iterator()) if (key.toString().includes("@@auth0spajs@@") && key.toString().includes("::https://apis.cricut.com/public::")) bytes = Buffer.from(value);
    } finally { await db.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
  assert(bytes, "No Cricut desktop session found; sign in to Design Space or set CRICUT_ACCESS_TOKEN");
  const entry = JSON.parse(bytes.subarray(1).toString(bytes[0] === 0 ? "utf16le" : "utf8"));
  return tokenAuth(entry.body.access_token);
}

export async function resolveAuth(): Promise<CricutAuth> {
  return process.env.CRICUT_ACCESS_TOKEN ? tokenAuth(process.env.CRICUT_ACCESS_TOKEN) : readDesktopSession(process.env.CRICUT_USER_DATA);
}

export function authStatus(auth: CricutAuth) {
  return { authenticated: Boolean(auth.accessToken), expired: auth.expiresAt !== undefined && auth.expiresAt <= Date.now(), expiresAt: auth.expiresAt ? new Date(auth.expiresAt).toISOString() : null };
}
