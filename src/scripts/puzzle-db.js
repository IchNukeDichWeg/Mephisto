// Lichess and chess.com puzzle databases -> IndexedDB, so Puzzle Mode plays the KNOWN solution. Shared
// by the options page (<script>) and the service worker (importScripts) so both use ONE key format.
// Not shipped (~1 GB): the user imports the DECOMPRESSED .csv, as browsers cannot decompress zstd.
// Only the solution and rating are kept; the other columns would be ~4x the disk for no lookup.
(function (root) {
'use strict';

const DB_NAME = 'mephisto-puzzles';
// ONE STORE PER PUBLISHER: a lichess position never matches on chess.com, so a pooled 6.6M-record
// store would cost disk reads that cannot hit, and Remove can drop one database alone.
const STORE = 'p';           // lichess (the original name, so existing imports survive)
const STORE_CC = 'c';        // chess.com
const STORES = {li: STORE, cc: STORE_CC};
const DB_VERSION = 2;
const BATCH = 20000; // records per transaction -- see importCsv

const settle = (req) => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
});

// A failed commit (disk full) or a force-closed connection fires ONLY 'abort': without onabort an
// import hung with its buttons disabled.
const committed = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
});

const chomp = (s) => (s.endsWith('\r') ? s.slice(0, -1) : s);

function open() {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        if (!db.objectStoreNames.contains(STORE_CC)) db.createObjectStore(STORE_CC);
    };
    return settle(req);
}

// PLACEMENT + SIDE TO MOVE only: a scraped puzzle FEN infers castling and en passant and often has
// wrong counters, so the full FEN would miss on the same position.
function keyOf(fen) {
    const parts = String(fen).split(' ');
    return `${parts[0]} ${parts[1] || 'w'}`;
}

// Squares 0 = a8 .. 63 = h1 (FEN order). Not chess.js: this runs six million times per import on moves
// already known legal, so it only handles promotion, castling and en passant.
const sqIndex = (sq) => (8 - Number(sq[1])) * 8 + (sq.charCodeAt(0) - 97);

function expand(placement) {
    const b = [];
    for (const ch of placement) {
        if (ch === '/') continue;
        if (ch >= '1' && ch <= '8') { for (let i = Number(ch); i > 0; i--) b.push(''); }
        else b.push(ch);
    }
    return b;
}

function compact(b) {
    let out = '';
    for (let r = 0; r < 8; r++) {
        let run = 0;
        for (let f = 0; f < 8; f++) {
            const p = b[r * 8 + f];
            if (p) { if (run) { out += run; run = 0; } out += p; }
            else run++;
        }
        if (run) out += run;
        if (r < 7) out += '/';
    }
    return out;
}

function applyUci(placement, uci) {
    if (!/^[a-h][1-8][a-h][1-8][qrbnQRBN]?$/.test(uci || '')) return null;
    const b = expand(placement);
    if (b.length !== 64) return null;
    const from = sqIndex(uci.slice(0, 2));
    const to = sqIndex(uci.slice(2, 4));
    const piece = b[from];
    if (!piece) return null; // the move doesn't belong to this position
    const white = piece === piece.toUpperCase();
    b[from] = '';
    // En passant: a pawn that changes file onto an EMPTY square took the pawn beside it.
    if ((piece === 'P' || piece === 'p') && !b[to] && (from % 8) !== (to % 8)) {
        b[from - (from % 8) + (to % 8)] = '';
    }
    b[to] = uci[4] ? (white ? uci[4].toUpperCase() : uci[4].toLowerCase()) : piece;
    // Castling (standard chess only): the rook comes with the king.
    if ((piece === 'K' || piece === 'k') && Math.abs((from % 8) - (to % 8)) === 2) {
        const rank = to - (to % 8);
        if (to % 8 === 6) { b[rank + 5] = b[rank + 7]; b[rank + 7] = ''; } // O-O
        else { b[rank + 3] = b[rank + 0]; b[rank + 0] = ''; }              // O-O-O
    }
    return compact(b);
}

// {s: the solution line from the position, ours first; r: the rating, only when one was given}.
function record(solution, rating) {
    const r = parseInt(rating, 10);
    return Number.isFinite(r) && r > 0 ? {s: solution, r} : {s: solution};
}

// Plays the opponent's setup move moves[0] and returns [key, record] for the position AFTER it, with
// the solution starting at moves[1]; null when there is nothing left to solve or the move does not fit.
function afterSetup(placement, stm, moves, rating) {
    if (moves.length < 2) return null;
    const after = applyUci(placement, moves[0]);
    return after ? [`${after} ${stm === 'w' ? 'b' : 'w'}`, record(moves.slice(1).join(' '), rating)] : null;
}

// lichess's FEN column is the position BEFORE the setup move Moves[0]; the solver sees the one AFTER
// it. Index the FEN column as-is and every lookup misses while the code reads correctly.
// Returns [key, {s, r}] or null. A plain split is safe: the first four columns hold no comma or quote.
function rowToRecord(line) {
    const cols = line.split(',');
    if (cols.length < 3) return null;
    const [placement, stm] = cols[1].split(' ');
    if (!placement || !stm) return null;
    return afterSetup(placement, stm, cols[2].split(' ').filter(Boolean), cols[3]);
}

// chess.com: the pgn column holds LITERAL NEWLINES inside quotes, so it needs a real CSV reader while
// lichess keeps its split('\n') fast path. Columns: fen3,id,rating,initialFen,tcnMoveList,
// colorOfUser,pgn,passRate,averageSeconds,gameLiveId,gameId
const CC_COLS = {fen3: 0, id: 1, rating: 2, initialFen: 3, tcn: 4, color: 5};

// chess.com's TCN: two characters per move. Index 0 is a1, 63 is h8: the opposite rank order to expand().
const TCN_ALPHABET =
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++=';

function tcnSquare(i) {
    return String.fromCharCode(97 + (i % 8)) + (Math.floor(i / 8) + 1);
}

// A UCI list or null. A promotion pushes the DESTINATION past 63: the excess names piece and file shift.
function tcnToUci(tcn) {
    if (typeof tcn !== 'string' || !tcn.length || tcn.length % 2) return null;
    const out = [];
    for (let i = 0; i < tcn.length; i += 2) {
        let from = TCN_ALPHABET.indexOf(tcn[i]);
        let to = TCN_ALPHABET.indexOf(tcn[i + 1]);
        if (from < 0 || to < 0) return null;
        if (from > 63) return null;          // a piece DROP (crazyhouse); not a puzzle move here
        let promo = '';
        if (to > 63) {
            promo = 'qnrbkp'[Math.floor((to - 64) / 3)] || '';
            to = from + (from < 16 ? -8 : 8) + ((to - 64) % 3) - 1;
            if (to < 0 || to > 63) return null;
        }
        out.push(tcnSquare(from) + tcnSquare(to) + promo);
    }
    return out;
}

// A daily row's SAN column -> SAN tokens, or null. Drops result tokens (876 of 6,977 rows end in one)
// and move numbers, turns '0-0' into O-O (3 rows). A variation in parentheses skips the row: the
// main line cannot be told, and a sideline would play a wrong answer.
function ccDailySans(raw) {
    if (/[()]/.test(raw)) return null;
    return raw.split(/\s+/).filter(t => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t))
        .map(t => t.replace(/^\d*\.+/, '').replace(/^0-0(-0)?(?=[+#]?$)/, (m, q) => (q ? 'O-O-O' : 'O-O')))
        .filter(Boolean);
}

// One chess.com row -> [key, {s, r}] or null. A rated tactic is BEFORE the setup move (like lichess);
// a daily- row has no setup move and no colorOfUser. So the first move is a setup move only when the
// solver is NOT the side to move; wrong here shifts every solution by a ply.
function ccRowToRecord(cols, sanToUci) {
    const fen3 = cols[CC_COLS.fen3];
    const id = cols[CC_COLS.id] || '';
    if (!fen3) return null;
    const [placement, stm] = String(fen3).trim().split(/\s+/);
    if (!placement || (stm !== 'w' && stm !== 'b')) return null;

    // Daily rows carry SAN; the importer injects sanToUci (the service worker has no chess.js).
    const raw = String(cols[CC_COLS.tcn] || '').trim();
    const daily = id.startsWith('daily-');
    const sans = daily && sanToUci ? ccDailySans(raw) : null;
    const moves = daily
        ? (sans ? sanToUci(String(cols[CC_COLS.initialFen] || fen3), sans) : null)
        : tcnToUci(raw);
    if (!moves || !moves.length) return null;

    const color = String(cols[CC_COLS.color] || '').trim().toLowerCase();
    const rating = cols[CC_COLS.rating];
    if (!color || color[0] === stm) return [`${placement} ${stm}`, record(moves.join(' '), rating)];
    return afterSetup(placement, stm, moves, rating);
}

// Streaming CSV reader: chunks in, complete records out. Handles quotes and quoted newlines.
function makeCsvReader() {
    let field = '', row = [], inQuotes = false, pendingQuote = false;
    return {
        push(chunk) {
            const done = [];
            for (const ch of chunk) {
                if (pendingQuote) {                  // saw a quote while inside quotes
                    pendingQuote = false;
                    if (ch === '"') { field += '"'; continue; }   // "" -> a literal quote
                    inQuotes = false;                            // the field ended
                }
                if (inQuotes) {
                    if (ch === '"') pendingQuote = true; else field += ch;
                    continue;
                }
                if (ch === '"' && field === '') { inQuotes = true; continue; }
                if (ch === ',') { row.push(field); field = ''; continue; }
                if (ch === '\n') { row.push(chomp(field)); done.push(row); row = []; field = ''; continue; }
                field += ch;
            }
            return done;
        },
        end() {
            if (pendingQuote) inQuotes = false;
            if (field !== '' || row.length) { row.push(field); const r = row; row = []; field = ''; return [r]; }
            return [];
        },
    };
}

// Streamed (~1 GB file), written in batches, each AWAITED before the next chunk is parsed: six million
// queued put()s fill a gigabyte of heap. onProgress({rows, kept, bytes, size}) runs per batch.
async function importCsv(file, onProgress, opts = {}) {
    const db = await open();
    try {
        keepTotals(false);
        // NOT cleared first: the key is the position, so a re-import overwrites, and a run that fails
        // at minute twenty (of thirty) leaves a usable partial database instead of none.
        // Raw bytes are counted BEFORE decoding: file.size is the only known total for a percentage
        // and ETA (the row count is known at the end only). The pipes buffer about 2 MB ahead of the
        // parser (26% read at 13% parsed of a 16 MB test file), 0.2% of the ~1 GB lichess file.
        let bytes = 0;
        const counter = new TransformStream({transform(chunk, ctl) { bytes += chunk.byteLength; ctl.enqueue(chunk); }});
        const reader = file.stream().pipeThrough(counter).pipeThrough(new TextDecoderStream()).getReader();
        let tail = '';
        let rows = 0, kept = 0, first = true;
        // The header decides the publisher once: non-null = chess.com, read with the CSV reader.
        let csv = null;
        let batch = [];
        const flush = async () => {
            if (!batch.length) return;
            const pending = batch;
            batch = [];
            const name = csv ? STORE_CC : STORE;
            const tx = db.transaction(name, 'readwrite');
            const store = tx.objectStore(name);
            for (const [k, v] of pending) store.put(v, k);
            await committed(tx);
            onProgress?.({rows, kept, bytes, size: file.size});
        };
        const add = (rec) => {
            rows++;
            if (rec) { kept++; batch.push(rec); }
        };
        const take = (line) => {
            if (!line) return;
            if (first) { // the header row, if any
                first = false;
                if (line.startsWith('PuzzleId')) return;
            }
            add(rowToRecord(line));
        };
        const takeCc = (cols) => {
            if (!cols.length || (cols.length === 1 && cols[0] === '')) return;
            add(ccRowToRecord(cols, opts.sanToUci));
        };
        for (;;) {
            const {value, done} = await reader.read();
            if (done) break;
            if (csv) { for (const cols of csv.push(value)) takeCc(cols); }
            else {
                const lines = (tail + value).split('\n');
                tail = lines.pop(); // the last piece is a partial line until the next chunk arrives
                for (let i = 0; i < lines.length; i++) {
                    const l = chomp(lines[i]);
                    // A chess.com header: the rest of this chunk is REJOINED for the CSV reader, or
                    // the first chunk's puzzles would be lost.
                    if (first && l.startsWith('fen3')) {
                        first = false;
                        csv = makeCsvReader();
                        const rest = lines.slice(i + 1).concat([tail]).join('\n');
                        tail = '';
                        for (const cols of csv.push(rest)) takeCc(cols);
                        break;
                    }
                    take(l);
                }
            }
            if (batch.length >= BATCH) await flush();
        }
        if (csv) { for (const cols of csv.end()) takeCc(cols); }
        else take(chomp(tail)); // final line, if no trailing newline
        await flush();
        onProgress?.({rows, kept, bytes, size: file.size});
        return {rows, kept, site: csv ? 'cc' : 'li'};
    } finally {
        db.close();
        keepTotals(null);
    }
}

// The stored {s, r} for one position, or null. One IndexedDB read, no network.
async function lookup(fen, site = 'li') {
    const store = STORES[site];
    if (!store) return null;          // a site with no database of its own -- ask nothing
    const db = await open();
    try {
        const v = await settle(db.transaction(store, 'readonly').objectStore(store).get(keyOf(fen)));
        if (!v) return null;
        // An import made before ratings were stored wrote a bare string.
        return typeof v === 'string' ? {s: v} : v;
    } finally {
        db.close();
    }
}

// How many positions are stored: {li, cc, total}, or one site's number. IndexedDB keeps no total and walks all six
// million keys for one, so the answer is kept until an import or a removal starts. While one runs, `false` stands
// there and no count is kept: it would be of a half-full store. After a tab closed in the middle it stays, and every
// visit counts, until the next import or removal. In localStorage: only the options page asks. The `mephisto.` in
// front keeps it out of the settings and their backup (config-store.js).
const TOTALS = 'mephisto.puzzle_totals';
function keptTotals() { try { return JSON.parse(localStorage.getItem(TOTALS)); } catch { return null; } }
function keepTotals(c) { try { localStorage.setItem(TOTALS, JSON.stringify(c)); } catch { /* counted again next time */ } }
async function count(site) {
    let c = keptTotals();
    if (!c) {
        const db = await open();
        const one = async (store) => (await settle(db.transaction(store, 'readonly').objectStore(store).count())) || 0;
        try {
            const [li, cc] = await Promise.all([one(STORE), one(STORE_CC)]);
            c = {li, cc, total: li + cc};
        } finally {
            db.close();
        }
        if (keptTotals() !== false) keepTotals(c);
    }
    return site ? c[site] : c;
}

async function clear(site) {
    const db = await open();
    // `site` omitted removes BOTH (the Remove button's meaning).
    const stores = site ? [STORES[site] || STORE] : [STORE, STORE_CC];
    try {
        keepTotals(false);
        const tx = db.transaction(stores, 'readwrite');
        for (const st of stores) tx.objectStore(st).clear();
        await committed(tx);
    } finally {
        db.close();
        keepTotals(null);
    }
}

root.PuzzleDB = {keyOf, applyUci, rowToRecord, tcnToUci, ccRowToRecord, makeCsvReader,
                 importCsv, lookup, count, clear};

})(typeof self !== 'undefined' ? self : this);
