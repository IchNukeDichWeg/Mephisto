// The Player Book: the openings of a player you name, from their public games, played back weighted by
// how often they chose each move. Split out of popup.js, which calls this with its `popup` object (the
// panel state it reads, live) and takes what it returns.
self.MephistoParts.playerBook = function (popup) {

const {lookup_cooling, update_best_move, build_moves_book, our_side, i18n, notate} = popup;

// THE PLAYER BOOK: plays the openings of a player YOU name (yourself, or one to borrow from), weighted by
// how often they played them. No engine veto: second-guessing a repertoire defeats choosing one. Past
// the horizon or off their games it returns nothing and the engine's move stands; nothing is awaited.
const PLAYER_BOOK_MAX_PLY = 24;   // the same opening horizon Opponent Prep uses
const PLAYER_BOOK_MIN = 2;        // played at least twice: once is an accident, not a repertoire
let player_book = null;           // 'placement turn' -> {uci: count}, that player's moves only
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

// Once per player, not per page load: the built book is cached in chrome.storage.local under the fetch's
// key, so a reload or SPA navigation does not pull hundreds of games again.
const PLAYER_BOOK_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // a week: a repertoire change still lands
const PLAYER_BOOK_CACHE_KEY = 'player_book_cache';
const PLAYER_BOOK_CACHE_MAX = 400000;                 // chars of JSON; bigger is not worth the quota

function player_book_cache_read(key) {
    try {
        const rec = JSON.parse(MephistoConfig.get(PLAYER_BOOK_CACHE_KEY) || 'null');
        if (!rec || rec.key !== key || !rec.book) return null;
        if (!(Date.now() - rec.at < PLAYER_BOOK_TTL_MS)) return null;
        return {book: new Map(Object.entries(rec.book)), used: rec.used | 0};
    } catch (e) { return null; }   // an unreadable cache is simply a miss
}

function player_book_cache_write(key, built) {
    try {
        const rec = JSON.stringify({key, at: Date.now(), used: built.used,
                                    book: Object.fromEntries(built.book)});
        if (rec.length > PLAYER_BOOK_CACHE_MAX) return;
        MephistoConfig.set(PLAYER_BOOK_CACHE_KEY, rec);
    } catch (e) { /* a book that will not serialise is simply not cached */ }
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
    const who = parse_player_book_user();
    if (!who) return;
    const key = `${who.site}|${who.name.toLowerCase()}|${popup.config.player_book_wins ? 'wins' : 'all'}`;
    if (key === player_book_for) return;
    if (lookup_cooling(player_book_failed, key)) return;   // failed under LOOKUP_RETRY_MS ago
    player_book_for = key;
    player_book = null;
    player_book_games = 0;
    const cached = player_book_cache_read(key);
    if (cached) {
        player_book = cached.book;
        player_book_games = cached.used;
        console.log(`Player book: ${cached.book.size} positions from ${cached.used} of ${who.name}'s games (cached)`);
        update_best_move(null);
        return;
    }
    chrome.runtime.sendMessage({playerBookLookup: {site: who.site, username: who.name}}, (res) => {
        void chrome.runtime.lastError;
        // a failed lookup un-latches so the next position tries again
        if (!res || res.error || !Array.isArray(res.games)) {
            if (player_book_for === key) player_book_for = '';
            player_book_failed = {who: key, at: Date.now()};
            console.warn('Mephisto: player book lookup failed -', res?.error || 'no response');
            return;
        }
        if (player_book_failed?.who === key) player_book_failed = null;
        if (player_book_for !== key) return;          // the setting changed while we waited
        const built = build_moves_book(res.games, who.name,
                                       {maxPly: PLAYER_BOOK_MAX_PLY, winsOnly: !!popup.config.player_book_wins});
        player_book = built.book;
        player_book_games = built.used;
        // "no public games" is not cached for a week: a new account's first games land on the next load
        if (res.games.length) player_book_cache_write(key, built);
        console.log(`Player book: ${built.book.size} positions from ${built.used} of ${who.name}'s games`
                    + (popup.config.player_book_wins ? ' (wins only)' : ''));
        update_best_move(null);                       // the label can appear without a new search
    });
}

// What that player played here, as {uci: count}, or null. Only ever on OUR turn: the key carries the
// side to move, so a position where it is their move is simply not in our half of the book.
function player_book_at(fen) {
    if (!popup.config.player_book || !player_book || !fen) return null;
    // standard chess only: Atomic, Three-check, KotH and Antichess share the start array, so their first
    // positions matched and Autoplay played those moves unvetoed
    if (popup.config.variant && popup.config.variant !== 'chess') return null;
    const [placement, turn] = String(fen).split(' ');
    if (((turn === 'w') ? 'white' : 'black') !== our_side()) return null;
    const at = player_book.get(`${placement} ${turn}`);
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
