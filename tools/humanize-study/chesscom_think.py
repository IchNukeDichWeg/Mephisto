#!/usr/bin/env python3
"""Chess.com clock study, step 2: the think-time numbers from fetch_chesscom.py's games.

The same quantities Stage C took from lichess for the HUMANIZE THINK block (src/popup/humanize-core.js), by the same
rules, so the two can be set side by side:
  * a move's spend = the mover's clock before it - after it + increment; each side's first move is
    left out (lichess does not time it; chess.com does, but the two are kept alike);
  * forced moves (one legal move) are left out;
  * phase = the Divider port (study_core.phase_metrics / game_phases), clock bin = clock left over
    the base (study_core.clock_bin), est = base + 40 x increment;
  * mean spend as a percent of est by time class x phase x clock bin (HZ_THINK_MEAN);
  * spread = the log-sd of the positive spends within a time class (HZ_THINK_SD; this definition
    reproduces Stage C's 0.68 / 0.96 / 1.10 for lichess bullet / blitz / rapid). At tenths a
    "positive" spend includes premoves, which chess.com charges 0.1 s: a spike of 9% of bullet moves
    at exactly 0.1 s, then a trough at 0.2 s (128-game sample). Humanize draws deliberate moves from
    this spread (its reflex and premove paths are separate), so the tenths spread is taken over
    spends above PREMOVE_S, and over spends above SENS_S to show how much the cut matters;
  * rhythm = the lag-1 correlation of one player's table-normalised log spend over consecutive
    non-forced moves of one game (HZ_THINK_RHO);
  * tail = how often a spend passes k x its cell mean (HZ_THINK_MAX_K caps a draw at 6x).

Chess.com clocks carry tenths, so every number is also computed from the clocks floored to whole
seconds, as a 1-second clock (lichess's) would read them. That column is the bridge: where it
matches the lichess value the two populations agree, and the tenths column is what the lichess
clock could not see.

Usage: chesscom_think.py --games DIR/games.jsonl.gz [--json out.json]
"""
import argparse
import collections
import gzip
import json
import math
import re
import sys
import time

import chess

import study_core as sc

CLK_RE = re.compile(r'\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]')
TOK_RE = re.compile(r'\{([^}]*)\}|(\S+)')
MOVENUM_RE = re.compile(r'^\d+\.+')
RESULTS = {'1-0', '0-1', '1/2-1/2', '*'}
CLASSES = ('ultrabullet', 'bullet', 'blitz')
PREMOVE_S = 0.15      # the 0.1 s premove spike and the 0.0s below it
SENS_S = 0.25


def parse(pgn):
    end = pgn.find('\n\n')
    if end < 0:
        return None
    sans, clocks = [], []
    for m in TOK_RE.finditer(pgn, end + 2):
        c, tok = m.group(1), m.group(2)
        if c is not None:
            cm = CLK_RE.search(c)
            if cm and sans and clocks[-1] is None:
                clocks[-1] = int(cm.group(1)) * 3600 + int(cm.group(2)) * 60 + float(cm.group(3))
            continue
        if tok in RESULTS:
            break
        if tok[0] == '$':
            continue
        tok = MOVENUM_RE.sub('', tok)
        if not tok or tok.endswith('.'):
            continue
        sans.append(tok.rstrip('?!'))
        clocks.append(None)
    return sans, clocks


def game_rows(g):
    """One kept game -> [(class, ply, white, phase, clock_frac, spend_s, forced, est, clock_before, clock_after, inc)]."""
    tcs = str(g.get('time_control', ''))
    try:
        base, inc = (tcs.split('+') + ['0'])[:2]
        base, inc = int(base), int(inc)
    except ValueError:
        return []
    pr = parse(g.get('pgn', ''))
    if not pr:
        return []
    sans, clocks = pr
    n = len(sans)
    if n < 10 or any(c is None for c in clocks):
        return []
    board = chess.Board()
    moves, metrics, forced = [], [], []
    need_mixed = True
    try:
        for san in sans:
            mm = sc.popcount(board.occupied & ~board.pawns & ~board.kings)
            met = sc.phase_metrics(board.occupied_co[chess.WHITE], board.occupied_co[chess.BLACK], mm, need_mixed)
            if need_mixed and (mm <= sc.PHASE_MIDGAME_PIECES or met[1] or met[2] > sc.PHASE_MIXEDNESS_THRESHOLD):
                need_mixed = False
            metrics.append(met)
            forced.append(board.legal_moves.count() == 1)
            mv = board.parse_san(san)
            moves.append(mv)
            board.push(mv)
        mm = sc.popcount(board.occupied & ~board.pawns & ~board.kings)
        metrics.append(sc.phase_metrics(board.occupied_co[chess.WHITE], board.occupied_co[chess.BLACK], mm, need_mixed))
    except ValueError:
        return []
    mid, endp = sc.game_phases(metrics)
    cl = g['class']
    rows = []
    prev = {True: None, False: None}
    for i in range(n):
        white = i % 2 == 0
        ck = clocks[i]
        before = prev[white]
        prev[white] = ck
        if before is None:
            continue                     # each side's first move: not counted (see the header)
        sp = max(0.0, before - ck + inc)
        rows.append((cl, i, white, sc.phase_of(i, mid, endp), before / base if base > 0 else None, sp,
                     forced[i], base + 40 * inc, before, ck, inc))
    return rows


def sd(a):
    if len(a) < 2:
        return float('nan')
    m = sum(a) / len(a)
    return math.sqrt(sum((x - m) ** 2 for x in a) / len(a))


def corr(xs, ys):
    if len(xs) < 3:
        return float('nan')
    mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
    sx, sy = sd(xs), sd(ys)
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / len(xs) / (sx * sy) if sx and sy else float('nan')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--games', required=True)
    ap.add_argument('--json')
    a = ap.parse_args()
    lines = gzip.open(a.games, 'rt').read().splitlines()
    tty = sys.stderr.isatty()
    t0 = time.time()
    games = []                           # per game: its rows
    for k, line in enumerate(lines, 1):
        g = json.loads(line)
        games.append(game_rows(g))
        if k % 500 == 0 or k == len(lines):
            el = time.time() - t0
            msg = (f'games {k:,}/{len(lines):,} {100 * k / len(lines):5.1f}%  {k / el:5.0f}/s  '
                   f'elapsed {el:4.0f} s  ETA {(len(lines) - k) / (k / el):4.0f} s')
            sys.stderr.write(('\r' + msg) if tty else (msg + '\n'))
    sys.stderr.write('\n')

    out = {}
    for res, label in ((None, 'tenths'), (1.0, 'whole_s')):
        tabs = {}
        for cl in CLASSES:
            cell = collections.defaultdict(lambda: [0, 0.0])
            pos_logs, cut_logs, sens_logs = [], [], []
            zeros = pre = n = 0
            seq = []                     # per game & side: [(phase, bin, est, sp)]
            for rows in games:
                bys = {True: [], False: []}
                for r in rows:
                    if r[0] != cl or r[6] or r[4] is None:
                        continue
                    base_est = r[7]
                    sp = r[5]
                    if res is not None:
                        # a 1-second clock: both readings floored, the increment added back as given
                        sp = max(0.0, math.floor(r[8]) - math.floor(r[9]) + r[10])
                    b = sc.clock_bin(r[4])
                    cell[(r[3], b)][0] += 1
                    cell[(r[3], b)][1] += sp / base_est
                    n += 1
                    if sp > 0:
                        pos_logs.append(math.log(sp))
                    else:
                        zeros += 1
                    if sp > PREMOVE_S:
                        cut_logs.append(math.log(sp))
                    else:
                        pre += 1
                    if sp > SENS_S:
                        sens_logs.append(math.log(sp))
                    bys[r[2]].append((r[3], b, base_est, sp, r[1]))
                seq.extend(bys.values())
            if not n:
                tabs[cl] = {'moves': 0}
                continue
            mean = {k: v[1] / v[0] for k, v in cell.items() if v[0]}
            allph = collections.defaultdict(lambda: [0, 0.0])
            for (ph, b), v in cell.items():
                allph[b][0] += v[0]
                allph[b][1] += v[1]
            table = {}
            for ph in 'ome':
                row = []
                for b in range(8):
                    c = cell.get((ph, b))
                    if c and c[0] >= 300:
                        row.append(round(100 * c[1] / c[0], 2))
                    else:
                        al = allph.get(b)
                        row.append(round(100 * al[1] / al[0], 2) if al and al[0] else None)
                table[ph] = row
            counts = {ph: [cell[(ph, b)][0] if (ph, b) in cell else 0 for b in range(8)] for ph in 'ome'}
            # rhythm: consecutive non-forced moves of one side (plies two apart), both spends positive
            xs, ys, xc, yc = [], [], [], []
            tail = collections.Counter()
            for s in seq:
                for j, (ph, b, est, sp, ply) in enumerate(s):
                    m = mean.get((ph, b))
                    if m and sp > 0:
                        ratio = sp / est / m
                        for k in (3, 4, 6, 8):
                            if ratio > k:
                                tail[k] += 1
                    if j and s[j - 1][4] == ply - 2 and sp > 0 and s[j - 1][3] > 0:
                        p = s[j - 1]
                        mp, mc = mean.get((p[0], p[1])), mean.get((ph, b))
                        if mp and mc:
                            xs.append(math.log(p[3] / p[2] / mp))
                            ys.append(math.log(sp / est / mc))
                            if p[3] > PREMOVE_S and sp > PREMOVE_S:
                                xc.append(xs[-1])
                                yc.append(ys[-1])
            tabs[cl] = {'moves': n, 'zero_share': round(zeros / n, 4), 'log_sd_pos': round(sd(pos_logs), 3),
                        'premove_share': round(pre / n, 4), 'log_sd_cut': round(sd(cut_logs), 3),
                        'log_sd_sens': round(sd(sens_logs), 3),
                        'rho': round(corr(xs, ys), 3), 'rho_pairs': len(xs), 'rho_cut': round(corr(xc, yc), 3),
                        'over_k': {k: round(tail[k] / n, 5) for k in (3, 4, 6, 8)},
                        'mean_pct': table, 'counts': counts}
        out[label] = tabs
    out['games'] = sum(1 for r in games if r)
    for cl in CLASSES:
        t, w = out['tenths'][cl], out['whole_s'][cl]
        if not t.get('moves'):
            print(f'{cl}: no moves')
            continue
        print(f"{cl}: {t['moves']:,} moves | log-sd: whole-s positive {w['log_sd_pos']}, tenths positive {t['log_sd_pos']}, "
              f"tenths > {PREMOVE_S} s {t['log_sd_cut']}, > {SENS_S} s {t['log_sd_sens']} | premove share {t['premove_share']} | "
              f"zero share {t['zero_share']} / {w['zero_share']} | rho whole-s {w['rho']}, tenths {t['rho']}, tenths > {PREMOVE_S} s {t['rho_cut']} ({t['rho_pairs']:,} pairs) | "
              f"over 6x {t['over_k'][6]}")
        for ph in 'ome':
            print(f"   {ph}: {t['mean_pct'][ph]}   n {t['counts'][ph]}")
    if a.json:
        with open(a.json, 'w') as f:
            json.dump(out, f, indent=1)


if __name__ == '__main__':
    main()
