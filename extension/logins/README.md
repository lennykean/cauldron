# Login and access prompts in the editor

When you run `git push`, Cauldron may ask whether the environment can use a saved login for that repository. This package shows the request in the [editor](../../docs/how-it-works/workspace.md) and returns your answer to the engine. The engine stores the credentials and enforces [your decision](../../docs/logins.md).

This example uses [Git over HTTPS](../../docs/logins.md#git-over-https) with a supported remote on the full local server. The static site has no Git proxy. In the browser extension, Git uses its usual authentication.

[`editor/web/page.ts`](../../editor/web/page.ts) starts the prompt handler with a client that can answer engine requests. The handler runs in the page because container programs and editor extensions lack that connection.

```ts
import { showLoginQuestions } from '@cauldron/logins';

void showLoginQuestions({ client }, signal);
```

## Sign-in and access dialogs

| Request | Dialog |
|---|---|
| An environment requests a saved login | Identifies the command, environment, login and whether the program receives the login itself. For a Git request in `shop`, the choices include **Allow for shop**, **Allow Once** and **No**. |
| No login yet | GitHub and GitLab offer a token page in a new tab. Pasting a token advances the dialog. Other servers can use a name and password. |
| No SSH key yet | Generate or import a key and copy the public key to the account on the server. |
| The server rejects a login | The dialog stays open and shows the server's error. |
| An agent requests access | A notification lets the user continue working. |
| Logins are locked | The dialog depends on the protection you choose with **Protect Logins…** in the Command Palette. |
| A program requests input, such as an SSH passphrase | The dialog quotes the program's text and identifies the container that will receive the reply. |

With password or passkey protection, the web app asks for that password or passkey only if the [session cookie](../../docs/logins.md#unlock-prompts-and-browser-sessions) cannot unlock the logins. Chrome can restore this cookie after a restart.

Protection tied to this computer uses a persistent cookie. If the key is missing, the page shows **The key to your logins is gone**. Try the original browser profile and read [Lost passwords, passkeys and cookies](../../docs/logins.md#lost-passwords-passkeys-and-cookies) before choosing **Start Again…**. Confirming with **Delete** permanently removes saved logins, variables and personal files. Environments stay.

A pending prompt closes if the command ends (including `Ctrl+C`) or another window answers it. Dialog buttons ignore clicks for the first 500 ms. The keyboard handler guards against keystrokes intended for the editor. Only the recognized GitHub server uses the name GitHub.

## Login dialog implementation

| Source | Responsibility |
|---|---|
| [`src/questions.ts`](src/questions.ts) | Follows engine requests and returns answers |
| `src/words.ts` | Formats requests by login type |
| `src/sign-in.ts` | Displays the sign-in form |
| `src/quotes.ts` | Quotes prompts from programs |
| `src/lock.ts` | Configures protection and unlocks logins |
| `src/keys.ts`, `src/key-cookie.ts` | Derive a key from a password or passkey. The web app keeps it in a cookie that Chromium encrypts on disk |
| `src/ssh-key.ts` | Generates or imports SSH keys and displays the public key |
| `src/sites.ts` | Identifies servers and their token pages |
| `src/dialog.ts`, `src/page-dialog.ts` | Manage dialog lifetime and input so the engine can withdraw pending requests |

After [setup](../../docs/development/README.md), `npm run test:logins` in `extension/` checks dialog behavior without rendering the interface. `npm run test:lock` in `editor/` tests locking in Chromium.
