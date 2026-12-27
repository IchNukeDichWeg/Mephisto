// Mephisto offscreen engine host. The WASM builds are pthread (SharedArrayBuffer) builds and need a
// cross-origin-isolated extension-origin context that the game page cannot see (issue #35 §3.1/§3.3).
// One engine per port: the page that wants one connects as `mephisto-engine:<name>` when this document stands (the
// worker's ensureOffscreen), and the engine lives as long as the port. The page closes it, or the browser does with
// the page, so a tab that is closed, left or crashed leaves no search behind.
//   page -> host: {init: {engine, variant, maiaLevel?, elos?}} first, then {uci: line}
//   host -> page: {kind: 'ready' | 'line' (line) | 'error' (error)}

const engineMap = {
    'stockfish-19-nnue': 'stockfish-19/sf_19.js',
    'stockfish-19-small-nnue': 'stockfish-19-small/sf_19_smallnet.js',
    'stockfish-18-nnue': 'stockfish-18/sf_18.js',
    'stockfish-11-hce': 'stockfish-11-hce/sfhce.js',
    'fairy-stockfish-14-nnue': 'fairy-stockfish-14/fsf_14.js',
    // largeboards=yes, the only build with shogi and xiangqi; separate because it is slower at everything
    'fairy-stockfish-14-large-nnue': 'fairy-stockfish-14-large/fsf_14_large.js',
};
// Fairy-Stockfish ships one NNUE net per variant (it can't recommend its own like mainline SF).
const variantNnueMap = {
    'chess': 'nn-46832cfbead3.nnue',
    'fischerandom': 'nn-46832cfbead3.nnue',
    'crazyhouse': 'crazyhouse-8ebf84784ad2.nnue',
    'kingofthehill': 'kingofthehill-978b86d0e6a4.nnue',
    '3check': '3check-cb5f517c228b.nnue',
    'antichess': 'antichess-dd3cbe53cd4e.nnue',
    'atomic': 'atomic-2cf13ff256cc.nnue',
    'horde': 'horde-28173ddccabe.nnue',
    'racingkings': 'racingkings-636b95f085e3.nnue',
    'duck': 'duck-ba21f91f5d81.nnue',
    'minihouse': 'minihouse-d415b4dbfe2c.nnue',
    'seirawan': 'seirawan-432c65fe71fc.nnue',
    'chaturanga': 'chaturanga-1889e98f8d54.nnue',
    // large build only
    'shogi': 'shogi-878ca61334a7.nnue',
    'xiangqi': 'xiangqi-c07e94a5c7cb.nnue',
};

const ENGINE_PORT = 'mephisto-engine:';
const clients = new Set();   // one for each open port

function send(client, payload) {
    if (client.closed) return;
    // every engine's output funnels through here, so this is the one place that sees a search end
    if (payload.kind === 'line' && /^bestmove/.test(payload.line || '')) client.searching = Math.max(0, client.searching - 1);
    client.port.postMessage(payload);
}

chrome.runtime.onConnect.addListener(port => {
    if (!port.name.startsWith(ENGINE_PORT)) return;
    const client = {
        name: port.name.slice(ENGINE_PORT.length),   // for the diagnostics only
        port,
        init: null,      // the engine it asked for
        engine: null,    // that engine, once it is loaded with its nets
        loading: false,
        failedAt: 0,     // when its last load failed
        queue: [],       // uci lines that came before the engine was ready
        searching: 0,    // gos without a bestmove yet: a superseded search's bestmove lands after the new go
        closed: false,
    };
    clients.add(client);
    port.onMessage.addListener(msg => {
        if (!msg.init) return hearUci(client, msg.uci);
        client.init = msg.init;
        startEngine(client);
    });
    port.onDisconnect.addListener(() => closeClient(client));
});

function closeClient(client) {
    client.closed = true;   // first: the engine's last words, and a load still under way, belong to nobody now
    clients.delete(client);
    freeEngine(client.engine);
    client.engine = null;
    maybeGoIdle();
}

// Nets may be absent from the build and are then fetched on first use (model-fetch.js: bundled ->
// .partN -> cache -> the assets release, SHA-256 checked). Progress arrives as `info string mephisto-download`.
async function fetchNnue(base, nnue, onProgress) {
    return new Uint8Array(await (await import('/src/offscreen/model-fetch.js')).fetchModel(base, nnue, onProgress));
}

// FREEING A WASM ENGINE. The build exposes only `uci`, and a `stop` alone frees nothing: three Game
// Reviews at Normal peaked at 4.7, 7.0, 9.1 GB. `quit` takes the build's clean exit (ends its workers,
// wakes its Atomics.waitAsync): peaks 4.3 GB, back to 1.6 GB ~15 s later (M5 Pro, CfT 152, 25.11.2026).
// Backstop: a `quit` behind a running search can leave the pthreads spinning (395% CPU measured), so
// every em-pthread Worker is filed under the Memory it is handed, each load runs on a Memory made here,
// and QUIT_GRACE_MS after the quit that Memory's workers are terminated. 30 classifier runs at Normal
// went 33 GB and OOM without it, flat 6.4-6.7 GB with it.
const ENGINE_MEMORY = {initial: 1024, maximum: 32768, shared: true};   // what all six builds make for themselves
const QUIT_GRACE_MS = 1500;
const workersByMemory = new Map();   // WebAssembly.Memory -> Set<Worker>
const memoryOf = new WeakMap();      // engine instance -> the Memory it was loaded with
const NativeWorker = globalThis.Worker;
const canTrackWorkers = typeof NativeWorker === 'function' && typeof WebAssembly !== 'undefined';
if (canTrackWorkers) {
    globalThis.Worker = class extends NativeWorker {
        constructor(url, opts) {
            super(url, opts);
            this.__pthread = !!opts && opts.name === 'em-pthread';
        }
        postMessage(msg, ...rest) {
            const v = this.__pthread && !this.__memory && msg && typeof msg === 'object'
                && Object.values(msg).find(x => x instanceof WebAssembly.Memory);
            if (v) {
                this.__memory = v;
                if (!workersByMemory.has(v)) workersByMemory.set(v, new Set());
                workersByMemory.get(v).add(this);
            }
            return super.postMessage(msg, ...rest);
        }
    };
}

// A build whose memory differs from ENGINE_MEMORY refuses ours at link time and loads on its own.
async function instantiate(module) {
    if (!canTrackWorkers) return module.default();
    const memory = new WebAssembly.Memory(ENGINE_MEMORY);
    let engine;
    try { engine = await module.default({wasmMemory: memory}); } catch (e) {
        for (const w of workersByMemory.get(memory) || []) { try { w.terminate(); } catch (e2) { /* */ } }
        workersByMemory.delete(memory);
        return module.default();
    }
    memoryOf.set(engine, memory);
    return engine;
}

// The stop flushes a bestmove, which send() keeps from a closed client. Maia adapters release via terminate().
function freeEngine(engine) {
    if (!engine) return;
    try { engine.uci?.('stop'); } catch (e) { /* */ }
    try { engine.terminate?.(); } catch (e) { /* */ }
    try { engine.uci?.('quit'); } catch (e) { /* */ }
    const memory = memoryOf.get(engine);
    memoryOf.delete(engine);
    if (!memory) return;
    setTimeout(() => {
        for (const w of workersByMemory.get(memory) || []) { try { w.terminate(); } catch (e) { /* already gone */ } }
        workersByMemory.delete(memory);
    }, QUIT_GRACE_MS);
}

// Closing this document is what reclaims the workers; only after a while, since the panel re-inits on
// every engine switch.
const IDLE_CLOSE_MS = 30000;
let idleTimer = null;
// Loads and screen reads under way. They count without a client too: a close in the middle loses the first
// download of a net (up to 112 MB) that a closed popup began, or the read of a panel with a native engine.
let jobs = 0;
const busy = () => clients.size > 0 || jobs > 0;
function maybeGoIdle() {
    clearTimeout(idleTimer);
    if (busy()) return;
    idleTimer = setTimeout(() => {
        if (busy()) return;   // somebody came back
        // Close ourselves in the same tick as the check: asking the worker opens a gap in which a new
        // engine gets killed (seen once as `owed=1 last-frame=2238ms go=go infinite`).
        try { window.close(); } catch (e) { /* fall back to staying open; costs memory, not CPU */ }
    }, IDLE_CLOSE_MS);
}

// Create a client's engine and load its net(s); Hash/Threads/MultiPV/ucinewgame arrive later as uci lines.
async function startEngine(client) {
    client.loading = true;
    jobs++;
    try {
        const engine = await loadEngine(client);
        if (client.closed) return freeEngine(engine);
        client.engine = engine;
        // everything the page sent meanwhile, in order
        for (const line of client.queue.splice(0)) tell(client, line);
        send(client, {kind: 'ready'});
    } catch (e) {
        client.failedAt = Date.now();
        send(client, {kind: 'error', error: String(e)});
    } finally {
        client.loading = false;
        jobs--;
        maybeGoIdle();
    }
}

function tell(client, line) {
    try { client.engine.uci(line); } catch (e) { send(client, {kind: 'error', error: String(e)}); }
}

// A failed load is tried again with the next line, but not for this long: every line would fetch the net anew and
// raise the error again. The lines sent meanwhile wait, options, position and go, or the engine came back idle.
const RELOAD_BACKOFF_MS = 30000;
function hearUci(client, line) {
    if (/^go\b/.test(line)) client.searching++;
    if (client.engine) return tell(client, line);
    client.queue.push(line);
    if (!client.loading && !/^(stop|quit)\b/.test(line) && Date.now() - client.failedAt > RELOAD_BACKOFF_MS) startEngine(client);
}

// The nets that play without a search, each behind a UCI adapter driven like any engine.
const lc0 = async (listen, level, net) => (await import('/src/offscreen/maia.js')).createMaiaEngine(level, listen, net);
const MAIA_LOADERS = {
    'maia': (listen, level) => lc0(listen, level || '1500'),
    'maia2': async (listen, level, elos) => (await import('/src/offscreen/maia2.js')).createMaia2Engine(listen, elos?.[0], elos?.[1]),
    'maia3': async (listen, level) => (await import('/src/offscreen/maia3.js')).createMaia3Engine(listen, level),
    // lc0 net trained on Lichess Elite games; verified move-for-move against lc0 at nodes=1
    'elite-leela': (listen) => lc0(listen, null, {dir: '/lib/engine/elite', file: 'elite-leela.onnx'}),
};

async function loadEngine(client) {
    const {engine: engineName, variant, maiaLevel, elos} = client.init;
    const listen = (line) => send(client, {kind: 'line', line});
    if (MAIA_LOADERS[engineName]) return MAIA_LOADERS[engineName](listen, maiaLevel, elos);
    // a name with no file is a bug upstream: say which engine, not a module-fetch TypeError
    if (!engineMap[engineName]) throw new Error(`no such engine: ${engineName}`);
    const path = `/lib/engine/${engineMap[engineName]}`;
    const engine = await instantiate(await import(path));
    engine.listen = listen;
    engine.onError = (e) => send(client, {kind: 'error', error: String(e)});
    // Not the client's engine yet: uci arriving mid-load queues, so a 'go' cannot search with no net.
    try {
        if (!client.closed && engineName.includes('nnue')) await loadNets(engine, engineName, path.slice(0, path.lastIndexOf('/')), variant, client);
    } catch (e) {
        // silenced first: the bestmove its stop flushes would pass for an answer
        engine.listen = engine.onError = () => {};
        freeEngine(engine);
        throw e;
    }
    return engine;
}

async function loadNets(engine, engineName, dir, variant, client) {
    const note = (m) => engine.listen(`info string ${m}`);
    if (!engineName.startsWith('fairy-')) {
        const nets = [];
        for (let i = 0; ; i++) { const n = engine.getRecommendedNnue(i); if (!n || nets.includes(n)) break; nets.push(n); }
        for (const [i, n] of nets.entries()) engine.setNnueBuffer(await fetchNnue(dir, n, note), i);
        return;
    }
    // Fairy silently ignores an unknown UCI_Variant and analyses standard chess instead
    // (this build declares 84 variants, duck is not one), so ask its handshake and tell the panel.
    // Declaring duck is not enough: this build's move list holds about 1,000 moves, duck positions
    // often have more, and the engine then crashes. It needs a rebuild with a longer list.
    const declared = await fairyVariants(engine);
    if (client.closed) return;   // and do not start its net download
    const supported = !declared.length || declared.includes(variant);
    if (!supported) note(`mephisto-unsupported-variant ${variant}`);
    engine.uci(`setoption name UCI_Variant value ${variant}`);
    // a refused variant stays on chess, so it gets the chess net; Fairy's nets live in nnue/
    const net = (supported && variantNnueMap[variant]) || variantNnueMap['chess'];
    engine.setNnueBuffer(await fetchNnue(`${dir}/nnue`, net, note), 0);
}

// The variants the build says it has, [] when it says nothing within 3 s.
function fairyVariants(engine) {
    return new Promise((resolve) => {
        const found = [], listen = engine.listen;
        const done = () => { clearTimeout(timer); engine.listen = listen; resolve(found); };
        const timer = setTimeout(done, 3000);
        engine.listen = (line) => {
            listen(line);
            const m = /option name UCI_Variant type combo default \S+ (.*)$/.exec(line || '');
            if (m) found.push(...m[1].split(/\s+/).filter(w => w && w !== 'var'));
            if (/^uciok/.test(line || '')) done();
        };
        engine.uci('uci');
    });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // Screenshot -> FEN, here because onnxruntime-web and the same-origin .onnx bytes are.
    if (msg && msg.recognizeBoard) {
        jobs++;
        clearTimeout(idleTimer);
        import('/src/offscreen/vision.js')
            .then(m => m.recognize(msg.recognizeBoard,
                (note) => chrome.runtime.sendMessage({visionProgress: {tabId: msg.recognizeBoard.tabId, note}})))
            .then(sendResponse)
            .catch(e => sendResponse({error: String(e)}))
            .finally(() => { jobs--; maybeGoIdle(); });
        return true;
    }
    // what the host actually holds, for the diagnostics the panel cannot see from its side
    if (msg && msg.offscreenStat) {
        const names = (which) => [...clients].filter(which).map(c => c.name);
        sendResponse({clients: names(c => c.engine), searching: names(c => c.searching), loading: names(c => c.loading),
                      queued: Object.fromEntries([...clients].map(c => [c.name, c.queue.length]))});
        return;
    }
    // The worker found this document and is about to hand it a client: push a pending idle close back,
    // or the close can land between its check and the client's port, which then reaches nobody.
    if (msg && msg.offscreenHold) { maybeGoIdle(); sendResponse({held: true}); }
});

// a document nobody uses closes too (a panel with a native engine opens one and starts nothing in it)
maybeGoIdle();
