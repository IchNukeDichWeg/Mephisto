// HOW OFTEN HUMANIZE LOSES ON TIME. Plays whole games on a walking clock against an opponent who
// answers at once (the worst case: their clock never helps ours), with the REAL think chain of the
// panel (test/think-world.mjs, as test/think-oracle.mjs has it): the Humanize kind bands, Think Like
// Your Time Control (hz_think_ms and its cap), the cursor-travel subtraction, the cursor pacing
// (clock_pace_timing), hz_clock_rail and the flag guard. Nothing of the think is reimplemented.
//
// Supplied, not lifted (the oracle has no board and no engine):
//   game length  own moves, drawn from chess.com October 2026 games that did NOT end on time (the
//                quantiles in LENGTHS); a game that runs longer than people's p95 is in the tail rows.
//   kind         the measured mix quick 8.6% / normal 66.3% / long 25.2%; the first 7 moves are reeled
//                off ('quick'), as humanize_pick does in the opening; 15% of moves are recaptures or
//                forced, which play 'instant'.
//   lag          page and engine overhead per move, log-normal, median LAG_MED ms: their move reaching
//                the panel, the search's own overrun, the pick, and the send beyond the cursor budget.
//                Fitted to three live 30+0 games vs the lichess AI, 08.12.2026, traced on the page's
//                WebSocket with panel timestamps (73 moves under 20 s with no think): median 91 ms, mean
//                111 ms, so log sd 0.63 (a log-normal through both). The earlier 40 ms came from
//                move-list timestamps that read late.
//   search       a move never comes before its search: the spend is max(think, search), the search
//                being the real hz_search_ms on the default 300 ms Search Time (the clock caps it).
// Columns: flag = share of games lost on time; think = the mean think over all moves; spend = the
// mean whole move (think + travel + lag); people = chess.com's mean spend per move at that control.
//
// Run:    node test/flag-oracle.mjs [games per cell = 4000]            (about 50 s of one core, no network, seeded)
import {fileURLToPath} from 'node:url';
import {rngFrom, pickKind, thinkWorld} from './think-world.mjs';

const SEED = 20261208, LAG_MED = 91, LAG_SD = 0.63, TRAVEL_SLIDER = 400, SEARCH_TIME = 300;

// own moves per game, 0th..95th percentile in steps of 5, then the 99th (games not ended on time)
const LENGTHS = {
    60: [1, 11, 16, 18, 20, 22, 24, 26, 27, 29, 30, 32, 34, 36, 38, 41, 45, 49, 55, 62, 73],
    180: [1, 13, 17, 20, 22, 24, 26, 27, 29, 31, 32, 34, 36, 38, 41, 44, 48, 52, 58, 67, 82],
    '60+1': [1, 10, 13, 16, 18, 20, 21, 23, 24, 26, 28, 29, 32, 34, 38, 41, 45, 50, 55, 62, 79],
};
// chess.com October 2026: mean seconds per move over every clock state (cc study, same games)
// (15+0: 11,460 moves; 30+0: 18,339; 60+0: 1,205,447; 60+1: 104,336; 180+0: 1,468,284)
const PEOPLE = {'15+0': 0.39, '30+0': 0.68, '60+0': 1.26, '60+1': 2.28, '180+0': 3.15};

const BANDS = {instant: [0, 150], quick: [250, 500], normal: [600, 1400], long: [2000, 4500]};   // humanize_pick's own

function play(ctx, rnd, base, inc, len, thinkTc) {
    let T = base, think = 0, spend = 0, prev = null;
    for (let k = 1; k <= len; k++) {
        ctx.fen = `8/8/8/8/8/8/8/8 w - - 0 ${k}`;
        ctx.last_clocks = {mine: T, at: ctx.NOW, base, increment: inc, theirs: null};
        let kind;
        if (k === 1 || rnd() < 0.15) kind = 'instant';
        else if (k < 8) kind = 'quick';
        else kind = pickKind(rnd);
        const [lo, w] = BANDS[kind];
        let t = lo + rnd() * w;
        if (thinkTc && kind !== 'instant') {
            const x = ctx.humanize_tc_inputs('');
            const z = ctx.hz_think_z(prev, x.tc); prev = z;
            t = ctx.hz_less_travel(ctx.hz_think_cap(ctx.hz_think_ms(x.tc, x.phase, x.frac, x.est, k < 8 ? 'normal' : kind, ctx.Math.random, 0, z), x.left));
        }
        t = ctx.hz_pace_think(t, kind, ctx.fen).think;
        const tm = ctx.fresh_timing();
        const travel = tm.move_time + rnd() * tm.move_variance;
        const u = rnd() || 1e-9, v = rnd();
        const lag = LAG_MED * Math.exp(LAG_SD * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
        const s = (Math.max(t, ctx.hz_search_ms(SEARCH_TIME, ctx.fen)) + travel + lag) / 1000;
        think += t; spend += s;
        T -= s;
        if (T < 0) return {flag: true, think: think / k, spend: spend / k};
        T += inc;
    }
    return {flag: false, think: think / len, spend: spend / len};
}
const drawLen = (q, rnd) => {
    const u = rnd() * 100, i = Math.min(19, Math.floor(u / 5)), f = (u - i * 5) / 5;
    const hi = i === 19 ? q[20] : q[i + 1];
    return Math.max(1, Math.round(q[i] + f * (hi - q[i])));
};

const CASES = [['15+0', 15, 0, 60], ['30+0', 30, 0, 60], ['60+0', 60, 0, 60], ['60+1', 60, 1, '60+1'], ['180+0', 180, 0, 180]];
// `only`: the cells to play ('H30+0' for Humanize, 'T30+0' for Think Like Your Time Control), default all.
// Every cell has its own seeded generator, so playing fewer changes nothing in the others.
// `guard` false: without the flag guard. `len`: every game that long, default the lengths people play.
export function run({guard = true, len = null, only = null, games = 4000} = {}) {
    const override = guard ? undefined : (src) => src.replace(/const HZ_GUARD_SHARE = [^;]+;/, 'const HZ_GUARD_SHARE = Infinity;');
    const rows = [];
    for (const thinkTc of [false, true]) for (const [name, base, inc, lk] of CASES) {
        if (only && !only.includes((thinkTc ? 'T' : 'H') + name)) continue;
        const rnd = rngFrom(SEED), ctx = thinkWorld({rnd, travel: () => TRAVEL_SLIDER, override});
        let flags = 0, th = 0, sp = 0;
        for (let g = 0; g < games; g++) {
            const r = play(ctx, rnd, base, inc, len || drawLen(LENGTHS[lk], rnd), thinkTc);
            flags += r.flag; th += r.think; sp += r.spend;
        }
        rows.push({thinkTc, tc: name, flag: flags / games, think: th / games, spend: sp / games});
    }
    return rows;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const games = Number(process.argv[2]) || undefined;
    const print = (rows, title) => {
        console.log(`\n${title}`);
        console.log('  mode        tc      flag   think ms  spend s  people s');
        for (const r of rows) console.log(`  ${(r.thinkTc ? 'think-tc' : 'humanize').padEnd(10)}  ${r.tc.padEnd(6)} ${(r.flag * 100).toFixed(1).padStart(5)}%  ${Math.round(r.think).toString().padStart(8)}  ${r.spend.toFixed(2).padStart(7)}  ${(PEOPLE[r.tc] ?? NaN).toFixed(2).padStart(8)}`);
    };
    print(run({games, guard: false}), 'flag guard OFF (HZ_GUARD_SHARE = Infinity), game lengths as people play');
    print(run({games}), 'flag guard ON (as shipped), game lengths as people play');
    print(run({games, guard: false, len: 60}), 'flag guard OFF, every game 60 own moves (a long game against a fast bot)');
    print(run({games, len: 60}), 'flag guard ON, every game 60 own moves');
}
