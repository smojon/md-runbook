# Command line: run runbooks in CI, on servers, on a schedule

`md-runbook run` runs a runbook without VS Code. It uses the extension's parser, shells, cell
options, checks, retries, redaction and output format. It writes the outputs into the file the
same way.

So a runbook you step through in VS Code also runs unchanged in:

- GitHub Actions, GitLab, Azure DevOps or Jenkins;
- cron or Task Scheduler.

```sh
md-runbook run deploy.md --param TARGET=staging --report report.html --junit junit.xml
```

It runs the code blocks in order and stops at the first failed step. It exits with:

| Code | Meaning |
|---|---|
| `0` | every step passed (or was skipped) |
| `1` | a step failed, or could not run (see below) |
| `2` | wrong usage (unknown option, missing file), or a problem found before the first step: nothing ran (see [Part of a runbook](#part-of-a-runbook) and [What runs, what doesn't](#what-runs-what-doesnt)) |

## Getting it

It needs Node.js 20 or newer and nothing else (one bundled file).

- **npm:** `npx md-runbook run runbook.md`, or `npm install -g md-runbook`. The package
  [`md-runbook`](https://www.npmjs.com/package/md-runbook) is published with each release from
  0.19.2 on; `npx md-runbook@0.22.0 …` pins a version.
- **GitHub Actions:** the [action](#github-action) builds it from its own source at the version
  you pin.
- **From a clone:**

  ```sh
  git clone https://github.com/smojon/md-runbook && cd md-runbook
  npm ci && npm run compile
  node out/dist/cli.js run path/to/runbook.md
  ```

## Options

| Option | |
|---|---|
| `--check` | Run, but don't write the outputs into the file. |
| `--out FILE` | Write the runbook with its outputs to `FILE` instead of in place. |
| `--report FILE.html` | Also write the HTML report (the same as **Export Report (HTML)**). |
| `--pdf FILE.pdf` | Also write the report as PDF (see [PDF](#pdf)). |
| `--browser PATH` | The browser for `--pdf`. |
| `--junit FILE.xml` | Also write a JUnit report, one test case per step, for your CI's test view. |
| `--json FILE.json` | Also write the results as JSON: per step its number, line, status (`passed`, `failed`, `skipped`, `not run`), exit, message and (redacted) output, and its `label` when it has a `name=` or a ↓ line; in a runbook with setup or teardown steps also each step's `part` and the run's `setup`. |
| `--transcript FILE` | Also append each step to `FILE` as it runs: the command, every output line (`\| ` stdout, `! ` stderr), exit and time, redacted ([Transcript](history.md#transcript)). Off unless given. |
| `--param NAME=VALUE` | Value for `${param:NAME}` (repeatable). Without it, the front matter's default is used. |
| `--input NAME=VALUE` | Value for `${input:NAME}` (repeatable). Without it, the environment variable `NAME`. |
| `--yes` | Run blocks that ask for a confirmation in VS Code: risky commands and the `confirm` option. |
| `--from N`, `--to N` | Run only steps `N` to `M`, as the run's `▶ Step N` lines number them (see [Part of a runbook](#part-of-a-runbook)). |
| `--section TEXT` | Run only the steps under the headings that start with `TEXT` (repeatable). |
| `--keep-going` | Carry on after a failed step (the exit code is still `1`). |
| `--teardown`, `--teardown=always` | Also run the [teardown steps](setup-teardown.md) after a run that passed, or after a failure too. Without it they are listed, not run. |
| `--setup` | With `--from`/`--to`/`--section`: also run the ready check and the setup steps, so a resumed run brings back what is down. |
| `--setup-always`, `--no-setup` | Run the setup steps even when the ready check says up, or run neither them nor the check. |
| `--copy-folder DIR` | Where [runbook calls](calls.md) write the copies of the runbooks they run, relative to each one (default: next to it). |
| `--allowed-signers FILE` | Run only as signed: the signature is good by a key in `FILE` and not expired, nothing changed since signing, and parameters, inputs and captured values match their patterns. The runbooks its calls run must be signed and in its repository. Otherwise nothing runs (exit `2`); a captured value that doesn't match stops its step. See [signed runbooks](signed-runbooks.md#runbook-calls). |
| `--signers N`, `--revoked FILE`, `--floors FILE`, `--scope SCOPE`, `--name NAME` | With `--allowed-signers`: also refuse as a server's `gate.conf` would (two signers, withdrawn hashes, version floors, scopes), or a runbook signed under another name. Without them, these are not checked. See [signed runbooks](signed-runbooks.md#runbook-calls). |
| `--report-to-allowed ADDRESS` | Send the [run summary](run-reports.md) to the runbook's `report-runs:` address when it is ADDRESS: a host, or an address prefix. Repeatable and comma-separated, or set `MD_RUNBOOK_REPORT_ALLOWED`. Without it nothing is sent. A signed runbook that requires its report doesn't run then (exit `2`). The report is tried 3 times. Exit `3` means the run passed but its required report could not be sent; any other failed report is only a warning. |
| `--key KEY` | Sign the run summary with this SSH key (namespace `md-runbook-run`). A signed runbook with `report-runs-signed: true` needs it. |
| `--fresh-copy` | A runbook call that failed before starts a new copy, instead of continuing the one it ran (keeping the steps done there). |
| `--session` / `--isolated` | One shell process per shell for the whole runbook (like [session mode](session.md)), or one per block. Default: the front matter's `mode:`, else isolated. |
| `--timeout SECONDS` | Default timeout per block. The front matter's `timeout:` and a block's `timeout=` win. |
| `--bash PATH`, `--pwsh PATH` | The shells to use (default: as in the extension, e.g. Git Bash on Windows). |
| `--notify URL` | Post a summary to a chat webhook when the run fails (see [Notifications](#notifications)). Prefer the environment variable `MD_RUNBOOK_NOTIFY_URL`. |
| `--notify-on WHEN` | `failure` (default) or `always`; or `MD_RUNBOOK_NOTIFY_ON`. |
| `--quiet` | Print only the summary line. |
| `--no-progress-bar` | In a terminal, print the progress after each step instead of pinning it on the bottom line (see [Progress in a terminal](#progress-in-a-terminal)). |

## Part of a runbook

To resume a long run where it stopped, or to run one section of it:

```sh
md-runbook run upgrade.md --from 6                        # step 6 to the end
md-runbook run upgrade.md --from 6 --to 9
md-runbook run upgrade.md --section "3." --section "4."   # the sections "## 3. …" and "## 4. …"
md-runbook run upgrade.md --section Rollback
```

- **Steps** are numbered as the run prints them (`▶ Step 6 · upgrade.md:120 · bash`), and as
  Export Report numbers them. Every code block is a step, and the `os=` alternatives of one step
  share a number. A range doesn't change the numbers, so you can resume at the number a failed
  run showed.
- **`--section TEXT`** selects the steps under each heading whose text starts with `TEXT`, after
  the `#`s and spaces. It is case-sensitive: `"3."` matches `## 3. Deploy` but not
  `## 30. Clean up`.
  - A section includes its sub-headings and ends at the next heading of the same or a higher
    level.
  - Only `#` headings count, not underlined ones.
  - With `--from`/`--to` too, a step must be in both.
- The steps left out are **skipped**, not failed, and keep the outputs they have in the file.
  The JSON, JUnit and job summary show them as `not selected (--from 6)`.
- **Before anything runs**, the run stops with exit code `2` if:
  - `--from`/`--to` is outside the runbook or backwards;
  - a `--section` matches no heading;
  - nothing is selected;
  - a selected step uses `${out:NAME}` and only steps left out capture `NAME`. A run starts
    without captured values: select the capturing step too.

## Runbook calls

A ```` ```runbook ```` block runs another runbook as one step ([Running another runbook](calls.md)):

````markdown
```runbook name="Apply the release's changes" src="releases/${param:TO}.runbook.md"
ENV=${param:ENV}
CONTEXT=${param:CONTEXT}
TENANT=${param:TENANT}
```
````

`md-runbook run` follows it:

```text
▶ Step 5 · 3-upgrade.runbook.md:88 · runbook · Apply the release's changes · releases/72512.2611.runbook.md · copy releases/72512.2611.runbook.20261111-143012.md
  ▶ Step 5.1 · 72512.2611.runbook.20261111-143012.md:14 · bash
  ✓ exit 0 · 0.4s
  …
✓ Step 5 · releases/72512.2611.runbook.md: 6 done, 1 skipped
```

- The runbook called runs as a copy next to it, with only the parameters the block passes.
  `--copy-folder DIR` puts the copy elsewhere; the called runbook's file is not changed. The copy
  holds its outputs, and the call's output block records `runbook=`, `copy=`, `steps=` and
  `sha256=`.
- The call fails when a step of the runbook called fails, and the run stops there (unless
  `continue-on-error` or `--keep-going`). Run it again and the call continues in the same copy,
  keeping the steps done there. `--fresh-copy` starts a new copy.
- Values come from the command line as for any block: `--param`, `--input`, the environment for
  `${secret:}`, earlier captures for `${out:}`. A parameter of the runbook called with no default that the
  block doesn't pass stops the call before it starts.
- `--from`/`--to` count the call as one step; `section=` on the block selects part of the runbook
  called. `--yes` and `--keep-going` apply to its steps too.
- `--json` lists the call's steps under `call.steps`. The JUnit report and the GitHub job summary
  list them after the call, numbered `5.1`, `5.2`, …. In JUnit, their class is the copy.
- Refused before anything runs in it:
  - a file that doesn't exist;
  - a cycle (A calls B calls A);
  - calls nested more than 3 deep;
  - a parameter name the runbook called doesn't have;
  - a `section=` that matches no heading;
  - a `kube-context:` other than the caller's.

## Setup and teardown

A runbook's `setup` steps are skipped when its ready check (`ready`) says up. Its `teardown`
steps are listed, not run ([Setup and teardown](setup-teardown.md)):

```text
Setup: The lab: Rancher Desktop's Kubernetes (ka4), about 10 GB is already up - setup skipped
▶ Step 2 · guide-11.md:40 · bash · est. 4m
…
– Step 9 [teardown] · guide-11.md:210 · runbook: teardown, not run (--teardown runs it)
☐ teardown not run: run again with --teardown (or --from with its step) when you stop for the day
```

`--teardown` runs the teardown after a run that passed, `--teardown=always` after a failure too
(CI that must clean up). `--from 23 --setup` resumes and brings the setup back first if it is
down; `--setup-always` and `--no-setup` override the check.

## Derived runbooks

See [A runbook derived from a base](derive.md):

- `md-runbook derive BASE NEW` makes a project's own copy of a base runbook that keeps the link.
- `md-runbook base FILE` says what each side changed since. It exits with 1 when the base moved.
- `md-runbook base FILE --update` pulls the base's changes and keeps the project's.
- A base in a team library is named by its address. Add `--allowed-signers FILE`: it is read
  only when one of these signers signed it.

## Checking without running

`md-runbook lint file.md…` checks runbooks without running anything; see
[Checking runbooks](lint.md). It also lists prose that could be shorter, as `info`: these never
change the exit code, not even with `--strict`. `--prose-only` checks only the prose, for any
Markdown file; `--prose-baseline FILE` checks a whole repository as a ratchet
([A whole repository](lint.md#a-whole-repository)).

## How long it takes

`estimate=` on a block is the time a real run took, e.g. `estimate=2m30s`.
`md-runbook estimate file.md…` adds them up per `#` and `##` section and in all. It also names
the blocks without one:

```text
guide.md
  # Guide      –
  ## 1. Start  2m (1 block without an estimate)
  ## 2. Wait   1m30s
  Total: 3m30s (1 block without an estimate) for 3 blocks
```

In `md-runbook run`:

- a step's `▶ Step N` line shows its estimate;
- a step that took more than twice its estimate and over a minute more gets a warning, not a
  failure;
- in a terminal, the bottom line shows the progress and time left (see below);
- `--json` has `estimateSeconds` per step, the JUnit report an `estimate` property per test case.

### Progress in a terminal

In a terminal, the run's progress stays on the bottom line, as apt shows it. The output scrolls
above it:

```text
▶ Step 3 · deploy.md:24 · bash · est. 1m
Pulling image… done
Step 3/7 · 54% · 1 min left [################..............]
```

- The words are the same as in VS Code's status bar and the app's run bar.
- The line counts the steps as VS Code and the app do: a checklist item counts, the ready check
  doesn't. Its number can differ from the `▶ Step` lines, which `--from` and `--to` use.
- Unchanged, the line is drawn again every 5 seconds, so it comes back after a step's `clear`.
- The share shows only when every step left has an estimate. Otherwise: `at least 4 min left`.
- The bar is plain ASCII and as wide as the terminal leaves room for.
- On exit, on an error and on Ctrl+C, the terminal is given back as it was.
- `--no-progress-bar` prints the progress after each step instead:
  `[########............] 40% · 6 min left`.
- `TERM=dumb` gets those plain lines too, and so does a CI job in a pseudo-terminal (`CI` set,
  not `false` or `0`). Pipes, files and other CI logs get no progress lines.

## Signing runbooks

`md-runbook sign file.md --key KEY` signs a runbook for servers that run md-runbook-gate.

Signing again in place can't tell a pasted older block of the same name from the real one. So
a signing workflow always signs with `--out` into the published copies
([recipe](signed-runbooks.md#from-a-repository)).

`md-runbook verify file.md [--allowed-signers FILE]` shows what a signature covers and which
blocks changed since; see [Signed runbooks](signed-runbooks.md).

`md-runbook verify-run envelope.json --allowed-runners FILE` checks a signed
[run summary](run-reports.md#checking-a-signed-summary-on-a-server) as a server would. It prints
the runner and the summary, and exits 0 when the signature is good.

| Option of `sign` | Meaning |
| --- | --- |
| `--key KEY` | Private key, or a `.pub` whose key is in the SSH agent (`ssh-keygen -Y sign`) |
| `--signer NAME` | Name shown as the signer (default: the key's comment) |
| `--name NAME` | Runbook name, e.g. `ops/restart-api` (default: the old signature's, else the file name) |
| `--version N` | Version (default: one more than the old signature's, or than the `--out` file's when it is the same runbook signed already, else 1) |
| `--expires DATE`, `--expires-in DAYS` | Last day it may run (UTC) |
| `--scope NAME` | Where it may run (repeatable) |
| `--pattern NAME=RE` | What `${param:NAME}` may be: a POSIX extended regex for the whole value |
| `--out FILE` | Write the signed runbook to FILE instead. A signed copy there is the reference for the name, version, scopes and patterns |
| `--allowed-signers FILE` | Signing again: also trust an old signature by a signer in `FILE`, so its name, version, scopes and patterns are kept. Without it, only an old signature by `--key` counts. With `--cosign`, needed: only a signature by one of them is co-signed |
| `--record` | Sign the run record instead (outputs, notes and all: an incident, a drill); `verify` then says whether it changed since and, with `--allowed-signers`, checks each signature |
| `--cosign` | Add your signature to the signed runbook (or, with `--record`, the signed record) as it is |

### Publishing to a team library

`md-runbook publish file.md --library https://runbooks.example.net [--path ops/file.md]` sends a
signed runbook to the [library server](../../apps/library-server/README.md), which puts it into
the folder the web app serves. The upload token comes from `MD_RUNBOOK_LIBRARY_TOKEN`, never
from the command line.

The server takes it only when the whole runbook is:

- signed by one of the library's signers;
- unchanged since signing;
- not expired;
- named as its file;
- of a higher version than the one published there.

Exit code:

- `0` published (or already there);
- `1` refused (the reason is printed);
- `2` a usage error or no usable answer.

`md-runbook unpublish ops/file.md --library https://runbooks.example.net` removes one, with the
same token. Only where the server allows it (`LIBRARY_ALLOW_DELETE=true`). Exit code `1` when
it isn't there, removing is off, or the token is refused.

In VS Code: **Publish to Library…** and **Remove from Library…** (Share ▾). They keep the token
in VS Code's secret storage.

## Gate audit

`md-runbook audit gate.log… [--record incident.md] [--out audit.pdf]` reports what servers with
md-runbook-gate ran, from their logs. For every run it shows:

- the key, account and client;
- the runbook, version and signer;
- for a run an alert link started, the alert:
  `· for alert ApiDown (fingerprint 5f3c9e, started …)`;
- the parameters, exit code and duration.

It also reports the findings: refused requests, unsigned code, stopped runs. With `--record`, a
saved run record is matched against the log.

Exit code 1 when there are findings or recorded runs the log doesn't show. See
[For auditors](for-auditors.md).

```sh
journalctl -t md-runbook-gate -o cat --since yesterday | md-runbook audit - --out audit.html
md-runbook audit /var/log/md-runbook-gate.log --record runbooks/failover.20261026-2205.md --out audit.pdf
```

| Option of `audit` | Meaning |
| --- | --- |
| `--record FILE.md` | A saved run record to match (repeatable) |
| `--since DATE`, `--until DATE` | Only runs in this period (`2026-10-26` or `2026-10-26T22:00:00Z`) |
| `--runbook NAME` | Only this signed runbook |
| `--who KEY` | Only this key (fingerprint, an SSH certificate's key ID, or the gate's `--who` name) |
| `--out FILE` | `.html` (default `gate-audit.html`), `.pdf` (needs Chrome, Edge or Chromium) or `.json` |

A gate event is a JSON line. `audit` reads it:
- at the start of a line: the gate's file, `journalctl -o cat`, `kubectl logs`;
- after a time: `kubectl logs --timestamps`, `docker logs -t`, a container runtime's log file
  (`TIME stdout F `);
- after a syslog header with the tag `md-runbook-gate`: `/var/log/syslog`, `journalctl`,
  `journalctl -o short-iso`, RFC 5424.

Nowhere else. Other programs write text they don't control into the same log, such as
`sshd: …` lines. An event after such text is skipped, not read.

## SSH through the relay

An ops host can be [outbound only](ops-outbound.md): it opens no port and dials out to our
[relay](../../apps/relay/README.md) instead (pairing mode). `md-runbook relay-connect` is the
`ProxyCommand` that takes ssh there:

```sshconfig
Host ops-prod
  User ops
  HostKeyAlias ops-prod
  ProxyCommand md-runbook relay-connect --relay wss://relay1.example.net --relay wss://relay2.example.net --name prod-eu --token-file ~/.config/md-runbook/relay-token
```

Then `ssh ops-prod`. SSH runs end to end: the relay sees only encrypted traffic.

| Option of `relay-connect` | Meaning |
| --- | --- |
| `--relay URL` | A relay, `wss://…` (`ws://` only to `localhost` or `127.0.0.1`). Repeatable |
| `--name NAME` | The host's name at the relay: `a-z`, `0-9` and `-` |
| `--token-file FILE` | The relay token: once for all relays, or once per `--relay` in the same order. `~/` is your home folder |

- **Relays** are tried in order: the next one on a network error, a timeout (20 s) or a
  refusal. Once connected, nothing is retried.
- **Refusals** are named on stderr, such as
  `HTTP 503 (ops host prod-eu not connected to this relay)`.
- **The token** is read from `--token-file`, else from `MDRB_RELAY_TOKEN`. There is no
  `--token`: other users of the machine can read command lines.
- **The token file:** on Linux and macOS, one that others can read gets a warning
  (`chmod 600` it). It holds a client token: a connector's token (`mdrbc-…`) is refused, as is
  one under 24 characters.
- **Exit code:** `0` when the relay closed the connection normally, `2` for wrong usage. `255`
  when no relay connected (stderr has one line per relay) or the connection failed.
- **A failed connection** is a cut, or a close with an error code (any code but `1000` or
  `1001`). stderr names it: `the relay closed the connection (1011)`.
- **Host keys:** `HostKeyAlias` names the host in `known_hosts`, so the key is pinned to the
  host, not to the relay.
  - The relay's operator hands out a `known_hosts` line with your token
    ([the host key with the token](ops-outbound.md#the-host-key-with-the-token)). Add it to
    `~/.ssh/known_hosts` before the first `ssh ops-prod`.
  - Without it, compare the fingerprint ssh shows with the one you were given before you answer
    `yes`. A relay or connector in the wrong hands could pose as your host.
  - Never set `StrictHostKeyChecking no`.
- **A private CA** for the relay's certificate: set `NODE_EXTRA_CA_CERTS` to the CA file's
  absolute path. Node.js checks certificates against its own list, not the system's. A
  relative path would be read from the folder ssh runs in.

### On Windows

Windows' OpenSSH starts a `ProxyCommand` without a shell (`CreateProcessW`). A bare
`md-runbook` doesn't start there: Windows looks for `md-runbook.exe`, and ssh stops with
`CreateProcessW failed error:2`. Use `cmd` or Node.js itself:

```sshconfig
ProxyCommand cmd /d /c md-runbook relay-connect --relay wss://relay1.example.net --name prod-eu --token-file ~/.config/md-runbook/relay-token
ProxyCommand "C:\Program Files\nodejs\node.exe" C:\Users\me\AppData\Roaming\npm\node_modules\md-runbook\cli.js relay-connect --relay wss://relay1.example.net --name prod-eu --token-file ~/.config/md-runbook/relay-token
```

- **`cmd /d /c` is the better choice.** At the session's end, ssh stops its `ProxyCommand` at
  once. Behind `cmd`, `relay-connect` still closes the connection normally.
- **With `node.exe` first,** the relay logs each session's end as `client closed 1006`. The
  session itself works.
- **`md-runbook.cmd`,** with its extension, starts too.
- **`npm root -g`** shows the folder that holds `md-runbook\cli.js`. Quote a path with a
  space. `\` and `/` both work.
- **No `%USERPROFILE%`** or other `%NAME%`: ssh replaces `%` tokens such as `%h` and `%p`
  in a `ProxyCommand`. An unknown one such as `%U` stops ssh:
  `percent_expand: unknown key %U`. Use `~/` in `--token-file`, or write `%%` for a `%`.
- **Tested in CI** with OpenSSH for Windows 9.5
  ([relay-connect-windows.yml](../../.github/workflows/relay-connect-windows.yml)). Both forms
  above, `md-runbook.cmd`, `~/` and `%%` in `--token-file`, 1 MB each way. A wrong host key
  is refused.

## QR codes and labels

`md-runbook qr file.md` writes `file.qr.svg`, a QR code that opens the runbook in the app
(**Scan a code**). `md-runbook qr file.md --labels hosts.csv --out labels.pdf` prints a sheet
with one code per machine. See [Runbook links](../switching.md#runbook-links) for what a code
carries.

| Option of `qr` | Meaning |
| --- | --- |
| `--embed` | The runbook itself in the code, without outputs: no network needed (about 2 KB fit) |
| `--url URL` | The runbook's `https` address (default: its file on GitHub or GitLab, from the Git remote, pinned to the pushed file) |
| `--pin` | With `--url`: pin the address to this file's content |
| `--host NAME` | The host in the app to run on |
| `--param NAME=VALUE` | A parameter value (repeatable) |
| `--cosign` | Open on Co-sign Runbook |
| `--web-app URL` | `https://<web app>/open` links instead of `mdrunbook://` (a phone's own camera opens those) |
| `--vscode` | `md-runbook link` only: links that open the runbook in VS Code (`vscode://smojon.md-runbook/open?…`), for a laptop ([on call](on-call.md#on-a-laptop-vs-code)) |
| `--labels FILE.csv` | One label per row: `host`, optional `label` (printed under the code), `p.NAME` columns |
| `--out FILE` | `.svg` for one code; `.html` or `.pdf` for labels (a `.pdf` needs Chrome, Edge or Chromium) |
| `--link` | Print the links too |

```csv
host,label,p.SERVICE
web-1,Rack 4 left,api
web-2,Rack 4 right,shop
```

## What runs, what doesn't

- **Placeholders** never prompt.
  - `${secret:NAME}` and `${input:NAME}` come from the environment variable `NAME` (`--input`
    wins for inputs).
  - Every secret value the runbook references is known before the first step. So it is redacted
    even from a step that prints the environment before the step that uses it.
  - A block with `capture-secret=` prints its output only when it has finished, redacted (a CI
    log can't be corrected afterwards).
  - `${param:NAME}` comes from `--param` or the front matter's default.
  - `${out:NAME}` comes from an earlier block's [capture=](checks.md).
  - A missing value makes the step fail with a message that says what to pass.
  - Secret values are redacted from everything printed and written, as are the default
    redaction patterns.
- **Risky commands** (the default confirmation patterns: `rm -rf`, `delete`, `--force`, …) and
  blocks with `confirm` are **not run without `--yes`**.
  - The run checks for them before the first step. If a step that would run is one, nothing
    runs and it exits with `2`. It lists each such step and why, so you learn it before a long
    run, not halfway.
  - Steps that would run are those for this OS, not `skip`, not `host=`, and in
    `--from`/`--to`/`--section`.
  - With `--keep-going` the run starts anyway. Such a step is recorded as `exit=declined` where
    it is, like any other failure.
  - `no-confirm` can't switch this off.

  ```text
  md-runbook: 2 steps ask for confirmation in VS Code and need --yes here; nothing ran:
    Step 4 · upgrade.md:61 · kubectl apply -f gateway.yaml: risky command “apply”
    Step 9 · upgrade.md:140 · promote: confirm option
  pass --yes to run them
  ```
- **Proposed or assistant-written cells** never run from the command line. They need approval
  and read-only credentials, which only the extension provides.
- **Cell options** work as in the extension: `skip`, `cwd=`, `timeout=`, `env.X=`,
  `continue-on-error`, `name=`, `expect=`, `retry=`, `capture=`, and `os=`. A block for another
  OS is passed over and keeps its output. `terminal` cells run normally (there is no terminal to
  answer prompts in).
- Interactive prompts get end-of-input, as in VS Code without terminal mode.

## Manual steps

Task-list items (`- [ ] Check the canary in Grafana`) are steps a person does. The command line
can't do them, and it doesn't pass over them in silence either:

- Each unticked item in the part of the runbook that runs is listed where it is:
  `☐ manual, not ticked · upgrade.md:42 · Check the canary in Grafana`. Ticked ones (`- [x]`)
  are done.
  - The part that runs is the whole runbook, or the steps `--from`/`--to`/`--section` select.
  - An item belongs to the step of the block before it, and to the section it is in.
  - Items above the first block belong to step 1, so `--from 3` leaves out a *Before you start*
    list there.
- Manual items appear in `--json` (`manual`: line, text, ticked) and in the GitHub job summary.
  In the JUnit report, each is a skipped test case "Manual: …". They get no step number:
  `--from`/`--to` and the `▶ Step N` lines count blocks only.
- A section that has only manual steps is not an error: the run lists them.
- **A runbook that keeps evidence** (`evidence: true` or `incident:` in its front matter) **fails**
  (exit `1`) when one is not ticked. The record must not pass over a check nobody did.
- In such a runbook, tick the item in the file (or in VS Code or the app) and run again. With a
  [runbook call](calls.md), the call continues in its copy.
- In other runbooks, manual items are listed and the exit code doesn't change.

## In CI

Any CI system:

- run `npx md-runbook run …` (or `node …/cli.js run …`) as a step;
- pass secrets as environment variables;
- keep the runbook and reports as artifacts.

### GitHub Action

```yaml
jobs:
  smoke:
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest, macos-latest]
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false   # no token for the runbook's blocks to read
      - uses: smojon/md-runbook@v0.43.0
        with:
          runbook: runbooks/smoke.md
          params: |
            TARGET=staging
          report: report.html
          pdf: report.pdf
          junit: junit.xml
        env:
          API_TOKEN: ${{ secrets.API_TOKEN }}   # for ${secret:API_TOKEN}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: runbook-${{ matrix.os }}
          path: |
            runbooks/smoke.md
            report.*
            junit.xml
```

| Input | |
|---|---|
| `runbook` | The runbook, relative to the workspace (required). |
| `params`, `inputs` | `NAME=VALUE` lines for `${param:…}` / `${input:…}`. |
| `yes`, `keep-going` | `true` for `--yes` / `--keep-going`. |
| `write` | `false` for `--check` (default `true`: the outputs go into the runbook in the workspace). |
| `out`, `report`, `pdf`, `junit` | Files to write (folders are created). |
| `session` | `true` / `false` for `--session` / `--isolated` (default: the front matter). |

The action builds the runner from its own source at the ref you pin (`@v0.3.0`, or a commit
SHA). So nothing is downloaded from a package registry. Inputs reach it through environment
variables, never through a shell command line.

On GitHub Actions the runner also adds a table of the steps to the job summary. This
repository's CI runs [`examples/ci.runbook.md`](../../examples/ci.runbook.md) with it on all
three systems.

Use `os=` blocks for the steps that differ per system.

To run a runbook from the GitHub web UI with a button, see [Runbooks on the web](web.md).

The CI system still provides triggers, runners, secrets and artifacts. The runbook provides the
steps, their checks, and a readable record of the run.

## Notifications

With `MD_RUNBOOK_NOTIFY_URL` set (or `--notify URL`), a failed run posts a short message to that
webhook. It says which steps failed and why, and on GitHub Actions links to the run. With
`MD_RUNBOOK_NOTIFY_ON=always` (or `--notify-on always`) it also posts when everything passed.

```text
✗ health.md: 1 of 5 steps failed or did not run
• Step 3 (line 20) failed: check failed: the output does not contain "Running"
https://github.com/acme/ops/actions/runs/123456
```

The message format follows the webhook:

- **Slack** (`hooks.slack.com`);
- **Microsoft Teams**: a Workflows **post to a channel when a webhook request is received** flow
  (`*.logic.azure.com`, `*.powerplatform.com`);
- **Discord**;
- **Google Chat**.

Any other URL gets `{"text": "…"}` as JSON (Mattermost, Rocket.Chat and most others take that).

- The URL is a secret: whoever has it can post to your channel. Keep it in a CI secret and pass
  it through the environment. A command-line option can show up in process lists and logs.
- md-runbook never prints it, also not in error messages. It removes `MD_RUNBOOK_NOTIFY_URL`
  from the environment the cells get, and redacts the URL from outputs and reports.
- Hiding the URL protects against accidents (`env`, `set -x`), not against a hostile runbook. A
  hostile runbook runs as your user and could find it elsewhere: only notify from runbooks you
  trust.
- The URL must be `https` (`http` only for `localhost`).
- Step outputs are not sent, only the step numbers, lines and the reason they failed.
- If the message can't be sent, the run says so; its exit code doesn't change.

For a ready-made scheduled check (a morning health check that posts on failure), see
[`examples/github/scheduled-check.yml`](../../examples/github/scheduled-check.yml).

## PDF

`--pdf report.pdf` prints the HTML report with a Chromium-based browser that is already
installed:

- Google Chrome (preinstalled on GitHub's runners);
- Microsoft Edge (on every Windows machine);
- Chromium.

It runs headless with a throwaway profile, so a browser you have open is not touched. Point to a
browser with `--browser PATH` or the `CHROME_PATH` environment variable. If none is found, the
run says so and exits with `1`; the other reports are still written.
