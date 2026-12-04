import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// TE-0551 — the shared /api/inbox store in web/app.js: one debounced fetch
// per event burst feeds every subscriber, so a burst of events costs at
// most one /api/inbox request per page, and the nav badge reads the
// counts-only route. jsdom is not a dependency, so this is a source check
// like test/page-*.test.ts; it lives under src/daemon/api because that is
// the task's declared test path.
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "../../../web/app.js"), "utf8");

// `const Name = ` … up to the next top-level `const`/`function` — a loose
// slice big enough for contains-checks on a component (page-refresh.test.ts)
const block = (src: string, name: string) => {
  const start = src.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`${name} not found`);
  const rest = src.slice(start);
  const end = rest.slice(1).search(/\n(?:const [A-Z][A-Za-z]*|function [a-zA-Z])/);
  return end < 0 ? rest : rest.slice(0, end + 1);
};

describe("TE-0551: shared /api/inbox store — one fetch per event burst", () => {
  it("the whole page makes exactly one /api/inbox call, inside the bus", () => {
    const calls = app.match(/api\("\/api\/inbox"\)/g) ?? [];
    expect(calls).toHaveLength(1);
    expect(block(app, "inboxBus")).toContain('api("/api/inbox")');
  });

  it("an event burst collapses into one trailing debounced fetch", () => {
    const bus = block(app, "inboxBus");
    expect(bus).toContain("INBOX_EVENT_MS");
    expect(bus).toContain("INBOX_MAX_WAIT_MS");
    // every event clears the pending timer, so only the last schedules a load
    expect(bus).toContain("clearTimeout(timer)");
    expect(bus).toContain("setTimeout(");
    // a steady stream still refreshes within the max-wait cap
    expect(bus).toMatch(/first \+ INBOX_MAX_WAIT_MS - now/);
    // and only while a page subscribes — the ops floor fetches on demand
    expect(bus).toContain("if (!subs.size) return");
  });

  it("concurrent subscribers share one in-flight request", () => {
    const bus = block(app, "inboxBus");
    expect(bus).toContain("if (!inflight)");
    expect(bus).toContain("return inflight");
  });

  it("the inbox page and the ops floor both read through useInbox()", () => {
    const uses = app.match(/= useInbox\(\)/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(2);
  });
});

describe("TE-0551: badge and findings feed use the small routes", () => {
  it("the nav badge polls /api/inbox/counts and sums plain counts", () => {
    expect(app).toContain('api("/api/inbox/counts")');
    const start = app.indexOf("function refreshInboxBadge");
    const badge = app.slice(start, app.indexOf("\n}", start));
    expect(badge).toContain("?? 0");
    expect(badge).not.toContain(".length");
  });

  it("the findings feed pages /api/findings with kind/severity/q/offset/limit", () => {
    const feed = block(app, "FindingsFeed");
    expect(feed).toContain("/api/findings?");
    expect(feed).toContain("kind=");
    expect(feed).toContain("severity=");
    expect(feed).toContain('p.set("limit"');
    expect(feed).toContain('p.set("offset"');
    // counts drive the filter options — no full list is fetched up front
    expect(feed).toContain("counts?.by_kind");
    expect(feed).toContain("counts?.by_severity");
  });
});

// Behaviour check: run the real inboxBus source with stubbed api/onEvent/DOM
// and count the fetches an event burst causes — the debounce timer is driven
// by vitest fake timers, so a broken timer fails the count, not a string match.
const busStart = app.indexOf("const INBOX_EVENT_MS");
const busEnd = app.indexOf("\n})();", app.indexOf("const inboxBus"));
const busSource = app.slice(busStart, busEnd + "\n})();".length);

type InboxBus = {
  subscribe: (fn: () => void) => () => void;
  reload: () => Promise<unknown>;
};

const makeInboxBus = (apiImpl: (url: string) => Promise<unknown>) => {
  const handlers: Array<() => void> = [];
  const factory = new Function(
    "api",
    "onEvent",
    "addEventListener",
    "document",
    `${busSource}\nreturn inboxBus;`,
  ) as unknown as (
    api: (url: string) => Promise<unknown>,
    onEvent: (fn: () => void) => () => void,
    addEventListener: () => void,
    doc: { hidden: boolean; addEventListener: () => void },
  ) => InboxBus;
  const bus = factory(
    apiImpl,
    (fn) => {
      handlers.push(fn);
      return () => {};
    },
    () => {},
    { hidden: false, addEventListener: () => {} },
  );
  return { bus, fire: () => handlers.forEach((fn) => fn()) };
};

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("TE-0551: inboxBus behaviour — one fetch per event burst", () => {
  it("ten events cost exactly one /api/inbox fetch, and none without a subscriber", async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      const { bus, fire } = makeInboxBus((url) => {
        urls.push(url);
        return Promise.resolve({ finding_counts: { total: 0 } });
      });
      const off = bus.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(urls).toEqual(["/api/inbox"]); // the page opening fetches once

      for (let i = 0; i < 10; i++) fire();
      expect(urls).toHaveLength(1); // debounced — nothing fetched yet
      await vi.advanceTimersByTimeAsync(400); // past the 300 ms trailing edge
      await flush();
      expect(urls).toHaveLength(2);
      expect(urls[1]).toBe("/api/inbox");

      off();
      for (let i = 0; i < 10; i++) fire();
      await vi.advanceTimersByTimeAsync(400);
      await flush();
      expect(urls).toHaveLength(2); // no subscriber — the burst costs nothing
    } finally {
      vi.useRealTimers();
    }
  });

  it("an event burst during an in-flight fetch still refreshes once it settles", async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      let resolveFetch: ((d: unknown) => void) | null = null;
      const { bus, fire } = makeInboxBus((url) => {
        urls.push(url);
        return new Promise((res) => {
          resolveFetch = res;
        });
      });
      const off = bus.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(urls).toEqual(["/api/inbox"]);
      resolveFetch!({});
      await flush(); // fetch 1 settled

      fire(); // burst starts while fetch 2 is still in flight
      await vi.advanceTimersByTimeAsync(400);
      await flush();
      expect(urls).toHaveLength(2);

      fire(); // this event's debounce fires while fetch 2 is in flight —
      await vi.advanceTimersByTimeAsync(400); // load() must not lose it
      await flush();
      expect(urls).toHaveLength(2); // no new fetch until the in-flight one settles
      resolveFetch!({});
      await flush();
      expect(urls).toHaveLength(3); // the pending refetch ran after settle
      expect(urls[2]).toBe("/api/inbox");
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a steady event stream still refreshes within the max wait", async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      const { bus, fire } = makeInboxBus((url) => {
        urls.push(url);
        return Promise.resolve({});
      });
      const off = bus.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(urls).toHaveLength(1);
      // an event every 200 ms — under the 300 ms debounce alone no fetch
      // would ever fire; the 1000 ms cap must force one
      for (let i = 0; i < 8; i++) {
        fire();
        await vi.advanceTimersByTimeAsync(200);
      }
      await flush();
      expect(urls.length).toBeGreaterThan(1);
      off();
    } finally {
      vi.useRealTimers();
    }
  });
});
