#!/usr/bin/env bash
# A board read from any directory: the tree this engine builds it in.
#
#   bash bin/board-tree.sh --board-dir <dir> [--out <tree> | --in-place]      make board-tree BOARD_DIR=<dir>
#
#   reads   <dir>/board.env (LAYOUT_BOARD names the board, which boards/boards.tsv must list) and the files <dir>'s
#           git checkout tracks under <dir>, clean; this checkout's HEAD
#   writes  <tree> (default _out/board-tree/<board>): a git worktree of this checkout's HEAD whose boards/<board>/
#           is exactly those files, committed when they differ from HEAD's; node_modules and meta link to this
#           checkout's. Prints <tree>; every build of that board then runs there (make -C <tree> ...).
#           --in-place: this checkout is the tree (a CI job's throwaway checkout, clean): its boards/<board>/ is
#           replaced and committed the same way, so the job's later steps run unchanged.
#
# WHY A TREE AND NOT A PATH. Everything that identifies a board's bytes names its files by their path in the tree:
# a package's mica.inputs (mica-build-tools hashes `boards/<board>/...` paths of tracked files), the board
# components' inputs hash (src/boards/inputs.ts), receipt.txt, the build contexts. A board elsewhere is therefore
# built where those paths hold: in a tree whose boards/<board>/ is that board. Nothing reads the board's own
# location, so the same board gives the same bytes from boards/ and from any directory.
#
# Only tracked files: what the board's repository commits is the board, not what lies beside it. A dirty board
# checkout is refused, as a dirty tree is never a release candidate (src/product/build.ts). The board commit is
# made with a fixed identity and the board's own commit time, so the same board gives the same tree commit.
# Uncommitted changes of this checkout are not in the tree: it is HEAD's.
#
# A host script and not a module of src/: it writes git metadata, which bin/bun.sh's container route mounts
# read-only by design.
set -euo pipefail

die() { echo "board-tree: error: $*" >&2; exit 1; }
usage() { echo 'usage: bash bin/board-tree.sh --board-dir <dir> [--out <tree> | --in-place]' >&2; exit 1; }

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
dir="" out="" in_place=0
while [ "$#" -gt 0 ]; do
    case "$1" in
    --board-dir) { [ "$#" -ge 2 ] && [ -n "$2" ]; } || usage; dir="$2"; shift 2 ;;
    --out) { [ "$#" -ge 2 ] && [ -n "$2" ]; } || usage; out="$2"; shift 2 ;;
    --in-place) in_place=1; shift ;;
    *) usage ;;
    esac
done
[ -n "${dir}" ] || usage
[ "${in_place}" = 0 ] || [ -z "${out}" ] || die '--in-place and --out name two trees; give one'

# The board: its board.env's LAYOUT_BOARD, which boards/boards.tsv lists.
[ -d "${dir}" ] || die "${dir} is no directory"
source="$(cd "${dir}" && pwd -P)"
[ -f "${source}/board.env" ] || die "${source} holds no board.env; a board directory is what boards/<board>/ holds"
board="$(sed -n 's/^LAYOUT_BOARD="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "${source}/board.env" | sed -n '1p')"
[[ "${board}" =~ ^[a-z0-9][a-z0-9-]{0,31}$ ]] || die "${source}/board.env names no board (LAYOUT_BOARD=${board})"
listed="$(awk -F '\t' '$0 != "" && $0 !~ /^#/ { printf "%s ", $1 }' "${root}/boards/boards.tsv")"
case " ${listed}" in *" ${board} "*) ;; *) die "${source}/board.env names ${board}, which boards/boards.tsv does not list (${listed% })" ;; esac

# Its tracked files, clean.
git -C "${source}" rev-parse --show-toplevel >/dev/null 2>&1 || die "${source} is not in a git checkout; a board is the files its repository tracks"
[ -n "$(git -C "${source}" ls-files -- .)" ] || die "${source} tracks no file"
dirty="$(git -C "${source}" status --porcelain -- .)"
[ -z "${dirty}" ] || die "${source} has changes its checkout does not track or has not committed:"$'\n'"${dirty}"
source_commit="$(git -C "${source}" rev-parse HEAD)"
when="$(git -C "${source}" log -1 --format=%cI HEAD)"

# The tree.
if [ "${in_place}" = 1 ]; then
    tree="${root}"
    case "${source}/" in "${tree}/boards/${board}/"*) die "${source} is this checkout's own boards/${board}; there is nothing to put in place" ;; esac
    changes="$(git -C "${tree}" status --porcelain)"
    [ -z "${changes}" ] || die "${tree} is not clean, and in place the board commit would carry its changes:"$'\n'"${changes}"
else
    tree="${out:-${root}/_out/board-tree/${board}}"
    mkdir -p "$(dirname "${tree}")"
    tree="$(cd "$(dirname "${tree}")" && pwd -P)/$(basename "${tree}")"
    if [ -e "${tree}" ]; then
        git -C "${root}" worktree list --porcelain | grep -cxF "worktree ${tree}" >/dev/null ||
            die "${tree} exists and is no worktree of ${root}; remove it or name another --out"
        git -C "${root}" worktree remove --force "${tree}"
    fi
    git -C "${root}" worktree add --quiet --detach --force "${tree}" HEAD
fi

# The board, exactly its tracked files with their modes and links.
rm -rf "${tree:?}/boards/${board}"
mkdir -p "${tree}/boards/${board}"
git -C "${source}" ls-files -z -- . | (cd "${source}" && tar --null --no-recursion -T - -cf -) | tar -xf - -C "${tree}/boards/${board}"
git -C "${tree}" add -A -- "boards/${board}"
changed=0
if ! git -C "${tree}" diff --cached --quiet; then
    changed=1
    GIT_AUTHOR_NAME='mica-build board-tree' GIT_AUTHOR_EMAIL='board-tree@mica-build.invalid' GIT_AUTHOR_DATE="${when}" \
    GIT_COMMITTER_NAME='mica-build board-tree' GIT_COMMITTER_EMAIL='board-tree@mica-build.invalid' GIT_COMMITTER_DATE="${when}" \
        git -C "${tree}" -c commit.gpgsign=false commit --quiet --no-verify -m "boards/${board} at ${source_commit}"
fi
# What a checkout has beside its tracked files and a build reads: the dependencies and the signing inputs.
if [ "${in_place}" = 0 ]; then
    for link in node_modules meta; do
        if [ -e "${root}/${link}" ] && [ ! -e "${tree}/${link}" ]; then ln -s "${root}/${link}" "${tree}/${link}"; fi
    done
fi
commit="$(git -C "${tree}" rev-parse HEAD)"
if [ "${changed}" = 1 ]; then
    echo "board-tree: boards/${board} is ${source} at ${source_commit}; the tree is this checkout's HEAD and that board, ${commit}" >&2
else
    echo "board-tree: boards/${board} is ${source} at ${source_commit}; the tree is this checkout's HEAD ${commit}, whose boards/${board} is the same" >&2
fi
echo "${tree}"
