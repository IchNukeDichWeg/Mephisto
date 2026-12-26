// Logic checks: ee-host.js, chess.com's own engines on this machine: their sandboxes and their downloads.
// Run alone with: node test/logic/ee-host.test.js
const {vm, ok, eq, source} = require('./harness');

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
        MephistoReviewCore: {toWhiteCp: (cp) => cp},
        chrome: {runtime: {getURL: (p) => p}},
        document: {createElement: frame, body: {appendChild(f) { live.add(f); f.onload(); }}},
        window: {addEventListener: (t, l) => heard.add(l), removeEventListener: (t, l) => heard.delete(l)}, ...state});
    c.self = c;
    const names = /export \{([^}]*)\}/.exec(source('src/options/pages/review/ee-host.js'))[1];
    return {ee: vm.runInContext(source('src/options/pages/review/ee-host.js').replace(/^export \{[^}]*\};?\s*$/m, '') + `\n({${names}})`, c), heard, live, c};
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
