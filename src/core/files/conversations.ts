/**
 * Conversation capture parsing (TE-0697): pasted chat text, one .eml, or an
 * .mbox file → the Markdown turns a conversation node keeps beside its
 * document file. Header and body handling cover the plain cases only —
 * folded headers, RFC-2047 encoded words, quoted-printable and base64
 * bodies, multipart/* parts (the first text/plain wins), `From ` mbox
 * separators. Threading joins messages on Message-ID/References/
 * In-Reply-To and falls back to the normalized Subject, so an .mbox of
 * unrelated mails still splits into one conversation per thread.
 */

export interface MailAddress {
  /** display name, "" when the header carries none */
  name: string;
  address: string;
}

export interface MailMessage {
  from?: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  date?: string;
  message_id?: string;
  /** Message-IDs this mail answers — References plus In-Reply-To */
  refs: string[];
  /** decoded text/plain body */
  body: string;
}

// ---------- headers ----------

const ENCODED_WORD = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g;

/** RFC-2047 `=?charset?B|Q?…?=` words → text. Charsets pass through as utf-8. */
export function decodeRfc2047(s: string): string {
  return s.replace(ENCODED_WORD, (_m, _cs, enc, body: string) => {
    try {
      if (enc.toUpperCase() === "B") return Buffer.from(body.trim(), "base64").toString("utf8");
      // Q encoding: _ is a space, =XX is a byte
      const bytes: number[] = [];
      for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (c === "_") bytes.push(0x20);
        else if (c === "=" && i + 2 < body.length) {
          bytes.push(parseInt(body.slice(i + 1, i + 3), 16));
          i += 2;
        } else bytes.push(c.charCodeAt(0));
      }
      return Buffer.from(bytes).toString("utf8");
    } catch {
      return body;
    }
  });
}

/** Raw header block → name → unfolded values (keeps repeats like Received). */
export function unfoldHeaders(head: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let name = "";
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && name) {
      const vals = out.get(name);
      if (vals) vals[vals.length - 1] += ` ${line.trim()}`;
      continue;
    }
    const m = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
    if (!m) {
      name = "";
      continue;
    }
    name = m[1].toLowerCase();
    const vals = out.get(name) ?? [];
    vals.push(m[2].trim());
    out.set(name, vals);
  }
  return out;
}

const ADDR_SPLIT = /,(?=(?:[^"]*"[^"]*")*[^"]*$)/;

/** `Name <a@b>, "C, D" <c@d>, e@f` → one entry per address. */
export function parseAddressList(v: string | undefined): MailAddress[] {
  if (!v?.trim()) return [];
  return v
    .split(ADDR_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(part);
      if (m) {
        const name = decodeRfc2047(m[1].trim().replace(/^"|"$/g, ""));
        return { name, address: m[2].toLowerCase() };
      }
      const bare = /^([^<>\s]+@[^<>\s]+)$/.exec(part);
      if (bare) return { name: "", address: bare[1].toLowerCase() };
      // no @ — keep the display name so a chat-style header still resolves
      return { name: decodeRfc2047(part.replace(/^"|"$/g, "")), address: "" };
    });
}

// ---------- body decoding ----------

function decodeQuotedPrintable(s: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "=" && i + 2 < s.length) {
      const hex = s.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
      if (hex[0] === "\r" || hex[0] === "\n") {
        // soft line break — swallow the newline too
        i += hex[0] === "\r" && s[i + 3] === "\n" ? 3 : 2;
        continue;
      }
    }
    bytes.push(c.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeBody(body: string, cte: string | undefined): string {
  const enc = (cte ?? "").trim().toLowerCase();
  if (enc === "quoted-printable") return decodeQuotedPrintable(body);
  if (enc === "base64") {
    try {
      return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {
      return body;
    }
  }
  return body;
}

interface MimePart {
  headers: Map<string, string[]>;
  body: string;
}

/** Split `text` at the first blank line into a header block and a body. */
function headAndBody(text: string): { head: string; body: string } {
  const rn = text.indexOf("\r\n\r\n");
  const nn = text.indexOf("\n\n");
  const cut = rn !== -1 && (nn === -1 || rn <= nn) ? rn + 4 : nn !== -1 ? nn + 2 : -1;
  return cut === -1 ? { head: text, body: "" } : { head: text.slice(0, cut), body: text.slice(cut) };
}

function splitParts(body: string, boundary: string): MimePart[] {
  const esc = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `--boundary(--)?` on its own line; the capture marks the closing separator
  const re = new RegExp(`\\r?\\n--${esc}(--)?[ \t]*\\r?\\n`, "g");
  // split keeps the captures: [preamble, close?, part, close?, part, …, epilogue]
  // the leading \n makes a boundary at offset 0 match like every other one
  const chunks = `\n${body}`.split(re);
  const parts: MimePart[] = [];
  for (let i = 2; i < chunks.length; i += 2) {
    if (chunks[i - 1] === "--") break; // after the closing boundary = epilogue
    const { head, body: b } = headAndBody(chunks[i]);
    parts.push({ headers: unfoldHeaders(head), body: b });
  }
  return parts;
}

const headerFirst = (h: Map<string, string[]>, name: string) => h.get(name)?.[0];

/** First text/plain part of a message tree; falls back to the raw body. */
function plainTextOf(headers: Map<string, string[]>, body: string): { body: string; cte?: string } {
  const type = (headerFirst(headers, "content-type") ?? "").toLowerCase();
  const cte = headerFirst(headers, "content-transfer-encoding");
  const boundary = /boundary="?([^";]+)"?/i.exec(headerFirst(headers, "content-type") ?? "")?.[1];
  if (type.startsWith("multipart/") && boundary) {
    const parts = splitParts(body, boundary);
    let html: { body: string; cte?: string } | undefined;
    for (const p of parts) {
      const pt = (headerFirst(p.headers, "content-type") ?? "").toLowerCase();
      if (pt.startsWith("multipart/")) {
        const nested = plainTextOf(p.headers, p.body);
        if (nested.body.trim()) return nested;
      } else if (pt.includes("text/plain") || pt === "") {
        return { body: decodeBody(p.body, headerFirst(p.headers, "content-transfer-encoding")) };
      } else if (pt.includes("text/html") && html === undefined) {
        html = { body: decodeBody(p.body, headerFirst(p.headers, "content-transfer-encoding")) };
      }
    }
    if (html) return html;
    return { body: "" };
  }
  if (type.includes("text/html")) {
    // tags out — a conversation transcript keeps words, not markup
    const text = decodeBody(body, cte)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p\s*>/gi, "\n\n")
      .replace(/<[^>]+>/g, "");
    return { body: text };
  }
  return { body: decodeBody(body, cte) };
}

// ---------- one message ----------

const REF_ID = /<([^<>\s]+)>/g;

/** Parse one RFC-822 message (headers + blank line + body). */
export function parseEml(text: string): MailMessage {
  const { head, body } = headAndBody(text);
  const headers = unfoldHeaders(head);
  const plain = plainTextOf(headers, body);
  const refs = [
    ...(headerFirst(headers, "references") ?? "").matchAll(REF_ID),
    ...(headerFirst(headers, "in-reply-to") ?? "").matchAll(REF_ID),
  ].map((m) => m[1]);
  return {
    from: parseAddressList(headerFirst(headers, "from"))[0],
    to: parseAddressList(headerFirst(headers, "to")),
    cc: parseAddressList(headerFirst(headers, "cc")),
    subject: decodeRfc2047(headerFirst(headers, "subject") ?? "").trim(),
    date: headerFirst(headers, "date"),
    message_id: [...(headerFirst(headers, "message-id") ?? "").matchAll(REF_ID)][0]?.[1],
    refs,
    body: plain.body.trim(),
  };
}

/** Does this text start with mail headers (From: and one of To/Cc/Subject/Date)? */
export function looksLikeEml(text: string): boolean {
  const head = text.slice(0, 4096);
  const headers = unfoldHeaders(head.split(/\r?\n\r?\n/)[0]);
  return headers.has("from") && (headers.has("to") || headers.has("cc") || headers.has("subject") || headers.has("date"));
}

// ---------- mbox ----------

/** Split an mbox into raw messages — `From ` lines are the separators. */
export function splitMbox(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^From \S/.test(line)) {
      if (cur.length) out.push(cur.join("\n"));
      cur = [];
      continue;
    }
    // >-escaping: ">From " inside a body is quoted text, not a separator
    cur.push(line.replace(/^>(?=>*From )/, ""));
  }
  if (cur.length) out.push(cur.join("\n"));
  return out.filter((m) => m.trim());
}

const SUBJECT_PREFIX = /^\s*(?:(?:re|fw|fwd|aw|sv|vs)\s*(?:\[\d+\])?\s*:\s*|\[[^\]]+\]\s*)+/i;

/** Thread key — the subject minus reply/forward prefixes and [list tags]. */
export function threadSubject(subject: string): string {
  return decodeRfc2047(subject).replace(SUBJECT_PREFIX, "").trim().toLowerCase();
}

/**
 * Group mbox messages into threads: direct Message-ID links first, then a
 * shared normalized subject merges the rest. Each thread comes out ordered
 * by Date header.
 */
export function mboxThreads(text: string): MailMessage[][] {
  const msgs = splitMbox(text).map(parseEml);
  const parent = msgs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const join2 = (a: number, b: number) => {
    parent[find(a)] = find(b);
  };
  const byId = new Map<string, number>();
  msgs.forEach((m, i) => {
    if (m.message_id) byId.set(m.message_id, i);
  });
  msgs.forEach((m, i) => {
    for (const r of m.refs) {
      const j = byId.get(r);
      if (j !== undefined) join2(i, j);
    }
  });
  const bySubject = new Map<string, number>();
  msgs.forEach((m, i) => {
    const key = threadSubject(m.subject);
    if (!key) return;
    const j = bySubject.get(key);
    if (j === undefined) bySubject.set(key, i);
    else join2(i, j);
  });
  const groups = new Map<number, MailMessage[]>();
  msgs.forEach((m, i) => {
    const root = find(i);
    const g = groups.get(root) ?? [];
    g.push(m);
    groups.set(root, g);
  });
  const dateMs = (m: MailMessage) => Date.parse(m.date ?? "") || 0;
  return [...groups.values()].map((g) => g.sort((a, b) => dateMs(a) - dateMs(b)));
}

// ---------- transcript + node text ----------

const turnHead = (a: MailAddress | undefined, date: string | undefined): string => {
  const who = a === undefined ? "unknown" : a.name ? `${a.name}${a.address ? ` <${a.address}>` : ""}` : a.address;
  return `## human — ${who}${date ? ` — ${date}` : ""}`;
};

/** One thread → transcript Markdown: each mail a `## human` turn like a chat export. */
export function mailTranscript(thread: MailMessage[]): string {
  return thread.map((m) => `${turnHead(m.from, m.date)}\n\n${m.body}\n`).join("\n");
}

/** Every address a mail names — From, To and Cc, deduped by address/name. */
export function mailParticipants(m: MailMessage): MailAddress[] {
  const seen = new Set<string>();
  const out: MailAddress[] = [];
  for (const a of [m.from, ...m.to, ...m.cc]) {
    if (!a) continue;
    const key = (a.address || a.name).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

/** A title for the node: the thread subject, else the first body line, trimmed. */
export function conversationTitle(thread: MailMessage[], fallback: string): string {
  const subj = thread.map((m) => m.subject).find((s) => s?.trim());
  const base = subj ?? thread.map((m) => m.body.split("\n").find((l) => l.trim())?.trim()).find(Boolean) ?? fallback;
  return base.length > 80 ? `${base.slice(0, 77)}…` : base;
}
