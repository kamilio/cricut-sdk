export async function downloadAttachment(url: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password ||
      !(parsed.hostname === "files.oaiusercontent.com" || parsed.hostname.endsWith(".oaiusercontent.com"))) {
    throw new Error("Import requires a ChatGPT attachment URL on oaiusercontent.com");
  }
  let response: Response;
  try { response = await fetcher(parsed, { redirect: "error", signal }); }
  catch { throw new Error("Attachment download failed or expired. Attach the file again."); }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Attachment download failed or expired. Attach the file again.");
  }
  return new Uint8Array(await response.arrayBuffer());
}
