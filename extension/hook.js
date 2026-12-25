// Runs in the context of the page itself. Intercepts localStorage access and
// reports it to bridge.js, which reads the data directly.
(() => {
  const mark = Symbol.for('share-localstorage');
  if (window[mark]) return;
  Object.defineProperty(window, mark, { value: true });

  let storage;
  try {
    storage = window.localStorage;
  } catch {
    return; // access to the storage is denied
  }
  const { CustomEvent, StorageEvent } = window;
  const send = (detail) => window.dispatchEvent(new CustomEvent('share-ls:from-page', { detail }));
  let frozen = false;

  // The page's first access to localStorage: after it, the data can no longer be
  // replaced without the page noticing.
  const owner = Object.hasOwn(window, 'localStorage') ? window : Window.prototype;
  const native = Object.getOwnPropertyDescriptor(owner, 'localStorage');
  if (native?.configurable && native.get) {
    Object.defineProperty(owner, 'localStorage', {
      ...native,
      get() {
        Object.defineProperty(owner, 'localStorage', native);
        send('touch');
        return native.get.call(window);
      },
    });
  }

  // Writes like localStorage.foo = 1 are not visible here, the scan in bridge.js finds them.
  // A Proxy would catch them too, but it breaks new StorageEvent(..., { storageArea: localStorage }).
  for (const name of ['setItem', 'removeItem', 'clear']) {
    const original = Storage.prototype[name];
    Storage.prototype[name] = {
      [name](...args) {
        if (this !== storage) return original.apply(this, args);
        if (frozen) return undefined;
        const result = original.apply(this, args);
        send('write');
        return result;
      },
    }[name];
  }

  window.addEventListener('share-ls:to-page', (event) => {
    const message = JSON.parse(event.detail);
    if (message.freeze) frozen = true; // a reload is coming, stop writing old data
    for (const change of message.events ?? []) {
      window.dispatchEvent(
        new StorageEvent('storage', { ...change, url: location.href, storageArea: storage }),
      );
    }
  });
})();
