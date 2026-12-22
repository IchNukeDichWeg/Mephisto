# Mephisto remote engine - runs a local UCI chess engine (Stockfish, Fairy-Stockfish, ...) and lets
# the browser extension talk to it over localhost. Keep this window open while you play, then set the
# extension's Engine to "Remote Engine".
#
# Requires:  pip install python-chess flask
#
# Examples:
#   python remote-engine.py /usr/bin/stockfish -o "Skill Level":15 -o SyzygyPath:/path/to/syzygy -p 9090
#
# The extension sets the variant (Standard or Chess960), the Elo cap, Hash, Threads, the line count
# and Premove itself with every search: -o for those lasts only until it connects.

import argparse
import asyncio
import concurrent.futures
import json
import sys
import threading

try:
    import chess
    import chess.engine
    import chess.variant
    from chess.engine import MANAGED_OPTIONS
    from flask import Flask, request
    from werkzeug.exceptions import HTTPException
except ImportError as e:
    sys.exit(f"Missing required package: {getattr(e, 'name', e)}\n"
             f"Install everything this script needs with:\n"
             f"    pip install python-chess flask")

engine = None
engine_options = {}
request_counter = 0
current_analysis = None  # the search running now, so a newer /analyse can stop it at once
configure_cut = None     # the search a /configure stopped, so its answer says superseded
requested_options = {}   # every value /configure was sent, taken or not: what "nothing to change" compares
refused_keys = set()     # the keys the engine did not take, for a /configure that changes nothing
engine_lock = threading.Lock()
request_lock = threading.Lock()

app = Flask(__name__)


# Sites allowed for direct page fetches. The panel's own calls come through the service worker with
# a chrome-extension:// Origin, so this list never decides a real panel request.
ALLOWED_HOSTS = {'www.chess.com', 'lichess.org', 'blitztactics.com', 'taketaketake.com',
                 'www.taketaketake.com', 'tactics.chessbase.com'}


@app.before_request
def _reject_foreign_origins():
    # Only the extension, the listed sites and no-Origin callers (curl) may drive this server; page
    # script cannot spoof Origin.
    origin = request.headers.get('Origin', '')
    if not origin or origin.startswith('chrome-extension://'):
        return
    host = origin.split('://', 1)[-1].split('/', 1)[0].split(':', 1)[0]
    if host not in ALLOWED_HOSTS:
        return {'error': 'forbidden origin'}, 403


parser = argparse.ArgumentParser(description='A backend to remotely communicate with a chess engine over UCI.')
parser.add_argument('executable', action='store', help='The path to the UCI chess engine executable.')
parser.add_argument('--option', '-o', dest='options', action='append',
                    help='Options to configure the engine, as NAME:VALUE (e.g. -o Hash:128).')
# The worker's relay allowlist (BACKEND_URLS) pins 9090.
parser.add_argument('--port', '-p', dest='port', action='store', type=int, default=9090,
                    help='The port to run the server on. The extension only calls 9090, so any other '
                         'port is for testing by hand. (default: 9090)')
args = parser.parse_args()


def set_option(key, value):
    # Apply one option, keeping the value's native type (int/bool from JSON). Returns False when the
    # engine did not take it. engine_options keeps only what the engine took, as it took it.
    key = str(key).strip()
    if not key:
        return True
    if key.lower() in MANAGED_OPTIONS:
        engine_options[key] = value
        return True  # python-chess manages these itself; setting them directly would fight it
    if key not in engine.options:
        print(f"ignoring option '{key}' - this engine doesn't offer it")
        return False
    # Clamp a spin to the engine's range: python-chess refuses it, and a cap of 3000 on a UCI_Elo
    # that stops at 2850 left the engine at its DEFAULT Elo (1350 on Stockfish 11).
    opt = engine.options[key]
    if getattr(opt, 'type', None) == 'spin' and not isinstance(value, bool):
        try:
            number = int(value)
        except (TypeError, ValueError):
            number = None
        if number is not None:
            clamped = min(number, opt.max) if opt.max is not None else number
            clamped = max(clamped, opt.min) if opt.min is not None else clamped
            if clamped != number:
                print(f"{key} = {value} is outside this engine's range {opt.min}-{opt.max} - using {clamped}")
                value = clamped
    try:
        engine.configure({key: value})
    except START_TIMEOUTS:
        # the last search ignores `stop`; a fresh process has no search to wait for, so this ends
        kill_hung(engine)
        relaunch_if_dead()
        return set_option(key, value)
    except Exception as ex:
        print(f"couldn't set {key} = {value}: {ex}")
        return False
    engine_options[key] = value
    return True


def take_options(keys):
    # Apply and remember the panel's (key, value) pairs. Returns the keys the engine did not take.
    refused = []
    for (key, value) in keys:
        if set_option(key, value):
            refused_keys.discard(key)
        else:
            refused.append(key)
            refused_keys.add(key)
        requested_options[key] = value
    return refused


# As in uci-native-host.py: a search still running this long past its own time budget is HUNG (the engine
# stopped answering, even `stop`). It held engine_lock, so every later request waited behind it until this
# script was restarted. The process is killed, the search answers an error, the next request relaunches.
HUNG_SEARCH_GRACE_S = 10
# How long an engine may take to START a search (python-chess's timeout; past it readyok never came, or the
# last search ignores `stop`), as in uci-native-host.py. A fresh process gets longer: loading a big net or
# Hash from a slow disk is not a hang, and killed at 10 s it would be relaunched into the same wait each time.
START_LIMIT_S = 10
FIRST_START_LIMIT_S = 60
# two types before Python 3.11
START_TIMEOUTS = (asyncio.TimeoutError, concurrent.futures.TimeoutError)
killed_engine = None     # marked, as a closed process's exit may never be reported


def kill_hung(hung):
    global killed_engine
    print('the engine stopped answering - closing it')
    killed_engine = hung
    try:
        hung.close()   # thread-safe, does not wait; the search then ends with an error
    except Exception:
        pass


def engine_dead():
    if engine is killed_engine:
        return True
    try:
        return engine.protocol.returncode.done()
    except Exception:
        return False


def open_engine(path):
    opened = chess.engine.SimpleEngine.popen_uci(path)
    opened.timeout = FIRST_START_LIMIT_S   # until its first search has started (analyse)
    return opened


def relaunch_if_dead():
    # A dead engine is started again with every option the old one took; otherwise every later
    # request answered 500 until this script was restarted.
    global engine
    if engine is None or not engine_dead():
        return
    print('the engine stopped - starting it again')
    try:
        engine.close()
    except Exception:
        pass
    try:
        engine = open_engine(args.executable)
    except Exception as ex:
        raise chess.engine.EngineTerminatedError(f"couldn't start the engine again: {ex}")
    for (key, value) in list(engine_options.items()):
        set_option(key, value)


# The options the panel sends with every search (popup.js remote_engine_options).
PANEL_SETS = ('Hash', 'Threads', 'MultiPV', 'Premove', 'UCI_Variant', 'UCI_Chess960', 'UCI_LimitStrength',
              'UCI_Elo')


def panel_owned(cli_options):
    owned = {key.lower() for key in PANEL_SETS}
    return [opt.split(':', 1)[0].strip() for opt in cli_options or []
            if ':' in opt and opt.split(':', 1)[0].strip().lower() in owned]


def apply_option(opt):
    # Splits on the FIRST colon only, so Windows paths like C:\syzygy survive.
    if opt is None:
        return
    if ':' not in opt:
        print(f"skipping malformed option '{opt}' - expected NAME:VALUE, e.g. -o Hash:128")
        return
    key, value = opt.split(':', 1)
    set_option(key.strip(), value.strip())


# Flaws Stockfish 19 searches through without complaint (measured). An ep square on the wrong rank
# kills it, so build_board drops any invalid one first.
PLAYABLE_ANYWAY = (chess.STATUS_BAD_CASTLING_RIGHTS | chess.STATUS_INVALID_EP_SQUARE
                   | chess.STATUS_IMPOSSIBLE_CHECK | chess.STATUS_TOO_MANY_CHECKERS)


def over_promotion_budget(board):
    # Stockfish 19 exits on a side with more promoted pieces than missing pawns, which python-chess
    # accepts. The same guard as uci-native-host.py.
    for color in chess.COLORS:
        extra = sum(max(0, len(board.pieces(pt, color)) - base)
                    for pt, base in ((chess.KNIGHT, 2), (chess.BISHOP, 2), (chess.ROOK, 2), (chess.QUEEN, 1)))
        if extra > 8 - len(board.pieces(chess.PAWN, color)):
            return True
    return False


def build_board(fen, moves):
    # Raises ValueError on an illegal move or a position that is not chess: Stockfish exits on one,
    # and board.push() takes any move at all.
    variant = engine_options.get('UCI_Variant')
    if variant is None:
        board = chess.Board(fen)
    elif variant == 'fischerandom':
        board = chess.Board(fen, chess960=True)
    else:
        VariantBoard = chess.variant.find_variant(variant)
        board = VariantBoard(fen)
    if board.status() & chess.STATUS_INVALID_EP_SQUARE:
        # python-chess sends the ep field as given, and Stockfish exits on 'w ... e3'.
        board.ep_square = None
    bad = board.status() & ~PLAYABLE_ANYWAY
    if bad:
        why = [name[7:].lower().replace('_', ' ') for name in dir(chess)
               if name.startswith('STATUS_') and getattr(chess, name) & bad]
        raise ValueError(f"not a legal position ({', '.join(why)})")
    # By board class, not by name: find_variant maps 'chess' and 'standard' to a plain chess.Board.
    if type(board) is chess.Board and over_promotion_budget(board):
        raise ValueError('not a legal position (more promoted pieces than missing pawns)')
    for (ply, move) in enumerate((moves or '').split(), 1):
        try:
            parsed = board.parse_uci(move)
        except ValueError:
            parsed = None
        if not parsed:  # parse_uci returns the null move for '0000'
            raise ValueError(f'move {ply} ({move}) is not legal in that position')
        board.push(parsed)
    return board


def raw_score(score):
    """UCI's own words, side to move relative: 'cp 35', 'mate -3'. str() of a python-chess score
    reads '+35' and '#-3'."""
    rel = score.relative
    return f'mate {rel.mate()}' if rel.is_mate() else f'cp {rel.score()}'


def format_line(line, terminal, bestmove):
    if line.get('pv'): # normal or book move that arrived with a full info line
        pv = [str(v) for v in line.get('pv')]
        score = line.get('score')
        formatted_line = {
            'depth': line.get('depth'),
            'seldepth': line.get('seldepth'),
            'multipv': line.get('multipv'),
            'nodes': line.get('nodes'),
            'nps': line.get('nps'),
            'hashfull': line.get('hashfull'),
            'tbhits': line.get('tbhits'),
            'time': line.get('time'),
            'move': pv[0],
            'pv': pv,
            'rawScore': raw_score(score),
        }
        white = score.white()
        if score.is_mate():
            formatted_line['mate'] = white.mate()
        else:
            formatted_line['score'] = white.score()
        if line.get('lowerbound') or line.get('upperbound'):
            formatted_line['bound'] = True
        wdl = line.get('wdl')  # present only when the engine declares UCI_ShowWDL
        if wdl is not None:
            try:
                w = wdl.white()  # -> Wdl(wins, draws, losses) from White's perspective, permille
                formatted_line['wdl'] = [w.wins, w.draws, w.losses]  # [white, draw, black]
            except Exception:
                pass  # unexpected wdl shape (old python-chess)
        return formatted_line
    # No pv: game over is a property of the POSITION (a book move or a superseded request has no pv
    # either), so key off `terminal`, never off a missing bestmove.
    if terminal: # the side to move has no legal move: real checkmate / stalemate
        score = line.get('score')
        if score is not None and score.is_mate(): # checkmate
            return {'move': '(none)', 'depth': line.get('depth', 0),
                    'rawScore': raw_score(score), 'mate': score.white().mate()}
        return {'move': '(none)', 'depth': line.get('depth', 0), # stalemate
                'rawScore': raw_score(score) if score is not None else 'cp 0',
                'score': score.white().score() if score is not None else 0}
    if bestmove is not None and bestmove != chess.Move.null(): # book move played with no info line
        return {'move': bestmove.uci(), 'depth': line.get('depth', 0),
                'pv': [bestmove.uci()], 'rawScore': 'cp 0', 'score': 0}
    # not terminal and no move yet (request superseded before any info) -- non-fatal placeholder
    return {'move': '(none)', 'depth': line.get('depth', 0), 'rawScore': 'cp 0', 'score': 0}


def format_lines(lines, terminal, bestmove):
    lines = [format_line(line, terminal, bestmove) for line in lines or [{}]]
    if 'pv' in lines[0]:
        pv0 = lines[0].get('pv')
        best, threat = pv0[0], pv0[1] if len(pv0) > 1 else '(none)'
        # A partial deeper iteration can change the FINAL bestmove after the last info line.
        if bestmove is not None and bestmove != chess.Move.null() and bestmove.uci() != best:
            best, threat = bestmove.uci(), '(none)'
        return {'bestmove': best, 'threat': threat, 'lines': lines}
    return {'bestmove': '(none)', 'threat': '(none)', 'lines': lines}


def format_score(score, depth):
    return {
        'is_mate': score.is_mate(),
        'value': score.mate() if score.is_mate() else score.score(),
        'depth': depth,
    }


@app.route('/analyse', methods=['POST'])
def analyse():
    global request_counter, request_lock, current_analysis, configure_cut

    with request_lock:
        request_counter += 1
        request_id = request_counter
        # Stop the superseded search NOW, not at its next info line (measured with Stockfish: a 300 ms
        # request waited up to 5.9 s, 0.37 s with this stop). Under request_lock, so a search either
        # sees the bumped counter or is in current_analysis to be stopped.
        if current_analysis is not None:
            current_analysis.stop()

    with engine_lock:
        relaunch_if_dead()
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return {'error': 'expected a JSON object in the request body'}, 400
        for name in ('fen', 'time'):
            if name not in data:
                return {'error': f"Parameter '{name}' is required"}, 400
        try:
            time_ms = float(data.get('time'))
        except (TypeError, ValueError):
            return {'error': "Parameter 'time' must be a number (milliseconds)"}, 400
        if time_ms <= 0:
            return {'error': "Parameter 'time' must be greater than 0"}, 400

        # The panel's settings ride on every search, for a server started or restarted after the
        # panel's /configure. Only a changed value is applied.
        options = data.get('options')
        sent, changed = [], []
        if isinstance(options, dict):
            sent = [(str(key).strip(), value) for (key, value) in options.items()]
            changed = [(key, value) for (key, value) in sent
                       if not (key in requested_options and requested_options[key] == value)]
            take_options(changed)

        try:
            board = build_board(data.get('fen'), data.get('moves'))
        except ValueError as ex:
            return {'error': f'invalid position: {ex}'}, 400

        # nodes > depth > time, as in uci-native-host.py
        depth = data.get('depth')
        nodes = data.get('nodes')
        if isinstance(nodes, int) and nodes > 0:
            time_limit = chess.engine.Limit(nodes=nodes, time=time_ms / 1000)
        elif isinstance(depth, int) and depth > 0:
            time_limit = chess.engine.Limit(depth=depth, time=time_ms / 1000)
        else:
            time_limit = chess.engine.Limit(time=time_ms / 1000)
        # The request's width wins over the stored one, and is stored: its /configure races it on
        # another thread (9 of 20 searches came back at the OLD width, measured with Stockfish).
        width = data.get('multipv')
        if isinstance(width, int) and not isinstance(width, bool) and width > 0:
            engine_options['MultiPV'] = requested_options['MultiPV'] = width
        try:
            multipv = int(engine_options.get('MultiPV', 1))
        except (TypeError, ValueError):
            multipv = 1
        if 'multipv' not in engine.options:
            multipv = 1 # engine doesn't support MultiPV
        else:
            # Clamp to the engine's range, or python-chess rejects it (Humanize asks for 20).
            opt = engine.options['MultiPV']
            multipv = min(multipv, opt.max) if opt.max is not None else multipv
            multipv = max(multipv, opt.min) if opt.min is not None else multipv

        terminal = not any(board.legal_moves) # authoritative game-over signal
        searching = engine
        watchdog = threading.Timer(time_ms / 1000 + HUNG_SEARCH_GRACE_S, kill_hung, args=(searching,))
        watchdog.daemon = True
        try:
            with engine.analysis(board, time_limit, multipv=multipv) as analysis:
                watchdog.start()   # it has started; before that engine.timeout holds
                searching.timeout = START_LIMIT_S
                with request_lock:
                    current_analysis = analysis
                try:
                    bestmove = None
                    if request_counter == request_id:
                        for _ in analysis:
                            if request_counter != request_id:
                                break # request was cancelled
                        if request_counter == request_id:
                            bestmove = analysis.wait().move # actual move (search or book)
                finally:
                    with request_lock:
                        if current_analysis is analysis:
                            current_analysis = None
                        cut = configure_cut is analysis
            out = format_lines(analysis.multipv, terminal, bestmove)
            # Cut short: say so, or the panel plays the shallow line as an answer.
            if request_counter != request_id or cut:
                out['superseded'] = True
            if changed:
                out['refused_options'] = [key for (key, value) in sent if key in refused_keys]
            return out
        except Exception as ex:
            if isinstance(ex, START_TIMEOUTS):
                kill_hung(searching)
            # a killed engine ends the search with whatever python-chess was waiting on
            if searching is not killed_engine and not isinstance(ex, chess.engine.EngineTerminatedError):
                raise
            return {'error': 'the engine process stopped on this position - it starts again on the next request'}, 503
        finally:
            watchdog.cancel()


@app.route('/configure', methods=['POST'])
def configure():
    global configure_cut
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return {'error': 'expected a JSON object in the request body'}, 400
    keys = [(str(key).strip(), value) for (key, value) in data.items()]
    # STOP THE RUNNING SEARCH FIRST: queued behind it, a new line count waited out the whole search
    # (19.5 s behind a 20 s search, measured with Stockfish). Nothing to change, nothing to stop.
    with request_lock:
        if all(key in requested_options and requested_options[key] == value for (key, value) in keys):
            out = config()
            out['refused_options'] = [key for (key, value) in keys if key in refused_keys]
            return out
        stale = current_analysis
        if stale is not None:
            configure_cut = stale
    if stale is not None:
        try:
            stale.stop()
        except Exception:
            pass
    with engine_lock:
        relaunch_if_dead()
        # The refused keys ride back, so the panel learns a cap did not apply (Lc0 has no UCI_Elo).
        refused = take_options(keys)
        out = config()
        out['refused_options'] = refused
        return out


@app.route('/config', methods=['GET'])
def config():
    cfg = dict(engine.protocol.config)
    cfg.update(engine_options)
    return cfg


@app.errorhandler(Exception)
def on_unexpected_error(e):
    # Flask's own HTTP errors answer in JSON too: as an HTML page the panel read them as another
    # program on the port (MPH-E03). Anything else is a JSON 500.
    if isinstance(e, HTTPException):
        resp = e.get_response()
        resp.set_data(json.dumps({'error': f'{e.code} {e.name}: {e.description}'}))
        resp.content_type = 'application/json'
        return resp
    if isinstance(e, chess.engine.EngineTerminatedError):  # died outside a search, or did not restart
        print(f"engine stopped: {e}")
        return {'error': f'the engine process stopped: {e}'}, 503
    print(f"unexpected error: {e}")
    return {'error': f'internal error: {e}'}, 500


def start_engine(path):
    try:
        return open_engine(path)
    except FileNotFoundError:
        sys.exit(f"Couldn't find an engine at: {path}\n"
                 f"Check the path is right - tip: drag the engine file into the terminal to paste its full path.")
    except PermissionError:
        sys.exit(f"The engine at {path} isn't executable.\n"
                 f"On macOS/Linux, run:  chmod +x \"{path}\"")
    except Exception as ex:
        sys.exit(f"Couldn't start the engine at {path}:\n    {ex}")


if __name__ == '__main__':
    engine = start_engine(args.executable)
    # Stockfish prints `wdl` only with UCI_ShowWDL on.
    if 'UCI_ShowWDL' in engine.options:
        set_option('UCI_ShowWDL', True)
    for option in args.options or []:
        apply_option(option)
    replaced = panel_owned(args.options)
    if replaced:
        print(f"NOTE: the extension sets {', '.join(replaced)} itself from its own settings, so -o for "
              f"{'it' if len(replaced) == 1 else 'them'} lasts only until it connects.")
    if args.port != 9090:
        print(f'NOTE: the extension only calls port 9090; on port {args.port} it cannot reach this server.')
    print(f"Mephisto remote engine ready at http://localhost:{args.port}")
    print("In the extension, set Engine = \"Remote Engine\". Keep this window open while you play.")
    print("Press Ctrl+C here to stop.")
    try:
        # threaded=True, or /configure would queue behind a running /analyse.
        app.run(host='127.0.0.1', port=args.port, threaded=True)  # loopback only - never expose on the LAN
    except OSError as ex:
        sys.exit(f"Couldn't start the server on port {args.port}:\n    {ex}\n"
                 f"That port may already be in use (is this script already running?). "
                 f"Stop whatever holds it: the extension only calls port 9090.")
    except SystemExit as ex:
        # Werkzeug reports a port in use itself and advises "a different port", which cannot work.
        if ex.code not in (None, 0):
            print("The extension only calls port 9090: free that port rather than moving this server.",
                  file=sys.stderr)
        raise
    finally:
        if engine is not None:
            engine.timeout = START_LIMIT_S   # quit() waits as long as this for a hung engine
            engine.quit()
