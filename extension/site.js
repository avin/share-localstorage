// Syncs one site (origin) with its store on the server.
//
// For each site the browser keeps a "shadow": the key values and revisions as of
// the last sync. Local edits are the difference between localStorage and the shadow,
// so they are not lost even if the server was unreachable or the tab was closed.

import { sync } from './api.js';

const REPLY_TIMEOUT = 5000;
const RELOAD_GUARD = 3000;

const lastReload = new Map(); // tabId -> time, to avoid reloading a tab in a loop
let nextId = 1;

export async function getSites() {
  const { sites } = await chrome.storage.local.get('sites');
  return sites ?? {};
}

const shadowKey = (origin) => `shadow:${origin}`;
const backupKey = (origin) => `backup:${origin}`;

// Data is kept in chrome.storage as a JSON string: this preserves lone surrogates
// and keys like __proto__.
async function load(key) {
  const text = (await chrome.storage.local.get(key))[key];
  return text ? JSON.parse(text) : null;
}
const save = (key, data) => chrome.storage.local.set({ [key]: JSON.stringify(data) });

export const loadBackup = (origin) => load(backupKey(origin));
export const dropBackup = (origin) => chrome.storage.local.remove(backupKey(origin));

async function hash(value) {
  if (value === null) return null;
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return btoa(String.fromCharCode(...digest.subarray(0, 18)));
}

export class Site {
  ports = new Set();
  error = null;
  needsResync = false;
  #ops = new Map(); // edits not yet sent to the server
  #acks = new Map(); // port -> number of the last received message
  #waiting = new Map(); // id of the message awaiting a reply -> { port, resolve }
  #queue = Promise.resolve();

  constructor(origin, onStatus) {
    this.origin = origin;
    this.onStatus = onStatus;
  }

  // --- messages from tabs ---

  connect(port) {
    this.ports.add(port);
    port.onMessage.addListener((message) => {
      if (message.id) this.#waiting.get(message.id)?.resolve(message);
      if (message.type === 'reloading') lastReload.set(port.sender.tab?.id, Date.now());
      if (message.type === 'changes') {
        for (const [key, value] of message.changes) this.#ops.set(key, value);
        this.#acks.set(port, message.seq);
        this.#run(() => this.#exchange());
      }
    });
    this.#run(() => this.#hello(port));
  }

  disconnect(port) {
    this.ports.delete(port);
    this.#acks.delete(port);
    for (const waiting of this.#waiting.values()) {
      if (waiting.port === port || !this.ports.size) waiting.resolve(null);
    }
  }

  // --- commands ---

  // The server announced a new revision.
  remoteChanged({ epoch, rev }) {
    this.#run(async () => {
      const shadow = await load(shadowKey(this.origin));
      if (shadow && (shadow.epoch !== epoch || shadow.cursor < rev)) await this.#exchange(true);
    });
  }

  // Forget everything about the previous store and run change (a settings update).
  reset(change) {
    return this.#run(async () => {
      this.#ops.clear();
      this.error = null;
      this.needsResync = false;
      await chrome.storage.local.remove(shadowKey(this.origin));
      await change();
    });
  }

  resync() {
    const [port] = this.ports;
    if (!port) return;
    this.needsResync = false;
    this.#run(() => this.#hello(port));
  }

  // Reconnect the tabs after switching stores.
  restart() {
    for (const port of this.ports) {
      this.#post(port, { type: 'restart' });
      this.#run(() => this.#hello(port));
    }
  }

  broadcast(message) {
    for (const port of this.ports) this.#post(port, message);
  }

  // --- sync with the server, strictly one at a time ---

  #run(task) {
    const result = this.#queue.then(task);
    this.#queue = result.catch((error) => console.error(this.origin, error));
    return result;
  }

  #setError(error) {
    this.error = error;
    this.onStatus(this);
  }

  async #store() {
    return (await getSites())[this.origin]?.store;
  }

  // Waits for a reply from the tab on port (or any tab if port is not given). null: timed out.
  #reply(id, port) {
    return new Promise((resolve) => {
      this.#waiting.set(id, { port, resolve });
      setTimeout(resolve, REPLY_TIMEOUT, null);
    }).finally(() => this.#waiting.delete(id));
  }

  // Full comparison with a tab. The snapshot is requested here, inside the queue: if the
  // tab sent it on its own, it could go stale while waiting to be processed and bring
  // back keys on the server that were deleted in the meantime.
  async #hello(port) {
    if (!this.ports.has(port)) return;
    const store = await this.#store();
    if (!store) return this.#post(port, { type: 'stop' });
    const id = nextId++;
    const waiting = this.#reply(id, port);
    this.#post(port, { type: 'snapshot', id });
    const snapshot = await waiting;
    if (!snapshot) {
      this.needsResync = true;
      return;
    }
    this.#acks.set(port, snapshot.seq);
    const local = new Map(snapshot.items);
    try {
      let shadow = await load(shadowKey(this.origin));
      let result;
      // Empty localStorage with a non-empty shadow: the site data was cleared in the browser.
      // This is not an edit but a reason to fetch everything again.
      const empty = !local.size || snapshot.startedEmpty;
      const wiped = empty && shadow?.keys.some(([, [digest]]) => digest !== null);
      if (shadow && !wiped) {
        const known = new Map(shadow.keys);
        const ops = new Map();
        for (const [key, value] of local) {
          if ((await hash(value)) !== (known.get(key)?.[0] ?? null)) ops.set(key, value);
        }
        for (const [key, [digest]] of known) {
          if (digest !== null && !local.has(key)) ops.set(key, null);
        }
        result = await this.#send(store, shadow, ops);
      }
      if (!result) {
        shadow = { epoch: '', cursor: 0, keys: [] };
        result = await this.#init(store, local, !empty);
      }
      await this.#deliver(shadow, result, port);
      this.needsResync = false;
    } catch (error) {
      this.#fail(error);
      this.#post(port, { type: 'offline' });
    }
  }

  // Send the accumulated edits and fetch changes made elsewhere.
  async #exchange(pull = false) {
    const store = await this.#store();
    if (!store) return this.broadcast({ type: 'stop' });
    const shadow = await load(shadowKey(this.origin));
    const pendingOps = this.#ops;
    this.#ops = new Map();
    // Without a shadow, sync starts with a full comparison.
    if (!shadow) return;

    const known = new Map(shadow.keys);
    const ops = new Map();
    for (const [key, value] of pendingOps) {
      if ((await hash(value)) !== (known.get(key)?.[0] ?? null)) ops.set(key, value);
    }
    if (!ops.size && !pull) return this.#broadcastChanges([], false);
    try {
      const result = await this.#send(store, shadow, ops);
      if (result) return await this.#deliver(shadow, result);
      await chrome.storage.local.remove(shadowKey(this.origin));
      this.resync();
    } catch (error) {
      this.#fail(error);
    }
  }

  #fail(error) {
    this.needsResync = true;
    this.#setError(error.message);
  }

  // Returns null if the server now has a different store.
  async #send(store, shadow, ops) {
    const known = new Map(shadow.keys);
    const result = await sync({
      store,
      epoch: shadow.epoch,
      since: shadow.cursor,
      ops: [...ops].map(([key, value]) => ({ key, value, base: known.get(key)?.[1] ?? shadow.cursor })),
    });
    return result.reset ? null : { ...result, ops };
  }

  // First connection: if the server has data, it replaces the local data.
  async #init(store, local, keepBackup) {
    const ops = [...local].map(([key, value]) => ({ key, value, base: 0 }));
    const result = await sync({ store, init: true, ops });
    if (!result.replace) return { ...result, ops: local };

    const remote = new Map(result.changes.map((change) => [change.key, change.value]));
    const lost = [...local].some(([key, value]) => remote.get(key) !== value);
    if (lost && keepBackup) await save(backupKey(this.origin), { time: Date.now(), store, items: [...local] });
    for (const key of local.keys()) {
      if (!remote.has(key)) result.changes.push({ key, value: null, rev: result.rev });
    }
    return { ...result, ops: new Map() };
  }

  // Delivers remote changes to the tabs and updates the shadow. Remote changes enter the
  // shadow only after a tab confirms them: otherwise, if it closed before applying
  // them, the old value would look like a fresh edit.
  async #deliver(shadow, { epoch, rev, changes, ops, replace }, helloPort) {
    const keys = new Map(shadow.keys);
    const foreign = new Set(changes.map((change) => change.key));
    for (const [key, value] of ops) {
      if (!foreign.has(key)) keys.set(key, [await hash(value), rev]);
    }
    const list = changes.map(({ key, value }) => [key, value]);
    const reply = await this.#broadcastChanges(list, replace, helloPort);
    let cursor = shadow.cursor;
    if (!list.length || (reply && !reply.error)) {
      for (const { key, value, rev: keyRev } of changes) keys.set(key, [await hash(value), keyRev]);
      cursor = rev;
    }
    // Undelivered replacement: there is no shadow yet, the next comparison starts over.
    if (cursor || !replace) await save(shadowKey(this.origin), { epoch, cursor, keys: [...keys] });
    this.#setError(reply?.error ?? null);
  }

  #broadcastChanges(changes, replace, helloPort) {
    const id = changes.length ? nextId++ : 0;
    const confirmed = id ? this.#reply(id) : null;
    for (const port of this.ports) {
      const hello = port === helloPort;
      let mayReload = false;
      if (id && (hello || replace)) {
        const tabId = port.sender.tab?.id;
        mayReload = Date.now() - (lastReload.get(tabId) ?? 0) > RELOAD_GUARD;
      }
      this.#post(port, { type: 'changes', id, ack: this.#acks.get(port) ?? 0, hello, replace, mayReload, changes });
    }
    return confirmed;
  }

  #post(port, message) {
    try {
      port.postMessage(message);
    } catch {
      this.disconnect(port);
    }
  }
}
