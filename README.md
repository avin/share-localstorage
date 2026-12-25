# Share localStorage

Syncs `localStorage` of selected sites between browsers and computers through your own server. Work in one browser, open the same page in another, and you see the same data. The sites themselves need no code changes.

| Folder | Contents |
| --- | --- |
| [server](server) | Go server, data in SQLite. Built for a single user, access by token |
| [extension](extension) | Browser extension, one codebase for Chrome and Firefox, no build step |

## Server

You need Docker on a VPS and a reverse proxy with HTTPS.

```sh
cd server
cp .env.example .env    # set TOKEN, for example from openssl rand -hex 32
docker compose up -d --build
```

The server listens on `127.0.0.1:8080` on the host. Change the port with `PORT` in `.env`. Data is kept in the `data` volume.

Example for nginx:

```nginx
server {
    listen 443 ssl;
    server_name ls.example.com;
    # ssl_certificate ...;
    # ssl_certificate_key ...;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        client_max_body_size 64m;   # the default is 1m, too small for a large localStorage
        proxy_buffering off;        # otherwise live updates are delayed
    }
}
```

Without Docker you need Go 1.26 or newer: run `go build -o share-localstorage .`, then start the binary with these environment variables.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TOKEN` | required | Access token |
| `ADDR` | `:8080` | Address the server listens on |
| `DB_PATH` | `share-localstorage.db` | Database file (`/data/share-localstorage.db` in Docker) |

Tests: `go test ./...`

## Extension

### Chrome (121 or newer)

1. Open `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and select the `extension` folder.

Chrome shows a warning about `background.scripts`. Firefox needs this field, and it does not affect how the extension works in Chrome.

### Firefox (128 or newer)

Regular Firefox permanently installs only signed extensions. Signing is free, and you do not have to list the extension in the public catalog:

1. Get API keys at <https://addons.mozilla.org/developers/addon/api/key/>.
2. Sign the extension:

   ```sh
   cd extension
   npx web-ext sign --channel=unlisted --api-key=... --api-secret=...
   ```

3. Open the resulting `.xpi` file from the `web-ext-artifacts` folder in Firefox.

If the ID `share-localstorage@local` is already taken, change it in `manifest.json`. Increase `version` there for every new signature.

To just try it out: `about:debugging` → "This Firefox" → "Load Temporary Add-on" → `extension/manifest.json`. An extension loaded this way lasts until the browser restarts.

### Usage

1. Click the icon, open "Server settings", and enter the address and token. They are saved only if the server responds.
2. Open the site you want, click the icon, and enable shared localStorage. The icon turns from grey to green.
3. Do the same in the other browser.

A red `!` on the icon means an error. The popup shows its text.

**Store name.** By default this is the site address. Sites with the same store name share the same data, so you can:

- link `http://localhost:5173` to a production domain by giving both the same name;
- keep different projects on `http://localhost:3000` apart by changing the name when you switch between them. If a store with the new name does not exist yet, it receives the page's current localStorage.

## Sync rules

- **When you enable a site, the server wins.** If it already has data, that data replaces the site's `localStorage`. The previous data is saved in the extension, and you can restore it with a button in the popup. If the server has nothing, the local data is uploaded.
- **When a page opens**, changes are pulled from the server. If the page has already read old data, the extension reloads it once.
- **While a page is open**, changes from other browsers arrive immediately, with a standard `storage` event.
- **Offline**, everything works locally and changes are sent to the server later. If the same key was changed in another browser in the meantime, the server value stays.

### Limitations

- An SPA that keeps its state in memory and does not listen to the `storage` event will not see changes from other browsers until the page is reloaded. If it writes its whole state at once, it will overwrite those changes with its old state. So avoid keeping the same app open and active in two browsers at once. In your own apps, listening to the event is enough:

  ```js
  window.addEventListener('storage', (event) => {
    if (event.key === 'state') reloadState(event.newValue);
  });
  ```

- The site's entire `localStorage` is synced, including auth tokens if the site keeps them there. Data on the server is not encrypted.
- `sessionStorage`, IndexedDB and cookies are not synced.
- Private windows are not supported. Neither are Firefox containers: enable a site in one container only.

## How it works

```
page ── hook.js ── bridge.js ── background.js ── server
       intercepts  localStorage  sync, shadows   SQLite
```

- `hook.js` runs in the page context: it intercepts `setItem`, `removeItem` and `clear`, and detects the first access to `localStorage`.
- `bridge.js` compares `localStorage` with the last known state and applies changes from other browsers. A scan every 2 seconds also catches writes like `localStorage.foo = 1`.
- `background.js` and `site.js` talk to the server. For each site they keep a "shadow": key hashes and revisions as of the last sync. The difference from it shows what changed locally, even if the tab was closed while offline.

### API

Every request needs the `Authorization: Bearer <TOKEN>` header.

| Request | Purpose |
| --- | --- |
| `GET /api/stores` | List of stores |
| `POST /api/sync` | Send your edits and get everyone else's in one transaction |
| `GET /api/events` | Server-Sent Events stream with new store revisions |
