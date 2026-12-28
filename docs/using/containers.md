# Containers, images, volumes and networks

[Documentation](../README.md) / [Using Cauldron](README.md)

Run a single program from an image to try it on its own. The [container engine](../how-it-works/engine.md) gives each container its own files. Mount a volume to keep a file when you remove the container, or to share it with another one. For several services that start together, use [Compose](compose.md).

Open **Containers** in the Activity Bar. The sidebar lists containers, images, volumes and networks. **Show All Containers** opens the full list, with a field for an image name or a `docker run` command.

On a project tab, the `</>` icon marks the dev environment. Select a linked port number to open [Preview](networking.md#open-preview). When the tab is narrow, open **More** (…) on the row for **Terminal**, **Logs** and **Restart**.

## Run a container and keep a file

This example uses the bundled terminal image, so it also works on the static site. It creates a container named `paper` and mounts the `paper-data` volume at `/data`. Choose unused names to avoid writing to an existing volume.

1. On **Get started**, choose **Run Container from Image** under **Containers**. From a project, choose **Show All Containers** in the **Containers** sidebar. Above an existing list, choose **Run…**. Paste this command into **Image or docker run command** and press `Enter`.

   ```sh
   docker run -d --name paper -v paper-data:/data cauldron/terminal:latest sleep 3600
   ```

2. In **Containers**, select **Terminal** on the `paper` row. Run `echo 'First draft' > /data/note.txt`.
3. In the sidebar, expand **Volumes** and select `paper-data`. The volume lists `note.txt` and shows that `paper` mounts it at `/data`. Select **Open Files** to browse the volume in Explorer.

`sleep 3600` keeps the container running in the background for an hour. **Stop** ends the process and closes the shell. **Start** runs the command again in the same container. Open **Terminal** again and run `cat /data/note.txt`. It should print `First draft`.

## Pull and run an image

To download images from Docker Hub, [open the editor from the Chrome extension](../installation/extension.md#open-the-editor) or use a [local build from source](../installation/README.md#from-a-source-checkout). The static site has no registry proxy. Cauldron looks for `linux/arm64` first, then `linux/amd64`.

1. On **Get started**, choose **Browse Images** under **Containers**. Above an existing list, choose **More** > **Pull Image…**. You can also select **Pull Image…** next to **Images** in the sidebar. Enter `nginx:alpine` and select **Pull**.
2. Select **Show Image** to see the layers, default command and exposed ports. Select **Options…** to review the container name, ports, mounts and variables.
3. Select **Run**. Once nginx is listening, select the published port in **Containers** to open [Preview](networking.md#open-preview). Cauldron maps port `80` to `8080` if available. Preview in the extension needs [cauldron-bridge](../installation/bridge.md).

Look for the nginx welcome page. If the image fails to download, [check the registry connection](../troubleshooting.md#image-search-or-a-pull-fails). If nginx is running but the page does not appear, [check the port](../troubleshooting.md#preview-does-not-open-the-app).

For a quicker start, choose **Run Container from Image** on **Get started** or **Run…** above the list. Enter `nginx:alpine` and select **Run**. You can also enter `nginx:alpine` directly in **Containers** and select **Run nginx:alpine**. Cauldron pulls the image if needed. With an image that exposes no ports, such as `alpine`, this starts a temporary container in a terminal. Exiting the shell removes that container.

Select a tag under **Images** to see which containers use the image. In **More**, choose **Pull Again** to update the tag or **Remove…** to remove it.

## Inspect or change a container

Select a container in the sidebar. **Logs** shows its output. **Processes** lists running programs and **Statistics** shows resource use. **Configuration** includes the command, environment, ports, volumes and networks.

If a standalone container exits and its row asks for a missing variable, enter the value and select **Run**. Cauldron retries the same container. Its files and volumes stay in place even if the retry fails.

For a standalone container, select **More** > **Variables and Ports…**. Finish running jobs before choosing **Apply and Restart**, which restarts the container with the new values. For a [Compose project](compose.md#change-a-running-project), edit the Compose file.

To mount a named volume when starting another container, select **Options…** on the image, then **Add Volume**. Enter the volume name and the path inside the container. See [Settings](settings.md) for bind mounts and default variables.

## Duplicate or replace a container

Open `paper` and select **More** > **Duplicate…**. The new container starts from the image and the settings in the form. Changes stored only in the original container stay there. Review the ports and mounts. Both containers share `paper-data` unless you change the volume name. [Back up shared data](saving.md#downloading-a-backup) before making changes.

- To run a second container, keep the suggested name, such as `paper-2`, and select **Run**.
- To reuse the name `paper`, first check that automatic restarts and **Remove on exit** are disabled on the original. Stopping a container with `--rm` deletes it. Stop the original, select **Replace paper** and then **Run**. Cauldron keeps the original and its files under `paper-old-<id>`, using the first 12 characters of its ID.

If **Configuration** lists `--attach` or `StdinOnce` as unsupported, **Copy Command** is unavailable. Use the fields in **Duplicate…** and leave **Terminal** unchanged. Toggling it resets the input and output settings.

## Connect two containers

With two standalone containers running, expand one in the full list. Select **Connect to…** and choose the other container. Cauldron creates or reuses a network where the containers can reach each other by name. Use the port inside the container, such as `nginx:80` for a container named `nginx`.

Expand **Networks** in the sidebar and select the network to see host names and addresses. **Connect…** adds another container. **Disconnect** removes a container from that network.

## Remove a container

Removing a container deletes files stored only inside it. Copy files you need to a volume or [download a backup](saving.md#downloading-a-backup) first.

On the `paper` row, select **More** > **Remove…**. Leave the option to permanently delete `paper-data` unchecked. Under **Volumes**, open `paper-data` and check that `note.txt` is still there.

Deleting the volume also deletes `note.txt`. Check the list of containers on the volume page first. Even a stopped container can still be using the volume. To delete an unused volume, select it under **Volumes** and choose **More** > **Remove…**.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
