import { commands } from '../src/commands.ts';

export default [
  commands(['java', 'java-debian'], {
    version: 'java --version',
    hello: ['java', 'Hello', 'a', 'b'],
    interpreted: ['java', '-Xint', 'Hello'],
    'one-collector-thread': ['java', '-XX:+UseSerialGC', '-XX:TieredStopAtLevel=1', 'Hello'],
    everything: 'java Everything',
    properties: 'java -XshowSettings:properties -version 2>&1 | grep -E " (os.name|os.arch|java.vendor|user.name|java.io.tmpdir|file.encoding) "',
    // What the Java extension of VS Code gives its language server. This heap and the threads need more
    // addresses than a process has below the shared memory.
    'large-heap':
      'java -XX:+UseParallelGC -XX:GCTimeRatio=4 -XX:AdaptiveSizePolicyWeight=90 ' +
      '-Dsun.zip.disableMemoryMapping=true -Xmx2G -Xms100m Large 400 60',
    // It opens the classes of the project's Java like that. A process has a copy of its own of such a file,
    // until there is no room for one.
    'large-files': 'java -Xmx2G Maps 40',
    start: { benchmark: 'Starts Java 3 times', run: 'for i in 1 2 3; do java Hello; done' },
    compute: { benchmark: 'Loops and a hash map', run: 'java Compute' },
  }),
];
