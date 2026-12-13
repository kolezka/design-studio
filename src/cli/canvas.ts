import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startCanvasServer } from "../server/canvas-server";
import { CliError, wholeNumber } from "./exit";

/** `design-studio canvas`: serves the canvas until the process is killed. */
export function runCanvas(args: string[]): void {
  const { values } = parseOptions(args);
  const root = resolve(values.dir);
  const draftsDir = join(root, "drafts");
  if (!existsSync(draftsDir)) throw new CliError(`No drafts found: ${draftsDir} does not exist.`);

  // A standalone page needs the key to mark variants done, even without chat.
  // An adapter already has its key and must not expose it in the child process log.
  const suppliedKey = adapterKey(values.channel);
  const chatKey = suppliedKey ?? randomBytes(24).toString("hex");
  const server = startCanvasServer({ root, port: wholeNumber("port", values.port, 0), chatKey, channel: values.channel, sessionProject: values["session-project"] ? resolve(values["session-project"]) : undefined });
  const address = `http://127.0.0.1:${server.port}/${suppliedKey === undefined ? `?key=${chatKey}` : ""}`;
  console.log(`Design canvas on ${address} (${root}). Stop it with: kill ${process.pid}`);
  if (values.open) openInBrowser(address);
}

/** The env var a host adapter (DSH) uses to hand its spawned canvas the key it will send on proxied calls. */
export const ADAPTER_KEY_ENV = "DESIGN_STUDIO_CANVAS_KEY";
const ADAPTER_KEY = /^[0-9a-f]{48}$/;

/**
 * The adapter's key, only for a --no-channel canvas, which never relays a session, so the key
 * opens workspace calls but no prompt path. A malformed key fails loud instead of falling back.
 */
function adapterKey(channel: boolean | undefined): string | undefined {
  const key = process.env[ADAPTER_KEY_ENV];
  if (key === undefined) return undefined;
  if (channel !== false) throw new CliError(`${ADAPTER_KEY_ENV} is only accepted with --no-channel.`);
  if (!ADAPTER_KEY.test(key)) throw new CliError(`${ADAPTER_KEY_ENV} must be 48 lowercase hex characters.`);
  return key;
}

function parseOptions(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        dir: { type: "string", default: ".design" },
        port: { type: "string", default: "4870" },
        open: { type: "boolean", default: false },
        // DSH carries prompts itself and must not pick up a Claude Code session's channel.
        "session-project": { type: "string" },
        channel: { type: "boolean", default: true },
      },
      allowNegative: true,
    });
  } catch (error) {
    throw new CliError(`${(error as Error).message}\nusage: design-studio canvas [--dir .design] [--port 4870] [--open] [--no-channel] [--session-project DIR]`);
  }
}

function openInBrowser(address: string): void {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  Bun.spawn([opener, address], { stdout: "ignore", stderr: "ignore" });
}
