// Which agent replies the user has not seen yet. Kept in this page's memory only: a reload
// starts with everything read, since the history it loads was there before the user arrived.
import type { ChatMessage } from "../shared/chat";

export class UnreadReplies {
  private readonly unread: ChatMessage[] = [];
  private readonly seen = new Set<string>();

  /**
   * Records an agent message. It is unread when it arrived live while the chat was out of
   * sight; a message seen before (history, a repeat over the stream) never becomes unread.
   */
  receive(message: ChatMessage, live: boolean, chatVisible: boolean): boolean {
    if (message.from !== "agent" || this.seen.has(message.id)) return false;
    this.seen.add(message.id);
    if (!live || chatVisible) return false;
    this.unread.push(message);
    return true;
  }

  isUnread(id: string): boolean {
    return this.unread.some((message) => message.id === id);
  }

  get count(): number {
    return this.unread.length;
  }

  /** The newest unread reply, which the collapsed console shows. */
  get latest(): ChatMessage | undefined {
    return this.unread[this.unread.length - 1];
  }

  markRead(id: string): void {
    const index = this.unread.findIndex((message) => message.id === id);
    if (index !== -1) this.unread.splice(index, 1);
  }

  markAllRead(): void {
    this.unread.length = 0;
  }
}
