import { $, call, onClick } from './ui.js';

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const url = URL.canParse(tab?.url ?? '') ? new URL(tab.url) : null;
const origin = url && /^https?:$/.test(url.protocol) ? url.origin : null;
const ACCESS = { origins: ['http://*/*', 'https://*/*'] };
// Checked in advance: Firefox allows an access request only right after a click, with no await before it.
const hasAccess = await chrome.permissions.contains(ACCESS);
let confirming = false;
let current = null;

function setStatus(text, kind = '') {
  $('status').textContent = text;
  $('status').className = `note ${kind}`;
}

function updateEnableButton() {
  const renamed = ($('store').value.trim() || origin) !== current.store;
  $('enable').hidden = Boolean(current.store) && !renamed;
  $('enable').textContent = current.store ? 'Switch store' : 'Enable shared localStorage';
}

async function refresh() {
  const state = await call('state', { origin });
  const firstOrChanged = !current || current.store !== state.store;
  current = state;
  $('site').hidden = !state.configured;
  if (!state.configured) return setStatus('Set the server address and token first.');

  if (firstOrChanged) $('store').value = state.store ?? origin;
  updateEnableButton();
  $('disable').hidden = !state.store;
  $('restore').hidden = !state.store || !state.backup;
  if (state.backup && !confirming) {
    $('restore').textContent = `Restore data from before ${new Date(state.backup.time).toLocaleString()}`;
  }

  if (!state.store) setStatus('Sync is off');
  else if (state.error) setStatus(state.error, 'error');
  else if (state.connected) setStatus('Sync is on', 'ok');
  else setStatus('Sync is on, but the page is not connected. Reload it.');
}

$('settings').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

if (!origin) {
  $('origin').textContent = 'Share localStorage';
  setStatus('The extension does not work on this page. Open a regular site.');
} else {
  $('origin').textContent = origin;
  $('store').addEventListener('input', updateEnableButton);

  onClick($('enable'), $('message'), async () => {
    if ($('enable').hidden) return; // Enter in the name field when the name has not changed
    // In Firefox, access to sites can be revoked.
    if (!hasAccess && !(await chrome.permissions.request(ACCESS))) throw new Error('Sync is impossible without access to the site');
    await call('enable', { origin, store: $('store').value });
    await refresh();
  });

  onClick($('disable'), $('message'), async () => {
    await call('disable', { origin });
    await refresh();
  });

  onClick($('restore'), $('message'), async () => {
    if (!confirming) {
      confirming = true;
      $('restore').textContent = 'Replace the data on the server too?';
      return;
    }
    confirming = false;
    await call('restore', { origin });
    await refresh();
  });

  await refresh();
  setInterval(refresh, 1000);
  if (current.configured) {
    const stores = await call('stores').catch(() => []);
    $('stores').append(...stores.map(({ name }) => new Option(name, name)));
  }
}
