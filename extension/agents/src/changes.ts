// Zero-touch project change tracking for coding agents.
//
// Each session gets a temporary git directory outside the project repository, with its own index
// and object store and the project's `.git/objects` as a read-only alternate. Because Git uses
// `--git-dir=<temp>` with a minimal config and excludes submodules and nested git repositories by
// pathspec before staging, it never writes to the project's `.git/` and none of the project's or
// its submodules' hooks, fsmonitor, clean/smudge filters, textconv, or external diff programs run.
// Each diff uses an ephemeral object directory and index copy that are removed immediately after
// the diff completes, so `/tmp` never grows across repeated looks.

export interface ExecResult {
  exit: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export type Exec = (command: string[], env?: Record<string, string>, signal?: AbortSignal) => Promise<ExecResult>;

export interface ChangedFile {
  path: string;
  status: 'A' | 'M' | 'D';
  /** Blob OID in the pre-prompt snapshot tree, or 40 zeros for newly added files. */
  oldOid: string;
  added: number;
  removed: number;
  isBinary: boolean;
}

export interface ChangesSummary {
  files: number;
  added: number;
  removed: number;
  /** When the pre-prompt snapshot was taken, in milliseconds since 1970. */
  since: number;
  list: ChangedFile[];
}

export interface SessionChangesOptions {
  /** Stable session identifier (letters, digits, `-`, `_`). */
  session: string;
  /** Workspace root inside the container or host. */
  folder: string;
  /** Parent directory for temporary per-session git dirs (default `/tmp/cauldron-agent-changes`). */
  tempRoot?: string;
  /** Shell binary (default `/bin/sh`). */
  sh?: string;
  /** Git binary (default `git`). */
  git?: string;
  /** Maximum single-file size in bytes to include in snapshots and diffs (default 2 MiB). */
  maxFileBytes?: number;
  /** Maximum file count for a project without `.git` (default 2,000). */
  maxNonGitFiles?: number;
  /** Maximum total size in bytes for a project without `.git` (default 50 MiB). */
  maxNonGitBytes?: number;
  exec: Exec;
  now?: () => number;
}

export const DEFAULT_TEMP_ROOT = '/tmp/cauldron-agent-changes';
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_NONGIT_FILES = 2000;
export const MAX_NONGIT_BYTES = 50 * 1024 * 1024;

const ZERO_OID = '0'.repeat(40);
const VALID_SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const VALID_OID = /^[0-9a-f]{40,64}$/;

/** Environment for every git invocation: blocks system/global config, prompts, locks, and LFS smudge. */
export const SAFE_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_LFS_SKIP_SMUDGE: '1',
};

const decoder = new TextDecoder();

/**
 * Shared shell helper functions:
 * - `resolve_repo`: walks upward from `$folder` to find `.git` (dir or worktree file), setting
 *   `worktree`, `prefix` (`.` or relative subpath), `gitdir`, and `commondir`.
 * - `read_head_oid`: reads current HEAD OID directly from `.git` files without invoking git config.
 * - `append_excludes`: appends NUL-delimited `:(exclude,literal)<path>` entries to `$ps_file` for
 *   any nested `.git` repos and any files larger than `$max_bytes` found among untracked or
 *   modified paths (without walking ignored directories like `node_modules`).
 */
const SHELL_HELPERS = `
resolve_repo() {
  folder="$1"
  worktree="$folder"
  prefix="."
  gitdir=""
  commondir=""
  cur="$folder"
  while :; do
    if [ -d "$cur/.git" ]; then
      gitdir="$cur/.git"
      worktree="$cur"
      break
    elif [ -f "$cur/.git" ]; then
      line=$(head -n 1 "$cur/.git" 2>/dev/null || true)
      case "$line" in
        "gitdir: "*)
          rel=\${line#"gitdir: "}
          case "$rel" in
            /*) gitdir="$rel" ;;
            *) gitdir="$cur/$rel" ;;
          esac
          worktree="$cur"
          break
          ;;
      esac
    fi
    parent=$(dirname "$cur")
    if [ "$parent" = "$cur" ]; then
      break
    fi
    cur="$parent"
  done
  if [ -n "$gitdir" ] && [ -d "$gitdir" ]; then
    commondir="$gitdir"
    if [ -f "$gitdir/commondir" ]; then
      rel=$(head -n 1 "$gitdir/commondir" 2>/dev/null || true)
      case "$rel" in
        /*) commondir="$rel" ;;
        ?*) commondir="$gitdir/$rel" ;;
      esac
    fi
    if [ "$worktree" != "$folder" ]; then
      prefix=\${folder#"$worktree/"}
    fi
  else
    gitdir=""
    commondir=""
    worktree="$folder"
    prefix="."
  fi
}

read_head_oid() {
  if [ -z "$gitdir" ] || [ ! -f "$gitdir/HEAD" ]; then
    return 0
  fi
  head=$(head -n 1 "$gitdir/HEAD" 2>/dev/null || true)
  case "$head" in
    "ref: "*)
      ref=\${head#"ref: "}
      if [ -f "$gitdir/$ref" ]; then
        head -n 1 "$gitdir/$ref" 2>/dev/null || true
      elif [ -f "$commondir/$ref" ]; then
        head -n 1 "$commondir/$ref" 2>/dev/null || true
      elif [ -f "$commondir/packed-refs" ]; then
        awk -v r="$ref" '$0 !~ /^#/ && $0 !~ /^\\^/ && $2 == r { print $1; exit }' "$commondir/packed-refs" 2>/dev/null || true
      fi
      ;;
    *)
      printf '%s\\n' "$head"
      ;;
  esac
}

exclude_submodules_and_large() {
  gdir="$1"
  wt="$2"
  pref="$3"
  ps_file="$4"
  max_bytes="$5"
  drop_large="$6"

  # 1. Existing submodule (160000) entries in the index: drop from temp index and exclude by pathspec (snapshot only; diff inherits them in snapshot-pathspec).
  if [ "$drop_large" = "1" ] && "$git" --git-dir="$gdir" ls-files -s -- "$pref" 2>/dev/null | grep -q '^160000 '; then
    "$git" --git-dir="$gdir" ls-files -s -z -- "$pref" 2>/dev/null | xargs -0 /bin/sh -c '
      git="$1"; gdir="$2"; ps="$3"; shift 3
      for rec in "$@"; do
        case "$rec" in
          "160000 "*)
            sub=\${rec#*	}
            [ -n "$sub" ] || continue
            "$git" --git-dir="$gdir" update-index --force-remove -- "$sub" 2>/dev/null || true
            p=\${sub%/}; p=\${p#./}
            [ -n "$p" ] && [ "$p" != "." ] && printf ":(exclude,literal)%s\\0" "$p" >> "$ps"
            ;;
        esac
      done
    ' _ "$git" "$gdir" "$ps_file" || true
  fi

  # 2. Untracked non-ignored files & directories: detect nested .git repos and files > max_bytes.
  "$git" --git-dir="$gdir" --work-tree="$wt" ls-files -o --exclude-standard --directory -z -- "$pref" 2>/dev/null | xargs -0 /bin/sh -c '
    ps="$1"; max_bytes="$2"; shift 2
    for item in "$@"; do
      [ -n "$item" ] || continue
      case "$item" in
        */)
          d=\${item%/}
          find "./$d" -name .git -prune -print0 2>/dev/null | xargs -0 /bin/sh -c '\\''
            ps="$1"; shift
            for ng in "$@"; do
              p=\${ng%/.git}; p=\${p%/}; p=\${p#./}
              [ -n "$p" ] && [ "$p" != "." ] && printf ":(exclude,literal)%s\\0" "$p" >> "$ps"
            done
          '\\'' _ "$ps" || true
          find "./$d" -name .git -prune -o -type f -size +"\${max_bytes}c" -print0 2>/dev/null | xargs -0 /bin/sh -c '\\''
            ps="$1"; shift
            for big in "$@"; do
              p=\${big%/}; p=\${p#./}
              [ -n "$p" ] && [ "$p" != "." ] && printf ":(exclude,literal)%s\\0" "$p" >> "$ps"
            done
          '\\'' _ "$ps" || true
          ;;
        *)
          if [ -n "$(find "./$item" -prune -type f -size +"\${max_bytes}c" -print 2>/dev/null)" ]; then
            p=\${item%/}; p=\${p#./}
            [ -n "$p" ] && [ "$p" != "." ] && printf ":(exclude,literal)%s\\0" "$p" >> "$ps"
          fi
          ;;
      esac
    done
  ' _ "$ps_file" "$max_bytes" || true

  # 3. Modified tracked files larger than max_bytes: exclude (and drop at snapshot so in neither side).
  "$git" --git-dir="$gdir" --work-tree="$wt" diff-files --ignore-submodules=all --name-only -z -- "$pref" 2>/dev/null | xargs -0 /bin/sh -c '
    git="$1"; gdir="$2"; ps="$3"; max_bytes="$4"; drop_large="$5"; shift 5
    for mod in "$@"; do
      [ -n "$mod" ] || continue
      if [ -n "$(find "./$mod" -prune -type f -size +"\${max_bytes}c" -print 2>/dev/null)" ]; then
        if [ "$drop_large" = "1" ]; then
          "$git" --git-dir="$gdir" update-index --force-remove -- "$mod" 2>/dev/null || true
        fi
        p=\${mod%/}; p=\${p#./}
        [ -n "$p" ] && [ "$p" != "." ] && printf ":(exclude,literal)%s\\0" "$p" >> "$ps"
      fi
    done
  ' _ "$git" "$gdir" "$ps_file" "$max_bytes" "$drop_large" || true
}

run_add_checked() {
  gdir="$1"
  wt="$2"
  ps_file="$3"
  idx_file="$4"
  err_file="$5"
  if "$git" --git-dir="$gdir" --work-tree="$wt" add -A --ignore-errors --pathspec-from-file="$ps_file" --pathspec-file-nul 2>"$err_file"; then
    return 0
  fi
  # Never remove the index on lock contention; only rebuild if Git reports index corruption.
  if grep -Eiq 'index file corrupt|bad index|bad signature|unsupported index version|index uses .* extension' "$err_file" && ! grep -Eiq 'index\.lock|Unable to create' "$err_file"; then
    rm -f "$idx_file"
    "$git" --git-dir="$gdir" --work-tree="$wt" add -A --ignore-errors --pathspec-from-file="$ps_file" --pathspec-file-nul 2>"$err_file" || true
    return 0
  fi
  if grep -Eiq 'index\.lock|Unable to create' "$err_file"; then
    cat "$err_file" >&2
    return 1
  fi
  # Exit 1 from --ignore-errors (e.g. an unreadable file) still staged all readable files.
  return 0
}
`;

/**
 * One-shot pre-prompt snapshot script.
 * Args: $1=tempDir, $2=folder, $3=git, $4=maxFileBytes, $5=maxNonGitFiles, $6=maxNonGitKb
 * Outputs 4 lines: treeOid, headOid, prefix, altDirs (colon-separated).
 */
const SNAPSHOT_SCRIPT = `
set -eu
${SHELL_HELPERS}
dir="$1"
folder="$2"
git="$3"
max_bytes="$4"
max_nongit_files="$5"
max_nongit_kb="$6"

resolve_repo "$folder"

# Projects without .git have no .gitignore to protect against node_modules/build outputs.
if [ -z "$gitdir" ]; then
  file_count=$(find "$folder" -name .git -prune -o -type f -print 2>/dev/null | head -n $((max_nongit_files + 1)) | wc -l | tr -d ' ')
  if [ "\${file_count:-0}" -gt "$max_nongit_files" ]; then
    exit 3
  fi
  kb=$(du -sk "$folder" 2>/dev/null | awk '{print $1}')
  if [ "\${kb:-0}" -gt "$max_nongit_kb" ]; then
    exit 3
  fi
fi

mkdir -p "$dir/objects/info" "$dir/refs/heads" "$dir/info"
chmod 700 "$dir"
printf 'ref: refs/heads/snapshot\\n' > "$dir/HEAD"
cat > "$dir/config" <<'EOF'
[core]
\trepositoryformatversion = 0
\tfilemode = true
\tbare = false
\thooksPath = /dev/null
\tfsmonitor = false
\tuntrackedCache = false
\tautocrlf = false
\tquotePath = false
EOF

alt_dirs="$dir/objects"
rm -f "$dir/objects/info/alternates" "$dir/info/exclude"
if [ -n "$gitdir" ] && [ -d "$gitdir" ]; then
  if [ -d "$commondir/objects" ]; then
    {
      printf '%s\\n' "$commondir/objects"
      if [ -f "$commondir/objects/info/alternates" ]; then
        cat "$commondir/objects/info/alternates"
      fi
    } > "$dir/objects/info/alternates"
    while IFS= read -r alt; do
      [ -n "$alt" ] && alt_dirs="$alt_dirs:$alt"
    done < "$dir/objects/info/alternates"
  fi
  if [ -f "$commondir/info/exclude" ]; then
    cp "$commondir/info/exclude" "$dir/info/exclude" 2>/dev/null || true
  fi
  if [ ! -f "$dir/index" ] && [ -f "$gitdir/index" ]; then
    cp -p "$gitdir/index" "$dir/index" 2>/dev/null || true
  fi
fi

cd "$worktree"
ps_file="$dir/snapshot-pathspec"
err_file="$dir/add.err"
printf '%s\\0' "$prefix" > "$ps_file"

# Capture paths that were already ignored before this prompt so un-ignoring them never makes them "new".
"$git" --git-dir="$dir" --work-tree="$worktree" ls-files -o -i --exclude-standard --directory -z -- "$prefix" 2>/dev/null | xargs -0 /bin/sh -c '
  ps="$1"; shift
  for p in "$@"; do
    p=\${p%/}; p=\${p#./}
    [ -n "$p" ] && [ "$p" != "." ] && printf ":(exclude,literal)%s\\0" "$p" >> "$ps"
  done
' _ "$ps_file" || true

exclude_submodules_and_large "$dir" "$worktree" "$prefix" "$ps_file" "$max_bytes" 1
run_add_checked "$dir" "$worktree" "$ps_file" "$dir/index" "$err_file"
rm -f "$err_file"

tree=$("$git" --git-dir="$dir" write-tree)
head=$(read_head_oid)
printf '%s\\n%s\\n%s\\n%s\\n%s\\n' "$tree" "$head" "$worktree" "$prefix" "$alt_dirs"
`;

/**
 * Ephemeral diff script: stages into a temporary index + temporary object directory that are
 * removed before returning, so `/tmp` never accumulates objects across repeated looks.
 * Args: $1=tempDir, $2=folder, $3=git, $4=tree, $5=worktree, $6=prefix, $7=altDirs, $8=maxFileBytes, $9=headAtDone (empty if working)
 * Outputs:
 *   either `CLEAN\n<newHead>\n`
 *   or     `DIFF <numstatBytes> <rawBytes>\n<numstat><raw>`
 */
const DIFF_SCRIPT = `
set -eu
${SHELL_HELPERS}
dir="$1"
folder="$2"
git="$3"
tree="$4"
worktree="$5"
prefix="$6"
alt_dirs="$7"
max_bytes="$8"
head_at_done="$9"

look="$dir/look-$$"
mkdir -p "$look/objects"
trap 'rm -rf "$look"' EXIT INT TERM

if [ -f "$dir/index" ]; then
  cp -p "$dir/index" "$look/index"
fi
cp "$dir/snapshot-pathspec" "$look/pathspec"

export GIT_INDEX_FILE="$look/index"
export GIT_OBJECT_DIRECTORY="$look/objects"
export GIT_ALTERNATE_OBJECT_DIRECTORIES="$alt_dirs"

cd "$worktree"
exclude_submodules_and_large "$dir" "$worktree" "$prefix" "$look/pathspec" "$max_bytes" 0
run_add_checked "$dir" "$worktree" "$look/pathspec" "$look/index" "$look/add.err"

if [ -n "$head_at_done" ]; then
  resolve_repo "$folder"
  current_head=$(read_head_oid)
  if [ -n "$current_head" ] && [ "$current_head" != "$head_at_done" ]; then
    if "$git" --git-dir="$dir" diff-index --cached --quiet --no-ext-diff --no-textconv "$current_head" -- "$prefix" 2>/dev/null; then
      printf 'CLEAN\\n%s\\n' "$current_head"
      exit 0
    fi
  fi
fi

"$git" --git-dir="$dir" diff-index --cached --numstat --no-renames --no-ext-diff --no-textconv -z "$tree" -- "$prefix" > "$look/numstat" 2>/dev/null || : > "$look/numstat"
"$git" --git-dir="$dir" diff-index --cached --raw --no-renames --no-ext-diff --no-textconv -z "$tree" -- "$prefix" > "$look/raw"
nlen=$(wc -c < "$look/numstat" | tr -d ' ')
rlen=$(wc -c < "$look/raw" | tr -d ' ')
printf 'DIFF %s %s\\n' "$nlen" "$rlen"
cat "$look/numstat" "$look/raw"
`;

const READ_HEAD_ONLY_SCRIPT = `
set -eu
${SHELL_HELPERS}
resolve_repo "$1"
read_head_oid
`;

/**
 * Returns true if terminal input bytes represent a plain Enter submitting a prompt (not Shift+Enter,
 * Alt+Enter, Ctrl+Enter, backslash line continuation, or a bracketed paste chunk).
 */
export function isPlainEnter(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const text = decoder.decode(bytes);
  if (text.includes('\x1b[200~') || text.includes('\x1b[201~')) return false;
  if (text === '\x1b[13u' || text === '\x1b[13;1u') return true;
  if (text.includes('\x1b[13;')) return false;
  if (text === '\r' || text === '\n') return true;
  if ((text.endsWith('\r') || text.endsWith('\n')) && !text.endsWith('\x1b\r') && !text.endsWith('\x1b\n') && !text.endsWith('\\\r') && !text.endsWith('\\\n')) {
    return true;
  }
  return false;
}

/** Parses NUL-delimited `--numstat -z` and `--raw --no-renames -z` output from `git diff-index`. */
export function parseDiff(numstatBytes: Uint8Array, rawBytes: Uint8Array, stripPrefix = ''): ChangedFile[] {
  const clean = (filePath: string) => (stripPrefix && filePath.startsWith(stripPrefix) ? filePath.slice(stripPrefix.length) : filePath);
  const stats = new Map<string, { added: number; removed: number; isBinary: boolean }>();
  const numstatParts = decoder.decode(numstatBytes).split('\0');
  for (const entry of numstatParts) {
    if (!entry) continue;
    const first = entry.indexOf('\t');
    if (first < 0) continue;
    const second = entry.indexOf('\t', first + 1);
    if (second < 0) continue;
    const addedRaw = entry.slice(0, first);
    const removedRaw = entry.slice(first + 1, second);
    const filePath = clean(entry.slice(second + 1));
    if (!filePath) continue;
    const isBinary = addedRaw === '-' || removedRaw === '-';
    stats.set(filePath, {
      added: isBinary ? 0 : Number(addedRaw) || 0,
      removed: isBinary ? 0 : Number(removedRaw) || 0,
      isBinary,
    });
  }

  const files: ChangedFile[] = [];
  const rawParts = decoder.decode(rawBytes).split('\0');
  for (let i = 0; i + 1 < rawParts.length; i += 2) {
    const meta = rawParts[i]!;
    const filePath = clean(rawParts[i + 1]!);
    if (!meta.startsWith(':') || !filePath) continue;
    const fields = meta.slice(1).split(' ');
    if (fields.length < 5) continue;
    const oldOid = fields[2]!;
    const rawStatus = fields[4]![0];
    const status: 'A' | 'M' | 'D' = rawStatus === 'A' ? 'A' : rawStatus === 'D' ? 'D' : 'M';
    const stat = stats.get(filePath);
    files.push({
      path: filePath,
      status,
      oldOid: status === 'A' ? ZERO_OID : oldOid,
      added: stat?.added ?? 0,
      removed: stat?.removed ?? 0,
      isBinary: stat?.isBinary ?? false,
    });
  }
  return files;
}

/** Removes one session's temporary git directory (even if it was created before a page reload). */
export async function removeSessionChangesDir(
  exec: Exec,
  session: string,
  options: { tempRoot?: string; sh?: string } = {},
): Promise<void> {
  if (!VALID_SESSION.test(session)) return;
  const root = (options.tempRoot ?? DEFAULT_TEMP_ROOT).replace(/\/+$/, '');
  const sh = options.sh ?? '/bin/sh';
  await exec([sh, '-c', 'rm -rf "$1"', 'sh', `${root}/${session}`]).catch(() => {});
}

/** Removes any temporary session directories under `tempRoot` whose session is no longer live. */
export async function pruneStaleChangesDirs(
  exec: Exec,
  liveSessions: readonly string[],
  options: { tempRoot?: string; sh?: string } = {},
): Promise<void> {
  const root = (options.tempRoot ?? DEFAULT_TEMP_ROOT).replace(/\/+$/, '');
  const sh = options.sh ?? '/bin/sh';
  const validLive = liveSessions.filter((id) => VALID_SESSION.test(id));
  const script = `
root="$1"
shift
[ -d "$root" ] || exit 0
for entry in "$root"/*; do
  [ -e "$entry" ] || continue
  name=$(basename "$entry")
  keep=0
  for live in "$@"; do
    if [ "$name" = "$live" ]; then
      keep=1
      break
    fi
  done
  if [ "$keep" = "0" ]; then
    rm -rf "$entry"
  fi
done
`;
  await exec([sh, '-c', script, 'sh', root, ...validLive]).catch(() => {});
}

/** Tracks pre-prompt snapshots and working-tree diffs for one agent session. */
export class SessionChanges {
  readonly session: string;
  readonly folder: string;
  readonly tempDir: string;
  readonly #sh: string;
  readonly #git: string;
  readonly #maxFileBytes: number;
  readonly #maxNonGitFiles: number;
  readonly #maxNonGitKb: number;
  readonly #exec: Exec;
  readonly #now: () => number;
  #tree: string | undefined;
  #since = 0;
  #worktree = '';
  #prefix = '.';
  #altDirs = '';
  /** Repo HEAD observed when the agent finished its turn (so a later commit by the person clears the line). */
  #headAtDone = '';
  /** Incremented on every snapshot request so a timed-out snapshot is discarded if it finishes late. */
  #generation = 0;
  #disposed = false;

  /** Serializes operations on `tempDir`: at most one running, at most one queued diff, snapshot jumps ahead. */
  #running: Promise<void> | undefined;
  #runningAbort: AbortController | undefined;
  #runningKind: 'snapshot' | 'diff' | undefined;
  #queuedDiff: { isWorking: boolean; promise: Promise<ChangesSummary | undefined>; resolve: (value: ChangesSummary | undefined) => void } | undefined;

  constructor(options: SessionChangesOptions) {
    if (!VALID_SESSION.test(options.session)) {
      throw new Error(`Invalid session id: ${options.session}`);
    }
    this.session = options.session;
    this.folder = options.folder.replace(/\/+$/, '') || '/';
    const root = (options.tempRoot ?? DEFAULT_TEMP_ROOT).replace(/\/+$/, '');
    this.tempDir = `${root}/${options.session}`;
    this.#sh = options.sh ?? '/bin/sh';
    this.#git = options.git ?? 'git';
    this.#maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
    this.#maxNonGitFiles = options.maxNonGitFiles ?? MAX_NONGIT_FILES;
    this.#maxNonGitKb = Math.ceil((options.maxNonGitBytes ?? MAX_NONGIT_BYTES) / 1024);
    this.#exec = options.exec;
    this.#now = options.now ?? Date.now;
  }

  get hasSnapshot(): boolean {
    return this.#tree !== undefined;
  }

  get since(): number {
    return this.#since;
  }

  /**
   * Captures a pre-prompt snapshot of the working tree into the isolated temp git directory.
   * Preempts any queued diff. If `timeoutMs` is given and the snapshot does not finish in time
   * (or fails), aborts the running process, clears the snapshot, and returns `false`.
   */
  async snapshot(timeoutMs?: number): Promise<boolean> {
    if (this.#disposed) return false;
    const gen = ++this.#generation;
    this.#tree = undefined;
    this.#since = 0;
    this.#headAtDone = '';

    // Snapshot jumps ahead of any waiting diff and aborts an in-flight diff.
    if (this.#queuedDiff) {
      const pending = this.#queuedDiff;
      this.#queuedDiff = undefined;
      pending.resolve(undefined);
    }
    if (this.#runningKind === 'diff') {
      this.#runningAbort?.abort();
    }

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const deadline =
      timeoutMs === undefined
        ? undefined
        : new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              abort.abort();
              if (this.#generation === gen) {
                this.#generation++;
                this.#tree = undefined;
                this.#since = 0;
              }
              resolve('timeout');
            }, timeoutMs);
          });

    const run = async (): Promise<boolean> => {
      while (this.#running) {
        await this.#running;
        if (timedOut || this.#disposed || this.#generation !== gen) return false;
      }
      let release!: () => void;
      this.#running = new Promise<void>((r) => {
        release = r;
      });
      this.#runningKind = 'snapshot';
      this.#runningAbort = abort;
      try {
        return await this.#takeSnapshot(gen, abort.signal);
      } finally {
        this.#running = undefined;
        this.#runningKind = undefined;
        this.#runningAbort = undefined;
        release();
        this.#pumpQueuedDiff();
      }
    };

    const work = run();
    const result = deadline ? await Promise.race([work, deadline]) : await work;
    clearTimeout(timer);
    if (result === 'timeout') return false;
    return result;
  }

  async #takeSnapshot(gen: number, signal: AbortSignal): Promise<boolean> {
    try {
      const result = await this.#exec(
        [
          this.#sh,
          '-c',
          SNAPSHOT_SCRIPT,
          'sh',
          this.tempDir,
          this.folder,
          this.#git,
          String(this.#maxFileBytes),
          String(this.#maxNonGitFiles),
          String(this.#maxNonGitKb),
        ],
        SAFE_GIT_ENV,
        signal,
      );
      if (signal.aborted || result.exit !== 0) return false;
      const lines = decoder.decode(result.stdout).split('\n');
      const tree = (lines[0] ?? '').trim();
      const worktree = (lines[2] ?? '').trim() || this.folder;
      const prefix = (lines[3] ?? '').trim() || '.';
      const altDirs = (lines[4] ?? '').trim() || `${this.tempDir}/objects`;
      if (!VALID_OID.test(tree)) return false;
      if (this.#disposed || this.#generation !== gen) return false;
      this.#tree = tree;
      this.#since = this.#now();
      // Do not arm person-commit clearing until noteTurnFinished() records the post-turn HEAD, so a
      // file-watcher diff firing before onState('working') / noteTurnFinished() never clears an agent commit.
      this.#headAtDone = '';
      this.#worktree = worktree;
      this.#prefix = prefix;
      this.#altDirs = altDirs;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Updates the recorded HEAD when an agent finishes a turn (`done` / `asks` / `ended`), so commits
   * made by the agent during its turn keep the change line visible until the next prompt, while a
   * later commit by the person clears the line once the working tree is clean.
   */
  async noteTurnFinished(): Promise<void> {
    if (this.#disposed || !this.#tree) return;
    const result = await this.#exec([this.#sh, '-c', READ_HEAD_ONLY_SCRIPT, 'sh', this.folder], SAFE_GIT_ENV).catch(() => undefined);
    const oid = result && result.exit === 0 ? decoder.decode(result.stdout).trim() : '';
    if (VALID_OID.test(oid)) this.#headAtDone = oid;
  }

  /**
   * Computes the current diff from the pre-prompt snapshot to the working tree.
   * Serialized per session: concurrent callers coalesce into at most one queued diff, and each diff
   * runs in an ephemeral index + object dir that are removed before returning.
   */
  diff(isWorking = false): Promise<ChangesSummary | undefined> {
    if (this.#disposed || !this.#tree) return Promise.resolve(undefined);
    if (!this.#running) {
      return this.#runDiffNow(isWorking);
    }
    if (this.#queuedDiff) {
      // A non-working check (turn finished / idle) takes precedence over a working poll.
      if (!isWorking) this.#queuedDiff.isWorking = false;
      return this.#queuedDiff.promise;
    }
    let resolve!: (value: ChangesSummary | undefined) => void;
    const promise = new Promise<ChangesSummary | undefined>((r) => {
      resolve = r;
    });
    this.#queuedDiff = { isWorking, promise, resolve };
    return promise;
  }

  #pumpQueuedDiff(): void {
    if (this.#running || !this.#queuedDiff) return;
    const next = this.#queuedDiff;
    this.#queuedDiff = undefined;
    void this.#runDiffNow(next.isWorking).then(next.resolve, () => next.resolve(undefined));
  }

  async #runDiffNow(isWorking: boolean): Promise<ChangesSummary | undefined> {
    if (this.#disposed || !this.#tree) return undefined;
    const gen = this.#generation;
    const tree = this.#tree;
    const since = this.#since;
    const abort = new AbortController();
    let release!: () => void;
    this.#running = new Promise<void>((r) => {
      release = r;
    });
    this.#runningKind = 'diff';
    this.#runningAbort = abort;
    try {
      const result = await this.#exec(
        [
          this.#sh,
          '-c',
          DIFF_SCRIPT,
          'sh',
          this.tempDir,
          this.folder,
          this.#git,
          tree,
          this.#worktree || this.folder,
          this.#prefix || '.',
          this.#altDirs || `${this.tempDir}/objects`,
          String(this.#maxFileBytes),
          isWorking ? '' : this.#headAtDone,
        ],
        SAFE_GIT_ENV,
        abort.signal,
      );
      if (abort.signal.aborted || result.exit !== 0 || this.#disposed || this.#generation !== gen || this.#tree !== tree) {
        return undefined;
      }
      const stdout = result.stdout;
      const nl = stdout.indexOf(10); // '\n'
      if (nl < 0) return undefined;
      const header = decoder.decode(stdout.subarray(0, nl)).trim();
      if (header === 'CLEAN') {
        const nextHead = decoder.decode(stdout.subarray(nl + 1)).trim();
        this.#tree = undefined;
        this.#since = 0;
        if (VALID_OID.test(nextHead)) this.#headAtDone = nextHead;
        return undefined;
      }
      const match = /^DIFF (\d+) (\d+)$/.exec(header);
      if (!match) return undefined;
      const numstatLen = Number(match[1]);
      const rawLen = Number(match[2]);
      const bodyStart = nl + 1;
      const numstatBytes = stdout.subarray(bodyStart, bodyStart + numstatLen);
      const rawBytes = stdout.subarray(bodyStart + numstatLen, bodyStart + numstatLen + rawLen);
      const stripPrefix = this.#prefix && this.#prefix !== '.' ? `${this.#prefix}/` : '';
      const list = parseDiff(numstatBytes, rawBytes, stripPrefix);
      if (list.length === 0) return undefined;
      let added = 0;
      let removed = 0;
      for (const item of list) {
        added += item.added;
        removed += item.removed;
      }
      return { files: list.length, added, removed, since, list };
    } catch {
      return undefined;
    } finally {
      this.#running = undefined;
      this.#runningKind = undefined;
      this.#runningAbort = undefined;
      release();
      this.#pumpQueuedDiff();
    }
  }

  /**
   * Reads the pre-prompt file contents for a blob OID in the snapshot (for Review diff views).
   * Throws if the blob cannot be read (e.g. after `git gc`), so Review never shows the whole file as new.
   */
  async readBefore(oid: string): Promise<string> {
    if (this.#disposed) throw new Error('Session has ended.');
    if (!oid || /^0+$/.test(oid)) return '';
    if (!VALID_OID.test(oid)) throw new Error('Invalid snapshot object id.');
    const result = await this.#exec([this.#git, '--git-dir', this.tempDir, 'cat-file', '-p', oid], SAFE_GIT_ENV);
    if (result.exit !== 0) {
      throw new Error('Could not read the previous version of this file.');
    }
    return decoder.decode(result.stdout);
  }

  /** Removes the temporary git directory for this session. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#tree = undefined;
    this.#since = 0;
    this.#runningAbort?.abort();
    if (this.#queuedDiff) {
      const pending = this.#queuedDiff;
      this.#queuedDiff = undefined;
      pending.resolve(undefined);
    }
    if (this.#running) await this.#running.catch(() => {});
    await removeSessionChangesDir(this.#exec, this.session, { tempRoot: this.tempDir.slice(0, this.tempDir.lastIndexOf('/')), sh: this.#sh });
  }
}
