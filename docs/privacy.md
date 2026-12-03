# Privacy policy of the md-runbook app

This policy covers the md-runbook app for Android, made by Stéphane Mojon.

## In short

- No account, no ads, no analytics.
- The developer has no server that receives your data.
- Your runbooks stay on your phone. They leave it only when you ask.

## What stays on your phone

- Your runbooks, their saved outputs and your settings.
- Your hosts, your relays and the app's SSH key.
- Secrets and tokens you enter. Android's secure storage protects them.

## What leaves your phone, and when

| When you | What is sent | To whom |
| --- | --- | --- |
| Run a step | Its commands, over SSH | The server you chose |
| Use a relay | The encrypted SSH connection | The relay you set up |
| Open a link or a team library | A request for that file | The address in the link |
| Publish a runbook or a run summary | That content | The library you set up |
| Use the AI assistant | Your question and the runbook text, with known secrets hidden | Anthropic, with your own key |
| Share or export | The file you share | The app you choose |

- The AI assistant is off until you enter your own Anthropic key.
- The secret filter can miss something, so check what you send.

## Permissions

- **Camera:** only to scan QR codes. No picture is kept or sent.
- **Notifications:** to tell you about your runs.
- **Fingerprint or face:** your phone checks it. The app never sees it.

## Keeping and deleting

- Data stays on your phone until you delete it in the app or uninstall the app.
- The developer keeps no copy, so there is nothing to delete elsewhere.
- For data on your servers, library or Anthropic account, use their own tools.

## Contact

Ask a question at https://github.com/smojon/md-runbook/issues. That page is public, so don't
write personal data there.

Last change: 3 December 2026.
