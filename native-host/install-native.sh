#!/usr/bin/env bash
# OPTIONAL: enable full-power NATIVE Stockfish / Fairy-Stockfish in Mephisto.
#
# The bundled WASM engines work with NO setup. This script is only for users who want native
# full-strength engines (all CPU cores, real RAM). It registers a Chrome native-messaging host so
# the browser AUTO-LAUNCHES a local Stockfish -- there is NO server to run.
#
#   ./install-native.sh --ext-id <EXTENSION_ID> [--stockfish /path] [--fairy /path] [--tetrarch /path] [--trapdoor /path [--trapdoor-net /path]] [--no-fairy-nets]
#
# --ext-id : your Mephisto extension ID from chrome://extensions (Developer mode on). An unpacked
#            extension's id comes from its folder path: a reload keeps it, loading it from another
#            folder changes it -- re-run this script after a move if native engines stop working.
#            A re-run ADDS the id: ids an earlier run registered stay allowed (the run names them).
# --stockfish / --fairy : engine binaries. Auto-detected from PATH if omitted. Install one via:
#            macOS: brew install stockfish fairy-stockfish   |   Linux: apt/pacman, or download from
#            stockfishchess.org and fairy-stockfish releases. Pick the build matching your CPU.
#
# --no-fairy-nets : do not download the Fairy nets a slim-zip install lacks (299 MB from the assets
#            release). Without them the native Fairy plays on its classical eval.
#
# --tetrarch : path to a Tetrarch checkout, for four-player chess (see the README). Looked for
#            beside the Mephisto folder (in the same parent folder) if omitted, and skipped if not found.
#
# --trapdoor : a UCI engine binary that plays chess.com's Trap Door Chess (it lists `trapdoor` under
#            its UCI_Variant option), for the panel and the Analysis page. --trapdoor-net: its network file, if it has one.
#
# Requires python3 with python-chess for the Stockfish/Fairy hosts:  python3 -m pip install chess
# (Tetrarch and the Trap Door engine need neither -- they speak raw UCI over a pipe.)
set -euo pipefail
ORIG_PWD="$PWD"   # where the user stands: their relative --stockfish/--fairy/--tetrarch paths are relative to THIS
cd "$(dirname "$0")"
SRC_DIR="$(pwd)"

EXT_ID=""; SF_BIN=""; FAIRY_BIN=""; TETRARCH_DIR=""; TRAP_BIN=""; TRAP_NET=""; FETCH_NETS=1   # set -u: must exist before the flag can skip it
while [ $# -gt 0 ]; do
  case "$1" in
    --ext-id) EXT_ID="$2"; shift 2 ;;
    --stockfish) SF_BIN="$2"; shift 2 ;;
    --fairy) FAIRY_BIN="$2"; shift 2 ;;
    --tetrarch) TETRARCH_DIR="$2"; shift 2 ;;
    --trapdoor) TRAP_BIN="$2"; shift 2 ;;
    --trapdoor-net) TRAP_NET="$2"; shift 2 ;;
    --no-fairy-nets) FETCH_NETS=0; shift ;;
    *) echo "unknown arg: $1"; exit 1 ;;
  esac
done
# The cd above ran before the parse, so a relative path the user typed was checked against
# native-host/, and a relative Tetrarch path went into tetrarch-path as-is, where the host resolves
# it against its own runtime-dir cwd (audit 3.1.331 INSTALLSH-1). Anchor it to where the user stood.
from_orig() {
  case "$1" in
    ''|/*) printf '%s' "$1" ;;
    */*) printf '%s/%s' "$ORIG_PWD" "$1" ;;
    *) if [ -e "$ORIG_PWD/$1" ]; then printf '%s/%s' "$ORIG_PWD" "$1"; else printf '%s' "$1"; fi ;;
  esac
}
SF_BIN="$(from_orig "$SF_BIN")"; FAIRY_BIN="$(from_orig "$FAIRY_BIN")"; TETRARCH_DIR="$(from_orig "$TETRARCH_DIR")"
TRAP_BIN="$(from_orig "$TRAP_BIN")"; TRAP_NET="$(from_orig "$TRAP_NET")"
[ -n "$EXT_ID" ] || { echo "!! --ext-id is required (copy it from chrome://extensions)"; exit 1; }

# a python3 that can import chess (Chrome launches hosts with a minimal PATH -> pin an absolute one)
PYBIN=""
for cand in "$(command -v python3 || true)" /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  [ -n "$cand" ] && [ -x "$cand" ] || continue
  if "$cand" -c "import chess.engine" 2>/dev/null; then PYBIN="$cand"; break; fi
done
# A pyenv/asdf shim passes both checks above but is itself a script, and macOS will not run a script
# as another script's shebang interpreter (ENOEXEC): every host pinned to it died with "Native host
# has exited" (audit 3.1.337 INSTALL-1). Pin the interpreter the shim runs instead, as TT_PY does below.
# Only a script is resolved, so a Homebrew/system binary keeps its stable unversioned path.
if [ -n "$PYBIN" ] && [ "$(head -c 2 "$PYBIN" 2>/dev/null)" = '#!' ]; then
  REAL_PY="$("$PYBIN" -c 'import sys; print(sys.executable)' 2>/dev/null || true)"
  [ -n "$REAL_PY" ] && [ -x "$REAL_PY" ] && PYBIN="$REAL_PY"
fi
PYBIN_ANY="$(command -v python3 2>/dev/null || true)"
# python-chess is a 64-square library, so the four-player host deliberately does not use it. A
# Tetrarch-only install must therefore not be blocked by a dependency it never needed.
[ -n "$PYBIN" ] || [ -n "$PYBIN_ANY" ] || { echo "!! no python3 found"; exit 1; }
[ -n "$PYBIN" ] || echo "-- no python-chess: skipping native Stockfish/Fairy (python3 -m pip install chess)"

# auto-detect engine binaries if not given
[ -n "$SF_BIN" ]    || SF_BIN="$(command -v stockfish 2>/dev/null || true)"
[ -n "$FAIRY_BIN" ] || FAIRY_BIN="$(command -v fairy-stockfish 2>/dev/null || true)"

# runtime dir OUTSIDE TCC-protected folders (macOS blocks a Chrome-spawned host from reading
# ~/Desktop, ~/Documents, ~/Downloads); binaries + nets are copied here so Chrome can launch them.
case "$(uname -s)" in
  Darwin) RUNTIME_DIR="$HOME/Library/Application Support/Mephisto"
    BASE="$HOME/Library/Application Support"
    # EVERY Chromium-family browser, not a handful. A native-messaging manifest is registered PER
    # BROWSER, so switching browsers silently takes every native engine (and the local tablebase
    # probe) with it -- the extension keeps its id, the hosts just are not registered where the new
    # browser looks, and it presents as "the engine stopped working". Non-existent dirs are skipped
    # below, so listing a browser nobody has costs nothing. Arc is the odd one out: its profile
    # root is `Arc/User Data`, not `Arc`.
    DIRS=(
      "$BASE/Google/Chrome/NativeMessagingHosts"
      "$BASE/Google/Chrome Beta/NativeMessagingHosts"
      "$BASE/Google/Chrome Dev/NativeMessagingHosts"
      "$BASE/Google/Chrome Canary/NativeMessagingHosts"
      "$BASE/Chromium/NativeMessagingHosts"
      "$BASE/BraveSoftware/Brave-Browser/NativeMessagingHosts"
      "$BASE/BraveSoftware/Brave-Browser-Beta/NativeMessagingHosts"
      "$BASE/BraveSoftware/Brave-Browser-Nightly/NativeMessagingHosts"
      "$BASE/Microsoft Edge/NativeMessagingHosts"
      "$BASE/Microsoft Edge Beta/NativeMessagingHosts"
      "$BASE/Microsoft Edge Dev/NativeMessagingHosts"
      "$BASE/Microsoft Edge Canary/NativeMessagingHosts"
      "$BASE/Vivaldi/NativeMessagingHosts"
      "$BASE/Vivaldi Snapshot/NativeMessagingHosts"
      "$BASE/Arc/User Data/NativeMessagingHosts"
      "$BASE/com.operasoftware.Opera/NativeMessagingHosts"
      "$BASE/com.operasoftware.OperaGX/NativeMessagingHosts"
      "$BASE/Thorium/NativeMessagingHosts"
    ) ;;
  Linux) RUNTIME_DIR="$HOME/.local/share/mephisto"
    DIRS=(
      "$HOME/.config/google-chrome/NativeMessagingHosts"
      "$HOME/.config/google-chrome-beta/NativeMessagingHosts"
      "$HOME/.config/google-chrome-unstable/NativeMessagingHosts"
      "$HOME/.config/chromium/NativeMessagingHosts"
      "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
      "$HOME/.config/microsoft-edge/NativeMessagingHosts"
      "$HOME/.config/microsoft-edge-beta/NativeMessagingHosts"
      "$HOME/.config/microsoft-edge-dev/NativeMessagingHosts"
      "$HOME/.config/vivaldi/NativeMessagingHosts"
      "$HOME/.config/opera/NativeMessagingHosts"
    ) ;;
  *) echo "!! this installer supports macOS/Linux. On Windows, see the README (registry setup)."; exit 1 ;;
esac
# Every manifest loop below skips a browser whose profile dir is absent, and `installed` counts
# engines, not manifests, so with no profile dir at all the run enabled every engine, printed Done
# and registered nothing (audit 3.1.331 INSTALLSH-2). Stop before copying anything instead.
browsers=0
for d in "${DIRS[@]}"; do [ -d "$(dirname "$d")" ] && browsers=$((browsers + 1)); done
if [ "$browsers" -eq 0 ]; then
  echo "!! no Chromium-family browser profile found, so no native engine can be registered. Looked for:"
  for d in "${DIRS[@]}"; do echo "     $(dirname "$d")"; done
  echo "   Start the browser once (that creates its profile folder), then re-run this script."
  exit 1
fi
mkdir -p "$RUNTIME_DIR/engines"

# The kernel cuts a shebang at the first space, so a python under "My Projects/venv" gave hosts that could
# not start. Such a path goes through /bin/sh instead, with the two lines pip writes for the same case:
# sh reads them as `exec python host args`, Python as a string.
shebang() { # $1 = absolute python path; prints the first line(s) of a host script pinned to it
  case "$1" in
    *[[:space:]]*) printf "#!/bin/sh\n'''exec' \"%s\" \"\$0\" \"\$@\"\n' '''\n" "$(printf '%s' "$1" | sed 's/[\\"$`]/\\&/g')" ;;
    *) printf '#!%s\n' "$1" ;;
  esac
}
pin_shebang() { local f="$1" tmp; tmp="$(mktemp)"; { shebang "$PYBIN"; tail -n +2 "$f"; } > "$tmp"; cat "$tmp" > "$f"; rm -f "$tmp"; }

# Merges, never replaces: an unpacked id comes from the folder path, so the same extension loaded
# from two folders (or an unpacked copy beside a store build) has two ids, and a run for the second
# one took every native engine away from the browser that used the first, printing only "enabled"
# lines (audit 3.1.337 INSTALL-2). Extension ids are 32 letters a-p, so grep finds the old origins.
KEPT_ORIGINS=""
write_manifest() { # $1 = manifest file, $2 = its JSON, allowing only $EXT_ID
  local f="$1" json="$2" o extra=""
  if [ -f "$f" ]; then
    for o in $(grep -o 'chrome-extension://[a-p]\{32\}/' "$f" 2>/dev/null || true); do
      [ "$o" = "chrome-extension://$EXT_ID/" ] && continue
      case " $extra " in *" $o "*) ;; *) extra="${extra:+$extra }$o" ;; esac
    done
  fi
  if [ -z "$extra" ]; then printf '%s\n' "$json" > "$f"; return 0; fi
  "${PYBIN:-$PYBIN_ANY}" -c 'import json, sys
m = json.loads(sys.argv[2]); m["allowed_origins"] += sys.argv[3].split()
open(sys.argv[1], "w").write(json.dumps(m, indent=2) + "\n")' "$f" "$json" "$extra" \
    || { printf '%s\n' "$json" > "$f"; return 0; }
  for o in $extra; do
    case " $KEPT_ORIGINS " in *" $o "*) ;; *) KEPT_ORIGINS="${KEPT_ORIGINS:+$KEPT_ORIGINS }$o" ;; esac
  done
}

# Rodent IV is built from its pinned upstream source by build-rodent.sh the first time (~20 s; needs
# git and a C++ compiler), then reused. It reads personalities/ from BESIDE its own executable, so the
# whole directory is installed, not just the binary. No compiler -> it is skipped, nothing else changes.
RODENT_DIR="$SRC_DIR/engines/rodent-iv"
if [ ! -x "$RODENT_DIR/rodent-iv" ] && command -v c++ >/dev/null 2>&1 && command -v git >/dev/null 2>&1; then
  echo "-> building Rodent IV from source (first install only)..."
  ( cd "$SRC_DIR" && ./build-rodent.sh ) || echo "!! Rodent IV did not build -- skipping it"
fi
RODENT_BIN=""; [ -x "$RODENT_DIR/rodent-iv" ] && RODENT_BIN="$RODENT_DIR/rodent-iv"

# slug | binary | nnue-dir ("" = none) | home dir (optional: an engine that reads data files beside
# its own executable gets that whole directory copied) | the flag that names its binary ("" = built
# here, not passed). Fairy switches EvalFile per variant.
NNUE_SRC="$SRC_DIR/../lib/engine/fairy-stockfish-14/nnue"
SPECS=("sf-native|$SF_BIN|||--stockfish" "fairy-native|$FAIRY_BIN|$NNUE_SRC||--fairy" "rodent-native|$RODENT_BIN||$RODENT_DIR|")
[ -n "$PYBIN" ] || SPECS=()   # no python-chess -> no UCI hosts, but Tetrarch below still installs

installed=0
# ${SPECS[@]+...}: under set -u, macOS's stock bash 3.2 calls an EMPTY array unbound, so a Tetrarch-only
# install (no python-chess) died here before Tetrarch was registered (audit 3.1.330 NATIVEB-1).
for spec in ${SPECS[@]+"${SPECS[@]}"}; do
  IFS='|' read -r slug bin nnue home flag <<< "$spec"
  # a folder passes -x, and its `cp` below then aborted the whole run under set -e, before any
  # manifest was written: the stockfishchess.org download unpacks to one (audit 3.1.331 INSTALLSH-4)
  if [ -n "$bin" ] && [ -d "$bin" ]; then
    echo "-- skipping $slug ($bin is a folder: pass ${flag:+$flag }the engine binary inside it)"; continue
  fi
  if [ -z "$bin" ] || [ ! -x "$bin" ]; then
    # the flag comes from the spec: deriving it from the slug suggested --sf and --rodent, which the
    # parser above rejects as unknown (audit 3.1.330 NATIVEB-4)
    if [ -n "$flag" ]; then echo "-- skipping $slug (no binary; pass $flag /path or install it)"
    else echo "-- skipping $slug (not built: build-rodent.sh needs git and a C++ compiler)"; fi
    continue
  fi
  if [ -n "$home" ] && [ -d "$home" ]; then
    rundir="$RUNTIME_DIR/engines/$slug"; rm -rf "$rundir"; mkdir -p "$rundir"; cp -R "$home"/. "$rundir"/
    runbin="$rundir/$(basename "$bin")"; chmod +x "$runbin"
  else
    runbin="$RUNTIME_DIR/engines/$slug.bin"; rm -f "$runbin"; cp "$bin" "$runbin"; chmod +x "$runbin"
  fi
  host="$RUNTIME_DIR/$slug-host.py"; rm -f "$host"; cp "$SRC_DIR/uci-native-host.py" "$host"; pin_shebang "$host"; chmod +x "$host"
  echo "$runbin" > "$RUNTIME_DIR/$slug.path"
  if [ -n "$nnue" ]; then
    # Kept across runs, not wiped: on a slim-zip install the nets (299 MB) are FETCHED, since the zip
    # leaves them out and the extension's own copies sit in the Cache API where a host cannot see them.
    # An empty folder here made the native Fairy run every variant on its classical eval, silently.
    # The fetcher skips nets already present and drops ones the manifest no longer names, and the
    # four variants the native Fairy cannot play (python-chess has no board for them: MPH-E08).
    runnnue="$RUNTIME_DIR/engines/$slug-nnue"; mkdir -p "$runnnue"
    [ -d "$nnue" ] && { cp "$nnue"/*.nnue "$runnnue"/ 2>/dev/null || true; }
    if [ "$FETCH_NETS" = 1 ]; then
      "$PYBIN" "$SRC_DIR/fetch-fairy-nets.py" "$SRC_DIR/../src/offscreen/engine-assets.json" "$runnnue" \
        || echo "!! some Fairy nets are missing -- the native Fairy runs those variants without one"
    else
      echo "-- --no-fairy-nets: the native Fairy gets only the nets this zip carries"
    fi
    echo "$runnnue" > "$RUNTIME_DIR/$slug.nnue-dir"
  fi
  host_id="com.${slug//-/_}.host"   # host names allow only [a-z0-9._] -- no hyphens
  UCI_MANIFEST="$(cat <<JSON
{
  "name": "$host_id",
  "description": "Mephisto native UCI engine ($slug)",
  "path": "$host",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
JSON
)"
  for d in "${DIRS[@]}"; do
    parent="$(dirname "$d")"; [ -d "$parent" ] || continue; mkdir -p "$d"
    write_manifest "$d/$host_id.json" "$UCI_MANIFEST"
  done
  echo "-> enabled native engine: $slug  (binary: $(basename "$bin"))"
  installed=$((installed + 1))
done
# --- Tetrarch, the four-player engine (optional) -------------------------------------------
# Not a binary but a CHECKOUT: the host launches its uci.py with cwd set to the repo root, which
# is what makes the net path in its default options resolve.
[ -n "$TETRARCH_DIR" ] || TETRARCH_DIR="$(cd "$SRC_DIR/../.." 2>/dev/null && pwd)/Tetrarch"
if [ -f "$TETRARCH_DIR/uci.py" ]; then
  TETRARCH_DIR="$(cd "$TETRARCH_DIR" && pwd)"   # canonical: tetrarch-path is read from the runtime dir
  TT_HOST="$RUNTIME_DIR/tetrarch-host.py"
  rm -f "$TT_HOST"; cp "$SRC_DIR/tetrarch-host.py" "$TT_HOST"
  # Pinned to the PATH python3, the one Tetrarch's setup.sh installs numpy into: the host never
  # imports chess and runs uci.py under its own interpreter. PYBIN came first before, so a PATH
  # pyenv/conda/venv python without python-chess lost to a Homebrew one that has it, uci.py ran
  # without numpy and every search ended in "Engine error" (audit 3.1.331 INSTALLSH-3).
  # sys.executable, not `command -v`: a pyenv shim is a script and cannot be a shebang interpreter.
  TT_PY="$("${PYBIN_ANY:-$PYBIN}" -c 'import sys; print(sys.executable)' 2>/dev/null || true)"
  [ -n "$TT_PY" ] && [ -x "$TT_PY" ] || TT_PY="${PYBIN_ANY:-$PYBIN}"
  { shebang "$TT_PY"; tail -n +2 "$TT_HOST"; } > "$TT_HOST.tmp"
  mv "$TT_HOST.tmp" "$TT_HOST"; chmod +x "$TT_HOST"
  printf '%s\n' "$TETRARCH_DIR" > "$RUNTIME_DIR/tetrarch-path"
  TT_MANIFEST="$(sed -e "s|__HOST_PATH__|$TT_HOST|" -e "s|__EXTENSION_ID__|$EXT_ID|" \
                     "$SRC_DIR/com.tetrarch.host.json.template")"
  for d in "${DIRS[@]}"; do
    parent="$(dirname "$d")"; [ -d "$parent" ] || continue; mkdir -p "$d"
    write_manifest "$d/com.tetrarch.host.json" "$TT_MANIFEST"
  done
  echo "-> enabled four-player chess: $TETRARCH_DIR"
  installed=$((installed + 1))
else
  echo "-- skipping tetrarch (no uci.py at $TETRARCH_DIR; pass --tetrarch /path -- see the README)"
fi

# --- a Trap Door Chess engine (optional) ----------------------------------------------------
# Copied into the runtime dir with its network, for the reason given at RUNTIME_DIR. A run without the
# flag keeps the copy of an earlier run and refreshes its host, as the auto-detected engines do.
TRAP_RUN="$RUNTIME_DIR/engines/trapdoor-native.bin"; TRAP_ON=""
trap_copy() { [ "$1" -ef "$2" ] || { cp "$1" "$2.tmp" && mv -f "$2.tmp" "$2"; }; }   # the copy itself may be the source
trap_net() {
  trap_copy "$1" "$RUNTIME_DIR/engines/trapdoor-native.nnue"
  printf '%s\n' "$RUNTIME_DIR/engines/trapdoor-native.nnue" > "$RUNTIME_DIR/trapdoor-net"
}
if [ -n "$TRAP_BIN" ]; then
  if [ ! -f "$TRAP_BIN" ] || [ ! -x "$TRAP_BIN" ]; then echo "-- skipping trapdoor ($TRAP_BIN is not a program: pass the engine binary)"
  elif [ -n "$TRAP_NET" ] && [ ! -f "$TRAP_NET" ]; then echo "-- skipping trapdoor (no network file at $TRAP_NET)"
  else
    TRAP_ON=1
    trap_copy "$TRAP_BIN" "$TRAP_RUN"; chmod +x "$TRAP_RUN"
    printf '%s\n' "$TRAP_RUN" > "$RUNTIME_DIR/trapdoor-path"
    if [ -n "$TRAP_NET" ]; then trap_net "$TRAP_NET"; else rm -f "$RUNTIME_DIR/trapdoor-net"; fi
  fi
elif [ -x "$TRAP_RUN" ]; then
  TRAP_ON=1   # --trapdoor-net alone gives the engine of an earlier run another network
  if [ -n "$TRAP_NET" ] && [ -f "$TRAP_NET" ]; then trap_net "$TRAP_NET"
  elif [ -n "$TRAP_NET" ]; then echo "-- trapdoor keeps its network (no file at $TRAP_NET)"; fi
elif [ -n "$TRAP_NET" ]; then echo "-- skipping trapdoor (--trapdoor-net needs --trapdoor /path the first time)"; fi
if [ -n "$TRAP_ON" ]; then
  TRAP_HOST="$RUNTIME_DIR/trapdoor-host.py"
  TRAP_PY="$("${PYBIN_ANY:-$PYBIN}" -c 'import sys; print(sys.executable)' 2>/dev/null || true)"
  [ -n "$TRAP_PY" ] && [ -x "$TRAP_PY" ] || TRAP_PY="${PYBIN_ANY:-$PYBIN}"
  { shebang "$TRAP_PY"; tail -n +2 "$SRC_DIR/trapdoor-host.py"; } > "$TRAP_HOST.tmp"
  mv "$TRAP_HOST.tmp" "$TRAP_HOST"; chmod +x "$TRAP_HOST"
  TRAP_MANIFEST="$(sed -e "s|__HOST_PATH__|$TRAP_HOST|" -e "s|__EXTENSION_ID__|$EXT_ID|" \
                       "$SRC_DIR/com.trapdoor.host.json.template")"
  for d in "${DIRS[@]}"; do
    parent="$(dirname "$d")"; [ -d "$parent" ] || continue; mkdir -p "$d"
    write_manifest "$d/com.trapdoor.host.json" "$TRAP_MANIFEST"
  done
  echo "-> enabled Trap Door Chess"
  installed=$((installed + 1))
fi

xattr -cr "$RUNTIME_DIR" 2>/dev/null || true  # strip web-download quarantine (macOS) so Chrome can launch

[ "$installed" -gt 0 ] || { echo "!! nothing enabled -- install stockfish/fairy-stockfish, or pass --stockfish/--fairy/--tetrarch/--trapdoor"; exit 1; }
if [ -n "$KEPT_ORIGINS" ]; then
  echo "-- also still allowed, registered by an earlier run: $KEPT_ORIGINS"
  echo "   (to drop an id, delete the com.*.host.json files in NativeMessagingHosts and re-run)"
fi
echo
echo "Done. Reload the extension + the page, then pick a '(local)' engine. Chrome launches it -- no server."
echo "If native engines stop working after moving the unpacked extension to another folder, re-run this with the new --ext-id."
