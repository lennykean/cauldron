/** A real registry in the project's virtual machine, for one test. */

import { docker } from "./docker.ts";
import { inMirror } from "./images.ts";

/** In seconds. A test that is stopped cannot remove its container, so the container ends by itself. */
const LIFETIME = 3600;

/** Starts it, and returns its name for images. Everything that it gets stays in the container. */
export async function startRegistry(container: string, user?: { username: string; password: string }): Promise<string> {
  const settings = ["--entrypoint", "sh"];
  let command = `exec timeout ${LIFETIME} registry serve /etc/distribution/config.yml`;
  if (user) {
    const line = docker("run", "--rm", "--entrypoint", "htpasswd", inMirror("httpd:alpine"), "-Bbn", user.username, user.password);
    settings.push("--env", `USERS=${line}`, "--env", "REGISTRY_AUTH=htpasswd", "--env", "REGISTRY_AUTH_HTPASSWD_REALM=test");
    settings.push("--env", "REGISTRY_AUTH_HTPASSWD_PATH=/users");
    command = `echo "$USERS" > /users && ${command}`;
  }
  docker("run", "--detach", "--rm", "--name", container, "--publish", "127.0.0.1::5000", ...settings, "registry:3", "-c", command);
  const host = docker("port", container, "5000").split("\n")[0];
  // The way from the Mac into the virtual machine takes a moment to open.
  for (let tries = 0; ; tries++) {
    const status = await fetch(`http://${host}/v2/`).then(({ status }) => status, () => 0);
    if (status === (user ? 401 : 200)) return host;
    if (tries > 200) throw new Error(`${container} does not answer`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
