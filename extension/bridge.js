// Isolated script in the page: connects its localStorage to background.js.
(() => {
  // Injected again after disabling and enabling without a page reload.
  if (globalThis.shareLocalStorageStart) {
    globalThis.shareLocalStorageStart();
    return;
  }

  const SCAN_THROTTLE = 150;
  const SCAN_INTERVAL = 2000;

  let port = null;
  let seq = 0;
  let known = new Map(); // the last state the background knows about
  const pending = new Map(); // key -> number of a change that was sent but not acknowledged
  let hydrated = false; // the first reply has arrived; until then page edits are held back
  let initial = true;
  let stopped = false;
  let touched = Boolean(globalThis.shareLocalStorageLate); // the page has already read localStorage
  let scanTimer = 0;
  let leaving = false; // the page is entering bfcache
  const isReload = performance.getEntriesByType('navigation')[0]?.type === 'reload';
  // The site data was cleared (or never existed). Record this right away, before the page
  // writes its defaults, otherwise they would replace the data on the server.
  let startedEmpty = localStorage.length === 0;

  const toPage = (message) =>
    window.dispatchEvent(new CustomEvent('share-ls:to-page', { detail: JSON.stringify(message) }));

  function read() {
    const items = new Map();
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const value = key === null ? null : localStorage.getItem(key);
      if (value !== null) items.set(key, value);
    }
    return items;
  }

  function post(message) {
    try {
      port?.postMessage(message);
    } catch {
      port = null;
    }
  }

  function connect() {
    if (stopped || port) return;
    try {
      port = chrome.runtime.connect({ name: 'bridge' });
    } catch {
      stopped = true; // the extension was updated or removed, this copy of the script is orphaned
      return;
    }
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      // A hidden tab reconnects when it is shown or when it writes something.
      if (!document.hidden) setTimeout(connect, 500);
    });
  }

  function scan() {
    clearTimeout(scanTimer);
    scanTimer = 0;
    if (stopped || !hydrated) return;
    const now = read();
    const changes = [];
    for (const [key, value] of now) if (known.get(key) !== value) changes.push([key, value]);
    for (const key of known.keys()) if (!now.has(key)) changes.push([key, null]);
    if (!changes.length) return;
    if (!port) return connect(); // the background will request the full state itself
    known = now;
    seq++;
    for (const [key] of changes) pending.set(key, seq);
    post({ type: 'changes', seq, changes });
  }

  function onMessage(message) {
    switch (message.type) {
      case 'stop':
        stopped = true;
        port?.disconnect();
        port = null;
        break;
      case 'restart':
        initial = true;
        hydrated = false;
        startedEmpty = false;
        break;
      case 'snapshot':
        known = read();
        post({ type: 'snapshot', id: message.id, seq: ++seq, startedEmpty, items: [...known] });
        break;
      case 'offline':
        hydrated = true;
        scan();
        break;
      case 'changes':
        apply(message);
        break;
      case 'restore':
        stopped = true;
        toPage({ freeze: true });
        localStorage.clear();
        for (const [key, value] of message.items) localStorage.setItem(key, value);
        location.reload(); // after loading, the difference from the server is sent as a regular edit
        break;
    }
  }

  function apply({ id, ack, hello: isHello, replace, mayReload, changes }) {
    for (const [key, sent] of pending) if (sent <= ack) pending.delete(key);

    // On the first reply, server data wins over whatever the page has already written.
    const force = replace || (initial && isHello);
    const events = [];
    let stale = false; // the page may have read what is changing now
    let error;
    // Removals first, to free up space.
    for (const [key, value] of changes.toSorted((a, b) => (a[1] !== null) - (b[1] !== null))) {
      const current = localStorage.getItem(key);
      const seen = known.get(key) ?? null;
      // The key was changed here in the meantime: that edit is newer and is about to be sent.
      if (!force && (pending.has(key) || current !== seen)) continue;
      if (seen !== value || current !== value) stale = true;
      if (current !== value) {
        try {
          if (value === null) localStorage.removeItem(key);
          else localStorage.setItem(key, value);
        } catch {
          error = 'The server data did not fit into localStorage in this browser';
          continue;
        }
        events.push({ key, oldValue: current, newValue: value });
      }
      if (value === null) known.delete(key);
      else known.set(key, value);
    }
    if (id) post({ type: 'applied', id, error });

    if (force && stale && touched && (mayReload || !isReload) && !error) {
      post({ type: 'reloading' });
      stopped = true;
      toPage({ freeze: true });
      location.reload();
      return;
    }
    if (events.length && touched) toPage({ events });
    if (isHello) {
      initial = false;
      hydrated = true;
      startedEmpty = false;
    }
    scan();
  }

  globalThis.shareLocalStorageStart = () => {
    stopped = false;
    initial = true;
    hydrated = false;
    touched = true;
    startedEmpty = false;
    connect();
  };

  window.addEventListener('share-ls:from-page', (event) => {
    if (event.detail === 'touch') touched = true;
    else scanTimer ||= setTimeout(scan, SCAN_THROTTLE);
  });
  // A page in bfcache does not respond, but Firefox keeps its port open.
  // Close it ourselves after the final scan: visibilitychange fires after pagehide.
  function onHidden() {
    scan();
    if (!leaving) return;
    port?.disconnect();
    port = null;
  }
  window.addEventListener('pagehide', (event) => {
    leaving = event.persisted;
    if (document.hidden) onHidden();
    else scan();
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    leaving = false;
    initial = true; // the page holds old data in memory, as on the first load
    connect();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) onHidden();
    else if (!leaving) connect();
  });
  setInterval(() => document.hidden || scan(), SCAN_INTERVAL);

  connect();
})();
