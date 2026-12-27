// The engine drivers, shared by Game Review and the Analysis page. Two transports behind one
// interface: `analyse(fen, turn)` resolves to `{lines, depth, nodes}` with every score already
// WHITE-POSITIVE centipawns, and `startInfinite(fen, turn, onUpdate, opts)` streams the same shape.
// One copy for both pages, so the offscreen client-id rule below is learned once.
const Core = self.MephistoReviewCore;

// The engines a review can judge a game with. Native entries are probed for a live host before they
// are offered: an uninstalled one sits at 0% forever.
// Maia is NOT here: it answers "what would a human play", not "how good was this move", and a review
// built on it would call a human-looking blunder excellent. It is the Human model pass instead.
const ENGINE_FALLBACK = 'stockfish-19-small-nnue';
const ENGINES = [
    {id: 'stockfish-19-nnue', label: 'Stockfish 19 (WASM)', kind: 'wasm'},
    {id: 'sf-native', label: 'Stockfish (native)', kind: 'native'},
    {id: 'stockfish-19-small-nnue', label: 'Stockfish 19 Small (WASM)', kind: 'wasm'},
    {id: 'stockfish-18-nnue', label: 'Stockfish 18 (WASM)', kind: 'wasm'},
    {id: 'stockfish-11-hce', label: 'Stockfish 11 HCE (WASM)', kind: 'wasm'},
    // the one engine here that plays the fairy variants
    {id: 'fairy-stockfish-14-nnue', label: 'Fairy-Stockfish 14 (WASM)', kind: 'wasm'},
    {id: 'fairy-native', label: 'Fairy-Stockfish (native)', kind: 'native'},
    {id: 'rodent-native', label: 'Rodent IV (native)', kind: 'native'},
    // `only`: it knows the rules of one variant and no chess, so Game Review does not offer it
    {id: 'trapdoor-native', label: 'Trap Door engine (native)', kind: 'native', only: 'trapdoor'},
];

// The Maia-1 nets that ACTUALLY SHIP (lib/engine/maia): a band with no net fails to load, and the
// moves-by-rating chart draws it as a dive to zero.
const MAIA_BANDS = ['1100', '1200', '1300', '1400', '1500', '1600', '1700', '1800', '1900', '2200'];

// WHICH HUMAN MODELS TAKE A RATING RATHER THAN A BAND: Maia-2 and Maia-3 are single nets conditioned
// on Elo. Every page asks this list, never `kind === 'maia3'`.
const MAIA_RATING_KINDS = ['maia2', 'maia3'];
const takesRating = (kind) => MAIA_RATING_KINDS.includes(kind);

// Maia-3 is asked in 100s across its training range. Maia-2 BUCKETS (<1100 and >=2000 are one bucket
// each; maia2/utils.py map_to_category, offscreen/maia2.js eloBucket), so 1000..2000 is exactly its
// eleven buckets: 600 or 2600 would read as a precise rating while meaning "<1100" or ">=2000".
function ratingSteps(kind) {
    return (kind === 'maia2')
        ? Array.from({length: 11}, (_, i) => String(1000 + i * 100))
        : Array.from({length: 21}, (_, i) => String(600 + i * 100));
}

// A stored rating, clamped to what the chosen net can actually tell apart.
function ratingFor(kind, value) {
    const steps = ratingSteps(kind);
    const lo = Number(steps[0]), hi = Number(steps[steps.length - 1]);
    const n = Number(value);
    if (!Number.isFinite(n)) return String(Math.round((lo + hi) / 200) * 100);
    return String(Math.min(hi, Math.max(lo, Math.round(n / 100) * 100)));
}

const HUMAN_LABELS = {maia: 'Maia 1', maia2: 'Maia 2', maia3: 'Maia 3', 'elite-leela': 'Elite Leela'};
const humanLabel = (kind) => HUMAN_LABELS[kind] || kind || '';

// CPU USE, as a count of one-thread engines (review.js cpuLevels). One 44-move game, Stockfish 18
// WASM, Apple M5 Pro (18 cores), 25.11.2026:
//     depth 16:  2 engines 35-41 s   4 engines 21-22 s   6 engines 19 s   8 engines 16 s
//     depth 18:  2 engines 70 s      4 engines 64-65 s                    8 engines 40-47 s
// about 0.7 GB more per engine (256 MB hash): 3.0 GB at 2, 4.4 at 4, 6.9 at 8.
// Normal is a quarter of the cores, 2 to 4. High is half the cores (3 where there are 4 or more), at
// most 8: past 6, depth 16 gained little and depth 18 still did. More than 8 was not measured.
function reviewEngines(cores) {
    const c = Math.max(1, Math.floor(+cores) || 4);
    const normal = Math.max(2, Math.min(4, Math.floor(c / 4)));
    const high = Math.max(normal, Math.min(8, Math.max(Math.floor(c / 2), Math.min(c - 1, 3))));
    return {normal, high};
}
const REVIEW_NORMAL = reviewEngines(typeof navigator !== 'undefined' && navigator.hardwareConcurrency).normal;

const CFG_DEFAULTS = {
    rv_engine: 'stockfish-18-nnue',
    rv_limit_kind: 'depth',
    // one number per kind, so a switch never reads 16 plies as 16 ms
    rv_limit_depth: 16,      // plies
    rv_limit_time: 500,      // ms
    rv_multipv: 3,
    // these three ARE the CPU use control's Normal level (cpuLevels in review.js), so a fresh page
    // names a level instead of reading Custom; the threads are split one per engine
    rv_threads: REVIEW_NORMAL,
    rv_workers: REVIEW_NORMAL,
    rv_hash: 256,
    rv_human: '',
    rv_maia_band: '1500',
    rv_maia3_elo: 1500,
    rv_book: true,
    rv_pgn_evals: false,     // take the PGN's own evaluations, and search only what they leave open
    rv_human_report: false,
    rv_strength: false,      // the maximum-likelihood rating estimate; a pass per rating band
    rv_explain: false,       // chess.com's coach prose over OUR review -- their words, our numbers
    rv_keep: true,           // keep the player's own reviewed games on this computer, to practise their mistakes
    rv_me: '',               // the player's names on the sites: whose moves those are

    rv_mode: 'own',          // which of the three reviews the page shows: own | local | online
    rv_ee_tier: 'card',      // chess.com classifier search budget: card | fast | standard | deep | max
    rv_variant: 'chess',     // the game type: chess | chess960 | variant | 4pc
    rv_variant_which: 'crazyhouse',   // which Fairy variant, when rv_variant is 'variant'
};

// A famous short game: it finishes in seconds even on the small net. No %clk, so the clock-based
// parts of the report stay empty for it.
const SAMPLE_PGN = `[Event "Immortal Game"]
[Site "London"]
[Date "1851.06.21"]
[White "Anderssen"]
[Black "Kieseritzky"]
[Result "1-0"]

1. e4 e5 2. f4 exf4 3. Bc4 Qh4+ 4. Kf1 b5 5. Bxb5 Nf6 6. Nf3 Qh6 7. d3 Nh5
8. Nh4 Qg5 9. Nf5 c6 10. g4 Nf6 11. Rg1 cxb5 12. h4 Qg6 13. h5 Qg5 14. Qf3 Ng8
15. Bxf4 Qf6 16. Nc3 Bc5 17. Nd5 Qxb2 18. Bd6 Bxg1 19. e5 Qxa1+ 20. Ke2 Na6
21. Nxg7+ Kd8 22. Qf6+ Nxf6 23. Be7# 1-0`;

// Game Review's module state, read as globals by its page files (survives a route change; the DOM does not)
let games = [];         // every game in the pasted PGN
let report = null;      // the finished review, or null
let running = false;
let cancel = false;
let board = null;
let cursor = 0;         // which ply the board is showing (0 = start position)
let flipped = false;
let nativeAvailable = null; // engine id -> true / false / null (no answer in time, asked again on the next visit)
let batchReports = null;    // every game's report, when a batch was run
// The engines searching, so closing the tab can shut them down: the worker frees only a PANEL's
// engine on tab close, and Stop must reach every worker of the pool, not just engines[0].
let activeEngine = null;
let activeEngines = [];

const $ = (id) => document.getElementById(id);

// THE LINES OF ONE SEARCH: per MultiPV slot the newest line at least as deep as the one it replaces. `onUpdate` hears
// them at most every 180 ms, since rendering every info line makes the page unusable at high depth; `end` silences it.
function lineCollector(onUpdate) {
    const slots = new Map();
    let depth = 0, nodes = 0, timer = null, over = !onUpdate;
    const result = () => ({lines: [...slots].sort((a, b) => a[0] - b[0]).map(([, line]) => line), depth, nodes});
    const add = (slot, line, seen) => {
        depth = Math.max(depth, line.depth);
        nodes = Math.max(nodes, seen || 0);
        if (line.depth >= (slots.get(slot)?.depth || 0)) slots.set(slot, line);
        if (!over && !timer) timer = setTimeout(() => { timer = null; onUpdate({...result(), done: false}); }, 180);
    };
    const end = () => { over = true; clearTimeout(timer); };
    return {result, add, end,
        // the search's last word; `finals` ([slot, line, nodes]), a complete answer, replaces what was heard
        finish(finals) {
            if (over) return;
            end();
            if (finals) { slots.clear(); for (const f of finals) add(...f); }
            onUpdate({...result(), done: true});
        }};
}

// An error frame that means the WASM instance is DEAD (abort, out of memory, a trap), the panel's
// restart pattern (popup.js on_engine_error). Any other error frame (a failed load) is not a crash.
const WASM_CRASH = /RuntimeError|Aborted|worker sent an error/;

// what a running engine takes without loading its net again: a key of `opts` and its UCI name
const RUNTIME_OPTIONS = {threads: 'Threads', hash: 'Hash', multipv: 'MultiPV', wdl: 'UCI_ShowWDL'};

// Gives an engine that is up the numbers in `want` that it does not have yet, between searches. False: it has to
// be built anew (a WASM memory never shrinks, so on a live engine less hash would free nothing).
async function retune(engine, want) {
    const changed = Object.keys(RUNTIME_OPTIONS).filter(k => want[k] !== undefined && want[k] !== engine.opts[k]);
    if (want.hash < engine.opts.hash) return false;
    try { if (changed.length) await engine.configure(Object.fromEntries(changed.map(k => [k, want[k]]))); } catch (e) { return false; }
    return true;
}

// The WASM engines, over the offscreen document's UCI relay. clientId is a STRING that does not
// parse as a tab id, so the service worker never tries to deliver ours to a tab.
class WasmEngine {
    // ONE TAG PER PAGE: every options tab shares the one offscreen host, so without it a second
    // Review or Analysis tab's init would dispose the first tab's engine.
    static PAGE_TAG = Math.random().toString(36).slice(2, 8);

    constructor(name, opts, clientId) {
        this.name = name;
        this.opts = opts;
        // ONE ID PER ENGINE. A second `init` with the same id DISPOSES the first engine, and both
        // listeners then see the survivor's output (Maia answering in Stockfish's place).
        this.clientId = `${clientId || 'review'}@${WasmEngine.PAGE_TAG}`;
        this.listeners = [];
        this.waiters = new Set();   // the reject halves of pending once() promises -- see dispose()
        // THE CRASH TEXT, '' while alive. A dead instance never sends bestmove or readyok, and the host
        // keeps it, so without this every wait sat out its silence timeout (180 s in Review) and every
        // later stop() its 8 s. Set before the listeners run, so they all see it.
        this.crashed = '';
        this.onMessage = (msg) => {
            if (!msg || !msg.fromOffscreen || msg.clientId !== this.clientId) return;
            if (msg.kind === 'error' && WASM_CRASH.test(String(msg.error))) this.crashed = String(msg.error);
            for (const fn of this.listeners.slice()) fn(msg);
        };
    }

    async start() {
        this.disposed = false;
        this.crashed = '';
        try { await this.boot(); }
        catch (e) {
            // A FAILED START CLEANS UP AFTER ITSELF: boot() arms the listener, lease port and ping
            // before the engine loads, and most callers just drop an engine whose start threw.
            if (!this.disposed) this.dispose();
            throw e;
        }
    }

    async boot() {
        const made = await chrome.runtime.sendMessage({ensureOffscreen: true});
        if (made?.error) throw new Error(made.error);   // else its silence was waited out for 120 s
        // a dispose() while the document was being created had no waiter to reject
        if (this.disposed) throw new Error('engine disposed');
        chrome.runtime.onMessage.addListener(this.onMessage);
        // THE PAGE'S HANDLE: the browser closes this port with the page and the host frees the
        // engine on that (offscreen.js, LEASE_PORT). Opened after the document exists.
        try { this.leasePort = chrome.runtime.connect({name: `mephisto-engine-lease:${this.clientId}`}); }
        catch (e) { /* no runtime: the ping lease below still ends a search */ }
        // THE LEASE: the host stops a search after 60 s of client silence and drops the engine after
        // 5 minutes (offscreen.js, LEASE_MS / ABANDON_MS).
        this.keepAlive = setInterval(() => {
            try { chrome.runtime.sendMessage({toOffscreen: true, clientId: this.clientId, cmd: 'ping'}); }
            catch (e) { /* the worker or the offscreen doc is gone */ }
        }, 15000);
        // 120 s of SILENCE, not in total: the Stockfish 18 nets are a 112 MB download, longer than
        // 120 s under about 7.5 Mbit/s.
        const ready = this.once(m => m.kind === 'ready' || m.kind === 'error', 120000,
                                m => m.kind === 'line' && /mephisto-download/.test(m.line || ''));
        chrome.runtime.sendMessage({
            toOffscreen: true, clientId: this.clientId, cmd: 'init',
            engine: this.name, variant: this.opts.variant || 'chess', maiaLevel: this.opts.maiaLevel,
            // Maia-2 answers a MATCHUP of both ratings; the loader drops what an engine does not use
            elos: this.opts.elos || [this.opts.maiaLevel || 1500, this.opts.maiaLevel || 1500],
        });
        const r = await ready;
        if (r.kind === 'error') throw new Error(r.error);
        this.configure(this.opts);
        // Chess960 castling is a UCI option on the MAINLINE Stockfishes (as popup.js sends it); Fairy
        // gets UCI_Variant from the offscreen loader, and Maia has no 960
        if (!this.isMaia() && this.opts.variant === 'fischerandom' && this.name !== 'fairy-stockfish-14-nnue') {
            this.send('setoption name UCI_Chess960 value true');
        }
        await this.newGame();
    }

    // Some of the four numbers in RUNTIME_OPTIONS for an engine that is up. Not during a search. A one-pass net
    // reads only MultiPV, and needs it: without, the human column shows one move at 100%.
    configure(opts) {
        Object.assign(this.opts, opts);
        for (const [key, name] of Object.entries(RUNTIME_OPTIONS)) {
            if (opts[key] === undefined || (this.isMaia() && key !== 'multipv')) continue;
            this.send(`setoption name ${name} value ${opts[key]}`);
        }
    }

    // Every net that answers in ONE forward pass (Maia, Maia-2, Elite Leela): no threads, hash or depth.
    isMaia() { return ONE_PASS_NETS.includes(this.name); }

    send(line) {
        chrome.runtime.sendMessage({toOffscreen: true, clientId: this.clientId, cmd: 'uci', line});
    }

    crashError() {
        const detail = this.crashed.slice(0, 120);
        return new Error(self.MephistoI18n?.t?.('engine.crashed', 'The engine crashed ({detail}). It restarts with the next search.', {detail})
            || `The engine crashed (${detail}). It restarts with the next search.`);
    }

    // Resolve on the first message matching `pred`. Every wait is bounded: a WASM engine that dies
    // mid-load emits nothing at all. `alive` names messages that prove progress (a net download):
    // each one restarts the clock, so the timeout measures SILENCE rather than total time. A crash
    // frame rejects at once, and so does a wait on an engine that already crashed.
    once(pred, timeoutMs, alive = null) {
        if (this.crashed) return Promise.reject(this.crashError());
        return new Promise((resolve, reject) => {
            const arm = () => setTimeout(() => {
                off();
                reject(new Error(`the engine stopped answering after ${Math.round(timeoutMs / 1000)}s`));
            }, timeoutMs);
            let timer = arm();
            const fn = (msg) => {
                if (pred(msg)) { off(); resolve(msg); return; }
                if (msg.kind === 'error' && this.crashed) { off(); reject(this.crashError()); return; }
                if (alive?.(msg)) { clearTimeout(timer); timer = arm(); }
            };
            const off = () => {
                clearTimeout(timer);
                this.waiters.delete(bail);
                const i = this.listeners.indexOf(fn);
                if (i >= 0) this.listeners.splice(i, 1);
            };
            // dispose() calls this, or the promise (and the Maia-3 sweep queue behind it) hangs forever
            const bail = () => { off(); reject(new Error('engine disposed')); };
            this.waiters.add(bail);
            this.listeners.push(fn);
        });
    }

    async isready() {
        const wait = this.once(m => m.kind === 'line' && /^readyok\b/.test(m.line), 60000);
        this.send('isready');
        await wait;
    }

    // The hash and history go, so a batch game is searched as it would be alone (one game alone
    // 97.8/42.4, the same game second in a batch 98.0/45.5).
    async newGame() {
        this.send('ucinewgame');
        await this.isready();
    }

    // One position: the best info line PER multipv slot at the deepest depth, returned on `bestmove`.
    // ONE SEARCH AT A TIME: nothing in a UCI reply says which `go` it answers, so an overlapping call
    // waits for the running one; a lone call still sends at once.
    analyse(fen, turn) {
        const run = this.searching
            ? this.searching.then(() => {
                if (this.disposed) throw new Error('engine disposed');   // dispose() cleared nothing for a call not yet started
                return this.analyseOne(fen, turn);
            })
            : this.analyseOne(fen, turn);
        const tail = run.catch(() => {});
        this.searching = tail;
        tail.then(() => { if (this.searching === tail) this.searching = null; });
        return run;
    }

    async analyseOne(fen, turn) {
        const lines = lineCollector();
        const collect = (msg) => { if (msg.kind === 'line') this.absorb(lines, msg.line, turn); };
        this.listeners.push(collect);
        // SILENCE, NOT TOTAL TIME: a sharp position at depth 26+ may pass 180 s while info lines
        // still arrive (the same rule as ee-host.js)
        const done = this.once(m => m.kind === 'line' && /^bestmove\b/.test(m.line), this.searchTimeout(),
                               m => m.kind === 'line' && /^info\b/.test(m.line));
        this.send(`position fen ${fen}`);
        this.send(this.goCommand());
        try {
            await done;
        } finally {
            this.unlisten(collect);
        }
        return lines.result();
    }

    // Fold one info line into `lines`; false when it is not a usable one.
    absorb(lines, line, turn) {
        const info = Core.parseInfo(line);
        if (!info || info.bound) return false;
        lines.add(info.multipv, {
            cp: Core.toWhiteCp(info.score, info.mate, turn),
            wdl: info.wdl || null,   // permille, side-to-move relative
            mate: info.mate ?? null,
            prob: info.prob ?? null,   // human models only; null from any search engine
            pv: info.pv,
            depth: info.depth,
        }, info.nodes);
        return true;
    }

    unlisten(fn) {
        const i = this.listeners.indexOf(fn);
        if (i >= 0) this.listeners.splice(i, 1);
    }

    // INFINITE ANALYSIS: `onUpdate` fires as the lines deepen until `stop()`. Maia answers once.
    // `opts.depth` sends `go depth N` instead, so the engine stops itself and the result says `done`.
    // `opts.onError` hears a crash, as NativeEngine's hears a host error.
    startInfinite(fen, turn, onUpdate, opts = {}) {
        let stopped = false, finished = false;
        if (this.crashed) {
            // a dead instance answers nothing, not even an error frame for this search
            Promise.resolve().then(() => { if (!stopped) opts.onError?.(this.crashError()); });
            return {stop: () => { stopped = true; return Promise.resolve(); }};
        }
        const lines = lineCollector(onUpdate);
        const collect = (msg) => {
            if (msg.kind === 'error' && this.crashed) {
                // the dead instance's lines stop here: the column says so instead of freezing on its last depth
                if (finished) return;
                finished = true;
                lines.end();
                if (!stopped) opts.onError?.(this.crashError());
            } else if (msg.kind === 'line' && /^bestmove\b/.test(msg.line)) {
                finished = true;
                lines.finish();
            } else if (msg.kind === 'line') this.absorb(lines, msg.line, turn);
        };
        this.listeners.push(collect);
        this.send(`position fen ${fen}`);
        const capDepth = this.isMaia() ? 0 : Math.max(0, Math.floor(+opts.depth || 0));
        this.send(this.isMaia() ? 'go' : (capDepth ? `go depth ${capDepth}` : 'go infinite'));
        return {
            // STOP MEANS "STOPPED": a stopped search emits the OLD position's info lines until its
            // `bestmove`, and a next search started before then collects them as its own. So stop()
            // resolves on bestmove, and the caller awaits it.
            stop: () => {
                if (stopped) return Promise.resolve();
                stopped = true;
                lines.end();
                const drop = () => this.unlisten(collect);
                // a depth-capped search that already sent its bestmove has nothing to stop (8 s stall),
                // and a crashed engine never will
                if (this.isMaia() || finished || this.crashed) { drop(); return Promise.resolve(); }
                const done = this.once(m => m.kind === 'line' && /^bestmove\b/.test(m.line), 8000)
                    .catch(() => null)      // an engine that never answers must not wedge the page
                    .then(() => drop());
                this.send('stop');
                return done;
            },
        };
    }

    goCommand() {
        if (this.isMaia()) return 'go';                       // one forward pass; no budget to give
        const {limitKind, limitValue} = this.opts;
        return limitKind === 'depth' ? `go depth ${limitValue}` : `go movetime ${limitValue}`;
    }

    // A backstop, not a budget: cutting a slow 4-thread depth-20 search short would corrupt the review.
    searchTimeout() {
        const {limitKind, limitValue} = this.opts;
        return limitKind === 'depth' ? 180000 : Math.max(30000, limitValue * 20);
    }

    // Interrupt the search WITHOUT tearing the engine down: analyse() resolves on its bestmove with
    // whatever depth it reached.
    stopSearch() {
        try { this.send('stop'); } catch (e) { /* the worker is already gone */ }
    }

    dispose() {
        clearInterval(this.keepAlive);
        this.disposed = true;   // start() reads it: a dispose during the start already cleaned up
        try { chrome.runtime.onMessage.removeListener(this.onMessage); } catch (e) { /* gone */ }
        // `release` first: a port closed from this end is a dispose on purpose, not a closed page
        try { this.leasePort?.postMessage({release: true}); this.leasePort?.disconnect(); } catch (e) { /* gone */ }
        this.leasePort = null;
        try {
            chrome.runtime.sendMessage({toOffscreen: true, clientId: this.clientId, cmd: 'dispose'});
        } catch (e) { /* the worker or the offscreen doc is already gone */ }
        // Reject, do not abandon: every waiting promise settles NOW, so no chain hangs on it.
        for (const bail of [...this.waiters]) { try { bail(); } catch (e) { /* */ } }
        this.waiters.clear();
        this.listeners = [];
    }
}

// The native hosts, over the service worker's port relay. The host answers a whole `analyse` with
// its final line list, already white-relative.
// The `time` sent beside `depth`: every current host applies it as a CEILING with the depth, so a
// short one would cut hard positions short and mix depths in one report. Ten minutes is a backstop.
const NATIVE_DEPTH_CAP_MS = 600000;
// The native stand-in for `go infinite`: one very long request that streams its info frames, ended
// by stop(). An hour, the panel's ponder budget.
const NATIVE_INFINITE_MS = 3600000;
// the one host that builds its board as a fairy variant; start() refuses any other a variant
const NATIVE_VARIANT_ENGINES = ['fairy-native'];

// A host that is not there, in the page's language: the pages show an error's message as it is. `why` (the
// browser's reason) stays behind it; the worker adds its own setup hint after ' -- ', which the text already is.
function hostGone(why) {
    const text = self.MephistoI18n?.errText?.('MPH-E01');
    return new Error(text ? `${text} [${String(why).split(' -- ')[0]}]` : why);
}

class NativeEngine {
    constructor(name, opts, clientId) {   // clientId is the WASM host's business; a port is its own
        this.name = name;
        this.opts = opts;
        this.seq = 0;
        this.pending = new Map();
        this.stops = 0;   // stopSearch() calls, so analyse() can tell its own Stop from other supersedes
    }

    async start() {
        // THE VARIANT GOES TO THE HOST: told 'chess', Fairy refuses a Crazyhouse FEN and searches
        // Antichess as standard chess. Other hosts cannot play a variant at all.
        const variant = this.opts.variant || 'chess';
        const spec = ENGINES.find(e => e.id === this.name);
        if (spec?.only ? spec.only !== variant : variant !== 'chess' && !NATIVE_VARIANT_ENGINES.includes(this.name)) {
            const label = spec?.label || this.name;
            if (spec?.only) throw new Error(self.MephistoI18n?.t?.('native.one_variant', '{engine} plays Trap Door Chess only.', {engine: label})
                || `${label} plays Trap Door Chess only.`);
            throw new Error(self.MephistoI18n?.t?.('native.chess_only', '{engine} plays standard chess only; pick Fairy-Stockfish for {variant}', {engine: label, variant})
                || `${label} plays standard chess only; pick Fairy-Stockfish for ${variant}`);
        }
        this.port = chrome.runtime.connect({name: this.name});
        this.port.onMessage.addListener((frame) => {
            if (frame && frame.fatal) {
                this.failAll(hostGone(frame.fatal));
                // THE HOST PROCESS IS GONE, the port is not: the relay launches a fresh, unconfigured
                // host on our next message, so request() sends the configure again first.
                if (this.configured) this.reconfigure = true;
                return;
            }
            if (!frame || frame.id == null) return;
            const p = this.pending.get(frame.id);
            if (!p) return;
            if (frame.info) { p.onInfo?.(frame.info); return; }   // a streamed depth update, not the answer
            this.settle(frame.id);
            if (frame.error) p.reject(new Error(frame.error));
            else p.resolve(frame);
        });
        this.port.onDisconnect.addListener(() => {
            this.failAll(hostGone('the native host disconnected -- run the native-host installer once (see the README)'));
            this.port = null;
        });
        // A NEUTRAL ENGINE, said out loud: the host keeps its last configure and Rodent IV boots with
        // UCI_LimitStrength on. No Skill Level: its top differs by engine.
        this.configured = {UCI_Variant: variant, UCI_Chess960: false, UCI_LimitStrength: false, Personality: '---'};
        // a refused configure leaves the port (and its host process) open; the caller drops us
        try { await this.configure({}); }
        catch (e) { this.dispose(); throw e; }
    }

    // As WasmEngine's. The whole set goes: the host skips what it has. It reports win/draw/loss unasked.
    async configure(opts) {
        Object.assign(this.opts, opts);
        const {multipv, threads, hash} = this.opts;
        Object.assign(this.configured, {MultiPV: multipv, Threads: threads, Hash: hash});
        await this.request('configure', {options: this.configured});
    }

    // ponytail: the host protocol has no ucinewgame, so a native engine keeps its hash across batch
    // games. Add a host command if batch reproducibility on a native engine ever matters.
    async newGame() {}

    // `extra.onInfo` receives every streamed `{info}` frame for THIS request; `extra.timeoutMs`
    // overrides the backstop.
    request(cmd, data, extra = {}) {
        // After a {fatal}: the configure goes first and every request waits on it, or an analyse
        // could build its board before UCI_Variant is set. A failed configure leaves the flag.
        if (this.reconfigure && cmd !== 'configure') {
            this.reconfigure = false;
            this.reconfiguring = this.request('configure', {options: this.configured}).then(
                () => { this.reconfiguring = null; },
                (err) => { this.reconfiguring = null; this.reconfigure = true; throw err; });
        }
        if (this.reconfiguring && cmd !== 'configure') {
            return this.reconfiguring.then(() => this.request(cmd, data, extra));
        }
        return new Promise((resolve, reject) => {
            if (!this.port) return reject(new Error('the native host is not connected'));
            const id = ++this.seq;
            // the host has no cancel: a request it never answers must not hold the whole run
            const timer = setTimeout(() => {
                this.settle(id);
                reject(new Error('the native host did not answer this position'));
            }, extra.timeoutMs || (this.opts.limitKind === 'depth' ? NATIVE_DEPTH_CAP_MS + 30000
                : Math.max(30000, (this.opts.limitValue || 300) * 20)));
            this.pending.set(id, {resolve, reject, onInfo: extra.onInfo, timer});
            try { this.port.postMessage({id, cmd, ...data}); } catch (e) { this.settle(id); reject(e); }
        });
    }

    // The timer goes with its request: left running it kept the answer in memory for up to an hour.
    settle(id) {
        clearTimeout(this.pending.get(id)?.timer);
        this.pending.delete(id);
    }

    failAll(err) {
        for (const [id, {reject}] of [...this.pending]) { this.settle(id); reject(err); }
    }

    // The host's line shape -> the page's. cp is already white-relative (python-chess `.white()`),
    // but the pages read wdl as side-to-move permille, so the white-relative wdl is folded.
    toLine(l, turn) {
        return {
            cp: (l.mate != null)
                ? (l.mate > 0 ? Core.MATE_CP - Math.abs(l.mate) : -(Core.MATE_CP - Math.abs(l.mate)))
                : (l.score || 0),
            wdl: Array.isArray(l.wdl) ? (turn === 'w' ? l.wdl : [l.wdl[2], l.wdl[1], l.wdl[0]]) : null,
            mate: l.mate ?? null,
            pv: l.pv,
            depth: l.depth || 0,
        };
    }

    async analyse(fen, turn) {
        // BOTH budgets go over the wire: a host that predates `depth` uses `time` as before. In depth
        // mode `time` is the safety cap.
        const depthMode = this.opts.limitKind === 'depth';
        this.lastFen = fen;   // stopSearch's kill switch: a position the variant's board accepts
        const ask = () => this.request('analyse', {
            fen,
            time: depthMode ? NATIVE_DEPTH_CAP_MS : this.opts.limitValue,
            depth: depthMode ? this.opts.limitValue : undefined,
        });
        // A SUPERSEDED FRAME IS SHORT. Our own stopSearch() is answered with the lines the search
        // had (re-asking would search up to five minutes again); any other supersede is asked again.
        const stopsAtStart = this.stops;
        const stopped = () => this.stops !== stopsAtStart;
        let frame = await ask();
        for (let tries = 0; frame.superseded && tries < 5; tries++) {
            if (stopped()) break;
            await new Promise(r => setTimeout(r, 1000));
            if (stopped()) break;
            frame = await ask();
        }
        if (frame.superseded && !stopped()) throw new Error('the native engine kept abandoning this position');
        const lines = (frame.lines || []).filter(l => l.pv && l.pv.length).map(l => this.toLine(l, turn));
        return {lines, depth: lines.length ? lines[0].depth : 0, nodes: 0};
    }

    // INFINITE ANALYSIS over the one-shot wire: the host cannot `go infinite`, but it STREAMS an info
    // frame per depth, so one very long request behaves the same. `opts.depth` becomes the host's own
    // depth budget (the result carries `done: true`).
    startInfinite(fen, turn, onUpdate, opts = {}) {
        let stopped = false, settled = false;
        const lines = lineCollector(onUpdate);
        const said = (l, slot) => [l.multipv || slot, this.toLine(l, turn), l.nodes];
        const capDepth = Math.max(0, Math.floor(+opts.depth || 0));
        const req = this.request('analyse', {
            fen,
            time: NATIVE_INFINITE_MS,
            depth: capDepth || undefined,
        }, {
            timeoutMs: NATIVE_INFINITE_MS + 30000,
            onInfo: (info) => {
                if (info.pv?.length && !info.bound) lines.add(...said(info, 1));
            },
        });
        req.then((frame) => {
            settled = true;
            lines.finish((frame.lines || []).filter(l => l.pv?.length).map((l, i) => said(l, i + 1)));
        }).catch((err) => {
            settled = true;
            lines.end();
            // a host error, {fatal} or disconnect is said, or the column sits on "thinking..."
            if (!stopped) opts.onError?.(err);
        });
        return {
            // STOPPING A HOST: no installed host understands `{cmd:'stop'}`. A NEWER analyse interrupts
            // one (the host's request counter bumps), so the kill switch is a 1ms analyse of the same
            // position. The wait is ORDERING: the abandoned request's terminal frame proves the bump
            // happened, so the caller's next search cannot be the one the kill supersedes.
            stop: () => {
                if (stopped) return Promise.resolve();
                stopped = true;
                lines.end();
                if (settled) return Promise.resolve();
                this.request('analyse', {fen, time: 1}, {timeoutMs: 30000}).catch(() => {});
                return Promise.race([
                    req.then(() => {}, () => {}),
                    new Promise(r => setTimeout(r, 8000)),
                ]);
            },
        };
    }

    // Game Review's Stop: the same kill switch as startInfinite's stop(). `stops` tells analyse()
    // not to re-ask the superseded position.
    stopSearch() {
        this.stops++;
        this.request('analyse', {
            fen: this.lastFen || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', time: 1,
        }, {timeoutMs: 30000}).catch(() => { /* port already gone -- nothing left to stop */ });
    }

    dispose() {
        try { this.port?.disconnect(); } catch (e) { /* already gone */ }
        this.port = null;
        // a port closed from THIS end never fires our onDisconnect
        this.failAll(new Error('engine disposed'));
    }
}

// The human nets are engines too, which makeEngine must not replace with Stockfish as unknown ids.
// Keep in step with ONE_PASS_ENGINES in popup.js.
const KNOWN_HUMAN = ['maia', 'maia2', 'maia3', 'elite-leela'];
const ONE_PASS_NETS = KNOWN_HUMAN;

function makeEngine(id, opts, clientId) {
    const spec = ENGINES.find(e => e.id === id);
    // AN UNKNOWN ID (a stale stored selection, a panel-only engine) would have the offscreen loader
    // fetch `/lib/engine/undefined`. Fall back to a shipped engine and SAY so.
    if (!spec && !KNOWN_HUMAN.includes(id)) {
        console.warn(`Mephisto: unknown engine "${id}" - falling back to ${ENGINE_FALLBACK}`);
        id = ENGINE_FALLBACK;
    }
    const kind = ENGINES.find(e => e.id === id)?.kind;
    return (kind === 'native')
        ? new NativeEngine(id, opts, clientId) : new WasmEngine(id, opts, clientId);
}

// Is a native host installed? `ping` is answered without launching the engine, as in the panel.
// true / false are answers; null is NO ANSWER in time, which callers must not read as "not installed".
// A missing host answers at once (the worker relays {fatal} when connectNative fails), so the budget
// only ever runs out on an installed host that is slow to start: every options port gets its own
// Python process, which imports python-chess before it can answer (0.06 s warm on an M-series Mac,
// 0.22 s for 24 at once; a cold start under a virus scan is unmeasured). The old 1.2 s verdict greyed
// such a host out for the whole tab, and Review then replaced the saved engine with a fallback.
const NATIVE_PROBE_MS = 8000;
// ONE PROBE PER HOST AT A TIME: Analysis asks for every native engine from four selects at once, which
// started a host process per engine per select (12) and could leave the selects disagreeing. Forgotten once settled, so a
// later page visit asks again (a host installed meanwhile shows up).
const nativeProbes = new Map();
function nativeHostAvailable(portName) {
    if (nativeProbes.has(portName)) return nativeProbes.get(portName);
    const probe = new Promise(resolve => {
        let done = false, port;
        const finish = (ok) => { if (done) return; done = true; try { port.disconnect(); } catch (e) { /* */ } resolve(ok); };
        try { port = chrome.runtime.connect({name: portName}); } catch (e) { return resolve(false); }
        port.onMessage.addListener(frame => finish(!frame.fatal));
        port.onDisconnect.addListener(() => finish(false));
        try { port.postMessage({id: -1, cmd: 'ping'}); } catch (e) { return finish(false); }
        setTimeout(() => finish(null), NATIVE_PROBE_MS);
    });
    nativeProbes.set(portName, probe);
    probe.then(() => nativeProbes.delete(portName));
    return probe;
}

self.MephistoEngines = {
    ENGINES, MAIA_BANDS, WasmEngine, NativeEngine, makeEngine, retune, nativeHostAvailable,
    MAIA_RATING_KINDS, takesRating, ratingSteps, ratingFor, humanLabel, reviewEngines,
    NATIVE_DEPTH_CAP_MS, lineCollector,
};
