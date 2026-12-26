# What the native host and src/scripts/remote-engine.py share: a python-chess search on its way to the page.
# It has the form that every page reads: scores and win chances from White's side.
import chess
import chess.engine

def clamp(opt, value):
    """`value` in the range that the engine declares for this spin option (python-chess refuses it outside)."""
    value = value if opt.max is None else min(value, opt.max)
    return value if opt.min is None else max(value, opt.min)

def line_count(engine, wanted):
    """The number of lines to search: 1 for an engine without MultiPV."""
    try:
        return clamp(engine.options['MultiPV'], int(wanted)) if 'multipv' in engine.options else 1
    except (TypeError, ValueError):
        return 1

def search_limit(request, time_ms):
    """Nodes before depth before time. The first two make reviews on two machines comparable; the time is
    the ceiling beside them."""
    for kind in ('nodes', 'depth'):
        value = request.get(kind)
        if isinstance(value, int) and value > 0:
            return chess.engine.Limit(time=time_ms / 1000, **{kind: value})
    return chess.engine.Limit(time=time_ms / 1000)

def over_promotion_budget(board):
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
