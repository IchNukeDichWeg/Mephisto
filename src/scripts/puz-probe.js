// Puzzle MAIN-world probe (lichess, chess.com), registered by the worker only while Puzzle Capture is on
// and only on puzzle routes. The page validates moves locally, so the answer to the puzzle on screen is
// already in the tab. PASSIVE ONLY: re-fetching /storm returns a different run (none of 137 puzzles
// matched the board), so nothing here ever issues a request. Two sources: the bootstrap JSON (lichess
// deletes the script node after reading it, hence document_start) and fetch/XHR/socket responses.
// This world has no chess.js, so it extracts SHAPES only; the isolated side checks legality and the board.
(() => {
    // Random per-load channel, no window flag, no branded event names (as in the other probes).
    const SID = 'm' + Math.random().toString(36).slice(2, 10);
    const CH = SID + 'p';
    const RDV = 'm9';
    const emit = (type, obj) => {
        try { document.dispatchEvent(new CustomEvent(type, {detail: JSON.stringify(obj)})); }
        catch (e) { /* a page that broke CustomEvent is not worth fighting */ }
    };

    // The placement, with or without the rest of the FEN; the isolated side normalises either way.
    const FEN_RE = /^([rnbqkpRNBQKP1-8]{1,8}\/){7}[rnbqkpRNBQKP1-8]{1,8}(\s+[wb]\b[^"]*)?$/;
    const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbnQRBN]?$/;
    const isRating = (k, v) => typeof v === 'number' && /^rating$/i.test(k) && v > 0 && v < 4000;

    // An array of UCI moves or one space-separated string of them; other encodings travel as `raw`.
    const asLine = (v) => {
        if (Array.isArray(v) && v.length && v.every(x => typeof x === 'string' && UCI_RE.test(x))) return v.join(' ');
        if (typeof v === 'string' && v.trim()) {
            const parts = v.trim().split(/\s+/);
            if (parts.length && parts.every(x => UCI_RE.test(x))) return parts.join(' ');
        }
        return null;
    };

    // A solution as an array of move objects (chess.com rated puzzles). Squares may be algebraic or an
    // index from a1 or from a8: every reading is a candidate, and the isolated side keeps the legal one.
    const ALG_RE = /^[a-h][1-8]$/;
    const sqFromIdx = (i, topLeft) => String.fromCharCode(97 + (i % 8))
        + (topLeft ? (8 - Math.floor(i / 8)) : (Math.floor(i / 8) + 1));

    function objLineCandidates(arr) {
        if (!Array.isArray(arr) || !arr.length || arr.length > 60) return [];
        if (!arr.every(x => x && typeof x === 'object' && !Array.isArray(x))) return [];
        const pick = (o, names) => { for (const n of names) if (o && o[n] !== undefined && o[n] !== null) return o[n]; };
        const FROM = ['from', 'fromSquare', 'src', 'f'], TO = ['to', 'toSquare', 'dst', 't'];
        // the move is the element or one level inside it ([{move: {from, to}, moveClassification}])
        const inner = (o) => {
            if (pick(o, FROM) !== undefined && pick(o, TO) !== undefined) return o;
            for (const v of Object.values(o)) {
                if (v && typeof v === 'object' && !Array.isArray(v)
                    && pick(v, FROM) !== undefined && pick(v, TO) !== undefined) return v;
            }
            return null;
        };
        const cells = arr.map(inner);
        if (cells.some(x => !x)) return [];
        const froms = cells.map(o => pick(o, FROM));
        const tos = cells.map(o => pick(o, TO));
        // any key that mentions promotion (chess.com: promotionPieceType 'PROMOTION_PIECE_TYPE_QUEEN')
        const promoOf = (obj) => {
            if (!obj || typeof obj !== 'object') return undefined;
            for (const [k, v] of Object.entries(obj)) if (/promo/i.test(k) && v != null) return v;
        };
        const promos = cells.map((o, i) => {
            const p = pick(o, ['promotion', 'promo', 'p']) ?? promoOf(o)
                ?? pick(arr[i], ['promotion', 'promo']) ?? promoOf(arr[i]);
            if (typeof p !== 'string') return '';
            const u = p.toUpperCase();
            for (const [name, c] of [['QUEEN', 'q'], ['ROOK', 'r'], ['BISHOP', 'b'], ['KNIGHT', 'n']]) {
                if (u.includes(name)) return c;
            }
            return p.toLowerCase().charAt(0);
        });
        const build = (conv) => {
            const out = [];
            for (let i = 0; i < arr.length; i++) {
                const f = conv(froms[i]), t = conv(tos[i]);
                if (!f || !t) return null;
                out.push(f + t + ('qrbn'.indexOf(promos[i]) >= 0 ? promos[i] : ''));
            }
            return out.join(' ');
        };
        // "e2", "E2" and the protobuf enum "SQUARE_E2" (chess.com rated puzzles) are the same square
        const alg = (v) => {
            if (typeof v !== 'string') return null;
            const t = v.trim();
            if (ALG_RE.test(t)) return t;
            const m = /(?:^|_)([A-Ha-h])([1-8])$/.exec(t);
            return m ? (m[1].toLowerCase() + m[2]) : null;
        };
        const idx = (topLeft) => (v) => {
            const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v) ? +v : null);
            return (n !== null && n >= 0 && n < 64) ? sqFromIdx(n, topLeft) : null;
        };
        return [...new Set([build(alg), build(idx(false)), build(idx(true))].filter(Boolean))];
    }

    // Collect every object that carries both a position and a line, whatever the fields are called.
    function harvest(node, out, depth) {
        if (!node || depth > 8 || out.length >= 400) return;
        if (Array.isArray(node)) {
            for (const v of node) harvest(v, out, depth + 1);
            return;
        }
        if (typeof node !== 'object') return;
        let fen = null, line = null, alts = null, raw = null, id = null, rating = null;
        for (const [k, v] of Object.entries(node)) {
            if (isRating(k, v)) rating = v;
            if (typeof v === 'string' && FEN_RE.test(v.trim())) fen = fen || v.trim();
            else if (!line && !alts && !/last|prev/i.test(k)) {   // the move that led here is not the solution
                line = asLine(v);
                if (!line) {
                    const objs = objLineCandidates(v);
                    if (objs.length) alts = objs;
                    // an encoding this world cannot read (chess.com TCN) travels whole, with its key
                    else if (!raw && /sol|line|move|tcn/i.test(k) && (typeof v === 'string' || Array.isArray(v))) {
                        let s;
                        try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { s = String(v); }
                        if (s && s.length <= 4000) raw = {key: k, value: s};
                    }
                }
            }
            if (!id && /^(id|puzzleId)$/i.test(k) && (typeof v === 'string' || typeof v === 'number')) id = String(v);
        }
        if (fen && (line || alts || raw)) out.push({fen, line, alts, raw, id, rating});
        for (const v of Object.values(node)) harvest(v, out, depth + 1);
    }

    // No FEN is the normal case: lichess ships the game's moves (`game.pgn`) and the solution
    // (`puzzle.solution`) in sibling objects. Every pgn is paired with every line; the isolated side
    // keeps only a pairing that replays legally.
    const SAN_RE = /^(?:O-O(?:-O)?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h](?:x[a-h])?[1-8](?:=[QRBN])?)[+#]?$/;
    const asSan = (v) => {
        if (typeof v !== 'string' || v.indexOf('/') >= 0) return null;
        const parts = v.trim().split(/\s+/).filter(Boolean);
        if (parts.length < 2 || parts.length > 400) return null;
        return parts.every(t => SAN_RE.test(t)) ? parts.join(' ') : null;
    };

    // A one-move string needs a solution-like key: a lichess user named "e2e4" is not a line.
    const sanLine = (k, v) => Array.isArray(v) ? asLine(v)
        : typeof v !== 'string' ? null
        : (/\s/.test(v.trim()) || /sol|line|move/i.test(k)) ? asLine(v) : null;

    function harvestSan(node, sans, lines, plies, ratings, depth) {
        if (!node || depth > 8) return;
        if (Array.isArray(node)) {
            const l = asLine(node);
            if (l && lines.length < 20) lines.push(l);
            for (const v of node) harvestSan(v, sans, lines, plies, ratings, depth + 1);
            return;
        }
        if (typeof node !== 'object') return;
        // A rating beside the solution line is the puzzle's and goes first; lichess's `game.players`
        // ratings come earlier in the walk.
        let nodeRating = null, nodeHasLine = false;
        for (const [k, v] of Object.entries(node)) {
            if (isRating(k, v)) nodeRating = v;
            if (sanLine(k, v)) nodeHasLine = true;
        }
        if (nodeRating != null) {
            if (nodeHasLine) ratings.unshift(nodeRating); else ratings.push(nodeRating);
        }
        for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string') {   // an array adds its own line, above
                const s = asSan(v);
                if (s && sans.length < 20) sans.push(s);
                const l = sanLine(k, v);
                if (l && lines.length < 20) lines.push(l);
            } else if (typeof v === 'number' && /ply/i.test(k) && v >= 0 && v < 1000) {
                plies.push(v);
            }
            harvestSan(v, sans, lines, plies, ratings, depth + 1);
        }
    }

    // A payload-wide rating for a capture without its own (chess.com: puzzleStats.ratings[]). The site
    // shows the BOOSTED one (puzzle #2752375: page 250, STANDARD_RATING 200), so boosted, then standard,
    // then a lone value; several different ones with nothing to choose between attach none.
    function payloadRating(node, acc, depth) {
        if (!node || depth > 8) return;
        if (Array.isArray(node)) { for (const v of node) payloadRating(v, acc, depth + 1); return; }
        if (typeof node !== 'object') return;
        let r = null, standard = false, boosted = false;
        for (const [k, v] of Object.entries(node)) {
            if (isRating(k, v)) r = v;
            if (typeof v === 'string' && /type/i.test(k)) {
                if (/boost/i.test(v)) boosted = true;
                else if (/standard/i.test(v)) standard = true;
            }
        }
        if (r != null) {
            acc.vals.add(r);
            if (boosted && acc.boost == null) acc.boost = r;
            if (standard && acc.std == null) acc.std = r;
        }
        for (const v of Object.values(node)) payloadRating(v, acc, depth + 1);
    }

    // Buffered: the bootstrap capture happens before the content script exists. Replayed on request, which
    // comes from a listener that has just learned the channel: once the announcing ends, nobody new can.
    const buf = [];
    let reachable = true;
    const keys = new Set();
    const send = (found, where) => {
        const fresh = [];
        for (const f of found) {
            const k = (f.fen || f.pgn || '') + '|' + (f.line || f.alts?.join() || f.raw?.value || '');
            if (keys.has(k)) continue;
            keys.add(k);
            const rec = {...f, where};
            if (reachable) buf.push(rec);
            fresh.push(rec);
        }
        if (buf.length > 600) buf.splice(0, buf.length - 600);
        if (fresh.length) emit(CH, {found: fresh});
    };
    // Bodies the worker read over the debugger, injected into this world on our own channel: an
    // isolated->main CustomEvent arrives with `detail: null` (measured).
    document.addEventListener(SID + 'c', (e) => {
        try { scan(String(e.detail || ''), 'cdp'); } catch (err) { /* */ }
    });

    document.addEventListener(SID + 'r', () => {
        if (buf.length) emit(CH, {found: buf});
    });

    // Cheap pre-filter on the raw text; allows escaped slashes (chess.com Puzzle Rush "1k4rr\/1pp5\/") and
    // empty ranks beside each other ("8/8/4k3/..."): every position FEN_RE takes has to pass.
    const RANKS_RE = /(?:[rnbqkp1-8]{1,8}\\?\/){7}[rnbqkp1-8]/i;
    const KEYS = '(?:solution|line|moves|tcn[a-z]*|fen\\d?|initialfen)', KEY_RE = new RegExp(`^${KEYS}$`, 'i'), KEY_TEXT_RE = new RegExp(`"${KEYS}"\\s*:`, 'i');
    const looksInteresting = (t) => RANKS_RE.test(t) || KEY_TEXT_RE.test(t);
    // ...and the same on a parsed answer, up to the first sign: the full walk splits every text in it
    const mayHold = (v, depth = 0) => typeof v === 'string' ? RANKS_RE.test(v)
        : !v || typeof v !== 'object' || depth > 8 ? false
        : Array.isArray(v) ? v.some(x => mayHold(x, depth + 1))
        : Object.entries(v).some(([k, x]) => KEY_RE.test(k) || mayHold(x, depth + 1));

    function scan(text, where) {
        if (typeof text !== 'string' || text.length < 40 || text.length > 4e6) return;
        if (!looksInteresting(text)) return;
        let data;
        try { data = JSON.parse(text); } catch (e) { return; }
        scanData(data, where);
    }

    function scanData(data, where) {
        if (!data || typeof data !== 'object') return;
        const out = [];
        harvest(data, out, 0);
        if (out.length && out.some(o => o.rating == null)) {
            const acc = {boost: null, std: null, vals: new Set()};
            payloadRating(data, acc, 0);
            const fb = acc.boost != null ? acc.boost
                : acc.std != null ? acc.std
                : acc.vals.size === 1 ? [...acc.vals][0] : null;
            if (fb != null) for (const o of out) { if (o.rating == null) o.rating = fb; }
        }
        if (!out.some(o => o.line)) {
            const sans = [], lines = [], plies = [], ratings = [];
            harvestSan(data, sans, lines, plies, ratings, 0);
            for (const pgn of sans) {
                for (const line of lines) out.push({pgn, line, ply: plies[0] ?? null, rating: ratings[0] ?? null});
            }
        }
        send(out, where);
    }

    // Source 1: the bootstrap JSON script nodes, watched for as they appear.
    const seen = new WeakMap();   // script -> length of the text that was read
    const readScript = (el) => {
        if (!el || el.tagName !== 'SCRIPT') return;
        const t = (el.type || '').toLowerCase();
        if (t && !/json/.test(t)) return;
        const text = el.textContent;
        if (seen.get(el) === text.length) return;
        seen.set(el, text.length);
        scan(text, 'page');
    };
    // Observe `document`: at document_start documentElement is often null, and observe(null) throws.
    // It stays for the life of the page: the next puzzle can arrive in a script node too.
    new MutationObserver((recs) => {
        for (const r of recs) for (const n of r.addedNodes) readScript(n);
    }).observe(document, {childList: true, subtree: true});
    // A node can be inserted before its text; one that has grown is re-read at these two points.
    const sweep = () => { for (const s of document.querySelectorAll('script')) readScript(s); };
    document.addEventListener('readystatechange', sweep);
    document.addEventListener('DOMContentLoaded', sweep);

    // Source 2: fetch responses, read from a clone so the page keeps its own body.
    try {
        const origFetch = window.fetch;
        // the original text(), before 2b patches it, or every body is scanned twice
        const RT = window.Response?.prototype;
        const origBodyText = RT && typeof RT.text === 'function' ? RT.text : null;
        window.fetch = function (...args) {
            const p = origFetch.apply(this, args);
            try {
                p.then(res => {
                    try {
                        const ct = res.headers.get('content-type') || '';
                        if (!/json/i.test(ct)) return;
                        const cl = res.clone();
                        (origBodyText ? origBodyText.call(cl) : cl.text()).then(t => scan(t, 'fetch'), () => {});
                    } catch (e) { /* */ }
                }, () => {});
            } catch (e) { /* */ }
            return p;
        };
    } catch (e) { /* */ }

    // Source 2b: the body readers. chess.com grabs fetch before this installs (measured: our wrapper
    // saw nothing of a 16KB /challenge/puzzles), but Response methods are looked up at call time.
    try {
        const RP = window.Response?.prototype;
        const tapBody = (name, onBody) => {
            if (!RP || typeof RP[name] !== 'function') return;
            const orig = RP[name];
            RP[name] = function () {
                const pr = orig.apply(this, arguments);
                try { pr.then(v => { try { onBody(v); } catch (e) { /* */ } }, () => {}); }
                catch (e) { /* */ }
                return pr;
            };
        };
        tapBody('json', o => { if (mayHold(o)) scanData(o, 'res.json'); });
        tapBody('text', t => scan(t, 'res.text'));
    } catch (e) { /* */ }

    // Source 3: text frames of the socket (chess.com pushes Puzzle Rush over pubsub; measured seen=0
    // without it). Binary protobuf frames are not guessed at.
    try {
        const OrigWS = window.WebSocket;
        if (typeof OrigWS === 'function') {
            const Patched = function (...args) {
                // construct for the real new.target, so a page's `class X extends WebSocket` keeps X
                const ws = (new.target && new.target !== Patched)
                    ? Reflect.construct(OrigWS, args, new.target) : new OrigWS(...args);
                try {
                    ws.addEventListener('message', (ev) => {
                        try { if (typeof ev.data === 'string') scan(ev.data, 'ws'); } catch (e) { /* */ }
                    });
                } catch (e) { /* */ }
                return ws;
            };
            Patched.prototype = OrigWS.prototype;
            for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
                try { Patched[k] = OrigWS[k]; } catch (e) { /* */ }
            }
            window.WebSocket = Patched;
        }
    } catch (e) { /* */ }

    try {
        const XP = XMLHttpRequest.prototype;
        const origOpen = XP.open;
        XP.open = function (...args) {
            try {
                this.addEventListener('load', () => {
                    try {
                        if (this.responseType && this.responseType !== 'text' && this.responseType !== 'json') return;
                        const body = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
                        scan(body, 'xhr');
                    } catch (e) { /* */ }
                });
            } catch (e) { /* */ }
            return origOpen.apply(this, args);
        };
    } catch (e) { /* */ }

    // Announce repeatedly: at document_start the content script does not exist yet.
    const announce = () => emit(RDV, {s: SID, t: 'puz'});
    announce();
    document.addEventListener('DOMContentLoaded', announce);
    // For the full ~20s, not until the first ack: another listener can answer first (seen live). A slow page
    // loads after that; the buffer ends with the later of the two.
    let tries = 0, waits = 2;
    const over = () => { if (!--waits) { reachable = false; buf.length = 0; } };
    window.addEventListener('load', () => { announce(); over(); });
    const beat = setInterval(() => { if (++tries > 40) { clearInterval(beat); over(); } else announce(); }, 500);
})();
