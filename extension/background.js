import { getSettings, listStores, readEvents } from './api.js';
import { Site, dropBackup, getSites, loadBackup } from './site.js';

const KEEPALIVE = 20_000;
const SCRIPTS = [
  { id: 'hook', js: ['hook.js'], world: 'MAIN' },
  { id: 'bridge', js: ['bridge.js'], world: 'ISOLATED' },
];

const sites = new Map(); // origin -> Site

function siteFor(origin) {
  if (!sites.has(origin)) sites.set(origin, new Site(origin, () => updateIcons(origin)));
  return sites.get(origin);
}
const activeSites = () => [...sites.values()].filter((site) => site.ports.size);

function originOf(url) {
  try {
    const { protocol, origin } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? origin : null;
  } catch {
    return null;
  }
}

// --- tabs ---

chrome.runtime.onConnect.addListener((port) => {
  const origin = originOf(port.sender?.url);
  if (port.name !== 'bridge' || !origin) return port.disconnect();
  const site = siteFor(origin);
  site.connect(port);
  port.onDisconnect.addListener(() => {
    site.disconnect(port);
    if (!activeSites().length) stopLive();
  });
  startLive();
});

// --- server event stream: one per browser, while at least one site is open ---

let live = null;
let keepalive = 0;

function startLive() {
  if (live) return;
  live = new AbortController();
  listen(live.signal);
  // Calling an API keeps the browser from suspending the background while tabs are connected.
  keepalive = setInterval(() => {
    chrome.runtime.getPlatformInfo();
    for (const site of activeSites()) if (site.needsResync) site.resync();
  }, KEEPALIVE);
}

function stopLive() {
  live?.abort();
  live = null;
  clearInterval(keepalive);
}

async function listen(signal) {
  let delay = 1000;
  while (!signal.aborted) {
    try {
      await readEvents(
        signal,
        () => {
          delay = 1000;
          for (const site of activeSites()) if (site.needsResync) site.resync();
        },
        onRemoteEvent,
      );
    } catch {
      // The next sync will show the reason, here we just retry.
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 30_000);
  }
}

async function onRemoteEvent(event) {
  const configs = await getSites();
  for (const site of activeSites()) {
    if (configs[site.origin]?.store === event.store) site.remoteChanged(event);
  }
}

// --- enabling and disabling sites ---

async function refreshContentScripts() {
  const origins = Object.keys(await getSites());
  // Firefox match patterns cannot contain a port, so the exact origin is checked on connect.
  const matches = [...new Set(origins.map((origin) => {
    const { protocol, hostname } = new URL(origin);
    return `${protocol}//${hostname}/*`;
  }))];
  const registered = (await chrome.scripting.getRegisteredContentScripts()).map(({ id }) => id);
  if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered });
  if (!matches.length) return;
  await chrome.scripting.registerContentScripts(
    SCRIPTS.map((script) => ({ ...script, matches, runAt: 'document_start' })),
  );
}

async function tabsOf(origin) {
  return (await chrome.tabs.query({})).filter((tab) => originOf(tab.url) === origin);
}

async function inject(tabId) {
  const target = { tabId };
  await chrome.scripting.executeScript({ target, func: () => (globalThis.shareLocalStorageLate = true) });
  for (const { js, world } of SCRIPTS) await chrome.scripting.executeScript({ target, files: js, world });
}

async function setSite(origin, config) {
  const all = await getSites();
  if (config) all[origin] = config;
  else delete all[origin];
  await chrome.storage.local.set({ sites: all });
}

async function enable({ origin, store }) {
  if (originOf(origin) !== origin) throw new Error('This address is not supported');
  const site = siteFor(origin);
  await site.reset(() => setSite(origin, { store: store.trim() || origin }));
  await refreshContentScripts();
  const connected = new Set([...site.ports].map((port) => port.sender.tab?.id));
  site.restart();
  for (const { id } of await tabsOf(origin)) {
    if (!connected.has(id)) await inject(id).catch((error) => console.warn('inject', id, error));
  }
  await updateIcons(origin);
}

async function disable({ origin }) {
  const site = siteFor(origin);
  await site.reset(() => setSite(origin, null));
  site.broadcast({ type: 'stop' });
  await refreshContentScripts();
  await updateIcons(origin);
}

// --- icon ---

async function updateIcon(tab, configs) {
  const origin = originOf(tab.url);
  const enabled = Boolean(origin && configs[origin]);
  const error = enabled && sites.get(origin)?.error;
  const name = enabled ? 'on' : 'off';
  const tabId = tab.id;
  try {
    await Promise.all([
      chrome.action.setIcon({ tabId, path: { 16: `/icons/${name}-16.png`, 32: `/icons/${name}-32.png` } }),
      chrome.action.setBadgeText({ tabId, text: error ? '!' : '' }),
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#d92d20' }),
    ]);
  } catch {
    // the tab is already closed
  }
}

async function updateIcons(origin) {
  const configs = await getSites();
  for (const tab of await tabsOf(origin)) await updateIcon(tab, configs);
}

chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.status || change.url) await updateIcon(tab, await getSites());
});

// --- requests from the popup and the options page ---

const handlers = {
  enable,
  disable,

  async state({ origin }) {
    const [{ server, token }, configs, backup] = await Promise.all([getSettings(), getSites(), loadBackup(origin)]);
    const site = sites.get(origin);
    return {
      configured: Boolean(server && token),
      store: configs[origin]?.store ?? null,
      connected: Boolean(site?.ports.size),
      error: site?.error ?? null,
      backup: backup && { time: backup.time, keys: backup.items.length },
    };
  },

  stores: () => listStores(),

  // Checks the settings against the live server and saves them only if they work.
  async saveSettings({ server, token }) {
    const settings = { server: server.trim().replace(/\/+$/, ''), token: token.trim() };
    if (!originOf(settings.server)) throw new Error('The address must start with http:// or https://');
    const stores = await listStores(settings);
    if (!Array.isArray(stores)) throw new Error('This address is not a share-localstorage server');
    await chrome.storage.local.set({ settings });
    if (live) {
      stopLive();
      startLive();
    }
    for (const site of activeSites()) site.resync();
    return stores.length;
  },

  async restore({ origin }) {
    const backup = await loadBackup(origin);
    const [port] = siteFor(origin).ports;
    if (!backup || !port) throw new Error('Open a page of the site and try again');
    port.postMessage({ type: 'restore', items: backup.items });
    await dropBackup(origin);
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // The popup and options pages run on the extension origin; content scripts must not use these commands.
  if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  handlers[message.type](message).then(
    (result) => sendResponse({ result }),
    (error) => sendResponse({ error: error.message }),
  );
  return true;
});

chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });

async function start() {
  await refreshContentScripts();
  const configs = await getSites();
  for (const tab of await chrome.tabs.query({})) await updateIcon(tab, configs);
}
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
