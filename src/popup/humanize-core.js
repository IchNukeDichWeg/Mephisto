// Humanize's measured core, with no panel state: the guards that keep a human-like pick from being a
// blunder people would not make, the time-control and clock tables, the error-type match, Suggest a
// Human Error's pick and the think-time model. Every number here comes from the studies in
// tools/humanize-study. Split out of popup.js, which takes these names from self.MephistoParts.humanize;
// test/think-oracle.mjs and test/flag-oracle.mjs slice the marked blocks by their markers.
(function () {

const {win_percent} = self.MephistoParts.chess;

// ==== HUMANIZE GUARDS ====
// What a deviation does to the board: a 320cp loss fits the mistake band whether a quiet slip or the
// queen en prise (15.Qd2, a queen for a rook). These rules, on by default (humanize_guards), only
// remove deviations, except the long mate. Pure (Chess and the variant passed in) for the suite.
const HZ_PIECE = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 0};
const HZ_HANG_MIN = 3;          // a minor piece (Stage C: hung 1-2 is 20% of errors, hung 3+ is 10%)
// A person's blunder is usually a hung piece; refusing every hang gave 1.9% blunders vs players' 4.6%.
// A hang Maia-3 at the Play-like rating gives at least this probability passes (none without Maia).
// sim-human.mjs, 1500, 72 games: blunders 1.9% strict, 1.9% at 0.05, 2.5% at 0.02 and 0.01; at 0.01
// hung pawns are 62% of blunders vs players' 22%, at 0.02 52%.
const HZ_NATURAL_HANG = 0.02;
const HZ_WIN_CP = 300;          // +3.00, win% ~75: from here on a mistake gives a won game back
const HZ_WIN_KEEP = 0.6;        // a deviation keeps at least 60% of a winning eval (and +3.00)
const HZ_PUNISH_CP = 200;       // the opponent's last move handed us 2+ pawns
const HZ_PUNISH_BLATANT_CP = 500;
// The deviation rate kept right after the opponent erred. Not from the data, on purpose: people
// find a best-ish reply less often then (70% -> 55%), but the issue asked for a bot that punishes.
const HZ_PUNISH_KEEP = 0.2, HZ_PUNISH_BLATANT_KEEP = 0.05;
const HZ_LONG_MATE = 7;         // mate in 7+: the "7+" bucket of the Stage C mate table
// How often a long mate is traded for a line that still wins. Stage C: people keep a 7+ mate on
// 56-72% of moves but stay above 80% win on 97%; the owner asked for "sometimes".
const HZ_LONG_MATE_SKIP = 0.2;
const HZ_LONG_MATE_KEEP_CP = 1000;   // the replacement still wins by ten pawns, or is still mate

// Static exchange evaluation on `sq` for the side to move, cheapest attacker first; `c` is restored.
function hz_swap(c, sq) {
    const first = c.get(sq);
    if (!first) return 0;
    let onSquare = HZ_PIECE[first.type] || 0;
    const gains = [];
    for (let ply = 0; ply < 10; ply++) {
        const caps = c.moves({verbose: true}).filter(m => m.to === sq && m.captured);
        if (!caps.length) break;
        // a pawn that reaches the last rank is a queen: as the knight chess.js lists first, it hid a rook left hanging
        caps.sort((a, b) => (HZ_PIECE[a.piece] || 0) - (HZ_PIECE[b.piece] || 0)
            || (HZ_PIECE[b.promotion] || 0) - (HZ_PIECE[a.promotion] || 0));
        const m = caps[0];
        gains.push(onSquare + (m.promotion ? HZ_PIECE[m.promotion] - 1 : 0));
        c.move({from: m.from, to: m.to, promotion: m.promotion});
        onSquare = HZ_PIECE[m.promotion || m.piece] || 0;
    }
    for (let i = 0; i < gains.length; i++) c.undo();
    let v = 0;
    for (let i = gains.length - 1; i >= 0; i--) v = Math.max(0, gains[i] - v);
    return v;
}

// What a move wins outright and the most the opponent can then win back off any one square:
// {gain, risk} in pawns, or null when chess.js cannot play it here.
function hz_exposure(Chess, variant, fen, uci) {
    try {
        const c = new Chess(variant || 'chess', fen);
        const mv = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        if (!mv) return null;
        const gain = (mv.captured ? HZ_PIECE[mv.captured] || 0 : 0)
            + (mv.promotion ? (HZ_PIECE[mv.promotion] || 0) - 1 : 0);
        let risk = 0;
        const squares = new Set(c.moves({verbose: true}).filter(m => m.captured).map(m => m.to));
        for (const sq of squares) risk = Math.max(risk, hz_swap(c, sq));
        return {gain, risk};
    } catch (e) { return null; }
}

// Material a move leaves for the taking, net of what it took: 0 for a safe move or a fair trade.
function hz_loss(x) { return x ? Math.max(0, x.risk - x.gain) : 0; }

// Does `cand` hang a minor piece or more that the engine's move does not? Relative to the best move,
// so a real sacrifice does not veto everything. Unknown is not a veto.
function hz_hangs(Chess, variant, fen, cand, bestExposure) {
    const x = hz_exposure(Chess, variant, fen, cand);
    if (!x) return false;
    return hz_loss(x) - hz_loss(bestExposure) >= HZ_HANG_MIN;
}

// The lowest eval a deviation may leave while winning, or -Infinity when we are not winning.
function hz_win_floor(bestCp) {
    return bestCp >= HZ_WIN_CP ? Math.max(HZ_WIN_CP, HZ_WIN_KEEP * bestCp) : -Infinity;
}

// The deviation rate kept: less right after the opponent handed us material the engine's move takes.
// swing = our eval now minus after our last move.
function hz_punish_keep(swing, bestTakes) {
    if (!bestTakes || !(swing >= HZ_PUNISH_CP)) return 1;
    return swing >= HZ_PUNISH_BLATANT_CP ? HZ_PUNISH_BLATANT_KEEP : HZ_PUNISH_KEEP;
}

// Mate in N for an our-view score from line_cp_ours, or null when it is not our mate.
function hz_mate_in(cp) {
    return cp >= 90000 ? Math.round((100000 - cp) / 1000) : null;
}

// SIMPLIFY WHEN WINNING: at +3..+10 where the engine's move is an even trade of a knight or more,
// 1400-1599 players traded 75% of the time, the match pick 57% (simplify_study.py: 1,722 lichess
// blitz positions vs 1,750 sim ones). Holding the engine's move on HZ_SIMPLIFY_HOLD of them gives
// 43% x 0.6 = the players' 25%. A held error is owed, so the error rate stays put.
const HZ_SIMPLIFY_HI = 1000;     // +10.00: past it the study did not look, and the game is decided
const HZ_SIMPLIFY_HOLD = 0.4;    // 0 turns it off

// Does `uci` trade off a knight or more, not losing on the exchange, with a recapture there? Unknown
// is false.
function hz_simplifies(Chess, variant, fen, uci) {
    try {
        const c = new Chess(variant || 'chess', fen);
        const mv = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        if (!mv || !mv.captured) return false;
        const v = HZ_PIECE[mv.captured] || 0;
        if (v < 3) return false;
        if (!c.moves({verbose: true}).some(m => m.to === mv.to && m.captured)) return false;
        return v - hz_swap(c, mv.to) >= 0;
    } catch (e) { return false; }
}

// r is a uniform roll in [0,1); trades() walks the exchange, so only inside the winning window.
function hz_simplify_hold(bestCp, trades, r) {
    return bestCp >= HZ_WIN_CP && bestCp <= HZ_SIMPLIFY_HI && r < HZ_SIMPLIFY_HOLD && trades();
}

// The opening is a repertoire, not a roll: before move 8 the other lines are full of moves nobody
// plays (3.Qc2, 3.h4). sim 1500, 60 games, moves 3-7: 32.1% of Humanize's opening moves had Maia-1500
// under 1% (players 3.4%); requiring HZ_OPENING_MAIA_MIN gives 1.0%, still deviating 67% (players 76%).
// No Maia read: the engine's move (5.3%). A skipped error is owed and comes back later.
const HZ_OPENING_MAIA_MIN = 0.05;
function hz_opening_ok(opening, probs, uci) {
    return !opening || (!!probs && (probs.get(uci) || 0) >= HZ_OPENING_MAIA_MIN);
}

// Human-Like Mistakes: a deviation is drawn by Maia-3's probability at the Play-like rating (uci ->
// p), never a move under 1%: the 300cp error becomes the attractive capture, not a rank-14 line.
const HZ_MAIA_MIN = 0.01;
// Pure. Whether a hanging move is one players of the rating make here (see HZ_NATURAL_HANG).
function hz_natural_hang(probs, move) {
    return !!probs && (probs.get(move) || 0) >= HZ_NATURAL_HANG;
}

// Pure. One of pool ({move}) drawn by its Maia probability; null when none reaches HZ_MAIA_MIN.
function hz_maia_weighted(pool, probs, rnd = Math.random) {
    const w = pool.map(l => { const p = probs.get(l.move) || 0; return p >= HZ_MAIA_MIN ? p : 0; });
    const sum = w.reduce((a, v) => a + v, 0);
    if (!(sum > 0)) return null;
    let x = rnd() * sum;
    for (let i = 0; i < pool.length; i++) { if (w[i] > 0 && (x -= w[i]) < 0) return pool[i]; }
    for (let i = pool.length - 1; i >= 0; i--) if (w[i] > 0) return pool[i];   // rounding at the top end
    return null;
}
// ==== END HUMANIZE GUARDS ====

// ==== HUMANIZE TIME CONTROL ====
// Errors by time control, clock and phase (Stage C: lichess 2025-10, 2.1M graded moves of 39,027
// games, closed/TOS accounts dropped; tools/humanize-study/tables.py). Opt-in (humanize_tc_scale): the
// shares stay an average blitz game, these scale the error shares, the top move absorbs the rest.
// Fitted multiplicatively; hold-out chi2/dof 2.5-7 vs 22-120 for the logistic fit it replaced.
// Rapid and classical err about as often as blitz (0.8-1.1x), bullet 1.0-1.9x, ultrabullet 1.3-2.7x.
// The clock is the big lever: under 5% of base 1.3-1.5x inaccuracies, 1.9-2.6x blunders; full 0.2-0.8x.
// level[band] = [ultrabullet, bullet, blitz, rapid, classical] relative to blitz at that band;
// clock[tc] = 8 bins of clock left / base (edges below); phase[tc] = [opening, middlegame, endgame].
const HZ_TC_TABLES = {
    inaccuracy: {
        level: {400:[1.474,0.99,1.0,1.002,0.99],600:[1.015,0.954,1.0,1.019,1.029],800:[1.203,0.971,1.0,1.021,1.107],1000:[1.314,1.029,1.0,0.975,1.075],1200:[1.363,1.059,1.0,0.976,1.041],1400:[1.354,1.099,1.0,0.962,0.982],1600:[1.375,1.112,1.0,0.937,0.88],1800:[1.462,1.229,1.0,0.959,0.834],2000:[1.539,1.295,1.0,0.906,0.99],2200:[1.676,1.383,1.0,0.879,0.99],2400:[1.864,1.39,1.0,0.957,0.99],2600:[1.86,1.48,1.0,0.957,0.99],2800:[1.474,1.585,1.0,0.957,0.99]},
        clock: {ultrabullet:[1.479,1.435,1.26,1.185,1.1,1.028,0.927,0.671],bullet:[1.455,1.411,1.322,1.177,1.099,1.057,0.92,0.473],blitz:[1.366,1.25,1.15,1.124,1.087,1.052,1.004,0.567],rapid:[1.312,1.145,1.119,1.086,1.083,1.052,1.017,0.683],classical:[1.307,1.424,1.087,1.058,1.1,1.089,1.026,0.847]},
        phase: {ultrabullet:[0.986,1.064,0.924],bullet:[0.907,1.148,0.889],blitz:[0.891,1.164,0.892],rapid:[0.92,1.149,0.883],classical:[0.947,1.13,0.862]},
    },
    mistake: {
        level: {400:[1.789,0.973,1.0,1.03,0.982],600:[0.962,0.917,1.0,1.042,1.052],800:[1.297,0.944,1.0,1.065,1.174],1000:[1.477,1.021,1.0,1.003,1.106],1200:[1.562,1.057,1.0,0.982,1.03],1400:[1.608,1.135,1.0,0.948,0.952],1600:[1.641,1.117,1.0,0.922,0.824],1800:[1.751,1.286,1.0,0.923,0.74],2000:[1.911,1.417,1.0,0.862,0.982],2200:[2.161,1.51,1.0,0.807,0.982],2400:[2.449,1.551,1.0,0.957,0.982],2600:[2.456,1.757,1.0,0.957,0.982],2800:[1.789,1.855,1.0,0.957,0.982]},
        clock: {ultrabullet:[1.662,1.598,1.409,1.249,1.134,1.028,0.865,0.571],bullet:[1.832,1.726,1.548,1.286,1.169,1.053,0.796,0.312],blitz:[1.624,1.386,1.279,1.197,1.138,1.077,0.94,0.427],rapid:[1.519,1.349,1.232,1.16,1.107,1.07,0.983,0.596],classical:[1.656,1.687,0.995,1.076,1.16,1.113,1.006,0.808]},
        phase: {ultrabullet:[0.942,1.088,0.97],bullet:[0.835,1.203,0.937],blitz:[0.798,1.209,0.961],rapid:[0.821,1.192,0.969],classical:[0.855,1.188,0.961]},
    },
    blunder: {
        level: {400:[2.512,0.893,1.0,1.056,0.969],600:[1.003,0.874,1.0,1.057,1.127],800:[1.476,0.909,1.0,1.086,1.205],1000:[1.869,1.006,1.0,1.028,1.184],1200:[2.133,1.036,1.0,1.006,1.022],1400:[2.289,1.182,1.0,0.95,0.891],1600:[2.321,1.183,1.0,0.93,0.77],1800:[2.437,1.395,1.0,0.881,0.645],2000:[2.72,1.581,1.0,0.797,0.969],2200:[3.23,1.678,1.0,0.714,0.969],2400:[3.398,1.723,1.0,0.956,0.969],2600:[4.007,2.292,1.0,0.956,0.969],2800:[2.512,2.358,1.0,0.956,0.969]},
        clock: {ultrabullet:[1.869,1.858,1.521,1.311,1.186,1.002,0.804,0.494],bullet:[2.573,2.298,1.891,1.494,1.205,0.99,0.601,0.179],blitz:[1.979,1.63,1.438,1.317,1.234,1.088,0.813,0.266],rapid:[1.957,1.565,1.366,1.27,1.144,1.077,0.921,0.526],classical:[2.174,2.004,1.172,1.052,1.168,1.131,0.976,0.77]},
        phase: {ultrabullet:[0.925,1.086,1.007],bullet:[0.841,1.238,0.981],blitz:[0.697,1.24,1.076],rapid:[0.702,1.231,1.088],classical:[0.719,1.266,1.11]},
    },
};
const HZ_TCS = ['ultrabullet', 'bullet', 'blitz', 'rapid', 'classical'];
const HZ_CLOCK_EDGES = [0.05, 0.10, 0.20, 0.35, 0.50, 0.75, 1.0];
const HZ_TC_MULT_MAX = 3;    // the level table reaches 4.0x (2600 ultrabullet blunders)

// lichess Speed: estimated duration base + 40 * increment (seconds), as the study classified.
function hz_tc_class(base, inc) {
    const est = base + 40 * (inc || 0);
    return est < 30 ? 'ultrabullet' : est < 180 ? 'bullet' : est < 480 ? 'blitz' : est < 1500 ? 'rapid' : 'classical';
}

function hz_clock_bin(frac) {
    for (let i = 0; i < HZ_CLOCK_EDGES.length; i++) if (frac < HZ_CLOCK_EDGES[i]) return i;
    return HZ_CLOCK_EDGES.length;
}

// 200-point bands as the study cut them: under 600 is one band (400), 2800 and up is one band.
function hz_band(elo) {
    const e = Number(elo) || 1500;
    return e < 600 ? 400 : e >= 2800 ? 2800 : Math.floor(e / 200) * 200;
}

// The multiplier on one class's share for this move; null inputs (no clock) count as no change.
function hz_tc_mult(cls, tc, clockFrac, phase, elo) {
    const t = HZ_TC_TABLES[cls];
    if (!t || !HZ_TCS.includes(tc)) return 1;
    const lv = (t.level[hz_band(elo)] || t.level[1400])[HZ_TCS.indexOf(tc)];
    const ck = Number.isFinite(clockFrac) ? t.clock[tc][hz_clock_bin(clockFrac)] : 1;
    const ph = {o: 0, m: 1, e: 2}[phase];
    const pf = ph === undefined ? 1 : t.phase[tc][ph];
    return Math.min(HZ_TC_MULT_MAX, lv * ck * pf);
}

// The mix with its error shares scaled; the top share takes the difference, renormalised to 100.
function hz_scale_rates(rates, mult) {
    const r = {...rates};
    let delta = 0;
    for (const cat of ['inaccuracy', 'mistake', 'blunder']) {
        const was = r[cat] || 0;
        r[cat] = was * (mult[cat] ?? 1);   // 0 is a real answer: no error of this class here
        delta += r[cat] - was;
    }
    r.top = Math.max(0, (r.top || 0) - delta);
    const sum = Object.values(r).reduce((a, v) => a + v, 0);
    if (sum > 0) for (const k in r) r[k] = r[k] * 100 / sum;
    return r;
}
// ==== END HUMANIZE TIME CONTROL ====

// ==== HUMANIZE MATCH ====
// On by default: the players' measured spread. config-store.js turns it off once for anyone who had
// tuned the shares. Target Accuracy, when set, comes first.
const HZ_MATCH_DEFAULT = true;
// Human-Like Mistakes on by default: 25.1% of Humanize's moves had Maia-1500 under 1% (players 3.0%);
// drawn by Maia it is 1.2% with the classes unchanged (sim, 1500, 40 games). Costs the 88 MB net and
// one Maia read per move; until it answers, the plain pick decides.
const HZ_MAIA_DEFAULT = true;
// ERR LIKE YOUR RATING: each move's quality is drawn from what players of the Play-like rating played,
// graded by win% given away as the Game Review grades (a 230-377cp "mistake" is a blunder there).
// Stage C, lichess blitz October 2025, per 200-point band (37-61k moves each): shares of moves giving
// away under 2, 2-5, 5-10 (inaccuracy), 10-20 (mistake) and 20+ (blunder) win%.
const HZ_HUMAN_DROP = {
    400: [0.5444, 0.1636, 0.1142, 0.0796, 0.0981], 600: [0.5708, 0.1584, 0.1101, 0.0779, 0.0827],
    800: [0.5939, 0.1566, 0.1077, 0.0721, 0.0696], 1000: [0.6026, 0.1609, 0.1065, 0.0719, 0.0581],
    1200: [0.6171, 0.1631, 0.1012, 0.0669, 0.0516], 1400: [0.6274, 0.1623, 0.1002, 0.0638, 0.0463],
    1600: [0.6344, 0.1602, 0.0976, 0.0634, 0.0444], 1800: [0.6662, 0.1524, 0.0896, 0.0558, 0.0360],
    2000: [0.6801, 0.1482, 0.0880, 0.0508, 0.0329], 2200: [0.7023, 0.1438, 0.0801, 0.0457, 0.0281],
    2400: [0.7214, 0.1388, 0.0751, 0.0407, 0.0239], 2600: [0.7359, 0.1335, 0.0723, 0.0376, 0.0207],
    2800: [0.7634, 0.1271, 0.0599, 0.0321, 0.0175],
};
const HZ_DROP_EDGES = [2, 5, 10, 20];   // win% lost: the Game Review's edges
const HZ_MATCH_LABEL = ['second line', 'third line', 'inaccuracy', 'mistake', 'blunder'];

// Pure. The five shares (sum 1) for a rating, interpolated between band centres (1400 = 1400-1599).
// mult scales P(>=5), P(>=10), P(>=20) as the clock tables are fitted.
function hz_match_shares(elo, mult = {}) {
    const bands = Object.keys(HZ_HUMAN_DROP).map(Number).sort((a, b) => a - b);
    const e = Math.max(bands[0] + 100, Math.min(bands[bands.length - 1] + 100, Number(elo) || 1500));
    let lo = bands[0];
    for (const b of bands) if (b + 100 <= e) lo = b;
    const hi = bands.find(b => b > lo) ?? lo;
    const t = hi === lo ? 0 : (e - lo - 100) / (hi - lo);
    const s = HZ_HUMAN_DROP[lo].map((v, i) => v + t * (HZ_HUMAN_DROP[hi][i] - v));
    let p1 = (s[2] + s[3] + s[4]) * (mult.inaccuracy ?? 1);
    let p2 = (s[3] + s[4]) * (mult.mistake ?? 1);
    let p3 = s[4] * (mult.blunder ?? 1);
    p1 = Math.min(0.95, p1); p2 = Math.min(p1, p2); p3 = Math.min(p2, p3);
    const g0 = s[0] / (s[0] + s[1]);
    return [(1 - p1) * g0, (1 - p1) * (1 - g0), p1 - p2, p2 - p3, p3];
}

// Pure. The class of a win% drop: 0 under 2, 1 under 5, 2 inaccuracy, 3 mistake, 4 blunder.
function hz_drop_class(drop) {
    let c = 0;
    while (c < HZ_DROP_EDGES.length && drop >= HZ_DROP_EDGES[c]) c++;
    return c;
}

// What kind of error: uniform picks made 42% of our 1500 blunders hung pawns (players 26%). Players'
// errors by kind, Stage C inside the guards' envelope (tools/humanize-study/type_table.py): per band,
// per class (inaccuracy, mistake, blunder), shares of [hung pawns, missed free material, quiet].
const HZ_TYPE_MIX = {
    400: [[0.232,0.093,0.675],[0.348,0.121,0.531],[0.505,0.143,0.352]],
    600: [[0.199,0.087,0.714],[0.308,0.134,0.558],[0.431,0.138,0.431]],
    800: [[0.189,0.079,0.732],[0.260,0.116,0.624],[0.399,0.129,0.472]],
    1000: [[0.171,0.078,0.751],[0.252,0.102,0.646],[0.351,0.108,0.541]],
    1200: [[0.168,0.074,0.757],[0.244,0.126,0.630],[0.341,0.110,0.549]],
    1400: [[0.145,0.072,0.783],[0.230,0.103,0.668],[0.300,0.134,0.566]],
    1600: [[0.146,0.068,0.786],[0.211,0.098,0.691],[0.291,0.123,0.586]],
    1800: [[0.146,0.070,0.784],[0.201,0.098,0.701],[0.264,0.104,0.632]],
    2000: [[0.140,0.068,0.792],[0.205,0.086,0.709],[0.259,0.103,0.638]],
    2200: [[0.146,0.085,0.769],[0.204,0.095,0.701],[0.266,0.118,0.616]],
    2400: [[0.148,0.085,0.767],[0.207,0.115,0.678],[0.274,0.131,0.595]],
    2600: [[0.162,0.079,0.759],[0.229,0.108,0.663],[0.268,0.129,0.603]],
    2800: [[0.162,0.092,0.746],[0.217,0.134,0.649],[0.252,0.148,0.600]],
};
const HZ_TYPES = ['hung', 'mfree', 'quiet'];

// The three shares for a rating band: [inaccuracy, mistake, blunder] rows of [hung, mfree, quiet].
function hz_type_mix(elo) {
    return HZ_TYPE_MIX[hz_band(elo)] || HZ_TYPE_MIX[1400];
}

// Labels moves like the study: 'hung' (the opponent then nets a pawn+ off one square), 'mfree' (passes
// up free material), else 'quiet' (also when chess.js cannot read it). Pure, cached per move.
function hz_type_classifier(Chess, variant, fen) {
    let free;
    const cache = new Map();
    const freeBefore = () => {
        if (free !== undefined) return free;
        free = 0;
        try {
            const c = new Chess(variant || 'chess', fen);
            const squares = new Set(c.moves({verbose: true}).filter(m => m.captured).map(m => m.to));
            for (const sq of squares) free = Math.max(free, hz_swap(c, sq));
        } catch (e) { free = 0; }
        return free;
    };
    return (uci) => {
        if (cache.has(uci)) return cache.get(uci);
        const x = hz_exposure(Chess, variant, fen, uci);
        let t = 'quiet';
        if (x && hz_loss(x) >= 1) t = 'hung';
        else if (x && freeBefore() - x.gain >= 1) t = 'mfree';
        cache.set(uci, t);
        return t;
    };
}

// HIDDEN ERRORS: a person's error often still looks fine at depth 2 (win% loss under 2). Players
// 23-39% / 12-27% / 4-21% of inaccuracies / mistakes / blunders (800-2400); Humanize at 1500 17.8 /
// 5.1 / 0.0%. So a hidden error is preferred inside the drawn kind: 18.3 / 8.8 / 4.7% at 1500.
// Refusing visible errors when none was hidden only lost errors (mistakes 5.4 -> 4.2%).
const HZ_SHALLOW_DEPTH = 2;

// Pure. Did the move look fine at the shallow depth (within the "good" edge of its best)? shallow =
// Map(uci -> our cp); null when there is none; a move it did not carry looked worse than all of it.
function hz_hidden_of(shallow, uci) {
    if (!shallow || shallow.size < 2) return null;
    const best = Math.max(...shallow.values());
    const v = shallow.get(uci);
    if (v === undefined) return false;
    return win_percent(best) - win_percent(v) < HZ_DROP_EDGES[0];
}

// Strict: a pool without the drawn kind plays none (the error is owed); otherwise a list whose only
// error is a hung pawn always played it.
const HZ_TYPE_STRICT = true;

// Pure. A kind drawn by the players' shares (strict: over all three; else among the pool's kinds),
// then a move of that kind uniformly.
function hz_type_pick(pool, row, typeOf, rnd = Math.random, strict = HZ_TYPE_STRICT, hiddenOf = null) {
    const groups = {hung: [], mfree: [], quiet: []};
    for (const x of pool) (groups[typeOf(x.move)] || groups.quiet).push(x);
    if (strict) {
        let x = rnd() * (row[0] + row[1] + row[2]), k = 'quiet';
        for (let i = 0; i < 3; i++) if ((x -= row[i]) < 0) { k = HZ_TYPES[i]; break; }
        let g = groups[k];
        if (g.length > 1 && hiddenOf) {
            const known = g.map(m => hiddenOf(m.move));
            if (!known.some(h => h === null)) {
                const hid = g.filter((m, i) => known[i]);
                if (hid.length) g = hid;
            }
        }
        return g.length ? g[Math.floor(rnd() * g.length)] : null;
    }
    const kinds = HZ_TYPES.filter(k => groups[k].length);
    const w = kinds.map(k => row[HZ_TYPES.indexOf(k)]);
    const sum = w.reduce((a, v) => a + v, 0);
    let k = kinds[kinds.length - 1];
    if (sum > 0) { let x = rnd() * sum; for (let i = 0; i < kinds.length; i++) if ((x -= w[i]) < 0) { k = kinds[i]; break; } }
    else k = kinds[Math.floor(rnd() * kinds.length)];
    const g = groups[k];
    return g[Math.floor(rnd() * g.length)];
}

// Pure. Roll a class (r in [0,1)) and pick from cands [{move, drop}] (best included). Maia-weighted
// with probs, else by kind with typeOf and mix. An empty class falls to the next milder one; class 0
// is the best move. -> {cand: the move to play or null for the best, rolled, played}
function hz_match_pick(cands, shares, r, rnd = Math.random, probs = null, typeOf = null, mix = null, hiddenOf = null) {
    let rolled = shares.length - 1, acc = 0;
    for (let i = 0; i < shares.length; i++) { acc += shares[i]; if (r < acc) { rolled = i; break; } }
    for (let c = rolled; c >= 0; c--) {
        const pool = cands.filter(x => hz_drop_class(x.drop) === c);
        if (!pool.length) continue;
        const cand = probs ? hz_maia_weighted(pool, probs, rnd)
            : (typeOf && mix && c >= 2) ? hz_type_pick(pool, mix[c - 2], typeOf, rnd, HZ_TYPE_STRICT, hiddenOf)
            : pool[Math.floor(rnd() * pool.length)];
        if (cand) return {cand, rolled, played: c};
    }
    return {cand: null, rolled, played: 0};
}

// Errors a position could not offer are owed: the shortfall per class this game is paid back where
// such a move exists, half of it per move, capped at HZ_DEBT_MAX x the class's share. Without it at
// 1500: 7.7 / 2.8 / 0.9% inaccuracies / mistakes / blunders vs the players' 10.0 / 6.4 / 4.6.
const HZ_DEBT_PAY = 0.5, HZ_DEBT_MAX = 4;

// Pure. The shares with the debt added to the error classes (the near-best classes give it up).
function hz_match_with_debt(shares, debt) {
    if (!debt) return shares;
    const s = shares.slice();
    let add = 0;
    for (let c = 2; c < 5; c++) {
        const extra = Math.min(HZ_DEBT_MAX * shares[c], Math.max(0, debt[c] || 0) * HZ_DEBT_PAY);
        s[c] += extra; add += extra;
    }
    const good = s[0] + s[1];
    if (good <= 0) return shares;
    // No cap on one move's total extra, on purpose (owner call 04.11.2026): the first moves out of
    // book come out near-certain errors, but capping costs calibration. sim-human 1500, 72 games,
    // inacc / mistakes / blunders: capped at 2x 7.30 / 2.36 / 0.56%, uncapped 10.38 / 4.47 / 1.09%.
    const k = Math.max(0, good - add) / good;
    s[0] *= k; s[1] *= k;
    return s;
}

// Pure. The debt after a move: each error class owes its share and is paid by playing that class.
function hz_match_settle(debt, shares, played) {
    const d = debt ? debt.slice() : [0, 0, 0, 0, 0];
    for (let c = 2; c < 5; c++) d[c] = Math.max(-1, d[c] + shares[c] - (played === c ? 1 : 0));
    return d;
}
// ==== END HUMANIZE MATCH ====

// ==== HUMAN ERROR ====
// SUGGEST A HUMAN ERROR (opt-in): one move a player of the Play-like rating could play here that gives
// something away, drawn in its own colour. DISPLAY ONLY: nothing here is read by Autoplay, Premove,
// the safety net or humanize_pick (a test pins that). Among the non-best lines that give away at least
// the inaccuracy edge, do not lose to a mate and do not hang a minor piece (unless natural):
//   (a) with Maia: drawn by probability among moves at least HZ_MAIA_MIN, else nothing;
//   (b) without: a hidden error first, then quiet, missed material, hung pawn; then the smallest loss.
// Picked once per position, the Maia draw seeded from it, so a repaint never swaps it.
const HZ_ERR_MIN_DROP = HZ_DROP_EDGES[1];
const HZ_ERR_MARK = ['', '', '?!', '?', '??'];            // by hz_drop_class, the Game Review's glyphs
const HZ_ERR_NAME = ['', '', 'inaccuracy', 'mistake', 'blunder'];
const HZ_ERR_KIND_RANK = {quiet: 0, mfree: 1, hung: 2};

// Pure. A small seeded generator (mulberry32) over a string, so one position always draws the same.
function hz_seeded(str) {
    let h = 1779033703 ^ String(str).length;
    for (let i = 0; i < str.length; i++) { h = Math.imul(h ^ str.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
    let a = h >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Pure. cands [{move, drop, cp}]: the non-best lines (drop = win% given away; mate-losing cp <= -90000).
// -> the cand plus {cls, source: 'maia' | 'engine'}, or null.
function hz_human_error_pick(cands, opts = {}) {
    const {probs = null, typeOf = null, hiddenOf = null, hangsOf = null, rnd = Math.random} = opts;
    const pool = cands.filter(c => c && c.drop >= HZ_ERR_MIN_DROP && c.cp > -90000
        && !(hangsOf && !hz_natural_hang(probs, c.move) && hangsOf(c.move)));
    if (!pool.length) return null;
    let pick = null, source = 'engine';
    if (probs) {
        pick = hz_maia_weighted(pool, probs, rnd);
        source = 'maia';
    } else {
        const rank = (c) => [hiddenOf && hiddenOf(c.move) ? 0 : 1,
                             HZ_ERR_KIND_RANK[(typeOf && typeOf(c.move)) || 'quiet'] ?? 0, c.drop];
        pick = pool.slice().sort((a, b) => {
            const x = rank(a), y = rank(b);
            for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
            return 0;
        })[0];
    }
    return pick ? {...pick, cls: hz_drop_class(pick.drop), source} : null;
}
// ==== END HUMAN ERROR ====

// ==== HUMANIZE THINK ====
// THINK LIKE PEOPLE AT THIS TIME CONTROL: the mean think per move in percent of the estimated game
// length (base + 40 x increment: steady within a time control), by phase and HZ_CLOCK_EDGES bin.
// Stage C, lichess October 2025, non-forced moves; cells under 300 moves take the all-phase value.
// Ultrabullet uses bullet's: chess.com tenths (180 games, 10,589 moves) agree within 10-30% a cell,
// and its 250 ms rail binds anyway.
const HZ_THINK_MEAN = {
    bullet: {o: [0.67, 1.36, 1.95, 4.89, 5.24, 4.54, 2.28, 1.18], m: [1.06, 2.08, 2.77, 3.62, 3.70, 3.40, 2.62, 1.77],
             e: [0.61, 1.16, 1.58, 2.18, 2.42, 2.42, 1.97, 1.97]},
    blitz: {o: [0.52, 0.89, 1.36, 2.10, 4.09, 3.59, 1.71, 0.93], m: [0.86, 1.42, 2.08, 2.91, 3.28, 3.11, 2.39, 1.79],
            e: [0.48, 0.79, 1.14, 1.67, 1.89, 1.87, 1.56, 1.19]},
    rapid: {o: [0.36, 0.71, 1.23, 1.72, 2.01, 3.27, 1.32, 0.75], m: [0.72, 1.23, 1.96, 2.67, 2.94, 2.63, 1.81, 1.15],
            e: [0.32, 0.62, 1.03, 1.35, 1.45, 1.35, 1.04, 0.63]},
    classical: {o: [0.46, 0.86, 1.20, 1.54, 1.75, 3.20, 1.01, 0.58], m: [0.73, 1.42, 1.99, 2.35, 2.63, 2.28, 1.30, 0.79],
                e: [0.42, 0.76, 0.98, 1.21, 1.23, 1.05, 0.69, 0.52]},
};
// Log-sd of the positive spends. Lichess's 1-second clock narrows it; chess.com tenths (October 2026,
// 1,091 players, 1.35M bullet / 2.27M blitz moves) add 0.22 bullet, 0.10 blitz: 0.89 and 1.04.
// Ultrabullet at tenths: 0.59 (15 s games), 0.64 (10 s), nearly half its moves premoves (48%).
const HZ_THINK_SD = {ultrabullet: 0.6, bullet: 0.9, blitz: 1.04, rapid: 1.09, classical: 1.27};
// The kind moves the think inside the spread: 1.8 is how much longer people sat on moves they got
// wrong (blitz median). Kinds come out quick 8.6%, normal 66.3%, long 25.2% (sim, 1500, 3,196 moves),
// a mean factor of 1.163, divided back out.
const HZ_THINK_KIND = {quick: 0.55, normal: 1.0, long: 1.8};
const HZ_THINK_KIND_MEAN = 1.163;
// Cap on one draw, x its own mean. chess.com tenths: past 6x 0.39% of bullet moves, 0.88% blitz;
// this draw 0.38% / 0.69% (uncapped 0.51% / 1.01%).
const HZ_THINK_MAX_K = 6;

// People sit on the moves they get wrong: spend vs the table mean by the move's drop class (blitz:
// good 0.90x, blunder 1.41x). Humanize has picked its move, so the think follows its class.
const HZ_THINK_CLASS = {bullet: [1.00, 1.14, 1.24, 1.30, 1.37], blitz: [0.90, 1.14, 1.28, 1.39, 1.41],
                        rapid: [0.88, 1.14, 1.28, 1.37, 1.33], classical: [0.89, 1.15, 1.26, 1.30, 1.19]};

// RHYTHM: lag-1 correlation of a player's log spend (lichess). chess.com tenths read 0.222 / 0.223
// bullet / blitz; left as is: over a whole game players run 0.23 / 0.25 and this walks at 0.26 / 0.26.
const HZ_THINK_RHO = {bullet: 0.20, blitz: 0.17, rapid: 0.23, classical: 0.33};

// Pure. The next residual z: rho of the previous one plus fresh noise, still standard normal.
function hz_think_z(prev, tc, rnd = Math.random) {
    const u = rnd() || Number.MIN_VALUE, v = rnd();
    const e = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    const rho = prev == null ? 0 : (HZ_THINK_RHO[tc === 'ultrabullet' ? 'bullet' : tc] || 0);
    return rho * prev + Math.sqrt(1 - rho * rho) * e;
}

// Pure. The think in ms, or null for a time control the table lacks. est = base + 40 x increment (s);
// frac = clock left / base; cls = the drop class to play (null: uncoupled); z: null for a fresh draw.
function hz_think_ms(tc, phase, frac, est, kind, rnd = Math.random, cls = null, z = null) {
    const key = tc === 'ultrabullet' ? 'bullet' : tc;
    const t = HZ_THINK_MEAN[key];
    if (!t || !(est > 0)) return null;
    const row = t[phase] || t.m;
    const f = (HZ_THINK_KIND[kind] || 1) / HZ_THINK_KIND_MEAN * (cls == null ? 1 : HZ_THINK_CLASS[key][cls] || 1);
    const mean = est * 1000 * row[hz_clock_bin(Number.isFinite(frac) ? frac : 1)] / 100 * f;
    const lf = Object.values(HZ_THINK_KIND).map(Math.log);
    const mu = lf.reduce((a, v) => a + v, 0) / lf.length;
    const kindVar = lf.reduce((a, v) => a + (v - mu) ** 2, 0) / lf.length;
    const sd = HZ_THINK_SD[tc] || 1;
    const s = Math.sqrt(Math.max(0.04, sd * sd - kindVar));
    if (z == null) z = hz_think_z(null, tc, rnd);
    return Math.min(mean * Math.exp(s * (z - s / 2)), mean * HZ_THINK_MAX_K);
}

// The clock left caps one think: under 5% of the clock a blitz move takes a median 17% of what is
// left, p99 67%; at 5-20% p99 43-50%. A backstop that does not bind: every rail after it in
// humanize_pick cuts harder today; it keeps the think tied to the clock if a rail is loosened.
const HZ_THINK_LEFT_MAX = 0.5;

// Pure. The think in ms, capped by the seconds left on our clock (null left: no cap).
function hz_think_cap(ms, left) {
    return Number.isFinite(left) ? Math.min(ms, Math.max(0, left) * 1000 * HZ_THINK_LEFT_MAX) : ms;
}
// ==== END HUMANIZE THINK ====

self.MephistoParts.humanize = {HZ_WIN_CP, HZ_PUNISH_CP, HZ_LONG_MATE, HZ_LONG_MATE_SKIP,
    HZ_LONG_MATE_KEEP_CP, hz_exposure, hz_hangs, hz_win_floor, hz_punish_keep, hz_mate_in, hz_simplifies,
    hz_simplify_hold, hz_opening_ok, HZ_MAIA_MIN, hz_natural_hang, hz_maia_weighted, hz_tc_class, hz_tc_mult,
    hz_scale_rates, HZ_MATCH_DEFAULT, HZ_MAIA_DEFAULT, HZ_MATCH_LABEL, hz_match_shares, hz_drop_class,
    hz_type_mix, hz_type_classifier, HZ_SHALLOW_DEPTH, hz_hidden_of, hz_type_pick, hz_match_pick,
    hz_match_with_debt, hz_match_settle, HZ_ERR_MARK, HZ_ERR_NAME, hz_seeded, hz_human_error_pick, hz_think_z,
    hz_think_ms, hz_think_cap};
})();
