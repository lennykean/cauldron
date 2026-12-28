//! Computes what exists only in a project's files here, once in the engine for both Git projects
//! and dropped folder copies.

use crate::helper;
use crate::owners::Owners;
use futures::StreamExt;
use serde_json::json;
use wci_api::environments::{Environment, ProjectChanges, SeenChanges};
use wci_api::output::Stream;
use wci_compose::docker::{Client, LogOptions, cause};
use wci_core::{VolumeEntryMeta, build_project_changes};

/// Runs inside `alpine/git` (`:ro`, no network). Walks the main repository, all initialized
/// submodules recursively, all verified linked worktrees (including relocated volume paths),
/// and unmounted module gitdirs under both `.git/modules` and `.git/worktrees/*/modules`.
///
/// Prints five NUL-framed sections:
/// 1. Unpushed commit hashes (branches, detached HEADs not solely cloned/checked out, local tags)
/// 2. All `refs/stash` commit hashes
/// 3. Non-ignored changed/untracked entries (`P<prefix>\0` followed by `git status --porcelain -z`)
/// 4. Sentinel `!\0` followed by collapsed ignored entries (`P<prefix>\0` + `git status --porcelain -z --ignored`)
/// 5. Sentinel `@\0` followed by per-worktree `P<prefix>\0<stat-blob>\0` (`xargs -0 stat` with size, mtime, ctime `%z`, mode)
const GIT_STATE_SCRIPT: &str = r#"set -e
cd "/project$1"
git() { command git -c safe.directory='*' "$@"; }
nl='
'
tab='	'
rs=$(printf '\036')
tmp_d=$(mktemp -d)
trap 'rm -rf "$tmp_d"' EXIT
canon() { [ -d "$1" ] && (cd "$1" && pwd -P); }
is_gitdir() { [ -f "$1/HEAD" ] && { [ -d "$1/objects" ] || [ -f "$1/commondir" ]; }; }
matches_wt() {
  is_gitdir "$1" || return 1
  mw_cwt=$(git --git-dir="$1" config --get core.worktree 2>/dev/null || true)
  [ -n "$mw_cwt" ] || return 0
  case "$mw_cwt" in
    /*)
      if [ -d "$mw_cwt" ]; then [ "$(canon "$mw_cwt")" = "$2" ]; return $?; fi
      case "$2" in "$top"/*) case "$mw_cwt" in */"${2#"$top"/}") return 0 ;; esac ;; esac
      return 1 ;;
    *) [ -d "$1/$mw_cwt" ] && [ "$(canon "$1/$mw_cwt")" = "$2" ] ;;
  esac
}
is_my_wt() {
  [ -f "$1/.git" ] || return 1
  imw_g=$(sed -n '1s/^gitdir:[[:space:]]*//p' "$1/.git")
  [ -n "$imw_g" ] || return 1
  case "$imw_g" in
    /*)
      if [ -d "$imw_g" ]; then [ "$(canon "$imw_g")" = "$2" ]; return $?; fi
      case "$imw_g" in */worktrees/"$3") return 0 ;; esac
      return 1 ;;
    *) [ -d "$1/$imw_g" ] && [ "$(canon "$1/$imw_g")" = "$2" ] ;;
  esac
}
top=$(git rev-parse --show-toplevel)
top=$(canon "$top")
top_gd=$(git rev-parse --git-dir)
case "$top_gd" in /*) ;; *) top_gd="$PWD/$top_gd" ;; esac
top_gd=$(canon "$top_gd")
resolve_gitdir() {
  rg_wt=$(canon "$1") || return 1
  rg_raw=$(sed -n '1s/^gitdir:[[:space:]]*//p' "$1/.git")
  [ -n "$rg_raw" ] || return 1
  case "$rg_raw" in
    /*)
      if matches_wt "$rg_raw" "$rg_wt"; then canon "$rg_raw"; return 0; fi
      rg_tail=${rg_raw#/}
      while :; do
        if matches_wt "$top/$rg_tail" "$rg_wt"; then canon "$top/$rg_tail"; return 0; fi
        case "$rg_tail" in */*) rg_tail=${rg_tail#*/} ;; *) break ;; esac
      done
      return 1 ;;
    *) is_gitdir "$1/$rg_raw" && canon "$1/$rg_raw" ;;
  esac
}
resolve_worktree() {
  rw_dir=$1
  rw_name=$(basename "$rw_dir")
  [ -f "$rw_dir/gitdir" ] || return 1
  rw_raw=$(cat "$rw_dir/gitdir" 2>/dev/null || true)
  rw_raw=${rw_raw%/.git}
  [ -n "$rw_raw" ] || return 1
  case "$rw_raw" in
    /*)
      if is_my_wt "$rw_raw" "$rw_dir" "$rw_name"; then canon "$rw_raw"; return 0; fi
      rw_tail=${rw_raw#/}
      while :; do
        if is_my_wt "$top/$rw_tail" "$rw_dir" "$rw_name"; then canon "$top/$rw_tail"; return 0; fi
        case "$rw_tail" in */*) rw_tail=${rw_tail#*/} ;; *) break ;; esac
      done
      return 1 ;;
    *) is_my_wt "$rw_dir/$rw_raw" "$rw_dir" "$rw_name" && canon "$rw_dir/$rw_raw" ;;
  esac
}
read_reflog() {
  if [ -f "$1/logs/HEAD" ]; then
    awk -F"\t" '{ split($1, a, " "); if (a[2] != "" && a[2] !~ /^0+$/) print a[2] " " $2 }' "$1/logs/HEAD" 2>/dev/null || true
  else
    git --git-dir="$1" --work-tree="$1" log -g --format="%H %gs" HEAD 2>/dev/null || true
  fi
}
count_repo() {
  cr_c=$1
  cr_pin=$2
  cr_main_head=$(git --git-dir="$cr_c" --work-tree="$cr_c" rev-parse --verify -q HEAD 2>/dev/null || true)
  cr_raw_heads=$cr_main_head
  cr_log=$(read_reflog "$cr_c")
  if [ -d "$cr_c/worktrees" ]; then
    for cr_w in "$cr_c"/worktrees/*; do
      [ -d "$cr_w" ] || continue
      cr_wl=$(read_reflog "$cr_w")
      [ -n "$cr_wl" ] && cr_log="$cr_log$nl$cr_wl"
      cr_wh=$(git --git-dir="$cr_w" --work-tree="$cr_w" rev-parse --verify -q HEAD 2>/dev/null || true)
      [ -n "$cr_wh" ] && cr_raw_heads="$cr_raw_heads $cr_wh"
    done
  fi
  cr_out=$(printf '%s\n' "$cr_log" | awk -v pin="$cr_pin" -v mh="$cr_main_head" -v raw="$cr_raw_heads" '
    NF >= 1 {
      seen[$1] = 1
      if ($2 ~ /^clone:/) is_clone[$1] = 1
      else if ($2 !~ /^checkout:/) non_co[$1] = 1
    }
    END {
      sub_pin = (pin != "" && pin == mh && seen[pin] && !non_co[pin]) ? pin : ""
      n = split(raw, hs, " ")
      heads = ""
      for (i = 1; i <= n; i++) {
        h = hs[i]
        if (h == "" || is_clone[h] || (sub_pin != "" && h == sub_pin)) continue
        heads = (heads == "" ? h : heads " " h)
      }
      print "H " heads
      for (s in seen) {
        if (is_clone[s] || (sub_pin != "" && s == sub_pin)) continue
        print "T " s
      }
    }
  ')
  cr_heads=$(printf '%s\n' "$cr_out" | sed -n '1s/^H //p')
  cr_tag_cands=$(printf '%s\n' "$cr_out" | sed -n 's/^T //p')
  cr_tags=""
  if [ -n "$cr_tag_cands" ]; then
    cr_tags=$( { printf '%s\n' "$cr_tag_cands" | sed 's/^/C /'; git --git-dir="$cr_c" --work-tree="$cr_c" for-each-ref --format="R %(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)" refs/tags; } | awk '$1=="C"{c[$2]=1;next} $1=="R"&&c[$2]{print $2}' )
  fi
  cr_rc=$(git --git-dir="$cr_c" --work-tree="$cr_c" rev-list --branches $cr_heads $cr_tags --not --remotes)
  [ -n "$cr_rc" ] && commits_out="${commits_out}${cr_rc}${nl}"
  if git --git-dir="$cr_c" --work-tree="$cr_c" rev-parse --verify -q refs/stash >/dev/null; then
    cr_rs=$(git --git-dir="$cr_c" --work-tree="$cr_c" rev-list --walk-reflogs refs/stash)
    if [ -n "$cr_rs" ]; then
      stashes_out="${stashes_out}${cr_rs}${nl}"
    else
      cr_rs=$(git --git-dir="$cr_c" --work-tree="$cr_c" rev-parse refs/stash)
      stashes_out="${stashes_out}${cr_rs}${nl}"
    fi
  fi
}
commits_out=""; stashes_out=""
seen_repos="$nl"; seen_wts="$nl"; repo_list=""; wt_list=""
pending_wts="${top_gd}${tab}${top}${tab}${tab}${nl}"
while [ -n "$pending_wts" ]; do
  entry=${pending_wts%%"$nl"*}
  pending_wts=${pending_wts#*"$nl"}
  [ -n "$entry" ] || continue
  gd=${entry%%"$tab"*}
  rest=${entry#*"$tab"}
  wt=${rest%%"$tab"*}
  rest=${rest#*"$tab"}
  pref=${rest%%"$tab"*}
  pin=${rest#*"$tab"}
  wt_key="${gd}${tab}${wt}"
  case "$seen_wts" in *"$nl$wt_key$nl"*) continue ;; esac
  seen_wts="${seen_wts}${wt_key}${nl}"
  wt_list="${wt_list}${gd}${tab}${wt}${tab}${pref}${nl}"
  c=$(git --git-dir="$gd" rev-parse --git-common-dir)
  case "$c" in /*) ;; *) c="$PWD/$c" ;; esac
  c=$(canon "$c")
  case "$seen_repos" in
    *"$nl$c$nl"*) ;;
    *)
      seen_repos="${seen_repos}${c}${nl}"
      repo_list="${repo_list}${c}${nl}"
      count_repo "$c" "$pin"
      if [ -d "$c/worktrees" ]; then
        for w in "$c"/worktrees/*; do
          [ -d "$w" ] || continue
          w=$(canon "$w")
          if lwt=$(resolve_worktree "$w"); then
            case "$lwt" in
              "$top"/*) lpref="${lwt#"$top"/}/" ;;
              *) lpref="$(basename "$lwt")/" ;;
            esac
            pending_wts="${pending_wts}${w}${tab}${lwt}${tab}${lpref}${tab}${nl}"
          fi
        done
      fi ;;
  esac
  sms=$( { git --git-dir="$gd" --work-tree="$wt" ls-files --stage -z && printf '__OK__\0'; } | tr '\0' '\n' | awk 'BEGIN{b=0;ok=0} $0=="__OK__"{ok=1;next} /^[0-7][0-7][0-7][0-7][0-7][0-7] [0-9a-f]+ [0-3]\t/{if($1=="160000"){sub(/^[^\t]*\t/,"");if(index($0,"\t")>0)b=1;else print};next} $0==""{next} {b=1} END{if(b||!ok)exit 1}')
  if [ -n "$sms" ]; then
    wt_remote=0
    wt_h=$(git --git-dir="$gd" --work-tree="$wt" rev-parse --verify -q HEAD 2>/dev/null || true)
    if [ -n "$wt_h" ]; then
      if [ -n "$pin" ] && [ "$wt_h" = "$pin" ]; then
        wt_remote=1
      elif [ "$(git --git-dir="$gd" --work-tree="$wt" rev-list --count HEAD --not --remotes 2>/dev/null || echo 1)" = "0" ]; then
        wt_remote=1
      fi
    fi
    sm_rem="$sms$nl"
    while [ -n "$sm_rem" ]; do
      sm=${sm_rem%%"$nl"*}
      sm_rem=${sm_rem#*"$nl"}
      [ -n "$sm" ] || continue
      if [ ! -e "$wt/$sm/.git" ]; then
        if [ ! -e "$wt/$sm" ] || { [ -d "$wt/$sm" ] && [ -z "$(ls -A "$wt/$sm")" ]; }; then continue; fi
        exit 1
      fi
      if [ -d "$wt/$sm/.git" ]; then sm_gd=$(canon "$wt/$sm/.git"); elif [ -f "$wt/$sm/.git" ]; then sm_gd=$(resolve_gitdir "$wt/$sm"); else exit 1; fi
      sm_pin=""
      [ "$wt_remote" = "1" ] && sm_pin=$(git --git-dir="$gd" --work-tree="$wt" rev-parse --verify -q "HEAD:$sm" 2>/dev/null || true)
      pending_wts="${pending_wts}${sm_gd}${tab}${wt}/${sm}${tab}${pref}${sm}/${tab}${sm_pin}${nl}"
    done
  fi
done
while [ -n "$repo_list" ]; do
  rc_dir=${repo_list%%"$nl"*}
  repo_list=${repo_list#*"$nl"}
  [ -n "$rc_dir" ] || continue
  mod_roots=""
  [ -d "$rc_dir/modules" ] && mod_roots="${mod_roots}${rc_dir}/modules${nl}"
  if [ -d "$rc_dir/worktrees" ]; then
    for rc_w in "$rc_dir"/worktrees/*; do
      [ -d "$rc_w/modules" ] && mod_roots="${mod_roots}${rc_w}/modules${nl}"
    done
  fi
  while [ -n "$mod_roots" ]; do
    mr=${mod_roots%%"$nl"*}
    mod_roots=${mod_roots#*"$nl"}
    [ -n "$mr" ] || continue
    mods=$(find "$mr" -name HEAD -type f 2>/dev/null || true)
    if [ -n "$mods" ]; then
      m_rem="$mods$nl"
      while [ -n "$m_rem" ]; do
        mh=${m_rem%%"$nl"*}
        m_rem=${m_rem#*"$nl"}
        [ -n "$mh" ] || continue
        md=$(dirname "$mh")
        [ -f "$md/config" ] && [ -d "$md/objects" ] || continue
        md=$(canon "$md")
        case "$seen_repos" in *"$nl$md$nl"*) continue ;; esac
        seen_repos="${seen_repos}${md}${nl}"
        repo_list="${repo_list}${md}${nl}"
        count_repo "$md" ""
      done
    fi
  done
done
extract_paths() {
  tr '\n\0' '\001\n' | awk -v ign="$1" '
    skip { skip = 0; next }
    length($0) < 4 { next }
    {
      x = substr($0, 1, 1); y = substr($0, 2, 1); p = substr($0, 4)
      if (x == "R" || x == "C" || y == "R" || y == "C") skip = 1
      if (ign) {
        if (x == "!" && y == "!" && substr(p, length(p)) != "/") print "./" p
      } else {
        print "./" p
      }
    }
  ' | tr '\n\001' '\0\n'
}
stat_files() {
  if stat -c '%s' . >/dev/null 2>&1; then
    xargs -0 stat -c "${rs}%s${tab}%y${tab}%z${tab}%f${tab}%n" 2>/dev/null || true
  else
    xargs -0 stat -f "${rs}%z${tab}%Fm${tab}%Fc${tab}%Xp${tab}%N" 2>/dev/null || true
  fi
}
printf '%s\0' "$commits_out"
printf '%s\0' "$stashes_out"
wl=$wt_list
wi=0
while [ -n "$wl" ]; do
  entry=${wl%%"$nl"*}
  wl=${wl#*"$nl"}
  [ -n "$entry" ] || continue
  wi=$((wi + 1))
  gd=${entry%%"$tab"*}
  rest=${entry#*"$tab"}
  wt=${rest%%"$tab"*}
  pref=${rest#*"$tab"}
  git --git-dir="$gd" --work-tree="$wt" status --porcelain -z --ignore-submodules=dirty -uall >"$tmp_d/a.$wi"
  printf 'P%s\0' "$pref"
  cat "$tmp_d/a.$wi"
done
printf '!\0'
wl=$wt_list
wi=0
while [ -n "$wl" ]; do
  entry=${wl%%"$nl"*}
  wl=${wl#*"$nl"}
  [ -n "$entry" ] || continue
  wi=$((wi + 1))
  gd=${entry%%"$tab"*}
  rest=${entry#*"$tab"}
  wt=${rest%%"$tab"*}
  pref=${rest#*"$tab"}
  git --git-dir="$gd" --work-tree="$wt" status --porcelain -z --ignore-submodules=dirty --ignored >"$tmp_d/b.$wi"
  printf 'P%s\0' "$pref"
  cat "$tmp_d/b.$wi"
done
printf '@\0'
wl=$wt_list
wi=0
while [ -n "$wl" ]; do
  entry=${wl%%"$nl"*}
  wl=${wl#*"$nl"}
  [ -n "$entry" ] || continue
  wi=$((wi + 1))
  gd=${entry%%"$tab"*}
  rest=${entry#*"$tab"}
  wt=${rest%%"$tab"*}
  pref=${rest#*"$tab"}
  printf 'P%s\0' "$pref"
  ( cd "$wt" && { extract_paths 0 <"$tmp_d/a.$wi"; extract_paths 1 <"$tmp_d/b.$wi"; } | stat_files )
  printf '\0'
done"#;

pub fn unknown(reason: impl Into<String>) -> ProjectChanges {
    ProjectChanges { unknown: Some(reason.into()), ..ProjectChanges::default() }
}

pub fn matches_seen(state: &ProjectChanges, seen: &SeenChanges) -> bool {
    state.matches(seen)
}

pub fn folder_mark(environment: &Environment) -> Option<&str> {
    environment
        .source
        .as_ref()
        .filter(|source| source.folder.is_some())
        .and_then(|source| source.mark.as_deref())
}

/// Inspects a project's volume and returns its local changes (or `unknown` with the real reason).
pub async fn inspect(
    owners: &dyn Owners,
    person: &Client,
    environment: &Environment,
) -> ProjectChanges {
    let Some(volume) = environment.volume.as_deref() else {
        return build_project_changes(Vec::new(), Vec::new(), Vec::new());
    };
    if environment.git.is_some() {
        return inspect_git(person, volume, &environment.volume_path).await;
    }
    let mark = folder_mark(environment);
    match owners
        .inspect_folder_copy(volume, &environment.volume_path, environment.created, mark)
        .await
    {
        Ok(state) => state,
        Err(error) => unknown(cause(&error)),
    }
}

async fn inspect_git(person: &Client, volume: &str, folder: &str) -> ProjectChanges {
    let settings = json!({
        "Image": crate::git::IMAGE,
        "Entrypoint": ["sh", "-c", GIT_STATE_SCRIPT, "sh", folder],
        "Labels": { helper::LABEL: "" },
        "HostConfig": { "Binds": [format!("{volume}:/project:ro")], "NetworkMode": "none" },
    });
    let own = format!("cauldron-git-check-{}", person.random_id(4));
    let created = match person.create_container(&own, "", &settings).await {
        Ok(created) => created,
        Err(error) => return unknown(cause(&error)),
    };
    let id = created.id;
    let raw = async {
        let waited =
            person.wait(&id, "next-exit").await.map_err(|error| cause(&error).to_owned())?;
        person.start(&id).await.map_err(|error| cause(&error).to_owned())?;
        let exit = waited.await.map_err(|error| cause(&error).to_owned())?;
        let mut logs = person
            .logs(&id, false, &LogOptions::default())
            .await
            .map_err(|error| cause(&error).to_owned())?;
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        while let Some(piece) = logs.next().await {
            let (stream, data) = piece.map_err(|error| cause(&error).to_owned())?;
            match stream {
                Stream::Stdout => stdout.extend_from_slice(&data),
                Stream::Stderr => stderr.extend_from_slice(&data),
            }
        }
        if exit.status_code != 0 {
            let err = String::from_utf8_lossy(&stderr).trim().to_owned();
            return Err(if err.is_empty() {
                format!("Git exited with code {}", exit.status_code)
            } else {
                err
            });
        }
        Ok(stdout)
    }
    .await;
    let _ = person.clear(&id).await;
    let stdout = match raw {
        Ok(stdout) => stdout,
        Err(reason) => return unknown(reason),
    };
    let Some(parsed) = parse_git_output(&stdout) else {
        return unknown("Git returned an unexpected answer");
    };
    parsed.into_changes()
}

struct ParsedGit {
    commits: Vec<String>,
    stashes: Vec<String>,
    entries: Vec<(String, bool)>,
    stats: std::collections::HashMap<String, (u64, String)>,
}

impl ParsedGit {
    fn into_changes(self) -> ProjectChanges {
        let meta: Vec<VolumeEntryMeta> = self
            .entries
            .into_iter()
            .map(|(raw, is_ignored_dir)| {
                let display = raw.trim_end_matches('/').to_owned();
                if is_ignored_dir {
                    return VolumeEntryMeta {
                        path: display,
                        is_ignored_dir: true,
                        exists: true,
                        size: 0,
                        modified: 0,
                        mode: 0,
                        hash: None,
                    };
                }
                match self.stats.get(&display) {
                    Some((size, sig)) => VolumeEntryMeta {
                        path: display,
                        is_ignored_dir: false,
                        exists: true,
                        size: *size,
                        modified: 0,
                        mode: 0,
                        hash: Some(sig.clone()),
                    },
                    None => VolumeEntryMeta {
                        path: display,
                        is_ignored_dir: false,
                        exists: false,
                        size: 0,
                        modified: 0,
                        mode: 0,
                        hash: None,
                    },
                }
            })
            .collect();
        build_project_changes(meta, self.commits, self.stashes)
    }
}

/// Parses the NUL-framed output of `GIT_STATE_SCRIPT`.
fn parse_git_output(output: &[u8]) -> Option<ParsedGit> {
    let first_nul = output.iter().position(|&b| b == 0)?;
    let commits_bytes = &output[..first_nul];
    let after_first = &output[first_nul + 1..];
    let second_nul = after_first.iter().position(|&b| b == 0)?;
    let stashes_bytes = &after_first[..second_nul];
    let status_bytes = &after_first[second_nul + 1..];

    let lines = |bytes: &[u8]| -> Vec<String> {
        String::from_utf8_lossy(bytes)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect()
    };
    let commits = lines(commits_bytes);
    let stashes = lines(stashes_bytes);

    let mut entries: Vec<(String, bool)> = Vec::new();
    let mut seen_paths = std::collections::HashSet::<String>::new();
    let mut tokens = status_bytes.split(|&b| b == 0);
    let mut in_ignored = false;
    let mut saw_ignored = false;
    let mut saw_stats = false;
    let mut prefix = String::new();
    while let Some(token) = tokens.next() {
        if token.is_empty() {
            continue;
        }
        if !in_ignored && token == b"!" {
            in_ignored = true;
            saw_ignored = true;
            prefix.clear();
            continue;
        }
        if in_ignored && token == b"@" {
            saw_stats = true;
            break;
        }
        if token[0] == b'P' {
            prefix = String::from_utf8_lossy(&token[1..]).into_owned();
            continue;
        }
        if token.len() < 4 || token[2] != b' ' {
            return None;
        }
        let (x, y) = (token[0], token[1]);
        let rel = String::from_utf8_lossy(&token[3..]);
        let path = if prefix.is_empty() { rel.into_owned() } else { format!("{prefix}{rel}") };
        if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            let _ = tokens.next();
        }
        if !in_ignored {
            if seen_paths.insert(path.clone()) {
                entries.push((path, false));
            }
        } else if x == b'!' && y == b'!' {
            let is_dir = path.ends_with('/');
            if seen_paths.insert(path.clone()) {
                entries.push((path, is_dir));
            }
        }
    }
    if !saw_ignored || !saw_stats {
        return None;
    }

    let mut stats = std::collections::HashMap::<String, (u64, String)>::new();
    while let Some(header) = tokens.next() {
        if header.is_empty() {
            break;
        }
        if header[0] != b'P' {
            return None;
        }
        let pref = String::from_utf8_lossy(&header[1..]);
        let blob = tokens.next()?;
        for record in blob.split(|&b| b == 0x1e).skip(1) {
            let record = record.strip_suffix(b"\n").unwrap_or(record);
            let text = String::from_utf8_lossy(record);
            let mut parts = text.splitn(5, '\t');
            let (Some(size_s), Some(mtime), Some(ctime), Some(mode), Some(raw_path)) =
                (parts.next(), parts.next(), parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            let size = size_s.parse::<u64>().unwrap_or(0);
            let rel = raw_path.strip_prefix("./").unwrap_or(raw_path).trim_end_matches('/');
            let display = if pref.is_empty() { rel.to_owned() } else { format!("{pref}{rel}") };
            stats.insert(display, (size, format!("{size}\t{mtime}\t{ctime}\t{mode}")));
        }
    }
    Some(ParsedGit { commits, stashes, entries, stats })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_commits_stashes_non_ignored_and_collapsed_ignored_entries() {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"abc123\ndef456\n\0");
        raw.extend_from_slice(b"111aaa\n\0");
        raw.extend_from_slice(b"?? src/new.ts\0R  moved.ts\0old.ts\0!\0");
        raw.extend_from_slice(b"?? src/\0!! node_modules/\0!! .env\0@\0P\0\x1e10\t1\t2\t81a4\t./src/new.ts\n\x1e6\t1\t2\t81a4\t./.env\n\0");
        let parsed = parse_git_output(&raw).expect("valid output");
        assert_eq!(parsed.commits, vec!["abc123", "def456"]);
        assert_eq!(parsed.stashes, vec!["111aaa"]);
        assert_eq!(
            parsed.entries,
            vec![
                ("src/new.ts".into(), false),
                ("moved.ts".into(), false),
                ("node_modules/".into(), true),
                (".env".into(), false),
            ]
        );
        assert_eq!(parsed.stats.get("src/new.ts").map(|(s, _)| *s), Some(10));
        assert_eq!(parsed.stats.get(".env").map(|(s, _)| *s), Some(6));
    }

    #[test]
    fn parses_clean_repository_output() {
        let raw = b"\0\0!\0@\0P\0\0";
        let parsed = parse_git_output(raw).expect("valid clean output");
        assert!(parsed.commits.is_empty());
        assert!(parsed.stashes.is_empty());
        assert!(parsed.entries.is_empty());
        assert!(parsed.stats.is_empty());
    }

    #[test]
    fn git_state_script_collapses_ignored_dirs_and_finds_commits_stashes_and_broken_index() {
        use std::fs;
        use std::path::Path;
        use std::process::Command;

        let dir = std::env::temp_dir().join(format!("cauldron-changes-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let origin = dir.join("origin");
        let work = dir.join("work");
        fs::create_dir_all(&origin).unwrap();

        let git = |cwd: &Path, args: &[&str]| {
            let out = Command::new("git").current_dir(cwd).args(args).output().unwrap();
            assert!(
                out.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        let run_script = |cwd: &Path| {
            let script = GIT_STATE_SCRIPT.replace("\"/project$1\"", "\"$1\"");
            Command::new("sh").args(["-c", &script, "sh"]).arg(cwd).output().unwrap()
        };

        git(&origin, &["init", "-q", "-b", "main"]);
        git(&origin, &["config", "user.email", "a@example.com"]);
        git(&origin, &["config", "user.name", "Test"]);
        fs::write(origin.join(".gitignore"), "node_modules/\n.env\n").unwrap();
        fs::write(origin.join("a.txt"), "hello\n").unwrap();
        git(&origin, &["add", ".gitignore", "a.txt"]);
        git(&origin, &["commit", "-q", "-m", "init"]);
        // Server release tag whose commit is on no branch.
        git(&origin, &["checkout", "-q", "-b", "rel"]);
        fs::write(origin.join("rel.txt"), "1\n").unwrap();
        git(&origin, &["add", "rel.txt"]);
        git(&origin, &["commit", "-q", "-m", "rel"]);
        git(&origin, &["tag", "-a", "v1", "-m", "v1"]);
        git(&origin, &["checkout", "-q", "main"]);
        git(&origin, &["branch", "-q", "-D", "rel"]);

        git(&dir, &["clone", "-q", origin.to_str().unwrap(), work.to_str().unwrap()]);
        git(&work, &["config", "user.email", "a@example.com"]);
        git(&work, &["config", "user.name", "Test"]);

        // Fresh clone is clean despite server tag.
        let out = run_script(&work);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let parsed = parse_git_output(&out.stdout).unwrap();
        assert!(
            parsed.commits.is_empty() && parsed.stashes.is_empty() && parsed.entries.is_empty()
        );

        // 205 files inside ignored node_modules/, plus ignored .env, plus untracked src/new.ts.
        fs::create_dir_all(work.join("node_modules/pkg")).unwrap();
        for i in 0..205 {
            fs::write(work.join(format!("node_modules/pkg/f-{i}.js")), "x\n").unwrap();
        }
        fs::write(work.join(".env"), "KEY=1\n").unwrap();
        fs::create_dir_all(work.join("src")).unwrap();
        fs::write(work.join("src/new.ts"), "export const x = 1;\n").unwrap();

        let out = run_script(&work);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let parsed = parse_git_output(&out.stdout).unwrap();
        assert!(parsed.commits.is_empty() && parsed.stashes.is_empty());
        assert_eq!(
            parsed.entries,
            vec![
                ("src/new.ts".into(), false),
                (".env".into(), false),
                ("node_modules/".into(), true),
            ]
        );

        // Stash and local tag-only commit are both reported by hash.
        fs::write(work.join("a.txt"), "stashed\n").unwrap();
        git(&work, &["stash", "push", "-q", "-m", "wip"]);
        git(&work, &["checkout", "-q", "--detach", "HEAD"]);
        fs::write(work.join("tag.txt"), "tag\n").unwrap();
        git(&work, &["add", "tag.txt"]);
        git(&work, &["commit", "-q", "-m", "tag commit"]);
        git(&work, &["tag", "local-tag"]);
        git(&work, &["checkout", "-q", "main"]);

        let out = run_script(&work);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let parsed = parse_git_output(&out.stdout).unwrap();
        assert_eq!(parsed.commits.len(), 1);
        assert_eq!(parsed.stashes.len(), 1);

        // Broken .git/index fails with non-zero exit code.
        fs::write(work.join(".git/index"), b"DIRC\x00\x00").unwrap();
        let out = run_script(&work);
        assert!(!out.status.success(), "broken index must exit non-zero");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn git_state_script_covers_submodules_worktrees_quotes_release_tags_and_20k_ignored() {
        use std::fs;
        use std::path::Path;
        use std::process::Command;
        use std::time::Instant;

        let dir = std::env::temp_dir().join(format!("cauldron-changes-326-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let git = |cwd: &Path, args: &[&str]| -> String {
            let out = Command::new("git")
                .current_dir(cwd)
                .args(["-c", "protocol.file.allow=always"])
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let make = |path: &Path| {
            fs::create_dir_all(path).unwrap();
            git(path, &["init", "-q", "-b", "main"]);
            git(path, &["config", "user.email", "a@example.com"]);
            git(path, &["config", "user.name", "Test"]);
            fs::write(path.join("one"), "one\n").unwrap();
            git(path, &["add", "one"]);
            git(path, &["commit", "-q", "-m", "one"]);
        };
        let run_script = |cwd: &Path| {
            let script = GIT_STATE_SCRIPT.replace("\"/project$1\"", "\"$1\"");
            Command::new("sh").args(["-c", &script, "sh"]).arg(cwd).output().unwrap()
        };
        let parse_ok = |cwd: &Path| -> ParsedGit {
            let out = run_script(cwd);
            assert!(
                out.status.success(),
                "script failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            parse_git_output(&out.stdout).expect("valid NUL-framed output")
        };

        let lib = dir.join("lib");
        make(&lib);

        // 1. Submodule with quotation mark in name: changed file, stash, non-ASCII, and fail-closed.
        let o_quote = dir.join("o-quote");
        make(&o_quote);
        git(&o_quote, &["submodule", "add", "-q", lib.to_str().unwrap(), "we\"ird"]);
        git(&o_quote, &["commit", "-q", "-m", "add weird"]);
        let w_quote = dir.join("w-quote");
        git(
            &dir,
            &[
                "clone",
                "-q",
                "--recurse-submodules",
                o_quote.to_str().unwrap(),
                w_quote.to_str().unwrap(),
            ],
        );
        git(&w_quote.join("we\"ird"), &["config", "user.email", "a@example.com"]);
        git(&w_quote.join("we\"ird"), &["config", "user.name", "Test"]);

        fs::write(w_quote.join("we\"ird/one"), "changed\n").unwrap();
        let parsed = parse_ok(&w_quote);
        assert_eq!(parsed.entries, vec![("we\"ird/one".into(), false)]);
        git(&w_quote.join("we\"ird"), &["stash", "push", "-q", "-m", "weird stash"]);
        let parsed = parse_ok(&w_quote);
        assert_eq!(parsed.stashes.len(), 1);
        assert!(parsed.entries.is_empty());
        git(&w_quote.join("we\"ird"), &["update-ref", "-d", "refs/stash"]);

        fs::write(w_quote.join("ü b.txt"), "u\n").unwrap();
        fs::write(w_quote.join("we\"ird/é a.txt"), "e\n").unwrap();
        let mut names: Vec<String> =
            parse_ok(&w_quote).entries.into_iter().map(|(p, _)| p).collect();
        names.sort();
        assert_eq!(names, vec!["we\"ird/é a.txt", "ü b.txt"]);
        fs::remove_file(w_quote.join("ü b.txt")).unwrap();
        fs::remove_file(w_quote.join("we\"ird/é a.txt")).unwrap();

        let saved_dot_git = fs::read_to_string(w_quote.join("we\"ird/.git")).unwrap();
        fs::remove_file(w_quote.join("we\"ird/.git")).unwrap();
        assert!(
            !run_script(&w_quote).status.success(),
            "non-empty submodule without .git must fail closed"
        );
        let fake_dir = dir.join("unrelated-dir");
        fs::create_dir_all(&fake_dir).unwrap();
        fs::write(w_quote.join("we\"ird/.git"), format!("gitdir: {}\n", fake_dir.display()))
            .unwrap();
        assert!(
            !run_script(&w_quote).status.success(),
            "submodule .git pointing to unrelated dir must fail closed"
        );
        fs::write(w_quote.join("we\"ird/.git"), saved_dot_git).unwrap();

        // Broken submodule index fails closed.
        let sub_index = w_quote.join(".git/modules/we\"ird/index");
        let saved_index = fs::read(&sub_index).unwrap();
        fs::write(&sub_index, b"DIRC\x00\x00").unwrap();
        assert!(!run_script(&w_quote).status.success(), "broken submodule index must fail closed");
        fs::write(&sub_index, saved_index).unwrap();

        // 2. Clean clone whose submodule stands at a release tag on no branch (normal + shallow = 0; without reflog = 1).
        let lib_rel = dir.join("lib-rel");
        make(&lib_rel);
        git(&lib_rel, &["checkout", "-q", "-b", "rel"]);
        fs::write(lib_rel.join("r"), "r\n").unwrap();
        git(&lib_rel, &["add", "r"]);
        git(&lib_rel, &["commit", "-q", "-m", "rel"]);
        git(&lib_rel, &["tag", "v1"]);
        git(&lib_rel, &["checkout", "-q", "main"]);
        let o_rel = dir.join("o-rel");
        make(&o_rel);
        git(&o_rel, &["submodule", "add", "-q", lib_rel.to_str().unwrap(), "sub"]);
        git(&o_rel.join("sub"), &["checkout", "-q", "v1"]);
        git(&o_rel, &["add", "sub"]);
        git(&o_rel, &["commit", "-q", "-m", "pin v1"]);
        git(&lib_rel, &["branch", "-q", "-D", "rel"]);

        let w_rel = dir.join("w-rel");
        git(
            &dir,
            &[
                "clone",
                "-q",
                "--recurse-submodules",
                o_rel.to_str().unwrap(),
                w_rel.to_str().unwrap(),
            ],
        );
        let parsed = parse_ok(&w_rel);
        assert!(
            parsed.commits.is_empty() && parsed.stashes.is_empty() && parsed.entries.is_empty()
        );

        let w_rel_shallow = dir.join("w-rel-shallow");
        git(
            &dir,
            &[
                "clone",
                "-q",
                "--recurse-submodules",
                "--shallow-submodules",
                &format!("file://{}", o_rel.display()),
                w_rel_shallow.to_str().unwrap(),
            ],
        );
        let parsed = parse_ok(&w_rel_shallow);
        assert!(
            parsed.commits.is_empty() && parsed.stashes.is_empty() && parsed.entries.is_empty()
        );

        fs::remove_file(w_rel.join(".git/modules/sub/logs/HEAD")).unwrap();
        assert_eq!(parse_ok(&w_rel).commits.len(), 1);

        // 3. Commit made in a linked worktree that is then removed (destroying its reflog) still counts when checked out or tagged.
        let o_wt = dir.join("o-wt");
        make(&o_wt);
        let w_wt = dir.join("w-wt");
        git(&dir, &["clone", "-q", o_wt.to_str().unwrap(), w_wt.to_str().unwrap()]);
        git(&w_wt, &["config", "user.email", "a@example.com"]);
        git(&w_wt, &["config", "user.name", "Test"]);
        let wt_gone = w_wt.join("wt");
        git(&w_wt, &["worktree", "add", "-q", "--detach", wt_gone.to_str().unwrap()]);
        fs::write(wt_gone.join("work.txt"), "work of an agent\n").unwrap();
        git(&wt_gone, &["add", "work.txt"]);
        git(&wt_gone, &["commit", "-q", "-m", "work of an agent"]);
        let agent_commit = git(&wt_gone, &["rev-parse", "HEAD"]).trim().to_owned();
        git(&w_wt, &["worktree", "remove", "--force", wt_gone.to_str().unwrap()]);
        git(&w_wt, &["checkout", "-q", &agent_commit]);
        assert_eq!(parse_ok(&w_wt).commits.len(), 1);
        git(&w_wt, &["tag", "mine"]);
        git(&w_wt, &["checkout", "-q", "main"]);
        assert_eq!(parse_ok(&w_wt).commits.len(), 1);

        // Unpushed submodule commit still counts even after the parent commit pointing to it is pushed.
        let o_sub_push = dir.join("o-sub-push");
        make(&o_sub_push);
        git(&o_sub_push, &["submodule", "add", "-q", lib.to_str().unwrap(), "sub"]);
        git(&o_sub_push, &["commit", "-q", "-m", "add sub"]);
        let w_sub_push = dir.join("w-sub-push");
        git(
            &dir,
            &[
                "clone",
                "-q",
                "--recurse-submodules",
                o_sub_push.to_str().unwrap(),
                w_sub_push.to_str().unwrap(),
            ],
        );
        git(&w_sub_push, &["config", "user.email", "a@example.com"]);
        git(&w_sub_push, &["config", "user.name", "Test"]);
        git(&w_sub_push.join("sub"), &["config", "user.email", "a@example.com"]);
        git(&w_sub_push.join("sub"), &["config", "user.name", "Test"]);
        git(&w_sub_push.join("sub"), &["checkout", "-q", "--detach"]);
        fs::write(w_sub_push.join("sub/local.txt"), "local\n").unwrap();
        git(&w_sub_push.join("sub"), &["add", "local.txt"]);
        git(&w_sub_push.join("sub"), &["commit", "-q", "-m", "unpushed submodule commit"]);
        git(&w_sub_push, &["add", "sub"]);
        git(&w_sub_push, &["commit", "-q", "-m", "point to local submodule commit"]);
        git(&w_sub_push, &["push", "-q", "origin", "HEAD:refs/heads/pushed"]);
        git(&w_sub_push, &["fetch", "-q"]);
        assert_eq!(parse_ok(&w_sub_push).commits.len(), 1);

        // 4. Stash in a submodule of a linked worktree after switching away (.git/worktrees/wt/modules/sub).
        let o_wt_sub = dir.join("o-wt-sub");
        make(&o_wt_sub);
        let w_wt_sub = dir.join("w-wt-sub");
        git(&dir, &["clone", "-q", o_wt_sub.to_str().unwrap(), w_wt_sub.to_str().unwrap()]);
        git(&w_wt_sub, &["config", "user.email", "a@example.com"]);
        git(&w_wt_sub, &["config", "user.name", "Test"]);
        let wt_sub = w_wt_sub.join("wt");
        git(&w_wt_sub, &["worktree", "add", "-q", wt_sub.to_str().unwrap(), "-b", "other"]);
        git(&wt_sub, &["submodule", "add", "-q", lib.to_str().unwrap(), "sub"]);
        git(&wt_sub, &["commit", "-q", "-m", "add sub in wt"]);
        git(&wt_sub.join("sub"), &["config", "user.email", "a@example.com"]);
        git(&wt_sub.join("sub"), &["config", "user.name", "Test"]);
        fs::write(wt_sub.join("sub/one"), "stashed\n").unwrap();
        git(&wt_sub.join("sub"), &["stash", "push", "-q", "-m", "wt sub stash"]);
        git(&wt_sub, &["checkout", "-q", "-f", "--detach", "main"]);
        let _ = fs::remove_dir_all(wt_sub.join("sub"));
        assert_eq!(parse_ok(&w_wt_sub).stashes.len(), 1);

        // 5. Stash in a submodule at third/worktrees/lib after switching away.
        let o_named = dir.join("o-named");
        make(&o_named);
        let w_named = dir.join("w-named");
        git(&dir, &["clone", "-q", o_named.to_str().unwrap(), w_named.to_str().unwrap()]);
        git(&w_named, &["config", "user.email", "a@example.com"]);
        git(&w_named, &["config", "user.name", "Test"]);
        git(&w_named, &["checkout", "-q", "-b", "with-sub"]);
        git(&w_named, &["submodule", "add", "-q", lib.to_str().unwrap(), "third/worktrees/lib"]);
        git(&w_named, &["commit", "-q", "-m", "add third/worktrees/lib"]);
        git(&w_named.join("third/worktrees/lib"), &["config", "user.email", "a@example.com"]);
        git(&w_named.join("third/worktrees/lib"), &["config", "user.name", "Test"]);
        fs::write(w_named.join("third/worktrees/lib/one"), "stashed\n").unwrap();
        git(&w_named.join("third/worktrees/lib"), &["stash", "push", "-q", "-m", "named stash"]);
        git(&w_named, &["checkout", "-q", "-f", "main"]);
        let _ = fs::remove_dir_all(w_named.join("third"));
        assert_eq!(parse_ok(&w_named).stashes.len(), 1);

        // 6. Unrelated folder at an old linked worktree path is ignored (no false deleted files).
        let o_fake = dir.join("o-fake");
        make(&o_fake);
        let w_fake = dir.join("w-fake");
        git(&dir, &["clone", "-q", o_fake.to_str().unwrap(), w_fake.to_str().unwrap()]);
        let old_wt = dir.join("occupied-wt");
        git(&w_fake, &["worktree", "add", "-q", "--detach", old_wt.to_str().unwrap()]);
        fs::remove_dir_all(&old_wt).unwrap();
        fs::create_dir_all(&old_wt).unwrap();
        let parsed = parse_ok(&w_fake);
        assert!(
            parsed.commits.is_empty() && parsed.stashes.is_empty() && parsed.entries.is_empty()
        );

        // 7. 5,000 ignored files collapse to a single node_modules/ entry well under 3 s.
        let o_big = dir.join("o-big");
        make(&o_big);
        fs::write(o_big.join(".gitignore"), "node_modules/\n").unwrap();
        git(&o_big, &["add", ".gitignore"]);
        git(&o_big, &["commit", "-q", "-m", "ignore"]);
        let w_big = dir.join("w-big");
        git(&dir, &["clone", "-q", o_big.to_str().unwrap(), w_big.to_str().unwrap()]);
        for i in 0..25 {
            let sub = w_big.join(format!("node_modules/pkg-{i}/dist"));
            fs::create_dir_all(&sub).unwrap();
            for j in 0..200 {
                fs::write(sub.join(format!("f-{j}.js")), "").unwrap();
            }
        }
        let started = Instant::now();
        let parsed = parse_ok(&w_big);
        let elapsed = started.elapsed();
        assert!(parsed.commits.is_empty() && parsed.stashes.is_empty());
        assert_eq!(parsed.entries, vec![("node_modules/".into(), true)]);
        assert!(
            elapsed.as_secs_f64() < 3.0,
            "5,000 ignored files took {:.2}s",
            elapsed.as_secs_f64()
        );

        // 8. 3,000 non-ignored new files are statted in one batch well under 2 s, and a same-size
        // edit with a restored old mtime still changes all_sum via ctime (%z/%Fc).
        let o_many = dir.join("o-many");
        make(&o_many);
        let w_many = dir.join("w-many");
        git(&dir, &["clone", "-q", o_many.to_str().unwrap(), w_many.to_str().unwrap()]);
        fs::create_dir_all(w_many.join("out")).unwrap();
        for i in 0..3000 {
            fs::write(w_many.join(format!("out/f{i}")), format!("{i}\n")).unwrap();
        }
        let started = Instant::now();
        let parsed = parse_ok(&w_many);
        let elapsed = started.elapsed();
        assert_eq!(parsed.entries.len(), 3000);
        assert_eq!(parsed.stats.len(), 3000);
        assert!(elapsed.as_secs_f64() < 2.0, "3,000 new files took {:.2}s", elapsed.as_secs_f64());
        let first_changes = parsed.into_changes();
        let edited = w_many.join("out/f0");
        fs::write(&edited, "9\n").unwrap();
        let second_changes = parse_ok(&w_many).into_changes();
        assert_eq!(first_changes.names_sum, second_changes.names_sum);
        assert_ne!(first_changes.all_sum, second_changes.all_sum);

        let _ = fs::remove_dir_all(&dir);
    }
}
