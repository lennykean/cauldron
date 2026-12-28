// The part about images in STATUS.md: what works in them, and what does not.
import type { Result, Verdict } from './types.ts';

const names: Record<Verdict, string> = {
  pass: 'passes',
  differs: 'differs',
  crash: 'crashes',
  timeout: 'hangs',
  broken: 'breaks the machine',
  skipped: 'skipped',
};

const imageOf = ({ id }: Result): string => id.split('/')[1];

/** A section in Markdown. The results are in the order of the lists. `about` says what the commands in an image do. */
export function imageTable(title: string, results: Result[], about: (image: string) => string): string {
  const images = Map.groupBy(results, imageOf);
  const lines = [
    `## ${title}`, '',
    'A command passes if it prints and returns the same as in real Docker. For some, nobody has recorded that yet.', '',
    '| Image | What the commands do | Pass | Not recorded | What does not pass, simplest first |', '|---|---|---|---|---|',
  ];
  for (const [image, all] of images) {
    const ran = all.filter(({ verdict }) => verdict !== 'skipped');
    const failed = ran.filter(({ verdict }) => verdict !== 'pass');
    const shown = failed.slice(0, 6).map(({ id, verdict }) => `${id.split('/')[2]} (${names[verdict]})`);
    if (failed.length > shown.length) shown.push(`${failed.length - shown.length} more`);
    const passes = ran.length ? `${ran.length - failed.length} of ${ran.length}` : '';
    lines.push(`| ${image} | ${about(image)} | ${passes} | ${all.length - ran.length || ''} | ${shown.join(', ')} |`);
  }
  return lines.join('\n');
}
