#!/usr/bin/env node
import "dotenv/config";
import { readFile, realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runCLI } from "toolcraft/cli";
import { root } from "./root.js";

export async function cli(args: string[]): Promise<void> {
  await runCLI(root, { argv: [process.argv[0], process.argv[1], ...args], rootUsageName: "cricut", version: JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version, presets: true, controls: { output: true, debug: true, verbose: true, logLevel: true } });
}
if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) await cli(process.argv.slice(2));
