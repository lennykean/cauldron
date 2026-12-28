// Containers that somebody just wants to run, see "Runs" in docs/docker-api.md.

import type { EnvironmentContainer } from './environment-types.ts';
import type { ContainerConfig, CreateContainerOptions } from './types.ts';

/** What an image says about itself, also before it is pulled. */
export interface ImageLook {
  /** With its tag: `nginx:latest`. */
  name: string;
  config: Partial<ContainerConfig>;
  /** Whether a container can start without a download. */
  isHere: boolean;
  /** How much a pull would download, in bytes. */
  download: number;
}

export interface Runs {
  /** Those on their way. When a container has started, it is only in the list of containers. */
  runs: Run[];
  /** Containers without a project that have ended with an error. */
  endings: Ending[];
  /** The variables that people had to set before an image ran, by its name without a tag. */
  asked: Record<string, string[]>;
  /** The IDs of containers that run again when the engine starts, whatever their restart policy says, if nobody has stopped them. */
  comingBack: string[];
}

export interface Run {
  /** `lacks` has the variables that somebody has to set first. */
  row: EnvironmentContainer;
  comesBack?: boolean;
  platform?: string;
  settings: CreateContainerOptions;
}

export interface Ending {
  /** The ID. */
  container: string;
  /** Pass this value back unchanged. A JavaScript Date loses precision. */
  finishedAt: string;
  /** The variables that its output names and that are not set. The first one comes first. */
  names: string[];
  /** What the output says about them, or its last lines if it names none. */
  lines: string[];
}

export interface RunOrder {
  name: string;
  platform?: string;
  settings: CreateContainerOptions;
  /** Variables that somebody has to set before it starts. The download does not wait for that. */
  asks?: string[];
  /** It runs again when the engine starts, unless somebody has stopped it. Without this, only its own restart policy counts, as in Docker. */
  comesBack?: boolean;
}
