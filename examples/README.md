# Examples

[Documentation](../docs/README.md) / [Using Cauldron](../docs/using/README.md)

## Gitea with PostgreSQL

To run the [Compose walkthrough](../docs/using/compose.md#run-gitea-with-postgresql) with a fixed file, drop [`gitea-postgres/compose.yaml`](gitea-postgres/compose.yaml) on **Containers**. Review the `gitea` and `db` services and select **Run**. The linked port on `gitea` opens the setup form.

To work in the same project, [open the `gitea-postgres` folder](../docs/using/environments.md#opening-existing-code) instead. This adds `gitea-postgres-dev` alongside both services. The shell opens in `/workspaces/gitea-postgres`. You can run `docker compose logs --tail 4 db` there to check PostgreSQL startup.

The file is an unchanged copy from
[Docker Awesome Compose at `2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959`](https://github.com/docker/awesome-compose/blob/2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959/gitea-postgres/compose.yaml)
([CC0-1.0](https://github.com/docker/awesome-compose/blob/2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959/LICENSE)).

To update the example, copy the file from a newer upstream commit.
Check the copy byte for byte with `cmp`, then update the commit ID and the source and license links.

## Community examples

On **Get started**, select **Examples** under **Containers**. Above an existing container list, choose **More** > **Examples**. Select **Review** to fetch the current project from the upstream `master` branch. Its configuration can differ from the pinned copy above. Check the images, ports and requested access before running it.

- [Gitea with PostgreSQL](https://github.com/docker/awesome-compose/blob/master/gitea-postgres/compose.yaml)
- [WordPress with MariaDB](https://github.com/docker/awesome-compose/blob/master/wordpress-mysql/compose.yaml)
- [pgAdmin with PostgreSQL](https://github.com/docker/awesome-compose/blob/master/postgresql-pgadmin/compose.yaml)

---

[Using Cauldron](../docs/using/README.md) | [Documentation](../docs/README.md) | [Cauldron overview](../README.md)
