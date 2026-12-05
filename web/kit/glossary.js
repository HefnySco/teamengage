// The pack glossary store, moved out of app.js: one STE sentence per tool
// word the UI shows. A shared module store like the domain colours — the
// glossary page lists it and the chips read their tooltip off it;
// refetched on each socket resync.
import { useEffect, useState } from "preact/hooks";
import { api } from "./net.js";
import { onEvent } from "./events.js";

let glossaryEntries = [];
const glossaryListeners = new Set();
export const refreshGlossary = () =>
  api("/api/glossary")
    .then((r) => {
      glossaryEntries = Object.entries(r.packs ?? {}).flatMap(([pack, list]) =>
        (list ?? []).map((e) => ({ ...e, pack })),
      );
      glossaryListeners.forEach((f) => f(glossaryEntries));
    })
    .catch(() => {});
void refreshGlossary();
onEvent((m) => {
  if (m.kind === "socket_sync") refreshGlossary();
});
export const glossText = (word) => glossaryEntries.find((e) => e.word === word)?.text;
export function useGlossary() {
  const [rows, setRows] = useState(glossaryEntries);
  useEffect(() => {
    glossaryListeners.add(setRows);
    return () => glossaryListeners.delete(setRows);
  }, []);
  return rows;
}
