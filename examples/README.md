# Examples

[Documentation](../docs/README.md) / [Using Cauldron](../docs/using/README.md)

## Gitea with PostgreSQL

The [sample Compose file](gitea-postgres/compose.yaml) runs Gitea, a Git server, alongside PostgreSQL. In the [Compose walkthrough](../docs/using/compose.md#run-gitea-with-postgresql), you'll create a repository in Gitea, restart both services and check the database for the repository name.

The walkthrough uses Preview to open Gitea in the editor. On the hosted site or in the browser extension, connect the [bridge](../docs/installation/bridge.md) first. A full local build can reach Gitea directly.

If you'd also like a shell with access to the Compose file, open the [`gitea-postgres` folder](../docs/using/environments.md#opening-existing-code) in the editor. Cauldron starts a development container alongside the two services. In an environment named `gitea-postgres`, the shell runs in `gitea-postgres-dev` and opens in `/workspaces/gitea-postgres`. You can run `docker compose logs --tail 4 db` there to check PostgreSQL startup.

### Where the example comes from

The file is an unchanged copy from
[Docker Awesome Compose at `2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959`](https://github.com/docker/awesome-compose/blob/2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959/gitea-postgres/compose.yaml)
([CC0-1.0](https://github.com/docker/awesome-compose/blob/2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959/LICENSE)).

To update the example, copy the file from a newer upstream commit.
Check the copy byte for byte with `cmp`, then update the commit ID and the source and license links.

## Community examples

The Examples gallery lets you review a Compose file from GitHub before you start its services. Use the [extension's editor](../docs/installation/extension.md#open-the-editor) or a [full local build](../docs/installation/README.md#from-a-source-checkout) to fetch the file. On the hosted site, paste a [Compose file](../docs/using/compose.md#run-your-own-file) instead.

On **Get started**, select **Examples** under **Containers**. Above an existing container list, choose **More** > **Examples**. Select **Review** to fetch the current project from the upstream `master` branch. Its configuration can differ from the pinned copy above. Check the images, ports and requested access before running it.

- [Gitea with PostgreSQL](https://github.com/docker/awesome-compose/blob/master/gitea-postgres/compose.yaml)
- [WordPress with MariaDB](https://github.com/docker/awesome-compose/blob/master/wordpress-mysql/compose.yaml)
- [pgAdmin with PostgreSQL](https://github.com/docker/awesome-compose/blob/master/postgresql-pgadmin/compose.yaml)

---

[Using Cauldron](../docs/using/README.md) | [Documentation](../docs/README.md) | [Cauldron overview](../README.md)
