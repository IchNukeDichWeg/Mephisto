#!/usr/bin/env python3
# Chrome Native Messaging host for Tetrarch -- the four-player engine.
#
# Chrome launches this on stdin/stdout when the extension calls
# chrome.runtime.connectNative('com.tetrarch.host'); there is NO listening port.
# Install with ./install-native.sh --tetrarch, like the other native hosts.
#
# WHY THIS DOES NOT USE python-chess, unlike every other host here:
# python-chess is a TWO-player library. Its parser is built on 64 squares and a
# `chess.Move`, so `n14` is not a square it can name, `position fen4 ...` is not
# a command it can send, and `go rtime/btime/ytime/gtime` is not a clock shape it
# models. SimpleEngine would reject Tetrarch's output before we ever saw it. So
# this host speaks the line protocol directly over a pipe -- which is also less
# machinery than the two-player hosts need, because Tetrarch is single-threaded:
# `go` runs to completion and this host never sends `stop` (the engine honours it at the
# next completed depth), so there is no cancellation to model and no post-bestmove chain to harvest.
#
# Engine path resolution order:
#   1. $TETRARCH_DIR   2. a sibling file `tetrarch-path`
#   3. ../../Tetrarch, relative to this folder (only when the host runs in place and no tetrarch-path exists)
import os, sys
from host_common import DIR, UciPipe, dbg, read_sibling, send_message, serve

def _resolve_repo():
    return (os.environ.get('TETRARCH_DIR') or read_sibling('tetrarch-path')
            or os.path.abspath(os.path.join(DIR, '..', '..', 'Tetrarch')))

def _resolve_python():
    # THIS host's own interpreter first: the installer pins the host's shebang to the python3 on
    # PATH, the one Tetrarch's setup.sh installs numpy into, and on Windows it is the one the .bat
    # shim chose. Trying the fixed paths first would run uci.py under a pyenv/conda/venv user's (or
    # python.org-beside-Homebrew user's) other interpreter, without numpy, and every search would end
    # in "Engine error". They stay as a fallback for an embedding with no sys.executable; `python3` is
    # not a command on Windows.
    for cand in (sys.executable, '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'):
        if cand and os.path.isfile(cand):
            return cand
    return sys.executable or 'python3'

# --- the engine ------------------------------------------------------------- #
_repo = _resolve_repo()
_engine = UciPipe()

# An engine silent this long at start or after setoption is hung. Long on purpose: the engine is killed
# at the limit, and a first start on a slow disk (Python, numpy, the net) must be allowed to finish.
START_LIMIT_S = 120
# How long past its movetime a search may stay silent. Below the panel's own 40 s (FOURPC_GRACE_MS), so
# the panel gets this host's error and its next request finds the worker free.
SEARCH_GRACE_S = 30

def _start_engine():
    """Launch `python3 uci.py` with cwd = the repo root. The engine resolves its Net
    option from its own folder (nets/bundle.txt), so the cwd does not decide which net loads."""
    if _engine.alive():
        return
    uci = os.path.join(_repo, 'uci.py')
    if not os.path.isfile(uci):
        raise RuntimeError(f"Tetrarch not found at {_repo} -- re-run the installer with --tetrarch (-Tetrarch on Windows), or fix {os.path.join(DIR, 'tetrarch-path')}")
    python = _resolve_python()
    if not _engine.start([python, uci], _repo, START_LIMIT_S):
        raise RuntimeError(f"Tetrarch did not start under {python}: {_discard_engine('no uciok') or 'no output'}")
    # A RELAUNCH (crash, kill) starts from the engine's defaults, while _OPTIONS still holds what the
    # old process was sent and do_configure skips an unchanged value -- so without this the panel's
    # Mode would never arrive, and a free-for-all game would be searched under Teams rules with one
    # line for the rest of the host's life. Re-send everything the old process had.
    for key, value in _OPTIONS.items():
        _engine.set_option(key, value)
    dbg(f"engine up from {_repo}")

def _discard_engine(why):
    """Kill an engine whose pipe can no longer be trusted, so the next request relaunches it
    (_start_engine re-sends every option), and return its last words. A search the host gives up on
    still has output on its way: after `info string error handling 'position'` Tetrarch reads the
    host's own `go` next and searches the OLD board to a bestmove, and a search past its deadline is
    still running. Left in the pipe, that bestmove would answer the NEXT request, whose own search
    would answer the one after, for the rest of the host's life. A relaunch measured 0.05 s to uciok
    on an M5 Pro; nothing else resyncs the pipe, because Tetrarch answers `isready` at once even
    mid-search."""
    words = _engine.kill()
    dbg(f"engine discarded: {why}" + (f": {words}" if words else ''))
    return words

# --- UCI info -> the frame shape the panel already consumes ----------------- #
def parse_info(line):
    """`info depth 9 score cp 363 nodes 305328 nps 1278456 time 238 pv h2h3 b8c8 ...`
    -> the same dict shape the two-player hosts emit, so the transport is identical.
    Scores are the SIDE-TO-MOVE'S TEAM (PROTOCOL.md), not White -- the panel is told
    which seat is to move separately and does not have to guess."""
    t = line.split()
    if not t or t[0] != 'info':
        return None
    out, i = {}, 1
    while i < len(t):
        k = t[i]
        if k == 'pv':
            out['pv'] = t[i + 1:]
            out['move'] = t[i + 1] if len(t) > i + 1 else None
            break
        if k == 'score' and i + 2 < len(t):
            kind, val = t[i + 1], t[i + 2]
            out['rawScore'] = f"{kind} {val}"
            try:
                out['mate' if kind == 'mate' else 'score'] = int(val)
            except ValueError:
                pass
            i += 3
            continue
        if k in ('depth', 'seldepth', 'nodes', 'nps', 'time', 'multipv', 'hashfull'):
            try:
                out[k] = int(t[i + 1])
            except (ValueError, IndexError):
                pass
            i += 2
            continue
        if k == 'string':
            return None  # `info string ...` is human-readable, not a line
        i += 1
    return out or None

# --- commands --------------------------------------------------------------- #
# Options Tetrarch declares that we let the extension set. Mode and Setup RESET THE
# BOARD when changed (PROTOCOL.md), so they are only sent when the value differs.
_OPTIONS = {}

def do_configure(data):
    _start_engine()
    for key, value in (data.get('options') or {}).items():
        if _OPTIONS.get(key) != value:   # Setup/Mode reset the board -- never re-send an unchanged value
            _OPTIONS[key] = value
            _engine.set_option(key, value)
    _engine.send('isready')
    if _engine.read_until('readyok', START_LIMIT_S) is None:
        # An engine that died here is reported, with its own words, not answered {'ok': True} as if
        # its options were set; the next analyse relaunches it and re-sends every option.
        why = _discard_engine('no readyok after configure')
        raise RuntimeError('Tetrarch stopped during configure' + (f': {why}' if why else ''))
    return {'ok': True}

_newest = 0
def _number(msg):
    # numbered as it ARRIVES, not when its turn on the engine worker comes: a number taken there would
    # always be the newest, and nothing queued behind a search would ever be superseded
    global _newest
    if msg.get('cmd') == 'analyse':
        _newest += 1
        msg['_number'] = _newest

def do_analyse(data):
    if data['_number'] != _newest:
        return {'superseded': True}     # a newer position arrived while we queued
    _start_engine()
    # FEN4 is a SINGLE TOKEN with the newlines stripped (RULES.md §11), and the
    # board is found by the LAST '-' in the string -- so it must never be split
    # or reflowed on the way here.
    fen4 = (data.get('fen4') or '').strip()
    setup = data.get('setup') or 'classic'
    moves = (data.get('moves') or '').strip()
    pos = f"position fen4 {fen4}" if fen4 else f"position startpos {setup}"
    if moves:
        pos += f" moves {moves}"
    _engine.send(pos)

    lines = {}
    engine_error, search_failed = [], []
    def on_line(l):
        if not l.startswith('info'):
            return
        # The engine reports a command it could not handle as `info string error ...`. After a
        # failed `go` no bestmove follows, so waiting for one would cost the WHOLE bestmove
        # timeout (60s+) to learn nothing (an FFA `go` with MultiPV dies this way in Tetrarch
        # v8); after a failed `position` the `go` still runs, on the old board. Either way the
        # answer is this line, at once and in the engine's own words, and the engine is
        # discarded below rather than read on.
        if l.startswith('info string error'):
            engine_error.append(l[len('info string '):])
            return True   # nothing more to wait for
        # A search Tetrarch refuses (a Teams FEN4 with a dead seat, say) is caught in its own
        # `go`, which says `info string search failed: ...` and then answers bestmove with the
        # FIRST LEGAL MOVE. Dropped like any `info string`, that arbitrary move would go back as
        # the engine's best, shown, drawn and autoplayed. The bestmove still follows, so the pipe
        # is read on to it and stays in step; the answer is the error.
        if l.startswith('info string search failed'):
            search_failed.append(l[len('info string '):])
            return
        info = parse_info(l)
        if not info:
            return
        lines[info.get('multipv', 1)] = info
        if data['_number'] == _newest:
            send_message({'id': data.get('id'), 'info': info})

    ms = int(data.get('time') or 1000)
    _engine.send(f"go movetime {ms}")
    # This host never sends `stop`, so a search ends with its own bestmove. Give it the move
    # budget plus a generous margin rather than a fixed timeout: a slow machine must not have
    # its answer declared missing while the engine is still working on it. Past it the engine is
    # killed, or a search that never answers held every later position and configure behind it.
    bm = _engine.read_until('bestmove', ms / 1000.0 + SEARCH_GRACE_S, on_line)
    if engine_error:
        _discard_engine(engine_error[0])
        raise RuntimeError(f'Tetrarch: {engine_error[0]}')
    if bm is None:
        # with the engine's own words when it left any: a crash mid-game ends in a traceback on
        # stderr
        why = _discard_engine('no bestmove before the deadline')   # one still searching would answer the next request
        raise RuntimeError('Tetrarch stopped responding' + (f': {why}' if why else ''))
    if search_failed:
        raise RuntimeError(f'Tetrarch: {search_failed[0]}')
    parts = bm.split()
    best = parts[1] if len(parts) > 1 else None
    ordered = [lines[k] for k in sorted(lines)]
    return {'bestmove': best,
            'threat': '(none)',
            'lines': ordered or [{'move': best, 'pv': [best] if best else []}]}

# A GAME, REPLAYED BY THE ENGINE'S OWN RULES. The extension has no 4-player rules of its own --
# chess.js cannot represent a 14x14 board with four seats, and reimplementing castling, promotion
# and elimination in JS to draw a review would be a second rulebook to keep in step with this one.
# Tetrarch's package already parses chess.com's PGN4 and steps it, handing back a FEN4 per ply
# "for a viewer to render without knowing any rules" (pgn4.replay's own words), so the analysis
# page asks for that instead of guessing.
def do_pgn4(data):
    # The engine runs as a SUBPROCESS for searching, so its package was never on this
    # interpreter's path -- importing it here needs the repo added first.
    try:
        if _repo not in sys.path:
            sys.path.insert(0, _repo)
        from tetrarch import pgn4
    except Exception as e:
        return {'error': f'Tetrarch package unavailable ({_repo}): {e}'}
    text = data.get('pgn4') or ''
    if not text.strip():
        return {'error': 'no PGN4 given'}
    try:
        game = pgn4.parse(text)
        frames, terminations = pgn4.replay(game)
    except Exception as e:
        # a malformed game is the user's paste, not a crash: name the ply if the parser knew it
        ply = getattr(e, 'ply', None)
        return {'error': str(e), 'ply': ply}
    return {'tags': game.tags, 'mode': str(game.mode), 'setup': game.setup,
            'variant': game.variant, 'frames': frames, 'terminations': terminations}

if __name__ == '__main__':
    serve({'analyse': do_analyse, 'configure': do_configure, 'pgn4': do_pgn4}, on_close=_engine.kill, on_arrival=_number)
