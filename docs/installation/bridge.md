# Installing and starting cauldron-bridge

[Documentation](../README.md) / [Installation](README.md)

Run [cauldron-bridge](../how-it-works/network.md#cauldron-bridge) on the computer running Chrome for SSH, direct internet connections or access from desktop apps. The [Chrome extension](extension.md) and static site also need a bridge for [Preview](../using/networking.md#open-preview). Services in one Compose network can reach each other without it.

## Check for an existing connection

Open the gear menu at the lower left of the editor and select **Cauldron Settings** > **Bridge**.

- **Connected** — Skip installation. [Check the outside port](../using/networking.md#check-the-outside-port) you want to use.
- **Use page server** — Select it to reconnect to the bridge that the [full local server](../../server/README.md#cauldron-bridge-connection) normally starts.
- **Off** without a page server — Install a separate bridge or [start your existing copy](#start-and-verify-the-connection). A static Pages archive needs a separate bridge even when served locally.

## Download and install

Choose the platform of the computer running the browser and select **Install Bridge…**. The browser downloads a file. Complete the installation on that computer.

<img src="../screenshots/install-bridge.png" width="351" alt="The Bridge pane shows Connection Off, macOS (.pkg) beside Install Bridge… and a prompt to open cauldron-bridge-macos.pkg." />

The macOS and Windows installers are unsigned. The macOS package also lacks notarization. If your system blocks the installer, leave its protections in place.

| Platform | Download | Installation |
| --- | --- | --- |
| macOS, Apple silicon or Intel | `cauldron-bridge-macos.pkg` | Open the package in Installer and install for the current user. |
| Windows x64 | `cauldron-bridge-windows-x64.exe` | Stop any copy you're replacing. Run the installer, check the destination and select **OK**. When **Installed** appears, select **Close**. |
| Linux x64 or ARM64 | `cauldron-bridge-linux-x64.tar.gz` or `cauldron-bridge-linux-arm64.tar.gz` | Extract the archive and run `./install.sh` in the extracted folder. Enter `y` to install or replace the bridge. |

Linux requires `sh`, `sha256sum` and support for `mv -T`.

Each installer puts the program in `$HOME/.local/bin/cauldron-bridge` on macOS and Linux, or `$env:LOCALAPPDATA\Cauldron\bin\cauldron-bridge.exe` on Windows. It leaves `PATH` and startup settings unchanged.

If Cauldron reports **Installers unavailable**, select **Retry list**. For **Download failed**, select **Retry download**.

Some builds omit the installers. To build the bridge from source, use Node.js 25 or later and run the command for your platform from the repository root.

- **macOS or Linux** — The [full build](../development/README.md) includes the bridge. To build just the bridge, run `node bridge/build.mjs native`. This requires Rust and Cargo, a system linker and the Unix tools `sh`, `mkdir` and `install` on `PATH`.
- **Windows x64** — With Docker running Linux containers, run `node bridge/build.mjs windows` in PowerShell. Docker builds the Windows executable using Rust and MinGW inside the container.

| Platform | Program path from the repository root |
| --- | --- |
| macOS | `bridge/dist/macos/cauldron-bridge` |
| Linux | `bridge/dist/linux/cauldron-bridge` |
| Windows PowerShell | `.\bridge\dist\windows\cauldron-bridge.exe` |

## Start and verify the connection

Connecting the bridge automatically opens available published and forwarded ports on `localhost` for all containers in this engine. Other programs on this computer can reach those ports. Outbound connections to private addresses remain blocked by default.

If the browser asks for local network access, grant it only to a Cauldron site you trust. This permission lets the site reach programs on your computer.

1. In **Bridge**, select **Set up bridge…**. In the **cauldron-bridge** tab, select **Turn On**. If Cauldron is already waiting, **Command and token…** opens the same tab.
2. For an installed copy, make sure **Use installed path** is selected. Clear it for a copy on `PATH` or a source build. Verify that `--origin` names this page or extension and select **Copy**. Keep the command private because it contains an access token in `CAULDRON_BRIDGE_TOKEN`.
3. Open a terminal outside Cauldron on the computer running the browser. Use Terminal on macOS, PowerShell on Windows or a shell such as Bash on Linux. For a source build, start in the repository root and replace only the program name `cauldron-bridge` in the copied command with the path above. Keep the token and all options unchanged. Run the entire command and leave the terminal open.
4. Return to Cauldron. **Connection** in settings shows **Connected** when setup succeeds. The **cauldron-bridge** tab shows **On**.

To check a published port as well, open `http://localhost:8080/` in a browser tab if the [nginx example](../using/networking.md#publish-a-port) is already running on that port. The welcome page confirms the port works. Skip this optional check if your site cannot pull the image.

For a missing automatic forward, [check the outside port](../using/networking.md#check-the-outside-port). If the port is **Inactive** or **Port in use**, [check the port and server](../using/networking.md#check-a-failed-connection).

## Stop or reconnect

**Connect automatically** remembers the connection across restarts. You still need to run the native program. If the tab shows **Waiting** and you used the installer, select **Use installed path**. After the previous process has stopped, [run the current command](#start-and-verify-the-connection) with the path for your installation.

If you started the bridge separately and it printed a token, enter it in **Token** and select **Connect**. Under **Wrong token**, the field is already visible. Otherwise, expand **Already running** to show it. The bridge must allow this page or extension. See [bridge options and connection rules](../../bridge/README.md#run-cauldron-bridge).

Disconnecting closes active connections and releases the ports opened for this engine. Finish transfers first. Select **Turn Off** in the **cauldron-bridge** tab and confirm. To stop a bridge you started yourself, press Ctrl+C in its terminal.

---

[Installation](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
