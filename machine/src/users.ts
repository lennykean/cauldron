// Who a program runs as, for `docker run --user`. The same rules as in Docker.

export interface User {
  uid: number;
  gid: number;
  /** All other groups. The main one comes first, as in Docker. */
  groups: number[];
  /** For HOME, if nobody has set it. */
  home: string;
}

const lines = (text: string): string[][] =>
  text.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split(':'));

/** The name of each user, from the contents of `/etc/passwd`. As in Linux, the first entry counts. */
export const userNames = (passwd: string): Map<number, string> =>
  new Map(lines(passwd).reverse().map(([name, , uid]) => [Number(uid), name]));

/** A number that Linux accepts for a user or a group, or null. */
const toId = (text: string): number | null =>
  /^\d+$/.test(text) && Number(text) < 2 ** 31 ? Number(text) : null;

/**
 * Finds a user, given as `user`, `user:group` or numbers. `passwd` and `group` are
 * the contents of the files in `/etc`, which can be empty. `more` are groups that
 * the user gets on top, for `--group-add`.
 */
export function findUser(wanted: string, passwd: string, group: string, more: string[] = []): User {
  const [userPart, groupPart = ''] = wanted.split(':');
  const uid = userPart ? toId(userPart) : 0;
  // A name can also be a number, and the name counts.
  const entry = lines(passwd).find((fields) => fields[0] === userPart || (uid !== null && Number(fields[2]) === uid));
  if (!entry && uid === null) throw new Error(`unable to find user ${userPart}: no matching entries in passwd file`);
  const user: User = {
    uid: entry ? Number(entry[2]) : uid!,
    gid: entry ? Number(entry[3]) : 0,
    groups: [],
    home: entry?.[5] || '/',
  };
  const groups = lines(group);
  if (groupPart) {
    const gid = toId(groupPart);
    const found = groups.find((fields) => fields[0] === groupPart || (gid !== null && Number(fields[2]) === gid));
    if (!found && gid === null) throw new Error(`unable to find group ${groupPart}: no matching entries in group file`);
    user.gid = found ? Number(found[2]) : gid!;
    user.groups = [user.gid];
  } else {
    const name = entry?.[0];
    const memberOf = groups.filter((fields) => name && fields[3]?.split(',').includes(name));
    user.groups = [user.gid, ...memberOf.map((fields) => Number(fields[2]))];
  }
  for (const name of more) {
    const id = toId(name) ?? groups.find((fields) => fields[0] === name)?.[2];
    if (id === undefined) throw new Error(`Unable to find group ${name}: no matching entries in group file`);
    user.groups.push(Number(id));
  }
  return user;
}
