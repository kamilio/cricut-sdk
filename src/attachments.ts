import { MAX_FILE_BYTES } from "./workspace.js";

export async function downloadAttachment(url: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password ||
      !(parsed.hostname === "files.oaiusercontent.com" || parsed.hostname.endsWith(".oaiusercontent.com"))) {
    throw new Error("Import requires a ChatGPT attachment URL on oaiusercontent.com");
  }
  let response: Response;
  try { response = await fetcher(parsed, { redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) }); }
  catch { throw new Error("Attachment download failed or expired. Attach the file again."); }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Attachment download failed or expired. Attach the file again.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get("content-length")) > MAX_FILE_BYTES) throw new Error("Attachments are limited to 20 MiB");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_FILE_BYTES) throw new Error("Attachments are limited to 20 MiB");
      chunks.push(value);
    }
    return new Uint8Array(Buffer.concat(chunks, size));
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
