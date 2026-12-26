// The Player Book: the openings of a player you name, from their public games, played back weighted by
// how often they chose each move. Split out of popup.js, which calls this with its `popup` object (the
// panel state it reads, live) and takes what it returns.
self.MephistoParts.playerBook = function (popup) {

const {lookup_cooling, update_best_move, other_rules, our_side, i18n, notate} = popup;

// THE PLAYER BOOK: plays the openings of a player YOU name (yourself, or one to borrow from), weighted by
// how often they played them. No engine veto: second-guessing a repertoire defeats choosing one. Past
// the horizon or off their games it returns nothing and the engine's move stands; nothing is awaited.
const PLAYER_BOOK_MIN = 2;        // played at least twice: once is an accident, not a repertoire
let player_book = null;           // 'placement turn' -> {uci: count}, that player's moves only (the worker's moves_book)
let player_book_for = '';         // site|user|filter we already asked about, so we ask once
let player_book_games = 0;
let player_book_failed = null;    // {who: key, at}: the last lookup that failed (see LOOKUP_RETRY_MS)

// "name", "lichess:name", "chesscom:name" -> {site, name}; a bare name means the site you are on. null if unusable.
const PLAYER_BOOK_USER_RE = /^(?:(lichess|chesscom|li|cc)\s*[:/]\s*)?([\w.-]{2,30})$/i;
function parse_player_book_user() {
    const m = PLAYER_BOOK_USER_RE.exec(String(popup.config.player_book_user || '').trim());
    if (!m) return null;
    const tag = (m[1] || '').toLowerCase();
    const site = tag ? (tag[0] === 'l' ? 'lichess' : 'chesscom')
                     : (popup.detected_prefix === 'li' ? 'lichess'
                        : popup.detected_prefix === 'cc' ? 'chesscom' : null);
    return site ? {site, name: m[2]} : null;
}

// A different player or filter is a different book: forget this one, so the next lookup asks again.
function reset_player_book() {
    player_book = null;
    player_book_for = '';
    player_book_games = 0;
}

// For the self-test: whether a book is loaded, from how many games.
function player_book_status() {
    return {loaded: !!player_book, games: player_book_games};
}

// The key carries the wins-only flag: the same games make a different book.
function maybe_player_book() {
    if (!popup.config.player_book) { player_book_for = ''; return; }
    if (other_rules()) return;
    const who = parse_player_book_user();
    if (!who) return;
    const key = `${who.site}|${who.name.toLowerCase()}|${popup.config.player_book_wins ? 'wins' : 'all'}`;
    if (key === player_book_for) return;
    if (lookup_cooling(player_book_failed, key)) return;   // failed under LOOKUP_RETRY_MS ago
    player_book_for = key;
    player_book = null;
    player_book_games = 0;
    chrome.runtime.sendMessage({playerBookLookup: {site: who.site, username: who.name, winsOnly: !!popup.config.player_book_wins}}, (res) => {
        void chrome.runtime.lastError;
        // a failed lookup un-latches so the next position tries again
        if (!res || res.error || !res.book) {
            if (player_book_for === key) player_book_for = '';
            player_book_failed = {who: key, at: Date.now()};
            console.warn('Mephisto: player book lookup failed -', res?.error || 'no response');
            return;
        }
        if (player_book_failed?.who === key) player_book_failed = null;
        if (player_book_for !== key) return;          // the setting changed while we waited
        player_book = res.book;
        player_book_games = res.used;
        console.log(`Player book: ${Object.keys(res.book).length} positions from ${res.used} of ${who.name}'s games`
                    + (popup.config.player_book_wins ? ' (wins only)' : '') + (res.cached ? ' (kept)' : ''));
        update_best_move(null);                       // the label can appear without a new search
    });
}

// What that player played here, as {uci: count}, or null. Only ever on OUR turn: the key carries the
// side to move, so a position where it is their move is simply not in our half of the book.
function player_book_at(fen) {
    if (!popup.config.player_book || !player_book || !fen || other_rules()) return null;
    const [placement, turn] = String(fen).split(' ');
    if (((turn === 'w') ? 'white' : 'black') !== our_side()) return null;
    const at = player_book[`${placement} ${turn}`];
    if (!at) return null;
    const total = Object.values(at).reduce((sum, n) => sum + n, 0);
    return (total >= PLAYER_BOOK_MIN) ? at : null;
}

// Weighted random, as the explorer book; the rail's legality check still stands after this.
function player_book_pick(fen) {
    const at = player_book_at(fen);
    if (!at) return null;
    const entries = Object.entries(at);
    const total = entries.reduce((sum, [, n]) => sum + n, 0);
    let roll = Math.random() * total;
    for (const [uci, n] of entries) if ((roll -= n) <= 0) return uci;
    return entries[entries.length - 1][0];
}

function player_book_label() {
    const at = player_book_at(popup.last_eval.fen);
    if (!at) return '';
    const [uci, n] = Object.entries(at).sort((a, b) => b[1] - a[1])[0];
    const who = parse_player_book_user();
    return i18n('panel.msg.player_book', 'Book: {who} plays {move} here ({n}x)',
                {who: who ? who.name : '?', move: notate(popup.last_eval.fen, uci), n});
}

return {PLAYER_BOOK_USER_RE, parse_player_book_user, reset_player_book, player_book_status, maybe_player_book,
    player_book_at, player_book_pick, player_book_label};
};
