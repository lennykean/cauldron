//! Makes one image with the tools for everything that a project is written in.
//!
//! What a Dockerfile installs before the files of the project come in is what somebody needs who
//! works on the project. If there are several languages, the official images of all of them have the
//! same system below, so one can be put on top of another.

use super::{Base, Language, Recipe};
use std::collections::BTreeMap;
use wci_dockerfile::Dockerfile;
use wci_dockerfile::instruction::{Instruction, Kind, Stage};
use wci_dockerfile::plan::Options;
use wci_dockerfile::planner::Planner;

/// `--build-arg`
type Args = BTreeMap<String, String>;

/// Many tools leave out what only developers need if a variable has this value.
const PRODUCTION: &str = "production";

/// Images of distributions. They have a shell, and a Dockerfile adds the tools.
const DISTRIBUTIONS: [&str; 9] = [
    "alpine",
    "almalinux",
    "archlinux",
    "buildpack-deps",
    "debian",
    "fedora",
    "rockylinux",
    "ubuntu",
    "amazonlinux",
];

/// Images that build programs of a language, besides those that [`Language`] knows.
const BUILDERS: [&str; 6] = ["gcc", "gradle", "maven", "openjdk", "swift", "uv"];

/// Copies shared libraries that copied programs need (`ldd`) or name in their binary text
/// (`dlopen`) and this image lacks, into a dedicated folder searched last by the dynamic loader.
/// The source image is mounted at `/from`, and the copied tool paths are passed in `"$@"`.
const COPY_LIBRARIES: &str = r#"set -e
PATH="$PATH:/usr/sbin:/sbin"
DEST=/usr/local/lib/cauldron-copied
is_musl() {
    for loader in "$1"/lib/ld-musl-*.so.1; do
        if [ -e "$loader" ]; then return 0; fi
    done
    return 1
}
is_core_lib() {
    case "$1" in
        ld-linux*|ld-*.so*|ld-musl*|libc.musl*|libc.so*|libm.so*|libmvec.so*|libdl.so*|librt.so*|libpthread.so*|libresolv.so*|libnss_*|libanl.so*|libnsl.so*|libutil.so*|libBrokenLocale.so*|libthread_db.so*|libpcprofile.so*|libmemusage.so*|libc_malloc_debug.so*) return 0 ;;
    esac
    return 1
}
# Libraries built for another C library cannot run here.
musl=0
if is_musl ""; then
    if ! is_musl /from; then exit 0; fi
    musl=1
elif is_musl /from; then
    exit 0
fi
resolve_from() {
    p="$1"
    i=0
    while [ "$i" -lt 16 ]; do
        case "$p" in
            /lib/*)
                if [ -L /from/lib ]; then
                    t=$(readlink /from/lib)
                    case "$t" in /*) p="$t${p#/lib}" ;; esac
                fi
                ;;
            /lib64/*)
                if [ -L /from/lib64 ]; then
                    t=$(readlink /from/lib64)
                    case "$t" in /*) p="$t${p#/lib64}" ;; esac
                fi
                ;;
        esac
        if [ ! -L "/from$p" ]; then break; fi
        t=$(readlink "/from$p")
        case "$t" in
            /*) p="$t" ;;
            *) p="${p%/*}/$t" ;;
        esac
        i=$((i + 1))
    done
    if [ -f "/from$p" ]; then printf '%s\n' "$p"; fi
}
add_dir() {
    if [ ! -d "$1" ]; then return 0; fi
    if [ -L "$1" ]; then
        case $(readlink "$1") in /*) return 0 ;; esac
    fi
    printf '%s\n' "$1"
}
register_dest() {
    if [ "$musl" = 1 ]; then
        if [ ! -d "$DEST" ]; then return 0; fi
        for loader in /lib/ld-musl-*.so.1; do
            if [ ! -e "$loader" ]; then continue; fi
            arch=${loader#/lib/ld-musl-}
            arch=${arch%.so.1}
            path_file="/etc/ld-musl-$arch.path"
            if [ ! -f "$path_file" ]; then
                printf '/lib\n/usr/local/lib\n/usr/lib\n' > "$path_file"
            fi
            if ! grep -qsFx "$DEST" "$path_file"; then
                _nl_last=""
                while IFS= read -r _nl_last; do :; done < "$path_file"
                if [ -n "$_nl_last" ]; then printf '\n' >> "$path_file"; fi
                printf '%s\n' "$DEST" >> "$path_file"
            fi
        done
    else
        if [ -d "$DEST" ]; then
            if [ -d /etc/ld.so.conf.d ] && grep -qs 'ld\.so\.conf\.d' /etc/ld.so.conf 2>/dev/null; then
                {
                    for d in /lib64 /usr/lib64 /lib /usr/lib; do
                        if [ -d "$d" ]; then printf '%s\n' "$d"; fi
                    done
                    printf '%s\n' "$DEST"
                } > /etc/ld.so.conf.d/zzz-cauldron-copied.conf
            elif [ -f /etc/ld.so.conf ]; then
                if ! grep -qsFx "$DEST" /etc/ld.so.conf; then
                    _nl_last=""
                    while IFS= read -r _nl_last; do :; done < /etc/ld.so.conf
                    if [ -n "$_nl_last" ]; then printf '\n' >> /etc/ld.so.conf; fi
                    {
                        for d in /lib64 /usr/lib64 /lib /usr/lib; do
                            if [ -d "$d" ]; then printf '%s\n' "$d"; fi
                        done
                        printf '%s\n' "$DEST"
                    } >> /etc/ld.so.conf
                fi
            fi
        else
            rm -f /etc/ld.so.conf.d/zzz-cauldron-copied.conf
        fi
        if command -v ldconfig >/dev/null 2>&1; then ldconfig; fi
    fi
}
prune_incompatible() {
    if [ "$musl" = 1 ] || [ ! -d "$DEST" ]; then return 0; fi
    while :; do
        files=""
        count=0
        for f in "$DEST"/*; do
            if [ ! -f "$f" ] || [ -L "$f" ]; then continue; fi
            files="${files}${files:+
}$f"
            count=$((count + 1))
        done
        if [ "$count" = 0 ]; then break; fi
        (IFS='
'; set -f; ldd $files 2>&1 || true) | awk -v dest="$DEST/" -v single="$files" -v count="$count" -v df="$work/dropped" '
            BEGIN {
                while ((getline line < df) > 0) dropped[line] = 1
                close(df)
                if (count == 1) cur = single
            }
            /^[^[:space:]].*:$/ {
                cur = substr($0, 1, length($0) - 1)
                next
            }
            /version .* not found/ {
                target = cur
                if (index($0, "(required by ") > 0) {
                    req = $0
                    sub(/^.*\(required by /, "", req)
                    sub(/\).*$/, "", req)
                    if (index(req, dest) == 1) target = req
                }
                if (target != "" && !(target in bad)) {
                    bad[target] = "incompatible with base C library"
                    print target "\t" bad[target]
                }
                next
            }
            cur != "" && / => not found$/ {
                dep = $1
                if ((dep in dropped) && !(cur in bad)) {
                    bad[cur] = "depends on skipped " dep
                    print cur "\t" bad[cur]
                }
            }
        ' > "$work/bad"
        if [ ! -s "$work/bad" ]; then break; fi
        while IFS='	' read -r f why; do
            base=${f##*/}
            printf 'cauldron: skipped %s (%s)\n' "$base" "$why" >&2
            printf '%s\n' "$base" >> "$work/dropped"
            rm -f "$f"
            for link in "$DEST"/*; do
                if [ -L "$link" ] && [ "$(readlink "$link")" = "$base" ]; then
                    printf '%s\n' "${link##*/}" >> "$work/dropped"
                    rm -f "$link"
                fi
            done
        done < "$work/bad"
        rmdir "$DEST" 2>/dev/null || true
        register_dest
    done
}
elf_files() {
    find "$@" -type f \( -name '*.so*' -o -perm -100 \) -exec \
        sh -c 'LC_ALL=C awk '\''FNR == 1 { if (substr($0, 1, 4) == "\177ELF") print FILENAME; nextfile }'\'' "$@"' _ {} + 2>/dev/null || true
}
copy_one() {
    name=$1
    rel=$2
    if is_core_lib "$name"; then return 0; fi
    printf '%s\n' "$name" >> "$work/copied" || exit 1
    real=$(resolve_from "$rel")
    if [ -z "$real" ]; then return 0; fi
    base=${real##*/}
    mkdir -p "$DEST" || exit 1
    if [ ! -e "$DEST/$base" ]; then
        cp "/from$real" "$DEST/$base" || { rm -f "$DEST/$base"; exit 1; }
        new_files="${new_files}${new_files:+
}$DEST/$base"
        added=1
    fi
    if [ "$base" != "$name" ] && [ ! -e "$DEST/$name" ]; then
        ln -sf "$base" "$DEST/$name" || exit 1
        added=1
    fi
}
ldd_list() {
    if [ -z "$1" ]; then return 0; fi
    if [ "$musl" = 1 ]; then
        printf '%s\n' "$1" | while IFS= read -r elf; do
            ldd "$elf" 2>&1 || true
        done
    else
        (IFS='
'; set -f; ldd $1 2>&1 || true)
    fi
}
missing_from_ldd() {
    sed -n \
        -e 's/^[[:space:]]*\([^[:space:]]*\) => not found$/\1/p' \
        -e 's/^Error loading shared library \([^:]*\):.*/\1/p' | sort -u
}
find_in_from() {
    rel=$(awk -v want="$1" '$1 == want { print $2; exit }' "$work/fromlibs")
    if [ -n "$rel" ]; then
        printf '%s\n' "$rel"
        return 0
    fi
    while IFS= read -r root; do
        found=$(find "$root" -name "$1" \( -type f -o -type l \) 2>/dev/null | head -n 1 || true)
        if [ -n "$found" ]; then
            printf '%s\n' "${found#/from}"
            return 0
        fi
    done < "$work/from_dirs"
}
scan_and_copy() {
    new_files=""
    added=0
    if [ -z "$1" ] || [ ! -s "$work/fromlibs" ]; then return 0; fi
    (IFS='
'; set -f; LC_ALL=C grep -a -o -E 'lib[A-Za-z0-9_+.-]+\.so(\.[0-9]+)*' $1 2>/dev/null || true) \
        | sed 's/^.*://' | sort -u > "$work/named"
    if [ ! -s "$work/named" ]; then return 0; fi
    awk -v f1="$work/syslibs" -v f2="$work/named" -v f3="$work/copied" '
        FILENAME == f1 {
            have[$1] = 1
            base = $1; sub(/\.so\..*$/, ".so", base)
            have_base[base] = 1
            next
        }
        FILENAME == f2 {
            wanted[$1] = 1
            next
        }
        FILENAME == f3 {
            seen[$1] = 1
            next
        }
        {
            name = $1; rel = $2
            base = name; sub(/\.so\..*$/, ".so", base)
            if (name in wanted) {
                if (!(name in have) && !(name in seen)) { seen[name] = 1; print name, rel }
            } else if ((base in wanted) && !(base in have_base) && !(name in have)) {
                if (!(name in seen)) { seen[name] = 1; print name, rel }
            }
        }
    ' "$work/syslibs" "$work/named" "$work/copied" "$work/fromlibs" > "$work/todo"
    if [ ! -s "$work/todo" ]; then return 0; fi
    while IFS=' ' read -r name rel; do
        copy_one "$name" "$rel"
    done < "$work/todo"
}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
: > "$work/copied"
: > "$work/dropped"
# Collect real library directories inside /from.
{
    for dir in /from/usr/local/lib /from/usr/lib /from/usr/lib64 /from/usr/lib/*-linux-gnu* \
               /from/lib /from/lib64 /from/lib/*-linux-gnu*; do
        add_dir "$dir"
    done
    if [ "$musl" = 1 ]; then
        for path_file in /from/etc/ld-musl-*.path; do
            if [ ! -f "$path_file" ]; then continue; fi
            while IFS= read -r line || [ -n "$line" ]; do
                for entry in $(printf '%s\n' "$line" | tr ':' ' '); do
                    case "$entry" in /*) add_dir "/from$entry" ;; esac
                done
            done < "$path_file"
        done
    else
        for conf in /from/etc/ld.so.conf /from/etc/ld.so.conf.d/*.conf; do
            if [ ! -f "$conf" ]; then continue; fi
            while IFS= read -r line || [ -n "$line" ]; do
                line=${line%%#*}
                line=${line%%[[:space:]]*}
                case "$line" in /*) add_dir "/from$line" ;; esac
            done < "$conf"
        done
    fi
} | sort -u > "$work/from_dirs"
if [ ! -s "$work/from_dirs" ]; then exit 0; fi
# Index available libraries in /from once: "<name> <path_without_/from>".
# Top-level entries come first so they win over subdirectory copies.
{
    while IFS= read -r dir; do
        for entry in "$dir"/lib*.so*; do
            if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
            rel=${entry#/from}
            printf '%s %s\n' "${entry##*/}" "$rel"
        done
    done < "$work/from_dirs"
    while IFS= read -r dir; do
        for entry in "$dir"/*/lib*.so*; do
            if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
            rel=${entry#/from}
            printf '%s %s\n' "${entry##*/}" "$rel"
        done
    done < "$work/from_dirs"
} > "$work/fromlibs"
# Index libraries the base image already has (never shadowing them).
if [ "$musl" = 0 ] && command -v ldconfig >/dev/null 2>&1; then
    ldconfig -p 2>/dev/null | sed -n 's/^[[:space:]]*\([^[:space:]]*\) .*/\1/p' > "$work/syslibs"
    if [ ! -s "$work/syslibs" ]; then
        ldconfig 2>/dev/null || true
        ldconfig -p 2>/dev/null | sed -n 's/^[[:space:]]*\([^[:space:]]*\) .*/\1/p' > "$work/syslibs"
    fi
else
    {
        for dir in /lib /usr/local/lib /usr/lib /lib64 /usr/lib64; do
            if [ ! -d "$dir" ]; then continue; fi
            for entry in "$dir"/lib*.so*; do
                if [ -e "$entry" ] || [ -L "$entry" ]; then printf '%s\n' "${entry##*/}"; fi
            done
        done
        for path_file in /etc/ld-musl-*.path; do
            if [ ! -f "$path_file" ]; then continue; fi
            while IFS= read -r line || [ -n "$line" ]; do
                for dir in $(printf '%s\n' "$line" | tr ':' ' '); do
                    if [ ! -d "$dir" ]; then continue; fi
                    for entry in "$dir"/lib*.so*; do
                        if [ -e "$entry" ] || [ -L "$entry" ]; then printf '%s\n' "${entry##*/}"; fi
                    done
                done
            done < "$path_file"
        done
    } | sort -u > "$work/syslibs"
fi
follow_fast() {
    for round in 1 2 3 4 5; do
        kept=""
        for f in $new_files; do
            if [ -f "$f" ]; then
                kept="${kept}${kept:+
}$f"
            fi
        done
        scan_and_copy "$kept"
        if [ "$added" != 1 ]; then break; fi
        register_dest
        prune_incompatible
    done
}
# 1. Scan copied ELF files once for needed and dlopen-named libraries missing from the base image.
copied_elfs=$(elf_files "$@")
scan_and_copy "$copied_elfs"
if [ "$added" = 1 ]; then
    register_dest
    prune_incompatible
    # 2. Follow transitive dependencies across newly copied libraries only.
    follow_fast
elif [ -d "$DEST" ]; then
    register_dest
fi
# 3. Recover any DT_NEEDED library missed by the fast index (deeper paths or non-lib names)
# and never stay silent when ldd still misses a library from /from or hits a newer symbol version.
if [ -n "$copied_elfs" ]; then
    ldd_list "$copied_elfs" > "$work/ldd_out"
    for round in 1 2 3 4 5; do
        missing_from_ldd < "$work/ldd_out" > "$work/missing"
        if [ ! -s "$work/missing" ]; then break; fi
        new_files=""
        added=0
        while IFS= read -r name; do
            if is_core_lib "$name"; then continue; fi
            if grep -qsFx "$name" "$work/dropped" || grep -qsFx "$name" "$work/copied"; then continue; fi
            rel=$(find_in_from "$name")
            if [ -z "$rel" ]; then continue; fi
            copy_one "$name" "$rel"
        done < "$work/missing"
        if [ "$added" != 1 ]; then break; fi
        register_dest
        prune_incompatible
        follow_fast
        ldd_list "$copied_elfs" > "$work/ldd_out"
    done
    missing_from_ldd < "$work/ldd_out" | while IFS= read -r name; do
        if [ -n "$(find_in_from "$name")" ]; then
            printf 'cauldron: still missing %s (present in source image)\n' "$name" >&2
        fi
    done
    if [ "$musl" = 0 ]; then
        awk '/version .* not found/ && !seen[$0]++ { print }' "$work/ldd_out" >&2
    fi
fi
"#;

fn copy_libraries(image: &str, paths: &[&str], after_copy: Option<&str>) -> String {
    let paths = paths.join(" ");
    let after = after_copy.unwrap_or("");
    format!(
        "RUN --mount=from={image},target=/from <<'EOF'\nset -- {paths}\n{COPY_LIBRARIES}{after}EOF\n"
    )
}

/// An image to work in, and what it needs besides.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tools {
    /// Not there if the image is the one of a distribution.
    pub language: Option<Language>,
    /// As people write it.
    pub image: String,
    /// How to make it. Not there if the image is as good.
    dockerfile: Option<String>,
    args: Args,
}

impl Tools {
    pub fn new(language: Language, image: String) -> Tools {
        Tools { language: Some(language), image, dockerfile: None, args: Args::new() }
    }

    fn is_alpine(&self) -> bool {
        self.image.contains("alpine") || repository(&self.image).ends_with("composer")
    }
}

/// One image with all of them. Nothing if there are none.
pub fn together(mut all: Vec<Tools>) -> Option<Base> {
    // Programs for Alpine do not run anywhere else, and the other way around.
    if all.len() > 1 {
        all.retain(|tools| tools.language.is_some() || !tools.is_alpine());
    }
    // What a Dockerfile installs into a distribution cannot be copied.
    all.sort_by_key(|tools| tools.language.map_or(0, |language| language.rank() + 1));
    let mut all = all.into_iter();
    let mut first = all.next()?;
    let others: Vec<(Language, String)> = all
        .filter_map(|tools| Some((tools.language?, tools.image)))
        .map(|(language, image)| (language, language.similar_image(&image)))
        .collect();
    if let Some(language) = first.language.filter(|_| first.is_alpine() && !others.is_empty()) {
        first = Tools::new(language, language.similar_image(&first.image));
    }
    let own_tool = first.language.and_then(|language| language.tool);
    let own_tool = own_tool.filter(|(image, _)| repository(image) != repository(&first.image));
    if first.dockerfile.is_none() && others.is_empty() && own_tool.is_none() {
        return Some(Base::Image(first.image));
    }
    let mut images = vec![first.image.clone()];
    let mut text = first.dockerfile.unwrap_or_else(|| format!("FROM {}\n", first.image));
    let copy = |image: &str, path: &str| format!("COPY --from={image} {path} {path}\n");
    text.extend(own_tool.map(|(image, path)| copy(image, path)));
    for (language, image) in others {
        text.extend(language.parts.paths.iter().map(|path| copy(&image, path)));
        text.extend(language.tool.map(|(image, path)| copy(image, path)));
        text += &copy_libraries(&image, language.parts.paths, language.parts.after_copy);
        text.extend(language.parts.variables.iter().map(|variable| format!("ENV {variable}\n")));
        text.extend(language.parts.programs.map(|path| format!("ENV PATH={path}:$PATH\n")));
        images.push(image);
    }
    Some(Base::Build(Recipe { dockerfile: text, args: first.args, images }))
}

/// Whether an image has what somebody needs in a container to work in.
fn can_work_in(image: &str) -> bool {
    let name = repository(image);
    let name = name.rsplit('/').next().unwrap_or(name);
    Language::of_image(image).is_some() || DISTRIBUTIONS.contains(&name) || BUILDERS.contains(&name)
}

/// An image without its tag and its digest.
pub fn repository(image: &str) -> &str {
    let image = image.split('@').next().unwrap_or(image);
    match image.rsplit_once(':') {
        // `localhost:5000/node` has no tag.
        Some((name, tag)) if !tag.contains('/') => name,
        _ => image,
    }
}

/// The tools of a stage, or of the first one. Nothing if nobody can read the Dockerfile, or if
/// nobody can work in its image.
pub fn of_dockerfile(text: &str, target: Option<&str>, args: &Args) -> Option<Tools> {
    let dockerfile = Dockerfile::parse(text).ok()?;
    let stages = chain(&dockerfile.stages, target)?;
    let lines: Vec<&str> = text.lines().collect();
    let written = |it: &Instruction| {
        lines.get(it.lines.first - 1..it.lines.last).unwrap_or_default().join("\n")
    };
    let mut parts = Vec::new();
    if dockerfile.escape != '\\' {
        parts.push(format!("# escape={}", dockerfile.escape));
    }
    parts.extend(dockerfile.arguments.iter().map(written));
    let mut production = Vec::new();
    let mut is_plain = true;
    let mut has_user = false;
    'all: for stage in stages {
        parts.push(written(&stage.start));
        for instruction in &stage.instructions {
            match &instruction.kind {
                _ if needs_files(instruction) => break 'all,
                Kind::Run(_) | Kind::Add(_) => is_plain = false,
                Kind::User(_) => has_user = true,
                Kind::Env(pairs) => {
                    is_plain = false;
                    let found = pairs.iter().filter(|pair| pair.value == PRODUCTION);
                    production.extend(found.map(|pair| pair.name.clone()));
                }
                Kind::Arg(_) | Kind::Shell(_) | Kind::Workdir(_) => {}
                // The others are about the program that the image is for.
                _ => continue,
            }
            parts.push(written(instruction));
        }
    }
    parts.extend(production.iter().map(|name| format!("ENV {name}=development")));
    // The files of the project belong to this user.
    parts.extend(has_user.then(|| "USER root".to_string()));
    let dockerfile = parts.join("\n") + "\n";
    let image = base(&dockerfile, args).filter(|image| can_work_in(image))?;
    Some(Tools {
        language: Language::of_image(&image),
        image,
        dockerfile: (!is_plain).then_some(dockerfile),
        args: args.clone(),
    })
}

/// A stage, after those that it starts from.
fn chain<'a>(stages: &'a [Stage], target: Option<&str>) -> Option<Vec<&'a Stage>> {
    let position = |name: &str, before: usize| {
        let name = name.to_lowercase();
        stages[..before].iter().rposition(|stage| stage.from.name.as_ref() == Some(&name))
    };
    let mut at = match target {
        Some(target) => position(target, stages.len()).or_else(|| target.parse().ok())?,
        None => 0,
    };
    let mut chain = vec![stages.get(at)?];
    while let Some(before) = position(&stages[at].from.image, at) {
        at = before;
        chain.insert(0, &stages[at]);
    }
    Some(chain)
}

/// Whether an instruction wants files that are not in the image, or a secret.
fn needs_files(instruction: &Instruction) -> bool {
    match &instruction.kind {
        Kind::Copy(_) => true,
        Kind::Add(add) => !add.sources.iter().all(|source| source.contains("://")),
        Kind::Run(run) => run.mounts.iter().any(|mount| {
            !["type=cache", "type=tmpfs"].iter().any(|harmless| mount.contains(harmless))
        }),
        _ => false,
    }
}

/// The image that a Dockerfile with only one chain of stages starts from.
fn base(text: &str, args: &Args) -> Option<String> {
    let dockerfile = Dockerfile::parse(text).ok()?;
    let options = Options { arguments: args.clone(), ..Options::default() };
    let planner = Planner::new(&dockerfile, &options).ok()?;
    planner.missing().first().map(|(_, image)| image.text.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools(text: &str, target: Option<&str>, args: &[(&str, &str)]) -> Option<Tools> {
        let args = args.iter().map(|(name, value)| (name.to_string(), value.to_string()));
        of_dockerfile(text, target, &args.collect())
    }

    fn of_image(image: &str) -> Tools {
        Tools::new(Language::of_image(image).unwrap(), image.into())
    }

    #[test]
    fn keeps_what_comes_before_the_files() {
        let text = "# syntax=docker/dockerfile:1\nARG VERSION=3.13\n\nFROM python:${VERSION}-slim \
                    AS build\nWORKDIR /app\nENV NODE_ENV=production PORT=8000\nRUN apt-get update \
                    && \\\n    apt-get install -y gcc\nUSER app\nEXPOSE 8000\nCOPY \
                    requirements.txt .\nRUN pip install -r requirements.txt\n\nFROM build\nCOPY . \
                    .\nCMD [\"flask\", \"run\"]\n";
        let found = tools(text, None, &[("VERSION", "3.12")]).unwrap();
        assert_eq!(found.image, "python:3.12-slim");
        let expected = "ARG VERSION=3.13\nFROM python:${VERSION}-slim AS build\nWORKDIR /app\nENV \
                        NODE_ENV=production PORT=8000\nRUN apt-get update && \\\n    apt-get \
                        install -y gcc\nUSER app\nENV NODE_ENV=development\nUSER root\n";
        assert_eq!(found.dockerfile.as_deref(), Some(expected));
        let Some(Base::Build(recipe)) = together(vec![found]) else { panic!("a recipe") };
        assert_eq!((&*recipe.dockerfile, recipe.args["VERSION"].as_str()), (expected, "3.12"));
        assert_eq!(recipe.images, ["python:3.12-slim"]);
    }

    #[test]
    fn takes_the_stage_that_the_service_uses() {
        let text = "FROM node:22 AS base\nWORKDIR /usr/local/app\nFROM base AS client\nRUN \
                    client\nFROM base AS backend-dev\nCOPY backend/package.json .\nRUN npm \
                    install\nFROM python AS other\nRUN other\n";
        let found = tools(text, Some("backend-dev"), &[]).unwrap();
        assert_eq!((&*found.image, &found.dockerfile), ("node:22", &None));
        assert_eq!(together(vec![found]), Some(Base::Image("node:22".into())));
        let found = tools(text, Some("client"), &[]).unwrap();
        let expected =
            "FROM node:22 AS base\nWORKDIR /usr/local/app\nFROM base AS client\nRUN client\n";
        assert_eq!(found.dockerfile.as_deref(), Some(expected));
        assert_eq!(tools(text, Some("3"), &[]).unwrap().image, "python");
        assert_eq!(tools(text, Some("nothing"), &[]), None);
        assert_eq!(tools("FROM", None, &[]), None);
        assert_eq!(tools("FROM scratch\nCOPY a /\n", None, &[]), None);
        assert_eq!(tools("FROM nginx:alpine\nCOPY a /\n", None, &[]), None);
    }

    #[test]
    fn stops_at_secrets_but_not_at_caches() {
        let text = "FROM node\nRUN --mount=type=cache,target=/root/.npm npm install --global \
                    pnpm\nADD https://example.com/a.tar /a\nRUN --mount=type=secret,id=token \
                    login\nRUN more\n";
        let found = tools(text, None, &[]).unwrap().dockerfile.unwrap();
        assert!(found.ends_with("/a.tar /a\n"), "{found}");
    }

    #[test]
    fn puts_languages_on_top_of_each_other() {
        let recipe = |all: Vec<Tools>| match together(all) {
            Some(Base::Build(recipe)) => (recipe.dockerfile, recipe.images.join(" and ")),
            other => panic!("{other:?}"),
        };
        let api = tools("FROM python:3.13-slim\nRUN apt-get install gcc\n", None, &[]).unwrap();
        let all = vec![of_image("node:24-alpine"), api, of_image("golang:1-alpine")];
        let (text, images) = recipe(all);
        let node_libs = copy_libraries("node:24-slim", &["/usr/local/", "/opt/"], None);
        let go_libs = copy_libraries(
            "golang:1-alpine",
            &["/usr/local/go/", "/etc/ssl/certs/ca-certificates.crt"],
            None,
        );
        assert_eq!(
            text.replace(&node_libs, "").replace(&go_libs, ""),
            "FROM python:3.13-slim\nRUN apt-get install gcc\n\
             COPY --from=node:24-slim /usr/local/ /usr/local/\n\
             COPY --from=node:24-slim /opt/ /opt/\n\
             COPY --from=golang:1-alpine /usr/local/go/ /usr/local/go/\n\
             COPY --from=golang:1-alpine /etc/ssl/certs/ca-certificates.crt \
             /etc/ssl/certs/ca-certificates.crt\n\
             ENV GOPATH=/go\nENV PATH=/go/bin:/usr/local/go/bin:$PATH\n"
        );
        assert_eq!(images, "python:3.13-slim and node:24-slim and golang:1-alpine");

        // What a Dockerfile adds to Alpine is of no use for the others.
        let web = tools("FROM ruby:3.4-alpine\nRUN apk add git\n", None, &[]).unwrap();
        let (text, images) = recipe(vec![of_image("python:3-alpine"), web]);
        assert!(text.starts_with("FROM ruby:3.4\nCOPY --from=python:3-slim /usr/local/"), "{text}");
        let mount = "RUN --mount=from=python:3-slim,target=/from <<'EOF'\nset -- /usr/local/\n";
        assert!(
            text.contains(mount)
                && text.contains("zzz-cauldron-copied.conf")
                && text.contains("prune_incompatible")
                && text.ends_with("fi\nEOF\n"),
            "{text}"
        );
        assert_eq!(images, "ruby:3.4 and python:3-slim");
        assert!(Dockerfile::parse(&text).is_ok());

        let (text, _) = recipe(vec![of_image("php:8.4-cli")]);
        let composer = "COPY --from=composer:2 /usr/bin/composer /usr/bin/composer\n";
        assert_eq!(text, format!("FROM php:8.4-cli\n{composer}"));
    }

    #[test]
    fn copies_libraries_for_every_copied_language_without_dotnet_invariant() {
        let recipe = |all: Vec<Tools>| match together(all) {
            Some(Base::Build(recipe)) => recipe.dockerfile,
            other => panic!("{other:?}"),
        };
        let base = tools("FROM debian:stable-slim\nRUN true\n", None, &[]).unwrap();
        let dotnet = recipe(vec![base.clone(), of_image("mcr.microsoft.com/dotnet/sdk:10.0")]);
        assert!(
            dotnet.contains("COPY --from=mcr.microsoft.com/dotnet/sdk:10.0 /usr/share/dotnet/"),
            "{dotnet}"
        );
        assert!(
            dotnet.contains("RUN --mount=from=mcr.microsoft.com/dotnet/sdk:10.0,target=/from <<'EOF'\nset -- /usr/share/dotnet/\n"),
            "{dotnet}"
        );
        assert!(!dotnet.contains("DOTNET_SYSTEM_GLOBALIZATION_INVARIANT"), "{dotnet}");
        assert!(dotnet.contains("ENV DOTNET_ROOT=/usr/share/dotnet\n"), "{dotnet}");
        assert!(dotnet.contains("DEST=/usr/local/lib/cauldron-copied\n"), "{dotnet}");
        assert!(dotnet.contains("/etc/ld.so.conf.d/zzz-cauldron-copied.conf"), "{dotnet}");
        assert!(dotnet.contains("for d in /lib64 /usr/lib64 /lib /usr/lib; do"), "{dotnet}");
        assert!(dotnet.contains("System.Globalization.Invariant"), "{dotnet}");
        assert!(dotnet.contains("printf '/lib\\n/usr/local/lib\\n/usr/lib\\n'"), "{dotnet}");
        assert!(
            !dotnet.contains("if [ -e \"$rel\" ] || [ -L \"$rel\" ]; then continue; fi"),
            "must not skip deep/subdir libraries that exist outside the loader search path"
        );
        assert!(
            !dotnet.contains("while IFS= read -r line;\n")
                && !dotnet.contains("while IFS= read -r line; do\n"),
            "config/path read loops must handle final lines without a trailing newline"
        );
        assert!(
            !dotnet.contains("tail -c"),
            "register_dest must separate unterminated config lines using shell builtins without tail"
        );
        assert!(Dockerfile::parse(&dotnet).is_ok());

        let java = recipe(vec![base, of_image("eclipse-temurin:25-jdk")]);
        assert!(
            java.contains("RUN --mount=from=eclipse-temurin:25-jdk,target=/from <<'EOF'\nset -- /opt/java/openjdk/\n"),
            "{java}"
        );
        assert!(Dockerfile::parse(&java).is_ok());
    }

    #[test]
    fn knows_images_to_work_in() {
        for image in ["node:22", "python", "debian:bookworm-slim", "docker.io/library/golang:1"] {
            assert!(can_work_in(image), "{image}");
        }
        for image in ["nginx:alpine", "postgres:17", "gcr.io/distroless/static"] {
            assert!(!can_work_in(image), "{image}");
        }
        for (image, name) in
            [("a.b:5000/c/d:1.2", "a.b:5000/c/d"), ("a:5000/b", "a:5000/b"), ("a@sha256:1", "a")]
        {
            assert_eq!(repository(image), name);
        }
    }
}
