// HOW OFTEN HUMANIZE LOSES ON TIME. Plays whole games on a walking clock against an opponent who
// answers at once (the worst case: their clock never helps ours), with the REAL think chain lifted out
// of src/popup/popup.js by node:vm, as test/think-oracle.mjs does: the Humanize kind bands, Think Like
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
// Run:    node test/flag-oracle.mjs            (a few seconds, no network, seeded)
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// popup.js and the panel files split out of it, as one text
const {panelSource, declSrc} = createRequire(import.meta.url)(path.join(ROOT, 'test', 'panel-source.js'));
const POPUP = panelSource(ROOT);
// whole declarations, found by name wherever they live in the panel's files
const decls = (...names) => names.map(n => declSrc(POPUP, n)).join('\n');
const slice = (from, to) => {
    const a = POPUP.indexOf(from), b = POPUP.indexOf(to, a);
    if (a < 0 || b < 0) throw new Error(`panel source: cannot find ${a < 0 ? from : to} -- has the code moved?`);
    return POPUP.slice(a, b);
};
function rngFrom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const SEED = 20261208, GAMES = 4000, LAG_MED = 91, LAG_SD = 0.63, TRAVEL_SLIDER = 400, SEARCH_TIME = 300;

// own moves per game, 0th..95th percentile in steps of 5, then the 99th (games not ended on time)
const LENGTHS = {
    60: [1, 11, 16, 18, 20, 22, 24, 26, 27, 29, 30, 32, 34, 36, 38, 41, 45, 49, 55, 62, 73],
    180: [1, 13, 17, 20, 22, 24, 26, 27, 29, 31, 32, 34, 36, 38, 41, 44, 48, 52, 58, 67, 82],
    '60+1': [1, 10, 13, 16, 18, 20, 21, 23, 24, 26, 28, 29, 32, 34, 38, 41, 45, 50, 55, 62, 79],
};
// chess.com October 2026: mean seconds per move over every clock state (cc study, same games)
// (15+0: 11,460 moves; 30+0: 18,339; 60+0: 1,205,447; 60+1: 104,336; 180+0: 1,468,284)
const PEOPLE = {'15+0': 0.39, '30+0': 0.68, '60+0': 1.26, '60+1': 2.28, '180+0': 3.15};

function makeCtx(rnd, override) {
    const NOW = 1700000000000;
    const M = Object.create(Math); M.random = () => rnd();
    const ctx = vm.createContext({Math: M, Number, Object, String, JSON, console, parseInt, Infinity,
        Date: {now: () => NOW}, NOW,
        config: {time_trouble: false, time_trouble_at: 30, clock_mode: false, mirror_mode: false,
                 complexity_clock: false, humanize: true, human_times: false},
        last_clocks: null, game_max_clock_s: 0, opp_spend: null, mirror_ratio: () => 0.9,
        hz_phase_of: () => 'm', fen: ''});
    ctx.fresh_timing = () => ctx.clock_pace_timing(
        {think_time: 0, think_variance: 0, move_time: TRAVEL_SLIDER, move_variance: TRAVEL_SLIDER});
    const run = (src) => vm.runInContext(override ? override(src) : src, ctx);
    run(decls('HZ_CLOCK_EDGES', 'HZ_TC_MULT_MAX', 'hz_tc_class', 'hz_clock_bin'));
    run(slice('// ==== HUMANIZE THINK ====', '// ==== END HUMANIZE THINK ===='));
    run(decls('humanize_tc_inputs'));
    run(decls('MOVE_MARGIN'));
    run(decls('HZ_CLOCK_SHARE_MAX', 'HZ_RAIL_JITTER', 'hz_rail_cap', 'HZ_MOVES_LEFT_P90', 'HZ_FLOOR_MS', 'HZ_GUARD_SHARE',
        'hz_moves_left', 'hz_flag_guard_ms', 'hz_flag_guard', 'HZ_LOW_CLOCK_SEARCH_MS', 'hz_search_ms', 'HZ_INC_THINK_SHARE', 'hz_inc_think_ms',
        'pace_search_cap_ms', 'hz_clock_rail'));
    run(decls('clock_aware', 'MIRROR_RATIO_DEFAULT'));
    run(decls('clock_budget_ms', 'clock_move_budget_ms'));
    run(decls('CLOCK_PACE_SHARE', 'CLOCK_PACE_FLOOR_MS', 'clock_pace_timing'));
    run(decls('time_trouble_at', 'in_time_trouble'));
    run(decls('cursor_travel_ms', 'hz_less_travel', 'hz_pace_think'));   // humanize_pick's travel subtraction and pacing tail
    return ctx;
}

const KIND_MIX = [['quick', 0.086], ['normal', 0.663], ['long', 0.252]];
const BANDS = {instant: [0, 150], quick: [250, 500], normal: [600, 1400], long: [2000, 4500]};   // humanize_pick's own

function play(ctx, rnd, base, inc, len, thinkTc) {
    let T = base, think = 0, spend = 0, prev = null;
    for (let k = 1; k <= len; k++) {
        ctx.fen = `8/8/8/8/8/8/8/8 w - - 0 ${k}`;
        ctx.last_clocks = {mine: T, at: ctx.NOW, base, increment: inc, theirs: null};
        let kind;
        if (k === 1 || rnd() < 0.15) kind = 'instant';
        else if (k < 8) kind = 'quick';
        else { let u = rnd(); kind = 'normal'; for (const [kk, p] of KIND_MIX) if ((u -= p) <= 0) { kind = kk; break; } }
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
export function run(override, label, fixedLen = null, only = null) {
    const rows = [];
    for (const thinkTc of [false, true]) for (const [name, base, inc, lk] of CASES) {
        if (only && !only.includes((thinkTc ? 'T' : 'H') + name)) continue;
        const rnd = rngFrom(SEED), ctx = makeCtx(rnd, override);
        let flags = 0, th = 0, sp = 0;
        for (let g = 0; g < GAMES; g++) {
            const r = play(ctx, rnd, base, inc, fixedLen || drawLen(LENGTHS[lk], rnd), thinkTc);
            flags += r.flag; th += r.think; sp += r.spend;
        }
        rows.push({label, thinkTc, tc: name, flag: flags / GAMES, think: th / GAMES, spend: sp / GAMES});
    }
    return rows;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const noGuard = (src) => src.replace(/const HZ_GUARD_SHARE = [^;]+;/, 'const HZ_GUARD_SHARE = Infinity;');
    const print = (rows, title) => {
        console.log(`\n${title}`);
        console.log('  mode        tc      flag   think ms  spend s  people s');
        for (const r of rows) console.log(`  ${(r.thinkTc ? 'think-tc' : 'humanize').padEnd(10)}  ${r.tc.padEnd(6)} ${(r.flag * 100).toFixed(1).padStart(5)}%  ${Math.round(r.think).toString().padStart(8)}  ${r.spend.toFixed(2).padStart(7)}  ${(PEOPLE[r.tc] ?? NaN).toFixed(2).padStart(8)}`);
    };
    print(run(noGuard, 'off'), 'flag guard OFF (HZ_GUARD_SHARE = Infinity), game lengths as people play');
    print(run(null, 'on'), 'flag guard ON (as shipped), game lengths as people play');
    print(run(noGuard, 'off', 60), 'flag guard OFF, every game 60 own moves (a long game against a fast bot)');
    print(run(null, 'on', 60), 'flag guard ON, every game 60 own moves');
}
