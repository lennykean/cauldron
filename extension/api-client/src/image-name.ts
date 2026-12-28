/**
 * Splits an image name into what Docker's API wants as `fromImage` and `tag`.
 * Without a tag, Docker's API would pull every tag there is, so this adds `latest`
 * as the `docker` command does.
 */
export function splitImageName(image: string): { name: string; tag: string } {
  const [named, digest] = split(image, image.indexOf('@'));
  // A colon before the last slash belongs to a port, as in `localhost:5000/app`.
  const colon = named.lastIndexOf(':');
  const [name, tag] = split(named, colon > named.lastIndexOf('/') ? colon : -1);
  return { name, tag: digest || tag || 'latest' };
}

function split(text: string, at: number): [string, string] {
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
}
