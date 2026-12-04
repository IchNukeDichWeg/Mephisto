// Mephisto offscreen engine host (N1).
// The WASM engine builds are pthread (SharedArrayBuffer) builds, so they need a cross-origin-isolated
// EXTENSION-ORIGIN context. This offscreen document is exactly that -- and, unlike the old in-page
// popup iframe, it is NOT a browsing context the game page can see or count (defeats issue #35
// §3.1/§3.3). One engine instance is kept per panel (keyed by the panel's tab id), so multiple game
// tabs stay independent, exactly as when each had its own iframe engine.
//
// Protocol (over chrome.runtime.sendMessage, filtered by clientId):
//   popup  -> offscreen : {toOffscreen, clientId, cmd:'init', engine, variant, maiaLevel?}
//                         {toOffscreen, clientId, cmd:'uci', line}
//                         {toOffscreen, clientId, cmd:'dispose'}
//   offscreen -> popup  : {fromOffscreen, clientId, kind:'ready'}
//                         {fromOffscreen, clientId, kind:'line',  line}
//                         {fromOffscreen, clientId, kind:'error', error}

const engineMap = {
    'stockfish-19-nnue': 'stockfish-19/sf_19.js',
    'stockfish-19-small-nnue': 'stockfish-19-small/sf_19_smallnet.js',
    'stockfish-18-nnue': 'stockfish-18/sf_18.js',
    'stockfish-11-hce': 'stockfish-11-hce/sfhce.js',
    'fairy-stockfish-14-nnue': 'fairy-stockfish-14/fsf_14.js',
    // The same Fairy build with largeboards=yes: the only one that has shogi and xiangqi (9x9, 9x10).
    // A separate engine rather than a replacement because large-board builds are slower at everything.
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
    // large build only (fairy-stockfish-14-large/nnue); the 8x8 build does not declare these variants
    'shogi': 'shogi-878ca61334a7.nnue',
    'xiangqi': 'xiangqi-c07e94a5c7cb.nnue',
};

const clients = {}; // clientId -> engine instance
const pending = {}; // clientId -> uci lines sent before the engine finished loading (see below)
// WHAT A CLIENT ASKED FOR, so one this host threw away can come back. The abandon sweep below
// disposes any client silent for 5 minutes, and nothing ever re-initialised it: the panel between
// games, its Human Reply (':hr') and Maia (':m2') clients, and an options page left open all kept
// sending `uci` into a queue for an engine that no longer existed. Now the next such line respawns
// it with the same init and the same setoptions (Threads, Hash, MultiPV...) replayed first.
const initArgs = {}; // clientId -> [engine, variant, maiaLevel, elos]
const sticky = {};   // clientId -> {option name: its last `setoption` line}
// clientId -> load generation. A Fairy net takes seconds to fetch, so a second `init` (switching
// engine or variant twice in a row) can start while the first is still awaiting -- and the two
// publish in COMPLETION order, not request order. The loser overwrote clients[] with the engine the
// panel had already moved on from, and the winner's worker was left running with nothing pointing at
// it. Each load claims a generation and abandons itself if a newer one has since started; a dispose
// bumps it too, so a teardown mid-load can't be undone by the load finishing afterwards.
const epoch = {};
// clientId -> {name, engine}: a WASM instance whose net download failed. It could not be freed when
// this was written (freeEngine can now), and the panel retries every 30 s while the download keeps
// failing, so each retry built one more instance with its own workers and 64 MB+ shared heap. The
// next load of the same engine for that client takes this one back instead (audit 3.1.331 OFFSCREEN-2).
const spare = {};

function send(clientId, payload) {
    // every engine's output funnels through here, so this is the one place that sees a search end
    if (payload && payload.kind === 'line' && /^bestmove/.test(payload.line || '')) searching[clientId] = Math.max(0, (searching[clientId] || 0) - 1);
    try { chrome.runtime.sendMessage({fromOffscreen: true, clientId, ...payload}); } catch (e) { /* no receiver */ }
}

// --- Orphaned searches ---------------------------------------------------------------------------
// THIS DOCUMENT IS NOT A TAB. Nothing tears it down when a panel dies without saying goodbye: a page
// navigation, a reload, a crashed tab, the extension reloading under it. The engine simply keeps
// whatever it was last told -- and with Autoplay off that is `go infinite` on a pthread build, which
// pins every core for as long as the browser lives, with no window open to explain it. (Reported
// from the wild: ~400% CPU with everything closed.) chrome.tabs.onRemoved covers only the case where
// the tab is CLOSED, which is the one case that was never the problem.
//
// So: a panel renews a lease every 15 s while it is open (cmd:'ping', see popup.js), and a search whose
// owner has gone quiet is stopped. The engine INSTANCE is kept -- a panel that comes back gets it
// warm, and an idle engine costs nothing. Only the burn ends.
// ponytail: stop, not dispose. Freeing the worker's memory too would need a second, much longer
// timer, and memory was not what anybody noticed.
const LEASE_MS = 60000;
const ABANDON_MS = 300000;   // 5 min of silence: the panel is gone, not just thinking
const LEASE_SWEEP_MS = 20000;
const lastSeen = {};   // clientId -> when its panel last spoke to us
// clientId -> gos not yet answered by a bestmove. A count, because a superseded search's flushed
// bestmove lands after the new go: a flag cleared there lost sight of the live search, and an
// orphan burned its cores for the 5 minute sweep instead of the 60 s lease (ENG-6).
const searching = {};

// Exported shape kept dead simple so the ladder can drive it without a browser.
function orphanedSearches(now, lease = LEASE_MS) {
    return Object.keys(searching).filter(id => searching[id] && now - (lastSeen[id] || 0) > lease);
}

function stopOrphanedSearches(now = Date.now()) {
    for (const id of orphanedSearches(now)) {
        console.log(`[Mephisto] offscreen: lease expired for ${id} -- stopping an orphaned search`);
        searching[id] = 0;
        try { clients[id]?.uci('stop'); } catch (e) { /* engine already gone */ }
    }
    // A panel that has been silent for MINUTES is not coming back (its tab navigated away, reloaded
    // or crashed). Stopping its search saved the cores; disposing it is what lets this document go
    // idle and hand the workers back.
    for (const id of Object.keys(clients)) {
        if (now - (lastSeen[id] || 0) <= ABANDON_MS) continue;
        console.log(`[Mephisto] offscreen: ${id} abandoned -- disposing its engine`);
        disposeClient(id);
        delete pending[id];   // lines meant for the engine just thrown away; a respawn starts clean
        delete lastSeen[id];
    }
    // A client whose download failed holds only a parked instance and is not in clients[], so the
    // sweep above never reached it: a tab that navigated away mid-retry kept that instance for as long
    // as another tab held the document open (audit 3.1.337 OFFSCREEN-1). Its initArgs stay, so a panel
    // that does come back respawns as any abandoned client does.
    for (const id of Object.keys(spare)) {
        if (clients[id] || loading.has(id) || now - (lastSeen[id] || 0) <= ABANDON_MS) continue;
        freeEngine(spare[id].engine);
        delete spare[id];
    }
}
setInterval(stopOrphanedSearches, LEASE_SWEEP_MS);

// A CLOSED OPTIONS PAGE SAYS NOTHING. Analysis and Game Review hold their engines here under
// per-page client ids (slot name + page tag, engines.js), and a tab close sends no dispose, so an
// Analysis "No limit" search kept every thread it was given busy until the 60 s lease above stopped
// it, and the engine itself stayed for the 5 minute abandon sweep. Each such engine holds a port
// (engines.js, WasmEngine.start) that the browser closes with its page: an unannounced close is the
// page going away, so its engine goes at once. Only the NEWEST port of a client id counts: a page
// that rebuilds an engine re-inits the same id, and the old port closing must not take the new
// engine. An engine disposed on purpose says `release` first.
const LEASE_PORT = 'mephisto-engine-lease:';
const leaseOwner = {};   // clientId -> the port of the page holding it now
chrome.runtime.onConnect?.addListener(port => {
    if (!port.name || !port.name.startsWith(LEASE_PORT)) return;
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

// --- On-demand nets ---------------------------------------------------------------------------
// The nets are most of the download (the Stockfish and Maia nets alone are ~280 MB), so a build can
// ship WITHOUT them and fetch what it actually uses on first run. Anything already bundled is used
// as-is and never fetched, so this costs nothing for a full install and there is no behaviour change
// unless a net is genuinely absent.
//
// Same chain as every model file (model-fetch.js): bundled whole -> bundled .partN -> cache -> the
// assets release engine-assets.json names, SHA-256 checked, cached permanently. The old fallback to
// tests.stockfishchess.org is gone: it covered only official nn-<hash> nets (never Fairy's), and it
// sends no CORS header, so without a host permission it could not answer an extension page anyway.
// Progress arrives as `info string mephisto-download <file> <got> <total>`, drawn in the move line.
async function fetchNnue(base, nnue, onProgress) {
    return (await import('/src/offscreen/model-fetch.js')).fetchModel(base, nnue, onProgress);
}

// FREEING A WASM ENGINE. lila-stockfish-web exposes `uci` and nothing else (no terminate), and this
// used to send `stop` alone, leaving the closing of this whole document as the only reclaim. That
// never happens while any client holds an engine, and every Game Review re-inits its pool: three
// back-to-back reviews at Normal (4 x Stockfish 18, 256 MB hash, 44 moves) peaked at 4.7, 7.0 and
// 9.1 GB and sat at 8.7 GB afterwards (Apple M5 Pro, CfT 152 headless, 25.11.2026).
// Two things hold a dropped engine. Its pthread Workers, which only the build's own exit path or a
// terminate() ends. And its main-thread mailbox wait (an Atomics.waitAsync on its Memory), which
// pins the whole instance and its heap until something notifies it: terminating the workers alone
// left the same 8.7 GB, unreachable but uncollectable. `quit` takes the build's clean exit, which
// terminates its own workers, wakes that wait and marks the runtime exited, so the next GC frees it
// all. Measured: peaks 4.7, 4.3, 4.3 GB over the same three reviews, back at 1.6 GB about 15 s
// after the last one (V8's own GC, nothing forced).
// THE BACKSTOP. A `quit` that lands behind a running search can kill the main thread before its
// stop is processed, leaving the pthreads spinning with nothing to talk to (395% CPU across a
// dispose, measured on the old path). So every em-pthread Worker is filed under the Memory it is
// handed in its first message, each load runs on a Memory made here (the same {initial 1024,
// maximum 32768, shared} all six builds create for themselves), and QUIT_GRACE_MS after the quit
// whatever is still filed under that Memory is terminated. Only that engine's workers: another
// client's engine, a parked spare and the Maia sessions are never touched (onnxruntime's own
// em-pthread worker gets filed too, under a Memory no engine owns, so nothing ever frees it).
// The chess.com local classifier lane searches on these engines, and it is where this surfaced
// first: 30 runs in one page at Normal took the browser to 33 GB and the 31st died with "Out of
// memory: Cannot allocate Wasm memory". Now 35 of 35 runs, flat at 6.4-6.7 GB.
const ENGINE_MEMORY = {initial: 1024, maximum: 32768, shared: true};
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
            if (this.__pthread && !this.__memory && msg && typeof msg === 'object') {
                for (const v of Object.values(msg)) {
                    if (!(v instanceof WebAssembly.Memory)) continue;
                    this.__memory = v;
                    if (!workersByMemory.has(v)) workersByMemory.set(v, new Set());
                    workersByMemory.get(v).add(this);
                    break;
                }
            }
            return super.postMessage(msg, ...rest);
        }
    };
}

// Instantiate a build on a Memory we hold, so its workers can be found again. A build whose own
// memory differs from ENGINE_MEMORY refuses it at link time; that one loads the old way, and is
// then only stopped on dispose (reclaimed with the document, as before).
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

// Stop it, then end it: the build's own terminate where it has one (the Maia adapters release their
// onnxruntime session), `quit` for a build loaded on our Memory, and the backstop after that.
// Silence it BEFORE calling this: the stop flushes a bestmove.
function freeEngine(engine) {
    if (!engine) return;
    try { engine.uci && engine.uci('stop'); } catch (e) { /* */ }
    try { engine.terminate && engine.terminate(); } catch (e) { /* */ }
    const memory = memoryOf.get(engine);
    memoryOf.delete(engine);
    if (!memory) return;
    try { engine.uci('quit'); } catch (e) { /* */ }
    setTimeout(() => {
        for (const w of workersByMemory.get(memory) || []) { try { w.terminate(); } catch (e) { /* already gone */ } }
        workersByMemory.delete(memory);
    }, QUIT_GRACE_MS);
}

// Disposed on purpose (the page said so, or its lease port closed): the engine, its parked instance
// (a failed download kept for the retry), its queue and its respawn arguments all go, so a late
// command never brings it back.
function forgetClient(clientId) {
    disposeClient(clientId);
    if (spare[clientId]) { freeEngine(spare[clientId].engine); delete spare[clientId]; }
    delete pending[clientId];
    delete lastSeen[clientId];
    delete initArgs[clientId];
    delete sticky[clientId];
}

function disposeClient(clientId) {
    epoch[clientId] = (epoch[clientId] || 0) + 1; // invalidate any load still in flight
    const engine = clients[clientId];
    delete searching[clientId];
    // lastSeen is NOT cleared here: initEngine disposes through this right after the init message
    // stamped it, and a client that then says nothing until 'ready' (':ua', ':bn', an options page)
    // read as silent since time 0, so the next sweep disposed its fresh engine as abandoned (audit
    // 3.1.331 OFFSCREEN-3). The explicit dispose and the abandon sweep clear it.
    if (!engine) return;
    // Silenced first: its flushed bestmove would reach the panel under the same clientId, and the
    // panel has just zeroed the stops it owes, so it would read as an answer to the current position.
    engine.listen = () => {};
    freeEngine(engine);
    delete clients[clientId];
    maybeGoIdle();
}

// The workers belong to this DOCUMENT, so closing it is what reclaims them -- including any that
// were stranded before this code existed. Only once nothing is left and nothing has come back for
// a while, since the panel re-inits on every engine switch and closing under that would just add a
// reload to each one. The document closes itself (see below).
const IDLE_CLOSE_MS = 30000;
let idleTimer = null;
// An engine being LOADED is deliberately not in clients[] yet (see initEngine: publishing early
// would let a `go` reach an engine with no net). So "no clients" is not the same as "nothing going
// on" -- without counting loads in flight, this closes the document out from under an engine that
// is still starting, and the panel gets a ready engine that vanishes. Caught in testing, not in
// the wild, and only because the search that followed used no CPU at all.
// Keyed by client, valued by the generation of its NEWEST load: an engine switch mid-load starts a
// second load for the same client, and the superseded first one used to clear the mark on its way
// out while the second was still loading. The next line then took the respawn branch, threw the
// second load's queue away and started a third (audit 3.1.330 ENGINEB-1).
const loading = new Map();
// A screen read in flight counts too. With a native, cloud or Remote engine there is no client here,
// so the idle timer armed at load closed the document 30 s in, mid-read: Follow Screen lost a read
// and rebuilt both recogniser sessions every 30 s, and a first-use model download slower than that
// could never finish (audit 3.1.329 SYS-1 / ENGINE-4).
let recognizing = 0;
const busy = () => Object.keys(clients).length > 0 || loading.size > 0 || recognizing > 0;
function maybeGoIdle() {
    clearTimeout(idleTimer);
    if (busy()) return;
    idleTimer = setTimeout(() => {
        if (busy()) return;   // somebody came back
        // CLOSE OURSELVES, in the same tick as the check. Asking the service worker to do it opens
        // a gap -- it is a message, then a promise, then the close -- and a panel that starts an
        // engine inside that gap gets it killed a moment later: the engine is gone, the panel is
        // still holding a search it thinks is running, and it waits forever on frames that will
        // never come. Seen exactly once, as `owed=1 last-frame=2238ms go=go infinite`.
        try { window.close(); } catch (e) { /* fall back to staying open; costs memory, not CPU */ }
    }, IDLE_CLOSE_MS);
}

// Create (or replace) the engine for one panel and load its NNUE net(s). Mirrors the WASM half of
// popup.js initialize_engine EXACTLY (incl. Fairy's UCI_Variant-before-NNUE quirk); everything after
// (Hash/Threads/MultiPV/Elo/ucinewgame/isready) stays in the popup and arrives as 'uci' commands.
// A failed load looks like the abandoned state the respawn tests for, so without this every following
// line (position, go, setoption) refetched the net and raised the error again (ENG-10).
const RELOAD_BACKOFF_MS = 30000;
const loadFailedAt = {};
function startEngine(clientId, ...args) {
    const run = initEngine(clientId, ...args);
    const gen = epoch[clientId];   // initEngine bumped it synchronously, before its first await
    return run.catch(e => {
        // A load a newer init or a dispose replaced failed for an engine nobody wants any more: its
        // error shown over the healthy replacement, the 30 s respawn block and an ':m2' dispose all
        // belonged to that dead load (audit 3.1.330 ENGINEB-2).
        if (epoch[clientId] !== gen) return;
        loadFailedAt[clientId] = Date.now();
        send(clientId, {kind: 'error', error: String(e)});
    });
}

async function initEngine(clientId, engineName, variant, maiaLevel, elos) {
    disposeClient(clientId); // also bumps the generation, so ours is the newest from here on
    const gen = epoch[clientId];
    loading.set(clientId, gen);   // ...and this document is NOT idle while we load (see maybeGoIdle)
    try {
        return await loadEngine(clientId, engineName, variant, maiaLevel, elos);
    } finally {
        if (loading.get(clientId) === gen) loading.delete(clientId);   // a newer load owns the mark
        maybeGoIdle();   // a FAILED load leaves nothing behind, and this document must still be able to close
    }
}

async function loadEngine(clientId, engineName, variant, maiaLevel, elos) {
    const gen = epoch[clientId];
    // True once a newer init (or a dispose) has superseded this load. Checked after every await, and
    // again immediately before publishing, since that is the moment that would do the damage.
    const superseded = () => epoch[clientId] !== gen;
    // Everything a WASM load says before it is published goes through this, for the reason `emit`
    // below gives for the Maia family: a replaced load's download progress, its Fairy handshake and
    // its "unsupported variant" note otherwise land under the same client id as the engine that
    // replaced it (audit 3.1.330 ENGINEB-2).
    const say = (payload) => { if (!superseded()) send(clientId, payload); };
    // A superseded load is freed like a disposed engine (freeEngine). `keep` is the failed-download
    // case below: that instance is parked for reuse, so it is only stopped.
    const abandon = (engine, keep = false) => {
        if (keep) { try { engine?.uci && engine.uci('stop'); } catch (e) { /* */ } }
        else freeEngine(engine);
        maybeGoIdle();
    };
    // A parked instance of ANOTHER engine is never taken back: the reuse below matches by name. Only a
    // dispose freed it, and the toolbar popup re-inits under the same id with no dispose between (an
    // engine changed on the Settings page), so a failed SF 18 download kept its workers and 64 MB+
    // heap beside the new engine for the life of this document (audit 3.1.337 OFFSCREEN-1).
    if (spare[clientId] && spare[clientId].name !== engineName) { freeEngine(spare[clientId].engine); delete spare[clientId]; }
    // Maia: not a Stockfish WASM build -- a UCI adapter running one onnxruntime forward pass of the
    // selected lc0 Maia net (no search). Same interface, so the panel drives it like any engine.
    if (['maia', 'maia2', 'maia3', 'elite-leela'].includes(engineName)) {
        // These adapters emit through the callback they were built with, so disposeClient replacing
        // engine.listen silenced nothing: a disposed Maia-2's download progress and its late bestmove
        // reached the engine that replaced it (audit 3.1.328 ENGINE-2). Gated on this load's epoch,
        // which a dispose or a newer init bumps.
        const emit = (line) => { if (!superseded()) send(clientId, { kind: 'line', line }); };
        const engine = engineName === 'maia2'
            // Maia-2 takes BOTH ratings, so it is built with the pair rather than one level.
            ? await (await import('/src/offscreen/maia2.js')).createMaia2Engine(emit, elos?.[0], elos?.[1])
            : engineName === 'maia3'
            ? await (await import('/src/offscreen/maia3.js')).createMaia3Engine(emit, maiaLevel)
            : engineName === 'elite-leela'
                // Elite Leela: an lc0 net trained on the Lichess Elite database (2200+ human games),
                // run the same way Maia is -- one forward pass, policy for the move, its WDL head for
                // the score. Verified move-for-move against lc0 itself at nodes=1.
                ? await (await import('/src/offscreen/maia.js')).createMaiaEngine(null, emit, { dir: '/lib/engine/elite', file: 'elite-leela.onnx' })
                : await (await import('/src/offscreen/maia.js')).createMaiaEngine(maiaLevel || '1500', emit);
        if (superseded()) return abandon(engine);
        return publishEngine(clientId, engine);
    }
    // A name with no file is a bug upstream, not something to fetch: without this the import ran
    // against `/lib/engine/undefined` and the page showed a module-fetch TypeError instead of the
    // one fact that matters -- which engine was asked for.
    if (!engineMap[engineName]) {
        send(clientId, {kind: 'error', error: `no such engine: ${engineName}`});
        return;
    }
    const enginePath = `/lib/engine/${engineMap[engineName]}`;
    const base = enginePath.substring(0, enginePath.lastIndexOf('/'));
    const module = await import(enginePath);
    const parked = spare[clientId]?.name === engineName ? spare[clientId].engine : null;
    if (parked) delete spare[clientId];
    const engine = parked || await instantiate(module);
    if (superseded()) return abandon(engine);
    engine.listen = (line) => say({kind: 'line', line});
    engine.onError = (e) => say({kind: 'error', error: String(e)});
    // NOTE: do NOT publish to clients[] yet. The panel no longer waits for us, so uci can arrive
    // mid-load; while we're unpublished it queues, and a 'go' can't reach an engine whose NNUE
    // isn't in yet (it would search with no net). Publish + flush together, below.

    // Only a failed DOWNLOAD parks the instance for reuse: the instance itself was never touched by
    // it. One that threw on its own (setNnueBuffer, uci) may be broken, and is only stopped.
    let downloadFailed = false;
    const note = (m) => say({kind: 'line', line: `info string ${m}`});
    const fetchNet = (b, n) => fetchNnue(b, n, note).catch(e => { downloadFailed = true; throw e; });
    try {
        if (engineName.includes('nnue')) {
            if (engineName === 'fairy-stockfish-14-nnue' || engineName === 'fairy-stockfish-14-large-nnue') {
                // A VARIANT THE ENGINE DOES NOT HAVE IS IGNORED, SILENTLY. Fairy answers an unknown
                // UCI_Variant by staying on the one it was already playing -- so asking it for Duck
                // Chess gets you a full-strength STANDARD CHESS analysis of a duck position, with no
                // sign that anything is wrong. Measured: this build declares 84 variants and duck is
                // not among them. The engine lists them in its own `uci` handshake, so the list is
                // asked for rather than hardcoded, and the panel is told when the answer is no.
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
                if (declared.length && !declared.includes(variant)) {
                    say({kind: 'line', line: `info string mephisto-unsupported-variant ${variant}`});
                }
                engine.uci(`setoption name UCI_Variant value ${variant}`);
                // A variant the build refused stays on standard chess, so it gets the chess net: Duck's
                // own net was loaded into an engine playing chess (audit 3.1.333 OFFSCREEN-1).
                const supported = !declared.length || declared.includes(variant);
                const net = (supported && variantNnueMap[variant]) || variantNnueMap['chess'];
                // Fairy's nets live one level down in nnue/, unlike mainline SF's, which sit beside the
                // .js. Fetching them from `base` missed every one of them: the .partN probe missed too,
                // and remoteNetUrl only serves official nn-<hash> nets, so this THREW -- before the
                // publish below, so the engine was never registered and every command the panel sent
                // queued in `pending` forever. Fairy WASM could not load at all. (bench.html:25 has
                // always used the nnue/ path; only this copy of the path was wrong.)
                engine.setNnueBuffer(new Uint8Array(await fetchNet(`${base}/nnue`, net)), 0);
            } else {
                const nets = [];
                for (let i = 0; ; i++) { const n = engine.getRecommendedNnue(i); if (!n || nets.includes(n)) break; nets.push(n); }
                for (let i = 0; i < nets.length; i++) {
                    engine.setNnueBuffer(new Uint8Array(await fetchNet(base, nets[i])), i);
                }
            }
        }
    } catch (e) {
        // A failed load used to drop its instance unstopped and unreachable (audit 3.1.331 OFFSCREEN-2).
        // Silenced first, since its client id is still current and say() would pass the bestmove its
        // stop flushes to the panel as an answer.
        engine.listen = () => {}; engine.onError = () => {};
        // Only a CURRENT load parks. forgetClient has already freed this client's spare, so a
        // disposed client's download failing afterwards parked a stopped instance (workers and heap
        // kept) for an id nothing would init again (audit 3.1.335 OFFSCREEN-1).
        const keep = downloadFailed && !superseded();
        abandon(engine, keep);
        if (keep) {
            if (spare[clientId]) freeEngine(spare[clientId].engine);   // one parked instance per client
            spare[clientId] = {name: engineName, engine};
        }
        throw e;
    }
    if (superseded()) return abandon(engine);
    publishEngine(clientId, engine);
}

// Fully loaded: publish it and flush everything the panel sent while it was loading, in order.
// The panel doesn't block on us any more, so its board paints instantly even for Fairy (whose
// per-variant NNUE takes a while) -- the engine just catches up with the queued commands.
function publishEngine(clientId, engine) {
    clients[clientId] = engine;
    const queued = pending[clientId] || [];
    delete pending[clientId];
    for (const line of queued) { try { engine.uci(line); } catch (e) { send(clientId, {kind: 'error', error: String(e)}); } }
    send(clientId, {kind: 'ready'});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // Screenshot -> FEN. Lives here because onnxruntime-web is already set up in this document and
    // the .onnx bytes are same-origin. Async, so keep the channel open with `return true`.
    if (msg && msg.recognizeBoard) {
        recognizing++;
        clearTimeout(idleTimer);   // not idle while reading (busy() also says so when the timer fires)
        import('/src/offscreen/vision.js')
            // kind 'vision', not 'line': the panel's engine parser must never take a model download
            // for its engine's output (audit 3.1.330 ENGINEB-3)
            .then(m => m.recognize(msg.recognizeBoard,
                (note) => send(msg.recognizeBoard.clientId, {kind: 'vision', line: `info string ${note}`})))
            .then(sendResponse)
            .catch(e => sendResponse({error: String(e)}))
            .finally(() => { recognizing--; maybeGoIdle(); });
        return true;
    }
    // WHAT THE HOST ACTUALLY HOLDS. The panel can only report its own side -- "I asked for a search
    // and heard nothing" -- which is the same story whether the engine is missing, never finished
    // loading, or is running fine and answering into the void. Two rounds of guessing at that from
    // the panel's half is what this exists to end.
    if (msg && msg.offscreenStat) {
        sendResponse({clients: Object.keys(clients), searching: {...searching},
                      loading: [...loading.keys()], queued: Object.fromEntries(
                          Object.entries(pending).map(([k, v]) => [k, v.length]))});
        return true;
    }
    if (!msg || !msg.toOffscreen) return;
    const {clientId, cmd} = msg;
    lastSeen[clientId] = Date.now();   // any word from the panel renews its lease
    // A ping renews the lease and nothing more. A panel pings every 15 s for as long as it is open,
    // whatever its engine, so a ping that also cleared the idle timer kept this document -- and a
    // disposed WASM engine's workers and heap -- alive forever after a switch to a native, Remote or
    // cloud engine (audit 3.1.330 ENGINEA-4). A client that holds or is loading an engine keeps the
    // document open through busy() anyway.
    if (cmd === 'ping') return;
    if (cmd === 'init') {
        initArgs[clientId] = [msg.engine, msg.variant, msg.maiaLevel, msg.elos];
        sticky[clientId] = {};
        // Lines queued for the load this init replaces belong to that load. Kept, they were flushed
        // into the new engine ahead of its own, so a stale `go` ran first (audit 3.1.328 ENGINE-1).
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
            pending[clientId] = [...Object.values(sticky[clientId] || {}).filter(l => l !== line), line];
            startEngine(clientId, ...initArgs[clientId]);
        } else {
            (pending[clientId] = pending[clientId] || []).push(line); // still loading -> queue
        }
    } else if (cmd === 'dispose') {
        forgetClient(clientId);
    }
    // RE-ARM, NOT JUST CLEAR. This used to only clear the idle timer, and nothing re-armed it unless
    // a load finished or a dispose found an engine: a tab close disposes '<tab>' then ':m2', ':hr',
    // ':bn' and ':ua', so the second dispose (a client that never existed) cancelled the close the
    // first had armed, and the disposed engine's workers and heap stayed for the browser session. A
    // stray `stop`, or a line during the load-failure backoff, did the same (audit 3.1.331
    // OFFSCREEN-1). A client that holds or is loading an engine is busy(), so this cannot close it.
    maybeGoIdle();
});

// A DOCUMENT NOBODY USES CLOSES TOO. The idle timer was armed only by a dispose or a finished load, so
// a document the worker created on wake (it does, to time its cold start) and that never got a client
// stayed open for the rest of the browser session (audit 3.1.328 SYS-4). Any message from a panel
// but a ping restarts the timer, so a panel that is about to init is not raced.
maybeGoIdle();
