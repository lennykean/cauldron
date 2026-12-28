import { commands, sh } from '../src/commands.ts';

export default [
  commands('git', {
    version: ['git', '--version'],
    init: 'git init new; ls -A new/.git | sort; cat new/.git/HEAD',
    work: 'sh work.sh 2>&1',
    clone: sh`
      sh work.sh >/dev/null 2>&1; git clone project copy 2>&1; cd copy; git log --oneline | head -n 2; git remote -v
      echo more >>file; git commit -qam 'From the copy'; git push origin HEAD:refs/heads/new 2>&1 | tail -n 1; git -C ../project log --oneline -1 new
      git fetch 2>&1; git branch -a; git clone --depth 1 file:///tmp/project shallow 2>&1 | head -n 1; git -C shallow rev-list --count HEAD
    `,
    'pack-and-check': sh`
      sh work.sh >/dev/null 2>&1; cd project; git gc --quiet; ls .git/objects/pack | sed 's/.*\.//' | sort; git fsck 2>&1 | grep -v dangling; git count-objects -v | grep -E 'in-pack|packs'
    `,
    daemon: sh`
      sh work.sh >/dev/null 2>&1; git daemon --export-all --base-path=/tmp --listen=127.0.0.1 >/dev/null 2>&1 & server=$!
      until git ls-remote git://127.0.0.1/project >/dev/null 2>&1; do sleep 0.05; done
      git clone git://127.0.0.1/project copy 2>&1 | grep -v remote; ls copy; kill $server
    `,
    'large-history': {
      benchmark: 'Makes, packs and clones 200 commits',
      run: sh`
        git init -q many; cd many; i=0; while [ $i -lt 200 ]; do echo $i >file$((i % 20)); git add .; git commit -qm "Commit $i"; i=$((i + 1)); done
        git gc --quiet; git clone -q . ../copy; git -C ../copy rev-list --count HEAD
      `,
    },
  }, { files: ['work.sh'], replace: [[/(?<=^\t?(?:remote: )?)[\d.]+ [KM]iB.*\n/gm, '']] }),
];
