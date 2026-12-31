# Containers, images, volumes and networks

[Documentation](../README.md) / [Using Cauldron](README.md)

Cauldron has two views of your containers. The **Containers** sidebar in the editor gives you quick access to containers, images, volumes and networks. **Show All Containers** opens the full list, where you can start a container by entering an image name or pasting a `docker run` command.

The [volume example](#run-a-container-and-keep-a-file) shows how to keep a file after removing its container. To try a web app in the editor, run [nginx](#pull-and-run-an-image).

## Run a container and keep a file

Cauldron lets you browse a volume even after you've removed the last container that used it. To try this, you'll save a note in a container called `paper`, remove the container and open the note again from the **Volumes** section of the sidebar.

To open the Run form, choose **Run Container from Image** on **Get started** or **Run…** above the full container list. If you're in an environment, select **Show All Containers** in the **Containers** sidebar to get to that list.

The command below mounts a volume named `paper-data` at `/data`. It runs `sleep 3600` to keep the container available for an hour. Use fresh names for the container and volume so you don't overwrite an existing file.

1. Paste this command into **Image or docker run command** and press `Enter`.

   ```sh
   docker run -d --name paper -v paper-data:/data cauldron/terminal:latest sleep 3600
   ```

2. In **Containers**, select **Terminal** on the `paper` row. Run `echo 'First draft' > /data/note.txt`.
3. In the sidebar, expand **Volumes** and select `paper-data`. You'll see `note.txt` at the top level of the volume because `/data` is where the container mounts it. Select **Open Files** to browse the volume in Explorer.
4. On the `paper` row, select **More** > **Remove…**. Leave the option to permanently delete `paper-data` unchecked. Confirm removal.
5. Return to **Volumes** > `paper-data` and select **Open Files**. Open `note.txt`. It should still say `First draft`.

You can mount the [same volume](#inspect-or-change-a-container) in another container. If you're done with the note, you can delete the [unused volume](#remove-a-container).

## Pull and run an image

When you run a web server, Cauldron uses the ports listed in the image to suggest a port you can open in the editor. Try it with `nginx:alpine`. You'll pull the image from Docker Hub, check the port mapping and open the nginx welcome page in Preview, the editor's web view.

This walkthrough pulls from Docker Hub and opens Preview; see [installation requirements](../installation/README.md#choose-an-installation).

1. On **Get started**, choose **Browse Images** under **Containers**. Above an existing list, choose **More** > **Pull Image…**. You can also select **Pull Image…** next to **Images** in the sidebar. Enter `nginx:alpine` and select **Pull**.
2. Select **Show Image**. Look for port `80` among the exposed ports. That's where nginx listens inside the container.
3. Select **Options…** to review the port mapping. Cauldron suggests `8080` for the outside port if it's available. Note the number you see.
4. Select **Run**. Once nginx is listening, find its row in **Containers** and select the outside port number to open [Preview](networking.md#open-preview).

Look for the nginx welcome page. If the image fails to download, check the [registry connection](../troubleshooting.md#image-search-or-a-pull-fails). If nginx is running but the page does not appear, check the [port mapping](../troubleshooting.md#preview-does-not-open-the-app).

### Run an image by name

If you already know which image you want, choose **Run Container from Image** on **Get started** or **Run…** above the list. Enter `nginx:alpine` and select **Run**. You can also enter `nginx:alpine` directly in **Containers** and select **Run nginx:alpine**. Cauldron pulls the image if needed, looking for `linux/arm64` first, then `linux/amd64`.

With an image that exposes no ports, such as `alpine`, this starts a temporary container in a terminal. Exiting the shell removes that container.

Select a downloaded tag under **Images** to see which containers use it. In **More**, choose **Pull Again** to update the tag or **Remove…** to remove it. The built-in `cauldron/terminal` image stays available even when you remove downloaded images.

## Inspect or change a container

On an environment tab, the `</>` icon marks the development container. When the tab is narrow, open **More** (…) on the row for **Terminal**, **Logs** and **Restart**.

Select a container in the sidebar. **Logs** shows its output. **Processes** lists running programs and **Statistics** shows resource use. **Configuration** includes the command, environment, ports, volumes and networks.

If a standalone container exits and its row asks for a missing variable, enter the value and select **Run**. Cauldron retries the same container. Its files and volumes stay in place even if the retry fails.

For a standalone container, select **More** > **Variables and Ports…**. Finish running jobs before choosing **Apply and Restart**, which restarts the container with the new values. For a [Compose stack](compose.md#change-a-running-compose-stack), edit the Compose file.

To mount a named volume when starting another container, select **Options…** on the image, then **Add Volume**. Enter the volume name and the path inside the container. See [Settings](settings.md) for bind mounts and default variables.

## Duplicate or replace a container

Use **Duplicate…** to start a second container with the same settings or to replace the original while keeping its files for later. The example below uses a standalone container named `demo`.

Open the container and select **More** > **Duplicate…**. Cauldron copies the image and settings into the form. Changes stored only in the original container stay there. Review the ports and mounts. Both containers will share any named volumes unless you change the volume names. Make a [backup](saving.md#downloading-a-backup) of shared data before making changes.

- To run a second container, keep the suggested name, such as `demo-2`, and select **Run**.
- To reuse the name `demo`, first check that automatic restarts and **Remove on exit** are disabled on the original. Stopping a container with `--rm` deletes it. Stop the original, select **Replace demo** and then **Run**. Cauldron keeps the original and its files under `demo-old-<id>`, using the first 12 characters of its ID.

If **Configuration** lists `--attach` or `StdinOnce` as unsupported, **Copy Command** is unavailable. Use the fields in **Duplicate…** and leave **Terminal** unchanged. Toggling it resets the input and output settings.

## Connect two containers

In the [networking example](networking.md#send-a-request-between-two-containers), two containers use the bundled image to exchange an HTTP request and response.

With two standalone containers running, expand one in the full list. Select **Connect to…** and choose the other container. Cauldron creates or reuses a network where the containers can reach each other by name. Use the port inside the container, such as `nginx:80` for a container named `nginx`.

Expand **Networks** in the sidebar and select the network to see host names and addresses. **Connect…** adds another container. **Disconnect** removes a container from that network.

## Remove a container

Removing a container deletes files stored only inside it. Copy files you need to a volume or download a [backup](saving.md#downloading-a-backup) first.

On the container row, select **More** > **Remove…**. To keep a named volume such as `paper-data` from the [note example](#run-a-container-and-keep-a-file), leave the option to permanently delete it unchecked.

Deleting the volume also deletes `note.txt`. Check the list of containers on the volume page first. Even a stopped container can still be using the volume. To delete an unused volume, select it under **Volumes** and choose **More** > **Remove…**.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
