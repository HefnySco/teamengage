// The kit's one htm binding — same localizedHtml wrap page-tools.js and
// dialogs.js make for themselves; kept here so every kit control renders
// through one html and no kit file imports app.js (app.js renders into
// the DOM at load, which would make the kit untestable).
import { h } from "preact";
import htm from "htm";
import { localizedHtml } from "../i18n.js";

export const html = localizedHtml(htm.bind(h));
