# Cauldron Settings

[Documentation](../README.md) / [Using Cauldron](README.md)

Open the gear menu at the bottom left of the editor and choose **Cauldron Settings**. Here you can limit CPU, memory and disk use and choose which variables and files to offer new environments.

A default controls what Cauldron offers. An [approval](#checking-environment-access) controls which environments can actually use it. For example, you can save a private variable once and approve it for a single environment.

- **Variables** and **Bind mounts** supply defaults for new development environments and the [Run form](containers.md). Adding a default leaves existing containers unchanged.
- **Resources** limits CPU, memory and disk use across all containers together.
- **Storage and startup** controls checkpoints and backups for this installation.

Use **Search settings** to find a section or an agent. Press `Esc` in the search field to clear it.

For Git, registry or SSH credentials, use the separate **Logins and Secrets** entry in the gear menu. You can also review who can use a saved variable or file there. See [credential storage and access](../logins.md#credential-storage-and-access-rules).

## Adding a variable

To give new environments a common setting, try saving `APP_MODE` with the value `development`. You'll make it a default and check that a new shell receives it. For a private value, choose **Approval required** and review [environment access](#checking-environment-access) before sharing it.

1. Open **Variables**. If the list is locked, select **Unlock…**. Check that the name you plan to use is free, then select **Add variable…**.
2. Enter `APP_MODE` as the **Name** and `development` as the **Value**.
3. Under **Access**, choose **All environments** for this example. Any environment can read the value.
4. Select **Add**. Check **Default** to preselect the name for new environments that can use it.

Choose **Customize…** beside a [new environment](environments.md#start-with-built-in-linux) suggestion and check that `APP_MODE` is selected. Create the environment. In its terminal, `echo "$APP_MODE"` should print `development` unless the image or environment sets its own value.

### Change a saved variable

Check for duplicate names before updating variables. Two environments can have different values under the same name. Settings offers **Edit…** on the first match and marks the others **Duplicate name**. Compare the environment approvals on each row. Replacement works by name and can change the first value even if you select another row in **Logins and Secrets**. Avoid replacing or importing that name. Use distinct names where possible.

For a unique name, **Edit…** replaces the value and keeps existing approvals. **Remove…** deletes the saved variable. Running programs keep the value they already received. Open a new terminal in an environment that uses the saved variable to pick up a change.

To add several variables, paste lines from a `.env` file in **Add variable…**. Use names that appear only once in the file and at most once in Settings. Check names and approvals before confirming. Matching names replace existing values and retain their environment approvals.

## Binding a file or folder

A bind mount lets a container use a file or folder from Cauldron Home, the `/root` directory in the bundled terminal. For example, you can keep configuration files in `~/.config/gh` and make that folder available to a development container.

If your files are on your computer, copy them into Home first using the gear menu under **Logins and Secrets** > **Add** > **File or Folder…**. To add a path from Home to the list of available mounts, follow these steps.

1. In **Cauldron Settings**, open **Bind mounts**. Check the list for the path you want.
2. If the path is absent, choose **Add bind mount…**. Enter a **Home path** such as `~/.config/gh` and select **Save**. The first name after `~/` must begin with a dot.
3. For a missing path, choose **Create file** or **Create folder** as appropriate. Open **Cauldron Home** to edit the contents.

An approved mount of `~/.config/gh` appears in the container user's home folder. For a user whose home is `/home/node`, the destination is `/home/node/.config/gh`. The source stays at `/root/.config/gh` in Cauldron Home. In **Customize…**, you can change the destination of an available mount for that environment. An explicit environment mount takes precedence at the same destination.

**Remove** takes a path off the defaults list and keeps the source file or folder. **Clear defaults** clears the selection for the current section.

## Checking environment access

Changing a default leaves existing approvals in place. **Customize…** for a new environment only lists items available to all environments. A path marked **Ask first** still needs approval even if it appears under **Default bind mounts**.

When an environment requests a [file or variable](../cauldron-file.md#needs-for-variables-and-files), look under **Environment requests** in **Bind mounts** or **Variables**. Check the environment name and whether it needs **Read** or **Read and write**. Select **Give…** to review the request. Programs can copy anything they can read. Write access also lets them change the original in Cauldron Home.

Use **Revoke** beside an environment to withdraw its approval. If access comes through a parent folder, revoke it on that folder. Programs may have kept copies. If an environment should lose the use of a copied token, replace it at the service that issued it.

## Limiting resources

Open **Resources** to see current use. **Global limits** apply to all containers together. Each group has its own **Apply** button.

- Check **CPU and memory**, choose 1 to 4 CPUs and enter a whole number from 1024 to 4096 MiB for **Memory**. Select **Apply**. If the current workload needs more memory, stop unused containers or choose a higher limit.
- Check **Disk** and enter **Size** in GB, for example `5.25`. The minimum is 1 GB or the amount already in use, whichever is larger. Select **Apply**. The browser quota and available space on your computer still limit writes.

To clear either limit, uncheck the group and select **Apply** again. With **Disk** unchecked, Cauldron uses the space the browser makes available. Open **Storage and startup** > [Manage storage](saving.md#checking-free-space) to see what uses that space.

## Other settings

- **Storage and startup** has [checkpoints and backups](saving.md) and the [browser extension download](../installation/extension.md).
- **Bridge** has [installation and connection settings](../installation/bridge.md).
- **Agents** lists the [commands for opening agents](../automation/agents.md).

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
