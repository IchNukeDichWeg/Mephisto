// Logic checks: lib/ and the stores.
// Run alone with: node test/logic/lib.test.js
const {fs, vm, ROOT, ok, eq, chessWorld, declSrc, generalSource, offscreenSource, source} = require('./harness');
const {python} = require('../python');
// ---- LRU: the entries used last stay ----
{
    const c = vm.createContext({});
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/lru.js', 'utf8') + ';this.LRU = LRU;', c);
    const l = new c.LRU(3), keys = () => l.toJSON().map(e => e.key).join('');
    for (const k of ['a', 'b', 'c']) l.set(k, k.toUpperCase());
    ok('LRU: it is stored newest first, as before', JSON.stringify(l) === '[{"key":"c","value":"C"},{"key":"b","value":"B"},{"key":"a","value":"A"}]', l);
    const read = l.get('a'); l.set('d', 'D');
    ok('LRU: over the limit the entry unused for longest goes, and reading counts as use', read === 'A' && keys() === 'dac' && l.get('b') === undefined, keys());
    l.set('c', 1); l.set('e', undefined);
    ok('LRU: writing an entry again moves it up and drops none', keys() === 'ecd' && l.get('c') === 1, keys());
}
// ---- audit 3.1.328 ANALYSIS-5: Polyglot castling is translated only for a king ----
{
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/polyglot-random.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/polyglot.js', 'utf8'), c);
    const P = c.MephistoPolyglot;
    const enc = (from, to) => ((from.charCodeAt(1) - 49) << 9) | ((from.charCodeAt(0) - 97) << 6) | ((to.charCodeAt(1) - 49) << 3) | (to.charCodeAt(0) - 97);
    const book = (fen, raws) => {
        const buf = new ArrayBuffer(16 * raws.length), v = new DataView(buf);
        raws.forEach((r, i) => { v.setBigUint64(i * 16, P.polyglotKey(fen)); v.setUint16(i * 16 + 8, r); v.setUint16(i * 16 + 10, 1); });
        return buf;
    };
    const kingFen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
    const rookFen = '4k3/8/8/8/8/8/8/4R1K1 w - - 0 1';   // Re1-h1 is a rook move
    const kingBuf = book(kingFen, [enc('e1', 'h1'), enc('e1', 'a1')]), rookBuf = book(rookFen, [enc('e1', 'h1')]);
    ok('a king on e1 taking its rook is castling',
       P.bufferLookup(kingBuf, kingFen).map(e => e.uci).join() === 'e1g1,e1c1');
    ok('a rook going e1 to h1 stays Rh1, not Rg1', P.bufferLookup(rookBuf, rookFen)[0].uci === 'e1h1',
       P.bufferLookup(rookBuf, rookFen));
}
// ---- audit 3.1.331 PUZZLEDB-1: a chess.com daily row whose SAN ends in the game result is imported, not dropped ----
{
    const c = chessWorld({console}, ['src/scripts/puzzle-db.js']);
    // the importer's SAN -> UCI, as puzzle-db-ui.js builds it
    const gsrc = generalSource();
    const sanToUci = vm.runInContext('(() => { ' + declSrc(gsrc, 'sanToUci') + ' return sanToUci; })()', c);
    const fen = '2b1r2k/4q1p1/1p5p/1P5P/1N1N4/R1P2RP1/2Q2KP1/4r3 b -';
    const row = (sans) => [fen, 'daily-55', '', fen + ' - 0 1', sans, '', '', '', '', '', ''];
    const rec = (sans) => JSON.stringify(c.PuzzleDB.ccRowToRecord(row(sans), sanToUci));
    const want = JSON.stringify(['2b1r2k/4q1p1/1p5p/1P5P/1N1N4/R1P2RP1/2Q2KP1/4r3 b', {s: 'e1f1 f2f1 e7e1'}]);
    ok('PUZZLEDB-1: daily-55 as published ("Rf1+ Kxf1 Qe1# 0-1") is stored with its solution', rec('Rf1+ Kxf1 Qe1# 0-1') === want, rec('Rf1+ Kxf1 Qe1# 0-1'));
    ok('PUZZLEDB-1: ...the same with 1-0, 1/2-1/2, * and move numbers in the list', ['1-0', '1/2-1/2', '*'].every(r => rec('Rf1+ Kxf1 Qe1# ' + r) === want) && rec('1... Rf1+ 2. Kxf1 Qe1#') === want);
    ok('PUZZLEDB-1: a row with a variation in parentheses is still skipped (its main line is ambiguous)', rec('Rf1+ Kxf1 Qe1#) Qe1+') === 'null', rec('Rf1+ Kxf1 Qe1#) Qe1+'));
    ok('PUZZLEDB-1: an unplayable SAN still drops the row', rec('Rf1+ Kxf1 Qe9#') === 'null');
}
// ---- audit 3.1.331 PUZZLEDB-2: chess.js castling rooks are the back-rank rooks, not whichever rook the FEN reaches first ----
{
    const c = chessWorld();
    const castles = (fen) => new c.Chess('chess', fen).moves().filter(m => m.startsWith('O-'));
    const play = (fen, sans) => { const g = new c.Chess('chess', fen); try { for (const s of sans) g.move(s); } catch (e) { return 'threw ' + e.message; } return g.fen(); };
    ok('PUZZLEDB-2: a white rook on h4 no longer hides O-O-O with the a1 rook', JSON.stringify(castles('1k6/8/8/8/7R/8/8/R3K3 w Q')) === '["O-O-O"]', castles('1k6/8/8/8/7R/8/8/R3K3 w Q'));
    const p = play('1k2rr2/pp4p1/2pb4/5qBp/3P3R/8/PPPQNP2/R3K3 w Q - 3 27', ['O-O-O']);
    ok('PUZZLEDB-2: ...lichess puzzle 09BTb plays its setup castle e1c1', p.startsWith('1k2rr2/pp4p1/2pb4/5qBp/3P3R/8/PPPQNP2/2KR4 b - '), p);
    const b = play('4k2r/8/8/8/8/8/1r6/7K b k', ['Rb3', 'Kg1']);
    ok('PUZZLEDB-2: a black rook off rank 8 moving keeps black\'s k right', / b k - /.test(b) && castles(b).includes('O-O'), b);
    const x = play('4k2r/8/8/8/8/8/1r6/1R4K1 w k', ['Rxb2']);
    ok('PUZZLEDB-2: ...and capturing it keeps the right too', / b k - /.test(x), x);
    // K right with rooks on f1 and h1 (the a-rook wandered to f1): the castling rook is h1, so moving f1 keeps the right
    const k = play('4k3/8/8/8/8/8/8/4KR1R w K', ['Rf2', 'Kd7', 'O-O']);
    ok('PUZZLEDB-2: with two king-side rooks the outermost (h1) is the castling rook', k.startsWith('8/3k4/8/8/8/8/5R2/5RK1 b'), k);
    ok('PUZZLEDB-2: the standard start position still offers both castles once cleared', JSON.stringify(castles('r3k2r/8/8/8/8/8/8/R3K2R w KQkq')) === '["O-O","O-O-O"]', castles('r3k2r/8/8/8/8/8/8/R3K2R w KQkq'));
}
// ---- chess.js names a whole move list from ONE legal list, and every name stays what the full list gives ----
{
    const c = chessWorld();
    const real = c.Chess.prototype._moves;
    let lists = 0;
    c.Chess.prototype._moves = function (o) { lists++; return real.call(this, o); };
    const count = (f) => { lists = 0; f(); return lists; };
    const start = new c.Chess('chess');
    ok('moves({verbose: true}) makes the legal list once, not once per move', count(() => start.moves({verbose: true})) === 1, count(() => start.moves({verbose: true})));
    ok('...and twice for one square, whose names need the whole position', count(() => start.moves({verbose: true, square: 'b1'})) === 2, count(() => start.moves({verbose: true, square: 'b1'})));
    c.Chess.prototype._moves = real;
    // Nbd2 is accepted although bxc5 is forced; both knight moves are illegal then, so neither makes the other ambiguous
    const anti = new c.Chess('antichess', '4k3/8/8/2p5/1P6/5N2/8/1N2K3 w - - 0 1');
    ok('Antichess: a forced capture by a pawn keeps the knights out of each other\'s names', anti.move('Nbd2').san === 'Nd2');
    // The oracle: every name against the one made from a full legal list of its own, over seeded random games
    let seed = 7, names = 0, positions = 0, bad = null;
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor(seed / 4294967296 * n); };
    const STARTS = {
        chess: [undefined, 'n1n1k3/1P1P1P2/8/3N1N2/1N3N2/8/1p1p4/2B1K3 w - - 0 1', '8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1'],
        fischerandom: ['rkbbqnnr/pppppppp/8/8/8/8/PPPPPPPP/RKBBQNNR w HAha - 0 1', '1rk3r1/pppppppp/8/8/8/8/PPPPPPPP/1RK3R1 w KQkq - 0 1'],
        antichess: [undefined, '8/PPP4k/8/8/8/8/4Kppp/8 w - - 0 1'], atomic: [undefined], crazyhouse: [undefined],
        horde: [undefined], kingofthehill: [undefined], '3check': [undefined], racingkings: [undefined],
    };
    for (const [variant, fens] of Object.entries(STARTS)) for (const fen of fens) {
        const g = new c.Chess(variant, fen);
        const own = (m) => g._moveToSan(m, g._moves());
        for (let ply = 0; ply < 30 && !bad; ply++) {
            const ugly = g._moves(), want = ugly.map(own), got = g.moves({verbose: true});
            positions++; names += want.length;
            if (!want.length) break;
            const at = rnd(want.length), sq = got[at].from;
            if (got.map(m => m.san).join() !== want.join()) bad = [variant, g.fen(), 'moves'];
            else if (g.moves({verbose: true, square: sq}).map(m => m.san).join() !== g._moves({square: sq}).map(own).join()) bad = [variant, g.fen(), 'square ' + sq];
            else if (g.move({from: sq, to: got[at].to, promotion: got[at].promotion}).san !== want[at] || !g.undo()) bad = [variant, g.fen(), 'move ' + want[at]];
            else g.move(want[at]);
        }
        if (!bad && g.history({verbose: true}).map(m => m.san).join() !== g.history().join()) bad = [variant, g.fen(), 'history'];
    }
    ok(`every move name in ${positions} positions of nine variants is the full list's (moves, one square, move, history)`, !bad && positions > 250 && names > 5000, bad || [positions, names]);
}
// ---- how often a position was on the board: move() counts it, undo() takes it back ----
{
    const g = new (chessWorld().Chess)('chess'), round = ['Nf3', 'Nf6', 'Ng1', 'Ng8'], counts = () => JSON.stringify(g._positionCount), start = counts();
    [...round, ...round].forEach(m => g.move(m));
    const third = g.isThreefoldRepetition(); g.undo();
    const second = g.isThreefoldRepetition(); g.move('Ng8');
    const again = g.isThreefoldRepetition(); while (g.undo());
    ok('chess.js: the third time a position stands is a repetition, a take-back takes it off the count, and all moves taken back leave the first count', third && !second && again && counts() === start, [third, second, again, counts()]);
}
// ---- Atomic: an explosion that takes a castling rook or the king takes the castling right with it ----
{
    const c = chessWorld();
    // ...Bxb2 blows up the a1 rook: O-O-O stayed legal, and listing the moves put the rook back on a1
    const g = new c.Chess('atomic', 'rnbqk2r/pppp1ppp/4pn2/8/Q1P3P1/b4N2/PP1PPP1P/R3KB1R b KQkq - 0 4'), before = g.fen();
    g.move('Bxb2');
    const after = g.fen(), castles = g.moves().filter(m => m.startsWith('O-'));
    ok('Atomic: with the a1 rook blown up White keeps only the king side, and O-O-O is not offered', after.endsWith(' w Kkq - 0 5') && castles.length === 0, [after, castles]);
    ok('Atomic: ...listing the moves leaves the board as it was, and a take-back brings the right back', g.fen() === after && !!g.undo() && g.fen() === before, g.fen());
    const k = new c.Chess('atomic', 'rnbqkbnr/pppp1ppp/8/6N1/8/8/PPPPPPPP/RNBQKB1R w KQkq - 0 4');
    k.move('Nxf7');
    let listed = null; try { listed = k.moves().filter(m => m.startsWith('O-')).length; } catch (e) { listed = e.message; }
    ok('Atomic: with the king blown up the moves can still be listed, without a castling', listed === 0 && / b KQ - /.test(k.fen()), [listed, k.fen()]);
}
// ---- audit 3.1.331 PUZZLEDB-3: an import or Remove whose transaction aborts (disk full, forced close) rejects instead of hanging ----
(async () => {
    // a fake IndexedDB whose readwrite transactions run every request, then abort at commit with
    // QuotaExceededError and NO error event -- what a commit-time quota failure dispatches
    const quota = Object.assign(new Error('quota'), {name: 'QuotaExceededError'});
    const db = {objectStoreNames: {contains: () => true}, close() {},
        transaction() {
            const tx = {error: null, objectStore: () => ({put() {}, clear() {}})};
            setTimeout(() => { tx.error = quota; tx.onabort && tx.onabort({target: tx}); });
            return tx;
        }};
    const c = vm.createContext({setTimeout, console, DOMException, Error, TextDecoderStream: class {}, TransformStream: class {},
        indexedDB: {open() { const r = {result: db}; setTimeout(() => r.onsuccess && r.onsuccess()); return r; }}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/puzzle-db.js', 'utf8'), c);
    const line = '00008,r6k/pp2r2p/4Rp1Q/3p4/8/1N1P2R1/PqP2bPP/7K b - - 0 24,f2g3 e6e7 b2b1 b3c1 b1c1 h6c1,1784,77,95,9822,crushing,https://lichess.org/787zsVup/black#48,\n';
    const file = {stream() { const s = {pipeThrough: () => s, getReader() { let sent = false;
        return {read: async () => (sent ? {done: true} : (sent = true, {value: line, done: false}))}; }}; return s; }};
    // HUNG = 2000 event-loop turns with no answer, not a wall-clock limit: a synchronous stretch of
    // other suite work can outlast any timeout, and the expired timer then fires before the fake's
    // next 0 ms step even though the code would settle one turn later (red at 5 s on 28.11.2026)
    const settle = async (p) => { let out = null; p.then(() => { out = 'resolved'; }, (e) => { out = 'rejected ' + (e && e.name); });
        for (let i = 0; i < 2000 && out === null; i++) await new Promise((r) => setTimeout(r, 0));
        return out ?? 'hung'; };
    const imp = await settle(c.PuzzleDB.importCsv(file, null, {}));
    ok('PUZZLEDB-3: an import whose batch commit aborts rejects with the abort\'s error (the page shows it and re-enables its buttons)', imp === 'rejected QuotaExceededError', imp);
    const clr = await settle(c.PuzzleDB.clear('li'));
    ok('PUZZLEDB-3: ...and so does Remove', clr === 'rejected QuotaExceededError', clr);
})();
// ---- idb-kv.js: a small store's call is settled by its transaction ----
(async () => {
    let end, closed = 0, opened;
    const stored = new Map(), c = vm.createContext({indexedDB: {open: (name, version) => { const rq = {}; setTimeout(() => {
        rq.result = {close: () => { closed++; }, createObjectStore: (...a) => { opened = [name, version, ...a]; }, transaction: () => { const tx = {}; setTimeout(() => end(tx)); tx.objectStore = () => ({
            put: (v, k) => { const r = {result: k}; setTimeout(() => r.onsuccess?.()); stored.set(k, v); return r; }, get: (k) => ({result: stored.get(k)})}); return tx; }};
        rq.onupgradeneeded(); rq.onsuccess(); }); return rq; }}});
    vm.runInContext(source('src/scripts/idb-kv.js') + "\nvar db = idbStore('books', 'b', {keyPath: 'id'});", c);
    const come = (p) => p.then(v => ['ok', v], e => ['failed', e.name]);
    end = (tx) => tx.oncomplete();
    const good = [await come(c.db('readwrite', s => s.put(5, 'k'))), await come(c.db('readonly', s => s.get('k'))), await come(c.db('readwrite', () => {}))];
    // a full disk: the put succeeds, then only abort comes
    end = (tx) => setTimeout(() => { tx.error = {name: 'QuotaExceededError'}; tx.onabort(); });
    eq('a store call answers with its request\'s result once the transaction is through, and fails when the commit does', [good, await come(c.db('readwrite', s => s.put(6, 'k'))), opened, closed],
        [[['ok', 'k'], ['ok', 5], ['ok', undefined]], ['failed', 'QuotaExceededError'], ['books', 1, 'b', {keyPath: 'id'}], 4]);
})().catch(e => { fails++; console.log('FAIL idb-kv.js threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 STORES-1: a refused Re-allow ('denied') reads as "needs re-allowing", not as an empty folder ----
(async () => {
    // the REAL tb-store.js over an in-memory IndexedDB that commits on the next tick
    const mem = new Map();
    const c = vm.createContext({setTimeout, indexedDB: {open() { const req = {}; setTimeout(() => {
        req.result = {close() {}, transaction() { const tx = {}; tx.objectStore = () => ({
            put(v, k) { mem.set(k, v); return {result: k}; }, get(k) { return {result: mem.get(k)}; },
            delete(k) { mem.delete(k); return {result: undefined}; }});
            setTimeout(() => tx.oncomplete && tx.oncomplete()); return tx; }};
        req.onsuccess(); }); return req; }}});
    c.self = c;
    vm.runInContext(source('src/scripts/idb-kv.js') + source('src/scripts/tb-store.js'), c);
    const S = c.MephistoTbStore;
    const handle = (perm) => ({queryPermission: async () => perm,
        async *values() { const e = new Error('denied'); e.name = 'NotAllowedError'; throw e; }});
    const got = {};
    for (const p of ['granted', 'prompt', 'denied']) { await S.saveHandle(handle(p)); got[p] = await S.permission(); }
    await S.remove(); got.none = await S.permission();
    ok('STORES-1: a grant Chrome reports as denied comes back as prompt, so Settings offers Re-allow and the worker flags localNeedsAllow',
       got.denied === 'prompt', got);
    ok('STORES-1: ...granted, prompt and no folder are unchanged', got.granted === 'granted' && got.prompt === 'prompt' && got.none === 'missing', got);
})();
// ---- audit 3.1.331 STORES-2: macOS '._' AppleDouble twins are not counted as tables (browser inventory and host tbinfo) ----
(async () => {
    const mem = new Map();
    const c = vm.createContext({setTimeout, indexedDB: {open() { const req = {}; setTimeout(() => {
        req.result = {close() {}, transaction() { const tx = {}; tx.objectStore = () => ({
            put(v, k) { mem.set(k, v); return {result: k}; }, get(k) { return {result: mem.get(k)}; },
            delete(k) { mem.delete(k); return {result: undefined}; }});
            setTimeout(() => tx.oncomplete && tx.oncomplete()); return tx; }};
        req.onsuccess(); }); return req; }}});
    c.self = c;
    vm.runInContext(source('src/scripts/idb-kv.js') + source('src/scripts/tb-store.js'), c);
    const S = c.MephistoTbStore;
    // a 3-4-5 subset copied from a Mac onto exFAT: every file has its '._' twin
    const real = ['KQvK.rtbw', 'KRvK.rtbw', 'KQvKR.rtbw', 'KRPvKR.rtbw', 'KQvK.rtbz', 'KRPvKR.rtbz'];
    await S.saveHandle({queryPermission: async () => 'granted',
        async *values() { for (const n of real.concat(real.map(x => '._' + x))) yield {kind: 'file', name: n}; }});
    const inv = await S.inventory();
    const got = {tables: inv.tables, men: inv.men};
    ok('STORES-2: the browser inventory counts the 4 real tables only, no invented 6- and 7-man ones',
       JSON.stringify(got) === JSON.stringify({tables: 4, men: {3: 2, 4: 1, 5: 1}}), got);
    ok('STORES-2: ...the real table names are still listed for the prober', inv.names.has('KRPvKR.rtbw') && inv.names.has('KQvK.rtbz'));
    // the native host's tbinfo (Check's host route) uses the same rule
    const tmp = fs.mkdtempSync(require('os').tmpdir() + '/tbinfo-');
    try {
        for (const n of real.concat(real.map(x => '._' + x))) fs.writeFileSync(tmp + '/' + n, '');
        const out = await python('STORES-2', "print(json.dumps(lift(sys.argv[1], {'do_tbinfo'}, {'os': os})['do_tbinfo']({'path': sys.argv[2]}), sort_keys=True))",
            [ROOT + '/native-host/uci-native-host.py', tmp]);
        if (out) ok('STORES-2: the native host tbinfo counts the same 4 tables', JSON.stringify(out) === JSON.stringify({men: {3: 2, 4: 1, 5: 1}, tables: 4}), out);
    }
    finally { fs.rmSync(tmp, {recursive: true, force: true}); }
})();
// ---- audit 3.1.331 STORES-3: a book import whose transaction aborts at commit (disk full) is refused, not reported as saved ----
(async () => {
    // IndexedDB mock in Chrome's order: the request succeeds first, then the transaction commits or aborts
    const committed = new Map(); let abortNext = false;
    const c = vm.createContext({setTimeout, Blob, indexedDB: {open() { const req = {}; setTimeout(() => {
        req.result = {close() {}, transaction() { const tx = {}, pending = new Map();
            const finish = () => setTimeout(() => {
                if (abortNext) { abortNext = false; tx.error = Object.assign(new Error('disk full'), {name: 'QuotaExceededError'}); tx.onabort && tx.onabort(); }
                else { for (const [k, v] of pending) committed.set(k, v); tx.oncomplete && tx.oncomplete(); } });
            tx.objectStore = () => ({
                put(v, k) { const r = {}; pending.set(k, v); setTimeout(() => { r.result = k; r.onsuccess && r.onsuccess(); finish(); }); return r; },
                get(k) { const r = {}; setTimeout(() => { r.result = committed.get(k); r.onsuccess && r.onsuccess(); finish(); }); return r; },
                delete(k) { const r = {}; setTimeout(() => { committed.delete(k); r.onsuccess && r.onsuccess(); finish(); }); return r; }});
            return tx; }};
        req.onsuccess(); }); return req; }}});
    c.self = c;
    vm.runInContext(source('src/scripts/idb-kv.js') + source('src/scripts/book-store.js'), c);
    const B = c.MephistoBooks;
    const book = () => { const b = new ArrayBuffer(32); new DataView(b).setBigUint64(16, 5n); return b; };
    abortNext = true;
    const r = await B.save('big.bin', book()).then(x => 'resolved ' + JSON.stringify(x), e => 'rejected ' + e.name);
    ok('STORES-3: save() rejects when the commit aborts, so Settings shows the error instead of a silent no-op',
       r === 'rejected QuotaExceededError', r);
    const r2 = await B.save('book.bin', book()).then(x => x.name, e => 'rejected ' + e.name);
    const inf = await B.info();
    ok('STORES-3: ...a commit that succeeds still saves and reads back', r2 === 'book.bin' && inf && inf.name === 'book.bin' && inf.entries === 2, [r2, inf]);
})();
// ---- audit 3.1.331 STORES-4: one failed book read in the worker is retried on the next probe, not cached for the worker's life ----
(async () => {
    const committed = new Map(); let failGets = 0, gets = 0;
    const c = vm.createContext({setTimeout, indexedDB: {open() { const req = {}; setTimeout(() => {
        req.result = {close() {}, transaction() { const tx = {};
            const done = (r, err) => setTimeout(() => {
                if (err) { r.error = err; r.onerror && r.onerror(); tx.error = err; tx.onerror && tx.onerror(); tx.onabort && tx.onabort(); }
                else { r.onsuccess && r.onsuccess(); tx.oncomplete && tx.oncomplete(); } });
            tx.objectStore = () => ({
                put(v, k) { const r = {result: k}; committed.set(k, v); done(r); return r; },
                get(k) { const r = {}; gets++; if (failGets > 0) { failGets--; done(r, Object.assign(new Error('read failed'), {name: 'UnknownError'})); }
                         else { r.result = committed.get(k); done(r); } return r; },
                delete(k) { const r = {}; committed.delete(k); done(r); return r; }});
            return tx; }};
        req.onsuccess(); }); return req; }}});
    c.self = c;
    c.Blob = Blob; c.MephistoPolyglot = {polyglotKey: () => 0n, bufferLookup: () => [{uci: 'e2e4', weight: 1}]};
    vm.runInContext(source('src/scripts/idb-kv.js') + source('src/scripts/book-store.js'), c);
    const B = c.MephistoBooks;
    const book = new ArrayBuffer(32); new DataView(book).setBigUint64(16, 5n);
    await B.save('book.bin', book);
    failGets = 1; gets = 0;
    const res = [];
    for (let i = 0; i < 3; i++) res.push(await B.probe('fen').then(m => m && m[0] && m[0].uci, e => 'error ' + e.name));
    ok('STORES-4: a transient read failure costs one probe; the next one reads the book again and answers',
       res[0] === 'error UnknownError' && res[1] === 'e2e4' && res[2] === 'e2e4', res);
    ok('STORES-4: ...a good read is still cached (one IndexedDB read for the retried and later probes)', gets === 2, gets);
})();
// ---- the book is read a slice at a time and answers as if it were all in memory ----
(async () => {
    const rows = new Map(), indexedDB = {open: () => { const rq = {}; setTimeout(() => { rq.result = {close() {}, transaction: () => { const tx = {}; setTimeout(() => tx.oncomplete());
        tx.objectStore = () => ({put: (v, k) => (rows.set(k, v), {result: k}), get: (k) => ({result: rows.get(k)}), delete: (k) => (rows.delete(k), {})}); return tx; }}; rq.onsuccess(); }); return rq; }};
    const c = {console, indexedDB, Blob}; c.self = c; vm.createContext(c);
    vm.runInContext(['lib/polyglot-random.js', 'src/options/util/polyglot.js', 'src/scripts/idb-kv.js', 'src/scripts/book-store.js'].map(f => source(f)).join('\n'), c);
    const B = c.MephistoBooks, P = c.MephistoPolyglot, start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    // 60,000 entries: eight positions with 1 to 197 moves each, among keys no position has. The longest run stands in the
    // middle of the file, so the first key the search reads is one of its own
    const fens = [0, 1, 2, 3, 4, 5, 6, 7].map(i => start.replace('PPPPPPPP', 'PPPPPPPP'.slice(0, i) + (i ? '1' : '') + 'PPPPPPPP'.slice(i ? i + 1 : 0)));
    const at = fens.map(f => P.polyglotKey(f)), keys = at.flatMap((k, i) => Array(1 + 28 * i).fill(k));
    const X = at[7], below = 30000 - 98 - keys.filter(k => k < X).length;
    for (let i = 0; i < below; i++) keys.push(X * BigInt(i) / 30000n);
    for (let i = 1n; keys.length < 60000; i++) keys.push(X + ((1n << 64n) - 1n - X) * i / 30000n);
    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const buf = new ArrayBuffer(keys.length * 16), v = new DataView(buf);
    keys.forEach((k, i) => { v.setBigUint64(i * 16, k); v.setUint16(i * 16 + 8, i & 0xfff); v.setUint16(i * 16 + 10, i & 0xffff); });
    const asked = [...fens, start.replace(' w ', ' b '), '8/8/8/8/8/8/8/K6k w - - 0 1'];
    const want = asked.map(f => P.bufferLookup(buf, f)), all = async () => { const out = []; for (const f of asked) out.push(await B.probe(f)); return out; };
    await B.save('big.bin', buf);
    eq('every position of a book of 60\'000 entries has its moves, all of them, and one that is not in it has none', [(await all()), want.map(w => w.length)], [want, [1, 29, 57, 85, 113, 141, 169, 197, 0, 0]]);
    const held = rows.get('active');
    eq('...its bytes are stored as a Blob, beside its name and size', [held.blob instanceof Blob, held.blob.size, held.buffer, await B.info()], [true, buf.byteLength, undefined, {name: 'big.bin', bytes: buf.byteLength, entries: 60000}]);
    // what version 3.1.353 asks of the record: these fields, and the bytes in one ArrayBuffer
    await B.forOlderVersion(); B.dropCache();
    const back = rows.get('active');
    eq('a Roll Back leaves the book in the form the older version plays from, all of it in one record', [[...rows.keys()], back.name, back.bytes, back.entries, 'blob' in back, asked.map(f => P.bufferLookup(back.buffer, f))],
        [['active'], 'big.bin', buf.byteLength, 60000, false, want]);
    eq('...which this version still reads', await all(), want);
    // a book an older version saved: one record with the buffer in it
    await B.remove(); B.dropCache();
    rows.set('active', {name: 'old.bin', bytes: buf.byteLength, entries: 60000, buffer: buf});
    eq('a book saved by an older version still answers', await all(), want);
    eq('...and Settings names it, which stores it in the form of today', [await B.info(), rows.get('active').blob instanceof Blob, 'buffer' in rows.get('active')], [{name: 'old.bin', bytes: buf.byteLength, entries: 60000}, true, false]);
    // the stored file is gone under the handle: that lookup fails, the next one opens the book again
    B.dropCache();
    const slice = Blob.prototype.slice; let broken = 1;
    Blob.prototype.slice = function (...a) { if (broken-- > 0) throw new Error('NotReadableError'); return slice.apply(this, a); };
    const lost = await B.probe(fens[3]).then(() => 'answered', e => e.message);
    Blob.prototype.slice = slice;
    eq('a slice that cannot be read costs one lookup', [lost, await B.probe(fens[3])], ['NotReadableError', want[3]]);
    await B.remove(); B.dropCache();
    await B.forOlderVersion();
    eq('...and with the book removed there is none, for a Roll Back either', [await B.info(), await B.probe(start), rows.size], [null, null, 0]);
})().catch(e => { fails++; console.log('FAIL the book by slices threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 MAIA-1: Maia-1 / Leela read the castling slot only for a king's castling, not a rook's Re1-c1 ----
{
    // the real maia.js, imports stubbed; the "net" puts all its policy on ONE lc0 slot
    const table = JSON.parse(fs.readFileSync(ROOT + '/lib/engine/maia/lc0_policy_index.json', 'utf8'));
    const src = offscreenSource('maia.js');
    const c = vm.createContext({console: {log() {}}, performance: {now: () => 0}, TextDecoder, Float32Array, Promise, Math, JSON, Map,
        fetchModel: async (dir, file) => file.endsWith('.json') ? new TextEncoder().encode(JSON.stringify(table)) : new ArrayBuffer(4),
        readyEnv: async () => {}, hot: 0,
        ort: {Tensor: function () {}, InferenceSession: {create: async () => ({run: async () => {
            const p = new Float32Array(1858).fill(-10); p[c.hot] = 10; return {'/output/policy': {data: p}, '/output/wdl': {data: [0.3, 0.4, 0.3]}}; }})}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(src, c);
    (async () => {
        const lines = [];
        const eng = await vm.runInContext('createMaiaEngine', c)(1500, (l) => lines.push(l));
        const best = async (fen, slot) => {
            c.hot = table.indexOf(slot); lines.length = 0;
            eng.uci(`position fen ${fen}`); eng.uci('go');
            for (let k = 0; k < 5; k++) await new Promise(r => setTimeout(r, 0));
            return lines.find(l => l.startsWith('bestmove'));
        };
        const got = {
            whiteRook: await best('6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 1', 'e1c1'),
            blackRook: await best('4r1k1/5ppp/8/8/8/8/5PPP/6K1 b - - 0 1', 'e1c1'),     // black's e8c8, rank-flipped
            blackRookE1: await best('6k1/8/8/8/8/8/8/K3r3 b - - 0 1', 'e8g8'),          // black's e1g1, rank-flipped
            whiteOO: await best('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'e1h1'),
            blackOOO: await best('r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1', 'e1a1'),
        };
        ok('MAIA-1: a rook move e1-c1 / e8-c8 / (Black) e1-g1 reads its own lc0 slot, so the net\'s favourite rook move is played',
           got.whiteRook === 'bestmove e1c1' && got.blackRook === 'bestmove e8c8' && got.blackRookE1 === 'bestmove e1g1', got);
        ok('...and a king\'s castling still reads lc0\'s king-to-rook slot, for both colours',
           got.whiteOO === 'bestmove e1g1' && got.blackOOO === 'bestmove e8c8', got);
    })().catch(e => { fails++; console.log('FAIL MAIA-1 checks threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.331 MAIA-2: Maia-1 / Leela can play b7-b8 (b2-b1 for Black) and knight promotions ----
{
    // the real maia.js and the shipped policy table, imports stubbed; the "net" puts all its policy on ONE slot
    const table = JSON.parse(fs.readFileSync(ROOT + '/lib/engine/maia/lc0_policy_index.json', 'utf8'));
    const src = offscreenSource('maia.js');
    const c = vm.createContext({console: {log() {}}, performance: {now: () => 0}, TextDecoder, Float32Array, Promise, Math, JSON, Map,
        fetchModel: async (dir, file) => file.endsWith('.json') ? new TextEncoder().encode(JSON.stringify(table)) : new ArrayBuffer(4),
        readyEnv: async () => {}, hot: 0,
        ort: {Tensor: function () {}, InferenceSession: {create: async () => ({run: async () => {
            const p = new Float32Array(1858).fill(-10); p[c.hot] = 10; return {'/output/policy': {data: p}, '/output/wdl': {data: [0.3, 0.4, 0.3]}}; }})}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(src, c);
    (async () => {
        const lines = [];
        const eng = await vm.runInContext('createMaiaEngine', c)(1500, (l) => lines.push(l));
        eng.uci('setoption name MultiPV value 99');
        const run = async (fen, slot) => {
            c.hot = slot; lines.length = 0;
            eng.uci(`position fen ${fen}`); eng.uci('go');
            for (let k = 0; k < 5; k++) await new Promise(r => setTimeout(r, 0));
            return {best: (lines.find(l => l.startsWith('bestmove')) || '').slice(9), pvs: lines.filter(l => / pv /.test(l)).map(l => l.split(' pv ')[1])};
        };
        // lc0's index 1428 is b7b8 (the harvested JSON reads 'b7b8n'); a knight promotion is lc0's plain from-to slot
        const rook = await run('7k/1R6/8/8/8/8/8/K7 w - - 0 1', 1428);
        const blackRook = await run('k7/8/8/8/8/8/1r6/7K b - - 0 1', 1428);
        const knight = await run('7k/P7/8/8/8/8/8/K7 w - - 0 1', table.indexOf('a7a8'));
        const queen = await run('7k/P7/8/8/8/8/8/K7 w - - 0 1', table.indexOf('a7a8q'));
        ok('MAIA-2: Rb7-b8 (and Black\'s Rb2-b1) is scored from lc0\'s b7b8 slot and played when it is the net\'s choice',
           rook.best === 'b7b8' && blackRook.best === 'b2b1', {rook: rook.best, blackRook: blackRook.best});
        ok('...a knight promotion reads the plain from-to slot, a queen promotion still its own, and every legal move is a candidate',
           knight.best === 'a7a8n' && queen.best === 'a7a8q' && knight.pvs.length === 7 && rook.pvs.length === 17,
           {knight: knight.best, queen: queen.best, n: knight.pvs.length, r: rook.pvs.length});
    })().catch(e => { fails++; console.log('FAIL MAIA-2 checks threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.332 PUZZLEDB-2: a chess.com daily row whose SAN starts '.Nf4+' (from '1...Nf4+') or castles as '0-0' is imported, not dropped ----
{
    const c = chessWorld({console}, ['src/scripts/puzzle-db.js']);
    const gsrc = generalSource();
    const sanToUci = vm.runInContext('(() => { ' + declSrc(gsrc, 'sanToUci') + ' return sanToUci; })()', c);
    const row = (fen, sans) => [fen, 'daily-77', '', fen + ' - 0 1', sans, '', '', '', '', '', ''];
    const rec = (fen, sans) => JSON.stringify(c.PuzzleDB.ccRowToRecord(row(fen, sans), sanToUci));
    // daily-2881 as published: white castles with zeros
    const f1 = '8/8/5NqB/8/8/2p2kp1/6Rr/4K2R w K';
    ok('PUZZLEDB-2 (3.1.332): daily-2881 "0-0" is stored as e1g1', rec(f1, '0-0') === JSON.stringify(['8/8/5NqB/8/8/2p2kp1/6Rr/4K2R w', {s: 'e1g1'}]), rec(f1, '0-0'));
    // a black-to-move line written '1...Rf1+' and split as '1..' '.Rf1+' or '.Rf1+' alone
    const f2 = '2b1r2k/4q1p1/1p5p/1P5P/1N1N4/R1P2RP1/2Q2KP1/4r3 b -';
    const want = JSON.stringify(['2b1r2k/4q1p1/1p5p/1P5P/1N1N4/R1P2RP1/2Q2KP1/4r3 b', {s: 'e1f1 f2f1 e7e1'}]);
    ok('PUZZLEDB-2 (3.1.332): a first SAN with a leading dot (".Rf1+ Kxf1 Qe1#") is stored', rec(f2, '.Rf1+ Kxf1 Qe1#') === want, rec(f2, '.Rf1+ Kxf1 Qe1#'));
    ok('PUZZLEDB-2 (3.1.332): ...and so is "1...Rf1+ 2.Kxf1 Qe1#" with the numbers glued on', rec(f2, '1...Rf1+ 2.Kxf1 Qe1#') === want, rec(f2, '1...Rf1+ 2.Kxf1 Qe1#'));
    ok('PUZZLEDB-2 (3.1.332): the 3.1.331 result-token and paren rules still hold', rec(f2, 'Rf1+ Kxf1 Qe1# 0-1') === want && rec(f2, 'Rf1+ (Qe1+) Kxf1 Qe1#') === 'null');
}
// ---- audit 3.1.333 MAIA-1: the lc0 repetition plane is set for a position seen before ----
(async () => {
    const table = JSON.parse(fs.readFileSync(ROOT + '/lib/engine/maia/lc0_policy_index.json', 'utf8'));
    const src = offscreenSource('maia.js');
    const c = vm.createContext({console: {log() {}}, performance: {now: () => 0}, TextDecoder, Float32Array, Promise, Math, JSON, Map,
        fetchModel: async (dir, file) => file.endsWith('.json') ? new TextEncoder().encode(JSON.stringify(table)) : new ArrayBuffer(4),
        readyEnv: async () => {}, planes: null,
        ort: {Tensor: function (t, data) { c.planes = data; }, InferenceSession: {create: async () => ({run: async () => {
            const p = new Float32Array(1858).fill(-10); p[0] = 10; return {'/output/policy': {data: p}, '/output/wdl': {data: [0.3, 0.4, 0.3]}}; }})}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(src, c);
    try {
        const eng = await vm.runInContext('createMaiaEngine', c)(1500, () => {});
        const rep = async (moves) => {
            eng.uci('position startpos' + (moves ? ' moves ' + moves : '')); eng.uci('go');
            for (let k = 0; k < 5; k++) await new Promise(r => setTimeout(r, 0));
            return [0, 1, 4].map(h => c.planes[(h * 13 + 12) * 64]);   // history slots 0, 1, 4
        };
        const fresh = await rep('');
        const back = await rep('g1f3 g8f6 f3g1 f6g8');
        ok('MAIA-1 (3.1.333): a fresh start sets no repetition plane', fresh.every(v => v === 0), fresh);
        ok('MAIA-1 (3.1.333): the start reached again by Nf3 Nf6 Ng1 Ng8 marks the current position (slot 0) only',
           back[0] === 1 && back[1] === 0 && back[2] === 0, back);
    } catch (e) { fails++; console.log('FAIL MAIA-1 (3.1.333): threw ' + e.message); }
})();
// ---- audit 3.1.333 OPTIONSPAGES-10: polyglotKey against the format's own published keys ----
{
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/polyglot-random.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/polyglot.js', 'utf8'), c);
    // the polyglot book format's own test vectors: start, e4, e4 d5, e4 d5 e5 f5, ... Ke2 Kf7
    const V = [['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 0x463b96181691fc9cn],
               ['rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1', 0x823c9b50fd114196n],
               ['rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 2', 0x0756b94461c50fb0n],
               ['rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3', 0x22a48b5a8e47ff78n],
               ['rnbq1bnr/ppp1pkpp/8/3pPp2/8/8/PPPPKPPP/RNBQ1BNR w - - 0 4', 0x00fdd303c946bdd9n]];
    const got = V.map(([f]) => c.MephistoPolyglot.polyglotKey(f).toString(16));
    ok('OPTIONSPAGES-10 (3.1.333): polyglotKey matches the format\'s published keys (start, e4, e4 d5, ...e5 f5, ...Ke2 Kf7)',
       V.every(([, k], i) => c.MephistoPolyglot.polyglotKey(V[i][0]) === k), got); }
// ---- audit 3.1.335 STORES-1: a tablebase-folder save or Forget whose commit aborts (disk full) rejects instead of hanging ----
(async () => {
    // IndexedDB mock in Chrome's order: the request succeeds first, then the transaction commits or aborts.
    // An aborted commit fires ONLY abort on the transaction, never error.
    const committed = new Map(); let abortNext = false, closes = 0;
    const c = vm.createContext({setTimeout, indexedDB: {open() { const req = {}; setTimeout(() => {
        req.result = {close() { closes++; }, transaction() { const tx = {}, pending = [];
            const finish = () => setTimeout(() => {
                if (abortNext) { abortNext = false; tx.error = Object.assign(new Error('disk full'), {name: 'QuotaExceededError'}); tx.onabort && tx.onabort(); }
                else { for (const f of pending) f(); tx.oncomplete && tx.oncomplete(); } });
            tx.objectStore = () => ({
                put(v, k) { const r = {}; pending.push(() => committed.set(k, v)); setTimeout(() => { r.result = k; r.onsuccess && r.onsuccess(); finish(); }); return r; },
                get(k) { const r = {}; setTimeout(() => { r.result = committed.get(k); r.onsuccess && r.onsuccess(); finish(); }); return r; },
                delete(k) { const r = {}; pending.push(() => committed.delete(k)); setTimeout(() => { r.onsuccess && r.onsuccess(); finish(); }); return r; }});
            return tx; }};
        req.onsuccess(); }); return req; }}});
    c.self = c;
    vm.runInContext(source('src/scripts/idb-kv.js') + source('src/scripts/tb-store.js'), c);
    const S = c.MephistoTbStore;
    // counted in event-loop turns, not milliseconds: see PUZZLEDB-3, the same race lost at 3 s
    const settle = async (p) => { let out = null; p.then(() => { out = 'resolved'; }, e => { out = 'rejected ' + (e && e.name); });
        for (let i = 0; i < 2000 && out === null; i++) await new Promise(r => setTimeout(r, 0));
        return out ?? 'pending'; };
    const handle = {name: 'syzygy', queryPermission: async () => 'granted'};
    abortNext = true; closes = 0;
    const r1 = await settle(S.saveHandle(handle));
    ok('STORES-1 (3.1.335): Choose folder rejects when the commit aborts, so Settings is not left waiting forever',
       r1 === 'rejected QuotaExceededError', r1);
    ok('STORES-1 (3.1.335): ...and the aborted transaction closes its connection', closes === 1, closes);
    const r2 = await settle(S.saveHandle(handle));
    const back = await S.getHandle();
    ok('STORES-1 (3.1.335): ...a commit that succeeds still saves and reads back', r2 === 'resolved' && back === handle, [r2, back && back.name]);
    abortNext = true;
    const r3 = await settle(S.remove());
    ok('STORES-1 (3.1.335): Forget rejects when the commit aborts, and the folder is still stored',
       r3 === 'rejected QuotaExceededError' && (await S.getHandle()) === handle, r3);
    const r4 = await settle(S.remove());
    ok('STORES-1 (3.1.335): ...a Forget that commits removes it', r4 === 'resolved' && (await S.getHandle()) === null, r4);
})();
// ---- audit 3.1.337 MAIA-1: an uncapturable en-passant square does not hide a repetition from the lc0 plane ----
(async () => {
    // lib/ is not in every checkout this block runs against: fall back to the sibling tree's copy
    const libRoot = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT : ROOT.replace(/\/snap$/, '/tree');
    const table = JSON.parse(fs.readFileSync(libRoot + '/lib/engine/maia/lc0_policy_index.json', 'utf8'));
    const src = offscreenSource('maia.js');
    const c = vm.createContext({console: {log() {}}, performance: {now: () => 0}, TextDecoder, Float32Array, Promise, Math, JSON, Map, Set,
        fetchModel: async (dir, file) => file.endsWith('.json') ? new TextEncoder().encode(JSON.stringify(table)) : new ArrayBuffer(4),
        readyEnv: async () => {}, planes: null,
        ort: {Tensor: function (t, data) { c.planes = data; }, InferenceSession: {create: async () => ({run: async () => {
            const p = new Float32Array(1858).fill(-10); p[0] = 10; return {'/output/policy': {data: p}, '/output/wdl': {data: [0.3, 0.4, 0.3]}}; }})}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(libRoot + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(src, c);
    try {
        let done = null;
        const eng = await vm.runInContext('createMaiaEngine', c)(1500, (l) => { if (l.startsWith('bestmove') && done) done(); });
        const rep = async (pos) => {
            const fin = new Promise(r => { done = r; });
            eng.uci('position ' + pos); eng.uci('go');
            await fin;
            return [0, 1, 2, 3, 4].map(h => c.planes[(h * 13 + 12) * 64]);
        };
        const shuffle = await rep('startpos moves e2e4 g8f6 g1f3 f6g8 f3g1');
        ok('MAIA-1 (3.1.337): the position after 1.e4 reached again by Nf6 Nf3 Ng8 Ng1 marks slot 0 as a repetition',
           shuffle[0] === 1 && shuffle.slice(1).every(v => v === 0), shuffle);
        const fenStart = await rep('fen rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1 moves g8f6 g1f3 f6g8 f3g1');
        ok('MAIA-1 (3.1.337): a start FEN carrying an uncapturable ep square still counts its repeat',
           fenStart[0] === 1 && fenStart.slice(1).every(v => v === 0), fenStart);
        const capt = await rep('startpos moves e2e4 b8c6 e4e5 d7d5 g1f3 c6b8 f3g1 b8c6');
        ok('MAIA-1 (3.1.337): a position with a LEGAL ep capture (exd6) is not a repeat of the same placement without it',
           capt.every(v => v === 0), capt);
    } catch (e) { fails++; console.log('FAIL MAIA-1 (3.1.337): threw ' + (e && e.stack || e)); }
})();

// G5: puzzle-db.js pure helpers (the real file, whole, in a vm)
{
    const c = vm.createContext({});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/puzzle-db.js', 'utf8'), c);
    const P = c.PuzzleDB;
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
    ok('G5: keyOf keeps placement and side to move, drops castling, ep and counters',
       P.keyOf(START + ' b KQkq e3 0 1') === START + ' b' && P.keyOf(START) === START + ' w', [P.keyOf(START + ' b KQkq e3 0 1'), P.keyOf(START)]);
    ok('G5: applyUci plays a plain pawn push', P.applyUci(START, 'e2e4') === 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR', P.applyUci(START, 'e2e4'));
    ok('G5: applyUci castles white short, the rook comes along', P.applyUci('r3k2r/8/8/8/8/8/8/R3K2R', 'e1g1') === 'r3k2r/8/8/8/8/8/8/R4RK1', P.applyUci('r3k2r/8/8/8/8/8/8/R3K2R', 'e1g1'));
    ok('G5: applyUci castles black long', P.applyUci('r3k2r/8/8/8/8/8/8/R3K2R', 'e8c8') === '2kr3r/8/8/8/8/8/8/R3K2R', P.applyUci('r3k2r/8/8/8/8/8/8/R3K2R', 'e8c8'));
    ok('G5: applyUci takes en passant: the pawn beside the capturer goes',
       P.applyUci('4k3/8/8/3pP3/8/8/8/4K3', 'e5d6') === '4k3/8/3P4/8/8/8/8/4K3', P.applyUci('4k3/8/8/3pP3/8/8/8/4K3', 'e5d6'));
    ok('G5: applyUci promotes in the mover\'s case whatever case the move uses',
       P.applyUci('4k3/1P6/8/8/8/8/8/4K3', 'b7b8q') === '1Q2k3/8/8/8/8/8/8/4K3' && P.applyUci('4k3/8/8/8/8/8/1p6/4K3', 'b2b1Q') === '4k3/8/8/8/8/8/8/1q2K3',
       [P.applyUci('4k3/1P6/8/8/8/8/8/4K3', 'b7b8q'), P.applyUci('4k3/8/8/8/8/8/1p6/4K3', 'b2b1Q')]);
    ok('G5: applyUci answers null for a malformed move, an empty from-square or a short placement',
       P.applyUci(START, 'e2e9') === null && P.applyUci(START, '') === null && P.applyUci(START, 'e4e5') === null && P.applyUci('8/8/8', 'e2e4') === null);
    const row = '00008,r6k/pp2r2p/4Rp1Q/3p4/8/1N1P2R1/PqP2bPP/7K b - - 0 24,f2g3 e6e7 b2b1 b3c1 b1c1 h6c1,1784,77,95,9822,crushing,https://lichess.org/787zsVup/black#48';
    const rec = P.rowToRecord(row);
    ok('G5: rowToRecord keys the position AFTER the setup move, with the other side to move, and keeps the rating',
       JSON.stringify(rec) === JSON.stringify(['r6k/pp2r2p/4Rp1Q/3p4/8/1N1P2b1/PqP3PP/7K w', {s: 'e6e7 b2b1 b3c1 b1c1 h6c1', r: 1784}]), rec);
    ok('G5: rowToRecord drops a rating of 0 or none, and refuses a row with no solution left or too few columns',
       JSON.stringify(P.rowToRecord('x,8/8/8/8/8/8/4P3/4K2k w - - 0 1,e2e4 h1g1,0')[1]) === '{"s":"h1g1"}'
       && JSON.stringify(P.rowToRecord('x,8/8/8/8/8/8/4P3/4K2k w - - 0 1,e2e4 h1g1')[1]) === '{"s":"h1g1"}'
       && P.rowToRecord('x,8/8/8/8/8/8/4P3/4K2k w - - 0 1,e2e4,1500') === null && P.rowToRecord('x,y') === null);
    ok('G5: tcnToUci reads two characters per move from a1 = "a"', JSON.stringify(P.tcnToUci('mC')) === '["e2e4"]', P.tcnToUci('mC'));
    ok('G5: tcnToUci promotions carry piece and file shift (straight, capture left, knight right, Black)',
       JSON.stringify([P.tcnToUci('X~'), P.tcnToUci('X{'), P.tcnToUci('X)'), P.tcnToUci('j~')]) === JSON.stringify([['b7b8q'], ['b7a8q'], ['b7c8n'], ['b2b1q']]),
       [P.tcnToUci('X~'), P.tcnToUci('X{'), P.tcnToUci('X)'), P.tcnToUci('j~')]);
    ok('G5: tcnToUci refuses odd lengths, unknown characters, a piece drop and a non-string',
       P.tcnToUci('mCa') === null && P.tcnToUci('m|') === null && P.tcnToUci('~m') === null && P.tcnToUci('') === null && P.tcnToUci(7) === null);
    const ccRated = ['r6k/pp2r2p/4Rp1Q/3p4/8/1N1P2R1/PqP2bPP/7K b - - 0 24', 'id1', '1500', '', 'mC', 'white'];
    ok('G5: ccRowToRecord with the solver to move keeps the line from the first move',
       JSON.stringify(P.ccRowToRecord(['4k3/8/8/8/8/8/4P3/4K3 w - - 0 1', 'id2', '900', '', 'mC', 'white'])) === JSON.stringify(['4k3/8/8/8/8/8/4P3/4K3 w', {s: 'e2e4', r: 900}]),
       P.ccRowToRecord(['4k3/8/8/8/8/8/4P3/4K3 w - - 0 1', 'id2', '900', '', 'mC', 'white']));
    ok('G5: ccRowToRecord with the opponent to move plays the setup move first (one move only: nothing to solve)', P.ccRowToRecord(ccRated) === null, P.ccRowToRecord(ccRated));
    ok('G5: ccRowToRecord refuses a row without fen3 or with a bad side to move',
       P.ccRowToRecord(['', 'id', '1', '', 'mC', 'white']) === null && P.ccRowToRecord(['8/8/8/8/8/8/8/8 x', 'id', '1', '', 'mC', '']) === null);
    const seen = [];
    const daily = P.ccRowToRecord(['4k3/8/8/8/8/8/4P3/4K3 w - - 0 1', 'daily-1', '', '', '1. e4 Kd7 0-0 1-0', ''], (fen, sans) => { seen.push(sans); return ['e2e4', 'e8d7']; });
    ok('G5: a daily row strips move numbers and the result, turns 0-0 into O-O, and starts with the side to move',
       JSON.stringify(seen) === JSON.stringify([['e4', 'Kd7', 'O-O']]) && JSON.stringify(daily) === JSON.stringify(['4k3/8/8/8/8/8/4P3/4K3 w', {s: 'e2e4 e8d7'}]), [seen, daily]);
    ok('G5: a daily row with a variation, or with no SAN reader, is skipped',
       P.ccRowToRecord(['4k3/8/8/8/8/8/4P3/4K3 w - - 0 1', 'daily-2', '', '', 'e4 (d4) Kd7', ''], () => ['e2e4']) === null
       && P.ccRowToRecord(['4k3/8/8/8/8/8/4P3/4K3 w - - 0 1', 'daily-3', '', '', 'e4 Kd7', '']) === null);
    const r = P.makeCsvReader();
    const rows = [...r.push('a,"b,1",c\r\nd,"say ""hi"""'), ...r.push(',"multi\nline"\n'), ...r.push('tail,x'), ...r.end()];
    ok('G5: the CSV reader keeps quoted commas, doubled quotes, embedded newlines and a chunk split mid-row, and drops a CR',
       JSON.stringify(rows) === JSON.stringify([['a', 'b,1', 'c'], ['d', 'say "hi"', 'multi\nline'], ['tail', 'x']]), rows);
    const r2 = P.makeCsvReader();
    ok('G5: the CSV reader flushes nothing on end() after a closing newline', r2.push('a,b\n').length === 1 && r2.end().length === 0);
}
// G5: puzzle-db.js import, lookup, count and clear over an in-memory IndexedDB
(async () => {
    const stores = {p: new Map(), c: new Map()};
    const req = (fn) => { const r = {}; setTimeout(() => { r.result = fn(); r.onsuccess && r.onsuccess(); }); return r; };
    const db = {objectStoreNames: {contains: () => true}, close() {},
        transaction(names) { const tx = {}; tx.objectStore = (n) => ({
                put(v, k) { stores[n].set(k, v); }, clear() { stores[n].clear(); },
                get(k) { return req(() => stores[n].get(k)); }, count() { counts++; return req(() => stores[n].size); }});
            setTimeout(() => tx.oncomplete && tx.oncomplete()); return tx; }};
    let counts = 0;
    const kept = new Map(), localStorage = {getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v))};
    const c = vm.createContext({setTimeout, DOMException, TextDecoderStream: class {}, TransformStream: class {}, localStorage,
        indexedDB: {open() { const r = {result: db}; setTimeout(() => r.onsuccess && r.onsuccess()); return r; }}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/puzzle-db.js', 'utf8'), c);
    const P = c.PuzzleDB;
    const fileOf = (chunks) => ({stream() { const s = {pipeThrough: () => s, getReader() { let i = 0;
        return {read: async () => (i < chunks.length ? {value: chunks[i++], done: false} : {done: true})}; }}; return s; }});
    const li = 'PuzzleId,FEN,Moves,Rating\r\nA,8/8/8/8/8/8/4P3/4K2k w - - 0 1,e2e4 h1g1,1500\r\nB,8/8/8/8/8/8/3P4/4K2k w - - 0 1,d2d4\nC,8/8/8/8/8/8/2P5/4K2k w - - 0 1,c2c4 h1h2,1200';
    const progress = [];
    const res = await P.importCsv(fileOf([li.slice(0, 50), li.slice(50)]), (p) => progress.push(p));
    ok('G5: a lichess import skips the header, counts every row, keeps the solvable ones and reports the site',
       JSON.stringify(res) === JSON.stringify({rows: 3, kept: 2, site: 'li'}) && stores.p.size === 2 && stores.c.size === 0, [res, stores.p.size]);
    ok('G5: ...and reports progress once per batch and once at the end', progress.length === 2 && progress[1].kept === 2, progress);
    const cc = 'fen3,id,rating,initialFen,tcnMoveList,colorOfUser,pgn\n4k3/8/8/8/8/8/4P3/4K3 w - - 0 1,x1,900,,mC,white,"[Event ""x""]\n1. e4"\n';
    const res2 = await P.importCsv(fileOf([cc]), null);
    ok('G5: a chess.com import is read with the CSV reader (a newline inside the pgn column) into its own store',
       JSON.stringify(res2) === JSON.stringify({rows: 1, kept: 1, site: 'cc'}) && stores.c.size === 1, [res2, stores.c.size]);
    const hit = await P.lookup('8/8/8/8/4P3/8/8/4K2k b KQkq e3 0 1', 'li');
    stores.p.set('8/8/8/8/8/8/8/K6k w', 'a1b1');
    const bare = await P.lookup('8/8/8/8/8/8/8/K6k w - - 0 1');
    ok('G5: lookup finds a record by placement + side to move, and wraps an older bare-string record',
       JSON.stringify(hit) === JSON.stringify({s: 'h1g1', r: 1500}) && JSON.stringify(bare) === '{"s":"a1b1"}', [hit, bare]);
    ok('G5: lookup asks nothing for a site with no store, and misses with null', (await P.lookup('x w', 'zz')) === null && (await P.lookup('8/8/8/8/8/8/8/8 b')) === null);
    const both = await P.count(), one = await P.count('cc');
    ok('G5: count with no site answers both stores and their total', JSON.stringify(both) === JSON.stringify({li: 3, cc: 1, total: 4}) && one === 1, [both, one]);
    eq('...asked again it is not counted again: kept in a localStorage key the settings leave alone', [counts, [...kept.keys()].filter(k => !k.startsWith('mephisto.'))], [2, []]);
    // another tab counted in the middle of an import: that number is of a half-full store
    await P.importCsv(fileOf([cc]), () => kept.set([...kept.keys()][0], '{"li":3,"cc":99,"total":102}'));
    eq('...and an import counts anew at its end', await P.count('cc'), 1);
    // the importing tab is closed in the middle, so its end never comes: what another tab counted is not kept
    const forever = {size: 1, stream() { const s = {pipeThrough: () => s, getReader: () => ({read: () => new Promise(() => {})})}; return s; }};
    P.importCsv(forever); for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r));
    const early = await P.count('cc'); stores.c.set('later', {s: 'e2e4'});
    eq('...and after an import that was cut off every ask counts', [early, await P.count('cc')], [1, 2]);
    stores.c.delete('later');
    await P.clear('cc');
    const afterOne = await P.count();
    await P.clear();
    const afterAll = await P.count();
    localStorage.getItem = localStorage.setItem = () => { throw new Error('SecurityError'); };
    eq('...and where Chrome allows no localStorage every ask counts', (await P.count()).total, 0);
    ok('G5: clear(site) empties that store only; clear() empties both', afterOne.cc === 0 && afterOne.li === 3 && afterAll.total === 0, [afterOne, afterAll]);
})().catch(e => { fails++; console.log('FAIL G5: puzzle-db import checks threw: ' + (e && e.stack || e)); });
// G5: book-store.js validate and the stored record, tb-store.js inventory and permission fallbacks
(async () => {
    const mem = new Map();
    const idb = {open() { const req = {}; setTimeout(() => {
        req.result = {close() {}, transaction() { const tx = {}; tx.objectStore = () => ({
            put(v, k) { mem.set(k, v); return {result: k}; }, get(k) { return {result: mem.get(k)}; },
            delete(k) { mem.delete(k); return {result: undefined}; }});
            setTimeout(() => tx.oncomplete && tx.oncomplete()); return tx; }};
        req.onsuccess(); }); return req; }};
    const bc = vm.createContext({setTimeout, indexedDB: idb, Blob});
    bc.self = bc;
    vm.runInContext(source('src/scripts/idb-kv.js') + source('src/scripts/book-store.js'), bc);
    const B = bc.MephistoBooks;
    const book = (...keys) => { const b = new ArrayBuffer(16 * keys.length); keys.forEach((k, i) => new DataView(b).setBigUint64(16 * i, k)); return b; };
    ok('G5: book validate refuses an empty file, a length off the 16-byte grid and unsorted keys',
       B.validate(new ArrayBuffer(0)) === 'the file is empty' && /16-byte/.test(B.validate(new ArrayBuffer(20))) && /not sorted/.test(B.validate(book(5n, 3n))) && B.validate(null) === 'the file is empty');
    ok('G5: book validate passes sorted keys, equal neighbours included', B.validate(book(1n, 1n, 9n)) === null);
    let err = null;
    try { await B.save('x.bin', new ArrayBuffer(17)); } catch (e) { err = e; }
    ok('G5: saving junk throws MPH-B01 carrying the reason', err && err.code === 'MPH-B01' && /16-byte/.test(err.message), err && err.message);
    const meta = await B.save('b.bin', book(1n, 2n));
    const info = await B.info();
    ok('G5: save returns the metadata and info reads it back without the buffer',
       JSON.stringify(meta) === '{"name":"b.bin","bytes":32,"entries":2}' && JSON.stringify(info) === JSON.stringify(meta) && mem.get('active').blob.size === 32, [meta, info]);
    await B.remove();
    ok('G5: after remove there is no book', (await B.info()) === null);
    await B.keepPlayerBook({key: 'k', at: 1, book: {p: {e2e4: 2}}, used: 1});
    ok('the Player Book the worker built is kept beside it, and is not taken for a loaded book', (await B.playerBook()).book.p.e2e4 === 2 && (await B.info()) === null);

    const tmem = new Map();
    const tidb = {open() { const req = {}; setTimeout(() => {
        req.result = {close() {}, transaction() { const tx = {}; tx.objectStore = () => ({
            put(v, k) { tmem.set(k, v); return {result: k}; }, get(k) { return {result: tmem.get(k)}; },
            delete(k) { tmem.delete(k); return {result: undefined}; }});
            setTimeout(() => tx.oncomplete && tx.oncomplete()); return tx; }};
        req.onsuccess(); }); return req; }};
    const tc = vm.createContext({setTimeout, indexedDB: tidb});
    tc.self = tc;
    vm.runInContext(source('src/scripts/idb-kv.js') + source('src/scripts/tb-store.js'), tc);
    const S = tc.MephistoTbStore;
    ok('G5: with no folder chosen inventory is null and getHandle null', (await S.inventory()) === null && (await S.getHandle()) === null);
    let terr = null;
    try { await S.readTable('KQvK.rtbw'); } catch (e) { terr = e; }
    ok('G5: readTable with no folder throws', terr && /no tablebase folder/.test(terr.message));
    await S.saveHandle({async *values() { yield {kind: 'directory', name: 'KQvK.rtbw'}; yield {kind: 'file', name: 'KQvK.rtbw'}; yield {kind: 'file', name: 'KQvKR.rtbz'}; yield {kind: 'file', name: 'readme.txt'}; },
        keys() { return {next: async () => ({done: true})}; },
        async getFileHandle(n) { return {getFile: async () => ({arrayBuffer: async () => new TextEncoder().encode(n).buffer})}; }});
    const inv = await S.inventory();
    ok('G5: inventory counts .rtbw files only, skips directories, and lists every file name',
       inv.tables === 1 && JSON.stringify(inv.men) === '{"3":1}' && inv.names.size === 3 && !inv.names.has('KQvK.rtbw') === false, [inv.tables, inv.men, [...inv.names]]);
    ok('G5: a handle with no queryPermission that reads is granted', (await S.permission()) === 'granted');
    const buf = await S.readTable('KQvK.rtbw');
    ok('G5: readTable answers the file bytes', new TextDecoder().decode(buf) === 'KQvK.rtbw');
    await S.saveHandle({keys() { return {next: async () => { throw Object.assign(new Error('x'), {name: 'NotFoundError'}); }}; }});
    ok('G5: a handle whose read fails for another reason is missing', (await S.permission()) === 'missing');
})().catch(e => { fails++; console.log('FAIL G5: store checks threw: ' + (e && e.stack || e)); });
// ---- G6: polyglot.js, key, move decoding and the two lookups ----
{
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/polyglot-random.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/polyglot.js', 'utf8'), c);
    const P = c.MephistoPolyglot;
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const enc = (uci, promo = 0) => (promo << 12) | ((uci.charCodeAt(1) - 49) << 9) | ((uci.charCodeAt(0) - 97) << 6)
        | ((uci.charCodeAt(3) - 49) << 3) | (uci.charCodeAt(2) - 97);
    ok('G6: polyglot: decodeMove reads from/to squares and the promotion piece (1 = n, 4 = q)',
       P.decodeMove(enc('e2e4')) === 'e2e4' && P.decodeMove(enc('a7a8', 4)) === 'a7a8q' && P.decodeMove(enc('h2h1', 1)) === 'h2h1n',
       [P.decodeMove(enc('e2e4')), P.decodeMove(enc('a7a8', 4)), P.decodeMove(enc('h2h1', 1))]);
    ok('G6: polyglot: pieceAt reads a square off the placement (rows[0] is rank 8), empty squares are ""',
       c.pieceAt(START, 'e1') === 'K' && c.pieceAt(START, 'd8') === 'q' && c.pieceAt(START, 'e4') === '' && c.pieceAt('8/8/8/8/8/8/8/6Rk w - - 0 1', 'h1') === 'k');
    const key = (f) => P.polyglotKey(f).toString(16);
    ok('G6: polyglot: castling rights each change the key, and a missing castling / ep field keys like "-"',
       new Set([key('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1'), key('r3k2r/8/8/8/8/8/8/R3K2R w KQ - 0 1'),
                key('r3k2r/8/8/8/8/8/8/R3K2R w Kq - 0 1'), key('r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1')]).size === 4
       && key('8/8/8/8/8/8/8/K6k w') === key('8/8/8/8/8/8/8/K6k w - - 0 1'));
    ok('G6: polyglot: an en-passant square counts only when a pawn of the side to move stands beside it',
       key('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1') === key('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1')
       && key('rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3') !== key('rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 3'));
    const CASTLE = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', ROOK = '4k3/8/8/8/8/8/8/K3R3 w - - 0 1';
    const raw = [[START, enc('e2e4'), 10], [START, enc('d2d4'), 5], [CASTLE, enc('e1h1'), 3], [CASTLE, enc('e1a1'), 2], [ROOK, enc('e1h1'), 7]]
        .map(([f, m, w]) => [P.polyglotKey(f), m, w]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const buf = new ArrayBuffer(16 * raw.length), v = new DataView(buf);
    raw.forEach(([k, m, w], i) => { v.setBigUint64(i * 16, k); v.setUint16(i * 16 + 8, m); v.setUint16(i * 16 + 10, w); });
    const pick = (l) => l.map(e => `${e.uci}:${e.weight}`).join(' ');
    ok('G6: polyglot: bufferLookup gives each position its own moves, king castling translated',
       pick(P.bufferLookup(buf, START).sort((a, b) => b.weight - a.weight)) === 'e2e4:10 d2d4:5'
       && pick(P.bufferLookup(buf, CASTLE).sort((a, b) => b.weight - a.weight)) === 'e1g1:3 e1c1:2' && pick(P.bufferLookup(buf, ROOK)) === 'e1h1:7',
       [pick(P.bufferLookup(buf, CASTLE)), pick(P.bufferLookup(buf, ROOK))]);
    ok('G6: polyglot: a position the book lacks and an empty buffer answer []',
       P.bufferLookup(buf, '8/8/8/8/8/8/8/K6k w - - 0 1').length === 0 && P.bufferLookup(new ArrayBuffer(0), START).length === 0
       && P.bufferLookup(new ArrayBuffer(15), START).length === 0);
}

// ---- G8: the native hosts' pure helpers, lifted with ast and run on real python-chess objects ----
(async () => {
    const py = String.raw`import contextlib, glob, io, chess, chess.engine
UCI, TET, FETCH, COMMON = sys.argv[1:]
out = {}
E = chess.engine
M = chess.Move.from_uci
sys.path.insert(0, os.path.dirname(COMMON)); import uci_engine
u = vars(uci_engine)
full = {'pv': [M('e2e4'), M('e7e5')], 'score': E.PovScore(E.Cp(35), chess.BLACK), 'depth': 12, 'seldepth': 15,
        'multipv': 1, 'nodes': 1000, 'nps': 5000, 'hashfull': 3, 'tbhits': 0, 'time': 0.25,
        'wdl': E.PovWdl(E.Wdl(100, 800, 100), chess.BLACK), 'lowerbound': True}
mate = {'pv': [M('d1h5')], 'score': E.PovScore(E.Mate(3), chess.WHITE), 'depth': 9}
out['fl_full'] = u['format_line'](full, False, None)
out['fl_mate'] = u['format_line'](mate, False, None)
out['fl_term_mate'] = u['format_line']({'score': E.PovScore(E.Mate(0), chess.BLACK), 'depth': 0}, True, None)
out['fl_term_check'] = u['format_line']({}, True, None, True)
out['fl_term_stale'] = u['format_line']({'depth': 3}, True, None, False)
out['fl_term_cp'] = u['format_line']({'score': E.PovScore(E.Cp(0), chess.WHITE)}, True, None)
out['fl_best'] = u['format_line']({'depth': 4}, False, M('g1f3'))
out['fl_null'] = u['format_line']({}, False, chess.Move.null())
out['fls_threat'] = u['format_lines']([full, mate], False, M('e2e4'))
out['fls_override'] = u['format_lines']([full], False, M('d2d4'))
out['fls_empty'] = u['format_lines'](None, True, None, True)
out['fls_single'] = u['format_lines']([mate], False, None)
# _setup_hint per OS
out['hint'] = {}
for plat in ('win32', 'darwin', 'linux'):
    ns = lift(UCI, {'_setup_hint'}, {'sys': types.SimpleNamespace(platform=plat), 'NAME': 'sf18-native'})
    out['hint'][plat] = [ns['_setup_hint']('path'), ns['_setup_hint']('nets')]
# framing, both hosts
def frame(o):
    b = json.dumps(o).encode()
    return struct.pack('<I', len(b)) + b
out['read'] = []
for raw in (frame({'id': 1, 'cmd': 'ping'}) + frame({'id': 2}), b'\x05\x00', struct.pack('<I', 9 * 1024 * 1024) + b'{}'):
    sio = types.SimpleNamespace(stdin=types.SimpleNamespace(buffer=io.BytesIO(raw)))
    ns = lift(COMMON, {'read_message', '_MAX_MESSAGE_BYTES'}, {'sys': sio, 'struct': struct, 'json': json})
    out['read'].append([ns['read_message'](), ns['read_message']()])
import queue
buf = io.BytesIO()
ns = lift(COMMON, {'_send_queued', '_out', 'send_message'}, {'sys': types.SimpleNamespace(stdout=types.SimpleNamespace(buffer=buf)),
                                                             'struct': struct, 'json': json, 'queue': queue})
ns['send_message']({'id': 3, 'ok': True}); ns['send_message']({'x': 'é'}); buf_was = buf
def flush():
    if ns['_out'].empty(): raise OSError('port closed')
buf.flush = flush
ns['_send_queued']()
out['send'] = buf.getvalue().hex()
# _apply_variant_net picks the first sorted net of the variant's prefix
d = tempfile.mkdtemp()
for f in ('nn-b.nnue', 'nn-a.nnue', 'atomic-x.nnue', 'atomic-y.txt'):
    open(os.path.join(d, f), 'w').close()
calls, logs = [], []
ns = lift(UCI, {'_apply_variant_net'}, {'_NNUE_DIR': d, 'glob': glob, 'os': os, 'dbg': logs.append,
                                        '_apply_option': lambda k, v: calls.append([k, os.path.basename(v) if k == 'EvalFile' else v]),
                                        '_setup_hint': lambda w: 'HINT-' + w})
for v in (None, 'chess', 'fischerandom', 'atomic', 'crazyhouse'):
    calls.clear(); logs.clear()
    ns['_apply_variant_net'](v)
    out.setdefault('net', {})[str(v)] = [list(calls), [l.replace(d, 'D') for l in logs if 'no net' in l]]
ns['_NNUE_DIR'] = None; calls.clear(); ns['_apply_variant_net']('atomic'); out['net_nodir'] = list(calls)
shutil.rmtree(d, ignore_errors=True)
# _apply_option: managed and undeclared options are skipped, UCI_Variant also switches the net
spin = types.SimpleNamespace(type='spin', min=0, max=20)
sent, nets = [], []
ns = lift(UCI, {'_apply_option'}, {'uci_engine': uci_engine, '_killed_engine': None, '_START_TIMEOUTS': (TimeoutError,), 'engine': types.SimpleNamespace(options={'Skill Level': spin, 'Threads': types.SimpleNamespace(type='spin', min=1, max=8), 'UCI_Variant': spin},
                                                                    configure=lambda o: sent.append(list(o.items())[0])),
                                   'MANAGED_OPTIONS': ['uci_variant', 'multipv'], '_apply_variant_net': nets.append, 'dbg': lambda m: None})
for k, v in (('UCI_Variant', 'chess'), ('UCI_Variant', 'atomic'), ('MultiPV', 3), ('Nope', 1), ('Skill Level', -4), ('Threads', True)):
    ns['_apply_option'](k, v)
out['apply_option'] = [sent, nets]
# handle dispatch
sent = []
ns = lift(COMMON, {'handle'}, {'send_message': sent.append, 'HOST_PROTOCOL': 2, 'dbg': lambda m: None, 'traceback': __import__('traceback')})
def boom(why):
    raise RuntimeError(why)
for m in ({'id': 1, 'cmd': 'ping'}, {'id': 2, 'cmd': 'analyse'}, {'id': 3, 'cmd': 'zz'}, {'id': 4}, {'id': 5, 'cmd': 'boom'}, {'id': 6, 'cmd': 'mute'}):
    ns['handle']({'analyse': lambda m: {'bestmove': 'e2e4', 'was': m['id']}, 'boom': lambda m: boom('Tetrarch: boom'), 'mute': lambda m: boom('')}, m)
out['handle'] = sent
# ---- tetrarch-host.py
t = lift(TET, {'parse_info'}, {})
out['parse_info'] = [t['parse_info'](l) for l in (
    'info depth 9 seldepth 12 multipv 2 score cp 363 nodes 305328 nps 1278456 hashfull 7 time 238 pv h2h3 b8c8',
    'info depth 4 score mate -2 pv a1a2', 'info string error handling go', 'bestmove h2h3', '',
    'info depth x score cp y pv', 'info currmove h2h3', 'info depth 3 score')]
lines = []
pipe = types.SimpleNamespace(send=lines.append)
for v in (True, False, 5, 'teams'):
    lift(COMMON, {'UciPipe'}, {})['UciPipe'].set_option(pipe, 'X', v)
out['uci_value'] = lines
r = []
for env, line in (({'TETRARCH_DIR': '/env/T'}, '/q/T'), ({}, '/q/T'), ({}, None)):
    ns = lift(TET, {'_resolve_repo'}, {'os': types.SimpleNamespace(environ=env, path=os.path), 'DIR': '/a/b/c', 'read_sibling': lambda name: line})
    r.append(ns['_resolve_repo']())
out['resolve_repo'] = r
# ---- fetch-fairy-nets.py
f = load(FETCH)
out['usable'] = [f.native_usable(n) for n in ('nn-1.nnue', 'atomic-2.nnue', 'duck-3.nnue', 'seirawan-4.nnue', '3check-5.nnue')]
saved = f.chess; f.chess = None; out['usable_nochess'] = f.native_usable('duck-3.nnue'); f.chess = saved
import time as _t
real_time = f.time.time; f.time.time = lambda: 110.0
out['bar'] = [f.bar(50e6, 200e6, 100.0, '   net 1/2'), f.bar(0, 1e6, 110.0, 'x')]
f.time.time = real_time
import ssl, urllib.error
out['cert'] = [f.cert_failure(ssl.SSLCertVerificationError('x')), f.cert_failure(urllib.error.URLError(ssl.SSLCertVerificationError('x'))),
               f.cert_failure(urllib.error.URLError('timed out')), f.cert_failure(ValueError('x'))]
d = tempfile.mkdtemp()
man = os.path.join(d, 'm', 'engine-assets.json'); os.makedirs(os.path.dirname(man))
dest = os.path.join(d, 'nets'); os.makedirs(dest)
FD = 'lib/engine/fairy-stockfish-14/nnue'
json.dump({'repo': 'x/y', 'files': {'nn-a.nnue': {'dir': FD, 'size': 3, 'sha256': '0', 'tag': 'e-v1'},
                                     'atomic-b.nnue': {'dir': FD, 'size': 2, 'sha256': '0', 'tag': 'e-v1'},
                                     'duck-c.nnue': {'dir': FD, 'size': 1, 'sha256': '0', 'tag': 'e-v1'},
                                     'elite.nnue': {'dir': 'lib/engine/elite', 'size': 9, 'sha256': '0', 'tag': 'e-v1'}}}, open(man, 'w'))
for n, b in (('nn-a.nnue', b'abc'), ('atomic-b.nnue', b'ab'), ('duck-c.nnue', b'a'), ('old-z.nnue', b'z'), ('notes.txt', b'k')):
    open(os.path.join(dest, n), 'wb').write(b)
so = io.StringIO()
sys.argv = ['fetch-fairy-nets.py', man, dest]
with contextlib.redirect_stdout(so):
    rc = f.main()
out['fetch_main'] = [rc, so.getvalue().splitlines(), sorted(os.listdir(dest))]
own = os.path.join(d, 'r', *FD.split('/')); os.makedirs(own)
man2 = os.path.join(d, 'r', 'src', 'offscreen', 'engine-assets.json'); os.makedirs(os.path.dirname(man2)); shutil.copy(man, man2)
sys.argv = ['fetch-fairy-nets.py', man2, own]
so = io.StringIO()
with contextlib.redirect_stdout(so):
    rc = f.main()
out['fetch_own'] = [rc, 'own net folder' in so.getvalue()]
shutil.rmtree(d, ignore_errors=True)
print(json.dumps(out))
`;
    const o = await python('G8: the native host helpers', py, [ROOT + '/native-host/uci-native-host.py', ROOT + '/native-host/tetrarch-host.py',
        ROOT + '/native-host/fetch-fairy-nets.py', ROOT + '/native-host/host_common.py'], 'chess');
    if (!o) return;
    const J = JSON.stringify;
    if (o.err) console.log('G8 python said: ' + o.err);
    ok('G8: format_line reports a pv line from White\'s side (black to move, +35 for it = -35) with every UCI field, the bound flag and WDL',
       J(o.fl_full) === J({depth: 12, seldepth: 15, multipv: 1, nodes: 1000, nps: 5000, hashfull: 3, tbhits: 0, time: 0.25,
           move: 'e2e4', pv: ['e2e4', 'e7e5'], rawScore: 'cp 35', score: -35, bound: true, wdl: [100, 800, 100]}), o.fl_full);
    ok('G8: ...a mate line carries mate, not score, and no bound or wdl key when the engine sent none',
       o.fl_mate && o.fl_mate.mate === 3 && !('score' in o.fl_mate) && !('bound' in o.fl_mate) && !('wdl' in o.fl_mate) && o.fl_mate.rawScore === 'mate 3', o.fl_mate);
    ok('G8: a terminal position with a mate score answers move (none) with that mate',
       J(o.fl_term_mate) === J({move: '(none)', depth: 0, rawScore: 'mate 0', mate: 0}), o.fl_term_mate);
    ok('G8: ...a terminal position with no score but in check is mate 0 (checkmate, not a draw)',
       J(o.fl_term_check) === J({move: '(none)', depth: 0, rawScore: 'mate 0', mate: 0}), o.fl_term_check);
    ok('G8: ...and without check it is cp 0 (stalemate), keeping the depth it was given',
       J(o.fl_term_stale) === J({move: '(none)', depth: 3, rawScore: 'cp 0', score: 0}) && J(o.fl_term_cp) === J({move: '(none)', depth: 0, rawScore: 'cp 0', score: 0}), [o.fl_term_stale, o.fl_term_cp]);
    ok('G8: a line with no pv falls back to the bestmove, and to (none) for a null move',
       J(o.fl_best) === J({move: 'g1f3', depth: 4, pv: ['g1f3'], rawScore: 'cp 0', score: 0}) && J(o.fl_null) === J({move: '(none)', depth: 0, rawScore: 'cp 0', score: 0}), [o.fl_best, o.fl_null]);
    ok('G8: format_lines takes the threat from the first line\'s second move',
       o.fls_threat && o.fls_threat.bestmove === 'e2e4' && o.fls_threat.threat === 'e7e5' && o.fls_threat.lines.length === 2, o.fls_threat);
    ok('G8: ...a final bestmove that differs from the first pv wins, and then there is no threat',
       o.fls_override && o.fls_override.bestmove === 'd2d4' && o.fls_override.threat === '(none)', o.fls_override);
    ok('G8: ...no lines at all is one formatted empty line, and a one-move pv has no threat',
       J(o.fls_empty) === J({bestmove: '(none)', threat: '(none)', lines: [{move: '(none)', depth: 0, rawScore: 'mate 0', mate: 0}]})
       && o.fls_single.bestmove === 'd1h5' && o.fls_single.threat === '(none)', [o.fls_empty, o.fls_single]);
    ok('G8: _setup_hint names the hand-written Windows steps on win32 and the installer elsewhere',
       /sf18-native\.path beside this host/.test(o.hint.win32[0]) && /fetch-fairy-nets\.py/.test(o.hint.win32[1])
       && J(o.hint.darwin) === J(['re-run the native installer (see the README)', 're-run the installer to fetch the nets']) && J(o.hint.linux) === J(o.hint.darwin), o.hint);
    const rd = o.read || [];
    ok('G8: read_message reads consecutive length-prefixed frames, then None at the end of input',
       J(rd[0]) === J([{id: 1, cmd: 'ping'}, {id: 2}]), rd[0]);
    ok('G8: ...a short prefix and a prefix over the 8 MB cap both read as a closed port (None)', J(rd[1]) === '[null,null]' && J(rd[2]) === '[null,null]', rd.slice(1));
    ok('G8: the send queue writes a 4-byte little-endian length and the json.dumps bytes (non-ASCII escaped), and ends when the port is closed',
       o.send === '15000000' + Buffer.from('{"id": 3, "ok": true}').toString('hex') + '0f000000' + Buffer.from('{"x": "\\u00e9"}').toString('hex'), o.send);
    const net = o.net || {};
    ok('G8: _apply_variant_net gives standard chess, None and Chess960 the first sorted nn-* net',
       ['None', 'chess', 'fischerandom'].every(k => J(net[k]) === J([[['EvalFile', 'nn-a.nnue'], ['Use NNUE', true]], []])), net);
    ok('G8: ...a variant gets its own <variant>-*.nnue, and one with no net is logged with the setup hint',
       J(net.atomic) === J([[['EvalFile', 'atomic-x.nnue'], ['Use NNUE', true]], []])
       && J(net.crazyhouse) === J([[], ['no net for crazyhouse in D -- classical eval (HINT-nets)']]) && J(o.net_nodir) === '[]', [net.atomic, net.crazyhouse, o.net_nodir]);
    ok('G8: _apply_option skips managed and undeclared options, clamps a spin, passes a bool through, and switches the net on UCI_Variant',
       J(o.apply_option) === J([[['Skill Level', 0], ['Threads', true]], [null, 'atomic']]), o.apply_option);
    ok('G8: handle answers ping with the protocol, tags every reply with its id, and gives an error its own words, never none',
       J(o.handle) === J([{id: 1, ok: true, protocol: 2}, {id: 2, bestmove: 'e2e4', was: 2, done: true}, {id: 3, error: "unknown cmd 'zz'"},
           {id: 4, error: 'unknown cmd None'}, {id: 5, error: 'Tetrarch: boom'}, {id: 6, error: 'RuntimeError'}]), o.handle);
    const pi = o.parse_info || [];
    ok('G8: tetrarch parse_info reads every numeric field, the score and the pv',
       J(pi[0]) === J({depth: 9, seldepth: 12, multipv: 2, rawScore: 'cp 363', score: 363, nodes: 305328, nps: 1278456, hashfull: 7, time: 238, pv: ['h2h3', 'b8c8'], move: 'h2h3'}), pi[0]);
    ok('G8: ...a mate score is mate, and info string / non-info / empty lines are not lines',
       J(pi[1]) === J({depth: 4, rawScore: 'mate -2', mate: -2, pv: ['a1a2'], move: 'a1a2'}) && pi[2] === null && pi[3] === null && pi[4] === null, pi.slice(1, 5));
    ok('G8: ...unparsable numbers are dropped, an empty pv has no move, and a cut-off score is ignored',
       J(pi[5]) === J({rawScore: 'cp y', pv: [], move: null}) && pi[6] === null && J(pi[7]) === J({depth: 3}), pi.slice(5));
    ok('G8: an option is sent with booleans spelled the UCI way and other values alone',
       J(o.uci_value) === J(['true', 'false', 5, 'teams'].map(v => `setoption name X value ${v}`)), o.uci_value);
    ok('G8: tetrarch _resolve_repo: $TETRARCH_DIR first, tetrarch-path next, ../../Tetrarch when neither',
       J(o.resolve_repo) === J(['/env/T', '/q/T', '/a/Tetrarch']), o.resolve_repo);
    ok('G8: fetch-fairy-nets keeps standard and python-chess variants, drops duck and seirawan, and keeps all without python-chess',
       J(o.usable) === J([true, true, false, false, true]) && o.usable_nochess === true, [o.usable, o.usable_nochess]);
    ok('G8: ...its progress line has count, percentage, rate, elapsed and ETA',
       J(o.bar) === J(['   net 1/2   50.0/200.0 MB  25.0%   5.0 MB/s elapsed   10s ETA   30s', 'x    0.0/1.0 MB   0.0%   0.0 MB/s elapsed    0s ETA    0s']), o.bar);
    ok('G8: ...a certificate failure is recognised bare or wrapped in a URLError, nothing else is', J(o.cert) === J([true, true, false, false]), o.cert);
    const fm = o.fetch_main || [];
    ok('G8: ...a re-run with every usable net present fetches nothing and prunes stale and unusable nets only',
       fm[0] === 0 && J(fm[2]) === J(['atomic-b.nnue', 'nn-a.nnue', 'notes.txt'])
       && J((fm[1] || []).slice().sort()) === J(['   Fairy nets: all 2 present', '   Fairy nets: removed duck-c.nnue (a variant the native Fairy cannot play)',
           '   Fairy nets: removed old-z.nnue (no longer in the manifest)', '   Fairy nets: skipping duck (the native Fairy cannot play those variants)']), fm);
    ok('G8: ...and the extension\'s own net folder is refused with exit code 1', J(o.fetch_own) === '[1,true]', o.fetch_own);
})().catch(e => { fails++; console.log('FAIL G8: native host helper checks threw: ' + (e && e.stack || e)); });
// ---- REVIEW-960: chess.com Chess960 castling letters (Shredder-FEN GCgc, HAha) keep their rights ----
{
    const c = chessWorld({console});
    // chess.com game 156242624749's start; the KQkq spelling of the same position is the reference
    const run = (code) => vm.runInContext(code, c);
    const shred = run(`new Chess('fischerandom', 'bbrqknrn/pppppppp/8/8/8/8/PPPPPPPP/BBRQKNRN w GCgc - 0 1')`);
    const xfen = run(`new Chess('fischerandom', 'bbrqknrn/pppppppp/8/8/8/8/PPPPPPPP/BBRQKNRN w KQkq - 0 1')`);
    ok('REVIEW-960: GCgc reads as the same four rights and rooks as KQkq',
       shred.fen() === xfen.fen() && JSON.stringify(shred._rooksInitial) === JSON.stringify(xfen._rooksInitial), shred.fen());
    // one side only, and a named INNER rook: Ba1 Rb1 Kd1 Rh1 with "B" means the b1 rook castles long
    const one = run(`new Chess('fischerandom', '4k3/8/8/8/8/8/8/RR1K3R w B - 0 1')`);
    ok('REVIEW-960: a lone file letter gives only that side, and the named rook is the castling rook',
       one.fen().split(' ')[2] === 'Q' && one._rooksInitial.w.length === 1 && one._rooksInitial.w[0].square === 113, one.fen());
    // a chess.com 960 start: both sides castle short (king f-file to g, h-rook to f)
    const g = run(`(() => { const ch = new Chess('fischerandom', 'rbqnbknr/pppppppp/8/8/8/8/PPPPPPPP/RBQNBKNR w HAha - 0 1');
        for (const s of ['Nf3', 'Nf6', 'O-O', 'O-O']) { try { ch.move(s); } catch (e) { return 'illegal ' + s; } } return ch.fen(); })()`);
    ok('REVIEW-960: O-O after a HAha start is legal for both sides', /^rbqnbrk1\/.*\/RBQNBRK1 w - - /.test(g), g);
    // a king one step from where it castles to: the step and the castle have the same two squares
    const twice = (fen) => run(`(() => { const ch = new Chess('fischerandom', '${fen}'); return ch.moves({verbose: true}).filter(m => ch.move(m).san !== m.san || (ch.undo(), false)).map(m => m.san); })()`);
    ok('REVIEW-960: every listed move is played as itself, a castle by one step too',
       ['4k3/8/8/8/8/8/8/5K1R w K - 0 1', '4k3/8/8/8/8/8/8/R2K4 w Q - 0 1', '4k3/8/8/8/8/8/8/RK6 w Q - 0 1', '5k1r/8/8/8/8/8/8/4K3 b k - 0 1'].every(f => twice(f).length === 0) && run(`new Chess('fischerandom', '4k3/8/8/8/8/8/8/5K1R w K - 0 1').move({from: 'f1', to: 'g1'})`).san === 'Kg1');
}
// ---- a move as an engine, a puzzle file or a page writes it ----
{
    const {Chess} = chessWorld(), san = (v, fen, uci) => { try { return new Chess(v, fen).moveUci(uci).san; } catch (e) { return 'illegal'; } };
    const pawn = '8/P6k/8/8/8/8/8/K7 w - - 0 1';
    eq('moveUci: a promotion in either case, none without its piece, a drop with its check mark',
       [san('chess', pawn, 'a7a8n'), san('chess', pawn, 'a7a8Q'), san('chess', pawn, 'a7a8'), san('crazyhouse', '4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'N@c7+')],
       ['a8=N', 'a8=Q', 'illegal', 'N@c7']);
}
// ---- audit 3.1.343 GENERALJS-VIS-20: a puzzle import reports raw bytes read of file.size (for % and ETA) ----
(async () => {
    const db = {objectStoreNames: {contains: () => true}, close() {},
        transaction() { const tx = {}; tx.objectStore = () => ({put() {}}); setTimeout(() => tx.oncomplete && tx.oncomplete()); return tx; }};
    // the real web streams: the counter has to sit BEFORE the decoder for the bytes to be raw bytes
    const c = vm.createContext({setTimeout, DOMException, TextDecoderStream, TransformStream,
        indexedDB: {open() { const r = {result: db}; setTimeout(() => r.onsuccess && r.onsuccess()); return r; }}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/puzzle-db.js', 'utf8'), c);
    // 25,000 rows = one 20,000-row batch mid-file; a two-byte character so bytes != characters
    const text = 'PuzzleId,FEN,Moves,Rating\n' + 'Ä,8/8/8/8/8/8/4P3/4K2k w - - 0 1,e2e4 h1g1,1500\n'.repeat(25000);
    const raw = new TextEncoder().encode(text);
    const file = {size: raw.length, stream: () => new ReadableStream({start(ctl) {
        for (let i = 0; i < raw.length; i += 65536) ctl.enqueue(raw.slice(i, i + 65536));
        ctl.close(); }})};
    const progress = [];
    const res = await c.PuzzleDB.importCsv(file, (p) => progress.push(p));
    const mid = progress[0] || {}, last = progress[progress.length - 1] || {};
    ok('GENERALJS-VIS-20: progress carries the file size and the raw bytes read so far (mid-file: between 0 and the size)',
       res.rows === 25000 && mid.size === raw.length && mid.bytes > 0 && mid.bytes < raw.length, [res, mid]);
    ok('GENERALJS-VIS-20: ...and the last report has read every byte (100%)', last.bytes === raw.length && last.rows === 25000, last);
})().catch(e => { fails++; console.log('FAIL GENERALJS-VIS-20: puzzle import byte checks threw: ' + (e && e.stack || e)); });
