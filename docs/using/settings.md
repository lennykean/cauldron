# Cauldron Settings

[Documentation](../README.md) / [Using Cauldron](README.md)

Open the gear menu at the bottom left of the editor and choose **Cauldron Settings**. The tab opens beside your files. Use **Search settings** to find a section or an agent. Press `Esc` in the search field to clear it.

**Variables** and **Bind mounts** let you choose defaults for new development environments and the [Run form](containers.md). **Resources** sets limits for all containers together. The **Environment** section controls checkpoints and backups for the whole installation.

For Git, registry or SSH credentials, use the separate **Logins and Secrets** entry in the gear menu. You can also review who can use a saved variable or file there. See [credential storage and access](../logins.md#credential-storage-and-access-rules).

## Adding a variable

1. Open **Variables**. If the list is locked, select **Unlock…**. Check that the name you plan to use is free, then select **Add variable…**.
2. Enter a **Name** and **Value**, for example `APP_MODE` and `development`.
3. Under **Access**, choose **Approval required** for private values. Choose **All projects** for a value any project can read, such as the example above.
4. Select **Add**. Check **Default** to preselect the name for new environments that can use it.

To try the example, choose **Customize…** beside a [new environment](environments.md) suggestion and check that `APP_MODE` is selected. In the new environment's terminal, `echo "$APP_MODE"` prints `development` unless the image or project sets its own value.

**Check for duplicate names before updating variables.** Two projects can have different values under the same name. Settings offers **Edit…** on the first match and marks the others **Duplicate name**. Compare the project approvals on each row. Replacement works by name and can change the first value even if you select another row in **Logins and Secrets**. Avoid replacing or importing that name. Use distinct names where possible.

For a unique name, **Edit…** replaces the value and keeps existing approvals. **Remove…** deletes the saved variable. Running programs keep the value they already received. Open a new terminal in an environment that uses the saved variable to pick up a change.

To add several variables, paste lines from a `.env` file in **Add variable…**. Use names that appear only once in the file and at most once in Settings. Check names and approvals before confirming. Matching names replace existing values and retain their project approvals.

## Binding a file or folder

A bind mount makes a file or folder in **Cauldron Home** available inside a container. Cauldron Home is `/root` in the bundled terminal. To copy a file from your computer first, open the gear menu and choose **Logins and Secrets** > **Add** > **File or Folder…**.

1. In **Cauldron Settings**, open **Bind mounts**. Check the list for the path you want.
2. If the path is absent, choose **Add bind mount…**. Enter a **Home path** such as `~/.config/gh` and select **Save**. The first name after `~/` must begin with a dot.
3. For a missing path, choose **Create file** or **Create folder** as appropriate. Open **Cauldron Home** to edit the contents.

An approved mount of `~/.config/gh` appears in the container user's home folder. For a user whose home is `/home/node`, the destination is `/home/node/.config/gh`. The source stays at `/root/.config/gh` in Cauldron Home. In **Customize…**, you can change the destination of an available mount for that environment. An explicit project mount takes precedence at the same destination.

**Remove** takes a path off the defaults list and keeps the source file or folder. **Clear defaults** clears the selection for the current section.

## Checking project access

Changing a default leaves existing containers and project approvals alone. **Customize…** for a new environment only lists items available to all projects. A path marked **Ask first** still needs approval even if it appears under **Default bind mounts**.

When a project [requests a file or variable](../cauldron-file.md#needs-for-variables-and-files), look under **Project requests** in **Bind mounts** or **Variables**. Check the project name and whether it needs **Read** or **Read and write**. Select **Give…** to review the request. Programs can copy anything they can read. Write access also lets them change the original in Cauldron Home.

Use **Revoke** beside a project to withdraw its approval. If access comes through a parent folder, revoke it on that folder. Programs may have kept copies. If a project should lose the use of a copied token, replace it at the service that issued it.

## Limiting resources

Open **Resources** to see current use. **Global limits** apply to all containers together. Each group has its own **Apply** button.

- Check **CPU and memory**, choose 1 to 4 CPUs and enter a whole number from 1024 to 4096 MiB for **Memory**. Select **Apply**. If the current workload needs more memory, stop unused containers or choose a higher limit.
- Check **Disk** and enter **Size** in GB, for example `5.25`. The minimum is 1 GB or the amount already in use, whichever is larger. Select **Apply**. The browser quota and available space on your computer still limit writes.

To clear either limit, uncheck the group and select **Apply** again. With **Disk** unchecked, Cauldron uses the space the browser makes available. Open **Environment** > **Manage storage** to see [what uses that space](saving.md#recovering-files).

## Other settings

- **Environment** has [checkpoints and backups](saving.md) and the [browser extension download](../installation/extension.md).
- **Bridge** has [installation and connection settings](../installation/bridge.md).
- **Agents** lists the [commands for opening agents](../automation/agents.md).

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
