# The md-runbook app

The app runs runbooks on your servers over SSH from an iPhone, an Android phone or a browser.
It reads and writes the same Markdown files and output blocks as the VS Code extension. So a
runbook can move between the two.

It is not in the App Store or Google Play yet. To try it, see [Try it](#try-it) below.

The screenshots come from the app's CI run of 2026-10-22: an iPhone simulator, an Android
emulator and Chromium. They ran against a throwaway SSH server.

## A runbook

<img src="app/ios-runbook.png" width="320" alt="A runbook on an iPhone: rendered Markdown, a ticked task, a bash cell with its saved output, a second cell">

Runbooks look like a VS Code notebook:

- Markdown is rendered, and task boxes can be ticked; the tick is written to the file.
- Code cells have syntax colours, their saved output and a ✓ or ✗ for the last run.
- The line under each cell shows its language and options.
- The app follows the phone's light or dark setting, with VS Code's default colours.

## One tap to run, everything else one tap away

The top of a runbook has one button that does the obvious thing:

- **▶ Run all**;
- **▶ Resume** after a stop, from the failed or pending step on;
- **↻ Run again** when every step is done;
- **■ Stop** while it runs.

Next to it is how far the runbook is:

- `Step 4/7 · Push image` while it runs;
- `Step 4/7 failed`;
- `Done · 7 of 7`.

By the blocks' estimates, it also shows the share done, the time left and when it ends
(`41% · 4 min left · ≈ 14:32`). VS Code's status bar and `md-runbook run` use the same words.
A screen reader hears `Step 4 of 7`.

A running cell shows the same line as in VS Code over a thin bar: `running · 12s of about 30s`,
and `attempt 2/5` with `retry=`. Without an estimate, no bar: `running · 12s`.

Run all:

- stops at the first failure (unless the cell has `continue-on-error`);
- leaves proposals out, and says so;
- pauses for a host key, a secret or an input, as a single cell does.

Scrolled down during a run, a slim bar on top keeps the step and Stop in view.

**Run all waits at a step done by hand.** Such a step is a checklist item that isn't ticked
(`- [ ]`), between the block before and the next one. A card under it asks **Done by hand?** with
the item's text:

- **Done** ticks the box in the runbook and goes on.
- **Skip** goes on without ticking it.
- **Stop** ends the run there (Resume asks again).

The run bar says the run waits for you, and **↓ Answer** goes to the card. Ticked items never
wait, and a single cell's ▷ never waits. Items after the last block are asked once the run gets
there.

`manual-steps: continue` in the front matter turns this off (the items are then reminders), as in
VS Code ([syntax](syntax.md#steps-and-progress)).

**Runbook | Steps.** On a phone, a switch at the top, under the title, shows either the runbook
or its **Steps**. A browser window narrower than 900 px has it too.

The switch stays at the top while the runbook scrolls, and is remembered for each runbook. It
never switches by itself: while the run waits for you, **Steps** has a dot.

The run bar's headline (it has a ›), a tap on the rail and ⋯ More → **Show Steps** switch to
Steps. Going back to the runbook finds it where you left it.

**Steps** is the same view as VS Code's Runbook Steps view. At the top:

- Where the run is (the run bar's words), the bar, the share and the time left.
- **▶ Run all** / **■ Stop** (on a phone, where the run bar is out of sight).
- After a failure, **Step N of T failed**. **Retry step** runs that step again; **Resume** runs it
  and the steps still to do.
- Before a run, **Before you run: 1 confirmation · 1 secret to set · 1 value to type · 1 step by
  hand**. Tap a count to go to the first step that needs it: values open **Set Inputs**, secrets
  the Secrets screen.

Below, the `#`/`##` chapters are headings, and each step shows:

- its state as a symbol and a colour: ✓ done, ✕ failed, ▶ running, ❚❚ waiting for you, ○ to do;
- its number and its name;
- its time: `est. 2m`, or `12s of 1m` while it runs. After a run over its estimate,
  `took 3m10s (+40s)`; for a checklist item, `by hand`;
- what it will need (`needs your confirmation`);
- for a failed step, the last line of its error (stderr, else its output).

The ready check says what it answered, and a teardown not run yet says *offered*.

- **Tap a row** to see the step in the runbook (on a phone, the switch goes to Runbook).
- **Long press a row** for the step's actions, the same as its cell's ⋯. A screen reader offers
  them as the row's actions:
  - Run Cell, Run from Here;
  - Run Until Here, from the first step still to do up to this one;
  - Mark Step Done / Skipped, Unmark Step and the others.
- **A checklist item has a tick box**; ticking the one Run all waits at counts as Done.
- **The step the run waits at has the question's answers** as buttons, the same as the card
  under its cell:
  - **Done** / **Skip** / **Stop** for a step done by hand;
  - **Take down** / **Leave it up** for the teardown;
  - **Run** / **Cancel** for a confirmation, with the command and where it runs.

  Questions you type into (a value, a secret, a new host key) have **Answer**. It shows their
  card in the runbook.

**The rail on the left** shows the whole runbook at once, and stays beside the runbook on a
phone. It fills from the top as the run goes down, and has:

- a tick per step, where the step is in the runbook. Ticks show green done, red failed, pulsing
  while it runs, still with Reduce Motion;
- a crossbar per `#`/`##` chapter;
- a pale box for the part on screen.

Tap the rail for Steps. Press and drag along it: a bubble names the chapter and the step under your
finger. Let go to go there.

Its touch strip is 44 px wide, beside the cells rather than over them. The scrubber follows up
and down only, so a sideways swipe from the edge stays the system's back gesture.

**On a wide screen** (a tablet, a browser window 900 px or wider) there is no switch. Steps is a
panel on the left instead of the rail, always open. In it, the cells on screen are shaded and
the running step is in view.

The panel has the same header, rows and buttons (Run all stays in the run bar beside it). The
runbook keeps a readable width instead of stretching across the window.

**⋯ More** lists every other action, in the extension's groups and names: Review, Run, Steps,
Values, Assistant, Share, Help. Each says when it matters. It has a search field: type part of a name
(Ctrl/⌘+K opens it with a keyboard).

A cell's **⋯**, or a long press on it, has the cell's own actions:

- Run Cell, Run from Here, Run Until Here;
- Step Through Lines;
- Mark Step Done / Skipped;
- Clear Outputs Above / Below;
- Explain Output;
- Approve / Reject a proposal.

The [cheat sheet](cheatsheet.md) has them all.

## Assistant, proposals and reports

- **Assistant** (⋯ More → Assistant): Suggest Next Steps, Explain Output, Summarize Incident.
  They use Claude and your own Anthropic API key, kept in the phone's keychain. As in the
  extension:
  - nothing is sent before you confirm, with the size, the leak check and a preview;
  - outputs are redacted, and names pseudonymized with a map that stays on the device;
  - suggestions arrive as proposed cells.
- **Copy for AI** and **Paste AI Proposal** work with any chat assistant through the clipboard.
- **Check for Leaks** lists secrets and internal names in the runbook.
- **Proposals** never run until approved on this device. The card says which account the cell
  will run as. **Approve** uses the extension's built-in command policy:
  - allowed commands in one tap;
  - others after typing `run`;
  - denied ones not at all.
- **Share**: Export Report (HTML or PDF) and Share Runbook, through the share sheet. In a
  browser, the report downloads and the PDF goes through print.

## Hosts and the app's key

<img src="app/ios-hosts.png" width="320" alt="The Hosts & settings screen: one host, the app's public SSH key with a Copy button, and Signing runbooks with the name for signatures">

**Hosts & settings** is the gear at the top right of the start screen. There you add each server
once: a name, its address and the user to log in as.

The app makes its own SSH key on first use. On phones, the private key is made inside the secure
hardware (the Secure Enclave on iPhones, Android Keystore). It can't be read out, not even by the
app.

You copy the public key into `~/.ssh/authorized_keys` on each server, or let **Install my key…**
(on a host) do it. It logs in once with that account's password, after checking the server's
key. It adds the public key and forgets the password.

The app never stores a password or reads a private key file.

- **Face ID or a fingerprint** (Hosts & settings → This app's SSH key): each SSH login and
  signature asks for it. The phone's hardware enforces it, so a lost phone can't use the key.
  Turning it on or off makes a new key: put its public key on your hosts again.
- **A passkey** (the web app, Hosts & settings → **Use a passkey**): the key is a passkey for the
  web app's site. Windows Hello, Touch ID, your phone or a security key keeps it.
  - The browser never hands it to the app. Each SSH login and each signature asks for your
    fingerprint, face or PIN.
  - The key's line starts with `verify-required`, so the server also refuses a signature made
    without that check.
  - A passkey needs a page the browser trusts (https), and hosts with OpenSSH 8.4 or newer.
    Nothing changes on the server.
  - Without a passkey, the web app's key is one the browser won't export, kept for the site.
  - On a plain `http://` page (not `localhost`), the web app makes no key. Open it over https.
- **A certificate** (Hosts & settings → This app's SSH key → Certificate): for hosts that trust
  your company's SSH certificate authority (CA). No `authorized_keys` line per phone.
  - Send the app's public key to your CA. Attach the `…-cert.pub` it gives back: **Paste** or
    **From a file**.
  - The app shows its key ID, users (principals), expiry, restrictions and CA. It checks the
    CA's signature where the device can, and refuses one that doesn't check out.
  - Logins send it first, then the key alone. Outside its dates (5 minutes of leeway) it isn't
    sent.
  - The start screen warns when it expires soon, has expired or isn't valid yet. **Remove**
    takes it off.
  - A new key drops it: the CA signs the new key again.
  - Not with a passkey. See [SSH certificates](features/ssh-certificates.md).
- **Groups**: give hosts a group (a customer, a site, a team); Hosts & settings filters by group.
  A cell's ⋯ → **Run on a Group…** runs it on each host of a group in turn. The output has a
  section per host; hosts whose key isn't trusted yet are skipped, with a note.
- **Share hosts**: the listed hosts as a `hosts.json` file or a QR code, for a colleague's app.
  When a group is picked, the listed hosts are that group. A list never holds a private key: each
  phone puts its own public key on the hosts.
- **Import…** (or Scan a code) shows the list first, and leaves hosts with names you have alone.
  It trusts the sender's host keys only if you say so.
- **A reinstall starts empty** (iPhone, 0.39 on). The Keychain keeps its items through an
  uninstall. So the first start after reinstalling deletes what it finds there:
  - relay tokens, stored secrets and other tokens;
  - the app's SSH key and its certificate.

  It deletes only when 0.39 or later ran on the phone before, and the app has no data yet. An
  update keeps everything. A reinstall straight from 0.38 keeps what 0.38 left.

## Trusting a server

<img src="app/android-trust.png" width="320" alt="On Android: First connection to ci, with the server's SHA256 fingerprint and Trust and run">

On the first connection the app shows the server's fingerprint and waits until you trust it.
Nothing is sent before that. If a trusted server later shows a different key, the app stops and
says so.

## Running cells and lines

<img src="app/ios-line-run.png" width="320" alt="A cell after a line run: Output · exit 0 · lines 1, with the command echoed">

The ▷ beside a cell runs it in a shell on the selected host. The shell stays open between cells,
as in the extension's session mode.

Each runbook has its own shell on a host. So one runbook can't read another's secrets, or change
the commands its cells run with.

As in the extension, `exit N` in a cell ends the shell. The cell gets exit code N, and the next
cell starts in a new shell. Use `return N` to leave a cell early and keep the shell.

Tapping a line opens its actions:

- **Run line**, **Run lines 1-N** and **Run lines N-end**.
- **Step from here**, or **Step through** for the whole cell. A command runs, then the app waits
  before the next one, with **Run next** and **Continue**.
- **Check**, to mark lines and run only those.

A cell with `retry=` runs again until it passes, `every=` apart, as in the extension. The cell
says which attempt is running, or when the next starts, and Stop ends the wait. Only the last
attempt's output is kept (`attempts=`).

A risky command (`delete`, `apply`, `rm -rf`, `helm upgrade`, …) or the `confirm` option shows a
card under the cell. The cell runs only after **Run**; Run All waits there, and stops if you
cancel. A runbook's `no-confirm` counts only when **Hosts & settings** allows it
([safety](features/safety.md)).

The output block records which lines ran (`lines=`), as the extension writes it.

A runbook with `kube-context:` runs a cell only while kubectl on the host is on that cluster. See
[Kubernetes](features/kubernetes.md), where the ops host keeps cluster access off the phone.

A cell with `host=NAME` runs on that host, whichever one is selected. The first time a runbook
sends a cell to a host other than the selected one, the app asks. A runbook from a link could
otherwise choose your production server.

An approval card names the host the cell runs on.

The app runs `sh` and `bash` cells on Linux and macOS servers. It runs `pwsh`, `powershell` and
`cmd` cells on Windows servers (OpenSSH Server, the Windows feature).

Nothing to set up: on a Windows server, the app finds Windows PowerShell by itself. **Hosts & settings**
shows what each server runs after the first connection. As in VS Code:

- PowerShell cells share one session: variables, functions and the folder carry over;
- `cmd` cells each run in a `cmd.exe` of their own.

`os=` blocks follow the server: `os=windows` runs on Windows servers, `os=linux,macos` on the
others. A cell for the other kind of server shows why it doesn't run there.

**Hosts & settings → Output history** sets how many earlier outputs each cell keeps in the file,
for **Compare With Previous Run**. They are collapsed under the cell's latest output. **Latest
only** keeps none, as the extension does by default.

**Cloud console lists** turns AWS and Google Cloud JSON output (EC2, EKS, Compute Engine, GKE,
Cloud Run) into a list. The list has a link to each resource in the console.

<img src="app/web-line-actions-dark.png" width="720" alt="The web app in dark mode: a code line tapped, with Run line 2, Run lines 1-2, Check, Breakpoint and Explain under it">

## Notifications

The first **Run all** offers a notification when a run is done, fails or waits for you. Waiting
for you means:

- a value to type;
- a risky command to confirm;
- the teardown offer;
- a step done by hand.

Notifications come while the app is in the background, or, in a browser, while the tab is hidden.

The system asks for the permission only after **Notify me**. **Not now** isn't asked again, and
**Hosts & settings → Notifications** turns them on or off.

They say what the run bar says (`Deploy checkout` · `Step 4 of 6 failed — Push image`), and a
tap opens the runbook at that step. Nothing leaves the device: they are local notifications, not
push.

A phone doesn't keep a backgrounded app running:

- iOS suspends md-runbook about half a minute after you leave it (the time it asks for while a
  cell runs).
- Android 14 and later freeze it about ten seconds after it is cached, closing its connections.

A run in progress stops there; the step that was running may be cut off with its connection.

So when you leave the app during a run, it schedules a notification for about then. It says the
run is paused. If the run ends or waits first, that one is taken back and you get the result
instead.

Back in the app, the run shows where it stopped, and **▶ Resume** goes on. A browser keeps a
hidden tab running (more slowly), so the web app has no paused notification.

## In a browser, through the relay

<img src="app/web-relay-run.png" width="720" alt="The web app after a line ran over SSH through the relay">

A browser can't open SSH connections, so the web app goes through a small relay you run
yourself ([apps/relay](../apps/relay/README.md)). SSH still runs in the browser: the relay only
sees encrypted traffic. It only connects to the servers on its list.

**Hosts & settings → Relays** holds the relay's address and token. The web app reaches every
host through the first relay.

- **This server's relay:** a proxy or tunnel may send `/v1/` to the relay, next to the web app.
  When the web app's own address answers `/v1/server-info` as a relay, the address is filled in.
  It is shown as "this server's relay"; an address you set yourself is never replaced by it.
- **The token:** you still enter it, even for this server's relay. It travels as a WebSocket
  subprotocol, so only letters, digits and `-._~!#$%&'*+^|` work. Make one with
  `openssl rand -hex 32`.

### Pairing a phone's browser

To use the web app in a phone's browser (through a tunnel, for example) without typing the token
there:

1. **On the laptop**, open Hosts & settings → Relays → **Pair a device**. It shows a QR code with
   the relays' addresses and tokens.
   - **With the hosts and their trusted host keys** adds your hosts. On by default when a host
     goes through a relay.
   - The code holds a secret: anyone who scans it can use your relay. Show it only to your own
     device.
   - The code hides itself after a minute (**Show again**).
   - **Copy pairing link** copies the same as a link, `https://<web app>/pair#mdrb-pair.v1.…`, to
     open on the phone instead.
   - The code also hides when the app goes to the background, so the app switcher doesn't show it.
2. **On the phone**, open the md-runbook app, or the web app at its public address. Then open
   Hosts & settings → Relays → **Pair with another device**, and scan the code.
   - A pairing link opens the **web app** in the phone's browser, not the md-runbook app. The
     relay and its token are then saved in that browser. For the app, scan the code.
3. The phone asks **Set up the relay from this code?** (or **…from this link?**), and shows the
   relay and the hosts.
   - Hosts with a name it already has are left alone.
   - **Trust the keys of the hosts behind a relay** has a switch per host. It says why when it is
     off. On by default only:
     - for a code scanned with **Pair with another device**;
     - for a new host in none of your groups;
     - when the relays and their tokens stay the same.
   - A code scanned elsewhere (**Scan a code** on the start screen) or a link: all off.
   - **Trust the other hosts' keys** (or **Trust the host keys in this list**): one switch, off.
     Imported hosts lists work the same way.
   - Each host shows its key's `SHA256:` fingerprint, to compare with the other device.
   - A host that joins one of your groups is marked, with a warning.
4. The phone shows **This device's key**, with **Copy** and as a QR code: **Add this key to
   the server's authorized_keys**. The app can't put the key the browser made on a server you log
   in to without a password. So whoever looks after the server adds that line.
5. **The signers, to compare.** The code also carries the signers the laptop trusts: per team
   library, its address and the keys' fingerprints. **With the signers this device trusts for N
   libraries, to compare** sets this, on by default.
   - The phone keeps them on **Set up**, never as trust.
   - On the phone, you then press **Trust these signers** for that library. Each key says
     **Your other device trusts this key** or **Your other device doesn't trust this key**.
   - The prompt says **The same keys your other device trusts for this library**, or that they
     differ. A difference is a key the laptop doesn't trust, or one it trusts that the library no
     longer publishes. A library whose list changed between your two devices shows here.
   - A link can confirm or warn about the keys the library publishes. It can't add one, and
     trusting is still your press.

The token is never in a URL's query. A pairing link carries it in the fragment, the part after
`#`, which browsers never send to a server.

The app reads the fragment once, when the page loads. Before asking, it removes the fragment from
the address bar and the history (`history.replaceState`).

The browser camera needs a secure page (https, or `localhost`). On an `http://` address the app
says so: use **Copy pairing link** instead.

A hosts list (Share hosts) may name the relay's address (**With the relay's address**), never its
token. Import hosts then offers **Use the relay at …**:

- It adds that relay after yours while there is room. Your relays and their tokens stay.
- With two relays already, it says that it replaces your second, with its token.
- The new relay has no token yet: enter it under Relays.

The pairing code is `mdrb-pair.v1.` followed by deflated JSON in base64url (as `rb=` links):
`{"format":"md-runbook pair v1","relay":"wss://…","token":"…","relays":[…],"hosts":[…],"signers":[…]}`.

- `relays` (0.38): `[{"url":"wss://…","token":"…"}]`, every relay in order, sent with two.
  `relay` and `token` are its first, for an older app.

`hosts` is in the hosts list's format. `signers` is
`[{"library":"https://…/runbooks/","fingerprints":["SHA256:…"]}]`, with at most 8 libraries, 32
keys each; an app before 0.25.0 ignores it.

The relay and a 64-character token make a 57 × 57 code (version 10).

Each host with its key adds about 300 characters. So with more than one or two hosts the code gets
large. With such a code, the card warns that a phone may not read it.

15 hosts are about the most one code holds. For more, leave the hosts out and use Share hosts.

### The public address

Share links, QR codes and pairing links start with the web app's **public address**. That is the
address other devices reach it at, not the one the page was opened from. On the laptop that runs
the container, the page is `http://localhost:8080`, but a phone needs the tunnel's
`https://….trycloudflare.com`.

The address comes from, in order:

1. **Hosts & settings → Public address of this web app** (web), when set;
2. the container's `MD_RUNBOOK_PUBLIC_URL` ([apps/web](../apps/web/README.md#settings));
3. the page's own address.

It must be `https` (`http` only for `localhost`).

Addresses on the page's own address follow it. For example:

- a library copy's `http://localhost:8080/runbooks/restart.md` is linked to as
  `https://<public address>/runbooks/restart.md`;
- the relay `ws://localhost:8080` is handed on as `wss://<public address>`.

On an `http` page with no `https` public address, QR codes keep the app's own
`mdrunbook://open?…` links.

## Through a relay: an ops host that only dials out

An [ops host that only dials out](features/ops-outbound.md) has no port to reach:

- Its connector keeps a connection to your [relay](../apps/relay/README.md) (pairing mode).
- The app reaches the host through the relay, on iOS, Android and the web (0.38).
- As in VS Code ([Through a relay](features/hosts.md#through-a-relay)), SSH is encrypted from the
  app to the host.

1. **Hosts & settings → Relays**: the relay's address and client token. **Add a second relay**
   adds one more, tried when the first fails before SSH starts.
2. The host: turn on **Through a relay** and give its **Name at the relay**.
3. **Compare the fingerprint before you trust it** on the first run, or pair (below). A relay in
   the wrong hands could pose as the host at a first connection.

- **Name at the relay:** `a-z`, `0-9` and `-`, up to 63.
- **Host name and port** still name the trusted host key. Turning **Through a relay** on or off
  keeps it. A different server behind the relay shows a changed key, and nothing is sent.
- **Tokens** are kept in the phone's Keychain or Keystore (on the web, in the browser's storage),
  one per relay. A connector's token (`mdrbc-…`) is refused, as is one under 24 characters.
- **Not set up yet:** a runbook says **This host goes through a relay; none is set up yet** (or
  that no token is saved), with **Set up the relay**.
- **Pairing** (Relays → **Pair a device**) hands on every relay, and the hosts with their keys:
  - **With the hosts and their trusted host keys** is on by default with a host behind a relay.
  - Scanned with **Pair with another device**, those keys are ticked by default. Keep them only
    if the code came from your own device.
  - When they aren't ticked: [Pairing a phone's browser](#pairing-a-phones-browser).
- **Shared hosts lists** carry the host's name at the relay. An app before 0.38 ignores it and
  would try the host name directly: update the apps first.
- **In a browser**, a refused connection has no status. The app names the likely causes: the
  token, the name not allowed for it, the host's connector down, or the page's origin.
- **The web app's origin:** a browser always sends it. Unless the relay serves the web app's own
  address, list that address in the relay's `RELAY_ORIGINS`.
- **On a phone**, the relay's address must be `wss://` or `https://`: Android blocks `ws://`,
  even to the phone itself.
- **Forget relays and keys** (Relays) asks first, then removes:
  - your relays and every relay token;
  - the hosts reached through a relay, with their trusted keys (pairing again adds them back);
  - this app's SSH key and its certificate: put the new key on your hosts.

  It also closes open shells, so running steps stop. Stored secrets and library tokens have their
  own **Forget**.

What the errors mean (the same as in VS Code):

| Error | What to do |
| --- | --- |
| `HTTP 401 (token refused…)` | The token is wrong or revoked: set it again. |
| `HTTP 403 (token not allowed for NAME…)` | The token doesn't cover this name: ask the relay's operator. |
| `HTTP 503 (ops host NAME not connected to this relay)` | The host's connector is down, or uses other relays. |
| `HTTP 503 (ops host NAME is busy…)` | Its connector is at its session limit: try again later. |
| `HTTP 504 (ops host NAME didn't answer)` | The connector didn't open the session within 10 s. |
| `HTTP 429 (too many connections or failed tokens…)` | Wait, then try again. |
| `no pairing mode there` | The relay is too old, or pairing mode is off there. |

- With two relays, the next one is tried on a bad address or token, a network error, a timeout or
  a refusal. If both fail, the error names each one's reason.
- Once SSH has started, nothing is retried.

## Parameters, secrets and inputs

As in the extension, a value never becomes part of the script. `${param:NAME}`, `${secret:NAME}`
and `${input:NAME}` run as `${NAME}`, and the value is passed in the environment.

- **Parameters:** a runbook whose cells use `${param:NAME}` shows a **Parameters** card. It has
  one field per parameter, with the front matter's default as placeholder. The values are
  remembered per runbook.
- **Secrets:** the first time a cell needs `${secret:NAME}`, the app asks for it (masked). It
  stores it for every runbook:
  - on a phone, in the Keychain or Keystore;
  - in the browser, in the app's local storage, like its key.

  **Hosts & settings → Secrets** lists the stored names and forgets them.
- **Inputs:** `${input:NAME}` is asked for the first time a cell needs it, and kept while the
  runbook is open. Names ending in `_PASSWORD`, `_TOKEN` or `_SECRET`, and
  `${input:NAME:secret}`, are masked.
- Secret values are redacted from the live output and from the saved output block.
- **Captured values:** a cell with `capture=NAME` keeps a value from its output for this session.
  Later cells use it as `${out:NAME}` (`capture-secret=` values are redacted). As in the
  extension, your own cells don't use a value an assistant's cell captured.
- **Breakpoints:** tap a line → **Breakpoint** (a red dot). Breakpoints last while the runbook is
  open. The cell then runs command by command and pauses before it:
  - **Run next** goes one command on;
  - **Continue** goes to the next breakpoint.

## Signed runbooks

A runbook signed with **Sign Runbook** or `md-runbook sign` shows which version is signed, and any
blocks changed since. The signer's name is only what the file says until a gate has checked the
signature. Then the banner shows the signer that gate accepted.

A server's key can be restricted to md-runbook-gate. There, the app runs the signed blocks by
their number in the signed manifest. The gate refuses anything else; the app finds the gate by
itself ([signed runbooks](features/signed-runbooks.md)).

**Sign Runbook** and **Co-sign Runbook** (⋯ More) sign with the app's own key, inside the phone's
secure hardware. A card at the top asks what VS Code asks, or shows the blocks you co-sign. It
asks for:

- a name and scopes, the first time;
- days of validity;
- a pattern for each value a signed block uses.

A signature to build on must check out, by the app's key or a key under
[Trusted signers](#trusted-signers):

- signing again keeps the name, scopes and patterns only from such a signature;
- co-signing adds yours only to such a signature;
- both cards show the scopes and patterns signed.

**Hosts & settings → Signing runbooks** sets your name for signatures. There you also copy the
key's line for the servers' `allowed_signers`.

### Trusted signers

**Hosts & settings → Trusted signers** is the one list of keys whose signatures the app counts.
The app counts them for the team library and for
[run reports](features/run-reports.md#required-and-signed-reports) alike. Each entry says where it
counts:

- **From the team library at runbooks.example.net:** a key you trusted from that library's
  `allowed_signers` (Team runbooks → **Trust these signers**). It counts for that library's
  runbooks only, and stops counting once the library no longer publishes it. Such a key is
  flagged **No longer published**, also while the library can't be read.
- **Added by you:** `allowed_signers` lines you paste under **Add signers**, in OpenSSH's format,
  as on the servers. They count for every runbook: the team library's, and runbooks from files
  and links. Ed25519, ECDSA, RSA and security-key signatures are checked on the device.

**Remove** takes a key off the list.

A runbook is **verified** only when its signature checks out with a key that counts for it. It
must check out under the name its signature block gives:

- **Whole runbook verified:** signed with manifest version 2, and the text is as signed. The text
  includes prose, front matter, checklists, PowerShell and cmd blocks (outputs and ticked boxes
  aside).
- **These steps verified:** signed before manifest version 2. Only the bash blocks and runbook
  calls are signed; the text around them may have changed. Not enough to require run reports.
- **Partly signed:** signed before manifest version 2, with PowerShell or cmd blocks the
  signature doesn't cover. Not verified.
- **Changed since signing:** a block changed, or (manifest version 2) any of the text. Not verified.

## Saving

<img src="app/web-saved.png" width="720" alt="A runbook opened from a file, with Saved and Save to the file">

The app keeps every runbook you open, with its outputs, until you remove it. A runbook opened
from a file stays linked to it, and **Save to the file** writes it back.

Saving to the file works on Android, on iOS, and in Chrome and Edge; other browsers download the
file instead. If the file changed elsewhere since it was opened, the app asks whether to
overwrite it or load that version.

**Open a link…** on the start screen opens a runbook from an `https` address. A GitHub or GitLab
file page works too.

Runbook links (`mdrunbook://open?…`) open the runbook directly, with the host and parameter
values they name. VS Code's **Open in the App** copies one; pager alerts and co-sign requests
carry them too.
Nothing runs from a link, and the runbook says whether it is signed.

The same link opened again (each click on an alert's link) opens the same copy with the new
values. That holds as long as the runbook at that address is unchanged. **Start Incident** makes
a copy per incident.

**Scan a code** opens the same from a QR code (a label on a machine, VS Code's **Make QR Code**).
To hand a runbook on:

- **⋯ More → Share → Show QR Code** shows a code of this runbook for another phone;
- **⋯ More → Share Runbook** hands the file on.

More in [Moving between VS Code and the app](switching.md#runbook-links).

### Edit as Text

**⋯ More → Edit as Text** opens the runbook's Markdown: Edit, Preview, or back to Runbook.

- Save, Undo and Discard; the lint problems under the text, a tap goes to the line.
- The text is highlighted while you type:
  - Markdown: headings, bold, italic, links, inline code, lists, quotes, front matter;
  - code blocks: the fence, the language and cell options such as `timeout=` or `os=`;
  - md-runbook's outputs, notes, run history and signatures;
  - in the app's light or dark colours.
- On iOS and Android, **Hosts & settings → Edit as Text → Highlight while editing** turns the
  colours on or off. Turn it off if the cursor jumps or typing lags.
- Highlighting is on by default on Android, and off on iOS, where colours can go stale after
  emoji such as ✅.
- In the web app, the text has line numbers. Its text field is the browser's own: its undo, find
  (Ctrl+F) and screen reader work.
- In the web app, Tab puts two spaces; Shift+Tab, or Esc then Tab, leaves the field.
- In a long runbook (from 50,000 characters), the colours follow a moment after typing.
- A very long runbook (over 500,000 characters) is shown without colours.

## Team runbooks

A team can host its runbooks in a folder on a web server. The web app's container serves one at
`/runbooks/` ([apps/web](../apps/web/README.md#a-team-library)). The start screen lists them
under **Team runbooks**, by subfolder.

Each row shows its signed name and version (`ops/restart, version 4`) and its signature:

- **Signed by alice@example.net: whole runbook verified** or **these steps verified**;
- **Partly signed**;
- **Signed, unknown signer**;
- **Not signed**;
- **Changed since signing**.

[Trusted signers](#trusted-signers) says what each means. The opened copy's banner says the same,
checked the same way.

- **What "verified" means:** the signature checks out with a key under **Trusted signers** that
  counts for this library. That is a key trusted from it, or added by you. The signature also
  covers every block the app could run.
  - **Whole runbook verified** covers the text too.
  - **these steps verified** (signed before manifest version 2) covers the bash blocks and runbook
    calls only.
- **Flagged in the row:**
  - a signed name that is not the end of the file's path: a signed runbook served under another
    name. `ops/restart` fits `ops/restart.md`, not `restart.md` or `staging/restart.md`;
  - a version older than one of this file this library showed before: someone put an old version
    back;
  - an expired signature (which is not verified).
- **Opening one makes your copy**: your runs and outputs stay in it, and the file on the server
  is never changed. Opening it again opens your copy; remove it like any runbook.
- **Update available:** when the file on the server changed, its row offers **Update** and
  **Keep mine**. Update checks the new version's signature again and takes it, keeping the
  outputs of the blocks that didn't change. It asks first in these cases, and again if the
  library changed while it asked:
  - outputs would be lost;
  - your copy has changes of its own (edits, ticked boxes);
  - the new version is no longer signed, or is signed by someone else or with another key;
  - the new version changed since it was signed, is partly signed, expired, or older than your
    version.
- **Keep mine** hides that version until the next one.
- **A copy the library refuses** is never a dead end: its row offers **Replace with the library's
  version**. **Keep mine** is not offered when keeping would leave a copy the library refuses.
  Such a library opens verified runbooks only, and your copy is:
  - edited;
  - older than the version it has now;
  - or no longer signed by a key you trust.
- **Signers:** if the library publishes an `allowed_signers` file, **Trust these signers** asks
  **Trust these keys for the team library at …?**. It says in a few points what trusting them
  does. It shows each name and key fingerprint, and what a pattern such as `*@example.net` lets a
  key sign as.
  - The list comes from the same server as the runbooks, so it is that server vouching for
    itself. Compare the fingerprints with what the signers tell you. Or, on a device
    [paired](#pairing-a-phones-browser) with one that trusts them, compare with what that one
    trusts (each key says so).
  - Trust counts for that library only. Once trusted, the app checks the signatures itself.
  - **Stop trusting** undoes the trust. A key the library no longer publishes stops counting and is
    offered to forget.
  - [Hosts & settings → Trusted signers](#trusted-signers) lists every trusted key with where it
    counts, and **Remove**.
- A library can open **verified runbooks only** (`"signedOnly": true` in its index.json):
  - The others are listed, greyed out, with the reason. Reasons: unsigned, unknown signer, partly
    signed, expired, signed under another file's name, older than a version seen before.
  - Your copy is checked again when you open it from there.
  - A copy that isn't verified any more doesn't run wherever you open it. That includes a copy
    pinned on the start screen, or in a library that isn't listed or can't be read. The
    runbook screen says why.
  - Once a library asked for verified runbooks only, the app keeps that on if index.json stops
    asking. It stays on until you tap **Open unverified runbooks too**.
- The list is read on start, at most once a minute. The refresh button next to **Team runbooks**
  reads it again, as does pulling the list down on a phone. Offline, your copies still work,
  and the runbooks read before stay listed.

- **A runbook link to a file in the library** (`/open?url=https://<web app>/runbooks/restart.md&…`)
  opens **the library copy**. Such links come from an alert, a mail or Show QR Code.
  - It is the same copy Team runbooks opens, with its outputs and Update / Keep mine. It is not a
    second copy.
  - The link's `p.NAME=` values and `host=` are filled in.
  - The library's rules hold as from the list: a library that opens verified runbooks only
    refuses an unverified one.
  - The library also refuses a file it doesn't list. When it can't be read and you have no copy
    yet, it says to try again later.
  - The link's `sha256=` pin is checked against the library's file, and **Open only signed
    runbooks from links** still applies.
  - The library is read first if it hasn't been yet.
  - An address under the web app's public address counts as the library's too.

**On the web**, the library is the app's own `/runbooks/`, if its server has one. It can also be
the folder its server names (`MD_RUNBOOK_LIBRARY=/sop/`: [apps/web](../apps/web/README.md#settings)).
**On a phone** (or for a library elsewhere), set its address:

- **Hosts & settings → Team library:** type the folder's `https` address
  (`https://runbooks.example.net/runbooks/`). `http` works only for `localhost`. No `user@` before
  the host, no backslashes or blanks.
  - **Check** reads it and says how many runbooks it has, **Save** keeps it, **Remove** forgets it.
  - The app keeps the address as parsed (host in lower case), and that is the address it reads
    and shows.
  - **Forget the versions seen** clears the versions the app remembers for this library. Use it
    after a runbook was renumbered, or signed with too high a version by mistake.
- **A link:** `mdrunbook://library?url=https%3A%2F%2Frunbooks.example.net%2Frunbooks%2F` (or the
  web app's `/library?url=…`) asks `Add the team library at runbooks.example.net?` before adding it.
- **A QR code:** **Share library** in that section shows the link as a QR code. On another phone,
  **Scan a code** (or the camera) adds the library after the same question.

The phones read the library directly; a web app on another domain needs the library's server to
allow it (CORS). No tokens or passwords are sent: the library is for runbooks anyone who can reach
the server may read. A file over 2 MB, or a redirect to another server, is not read.

## Try it

- **Web:** `cd apps/mobile && npm ci && npx expo start --web`. To run cells, also start the relay
  ([its README](../apps/relay/README.md)) and set its address and token under **Hosts & settings → Relay**.
- **Android or iOS:** `npx expo run:android` or `npx expo run:ios` in `apps/mobile` builds the
  app for an emulator or a connected device. The phone builds need the Android SDK or Xcode.
- **Store builds:** not published yet. The steps are in [apps/mobile/STORE.md](../apps/mobile/STORE.md).

## Not there yet

- The app is in English only; its texts are in one file (`apps/mobile/src/i18n.ts`), ready for
  translation.
- The web app isn't hosted by md-runbook yet. It needs its own domain, because it keeps its SSH
  key in the site's local storage. Any other site served from the same address could read that
  storage.
- To host the web app yourself, use the container the release publishes
  ([apps/web](../apps/web/README.md)). Its settings are `MD_RUNBOOK_PUBLIC_URL`,
  `MD_RUNBOOK_LIBRARY` and `MD_RUNBOOK_CONNECT_SRC`. The last one limits where the page may send
  its tokens ([details](../apps/web/README.md#where-the-page-may-connect)).
- Signed runbooks: no secret values in signed cells. Signing in the app doesn't check each
  command with `bash -n`, as VS Code and the command line do
  ([details](features/signed-runbooks.md)).
