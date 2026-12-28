// Where a container has written files that only it has. Images do not always say where their data is, but what a program
// writes does.

/** From `docker diff`. */
export interface Change {
  Path: string;
  /** 0 is changed, 1 is new, and 2 is gone. */
  Kind: 0 | 1 | 2;
}

/** What programs write there is for this run, or can be made again. */
const FLEETING = /^\/(tmp|run|dev|proc|sys|var\/(tmp|run|cache|log|lock))(\/|$)|\/\.(cache|npm)(\/|$)|\.pid$/;
/** These say how the container is set up, and the first start of many images writes there. */
const SETTINGS = /^\/etc(\/|$)/;

/** The folders with new files, as people know them: `/var/lib/grafana`, `/data`. At most `most`, and those with the most files first. */
export function placesOf(changes: readonly Change[], most = 2): string[] {
  const written = changes.filter(({ Path, Kind }) => Kind !== 2 && !FLEETING.test(Path) && !SETTINGS.test(Path)).map(({ Path }) => Path);
  const folders = new Set(written.map((path) => path.slice(0, path.lastIndexOf('/'))));
  const counts = new Map<string, number>();
  for (const path of written) {
    // A folder that only leads to a file is no data itself.
    if (folders.has(path)) continue;
    const place = placeOf(path);
    if (place) counts.set(place, (counts.get(place) ?? 0) + 1);
  }
  return [...counts].toSorted(([, a], [, b]) => b - a).slice(0, most).map(([place]) => place);
}

/** The system has one folder for each program below these. Everywhere else, the first one says enough. */
const SHARED = /^\/(var\/(lib|opt|www)|usr\/(local|share|src|local\/share)|opt|srv|home|mnt)\/[^/]+(?=\/)/;

const placeOf = (path: string): string | undefined => SHARED.exec(path)?.[0] ?? /^\/[^/]+(?=\/)/.exec(path)?.[0];
