import type { Item, Listing } from "./images.ts";

/**
 * `docker create` puts these into every container, on top of the image, whatever the image has
 * there. They are mount points for the container's own `/proc`, host name and so on.
 */
const addedByDocker: Record<string, Partial<Item>> = {
  "/.dockerenv": { type: "file" },
  "/dev/console": { type: "file" },
  "/dev/pts": { type: "directory" },
  "/dev/shm": { type: "directory" },
  "/etc/hostname": { type: "file" },
  "/etc/hosts": { type: "file" },
  "/etc/mtab": { type: "symlink", mode: 0o777, target: "/proc/mounts" },
  "/etc/resolv.conf": { type: "file" },
  "/proc": { type: "directory" },
  "/sys": { type: "directory" },
};

/** Adding files to a directory changes its time. If the directory is missing, Docker makes it. */
const changedByDocker = ["/dev", "/etc"];

export interface Result {
  /** Paths where everything is the same. */
  same: number;
  /** Differences that `docker create` causes. */
  explained: string[];
  /** All other differences. There should be none. */
  unexplained: string[];
}

/**
 * `implied` are directories that a layer has files in, but does not describe. Docker takes over
 * what a lower layer says about them, and so do we. But when Docker unpacks the files, the time of
 * these directories changes to the current one.
 */
export function compare(ours: Listing, docker: Listing, implied: string[] = []): Result {
  const result: Result = { same: 0, explained: [], unexplained: [] };
  for (const path of [...new Set([...docker.keys(), ...ours.keys()])].sort()) {
    const mine = ours.get(path);
    const theirs = docker.get(path);
    const fields = differences(mine, theirs);
    if (fields.length === 0) result.same++;
    else if (theirs && isExplained(mine, theirs, fields)) {
      result.explained.push(mine ? `${path} (the image has its own)` : path);
    } else if (implied.includes(path) && fields.join() === "modified") {
      result.explained.push(`${path} (only implied by its layer)`);
    } else {
      const show = (item?: Item) =>
        item ? fields.map((field) => `${field}=${JSON.stringify(item[field])}`).join(" ") : "missing";
      result.unexplained.push(`${path}\n    ours:   ${show(mine)}\n    Docker: ${show(theirs)}`);
    }
  }
  return result;
}

function differences(mine?: Item, theirs?: Item): (keyof Item)[] {
  const fields = new Set([...Object.keys(mine ?? {}), ...Object.keys(theirs ?? {})]);
  return ([...fields] as (keyof Item)[]).filter(
    (field) => JSON.stringify(mine?.[field]) !== JSON.stringify(theirs?.[field]),
  );
}

function isExplained(mine: Item | undefined, theirs: Item, fields: (keyof Item)[]): boolean {
  if (changedByDocker.includes(theirs.path)) {
    return mine ? fields.join() === "modified" : isPlain(theirs, { type: "directory" });
  }
  const added = addedByDocker[theirs.path];
  // Docker leaves a directory alone if the image has one.
  if (!added || (mine?.type === "directory" && added.type === "directory")) return false;
  return isPlain(theirs, added);
}

/** Whether this is exactly what Docker creates: owned by root, and without any contents. */
function isPlain(item: Item, expected: Partial<Item>): boolean {
  const { path, modified, sha256, ...rest } = item;
  const plain = { mode: 0o755, owner: 0, group: 0, ...(expected.type === "file" && { size: 0 }) };
  return differences(rest as Item, { ...plain, ...expected } as Item).length === 0;
}

/** Damages a listing in every way it can think of. A comparison that misses one is worthless. */
export function checkThatDamageIsFound(ours: Listing, docker: Listing): void {
  const pick = (test: (item: Item) => boolean) =>
    [...ours.values()].find((item) => test(item) && !addedByDocker[item.path])!;
  const file = pick((item) => item.type === "file" && !item.sameFileAs && item.size! > 0);
  const link = pick((item) => item.type === "symlink");
  const directory = pick((item) => item.type === "directory");
  const damages: [string, Partial<Item> | null][] = [
    [file.path, null],
    [file.path, { mode: file.mode ^ 0o1 }],
    [file.path, { mode: file.mode ^ 0o4000 }],
    [file.path, { owner: 1234 }],
    [file.path, { group: 1234 }],
    [file.path, { size: file.size! + 1 }],
    [file.path, { sha256: file.sha256!.replace(/^./, (c) => (c === "0" ? "1" : "0")) }],
    [file.path, { modified: file.modified + 1 }],
    [file.path, { type: "pipe" }],
    [file.path, { sameFileAs: "/other" }],
    [file.path, { xattrs: { "user.x": "1" } }],
    [link.path, { target: `${link.target}x` }],
    [directory.path, { mode: 0 }],
    ["/etc", { mode: 0 }],
    ["/extra", { type: "file" }],
  ];
  for (const [path, change] of damages) {
    const damaged = new Map(ours);
    if (change) damaged.set(path, { ...ours.get(path)!, path, ...change });
    else damaged.delete(path);
    const found = compare(damaged, docker).unexplained;
    if (!found.some((text) => text.startsWith(`${path}\n`))) {
      throw new Error(`The comparison missed this: ${path} ${JSON.stringify(change)}`);
    }
  }
}
