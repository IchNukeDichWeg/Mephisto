// The four-player lane: chess.com's 4-player chess (14x14, FEN4) analysed by Tetrarch on the native host,
// beside the chess.js path, with its own board, eval bar and line list. Split out of popup.js, which
// calls this with its `popup` object (the panel state it reads, live) and takes what it returns.
self.MephistoParts.fourPlayer = function (popup) {

const {FOURPC_ENGINES, FAIRY_ENGINES, TRAPDOOR_ENGINES, DEFAULT_ENGINE} = MephistoConfig;
const {win_percent} = self.MephistoParts.chess;
const {IS_CONTENT_SCRIPT, stored_engine, send_to_active_tab, fresh_timing, line_color,
    pawns_text, i18n, request_clear_hint, clear_idle_reason, set_detection_status, update_best_move,
    request_remote_configure, update_evaluation, toggle_calculating, native_send, format_nps, request_draw_hint,
    request_console_log, native_host_missing, err_line, native_error_detail, esc_html} = popup;

// FOUR-PLAYER BYPASS LANE: 14x14, four seats, FEN4; chess.js cannot represent it, so no parse,
// legality check, premove, arrows, eval bar or panel board. Entered only for a 4PC payload AND a
// four-player engine. Scrape in, engine move out, two clicks.
let board4pc = null;           // the 14x14 renderer, non-null only while it OWNS the #board host
let fourpc_last = '';          // last FEN4 we analysed, to skip re-analysing an unchanged board
let fourpc_busy = false;       // one search at a time: Tetrarch is single-threaded and ignores `stop`
// Past its movetime, a 4PC search with no answer is given up (a hung engine). 40 s: past the
// host's own limit (SEARCH_GRACE_S, 30 s), so its error arrives first and its worker is free again.
const FOURPC_GRACE_MS = 40000;
let fourpc_pending = null;     // newest position that arrived while a search was in flight

function is_fourpc_engine() {
    return FOURPC_ENGINES.includes(popup.config.engine);
}

// `4PC:<ourSeat>:<fen4>`: the seat is tagged because a FEN4 names the side to move, not us.
// The four-player engine follows the page like Puzzle Mode. The engine setting is one for every tab, so the
// engine to go back to is stored beside it, for whichever panel leaves first; '' once it was given back.
function fourpc_prev_engine() {
    try { return JSON.parse(MephistoConfig.get('fourpc_prev_engine')) || ''; } catch (e) { return ''; }   // never set
}
function set_fourpc_prev_engine(engine) {
    MephistoConfig.set('fourpc_prev_engine', JSON.stringify(engine));
}
// What this tab did: 'switched' to Tetrarch, 'off' once you picked another engine on a 4PC page (leaving lifts
// it), else ''. In storage for the toolbar popup, a new page on every open and engine change.
let fourpc_follow_state = '';
function fourpc_follow(next) {
    if (!IS_CONTENT_SCRIPT) {
        try { fourpc_follow_state = JSON.parse(MephistoConfig.get('fourpc_follow')) || ''; } catch (e) { fourpc_follow_state = ''; }   // never set
    }
    if (next === undefined || next === fourpc_follow_state) return fourpc_follow_state;   // no write per poll
    fourpc_follow_state = next;
    if (!IS_CONTENT_SCRIPT) MephistoConfig.set('fourpc_follow', JSON.stringify(next));
    return next;
}
let fourpc_switch_pending = false;   // a deferred switch is queued; a second poll must not queue another
// Through the Engine menu: saves, pushes, reloads. Deferred out of the caller's stack: in-page, this can run
// inside initPanel, and the reload there left it wiring buttons into an emptied root (a TypeError).
function fourpc_switch(sel, engine) {
    sel.value = engine;
    fourpc_switch_pending = true;
    setTimeout(() => { fourpc_switch_pending = false; sel.dispatchEvent(new Event('change')); }, 0);
}

function sync_fourpc_engine_to_page(onFourPCPage) {
    if (onFourPCPage == null || fourpc_switch_pending) return;   // unclassified site / switch already queued
    const sel = popup.PANEL_ROOT.getElementById('qs_engine');
    if (!sel) return;
    const prev = fourpc_prev_engine();
    if (onFourPCPage) {
        if (is_fourpc_engine() || fourpc_follow() === 'off') return;
        // this tab switched, nobody gave the engine back, and it is another one: you picked it here
        if (fourpc_follow() === 'switched' && prev) {
            fourpc_follow('off');
            return;
        }
        fourpc_remember_engine(FOURPC_ENGINES[0]);
        fourpc_switch(sel, FOURPC_ENGINES[0]);
        console.log(`Engine -> ${FOURPC_ENGINES[0]} - following the page (was ${popup.config.engine})`);
        return;
    }
    // Left the 4PC pages: Tetrarch plays nothing else, so switch away whoever chose it.
    fourpc_follow('');   // the next 4PC page is followed again
    if (!is_fourpc_engine()) return;
    // A standard engine in storage was picked in another tab since, or given back there: it stays. A Fairy or
    // Trap Door engine there may only stand in on a variant page, so what you had goes before it.
    const now = stored_engine(), stand_in = [...FAIRY_ENGINES, ...TRAPDOOR_ENGINES].includes(now);
    const back = (stand_in ? [prev, now] : [now, prev]).find(e => e && !FOURPC_ENGINES.includes(e)) || DEFAULT_ENGINE;
    set_fourpc_prev_engine('');
    fourpc_switch(sel, back);
    console.log(`Engine -> ${back} - restored on leaving 4-player chess`);
}

// Not request_automove, which is two-player throughout. `fourpc: true`, checked first, routes it.
function request_automove_4pc(move) {
    send_to_active_tab({automove: true, fourpc: true, move, timing: fresh_timing(),
                        deselect: null, verify: false, manual: false});
}

// One arrow spec per engine line, best first; the single best move when the host sent no lines.
function fourpc_arrow_specs(lines, best) {
    const seen = new Set();
    const specs = (lines || [])
        .map(l => l && (l.move || (l.pv && l.pv[0])))
        .filter(mv => mv && !seen.has(mv) && seen.add(mv))
        .slice(0, Math.max(1, parseInt(popup.config.multiple_lines) || 1))   // shown, not searched
        .map((mv, i) => ({move: mv, color: line_color(i), width: i === 0 ? 0.22 : 0.14}));
    return specs.length ? specs : (best ? [{move: best, color: line_color(0), width: 0.22}] : []);
}

// The list under the board, coloured as the arrows' legend, in coordinates (no SAN for 14x14). `flip`
// normalises the score to your team, as the readout does.
function render_alt_lines_4pc(lines, flip) {
    const panel = popup.PANEL_ROOT.getElementById('alt-lines');
    if (!panel) return;
    const shown = Math.max(1, parseInt(popup.config.multiple_lines) || 1);   // shown, not searched
    if (shown <= 1 || !lines || lines.length < 2) {
        panel.style.display = 'none';
        popup.set_html(panel, '');
        return;
    }
    panel.style.display = '';
    const rows = [];
    for (let i = 0; i < Math.min(lines.length, shown); i++) {
        const line = lines[i];
        if (!line) continue;
        const moves = line.pv?.length ? line.pv : (line.move ? [line.move] : []);
        if (!moves.length) continue;
        const evalTxt = ('mate' in line) ? `#${flip * line.mate}`
                                         : pawns_text(flip * (line.score || 0));
        const head = esc_html(moves[0]);   // engine text, for innerHTML
        const cont = esc_html(moves.slice(1, 7).join(' '));
        rows.push(`<div class="alt-line"><span class="alt-eval" style="--line:${line_color(i)}">${evalTxt}</span> ` +
            `<span class="alt-moves">${head}</span>` +
            (cont ? ` <span class="alt-cont">${cont}</span>` : '') + `</div>`);
    }
    popup.set_html(panel, rows.join(''));
}

// Tetrarch's signed mate count, already flipped to your team when `yourTeam` (Teams, your seat known),
// otherwise from the side to move: the sentence names that side and counts unsigned, as mate_text does
// (it read "Checkmate in -3" whenever your team was the one being mated).
function fourpc_mate_text(mate, yourTeam, seatName) {
    if (mate === 0) return i18n('panel.msg.checkmate', 'Checkmate!');
    const n = Math.abs(mate);
    if (yourTeam) return mate > 0 ? i18n('panel.msg.fourpc_team_mates_in', 'Your team mates in {n}', {n})
        : i18n('panel.msg.fourpc_team_mated_in', 'Your team is mated in {n}', {n});
    return mate > 0 ? i18n('panel.msg.fourpc_seat_mates_in', '{seat} mates in {n}', {seat: seatName, n})
        : i18n('panel.msg.fourpc_seat_mated_in', '{seat} is mated in {n}', {seat: seatName, n});
}
// The seat as a word for the translated status lines (an English name read "Red am Zug" in German).
function fourpc_seat_name(seat) {
    return ({R: i18n('panel.fourpc_seat_red', 'Red'), B: i18n('panel.fourpc_seat_blue', 'Blue'),
             Y: i18n('panel.fourpc_seat_yellow', 'Yellow'), G: i18n('panel.fourpc_seat_green', 'Green')})[seat] || seat;
}

// The 4PC eval bar: Team Red (R+Y) against Team Blue (B+G), your team from the bottom. The normal
// update_eval_bar reads two-player state; this takes a score already normalised to your team.
const FOURPC_TEAM_COLOR = ['#c33c3c', '#3f72c4'];   // team Red (R+Y), team Blue (B+G)
function update_eval_bar_4pc(line, flip, ourSeat) {
    const wrap = popup.PANEL_ROOT.getElementById('eval-bar');
    const fill = popup.PANEL_ROOT.getElementById('eval-bar-white');
    if (!wrap || !fill || !line) return;
    // a bare {move, pv} with no score would set `scaleY(NaN)` and freeze the bar
    if (!('mate' in line) && !Number.isFinite(line.score)) return;
    const ourTeam = fourpc_team(ourSeat);
    let frac;                                       // OUR team's share of the bar
    if ('mate' in line) {
        frac = (flip * line.mate >= 0) ? 1 : 0;
    } else {
        frac = Math.max(0.03, Math.min(0.97, win_percent(flip * line.score) / 100));
    }
    wrap.style.background = FOURPC_TEAM_COLOR[1 - ourTeam];   // the other team fills the rest
    fill.style.background = FOURPC_TEAM_COLOR[ourTeam];
    fill.style.transformOrigin = 'bottom';          // your team is ALWAYS the bottom of the bar
    fill.style.transform = `scaleY(${frac})`;
}

// The 8x8 and 14x14 renderers share #board: whoever renders last owns it.
function show_4pc_board(fen4, ourSeat) {
    try {
        // the White-vs-Black turn switch is wrong with four seats
        const ts = popup.PANEL_ROOT.getElementById('qs_turn_switch');
        if (ts) ts.style.display = 'none';
        if (!board4pc) board4pc = MephistoBoard4PC('board', {root: popup.PANEL_ROOT});
        const mat = popup.PANEL_ROOT.getElementById('material');
        if (mat) mat.hidden = true;
        board4pc.orientation((ourSeat || 'r').toLowerCase());   // you are always at the bottom
        board4pc.position(fen4);
    } catch (e) { /* host not built yet; the next position paints it */ }
}

function hide_4pc_board() {
    if (!board4pc) return;
    board4pc = null;
    const ts = popup.PANEL_ROOT.getElementById('qs_turn_switch');
    if (ts) ts.style.display = '';
    request_clear_hint();          // 4PC arrows must not survive onto an 8x8 board
    try { popup.board.resize(); } catch (e) { /* 8x8 board not built yet */ }
}

function fourpc_drain() {
    const next = fourpc_pending;
    fourpc_pending = null;
    if (next) on_new_pos_4pc(next);
}

// team Red (R+Y) is 0, team Blue (B+G) is 1
function fourpc_team(seat) {
    return (seat === 'R' || seat === 'Y') ? 0 : 1;
}

// `<seat>:<mode>:<fen4>` as the page sends it, with what the readout needs to know about it. The mode sets the
// promotion rank and whether Tetrarch can search the position.
function fourpc_position(payload) {
    const i = payload.indexOf(':');
    const j = payload.indexOf(':', i + 1);
    const ourSeat = payload.slice(0, i);
    const mode = payload.slice(i + 1, j);
    const fen4 = payload.slice(j + 1);
    const turn = fen4[0];
    // Score perspective: in Teams Tetrarch scores from the mover's team and the seat rotates, so the
    // sign flipped each ply; normalised to your team. FFA is not zero-sum (paranoid search, root
    // seat's own terms), so it is shown unflipped.
    const yourTeam = mode !== 'ffa' && ourSeat !== '?';
    const flip = (yourTeam && fourpc_team(turn) !== fourpc_team(ourSeat)) ? -1 : 1;
    return {fen4, mode, ourSeat, turn, ours: turn === ourSeat, seatName: fourpc_seat_name(turn), yourTeam, flip};
}

function on_new_pos_4pc(payload) {
    clear_idle_reason();
    const pos = fourpc_position(payload), {fen4} = pos;
    if (!fen4) return;
    // Paint first: the dedupe avoids re-searching, not redrawing (a panel rebuild repaints the host).
    // A position arriving mid-search is held and picked up after (Tetrarch ignores `stop`).
    show_4pc_board(fen4, pos.ourSeat);
    if (fourpc_busy) { fourpc_pending = payload; return; }
    if (fen4 === fourpc_last) return;
    fourpc_last = fen4;
    set_detection_status(i18n('panel.fourpc_detected', '4-player chess - {seat} to move', {seat: pos.seatName}));
    if (!is_fourpc_engine()) {
        update_best_move(i18n('panel.fourpc_needs_engine',
            'Select the Tetrarch engine to analyse 4-player chess'));
        return;
    }
    fourpc_busy = true;
    // Mode changes the rules (promotion rank 8 in FFA, 11 in Teams), so it goes first; Setup is not sent
    // (every position is a full FEN4). MultiPV is the lines SHOWN: effective_multipv() is the two-player
    // width, and Tetrarch splits the movetime over every line. The host skips unchanged values.
    request_remote_configure({Mode: pos.mode || 'teams', MultiPV: Math.max(1, parseInt(popup.config.multiple_lines) || 1)}).catch(() => {});
    toggle_calculating(true);
    // A hung Tetrarch never answered, and fourpc_busy then queued every later position for good: past its
    // time plus FOURPC_GRACE_MS the search fails like any other (busy and the dedupe released, asked again).
    const fourpcTime = Math.max(200, popup.config.compute_time || 1000);
    native_send('analyse', {fen4, time: fourpcTime}, (info) => {
        if (!info || fen4 !== fourpc_last) return;
        const npsEl = popup.PANEL_ROOT.getElementById('nps');
        if (npsEl && Number.isFinite(info.nps) && info.nps > 0) popup.set_text(npsEl, format_nps(info.nps));
        fourpc_show_eval(pos, info, info.depth);
        if (info.move) fourpc_show_best(pos, info.move);
    }, fourpcTime + FOURPC_GRACE_MS)
        .then((res) => {
            fourpc_busy = false;
            fourpc_drain();
            if (fen4 === fourpc_last) fourpc_show_answer(pos, res);   // else the board moved on while we searched
        })
        .catch((e) => {
            fourpc_busy = false;
            toggle_calculating(false);
            // Release the dedupe for the failed position, or on our turn it was never searched again;
            // the fen poll (>= 1 s) bounds the retry. Only if no newer position claimed it.
            if (fourpc_last === fen4) fourpc_last = '';
            fourpc_drain();
            // Tetrarch has nothing bundled behind it: "not found" means not installed, so say what
            // to do; anything else carries the host's own reason.
            update_best_move(native_host_missing(e)
                ? err_line('MPH-E07')
                : err_line('MPH-E05', {detail: esc_html(native_error_detail(e))}));
            console.warn('Mephisto: 4PC analyse failed', e);
        });
}

// The readout, from a streamed frame or the final line: the score flipped to your team.
function fourpc_show_eval(pos, line, depth) {
    const {mate, score} = line;
    if ('mate' in line) update_evaluation(() => popup.mate_answer(pos.flip * mate, fourpc_mate_text(pos.flip * mate, pos.yourTeam, pos.seatName)));
    else if (Number.isFinite(score) && Number.isFinite(depth)) {
        update_evaluation(() => popup.score_answer(pos.flip * score, depth));
    }
}
function fourpc_show_best(pos, move) {
    update_best_move(() => popup.move_answer(move,
        i18n('panel.msg.fourpc_to_play', '{seat} to play, best move is {move}', {seat: pos.seatName, move})));
}

// A finished search: the readout, the bar, the arrows and the list, and on our turn the move under Autoplay.
function fourpc_show_answer(pos, res) {
    const {ourSeat, ours, flip} = pos;
    toggle_calculating(false);
    const best = res && res.bestmove;
    // `0000`: UCI's null move (game over), not a move to play
    if (!best || best === '(none)' || best === '0000') {
        update_best_move(i18n('panel.no_move', 'No move'));
        return;
    }
    const line = res.lines && res.lines[0];
    fourpc_show_best(pos, best);
    if (line) fourpc_show_eval(pos, line, line.depth ?? 0);
    // not gated on config.eval_bar (the page overlay's toggle), as in the normal path. In FFA the
    // score is the mover's own, so only our turn's search is our share: an opponent's +3.00 had
    // filled the bar in our colour on three plies of four.
    if (line && (pos.mode !== 'ffa' || ours)) update_eval_bar_4pc(line, flip, ourSeat);
    // Arrows deduped on the move (lines can transpose), built once for the page board, the
    // panel board and the list.
    const arrows = fourpc_arrow_specs(res.lines, best);
    try { board4pc?.highlight(arrows); } catch (e) { /* board swapped away mid-search */ }
    render_alt_lines_4pc(res.lines, flip);
    if (popup.config.help_mode) request_draw_hint(arrows);
    else request_clear_hint();
    if (ours && popup.config.autoplay && !popup.config.help_mode && !popup.config.manual_mode) request_automove_4pc(best);
    else if (popup.config.autoplay) {
        // Name the silent gate that skipped the move (ourSeat '?' = the seat was not read).
        request_console_log(`4PC autoplay skipped: yourSeat=${ourSeat} turnSeat=${pos.turn} ` +
            `yourTurn=${ours} helpMode=${!!popup.config.help_mode} manualMode=${!!popup.config.manual_mode}`);
    }
}

// popup.js survives a panel reopen, so the lane starts over: a stale fourpc_last deduped the first scrape,
// fourpc_busy left set queued every position forever, and board4pc held the old, detached #board.
function reset_fourpc_lane() {
    fourpc_last = ''; fourpc_busy = false; fourpc_pending = null; board4pc = null;
}

// The next push of the same position is analysed again: a setting changed what it should do there.
function fourpc_forget_last() {
    fourpc_last = '';
}

// the 14x14 board is up in place of the 8x8 one
function fourpc_board_shown() {
    return !!board4pc;
}

// Every switch to a 4PC engine, the page's or yours, remembers the engine it replaces.
function fourpc_remember_engine(next) {
    if (!FOURPC_ENGINES.includes(next) || is_fourpc_engine()) return;
    set_fourpc_prev_engine(popup.engine_to_return_to());
    fourpc_follow('switched');
}

return {sync_fourpc_engine_to_page, hide_4pc_board, on_new_pos_4pc, reset_fourpc_lane,
    fourpc_forget_last, fourpc_board_shown, fourpc_remember_engine};
};
