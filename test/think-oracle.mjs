// WHAT THE THINK CLOCK ACTUALLY EMITS. "Think Like People at This Time Control" starts from a table
// of MEASURED human move times, but between that table and the click sit a log-normal draw, an AR(1)
// rhythm, a kind and a class multiplier, a cap at half the clock left (a backstop: the rails after it
// always cut harder, so it never binds), a subtracted cursor travel and two hard rails -- so what the
// panel waits is not what the study measured. This draws it and counts.
// The REAL hz_think_ms, hz_think_z, hz_think_cap, hz_clock_rail (with its flag guard, set at fullmove 25;
// test/flag-oracle.mjs measures the guard over whole games), humanize_tc_inputs, clock_budget_ms,
// clock_pace_timing, lognormal_ms and the pacing tail of humanize_pick are lifted out of the panel's files
// (test/think-world.mjs), the way test/cursor-oracle.mjs lifts the real cdpMove. Nothing is reimplemented:
// a rewrite of the think code that kept the old shape is still caught, and a function that is gone throws
// instead of quietly measuring half the pipeline.
//
// The columns, and what a HUMAN does:
//   mean/med  the average and the typical think. A person's mean sits well ABOVE their median,
//             because move times are log-normal: med/mean near 0.6 is that shape, 1.0 is a flat band.
//   p10/p90   p90 about 2.4x the mean is what blitz players do (the study note on HZ_THINK_SD).
//   log_sd    spread in log space over the POSITIVE thinks, which is how the study reports it.
//   lag1      lag-1 autocorrelation of consecutive log thinks. Players: 0.20 bullet, 0.17 blitz,
//             0.23 rapid, 0.33 classical, and HZ_THINK_RHO is set to exactly those, so this column
//             should come back AT rho and not above it.
//   =0        the share landing on EXACTLY 0 ms. No human clock produces a spike on one value; the
//             rails do: under 8 s hz_clock_rail (and its duplicate in the pacing tail) plays nothing.
//   rail      the active rail in ms (under 20 s a quarter second, above that a fifteenth of what is
//   ~rail     left). A think over it no longer lands ON it: hz_rail_cap draws it from the plateau
//             [rail x (1 - HZ_RAIL_JITTER), rail], so an exact-value count cannot see a rail that
//             binds. `~rail` is the share on that plateau (`~250` for the pacing tail's own 250 ms
//             rail in section 3). A plateau share near 1 means the rail decides nearly every think.
//             These columns are the reason this instrument exists.
//   <50       share under 50 ms: a move played with no pause a watcher could see.
//   tbl_mean  the study's own mean for that cell (HZ_THINK_MEAN x the estimated game length) and its
//   tbl_sd    log-sd (HZ_THINK_SD): the numbers the draw is supposed to be reproducing.
//   uncap     the draw's mean BEFORE the clock cap and the rails, so a short mean can be told apart
//             from a table that reads wrong.
//
// Inputs the oracle supplies rather than lifts (see the report at the bottom of this header): the
// game phase, the kind mix, the move class, and the Simulated Move Time slider. Everything that
// turns those into milliseconds is lifted.
//
// Run:    node test/think-oracle.mjs [draws per cell = 20000] [games per class = 200]
//         (single-threaded, a few seconds, no network)
// Reseed: edit SEED below. Two runs at the same seed agree exactly.
//
// THE REPORT: why those four inputs are supplied, and what each is set to. Each comes from the board
// or the engine lines in the panel, and the oracle has neither, so it is held fixed or mixed here.
//   phase   'm', the middlegame row, in sections 1-3 and 5; section 4 walks o/m/e over a game. In the
//           panel hz_phase_of reads it off the move list or the material.
//   kind    drawn per think from KIND_MIX (a measured game mix). In the panel humanize_pick picks
//           it from the engine lines (the gap to the second line, the swing, the opening reel-off).
//           'instant' never reaches the think tables, so it is not in the mix.
//   class   null in sections 1-4, which hz_think_ms reads as a factor of 1, so those sections show the
//           table mean. The panel NEVER passes null: humanize_pick always passes hz_drop_class 0-4,
//           and a good move (class 0, most moves) is 0.90 in blitz, 0.88 rapid, 0.89 classical and
//           1.00 bullet (HZ_THINK_CLASS). So the panel's usual blitz to classical think runs about 10%
//           under sections 1-4. Section 5 prints what each class costs.
//   slider  Simulated Move Time 0 ms, which isolates the think, everywhere but section 2; section 2
//           uses the shipped 400 ms.
import vm from 'node:vm';
import {rngFrom, KIND_MIX, pickKind, thinkWorld} from './think-world.mjs';

const [DRAWS = 20000, GAMES = 200] = process.argv.slice(2).map(Number);
const SEED = 20261128;
const rnd = rngFrom(SEED);

let PHASE = 'm';              // the phase row hz_phase_of would return; an INPUT here, see the report
let TRAVEL_SLIDER = 0;        // Simulated Move Time in ms: 0 isolates the think, 400 is the shipped default
const ctx = thinkWorld({rnd, travel: () => TRAVEL_SLIDER, phase: () => PHASE});
// The flag guard reads the move number off the position: every think here is set at a middlegame move (the
// guard's reserve is the moves still to play from there).
const ORACLE_FULLMOVE = 25;
ctx.fen = `8/8/8/8/8/8/8/8 w - - 0 ${ORACLE_FULLMOVE}`;

// const declarations do not become properties of the vm's global object, so the study's own tables
// have to be read out of its lexical scope. They are what the draw is compared against.
const TBL = vm.runInContext('({mean: HZ_THINK_MEAN, sd: HZ_THINK_SD, rho: HZ_THINK_RHO,'
    + ' kind: HZ_THINK_KIND, kindMean: HZ_THINK_KIND_MEAN, cls: HZ_THINK_CLASS,'
    + ' humanMean: HUMAN_TIME_MEAN, sigma: HUMAN_TIME_SIGMA})', ctx);

// --- what we draw -------------------------------------------------------------------------------
// base seconds + increment as a page reports them. est = base + 40 x increment is the study's own
// yardstick, and hz_tc_class turns it back into the row the tables are keyed by, so these five land
// one per class by construction rather than by assertion.
const TCS = [['ultrabullet', 15, 0], ['bullet', 60, 0], ['blitz', 180, 0],
             ['rapid', 600, 0], ['classical', 1800, 0]];
// Four of the eight clock bins: the scramble, the squeeze, the middle, and a clock nobody has touched.
const FRACS = [0.03, 0.15, 0.45, 1.0];
function setClock(base, inc, frac) {
    ctx.last_clocks = {mine: frac * base, at: ctx.NOW, base, increment: inc, theirs: null};
    return ctx.humanize_tc_inputs('');
}

// One cell: DRAWS consecutive thinks through the whole shipped chain, in humanize_pick's order --
// hz_think_z, hz_think_ms, hz_think_cap, the travel subtraction, then the rails in the pacing tail.
function drawCell(base, inc, frac, cls = null) {
    const x = setClock(base, inc, frac);
    const out = [], raw = [];
    let prev = null;
    for (let i = 0; i < DRAWS; i++) {
        const kind = pickKind(rnd);
        const z = ctx.hz_think_z(prev, x.tc);
        prev = z;                       // the rhythm carries over, as hz_think_rhythm does in the panel
        const r = ctx.hz_think_ms(x.tc, x.phase, x.frac, x.est, kind, ctx.Math.random, cls, z);
        raw.push(r);
        const h = ctx.hz_think_cap(r, x.left);
        out.push(Math.round(ctx.hz_pace_think(ctx.hz_less_travel(h), kind, ctx.fen).think));  // popup.js rounds at the return
    }
    // Feeding the rail an unreachable think reports the rail itself, so the plateau's top comes from
    // hz_clock_rail rather than from a second copy of HZ_CLOCK_SHARE_MAX living here. hz_rail_cap
    // jitters anything over the cap DOWN by up to HZ_RAIL_JITTER, so the call runs with a random of
    // 0 (the top of the plateau): the seeded rnd() would print one arbitrary draw (blitz at 15%: 1760
    // for an 1800 ms rail) and spend a draw of the stream doing it.
    const seeded = ctx.Math.random;
    ctx.Math.random = () => 0;
    try {
        const tm = ctx.fresh_timing();    // the travel humanize_pick subtracts at this clock
        return {x, out, raw, rail: Math.round(ctx.hz_clock_rail(Number.MAX_VALUE, ctx.fen)),
                travel: (Number(tm.move_time) || 0) + (Number(tm.move_variance) || 0) / 2};
    } finally {
        ctx.Math.random = seeded;
    }
}

// --- statistics ---------------------------------------------------------------------------------
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const q = (a, p) => {
    const s = a.slice().sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const logsd = (a) => {
    const l = a.filter(v => v > 0).map(Math.log);
    if (l.length < 2) return NaN;
    const m = mean(l);
    return Math.sqrt(mean(l.map(v => (v - m) ** 2)));
};
// Pearson on consecutive log thinks. A zero has no log, so a pair containing one is skipped, and a
// cell the rails flattened to a single value has no variance and reports nothing rather than 0.
const lag1 = (a) => {
    const xs = [], ys = [];
    for (let i = 1; i < a.length; i++) if (a[i] > 0 && a[i - 1] > 0) { xs.push(Math.log(a[i - 1])); ys.push(Math.log(a[i])); }
    if (xs.length < 2) return NaN;
    const mx = mean(xs), my = mean(ys);
    let c = 0, vx = 0, vy = 0;
    for (let i = 0; i < xs.length; i++) { c += (xs[i] - mx) * (ys[i] - my); vx += (xs[i] - mx) ** 2; vy += (ys[i] - my) ** 2; }
    return (vx > 0 && vy > 0) ? c / Math.sqrt(vx * vy) : NaN;
};
const share = (a, f) => a.filter(f).length / a.length;
// on the rail's jitter plateau: what a binding rail emits now that it no longer emits one value
const RAIL_JITTER = vm.runInContext('HZ_RAIL_JITTER', ctx);
const onRail = (rail) => (v) => rail > 0 && v >= Math.floor(rail * (1 - RAIL_JITTER)) && v <= rail;
const tableMean = (x) => {
    const key = x.tc === 'ultrabullet' ? 'bullet' : x.tc;
    return x.est * 1000 * TBL.mean[key][x.phase][ctx.hz_clock_bin(x.frac)] / 100;
};
const n0 = (v, d = 0, w = 0) => (Number.isFinite(v) ? v.toFixed(d) : '-').padStart(w);
const pct = (v, w = 6) => n0(v, 3, w);
const clk = (f) => `${(f * 100).toFixed(0)}%`.padStart(4);

// --- 1. the emitted think, shipped defaults -----------------------------------------------------
console.log(`seed ${SEED}, ${DRAWS} thinks per cell, phase ${PHASE}, kind mix`
    + ` ${KIND_MIX.map(([k, p]) => `${k} ${(p * 100).toFixed(1)}%`).join('/')}, move class uncoupled,`
    + ' Simulated Move Time 0 ms');
console.log('no pacing mode on (the shipped default), so hz_clock_rail is what bounds the think\n');
const HEAD = '  tc           clk      n    mean    med    p10     p90 log_sd   lag1     =0    <50   rail  ~rail  tbl_mean tbl_sd    uncap';
console.log(HEAD);
const fixedCell = {};
for (const [name, base, inc] of TCS) {
    for (const frac of FRACS) {
        const {x, out, raw, rail} = drawCell(base, inc, frac);
        if (frac === 1.0) fixedCell[name] = {out, raw};
        console.log(`  ${name.padEnd(11)} ${clk(frac)} ${String(out.length).padStart(6)}`
            + ` ${n0(mean(out), 0, 7)} ${n0(q(out, 0.5), 0, 6)} ${n0(q(out, 0.1), 0, 6)} ${n0(q(out, 0.9), 0, 7)}`
            + ` ${n0(logsd(out), 2, 6)} ${n0(lag1(out), 2, 6)}`
            + ` ${pct(share(out, v => v === 0))} ${pct(share(out, v => v < 50))}`
            + ` ${String(rail).padStart(6)} ${pct(share(out, onRail(rail)))}`
            + ` ${n0(tableMean(x), 0, 9)} ${n0(TBL.sd[x.tc], 2, 6)} ${n0(mean(raw), 0, 8)}`);
    }
}
console.log('\n  tc check: ' + TCS.map(([n, b, i]) => `${b}+${i} -> ${ctx.hz_tc_class(b, i)}`).join(', '));

// --- 2. the same cells with the shipped Simulated Move Time -------------------------------------
// The travel subtraction is not a rounding detail: the default slider is 400 ms and the variance was
// folded into it, so humanize_pick takes move_time + move_variance/2 off every think before the rails
// see it -- 600 ms with clock to spare, less where clock_pace_timing shortens the travel (the
// `travel` column). That is a third road to exactly 0, on top of the two rails.
TRAVEL_SLIDER = 400;
console.log(`\nthe same draw with the shipped Simulated Move Time (${TRAVEL_SLIDER} ms slider, up to`
    + ` ${TRAVEL_SLIDER * 1.5} ms taken off each think, paced to the clock)\n`);
console.log('  tc           clk   travel    mean    med     =0  ~rail    <50  tbl_mean');
for (const [name, base, inc] of TCS) {
    for (const frac of FRACS) {
        const {x, out, rail, travel} = drawCell(base, inc, frac);
        console.log(`  ${name.padEnd(11)} ${clk(frac)} ${n0(travel, 1, 8)} ${n0(mean(out), 0, 7)} ${n0(q(out, 0.5), 0, 6)}`
            + ` ${pct(share(out, v => v === 0))} ${pct(share(out, onRail(rail)))} ${pct(share(out, v => v < 50))}`
            + ` ${n0(tableMean(x), 0, 9)}`);
    }
}
TRAVEL_SLIDER = 0;

// --- 3. Clock Mode on: the duplicate rails ------------------------------------------------------
// With a pacing mode on, hz_clock_rail is never reached -- the pacing tail caps the think against the
// T/30 budget and then applies its OWN copy of the two rails. Same plateaus, a different code path, so
// a fix to one of them leaves the other standing.
ctx.config.clock_mode = true;
console.log('\nClock Mode on: the pacing tail\'s duplicate rails instead of hz_clock_rail\n');
console.log('  tc           clk     mean    med     =0   ~250    <50');
for (const [name, base, inc] of TCS.filter(t => t[0] === 'blitz' || t[0] === 'rapid')) {
    for (const frac of FRACS) {
        const {out} = drawCell(base, inc, frac);
        console.log(`  ${name.padEnd(11)} ${clk(frac)} ${n0(mean(out), 0, 7)} ${n0(q(out, 0.5), 0, 6)}`
            + ` ${pct(share(out, v => v === 0))} ${pct(share(out, onRail(250)))} ${pct(share(out, v => v < 50))}`);
    }
}
ctx.config.clock_mode = false;

// --- 4. the rhythm -------------------------------------------------------------------------------
// HZ_THINK_RHO is set to the players' own lag-1 figures, so a fixed cell must come back AT rho: the
// mean is constant there and the only thing moving is the residual. A GAME is not a fixed cell -- the
// clock walks down through the bins and the phase advances, so the mean itself drifts, and a drifting
// mean reads as a correlated draw whether or not the residual is. That is the suspected doubling, so
// both are measured: raw = the draw out of hz_think_ms, emitted = after the cap and the rails.
const MOVES = 60;
function walkGame(base, inc) {
    const raw = [], out = [];
    let prev = null;
    for (let i = 0; i < MOVES; i++) {
        // a clock that empties over the game, and the study's own phase order
        PHASE = i < 10 ? 'o' : i < 40 ? 'm' : 'e';
        const x = setClock(base, inc, Math.max(0.01, 1 - (i / MOVES) * 0.98));
        const kind = pickKind(rnd);
        const z = ctx.hz_think_z(prev, x.tc);
        prev = z;
        const r = ctx.hz_think_ms(x.tc, x.phase, x.frac, x.est, kind, ctx.Math.random, null, z);
        raw.push(r);
        out.push(Math.round(ctx.hz_pace_think(ctx.hz_less_travel(ctx.hz_think_cap(r, x.left)), kind, ctx.fen).think));
    }
    PHASE = 'm';
    return {raw, out};
}
const PLAYER_RHO = {ultrabullet: TBL.rho.bullet, bullet: 0.20, blitz: 0.17, rapid: 0.23, classical: 0.33};
// The same over a whole game with no table normalising, which is what the walking-clock columns are:
// chess.com October 2026 at tenths, premoves out, per-game lag-1 averaged (9,456 bullet and 15,586
// blitz player-games). Not measured for the other classes.
const PLAYER_WALK = {bullet: 0.23, blitz: 0.25};
console.log(`\nthe AR(1) rhythm: lag-1 autocorrelation of one player's consecutive log thinks`);
console.log(`fixed cell = a full clock, ${DRAWS} draws; walking clock = ${GAMES} games of ${MOVES} moves, per-game lag1 averaged\n`);
console.log('  tc          rho set  fixed raw  fixed emitted  walk raw  walk emitted  players  players walk');
for (const [name, base, inc] of TCS) {
    const fixed = fixedCell[name];
    const wr = [], wo = [];
    for (let g = 0; g < GAMES; g++) {
        const {raw, out} = walkGame(base, inc);
        const a = lag1(raw), b = lag1(out);
        if (Number.isFinite(a)) wr.push(a);
        if (Number.isFinite(b)) wo.push(b);
    }
    console.log(`  ${name.padEnd(11)} ${n0(TBL.rho[name === 'ultrabullet' ? 'bullet' : name], 2, 7)}`
        + ` ${n0(lag1(fixed.raw), 2, 10)} ${n0(lag1(fixed.out), 2, 14)}`
        + ` ${n0(wr.length ? mean(wr) : NaN, 2, 9)} ${n0(wo.length ? mean(wo) : NaN, 2, 13)}`
        + ` ${n0(PLAYER_RHO[name], 2, 8)} ${n0(PLAYER_WALK[name] ?? NaN, 2, 13)}`);
}
console.log('  ultrabullet borrows bullet\'s rho; chess.com\'s tenths measure 0.17 at 15 s and 0.21 at 10 s'
    + ' (a 1-second clock cannot read it)');

// --- 5. the move-class multiplier ----------------------------------------------------------------
// HZ_THINK_CLASS is a flat multiplier on the cell mean, so it only leaves the game's average move at
// the table value if the real class mix averages to 1. Blitz starts at 0.90 for a good move, which is
// most moves: this prints what each class actually costs against the table.
// The rail DOES bite here: a full 3+0 clock puts hz_clock_rail at 12 s, and the longer classes reach
// it (a section-5-only run at seed 20261128 read an emitted x tbl of 0.826 for good and 1.200 for
// blunder, against 0.877 and 1.370 on the draw). So the class factor is read off `raw x tbl`, the
// draw out of hz_think_ms before the cap and the rails; that one still carries the HZ_THINK_MAX_K
// draw cap, a few percent under the factor. `x tbl` is what the panel waits, and `~rail` is the
// share the rail's plateau decided.
console.log('\nthe move-class multiplier (blitz, full clock, kind mix; the 12 s clock rail bites the emitted columns)\n');
console.log('  class         factor  raw x tbl     mean    x tbl  ~rail');
{
    const [, base, inc] = TCS.find(t => t[0] === 'blitz');
    const names = ['good', '2-5%', 'inaccuracy', 'mistake', 'blunder'];
    for (let cls = 0; cls < 5; cls++) {
        const {x, out, raw, rail} = drawCell(base, inc, 1.0, cls);
        console.log(`  ${names[cls].padEnd(12)} ${n0(TBL.cls.blitz[cls], 2, 6)} ${n0(mean(raw) / tableMean(x), 3, 10)}`
            + ` ${n0(mean(out), 0, 8)} ${n0(mean(out) / tableMean(x), 3, 8)} ${pct(share(out, onRail(rail)))}`);
    }
}

// --- 6. the other think path: Human Move Times ---------------------------------------------------
// With Think Like People off, humanize's four flat bands are replaced by lognormal_ms at the band's
// own midpoint. Same question asked of it: does the mean come back where it was set, and is the
// median well under it the way a person's is?
console.log('\nHuman Move Times (lognormal_ms, the path when Think Like People is off)\n');
console.log('  kind      target     mean    med    p90  p90/mean  log_sd  tbl_sd');
for (const kind of ['instant', 'quick', 'normal', 'long']) {
    const target = TBL.humanMean[kind];
    const a = [];
    for (let i = 0; i < DRAWS; i++) a.push(ctx.lognormal_ms(target));
    console.log(`  ${kind.padEnd(9)} ${n0(target, 0, 6)} ${n0(mean(a), 0, 8)} ${n0(q(a, 0.5), 0, 6)}`
        + ` ${n0(q(a, 0.9), 0, 6)} ${n0(q(a, 0.9) / mean(a), 2, 9)} ${n0(logsd(a), 2, 7)} ${n0(TBL.sigma, 2, 7)}`);
}
