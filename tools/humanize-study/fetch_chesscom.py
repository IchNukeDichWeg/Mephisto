#!/usr/bin/env python3
"""Chess.com clock study, step 1: crawl one month of public chess.com games for their move clocks.

Why chess.com: the Stage C think tables come from lichess, whose PGN clocks have a 1-second
resolution. That cannot read bullet's spread (a 1 s clock turns most bullet spends into 0 or 1) and
not ultrabullet at all. Chess.com's PGNs carry tenths ([%clk 0:00:56.4]), which can.

There is no bulk dump, only per-player monthly archives (api.chess.com/pub/player/<name>/games/Y/M),
so players are reached by a snowball: start from a few seeds, keep each sampled player's games, and
queue their opponents by rating band. The next player is taken from the band that is furthest from
its quota, so the walk spreads over the whole rating range instead of staying where it started.
A game is kept once (by URL), whoever led to it; both players' moves count later, by mover rating.

Kept: rated standard chess ("rules": "chess", no custom start), bullet / ultrabullet / blitz by
chess.com's own time_class (blitz only to compare the two sites where lichess's clock is fine).
At most --per-player games per player and time class, so a heavy player cannot fill a band alone.

--focus ultrabullet: a second, targeted crawl for a time class too rare to meet by chance (a month's
general crawl met 10 chess.com games under 30 seconds, such as 15 s and 10 s; chess.com's own
30-second format is bullet here, since tclass() splits at base + 40 x increment < 30). Only
opponents met in that class are queued, the next player is any queued one, and --quota is that
class's total game count rather than a per-band fill. Seed it with --seeds from players who play
it (the general crawl's games of that class).

Output directory (--out, must be new or empty):
  games.jsonl.gz   one kept game per line: url, time_class, time_control, ratings, pgn
  players.tsv      every sampled player: name, band, games kept, games seen
  summary.json     counters and the per-band fill

Ctrl-C stops the crawl and still writes every file. No API key; one request at a time with a short
pause, which chess.com's public API asks for. The User-Agent names the tool only.
"""
import argparse
import collections
import gzip
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request

UA = 'humanize-clock-study/1.0 (public game clocks, aggregate statistics only)'
API = 'https://api.chess.com/pub'
BANDS = tuple(range(400, 2801, 200))
CLASSES = ('bullet', 'ultrabullet', 'blitz')


def band(elo):
    b = (int(elo) // 200) * 200
    return 400 if b < 600 else (2800 if b > 2800 else b)


def tclass(game):
    """chess.com's time_class, with ultrabullet split off bullet the way lichess (and Stage C) does:
    base + 40 x increment under 30 s."""
    tc = game.get('time_control', '')
    try:
        base, inc = (tc.split('+') + ['0'])[:2]
        est = int(base) + 40 * int(inc)
    except ValueError:
        return None
    tcl = game.get('time_class')
    if tcl == 'bullet':
        return 'ultrabullet' if est < 30 else 'bullet'
    return 'blitz' if tcl == 'blitz' else None


def get(url, tries=4):
    for k in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': 'application/json'})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            if e.code in (404, 410):
                return None
            if e.code == 429:
                time.sleep(5 * (k + 1))
                continue
            time.sleep(1 + k)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ConnectionError):
            time.sleep(1 + k)
    return None


class Bar:
    def __init__(self, total):
        self.total, self.t0, self.last = total, time.time(), 0
        self.tty = sys.stderr.isatty()

    def show(self, done, extra, force=False):
        now = time.time()
        if not force and now - self.last < (0.5 if self.tty else 30):
            return
        self.last = now
        el = now - self.t0
        rate = done / el if el > 0 else 0
        eta = (self.total - done) / rate if rate > 0 else 0
        pct = 100 * done / self.total if self.total else 0
        line = (f'games {done:,}/{self.total:,} {pct:5.1f}%  {rate:4.1f}/s  elapsed {el / 60:4.1f} min  '
                f'ETA {eta / 60:4.1f} min  {extra}')
        if self.tty:
            sys.stderr.write('\r' + line[:150].ljust(150))
        else:
            sys.stderr.write(line + '\n')
        sys.stderr.flush()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--month', required=True, help='YYYY/MM, a finished month')
    ap.add_argument('--out', required=True)
    ap.add_argument('--quota', type=int, default=1000, help='bullet games per rating band (the stop rule)')
    ap.add_argument('--per-player', type=int, default=40)
    ap.add_argument('--max-players', type=int, default=3000)
    ap.add_argument('--seeds', default='hikaru', help='comma-separated starting players')
    ap.add_argument('--seed-country', default='US,IN,DE,GB,BR,RU,FR,ES,PH,TR',
                    help='countries whose player lists add random seeds (one list request each)')
    ap.add_argument('--seed-per-country', type=int, default=6)
    ap.add_argument('--pause', type=float, default=0.15, help='seconds between requests')
    ap.add_argument('--rng', type=int, default=1)
    ap.add_argument('--focus', choices=CLASSES, help='a targeted crawl of one time class (see the header)')
    a = ap.parse_args()
    if os.path.exists(a.out) and os.listdir(a.out):
        sys.exit(f'{a.out} is not empty: a re-run never overwrites an earlier sample')
    os.makedirs(a.out, exist_ok=True)
    rnd = random.Random(a.rng)

    frontier = {b: [] for b in BANDS}     # band -> [names]
    queued, sampled, seen_games = set(), {}, set()
    fill = collections.Counter()          # (band, class) -> games kept from players of that band
    unbanded = [s.strip().lower() for s in a.seeds.split(',') if s.strip()]
    for cc in [c for c in a.seed_country.split(',') if c]:
        lst = get(f'{API}/country/{cc}/players') or {}
        names = lst.get('players', [])
        unbanded += rnd.sample(names, min(a.seed_per_country, len(names)))
        time.sleep(a.pause)
    queued.update(unbanded)
    out = gzip.open(os.path.join(a.out, 'games.jsonl.gz'), 'wt')
    players = open(os.path.join(a.out, 'players.tsv'), 'w')
    players.write('name\tband\tkept\tseen\n')
    stats = collections.Counter()
    bar = Bar(a.quota if a.focus else a.quota * len(BANDS))
    yy, mm = a.month.split('/')

    def next_player():
        if unbanded:
            return unbanded.pop(), None
        if a.focus:
            pool = [b for b in BANDS if frontier[b]]
            if not pool:
                return None, None
            lst = frontier[min(pool, key=lambda b: (fill[(b, a.focus)], rnd.random()))]
            return lst.pop(rnd.randrange(len(lst))), None
        open_bands = [b for b in BANDS if frontier[b] and fill[(b, 'bullet')] < a.quota]
        if not open_bands:
            return None, None
        b = min(open_bands, key=lambda b: (fill[(b, 'bullet')], rnd.random()))
        lst = frontier[b]
        return lst.pop(rnd.randrange(len(lst))), b

    try:
        while len(sampled) < a.max_players:
            name, b = next_player()
            if name is None:
                stats['stop_frontier_empty'] += 1
                break
            arch = get(f'{API}/player/{name}/games/{yy}/{mm}')
            time.sleep(a.pause)
            stats['requests'] += 1
            games = (arch or {}).get('games', [])
            mine = collections.Counter()
            kept = 0
            myband = b
            for g in games:
                if g.get('rules') != 'chess' or not g.get('rated') or 'initial_setup' in g and \
                        g['initial_setup'] not in ('', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'):
                    continue
                cl = tclass(g)
                if cl is None or '%clk' not in g.get('pgn', ''):
                    continue
                w, bl = g.get('white', {}), g.get('black', {})
                me, opp = (w, bl) if w.get('username', '').lower() == name else (bl, w)
                if not me.get('rating') or not opp.get('rating'):
                    continue
                if myband is None:
                    myband = band(me['rating'])
                on = opp.get('username', '').lower()
                if on and on not in queued and (not a.focus or cl == a.focus):
                    queued.add(on)
                    frontier[band(opp['rating'])].append(on)
                if (a.focus and cl != a.focus) or mine[cl] >= a.per_player or g.get('url') in seen_games:
                    continue
                if band(me['rating']) != myband and cl == 'bullet' and fill[(band(me['rating']), 'bullet')] >= a.quota:
                    continue
                seen_games.add(g.get('url'))
                mine[cl] += 1
                kept += 1
                fill[(band(me['rating']), cl)] += 1
                out.write(json.dumps({'url': g.get('url'), 'class': cl, 'time_control': g.get('time_control'),
                                      'white_rating': w.get('rating'), 'black_rating': bl.get('rating'),
                                      'pgn': g.get('pgn')}) + '\n')
            sampled[name] = kept
            players.write(f'{name}\t{myband if myband is not None else ""}\t{kept}\t{len(games)}\n')
            stats['games_kept'] += kept
            done = (sum(fill[(x, a.focus)] for x in BANDS) if a.focus
                    else sum(min(a.quota, fill[(x, 'bullet')]) for x in BANDS))
            low = min(BANDS, key=lambda x: fill[(x, 'bullet')])
            bar.show(done, f'players {len(sampled):,}  ultrabullet {sum(fill[(x, "ultrabullet")] for x in BANDS):,}  '
                           f'thinnest band {low} ({fill[(low, "bullet")]})')
            if done >= (a.quota if a.focus else a.quota * len(BANDS)):
                stats['stop_quota'] += 1
                break
    except KeyboardInterrupt:
        stats['interrupted'] += 1
    finally:
        done = (sum(fill[(x, a.focus)] for x in BANDS) if a.focus
                else sum(min(a.quota, fill[(x, 'bullet')]) for x in BANDS))
        bar.show(done, f'players {len(sampled):,}', force=True)
        sys.stderr.write('\n')
        out.close()
        players.close()
        summ = {'month': a.month, 'players': len(sampled), 'games': len(seen_games), **stats,
                'fill': {f'{b}|{c}': fill[(b, c)] for b in BANDS for c in CLASSES},
                'args': {k: v for k, v in vars(a).items() if k != 'out'}}
        with open(os.path.join(a.out, 'summary.json'), 'w') as f:
            json.dump(summ, f, indent=1)
        print(json.dumps({k: v for k, v in summ.items() if k != 'fill'}))


if __name__ == '__main__':
    main()
