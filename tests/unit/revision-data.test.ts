import { describe, expect, test } from "bun:test";
import { buildGraph } from "../../src/canvas/graph/build";
import { UnreadReplies } from "../../src/canvas/unread";
import { checkLabel, versionInfo } from "../../src/canvas/workspace/version-info";
import { type ChatMessage, readChatMessage, readChatState } from "../../src/shared/chat";

const nodes = (meta: object, versions: number[], metaError: string | null = null) =>
  buildGraph([{ target: "home", drafts: [{ target: "home", id: "a", meta, metaError, versions, versionHashes: {} }] }]);

describe("version change notes and check results", () => {
  test("reads change and check from meta.versions; absent fields leave old meta valid", () => {
    const [v1, v2, v3] = nodes({
      versions: {
        v1: {},
        v2: { parent: { draft: "a", version: 1 }, change: "  Trend rebuilt\n with ECharts  ", check: { status: "passed", at: "2026-12-20T22:58:00Z", summary: "1440x900 dark: no page errors" } },
        v3: { parent: { draft: "a", version: 2 }, change: "Legend under the chart", check: { status: "pending" } },
      },
    }, [1, 2, 3]);
    expect(versionInfo(v1!)).toEqual({ change: "", check: null });
    expect(versionInfo(v2!)).toEqual({ change: "Trend rebuilt with ECharts", check: { status: "passed", at: "2026-12-20T22:58:00Z", summary: "1440x900 dark: no page errors" } });
    expect(versionInfo(v3!)).toEqual({ change: "Legend under the chart", check: { status: "pending", at: "", summary: "" } });
    expect(checkLabel(versionInfo(v3!).check)).toBe("Checks pending");
    // The parent links are unaffected by the extra fields.
    expect(v3!.parentKey).toBe("home/a/v2");
  });

  test("ignores malformed values and the legacy `note` field", () => {
    const [v1, v2] = nodes({ versions: { v1: { note: "not a change", check: { status: "ok" } }, v2: { change: 7, check: "passed" } } }, [1, 2]);
    expect(versionInfo(v1!)).toEqual({ change: "", check: null });
    expect(versionInfo(v2!)).toEqual({ change: "", check: null });
    const [broken] = nodes({ versions: { v1: { change: "x" } } }, [1], "meta.json is not valid JSON");
    expect(versionInfo(broken!)).toEqual({ change: "", check: null });
  });
});

describe("agent messages linked to a revision", () => {
  const base = { id: "agent-0001", from: "agent", text: "Wrote v7, checks pending.", at: 5, replyTo: "user-00001" };

  test("keeps a valid revision on an agent message", () => {
    expect(readChatMessage({ ...base, revision: { target: "dashboard", draft: "console", version: 7 } })?.revision).toEqual({ target: "dashboard", draft: "console", version: 7 });
    expect(readChatState({ transport: "channel", messages: [{ ...base, revision: { target: "dashboard", draft: "console", version: 7 } }] }).messages[0]?.revision?.version).toBe(7);
  });

  test("drops incomplete, unsafe or user-side revisions", () => {
    expect(readChatMessage({ ...base, revision: { target: "dashboard", draft: "console" } })?.revision).toBeUndefined();
    expect(readChatMessage({ ...base, revision: { target: "../x", draft: "console", version: 1 } })?.revision).toBeUndefined();
    expect(readChatMessage({ ...base, revision: { target: "dashboard", draft: "console", version: 0 } })?.revision).toBeUndefined();
    expect(readChatMessage({ ...base, from: "user", revision: { target: "dashboard", draft: "console", version: 7 } })?.revision).toBeUndefined();
  });
});

describe("unread agent replies", () => {
  const agent = (id: string): ChatMessage => ({ id, from: "agent", text: id, at: 1 });

  test("a live reply is unread only while the chat is out of sight", () => {
    const unread = new UnreadReplies();
    expect(unread.receive(agent("reply-0001"), true, true)).toBe(false);
    expect(unread.receive(agent("reply-0002"), true, false)).toBe(true);
    expect(unread.receive(agent("reply-0003"), true, false)).toBe(true);
    expect(unread.count).toBe(2);
    expect(unread.latest?.id).toBe("reply-0003");
    unread.markRead("reply-0003");
    expect(unread.isUnread("reply-0003")).toBe(false);
    expect(unread.latest?.id).toBe("reply-0002");
    unread.markAllRead();
    expect(unread.count).toBe(0);
  });

  test("history and repeats never become unread; user messages are ignored", () => {
    const unread = new UnreadReplies();
    expect(unread.receive(agent("reply-0001"), false, false)).toBe(false);
    expect(unread.receive(agent("reply-0001"), true, false)).toBe(false);
    expect(unread.receive({ ...agent("user-0001"), from: "user" }, true, false)).toBe(false);
    expect(unread.count).toBe(0);
  });
});
