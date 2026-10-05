import { WARROOM_EDGES, WARROOM_NODE_IDS } from "../monitoring/warroom";
import { WARROOM_HTML } from "../monitoring/warroomPage";

/**
 * Runs the War Room page's inline script for real against a minimal DOM: every
 * element it asks for is a recording fake, /warroom.json answers with the
 * given payload, and node clicks are wired so a test can open a detail panel.
 * apply() throwing lands in tick()'s catch, which marks the meta line
 * "retrying" — that is the TypeError tripwire.
 */

export function inlineScripts(html: string): string[] {
  const out: string[] = [];
  const re = /<script>([\s\S]*?)<\/script>/g;
  for (let m = re.exec(html); m; m = re.exec(html)) out.push(m[1]);
  return out;
}

export class FakeEl {
  textContent = "";
  innerHTML = "";
  className = "";
  hidden = false;
  readonly classes = new Set<string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  readonly classList = {
    add: (c: string) => void this.classes.add(c),
    remove: (c: string) => void this.classes.delete(c),
    contains: (c: string) => this.classes.has(c),
    toggle: (c: string, on?: boolean) => {
      const next = on ?? !this.classes.has(c);
      if (next) this.classes.add(c);
      else this.classes.delete(c);
      return next;
    },
  };

  constructor(private readonly attrs: Record<string, string> = {}) {}

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  closest(): null {
    return null;
  }
}

export interface WarroomPage {
  el(id: string): FakeEl;
  edge(id: string): FakeEl;
  /** Opens a node's detail panel the way a click does; returns the panel body. */
  open(nodeId: string): string;
  /** True when apply() threw (the meta line says "retrying"). */
  failed(): boolean;
}

export async function renderWarroom(payload: unknown): Promise<WarroomPage> {
  const src = inlineScripts(WARROOM_HTML).join("\n");
  const byId = new Map<string, FakeEl>();
  const bySelector = new Map<string, FakeEl>();
  const nodes = WARROOM_NODE_IDS.map((id) => {
    const el = new FakeEl({ "data-node": id });
    bySelector.set(`[data-node="${id}"]`, el);
    return el;
  });
  for (const e of WARROOM_EDGES) bySelector.set(`[data-edge="${e.id}"]`, new FakeEl({ "data-edge": e.id }));
  const el = (id: string): FakeEl => {
    let found = byId.get(id);
    if (!found) {
      found = new FakeEl();
      byId.set(id, found);
    }
    return found;
  };
  const document = {
    hidden: false,
    getElementById: el,
    querySelector: (sel: string) => bySelector.get(sel) ?? null,
    querySelectorAll: (sel: string) => (sel === ".node" ? nodes : []),
    addEventListener: () => {},
  };
  const fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function("document", "fetch", "setInterval", src) as (...args: unknown[]) => void;
  run(document, fetch, () => 0);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return {
    el,
    edge: (id) => bySelector.get(`[data-edge="${id}"]`)!,
    open: (nodeId) => {
      const node = bySelector.get(`[data-node="${nodeId}"]`)!;
      for (const fn of node.listeners.get("click") ?? []) fn({ stopPropagation: () => {} });
      return el("pBody").innerHTML;
    },
    failed: () => el("updMeta").textContent.includes("retrying"),
  };
}

/** The page's esc(): what a server string looks like once printed. */
export function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
