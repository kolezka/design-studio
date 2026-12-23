import { readFileSync } from "node:fs";
import { bundleInlineScript } from "../../src/server/browser-bundle";

export async function panelHtml(): Promise<string> {
  const template = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("./panel.css", import.meta.url), "utf8");
  const script = await bundleInlineScript(new URL("./main.ts", import.meta.url));
  return template.replace("/* STYLES */", () => css).replace("/* SCRIPT */", () => script);
}
