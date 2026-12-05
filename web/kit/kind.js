// The item-kind icons, moved out of app.js: one glyph in front of every
// item id — plan (epic), discussion, idea, feature, bug (a task tagged
// #bug) or task. KIND_MARK_SVG is the same glyph set as inline-svg markup
// for embedding inside mermaid's HTML node labels — the graph view swaps
// mermaid's text markers for it after render.
import * as pack from "../pack.js";
import { glyph } from "../page-tools.js";
import { html } from "./html.js";
import { glossText } from "./glossary.js";

export const problemTypeId = () => pack.types().find((t) => pack.typeFlag(t, "problem"));
// a problem-type item or a task tagged #bug — the same rule the graph
// renderer uses (src/core/mermaid/mermaid.ts itemKind)
export const isProblemMeta = (type, domains) => pack.typeFlag(type, "problem") || (domains ?? []).includes(problemTypeId());
// the kind an item is shown as: plan (epic), discussion, idea, feature,
// bug (a task tagged #bug) or task. Works on both shapes — item pages carry
// meta.type/meta.domains, index rows carry type/domains.
export const itemKind = (i) => {
  const meta = i?.meta ?? i ?? {};
  const t = meta.type;
  if (isProblemMeta(t, meta.domains)) return pack.typeKind(problemTypeId());
  return pack.typeKind(t) ?? pack.typeKind(pack.primaryIds("types").task);
};

const BUG_PATHS = [
  "M4.355.522a.5.5 0 0 1 .623.333l.291.956A4.992 4.992 0 0 1 8 1c1.007 0 1.946.298 2.731.811l.29-.956a.5.5 0 0 1 .957.29l-.41 1.352A4.985 4.985 0 0 1 13 6h.5a.5.5 0 0 0 .5-.5V5a.5.5 0 0 1 1 0v.5A1.5 1.5 0 0 1 13.5 7H13v1h1.5a.5.5 0 0 1 0 1H13v1h.5a1.5 1.5 0 0 1 1.5 1.5v.5a.5.5 0 1 1-1 0v-.5a.5.5 0 0 0-.5-.5H13a5 5 0 0 1-10 0h-.5a.5.5 0 0 0-.5.5v.5a.5.5 0 1 1-1 0v-.5A1.5 1.5 0 0 1 2.5 10H3V9H1.5a.5.5 0 0 1 0-1H3V7h-.5A1.5 1.5 0 0 1 1 5.5V5a.5.5 0 0 1 1 0v.5a.5.5 0 0 0 .5.5H3c0-1.364.547-2.601 1.432-3.503l-.41-1.352a.5.5 0 0 1 .333-.623zM4 7v4a4 4 0 0 0 3.5 3.97V7H4zm4.5 0v7.97A4 4 0 0 0 12 11V7H8.5zM12 6a3.988 3.988 0 0 0-1.334-2.982A3.983 3.983 0 0 0 8 2a3.983 3.983 0 0 0-2.667 1.018A3.988 3.988 0 0 0 4 6h8z",
];
export const BugIcon = () => glyph(BUG_PATHS);
const DOC_PATHS = [
  "M5.5 7a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1h-5zM5 9.5a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 0 1h-5a.5.5 0 0 1-.5-.5zm0 2a.5.5 0 0 1 .5-.5h2a.5.5 0 0 1 0 1h-2a.5.5 0 0 1-.5-.5z",
  "M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2zM9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5v2z",
];
export const DocIcon = () => glyph(DOC_PATHS);
// the plan glyph is a hierarchy tree (bootstrap diagram-3): one box on top,
// three below. The graph shows the same shape — the graph view swaps
// mermaid's 📋 text marker for this icon after render (KIND_MARK_SVG).
const PLAN_PATHS = [
  "M6 3.5A1.5 1.5 0 0 1 7.5 2h1A1.5 1.5 0 0 1 10 3.5v1A1.5 1.5 0 0 1 8.5 6v1H14a.5.5 0 0 1 .5.5v1a.5.5 0 0 1-1 0V8h-5v.5a.5.5 0 0 1-1 0V8h-5v.5a.5.5 0 0 1-1 0v-1A.5.5 0 0 1 2 7h5.5V6A1.5 1.5 0 0 1 6 4.5v-1zM8.5 5a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5h-1a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1zM0 11.5A1.5 1.5 0 0 1 1.5 10h1A1.5 1.5 0 0 1 4 11.5v1A1.5 1.5 0 0 1 2.5 14h-1A1.5 1.5 0 0 1 0 12.5v-1zm1.5-.5a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5h-1zm4.5.5A1.5 1.5 0 0 1 7.5 10h1a1.5 1.5 0 0 1 1.5 1.5v1A1.5 1.5 0 0 1 8.5 14h-1A1.5 1.5 0 0 1 6 12.5v-1zm1.5-.5a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5h-1zm4.5.5a1.5 1.5 0 0 1 1.5-1.5h1a1.5 1.5 0 0 1 1.5 1.5v1a1.5 1.5 0 0 1-1.5 1.5h-1a1.5 1.5 0 0 1-1.5-1.5v-1zm1.5-.5a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5h-1z",
];
export const PlanIcon = () => glyph(PLAN_PATHS);

const CHAT_PATHS = [
  "M14 1a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4.414A2 2 0 0 0 3 11.586l-2 2V2a1 1 0 0 1 1-1h12zM2 0a2 2 0 0 0-2 2v12.793a.5.5 0 0 0 .854.353l2.853-2.853A1 1 0 0 1 4.414 12H14a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2H2z",
  "M3 3.5a.5.5 0 0 1 .5-.5h9a.5.5 0 0 1 0 1h-9a.5.5 0 0 1-.5-.5zM3 6a.5.5 0 0 1 .5-.5h9a.5.5 0 0 1 0 1h-9A.5.5 0 0 1 3 6zm0 2.5a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 0 1h-5a.5.5 0 0 1-.5-.5z",
];
export const ChatIcon = () => glyph(CHAT_PATHS);
const STARS_PATHS = [
  "M7.657 6.247c.11-.33.576-.33.686 0l.645 1.937a2.89 2.89 0 0 0 1.829 1.828l1.936.645c.33.11.33.576 0 .686l-1.937.645a2.89 2.89 0 0 0-1.828 1.829l-.645 1.936a.361.361 0 0 1-.686 0l-.645-1.937a2.89 2.89 0 0 0-1.828-1.828l-1.937-.645a.361.361 0 0 1 0-.686l1.937-.645a2.89 2.89 0 0 0 1.828-1.828l.645-1.937zM3.794 1.148a.217.217 0 0 1 .412 0l.387 1.162c.173.518.579.924 1.097 1.097l1.162.387a.217.217 0 0 1 0 .412l-1.162.387A1.734 1.734 0 0 0 4.593 5.69l-.387 1.162a.217.217 0 0 1-.412 0L3.407 5.69A1.734 1.734 0 0 0 2.31 4.593l-1.162-.387a.217.217 0 0 1 0-.412l1.162-.387A1.734 1.734 0 0 0 3.407 2.31l.387-1.162zM10.863.099a.145.145 0 0 1 .274 0l.258.774c.115.346.386.617.732.732l.774.258a.145.145 0 0 1 0 .274l-.774.258a1.156 1.156 0 0 0-.732.732l-.258.774a.145.145 0 0 1-.274 0l-.258-.774a1.156 1.156 0 0 0-.732-.732L9.1 2.137a.145.145 0 0 1 0-.274l.774-.258c.346-.115.617-.386.732-.732L10.863.1z",
];
export const StarsIcon = () => glyph(STARS_PATHS);
const BULB_PATHS = [
  "M2 6a6 6 0 1 1 10.174 4.31c-.203.196-.359.4-.453.619l-.762 1.769A.5.5 0 0 1 10.5 13h-5a.5.5 0 0 1-.46-.302l-.761-1.77a1.9 1.9 0 0 0-.453-.618A5.98 5.98 0 0 1 2 6m3 8.5a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 0 1l-.224.447a1 1 0 0 1-.894.553H6.618a1 1 0 0 1-.894-.553L5.5 15a.5.5 0 0 1-.5-.5",
];
export const BulbIcon = () => glyph(BULB_PATHS);

const KIND_ICON = { bug: BugIcon, task: DocIcon, plan: PlanIcon, idea: BulbIcon, discuss: ChatIcon, feature: StarsIcon };
export const ItemKindIcon = ({ i }) => {
  const k = itemKind(i);
  const Ico = KIND_ICON[k] ?? DocIcon;
  // the pack's display data: label + note + glossary text, the kind's own
  // colour token for the icon tint
  const tip = [
    isProblemMeta(i?.type, i?.domains) ? `${pack.typeLabel(i?.type)} tagged #${problemTypeId()}` : pack.typeLabel(i?.type),
    pack.typeOf(i?.type)?.note,
    glossText(i?.type),
  ].filter(Boolean).join("\n");
  return html`<span class="kind-ico flex-shrink-0 ${pack.typeTint(pack.typeForKind(k))}" title=${tip}><${Ico} /></span>`;
};

// inline-svg markup of a glyph, for embedding inside mermaid's HTML node
// labels — sized in em so it follows the label's font size. The inline
// fill+stroke win over mermaid's `.node path { fill: dark; stroke: grey }`
// rule — currentColor then resolves to the label's own text colour
const svgMark = (paths) =>
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" style="width:1em;height:1em;vertical-align:-0.125em">' +
  paths.map((d) => '<path style="fill:currentColor;stroke:none" d="' + d + '"/>').join("") +
  "</svg>";
// the graph's text markers (mermaid.ts KIND_MARK) → the same glyph the item
// rows show, so the graph and the item pages draw one icon set
export const KIND_MARK_SVG = {
  "📄": svgMark(DOC_PATHS),
  "📋": svgMark(PLAN_PATHS),
  "💡": svgMark(BULB_PATHS),
  "💬": svgMark(CHAT_PATHS),
  "✨": svgMark(STARS_PATHS),
  "🐞": svgMark(BUG_PATHS),
};
