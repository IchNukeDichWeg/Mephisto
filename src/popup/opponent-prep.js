// Opponent Prep: what this opponent played in the position in their own recent public games, shown on
// their turn in rapid and longer games. Split out of popup.js, which calls this with its `popup` object
// (the panel state it reads, live) and takes what it returns.
self.MephistoParts.opponentPrep = function (popup) {

const {lookup_cooling, update_best_move, build_moves_book, our_side, i18n, notate} = popup;

// OPPONENT PREP: what this opponent played here in their own recent public games (people repeat a
// repertoire). Longer games only: it costs a fetch and a replay of forty games and is useless in bullet.
// The gate is the longest clock seen this game, which survives joining late.
const OPP_PREP_MIN_CLOCK_S = 300;   // five minutes: rapid and up
const OPP_PREP_MAX_PLY = 24;        // prep is an opening question; past ply 24 they are on their own

let opp_prep_for = '';              // the opponent we already asked about
let opp_prep_book = null;           // 'placement turn' -> {uci: count} from THEIR games, their colour

let opp_prep_failed = null;         // {who, at}: the last Opponent Prep lookup that failed

// Standard chess only, as the Player Book: Atomic, Three-check, KotH and Antichess share the start position,
// so their first moves were looked up in the opponent's standard games.
function opp_prep_other_rules() { return !!popup.config.variant && popup.config.variant !== 'chess'; }

function opp_prep_long_enough() { return popup.game_max_clock_s >= OPP_PREP_MIN_CLOCK_S; }

// A new game is a new opponent: forget the last one's book (a failed lookup keeps cooling).
function reset_opponent_prep() {
    opp_prep_for = '';
    opp_prep_book = null;
}

function maybe_opponent_prep(name) {
    if (!popup.config.opp_prep || opp_prep_other_rules() || !opp_prep_long_enough()) return;
    if (!/^[\w.-]{2,30}$/.test(name) || name === opp_prep_for) return;
    if (lookup_cooling(opp_prep_failed, name)) return;   // failed under LOOKUP_RETRY_MS ago
    opp_prep_for = name;
    opp_prep_book = null;
    const site = popup.detected_prefix === 'li' ? 'lichess' : popup.detected_prefix === 'cc' ? 'chesscom' : null;
    if (!site) return;
    chrome.runtime.sendMessage({oppPrepLookup: {site, username: name}}, (res) => {
        void chrome.runtime.lastError;
        // a failed lookup un-latches, or `name === opp_prep_for` refused every retry for the whole game
        if (!res || res.error || !Array.isArray(res.games)) {
            if (opp_prep_for === name) opp_prep_for = '';
            opp_prep_failed = {who: name, at: Date.now()};
            return;
        }
        if (opp_prep_failed?.who === name) opp_prep_failed = null;
        if (opp_prep_for !== name) return;              // a new opponent while we waited
        build_opp_prep_book(name, res.games);
        update_best_move(null);                          // the label can appear without a new search
    });
}

function build_opp_prep_book(name, games) {
    opp_prep_book = build_moves_book(games, name, {maxPly: OPP_PREP_MAX_PLY, winsOnly: false}).book;
}

// The readout line. Only on THEIR turn: prep is about what they are about to do.
function opp_prep_label() {
    if (!popup.config.opp_prep || opp_prep_other_rules() || !opp_prep_book || !popup.last_eval.fen) return '';
    const [placement, turn] = popup.last_eval.fen.split(' ');
    if (((turn === 'w') ? 'white' : 'black') === our_side()) return '';
    const at = opp_prep_book.get(`${placement} ${turn}`);
    if (!at) return '';
    const [uci, n] = Object.entries(at).sort((a, b) => b[1] - a[1])[0];
    return i18n('panel.msg.opp_prep', '{who} has played {move} here ({n}x)',
                {who: opp_prep_for, move: notate(popup.last_eval.fen, uci), n});
}

return {reset_opponent_prep, maybe_opponent_prep, opp_prep_label};
};
