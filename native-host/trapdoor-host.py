#!/usr/bin/env python3
# Chrome Native Messaging host for a Trap Door Chess engine (chess.com's variant).
#
# Chrome launches this on stdin/stdout when the panel or the Analysis page calls connectNative('com.trapdoor.host');
# there is NO listening port. Install with ./install-native.sh --trapdoor /path/to/engine.
#
# Like the Tetrarch host it speaks UCI over a pipe itself: python-chess has no Trap Door board, so it
# would refuse half of the engine's moves after the outer ring has dropped. The engine must list
# `trapdoor` under its UCI_Variant option. It gets only the options it declares.
#
# Beside this file: `trapdoor-path` names the engine binary, `trapdoor-net` (optional) its network,
# sent as EvalFile.
import sys, os, re, struct, json, queue, threading, subprocess, traceback, datetime, collections

_DIR = os.path.dirname(os.path.abspath(__file__))
_LOG = os.path.join(_DIR, 'host-debug.log')
# cut at every start: it grew for ever
try:
    if os.path.getsize(_LOG) > 1024 * 1024:
        os.replace(_LOG, os.path.join(_DIR, 'host-debug.old.log'))
except OSError:
    pass   # no log yet, or Windows and another host has it open
def _dbg(m):
    try:
        with open(_LOG, 'a') as f:
            f.write(f"{datetime.datetime.now().isoformat()} pid={os.getpid()} trapdoor {m}\n")
    except Exception:
        pass

def _sibling(name):
    try:
        with open(os.path.join(_DIR, name), encoding='utf-8-sig') as f:
            return f.read().strip()
    except OSError:
        return ''

# Windows: a text-mode handle turns \n into \r\n inside the length prefix and corrupts every frame.
if sys.platform == 'win32':
    import msvcrt
    for _f in (sys.stdin, sys.stdout):
        msvcrt.setmode(_f.fileno(), os.O_BINARY)

# --- native messaging framing (4-byte LE length prefix + UTF-8 JSON) --------- #
_MAX_MESSAGE_BYTES = 8 * 1024 * 1024   # a longer one is a corrupt prefix: treat it as a closed port
def read_message():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    n = struct.unpack('<I', raw)[0]
    if n > _MAX_MESSAGE_BYTES:
        return None
    return json.loads(sys.stdin.buffer.read(n).decode('utf-8'))

# Queued writes: a write blocks once the pipe is full, and the thread that reads the engine must not wait on it.
_send_q = queue.Queue()
def _sender_loop():
    while True:
        obj = _send_q.get()
        try:
            data = json.dumps(obj).encode('utf-8')
            sys.stdout.buffer.write(struct.pack('<I', len(data)) + data)
            sys.stdout.buffer.flush()
        except Exception:
            return  # port closed
def send_message(obj):
    _send_q.put(obj)

# --- the engine --------------------------------------------------------------- #
START_LIMIT_S = 60    # silence allowed at start and after an option; the engine is killed at the limit
SEARCH_GRACE_S = 30   # ...and past a search's own time
_proc = None
_declared = {}        # the options the engine lists: name -> a spin's (min, max), None for the others
_options = {}         # what the page set, sent again to an engine that had to be relaunched
_tail = collections.deque(maxlen=10)   # its last stderr lines
_tail_reader = None

# A NEWER analyse ENDS THE RUNNING ONE (the page has no other way to stop a search that may run for an
# hour). `stop` must not fall between `position` and `go`, where the engine would ignore it, so the
# worker sends those two, and main numbers a request and sends its `stop`, under this one lock.
_io = threading.Lock()
_newest = 0
_searching = False

def _send(line):
    _proc.stdin.write(line + '\n')
    _proc.stdin.flush()

def _read_until(first_word, timeout, on_line=None):
    """Engine lines up to the one starting with `first_word`; None if the engine died or stayed silent
    past `timeout` seconds. The limit kills the process, because readline() itself cannot be timed out."""
    proc = _proc
    watchdog = threading.Timer(timeout, proc.kill)
    watchdog.daemon = True
    watchdog.start()
    try:
        while True:
            line = proc.stdout.readline()
            if line == '':
                return None
            line = line.strip()
            if on_line:
                on_line(line)
            if line.split(' ', 1)[0] == first_word:
                return line
    finally:
        watchdog.cancel()

def _gone(what):
    """The error for an engine that no longer answers, which is killed: the next request starts a new one."""
    try:
        _proc.kill()
        _proc.wait(timeout=5)
        _tail_reader.join(1)    # its last words may still be on the way
    except Exception:
        pass
    why = ' | '.join(l.strip() for l in _tail if l.strip())[-400:]
    return RuntimeError(f'the Trap Door engine {what}' + (f': {why}' if why else ''))

def _sync():
    """isready/readyok. Returns the first complaint the engine made on the way, '' if none."""
    errors = []
    _send('isready')
    ready = _read_until('readyok', START_LIMIT_S,
                        lambda l: errors.append(l[18:]) if l.startswith('info string error ') else None)
    if ready is None:
        raise _gone('stopped answering')
    return errors[0] if errors else ''

def _set(name, value):
    if name in _declared:
        if _declared[name] and isinstance(value, int):    # Humanize asks for 20 lines, an engine may have fewer
            value = min(max(value, _declared[name][0]), _declared[name][1])
        _send(f"setoption name {name} value {('true' if value else 'false') if isinstance(value, bool) else value}")

def _start_engine():
    global _proc, _tail_reader
    if _proc and _proc.poll() is None:
        return
    path = _sibling('trapdoor-path')
    if not path or not os.path.isfile(path):
        raise RuntimeError(f"no Trap Door engine at '{path}' -- re-run the installer with --trapdoor /path/to/engine")
    flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) if sys.platform == 'win32' else 0
    _proc = subprocess.Popen([path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True, bufsize=1, cwd=os.path.dirname(path), creationflags=flags)
    _tail.clear()
    _tail_reader = threading.Thread(target=lambda f=_proc.stderr: _tail.extend(f), daemon=True)
    _tail_reader.start()
    variants = []
    def option(line):
        m = re.match(r'option name (.+?) type (\S+)(.*)', line)
        if m:
            spin = re.search(r'min (-?\d+) max (-?\d+)', m[3]) if m[2] == 'spin' else None
            _declared[m[1]] = (int(spin[1]), int(spin[2])) if spin else None
            if m[1] == 'UCI_Variant':
                variants.extend(re.findall(r'(?:var|default) (\S+)', m[3]))
    _declared.clear()
    _send('uci')
    if _read_until('uciok', START_LIMIT_S, option) is None:
        raise _gone('did not start')
    # an ordinary chess engine would play on as if nothing had dropped
    if 'trapdoor' not in variants:
        raise _gone('at ' + path + ' does not list trapdoor under UCI_Variant')
    _set('UCI_Variant', 'trapdoor')
    net = _sibling('trapdoor-net')
    if net:
        _set('EvalFile', net)
    for name, value in _options.items():
        _set(name, value)
    # an engine without its network plays by another evaluation than the user set up: that is an error
    why = _sync()
    if why:
        raise _gone('refused its settings: ' + why)
    _dbg(f"engine up: {path}, net {net or '(none)'}")

# --- UCI info -> the page's line shape. Scores go out from WHITE's side, as the other hosts send them ------- #
def parse_info(line, white):
    try:
        return _info(line.split(), white)
    except (ValueError, IndexError):    # not such a line after all: an error here would leave the search running
        return None

# A pawn left on the new last rank by the drop promotes where it stands, and the new piece moves in the same
# turn. The engine writes both parts (c7c7qc7c5); the pages take one move, the pawn going to c5 as a queen (c7c5q).
def _page_move(m):
    return re.sub(r'^([a-h][1-8])\1([qrbn])\1([a-h][1-8])$', r'\1\3\2', m)

def _info(t, white):
    if t[:1] != ['info'] or t[1:2] == ['string'] or 'pv' not in t or 'score' not in t:
        return None
    out = {'pv': [_page_move(m) for m in t[t.index('pv') + 1:]]}
    head = t[:t.index('pv')]
    for key in ('depth', 'seldepth', 'nodes', 'nps', 'multipv', 'hashfull', 'time'):
        if key in head:
            out[key] = int(head[head.index(key) + 1])
    at = head.index('score')
    # the panel's fields: `move`, and the engine's own words for the score (side to move's view)
    out['move'] = out['pv'][0] if out['pv'] else None
    out['rawScore'] = f'{head[at + 1]} {head[at + 2]}'
    out['mate' if head[at + 1] == 'mate' else 'score'] = int(head[at + 2]) * (1 if white else -1)
    if 'lowerbound' in head or 'upperbound' in head:
        out['bound'] = True
    return out

# --- commands ------------------------------------------------------------------ #
def do_configure(data):
    _start_engine()
    before = dict(_options)
    try:
        for name, value in (data.get('options') or {}).items():
            if name in ('UCI_Variant', 'EvalFile') or _options.get(name) == value:
                continue
            _options[name] = value
            _set(name, value)
        why = _sync()
        if why:
            raise RuntimeError(f'the Trap Door engine: {why}')
    except Exception:
        _options.clear()                # a refused value must not be sent again to every engine started later
        _options.update(before)
        raise
    return {'ok': True}

def do_analyse(data, mid):
    global _searching
    number = data['_number']
    if number != _newest:
        return {'superseded': True}     # a newer position arrived while this one waited
    # the line count comes with the search: tabs share this engine, and each has its own
    width = data.get('multipv')
    if isinstance(width, int) and width > 0 and width != _options.get('MultiPV'):
        do_configure({'options': {'MultiPV': width}})
    _start_engine()
    fen = ' '.join(str(data.get('fen') or '').split())
    ms = max(1, int(data.get('time') or 1000))
    depth = int(data.get('depth') or 0)
    # the panel sends a game as its start and its moves, so the engine sees a repetition
    moves = str(data.get('moves') or '').split()
    white = (' w ' in fen) == (len(moves) % 2 == 0)     # to move at the end of them
    _send(f'position fen {fen}' + (f" moves {' '.join(moves)}" if moves else ''))
    why = _sync()                       # a refused position leaves the old one: searching it would answer for this one
    if why:
        raise RuntimeError(f'the Trap Door engine: {why}')
    lines = {}
    def on_line(l):
        info = parse_info(l, white)
        if info:
            lines[info.get('multipv', 1)] = info
            if number == _newest:
                send_message({'id': mid, 'info': info})
    with _io:
        if number != _newest:
            return {'superseded': True}
        nodes = int(data.get('nodes') or 0)
        _send(f'go movetime {ms}' + (f' depth {depth}' if depth else '') + (f' nodes {nodes}' if nodes else ''))
        _searching = True
    try:
        best = _read_until('bestmove', ms / 1000 + SEARCH_GRACE_S, on_line)
    finally:
        with _io:
            _searching = False
    if best is None:
        raise _gone('stopped during the search')
    move = _page_move((best.split() + [''])[1])
    found = [lines[k] for k in sorted(lines)]
    legal = bool(re.match(r'[a-h][1-8]', move))
    if not found and legal:
        found = [{'pv': [move], 'move': move, 'rawScore': 'cp 0', 'score': 0, 'depth': 0}]
    # the engine's last word can differ from its last full line: the panel plays `bestmove`
    pv = found[0]['pv'] if found and legal and found[0]['pv'][:1] == [move] else []
    return {'lines': found, 'bestmove': move if legal else '(none)', 'threat': pv[1] if len(pv) > 1 else '(none)',
            **({'superseded': True} if number != _newest else {})}

# THE HOST'S PROTOCOL REVISION: `ping` reports it. Bump it in every native-host/*-host.py and in popup.js together.
HOST_PROTOCOL = 2

def handle(msg):
    mid, cmd = msg.get('id'), msg.get('cmd')
    try:
        if cmd == 'analyse':
            send_message({'id': mid, **do_analyse(msg, mid), 'done': True})
        elif cmd == 'configure':
            send_message({'id': mid, **do_configure(msg)})
        elif cmd == 'ping':
            # "is the host installed?": answered WITHOUT launching the engine
            send_message({'id': mid, 'ok': True, 'protocol': HOST_PROTOCOL})
        else:
            send_message({'id': mid, 'error': f"unknown cmd {cmd!r}"})
    except Exception as e:
        _dbg(f"FAIL id={mid} {e!r}\n{traceback.format_exc()}")
        send_message({'id': mid, 'error': str(e)})

# configure and analyse run on ONE worker, in the order they arrived
_engine_q = queue.Queue()
def _engine_loop():
    while True:
        handle(_engine_q.get())

def main():
    global _newest
    threading.Thread(target=_sender_loop, daemon=True).start()
    threading.Thread(target=_engine_loop, daemon=True).start()
    while True:
        msg = read_message()
        if msg is None:
            break
        if msg.get('cmd') == 'analyse':
            with _io:
                _newest += 1
                msg['_number'] = _newest
                if _searching:
                    try: _send('stop')
                    except OSError: pass   # the engine is gone; the worker reports it
        if msg.get('cmd') in ('analyse', 'configure'):
            _engine_q.put(msg)
        else:
            handle(msg)
    try:
        if _proc and _proc.poll() is None:
            _proc.kill()
    except Exception:
        pass
    os._exit(0)   # finalizing here can SIGABRT on a held stdout lock

if __name__ == '__main__':
    main()
