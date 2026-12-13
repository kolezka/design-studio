import { expect, test } from "bun:test";
import { chooseEntry, type VariantEntry } from "../../src/canvas/workspace/model";
import { WorkspaceStore } from "../../src/canvas/workspace/store";

const variant = (key: string, createdAt: number): VariantEntry => ({ key, name: key, legacy: false, views: [], createdAt });

test("after finishing the last viewed variant, resume the previous unfinished visit before any newer unvisited design", () => {
  const storage = new Map<string, string>();
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
  } });
  try {
    const store = new WorkspaceStore("", "/design-one");
    const variants = [variant("variant:a", 1), variant("variant:b", 2), variant("variant:c", 3)];
    store.rememberViewed("variant:a");
    store.rememberViewed("variant:b");
    const done = new Set(["variant:b"]);
    const reenter = (root: string) => chooseEntry(variants, done, new WorkspaceStore("", root).lastViewed());
    expect(reenter("/design-one")).toEqual({ screen: "editor", variant: "variant:a" });
    expect(reenter("/design-two")).toEqual({ screen: "editor", variant: "variant:c" });
  } finally {
    if (old) Object.defineProperty(globalThis, "localStorage", old);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
