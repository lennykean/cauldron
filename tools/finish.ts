// Some test programs still have workers after the last result. End them without
// cutting off output queued in Node while a pipe is full.
export async function finish(status: number): Promise<never> {
  const write = (stream: NodeJS.WriteStream, text = '') =>
    new Promise<Error | null>((resolve) => {
      stream.once('error', resolve);
      stream.write(text, (error) => resolve(error ?? stream.errored));
    });
  const [out, err] = await Promise.all([write(process.stdout), write(process.stderr)]);
  if (out && !err) await write(process.stderr, `Could not write test output: ${out.message}\n`);
  process.exit(status || (out || err ? 1 : 0));
}
