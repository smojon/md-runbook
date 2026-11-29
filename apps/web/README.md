# md-runbook web app, as a container

The web app behind nginx, for hosting it yourself. It is apps/mobile's web export, the same
build GitHub Pages serves. Host it next to your relay and ops host, inside a company network, or
in a lab, over https.

```sh
docker build -t md-runbook-web -f apps/web/Dockerfile .     # from the repository root
docker run --rm -p 127.0.0.1:8080:8080 --read-only --tmpfs /tmp md-runbook-web
```

Released with md-runbook as `ghcr.io/smojon/md-runbook-web:VERSION`, for amd64 and arm64.

- **https, except on localhost**: the container speaks plain HTTP on port 8080, as a non-root user.
  - Plain HTTP is only for `localhost`, as in the `docker run` above.
  - Anywhere else, put https in front: the compose file with Caddy under [Settings](#settings) does.
  - Over plain HTTP from another address, the app makes no SSH key. It asks for https instead.
  - The reason: script injected on the way could use the key and read the stored tokens.
- **A domain of its own**: any other page served from the same origin could read the app's
  storage. So serve nothing else there.
  - New SSH keys are WebCrypto keys the browser won't export, kept in IndexedDB.
  - Script on the page can read localStorage. It holds the relay token and library upload tokens.
    It also holds stored secrets (`${secret:NAME}`) and the assistant's API key.
  - Also there: an SSH key made by an earlier version, until the user replaces it.
  - The relay on the same origin, under `/v1/`, is fine: it is part of the app.
  - To limit where script on the page can send these tokens, set `MD_RUNBOOK_CONNECT_SRC`
    ([where the page may connect](#where-the-page-may-connect)).
- **Runbook links** work as on Pages: `https://<your domain>/open?url=…&host=…` opens the runbook
  in the app ([runbook links](../../docs/switching.md#runbook-links)). The browser downloads the
  runbook, so its server must allow your origin (CORS), or serve it from the same origin.
- The relay ([apps/relay](../relay/README.md)) is what lets the web app run cells over SSH.
- The library server ([apps/library-server](../library-server/README.md)) is on the same origin,
  under `/v1/library/`, `/v1/runs` and `/v1/alerts`. It publishes signed runbooks into the team
  library, collects run summaries and turns alerts into runbook links. It too is part of the app.

## Settings

Three environment variables. When the container starts, the first two are written to
`/config.json`, which the app reads when it loads. The third goes into the page's
Content-Security-Policy header.

The file is in `/tmp`, so the container stays read-only. It holds nothing secret: anyone who can
reach the web app can read it, and it never holds a token.

| Variable | Default | What it does |
|---|---|---|
| `MD_RUNBOOK_PUBLIC_URL` | none: the address the page was opened from | The address users reach the web app at, such as `https://runbooks.example.net` or a tunnel's `https://….trycloudflare.com`. Share links, QR codes (Show QR Code, Share library) and pairing links start with it. `https` only (`http` only for `localhost` or `127.0.0.1`), with no query, fragment or `user@`. Users can override it under Hosts & settings → **Public address of this web app**. |
| `MD_RUNBOOK_LIBRARY` | `/runbooks/` | The team library's folder on the web app's own address. With `/sop/`, the app lists the runbooks at `https://<your domain>/sop/`, and the container serves the folder mounted at `/usr/share/nginx/html/sop` with the library's rules ([below](#a-team-library)). A folder path: `/name/` or `/name/sub/`, no `..`, no hidden folders, and none of the app's own paths (`/_expo/`, `/assets/`, `/runbook/`, `/hosts/`). |
| `MD_RUNBOOK_CONNECT_SRC` | none: any `https://` or `wss://` address | The only other addresses the page may connect to, besides its own, such as `wss://relay.example.net https://api.anthropic.com`. Space-separated `https://` or `wss://` origins ([below](#where-the-page-may-connect)). |

An invalid value stops the container with a message saying why, rather than handing out links
that lead nowhere. `/config.json` then looks like this:

```json
{"publicUrl":"https://runbooks.example.net","library":"/sop/"}
```

Without the file (GitHub Pages, the development server), the app uses the page's own address and
`/runbooks/`.

### Where the page may connect

`MD_RUNBOOK_CONNECT_SRC` sets the header's `connect-src`: the addresses the page's script may
reach.

- **Unset:** any `https://` or `wss://` address, as on GitHub Pages. Script injected into the page
  could send the stored tokens anywhere.
- **Set:** the app's own address and the listed origins only. Anything else is blocked by the
  browser.
- **List what your users use**, space-separated:
  - relays on another address: `wss://relay.example.net` (this allows its `https://` too);
  - a team library or library server on another address: `https://library.example.net`;
  - runbook links, Open link and `runbook` cells: each runbook's server, such as
    `https://raw.githubusercontent.com`;
  - the assistant: `https://api.anthropic.com`.
- **Not needed:** the app's own address. That covers `/config.json`, the library, and the relay
  and library server under `/v1/`.
  - With `MD_RUNBOOK_PUBLIC_URL`, its `wss://` address is added too, for older Safari.
  - `'self'` alone allows the app's own address only.
- **Each item** is `https://` or `wss://`, a host and an optional port.
  - `https://*.example.net` allows its subdomains, but not `example.net` itself.
  - No path, query, `http://`, `ws://` or `localhost`.
  - Anything else stops the container with a message.
- **Something blocked** fails as if its server were down. The browser's console names the address.

A compose file with the web app, its library in `./sop` and the relay on the same address. A
reverse proxy (Caddy here, or a tunnel) sends `/v1/` to the relay and the rest to the web app.

The web app then fills in the relay's address by itself ("this server's relay"). Users only enter
the token, or pair their phone (Hosts & settings → Relay → **Pair a device**):

```yaml
services:
  web:
    image: ghcr.io/smojon/md-runbook-web:VERSION
    restart: unless-stopped
    environment:
      MD_RUNBOOK_PUBLIC_URL: https://runbooks.example.net
      MD_RUNBOOK_LIBRARY: /sop/
      MD_RUNBOOK_CONNECT_SRC: https://api.anthropic.com   # the relay and library: on its own address
    volumes:
      - ./sop:/usr/share/nginx/html/sop:ro
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
    expose: ['8080']

  relay:
    image: ghcr.io/smojon/md-runbook-relay:VERSION
    restart: unless-stopped
    environment:
      RELAY_TOKEN_FILE: /run/secrets/relay_token
      RELAY_TARGETS: web1.example.net:22,web2.example.net:22
      RELAY_ORIGINS: https://runbooks.example.net
      RELAY_TRUST_PROXY: '1'
    secrets: [relay_token]
    read_only: true
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
    expose: ['8022']

  caddy:
    image: caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
    restart: unless-stopped
    ports: ['80:80', '443:443']
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    cap_add: [NET_BIND_SERVICE]
    security_opt: ['no-new-privileges:true']

secrets:
  relay_token:
    file: ./relay-token.txt   # openssl rand -hex 32 > relay-token.txt

volumes:
  caddy-data:
  caddy-config:
```

and the `Caddyfile` next to it:

```caddyfile
runbooks.example.net {
	header Strict-Transport-Security "max-age=31536000"
	reverse_proxy /v1/* relay:8022
	reverse_proxy web:8080

	log {
		format filter {
			request>headers>Sec-Websocket-Protocol replace REDACTED
		}
	}
}
```

- **Caddy** writes only to its `/data` (certificates) and `/config` volumes. It needs no
  capability but binding ports 80 and 443.
- **HSTS** (`Strict-Transport-Security`) comes from Caddy, the https front:
  - browsers then refuse plain http on that name for a year;
  - the container doesn't send it: only the front knows that https is in place;
  - browsers ignore HSTS over plain http anyway, as on `http://localhost`.
- **The access log** hides the relay token:
  - the browser sends it in the `Sec-WebSocket-Protocol` header, which Caddy doesn't hide by itself;
  - write the name as above, `Websocket` with a small `s`: that is how Caddy names the header;
  - remove the `log` block for no access log.

With a Cloudflare quick tunnel instead of Caddy, the tunnel's address changes on every start.
Set `MD_RUNBOOK_PUBLIC_URL` to it and restart the web container. Or set it in the app under
**Public address of this web app**.

## A team library

Put runbooks in a folder and every user of this web app sees them under **Team runbooks**, without
uploading anything. Opening one makes the user's own copy in their browser. Their runs and
outputs stay theirs, and the shared file is never changed.

When the file on the server changes, their copy offers **Update** (outputs of unchanged blocks are
kept) or **Keep mine**. The phone apps can use the same library: its address is
`https://<your domain>/runbooks/` ([the app](../../docs/app.md#team-runbooks)).

The container serves `/usr/share/nginx/html/runbooks` at `/runbooks/`, read-only, and nginx lists
each folder as JSON for the app (`autoindex_format json`). Subfolders become groups.

With `MD_RUNBOOK_LIBRARY=/sop/` ([settings](#settings)) it is `/usr/share/nginx/html/sop` at
`/sop/`, with the same rules, and the app reads the library there. Mount the folder:

```sh
docker run --rm -p 127.0.0.1:8080:8080 --read-only --tmpfs /tmp \
  -v ./runbooks:/usr/share/nginx/html/runbooks:ro md-runbook-web
```

or build it into an image of your own:

```dockerfile
FROM ghcr.io/smojon/md-runbook-web:VERSION
COPY runbooks/ /usr/share/nginx/html/runbooks/
```

The files must be readable by the container's user (`chmod -R a+rX runbooks`). Without the
folder, `/runbooks/` answers 404 and the app shows no library.

**The folder is public to anyone who can reach the web app**: every file in it is listed and
readable without logging in, as the app itself is. Put nothing there you would not hand to every
user. Keep the container inside your network if the runbooks are internal.

Hidden files and folders (`.git/`, `.env`, `.draft.md`) answer 404 even when asked for by name.
Symbolic links to files of another owner (a link to `/etc/passwd`) are refused
(`disable_symlinks if_not_owner`). But a git checkout's other files, backups (`deploy.md~`) and
anything else are served.

```
runbooks/
├── index.json          optional: names, titles, folders, signedOnly
├── allowed_signers     optional: the signers users can choose to trust
├── restart-api.md
└── databases/
    └── restore.md      listed under "Team runbooks · databases"
```

- **index.json** (optional) lists the runbooks instead of the folder listing: the app reads it
  first. Titles default to the runbook's `# heading`, folders to its subfolder.

  ```json
  {
    "signedOnly": true,
    "runbooks": [
      "restart-api.md",
      { "path": "databases/restore.md", "title": "Restore a database", "folder": "Databases" }
    ]
  }
  ```

- **allowed_signers** (optional, OpenSSH's format, the same file as md-runbook-gate's):
  - The app shows its names and key fingerprints under **Trust these signers**, and asks first.
    It also shows what a pattern such as `*@example.net` lets a key sign as.
  - The app never trusts them by itself. The server vouches for itself, so whoever can change the
    runbooks can change this file too.
  - Trust counts for this library only. A key you remove from the file stops counting in the app.
  - Once trusted, a signed runbook says **Signed by alice@example.net: these steps verified**,
    with its signed name and version. Otherwise it says **Partly signed**, **Signed, unknown
    signer**, **Not signed** or **Changed since signing**
    ([signed runbooks](../../docs/features/signed-runbooks.md#in-a-hosted-library)).
  - Lines with options OpenSSH doesn't know are skipped, as OpenSSH skips them.
- **`"signedOnly": true`** in index.json: only verified runbooks open. Verified means:
  - signed by a signer the user trusts for this library;
  - no runnable block outside the signature;
  - not expired;
  - not older than a version seen before.

  The others are listed as not openable, with the reason. Once a library asked for it, the app
  keeps it on if index.json stops asking, until the user agrees.
- Files are served with `Cache-Control: no-cache`; the app reads the library on start (at most
  once a minute) and on **Refresh**. Hidden files (`.name`) are neither listed nor served. The
  app refuses a file over 2 MB and a redirect to another server.
- **Another origin:** the phone apps read the library from anywhere. A web app served from another
  domain reads it only if the library's server allows that origin (CORS:
  `add_header Access-Control-Allow-Origin https://app.example.net always;`). This container sends
  no CORS headers on purpose: no site its users visit should read a library inside your network.
- **GitHub Pages** has no folder listing, so there the library needs an index.json. The Pages
  workflow publishes `apps/mobile/public/runbooks/` when it exists (Expo copies `public/` into the
  export). When the folder has no index.json, the workflow writes one listing its `.md` files.
