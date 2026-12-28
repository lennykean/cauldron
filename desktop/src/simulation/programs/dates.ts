// The times of day in the logs of different programs. All containers are in UTC.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const two = (value: number) => String(value).padStart(2, '0');

/** The parts of a date, as text. */
export function parts(time: number) {
  const date = new Date(time);
  return {
    year: String(date.getUTCFullYear()),
    month: two(date.getUTCMonth() + 1),
    monthName: MONTHS[date.getUTCMonth()]!,
    day: two(date.getUTCDate()),
    dayName: DAYS[date.getUTCDay()]!,
    clock: `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}`,
    milliseconds: String(date.getUTCMilliseconds()).padStart(3, '0'),
  };
}

/** `2026/12/23 21:23:33` */
export function nginxTime(time: number): string {
  const { year, month, day, clock } = parts(time);
  return `${year}/${month}/${day} ${clock}`;
}

/** `23/Dec/2026:21:36:25 +0000`, in access logs. */
export function accessTime(time: number): string {
  const { year, monthName, day, clock } = parts(time);
  return `${day}/${monthName}/${year}:${clock} +0000`;
}

/** `23 Dec 2026 21:23:33.632` */
export function redisTime(time: number): string {
  const { year, monthName, day, clock, milliseconds } = parts(time);
  return `${day} ${monthName} ${year} ${clock}.${milliseconds}`;
}

/** `2026-12-23 21:29:27.169 UTC` */
export function postgresTime(time: number): string {
  const { year, month, day, clock, milliseconds } = parts(time);
  return `${year}-${month}-${day} ${clock}.${milliseconds} UTC`;
}

/** `Wed, 23 Dec 2026 21:36:26 GMT`, in HTTP headers. */
export const httpTime = (time: number) => new Date(time).toUTCString();
