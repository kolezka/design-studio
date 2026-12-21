// Turns a chat message and the action the user picked into the prompt the agent gets.
import type { PromptContext } from "../../shared/chat";
import type { VersionNode } from "../graph/types";
import type { PreviewSettings } from "../header";
import { requestText, type Selection } from "../request";

/**
 * What the next message asks for. Null means a plain refinement or project question.
 * Everything the prompt depends on is fixed here, so a retry cannot change its meaning.
 */
export type Intent =
  | { kind: "new-variant"; first: boolean }
  /** `from` pins a revision picked on a card; without it the fork follows the revision on show. */
  | { kind: "fork"; from?: VersionNode }
  | { kind: "restore"; version: number }
  | null;

/** Captured when the user presses Send, so a retry repeats the same action. */
export interface Captured {
  node: VersionNode | undefined;
  selection: Selection | null;
  intent: Intent;
  /** The preview shown at capture time; absent where the page has no preview controls. */
  preview?: PreviewSettings;
}

export interface Prompt {
  text: string;
  context: PromptContext;
}

/** Null when the action needs a view and none was captured. */
export function buildPrompt(captured: Captured, description: string): Prompt | null {
  const prompt = buildBody(captured, description);
  const { preview } = captured;
  if (!prompt || !preview) return prompt;
  // Generated first, so nothing the user selected or typed can stand in for it.
  return { context: prompt.context, text: `Canvas preview: ${preview.width}x${preview.height}, ${preview.theme}\n${prompt.text}` };
}

export function buildBody({ node: captured, selection, intent }: Captured, description: string): Prompt | null {
  const node = intent?.kind === "fork" && intent.from ? intent.from : captured;
  if (intent?.kind === "new-variant" || !node) {
    if (intent && intent.kind !== "new-variant") return null;
    return { context: { scope: "project" }, text: projectText(intent, description) };
  }
  const context = { target: node.target, draft: node.id, version: node.version };
  const draft = `${node.target}/${node.id}`;
  if (intent?.kind === "restore") {
    return {
      context,
      text: [
        // The number is left to the agent: by the time it writes, the next one may be taken.
        `Please restore design draft ${draft}: add a new revision, using the next free version number when you write it, with the content of v${intent.version}, unchanged.`,
        "Do not edit any existing file; earlier revisions stay as they are.",
        `Note: ${description}`,
      ].join("\n"),
    };
  }
  if (intent?.kind === "fork") {
    // A legacy draft has no variant name to point at; its revision is the only link.
    const link = `"versions": {"v1": {"parent": {"draft": "${node.id}", "version": ${node.version}}}}`;
    const meta = node.variant ? `a new "variant" name, "variantParent": "${node.variant}" and ${link}` : `a new "variant" name and ${link}`;
    return {
      context,
      text: [
        `Please fork design draft ${draft} (v${node.version}) into a new variant: a new draft folder in ${node.target} whose v1 starts from this revision.`,
        `In its meta.json set ${meta}.`,
        `Leave ${draft} and its revisions unchanged.`,
        `New direction: ${description}`,
      ].join("\n"),
    };
  }
  return { context, text: requestText(node, selection, description) };
}

function projectText(intent: Intent, description: string): string {
  if (intent?.kind !== "new-variant") return `About this design project (no draft open):\n${description}`;
  const which = intent.first ? "the first variant" : "a new variant";
  return [
    `Please create ${which} of this design project: a new design direction as new drafts, each with "variant" set in meta.json.`,
    "Do not change existing drafts.",
    `Direction: ${description}`,
  ].join("\n");
}
