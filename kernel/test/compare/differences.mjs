/** Command lines that do something else than in Alpine, and why. */
export const DIFFERENCES = {
  'gzip -c words | zcat | cmp - words':
    'Without fork, zcat starts gunzip as a new program. That one has to read the first bytes again, ' +
    'and going back does not work in a pipe. zcat with a file name works, and so does gunzip.',
};
