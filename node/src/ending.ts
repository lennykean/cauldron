// What has to be put right before the process ends, however that happens.

const acts: (() => void)[] = [];

export const atExit = (act: () => void): void => void acts.push(act);

export function runAtExit(): void {
  for (const act of acts.splice(0)) act();
}
