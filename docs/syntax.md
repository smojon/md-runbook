# Runbook syntax reference

Everything md-runbook reads from or writes into a `.md` file, on one page. It is written from the
parser, so it says what the code accepts. The feature pages linked from the
[README](../README.md#more-features) explain how each part behaves and how to turn it on.

A runbook is an ordinary Markdown file. md-runbook only cares about three things in it:

1. **fenced code blocks** whose language is a shell (`sh`, `bash`, `pwsh`, `powershell`, `cmd`).
   These are the **cells** that run; options go on the fence line;
2. **output blocks** it writes after a cell when the cell has run;
3. an optional **front matter** at the top with runbook-wide defaults and parameters.

Everything else is Markdown and is kept byte for byte. A file with no md-runbook syntax at all is
a valid runbook: every shell block is a runnable step.

````markdown
---
mode: isolated
timeout: 300
params:
  - NAMESPACE
  - REGION: eu-west-1
---

# Roll out the web service

Check the pods first.

```bash name="List pods" expect=/Running/ retry=10 every=15s capture="POD:/^(web-\S+)/m"
kubectl get pods -n "${param:NAMESPACE}" -l app=web
```

```bash timeout=60 continue-on-error
kubectl logs "${out:POD}" -n "${param:NAMESPACE}" --tail=20
```

```pwsh os=windows
Remove-Item "$env:LOCALAPPDATA\app\cache" -Recurse -Force
```

```bash os=linux,macos
rm -rf ~/.cache/app
```

```bash proposed by=ai reason="check the ingress before the restart"
kubectl get ingress -n "${param:NAMESPACE}"
```
````

## Cells

A cell is a fenced code block as in CommonMark, with these rules:

- The fence is three or more backticks or tildes. The closing fence uses the same character and
  is at least as long. Any indentation is allowed, so blocks inside lists work.
- The **info string** is everything after the opening fence. Its first word is the language.
  - The cell runs only when that word is exactly `sh`, `bash`, `pwsh`, `powershell`, `cmd`
    (lower case) or `runbook`.
  - `runbook` runs another runbook as one step (see [Runbook calls](#runbook-calls)).
  - Any other language (`yaml`, `text`, `python`, …) is plain Markdown.
- A backtick fence whose info string contains a backtick is not a fence (CommonMark).
- Blocks inside a blockquote (`> ```bash`) are not cells. Fences nested inside another fence
  (for example inside a ```` ````markdown ```` example) are not cells. An unclosed fence makes
  the rest of the file Markdown.
- The file must be UTF-8. A byte-order mark is accepted and kept.

The working directory of a cell is the folder of the `.md` file unless `cwd` says otherwise.
Each cell runs as its own process unless the runbook is in session mode (see `mode:` below).

## The info string

```text
<lang> [token]...
```

Tokens are separated by spaces or tabs. There are three forms:

| Form | Example | Notes |
| --- | --- | --- |
| bare flag | `skip`, `continue-on-error` | no value |
| `key=value` | `timeout=30`, `cwd=../infra` | value ends at the next space |
| `key="value"` or `key='value'` | `name="Rotate token"`, `expect='say "hi"'` | value may contain spaces; it ends at the next same quote; there are **no escape sequences**, so pick the other quote to include one |

- Keys are case-insensitive. The variable name in `env.NAME=` keeps its case.
- Backslashes are literal: `cwd="C:\Program Files\x"` works as written.
- A pandoc attribute block `{…}` is skipped. Anything else that is not a known option is
  ignored; the linter reports it as a warning.
  - For a typo, the linter suggests the option probably meant:
    `unknown cell option "retires" (ignored): did you mean "retry"?`. In VS Code, a Quick Fix
    renames it.
- A known option with an invalid value (`timeout=abc`, `os=dos`, `expect=/(/`) is an error.
  The linter reports it and the cell does not run (`invalid cell option timeout=abc: …`).
- The same key written twice: the last one wins (`capture=` may be repeated and all are kept).
  `kube-context=` written twice is an error: neither counts.

### Options

| Option | Value | Effect |
| --- | --- | --- |
| `timeout=N` | seconds: `30`, `30s`, `0.5`; `0` = none | Kill the cell after N seconds. Per attempt when `retry=` is set. |
| `cwd=PATH` | relative to the folder of the `.md` file, or absolute | Working directory. |
| `continue-on-error` | flag | Run All goes on after this cell fails. |
| `skip` | flag | Never run; recorded as `exit=skipped`. |
| `confirm` | flag | Always ask before running. |
| `no-confirm` | flag | Never ask, even for a risky command. Ignored unless the user enabled it in their settings. |
| `terminal` | flag | Run in a VS Code terminal (interactive). Ignored unless terminal mode is enabled. Never for assistant cells. |
| `env.NAME=value` | any | Environment variable for this cell. |
| `on-failure="Rollback"` | a step's name | When this block fails, its cell and its row in the Steps view offer to run the step with that `name=` (a rollback, a cleanup). Nothing runs by itself. |
| `name="…"` | any | Step name, copied into the output marker as `name=`. Without it, the block is called by the ↓ line right above it (`↓ **List the namespaces.**`, a paragraph of its own, all bold). Without one, a block that is the only one under a `##` (or deeper) heading is called by that heading, else by its first line. |
| `expect=MATCH` | text or `/regex/flags` | Cell fails unless the output contains the text / matches the regex. The notebook and the app show the checks under the block, as written: `Expects /Running/`. |
| `expect-not=MATCH` | text or `/regex/flags` | Cell fails if the output contains / matches it. |
| `expect-exit=N` | integer | Exit code N counts as success instead of 0. |
| `capture=NAME` or `capture=NAME:/regex/flags` | variable name | Keep stdout (trimmed), or the first group of the first match (the whole match without a group), as `${out:NAME}` for later cells. Several allowed. |
| `capture-secret=…` | as `capture=` | The same, redacted everywhere and never written to disk. |
| `os=LIST` | `windows`, `linux`, `macos`, comma-separated; also `win`, `win32`, `mac`, `osx`, `darwin` | Run only on these systems. Adjacent `os=` blocks with no OS repeated are alternatives of one step. |
| `host=NAME` | a host's name (the app's hosts, VS Code's `mdRunbook.hosts`); quote it if it has spaces | Runs the block on that host over SSH, whichever host is selected. The app and VS Code ask once per runbook and host before the first one. VS Code passes over the block when NAME is not one of its hosts; the CLI always does. Both count it as skipped. See [remote hosts](features/hosts.md). |
| `kube-context=NAME` | a Kubernetes context name, or `${param:NAME}` | Run only while `kubectl config current-context` prints NAME, checked where the cell runs just before it runs; otherwise nothing runs and the cell fails. Overrides the front matter's `kube-context:`. With `kube-context-mode: pin` in the front matter, the cell runs against NAME instead (on this machine; checked only on a `host=`). See [Kubernetes](features/kubernetes.md). |
| `lines=any` | the word `any` | In a signed runbook: servers with md-runbook-gate also run single lines and ranges of this block (otherwise only the whole block, or its commands in order). See [signed runbooks](features/signed-runbooks.md). |
| `retry=N` | integer 1 to 100 | Run up to N times in all until it passes. |
| `every=D` | `15s`, `500ms`, `2m`, `1m30s`, or seconds as a number; at most 1 hour | Wait between attempts (default 5 s). Only with `retry=`. |
| `estimate=D` | `2m30s`, `45s`, `1h5m`, `500ms`, or seconds as a number | How long the block takes, as measured on a real run. Never changes how it runs. Shown on the block; while it runs, a bar against it (full at the estimate, then "+1m20s over"). See **Estimates** under [Steps and progress](#steps-and-progress). |
| `setup` | flag | A setup step: skipped when the runbook's ready check says up (on a runbook call: the ready check of the runbook called). Comes before the runbook's own steps. See [setup and teardown](features/setup-teardown.md). |
| `teardown` | flag | A teardown step: offered at the end of Run All, run by `md-runbook run` only with `--teardown`. Comes last. |
| `ready` | flag | The ready check (one per runbook, a shell block): exit 0 means already up, and the setup steps are skipped. Never fails a run: its output gets `check=ok` and `ready=up` or `ready=down`. |
| `proposed` | flag | The cell was written by an assistant or a colleague and needs approval before it runs. |
| `by=NAME` | word | Who proposed the cell (`ai`, a model name, a person). A cell with `by=` and no approval is a proposal even without the `proposed` flag. |
| `reason="…"` | any | Why it was proposed. |
| `approved-by=NAME`, `approved-at=ISO-TIME` | word, timestamp | Written by md-runbook when the user approves; replaces `proposed`. Stamps that come with a file are not trusted unless the user enabled that. |

**Matchers.** A value that starts and ends with `/` is a regular expression: `/source/flags`.

- Flags are `i`, `m`, `s`; `u` is accepted and changes nothing.
- Anything else is plain text, matched as an exact, case-sensitive substring.
- Regular expressions use [RE2 syntax](https://github.com/google/re2/wiki/Syntax): no
  look-around, no back-references.
- Checks read everything the cell printed (stdout and stderr), without colour codes and with
  `\n` line endings. Captures read only stdout.
- Quote a matcher that contains spaces: `expect="pod Running"`, `capture="POD:/name: (\S+)/"`.

`${out:NAME}`, `${param:NAME}` and `${input:NAME}` in `expect=` and `expect-not=` are filled in
before the check, as in the cell's code. They are asked for when needed. In a
regular expression, each value is one literal atom (`/^max=${param:N}$/`,
`/(?:${out:POD}\s+){2}/`).

A secret is refused there. `${secret:NAME}` or a secret input is an invalid option. A value
captured with `capture-secret=` stops the cell before it runs.

**Passing.** A cell passes when its exit code is 0 (or `expect-exit=N`) **and** every check
passes. With `retry=`, only the last attempt's output is kept.

### Runbook calls

````text
```runbook [name="…"] src=PATH [section=TEXT]... [setup|teardown] [confirm] [timeout=N] [continue-on-error] [skip] [kube-context=NAME] [estimate=D]
NAME=value
…
```
````

| Part | Value | Effect |
| --- | --- | --- |
| `src=PATH` | relative to the folder of the `.md` file; may use `${param:}` and `${out:}`, whose values fill part of one file or folder name (no `/`, `\` or `:`) | The runbook to run. Required. |
| `section=TEXT` | the start of a heading, case-sensitive; repeatable | Run only the steps under it (as `md-runbook run --section`). |
| a body line `NAME=value` | `NAME` a parameter of the runbook called; the value may use `${param:}`, `${out:}`, `${input:}`, `${secret:}`, and may be quoted | Passed as `${param:NAME}`. Blank lines and `#` comments are allowed. |
| a first body line `# Runs the runbook PATH` | a comment | What a plain Markdown viewer shows of the call: it doesn't show the fence options. Lint notes an empty body; its Quick Fix adds this line. |

The runbook called runs as a copy next to it (`<file>.<yyyyMMdd-HHmmss>.md`). It runs in a
session of its own, with only the parameters passed. Its output block records `runbook=`,
`copy=`, `steps=` and `sha256=` (see [Marker attributes](#marker-attributes)).

Shell options (`cwd=`, `env.NAME=`, `expect=`, `capture=`, `retry=`, …) have no effect on a call.
See [running another runbook](features/calls.md).

## Placeholders in cell source

Inside the code of a cell, these are replaced before it runs:

| Placeholder | Value |
| --- | --- |
| `${secret:NAME}` | from the OS keychain (the user stores it once); redacted in outputs |
| `${input:NAME}` | asked from the user once per runbook session |
| `${input:NAME:secret}` | asked once, masked, redacted (also when NAME ends in `_PASSWORD`, `_TOKEN` or `_SECRET`) |
| `${param:NAME}` | a runbook parameter declared under `params:` in the front matter, asked once with its default filled in; on the command line `--param NAME=value` |
| `${out:NAME}` | the value captured by an earlier cell with `capture=NAME` |

- `NAME` is `[A-Za-z_][A-Za-z0-9_]*`. One name is one kind: `${secret:X}` and `${input:X}` in
  the same cell is an error.
- The value never enters the script text: it is put in the environment. The placeholder becomes
  the shell's own variable syntax: `${NAME}` in bash, `${env:NAME}` in PowerShell, `!NAME!` in
  cmd. So write it where a variable expands: inside double quotes, not single quotes.
- In a cmd cell with placeholders, a literal `!` must be written `^^!`.
- The file keeps the placeholder. `${env:NAME}` is PowerShell syntax, not a placeholder.
- Placeholders work only in cell source and in `expect=` / `expect-not=` (see Matchers above),
  not in other option values or Markdown.

## Front matter

Optional. The first line of the file must be `---`; the block ends at the next `---` or `...`
line. Only these keys are read; every other key (`title:` and so on) is ignored and kept:

```yaml
---
mode: session        # session | isolated (default: the user's setting)
timeout: 300         # seconds for every cell: 300 or 300s; a cell's timeout= wins
cwd: ../infra        # folder cells run in, relative to the .md file; a cell's cwd= is still relative to the .md file
shell: zsh, windows-powershell   # which installed shells run the cells (see below)
incident: INC-1234   # this file is the record of an incident (Start Incident writes it); implies evidence
severity: SEV2       # the incident's severity, as you name them
evidence: true       # every run records by= and on=, and every attempt is kept (also implied by incident:)
rto: 30m             # recovery time objective: 90s, 30m, 1h30m or seconds; the report says met or missed
drill: true          # the record is a drill or exercise (the report says Drill record)
practice: training-1 # every cell runs on this host, whatever host= says (drills; the app and VS Code ask first unless signed)
kube-context: prod-eu # every cell runs only while kubectl's current context is prod-eu; a cell's kube-context= wins
kube-context-mode: pin # check (default) | pin: cells run on their kube-context without changing your default context
git-bash-path-conversion: off # on (default) | off: Git Bash on Windows leaves /opt/x-style arguments alone
manual-steps: continue # pause (default) | continue: Run All waits at an unticked checklist item, or runs on
prose: strict        # on (default: prose notes are info) | strict: they are warnings | off: no prose checks
base: ../standards/upgrade.runbook.md # the runbook this one was derived from, relative to this file (compared with, never run)
report-runs: https://reports.example.net/runs # a summary of every run goes here (asked once per address)
report-runs-required: true # the run starts only once reporting is agreed to (signed runbooks only, see below); separated: also a gate in separated mode must report it
report-runs-signed: true   # the summary must be signed with your SSH key (signed runbooks only)
report-runs-token: ${secret:REPORTS_TOKEN} # optional bearer token, from your secret store
env:                 # variables for every cell run in VS Code or the command line; a cell's env.NAME= wins
  NO_PROXY: localhost,127.0.0.1,.nip.io
  PAGER: cat
params:
  - NAMESPACE        # asked, no default
  - REGION: eu-west-1
  - REPLICAS: "3"    # quotes are removed
  - TARGET: staging  # Where to deploy. One of: staging, prod.
---
```

`env:` sets variables for every cell run on this machine: in VS Code and the command line,
isolated or session. A cell's own `env.NAME=` wins over it. Good uses: `NO_PROXY` for the
addresses a runbook reaches on this machine, `PAGER: cat`, `GIT_TERMINAL_PROMPT: "0"`.

- One `NAME: value` per indented line: the value bare or quoted (`"a # b"`), `NAME:` alone the
  empty string.
- The md-runbook app never uses it, on any host:
  - the front matter isn't signed;
  - a signed cell must not run with variables someone could add beside it. `PATH`, `BASH_ENV`,
    `LD_PRELOAD` change what every command runs.
- Put what a cell on a host needs on the cell itself (`env.NAME=`).

The linter warns about:

- such names;
- lines it ignores;
- a `host=` cell in a runbook with `env:`;
- `env:` in a signed runbook.

`#` starts a comment, after a space, on any line, `params:` items included:

- `- NAMESPACE  # asked` declares NAMESPACE without a default.
- `- REGION: eu-west-1  # the default` gives REGION the default `eu-west-1`, without the comment.
- To put `#` in a value, quote it (`- TAG: "v1 #2"`).

`- BACKUP: ""` is an empty default (the parameter is never asked for); `- BACKUP:` alone is no
default. A value that is not understood (`mode: sometimes`) is ignored with a lint warning.

A `params:` item's comment is its description: the launch form in VS Code shows it beside the
field. A trailing `One of: a, b, c` in the comment (any case) lists the values allowed.

`- TARGET: staging  # Where to deploy. One of: staging, prod.` gives the description
`Where to deploy.` and the choices `staging` and `prod`. The form shows a list to pick from.

- The list ends with the comment, or at a period followed by a space, so `1.2` can be a choice.
- `, or` and ` or ` separate too, and quotes around a choice are removed.
- The linter warns when a default is not one of its choices.
- A value that is not one of them is refused wherever it comes from: a link, a call, the
  default or `--param`.

`base:` names the runbook this one was [derived from](features/derive.md):

- `md-runbook base` and lint compare the two.
- The base is never read when the runbook runs.
- A base is a path relative to this file, or the https address of a signed runbook in a
  [team library](features/derive.md#a-base-in-a-team-library).
- `base-version:` is written next to it for a signed base: its signed name and version.
- The comment `<!-- md-runbook:base-parts … -->` at the end of the file is its record of the base.

`report-runs:` names where VS Code, the app and the command line send a
[run summary](features/run-reports.md) at the end of each run. The summary has which runbook,
who, when, and each step's label, result and duration. It never has an output, a value or a
secret.

- The address is `https://`, or `http://` for `localhost`, `127.0.0.1` and `[::1]` only, without
  a user name or password in it.
- You are asked once per address (Allow / Not now / Never) unless your settings allow it
  already. The command line sends only to addresses given with `--report-to-allowed`.
- `report-runs-token:` takes only `${secret:NAME}`, sent as `Authorization: Bearer`. A token
  written in the file is a lint error and is never sent.
- `report-runs-required: true` shows a notice before the run: Run / Don't run.
- `report-runs-required: separated` does the same. On top, only a report from a gate in
  separated mode counts as the run's. The library server checks that
  ([run reports](features/run-reports.md#a-gate-in-separated-mode)).
- Any other value of `report-runs-required` is a lint error, and requires nothing.
- `report-runs-signed: true` needs the summary signed with your key, else the run doesn't start.
- Both count only in a runbook signed as a whole (manifest version 2) and unchanged since
  signing. The signer must be one your client trusts. Otherwise they are ignored, and lint says
  why.
- Written twice: the first valid `report-runs:` and the first `report-runs-token:` count.
  For `report-runs-required` and `report-runs-signed` the strictest counts (any line that asks
  for it). Signing refuses them written twice.

`kube-context:` is a guard against the wrong cluster. Before each cell, `kubectl config
current-context` runs where the cell would run. That is the session shell, or the app's SSH host
(through md-runbook-gate if the host has one).

The cell runs only if that prints the name. Otherwise nothing runs and the cell fails with both
names. A `kubectl config use-context` in an earlier cell is therefore caught too.

VS Code and the command line record such a failure as `exit=error`; the app shows the reason on
the cell. The front matter isn't signed, so in a signed runbook put `kube-context=` on the cells
themselves.

`kube-context-mode: pin` makes the cells run against their `kube-context` (the runbook's or their
own), instead of only checking it. It applies to each cell run on this machine (VS Code and the
command line).

- The cell gets a `KUBECONFIG` whose first file only says `current-context: NAME`. Your own
  kubeconfig list (`$KUBECONFIG`, else `~/.kube/config`) follows it.
- kubectl, helm, k9s and other client-go tools then use NAME. Your default context is never
  changed, and no credential is copied.
- Before each cell md-runbook checks that your kubeconfig has NAME.
- A cell with no `kube-context` gets your own list.
- Cells on an SSH host (`host=`, the app) are only checked; lint warns.
- The user setting `mdRunbook.execution.kubeContextPin` (on by default) turns pinning off, and
  such runbooks are then only checked. See [Kubernetes](features/kubernetes.md#check-or-pin).

`kube-context: ${param:NAME}` (and `kube-context=${param:NAME}` on a cell) takes the context
from a runbook parameter. It is asked or given like any other (`--param NAME=prod-eu`). So one
runbook runs on a lab by default and on another cluster when asked.

- The value must be a context name, or nothing runs.
- `pin` and the check work as for a name written out.
- Each run records the value as `kube-context=` in its output marker.
- Signing a runbook whose cell has `kube-context=${param:NAME}` needs a `--pattern` for NAME.
  The app checks the value against it.

`git-bash-path-conversion: off` stops Git Bash on Windows from rewriting arguments that look like
POSIX paths. Git Bash rewrites them when a bash cell starts a Windows program:
`kubectl exec pod -- cat /opt/x/probe.sh` would otherwise get
`C:/Program Files/Git/opt/x/probe.sh`.

It sets `MSYS_NO_PATHCONV=1` and `MSYS2_ARG_CONV_EXCL=*` for the runbook's `sh`/`bash` cells on
Windows. It changes nothing for PowerShell and cmd cells or on other systems. The default stays
`on` because some commands rely on the conversion (a Windows program given `/c/Users/me/file`
needs `C:/Users/me/file`).

The runbook view (VS Code and the app) doesn't draw the front matter, as VS Code's Markdown
preview doesn't. Editing the first cell shows it.

A code fence inside the front matter, such as in a `notes: |` block, is not a cell: it never
runs. GitHub shows the front matter as a table, not as code. Lint warns about such a fence, and
signing refuses it.

End the front matter with `---`. GitHub doesn't end it at `...`, and then shows its YAML as
text.

- Lint warns about `...`, and about anything after `---` on its line, blanks too.
- Signing refuses them.

In session mode one bash and one PowerShell process live for the whole runbook. So `cd`,
exported variables and `oc login` carry over between cells. `cmd` cells always run alone.

`shell:` names, separated by commas or spaces, at most one of each kind:

| Name | Runs the runbook's | Found |
| --- | --- | --- |
| `bash` (default) | `sh` and `bash` cells | as without `shell:`, but sh doesn't stand in for a missing bash |
| `zsh` | `sh` and `bash` cells | `zsh` on the `PATH` (on Windows a native one such as MSYS2's; WSL's is never used) |
| `sh` | `sh` and `bash` cells | `/bin/sh`; on Windows Git for Windows' `sh.exe` |
| `pwsh` | `pwsh` and `powershell` cells | PowerShell 7, with no fallback to Windows PowerShell |
| `windows-powershell` | `pwsh` and `powershell` cells | Windows PowerShell 5.1 even when PowerShell 7 is installed (Windows only) |

Without `shell:`, `sh`/`bash` cells run in bash (Git Bash on Windows, sh if there is no bash).
PowerShell cells run in PowerShell 7, else Windows PowerShell. A missing shell is an error on
the cell, never a silent switch to another one.

Only names are read, never a path: a runbook can't choose a program to run. Paths are your
settings, `mdRunbook.shell.bashPath` and `mdRunbook.shell.pwshPath`, which apply to the default
shells. Lint warns about names it ignores.

`shell:` applies to every cell, including an assistant's proposals. With `shell: zsh`:

- a proposal is never approved by the allowlist alone. zsh reads some text differently from
  bash: its glob qualifiers can run commands.
- an approval given before the runbook switched to zsh no longer counts.

Signed runbooks run in bash on the server, so Sign Runbook refuses another Unix shell. The app
starts the named shell on the server (`zsh -l`, `sh -l`, or `pwsh` on Windows servers). It says
so on the cell when the server doesn't have it.

## Output blocks

When a cell has run and the file is saved, its output is written directly after the code block.
This is the only structure md-runbook recognizes; anything else stays Markdown:

````markdown
```bash
oc whoami
```
<!-- md-runbook:output start exit=0 ran=2026-10-18T14:20:00+02:00 ended=2026-10-18T14:20:01+02:00 duration=1.234s -->
```text
system:admin
```
<!-- md-runbook:output end -->
````

- The start marker must follow the cell's closing fence (blank lines between them are allowed).
  Running the cell again replaces the whole block, attributes included.
- Attributes are `key=value` or `key="value"`; keys are `[\w-]+`. Attributes not listed below
  are read and shown too.
- The output fence is a backtick fence with `text`. It is longer than any backtick run inside
  the output, so output can never break the document. Its indentation matches the code block's.
- stdout and stderr are merged in arrival order. `stderr=` lists the stderr lines, so both
  clients show them in red again when the file is opened.
- Before writing:
  - output becomes what a terminal would show. Carriage returns, backspaces, erased lines and
    cursor movements are applied; other control characters are dropped.
  - ANSI codes are stripped;
  - secrets are redacted;
  - long output is cut in the middle with `… [md-runbook: N lines truncated] …`.
- Re-running a cell replaces its block. Blocks of cells that did not run are kept byte for byte.
- The status line shown in the editor (`exit code 0 · 1.2s · bash`) is not in the file.

### Marker attributes

| Attribute | Value |
| --- | --- |
| `exit` | `0` or another exit code; `timeout`; `cancelled`; `error` (the shell could not start); a signal name such as `SIGKILL`, or `unknown`; `skipped` (the `skip` option or marked skipped); `done` (marked done by hand); `declined` (a confirmation was refused); `unanswered` (Escape on a value prompt: not run, still to do); `proposed` (an unapproved proposal that Run All passed over) |
| `ran`, `ended` | start and end, local time with UTC offset (`2026-10-18T14:20:00+02:00`) |
| `duration` | elapsed seconds with millisecond precision, `1.234s` |
| `name` | the cell's `name=` option |
| `check` | `ok` or `failed`: the result of `expect=` / `capture=` checks. Progress follows it over the exit code |
| `attempts` | the number of attempts made with `retry=` |
| `runbook`, `copy`, `steps`, `sha256` | a [runbook call](#runbook-calls): the runbook it ran and its run copy (relative to this file), its steps (`6 done, 1 skipped, 1 failed`), and the copy's SHA-256 after the run. A failed call run again continues in that copy |
| `changed` | `yes` or `no`: whether the output differs from the previous run (absent on a first run) |
| `lines` | the 1-based lines of the cell that ran (`2-3`), when not the whole cell ran; such a step is not done yet |
| `stderr` | the 1-based lines of the output that came from stderr (`3,5-7`); absent when none did |
| `proposed-by`, `approved-by` | audit trail of an approved assistant cell |
| `by` | the OS user who marked the step done or skipped by hand (the output body is `[md-runbook] marked done by NAME`); and, when the runbook keeps evidence (`incident:`, `evidence: true`, or `mdRunbook.output.recordRunner`), who ran it: the OS user in VS Code and the command line, the name for signatures in the app |
| `on` | where it ran, when the runbook keeps evidence: `user@machine` in VS Code and the command line, the SSH account `user@host` in the app |
| any other, e.g. `context`, `server` | the first output line of a context command configured by the user (`kubectl config current-context`), recorded before the cell ran |

### Output history

With history enabled, earlier runs follow the latest output block in a collapsed block, newest
first. Only this exact shape is recognized:

````markdown
<!-- md-runbook:output end -->
<details><summary>md-runbook: 2 previous runs</summary>

<!-- md-runbook:output start exit=1 ran=… ended=… duration=0.640s -->
```text
error: You must be logged in to the server (Unauthorized)
```
<!-- md-runbook:output end -->

</details>
````

A runbook that keeps evidence (`incident:` or `evidence: true`) keeps every attempt, up to 100
per step. This holds whatever the history setting, in VS Code, the app and the command line.

### Notes

**Add Note** (and **Start Incident**, for when the incident was detected) writes a note. A note
is a marker with the time, the author and an optional milestone (`detected`, `mitigated`,
`resolved`), then a quote. Notes go anywhere in the Markdown; Export Report puts them in the
timeline by their time.

```markdown
<!-- md-runbook:note at=2026-10-26T22:08:00+01:00 by=ana milestone=mitigated -->
> **22:08 · mitigated · ana:** Failover done; errors back to 0
```

### Prose ignore marker

`<!-- md-runbook:prose-ignore -->` at the end of a line, or alone on the line before, turns off
the [prose checks](features/lint.md#prose) for that paragraph or list item.

```markdown
This sentence is long on purpose, because the vendor's wording must stay exactly as written. <!-- md-runbook:prose-ignore -->
```

## Steps and progress

A runbook's **steps** are its cells plus GitHub task-list items in Markdown (`- [ ]`, `* [x]`,
`1. [ ]`; not inside code blocks). A cell is:

- **done** with `check=ok`, `exit=0` or `exit=done` (and no `lines=`);
- **skipped** with `exit=skipped`;
- **pending** with no output, `exit=declined`, `exit=unanswered`, `exit=proposed`, or a partial `lines=` run;
- **failed** with `check=failed` or any other exit.

A group of adjacent `os=` blocks is one step, judged by the block for the current OS. A `host=`
block is skipped in the CLI, and in VS Code when its host is not in `mdRunbook.hosts`.

Run All runs cells in order and stops at the first failure unless the cell has
`continue-on-error`. Cells of one runbook never run concurrently.

A task-list item is a **manual step**: done when it is ticked (`- [x]`). A person ticks it in
VS Code or the app, or by editing the file. Nothing runs it.

**Run All waits at one that isn't ticked** (in VS Code and the app):

- **Done** ticks it;
- **Skip** goes on without ticking it;
- **Stop** ends the run there.

Resume Run (the app: Resume) asks again. `manual-steps: continue` in the front matter makes Run
All run past them, as reminders.

`md-runbook run` lists the unticked items of the steps it runs (see
[the command line](features/cli.md#manual-steps)). A run that keeps evidence (`evidence: true`
or `incident:`) fails when one is not ticked. So a check nobody did never passes unrecorded.

**Estimates.** With `estimate=` on its blocks, a runbook's progress is also counted in time:

- the estimates of the blocks done, over the sum of all;
- how long is left: the blocks still to run. The running block counts its estimate minus the
  time it has run, never below zero. Under two minutes, it is shown in seconds.
- when the run ends at that pace (`≈ 14:32`).

A block without `estimate=` uses its learned estimate once it has run. It is the median of its
last 5 passed runs, shown `~1m15s`, kept on the machine, never in the file. Before that, it
is counted as a block without an estimate ("2 blocks without an estimate").

`skip` blocks and the ready check don't count; a group of `os=` alternatives counts once.
Progress in time is shown in the extension's status bar item and at the top of the app's
runbook. `md-runbook run` pins it on the terminal's bottom line (`--no-progress-bar`: after each
step instead).

The ready check is not a step in the steps count either. A teardown that hasn't run is
*offered*, not a step still to do.

A running block's bar fills against its `estimate=`, under its output:
`running · 12s of about 30s`. After a run noticeably over it (more than a quarter and 10 s),
the block says by how much.

**Setup and teardown.** In a runbook with `setup` or `teardown` steps:

- the setup counts once it runs:
  - 0 when the ready check said already up;
  - before the check, as "+19m if the setup runs";
- the teardown counts only once chosen ("teardown 2m, offered").

See [setup and teardown](features/setup-teardown.md).

`md-runbook estimate file.md` prints one line per `#` and `##` section, then the total. A `###`
section stays in its `##`. Each line has the sum of its blocks' estimates and the blocks without
one.

## Proposed cells and approval

Anything an assistant writes must be a proposal. The user approves it in the editor, which
rewrites the fence line. md-runbook then records the audit trail in the output marker:

````markdown
```bash proposed by=ai reason="list pods in the namespace"
kubectl get pods -n checkout
```
````

After approval the fence reads ```` ```bash approved-by=smojon approved-at=2026-10-18T17:20:00+02:00 by=ai reason="…" ````.

An approval is bound to the code, the fence options and the file. Editing any of them needs a
new approval. A command policy (`.md-runbook-policy.json` next to the runbook) can block or flag
commands before they are approved.

Approved assistant cells never run in a terminal or a shared session. Values they capture are
not used by the user's own cells.

## Signature block

`md-runbook sign` (or **Sign Runbook** in VS Code) writes one HTML comment at the end of the
file. It is invisible on screen and kept byte for byte like the rest of the Markdown:

```
<!-- md-runbook:signature v1 signer=NAME signed=YYYY-MM-DD
manifest
BASE64 (wrapped at 76 columns)
signature
BASE64 (wrapped at 76 columns)
-->
```

The manifest is the signed text: `md-runbook-manifest 1`, then one item per line, then `end`.
Values that can hold anything are in base64. The items are:

- `name`, `version`, `expires`, `scope`, `text SHA256`, `param NAME PATTERN`;
- per bash/sh block: `cell N all|any`, `info`, `code`, `needs NAME`, `cwd`, `env NAME VALUE`,
  `step`.

`code` and `step` are the block's code and its commands, with `${param:NAME}` written as
`${NAME}`. The signature is OpenSSH's SSHSIG over the manifest with namespace `md-runbook`,
without its armor lines.

A block is signed while its fence info string, code and placeholder names (`needs`) equal a
manifest cell's. Signing again replaces the block. Never write or edit it by hand: change the
runbook and sign it again.

`text` (manifest version 2, signatures made by releases after 0.22.0) is the SHA-256 of the
whole runbook as signed. It covers the file with LF line endings and trailing blank lines
dropped, without:

- a BOM;
- its signature block, or a run record's signature;
- output blocks (with their history);
- notes;
- the ticks of checklist items.

Each of these is left out only in the exact form md-runbook writes it, outside code blocks, and
never inside the front matter. A line ends at CRLF, LF or a lone CR, as in CommonMark.

The runbook is then "signed as a whole": prose, front matter, checklists and PowerShell or cmd
blocks too. A manifest without `text` (signed before) signs only the bash/sh blocks and runbook
calls ("partly signed"). It still verifies, and the header stays `md-runbook-manifest 1`, so
gates installed before run both.

A partly signed runbook counts as signed (links, `md-runbook run --allowed-signers`) only while its
front matter holds nothing but these keys:

- `title`, `description`, `tags`, `author`, `owner`;
- `incident`, `severity`, `evidence`, `drill`, `rto`, `prose`;
- `params` without defaults or choices.

`NAME` in `signer=` is one word of ASCII letters, digits and `@ . _ + -`, as in allowed_signers.
A block with any other name is not read as a signature.

### Run record signature

**Sign Run Record** (VS Code, the app, `md-runbook sign --record`) vouches for a run record as it
is. A run record is the file with its outputs, notes and history. The signature covers every
byte of the file except its own block (a runbook signature block included).

What is signed is the statement `md-runbook run record v1\nsha256 HEX\n`, with the SHA-256 of
those bytes. It uses the same SSHSIG namespace, so one allowed_signers file checks both
(`md-runbook verify --allowed-signers`). A statement is never a manifest, so a record signature
can't pass for a runbook's.

`signed=` is local time with its offset. Co-signers (`--cosign`) sign the same statement.

```markdown
<!-- md-runbook:record-signature v1 signer=ana@example.net signed=2026-10-26T22:40:00+01:00 sha256=3f0c…
signature
U1NIU0lH…
cosign signer=lead@example.net signed=2026-10-26T22:45:00+01:00
U1NIU0lH…
-->
```

## Writing a runbook as an assistant

- Use only `sh`, `bash`, `pwsh`, `powershell` or `cmd` fences for steps. Put one command or one
  short related group in each block, with a sentence before it saying what it does.
- When adding steps to someone else's runbook, write them as proposals:
  `<lang> proposed by=ai reason="…"`. Never remove the `proposed` flag or write `approved-by=`.
- Never write output blocks yourself: they record what actually ran. Never claim a step ran.
- Never write or change a signature block. Editing a block of a signed runbook makes it
  unsigned: say so. Servers that only run signed runbooks refuse it until a publisher signs it
  again.
- Never put a credential in the code. Reference it as `${secret:NAME}` or `${input:NAME:secret}`
  and let the user supply it.
- Prefer read-only diagnostics. Risky commands (`delete`, `drain`, `rm -rf`, `--force`, …) ask
  the user for confirmation before they run. Say in the prose why such a step is needed.
- Make steps self-checking where it helps:
  - `expect=` for the condition that proves the step worked;
  - `retry=` and `every=` to wait for a state;
  - `capture=` to hand a value to the next step.
- Use `os=` alternatives for a step that differs between Windows and Unix shells.
- Run `md-runbook lint file.md` (or trust the editor's underlines) to catch unknown options and
  `${out:NAME}` without a capture.
