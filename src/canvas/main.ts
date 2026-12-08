// Entry point of the canvas page. The server bundles this file and inlines it after
// a script line that defines `initial`.
import type { CanvasBootstrap } from "../shared/bootstrap";
import { CanvasApp } from "./app";

declare const initial: CanvasBootstrap;

new CanvasApp(initial).start();
