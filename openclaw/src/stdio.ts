import { isAbsolute, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createStudioServer } from "./server";

const [flag, root, ...extra] = process.argv.slice(2);
if (flag !== "--dir" || !root || !isAbsolute(root) || extra.length) {
  console.error("usage: bun openclaw/src/stdio.ts --dir /absolute/path/to/.design");
  process.exit(2);
}
await createStudioServer(resolve(root)).connect(new StdioServerTransport());
