// The engine drivers, shared by Game Review and the Analysis page. Two transports behind one
// interface: `analyse(fen, turn)` resolves to `{lines, depth, nodes}` with every score already
// converted to WHITE-POSITIVE centipawns, and `startInfinite(fen, turn, onUpdate, opts)` streams
// the same shape as the search deepens. Which transport is in use never leaves this file.
//
// It lives here rather than inside the review page because the analysis page needs exactly the same
// thing, and a second copy would drift: the offscreen client-id rule below (one id per engine, or
// the second init silently disposes the first) was learned once and must not be re-learned.
const Core = self.MephistoReviewCore;

// The sentinel limit that means `go infinite`. Nothing in this file ever
// decides such a search has run long enough -- no settle rule, no ceiling, no backstop timeout.
// It runs until stopSearch() is called, which is what the Stop button does.
const LIMIT_INFINITE = 1e9;

// The engines a review can judge a game with. WASM entries need nothing installed; native entries
// are probed for a live host before they are offered, since picking one that is not installed
// produces a page that sits at 0% forever.
//
// Maia is deliberately NOT in this list. It does not search: it answers "what would a human of this
// rating play", which is a different question from "how good was this move", and a review built on
// it would report a blunder as excellent whenever it was a HUMAN-LOOKING blunder. It is the Human
// model pass instead, which is its own row directly under this one.
// what an unusable selection falls back to: bundled, small, and plays standard chess
const ENGINE_FALLBACK = 'stockfish-19-small-nnue';
const ENGINES = [
    {id: 'stockfish-19-nnue', label: 'Stockfish 19 (WASM)', kind: 'wasm'},
    {id: 'sf-native', label: 'Stockfish (native)', kind: 'native'},
    {id: 'stockfish-19-small-nnue', label: 'Stockfish 19 Small (WASM)', kind: 'wasm'},
    {id: 'stockfish-18-nnue', label: 'Stockfish 18 (WASM)', kind: 'wasm'},
    {id: 'stockfish-11-hce', label: 'Stockfish 11 HCE (WASM)', kind: 'wasm'},
    // The one engine here that plays the fairy variants; the offscreen loader picks the matching
    // per-variant net and validates the variant against the engine's own declared list.
    {id: 'fairy-stockfish-14-nnue', label: 'Fairy-Stockfish 14 (WASM)', kind: 'wasm'},
    {id: 'fairy-native', label: 'Fairy-Stockfish (native)', kind: 'native'},
    // No WASM twin, so it sits after the twin pairs. A review runs it with no personality, on its
    // own host process (see NativeEngine.start).
    {id: 'rodent-native', label: 'Rodent IV (native)', kind: 'native'},
];

// The human model. Its own list because it answers its own question, and because the bands are the
// nets that ACTUALLY SHIP -- lib/engine/maia holds maia-1100 through maia-1900 and maia-2200,
// and nothing else. 2000 and 2100 were offered here and have never existed: picking one failed to
// load, and the Analysis page's moves-by-rating chart drew both as a dive to zero in the middle of
// every line, which is how they were finally noticed.
const MAIA_BANDS = ['1100', '1200', '1300', '1400', '1500', '1600', '1700', '1800', '1900', '2200'];

// WHICH HUMAN MODELS TAKE A RATING RATHER THAN A BAND. Maia-1 ships one net per band and can only be
// asked for the bands it has. Maia-2 and Maia-3 are single nets conditioned on Elo, so they take a
// dial. Every page spelled this as `kind === 'maia3'`, which is why Maia-2 could not simply be added
// to a dropdown: it would have been handed Maia-1's band list and Maia-1's wiring.
const MAIA_RATING_KINDS = ['maia2', 'maia3'];
const takesRating = (kind) => MAIA_RATING_KINDS.includes(kind);

// The steps a dial can usefully take, which is NOT the same question for the two nets. Maia-3 is
// conditioned continuously and is asked in 100s across the range it was trained on. Maia-2 BUCKETS:
// everything under 1100 is one bucket and everything from 2000 up is another (maia2/utils.py
// map_to_category, mirrored in offscreen/maia2.js eloBucket), so 1000..2000 in 100s is exactly its
// eleven buckets and nothing else -- offering it 600 or 2600 would return an answer that really
// means "<1100" or ">=2000" while reading as a precise rating.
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

// The name to print. One place, so a report and a dropdown cannot disagree about what ran.
const HUMAN_LABELS = {maia: 'Maia 1', maia2: 'Maia 2', maia3: 'Maia 3', 'elite-leela': 'Elite Leela'};
const humanLabel = (kind) => HUMAN_LABELS[kind] || kind || '';

// CPU USE, as a count of one-thread engines (review.js cpuLevels; the stored defaults below are its
// Normal). Timed on one 44-move game with Stockfish 18 WASM on an Apple M5 Pro (18 cores), pool
// started at once, 25.11.2026:
//     depth 16:  2 engines 35-41 s   4 engines 21-22 s   6 engines 19 s   8 engines 16 s
//     depth 18:  2 engines 70 s      4 engines 64-65 s                    8 engines 40-47 s
// and the browser held about 0.7 GB more per engine (256 MB hash each): 3.0 GB at 2, 4.4 at 4, 6.9 at 8.
// Normal is a quarter of the cores, 2 to 4: on this machine 4 nearly halves a Standard review, and a
// 4- or 8-core machine keeps the 2 it had. High is half the cores (3 where there are 4 or more), at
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
    rv_limit_value: 16,      // the ACTIVE budget, in whatever units rv_limit_kind is in
    // ...and the number each mode was last left on, so switching between them does not reinterpret
    // one mode's value in the other's units (16 plies read as 16ms, 1000ms read as depth 1000).
    rv_limit_depth: 16,      // plies
    rv_limit_time: 1000,     // ms
    rv_multipv: 3,
    // rv_workers / rv_threads / rv_hash are written together by the review page's CPU use control
    // (cpuLevels in review.js), and these three defaults ARE its Normal level, so a fresh page names
    // a level instead of reading Custom. HOW MANY ENGINES SEARCH AT ONCE: the positions of a game
    // are independent, so N engines cut the pass to about 1/N of the wall clock -- what chess.com's
    // review does. The threads are SPLIT between them, one each; it used to default to half the
    // cores, two per engine here.
    rv_threads: REVIEW_NORMAL,
    rv_workers: REVIEW_NORMAL,
    rv_hash: 256,
    rv_human: '',
    rv_maia_band: '1500',
    rv_maia3_elo: 1500,
    rv_book: true,
    rv_human_report: false,
    rv_strength: false,      // the maximum-likelihood rating estimate; a pass per rating band
    rv_explain: false,       // chess.com's coach prose over OUR review -- their words, our numbers

    rv_mode: 'own',          // which of the three reviews the page shows: own | local | online
    rv_ee_tier: 'card',      // chess.com classifier search budget: card | fast | standard | deep | max
    rv_variant: 'chess',     // the game type: chess | chess960 | variant | 4pc
    rv_variant_which: 'crazyhouse',   // which Fairy variant, when rv_variant is 'variant'
};

// Switching between the two budgets has to move the NUMBER as well: 16 means something as a depth
// and nothing as a millisecond count. (The time budget's default is review.js TIME_DEFAULT_MS_UI.)
const DEPTH_DEFAULT = 16;

// A famous short game, so the first thing a new user clicks does not take a minute: it finishes
// analysing in seconds even on the small net. It has no %clk comments, so the clock-based parts of
// the report stay empty for it.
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

// ---- module state (survives a route change; the DOM does not) ---------------------------------
let games = [];         // every game in the pasted PGN
let report = null;      // the finished review, or null
let running = false;
let cancel = false;
let board = null;
let cursor = 0;         // which ply the board is showing (0 = start position)
let flipped = false;
let nativeAvailable = null; // engine id -> bool, probed once per page load
let batchReports = null;    // every game's report, when a batch was run
// The engine currently searching, if any. Held at module scope for one reason: closing or reloading
// this tab has to shut it down. Nothing else would -- the worker frees a PANEL's engine when its tab
// closes (keyed by tab id) and this client is deliberately not one, so a run abandoned by closing
// the tab would leave a multi-threaded search burning cores with nobody watching it.
let activeEngine = null;
// ...and the WHOLE pool, for the same reason. Stop and the tab-close handler used to address
// `activeEngine` alone, which is engines[0]: with the default two workers, pressing Stop left the
// second engine searching out its full budget (up to 300 s per position in Time mode) after the page
// had already said "Stopped.".
let activeEngines = [];

const $ = (id) => document.getElementById(id);

// ---- engine drivers ---------------------------------------------------------------------------
// Two transports, one interface: `analyse(fen)` resolves to `{lines, depth, nodes}` with every score
// already converted to WHITE-POSITIVE centipawns. Which transport is in use never leaves this
// section -- everything below reads `lines[i].cp` and nothing else.

// The WASM engines, over the offscreen document's UCI relay. clientId is a STRING that does not
// parse as a tab id on purpose: the service worker relays engine output to `parseInt(clientId)` and
// must not try to deliver ours to a tab (see background-script.js).
class WasmEngine {
    // ONE TAG PER PAGE. The slot names ('review', 'analysis-human', ...) are fixed strings, and every
    // options tab shares the one offscreen host, so a second Review or Analysis tab's init disposed
    // the first tab's engine and both tabs then read one engine's lines; when either tab disposed,
    // the other's next search waited forever (audit 3.1.337 ENGINES-2). The slot name stays in front,
    // so the id still never parses as a tab id.
    static PAGE_TAG = Math.random().toString(36).slice(2, 8);

    constructor(name, opts, clientId) {
        this.name = name;
        this.opts = opts;
        // ONE ID PER ENGINE. The offscreen host keys everything on this: a second `init` with the
        // same id DISPOSES the first engine and replaces it, and both listeners then see the
        // survivor's output. That is fine when the two run one after the other, and it was -- until
        // the batch refactor started the analysis engine and the human model together, at which
        // point Maia's init silently killed Stockfish and answered in its place. Every eval after
        // that was a depth-1 human-likelihood score, which reads as a sawtooth on the graph and as
        // a perfect game in the numbers.
        this.clientId = `${clientId || 'review'}@${WasmEngine.PAGE_TAG}`;
        this.listeners = [];
        this.waiters = new Set();   // the reject halves of pending once() promises -- see dispose()
        this.onMessage = (msg) => {
            if (!msg || !msg.fromOffscreen || msg.clientId !== this.clientId) return;
            for (const fn of this.listeners.slice()) fn(msg);
        };
    }

    async start() {
        this.disposed = false;
        try { await this.boot(); }
        catch (e) {
            // A FAILED START CLEANS UP AFTER ITSELF. boot() arms the listener, the lease port and the
            // 15 s ping before it knows the engine loads, and most callers just drop an
            // engine whose start threw: the Analysis page rebuilt one on every cursor move while the
            // net would not load, each leaving one more of all three running until the tab closed
            // (audit 3.1.335 ENGINES-1). Skipped when a dispose() during the start is what threw.
            if (!this.disposed) this.dispose();
            throw e;
        }
    }

    async boot() {
        await chrome.runtime.sendMessage({ensureOffscreen: true});
        // A dispose() while the document was being created had no waiter to reject, so without this
        // the start went on to arm the listener, lease port and ping and to init an engine nobody
        // would ever dispose (Game Review's Try again during a retry's start; audit 3.1.337 ENGINES-3).
        if (this.disposed) throw new Error('engine disposed');
        chrome.runtime.onMessage.addListener(this.onMessage);
        // THE PAGE'S HANDLE. A closed tab sends no dispose; the browser closes this port with the
        // page, and the host frees the engine on that (offscreen.js, LEASE_PORT). Opened after the
        // document exists, or only the service worker would hear it.
        try { this.leasePort = chrome.runtime.connect({name: `mephisto-engine-lease:${this.clientId}`}); }
        catch (e) { /* no runtime: the ping lease below still ends a search */ }
        // THE LEASE. The host stops any search whose client has said nothing for 60 s and throws the
        // engine away after 5 minutes of silence (offscreen.js, LEASE_MS / ABANDON_MS). Only the
        // panel ever renewed it, so the Analysis page's "No limit" search ended itself at 60-80 s,
        // a Review time budget over a minute was cut short, and a page left open for 5 minutes lost
        // its engine. A page that holds an engine is alive, so it says so for as long as it holds it.
        this.keepAlive = setInterval(() => {
            try { chrome.runtime.sendMessage({toOffscreen: true, clientId: this.clientId, cmd: 'ping'}); }
            catch (e) { /* the worker or the offscreen doc is gone */ }
        }, 15000);
        // 120 s of SILENCE, not 120 s in total: Review and Analysis default to Stockfish 18, whose
        // nets are a separate 112 MB download from the panel's, and on a connection under about
        // 7.5 Mbit/s the first run failed with "the engine stopped answering after 120s" while the
        // download was still coming in.
        const ready = this.once(m => m.kind === 'ready' || m.kind === 'error', 120000,
                                m => m.kind === 'line' && /mephisto-download/.test(m.line || ''));
        chrome.runtime.sendMessage({
            toOffscreen: true, clientId: this.clientId, cmd: 'init',
            engine: this.name, variant: this.opts.variant || 'chess', maiaLevel: this.opts.maiaLevel,
            // Maia-2 answers a MATCHUP: it takes both ratings and ignores maiaLevel. Sent for every
            // engine because the loader drops what it does not use, exactly as the panel does.
            elos: this.opts.elos || [this.opts.maiaLevel || 1500, this.opts.maiaLevel || 1500],
        });
        const r = await ready;
        if (r.kind === 'error') throw new Error(r.error);
        if (!this.isMaia()) {
            this.send(`setoption name Threads value ${this.opts.threads}`);
            this.send(`setoption name Hash value ${this.opts.hash}`);
            this.send(`setoption name MultiPV value ${this.opts.multipv}`);
            // Chess960 castling is a UCI option on the MAINLINE Stockfishes, not a variant --
            // exactly as the panel sends it at engine init (popup.js). Fairy is told through
            // UCI_Variant by the offscreen loader instead, and Maia has no 960 at all.
            if (this.opts.variant === 'fischerandom' && this.name !== 'fairy-stockfish-14-nnue') {
                this.send('setoption name UCI_Chess960 value true');
            }
        } else {
            // Maia has no threads and no hash -- it is one forward pass -- but it DOES read MultiPV,
            // and without this it answers with a single line. That made the human model look like it
            // had exactly one idea in every position (found on the Analysis page, 2026-08-15: the
            // human column showed one move at 100%). Game Review's human column gets the same fix.
            this.send(`setoption name MultiPV value ${this.opts.multipv}`);
        }
        this.send('ucinewgame');
        await this.isready();
    }

    // Every net that answers in ONE forward pass: no threads, no hash, no MultiPV, no depth to wait
    // for. Named for what it tests rather than for Maia -- Elite Leela and Maia-2 are the same shape
    // and were silently sent Threads/Hash/MultiPV they do not have.
    isMaia() { return ONE_PASS_NETS.includes(this.name); }

    send(line) {
        chrome.runtime.sendMessage({toOffscreen: true, clientId: this.clientId, cmd: 'uci', line});
    }

    // Resolve on the first message matching `pred`. Every wait here is bounded: a WASM engine that
    // dies mid-load emits nothing at all, and an unbounded await would leave the page at 0% with a
    // progress bar and no explanation -- the exact failure the floating panel had.
    // `alive`, when given, names messages that prove the engine is still working towards the answer
    // (a net download reporting progress): each one restarts the clock, so the timeout measures
    // SILENCE rather than total time.
    once(pred, timeoutMs, alive = null) {
        return new Promise((resolve, reject) => {
            // Infinity = wait for ever. setTimeout would fire IMMEDIATELY on a non-finite delay
            // (it coerces to 0), so an unbounded search would end the instant it began.
            const arm = () => Number.isFinite(timeoutMs) ? setTimeout(() => {
                off();
                reject(new Error(`the engine stopped answering after ${Math.round(timeoutMs / 1000)}s`));
            }, timeoutMs) : null;
            let timer = arm();
            const fn = (msg) => {
                if (pred(msg)) { off(); resolve(msg); return; }
                if (alive && timer && alive(msg)) { clearTimeout(timer); timer = arm(); }
            };
            const off = () => {
                if (timer) clearTimeout(timer);
                this.waiters.delete(bail);
                const i = this.listeners.indexOf(fn);
                if (i >= 0) this.listeners.splice(i, 1);
            };
            // dispose() calls this: a cleared listener list would otherwise leave the promise
            // PENDING FOREVER -- and anything serialised behind it (the Maia-3 sweep queue, most
            // painfully) hangs with it. Found live: turning the Maia 3 dial wedged the human
            // column for good, with the offscreen host perfectly healthy underneath.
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

    // A new game on the same engine: the hash and history go, so the second game of a batch is
    // searched exactly as it would be alone. Without it a batch game's accuracy depended on the game
    // before it (one game alone 97.8/42.4, the same game second in a batch 98.0/45.5).
    async newGame() {
        this.send('ucinewgame');
        await this.isready();
    }

    // One position. Collects the best info line PER multipv slot at the deepest depth reached, then
    // returns when `bestmove` arrives -- which is the only reliable "the search is over" signal UCI
    // has.
    // ONE SEARCH AT A TIME. Nothing in a UCI reply says which `go` it answers, so two overlapping
    // calls both collected the first search's lines and both resolved on its bestmove: the Analysis
    // page's human column, whose lookups park on the net load and then fire together, cached one
    // position's moves under the others (audit 3.1.337 ENGINES-1). A call that arrives while one is
    // running waits for it; a lone call still sends at once.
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
        const acc = {slots: new Map(), depth: 0, nodes: 0};
        const collect = (msg) => { if (msg.kind === 'line') this.absorb(acc, msg.line); };
        // UNBOUNDED SEARCH means exactly `go infinite` (user call 2026-08-15): nothing here decides
        // it has thought long enough. It ends when something ASKS it to -- stopSearch(), which the
        // Stop button calls -- and until then the position keeps getting deeper.
        this.listeners.push(collect);
        // SILENCE, NOT TOTAL TIME. Without `alive` the 180 s depth backstop was a wall clock, so one
        // sharp position at depth 26+ on a modest machine failed the whole run although info lines
        // were still arriving (audit 3.1.328 REVIEW-3; the defect OPT-8 fixed in ee-host.js).
        const done = this.once(m => m.kind === 'line' && /^bestmove\b/.test(m.line), this.searchTimeout(),
                               m => m.kind === 'line' && /^info\b/.test(m.line));
        this.send(`position fen ${fen}`);
        this.send(this.goCommand());
        try {
            await done;
        } finally {
            this.unlisten(collect);
        }
        return this.toResult(acc.slots, turn, acc.depth, acc.nodes);
    }

    // Fold one info line into `acc`; false when it is not a usable one. A slot is overwritten only
    // by a line at least as deep, so a shallow re-search late in the iteration cannot replace a
    // deeper result.
    absorb(acc, line) {
        const info = Core.parseInfo(line);
        if (!info || info.bound) return false;
        acc.nodes = Math.max(acc.nodes, info.nodes || 0);
        acc.depth = Math.max(acc.depth, info.depth);
        const prev = acc.slots.get(info.multipv);
        if (!prev || info.depth >= prev.depth) acc.slots.set(info.multipv, info);
        return true;
    }

    unlisten(fn) {
        const i = this.listeners.indexOf(fn);
        if (i >= 0) this.listeners.splice(i, 1);
    }

    // INFINITE ANALYSIS, the way an analysis board works everywhere: the engine keeps thinking about
    // the position in front of you and the lines deepen while you look at them, until you move on.
    // `onUpdate(lines, depth, nodes)` fires as results improve; `stop()` ends it. Maia has nothing to
    // deepen (one forward pass), so it answers once and reports done.
    // `opts.depth` caps the search: `go depth N` instead of `go infinite`, so the engine stops
    // itself and the result carries `done: true`. Everything else -- streaming, stop(), the drain
    // discipline -- is the one search path unchanged.
    startInfinite(fen, turn, onUpdate, opts = {}) {
        const acc = {slots: new Map(), depth: 0, nodes: 0};
        let stopped = false, timer = null, finished = false;
        const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
        const emit = () => {
            if (!stopped) onUpdate(Object.assign(this.toResult(acc.slots, turn, acc.depth, acc.nodes), {done: finished}));
        };
        const collect = (msg) => {
            if (msg.kind !== 'line') return;
            if (/^bestmove\b/.test(msg.line)) { finished = true; clearTimer(); emit(); return; }
            if (!this.absorb(acc, msg.line)) return;
            // coalesced: an engine emits info far faster than a screen can show it, and rendering
            // every line is how an analysis page becomes unusable at high depth
            if (!timer) timer = setTimeout(() => { timer = null; emit(); }, 180);
        };
        this.listeners.push(collect);
        this.send(`position fen ${fen}`);
        const capDepth = this.isMaia() ? 0 : Math.max(0, Math.floor(+opts.depth || 0));
        this.send(this.isMaia() ? 'go' : (capDepth ? `go depth ${capDepth}` : 'go infinite'));
        return {
            // STOP MEANS "STOPPED", NOT "ASKED TO STOP". A search that has been told to stop keeps
            // emitting info lines until its `bestmove` arrives, and those lines describe the OLD
            // position -- start the next search before it lands and they are collected as if they
            // were the new one. It showed as an engine line that is illegal in the position on the
            // board (d2d4 after 1.d4). So stop() resolves on bestmove, and the caller awaits it.
            stop: () => {
                if (stopped) return Promise.resolve();
                stopped = true;
                clearTimer();
                const drop = () => this.unlisten(collect);
                // A depth-capped search that already sent its bestmove has nothing to stop --
                // waiting for a second bestmove here would stall the next position for 8s.
                if (this.isMaia() || finished) { drop(); return Promise.resolve(); }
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
        if (limitKind === 'depth') return `go depth ${limitValue}`;
        return limitValue >= LIMIT_INFINITE ? 'go infinite' : `go movetime ${limitValue}`;
    }

    // Generous, because it is a backstop and not a budget: a 4-thread WASM search at depth 20 in a
    // sharp position can take a while, and cutting it short would silently corrupt the review.
    searchTimeout() {
        const {limitKind, limitValue} = this.opts;
        if (limitKind === 'depth') return 180000;
        // NO backstop for an unbounded search. A timeout here would be a time limit wearing another
        // name, and the whole point of this setting is that there is no time limit.
        if (limitValue >= LIMIT_INFINITE) return Infinity;
        return Math.max(30000, limitValue * 20);
    }

    toResult(slots, turn, depth, nodes) {
        const lines = [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([, info]) => ({
            cp: Core.toWhiteCp(info.score, info.mate, turn),
            wdl: info.wdl || null,   // permille, side-to-move relative
            mate: info.mate ?? null,
            prob: info.prob ?? null,   // human models only; null from any search engine
            pv: info.pv,
            depth: info.depth,
        }));
        return {lines, depth, nodes};
    }

    // Interrupt the search in progress WITHOUT tearing the engine down. The stopped search still
    // emits until its `bestmove`, so analyse() resolves normally with whatever depth it reached --
    // which is the only way an unbounded search can ever end.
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
        // Reject, do not abandon: every promise still waiting on this engine settles NOW, so a
        // chain awaiting one of them keeps moving instead of hanging on an answer that can never
        // arrive. The callers already handle a failed engine; none of them handled a silent one.
        for (const bail of [...this.waiters]) { try { bail(); } catch (e) { /* */ } }
        this.waiters.clear();
        this.listeners = [];
    }
}

// The native hosts, over the service worker's port relay. The host answers a whole `analyse` with
// its final line list, already white-relative, so there is no UCI parsing on this path at all.
// The `time` sent beside `depth`. Every current host applies it as a CEILING with the depth
// (Limit(depth=, time=)), so at 8 s it cut each hard position short while the header said "depth
// 26" and one report mixed depths (audit 3.1.328 REVIEW-2). It is a backstop now, not a budget: ten
// minutes is far past any review depth the box allows on a native engine. A host old enough to
// ignore `depth` would spend all of it; those predate the depth field by many releases.
const NATIVE_DEPTH_CAP_MS = 600000;
// The native stand-in for `go infinite`. A host's `analyse` always carries a budget, so unbounded
// analysis is one very long request that streams its info frames; this is a ceiling, not a target
// -- stop() ends it long before, and an hour is the same figure the panel's ponder budget uses.
const NATIVE_INFINITE_MS = 3600000;
// The native engine whose host builds the board as a fairy variant and whose engine plays it; every
// other host is told standard chess, so start() refuses it a variant rather than search the wrong game.
const NATIVE_VARIANT_ENGINES = ['fairy-native'];

class NativeEngine {
    constructor(name, opts, clientId) {   // clientId is the WASM host's business; a port is its own
        this.name = name;
        this.opts = opts;
        this.seq = 0;
        this.pending = new Map();
        this.stops = 0;   // stopSearch() calls, so analyse() can tell its own Stop from other supersedes
    }

    async start() {
        // THE VARIANT GOES TO THE HOST. It builds its board from the configured UCI_Variant, and this
        // always said 'chess': Fairy-Stockfish (native) under Crazyhouse or Three-check got a FEN its
        // standard board refused, and under Antichess or KOTH searched the position as standard
        // chess (audit 3.1.331 ENGINES-1). A host that is not Fairy's cannot play the variant at all.
        const variant = this.opts.variant || 'chess';
        if (variant !== 'chess' && !NATIVE_VARIANT_ENGINES.includes(this.name)) {
            const label = ENGINES.find(e => e.id === this.name)?.label || this.name;
            throw new Error(self.MephistoI18n?.t?.('native.chess_only', '{engine} plays standard chess only; pick Fairy-Stockfish for {variant}', {engine: label, variant})
                || `${label} plays standard chess only; pick Fairy-Stockfish for ${variant}`);
        }
        this.port = chrome.runtime.connect({name: this.name});
        this.port.onMessage.addListener((frame) => {
            if (frame && frame.fatal) {
                for (const {reject} of this.pending.values()) reject(new Error(frame.fatal));
                this.pending.clear();
                // THE HOST PROCESS IS GONE, the port is not: the relay launches a fresh host on our
                // next message, with none of the configure below, so it ran MultiPV 1, all cores, 2 GB
                // and the engine's own strength defaults (audit 3.1.331 ENGINES-3). request() sends
                // the same configure again first.
                if (this.configured) this.reconfigure = true;
                return;
            }
            if (!frame || frame.id == null) return;
            const p = this.pending.get(frame.id);
            if (!p) return;
            if (frame.info) { p.onInfo?.(frame.info); return; }   // a streamed depth update, not the answer
            this.pending.delete(frame.id);
            if (frame.error) p.reject(new Error(frame.error));
            else p.resolve(frame);
        });
        this.port.onDisconnect.addListener(() => {
            // the setup step for this OS: Windows has no installer script (audit 3.1.330 follow-up L42)
            const err = new Error('the native host disconnected -- '
                + (self.MephistoI18n?.nativeSetup?.() || 'run the native-host installer once (see the README)'));
            for (const {reject} of this.pending.values()) reject(err);
            this.pending.clear();
            this.port = null;
        });
        // A NEUTRAL ENGINE, said out loud. The host keeps whatever it was last configured with and an
        // engine can boot weakened (Rodent IV starts with UCI_LimitStrength on), so a review or
        // analysis states full strength and no style; options the engine does not declare are
        // dropped by the host (audit 3.1.328 OPT-2). No Skill Level: its top differs by engine, and
        // with its own host process nothing here ever lowered it.
        this.configured = {
            MultiPV: this.opts.multipv, Threads: this.opts.threads, Hash: this.opts.hash,
            UCI_Variant: variant, UCI_Chess960: false, UCI_LimitStrength: false, Personality: '---',
        };
        // A refused configure leaves the port open, and the relay holds a host process per options
        // port: the caller drops this engine, so close it here (audit 3.1.335 ENGINES-1).
        try { await this.request('configure', {options: this.configured}); }
        catch (e) { this.dispose(); throw e; }
    }

    // The host protocol has no ucinewgame (python-chess sends one only when its game object
    // changes), so a native engine keeps its hash from one batch game to the next. A per-game reset
    // needs a host command; add one if batch reproducibility on a native engine ever matters.
    async newGame() {}

    // `extra.onInfo` receives every streamed `{info}` frame for THIS request (already matched by
    // id, so another request's tail can never leak in); `extra.timeoutMs` overrides the backstop
    // for a request whose budget the default arithmetic knows nothing about.
    request(cmd, data, extra = {}) {
        // After a {fatal}: the configure goes first and every request waits on it, since the host
        // runs each message on its own thread and an analyse sent beside it could build its board
        // before UCI_Variant is set (ENGINES-3). A configure that fails leaves the flag for the next.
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
            this.pending.set(id, {resolve, reject, onInfo: extra.onInfo});
            // The host has no cancel: if it never answers, this promise would hold the whole run.
            setTimeout(() => {
                if (!this.pending.has(id)) return;
                this.pending.delete(id);
                reject(new Error('the native host did not answer this position'));
            }, extra.timeoutMs || (this.opts.limitKind === 'depth' ? NATIVE_DEPTH_CAP_MS + 30000
                : Math.max(30000, (this.opts.limitValue || 300) * 20)));
            try { this.port.postMessage({id, cmd, ...data}); } catch (e) { this.pending.delete(id); reject(e); }
        });
    }

    // The host's line shape (its format_line) -> the page's. The host already reports
    // white-relative scores (python-chess `.white()`), so unlike the WASM path there is no turn to
    // fold into cp -- but its wdl is white-relative too, and the pages read wdl as side-to-move
    // permille (the WASM convention), so THAT one is folded. One mapper because the streamed info
    // frames and the terminal `lines` array carry the same fields.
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
        // BOTH budgets go over the wire. A host that understands `depth` uses it; one that predates
        // the field ignores it and uses `time` exactly as before, so an old install keeps working
        // rather than silently doing something else. In depth mode `time` is the safety cap.
        const depthMode = this.opts.limitKind === 'depth';
        this.lastFen = fen;   // stopSearch's kill switch: a position the variant's board accepts (ENGINES-1)
        const ask = () => this.request('analyse', {
            fen,
            time: depthMode ? NATIVE_DEPTH_CAP_MS : this.opts.limitValue,
            depth: depthMode ? this.opts.limitValue : undefined,
        });
        // A SUPERSEDED FRAME IS SHORT. Every options-page port has its own host process now, so
        // what supersedes a search here is this engine's own stopSearch() (Stop) or a configure cut.
        // A Stop is answered with the lines the search had: re-asking the position the user stopped
        // searched it again at the full budget, up to five minutes a worker, before the run ended
        // (audit 3.1.330 REVIEWA-3, REGRESS-3). Anything else is asked again, as before.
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

    // INFINITE ANALYSIS over the one-shot wire, same contract as the WASM version above. The host
    // cannot run `go infinite` -- an `analyse` always carries a budget -- but it STREAMS an info
    // frame per depth, so one very long request behaves exactly like it: the lines deepen on screen
    // until stop(). `opts.depth` becomes the host's own depth budget (the host stops itself and the
    // result carries `done: true`); otherwise the budget is NATIVE_INFINITE_MS, a ceiling.
    startInfinite(fen, turn, onUpdate, opts = {}) {
        const slots = new Map();
        let depth = 0, nodes = 0, stopped = false, timer = null, settled = false;
        const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
        const emit = (done) => {
            if (stopped) return;
            const lines = [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([, l]) => l);
            onUpdate({lines, depth, nodes, done});
        };
        const capDepth = Math.max(0, Math.floor(+opts.depth || 0));
        const req = this.request('analyse', {
            fen,
            time: NATIVE_INFINITE_MS,
            depth: capDepth || undefined,
        }, {
            timeoutMs: NATIVE_INFINITE_MS + 30000,
            onInfo: (info) => {
                if (stopped || !info.pv || !info.pv.length || info.bound) return;
                depth = Math.max(depth, info.depth || 0);
                nodes = Math.max(nodes, info.nodes || 0);
                const slot = info.multipv || 1, prev = slots.get(slot);
                if (!prev || (info.depth || 0) >= prev.depth) slots.set(slot, this.toLine(info, turn));
                // coalesced for the same reason as the WASM path -- a native engine emits faster still
                if (!timer) timer = setTimeout(() => { timer = null; emit(false); }, 180);
            },
        });
        req.then((frame) => {
            settled = true;
            clearTimer();
            // the terminal frame is the complete answer; it replaces whatever the stream built up
            slots.clear();
            const finals = (frame.lines || []).filter(l => l.pv && l.pv.length);
            finals.forEach((l, i) => slots.set(l.multipv || i + 1, this.toLine(l, turn)));
            depth = Math.max(depth, finals[0]?.depth || 0);
            nodes = Math.max(nodes, finals[0]?.nodes || 0);
            emit(true);
        }).catch((err) => {
            settled = true;
            clearTimer();
            // A REAL FAILURE IS SAID. A host error frame, a {fatal} and a disconnect all land here
            // beside our own Stop, and all were dropped: the Analysis column sat on "thinking..." with
            // no reason anywhere (audit 3.1.331 ENGINES-2). After stop() there is nothing to report.
            if (!stopped) opts.onError?.(err);
        });
        return {
            // STOPPING A HOST: `{cmd:'stop'}` is not understood by any installed host (it answers an
            // id-less error frame every listener drops). What DOES interrupt one is a NEWER analyse:
            // the host's request counter bumps and the running search is abandoned (python-chess
            // sends the UCI stop on its way out of the analysis context). So the kill switch is a
            // 1ms analyse of the same position -- which also works on every host already installed.
            // The wait afterwards is ORDERING, not politeness: the abandoned request's terminal
            // frame proves the kill's counter bump happened, so a search the caller starts next
            // cannot be the one the kill supersedes. Bounded like the WASM stop, and skipped
            // entirely when the host already finished on its own (a depth-capped search).
            stop: () => {
                if (stopped) return Promise.resolve();
                stopped = true;
                clearTimer();
                if (settled) return Promise.resolve();
                this.request('analyse', {fen, time: 1}, {timeoutMs: 30000}).catch(() => {});
                return Promise.race([
                    req.then(() => {}, () => {}),
                    new Promise(r => setTimeout(r, 8000)),
                ]);
            },
        };
    }

    // Interrupt a running one-shot analyse (Game Review's Stop): same kill switch as
    // startInfinite's stop() and for the same reason -- `{cmd:'stop'}` was always a silent no-op,
    // so Stop used to leave the host searching out its whole budget. The superseded request still
    // resolves, with whatever lines it had, and `stops` tells analyse() not to re-ask it.
    stopSearch() {
        this.stops++;
        this.request('analyse', {
            fen: this.lastFen || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', time: 1,
        }, {timeoutMs: 30000}).catch(() => { /* port already gone -- nothing left to stop */ });
    }

    dispose() {
        try { this.port?.disconnect(); } catch (e) { /* already gone */ }
        this.port = null;
        // Reject, as WasmEngine.dispose does: a port closed from THIS end never fires our own
        // onDisconnect, and the backstop timer returns early once the id has left `pending`, so a
        // cleared map left every analyse in flight pending forever (X1-3).
        for (const {reject} of this.pending.values()) { try { reject(new Error('engine disposed')); } catch (e) { /* */ } }
        this.pending.clear();
    }
}

// The human-trained nets are engines here too (the pages ask for them by name for the human pass),
// which makeEngine must not mistake for an unknown id and replace with Stockfish. Keep in step with
// ONE_PASS_ENGINES in popup.js.
const KNOWN_HUMAN = ['maia', 'maia2', 'maia3', 'elite-leela'];
const ONE_PASS_NETS = KNOWN_HUMAN;

function makeEngine(id, opts, clientId) {
    const spec = ENGINES.find(e => e.id === id);
    // AN UNKNOWN ID USED TO BECOME A WASM ENGINE and the offscreen loader then fetched
    // `/lib/engine/undefined` -- which is what a stale stored selection (an engine dropped in a
    // later version, or a panel-only engine like a cloud/remote entry) looked like on screen:
    // "Failed to fetch dynamically imported module ... /lib/engine/undefined". Fall back to a
    // shipped engine and SAY so, rather than failing on a path built from a typo.
    if (!spec && !KNOWN_HUMAN.includes(id)) {
        console.warn(`Mephisto: unknown engine "${id}" - falling back to ${ENGINE_FALLBACK}`);
        id = ENGINE_FALLBACK;
    }
    const kind = ENGINES.find(e => e.id === id)?.kind;
    return (kind === 'native')
        ? new NativeEngine(id, opts, clientId) : new WasmEngine(id, opts, clientId);
}

// Is a native host installed? Same probe the panel uses: `ping` is answered without launching the
// engine, so this costs nothing even when all three are present.
function nativeHostAvailable(portName) {
    return new Promise(resolve => {
        let done = false, port;
        const finish = (ok) => { if (done) return; done = true; try { port.disconnect(); } catch (e) { /* */ } resolve(ok); };
        try { port = chrome.runtime.connect({name: portName}); } catch (e) { return resolve(false); }
        port.onMessage.addListener(frame => finish(!frame.fatal));
        port.onDisconnect.addListener(() => finish(false));
        try { port.postMessage({id: -1, cmd: 'ping'}); } catch (e) { return finish(false); }
        setTimeout(() => finish(false), 1200);
    });
}

self.MephistoEngines = {
    ENGINES, MAIA_BANDS, WasmEngine, NativeEngine, makeEngine, nativeHostAvailable,
    MAIA_RATING_KINDS, takesRating, ratingSteps, ratingFor, humanLabel, reviewEngines,
    NATIVE_DEPTH_CAP_MS, LIMIT_INFINITE,
};
