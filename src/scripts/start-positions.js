// Where a game started: From Position and Chess960 starts, chess.com's practice drills and set-up boards, what the
// address or the page states about them, and the list of starts kept per site. A page script: it shares one scope with
// content-script.js.

let startPosCache; // cache of non-standard starting positions as puzzle strings (to support chess960)

// Every tab on a site writes its WHOLE start list back (saveStartPosCache), from a copy loaded once.
// A tab whose copy predated another tab's new start dropped that start on its next write, and a
// chess.com 960 game reloaded mid-game then replayed from the standard start. So other tabs' lists
// are merged in as they land: per game the newer timestamp wins, the 10 newest stay. A merge that
// keeps something the stored list lacks (two tabs writing at once) writes back; the order is fixed by
// timestamp then key, so two tabs agree and stop.
function mergeStoredStarts(list) {
    if (!siteValues || !Array.isArray(list)) return;   // not loaded yet: the load reads the newest list
    const mine = startPosCache ? startPosCache.toJSON() : (Array.isArray(siteValues.cache) ? siteValues.cache : []);
    const stamp = (e) => Number(e.value?.timestamp) || 0;
    const byKey = new Map();
    for (const e of [...mine, ...list]) {
        if (!e || typeof e !== 'object' || e.key == null) continue;
        const had = byKey.get(e.key);
        if (!had || stamp(e) > stamp(had)) byKey.set(e.key, e);
    }
    const merged = [...byKey.values()]
        .sort((a, b) => stamp(b) - stamp(a) || (String(a.key) < String(b.key) ? -1 : 1)).slice(0, 10);
    siteValues.cache = merged;
    if (startPosCache) startPosCache = loadStartPosCache();
    const stored = new Set(list.filter(e => e && typeof e === 'object').map(e => e.key + '\n' + stamp(e)));
    if (merged.some(e => !stored.has(e.key + '\n' + stamp(e)))) saveSiteValue('cache', merged);
}
try {
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[SITE_KEYS.cache]) mergeStoredStarts(changes[SITE_KEYS.cache].newValue);
    });
} catch (e) { /* extension context not ready */ }

const DEFAULT_POSITION = 'w*****b-r-a8*****b-n-b8*****b-b-c8*****b-q-d8*****b-k-e8*****b-b-f8*****b-n-g8*****' +
    'b-r-h8*****b-p-a7*****b-p-b7*****b-p-c7*****b-p-d7*****b-p-e7*****b-p-f7*****b-p-g7*****b-p-h7*****' +
    'w-p-a2*****w-p-b2*****w-p-c2*****w-p-d2*****w-p-e2*****w-p-f2*****w-p-g2*****w-p-h2*****w-r-a1*****' +
    'w-n-b1*****w-b-c1*****w-q-d1*****w-k-e1*****w-b-f1*****w-n-g1*****w-r-h1*****';

function scrape960Start() {
    // a stored start that is not a 960 start is not used
    const stored = () => readStartPos(key960())?.position;
    if (site === 'lichess') return stored() || DEFAULT_POSITION;
    const plies = getMoveRecords()?.length || 0;
    forget960OnNewGame(plies);
    if (!plies) capture960Start();
    return chess960Start(puzBoard(stored())) || seen960Start || DEFAULT_POSITION;
}

// The side to move a chess.com /analysis position was SET UP with ('w' / 'b'), or null: Set Up Position
// leaves it in no URL and no DOM (a Black-to-move FEN was analysed for White, its best move illegal).
// It outranks the URL's ?fen=, which is only what the page opened with.
// The worker reads the page board's FEN header; the answer is cached and refreshed at most every
// CC_SETUP_POLL_MS, so the first scrape after a new setup can still say White for one poll.
// An SPA hop (to another /analysis board too) forgets the reading: the navigate hook marks it as it
// happens, because the reads below run only on scrapes that reach the turn fallback (a page with a
// last-move highlight never calls them). Only the newest ask's reply counts, so an answer for a board we
// left, or one overtaken by a later ask, is dropped. An ask that never answers (a frozen tab) stops
// blocking after CC_SETUP_ASK_MS.
const CC_SETUP_POLL_MS = 1500, CC_SETUP_ASK_MS = 5000;
let cc_setup_turn = null, cc_setup_at = 0, cc_setup_asked = 0, cc_setup_path = '', cc_setup_seq = 0;
function ccSetupOnNavigate(e) {
    try { if (new URL(e.destination.url).pathname !== location.pathname) cc_setup_path = ''; } catch (err) { cc_setup_path = ''; }
}
try { self.navigation?.addEventListener('navigate', ccSetupOnNavigate); } catch (e) { /* no Navigation API: the read-time path check still runs */ }
function chesscomSetupTurn() {
    const path = location.pathname;
    if (path !== cc_setup_path) { cc_setup_path = path; cc_setup_turn = null; cc_setup_at = 0; cc_setup_asked = 0; cc_setup_seq++; }
    if (!/^\/analysis(\/|$)/.test(path)) return null;
    const now = Date.now();
    if (now - cc_setup_asked >= CC_SETUP_ASK_MS && now - cc_setup_at >= CC_SETUP_POLL_MS) {
        cc_setup_asked = now;
        const seq = ++cc_setup_seq;
        try {
            chrome.runtime.sendMessage({ccStartFen: true}, (res) => {
                void chrome.runtime.lastError;
                if (seq !== cc_setup_seq) return;   // a hop or a newer ask since: this answer is stale
                cc_setup_asked = 0;
                cc_setup_at = Date.now();
                if (!res || res.error) return;   // keep the last answer: a hiccup is not a new setup
                const t = String(res.fen || '').trim().split(/\s+/)[1];
                cc_setup_turn = (t === 'w' || t === 'b') ? t : null;
            });
        } catch (e) { cc_setup_asked = 0; }   // worker asleep: the next scrape retries
    }
    return cc_setup_turn;
}

// The side to move of the `?fen=` a chess.com page was opened with ('w' / 'b'), or null without one.
function chesscomUrlFenTurn() {
    try {
        const t = (new URLSearchParams(location.search).get('fen') || '').trim().split(/\s+/)[1];
        return (t === 'w' || t === 'b') ? t : null;
    } catch (e) { return null; }
}

function loadStartPosCache() {
    const cache = new LRU(10);
    // the value may have been migrated from the site's localStorage: anything but an array is dropped
    const v = siteValues?.cache;
    const entries = Array.isArray(v) ? [...v] : [];
    for (const entry of entries.reverse()) {
        if (entry && typeof entry === 'object') cache.set(entry.key, entry.value);
    }
    return cache;
}

function saveStartPosCache() {
    saveSiteValue('cache', startPosCache.toJSON());
}

// The key a custom start is filed under. Lichess: path + search (the hash follows the ply), and an
// analysis board's first path, since it rewrites its path as you play. Elsewhere only a page naming
// ONE game gets a key (chess.com hosts game after game on /play/online, and a 960 game replayed from
// a previous game's start); null = nothing filed or read. Game paths as recorded: /game/<id>,
// /game/live/<id>, /variants/<slug>/game/<id>.
let analysisStartKey = null;
const ONE_GAME_PATH = /\/game\/(?:[a-z]+\/)?[\w-]*\d[\w-]*(?:\/|$)/i;
function startPosKey() {
    if (site !== 'lichess') return ONE_GAME_PATH.test(location.pathname) ? location.href : null;
    const here = location.pathname + location.search;
    if (location.pathname.startsWith('/analysis')) return (analysisStartKey ||= here);
    return here;
}

// Chess960 off lichess: at move 0 the board IS the start, so read it there and keep it under the
// page's key and in this document (chess.com can change the URL once the game begins). Only a real
// 960 start is kept: an empty move list is not "no move played" (a premove is drawn on its square,
// and the list can lag), and any first move breaks the shape test, so the last good capture stays.
let seen960Start = null;
function capture960Start() {
    let board;
    try {   // throws while still animating: the next scrape retries
        board = isChesscomVariants() ? variants960Board() : puzBoard(scrapePositionPuz());
    } catch (e) { return; }
    const start = chess960Start(board);
    if (!start || start === seen960Start) return;
    seen960Start = start;   // position 518 included: it IS this game's start
    writeStartPos(key960(), {position: start, timestamp: Date.now()});
}

// The capture belongs to one game (chess.com moves between games without a page load):
//  - dropped once the page leaves the game page it was last used on (lobby -> game page keeps it);
//  - dropped when a list that held moves reads empty and the board is not the same game
//    (boardFrom960Start): a missed move 0 then gets no start rather than a wrong one. An aborted
//    move-0 game followed by a missed move 0 still falls back to the older capture.
//
//  - on lobby -> game page, a held start that passes the shape test is filed under the game page's
//    key, unless a real 960 start is already filed there (read on that page at move 0).
let seen960Page;   // the one-game path at the last 960 scrape; null = a page naming no game
let seen960Plies = 0;   // the move list's length at the last 960 scrape
//  - chess.com can show the next game's board before the URL leaves the previous /game/<id>: once
//    the board shows a new game, that page's key is unused until the page changes, so the filed
//    start is neither read for the new game nor overwritten.
let stale960Page = null;
function key960() { return stale960Page != null ? null : startPosKey(); }
function forget960OnNewGame(plies) {
    const m = ONE_GAME_PATH.exec(location.pathname);
    const page = m ? location.pathname.slice(0, m.index + m[0].length).replace(/\/$/, '') : null;
    if (page !== stale960Page) stale960Page = null;
    if (seen960Plies > 0 && plies === 0) {
        const same = boardFrom960Start(chess960Start(puzBoard(readStartPos(key960())?.position)) || seen960Start);
        if (!same) seen960Start = null;
        if (same === false && page != null) stale960Page = page;
    }
    if (seen960Page === null && page != null && chess960Start(puzBoard(seen960Start))
        && !chess960Start(puzBoard(readStartPos(startPosKey())?.position))) {
        writeStartPos(startPosKey(), {position: seen960Start, timestamp: Date.now()});
    }
    if (seen960Page != null && page !== seen960Page) seen960Start = null;
    seen960Page = page;
    seen960Plies = plies;
}

// One empty read is not a new game by itself (the list re-mounts on the lobby -> game page change),
// so the board has the last word: true = still the game `start` began. A capture means play went on
// (a new array holds 32 pieces). With 32, two 960 starts differ on at least four home squares; a
// game's first plies, a premove or a lagging list at most three. null = nothing to compare (not the
// same game, but no proof of a new one). An uncaptured game three plies in, read empty once, still
// loses its start.
function boardFrom960Start(start) {
    const home = puzBoard(start);
    let board;
    try { board = isChesscomVariants() ? variants960Board() : puzBoard(scrapePositionPuz()); } catch (e) { return null; }
    if (!home || !board) return null;
    if (Object.keys(board).length < 32) return true;
    let off = 0;
    for (const sq in home) if (board[sq] !== home[sq]) off++;
    return off < 4;
}

// a scraped piece string ("w*****b-r-a8*****...") -> {square: 'K'|'p'|...}, or null; other tokens dropped
function puzBoard(str) {
    if (!str) return null;
    const board = {};
    for (const t of String(str).split('*****').slice(1)) {
        const m = /^([wb])-([pnbrqk])-([a-h][1-8])$/.exec(t);
        if (!m) continue;
        if (board[m[3]]) return null;   // two pieces on one square: not a board
        board[m[3]] = (m[1] === 'w') ? m[2].toUpperCase() : m[2];
    }
    return board;
}

// Move 0 of a lichess From-Position game: no move list yet, so the piece scrape lost the stated
// side to move, castling, counters and ep square. Returns the page-STATED start while the board holds
// exactly its pieces, else null.
function statedStartOnBoard(scraped) {
    const entry = readStartPos(startPosKey());
    if (!entry?.stated || !scraped) return null;
    const a = puzBoard(scraped), b = puzBoard(entry.position);
    if (!a || !b || Object.keys(a).length !== Object.keys(b).length) return null;
    return Object.keys(a).every(sq => a[sq] === b[sq]) ? entry.position : null;
}

// {square: piece} -> the start in DEFAULT_POSITION's token order and turn, or null when not a Chess960
// start (32 pieces, full mirrored back ranks of K Q 2R 2B 2N, bishops on opposite colours, king between
// the rooks). The fixed order makes position 518 equal DEFAULT_POSITION.
function chess960Start(board) {
    if (!board || Object.keys(board).length !== 32) return null;
    let back = '';
    for (const f of 'abcdefgh') {
        const w = board[f + '1'];
        if (board[f + '2'] !== 'P' || board[f + '7'] !== 'p' || !/^[RNBQK]$/.test(w || '')
            || board[f + '8'] !== w.toLowerCase()) return null;
        back += w;
    }
    const n = c => back.split(c).length - 1;
    if (n('K') !== 1 || n('Q') !== 1 || n('R') !== 2 || n('B') !== 2 || n('N') !== 2) return null;
    if ((back.indexOf('B') + back.lastIndexOf('B')) % 2 === 0) return null;
    const k = back.indexOf('K');
    if (!(back.indexOf('R') < k && k < back.lastIndexOf('R'))) return null;
    let out = 'w*****';
    for (const [rank, row] of [[8, back.toLowerCase()], [7, 'pppppppp'], [2, 'PPPPPPPP'], [1, back]]) {
        for (let i = 0; i < 8; i++) {
            const pc = row[i];
            out += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${'abcdefgh'[i]}${rank}*****`;
        }
    }
    return out;
}

// Both can run before determineStartPosition loaded the cache: an empty LRU then, not a TypeError.
// Reads do not persist LRU recency (a 10-entry LRU does not need it).
function readStartPos(url) {
    if (url == null) return undefined;   // a page with no key of its own (startPosKey)
    if (!startPosCache) startPosCache = new LRU(10);
    return startPosCache.get(url);
}

function writeStartPos(url, startPos) {
    if (url == null) return;
    if (!startPosCache) startPosCache = new LRU(10);
    startPosCache.set(url, startPos);
    saveStartPosCache();
}

async function determineStartPosition() {
    await loadSiteValues();
    startPosCache = loadStartPosCache();
    if (site !== 'lichess') return;   // only lichess has From-Position games, whose start is filed
    // scrape the position when the board and pieces are present
    let retryCount = 0;
    const found = () => {
        if (!getBoard() || !getPieces()?.length) return false;
        clearInterval(intervalId);
        onPositionLoad();
        return true;
    };
    let intervalId = setInterval(() => {
        if (found()) return;
        if (++retryCount >= 100) {
            // Single-page apps: a game started from the lobby never reloads the document, so after 10 s
            // keep looking once a second (getBoard() measured 0.3-1.3us). Once per document: found()
            // clears it and nothing re-arms it, so a later SPA From-Position game is not cached here.
            console.debug('Mephisto: no chess board yet -- watching for one');
            clearInterval(intervalId);
            intervalId = setInterval(found, 1000);
        }
    }, 100);
}

// A From-Position game reloaded past move 0 cannot have its start scraped off the board, but the
// page still states it: read that, in scrapePositionPuz's piece-string form, or null.
const FEN_RE = /^([rnbqkpRNBQKP1-8]+\/){7}[rnbqkpRNBQKP1-8]+ [wb] /;

function fenToPuzString(fen) {
    const [placement, turn, castle, ep, half, full] = fen.trim().split(/\s+/);
    let out = `${turn}*****`;
    const rows = placement.split('/');
    if (rows.length !== 8) return null;
    for (let r = 0; r < 8; r++) {
        let file = 0;
        for (const ch of rows[r]) {
            if (ch >= '1' && ch <= '8') { file += ch.charCodeAt(0) - 48; continue; }
            const sq = String.fromCharCode(97 + file) + (8 - r);
            out += `${ch === ch.toUpperCase() ? 'w' : 'b'}-${ch.toLowerCase()}-${sq}*****`;
            file++;
        }
        if (file !== 8) return null;
    }
    // Castling rights ride as a `cr-` token (else the panel grants every right the board could back,
    // which the tablebase refuses). The standard start keeps its plain form, compared to DEFAULT_POSITION.
    if (castle && /^(-|[KQkqA-Ha-h]{1,4})$/.test(castle) && out !== DEFAULT_POSITION) out += `cr-${castle}*****`;
    // The ep square rides as the `lm-` token of the double push that made it (f6 -> lm-f7f5); without
    // it the SAN replay after an ep capture is illegal. Rank 6 only with White to move, rank 3 with Black.
    if (/^[a-h][36]$/.test(ep || '') && (ep[1] === '6') === (turn === 'w')) {
        out += (ep[1] === '6') ? `lm-${ep[0]}7${ep[0]}5*****` : `lm-${ep[0]}2${ep[0]}4*****`;
    }
    // Move counters ride as `mc-<halfmove>-<fullmove>`; "0 1" is the panel's default, so it is left off.
    if (/^\d+$/.test(half || '') && /^[1-9]\d*$/.test(full || '') && `${half} ${full}` !== '0 1') out += `mc-${half}-${full}*****`;
    return out;
}

// lichess states an analysis board's start in the URL: /analysis[/<variant>]/<FEN, _ for spaces> or
// ?fen=<FEN>. There it is the ONLY copy (no round JSON, no editor link).
function lichessUrlFen() {
    const q = (new URLSearchParams(location.search).get('fen') || '').replace(/_/g, ' ').trim();
    if (q) return q;
    const m = decodeURIComponent(location.pathname)
        .match(/(?:^|\/)((?:[1-8pnbrqkPNBRQK]{1,8}\/){7}[1-8pnbrqkPNBRQK]{1,8}_[wb](?:_[^/?#]*)?)$/);
    return m ? m[1].replace(/_/g, ' ').trim() : null;
}

// lichess ships the starting FEN in the page (initialFen): read from the raw HTML so a markup
// reshuffle does not break it, and validated hard, since a wrong start corrupts every later scrape.
function readInitialFenFromPage() {
    try {
        // The URL first: an analysis board has nothing else, and where both exist they agree.
        const urlFen = lichessUrlFen();
        const html = urlFen ? '' : document.documentElement.innerHTML;
        // vs-AI From-Position pages ship no round JSON: the editor link's href is the one copy, TURN
        // INCLUDED (the piece-scrape fallback cannot see the turn).
        const m = urlFen ? [null, urlFen]
            : html.match(/"initialFen"\s*:\s*"([^"]+)"/) || html.match(/\/editor\?fen=([^"&#]+)/);
        if (!m) return null;
        const fen = decodeURIComponent(m[1]).replace(/\\\//g, '/').replace(/_/g, ' ').trim();
        if (fen === 'startpos' || !FEN_RE.test(fen)) return null;
        new Chess('chess', fen); // throws on anything chess.js can't read
        return fenToPuzString(fen);
    } catch (e) {
        return null;
    }
}

// chess.com /practice/custom ships the start as a URL parameter: validated as hard, memoized because
// this runs on every scrape.
let cc_practice_memo; // scoped to one DRILL, not one page load -- see the navigate hook below
let cc_practice_navigated = false;  // an SPA hop happened: the navigation-timing URL is stale now
let cc_practice_navFen = null;      // the fen the SPA hop's URL carried, if any
let cc_practice_seq = 0;            // bumped per SPA hop, so a page-board answer for the last drill is dropped
// chess.com never reloads between drills, so the memo is reset on each SPA hop (a page-load memo
// replayed drill B from drill A's start). The page's own replaceState strip of the query arrives as
// a 'replace' and must NOT reset the memo that query just produced.
try {
    self.navigation?.addEventListener('navigate', (e) => {
        if (e.navigationType === 'replace') return;
        try {
            const u = new URL(e.destination.url);
            cc_practice_navigated = true;
            cc_practice_navFen = (u.searchParams.get('fen') || '').trim() || null;
            cc_practice_memo = undefined;   // re-resolve for the new drill
            cc_practice_asked = false;
            cc_practice_seq++;
        } catch (err) { /* an opaque destination; the page-object fallback still answers */ }
    });
} catch (e) { /* Navigation API unavailable: behaviour is what it was before the fix */ }
let cc_practice_asked = false; // the page-object fallback is requested ONCE, answered async
function ccPracticeCustomStart() {
    if (!/\/practice\/custom/.test(location.pathname)) return null;
    if (cc_practice_memo === undefined) {
        cc_practice_memo = null;
        try {
            let search = location.search;
            // the page strips its query with replaceState right after load, but the original URL
            // survives in the navigation timing entry; after an SPA hop that entry is the WRONG drill,
            // so it is read only for the original document (a hop's own fen was captured above)
            if (!/[?&]fen=/.test(search) && cc_practice_navFen) search = `?fen=${encodeURIComponent(cc_practice_navFen)}`;
            if (!/[?&]fen=/.test(search) && !cc_practice_navigated) {
                search = new URL(performance.getEntriesByType('navigation')[0].name).search;
            }
            const fen = (new URLSearchParams(search).get('fen') || '').trim();
            if (FEN_RE.test(fen)) { new Chess('chess', fen); cc_practice_memo = fenToPuzString(fen); }
        } catch (e) { /* no fen anywhere -> the page-object fallback below */ }
    }
    // Outside the memo guard on purpose: while the answer is null this runs on EVERY scrape, so a
    // board-not-ready first answer retries. No fen in any URL (a drill set up in the page's editor, an
    // SPA hop, a reload after the strip): the page's board still has game.getHeaders().FEN in the MAIN
    // world, so the worker reads it with a one-shot injected script. This scrape says "not detected";
    // the next poll gets the memoized answer.
    if (cc_practice_memo === null && !cc_practice_asked) {
        cc_practice_asked = true;   // one request in flight; re-armed below unless it ANSWERED
        const seq = cc_practice_seq;
        try {
            chrome.runtime.sendMessage({ccPracticeFen: true}, (res) => {
                void chrome.runtime.lastError;
                // asked for the drill before a hop: its start would replay the new drill's moves
                if (seq !== cc_practice_seq) return;
                const fen = (res?.fen || '').trim();
                try {
                    if (FEN_RE.test(fen)) {
                        new Chess('chess', fen);
                        cc_practice_memo = fenToPuzString(fen);
                        console.log('Mephisto: recovered the practice drill\'s start from the page board');
                        return;
                    }
                } catch (e) { /* the page offered garbage; stay undetected rather than wrong */ }
                cc_practice_asked = false;   // board not ready yet -- the next scrape retries
            });
        } catch (e) {
            cc_practice_asked = false;       // worker asleep -- the next scrape retries
        }
    }
    return cc_practice_memo;
}

function onPositionLoad(retries = 10) {
    // Storm and Racer have no custom start: their swapped-in puzzle boards would be filed as starts
    // and push real ones out of the 10-entry start LRU.
    if (/^\/(storm|racer)(\/|$)/.test(location.pathname)) return;
    // Loaded mid-game: the board no longer shows the start, so ask the page. The only path that
    // recovers a custom start after move 0.
    if (getMoveRecords()?.length) {
        const fromPage = readInitialFenFromPage();
        if (fromPage && fromPage !== DEFAULT_POSITION && !readStartPos(startPosKey())) {
            console.log('Mephisto: recovered this game\'s custom start position from the page');
            writeStartPos(startPosKey(), {position: fromPage, timestamp: Date.now(), stated: true});
        }
        return;
    }
    // Move 0: cache a non-standard start. The page's initialFen carries the TURN, which a piece
    // scrape cannot see (a black-to-move start failed the en-prise validator on every scrape), so
    // it wins; the piece scrape is the fallback for pages without the data.
    const atStart = readInitialFenFromPage();
    if (atStart && atStart !== DEFAULT_POSITION) {
        writeStartPos(startPosKey(), {position: atStart, timestamp: Date.now(), stated: true});   // stated: see statedStartOnBoard
        return;
    }
    let position;
    try {
        position = scrapePositionPuz();
    } catch (e) {
        // still animating in: retry until the pieces settle, or the custom start is lost for the game
        if (retries > 0) setTimeout(() => onPositionLoad(retries - 1), 300);
        return;
    }
    if (position !== DEFAULT_POSITION) writeStartPos(startPosKey(), {position, timestamp: Date.now()});
}
