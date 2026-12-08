// Sends prompts from the canvas to the agent session and reads the chat so far.
import { type ChatState, type PromptRequest, readChatState, type Transport } from "../shared/chat";
import { isRecord } from "../shared/guards";

export type SendResult = { ok: true; transport: Transport } | { ok: false; error: string };

export class Session {
  constructor(private readonly token: string) {}

  /** The transport and the messages so far. Relative URLs, so it works under the DSH prefix. */
  async state(): Promise<ChatState> {
    try {
      const response = await fetch("api/chat", { cache: "no-store", headers: { "x-design-studio-token": this.token } });
      return response.ok ? readChatState(await response.json()) : { transport: null, messages: [] };
    } catch {
      return { transport: null, messages: [] };
    }
  }

  async send(prompt: PromptRequest): Promise<SendResult> {
    try {
      const response = await fetch("api/prompt", {
        method: "POST",
        headers: { "content-type": "application/json", "x-design-studio-token": this.token },
        body: JSON.stringify(prompt),
      });
      const body: unknown = await response.json().catch(() => null);
      if (response.ok && isRecord(body) && body.ok === true) {
        return { ok: true, transport: body.transport === "dsh" ? "dsh" : "channel" };
      }
      const error = isRecord(body) && typeof body.error === "string" ? body.error : `The canvas could not send it (HTTP ${response.status}).`;
      return { ok: false, error };
    } catch {
      return { ok: false, error: "The canvas server is not answering." };
    }
  }
}
