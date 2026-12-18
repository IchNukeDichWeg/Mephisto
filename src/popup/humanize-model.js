// The Humanize settings as numbers: the move mix, band thresholds and accuracy target a setting asks for
// (read straight from the settings store), the log-normal think-time draw and the situational think
// multipliers. No panel state: the parts that read the game stay in popup.js and call these. Split out of popup.js, which takes these names from
// self.MephistoParts.humanizeModel.
(function () {

const {win_percent, accuracy_from_drop} = self.MephistoParts.chess;

// Best to worst. Each non-top category is a cp band from the previous threshold (top = 0) to its own;
// shared by the roll and the pick so they can't drift.
const HUMANIZE_ORDER = ['top', 'second', 'third', 'fourth', 'inaccuracy', 'mistake', 'blunder'];

function humanize_get(key, dflt) {
    try {
        const v = JSON.parse(MephistoConfig.get(key));
        return (v != null && isFinite(+v)) ? Math.max(0, +v) : dflt;
    } catch (e) { return dflt; }
}

// Read fresh on every pick: the settings page writes the store directly. Unset = the default.
function humanize_flag(key, dflt) {
    try {
        const v = JSON.parse(MephistoConfig.get(key));
        return (typeof v === 'boolean') ? v : dflt;
    } catch (e) { return dflt; }
}

// Humanize move mix in percent, normalized to 100, read fresh on every pick from the options page's store.
function humanize_rates() {
    const defaults = {humanize_top: 50, humanize_second: 40, humanize_third: 4, humanize_fourth: 0,
                      humanize_inaccuracy: 0, humanize_mistake: 5, humanize_blunder: 1};
    const r = Object.fromEntries(Object.entries(defaults)
        .map(([key, d]) => [key.replace('humanize_', ''), humanize_get(key, d)]));
    const sum = HUMANIZE_ORDER.reduce((a, k) => a + r[k], 0);
    if (sum > 0) for (const k in r) r[k] = r[k] * 100 / sum;
    return r;
}

// Each threshold is a band's upper bound. Defaults trace Lichess's WinPercent/Advice: from equal, 110cp
// is a 10% win drop, 230cp 20%, 377cp 30%. Clamped ascending so a hand-edited store can't invert a band.
function humanize_thresholds() {
    const defaults = {humanize_cp_second: 40, humanize_cp_third: 75, humanize_cp_fourth: 110,
                      humanize_cp_inaccuracy: 230, humanize_cp_mistake: 377, humanize_cp_blunder: 600};
    const t = Object.fromEntries(Object.entries(defaults)
        .map(([key, d]) => [key.replace('humanize_cp_', ''), humanize_get(key, d)]));
    let prev = 0;
    for (const k of HUMANIZE_ORDER.slice(1)) {
        t[k] = Math.max(prev + 1, t[k]);
        prev = t[k];
    }
    return t;
}

// (lo, hi] cp band per non-top category, from the ascending thresholds.
function humanize_band_bounds() {
    const t = humanize_thresholds();
    return {
        second: [0, t.second], third: [t.second, t.third], fourth: [t.third, t.fourth],
        inaccuracy: [t.fourth, t.inaccuracy], mistake: [t.inaccuracy, t.mistake],
        blunder: [t.mistake, t.blunder],
    };
}

// Which category a 0-100 roll lands in, given the % shares. Cumulative over HUMANIZE_ORDER.
function category_for_roll(r, rates) {
    let acc = 0;
    for (const cat of HUMANIZE_ORDER) { acc += rates[cat] || 0; if (r < acc) return cat; }
    return 'top';
}

// TARGET ACCURACY (humanize_target_acc, 0 = off): each move is chosen for the accuracy it will itself
// score (win% given away, the Lichess formula Live Stats and Game Review use), the one nearest what
// brings the running mean to the target over HORIZON moves. Re-weighting the band shares instead moved
// nothing in six games vs Lichess level 4 (off 96.5, target 75 -> 93.8).
// FLOOR: a lost game has no win% left to give, so a low target climbed back (target 60 vs SF 1500:
// 11 of 12 lost, 88.6). While alive (best > -600) no move goes below FLOOR_CP; target 75, 12 games
// vs SF 1500 / 2200: -100 -> 80.3, -250 -> 77.7 / 83.3, -400 -> 76.7 / 85.7 (2 lost), none -> 85.9
// (8 lost). -250 is the lowest with no losses.
// MEASURED (sim 24.09.2026, SF19 MultiPV 20 depth 12, 12 games per cell, vs SF 1500 | 2200 (sd)):
//   off 95.0 | 92.8   95 -> 95.4 (0.5) | 95.3 (0.6)   90 -> 90.0 (0.5) | 89.8 (0.4)
//   85 -> 86.3 (1.8) | 86.2 (1.5)   80 -> 83.5 (4.5) | 85.5 (2.7)   75 -> 75.5 (3.2) | 83.7 (4.6)
// Against strong play ~84 is as low as it goes. The band cap (humanize_max_loss) still holds; until
// MIN_MOVES are graded the reading is noise (book moves score 100%).
const HUMANIZE_TARGET_MIN = 50, HUMANIZE_TARGET_MAX = 99;
const HUMANIZE_TARGET_HORIZON = 10;      // close the gap to target over this many of our moves
const HUMANIZE_TARGET_TOL = 3;           // candidates this close (accuracy points) to the need are equals
const HUMANIZE_TARGET_FLOOR_CP = -250;   // never choose a move that leaves us worse than this
const HUMANIZE_TARGET_MIN_MOVES = 4;

function humanize_target() {
    // 0 is Off; any other value is clamped into range.
    const t = humanize_get('humanize_target_acc', 0);
    return (Number.isFinite(t) && t > 0) ? Math.max(HUMANIZE_TARGET_MIN, Math.min(HUMANIZE_TARGET_MAX, t)) : 0;
}

// The accuracy this move needs: after H moves at `a`, (n*acc + H*a) / (n + H) = target.
function humanize_target_need(run, target) {
    return Math.max(0, Math.min(100, target + (target - run.acc) * run.n / HUMANIZE_TARGET_HORIZON));
}

// Pure. cands [{move, cp}] (ours, best included), maxLoss cp -> the candidate whose own accuracy is
// nearest the need (random among near-equals), or null for the best move.
function humanize_target_pick(cands, bestCp, run, target, maxLoss, rnd = Math.random) {
    if (!target || !run || !Number.isFinite(run.acc)) return null;
    const need = humanize_target_need(run, target);
    const wpBest = win_percent(bestCp);
    const floor = bestCp <= -600 ? -Infinity : Math.min(bestCp, HUMANIZE_TARGET_FLOOR_CP);
    const scored = cands.filter(c => Number.isFinite(c.cp) && bestCp - c.cp <= maxLoss && c.cp >= floor)
        .map(c => ({c, gap: Math.abs(accuracy_from_drop(wpBest - win_percent(c.cp)) - need)}));
    if (!scored.length) return null;
    const nearest = Math.min(...scored.map(x => x.gap));
    const pool = scored.filter(x => x.gap <= nearest + HUMANIZE_TARGET_TOL);
    return pool[Math.floor(rnd() * pool.length)].c;
}

// The upper edge of the deepest band with a share; a decided game (|best| >= 600) never takes the
// blunder band, as in the mix.
function humanize_max_loss(rates, decided) {
    const t = humanize_thresholds();
    let max = 0;
    for (const cat of HUMANIZE_ORDER.slice(1)) {
        if (!((rates[cat] || 0) > 0) || (decided && cat === 'blunder')) continue;
        max = Math.max(max, t[cat]);
    }
    return max;
}

// The band a cp loss falls in, for the countdown's label.
function humanize_band_of(loss) {
    if (loss <= 0) return 'top';
    const b = humanize_band_bounds();
    return Object.keys(b).find(k => loss > b[k][0] && loss <= b[k][1]) || 'blunder';
}

// HOW LONG A PERSON TAKES: move times are log-normal, not uniform. Sigma (log space) is MEASURED:
// 1.04 blitz (see HZ_THINK_SD), 1.09 rapid, 1.27 classical; the old 0.5 put the slow tenth at 1.6x
// the average where players put it at 2.4x.
// The setting is the MEAN, not the median: the draw is shifted down by exp(sigma^2/2), so median =
// 0.61 * target. The 6x clamp cuts 4.0% of the mean, which HUMAN_TIME_CLAMPED_MEAN puts back.
// Cursor travel stays uniform: a hand does not move log-normally.
const HUMAN_TIME_SIGMA = 1.04;
const HUMAN_TIME_MAX_K = 6;    // a person's p99 in blitz is ~6x the average
// E[min(x, 6)] for the mean-1 log-normal at sigma 1.04: recompute if either constant changes.
const HUMAN_TIME_CLAMPED_MEAN = 0.960;

function lognormal_ms(mean, sigma = HUMAN_TIME_SIGMA) {
    if (!(mean > 0)) return 0;
    // Box-Muller; Math.random() can return 0 and log(0) is -Infinity.
    const u = Math.random() || Number.MIN_VALUE, v = Math.random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    // exp(sigma*(z - sigma/2)) has mean 1; dividing by the clamped mean keeps it 1 after the clamp.
    const k = sigma === HUMAN_TIME_SIGMA ? HUMAN_TIME_CLAMPED_MEAN : 1;
    return Math.round(Math.min(Math.exp(sigma * (z - sigma / 2)), HUMAN_TIME_MAX_K) * mean / k);
}

// WHAT THE MOVE IS: a human is not evenly slow (instant recapture, slower with the queen or a mate in
// sight, quick near the flag). Multipliers on the visible think; pure, so the tests run them.
const SITUATION = {
    recapture:  0.25,   // taking back on the square they just took on: nobody thinks about this
    forced:     0.30,   // only one legal move: there is nothing to weigh
    mateSeen:   1.35,   // a mate on the board is checked twice before it is played
    queen:      1.25,   // the piece you least want to hang
    rook:       1.10,
    minor:      1.00,
    pawn:       0.90,
    king:       0.80,   // usually forced or obvious
};
// Clock pressure (seconds left -> multiplier).
const CLOCK_STEPS = [
    {under: 10, k: 0.15},
    {under: 30, k: 0.35},
    {under: 60, k: 0.60},
    {under: 120, k: 0.85},
];

// `info` is {fen, uci, mate, legalCount, lastCapture}; anything missing does not apply.
function situational_k(info) {
    if (!info || !info.uci) return 1;
    if (info.lastCapture && info.lastCapture === info.uci.slice(2, 4)) return SITUATION.recapture;
    if (info.legalCount === 1) return SITUATION.forced;
    const pieceK = {q: SITUATION.queen, r: SITUATION.rook, n: SITUATION.minor, b: SITUATION.minor, p: SITUATION.pawn,
                    k: SITUATION.king}[(info.piece || '').toLowerCase()] ?? 1;
    return (info.mate != null && Math.abs(info.mate) > 0 ? SITUATION.mateSeen : 1) * pieceK;
}

function clock_k(secondsLeft) {
    if (secondsLeft == null || !isFinite(secondsLeft)) return 1;
    for (const step of CLOCK_STEPS) if (secondsLeft < step.under) return step.k;
    return 1;
}

(self.MephistoParts ||= {}).humanizeModel = {humanize_flag, humanize_rates, humanize_thresholds,
    humanize_band_bounds, category_for_roll, HUMANIZE_TARGET_MIN_MOVES, humanize_target, humanize_target_pick,
    humanize_max_loss, humanize_band_of, lognormal_ms, situational_k, clock_k};
})();
