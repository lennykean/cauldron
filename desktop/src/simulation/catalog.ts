// Real images, as fetch-catalog.ts has written them to catalog.json.

export interface Catalog {
  images: CatalogImage[];
  /** By the digest of the compressed layer, as the registry names it. */
  layers: Record<string, CatalogLayer>;
}

export interface CatalogImage {
  /** Complete, for example `docker.io/library/nginx:alpine`. */
  names: string[];
  /** Of the index with all platforms. It stands behind the `@` in a name. */
  digest: string;
  /** The config file with its exact bytes. */
  config: string;
  /** The lowest one comes first. */
  layers: string[];
}

export interface CatalogLayer {
  /** Of the tar archive. */
  digest: string;
  /** The size of the download. */
  compressed: number;
  /** The size of the tar archive. */
  size: number;
  /** The time of most of its files, in seconds since 1970. */
  time: number;
  /**
   * What is in each folder. An entry is `NAME|WHAT|MODE|TIME|UID:GID`, and what is usual is left
   * out at the end: `WHAT` is `/` for a folder, `>` or `=` and the target for a link, `!` for a
   * device, and the size of a file. `TIME` is the difference to the usual time.
   */
  folders: Record<string, string[]>;
  /** Of text files that people look at. */
  contents?: Record<string, string>;
}
