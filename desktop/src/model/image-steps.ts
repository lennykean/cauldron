// How an image was made, from its history. Each step is a line of a Dockerfile, but every builder
// writes it down in its own way.

import type { ImageStep } from '@cauldron/api-client';

export interface Step {
  /** For example `RUN`. */
  instruction: string;
  text: string;
}

/** A step that added files, and the settings that came after it. */
export interface StepLayer {
  step: Step;
  /** In bytes, unpacked. */
  size: number;
  /** In seconds since 1970. */
  created: number;
  /** Steps without files, the first one first. */
  settings: Step[];
}

const INSTRUCTIONS = /^(ADD|ARG|CMD|COPY|ENTRYPOINT|ENV|EXPOSE|FROM|HEALTHCHECK|LABEL|MAINTAINER|ONBUILD|RUN|SHELL|STOPSIGNAL|USER|VOLUME|WORKDIR)\s+/;

export function readStep(createdBy: string): Step {
  let text = createdBy.replace(/\s*# buildkit\s*$/, '').trim();
  const settings = /^\/bin\/(?:ba)?sh -c #\(nop\)\s+/;
  if (settings.test(text)) text = text.replace(settings, '');
  // The arguments of the build come first: `|2 VERSION=1 ARCH=arm64 /bin/sh -c ...`. Options of the shell can have a value: `/bin/bash -o pipefail -c`.
  else text = text.replace(/^(RUN )?(\|\d+ .*?)?\/bin\/(?:ba)?sh (-\w+ (\w+ )?)*?-\w*c /s, 'RUN ');
  const [, instruction] = INSTRUCTIONS.exec(text) ?? [];
  const rest = instruction ? text.slice(instruction.length).trim() : text;
  return {
    instruction: instruction ?? '',
    // The classic builder names the files by a sum: `COPY file:4d1f... in /docker-entrypoint.d`.
    text: (instruction === 'EXPOSE' ? rest.replace(/^map\[(.*)\]$/, '$1').replace(/:\{\}/g, '') : rest)
      .replace(/\b(file|dir|multi):[0-9a-f]{20,}\s+in\s+/, 'files to ')
      .replace(/\s+/g, ' ')
      .trim(),
  };
}

/** The lowest layer first. `history` is as the engine sends it, the newest first. */
export function layersOf(history: ImageStep[]): StepLayer[] {
  const layers: StepLayer[] = [];
  const early: Step[] = [];
  for (const { CreatedBy, Size, Created } of history.toReversed()) {
    const step = readStep(CreatedBy);
    const below = layers.at(-1);
    if (Size > 0) layers.push({ step, size: Size, created: Created, settings: layers.length ? [] : early.splice(0) });
    else (below?.settings ?? early).push(step);
  }
  return layers;
}
