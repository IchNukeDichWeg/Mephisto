// Logic checks: ee-host.js, chess.com's own engines on this machine: their sandboxes and their downloads.
// Run alone with: node test/logic/ee-host.test.js
const {vm, ok, eq, source, chessWorld} = require('./harness');

const CORE = chessWorld({}, ['src/scripts/classify-core.js', 'src/options/pages/review/review-core.js']).self.MephistoReviewCore;
// The module in a world of its own. `sandbox(line, reply)` plays the engine in the hidden frame.
function eeWorld({sandbox = () => {}, ...state} = {}) {
    const heard = new Set(), live = new Set();
    const frame = () => {
        const f = {style: {}, contentWindow: {postMessage(m) {
            const reply = (d) => setTimeout(() => { for (const l of [...heard]) l({source: f.contentWindow, data: d}); }, 0);
            if (m.cmd === 'boot') reply({type: 'booted'});
            if (m.cmd === 'send') sandbox(m.line, (line) => reply({type: 'line', line}));
        }}, remove() { live.delete(f); }};
        return f;
    };
    const c = vm.createContext({console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Error, URL, Blob, TextDecoder, AbortController, AbortSignal,
        MephistoReviewCore: CORE,
        chrome: {runtime: {getURL: (p) => p}},
        document: {createElement: frame, body: {appendChild(f) { live.add(f); f.onload(); }}},
        window: {addEventListener: (t, l) => heard.add(l), removeEventListener: (t, l) => heard.delete(l)}, ...state});
    c.self = c;
    const names = /export \{([^}]*)\}/.exec(source('src/options/pages/review/ee-host.js'))[1];
    return {ee: vm.runInContext(source('src/scripts/idb-kv.js') + source('src/options/pages/review/ee-host.js').replace(/^export \{[^}]*\};?\s*$/m, '') + `\n({${names}})`, c), heard, live, c};
}
const settle = (p) => p.then(() => 'done', (e) => e.message);
const within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(r, ms, 'still going'))]);

// ---- Stop ends chess.com's Stockfish inside a position, not after it (minutes at depth 26)
(async () => {
    const answers = {uci: 'uciok', isready: 'readyok'};
    const w = eeWorld({sandbox: (line, reply) => { if (answers[line]) reply(answers[line]); }});   // `go` is never answered
    let stop = false;
    const positions = Array.from({length: 4}, () => ({fen: '8/8/8/8/8/8/8/8 w - - 0 1', turn: 'w'}));
    const run = settle(w.ee.sfSearch({js: '', wasm: new ArrayBuffer(4)}, positions, {depth: 26, workers: 2, uciMoves: ['e2e4', 'e7e5', 'g1f3'], isCancelled: () => stop}));
    eq('Stockfish of chess.com: a search goes on until Stop', [await within(run, 300), w.live.size], ['still going', 2]);
    stop = true;
    eq('Stockfish of chess.com: Stop ends the position under way', await within(run, 5000), 'stopped');
    ok('Stockfish of chess.com: ...and every sandbox and listener is gone', !w.live.size && !w.heard.size, [w.live.size, w.heard.size]);
})();

// ---- what one position of that search is asked, and what is kept of the answer
(async () => {
    const said = [];
    const w = eeWorld({sandbox: (line, reply) => {
        said.push(line);
        if (line === 'uci') reply('uciok');
        if (line === 'isready') reply('readyok');
        if (line.startsWith('go')) ['info depth 9 multipv 1 score cp 70 pv a7a6', 'info depth 10 multipv 1 score cp 25 pv e7e5 g1f3', 'info depth 10 multipv 2 score mate -3 pv g8h6',
            'info depth 11 multipv 1 score cp 90 pv b8c6', 'bestmove e7e5'].forEach(reply);
    }});
    const positions = [{fen: 'START', turn: 'w'}, {fen: 'AFTER', turn: 'b'}];
    await w.ee.sfSearch({js: '', wasm: new ArrayBuffer(4)}, positions, {depth: 10, workers: 1, multipv: 2, uciMoves: ['e2e4']});
    eq('Stockfish of chess.com: a position is asked with the moves that led to it, at the tier\'s depth',
       said.filter(l => /^(position|go)/.test(l)), ['position fen START moves', 'go depth 10', 'position fen START moves e2e4', 'go depth 10']);
    eq('Stockfish of chess.com: ...and keeps the two lines of that depth, from White\'s side', positions.map(p => [p.depth, p.lines.map(l => [Math.sign(l.cp), l.pv.join(' ')])]),
       [[10, [[1, 'e7e5 g1f3'], [-1, 'g8h6']]], [10, [[-1, 'e7e5 g1f3'], [1, 'g8h6']]]]);
})().catch((e) => ok('Stockfish of chess.com: one position threw ' + e, false));

// ---- the limits: their Stockfish may be slow but not silent, the classifier has one limit for the whole answer
(async () => {
    const talking = (lines) => (line, reply) => {
        if (line === 'uci') reply('uciok');
        if (line === 'isready') reply('readyok');
        if (!/^go/.test(line)) return;
        for (let i = 1; i <= lines; i++) setTimeout(reply, i * 60, i < 15 ? 'info string still here' : 'bestmove e2e4');
    };
    const search = (lines) => settle(eeWorld({sandbox: talking(lines)}).ee.sfSearch({js: '', wasm: new ArrayBuffer(4)}, [{fen: 'F', turn: 'w'}], {depth: 26, workers: 1, uciMoves: [], timeoutMs: 450}));
    const grade = (lines) => settle(eeWorld({sandbox: talking(lines)}).ee.eeRun({js: '', wasm: new ArrayBuffer(4)}, ['go'], {timeoutMs: 450}));
    eq('time limits of chess.com\'s engines', await Promise.all([search(15), search(3), search(0), grade(15)]),
       ['done', 'Stockfish stopped answering', 'Stockfish stopped answering', 'the explanation engine did not answer']);
})();

// ---- the downloads: a server that goes silent ends one, and a file cut short is not stored
(async () => {
    const wasm = new Uint8Array([0, 97, 115, 109, 1, 2, 3, 4]);
    // the server sends `parts`, then ends, or with `hang` says nothing more until the request is given up
    const download = async (parts, headers = {}, hang = false) => {
        const puts = [];
        const w = eeWorld({setTimeout: (f, ms) => setTimeout(f, ms >= 30000 ? 40 : ms), Uint8Array,
            fetch: async (url, {signal}) => {
                let i = 0;
                return {ok: true, status: 200, headers: {get: (h) => headers[h] || null}, text: async () => 'the js', body: {getReader: () => ({read: () => i < parts.length
                    ? Promise.resolve({done: false, value: parts[i++]}) : !hang ? Promise.resolve({done: true}) : new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason)))})}};
            },
            indexedDB: {open() { const rq = {}; setTimeout(() => { rq.result = {close() {}, transaction() { const tx = {objectStore: () => ({put: (v, k) => { puts.push(k); setTimeout(() => tx.oncomplete(), 0); return {}; }})}; return tx; }}; rq.onsuccess(); }, 0); return rq; }}});
        return [await within(settle(w.ee.sfDownload(() => {}, 'sf')), 1000), puts.length];
    };
    eq('download: a whole engine is stored', await download([wasm.slice(0, 5), wasm.slice(5)], {'content-length': '8'}), ['done', 2]);
    eq('download: a server that never begins ends it', await download([], {}, true), ['sf.wasm: the server stopped answering', 0]);
    eq('download: a server that goes silent ends it', await download([wasm.slice(0, 5)], {'content-length': '8'}, true), ['sf.wasm: the server stopped answering', 0]);
    eq('download: an engine cut short is refused', await download([wasm.slice(0, 5)], {'content-length': '8'}), ['sf.wasm: only 5 of 8 bytes came', 0]);
    eq('download: the length of a compressed body is not the file\'s', await download([wasm], {'content-length': '5', 'content-encoding': 'br'}), ['done', 2]);
})();

// ---- an engine stored as bytes is read once more as bytes, then lies there as a Blob
(async () => {
    const read = async (full) => {
        const stored = new Map([['js:1.130.70', 'the js'], ['wasm:1.130.70', new Uint8Array([0, 97, 115, 109]).buffer]]);
        const w = eeWorld({indexedDB: {open() { const rq = {}; setTimeout(() => { rq.result = {close() {}, transaction() {
            const tx = {objectStore: () => ({get: (k) => done({result: stored.get(k)}), put: (v, k) => (full ? done({}, 'onabort') : done({}, 'oncomplete', stored.set(k, v)))})};
            const done = (r, end = 'oncomplete') => { setTimeout(() => { r.onsuccess?.(); tx[end](); }, 0); return r; };
            return tx; }}; rq.onsuccess(); }, 0); return rq; }}});
        const got = await within(settle(w.ee.eeCached().then(a => { w.got = a; })), 1000), was = stored.get('wasm:1.130.70');
        return [got, w.got?.bytes, w.got?.wasm instanceof Blob, was instanceof Blob];
    };
    eq('stored engine: bytes come back as a Blob, and are stored as one', await read(false), ['done', 10, true, true]);
    eq('stored engine: ...on a full disk it is still used', await read(true), ['done', 10, true, false]);
})();
