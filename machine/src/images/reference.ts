// Names of images, with Docker's rules for the parts that are left out: `nginx`
// stands for `docker.io/library/nginx:latest`.

import { ImageError } from '../types.ts';

export interface Reference {
  /** For example `docker.io` or `localhost:5000`. */
  registry: string;
  /** For example `library/nginx`. */
  repository: string;
  tag: string;
  /** If there is a digest, the tag does not matter. */
  digest: string | null;
}

const PART = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const REPOSITORY = new RegExp(`^${PART}(?:/${PART})*$`);
export const REGISTRY = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?|\[[a-fA-F0-9:]+\])(?::\d{1,5})?$/;
const TAG = /^\w[\w.-]{0,127}$/;
export const DIGEST = /^sha256:[a-f0-9]{64}$/;

export function parseReference(text: string): Reference {
  const invalid = () => new ImageError('failed', `invalid reference format: ${JSON.stringify(text)}`);
  const [rest, digest = null, more] = text.split('@');
  if (more !== undefined || (digest !== null && !DIGEST.test(digest))) throw invalid();
  // A colon after the last slash starts the tag. Before that, it starts a port number.
  const [, name, tag = 'latest'] = /^(.*?)(?::([^/:]*))?$/s.exec(rest)!;
  const slash = name.indexOf('/');
  const first = name.slice(0, Math.max(slash, 0));
  // The first part is a registry only if it looks like the name of a host.
  const hasRegistry = /[.:]/.test(first) || first === 'localhost';
  const registry = hasRegistry ? first : 'docker.io';
  const path = hasRegistry ? name.slice(slash + 1) : name;
  const isDockerHub = /^(?:index\.|registry-1\.)?docker\.io$/.test(registry);
  const repository = isDockerHub && !path.includes('/') ? `library/${path}` : path;
  if (!REGISTRY.test(registry) || !REPOSITORY.test(repository) || !TAG.test(tag)) throw invalid();
  return { registry: isDockerHub ? 'docker.io' : registry, repository, tag, digest };
}

/** For example `docker.io/library/nginx`. */
export const repositoryName = ({ registry, repository }: Reference): string => `${registry}/${repository}`;

/** The full name, with either the tag or the digest. */
export const fullName = (reference: Reference): string =>
  reference.digest ? `${repositoryName(reference)}@${reference.digest}` : `${repositoryName(reference)}:${reference.tag}`;

/** The name as users write it. */
export const shortName = (name: string): string => name.replace(/^docker\.io\/(?:library\/)?/, '');
