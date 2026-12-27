// How a move is played like a person: which move Humanize plays instead of the engine's, how long it thinks, and
// what the clock allows (Clock Mode, Mirror Time, Time Trouble, the flag guard). The measured tables and the pure
// picks are in humanize-core.js and humanize-model.js. popup.js calls this factory with its `popup` object (the
// panel state it reads, live) and takes the exports.
self.MephistoParts.humanPlay = function (popup) {

const {live_stats, graded_game, our_side, lines_share_one_eval, line_cp_ours, game_fullmove, game_phases,
    phase_metrics, PHASE_ENDGAME_PIECES, PHASE_MIDGAME_PIECES, PHASE_MIXEDNESS_THRESHOLD,
    premove_reply_playable, hz_maia_probs, ONE_PASS_ENGINES, is_one_pass, fresh_timing} = popup;
const {HUMANIZE_TARGET_MIN_MOVES, humanize_target, humanize_flag, category_for_roll, humanize_rates,
    humanize_max_loss, humanize_thresholds, humanize_target_pick, humanize_band_of, humanize_band_bounds,
    lognormal_ms} = self.MephistoParts.humanizeModel;
const {HZ_MATCH_DEFAULT, hz_tc_class, hz_tc_mult, hz_scale_rates, hz_opening_ok, HZ_MAIA_DEFAULT, hz_exposure,
    hz_natural_hang, hz_hangs, HZ_WIN_CP, hz_win_floor, HZ_PUNISH_CP, hz_punish_keep, hz_mate_in,
    hz_simplify_hold, hz_simplifies, HZ_LONG_MATE, HZ_LONG_MATE_SKIP, HZ_LONG_MATE_KEEP_CP, HZ_MAIA_MIN,
    hz_match_shares, hz_match_with_debt, hz_drop_class, hz_type_classifier, hz_match_pick, hz_type_mix,
    hz_hidden_of, hz_match_settle, HZ_MATCH_LABEL, hz_maia_weighted, hz_type_pick, hz_think_z, hz_think_cap,
    hz_think_ms} = self.MephistoParts.humanize;
const {INITIAL_PLACEMENT, win_percent} = self.MephistoParts.chess;

// The names of HUMANIZE_ORDER's categories (humanize-model.js), best to worst.
const HUMANIZE_LABEL = {
    top: 'top engine', second: 'second line', third: 'third line', fourth: 'fourth line',
    inaccuracy: 'inaccuracy', mistake: 'mistake', blunder: 'blunder',
};

// Our side's running accuracy {acc, n} in the game on the board, or null while too few moves are
// graded (book moves score 100%, so the first few say nothing).
function humanize_game_run() {
    try {
        const s = live_stats(graded_game().evals)[our_side()];
        return (s && s.moves >= HUMANIZE_TARGET_MIN_MOVES && Number.isFinite(s.accuracy))
            ? {acc: s.accuracy, n: s.moves} : null;
    } catch (e) { return null; }
}

function roll_humanize_category(fen) {
    try {
        if (new Chess(popup.config.variant, fen).moves().length === 1) return {r: 0, category: 'instant response'};
    } catch (e) { /* variant fen chess.js can't parse -- fall through to the mix roll */ }
    const r = Math.random() * 100;
    // a steering target chooses the move from the search's lines, so there is no slice to show yet
    if (humanize_target() && humanize_game_run()) return {r, category: null};
    if (humanize_flag('humanize_match', HZ_MATCH_DEFAULT)) return {r, category: null};   // drawn at pick time
    return {r, category: HUMANIZE_LABEL[category_for_roll(r, humanize_rates_now(fen))]};
}

// Clock Mode budgets from our clock (T/30 + 0.6*increment); Mirror Time paces to the opponent's spend,
// falling back to the budget until it is measured. Both share the low-time rails.
function clock_aware() {
    return popup.config.clock_mode || popup.config.mirror_mode;
}

// Below 100 pulls ahead on the clock every move; above 100 spends more than the opponent. The 30%
// catch-up cut when behind applies at every ratio, so over 100 can never dig the hole deeper.
const MIRROR_RATIO_DEFAULT = 90;
function mirror_ratio() {
    const n = parseInt(popup.config.mirror_ratio);
    return Number.isFinite(n) ? Math.max(50, Math.min(150, n)) / 100 : MIRROR_RATIO_DEFAULT / 100;
}

// Mirror Time's move, in ms with T seconds left: their last spend x the ratio, 30% less when behind on the clock,
// and never an eighth of what is left.
function mirror_spend_ms(T) {
    const behind = popup.last_clocks.theirs != null && T < popup.last_clocks.theirs;
    return Math.min(popup.opp_spend * 1000 * mirror_ratio() * (behind ? 0.7 : 1), T * 1000 / 8);
}

// TIME TROUBLE caps the search and drops the delay to its floor: in a scramble cursor travel loses
// games, not depth. Independent of Clock Mode and Mirror Time on purpose.
const TIME_TROUBLE_SEARCH_MS = 250;   // a depth-8-ish move on any machine
const TIME_TROUBLE_MOVE_MS = 200;     // a click's floor to look hand-made; a lower move time is kept
function time_trouble_at() {
    const n = parseInt(popup.config.time_trouble_at);
    return Number.isFinite(n) ? Math.max(5, Math.min(120, n)) : 30;
}
// Our clock now, in seconds: the scrape is a moment old, and running. null when no clock reads.
function clock_left_s() {
    return popup.last_clocks?.mine == null ? null : popup.last_clocks.mine - (Date.now() - popup.last_clocks.at) / 1000;
}
function in_time_trouble() {
    const T = popup.config.time_trouble ? clock_left_s() : null;
    return T != null && T <= time_trouble_at();
}

// Midpoints of humanize's uniform bands, so this changes the shape of its think times, not the average.
const HUMAN_TIME_MEAN = {instant: 75, quick: 500, normal: 1300, long: 4250};

// THE COMPLEXITY CLOCK: a person bangs out the obvious move and sits on the hard one. The gap between
// the engine's top two lines (free, the search made it) scales the think. Multiplicative and opt-in;
// the clock caps sit above it, and it never stretches a reflex like a recapture. A policy net's lines
// share one eval, so there is no gap to read: it stands down (1) there.
const COMPLEXITY_STEPS = [    // gap between the best two lines (cp) -> multiplier on the think
    {under: 15, k: 1.6},      // a real choice: two moves the engine itself cannot separate
    {under: 40, k: 1.3},
    {under: 100, k: 1.0},     // ordinary: the settings as configured
    {under: 250, k: 0.8},
];
const COMPLEXITY_OBVIOUS_K = 0.6;   // one move ahead by more than two and a half pawns: just play it

function complexity_k() {
    if (!popup.config.complexity_clock) return 1;
    if (lines_share_one_eval(popup.last_eval.lines)) return 1;   // a 0 gap there read every move as a hard one (1.6x)
    const cps = (popup.last_eval.lines || []).filter(l => l && l.move)
        .map(l => line_cp_ours(l)).filter(cp => Number.isFinite(cp))
        .sort((a, b) => b - a);
    if (cps.length < 2) return 1;                  // one line is no measure of anything
    if (Math.abs(cps[0]) >= 90000) return 1;       // a mate is not a hard position, it is a found one
    const gap = cps[0] - cps[1];
    for (const step of COMPLEXITY_STEPS) if (gap < step.under) return step.k;
    return COMPLEXITY_OBVIOUS_K;
}

// Per-move budget (ms) from the scraped clock, or null when no clock-aware mode is on or no clock reads.
function clock_budget_ms() {
    return clock_aware() ? clock_move_budget_ms() : null;
}

// The same without the Clock Mode gate, for features that read the clock without changing what Clock
// Mode means. ~T/30 + 60% of the increment, never more than T/8.
function clock_move_budget_ms() {
    const left = clock_left_s();
    if (left == null) return null;
    const T = Math.max(1, left);
    const I = popup.last_clocks.increment || 0;
    return Math.max(120, Math.min((T / 30 + 0.6 * I) * 1000, T * 1000 / 8));
}

// Clock pacing of the simulated human delay (think pause + cursor travel), always on: Clock Mode paces
// only the search, so a 10 s scramble still spent 400ms moving the mouse. With clock to spare (or no
// clock) the settings are used exactly; it only ever shortens, down to a floor.
const CLOCK_PACE_SHARE = 0.35;    // of the per-move budget, spent on looking human
const CLOCK_PACE_FLOOR_MS = 150;  // a move still has to travel and land

function clock_pace_timing(t) {
    if (in_time_trouble()) {
        // The floor caps, never raises: a Move Time already inside it is kept as set.
        const mt = Number(t.move_time) || 0, mv = Number(t.move_variance) || 0;
        return mt + mv <= TIME_TROUBLE_MOVE_MS
            ? {think_time: 0, think_variance: 0, move_time: mt, move_variance: mv}
            : {think_time: 0, think_variance: 0, move_time: TIME_TROUBLE_MOVE_MS, move_variance: 0};
    }
    const budget = clock_move_budget_ms();
    if (budget == null) return t;                  // no readable clock -> your settings, untouched
    // Mean rather than max: variance is symmetric, so the average move costs half of it.
    const want = t.think_time + t.think_variance / 2 + t.move_time + t.move_variance / 2;
    const cap = Math.max(CLOCK_PACE_FLOOR_MS, budget * CLOCK_PACE_SHARE);
    if (!(want > cap)) return t;                   // enough clock: leave everything alone
    const k = cap / want;
    return {
        think_time: Math.round(t.think_time * k),
        think_variance: Math.round(t.think_variance * k),
        // the pause gives way first; the move keeps the floor, which caps and never raises
        move_time: Math.min(t.move_time, Math.max(CLOCK_PACE_FLOOR_MS, Math.round(t.move_time * k))),
        move_variance: Math.round(t.move_variance * k),
    };
}

// ms reserved to click the move + engine stop/flush, so the search never eats the whole budget
const MOVE_MARGIN = 150;

// The opening is reeled off: T/30 said 2 s in 1+0 on a move everybody knows, and Humanize added a
// 'long' think (over 5 s on move 1 of a bullet game). A scrape with no move list always says "move 1",
// so this only counts for a game known to start from the start array.
const OPENING_MOVES = 8;       // fullmoves; the reel-off Humanize already used for its 'quick' kind
const OPENING_PACE_MS = 750;   // top of the 'quick' band (250-750 ms)
function in_opening(fen) {
    if ((parseInt(String(fen).split(' ')[5]) || 999) >= OPENING_MOVES) return false;
    const start = popup.premove_tracker.moves ? (popup.premove_tracker.startFen || '') : fen;
    return String(start).split(' ')[0] === INITIAL_PLACEMENT;
}

// Move 1 is played, not thought about: it averaged 1.16 s as Black in 1+0 (4 live games). With
// Humanize or a clock mode on it searches FIRST_MOVE_SEARCH_MS with the reflex think and no deviation;
// the cursor travel stays as set.
const FIRST_MOVE_SEARCH_MS = 100;
const FIRST_MOVE_PACE_MS = FIRST_MOVE_SEARCH_MS + MOVE_MARGIN;
function first_move(fen) {
    return parseInt(String(fen).split(' ')[5]) === 1 && in_opening(fen);
}

// The intended total ms for this move from the clock-aware modes, before the search (Mirror = their
// spend x the ratio, Clock = T/30), to size the search so the engine thinks the whole time. null when
// no such mode is on or no clock reads; humanize_pick stays the authoritative think.
function paced_move_target_ms(fen = popup.last_eval.fen) {
    const T = clock_aware() ? clock_left_s() : null;
    if (T == null) return null;
    if (first_move(fen)) return {ms: FIRST_MOVE_PACE_MS, lowClock: false};
    let ms;
    if (popup.config.mirror_mode && popup.opp_spend != null) {
        ms = mirror_spend_ms(T);
    } else {
        ms = clock_budget_ms();
        if (in_opening(fen)) ms = Math.min(ms, OPENING_PACE_MS);
    }
    if (T < 20) ms = Math.min(ms, 250);
    if (T < 8) ms = 0;
    return {ms, lowClock: T < 20};
}

// Search size (ms) for Humanize without a clock-aware mode. Its real long think needs the search, so
// estimate from phase and |last eval|; humanize_pick decides the think, any shortfall is waited out.
function humanize_presearch_ms(fen) {
    if (!popup.config.humanize || clock_aware() || !popup.config.autoplay
        || popup.config.help_mode || popup.config.puzzle_mode || in_time_trouble()) return null;
    if (first_move(fen)) return FIRST_MOVE_PACE_MS;                 // move 1: played, not thought about
    if (in_opening(fen)) return hz_clock_rail(500, fen);              // opening: reel it off
    const evalCp = (popup.last_our_eval != null) ? Math.abs(popup.last_our_eval) : 0;
    if (evalCp > 600) return hz_clock_rail(500, fen);                 // game decided: moves matter less
    if (evalCp < 150) return hz_clock_rail(2500, fen);                // balanced & tense: think
    return hz_clock_rail(1200, fen);                                  // ordinary middlegame
}

// The clock bounds Humanize with no pacing mode on: a 'long' think ran 2-6.5 s whatever was left and
// lost bullet games on time. Clock Mode's rails (under 20 s a quarter second, under 8 s nothing), then
// at most a share of what is left, then the flag guard below.
const HZ_CLOCK_SHARE_MAX = 1 / 15;   // chosen, not measured: 4 s of a minute, 1.3 s of 20 s
// A binding Math.min is a spike: at 15% of the clock 66.0% of blitz thinks landed on exactly 1800 ms
// (bullet 97.2%, 20,000 draws, test/think-oracle.mjs). The jitter only takes time off the cap.
const HZ_RAIL_JITTER = 0.25;
// exact: the cap itself, no jitter (hz_search_ms sizes the search, which must not draw its own)
function hz_rail_cap(ms, cap, exact) {
    if (ms <= cap) return ms;
    if (exact) return cap;
    return Math.round(cap * (1 - HZ_RAIL_JITTER * Math.random()));
}
// FLAG GUARD: keep enough clock for the rest of the game. Players lose on time a lot (chess.com
// October 2026, 51,949 games: 44.7% of 1+0, 22.3% of 3+0, 16.6% of 5+0 end on time) because they
// spend about T / (moves left) and keep no reserve. Stockfish's answer is a fixed overhead per move
// times the moves to go (timeman.cpp: moveOverhead x (2 + mtg)); this is the same with the moves to go
// MEASURED: own moves still to play, 90th percentile, by own moves made (0, 10, .. 80), over the
// 14,999 3+0 games that did not end on time (1+0 reads 2-7 lower: this is the safer row).
const HZ_MOVES_LEFT_P90 = [58, 49, 41, 36, 31, 27, 23, 22, 21];
// What one move costs at the floor (no think), MEASURED: live 30+0 vs the lichess AI, 08.12.2026, the
// page's WebSocket and panel timestamps, 73 moves under 20 s with no think: the 100 ms clock-capped
// search, ~175 ms of cursor travel (the paced 150 ms floor plus its variance) and 111 ms mean page and
// engine lag. At 300 the reserve was short by a fifth: test/flag-oracle.mjs, guard on, 30+0 flagged
// 4.7% of people-length games and 10.2% of 60-move ones; at 380, 3.3% and 0.1%.
const HZ_FLOOR_MS = 380;
// Of what is left over the reserve, the share one think may take, as a multiple of 1 / (moves left).
// Chosen on test/flag-oracle.mjs, which plays whole games against an instant opponent.
const HZ_GUARD_SHARE = 2;
function hz_moves_left(fullmove) {
    const i = Number.isFinite(fullmove) && fullmove > 0 ? Math.floor((fullmove - 1) / 10) : 0;
    return HZ_MOVES_LEFT_P90[Math.min(HZ_MOVES_LEFT_P90.length - 1, i)];
}
// Pure. The most one think may take (ms) with T seconds left, inc seconds back per move, at this
// fullmove: 0 once the clock is down to the reserve.
function hz_flag_guard_ms(T, inc, fullmove) {
    const m = hz_moves_left(fullmove);
    const spare = T * 1000 - m * Math.max(0, HZ_FLOOR_MS - (inc || 0) * 1000);
    return spare > 0 ? spare * HZ_GUARD_SHARE / m : 0;
}
function hz_flag_guard(ms, fen, exact) {
    const T = clock_left_s();
    if (T == null) return ms;
    // a live scrape's FEN says move 1; game_fullmove also counts the replayed board and the move list.
    // All of them under-count a game joined late, which only makes the reserve bigger.
    let fullmove = parseInt(String(fen || '').split(' ')[5]) || 0;
    try { fullmove = Math.max(fullmove, game_fullmove()); } catch (e) { /* no game record: the position's own number */ }
    return hz_rail_cap(ms, hz_flag_guard_ms(T, popup.last_clocks.increment || 0, fullmove), exact);
}
// THE CLOCK CAPS THE SEARCH TOO. Humanize searched at least Search Time (300 ms) whatever was left, so
// with the think already at 0 a move still cost ~480 ms (live 30+0 vs the lichess AI, WebSocket
// timestamps, 08.12.2026: 57 own moves, client and server time agreed to 5 ms) and long games flagged.
// When the clock allows a think shorter than the search, the search shrinks to it, down to a floor.
// 50 ms, the floor Clock Mode's low-clock pace and Search Time already use. test/flag-oracle.mjs, guard
// on, 30+0 at people's game lengths: 100 ms flagged 3.3%, 50 ms 0.6% (15+0: 33.4% -> 24.6%). The
// strength lost in a scramble is not measured.
const HZ_LOW_CLOCK_SEARCH_MS = 50;
// Only ever shortens: a movetime under the floor stays as it is. cap: the exact think cap (Humanize's rails
// by default; Clock Mode and Mirror Time pass pace_search_cap_ms).
function hz_search_ms(movetime, fen, cap = hz_clock_rail(Number.MAX_VALUE, fen, true)) {
    if (cap >= movetime + MOVE_MARGIN) return movetime;
    return Math.max(Math.min(HZ_LOW_CLOCK_SEARCH_MS, movetime), Math.min(movetime, Math.round(cap - MOVE_MARGIN)));
}
// THE INCREMENT PAYS FOR A THINK. The rails above count only the clock, so in 60+1 Humanize moved in
// 250 ms under 20 s and with no think under 8 s, while every move gave a second back: instant moves a
// player with increment does not make. The rails and the guard never go below this share of
// (increment - HZ_FLOOR_MS); 0 turns it off, and a game with no increment is unchanged. Chosen on
// test/flag-oracle.mjs with 1+1-style rows added (15+1, 30+1, 60+1; 4,000 games each, people's lengths
// and 60-move games): under 20 s a move spent 0.75 s at 0, 0.84 at 0.5, 0.90 at 0.6, 0.96 at 0.7 and
// 1.01 at 0.8 of a 1 s increment, the think 195 -> 325 ms at 0.6. 0.6 keeps the clock rising ~0.1 s a
// move. With the clock bound below, no row flagged, also games STARTING at 3 s + 2 and 5 s + 5 (spend
// under 20 s 1.30 and 0.99 s a move). Clock Mode's own path is not in the oracle; live increment games
// are not measured.
const HZ_INC_THINK_SHARE = 0.6;
// T (s left) bounds it too: the increment is credited only AFTER the move, so 5+5 at 3 s left must not
// think 2.8 s. At most half of what the clock holds above two move floors (0 under 0.76 s, the old rail).
function hz_inc_think_ms(inc, T) {
    const paid = Math.max(0, (inc || 0) * 1000 - HZ_FLOOR_MS) * HZ_INC_THINK_SHARE;
    return Math.min(paid, Math.max(0, (T * 1000 - 2 * HZ_FLOOR_MS) / 2));
}
// Clock Mode and Mirror Time: the most humanize_pick lets their think take, exact (no jitter). Their search was
// sized from the pace alone (review 09.12.2026: 20.5 s at move 20 searched 533 ms against a 77 ms guard; a Mirror
// spend of 3 s searched 1740 ms), and a move costs at least its search.
function pace_search_cap_ms(fen) {
    return hz_clock_rail(Number.MAX_VALUE, fen, true, Infinity);
}
// share: of the clock, the most one think may take; Infinity where a pacing mode has set the length already
function hz_clock_rail(ms, fen, exact, share = HZ_CLOCK_SHARE_MAX) {
    const T = clock_left_s();
    if (T == null) return ms;
    // a floor under the rails AND the flag guard: the guard spreads the clock over the moves left and
    // credits no increment beyond the per-move floor
    const paid = Math.min(ms, hz_inc_think_ms(popup.last_clocks.increment, T));
    if (T < 8) return paid;
    const cap = T < 20 ? 250 : T * 1000 * share;
    return Math.max(paid, hz_flag_guard(hz_rail_cap(ms, cap, exact), fen, exact));
}

// The class (from the page's time control, else the longest clock seen), the share left and the phase;
// null without a readable clock.
function humanize_tc_inputs(fen) {
    const mine = clock_left_s();
    if (mine == null) return null;
    const base = popup.last_clocks.base > 0 ? popup.last_clocks.base : popup.game_max_clock_s;
    if (!(base > 0)) return null;
    // the top bin is an untouched clock; a reading a breath under the base still is
    let frac = Math.max(0, mine) / base;
    if (frac > 0.985) frac = Math.max(frac, 1);
    const inc = popup.last_clocks.increment || 0;
    return {tc: hz_tc_class(base, inc), frac, phase: hz_phase_of(fen), est: base + 40 * inc, left: Math.max(0, mine)};
}

// The phase of the position the move is played from, as the study keyed it: the Divider markers
// over the game's own move list, or this position alone when there is no list.
function hz_phase_of(fen) {
    try {
        const moves = String(popup.last_pos.moves || '').trim();
        if (moves) {
            const {mid, end} = game_phases(popup.last_pos.startFen, moves);
            const ply = moves.split(/\s+/).length;
            return (end !== null && ply >= end) ? 'e' : (mid !== null && ply >= mid) ? 'm' : 'o';
        }
        const m = phase_metrics(new Chess(popup.config.variant, fen));
        if (m.majorsMinors <= PHASE_ENDGAME_PIECES) return 'e';
        return (m.majorsMinors <= PHASE_MIDGAME_PIECES || m.backrankSparse
                || m.mixedness > PHASE_MIXEDNESS_THRESHOLD) ? 'm' : 'o';
    } catch (e) { return null; }
}

// The mix for this move, with Scale Errors to the Clock: scaled by the Play-like rating's row.
function humanize_rates_now(fen, log = false) {
    const rates = humanize_rates();
    if (!humanize_flag('humanize_tc_scale', false)) return rates;
    const x = humanize_tc_inputs(fen);
    if (!x) return rates;
    const mult = Object.fromEntries(['inaccuracy', 'mistake', 'blunder']
        .map(cls => [cls, hz_tc_mult(cls, x.tc, x.frac, x.phase, popup.config.maia3_elo)]));
    if (log) console.log(`Humanize clock scale: ${x.tc}, ${Math.round(x.frac * 100)}% clock, phase ${x.phase}:`
        + ` inaccuracy x${mult.inaccuracy.toFixed(2)}, mistake x${mult.mistake.toFixed(2)}, blunder x${mult.blunder.toFixed(2)}`);
    return hz_scale_rates(rates, mult);
}

// One turn advances Humanize once: a turn can be searched several times (resume, re-analysis,
// revive), which measured the punish swing against itself and settled the debt twice. A repeat pick
// starts from the state the first found; the turn is position + ply count.
let hz_turn = null;   // {key, before}: the turn humanize_pick last ran for and the state it found
function hz_turn_begin() {
    const key = `${popup.last_eval.fen}|${String(popup.last_pos.moves || '').trim().split(/\s+/).filter(Boolean).length}`;
    if (hz_turn?.key === key) ({last_our_eval: popup.last_our_eval, hz_match_state, hz_think_rhythm} = hz_turn.before);
    else hz_turn = {key, before: {last_our_eval: popup.last_our_eval, hz_match_state, hz_think_rhythm}};
}

// The punish swing is measured from the move we played, not the best line, or after our own mistake
// a hung knight read under the guard. A move outside the lines keeps the best's.
function hz_note_played(move) {
    const l = (popup.last_eval.lines || []).find(x => x && x.move === move && x.pv);
    if (l) popup.last_our_eval = line_cp_ours(l);
}

// The reflexes: the only legal move, or taking back where the opponent just took. The move list says whether they
// did: read off the counters, a quiet Crazyhouse drop looked like a capture and its reply was played at once.
function hz_reflex(fen, best) {
    let forced = false;
    try { forced = new Chess(popup.config.variant, fen).moves().length === 1; } catch (e) { /* variant fen chess.js can't parse */ }
    return {forced, recapture: !!popup.last_capture_square && best.slice(2, 4) === popup.last_capture_square};
}

// The pickers of humanize_deviation. Each returns {cand, category}: cand is null when the engine's move stays,
// with 'guard held' when only a guard kept it. The first argument is this turn, as humanize_deviation built it.
const HZ_KEPT = {cand: null, category: 'top engine'};
const HZ_HELD = {cand: null, category: 'guard held'};

// Our own mate: a long one is sometimes traded for a line that still wins clearly (owner's call), only when the
// roll would have left the engine's move anyway.
function pick_long_mate({fen, r, alts, guards, hangs}, mate) {
    if (!guards || mate < HZ_LONG_MATE || category_for_roll(r, humanize_rates_now(fen, true)) === 'top'
        || Math.random() >= HZ_LONG_MATE_SKIP) return HZ_KEPT;
    const pool = alts.filter(l => line_cp_ours(l) >= HZ_LONG_MATE_KEEP_CP && !hangs(l));
    const cand = pool[Math.floor(Math.random() * pool.length)];
    return cand ? {cand, category: 'still winning'} : HZ_KEPT;
}

// TARGET ACCURACY (the roll is not used). The guards win over the target (owner's call): a target that throws a won
// game is the unnatural pattern the issue reports.
function pick_target({best, bestLine, bestCp, fen, alts, probs, maiaWhich, guards, winning, safe}, run) {
    const decided = Math.abs(bestCp) >= 600, most = humanize_max_loss(humanize_rates_now(fen, true), decided);
    const maxLoss = winning ? Math.min(most, humanize_thresholds().inaccuracy) : most;
    const all = [bestLine, ...alts].map(l => ({move: l.move, cp: line_cp_ours(l), line: l}));
    const human = (c) => !maiaWhich || (probs.get(c.move) || 0) >= HZ_MAIA_MIN;   // B1
    const pick = humanize_target_pick(all.filter(c => c.line === bestLine || (safe(c.line) && human(c))),
                                      bestCp, run, humanize_target(), maxLoss);
    if (pick && pick.move !== best) return {cand: pick, category: HUMANIZE_LABEL[humanize_band_of(bestCp - pick.cp)]};
    // would the target have played something the guards took away?
    const free = guards ? humanize_target_pick(all, bestCp, run, humanize_target(), most) : null;
    return free && free.move !== best && !safe(free.line) ? HZ_HELD : HZ_KEPT;
}

// ERR LIKE YOUR RATING: quality drawn from the Play-like rating's spread (scaled to the clock when read); the
// guards still decide, nothing past the blunder threshold.
function pick_match({best, bestLine, bestCp, fen, r, alts, loss, probs, maiaWhich, guards, winning, safe, takes, punishKeep, simplifyHold, overridden}) {
    if (is_one_pass() && !maiaWhich) {
        // A policy net with no Maia probabilities has nothing to draw from: every line is drop 0,
        // so the pick would be uniform. Its own move is the humanized one.
        console.log(`Humanize match: ${popup.config.engine} has no move probabilities here, played ${best}`);
        return HZ_KEPT;
    }
    const elo = popup.config.maia3_elo;
    const x = humanize_tc_inputs(fen);
    const m = (cls) => (x ? hz_tc_mult(cls, x.tc, x.frac, x.phase, elo) : 1);
    const base = hz_match_shares(elo, {inaccuracy: m('inaccuracy'), mistake: m('mistake'), blunder: m('blunder')});
    const mark = hz_game_mark(fen);
    if (!hz_same_game(hz_match_state, mark, false)) hz_match_state = {debt: null, ...mark};   // a new game
    const shares = hz_match_with_debt(base, hz_match_state.debt);
    const keep = punishKeep();
    const wpBest = win_percent(bestCp);
    const dropOf = (l) => Math.max(0, wpBest - win_percent(line_cp_ours(l)));   // win% given up
    const cap = humanize_thresholds().blunder;
    // while winning no mistake or blunder: the 60% floor alone let an 11% win drop through
    const tooBig = (l) => winning && hz_drop_class(dropOf(l)) >= 3;
    const allowed = alts.filter(l => loss(l) <= cap && safe(l) && !tooBig(l) && (keep === 1 || takes(l)));
    const cands = [bestLine, ...allowed].map(l => ({move: l.move, drop: dropOf(l), line: l}));
    const typeOf = hz_type_classifier(Chess, popup.config.variant, fen);
    const shallow = popup.last_eval.shallow;
    const res = (!simplifyHold && Math.random() < keep) ? hz_match_pick(cands, shares, r / 100, Math.random, maiaWhich ? probs : null,
                                                       typeOf, hz_type_mix(elo), (u) => hz_hidden_of(shallow, u))
                                       : {cand: null, rolled: 0, played: 0};
    // a book or tablebase move is played: the rolled error stays owed
    if (overridden) { res.cand = null; res.played = 0; }
    hz_match_state = {debt: hz_match_settle(hz_match_state.debt, base, res.played), ...mark};
    const cand = res.cand && res.cand.move !== best ? res.cand : null;
    console.log(`Humanize match ${elo}: rolled ${HZ_MATCH_LABEL[res.rolled]} (${(shares[res.rolled] * 100).toFixed(1)}%), `
        + (overridden ? 'a book or tablebase move is played, the error is owed'
           : cand ? `played ${cand.move} at -${cand.drop.toFixed(1)}% win` : `played ${best}`));
    if (cand) return {cand, category: HZ_MATCH_LABEL[res.played]};
    return guards && res.rolled > 1 && res.played < res.rolled
        && alts.some(l => !allowed.includes(l) && hz_drop_class(dropOf(l)) === res.rolled) ? HZ_HELD : HZ_KEPT;
}

// The mix: a random alternative in the rolled (lo, hi] cp band; nothing past the blunder band (a hanging queen, not
// a human error).
function pick_mix({bestCp, fen, r, alts, loss, probs, maiaWhich, guards, winning, safe, takes, punishKeep, simplifyHold}) {
    const cat = category_for_roll(r, humanize_rates_now(fen, true));
    if (cat === 'top') return HZ_KEPT;
    const keep = punishKeep();
    // no blunder in a decided game, no mistake or blunder while winning
    const barred = (cat === 'blunder' && Math.abs(bestCp) >= 600)
        || (winning && (cat === 'mistake' || cat === 'blunder'));
    if (barred || simplifyHold || Math.random() >= keep) return guards && (barred || keep < 1 || simplifyHold) ? HZ_HELD : HZ_KEPT;
    const [lo, hi] = humanize_band_bounds()[cat];
    const pool = alts.filter(l => loss(l) > lo && loss(l) <= hi);
    const ok = pool.filter(l => safe(l) && (keep === 1 || takes(l)));
    const row = hz_type_mix(popup.config.maia3_elo)[['inaccuracy', 'mistake', 'blunder'].indexOf(cat)];
    const cand = maiaWhich ? hz_maia_weighted(ok, probs)
         : (row && ok.length) ? hz_type_pick(ok, row, hz_type_classifier(Chess, popup.config.variant, fen), Math.random, false)   // no debt here to repay a skipped error
         : (ok[Math.floor(Math.random() * ok.length)] || null);
    if (maiaWhich && ok.length) console.log(`Humanize: Maia-weighted ${cat} from ${ok.length}: `
        + (cand ? `${cand.move} (${((probs.get(cand.move) || 0) * 100).toFixed(1)}%)` : 'none at 1%+, best move kept'));
    if (cand) return {cand, category: HUMANIZE_LABEL[cat]};
    return pool.length && guards ? HZ_HELD : HZ_KEPT;
}

// WHAT to play instead of the engine's move, when Humanize deviates: {move, category}. The move comes back
// unchanged with 'top engine', or with 'guard held' when a guard kept it. category is the slice of the move
// mix the pick came from (for the countdown). Every draw of Math.random keeps its place: a seeded run repeats.
function humanize_deviation(best, bestLine, bestCp, lines, fen, swing, overridden) {
    // Maia at the Play-like rating, asked at search start; null until it answers
    const probs = hz_maia_probs(fen), opening = in_opening(fen);
    const alts = lines.filter(l => l !== bestLine && line_cp_ours(l) > -90000   // never move INTO mate
                                   && hz_opening_ok(opening, probs, l.move));  // nor off the repertoire
    const guards = humanize_flag('humanize_guards', true);
    // the guards; lazy: the exchange walk only runs for moves a roll wants to play
    const bestExposure = () => hz_exposure(Chess, popup.config.variant, fen, best);
    const hangs = (l) => !hz_natural_hang(probs, l.move) && hz_hangs(Chess, popup.config.variant, fen, l.move, bestExposure());
    const winFloor = guards ? hz_win_floor(bestCp) : -Infinity;
    const simplifyHold = guards && hz_simplify_hold(bestCp, () => hz_simplifies(Chess, popup.config.variant, fen, best), Math.random());
    if (simplifyHold) console.log(`Humanize: winning, and ${best} trades pieces off: kept`);
    const turn = {best, bestLine, bestCp, fen, alts, probs, guards, hangs, simplifyHold, overridden,
        maiaWhich: !!probs && humanize_flag('humanize_maia', HZ_MAIA_DEFAULT),
        winning: guards && bestCp >= HZ_WIN_CP && bestCp < 90000,
        loss: (l) => bestCp - line_cp_ours(l),
        safe: (l) => !guards || (line_cp_ours(l) >= winFloor && !hangs(l)),
        takes: (l) => { const x = hz_exposure(Chess, popup.config.variant, fen, l.move); return !!x && x.gain > x.risk; },
        // after a gift the engine's move takes, a deviation must still take something
        punishKeep: () => {
            const bx = guards && swing >= HZ_PUNISH_CP ? bestExposure() : null;
            return guards ? hz_punish_keep(swing, !!bx && bx.gain > 0 && bx.gain > bx.risk) : 1;
        },
        // the roll made at search start, so the countdown matches what is played
        r: (popup.humanize_roll != null) ? popup.humanize_roll.r : Math.random() * 100};
    // A policy net already plays at a rating and scores every line alike, so the target would
    // humanize twice and pick uniformly: it stands down there.
    const run = (humanize_target() && !ONE_PASS_ENGINES.includes(popup.config.engine)) ? humanize_game_run() : null;
    const mate = hz_mate_in(bestCp);
    let {cand, category} = mate !== null ? pick_long_mate(turn, mate) : run ? pick_target(turn, run)
        : humanize_flag('humanize_match', HZ_MATCH_DEFAULT) ? pick_match(turn) : pick_mix(turn);
    if (overridden) ({cand, category} = HZ_KEPT);   // the book/tablebase move is played instead
    if (category === 'guard held') console.log(`Humanize: a guard kept ${best} (deviation would hang material, throw a win, skip a punish or a winning trade)`);
    if (cand && !premove_reply_playable(fen, cand.move)) ({cand, category} = HZ_KEPT);   // it moves OUR piece + is legal here
    return {move: cand ? cand.move : best, category};
}

// Think Like People at This Time Control: the capped draw less the cursor travel, in ms, or null without a
// clock to read.
function hz_tc_think(fen, kind, reelOff, lines, move, bestCp) {
    const x = humanize_tc_inputs(fen);
    const played = lines.find(l => l.move === move);
    const cls = played ? hz_drop_class(Math.max(0, win_percent(bestCp) - win_percent(line_cp_ours(played)))) : 0;
    const mark = hz_game_mark(fen);
    const prev = hz_same_game(hz_think_rhythm, mark, true) ? hz_think_rhythm.z : null;   // a new game starts fresh
    const z = x ? hz_think_z(prev, x.tc) : null;
    if (x) hz_think_rhythm = {z, ...mark};
    const h = x ? hz_think_cap(hz_think_ms(x.tc, x.phase, x.frac, x.est, reelOff ? 'normal' : kind, Math.random, cls, z), x.left) : null;
    if (h == null) return null;
    const think = hz_less_travel(h);
    console.log(`Humanize think: ${x.tc}, phase ${x.phase}, ${Math.round(x.frac * 100)}% clock, ${reelOff ? 'opening' : kind}, ${['good', '2-5%', 'inaccuracy', 'mistake', 'blunder'][cls]} move: ${Math.round(h)} ms`);
    return think;
}

// The average cursor travel of the next move, in ms: Move Time plus half its variance, 0 without timing.
function cursor_travel_ms() {
    try { const t = fresh_timing(); return (Number(t.move_time) || 0) + (Number(t.move_variance) || 0) / 2; } catch (e) { return 0; }
}

// A person's clock time includes moving the piece: the cursor travel that follows comes off the think.
function hz_less_travel(h) {
    return Math.max(0, h - cursor_travel_ms());
}

// Clock pacing: Mirror Time spends their last spend x the ratio (30% less when behind), else the
// Clock Mode budget; reflexes stay instant. `source` names who decided, for the countdown.
function hz_pace_think(think, kind, fen) {
    let source = (kind === 'instant') ? 'Reflex' : 'Humanize';
    const budget = clock_budget_ms();
    if (budget == null) {
        think = hz_clock_rail(think, fen);   // no pacing mode on: the clock still bounds the think (PLAY-1)
    } else {
        if (popup.config.mirror_mode && kind !== 'instant' && popup.opp_spend != null) {
            think = mirror_spend_ms(clock_left_s());
            source = 'Mirror Time';
        } else {
            const cap = {instant: think, quick: budget * 0.35, normal: budget, long: budget * 2.5}[kind];
            think = Math.min(think, cap);
            // Mirror Time without an opponent spend yet is still Mirror Time's move
            if (kind !== 'instant') source = popup.config.mirror_mode ? 'Mirror Time' : 'Clock Mode';
        }
        think = hz_clock_rail(think, fen, false, Infinity);
    }
    // Time trouble outranks every pacing mode: this think is the move's own override, and without it
    // Humanize kept up to 6.5 s at 10 s left (~17 s with Human Move Times).
    if (in_time_trouble()) think = 0;
    return {think, source};
}

// overridden: a book or tablebase move will be played anyway; the roll still runs so the error is
// owed, and no label comes back for a move not played.
function humanize_pick(best, overridden = false) {
    const fen = popup.last_eval.fen;
    const lines = (popup.last_eval.lines || []).filter(l => l && l.move && l.pv);
    const bestLine = lines.find(l => l.move === best) || lines[0];
    const bestCp = bestLine ? line_cp_ours(bestLine) : 0;

    let category = 'top engine'; // which slice of the move mix the pick came from (for the countdown)
    // reflex moves first: the recapture or only legal move, instantly
    const {forced, recapture} = hz_reflex(fen, best);

    // WHAT to play (only Humanize deviates). The swing is read before last_our_eval moves on: the
    // punish guard and the think need it.
    const swing = (popup.last_our_eval != null) ? bestCp - popup.last_our_eval : 0;
    let move = best;
    const firstMove = !(recapture || forced) && first_move(fen);
    if (popup.config.humanize && !recapture && !forced && !firstMove && lines.length >= 2 && bestLine) {
        ({move, category} = humanize_deviation(best, bestLine, bestCp, lines, fen, swing, overridden));
    }

    // HOW LONG to think
    const second = lines.find(l => l !== bestLine);
    // a policy net's gap is always 0 and made every level move a long think: NaN is neither close
    // nor obvious, so its kind falls through to 'normal' (a swing can still make it long)
    const gap = !second ? Infinity : lines_share_one_eval(lines) ? NaN : bestCp - line_cp_ours(second);
    popup.last_our_eval = bestCp;   // until on_engine_best_move knows the move played (hz_note_played)

    let kind;
    const reelOff = !(recapture || forced) && in_opening(fen);
    if (recapture || forced || firstMove) kind = 'instant';
    else if (reelOff) kind = 'quick';                      // before 'long': the start position reads as tense
    else if (gap < 35 && Math.abs(bestCp) < 150) kind = 'long';   // tense: close choices, level game
    else if (swing < -120) kind = 'long';                          // something went wrong -- "sit up"
    else if (gap > 250) kind = 'quick';                            // obvious move
    else kind = 'normal';

    const r = Math.random();
    let think = {instant: r * 150, quick: 250 + r * 500,
                 normal: 600 + r * 1400, long: 2000 + r * 4500}[kind];
    if (popup.config.human_times) think = lognormal_ms(HUMAN_TIME_MEAN[kind]);
    // Think Like People at This Time Control, less the cursor travel that follows
    if (kind !== 'instant' && humanize_flag('humanize_think_tc', false)) {
        const t = hz_tc_think(fen, kind, reelOff, lines, move, bestCp);
        if (t != null) think = t;
    }
    if (kind !== 'instant') think *= complexity_k();

    if (recapture || forced) category = 'instant response';
    let source;
    ({think, source} = hz_pace_think(think, kind, fen));
    return {move, think: Math.round(think), source, category: popup.config.humanize ? category : null};
}

let hz_think_rhythm = null;         // the last residual think draw (hz_think_z)
let hz_match_state = null;          // Err Like Your Rating's owed errors this game

// Where Humanize's per-game state (the think rhythm, Err Like Your Rating's debt) was read: the move
// number and the board.
function hz_game_mark(fen) { return {fullmove: game_fullmove(), fen: String(fen || '')}; }
// Whether `mark` is still the game of `prev`; strict: a LATER turn of it. A scrape with no move list
// (pieces-only puzzles, chess.com's variants boards) reads move 1 on every move, so there the number
// could not tell the next move from a new game: the debt never reset and the rhythm never carried.
// With both at move 1 the board decides: our side to move again and at most 8 squares changed (two
// castlings; atomic's blasts clear up to 10 a ply) is this game.
function hz_same_game(prev, mark, strict) {
    if (!prev) return false;
    if (prev.fullmove > 1 || mark.fullmove > 1) return strict ? mark.fullmove > prev.fullmove : mark.fullmove >= prev.fullmove;
    const squares = (fen) => {
        const ranks = String(fen).split(' ')[0].replace(/\[.*$/, '').split('/').slice(0, 8);
        return ranks.length === 8 ? ranks.map(r => r.replace(/\d/g, d => '.'.repeat(+d))).join('') : null;
    };
    const a = squares(prev.fen || ''), b = squares(mark.fen);
    if (!a || !b || a.length !== b.length || String(prev.fen).split(' ')[1] !== String(mark.fen).split(' ')[1]) return false;
    let changed = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) changed++;
    if (!changed) return !strict;   // the same position: the same turn
    return changed <= (popup.config.variant === 'atomic' ? 20 : 8);
}

return {roll_humanize_category, clock_aware, TIME_TROUBLE_SEARCH_MS, clock_left_s, in_time_trouble,
    complexity_k, clock_pace_timing, MOVE_MARGIN, FIRST_MOVE_SEARCH_MS, first_move, paced_move_target_ms,
    humanize_presearch_ms, HZ_LOW_CLOCK_SEARCH_MS, hz_search_ms, pace_search_cap_ms, hz_clock_rail,
    hz_turn_begin, hz_note_played, cursor_travel_ms, humanize_pick};
};
