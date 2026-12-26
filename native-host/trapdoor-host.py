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
import os, re, threading
from host_common import UciPipe, dbg, read_sibling, send_message, serve

# --- the engine --------------------------------------------------------------- #
START_LIMIT_S = 60    # silence allowed at start and after an option; the engine is killed at the limit
SEARCH_GRACE_S = 30   # ...and past a search's own time
_engine = UciPipe()
_declared = {}        # the options the engine lists: name -> a spin's (min, max), None for the others
_options = {}         # what the page set, sent again to an engine that had to be relaunched

# A NEWER analyse ENDS THE RUNNING ONE (the page has no other way to stop a search that may run for an
# hour). `stop` must not fall between `position` and `go`, where the engine would ignore it, so the
# worker sends those two, and the reader numbers a request and sends its `stop`, under this one lock.
_io = threading.Lock()
_newest = 0
_searching = False

def _gone(what):
    """The error for an engine that no longer answers, which is killed: the next request starts a new one."""
    why = _engine.kill()
    return RuntimeError(f'the Trap Door engine {what}' + (f': {why}' if why else ''))

def _sync():
    """isready/readyok. Returns the first complaint the engine made on the way, '' if none."""
    errors = []
    _engine.send('isready')
    ready = _engine.read_until('readyok', START_LIMIT_S,
                               lambda l: errors.append(l[18:]) if l.startswith('info string error ') else None)
    if ready is None:
        raise _gone('stopped answering')
    return errors[0] if errors else ''

def _set(name, value):
    if name in _declared:
        if _declared[name] and isinstance(value, int):    # Humanize asks for 20 lines, an engine may have fewer
            value = min(max(value, _declared[name][0]), _declared[name][1])
        _engine.set_option(name, value)

def _start_engine():
    if _engine.alive():
        return
    path = read_sibling('trapdoor-path') or ''
    if not os.path.isfile(path):
        raise RuntimeError(f"no Trap Door engine at '{path}' -- re-run the installer with --trapdoor /path/to/engine")
    variants = []
    def option(line):
        m = re.match(r'option name (.+?) type (\S+)(.*)', line)
        if m:
            spin = re.search(r'min (-?\d+) max (-?\d+)', m[3]) if m[2] == 'spin' else None
            _declared[m[1]] = (int(spin[1]), int(spin[2])) if spin else None
            if m[1] == 'UCI_Variant':
                variants.extend(re.findall(r'(?:var|default) (\S+)', m[3]))
    _declared.clear()
    if not _engine.start([path], os.path.dirname(path), START_LIMIT_S, option):
        raise _gone('did not start')
    # an ordinary chess engine would play on as if nothing had dropped
    if 'trapdoor' not in variants:
        raise _gone('at ' + path + ' does not list trapdoor under UCI_Variant')
    _set('UCI_Variant', 'trapdoor')
    net = read_sibling('trapdoor-net')
    if net:
        _set('EvalFile', net)
    for name, value in _options.items():
        _set(name, value)
    # an engine without its network plays by another evaluation than the user set up: that is an error
    why = _sync()
    if why:
        raise _gone('refused its settings: ' + why)
    dbg(f"engine up: {path}, net {net or '(none)'}")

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

def do_analyse(data):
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
    _engine.send(f'position fen {fen}' + (f" moves {' '.join(moves)}" if moves else ''))
    why = _sync()                       # a refused position leaves the old one: searching it would answer for this one
    if why:
        raise RuntimeError(f'the Trap Door engine: {why}')
    lines = {}
    def on_line(l):
        info = parse_info(l, white)
        if info:
            lines[info.get('multipv', 1)] = info
            if number == _newest:
                send_message({'id': data.get('id'), 'info': info})
    with _io:
        if number != _newest:
            return {'superseded': True}
        nodes = int(data.get('nodes') or 0)
        _engine.send(f'go movetime {ms}' + (f' depth {depth}' if depth else '') + (f' nodes {nodes}' if nodes else ''))
        _searching = True
    try:
        best = _engine.read_until('bestmove', ms / 1000 + SEARCH_GRACE_S, on_line)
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

def _number(msg):
    global _newest
    if msg.get('cmd') == 'analyse':
        with _io:
            _newest += 1
            msg['_number'] = _newest
            if _searching:
                _engine.send('stop')

if __name__ == '__main__':
    serve({'analyse': do_analyse, 'configure': do_configure}, on_close=_engine.kill, on_arrival=_number)
