import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SQLiteHostedOAuthStorage } from "toolcraft/http/sqlite";
import { tokenAuth } from "./auth.js";
import { OWNER_RECORD, type StoredAccount } from "./server.js";
import type { CricutAuth } from "./types.js";

const chunks: Buffer[] = [];
let length = 0;
for await (const chunk of process.stdin) {
  length += chunk.length;
  assert(length <= 64 * 1024, "Session input is too large");
  chunks.push(chunk);
}
const auth = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CricutAuth;
const identity = tokenAuth(auth.accessToken);
assert(identity.userUuid && auth.refreshToken && auth.clientId, "Provision a renewable session from cricut auth login");
const directory = process.env.DATA_DIR ?? "/data";
await mkdir(directory, { recursive: true, mode: 0o700 });
const store = new SQLiteHostedOAuthStorage<StoredAccount>({ filename: join(directory, "oauth.sqlite"), key: Buffer.from(process.env.OAUTH_STORAGE_KEY ?? "", "base64") });
try {
  const existing = await store.credentials.get(OWNER_RECORD);
  assert(!existing || existing.accountId === identity.userUuid, "Cannot replace the connected owner with a different account");
  await store.credentials.set(OWNER_RECORD, { accountId: identity.userUuid, auth: { ...auth, ...identity } });
  console.log("Renewable Cricut account provisioned");
} finally { store.close(); }
