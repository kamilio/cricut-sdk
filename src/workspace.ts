import { Shell, type ShellSessionState } from "@poe-platform/safe-bash/shell";
import type { ByteSink } from "@poe-platform/safe-bash";
import { randomUUID } from "node:crypto";
import { baseAgentCommands } from "@poe-platform/safe-bash/registry";
import { archiveCommands } from "@poe-platform/safe-bash/commands/archive";
import { imagemagickPlugin } from "@poe-platform/safe-bash/commands/imagemagick";
import { BytePath, createMemoryFuseFileSystem, createMountFuseFileSystem, createReadOnlyMemoryFuseFileSystem, iterateFuseDirectory, readFuseFile, renameFusePath, removeFusePath, writeFuseFile } from "@poe-platform/safe-fs/core";
import { toolcraftCommands } from "toolcraft/safe-bash";
import { createRoot } from "./root.js";
import type { CricutCloudClient } from "./client.js";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 160 * 1024 * 1024;
const archiveLimits = { maxArchiveBytes: MAX_ARCHIVE_BYTES, maxEntryBytes: MAX_FILE_BYTES, maxTotalBytes: 130 * 1024 * 1024, maxMembers: 10_000 };

/** One owner's memory workspace. Credentials never enter the filesystem or shell environment. */
export class Workspace {
  readonly #fs = createMemoryFuseFileSystem({ maxFileBytes: MAX_FILE_BYTES, maxRetainedBytes: 128 * 1024 * 1024, maxMetadataUnits: 10_000 });
  readonly #shell;
  readonly #session;
  #tail: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(client: CricutCloudClient) {
    const commands = createRoot(client);
    this.#shell = new Shell({
      fs: this.#fs, cwd: "/", env: {}, backgroundJobs: false,
      limits: { maxMemoryBytes: 256 * 1024 * 1024, maxInputBytes: MAX_FILE_BYTES,
        maxOutputBytes: 256 * 1024, maxCommands: 200, maxLoopIterations: 1000,
        maxWallClockMs: 60_000, maxSourceBytes: 32 * 1024, maxBackgroundJobs: 0,
        maxPipelineStages: 16, maxSyntaxDepth: 64, maxExpansionBytes: 1024 * 1024 }
    }).use(baseAgentCommands({ structured: { limits: { memoryBytes: 32 * 1024 * 1024, maxInputBytes: MAX_FILE_BYTES, timeoutMs: 30_000 } } })).use(toolcraftCommands({ ...commands, children: commands.children
      .filter(child => child.name !== "auth" && child.name !== "paths")
      .map(child => child.kind === "group" ? { ...child, children: child.children.filter(command =>
        !(child.name === "stickers" && ["preview", "nest"].includes(command.name)) &&
        !(child.name === "native" && command.name === "status")) } : child) }))
      .use(imagemagickPlugin({ replace: true, limits: { memoryBytes: 64 * 1024 * 1024, maxFileBytes: MAX_FILE_BYTES, maxInputBytes: MAX_FILE_BYTES, timeoutMs: 45_000 } }));
    this.#session = this.#shell.createSession();
  }

  exec(command: string, signal?: AbortSignal) {
    return this.#run(() => this.#session.exec(command, { signal }));
  }

  read(path: string): Promise<Uint8Array> {
    return this.#run(() => readFuseFile(this.#fs, this.#absolute(path)));
  }

  write(path: string, bytes: Uint8Array): Promise<void> {
    return this.#run(() => writeFuseFile(this.#fs, this.#absolute(path), bytes, { flag: "wx" }));
  }

  /** Run trusted archiving code in a fresh shell, without user aliases or functions. */
  archive(stdout: ByteSink): Promise<void> {
    return this.#run(async () => {
      const state = createReadOnlyMemoryFuseFileSystem({ "/session.json": new TextEncoder().encode(JSON.stringify({ version: 1, state: this.#session.state })) });
      const view = createMountFuseFileSystem([{ path: "/", core: state, readOnly: true }, { path: "/files", core: this.#fs, readOnly: true }]);
      const shell = new Shell({ fs: view, cwd: "/", env: {}, limits: { maxMemoryBytes: 256 * 1024 * 1024, maxInputBytes: MAX_ARCHIVE_BYTES, maxOutputBytes: MAX_ARCHIVE_BYTES, maxWallClockMs: 60_000 } }).use(archiveCommands({ limits: archiveLimits }));
      try {
        const result = await shell.exec("zip -qry - files session.json", { captureOutput: false, stdout });
        if (result.exitCode !== 0) throw new Error("Workspace archive failed");
      } finally { await shell.dispose(); await view.destroy?.(); await state.destroy?.(); }
    });
  }

  restore(archive: Uint8Array): Promise<void> {
    return this.#run(async () => {
      for await (const _entry of iterateFuseDirectory(this.#fs, "/")) throw new Error("Restore requires an empty workspace");
      const source = createReadOnlyMemoryFuseFileSystem({ "/checkpoint.zip": archive });
      const view = createMountFuseFileSystem([{ path: "/", core: this.#fs, readOnly: false }, { path: "/input", core: source, readOnly: true }]);
      const shell = new Shell({ fs: view, cwd: "/", env: {}, limits: { maxMemoryBytes: 256 * 1024 * 1024, maxInputBytes: MAX_ARCHIVE_BYTES, maxOutputBytes: MAX_ARCHIVE_BYTES, maxWallClockMs: 60_000 } }).use(archiveCommands({ limits: archiveLimits }));
      try {
        const result = await shell.exec("unzip -q /input/checkpoint.zip");
        if (result.exitCode !== 0) throw new Error(`Workspace restore failed: ${result.stderr}`);
        const session = JSON.parse(new TextDecoder().decode(await readFuseFile(this.#fs, "/session.json"))) as { version: number; state?: ShellSessionState };
        if (session.version !== 1) throw new Error("Unsupported workspace checkpoint version");
        await removeFusePath(this.#fs, "/session.json");
        const staging = `/.restore-${randomUUID()}`;
        await renameFusePath(this.#fs, "/files", staging);
        const entries = [];
        for await (const entry of iterateFuseDirectory(this.#fs, staging)) entries.push(entry.name);
        for (const name of entries) {
          await renameFusePath(this.#fs, new BytePath(Buffer.concat([Buffer.from(`${staging}/`), name])), new BytePath(Buffer.concat([Buffer.from("/"), name])));
        }
        await removeFusePath(this.#fs, staging, { recursive: true });
        this.#session.state = session.state;
      } finally { await shell.dispose(); await view.destroy?.(); await source.destroy?.(); }
    });
  }

  async dispose(): Promise<void> {
    this.#closed = true;
    await this.#tail;
    try { await this.#shell.dispose(); }
    finally { await this.#fs.destroy?.(); }
  }

  #absolute(path: string): string {
    if (!path.startsWith("/") || path.includes("\0")) throw new Error("Use an absolute workspace path, such as /art.png");
    return path;
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("Workspace is closed"));
    const result = this.#tail.then(operation);
    // Keep ordering without retaining the last command output or file read.
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
