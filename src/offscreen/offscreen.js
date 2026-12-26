// Mephisto offscreen engine host. The WASM builds are pthread (SharedArrayBuffer) builds and need a
// cross-origin-isolated extension-origin context that the game page cannot see (issue #35 §3.1/§3.3).
// One engine per panel, keyed by clientId. Protocol (chrome.runtime.sendMessage):
//   popup -> offscreen: {toOffscreen, clientId, cmd: 'init' (engine, variant, maiaLevel?) | 'uci' (line) | 'dispose'}
//   offscreen -> popup: {fromOffscreen, clientId, kind: 'ready' | 'line' (line) | 'error' (error)}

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

const clients = {}; // clientId -> engine instance
const pending = {}; // clientId -> uci lines sent before the engine finished loading
// What a client asked for, so an engine the abandon sweep threw away respawns on its next `uci` line
// with the same init and its setoptions (Threads, Hash, MultiPV...) replayed first.
const initArgs = {}; // clientId -> [engine, variant, maiaLevel, elos]
const sticky = {};   // clientId -> {option name: its last `setoption` line}
// clientId -> load generation. Two inits in a row (a Fairy net takes seconds) finish in completion
// order, so each load abandons itself once a newer init or a dispose has bumped this.
const epoch = {};
// clientId -> {name, engine}: an instance whose net download failed, taken back by the next load of
// the same engine. The panel retries every 30 s, and each retry would otherwise build a new 64 MB+ heap.
const spare = {};

function send(clientId, payload) {
    // every engine's output funnels through here, so this is the one place that sees a search end
    if (payload && payload.kind === 'line' && /^bestmove/.test(payload.line || '')) searching[clientId] = Math.max(0, (searching[clientId] || 0) - 1);
    try { chrome.runtime.sendMessage({fromOffscreen: true, clientId, ...payload}); } catch (e) { /* no receiver */ }
}

// Orphaned searches. Nothing tears this document down when a panel dies without a goodbye (navigation,
// reload, crash), and `go infinite` on a pthread build then pins every core (seen: ~400% CPU with
// everything closed). A panel pings every 15 s; a search whose owner went quiet is stopped.
const LEASE_MS = 60000;
const ABANDON_MS = 300000;   // 5 min of silence: the panel is gone, not just thinking
const LEASE_SWEEP_MS = 20000;
const lastSeen = {};   // clientId -> when its panel last spoke to us
// clientId -> gos not yet answered by a bestmove. A count: a superseded search's bestmove lands after
// the new go, and a flag cleared there would lose sight of the live search.
const searching = {};

function orphanedSearches(now, lease = LEASE_MS) {
    return Object.keys(searching).filter(id => searching[id] && now - (lastSeen[id] || 0) > lease);
}

// A sweep far later than LEASE_SWEEP_MS means the machine slept: timers stop in suspend, Date.now() does
// not, so every silence measured now includes the sleep. The first sweep after wake can run before the
// panels' 15 s pings, and it stopped every search and, after 5 min, disposed every engine with its
// bestmove swallowed (a running Game Review then failed after 180 s). Such a sweep re-stamps every client
// and stops nothing. LEASE_MS + one sweep stays above the ~60 s spacing hidden-page throttling can give.
const SLEEP_GAP_MS = LEASE_MS + LEASE_SWEEP_MS;
let lastSweepAt = Date.now();

function stopOrphanedSearches(now = Date.now()) {
    const gap = now - lastSweepAt;
    lastSweepAt = now;
    if (gap > SLEEP_GAP_MS) {
        console.log(`[Mephisto] offscreen: ${Math.round(gap / 1000)} s without a sweep -- woke from sleep, leases renewed`);
        for (const id of Object.keys(lastSeen)) lastSeen[id] = now;
        return;
    }
    for (const id of orphanedSearches(now)) {
        console.log(`[Mephisto] offscreen: lease expired for ${id} -- stopping an orphaned search`);
        searching[id] = 0;
        try { clients[id]?.uci('stop'); } catch (e) { /* engine already gone */ }
    }
    for (const id of Object.keys(clients)) {
        if (now - (lastSeen[id] || 0) <= ABANDON_MS) continue;
        console.log(`[Mephisto] offscreen: ${id} abandoned -- disposing its engine`);
        disposeClient(id);
        delete pending[id];   // lines meant for the engine just thrown away; a respawn starts clean
        delete lastSeen[id];
    }
    // a failed download's parked instance is not in clients[]; its initArgs stay for a respawn
    for (const id of Object.keys(spare)) {
        if (!clients[id] && !loading.has(id) && now - (lastSeen[id] || 0) > ABANDON_MS) dropSpare(id);
    }
}
setInterval(stopOrphanedSearches, LEASE_SWEEP_MS);

// A closed options page sends no dispose. Its engines (Analysis, Game Review) hold a port that the
// browser closes with the page, so an unannounced close frees the engine at once. Only the NEWEST port
// of a client id counts (a rebuilt engine re-inits the same id); a deliberate dispose says `release`.
const LEASE_PORT = 'mephisto-engine-lease:';
const leaseOwner = {};   // clientId -> the port of the page holding it now
chrome.runtime.onConnect?.addListener(port => {
    if (!port.name?.startsWith(LEASE_PORT)) return;
    const clientId = port.name.slice(LEASE_PORT.length);
    leaseOwner[clientId] = port;
    let released = false;
    port.onMessage.addListener(m => { if (m && m.release) released = true; });
    port.onDisconnect.addListener(() => {
        if (leaseOwner[clientId] !== port) return;
        delete leaseOwner[clientId];
        if (released) return;
        console.log(`[Mephisto] offscreen: the page holding ${clientId} closed -- disposing its engine`);
        forgetClient(clientId);
        maybeGoIdle();
    });
});

// Nets may be absent from the build and are then fetched on first use (model-fetch.js: bundled ->
// .partN -> cache -> the assets release, SHA-256 checked). Progress arrives as `info string mephisto-download`.
async function fetchNnue(base, nnue, onProgress) {
    return (await import('/src/offscreen/model-fetch.js')).fetchModel(base, nnue, onProgress);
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

// Silence it BEFORE calling this: the stop flushes a bestmove. Maia adapters release via terminate().
function freeEngine(engine) {
    if (!engine) return;
    try { engine.uci?.('stop'); } catch (e) { /* */ }
    try { engine.terminate?.(); } catch (e) { /* */ }
    const memory = memoryOf.get(engine);
    memoryOf.delete(engine);
    if (!memory) return;
    try { engine.uci('quit'); } catch (e) { /* */ }
    setTimeout(() => {
        for (const w of workersByMemory.get(memory) || []) { try { w.terminate(); } catch (e) { /* already gone */ } }
        workersByMemory.delete(memory);
    }, QUIT_GRACE_MS);
}

function dropSpare(clientId) {
    if (spare[clientId]) freeEngine(spare[clientId].engine);
    delete spare[clientId];
}

// Disposed on purpose: everything goes, so a late command never brings it back.
function forgetClient(clientId) {
    disposeClient(clientId);
    dropSpare(clientId);
    for (const map of [pending, lastSeen, initArgs, sticky]) delete map[clientId];
}

function disposeClient(clientId) {
    epoch[clientId] = (epoch[clientId] || 0) + 1; // invalidate any load still in flight
    const engine = clients[clientId];
    delete searching[clientId];
    // lastSeen stays: initEngine disposes right after the init stamped it, and a client silent until
    // 'ready' would otherwise lose its fresh engine to the next sweep.
    if (!engine) return;
    // silenced first: its flushed bestmove would read as an answer to the panel's current position
    engine.listen = () => {};
    freeEngine(engine);
    delete clients[clientId];
    maybeGoIdle();
}

// Closing this document is what reclaims the workers; only after a while, since the panel re-inits on
// every engine switch.
const IDLE_CLOSE_MS = 30000;
let idleTimer = null;
// Loads in flight count as busy (a loading engine is not in clients[] yet). Valued by the generation
// of the NEWEST load, so a superseded load cannot clear the mark of the one that replaced it.
const loading = new Map();
// A screen read counts too: with a native or cloud engine there is no client here, and a close
// mid-read loses the read and any first-use model download.
let recognizing = 0;
const busy = () => Object.keys(clients).length > 0 || loading.size > 0 || recognizing > 0;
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

// Create (or replace) the engine for one panel and load its net(s); Hash/Threads/MultiPV/ucinewgame
// arrive later as 'uci' commands. A failed load blocks the respawn for RELOAD_BACKOFF_MS, or every
// following line would refetch the net and raise the error again.
const RELOAD_BACKOFF_MS = 30000;
const loadFailedAt = {};
function startEngine(clientId, ...args) {
    const run = initEngine(clientId, ...args);
    const gen = epoch[clientId];   // initEngine bumped it synchronously, before its first await
    return run.catch(e => {
        if (epoch[clientId] !== gen) return;   // a superseded load's failure belongs to nobody
        loadFailedAt[clientId] = Date.now();
        send(clientId, {kind: 'error', error: String(e)});
    });
}

async function initEngine(clientId, engineName, variant, maiaLevel, elos) {
    disposeClient(clientId); // also bumps the generation, so ours is the newest from here on
    const gen = epoch[clientId];
    loading.set(clientId, gen);
    try {
        return await loadEngine(clientId, engineName, variant, maiaLevel, elos);
    } finally {
        if (loading.get(clientId) === gen) loading.delete(clientId);   // a newer load owns the mark
        maybeGoIdle();   // a FAILED load leaves nothing behind, and this document must still be able to close
    }
}

async function loadEngine(clientId, engineName, variant, maiaLevel, elos) {
    const gen = epoch[clientId];
    // checked after every await, and again immediately before publishing
    const superseded = () => epoch[clientId] !== gen;
    // a replaced load's progress, handshake and notes must not reach the engine that replaced it
    const say = (payload) => { if (!superseded()) send(clientId, payload); };
    const abandon = (engine) => { freeEngine(engine); maybeGoIdle(); };
    // a parked instance of ANOTHER engine is never taken back, so free it now
    if (spare[clientId] && spare[clientId].name !== engineName) dropSpare(clientId);
    // Maia family: a UCI adapter running one onnxruntime forward pass, driven like any engine.
    if (['maia', 'maia2', 'maia3', 'elite-leela'].includes(engineName)) {
        // they emit through this callback, not engine.listen, so the dispose gate is the epoch
        const emit = (line) => { if (!superseded()) send(clientId, { kind: 'line', line }); };
        const engine = engineName === 'maia2'
            ? await (await import('/src/offscreen/maia2.js')).createMaia2Engine(emit, elos?.[0], elos?.[1])
            : engineName === 'maia3'
            ? await (await import('/src/offscreen/maia3.js')).createMaia3Engine(emit, maiaLevel)
            : engineName === 'elite-leela'
                // lc0 net trained on Lichess Elite games; verified move-for-move against lc0 at nodes=1
                ? await (await import('/src/offscreen/maia.js')).createMaiaEngine(null, emit, { dir: '/lib/engine/elite', file: 'elite-leela.onnx' })
                : await (await import('/src/offscreen/maia.js')).createMaiaEngine(maiaLevel || '1500', emit);
        if (superseded()) return abandon(engine);
        return publishEngine(clientId, engine);
    }
    // a name with no file is a bug upstream: say which engine, not a module-fetch TypeError
    if (!engineMap[engineName]) return send(clientId, {kind: 'error', error: `no such engine: ${engineName}`});
    const enginePath = `/lib/engine/${engineMap[engineName]}`;
    const base = enginePath.substring(0, enginePath.lastIndexOf('/'));
    const module = await import(enginePath);
    const parked = spare[clientId]?.name === engineName ? spare[clientId].engine : null;
    if (parked) delete spare[clientId];
    const engine = parked || await instantiate(module);
    if (superseded()) return abandon(engine);
    engine.listen = (line) => say({kind: 'line', line});
    engine.onError = (e) => say({kind: 'error', error: String(e)});
    // Not published to clients[] yet: uci arriving mid-load queues, so a 'go' cannot search with no net.

    // Only a failed DOWNLOAD parks the instance; one that threw on its own may be broken.
    let downloadFailed = false;
    const note = (m) => say({kind: 'line', line: `info string ${m}`});
    const fetchNet = (b, n) => fetchNnue(b, n, note).catch(e => { downloadFailed = true; throw e; });
    try {
        if (engineName.includes('nnue')) {
            if (engineName.startsWith('fairy-')) {
                // Fairy silently ignores an unknown UCI_Variant and analyses standard chess instead
                // (this build declares 84 variants, duck is not one), so ask its handshake and tell the panel.
                // Declaring duck is not enough: this build's move list holds about 1,000 moves, duck positions
                // often have more, and the engine then crashes. It needs a rebuild with a longer list.
                engine.uci('uci');
                const declared = await new Promise((resolve) => {
                    const found = [];
                    const done = setTimeout(() => resolve(found), 3000);
                    const prev = engine.listen;
                    engine.listen = (line) => {
                        prev(line);
                        const m = /option name UCI_Variant type combo default \S+ (.*)$/.exec(line || '');
                        if (m) found.push(...m[1].split(/\s+/).filter(w => w && w !== 'var'));
                        if (/^uciok/.test(line || '')) { clearTimeout(done); engine.listen = prev; resolve(found); }
                    };
                });
                if (superseded()) return abandon(engine);   // and do not start its net download
                const supported = !declared.length || declared.includes(variant);
                if (!supported) say({kind: 'line', line: `info string mephisto-unsupported-variant ${variant}`});
                engine.uci(`setoption name UCI_Variant value ${variant}`);
                // a refused variant stays on chess, so it gets the chess net; Fairy's nets live in nnue/
                const net = (supported && variantNnueMap[variant]) || variantNnueMap['chess'];
                engine.setNnueBuffer(new Uint8Array(await fetchNet(`${base}/nnue`, net)), 0);
            } else {
                const nets = [];
                for (let i = 0; ; i++) { const n = engine.getRecommendedNnue(i); if (!n || nets.includes(n)) break; nets.push(n); }
                for (const [i, n] of nets.entries()) engine.setNnueBuffer(new Uint8Array(await fetchNet(base, n)), i);
            }
        }
    } catch (e) {
        // silenced first: the bestmove its stop flushes would pass for an answer
        engine.listen = () => {}; engine.onError = () => {};
        // a failed download's instance is parked for reuse, so it is only stopped; only a CURRENT load
        // parks: a disposed client would keep a stopped instance nobody inits again
        if (downloadFailed && !superseded()) {
            try { engine.uci('stop'); } catch (e2) { /* */ }
            dropSpare(clientId);   // one parked instance per client
            spare[clientId] = {name: engineName, engine};
        } else freeEngine(engine);
        maybeGoIdle();
        throw e;
    }
    if (superseded()) return abandon(engine);
    publishEngine(clientId, engine);
}

// Fully loaded: publish and flush everything the panel sent meanwhile, in order.
function publishEngine(clientId, engine) {
    clients[clientId] = engine;
    const queued = pending[clientId] || [];
    delete pending[clientId];
    for (const line of queued) { try { engine.uci(line); } catch (e) { send(clientId, {kind: 'error', error: String(e)}); } }
    send(clientId, {kind: 'ready'});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // Screenshot -> FEN, here because onnxruntime-web and the same-origin .onnx bytes are.
    if (msg && msg.recognizeBoard) {
        recognizing++;
        clearTimeout(idleTimer);
        import('/src/offscreen/vision.js')
            // kind 'vision', not 'line': the panel's engine parser must never take it for engine output
            .then(m => m.recognize(msg.recognizeBoard,
                (note) => send(msg.recognizeBoard.clientId, {kind: 'vision', line: `info string ${note}`})))
            .then(sendResponse)
            .catch(e => sendResponse({error: String(e)}))
            .finally(() => { recognizing--; maybeGoIdle(); });
        return true;
    }
    // what the host actually holds, for the diagnostics the panel cannot see from its side
    if (msg && msg.offscreenStat) {
        sendResponse({clients: Object.keys(clients), searching: {...searching},
                      loading: [...loading.keys()], queued: Object.fromEntries(
                          Object.entries(pending).map(([k, v]) => [k, v.length]))});
        return true;
    }
    // The worker found this document and is about to hand it a client: push a pending idle close back,
    // or the close can land between its check and the client's `init`, which then reaches no listener.
    if (msg && msg.offscreenHold) { maybeGoIdle(); sendResponse({held: true}); return; }
    if (!msg || !msg.toOffscreen) return;
    const {clientId, cmd} = msg;
    // A line for a client that was disposed, or never opened: nothing here can answer it, and queued it
    // would hold this document open (a panel on a native engine still sends `stop` to its old one).
    if (cmd === 'uci' && !clients[clientId] && !loading.has(clientId) && !initArgs[clientId]) return;
    lastSeen[clientId] = Date.now();   // any word from the panel renews its lease
    // A ping renews the lease only: re-arming the idle timer would keep a document with no engine
    // open forever behind a native, Remote or cloud panel.
    if (cmd === 'ping') return;
    if (cmd === 'init') {
        initArgs[clientId] = [msg.engine, msg.variant, msg.maiaLevel, msg.elos];
        sticky[clientId] = {};
        // lines queued for the replaced load would run in the new engine ahead of its own
        delete pending[clientId];
        delete loadFailedAt[clientId];
        startEngine(clientId, msg.engine, msg.variant, msg.maiaLevel, msg.elos);
    } else if (cmd === 'uci') {
        const engine = clients[clientId];
        const line = msg.line || '';
        if (/^go\b/.test(line)) searching[clientId] = (searching[clientId] || 0) + 1;
        if (/^quit\b/.test(line)) searching[clientId] = 0;
        const opt = /^setoption name (.+?) value /.exec(line);
        if (opt && sticky[clientId]) sticky[clientId][opt[1]] = line;
        if (engine) {
            try { engine.uci(line); } catch (e) { send(clientId, {kind: 'error', error: String(e)}); }
        } else if (!loading.has(clientId) && initArgs[clientId] && !/^(stop|quit)\b/.test(line)
                   && Date.now() - (loadFailedAt[clientId] || 0) > RELOAD_BACKOFF_MS) {
            // thrown away by the abandon sweep, and wanted again: respawn it (see initArgs)
            console.log(`[Mephisto] offscreen: ${clientId} is back -- respawning its engine`);
            // Lines queued during a failed load's backoff are KEPT: dropping them lost the position and go,
            // and a respawn set off by the panel's isready probe came back idle ("Searching" for good).
            const queued = pending[clientId] || [];
            pending[clientId] = [...Object.values(sticky[clientId] || {}).filter(l => l !== line && !queued.includes(l)),
                                 ...queued, line];
            startEngine(clientId, ...initArgs[clientId]);
        } else {
            (pending[clientId] ??= []).push(line); // still loading -> queue
        }
    } else if (cmd === 'dispose') {
        forgetClient(clientId);
    }
    // Re-arm, not just clear: a tab close disposes several client ids, and a clear on the second would
    // cancel the close the first armed. A busy() client cannot be closed by this.
    maybeGoIdle();
});

// a document nobody uses closes too (the worker creates one on wake to time its cold start)
maybeGoIdle();
