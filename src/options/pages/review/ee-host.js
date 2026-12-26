// Chess.com's OWN post-game classifier, run locally. On chess.com the post-game card is computed in the
// browser (measured: 0 worker messages before the game ends, 1,275 after, no server request carries
// analysis): four `stockfish-18-lite-single` at `go depth 10` MultiPV 2 and one `explanation-engine`
// WASM that turns those evals into the verdict. The 28.7 MB engine is chess.com's licensed Torch build
// (TORCH_LICENSE_OWNER / KOMODO_TEP), so it is fetched from their CDN on request, never shipped. It runs
// in a sandboxed page: its glue calls eval(), and the sandbox CSP is widened for its blob worker.

// The FLOOR: a newer build found by eeCheckUpdate() overrides it and is remembered (eeVersion()).
const EE_VERSION = '1.130.70';
let eeVer = EE_VERSION;
const eeBase = (v = eeVer) => `https://www.chess.com/r2/assets-chess-engine/explanation-engine/${v}/default/`;
const EE_DB = 'mephisto-ee';
const EE_STORE = 'assets';

// CHESS.COM'S OWN STOCKFISH, optional, downloaded the same way: their classifier is only as faithful as
// its evals, and our closest build differs by 30-60cp here and there at depth 10. GPLv3, fetched anyway
// to keep the feature on one opt-in rule.
const SF_BUILD = 'stockfish-18-lite-single-a7c6773';
// Their GAME REVIEW engine ("Stockfish 16" in their settings, 16.1 on the CDN, found by probing it).
// The FULL net is the biggest accuracy lever, ten games x 16 moves a side vs their Game Review
// (earlier, book-heavy campaign; do not quote FULL 22, it fits no k/320 count):
//     lite  depth 18  92.19%      lite  depth 24  93.44%
//     lite  depth 22  93.44%      lite  depth 26  94.06%
//     FULL  depth 18  95.31%      FULL  depth 22  97.40%
// Full at 18 beats lite at 26 and runs six times faster; it costs 69 MB instead of 7 MB.
const SF16_BUILD = 'stockfish-16.1-single';
const SF_BASE = 'https://www.chess.com/r2/assets-chess-engine/Stockfish/';
// a build id with a slash is a path from the assets root (Torch lives under /Torch/)
const sfUrl = (build) => build.includes('/')
    ? SF_BASE.replace(/Stockfish\/$/, '') + build
    : SF_BASE + build;

// The card reproduces chess.com's post-game card; the other four are their Game Review tiers, which
// are DEPTHS by their own bundle (t9e maps 18/22/24/26 to Fast/Standard/Deep/Maximum and posts
// `analysisDepth`). `match` is agreement over nine diverse games (337 plies, ratings 1080-2812)
// against `matchOf`, measured on build 1.124.57 (1.130.70 changed 4 of 9,819 grades on 150 other games,
// not re-measured here); an earlier 95-96% was 83% book plies and measured nothing.
const EE_TIERS = {
    card:     {label: 'Post-game review', build: SF_BUILD,   depth: 10, movetime: 0, rating: null,
               match: 96.2, matchOf: 'their post-game card'},
    fast:     {label: 'Fast',             build: SF16_BUILD, depth: 18, movetime: 0, rating: 3270,
               match: 83.1, matchOf: 'their Game Review'},
    standard: {label: 'Standard',         build: SF16_BUILD, depth: 22, movetime: 0, rating: 3430,
               match: 83.7, matchOf: 'their Game Review'},
    deep:     {label: 'Deep',             build: SF16_BUILD, depth: 24, movetime: 0, rating: 3500,
               match: 86.7, matchOf: 'their Game Review'},
    max:      {label: 'Maximum',          build: SF16_BUILD, depth: 26, movetime: 0, rating: 3560,
               match: 84.9, matchOf: 'their Game Review'},
};
const eeTier = (k) => EE_TIERS[k] || EE_TIERS.card;
// their WASM reads `#<wasm>,<mode>`: `#wasm,` works, `#wasm,worker` never answers `uci` (measured)
const SF_HASH_SUFFIX = ',';

function eeOpenDb() {
    return new Promise((resolve, reject) => {
        const rq = indexedDB.open(EE_DB, 1);
        rq.onupgradeneeded = () => rq.result.createObjectStore(EE_STORE);
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => reject(rq.error);
    });
}

function eeIdb(mode, fn) {
    return eeOpenDb().then(db => new Promise((resolve, reject) => {
        const tx = db.transaction(EE_STORE, mode);
        const rq = fn(tx.objectStore(EE_STORE));
        // settled by the TRANSACTION: the commit of a 7-69 MB value can still abort on a full disk,
        // and resolving on the request let eeUpdate drop the old engine for one that never landed
        const fail = () => { reject(tx.error || rq.error || new Error('transaction aborted')); db.close(); };
        tx.oncomplete = () => { resolve(rq.result); db.close(); };
        tx.onerror = fail;
        tx.onabort = fail;
    }));
}

// keyed by version: a newer engine is a different classifier
const kJs = (v = eeVer) => `js:${v}`;
const kWasm = (v = eeVer) => `wasm:${v}`;
const K_VER = 'installed-version';

const kSfJs = (b = SF_BUILD) => `sfjs:${b}`;
const kSfWasm = (b = SF_BUILD) => `sfwasm:${b}`;

// Stored and handed on as Blobs: a Blob is a handle, so asking whether a 69 MB engine is there, and giving
// it to four sandboxes, copies nothing.
const pack = (js, wasm) => ({js, wasm, bytes: js.length + wasm.size});

async function readBlob(key) {
    const was = await eeIdb('readonly', s => s.get(key));
    if (!was || was instanceof Blob) return was;
    const blob = new Blob([was]);   // stored as bytes up to 3.1.353
    await eeIdb('readwrite', s => s.put(blob, key)).catch(() => {});   // a full disk: it stays as it was
    return blob;
}

async function cachedPair(kj, kw) {
    try {
        const js = await eeIdb('readonly', s => s.get(kj()));
        const wasm = await readBlob(kw());
        return (js && wasm) ? pack(js, wasm) : null;
    } catch (e) { return null; }
}

async function forgetPair(kj, kw) {
    try {
        await eeIdb('readwrite', s => s.delete(kj()));
        await eeIdb('readwrite', s => s.delete(kw()));
    } catch (e) { /* nothing cached */ }
}

// A file, its bytes reported as they arrive: 28.7 MB with no progress looks like a hang. A connection that
// goes silent never ends by itself, and the button would stay off until the page is loaded again.
const EE_STALL_MS = 30000;
async function fetchBlob(url, name, onProgress) {
    const ctl = new AbortController();
    let timer = null;
    const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => ctl.abort(new Error(`${name}: the server stopped answering`)), EE_STALL_MS);
    };
    alive();
    try {
        const res = await fetch(url, {signal: ctl.signal});
        if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
        // a compressed body's length is not the file's
        const total = res.headers.get('content-encoding') ? 0 : Number(res.headers.get('content-length')) || 0;
        const chunks = [];
        let got = 0;
        const reader = res.body.getReader();
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            alive();
            chunks.push(value);
            got += value.length;
            try { onProgress(got, total); } catch (e) { /* caller's problem */ }
        }
        if (total && got !== total) throw new Error(`${name}: only ${got} of ${total} bytes came`);
        return new Blob(chunks);
    } finally { clearTimeout(timer); }
}

async function downloadPair(base, name, jsKey, wasmKey, onProgress) {
    const jsRes = await fetch(base + '.js', {signal: AbortSignal.timeout(2 * EE_STALL_MS)});
    if (!jsRes.ok) throw new Error(`${name}.js: HTTP ${jsRes.status}`);
    const js = await jsRes.text();
    // A login, proxy or bot-check page answers 200 too: stored as the engine, it replaced a working one.
    if (!js.trim() || /^\s*</.test(js)) throw new Error(`${name}.js: not the engine file (a login or proxy page?)`);
    const wasm = await fetchBlob(base + '.wasm', `${name}.wasm`, onProgress);
    if (await wasm.slice(0, 4).text() !== '\0asm')
        throw new Error(`${name}.wasm: not the engine file (a login or proxy page?)`);
    await eeIdb('readwrite', s => s.put(js, jsKey));
    await eeIdb('readwrite', s => s.put(wasm, wasmKey));
    return pack(js, wasm);
}

const sfCached = (build = SF_BUILD) => cachedPair(() => kSfJs(build), () => kSfWasm(build));
const sfDownload = (onProgress, build = SF_BUILD) =>
    downloadPair(sfUrl(build), build, kSfJs(build), kSfWasm(build), onProgress);
const sfForget = (build = SF_BUILD) => forgetPair(() => kSfJs(build), () => kSfWasm(build));

// The installed build, stored beside the blobs. A remembered version below the floor loses to it (a
// floor is raised because calibration was measured on that build), and blobs below it are swept,
// or 28.7 MB per old version stays in IndexedDB forever.
async function eeVersion() {
    let stamped = false;
    try {
        const v = await eeIdb('readonly', s => s.get(K_VER));
        if (typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v)) {
            if (!eeNewer(v, EE_VERSION)) eeVer = v;
            // a stale stamp is dropped with its blobs, so the sweep is said once, not on every visit
            else { eeSweptFrom = v; stamped = true; await eeIdb('readwrite', s => s.delete(K_VER)); }
        }
    } catch (e) { /* first run */ }
    try {
        const keys = await eeIdb('readonly', s => s.getAllKeys());
        for (const k of keys || []) {
            const m = /^(?:js|wasm):(\d+\.\d+\.\d+)$/.exec(k);
            if (m && eeNewer(m[1], EE_VERSION)) {
                await eeIdb('readwrite', s => s.delete(k));
                // the stamp names the build the user had; without one, the newest swept blob does
                if (!stamped && (!eeSweptFrom || eeNewer(eeSweptFrom, m[1]))) eeSweptFrom = m[1];
            }
        }
    } catch (e) { /* nothing to sweep */ }
    return eeVer;
}
// The build this visit's sweep removed ('' if none): the page says why the engine has to be downloaded
// again, or a raised floor (1.124.57 -> 1.130.70 for Tricky) leaves only a bare Download button.
let eeSweptFrom = '';
const eeSwept = () => eeSweptFrom;

// is `b` newer than `a`, field by field ('1.124.100' string-compares below '1.124.57')
function eeNewer(a, b) {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) { if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) > (pa[i] || 0); }
    return false;
}

// true = served, false = 404. Anything else throws: read as "absent", failed probes would claim the
// installed build is the newest.
async function eeExists(v) {
    let res;
    try { res = await fetch(eeBase(v) + 'explanation-engine.js', {method: 'HEAD'}); }
    catch (e) { throw self.MephistoI18n.fail('MPH-R13', {detail: `HEAD ${v}: ${e.message || e}`}); }
    if (res.ok) return true;
    if (res.status === 404) return false;
    throw self.MephistoI18n.fail('MPH-R13', {detail: `HTTP ${res.status}`});
}

// No directory listing and no `latest` alias exist, so builds are asked for by name. Measured
// 24.08.2026: 1.124.57 up, .58 and .60 404, 1.125.0 up: they roll the MINOR and walk the patch.
const EE_PROBE_MISSES = 3;
// a proxy answering 200 to every HEAD would probe forever; past this the answers mean nothing
const EE_PROBE_MAX = 200;

async function eeCheckUpdate(from) {
    const cur = from || eeVer;
    const [maj, min, pat] = cur.split('.').map(Number);
    if (![maj, min, pat].every(Number.isFinite)) return cur;
    let best = cur, probes = 0;
    const exists = (v) => {
        if (++probes > EE_PROBE_MAX) throw self.MephistoI18n.fail('MPH-R13', {detail: `all ${EE_PROBE_MAX} probes answered; a proxy may be in the way`});
        return eeExists(v);
    };
    const walkPatches = async (m, p) => {
        for (let miss = 0; miss < EE_PROBE_MISSES; p++) {
            if (await exists(`${maj}.${m}.${p}`)) { best = `${maj}.${m}.${p}`; miss = 0; } else miss++;
        }
    };
    await walkPatches(min, pat + 1);
    for (let m = min + 1, miss = 0; miss < EE_PROBE_MISSES; m++) {
        if (!await exists(`${maj}.${m}.0`)) { miss++; continue; }
        miss = 0;
        best = `${maj}.${m}.0`;
        await walkPatches(m, 1);
    }
    return eeNewer(cur, best) ? best : cur;
}

// The old blobs go only after the new ones are stored, and eeVer moves only then: during the
// download eeCached() must keep reading the installed build.
async function eeUpdate(v, onProgress) {
    const old = eeVer;
    await eeDownload(onProgress, v);
    await eeIdb('readwrite', s => s.put(v, K_VER));
    eeVer = v;
    if (old !== v) {
        for (const key of [kJs(old), kWasm(old)]) {
            try { await eeIdb('readwrite', s => s.delete(key)); } catch (e) { /* nothing to drop */ }
        }
    }
    return v;
}

const eeCached = () => cachedPair(kJs, kWasm);

const eeDownload = (onProgress, v = eeVer) =>
    downloadPair(eeBase(v) + 'explanation-engine', 'explanation-engine', kJs(v), kWasm(v),
        (n, total) => onProgress(n, total, 'engine'));

const eeForget = () => forgetPair(kJs, kWasm);

// chess.com's Charm human-move model, the file their own page loads (shared.eager.js builds
// r2/assets-chess-engine/models/topaz_jackdaw.bin.q8mix, no version segment or query; 11,946,339
// bytes, 17.12.2026). Their engine grades a move Tricky only with it loaded under the key its build
// asks for: 1.130.70 asks for m-topaz-jackdaw. The old floor build 1.124.57 asks for m-spiffy-emu, a
// model their page no longer names, and grades no Tricky with this one (it says "not loaded").
const CHARM_URL = 'https://www.chess.com/r2/assets-chess-engine/models/topaz_jackdaw.bin.q8mix';
const CHARM_KEY = 'm-topaz-jackdaw';
const kCharm = () => `charm:${CHARM_KEY}`;

async function charmCached() {
    try {
        const model = await readBlob(kCharm());
        return model ? {model, bytes: model.size} : null;
    } catch (e) { return null; }
}

async function charmDownload(onProgress) {
    const model = await fetchBlob(CHARM_URL, 'topaz_jackdaw.bin.q8mix', onProgress);
    // the file opens with a "json" header (its layout); a challenge page is not stored as the model
    if (await model.slice(0, 4).text() !== 'json') throw new Error('topaz_jackdaw.bin.q8mix: not a Charm model');
    await eeIdb('readwrite', s => s.put(model, kCharm()));
    return {model, bytes: model.size};
}

async function charmForget() {
    try { await eeIdb('readwrite', s => s.delete(kCharm())); } catch (e) { /* nothing cached */ }
}

function sandboxFrame(assets, extra) {
    const frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('src/options/ee-sandbox.html');
    frame.style.display = 'none';
    frame.onload = () => frame.contentWindow.postMessage({cmd: 'boot', js: assets.js, wasm: assets.wasm, ...extra}, '*');
    return frame;
}

// One batch of commands -> the verdict. A sandbox per run: the engine accumulates the game and has
// no reset. `isCancelled`: Stop. The sandbox has no stop command, so a cancelled run is ended from
// here (frame removed); without it Stop waited out the whole verdict, or the 180 s timeout on a hang.
function eeRun(assets, commands, {timeoutMs = 180000, isCancelled = null} = {}) {
    return new Promise((resolve, reject) => {
        const frame = sandboxFrame(assets);
        let settled = false;
        // a Charm model sent but not used (refused, or this build asks for another key): `charmUnused` on the verdict
        let charmUnused = false;
        const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearInterval(poll);
            window.removeEventListener('message', onMsg);
            try { frame.remove(); } catch (e) { /* already gone */ }
            err ? reject(err) : resolve(val);
        };
        const timer = setTimeout(() => finish(new Error('the explanation engine did not answer')), timeoutMs);
        const poll = isCancelled ? setInterval(() => { if (isCancelled()) finish(new Error('stopped')); }, 200) : null;
        const onMsg = (ev) => {
            if (ev.source !== frame.contentWindow) return;
            const m = ev.data || {};
            if (m.type === 'error') return finish(new Error(m.error || 'engine error'));
            if (m.type === 'booted') {
                for (const line of commands) frame.contentWindow.postMessage({cmd: 'send', line}, '*');
                return;
            }
            if (m.type === 'line' && (/"call":"CEE_LoadCharmModel_done".*"success":false/.test(m.line)
                                      || /^\{"error":"Unknown API call/.test(m.line)
                                      || /^info string CEEWarning HandleCharmInferences is on but Charm model \S+ is not loaded/.test(m.line))) {
                charmUnused = true;
                return;
            }
            if (m.type === 'line' && /^json \{"whiteElo"/.test(m.line)) {
                let out = null;
                try { out = JSON.parse(m.line.slice(5)); } catch (e) { return finish(new Error('unreadable verdict')); }
                if (charmUnused) out.charmUnused = true;
                finish(null, out);
            }
        };
        window.addEventListener('message', onMsg);
        document.body.appendChild(frame);
    });
}

// ONE sandboxed Stockfish working through the shared queue: `take()` yields the next index or -1
// (Stop and a failed sibling ride on it). `positions` is filled IN PLACE with {lines, depth} in our
// own transport's shape. With `movetime` the deepest line per slot is kept; with `depth`, that depth.
function sfSearchOne(assets, positions, take, done, {depth = 10, movetime = 0, multipv = 2, hash = 0, uciMoves = null, timeoutMs = 60000, isCancelled = null} = {}) {
    return new Promise((resolve, reject) => {
        const frame = sandboxFrame(assets, {hashSuffix: SF_HASH_SUFFIX});
        let settled = false;
        let onLine = null, collect = null;
        const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearInterval(poll);
            window.removeEventListener('message', onMsg);
            try { frame.contentWindow.postMessage({cmd: 'quit'}, '*'); } catch (e) { /* already gone */ }
            try { frame.remove(); } catch (e) { /* already gone */ }
            err ? reject(err) : resolve(val);
        };
        let timer = setTimeout(() => finish(new Error('Stockfish did not answer')), timeoutMs);
        // Stop ends the search under way too, as in eeRun: at depth 26 a position takes tens of seconds
        const poll = isCancelled ? setInterval(() => { if (isCancelled()) finish(new Error('stopped')); }, 200) : null;
        const bump = () => { clearTimeout(timer); timer = setTimeout(() => finish(new Error('Stockfish stopped answering')), timeoutMs); };
        const send = (line) => frame.contentWindow.postMessage({cmd: 'send', line}, '*');
        const onMsg = (ev) => {
            if (ev.source !== frame.contentWindow) return;
            const m = ev.data || {};
            if (m.type === 'error') return finish(new Error(m.error || 'Stockfish error'));
            if (m.type === 'booted') return run();
            if (m.type === 'line') {
                // ANY line re-arms the silence timer: on bestmove alone it capped depth 26 at 60 s
                bump();
                if (onLine) onLine(String(m.line));
            }
        };
        const until = (re) => new Promise((res) => {
            const prev = onLine;
            onLine = (l) => { if (collect) collect(l); if (re.test(l)) { onLine = prev; res(l); } };
        });
        async function run() {
            try {
                send('uci'); await until(/^uciok/);
                // their options in their order; Contempt is rejected by this build but sent anyway,
                // since matching their stream costs nothing
                send('setoption name Skill Level value 20');
                send('setoption name Contempt value 0');
                send(`setoption name MultiPV value ${multipv}`);
                send('setoption name Threads value 1');
                // the card never sets Hash, so it must not either
                if (hash) send(`setoption name Hash value ${hash}`);
                send('isready'); await until(/^readyok/);
                for (;;) {
                    const i = take();
                    if (i < 0) break;
                    const p = positions[i];
                    const best = {};
                    collect = (l) => {
                        const mp = l.match(/multipv (\d+)/), dp = l.match(/depth (\d+)/);
                        const sc = l.match(/score (cp|mate) (-?\d+)/), pv = l.match(/ pv (.*)$/);
                        if (!mp || !dp || !sc || !pv) return;
                        const d = Number(dp[1]), k = Number(mp[1]);
                        if (movetime ? (best[k] && best[k].depth > d) : d !== depth) return;
                        best[k] = {
                            depth: d,
                            cp: sc[1] === 'cp' ? Number(sc[2]) : null,
                            mate: sc[1] === 'mate' ? Number(sc[2]) : null,
                            pv: pv[1].split(' '),
                        };
                    };
                    // the full history, as chess.com sends it: a bare FEN hides repetitions
                    if (uciMoves) send(`position fen ${positions[0].fen} moves ${uciMoves.slice(0, i).join(' ')}`.trimEnd());
                    else send(`position fen ${p.fen}`);
                    send(movetime ? `go movetime ${movetime}` : `go depth ${depth}`);
                    await until(/^bestmove/);
                    collect = null;
                    bump();
                    // side-to-move scores -> white-relative, keeping a mate's distance (toWhiteCp)
                    const Core = self.MephistoReviewCore;
                    p.lines = [1, 2].filter(k => best[k]).slice(0, multipv)
                        .map(k => ({cp: Core.toWhiteCp(best[k].cp, best[k].mate, p.turn),
                                    mate: best[k].mate, pv: best[k].pv}));
                    p.depth = best[1]?.depth ?? depth;
                    done();
                }
                finish(null, positions);
            } catch (e) { finish(e instanceof Error ? e : new Error(String(e))); }
        }
        window.addEventListener('message', onMsg);
        document.body.appendChild(frame);
    });
}

// N sandboxed engines over ONE queue, each handed the whole move list.
function sfSearch(assets, positions, opts = {}) {
    const workers = Math.max(1, Math.min(4, opts.workers || 1));
    const {onProgress} = opts;
    let next = 0, finished = 0;
    let aborted = false;
    // Stop and a failed sibling both end the queue here, and each engine leaves through its own finish()
    // (iframe removed, `quit` posted).
    const take = () => ((aborted || opts.isCancelled?.() || next >= positions.length) ? -1 : next++);
    const done = () => {
        finished++;
        if (onProgress) { try { onProgress(finished / positions.length, finished, positions.length); } catch (e) { /* */ } }
    };
    if (workers === 1) return sfSearchOne(assets, positions, take, done, opts);
    // allSettled: the rest are live WASM engines, aborted through the flag and waited for
    const started = Array.from({length: workers},
        () => sfSearchOne(assets, positions, take, done, opts).catch((e) => { aborted = true; throw e; }));
    return Promise.allSettled(started).then((rs) => {
        const bad = rs.find((r) => r.status === 'rejected');
        if (bad) throw bad.reason;
        return positions;
    });
}

// THE PROTOCOL, as chess.com drives it (replayed from a capture, verdict reproduced field for field).
// Scores go in WHITE-POSITIVE and are not converted here: ours already are. A double flip read 73%
// against chess.com's 97%; 33 of 33 captured positions matched white-POV, 17 side-to-move.
// The engine takes cp 30000 and ABORTS at 31000 (good_score_or_none, binary-searched), so the wire
// is clamped here; the stored line keeps the mate distance for the bar. The classifier cannot tell
// mate-in-1 from mate-in-9.
const EE_SCORE_CAP = 30000;

function eeScore(cp) {
    if (!Number.isFinite(cp)) return null;
    return Math.max(-EE_SCORE_CAP, Math.min(EE_SCORE_CAP, Math.round(cp)));
}

function eeCommands({positions, moves, whiteElo, blackElo, result, userColor, charm = null}) {
    const cmd = [
        'uci', 'isready',
        `setoption name UserColor value ${userColor || 'white'}`,
        `setoption name Result value ${result || '*'}`,
        `setoption name WhiteElo value ${Math.round(whiteElo || 1500)}`,
        `setoption name BlackElo value ${Math.round(blackElo || 1500)}`,
        'setoption name ClassificationV3 value true',
        // chess.com's newest class, off in the engine by default. It also needs their Charm model
        // (`charm`, loaded below) AND HandleCharmInferences: with the option alone 0 of 9,819 plies
        // over 150 lichess games were Tricky; with the model but without HandleCharmInferences, still 0.
        // With both, 1.130.70 graded 2 Tricky (a Good and an Inaccuracy) and 2 Best became Great;
        // the other 9,815 grades did not move (17.12.2026).
        'setoption name AllowTrickyClassification value true',
        'setoption name ScoreWhiteToMove value true',
        'setoption name SerializeLikeCEAC value true',
        'setoption name UCI_Variant value chess',
        'setoption name UCI_Chess960 value false',
        `position fen ${positions[0].fen}`,
    ];
    const describe = (p) => {
        for (const line of (p.lines || []).slice(0, 2)) {
            if (!line?.pv?.length) continue;
            const cp = eeScore(line.cp);
            if (cp === null) continue;
            cmd.push(`variation ${line.pv.join(' ')} cp ${cp} depth ${p.depth || 10}`);
        }
    };
    for (let i = 0; i < moves.length; i++) {
        describe(positions[i]);
        cmd.push(`push ${moves[i].uci}`);
    }
    if (positions[moves.length]) describe(positions[moves.length]);
    cmd.push('fetch analysis', 'quit');
    if (charm) {
        // the worker glue's API call, ahead of the game as their page does (it is applied in order)
        cmd.unshift({call: 'CEE_LoadCharmModel', args: [new Uint8Array(charm), CHARM_KEY]});
        cmd.splice(cmd.indexOf('setoption name AllowTrickyClassification value true') + 1, 0,
            'setoption name HandleCharmInferences value true');
    }
    return cmd;
}

// theirs -> ours; an unknown name becomes `good` rather than losing the review
const EE_CLASS = {
    brilliant: 'brilliant', greatFind: 'great', great: 'great', best: 'best',
    excellent: 'excellent', good: 'good', book: 'book', forced: 'forced',
    inaccuracy: 'inaccuracy', mistake: 'mistake', miss: 'miss', blunder: 'blunder', tricky: 'tricky',
};

export {EE_VERSION, eeVersion, eeSwept, eeNewer, eeCheckUpdate, eeUpdate, EE_CLASS, SF16_BUILD, EE_TIERS, eeTier, sfCached, sfDownload, sfForget, sfSearch, eeCached, eeDownload, eeForget, eeRun, eeCommands,
        CHARM_URL, CHARM_KEY, charmCached, charmDownload, charmForget};
