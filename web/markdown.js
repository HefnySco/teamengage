/**
 * Small markdown → HTML renderer for task files (after the webclient's
 * js_markdownLite). Dependency-free; covers what task files use: headings,
 * paragraphs, bold/italic, inline + fenced code, ordered/unordered lists,
 * `- [ ]` checklists, tables, blockquotes, `---` rules, links, and item ids
 * (GL-0019) as links to the item page.
 *
 * Everything is HTML-escaped first, so a task file cannot inject markup or
 * script into the page; only http(s) links become anchors.
 */

const escapeHtml = (t) =>
  t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// A `ws:ID` arm first so `ironfield:IR-0004` renders as one unit: valid
// refs (ws shape src/core/model/refs.ts NAME_RE, id shape the local \d{4}
// rule) become workspace-switching links; a bad ws or bad id shape stays
// plain text — the candidate arm already consumed it, so the id never
// degrades into a local item link. The second arm is the bare local id.
// `&` and `;` stay out of the ws token — the text is already escaped, so
// they mark entity boundaries (&quot;, &amp;) that must not join a ref. The
// bare-id arm never fires right after a colon: `ws;:IR-0004` is a bad ref
// that stays plain, not an id that falls back to a local link.
const ITEM_REF_RE = /\b([^\s:()[\]<>"'&;]+):([A-Za-z0-9][A-Za-z0-9-]*)|(?<!:)\b([A-Z][A-Z0-9]*-\d{4})\b/g;
const WS_NAME_SHAPE = /^[a-z][a-z0-9_-]*$/;
const WS_ID_SHAPE = /^[A-Z][A-Z0-9]*-\d{4}$/;
const FOLDER_REF_RE = /\bfolder:(f-[a-z0-9]{10})\b/gi;

const noFolder = () => undefined;
let resolveFolderRef = noFolder;

/** Install the lookup markdown rendering uses for `folder:<id>` references. */
export function setFolderRefResolver(resolve) {
  resolveFolderRef = typeof resolve === "function" ? resolve : noFolder;
}

/**
 * Build the folder lookup from GET /api/folders' sets. Paths derive from the
 * current id/name/parent rows, so a rename or move changes the next render
 * while the reference keeps its stable id.
 */
export function folderRefResolverFromSets(sets) {
  const nodes = new Map();
  for (const set of sets ?? []) {
    const { folders: folderRows } = set;
    for (const folder of folderRows ?? []) {
      nodes.set(String(folder.id).toLowerCase(), {
        id: String(folder.id).toLowerCase(),
        name: String(folder.name ?? folder.id),
        parent: folder.parent === undefined ? undefined : String(folder.parent).toLowerCase(),
      });
    }
  }
  const cache = new Map();
  const pathOf = (node, seen = new Set()) => {
    const hit = cache.get(node.id);
    if (hit !== undefined) return hit;
    if (node.parent === undefined || seen.has(node.id)) return node.name;
    const parent = nodes.get(node.parent);
    const path = parent === undefined ? node.name : `${pathOf(parent, new Set([...seen, node.id]))}/${node.name}`;
    cache.set(node.id, path);
    return path;
  };
  return (id) => {
    const node = nodes.get(String(id).toLowerCase());
    return node === undefined ? undefined : { id: node.id, path: pathOf(node) };
  };
}

// The markdown view owns no data store of its own, so it keeps a small cache
// of /api/folders here. Rendering stays synchronous; the first view can race
// the first fetch, while later renders use the resolved tree. A render after
// the cache is five seconds old refreshes it in the background.
const browserFolderRefs = typeof window !== "undefined" && typeof window.fetch === "function";
let folderRefFetch = null;
let folderRefFetchAt = 0;
const folderRefWorkspace = () => {
  if (!browserFolderRefs) return "";
  const search = new URLSearchParams(window.location.search).get("ws");
  if (search) return search;
  const rawHash = window.location.hash.replace(/^#\/?/, "");
  const hashAt = rawHash.indexOf("?");
  const hash = new URLSearchParams(hashAt < 0 ? "" : rawHash.slice(hashAt + 1)).get("ws");
  if (hash) return hash;
  const port = window.location.port || (window.location.protocol === "https:" ? "443" : "80");
  return window.localStorage.getItem(`te.ws.${port}`) ?? "";
};
const loadFolderRefs = () => {
  if (!browserFolderRefs || folderRefFetch) return;
  folderRefFetchAt = Date.now();
  const ws = folderRefWorkspace();
  const query = ws ? `?ws=${encodeURIComponent(ws)}` : "";
  folderRefFetch = window
    .fetch("/api/folders" + query)
    .then((r) => (r.ok ? r.json() : undefined))
    .then((data) => {
      if (data?.sets) setFolderRefResolver(folderRefResolverFromSets(data.sets));
    })
    .catch(() => {})
    .finally(() => {
      folderRefFetch = null;
    });
};
const ensureFolderRefs = () => {
  if (!browserFolderRefs) return;
  if (resolveFolderRef === noFolder || Date.now() - folderRefFetchAt >= 5_000) loadFolderRefs();
};
ensureFolderRefs();

/** Inline markup on already-escaped text. Code spans are protected first. */
function inline(text) {
  const codes = [];
  let out = text.replace(/`([^`]+)`/g, (_m, c) => {
    codes.push(`<code>${c}</code>`);
    return `\uE000${codes.length - 1}\uE000`;
  });
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) =>
    /^https?:\/\//i.test(href.replace(/&amp;/g, "&"))
      ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : `<span class="md-ref" title="${href}">${label}</span>`,
  );
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, "$1<em>$2</em>");
  out = out.replace(/(^|[^\w])_([^_\s][^_]*)_(?!\w)/g, "$1<em>$2</em>");
  // item ids and folder references → links, but not inside an existing tag or attribute
  out = out.replace(/(<[^>]*>)|([^<]+)/g, (_m, tag, txt) => {
    if (tag) return tag;
    const withFolders = txt.replace(FOLDER_REF_RE, (m, id) => {
      const clean = id.toLowerCase();
      const folder = resolveFolderRef(clean);
      if (folder?.path === undefined) return m;
      return `<a class="folder id" href="#/folder/${clean}" title="${clean}">${escapeHtml(folder.path)}</a>`;
    });
    return withFolders.replace(ITEM_REF_RE, (m, ws, wsId, bareId) => {
      if (bareId !== undefined) return `<a class="item id" href="#/item/${bareId}">${bareId}</a>`;
      if (!WS_NAME_SHAPE.test(ws) || !WS_ID_SHAPE.test(wsId)) return m;
      return `<a class="item id ws" href="/ui?ws=${encodeURIComponent(ws)}#/item/${wsId}">${ws}:${wsId}</a>`;
    });
  });
  return out.replace(/\uE000(\d+)\uE000/g, (_m, i) => codes[Number(i)]);
}

/** One line of markdown (History entries): inline formatting only, escaped. */
export function inlineMarkdown(text) {
  ensureFolderRefs();
  return inline(escapeHtml(String(text ?? "")));
}

/**
 * The body of the last `## <heading>` section of a markdown file (outside
 * code fences), up to the next `## ` heading. Empty string when there is none.
 */
export function sectionBody(md, heading) {
  const re = new RegExp(`^##\\s+${heading}\\s*$`, "i");
  const lines = String(md ?? "").replace(/\r\n/g, "\n").split("\n");
  let fence = false;
  let start = -1;
  const heads = [];
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (fence) return;
    if (/^##\s/.test(l)) heads.push(i);
    if (re.test(l)) start = i;
  });
  if (start === -1) return "";
  const end = heads.find((h) => h > start) ?? lines.length;
  return lines.slice(start + 1, end).join("\n").trim();
}

/**
 * The `## Notes` section of a markdown file (last one, outside code
 * fences), up to the next `## ` heading. Empty string when there is none.
 */
export function notesSection(md) {
  return sectionBody(md, "notes");
}

const splitRow = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

/** Convert a markdown string to HTML safe for dangerouslySetInnerHTML. */
export function markdownToHtml(md) {
  if (md === null || md === undefined) return "";
  ensureFolderRefs();
  const lines = String(md).replace(/\r\n/g, "\n").split("\n");
  const html = [];
  let para = [];
  let list = null; // "ul" | "ol"
  let quote = [];

  const flushPara = () => {
    if (para.length) html.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) html.push(`</${list}>`);
    list = null;
  };
  const flushQuote = () => {
    if (quote.length) html.push(`<blockquote>${markdownToHtml(quote.join("\n"))}</blockquote>`);
    quote = [];
  };
  const flushAll = () => {
    flushPara();
    closeList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();

    // fenced code: everything verbatim until the closing fence
    const fence = line.match(/^(```|~~~)\s*([\w+-]*)/);
    if (fence) {
      flushAll();
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i]);
      const lang = fence[2] ? escapeHtml(fence[2]) : "";
      html.push(
        `<pre${lang ? ` data-lang="${lang}"` : ""}><code${lang ? ` class="lang-${lang}"` : ""}>${escapeHtml(body.join("\n"))}</code></pre>`,
      );
      continue;
    }

    if (line === "") {
      flushAll();
      continue;
    }

    if (line.startsWith(">")) {
      flushPara();
      closeList();
      quote.push(line.replace(/^>\s?/, ""));
      continue;
    }
    flushQuote();

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushPara();
      closeList();
      const n = heading[1].length;
      html.push(`<h${n}>${inline(escapeHtml(heading[2]))}</h${n}>`);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      flushPara();
      closeList();
      html.push("<hr>");
      continue;
    }

    // table: a header row followed by a |---|---| separator
    if (line.startsWith("|") && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1].trim())) {
      flushPara();
      closeList();
      const head = splitRow(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim().startsWith("|"); i++) rows.push(splitRow(lines[i]));
      i--;
      html.push(
        '<div class="md-table"><table class="table table-sm table-bordered"><thead><tr>' +
          head.map((c) => `<th>${inline(escapeHtml(c))}</th>`).join("") +
          "</tr></thead><tbody>" +
          rows.map((r) => `<tr>${r.map((c) => `<td>${inline(escapeHtml(c))}</td>`).join("")}</tr>`).join("") +
          "</tbody></table></div>",
      );
      continue;
    }

    const ul = line.match(/^[-*+]\s+(.*)$/);
    const ol = line.match(/^(?:\d+)[.)]\s+(.*)$/);
    const olStart = ol ? Number(line.match(/^(\d+)/)[1]) : 1;
    if (ul || ol) {
      flushPara();
      const kind = ul ? "ul" : "ol";
      if (list !== kind) {
        closeList();
        // keep the file's numbering when a nested bullet list interrupted it
        html.push(kind === "ol" && olStart > 1 ? `<ol start="${olStart}">` : `<${kind}>`);
        list = kind;
      }
      // nesting is shown by indent, not by nested lists — enough to read
      const indent = Math.min(Math.floor((raw.length - raw.trimStart().length) / 2), 4);
      const style = indent ? ` style="margin-left:${indent * 1.2}rem"` : "";
      let item = (ul ?? ol)[1];
      const box = item.match(/^\[([ xX])\]\s+(.*)$/);
      if (box) {
        const done = box[1] !== " ";
        item = box[2];
        html.push(
          `<li class="md-task"${style}><input type="checkbox" disabled${done ? " checked" : ""}> ${inline(escapeHtml(item))}</li>`,
        );
      } else {
        html.push(`<li${style}>${inline(escapeHtml(item))}</li>`);
      }
      continue;
    }

    // a continuation line of a list item stays with the list
    if (list && /^\s{2,}/.test(raw)) {
      html.push(`<div class="md-cont">${inline(escapeHtml(line))}</div>`);
      continue;
    }
    closeList();
    para.push(escapeHtml(line));
  }
  flushAll();
  return html.join("\n");
}
