// Opens the terminal of our image in our kernel, as the editor does it.
import { type Files, image } from './container.ts';
import { Screen } from './screen.ts';

const ENV = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'TERM=xterm-256color', 'ENV=/etc/shrc', 'HOME=/root'];
const files = image();

/** `more` are files that are not in the image. */
export const open = (more: Files = {}): Promise<Screen> =>
  // The test container starts everything in `/`.
  Screen.start({ ...files, ...more }, ['/bin/sh', '-c', 'cd && exec sh -l'], ENV);
