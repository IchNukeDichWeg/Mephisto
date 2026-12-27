#!/usr/bin/env bash
# The release builder: cuts the full and update archives behind every release gate. The full archive
# does not carry the nets.
#
#   tools/release/release-zips.sh 3.1.316 [ref] [--no-harness] [--glue-changed]   # ref defaults to master
#
# --glue-changed lib/engine or lib/ort changed since the previous release outside the nets. The update
#                zip leaves those trees out and the updater refuses an archive that has them, so
#                updated installs would keep the old glue: say in the notes that this release needs
#                the full zip. Without the flag such a change stops the build. The new glue also
#                needs a new src/offscreen/engine-glue.txt and, when a file was added or removed,
#                engine-glue-files.txt (the build prints the command for each), which is what makes
#                the updater refuse the update zip on any older glue.
# --no-harness   cut the zips without the fixture harness (puppeteer not available here). Said out loud
#                because the harness is a gate: without the flag, a harness that cannot run stops the
#                build rather than waving it through on one warning line.
#
# FULL     mephisto-<v>.zip          ~11 MB   everything EXCEPT the nets/models listed in
#                                             src/offscreen/engine-assets.json. New installs use this.
# UPDATE   mephisto-<v>-update.zip   ~6 MB    the same without lib/engine and lib/ort.
#
# Both leave out what an install never reads (tests, tools, docs, store pictures): .gitattributes lists it.
#
# The nets (~1 GB of *.nnue / *.onnx) live on fixed assets releases instead -- `engines-v1` for the
# Stockfish/Fairy nets, `models-v1` for the ONNX models -- built ONCE, when a net changes, by
# build-engines-manifest.mjs (see README.md here). The extension resolves each one bundled first,
# then from the Cache API, then from that release, and checks its SHA-256 against the manifest.
#
# THE COST, stated once: a fresh install from the slim zip has no nets on disk, so the first use of
# each engine is a download (98.5 MB for Stockfish 19) and needs the download-host permission. An
# existing install, a git checkout and every update keep working offline, unchanged.
set -euo pipefail
cd "$(dirname "$0")/../.."

USAGE="usage: tools/release/release-zips.sh <version> [ref] [--no-harness] [--glue-changed]"
POS=(); HARNESS=1; GLUE_OK=0
for a in "$@"; do case "$a" in --no-harness) HARNESS=0;; --glue-changed) GLUE_OK=1;; -*) echo "$USAGE" >&2; exit 1;; *) POS+=("$a");; esac; done
V="${POS[0]:?$USAGE}"
REF="${POS[1]:-master}"
OUT="$(cd .. && pwd)"
MANIFEST=src/offscreen/engine-assets.json

# THE GATES TEST THE WORKING TREE AND THE ZIPS ARCHIVE $REF, so the two must be the same code: a clean
# tree with $REF checked out. Otherwise the suites pass or fail on code that is not what ships.
# UNTRACKED FILES COUNT TOO (audit 3.1.329 NATIVE-2): a new script or module nobody `git add`ed is read
# from disk by every gate below and left out of both zips by `git archive`, so the build passed and
# the install failed to load it. Ignored files (.gitignore) are still not listed.
DIRTY="$(git status --porcelain)"
[ -z "$DIRTY" ] \
    || { echo "!! uncommitted or untracked files -- the gates would test code the zips do not carry:" >&2; echo "$DIRTY" >&2; exit 1; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse "$REF^{commit}")" ] \
    || { echo "!! HEAD is not $REF -- check out $REF first, the gates test the working tree" >&2; exit 1; }

# THE VERSION IS THE ONE THE ZIPS ARE NAMED FOR. $V only names the files; the version an install
# reports is $REF's manifest.json, and a mismatch fails every self-update with MPH-U11 ("the archive
# says v3.1.M but the release says v3.1.N"). The zips archive exactly this blob.
GOT="$(git show "$REF:manifest.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version))')"
[ "$GOT" = "$V" ] || { echo "!! $REF's manifest.json says $GOT, not $V -- commit the version bump first" >&2; exit 1; }

# THE UPDATE ZIP CANNOT CARRY ENGINE GLUE. It leaves lib/engine and lib/ort out (the nets are ~1 GB)
# and the updater refuses an archive containing lib/engine, so a changed .js/.wasm/table there, or a
# new engine directory, never reaches an install that updates in place: old glue under new code, or no
# glue at all. Nets are exempt -- they come from the assets releases by manifest. Compared with the
# newest release tag that is not this one; tags are fetched first so a stale clone cannot hide one.
git fetch -q --tags origin 2>/dev/null || echo "WARNING: could not fetch tags; comparing with the local ones" >&2
# grep exits 1 when it keeps no tag (none local, or only v$V), and pipefail made that kill the build
# with no message before the empty-PREV skip below was reached (audit 3.1.331 RELEASETOOLS-2).
PREV="$(git tag -l 'v[0-9]*' --sort=-v:refname | { grep -vx "v$V" || true; } | head -1)"
[ -n "$PREV" ] || echo "WARNING: no earlier release tag; the engine glue diff is skipped" >&2
NETS=(':(exclude,glob)**/*.nnue' ':(exclude,glob)**/*.nnue.part*' ':(exclude,glob)**/*.onnx' ':(exclude,glob)**/*.onnx.part*')
if [ -n "$PREV" ] && ! git diff --quiet "$PREV" "$REF" -- lib/engine lib/ort "${NETS[@]}"; then
    git diff --stat "$PREV" "$REF" -- lib/engine lib/ort "${NETS[@]}" >&2
    if [ $GLUE_OK = 1 ]; then
        echo "WARNING: --glue-changed -- engine glue changed since $PREV; updated installs keep the old glue. The notes must say to install the full zip." >&2
    else
        echo "!! engine glue changed since $PREV, and the update zip cannot carry it -- pass --glue-changed and tell users to install the full zip" >&2; exit 1
    fi
fi

# THE GLUE ID TRAVELS WITH THE CODE (audit 3.1.329 NATIVE-3). The diff above spans one release step,
# so an install that skipped a --glue-changed release updated straight to new code on old glue with
# no warning. $GLUE_FILE names the glue this code was built against: a hash of $REF's lib/engine +
# lib/ort listing with the nets left out, as above. It ships in both zips, and the updater refuses an
# update whose id differs from the installed one (MPH-U16: install the full zip), however many
# releases were skipped. Recomputed here, so a glue change without a new id stops the build.
GLUE_FILE=src/offscreen/engine-glue.txt
GLUE_ID="$(git ls-tree -r "$REF" -- lib/engine lib/ort | { grep -Ev '\.(nnue|onnx)(\.part[0-9]+)?$' || true; } | git hash-object --stdin)"
[ "$(git show "$REF:$GLUE_FILE" 2>/dev/null | tr -d '[:space:]')" = "$GLUE_ID" ] \
    || { echo "!! $GLUE_FILE does not name $REF's engine glue -- run: echo $GLUE_ID > $GLUE_FILE, commit it, and start again" >&2; exit 1; }
# ...AND THE FILES THEMSELVES (audit 3.1.330 NATIVEB-2). The id is copied in by the update zip, so it
# says what an install was last updated to, not what glue is on its disk. $GLUE_LIST names each glue
# file (the same listing, paths only) and the updater checks every one exists before it updates.
GLUE_LIST=src/offscreen/engine-glue-files.txt
GLUE_PATHS="$(git ls-tree -r --name-only "$REF" -- lib/engine lib/ort | { grep -Ev '\.(nnue|onnx)(\.part[0-9]+)?$' || true; })"
[ "$(git show "$REF:$GLUE_LIST" 2>/dev/null)" = "$GLUE_PATHS" ] \
    || { echo "!! $GLUE_LIST does not list $REF's engine glue -- run: git ls-tree -r --name-only $REF -- lib/engine lib/ort | grep -Ev '\\.(nnue|onnx)(\\.part[0-9]+)?\$' > $GLUE_LIST, commit it, and start again" >&2; exit 1; }

# THE LOGIC SUITE GATES THE BUILD: it exits non-zero on any failed check.
echo "logic suite gate..."
node test_popup_logic.js > /dev/null || { echo "LOGIC SUITE FAILED -- no release (node test_popup_logic.js | grep ^FAIL)" >&2; exit 1; }

# THE NATIVE HOST'S HALF of supersession: the logic suite only feeds the panel hand-made superseded
# frames, so the host's own stop/supersede/width handling is tested here, against a real engine. ~45 s;
# it prints SKIP and passes on a machine with no UCI engine on PATH or no python-chess.
# Captured, not piped: `test | tail -1 || fail` took tail's exit code (no pipefail here), so a failing
# host test never stopped a release.
echo "native host supersede gate..."
host_out=$(python3 native-host/test-supersede.py) || { echo "$host_out" | tail -3 >&2; echo "NATIVE HOST TEST FAILED -- no release (python3 native-host/test-supersede.py)" >&2; exit 1; }
echo "$host_out" | tail -1
# A hung engine is killed past its budget and the host takes the next search. ~5 s, fake engine.
echo "native host hung-engine gate..."
host_out=$(python3 native-host/test-hung-engine.py) || { echo "$host_out" | tail -3 >&2; echo "NATIVE HOST TEST FAILED -- no release (python3 native-host/test-hung-engine.py)" >&2; exit 1; }
echo "$host_out" | tail -1

# THE HARNESS GATES THE BUILD (v3.1.248): the fixture suite must pass before any archive is cut.
# One that cannot run stops the build unless --no-harness says to go without it.
if [ $HARNESS = 1 ]; then
    node -e "require('puppeteer')" 2>/dev/null \
        || { echo "!! puppeteer not resolvable (set NODE_PATH), so the fixture harness cannot run -- pass --no-harness to cut without it" >&2; exit 1; }
    echo "fixture harness gate..."
    node test/run-harness.js || { echo "HARNESS FAILED -- no release" >&2; exit 1; }
else
    echo "WARNING: --no-harness -- the fixture harness gate was SKIPPED" >&2
fi

# THE MANIFEST GATES THE BUILD: a net that changed without a new manifest would ship a slim zip whose
# download fails its SHA check on every fresh install. The check reads the WORKING TREE, which the
# gate above pinned to $REF; untracked files under lib/engine would still be read, so refuse them too.
[ -z "$(git status --porcelain -- lib/engine "$MANIFEST")" ] \
    || { echo "!! untracked files under lib/engine -- the manifest check would read them" >&2; exit 1; }
node tools/release/build-engines-manifest.mjs --check | tail -1   # on failure: stale list on stderr, set -e stops here

# One exclude per manifest entry, derived from the manifest itself so the zip and the loader can
# never disagree about which files are remote. The trailing * also drops the git .partN splits.
SLIM_EXCLUDE=()
while IFS= read -r p; do SLIM_EXCLUDE+=(":(exclude,glob)$p*"); done < <(node -e '
    const m = require("./'"$MANIFEST"'");
    for (const [name, e] of Object.entries(m.files)) console.log(`${e.dir}/${name}`);')
UPDATE_EXCLUDE=(':(exclude)lib/engine/*' ':(exclude)lib/ort/*')

echo "full   -> $OUT/mephisto-$V.zip   (slim: ${#SLIM_EXCLUDE[@]} nets/models left to the assets releases)"
git archive --format=zip -9 --prefix="Mephisto-$V/" "$REF" -o "$OUT/mephisto-$V.zip" \
    -- . "${SLIM_EXCLUDE[@]}"

echo "update -> $OUT/mephisto-$V-update.zip"
git archive --format=zip -9 --prefix="Mephisto-$V/" "$REF" -o "$OUT/mephisto-$V-update.zip" \
    -- . "${UPDATE_EXCLUDE[@]}"

# --- verify, because a silently wrong split is worse than no archive at all ------------------------
# List each archive ONCE into a file: `unzip -l | grep -q` under pipefail reports failure on a match
# (grep exits early, unzip takes SIGPIPE).
listing_full="$(mktemp)"; listing_upd="$(mktemp)"
trap 'rm -f "$listing_full" "$listing_upd"' EXIT
unzip -l "$OUT/mephisto-$V.zip"        > "$listing_full"
unzip -l "$OUT/mephisto-$V-update.zip" > "$listing_upd"

# popup.js, content-script.js and chess.js by name: the updaters up to 3.1.353 refuse an archive without them
need=(manifest.json src/popup/popup.js src/scripts/content-script.js lib/chess.js "$MANIFEST" "$GLUE_LIST" "$GLUE_FILE")
# ...and every file the manifest injects, and the panel's, which the worker injects
# (read into a variable first: a failure inside a process substitution would not stop the script)
injected="$(git show "$REF:manifest.json" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>JSON.parse(s).content_scripts.flatMap(c=>c.js||[]).forEach(f=>console.log(f)))')"
[ -n "$injected" ] || { echo "!! could not read the content-script list from manifest.json"; exit 1; }
panel="$(git show "$REF:src/scripts/panel-files.js" | sed -n "s/^ *'\([^']*\.js\)',*$/\1/p")"
[ -n "$panel" ] || { echo "!! could not read the panel's list from src/scripts/panel-files.js"; exit 1; }
while IFS= read -r f; do need+=("$f"); done <<< "$injected"$'\n'"$panel"
for f in "${need[@]}"; do
    grep -Fq "Mephisto-$V/$f" "$listing_upd" \
        || { echo "!! update archive is missing $f -- refusing to ship it"; exit 1; }
    grep -Fq "Mephisto-$V/$f" "$listing_full" \
        || { echo "!! full archive is missing $f -- refusing to ship it"; exit 1; }
done
! grep -E "Mephisto-$V/(test|tools|docs)/" "$listing_upd" "$listing_full" >&2 \
    || { echo "!! an archive carries tests, tools or docs -- the export-ignore list in .gitattributes did not apply"; exit 1; }
! grep -Fq "lib/engine/" "$listing_upd" \
    || { echo "!! update archive still contains lib/engine -- the exclusion did not apply"; exit 1; }
# the slim full zip must still boot every engine: glue + wasm + the small tables stay bundled
for f in lib/engine/stockfish-19/sf_19.wasm lib/engine/fairy-stockfish-14/fsf_14.js \
         lib/engine/maia/lc0_policy_index.json lib/ort/ort.wasm.bundle.min.mjs; do
    grep -Fq "Mephisto-$V/$f" "$listing_full" \
        || { echo "!! full archive is missing $f -- the slim exclusion took too much"; exit 1; }
done
! grep -Eq '\.(nnue|onnx)(\.part[0-9]+)?$' "$listing_full" \
    || { echo "!! full archive still contains a net: $(grep -Em1 '\.(nnue|onnx)' "$listing_full")"; exit 1; }

size() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1"; }
printf '\n%-10s %s bytes\n' full   "$(size "$OUT/mephisto-$V.zip")"
printf '%-10s %s bytes\n'   update "$(size "$OUT/mephisto-$V-update.zip")"
echo "both archives verified"
