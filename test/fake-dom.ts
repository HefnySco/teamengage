// The tiny DOM preact's diff touches, shared by the mount-level web tests
// (kit-search-mount, pack-screen). jsdom is not a dependency on purpose —
// these nodes cover createElementNS/createElement/createTextNode,
// attributes, the style object and addEventListener. Each test file still
// installs its own `document` global.

export class FakeNode {
  nodeType: number;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  constructor(nodeType: number, doc: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[i + 1] ?? null;
  }
  appendChild<T extends FakeNode>(n: T): T {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  insertBefore<T extends FakeNode>(n: T, ref: FakeNode | null | undefined): T {
    if (n.parentNode) n.parentNode.removeChild(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    n.parentNode = this;
    if (i < 0) this.childNodes.push(n);
    else this.childNodes.splice(i, 0, n);
    return n;
  }
  removeChild<T extends FakeNode>(n: T): T {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  contains(other: FakeNode | null): boolean {
    for (let n = other; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
}

export class FakeText extends FakeNode {
  data: string;
  constructor(text: string, doc: FakeDocument) {
    super(3, doc);
    this.data = String(text);
  }
  get textContent(): string {
    return this.data;
  }
}

export class FakeStyle {
  cssText = "";
  setProperty(_name: string, _value: string): void {}
}

export interface FakeEvent {
  type: string;
  target: FakeElement | null;
  key?: string;
  defaultPrevented: boolean;
  bubbles?: boolean;
  _dispatched?: number;
  _stopped?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export class FakeElement extends FakeNode {
  nodeType = 1;
  localName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = new FakeStyle();
  value: unknown = "";
  // preact probes `"on" + event in dom` before it registers a listener —
  // these id properties must exist or the event name keeps its casing.
  onblur: unknown = null;
  onclick: unknown = null;
  onfocus: unknown = null;
  oninput: unknown = null;
  onkeydown: unknown = null;
  onmousedown: unknown = null;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, ((e: FakeEvent) => void)[]>();
  constructor(tag: string, doc: FakeDocument) {
    super(1, doc);
    this.localName = tag;
    this.tagName = tag.toUpperCase();
  }
  get attributes(): { name: string; value: string }[] {
    return [...this.attrs].map(([name, value]) => ({ name, value }));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: unknown): void {
    this.attrs.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  addEventListener(type: string, fn: (e: FakeEvent) => void, capture = false): void {
    const key = `${type}${capture}`;
    const list = this.listeners.get(key) ?? [];
    list.push(fn);
    this.listeners.set(key, list);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void, capture = false): void {
    const key = `${type}${capture}`;
    this.listeners.set(key, (this.listeners.get(key) ?? []).filter((f) => f !== fn));
  }
  /** Dispatch a fake event to every listener registered for `type`. */
  fire(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
    const e: FakeEvent = {
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      ...init,
    };
    const dispatch = (el: FakeElement) => {
      for (const [key, fns] of el.listeners) {
        if (key.startsWith(type)) for (const fn of fns) fn.call(el, e);
      }
    };
    dispatch(this);
    // real DOM bubbles to ancestors — opt in with { bubbles: true } so the
    // tests that rely on the flat dispatch are untouched
    if (e.bubbles && !e._stopped) {
      for (let n = this.parentNode; n; n = n.parentNode) {
        if (e._stopped) break;
        if (n.nodeType === 1) dispatch(n as FakeElement);
      }
    }
    return e;
  }
  /** Real elements take programmatic focus (dialog autofocus); the fake
   * records nothing — the call itself is what the code under test needs. */
  focus(): void {}
  blur(): void {}
}

export class FakeDocument {
  documentElement: FakeElement;
  constructor() {
    this.documentElement = new FakeElement("html", this);
  }
  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}
