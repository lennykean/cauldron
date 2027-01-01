# Logins and secrets

[Documentation](README.md) / [Technical reference](reference/README.md)

Cauldron stores logins and secrets in your browser. Each [environment](using/environments.md) has its own permissions to use them. When a program asks for access, the important question is whether it needs to see the secret itself.

For example, in a [full local build](installation/README.md#from-a-source-checkout), Cauldron can authorize a [Git push over HTTPS](#git-over-https) to one repository while keeping the token outside the container. That feature relies on the local server's Git proxy. If you supply a token as an environment variable, programs in the container receive the value and can keep a copy.

To manage stored items, open the gear menu and choose [Logins and Secrets](#manage-logins-and-secrets). To see what one environment can use, open **More** > **Access…** on its row in **Containers**. [Cauldron Settings](using/settings.md) controls variable and mount defaults.

- [Login requests](#login-requests) and [environment requirements](#environment-requirements)
- [Git over HTTPS](#git-over-https), [registries](#registries), [SSH](#ssh) and [agent logins](#agent-logins)
- [Environment access boundaries](#environment-access-boundaries) and [local credential protection](#local-credential-protection)

## Credential storage and access rules

The engine stores Git and registry logins, SSH keys, variables and personal files such as `~/.aws` separately from environment containers. Removing a container leaves these items in place.

What an environment can do with a saved item depends on the kind of item and the access you approve.

- Private items require approval for the environment. A request says whether Cauldron handles authentication or supplies the item itself. See [credential use by type](#credential-use-by-type).
- Environments can read public settings such as a Git author name and email address without prompting. Shared settings are read-only by default. Configuration files can specify commands, so write access can affect other environments.

The editor uses the [login API](docker-api.md#logins) to show names, accounts, approvals and last use. That API keeps the actual secrets out of the editor. Cauldron stores [generated database passwords](docker-api.md#storage-usage) with the database and can display them.

A [backup](using/saving.md#downloading-a-backup) can contain private data. Restoring it elsewhere cannot unlock logins or variables without the original browser key, even with your password. Cauldron can remove an unreadable encrypted Home on startup. When moving to [another installation](using/saving.md#moving-work-between-installations), keep the original profile, site data and unlock method. Copy personal files separately. Plan to enter variables and sign in again at the destination.

## Environment identity and scope

If you remove `shop` and create another environment with the same name, the old approvals stay behind. The engine assigns each environment an ID independent of its name or container labels. The same permissions cover its development container, Compose services and resources created through its Docker socket.

[Retained volumes](docker-api.md#retained-environment-volumes) follow separate rules. Cloning the same repository, branch and folder under the same name can reuse earlier data, including credentials programs saved there.

An environment terminal can manage only that environment's resources by default. The [bundled terminal](../cli/terminal/README.md) acts on your behalf and can reach every environment. The engine treats a standalone container with a Docker socket as a separate identity for access requests. See [environment access limits](docker-api.md#environment-access-limits).

## Login requests

Suppose you run `git push` in the development container `shop-dev` on a full local build. If Cauldron asks to use a saved login, check the environment, container, repository and requested operation. The engine identifies the environment and container. The kernel identifies the requesting program. A program controls its own command line, so the displayed command or agent name alone can't tell you who initiated the request.

| Answer | Effect |
|---|---|
| **Allow for shop** | Remembers the grant for this environment. A Git or registry request covers the named repository and the requested read or write access. SSH access covers a server. |
| **Allow Once** | Covers the requesting command until it exits. If the engine cannot identify the program, the grant lasts one minute. File grants have no one-time option. |
| **No** | Refuses this request. A later command can ask again. |

When you sign in at a request, you also authorize the requesting environment to use that login. Cloning a repository you select permits the new environment to read that repository.

### Prompt timing and focus

Cauldron shows one request at a time, rotates between environments and shows who else is waiting. Only Cauldron's own window can answer. A request closes when the requesting program exits.

- Login fields take keyboard focus so that passwords stay out of the terminal. After recent typing, the prompt waits for a half-second pause and discards intervening keys. Click outside to resume work. An agent's [request for Docker access](automation/agents.md#environment-access) opens without taking focus.
- Chromium can let a recently clicked frame, such as a Preview app, reclaim focus for five seconds. Cauldron delays field input for 5.2 seconds after focus leaves the frame. The page also uses `Permissions-Policy: focus-without-user-activation`.
- A program gets an immediate error if Cauldron cannot ask in an editor window or the program disables interaction, for example with `GCM_INTERACTIVE=0`. An unanswered login request times out after ten visible minutes. Time behind another request or without a visible window does not count.
- After three consecutive refusals, Cauldron automatically declines further requests from that environment until requests are enabled again. Check **Refused** under **Access…**. The [login API](docker-api.md#logins) supports clearing the refusals.

### Environment requirements

An environment's [`.cauldron` file](cauldron-file.md#needs-for-variables-and-files) can list variables and files under `needs`. Cauldron groups missing items into a single request. Click outside to keep working while you decide. A requirements prompt can wait for up to 24 hours of visible time.

Check the names and reasons quoted from the environment. Cauldron distinguishes this text from its own labels and shows folder contents when available. A folder such as `~/.ssh` can include several private keys. Only supply files you want the environment to read.

If another environment already uses `DATABASE_URL`, you can grant access to the existing value or supply a separate private value for this environment. Separate values can appear under the same name. Check [environment access](#manage-logins-and-secrets) before replacing a value because Cauldron identifies the variable by name.

## Credential use by type

A saved login can let Cauldron act on a program's behalf. Other settings put data directly in the container.

| Type | What the container receives | Scope |
|---|---|---|
| [Git over HTTPS](#git-over-https) through Cauldron | An authenticated response. Cauldron adds the login on the way out. | Read or push to the approved repository. |
| [Registry](#registries) | The engine pulls and pushes. The client can also store credentials locally. | The approved image repository, or the whole registry when Cauldron saves a `docker login` for the environment. |
| [SSH](#ssh) | A socket for signatures (`SSH_AUTH_SOCK`) and a public key. | Actions your account can perform on the approved server. |
| [Variable](#variables-and-files) | The value in a program's environment. | Programs can copy and retain it. |
| [File](#variables-and-files) | Access to the mounted file or folder. | Programs can copy files and, with write access, change the originals. |

Revoking a managed login stops further use through Cauldron. If you gave a secret directly to a program, replace the secret at the service that issued it. Revocation cannot erase copies or end an existing remote session.

### Git over HTTPS

When you push to a repository with a saved login, Cauldron can add the credentials after the request leaves the container. This requires the Git proxy in the [full local server](../server/README.md). The static site has no Git proxy. In the browser extension, Git uses its normal transport without this managed sign-in.

This can apply even when the remote looks like an SSH address. For example, in the development container, Git sends requests for `git@github.com:ORG/REPO.git` and `ssh://git@github.com/ORG/REPO.git` through the same HTTPS sign-in process as `https://github.com/ORG/REPO.git`. In that case, changing your SSH key won't fix a refused push.

Here's how the full local build signs you in.

1. In the development container, the bundled terminal and the helper that clones a new environment, `GIT_CONFIG_PARAMETERS` directs requests for known servers to an internal HTTP gateway. The unencrypted connection stays on the computer. The gateway accepts only Git's three protocol requests.
2. The gateway forwards the request over HTTPS. If the server responds with `401`, the engine looks for a permitted login or asks you to sign in and retries.
3. If you choose **No**, Git reports the refusal. If Cauldron cannot ask, Git can still try a helper or prompt in the terminal.

**Which servers use this sign-in?** Cauldron recognizes `github.com`, `gitlab.com`, `bitbucket.org` and `codeberg.org` by default. For a self-hosted server, Cauldron adds the host and any nonstandard port from the environment's HTTPS Git source or a saved HTTPS Git login. Open a new terminal after adding a login. A registry login or a plain HTTP source alone won't add a server.

Once a server is on that list, the gateway can also handle Git requests sent to its HTTP address. For example, it forwards a Git request for `http://github.com/ORG/REPO.git` to GitHub over HTTPS. Git handles authentication for other servers. Builds and child containers do not inherit the gateway login.

Submodules need separate approval because the repository chose their locations. After a refusal the environment opens without the submodule and explains how to fetch it later. A persistent push grant for `shop` lets any program in `shop-dev` push to the approved repository repeatedly.

With the gateway, `git remote -v` can show `http://github.com/...` even though the repository still records `https://`. Git LFS is unsupported through this route. A push is limited to 256 MiB.

### Registries

Unless the client supplied its own credentials, the engine tries an anonymous pull or push first. If the registry requires authentication, the engine looks for an approved login or asks you. The `docker` command indicates when it is waiting. A private image belongs to the environment that pulled it. The same rules apply to `docker run`, private images in `FROM`, Compose and new environments. See [image access in the Docker API](docker-api.md).

- On public registries such as Docker Hub, a missing image and a private image can produce the same error. Cauldron only asks about a pull there if a login already exists. Check the image name and use `docker login` if needed.
- When you run `docker login` for an external registry in an environment container, Cauldron normally saves the login and grants the environment access to the whole registry. The client gets the marker `kept-by-cauldron`. The marker alone grants no access to another environment.
- Once an environment has saved 20 registry logins, the registry can still accept another login. Cauldron returns the registry's response without saving the new login. The client can then store a password or token locally. Keep the client's configuration private, including `~/.docker/config.json`.
- `docker logout` removes the client's local entry, which can be a marker or credentials. To revoke an existing environment grant in Cauldron, use [Logins and Secrets](#manage-logins-and-secrets).
- Tools that contact registries directly, such as `crane` and `skopeo`, need their own login. They cannot use the marker.
- A login for a registry at a loopback address such as `localhost:5000` stays with the client. Another environment could later publish the same address, so Cauldron never supplies a stored login to it.

### SSH

For a direct SSH connection to an external server, connect [cauldron-bridge](installation/bridge.md). If you're using Git, first check whether Cauldron uses [Git over HTTPS](#git-over-https) for that remote.

Before your first connection with a Cauldron key, add the key in the editor. When Cauldron has no saved key, only Git can trigger a prompt to add one. Running `ssh` yourself skips that prompt.

1. Open the Command Palette and run **Add SSH Key…**.
2. Choose **Create Key** or **Use Existing Key…**. Cauldron can't import passphrase-protected keys or use hardware security keys.
3. Select **Copy** and register the public key with your account on the server if it isn't registered already. Select **Done**.

Now connect from the development container's terminal. Its `SSH_AUTH_SOCK` points to an agent outside the container. The agent signs requests without exposing the private key.

When OpenSSH supplies the server's identity, the engine verifies the server's signature and ties your approval to that server key. A changed key requires new approval. Cauldron asks before revealing your public key, which may include identifying information. Choose the key you want to offer. The prompt recognizes GitHub by its published keys. For other servers, check the fingerprint. The program supplies its own description.

**Allow for shop** lets programs sign in to that server as you, repeatedly. On GitHub this can cover every repository your account can access. For narrower access, use a deploy key or [HTTPS](#git-over-https) with a single repository grant. Signing Git commits and tags (`gpg.format = ssh`) requires separate approval. The agent refuses signatures outside supported sign-in and Git signing requests.

- Builds, child containers and remote servers using `ssh -A` do not receive access to this agent. SSH between containers can still use passwords or keys inside the container.
- If you need to remove a passphrase for import, use `ssh-keygen -p` on a copy and protect the unencrypted copy.
- OpenSSH before 8.9 and other clients that omit the server identity see only keys already permitted for the environment. Each signature requires approval.

### Variables and files

For a managed variable, `docker inspect`, Compose labels and an image made with `docker commit` store a reference such as `${cauldron:STRIPE_KEY}`. The engine checks the grant and supplies the value when the program starts. A running program keeps its environment. Values written directly into files, configuration or logs are outside this protection.

Cauldron can add or withdraw an approved file mount while the container runs. A direct mount you specified yourself with `-v` can remain until the container is removed. Check [mounts and environment access](using/settings.md#checking-environment-access).

### Agent logins

Only the [Agent panel](automation/agents.md#start-a-session) asks for a shared login when it starts Claude Code. Claude Code started in a terminal uses the login that is already in that container. The [login API](docker-api.md#logins) also supports Codex and OpenCode. The panel can launch both, but their launchers currently skip this shared-login request.

Cauldron stores the first shared login in your personal files, where it survives replacement of the container and uses [local credential protection](#local-credential-protection). For Claude Code only `~/.claude/.credentials.json` is shared. Sharing the entire `~/.claude` folder would also share settings that can run commands. If `~/.claude.json` is missing when reusing a login, Cauldron creates it with `hasCompletedOnboarding` so Claude Code can skip its initial setup.

**An environment with access can read, copy and replace the shared login.** The file is writable so the program can refresh it. When another environment requests access, check the original sign-in environment. If you do not recognize it or want separate credentials, choose **No** and sign in for the new environment alone. An environment that already has its own login can keep it.

## Environment access boundaries

By default an environment can use its own containers, files and network. Granting access to another environment can expose that environment's files and secrets as well as its containers. Review **Access…** > **Other environments** before granting access.

Revoking access blocks new requests. Check the list of containers that still use a resource and finish any work before stopping them.

| Caller or resource | Scope |
|---|---|
| A program in the environment, including an install script | It can use the environment's files, variables, granted folders and Docker access. A persistent push grant permits repeated pushes to that repository through the gateway. Another repository needs its own grant. |
| A child container without mounts | It does not inherit the development container's files, process namespace or logins. |
| A container sharing the development container's network with `network_mode: service:dev` or `--network container:shop-dev` | It shares addresses and `localhost`, including any listening debugger that might allow code execution. Access to Git logins, the agent's editor connection (even with the token), variables and sockets still depends on the calling container. Its own ports are not automatically forwarded. |
| A build | It can read its build files and supplied arguments. It has no automatic access to personal variables, the Docker socket or stored logins. |
| Another environment | It can learn that a name is taken. Labels grant no access to someone else's containers, volumes, files, private images or logins. Even a request for the same repository requires separate approval. |
| Another environment on the network | Its part of `bridge` is separate by name, address and broadcast. This also applies to builds and to published ports on `localhost`. |
| A local image tagged `node:24` or `alpine/git` | The tag applies only to the environment that assigned it. Other environments keep their own tags or use the registry image. Private build layers and cache folders stay in their environment. |
| Bundled images `cauldron/terminal` and `cauldron/tools` | Cauldron reserves names under `docker.io/cauldron/`. Environments cannot tag another image with one of these names. |
| Another environment's private image | A name, digest or `kept-by-cauldron` marker does not authorize access. The [client configuration](#registries) can also contain private credentials. The [Cauldron server](../server/README.md) keeps no copy of an image that required authentication. |
| A program claiming to be Git | The prompt identifies its container and quotes and limits the program's text. |
| A request for an SSH signature | The public key alone gives no permission. The prompt identifies the environment and, for a verified session, the server key. See `npm run test:ssh`. |
| A prompt during typing | Keys cannot answer before a half-second pause. |
| A private submodule | The environment requests access separately. Refusing leaves the folder empty. |
| Repository settings, tasks and `launch.json` | Commands run within the environment's access. These files cannot select another environment's terminal or Cauldron's own terminal or run Cauldron commands. See `npm run test:repository`. |
| An app in Preview or its own tab | Browser isolation keeps it separate from the editor page, its storage, server and engine. It cannot read input in a login prompt. |
| An installed editor extension | It can work with the open environment's files, programs and grants, subject to the same prompts. Its worker uses a restricted set of editor operations and has no direct engine connection. It cannot access another environment in the same window, replace bundled extensions by ID or version, invoke Cauldron commands, answer prompts or change startup settings across environments. See `npm run test:stranger` for checks including messages outside the VS Code API. |
| A link or external site | It can open an existing environment. It cannot create one, launch its programs, switch the editor to another engine or embed Cauldron in a frame. |

With [cauldron-bridge](installation/bridge.md), the browser and other programs on your computer can reach ports that the bridge opens. If an external name resolves to a blocked local address, Scry closes the connection without sending a request, which can still reveal that a port is open. See [prompt timing](#prompt-timing-and-focus) for keyboard focus after using Preview.

To check these access rules, run `npm run test:attack` in `editor/`. The runtime and `cauldron-bridge` have additional tests.

## Manage logins and secrets

Open **Logins and Secrets** from the gear menu or Command Palette. Select **Unlock…** if prompted. The list shows names, environment access and last use. It never displays a stored password or variable value. Only Cauldron's own window can approve additions, replacements and removals. Its dialog sends new values directly to the engine without passing them through the list.

- To store an item, open **Add** and choose **Login…**, **SSH Key…**, **Variables…** or **File or Folder…**. The file list includes everything in Cauldron Home (`~`), even files no environment has requested.
- To review access, expand the item. Select an environment to check its permissions or **Revoke** to withdraw one grant immediately. The environment's **Access…** page also links back to the item.
- Check for duplicate variable names before replacing a value. Cauldron updates the first match, even if you selected a different row. If the name appears more than once, compare environment access on each row and avoid **Replace…** and `.env` imports for that name. Use distinct names where the environments allow it.
- For a login or a variable with a unique name, choose **Replace…** where available. Environments retain their approvals. Running programs keep the old variable value until restarted.
- To remove an item, choose **Remove…** and check the confirmation. **Removing a file deletes it from Cauldron Home.** To stop sharing it with one environment, use **Revoke**.

For a file, **Open** or **Open Folder** shows the contents in the editor. **Copy -v Option** copies the mount option for a `docker run` command. For an SSH key, **Copy Public Key** copies the part to register with the server.

**Last used** records each sign-in, delivery of a variable to a program or mount of a file in a container. File and variable times can be up to ten minutes old. A direct mount such as `-v ~/.npmrc:…` leaves no record here. A blank field does not mean the file has never been used.

GitHub logins requested through VS Code by installed extensions belong to the current editor window and disappear on reload. Checking them would activate the extension, so Cauldron leaves them out of the list.

The [editor test](../editor/tests/secrets.test.mjs) (`npm run test:secrets` in `editor/`) exercises this page with the actual machine and test logins.

## Local credential protection

Cauldron stores credentials locally. No server holds a recovery key. Choose **Protect…** or **Change…** in **Logins and Secrets**, or run **Protect Logins…** from the Command Palette. Under **Opens with**, select a protection method and click **Choose**. For a password, enter at least ten characters twice and choose **Protect**.

| Method | Unlock prompt | Copy of the browser profile on another computer | Program running as you on this computer |
|---|---|---|---|
| **Browser profile** (default) | None | The copy includes everything needed to read the data. | Can read the data. |
| **Browser profile and this Mac** or **Browser profile and this PC** | None | Requires the original computer's cookie key. On Linux without a keyring, a copy can be enough. | Can read the data if it obtains the browser's key from the system. macOS asks for approval. Chrome on Windows also checks the calling program. |
| **Passkey**, such as Touch ID | Once per browser session | Requires the passkey. | The files alone are insufficient. A program that controls the browser or reads its memory can gain access while it runs. |
| **Password** | Once per browser session | Allows offline guesses at two million rounds of SHA-256 per attempt. Choose a long, uncommon password. | Same limits as for a passkey, plus the possibility of guessing the password. |

The option tied to a computer relies on a cookie. Chromium encrypts cookies on disk using the macOS Keychain, Windows DPAPI or a Linux keyring. Other page storage can remain readable on disk. In a check with Chromium 149, all 32 bytes of a page's IndexedDB key were present on disk even though script could not export the key.

These choices protect stored data. They leave [environment permissions](#environment-access-boundaries) unchanged. Anyone using an unlocked browser, a program controlling it or a browser extension with access to all pages can act with your permissions.

### Encryption coverage

- The browser's key always protects the list of logins and variables. With any option beyond **Browser profile**, Cauldron first encrypts that list with the additional key.
- With **Browser profile**, personal files such as `~/.aws` remain unencrypted on disk. Each other option encrypts these files with a separate key kept in the list.
- This protection excludes container and volume data, including credentials saved by programs, values copied into logs and saved machine memory.
- Enabling additional protection replaces older unencrypted copies in browser storage. Old disk blocks can remain readable until overwritten.

### Unlock prompts and browser sessions

Cauldron asks on first use, such as when an environment starts or `git push` needs a login. One answer covers all waiting requests, including containers starting automatically. **Not Now** returns an error to the waiting requests. The next request asks again. Containers that need none of these items can start without a prompt.

An encrypted session cookie holds the key across reloads and windows. If your browser restores the session after a restart, it can restore this cookie too. In that case Cauldron can reopen the list without prompting again.

### Lost passwords, passkeys and cookies

A forgotten password or deleted passkey cannot be recovered. If a cookie is missing, Cauldron leaves the data in place. Try returning to the original browser profile and computer with the original cookie before resetting anything.

**Resetting permanently deletes all logins, variables and files in Cauldron Home. Environments stay.** To start over, choose **Forgot Password…**, **Lost Passkey…** or **Start Again…** at the prompt, then confirm with **Delete**. You can sign in to the external services again. Keep separate copies of files you cannot replace, such as the contents of `~/.aws`.

A cookie can be lost if you copy the profile to another computer, leave Cauldron unopened for 400 days, or delete or change the cookie while Cauldron is closed. Another server on the same host can also change it. While open, Cauldron restores the cookie if it changes or disappears. Chrome's **Delete browsing data** can remove both cookies and site storage, losing the stored data with every protection method.

### Key generation and storage

When you enable protection, the editor creates a key, the engine protects the list of saved items and the disk worker encrypts the covered files.

1. The page makes a 32-byte key. Passwords use PBKDF2 with SHA-256 and 2,000,000 rounds. Passkeys use WebAuthn's `prf` extension and HKDF. The browser option uses a random key. Only the page can send the key to the engine. Containers and editor extensions cannot.
2. The engine uses AES-GCM to encrypt both copies of the list, replacing the previous versions.
3. The disk worker uses AES-XTS for files. The kernel and containers with open files can continue using them. The measured cost was 0.1 ms per 4 KB, suitable for settings and credentials but expensive for a database. XTS provides confidentiality without detecting changes made on disk.
4. When switching to protection tied to this computer, Cauldron puts the key in a cookie and waits a minute before locking the list. This allows for Chromium's cookie write delay of up to half a minute. A power loss before the cookie reached disk could otherwise make the list unreadable.

The cookie name starts with `__Host-` to prevent a Preview app from setting it. Other servers on the same host can receive it even on different ports. They would still need the list and the browser's key, which remain in the page's storage, isolated by port.

The documented minimums for passkeys are Chrome 132 with Apple's Passwords and Chrome 147 with Windows Hello. Passkeys stored in Chrome's own profile on a Mac lack the required feature. Testing used Chrome's simulated passkeys on macOS only. It did not cover a physical sensor or Windows Hello.

The browser extension has no cookies for this feature. It asks for a password again after each reload if you chose password protection. In Node, a user-only file beside the logins holds the browser key. Its name is `key`.

See the [editor login integration](../extension/logins/README.md) and [engine login implementation](../core/crates/wci-core/src/logins/).

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
