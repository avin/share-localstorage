// Requests to the share-localstorage server.

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return settings ?? { server: '', token: '' };
}

async function request(path, { settings, ...init } = {}) {
  const { server, token } = settings ?? (await getSettings());
  if (!server || !token) throw new Error('The server address and token are not set');
  let response;
  try {
    response = await fetch(server + path, {
      cache: 'no-store',
      ...init,
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    throw new Error('The server is unreachable');
  }
  if (response.ok) return response;
  if (response.status === 401) throw new Error('The server rejected the token');
  if (response.status === 413) throw new Error('The request is too large: raise the limit in your reverse proxy');
  throw new Error(`The server responded with error ${response.status}`);
}

async function json(path, init) {
  const response = await request(path, { signal: AbortSignal.timeout(20_000), ...init });
  try {
    return await response.json();
  } catch {
    throw new Error('This address is not a share-localstorage server');
  }
}

export const listStores = (settings) => json('/api/stores', { settings });
export const sync = (body) => json('/api/sync', { method: 'POST', body: JSON.stringify(body) });

// Reads the event stream until it breaks. The server pings every 15 seconds,
// so a long silence means a dead connection (for example, after sleep).
export async function readEvents(signal, onOpen, onEvent) {
  const watchdog = new AbortController();
  let timer;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => watchdog.abort(), 45_000);
  };
  alive();
  try {
    const response = await request('/api/events', { signal: AbortSignal.any([signal, watchdog.signal]) });
    onOpen();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      alive();
      const lines = (buffer + value).split('\n');
      buffer = lines.pop();
      for (const line of lines) if (line.startsWith('data: ')) onEvent(JSON.parse(line.slice(6)));
    }
  } finally {
    clearTimeout(timer);
  }
}
