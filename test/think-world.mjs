// The panel's own think chain, for the two instruments that measure it (think-oracle.mjs, flag-oracle.mjs):
// everything between the measured move-time tables and the wait before a click, cut out of the panel's files by
// name and run in one vm. A renamed or deleted function stops both instead of leaving half the chain out.
import vm from 'node:vm';
import {panelSource, declsOf} from './panel-source.js';

// mulberry32: one add-xorshift-multiply step. Not a cryptographic generator and does not need to be: it gives
// the same draws on every run, so a number that moves means the think code moved.
export function rngFrom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Over a game the kinds come out quick 8.6%, normal 66.3%, long 25.2% (the shipped comment's own
// sim-human.mjs measurement at 1500 over 3,196 moves). Drawing one kind only would measure a corner:
// hz_think_ms divides the kind factor back out by HZ_THINK_KIND_MEAN, so ONLY this mix is supposed to
// come back at the table mean, and a single-kind draw is 14% off it by design.
export const KIND_MIX = [['quick', 0.086], ['normal', 0.663], ['long', 0.252]];
export const pickKind = (rnd) => {
    let u = rnd();
    for (const [k, p] of KIND_MIX) if ((u -= p) <= 0) return k;
    return 'normal';
};

const CHAIN = [
    // the clock-left bins and the lichess Speed classes the think tables are keyed by
    'HZ_CLOCK_EDGES', 'HZ_TC_MULT_MAX', 'hz_tc_class', 'hz_clock_bin',
    // the measured tables, the AR(1) rhythm, the log-normal draw, the clock cap
    'HZ_THINK_MEAN', 'HZ_THINK_SD', 'HZ_THINK_KIND', 'HZ_THINK_KIND_MEAN', 'HZ_THINK_MAX_K', 'HZ_THINK_CLASS', 'HZ_THINK_RHO',
    'std_normal', 'hz_think_z', 'hz_think_ms', 'HZ_THINK_LEFT_MAX', 'hz_think_cap',
    // where the time control, the clock fraction and the estimated game length come from
    'humanize_tc_inputs', 'MOVE_MARGIN',
    // the rails that bound the think with no pacing mode on
    'HZ_CLOCK_SHARE_MAX', 'HZ_RAIL_JITTER', 'hz_rail_cap', 'HZ_MOVES_LEFT_P90', 'HZ_FLOOR_MS', 'HZ_GUARD_SHARE', 'clock_left_s', 'hz_moves_left',
    'hz_flag_guard_ms', 'hz_flag_guard', 'HZ_LOW_CLOCK_SEARCH_MS', 'hz_search_ms', 'HZ_INC_THINK_SHARE', 'hz_inc_think_ms',
    'pace_search_cap_ms', 'hz_clock_rail',
    // the budget a pacing mode caps the think to, plus its gate
    'clock_aware', 'MIRROR_RATIO_DEFAULT', 'clock_budget_ms', 'clock_move_budget_ms', 'mirror_spend_ms', 'time_trouble_at', 'in_time_trouble',
    // the always-on pacing that fresh_timing ends in: it shortens the cursor travel on a short clock
    'CLOCK_PACE_SHARE', 'CLOCK_PACE_FLOOR_MS', 'clock_pace_timing',
    // the other think path: Human Move Times, which replaces humanize's flat bands with one log-normal
    'HUMAN_TIME_SIGMA', 'HUMAN_TIME_MAX_K', 'HUMAN_TIME_CLAMPED_MEAN', 'HUMAN_TIME_MEAN', 'lognormal_ms',
    // humanize_pick's travel subtraction ("a person's clock time includes moving the piece"), a second road to
    // exactly 0 ms, and its pacing tail: the Clock Mode budget cap, the DUPLICATE rails and the time-trouble zero
    'cursor_travel_ms', 'hz_less_travel', 'hz_pace_think',
];

// `rnd`: the world's Math.random. `travel`: Simulated Move Time in ms, `phase`: the phase row, both read at every
// think. `override`: rewrites the source first (a constant to try). The state a caller sets on the result:
// last_clocks (with `at` = its NOW), fen, config.
export function thinkWorld({rnd, travel, phase = () => 'm', override = (src) => src}) {
    // The scrape is "a moment old" everywhere in the panel (mine - (now - at)/1000). A clock frozen at
    // last_clocks.at makes that age exactly zero, so the clock left is the number the caller set.
    const NOW = 1700000000000;
    // Math's methods are non-enumerable own properties, so inherit them all and shadow the one that has to repeat
    const math = Object.create(Math);
    math.random = () => rnd();
    const ctx = vm.createContext({
        Math: math, console, Date: {now: () => NOW}, NOW,
        // Shipped defaults, with every pacing toggle off: that is the configuration the think tables were
        // added for, and the one where hz_clock_rail rather than the pacing tail bounds the think.
        config: {time_trouble: false, time_trouble_at: 30, clock_mode: false, mirror_mode: false,
                 complexity_clock: false, humanize: true, human_times: false},
        last_clocks: null, fen: '',
        game_max_clock_s: 0,
        game_fullmove: () => 0,          // no board and no move list: the position's own number counts
        opp_spend: null,                 // no measured opponent spend, so Mirror Time's branch is dead
        mirror_ratio: () => 0.9,         // unreachable while mirror_mode is off; present so the chain links
        hz_phase_of: () => phase(),
        // The real one reads the sliders through MephistoConfig and ends in clock_pace_timing, which is
        // ungated: on any clock under about 51 s it scales the cursor travel down (400 ms slider: 600 ms
        // at a full minute, 315 at 27 s, 200 at 9 s). The sliders come in as set (Think Time 0, so
        // situational_timing, which only scales the think, has nothing to do) and the pacing is the
        // real one. Taking the raw slider instead would subtract 600 ms everywhere and drive 91.5% of
        // ultrabullet thinks to 0 where the panel drives about 57%.
        fresh_timing: () => ctx.clock_pace_timing({think_time: 0, think_variance: 0, move_time: travel(), move_variance: travel()}),
    });
    ctx.popup = ctx;   // a panel part reads popup.js's state as popup.NAME
    vm.runInContext(override(declsOf(panelSource(), CHAIN)), ctx);
    return ctx;
}
