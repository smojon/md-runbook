# md-runbook cheat sheet

Every action, where to find it, and when it matters to you. **App** says whether the md-runbook
app (iPhone, Android, browser) has it too.

In VS Code everything starts from the **toolbar at the top of a runbook**. It has a few buttons,
then the **Run**, **Values**, **Assistant**, **Share** and **Help** buttons. Each opens a list of
its actions to click or type in (the same menus are in the toolbar's **⋯**).

A cell's own actions are in its **⋯** menu. Each line of a code cell shows its actions when you
hover it. If you know what you want, Ctrl+Shift+P (⌘⇧P) and type part of its name.

In the app, the top of a runbook has one button that does the obvious thing. It reads **▶ Run
all**, then **▶ Resume** after a stop, **↻ Run again** when all is done. Every other action is
listed in **⋯ More** by the same groups, with a search field (Ctrl/⌘+K in a browser).

## Opening a runbook

| Action | Where | When it matters to you | App |
| --- | --- | --- | --- |
| **Open as Runbook** | right-click a `.md` in the Explorer; the notebook icon of a Markdown editor | You have a Markdown file with shell blocks and want to run them step by step, with the output kept in the file. | **Open a runbook…** on the start screen |
| **Open as Markdown Text** | toolbar (Markdown icon) | You want to edit the raw file: fix a typo in prose, rearrange sections, review the diff. | — |
| **Open Sample Runbook** | Help ▾ | You're new: a short deploy, six steps, under a minute, with the Steps view beside it (a step by hand, a confirmation, a smoke test that fails once, a teardown). Nothing is written until you save it. | on the start screen; ⋯ More → Help |
| **Open Feature Tour** | Help ▾ | You want to try every feature, one section each, on a safe file. | Not in the app (its samples cover the same) |
| **Get Started** | Help ▾ | A short tour of the main features, the first time you use it. | — |
| **Cheat Sheet** | Help ▾ | This page, inside VS Code: "is there a button for…?" | ⋯ More → Help (opens this page) |
| **Settings…** | Help ▾ | Every md-runbook setting in one list (where outputs go, the transcript, redaction, the shells, the assistant), with what each does. | **Hosts & Settings** on the start screen; ⋯ More → Help → Hosts & Settings |

## Running

| Action | Where | When it matters to you | App |
| --- | --- | --- | --- |
| **Run cell** / **Run All** / Run Above / Run Below | the cell's ▷, the toolbar's Run All (VS Code's own) | The normal way: run one step, or the whole procedure top to bottom. Run All stops at the first failure. | ▷ on each cell; **▶ Run all** at the top of the runbook; a cell's ⋯ (or a long press on its Steps row) → **Run from Here** / **Run Until Here** |
| **Run All…** (the launch form) | Run ▾, the Steps view's ⋯; Run All opens it too when the runbook has a value to type, a secret to set or a risky step (`mdRunbook.execution.launchForm`) | Before a run, on one sheet in the Steps view: fill in the parameters (with their descriptions, a list where the front matter gives `One of:`) and inputs, set the missing secrets, see the risky steps, the steps by hand, the time and the context. **Start** runs without asking for the values again. | Run all shows it first (Hosts & Settings turns that off); ⋯ More → **Run All…** always opens it |
| **Resume Run** | toolbar, Run ▾, Ctrl+Alt+R (⌃⌘R) | A step failed, you fixed the cause: carry on from the failed step without re-running the ones that worked. | **▶ Resume** at the top after a stop; ⋯ More → Resume Run |
| **Retry Failed Step**, **Resume from Failed Step** | Run ▾ after a failure, **Retry** and **Resume from Here** on the failed cell's status bar, **Retry step** in the Steps view | A step failed and you fixed the cause: run it again, or run it and every step after it. | **Retry step** in the Steps list |
| **Answer the Waiting Step** | Run ▾ while a step waits, the buttons on the waiting cell and its Steps row | A step asks you something (Done by hand? Continue?) and its cell is out of view: answer from the list. | the card under the step |
| **Run All as Copy** | Run ▾ | The runbook is a template (a release checklist, an incident procedure): every run goes into a new dated copy, so the original stays clean and each run has its own record. | ⋯ More → Run All as Copy (the copy opens and runs) |
| **```runbook src=…```** (a runbook call) | a block in the runbook ([calls](features/calls.md)) | A procedure that is the same every time wraps a part that changes (the release's own file), or reuses another one (the way back): run that file as one step, with the parameters you pass, as a dated copy of its own. | ▷ on the call: the copy opens and runs there, and the result comes back to the call (a runbook opened from a link gets the file next to it; one opened from a file asks you to pick it once) |
| **Run Runbook Call with a Fresh Copy**, **Open the Copy a Runbook Call Ran** | Run ▾ (for the selected call), or **Fresh copy** and **Open …** on the call cell's status bar | A call failed and running it again would continue its copy: start over in a new one instead. Or look at the steps and outputs of the copy it ran. | the call's ⋯ → Run with a Fresh Copy / Open the Copy It Ran |
| **Open the Runbook a Call Runs** | Run ▾ (for the selected call), or what the call runs, first on its status bar (`name → src · section`) | A call's fence options aren't shown in the runbook view: see what it runs, and open that file. | the call's status line shows what it runs |
| **Go to Next Step** | Run ▾, Ctrl+Alt+N (⌃⌘N) | A long runbook: jump to the first step that isn't done yet. | ⋯ More → Go to Next Step |
| **Show Steps** (the **Steps** view) | toolbar, Run ▾, its own icon in the activity bar, **All steps** in the status bar's tooltip, Ctrl+Alt+S (⌃⌘S) | See the whole runbook at once: each chapter and step with its state, name and time, the running one with its bar, the cells on screen shaded. A row goes to its cell; its buttons (or the keys R, F, D, S, U and Space) run that step, run from it, mark it done or skipped (or unmark it), or tick a checklist item. | the rail on the left of the runbook (tap it for the list, drag along it to jump), the run bar's headline, ⋯ More → Show Steps; a side panel on a wide screen |
| **Run All** / **Stop the Run** (in the Steps view) | the Steps view's title bar, with Resume Run; Go to Next Step in its ⋯ | Drive the run from the list of steps without going back to the toolbar. | **▶ Run all** / **■ Stop** at the top |
| **Done by hand?** (Run All waits at a step done by hand) | asked by Run All at an unticked `- [ ]` item: **Done** ticks it, **Skip** goes on, **Cancel** stops; `manual-steps: continue` in the front matter runs past them | A procedure with steps nobody can script (tell the team, check a dashboard): the run doesn't go on as if they were done. | the same, as a card under the item: **Done** / **Skip** / **Stop** |
| **Problems**, **Go to Next Problem**, **Change "retires" to "retry"** | marked on the cell and listed in the Problems panel; F8 goes to the next one; the light bulb (Ctrl+.) on a misspelled option | Before running: a typo in a cell option is ignored, and a value that is never set leaves a command with nothing to read. Fix them while you edit ([lint](features/lint.md)). | listed under each cell and counted at the top of the runbook (tap to open the list); ⋯ More → Go to Next Problem; **Change "retires" to "retry"** under the problem |
| **Session: on / off** | toolbar | **On**: one shell for the whole runbook, so `cd`, variables and logins carry over from cell to cell, as in a terminal. **Off**: every cell starts clean, so the result never depends on an earlier cell. | ⋯ More → Session: on / off (the front matter’s mode: decides at first) |
| **Session…**, **Restart Session**, **Stop Session** | Run ▾ | The session got into a bad state (wrong folder, a stuck login): start again from a clean shell without closing the runbook. | ⋯ More → Restart Session |
| **Hosts…** | Run ▾, Command Palette | Say which servers cells can run on over SSH: add (or take from `~/.ssh/config`), edit, remove, forget a host key, copy md-runbook's public key. A block with `host=NAME` then runs on that host ([remote hosts](features/hosts.md)). | Hosts & settings |
| **Key Certificate…** | Run ▾, Hosts…, Command Palette | Your hosts trust your company's SSH CA: attach the certificate it issued for md-runbook's key. See its users and expiry; it warns before it expires ([certificates](features/hosts.md#certificates)). | Hosts & settings → This app's SSH key → Certificate |
| **Set Relay Token…**, **Clear Relay Token…** | Run ▾, Hosts…, Command Palette | An ops host that only dials out to your relay: keep the relay's client token in secret storage, or remove it ([through a relay](features/hosts.md#through-a-relay)). | Hosts & settings → **Relays** (address and token, up to 2), and a host's **Through a relay** |
| **Run on a Group…** | a cell's ⋯, Run ▾ | The same check on every server of a customer or site: one after the other, a section per host in the output. Hosts whose key isn't trusted yet are skipped. | a cell's ⋯ |
| **Practice on a Host…** | Run ▾ (the status bar's **Practice on NAME** changes or stops it) | A drill or training: every cell runs on a practice server, whatever `host=` says (also `practice: NAME` in the front matter, asked first). | ⋯ More → Run |
| **Open Transcript** | Run ▾ | Follow a run as it happens, or find one you never saved: every run of a cell is appended to `.md-runbook/<runbook>.transcript.log` next to the runbook (command, output, exit, time; redacted). It opens beside the runbook and grows with each run. | — |
| **Show Runs…** | Run ▾ | "Does this runbook still work, and who ran it last?": every run of it, newest first (when, who, how far, which step failed, how long). Pick one to open the transcript at that run. The status bar tooltip says when it last ran green. Kept on this machine, never in the file ([run history](features/history.md#run-history)). | — |
| **Transcript** (✓ while on) | Run ▾ | Turn the transcript off, or on again. It is a user setting (`mdRunbook.output.transcript`, on by default), so it holds for every runbook on this machine; files already written stay. | — |
| **Clear All Outputs** | Run ▾, right-click the file in the Explorer | Before sharing or committing a runbook as a template, without the last run's output. | ⋯ More → Clear All Outputs (it asks first) |
| **Start Incident** | Run ▾ | You're paged: a dated run copy with `incident:` and `severity:`, where every run records who ran it and where, every attempt is kept, and a first note marks when it was detected. Export Report then shows the incident record and timeline. | ⋯ More → Start Incident |
| **Add Note** | Run ▾ | During an incident or a drill: record a decision ("called the DBA, failover approved") or a milestone (detected, mitigated, resolved) with the time and your name, for the timeline and the postmortem. | ⋯ More → Add Note |
| **Clear Outputs Above** / **Clear Outputs Below** | cell ⋯ | You rerun the second half of a procedure and want to see clearly what ran this time. | the cell’s ⋯ (or a long press) |
| **Run Code Block in Text Editor** / **Run Code Block and Below in Text Editor** | ▶ Run above each block in the plain Markdown editor (turn on `mdRunbook.codeLens.enabled`) | You prefer editing the raw file and want to run a block without switching to the runbook view. | — |

## Line by line

| Action | Where | When it matters to you | App |
| --- | --- | --- | --- |
| **Run line** (▷ on the line) | hover a line | Run one command of a block, for example only the check, not the change. | tap a line → **Run line** |
| **Run lines 1-N** / **Run lines N-end** | line hover | Run a block up to a point, or from a point on, after fixing one command. | tap a line |
| **Step from here** / **Step Through Lines** | line hover; the cell's run dropdown | Risky changes: run one command, look at the result, then decide to continue. While it waits, the cell shows **Run Next Line** (F10), **Run Remaining Lines** (F5) and **Stop Stepping** (Shift+F5). | tap a line → Step from here / Step through, then Run next / Continue |
| **Check** a line, **Run Checked Lines**, **Uncheck All Lines** | line hover; the cell's run dropdown | Pick a few commands out of a long block and run just those, in order. | tap a line → Check, then Run checked |
| **Breakpoint** | line hover | The cell should run on its own but pause before one dangerous command. | tap a line → Breakpoint (a red dot); Run next / Continue while paused |
| **Run Lines One by One** | the cell's run dropdown | Find which line of a block fails: stops at the first failing line and says which. | — |
| **Run Selection**, **Step Through from Selection** | the cell's run dropdown, right-click in the code | You selected part of a command (a long pipeline) and want to try just that. | — |
| **Run This Line**, **Step Through from This Line** | right-click in the code | The same as the line hover, from the keyboard focus or when you prefer menus. | — |
| **Copy with values** | line hover | Paste a command into a terminal or a ticket with the parameters filled in (secrets stay as references). | — |
| **Run Line or Selection**: Ctrl+Alt+Enter (⌘⌥Enter) | in a cell | Run the line under the cursor or the selection without the mouse. | — |

## Steps and progress

| Action | Where | When it matters to you | App |
| --- | --- | --- | --- |
| **Mark Step Done** / **Mark Step Skipped** / **Unmark Step** | cell ⋯; Mark Step Done: Ctrl+Alt+D (⌃⌘D) | Steps you do by hand (call the vendor, check a dashboard): record them, so progress and Resume Run know where you are. | the cell’s ⋯ (or a long press) |
| **Run Until Here** | Steps view: right-click a step; cell ⋯ | You want the run to stop after this step: runs from the first step still to do up to this one. | Not yet in the app |
| **Pause Before This Step** / **Don't Pause Here** | Steps view: right-click a step; cell ⋯ | Run All should stop before a step (to check something first): it asks **Continue** or **Stop** on the cell. For this session; the file doesn't change. | Not yet in the app |
| **Notify Me When It Starts** / **Don't Notify Me** | Steps view: right-click a step; cell ⋯ | You want to be told when a step starts (a long run, a step you must watch): a notification, once. | Not yet in the app |
| **Check Next Item** | ⋯ of a Markdown cell | Tick the next `- [ ]` item of a checklist without editing the text. | tap the task box; ⋯ More → Check Next Item |
| **Compare With Previous Run** | cell ⋯ | "Was it like this yesterday?": diff the output with the run before (with output history turned on). | the cell’s ⋯ → Compare With Previous Run (with Hosts & settings → Output history on) |

## Values: parameters, inputs, secrets

| Action | Where | When it matters to you | App |
| --- | --- | --- | --- |
| **Set Parameters** | Values ▾ | One runbook for several targets (`${param:NAMESPACE}`, `${param:REGION}`): set them once before running, instead of answering a prompt per cell. | the **Parameters** card on the runbook |
| **Set Inputs** | Values ▾ | Values that differ per run (a ticket number, a user name, `${input:NAME}`): set or change them before running. | asked when a cell needs one; ⋯ More → **Set Inputs** lists every input before a run; the **Inputs** card shows, changes and clears them |
| **Reset Inputs** | Values ▾ | You start a new run with other values: forget this runbook's inputs and parameters, so they're asked again. | **Clear all inputs** on the Inputs card; ⋯ More → Reset Inputs (inputs only: the app keeps parameters per runbook; change them on the Parameters card) |
| **Forget Learned Times…** | Values ▾ | The usual times learned from past runs (`est. ~1m`) are off, e.g. after the commands got faster: forget this runbook's, or every runbook's. | Not yet in the app |
| **Set Secret** | Values ▾ | Store a token or password once (`${secret:NAME}`) in the OS keychain, instead of pasting it into commands. Setting it again changes it. | asked the first time; **Hosts & settings → Secrets → Add a secret / Change** |
| **List Secrets** | Values ▾ | See which secrets are stored (never their values) and copy a `${secret:NAME}` reference to write into a cell. | Hosts & settings → Secrets |
| **Delete Secret** | Values ▾ | A token was rotated or should no longer be used on this machine. | Hosts & settings → Secrets → **Forget** |

Values never become part of the script: they reach the shell as environment variables. Secret
values are redacted from the output.

## Assistant (AI)

| Action | Where | When it matters to you | App |
| --- | --- | --- | --- |
| **Suggest Next Steps** | Assistant ▾, cell ⋯ | You're stuck in an incident: get proposed commands as cells that only run after you approve them. Needs an AI provider. | ⋯ More → Assistant, or the cell’s ⋯ (Claude with your own key; every send confirmed, with the leak check) |
| **Suggest a Fix** | Assistant ▾, a failed cell's status line and ⋯, its Steps row | A step failed: get a corrected command or a step that finds the cause, added right after it as a proposal you approve before it runs. Needs an AI provider. | Not yet in the app |
| **Explain Output** / **Explain** (a line) | cell ⋯ / line hover | An error or an output you don't understand: get it explained next to the runbook. | the cell’s ⋯ → Explain Output; tap a line → Explain |
| **Summarize Incident** | Assistant ▾ | Write the findings of an incident at the end of the runbook, as a draft to edit. | ⋯ More → Assistant, or the cell’s ⋯ (Claude with your own key; every send confirmed, with the leak check) |
| **Copy for AI** / **Copy Cell for AI** | Assistant ▾ / the cell's copy icon | Use the chat assistant you already have: copy the runbook with names pseudonymized and secrets removed. | ⋯ More → Copy for AI; the cell’s ⋯ → Copy Cell for AI |
| **Paste AI Proposal** | Assistant ▾ | Bring the assistant's answer back: its code blocks become proposed cells, with the real names restored. | ⋯ More → Paste AI Proposal (or the cell’s ⋯, to insert after it) |
| **Check for Leaks** | Assistant ▾ | Before you share a runbook or its output: find tokens, keys and internal host names in it. | ⋯ More → Check for Leaks |
| **Approve Proposed Cell** / **Reject Proposed Cell**, **Approve All Proposals**, **Go to Next Proposal** | cell ⋯ and the cell's status line / Assistant ▾ (when there are proposals) | Commands written by an assistant or a colleague never run until you read and approve them. | the cell’s ⋯ → Approve / Reject; ⋯ More → Assistant (the extension’s built-in policy, approvals kept on the device) |
| **Set Anthropic API Key** / **Clear Anthropic API Key** | Assistant ▾ | Using Claude directly as the AI provider. | ⋯ More → Assistant |
| **Turn On the Assistant…** | Assistant ▾ (while it's off) | The assistant is off by default and nothing is sent anywhere: choose VS Code's models (Copilot) or the Anthropic API to see Suggest Next Steps, Summarize Incident and Explain Output. | — (the app's assistant actions are always listed; each asks before sending) |

## Share

| Action | Where | When it matters to you | App |
| --- | --- | --- | --- |
| **Export Report (HTML)** / **Export Report (PDF)** | Share ▾, right-click the file in the Explorer | Send the result of a run to someone without VS Code: a change record, an incident report, an audit. | ⋯ More → Share (through the share sheet; in a browser: download, print to PDF) |
| **Export Run Record (JSON)** | Share ▾ | Hand the run record to an audit or ticket tool: the timeline, its summary (incident, times to mitigate and resolve, failed runs) and the record's signature, as `<name>.record.json`. | ⋯ More → Share → Export Run Record (JSON) |
| **Request Co-signature** | Share ▾ | Four eyes, step one: copies a message with a link that opens the signed runbook (its pushed file, pinned) on **Co-sign Runbook** in the reviewer's app. | ⋯ More → Share → Request Co-signature (the link carries the runbook; the reviewer sends it back with Share Runbook) |
| **Sign Run Record** | Share ▾ | After an incident or a drill: vouch for the record as it happened (outputs, notes, earlier attempts), so its report and `md-runbook verify` show any later change. On a signed, unchanged record it co-signs (an incident or drill lead). | ⋯ More → Sign Run Record (the app's key) |
| **Co-sign Runbook** | Share ▾ | Four eyes: a reviewer adds a signature to the signed runbook as it is, for servers that need two signers (`signers = 2`). Refused if the runbook changed since it was signed. | ⋯ More → Co-sign Runbook (the app's key) |
| **Sign Runbook** | Share ▾ | Release a runbook for a support team: servers restricted to md-runbook-gate run only signed runbooks, unchanged. See [signed runbooks](https://github.com/smojon/md-runbook/blob/main/docs/features/signed-runbooks.md). | ⋯ More → Sign Runbook (the app's key); shows who signed it and which blocks changed |
| **Open in the App** | Share ▾ | Continue on your phone: copies a link that opens this runbook (its GitHub or GitLab file) in the md-runbook app. It warns when the phone would get an older version (changes not committed or not pushed). | **Open a link…** on the start screen; mdrunbook://open?url=… links |
| **Make QR Code** | Share ▾ | A label for a machine, a slide or a screen: a QR code (`<name>.qr.svg`) of the runbook's pushed file (pinned) or of the runbook itself (no network needed), with an optional host and parameter values. Many machines at once: `md-runbook qr --labels hosts.csv`. | **Scan a code** on the start screen opens it; ⋯ More → Share → **Show QR Code** shows one for another phone |
| **Trusted Signers…** | Share ▾, the **Library** view's ⋯ | Say whose signatures you trust: list, add and remove them. Yours (a pasted line, a file) count for every runbook; the library's own count for its runbooks only. | Hosts & settings → Trusted signers |
| **Publish to Library…** | Share ▾ | Hand a signed runbook to your team: it goes to the library server, and everyone sees it in their team library. Offers **Sign Runbook** first when it isn't signed as a whole. | — (the app reads the library: Team runbooks) |
| **Remove from Library…** | Share ▾ | Take a runbook out of the team library, after a confirm. Only where the server allows it (`LIBRARY_ALLOW_DELETE`). | — |
| **Library Upload Token…** | Share ▾ | Set, replace or forget the library server's upload token. It stays in VS Code's secret storage, never in settings. | — |
| **New Runbook from This Base…** | Share ▾, and a runbook's menu in the Library view | A project needs its own version of a standard runbook: writes a copy that names this one as its base, so you can later see what each side changed. See [derived runbooks](https://github.com/smojon/md-runbook/blob/main/docs/features/derive.md). | — (`md-runbook derive` on the command line) |
| **Compare with Base** | Share ▾ | In a derived runbook: opens the base next to it, and says what the project changed and what the base changed since. | — (`md-runbook base`) |
| **Update from Base** | Share ▾ | In a derived runbook: pulls what the base changed and keeps what the project changed. A part changed on both sides asks: **Keep Mine** or **Take the Base's**. | — (`md-runbook base --update`) |
| **Set Library Address…** | the **Library** view (Runbook activity bar) | Show your team's signed runbooks: the https address of the library folder. | Hosts & settings → Team library |
| **Open from Library…** | click a runbook in the **Library** view | Run a team runbook: it opens as your own copy, with its signature checked. The shared file never changes. | Team runbooks on the start screen |
| **Refresh Library** | the **Library** view's title | Read the library again, after a publish or a new signer. | the refresh button next to Team runbooks |
| Save | Ctrl+S | Outputs are written into the `.md` file: commit it, and the run is in Git. | **Save to the File** (or **Download** in browsers that can't write files) |

## Only in the app

| Action | Where | When it matters to you |
| --- | --- | --- |
| **Add a host**, edit, **Delete this host** | Hosts | Each server you run on, once: name, address, user. |
| **Run on** (host chips) | top of a runbook | Pick the server the cells run on. A cell with `host=NAME` always runs on that one. |
| **Scan a code** | start screen | Open the runbook a QR code carries (a label on a machine, another phone's **Show QR Code**). |
| **Pin** a runbook | the pin on its row | Keep the runbooks you need first at the top, and on the app icon's long-press menu. |
| **Install my key…** | a host's screen | A new server: the app logs in once with the password (after checking the server's key) and adds its public key; the password isn't kept. |
| **Share hosts** (file, QR code) / **Import…** | Hosts & settings | Hand your server list to a colleague's app, or take theirs (never a private key). |
| **Ask for Face ID or a fingerprint before the key is used** | Hosts & settings → This app's SSH key | A lost or stolen phone can't use the key (makes a new key: put its public key on your hosts again). |
| **Trust and run** | shown on the first connection | Check the server's fingerprint before anything is sent. If a known server's key changes, the app stops and tells you. |
| **Forget the trusted host key** | Hosts & settings → a host | The server was reinstalled and has a new key on purpose. |
| **This app's SSH key → Copy** | Hosts | Put the app's public key into `~/.ssh/authorized_keys` on each server. On phones the private key stays in secure hardware. |
| **Relays**: address and token | Hosts & settings | The browser can't open SSH connections itself: it goes through your relay. An ops host that only dials out: any device, with the host's **Through a relay**. |
| **Share Runbook** | ⋯ More → Share | Hand the .md with its outputs to VS Code or a colleague (mail, Files, AirDrop, Slack). |
| **Remove** a runbook | start screen | Take a runbook off the app (it asks if it has unsaved changes). |

## Command line

| Command | When it matters to you |
| --- | --- |
| `md-runbook run file.md` | Run a runbook in CI, on a server or on a schedule, with the outputs written into the file (`--report`, `--junit`, `--param`, `--notify`). |
| `md-runbook lint file.md` | Catch typos in cell options and missing values before anyone runs it, in a pull request. |
| `md-runbook estimate file.md` | How long each section takes, from the blocks' `estimate=` options. |
| `md-runbook sign file.md --key KEY` | Release a runbook for servers with md-runbook-gate, from your machine or from CI. |
| `md-runbook verify file.md` | Check what a signature covers and which blocks changed since signing. |
| `md-runbook verify-run envelope.json --allowed-runners FILE` | On a server: check a signed run report (who ran what), as sent to a runbook's `report-runs:` address. |

Moving a runbook between VS Code and the app:
[switching](https://github.com/smojon/md-runbook/blob/main/docs/switching.md).

More: [command line](https://github.com/smojon/md-runbook/blob/main/docs/features/cli.md),
[file format](https://github.com/smojon/md-runbook/blob/main/docs/syntax.md), and the feature
pages linked from the [README](https://github.com/smojon/md-runbook#more-features).
