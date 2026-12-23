import { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { version } from "../../.claude-plugin/plugin.json";
import { versionKey } from "../../src/canvas/graph/types";
import { isDraftName } from "../../src/shared/drafts";
import { catalog, preview } from "./catalog";
import { panelHtml } from "./panel";

const resourceUri = "ui://design-studio/panel.html";
const appOnly = { ui: { visibility: ["app"] } };
const annotations = { readOnlyHint: true, openWorldHint: false };
const empty = z.strictObject({});
const slug = z.string().refine(isDraftName, "Expected a draft slug");

function failure(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

export function createStudioServer(root: string): McpServer {
  const server = new McpServer({ name: "design-studio", version });
  const revision = z.strictObject({ target: slug, draft: slug, version: z.int().positive() });
  function list(requested?: z.infer<typeof revision>) {
    try {
      const revisions = catalog(root);
      const focus = requested && versionKey(requested.target, requested.draft, requested.version);
      if (focus && !revisions.some(item => versionKey(item.target, item.draft, item.version) === focus)) {
        return failure("Revision not found. Open Design Studio without a revision to browse available drafts.");
      }
      const text = revisions.length
        ? `Design Studio: ${revisions.length} revisions. Select a revision in the panel or refresh after editing.`
        : "No revisions yet. Create drafts/<target>/<draft>/v1.html under the configured design directory, then refresh.";
      return { content: [{ type: "text" as const, text }], structuredContent: { revisions, focus } };
    } catch {
      return failure("Cannot list drafts. Check the design directory and permissions.");
    }
  }

  registerAppTool(server, "design_studio", {
    title: "Design Studio",
    description: 'Open the read-only panel only when the user explicitly asks to use "Design Studio" by name or for follow-ups on the same task. Generic design requests, mentions and attachments alone do not count. Compare drafts, inspect revisions and attach elements to chat.',
    inputSchema: z.strictObject({ revision: revision.optional() }), annotations,
    _meta: { ui: { resourceUri }, "openai/ui": { entrypoints: [{ type: "thread" }] } },
  }, args => list(args.revision));
  server.registerTool("design_studio_refresh", {
    description: "Reload the draft catalog.", inputSchema: empty, annotations, _meta: appOnly,
  }, () => list());
  server.registerTool("design_studio_preview", {
    description: "Read one revision for an isolated preview.", annotations, _meta: appOnly,
    inputSchema: revision,
  }, ref => {
    try {
      return { content: [], structuredContent: { html: preview(root, ref) } };
    } catch {
      return failure("Cannot preview this revision. Refresh the list and check that the file is readable and at most 1 MiB.");
    }
  });

  const metadata = {
    ui: {
      availableDisplayModes: ["inline", "fullscreen"] as ("inline" | "fullscreen")[],
      csp: { connectDomains: [], resourceDomains: ["https://cdn.jsdelivr.net"] },
    },
  };
  registerAppResource(server, "Design Studio", resourceUri, { _meta: metadata }, async () => ({
    contents: [{ uri: resourceUri, mimeType: RESOURCE_MIME_TYPE, text: await panelHtml(), _meta: metadata }],
  }));
  return server;
}
