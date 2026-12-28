// Builds of images. docs/docker-api.md describes the requests, and `build.rs` in core/crates/api has
// the same types for Rust.

/**
 * One line about a build. The lists look like those of `docker buildx build --progress=rawjson`, but
 * any of them can be missing. The last line has `image` or `error`, or `checked`.
 */
export interface BuildNews {
  vertexes?: BuildStep[];
  statuses?: BuildStatus[];
  logs?: BuildLog[];
  warnings?: BuildWarning[];
  /** The ID of the new image. */
  image?: string;
  /** For a `check`: the Dockerfile works. What could be better is in the `warnings`. */
  checked?: boolean;
  error?: BuildError;
}

/** A step. It comes again whenever something about it changes. Times are dates as in JSON. */
export interface BuildStep {
  /** The same for all news about this step. */
  digest: string;
  /** For example `[build 2/4] RUN make`. */
  name: string;
  started?: string;
  completed?: string;
  /** An earlier build has done this. */
  cached?: boolean;
  /** `context canceled` if it had to stop because of another step. */
  error?: string;
}

/** How far a part of a step is, such as the download of a layer. */
export interface BuildStatus {
  id: string;
  /** The `digest` of the step. */
  vertex: string;
  name: string;
  /** In bytes. 0 if nobody knows it. */
  total: number;
  current: number;
  timestamp: string;
  started?: string;
  completed?: string;
}

/** What a program has printed. */
export interface BuildLog {
  /** The `digest` of the step. */
  vertex: string;
  /** 1 for the standard output, and 2 for errors. */
  stream: 1 | 2;
  /** In Base64. */
  data: string;
  timestamp: string;
}

/** What may be wrong with a Dockerfile that works. */
export interface BuildWarning {
  /** The rule, for example `StageNameCasing`. */
  rule: string;
  /** What the rule is good for. */
  description: string;
  message: string;
  /** A page about the rule. */
  url?: string;
  file: string;
  first_line: number;
  last_line: number;
  /** These lines and the ones around them, ready to be printed. */
  excerpt: string;
}

/** Why there is no image. */
export interface BuildError {
  message: string;
  /** The Dockerfile. This and the lines are missing if the error is not about one of them. They count from 1. */
  file?: string;
  first_line?: number;
  last_line?: number;
  /** These lines and the ones around them, ready to be printed. */
  excerpt?: string;
  /** What the program returned, if a `RUN` has failed. */
  exit_code?: number;
}
