# A runbook derived from a base

A base runbook documents a procedure once: the standard upgrade, the standard restore. Each
project is different, so each project adapts it. A derived runbook is the project's own copy of
the base, and it keeps the link:

- you see what the project changed;
- you see what the base changed since;
- you pull the base's changes when you choose, without losing the project's.

## Derive

```sh
md-runbook derive standards/upgrade.runbook.md acme/upgrade.runbook.md
```

The new file is the base without its outputs and signature. Two things keep the link:

- `base:` in its front matter names the base, relative to the new file:

  ```yaml
  ---
  base: ../standards/upgrade.runbook.md
  ---
  ```

- A comment at its end records a short hash of each part of the base as it was:

  ```text
  <!-- md-runbook:base-parts
  3f1c2a9b 77aa01c2 0b5e88d1
  -->
  ```

  A Markdown viewer doesn't show it. Leave it as it is: `md-runbook base --update` renews it.

A signed base also records its signed name and version:

```yaml
base-version: ops/upgrade version 3
```

`md-runbook base` then says when the base has a newer version:
`signed base: ops/upgrade version 3, now ops/upgrade version 5`. The name and version are as the
files give them: `md-runbook verify` on the base proves who signed it.

Paths, when the new file is in another folder than the base:

- A [runbook call](calls.md)'s `src=` is rewritten, so it still names the base's own runbook.
- Blocks run in the new file's folder, as for any runbook. A `cwd` stays as written: check it.

The derived file is a runbook of its own:

- Edit it freely: change a step, add one, remove one, set other defaults.
- A derived runbook runs, is signed and is reviewed like any runbook.
- The base is never read when it runs.

## Compare

```sh
md-runbook base acme/upgrade.runbook.md
```

```text
acme/upgrade.runbook.md: derived from ../standards/upgrade.runbook.md
  yours: 1 step changed, 1 added, 1 front matter change
    ~ Deploy
    + Warm the cache
  base:  1 step changed
    ~ Verify
✗ behind its base: md-runbook base acme/upgrade.runbook.md --update
```

- **yours** is what the project changed: its adaptations.
- **base** is what the base changed since the file was derived or last updated.
- The exit code is 1 when the base has changes the file has not pulled. Run it in CI to learn
  when a standard moved. Several files may be named.

What counts as a part:

- a line of the front matter;
- a paragraph of text;
- a code block: its options and its code.

What never counts as a change:

- outputs;
- a ticked task-list item;
- the signature block;
- spaces at the end of a line.

Steps are matched by their `name=`. Name the steps of a base, so the comparison can say which
step changed.

## Update

```sh
md-runbook base acme/upgrade.runbook.md --update
```

- A part only the base changed takes the base's text.
- A part only the project changed is kept.
- New parts of the base are added where the base has them.
- A step the project removed stays removed.
- The outputs of the steps that are kept are kept.

A part changed on both sides is a **conflict**. Then nothing is written, and the conflicts are
listed. Settle them all one way:

| Option | In a conflict |
| --- | --- |
| `--conflicts mine` | keep the project's part |
| `--conflicts base` | take the base's part |

With `--conflicts mine`, the base's version of that part is declined. It is offered again only
when the base changes that part again.

An update that changes a signed runbook removes its signature. Review the result and sign it
again.

Nothing updates by itself. A change of the base reaches a project only when the project pulls
it and reviews the result.

## A base in a team library

In production, keep the base where the team's signed runbooks are: the
[team library](../app.md#team-runbooks). The base is then named by its address:

```yaml
---
base: https://runbooks.example.net/runbooks/ops/upgrade.md
base-version: ops/upgrade version 3
---
```

```sh
md-runbook derive https://runbooks.example.net/runbooks/ops/upgrade.md acme/upgrade.runbook.md \
  --allowed-signers allowed_signers
md-runbook base acme/upgrade.runbook.md --allowed-signers allowed_signers
md-runbook base acme/upgrade.runbook.md --allowed-signers allowed_signers --update
```

`--allowed-signers` names the signers you trust, as for `md-runbook verify`. A base at an
address is read only when all of this holds:

- the whole runbook is signed by one of these signers;
- it is unchanged since signing, and the signature is not expired;
- its signed name fits its file (`ops/upgrade` for `…/ops/upgrade.md`);
- its version is not lower than the recorded `base-version:`.

Otherwise the base is refused with the reason, and nothing is compared or written. No option
turns the check off.

| Exit code | Meaning |
| --- | --- |
| 0 | up to date, or updated |
| 1 | behind its base, conflicts to settle, or the base is refused |
| 2 | the address gave no text (the network, the server), or a usage error |

Good to know:

- The library serves one version of a runbook: the latest. The recorded `base-version:` says
  which version the project last pulled.
- With `--allowed-signers`, a base that is a file is checked the same way, except for its name.
- Lint reads no address: it reports a changed base only for a base that is a file.
- A base in a library should call no runbook by a relative `src=`: the derived file can't
  reach it.

## In VS Code

The three actions are in the runbook toolbar's **Share** list:

| Action | What it does |
| --- | --- |
| **New Runbook from This Base…** | On the base: asks where to save, writes the derived runbook and opens it. |
| **Compare with Base** | On a derived runbook: opens the base beside it as a diff, and says what each side changed. |
| **Update from Base** | Pulls the base's changes. A conflict asks: **Keep Mine** or **Take the Base's**. |

A base that changed shows as a note on the `base:` line, with the other lint problems.

With a base in a team library:

- **New Runbook from This Base…** is also in the menu of a runbook in the **Library** view. It
  takes a verified runbook only.
- **Compare with Base** and **Update from Base** read the base from its address.
- The signers that count are yours (**Trusted Signers…**), then the keys you trust from that
  library.
- A base that is refused shows the reason, and nothing changes.

The md-runbook app runs a derived runbook like any other. It doesn't compare or update yet.

## Adopt a runbook you already have

A runbook that was copied by hand can get the link later:

1. Add `base: PATH` to its front matter.
2. Run `md-runbook base FILE --update`.

Every difference then counts as the project's, and the record is written.

## Lint

Lint (the editor's problem markers and `md-runbook lint`) reads the base a runbook names:

| Problem | Severity |
| --- | --- |
| The base changed since the runbook was derived or last updated | info |
| `base:` names a file that doesn't exist | warning |

## Not in scope

- A runbook that holds only its differences and reads the base when it runs. The file would not
  be the whole procedure. A change of the base would change what a project runs, unseen.
- A base at an address that is not signed. `md-runbook base FILE --base DOWNLOADED.md` compares
  with a file you downloaded.
- A range of versions (`>= 3`), or a base pinned to an old version: the library serves the
  latest only.
