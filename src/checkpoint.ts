import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { MAX_ARCHIVE_BYTES, type Workspace } from "./workspace.js";

const magic = Buffer.from("CRICUT01");
const lifetime = 30 * 24 * 60 * 60_000;

export async function saveCheckpoint(workspace: Workspace, filename: string, masterKey: Uint8Array): Promise<void> {
  const key = Buffer.from(hkdfSync("sha256", masterKey, "cricut-workspace-v1", "archive", 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(magic);
  const temporary = `${filename}.new`;
  const file = await open(temporary, "w", 0o600);
  try {
    await file.writeFile(Buffer.concat([magic, nonce]));
    await workspace.archive({ async write(chunk) { await file.writeFile(cipher.update(chunk)); } });
    await file.writeFile(Buffer.concat([cipher.final(), cipher.getAuthTag()]));
    await file.sync();
    await file.close();
    await rename(temporary, filename);
    const directory = await open(dirname(filename), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await file.close().catch(() => undefined); await rm(temporary, { force: true }); }
}

export async function loadCheckpoint(workspace: Workspace, filename: string, masterKey: Uint8Array): Promise<boolean> {
  let file;
  try { file = await open(filename, "r"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  let archive: Buffer;
  try {
    const metadata = await file.stat();
    if (metadata.mtimeMs + lifetime <= Date.now()) { await rm(filename); return false; }
    if (metadata.size > MAX_ARCHIVE_BYTES + 36) throw new Error("Workspace checkpoint is too large");
    try {
      const header = Buffer.alloc(20);
      const tag = Buffer.alloc(16);
      if (metadata.size < 36 || (await file.read(header, 0, 20, 0)).bytesRead !== 20 || !header.subarray(0, 8).equals(magic)) throw new Error();
      if ((await file.read(tag, 0, 16, metadata.size - 16)).bytesRead !== 16) throw new Error();
      const key = Buffer.from(hkdfSync("sha256", masterKey, "cricut-workspace-v1", "archive", 32));
      const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(8));
      decipher.setAAD(magic);
      decipher.setAuthTag(tag);
      archive = Buffer.allocUnsafe(metadata.size - 36);
      const chunk = Buffer.allocUnsafe(64 * 1024);
      for (let offset = 0; offset < archive.length;) {
        const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, archive.length - offset), 20 + offset);
        if (bytesRead === 0) throw new Error();
        decipher.update(chunk.subarray(0, bytesRead)).copy(archive, offset);
        offset += bytesRead;
      }
      // GCM releases plaintext during update; authenticate before exposing it to the workspace.
      decipher.final();
    } catch { throw new Error("Workspace checkpoint could not be authenticated or decrypted"); }
  } finally { await file.close(); }
  await workspace.restore(archive);
  return true;
}
