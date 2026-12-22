#!/usr/bin/env python3
# Chrome Native Messaging host for a NATIVE UCI engine -- the "Remote Engine" without a server.
#
# Chrome launches this on stdin/stdout when the extension calls
# chrome.runtime.connectNative('com.<slug>.host'); there is NO listening port and nothing to
# start by hand. One source file serves several engines: the installer copies it to
# <slug>-host.py (e.g. sf18-native-host.py) and writes the engine's absolute path into a
# sibling <slug>.path file. Optional sibling <slug>.nnue-dir points at a directory of
# Fairy-Stockfish variant nets (EvalFile is switched per UCI_Variant).
#
# Threads/Hash: the host opens with a full-power DEFAULT (all CPU cores, 2048 MB) so it's strong
# even before the extension configures it -- but the extension's Threads/Hash sliders DO override
# these (a native engine isn't sandboxed, so the sliders control it just like the WASM engines).
import sys, os, glob, struct, json, threading, traceback, datetime, asyncio, concurrent.futures

_DIR = os.path.dirname(os.path.abspath(__file__))
_SLUG = os.path.basename(os.path.abspath(sys.argv[0] if sys.argv else __file__))
_SLUG = _SLUG[:-len('-host.py')] if _SLUG.endswith('-host.py') else _SLUG

# host defaults -- the whole point of running native (change here, in the open, if ever needed)
FULL_THREADS = os.cpu_count() or 8
FULL_HASH_MB = 2048

_LOG = os.path.join(_DIR, 'host-debug.log')
def _dbg(m):
    try:
        with open(_LOG, 'a') as f:
            f.write(f"{datetime.datetime.now().isoformat()} pid={os.getpid()} [{_SLUG}] {m}\n")
    except Exception:
        pass
_dbg(f"START py={sys.executable} argv={sys.argv}")

try:
    import chess.engine, chess.variant
    from chess.engine import MANAGED_OPTIONS
except Exception:
    _dbg("IMPORT FAILED:\n" + traceback.format_exc())
    raise

def _read_sibling(name):
    p = os.path.join(_DIR, name)
    if not os.path.isfile(p):
        return None
    # The README's Windows recipe has the user write these by hand. Windows PowerShell 5.1's `>`
    # writes UTF-16 with a BOM, which utf-8-sig cannot decode (the host would die at import), and
    # Explorer's "Copy as path" wraps the path in double quotes.
    try:
        raw = open(p, 'rb').read()
        text = raw.decode('utf-16' if raw[:2] in (b'\xff\xfe', b'\xfe\xff') else 'utf-8-sig')
    except Exception as e:
        _dbg(f"cannot read {name}: {e!r} -- save it as plain UTF-8 text")
        return None
    text = text.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in '"\'':
        text = text[1:-1].strip()
    return text or None

# What to do about a broken setup differs by OS: only macOS and Linux have an installer for this
# host; on Windows the README's native-engine steps are done by hand.
def _setup_hint(what):
    if sys.platform == 'win32':
        return {'path': f"write the engine's full path into {_SLUG}.path beside this host (README, native engines, Windows step 1)",
                'nets': 'fetch them with fetch-fairy-nets.py (README, native engines, Windows step 5)'}[what]
    return {'path': 're-run the native installer (see the README)',
            'nets': 're-run the installer to fetch the nets'}[what]

def _resolve_engine():
    path = _read_sibling(f'{_SLUG}.path')
    if path and os.path.isfile(path):
        return path
    _dbg(f"no usable {_SLUG}.path ({path!r}); giving up -- {_setup_hint('path')}")
    raise SystemExit(f"{_SLUG}: engine path missing -- {_setup_hint('path')}")

_NNUE_DIR = _read_sibling(f'{_SLUG}.nnue-dir')

# WINDOWS: stdio MUST be binary, as in tetrarch-host.py -- the CRT turns \n into \r\n on a text-mode
# handle, inside the length prefix as readily as the JSON, and Chrome just reports the host as
# unavailable. No-op everywhere else.
if sys.platform == 'win32':
    import msvcrt
    for _f in (sys.stdin, sys.stdout):
        try:
            msvcrt.setmode(_f.fileno(), os.O_BINARY)
        except Exception:
            pass

# --- native messaging framing (4-byte LE length prefix + UTF-8 JSON) --------- #
_stdout_lock = threading.Lock()
# A few MB is plenty for any real UCI/tbprobe frame; a length this large only comes from a corrupt
# prefix (four stray bytes), and reading that many bytes off stdin is itself the hang -- exit cleanly
# (like a closed port) instead of trying.
_MAX_MESSAGE_BYTES = 8 * 1024 * 1024
def read_message():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    n = struct.unpack('<I', raw)[0]
    if n > _MAX_MESSAGE_BYTES:
        return None  # corrupt length prefix -- treat like Chrome closed the port
    return json.loads(sys.stdin.buffer.read(n).decode('utf-8'))

def send_message(obj):
    data = json.dumps(obj).encode('utf-8')
    with _stdout_lock:
        sys.stdout.buffer.write(struct.pack('<I', len(data)))
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()

# --- response formatting (kept identical to remote-engine.py) --------------- #
def raw_score(score):
    """UCI's own words, side to move relative: 'cp 35', 'mate -3'. str() of a python-chess score
    reads '+35' and '#-3'."""
    rel = score.relative
    return f'mate {rel.mate()}' if rel.is_mate() else f'cp {rel.score()}'


def format_line(line, terminal, bestmove, in_check=False):
    if line.get('pv'):
        pv = [str(m) for m in line.get('pv')]
        pov = line.get('score')
        is_mate = pov.is_mate()
        formatted = {
            'depth': line.get('depth'), 'seldepth': line.get('seldepth'),
            'multipv': line.get('multipv'), 'nodes': line.get('nodes'),
            'nps': line.get('nps'), 'hashfull': line.get('hashfull'),
            'tbhits': line.get('tbhits'), 'time': line.get('time'),
            'move': pv[0], 'pv': pv,
            'rawScore': raw_score(pov),
        }
        white = pov.white()
        if is_mate:
            formatted['mate'] = white.mate()
        else:
            formatted['score'] = white.score()
        # an aspiration re-search: shown, but never certified against (see on_native_info)
        if line.get('lowerbound') or line.get('upperbound'):
            formatted['bound'] = True
        wdl = line.get('wdl')  # present only when the engine declares UCI_ShowWDL
        if wdl is not None:
            try:
                w = wdl.white()  # permille from White's side
                formatted['wdl'] = [w.wins, w.draws, w.losses]
            except Exception:
                pass  # unexpected wdl shape (old python-chess) -- omit it, never crash analyse
        return formatted
    depth = line.get('depth', 0)
    if terminal:
        score = line.get('score')
        if score is not None and score.is_mate():
            return {'move': '(none)', 'depth': depth,
                    'rawScore': raw_score(score), 'mate': score.white().mate()}
        if score is None and in_check:
            # a mated position gets NO info lines (score None); without this the popup falls
            # into the cp branch and shows "Stalemate!"/"Draw" for a checkmate
            return {'move': '(none)', 'depth': depth, 'rawScore': 'mate 0', 'mate': 0}
        return {'move': '(none)', 'depth': depth,
                'rawScore': raw_score(score) if score is not None else 'cp 0',
                'score': score.white().score() if score is not None else 0}
    if bestmove is not None and bestmove != chess.Move.null():
        return {'move': bestmove.uci(), 'depth': depth,
                'pv': [bestmove.uci()], 'rawScore': 'cp 0', 'score': 0}
    return {'move': '(none)', 'depth': depth, 'rawScore': 'cp 0', 'score': 0}

def format_lines(lines, terminal, bestmove, in_check=False):
    lines = [format_line(l, terminal, bestmove, in_check) for l in (lines or [{}])]
    if 'pv' not in lines[0]:
        return {'bestmove': '(none)', 'threat': '(none)', 'lines': lines}
    pv0 = lines[0]['pv']
    best, threat = pv0[0], pv0[1] if len(pv0) > 1 else '(none)'
    # a partial deeper iteration can change the engine's FINAL bestmove after the last
    # completed info line -- the true bestmove wins
    if bestmove is not None and bestmove != chess.Move.null() and bestmove.uci() != best:
        best, threat = bestmove.uci(), '(none)'
    return {'bestmove': best, 'threat': threat, 'lines': lines}

# --- engine state (opened LAZILY: a `ping` availability probe must NOT launch the engine, so the
# extension can cheaply check which native engines are installed without spawning Stockfish x N) --- #
_ENGINE_PATH = _resolve_engine()  # cheap: reads the sibling .path, validates it exists
engine = None
# True only once the open (or relaunch) below has also set Threads/Hash/WDL/net and re-applied the
# panel's options. get_engine's lock-free fast path checks it: `engine` is published before those
# setoptions, and an analyse started in that window would have its search stopped by the next
# configure and come back as a normal shallow answer, unflagged.
_engine_ready = False
_engine_init_lock = threading.Lock()
engine_options = {}
engine_lock = threading.Lock()
request_lock = threading.Lock()
request_counter = 0
# The analysis a search is streaming from, so a NEWER request can cut it short. Noticing the
# supersession only on the old search's next `info` frame costs hundreds of ms at depth, with the
# panel's progress bar on screen and no move under it. MEASURED with one analyse superseded
# mid-search (1 thread, SF18, 8s budget): first frame of the new position after 443 / 220 / 645ms
# that way; stopping the old search makes the wait the engine's own stop latency. Best effort: an
# engine that ignores `stop` still ends on its own time limit, and the request_counter check below
# is what actually decides whose result is used.
current_analysis = None
# The search a configure cut short. A configure marks THAT search only, never the global
# request_counter: that would also kill an analyse already numbered but not yet recorded in
# current_analysis, and the panel sends its MultiPV configure and the analyse back to back.
configure_cut = None

def _set_if_declared(key, value):
    try:
        if key in engine.options:
            engine.configure({key: value})
    except _START_TIMEOUTS:
        _kill_hung(engine, f"the engine did not take {key}")   # as in _apply_option
    except Exception as e:
        _dbg(f"couldn't set {key}={value}: {e}")

# An engine the hung-search watchdog closed. Marked here because the closed process's exit may never be
# reported once its event loop has shut down, and _engine_dead would then hand the closed engine out again.
_killed_engine = None
# A search still running this long past its own time budget is HUNG (the engine stopped answering, even
# `stop`): it held engine_lock, so every later search and configure from every tab queued behind it until
# the page was reloaded. The process is killed, the search answers an error, the next request relaunches.
HUNG_SEARCH_GRACE_S = 10
# How long an engine may take to START a search (python-chess's timeout; past it readyok never came, or the
# last search ignores `stop`). Left running after that, every later search failed at once, so it is killed
# too. A fresh process gets longer: loading a big net or Hash from a slow disk is not a hang, and killed at
# 10 s it would be relaunched into the same wait on every search.
START_LIMIT_S = 10
FIRST_START_LIMIT_S = 60
# two types before Python 3.11
_START_TIMEOUTS = (asyncio.TimeoutError, concurrent.futures.TimeoutError)

def _kill_hung(eng, why):
    global _killed_engine
    _dbg(f"{why}: killing the engine")
    _killed_engine = eng
    try:
        eng.close()   # thread-safe, does not wait; the search then ends with an error (measured: test-hung-engine.py)
    except Exception:
        pass

def _engine_dead(e):
    if e is _killed_engine:
        return True
    try:
        return e.protocol.returncode.done()
    except Exception:
        return False

def get_engine():
    global engine, _engine_ready
    e = engine
    if e is not None and _engine_ready and not _engine_dead(e):
        return e
    with _engine_init_lock:
        # A DEAD ENGINE IS RELAUNCHED. Killed by the OS under memory pressure, by the user, or crashed
        # on a position, a cached dead engine would answer "engine event loop dead" until every tab on
        # this host closed, since the background restarts a host only when its last port goes. The new
        # process gets the options the panel set on the old one (Threads, Hash, MultiPV, Elo, variant
        # + net), as tetrarch-host.py does on a relaunch.
        relaunch = engine is not None and _engine_dead(engine)
        if relaunch:
            try:
                code = engine.protocol.returncode.result()
            except Exception:   # a watchdog-killed engine's exit may not be reported yet
                code = 'killed'
            _dbg(f"engine died (exit code {code}); relaunching")
            try:
                engine.close()
            except Exception:
                pass
            engine = None
        if engine is None:
            _engine_ready = False
            _dbg(f"opening engine: {_ENGINE_PATH}")
            # CREATE_NO_WINDOW on Windows, as tetrarch-host.py does: python-chess adds no flag of its
            # own, so a console for the engine can open in front of the game on each launch and
            # relaunch. POSIX refuses any creationflags, hence the gate.
            popen_args = {}
            if sys.platform == 'win32':
                import subprocess
                popen_args['creationflags'] = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
            engine = chess.engine.SimpleEngine.popen_uci(_ENGINE_PATH, **popen_args)
            engine.timeout = FIRST_START_LIMIT_S   # until its first search has started (_run_analysis)
            # full-power default; the extension's configure (Threads/Hash sliders) overrides this. A
            # relaunch starts at the panel's values instead: the full 2048 MB Hash first would be the
            # very allocation that got the last process killed under memory pressure.
            threads = engine_options.get('Threads', FULL_THREADS)
            hash_mb = engine_options.get('Hash', FULL_HASH_MB)
            _set_if_declared('Threads', threads)
            _set_if_declared('Hash', hash_mb)
            _set_if_declared('UCI_ShowWDL', True)
            _apply_variant_net(None)
            _dbg(f"engine ready: Threads={threads} Hash={hash_mb}")
            if relaunch:
                for key, value in list(engine_options.items()):
                    if key not in ('Threads', 'Hash'):
                        _apply_option(key, value)
            _engine_ready = True
    return engine

def _apply_variant_net(variant):
    # Fairy-Stockfish: each variant has its own net; standard chess uses the nn-* net.
    if not _NNUE_DIR:
        return
    prefix = 'nn' if variant in (None, 'chess', 'fischerandom') else variant
    hits = sorted(glob.glob(os.path.join(_NNUE_DIR, f'{prefix}-*.nnue')))
    if hits:
        _set_if_declared('EvalFile', hits[0])
        _set_if_declared('Use NNUE', True)
        _dbg(f"EvalFile -> {hits[0]}")
    else:
        _dbg(f"no net for {prefix} in {_NNUE_DIR} -- classical eval ({_setup_hint('nets')})")

# The board states Stockfish 19 refuses with a CRITICAL ERROR and exit 1 (each one run against it);
# the piece budget beyond the starting set is _over_promotion_budget below.
# Not here: BAD_CASTLING_RIGHTS and the too-many/impossible-check states (searched without
# complaint), and INVALID_EP_SQUARE (repaired in do_analyse instead).
_ENGINE_KILLING_STATUS = (chess.STATUS_EMPTY | chess.STATUS_NO_WHITE_KING | chess.STATUS_NO_BLACK_KING
                          | chess.STATUS_TOO_MANY_KINGS | chess.STATUS_PAWNS_ON_BACKRANK
                          | chess.STATUS_OPPOSITE_CHECK | chess.STATUS_TOO_MANY_WHITE_PAWNS
                          | chess.STATUS_TOO_MANY_BLACK_PAWNS | chess.STATUS_TOO_MANY_WHITE_PIECES
                          | chess.STATUS_TOO_MANY_BLACK_PIECES)

def _over_promotion_budget(board):
    # Stockfish 19's FEN parser also refuses a side whose pieces beyond the starting set (a 2nd queen,
    # a 3rd rook, bishop or knight) outnumber its missing pawns: "Unsupported position. Too many
    # pieces for WHITE" and exit 1, on boards python-chess rates status 0 (8 pawns plus a 2nd queen,
    # a scraped h1 rook read as a queen). Same formula as its Position::set. Only the base FEN needs
    # it: a legal promotion spends a pawn for its piece.
    for color in chess.COLORS:
        extra = sum(max(0, len(board.pieces(pt, color)) - base)
                    for pt, base in ((chess.KNIGHT, 2), (chess.BISHOP, 2), (chess.ROOK, 2), (chess.QUEEN, 1)))
        if extra > 8 - len(board.pieces(chess.PAWN, color)):
            return True
    return False

def do_analyse(data, mid):
    global request_counter, current_analysis
    get_engine()  # open on first real use (not on a ping probe)
    with request_lock:
        request_counter += 1
        request_id = request_counter
        stale = current_analysis
        # The width can travel with the request, so it never depends on which of a configure and an
        # analyse sent together takes the engine lock first (the lock is not FIFO). Stored as the
        # option under request_lock, so the panel's matching configure -- kept for older hosts --
        # finds nothing to change whichever thread gets here first, and cuts no search.
        if isinstance(data.get('multipv'), int) and data['multipv'] > 0:
            engine_options['MultiPV'] = data['multipv']
    # BEFORE the engine lock, which the outstanding search is holding: `stop` is the only thing that
    # can make it let go promptly. SimpleAnalysisResult.stop() hands the call to the engine's own
    # loop thread (call_soon_threadsafe) and is idempotent on a finished search.
    if stale is not None:
        try:
            stale.stop()
        except Exception:
            pass
    with engine_lock:
        # The engine is read again under the lock. The call above ran before the wait, and the search
        # this request queued behind can lose its engine (OOM kill, crash): the dead one would answer
        # "engine event loop dead", or a relaunch still sending its setoptions would stop this search
        # early, unflagged. get_engine never takes engine_lock, so a dead engine is relaunched here by
        # the request that found it.
        eng = get_engine()
        variant = engine_options.get('UCI_Variant')
        if variant in (None, 'chess', 'fischerandom'):
            board = chess.Board(data['fen'],
                                chess960=(variant == 'fischerandom'
                                          or bool(engine_options.get('UCI_Chess960'))))
            # Refused here, before the engine sees it: Stockfish 19 answers each of these with
            # "CRITICAL ERROR ... Unsupported position" and exits (18 segfaults on a missing king), so
            # the reply would be only "engine event loop dead" and the next request would pay an
            # engine relaunch. An en-passant square no double push could have left ("w ... e3") kills
            # it the same way and python-chess sends it as given, so it is dropped: it cannot enable
            # any capture. Variant boards define their own status rules.
            status = board.status()
            if status & chess.STATUS_INVALID_EP_SQUARE:
                board.ep_square = None
            bad = status & _ENGINE_KILLING_STATUS
            if bad:
                _dbg(f"refused {data['fen']!r}: status {int(bad):#x}")
                raise ValueError('illegal position')
            if _over_promotion_budget(board):
                _dbg(f"refused {data['fen']!r}: more promoted pieces than missing pawns")
                raise ValueError('illegal position')
        else:
            board = chess.variant.find_variant(variant)(data['fen'])
        if data.get('moves'):
            for mv in data['moves'].split():
                board.push_uci(mv)   # raises on an illegal move (push() would take it and kill the engine)
        # A NODES or DEPTH budget when the caller asks for one, time otherwise. Nodes and depth make
        # two reviews of the same game comparable across machines, which a wall-clock budget never
        # is. `time` travels with them and stays the ceiling, so an older caller or host keeps
        # working unchanged.
        depth = data.get('depth')
        nodes = data.get('nodes')
        if isinstance(nodes, int) and nodes > 0:
            limit = chess.engine.Limit(nodes=nodes, time=data['time'] / 1000)
        elif isinstance(depth, int) and depth > 0:
            limit = chess.engine.Limit(depth=depth, time=data['time'] / 1000)
        else:
            limit = chess.engine.Limit(time=data['time'] / 1000)
        try:
            multipv = int(engine_options.get('MultiPV', 1))
        except (TypeError, ValueError):
            multipv = 1
        if 'multipv' not in eng.options:
            multipv = 1
        else:
            # Humanize asks for MultiPV 20; some engines declare a smaller max (python-chess
            # rejects an out-of-range value: "expected value for option 'MultiPV' to be at
            # most N"). Clamp to what this engine actually accepts.
            opt = eng.options['MultiPV']
            if opt.max is not None:
                multipv = min(multipv, opt.max)
            if opt.min is not None:
                multipv = max(multipv, opt.min)
        terminal = not any(board.legal_moves)  # game-over is a property of the POSITION
        in_check = board.is_check()            # terminal + in_check = checkmate, not stalemate
        budget_s = data['time'] / 1000
        watchdog = threading.Timer(budget_s + HUNG_SEARCH_GRACE_S, _kill_hung,
                                   args=(eng, f"search still running {HUNG_SEARCH_GRACE_S}s past its {budget_s:.1f}s budget"))
        watchdog.daemon = True
        try:
            return _run_analysis(eng, board, limit, multipv, mid, request_id, terminal, in_check, watchdog)
        except _START_TIMEOUTS:
            _kill_hung(eng, "the engine did not start the search")
            raise
        finally:
            watchdog.cancel()

def _run_analysis(eng, board, limit, multipv, mid, request_id, terminal, in_check, watchdog):
    # do_analyse's search. The watchdog runs from the moment it has started; before that eng.timeout holds.
    global current_analysis
    with eng.analysis(board, limit, multipv=multipv) as analysis:
        watchdog.start()
        eng.timeout = START_LIMIT_S
        with request_lock:
            current_analysis = analysis
        bestmove = None
        def superseded():
            return request_counter != request_id or configure_cut is analysis
        if not superseded():
            for info in analysis:
                if superseded():
                    break  # superseded by a newer position, or cut by a configure
                # STREAM per-depth updates (live depth UI + JS premove certification).
                # Aspiration re-searches (`lowerbound`/`upperbound`) carry an unresolved pv, so
                # they must not feed premove certification -- but they are FORWARDED anyway,
                # flagged, and the popup skips only the certification: during a long search those
                # windows are frequent, and dropping them leaves the panel with no depth/eval/nps
                # updates, sitting on its progress bar.
                if info.get('pv') and info.get('score') is not None:
                    try:
                        send_message({'id': mid, 'info': format_line(info, False, None)})
                    except Exception:
                        pass
            if not superseded():
                bestmove = analysis.wait().move
    with request_lock:
        if current_analysis is analysis:   # only OUR own search; a newer one owns the slot now
            current_analysis = None
    out = format_lines(analysis.multipv, terminal, bestmove, in_check)
    if superseded():
        out['superseded'] = True   # stopped by another request: this is not an answer
    return out

def do_configure(data):
    global configure_cut
    options = data.get('options') or {}
    # The FIRST open takes this configure's Threads/Hash, not all cores and 2048 MB: each options-page
    # port has its own host, so a 4-worker review would open four engines at about 8 GB before
    # shrinking them. Never seeded once open: nothing would apply the value.
    with _engine_init_lock:
        if engine is None:
            for key in ('Threads', 'Hash'):
                value = options.get(key)
                if isinstance(value, int) and not isinstance(value, bool) and value > 0:
                    engine_options.setdefault(key, value)
    get_engine()  # a configure is a real use -> open the engine (a ping never gets here)
    # Stop the outstanding search BEFORE taking engine_lock, mirroring do_analyse's pre-lock
    # stale.stop() -- without this a Threads/Hash change queues behind whatever search is running.
    # The search it stops was not answered: configure_cut marks its frame superseded, and the panel
    # searches the position again.
    with request_lock:
        # Nothing to change -> nothing to stop: the panel re-sends a width the analyse carried.
        if all(k in engine_options and engine_options[k] == v for k, v in options.items()):
            return {'ok': True}
        stale = current_analysis
        if stale is not None:
            configure_cut = stale
    if stale is not None:
        try:
            stale.stop()
        except Exception:
            pass
    with engine_lock:
        get_engine()  # again under the lock: the engine may have died while this waited
        for key, value in options.items():
            engine_options[key] = value
            _apply_option(key, value)
        return {'ok': True}

def _apply_option(key, value):
    # One option onto the running engine; also what a relaunch re-applies.
    if engine is _killed_engine:
        return   # killed by an earlier option of the same configure: the relaunch applies this one too
    if key == 'UCI_Variant':
        _apply_variant_net(value if value != 'chess' else None)
    if key.lower() in MANAGED_OPTIONS:
        return
    if key not in engine.options:
        return
    # A spin outside the engine's own range is clamped to it, as do_analyse does for MultiPV.
    # python-chess refuses it outright, and for the Elo cap that is the worst outcome: with
    # UCI_LimitStrength, sent just before it, already on, a distro Stockfish 14/15 (UCI_Elo
    # 1350-2850) asked for 3000 would play at its default 1350 while the panel showed 3000.
    # engine_options keeps the value the panel sent, so its repeat is still recognised as no change.
    opt = engine.options[key]
    if getattr(opt, 'type', None) == 'spin' and isinstance(value, int) and not isinstance(value, bool):
        clamped = value
        if opt.max is not None:
            clamped = min(clamped, opt.max)
        if opt.min is not None:
            clamped = max(clamped, opt.min)
        if clamped != value:
            _dbg(f"{key}={value} is outside this engine's {opt.min}-{opt.max}; set {clamped}")
            value = clamped
    try:
        engine.configure({key: value})
    except _START_TIMEOUTS:
        # the last search ignores `stop`; the relaunch gets this value from engine_options
        _kill_hung(engine, f"the engine did not take {key}")
    except Exception as e:
        _dbg(f"configure {key}={value} failed: {e}")

# --- Syzygy tablebases, probed DIRECTLY (python-chess), no engine involved ------------------- #
# The extension's local-tablebase feature: the service worker sends the user's folder path and a
# FEN; the answer mimics the lichess tablebase API's shape ({category, dtz, moves:[...]}) so the
# panel's existing consumer needs no second parser. Any missing WDL table -- a 6-man position over a
# 3-4-5 set, a half-copied folder -- raises here and returns an error, which is the worker's cue
# to fall back to the online endpoint for that position. Castling rights are refused loudly:
# Syzygy cannot represent them, and a silent wrong answer would outrank the engine's real move.
_tb_cache = {}     # folder path -> open_tablebase handle (kept for the host's lifetime)
_TB_CATEGORY = {2: 'win', 1: 'cursed-win', 0: 'draw', -1: 'blessed-loss', -2: 'loss'}

def _tb_open(path):
    if not path or not os.path.isdir(path):
        raise ValueError('tablebase folder not found')
    if path not in _tb_cache:
        import chess.syzygy
        _tb_cache[path] = chess.syzygy.open_tablebase(path)
    return _tb_cache[path]

def do_tbinfo(data):
    path = data.get('path') or ''
    if not path or not os.path.isdir(path):
        return {'error': 'folder not found'}
    import re
    men = {}
    for f in os.listdir(path):
        # table names only: macOS '._KQvK.rtbw' AppleDouble twins on exFAT/FAT/SMB would double the
        # count and read as 6-7 man tables; same rule as tb-store.js
        if re.match(r'K[KQRBNP]*vK[KQRBNP]*\.rtbw\Z', f):
            n = len(f[:-5].replace('v', ''))
            men[n] = men.get(n, 0) + 1
    return {'men': men, 'tables': sum(men.values())}

def do_tbprobe(data):
    import chess as _c
    import chess.syzygy as _s
    fen = data.get('fen') or ''
    board = _c.Board(fen)
    if board.castling_rights:
        return {'error': 'castling rights: syzygy cannot represent them'}
    if not board.is_valid():
        return {'error': 'illegal position'}
    tb = _tb_open(data.get('path'))

    # A set without some DTZ table still knows the verdict (Settings offers a "WDL only" download):
    # the distance is None, as the in-browser route answers it, instead of the whole probe failing
    # and sending every position of a WDL-only folder online. A missing WDL table still fails the
    # probe: then there is no verdict to give.
    def dtz_or_none(b):
        try:
            return tb.probe_dtz(b)
        except _s.MissingTableError as e:
            if 'dtz table' in str(e):
                return None
            raise

    # The tables answer for a position reached by a zeroing move (clock 0); the board's own halfmove
    # clock decides the 50-move rule. A win whose zeroing move lies more than 100 plies past the
    # clock is a 50-move draw, as lila-tablebase reports it (syzygy.js halfmoveCategory is the
    # in-browser twin). No distance (WDL-only set): the WDL verdict stands. A checkmate is a loss at
    # any clock (mate beats the 50-move rule).
    def _tb_halfmove_category(category, dtz, clock, mate=False):
        if mate or dtz is None or clock <= 0 or clock + abs(dtz) <= 100:
            return category
        return {'win': 'cursed-win', 'loss': 'blessed-loss'}.get(category, category)
    try:
        wdl = tb.probe_wdl(board)      # side-to-move relative, like the lichess API
        dtz = dtz_or_none(board)
        moves = []
        for mv in board.legal_moves:
            san = board.san(mv)
            zeroing = board.is_zeroing(mv)
            board.push(mv)
            # each move's verdict is from the perspective of the side to move AFTER it, exactly
            # like the lichess API (the panel picks moves[0] on that convention: a move to 'loss'
            # loses FOR THEM, i.e. what we want) -- so NO negation here
            child_dtz = dtz_or_none(board)
            child_wdl = tb.probe_wdl(board)
            mate = board.is_checkmate()
            stale = board.is_stalemate()
            child_clock = board.halfmove_clock    # 0 after a zeroing move, the root's + 1 otherwise
            board.pop()
            moves.append({'uci': mv.uci(), 'san': san,
                          'category': _tb_halfmove_category(_TB_CATEGORY.get(child_wdl, 'unknown'), child_dtz, child_clock, mate),
                          'dtz': child_dtz,
                          'checkmate': mate, 'stalemate': stale, 'zeroing': zeroing})
        # lila-tablebase's MoveInfo::sort_key: category, a mating move, a stalemating move, then
        # ZEROING preferred unless they are winning, then dtz (fastest win / longest defense).
        # Plain (rank, -dtz) shuffles a won game into a repetition draw: after a capture the child
        # dtz restarts the NEXT phase, so the capture sorts behind the check that merely keeps it
        # available.
        rank = {'loss': 0, 'blessed-loss': 1, 'draw': 2, 'cursed-win': 3, 'win': 4, 'unknown': 5}
        # dtz ranks only when every move has one (syzygy.js sortMovesLikeLichess): a WDL-only set
        # counts just the zeroing moves, and a partial list puts a hung rook first.
        all_dtz = all(m['dtz'] is not None for m in moves)
        moves.sort(key=lambda m: (
            rank[m['category']],
            not m['checkmate'],
            not m['stalemate'],
            m['zeroing'] != (m['category'] not in ('win', 'cursed-win')),
            -m['dtz'] if all_dtz else 0))
        return {'category': _tb_halfmove_category(_TB_CATEGORY.get(wdl, 'unknown'), dtz, board.halfmove_clock,
                                                  board.is_checkmate()),
                'dtz': dtz, 'moves': moves, 'source': 'local'}
    except (_s.MissingTableError, KeyError) as e:
        return {'error': f'missing table: {e}'}

# THE HOST'S PROTOCOL REVISION. The installer COPIES this file out of the extension, so updating the
# extension never updates the host Chrome runs. `ping` reports this number; the panel calls a host
# below its NATIVE_HOST_PROTOCOL (or one that reports none) out of date and says to re-run the
# installer. Bump it in every native-host/*-host.py and in popup.js together.
HOST_PROTOCOL = 2

def handle(msg):
    mid = msg.get('id')
    cmd = msg.get('cmd')
    try:
        if cmd == 'ping':
            send_message({'id': mid, 'ok': True, 'protocol': HOST_PROTOCOL})  # installed & alive; does NOT open the engine
        elif cmd == 'analyse':
            send_message({'id': mid, **do_analyse(msg, mid), 'done': True})
        elif cmd == 'configure':
            send_message({'id': mid, **do_configure(msg)})
        elif cmd == 'tbprobe':
            send_message({'id': mid, **do_tbprobe(msg)})   # no engine opened: a pure file probe
        elif cmd == 'tbinfo':
            send_message({'id': mid, **do_tbinfo(msg)})
        else:
            send_message({'id': mid, 'error': f"unknown cmd {cmd!r}"})
    except Exception as e:  # never let one bad request kill the host
        # Never an empty error: python-chess's 10 s timeouts (uciok, the first search's readyok) and
        # a cancelled search have no message, and the panel and Game Review test the field for
        # truth, so '' would read as a finished search with no move.
        send_message({'id': mid, 'error': str(e) or type(e).__name__})

def main():
    # reader loop that never blocks on a search: each message runs on its own thread,
    # so a newer 'analyse' bumps request_counter and supersedes the old one
    while True:
        msg = read_message()
        if msg is None:
            break  # Chrome closed the port
        threading.Thread(target=handle, args=(msg,), daemon=True).start()
    try:
        engine.timeout = START_LIMIT_S   # quit() waits as long as this for a hung engine
        engine.quit()
    except Exception:
        pass
    # Chrome has closed the port. A worker thread may still be mid-write on stdout, holding the
    # BufferedWriter's lock; letting the interpreter finalize normally makes it flush std files,
    # fail to take that lock and abort -- Py_FatalError -> SIGABRT, i.e. a real "Python quit
    # unexpectedly" crash report. Nothing here needs persisting, so leave without finalizing.
    os._exit(0)

if __name__ == '__main__':
    main()
