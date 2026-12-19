// Speed advice from measured nps: Machine Calibration (a Compute Time that buys the reference
// machine's nodes here) and Engine Advice (a lighter engine when a short bench measures it faster).
// Split out of popup.js, which calls this with its `popup` object (the panel state it reads, live)
// and takes what it returns.
self.MephistoParts.speedAdvice = function (popup) {

const {i18n, fmt_num, push_config, NATIVE_ENGINES} = popup;

// MACHINE CALIBRATION: equal nodes travel between machines, equal milliseconds do not. The NPS seen in
// normal play gives the search time for a reference node count, OFFERED once per install, applied only on
// a click (never silently rewriting a setting).
const CALIBRATION_TARGET_NODES = 1_500_000; // ~ what 300ms buys on the reference machine
const CALIBRATION_SAMPLES = 8;              // searches to median before saying anything (one sample each)
const CALIBRATION_MIN_MS = 200, CALIBRATION_MAX_MS = 2000;
let nps_samples = [];
let nps_sample_search = null;               // the search (its last_eval) the newest sample came from

// `search`: the reading's last_eval. One search reports depth 12, 13, 14...: each frame replaces that
// search's sample, so the median is over 8 searches, not the first 8 frames of one or two.
function record_nps_sample(nps, search) {
    if (nps_samples === null) return;                 // already suggested (or dismissed) this install
    if (!Number.isFinite(nps) || nps <= 0) return;
    if (search && search === nps_sample_search && nps_samples.length) nps_samples[nps_samples.length - 1] = nps;
    else nps_samples.push(nps);
    nps_sample_search = search;
    if (nps_samples.length >= CALIBRATION_SAMPLES) maybe_suggest_calibration();
}

function suggested_compute_time(npsMedian) {
    const ms = Math.round((CALIBRATION_TARGET_NODES / npsMedian) * 1000);
    return Math.max(CALIBRATION_MIN_MS, Math.min(CALIBRATION_MAX_MS, Math.round(ms / 50) * 50));
}

function maybe_suggest_calibration() {
    const samples = nps_samples;
    nps_samples = null;                               // one offer per install, whatever happens next
    try {
        // only on a fresh install (onInstalled 'install'), or it turned up mid-game months later
        if (MephistoConfig.get('calibrate_pending') !== 'true') return;
        if (MephistoConfig.get('calibrated') === 'true') return; // already answered
        const sorted = [...samples].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        const want = suggested_compute_time(median);
        // RAW strings, as the service worker writes them (every other key is JSON), so not save_setting:
        // it is popup.js's own too, and calling a helper out of scope threw into the catch and hid this notice
        MephistoConfig.set('calibrate_pending', 'false'); // spent: offered once, taken or not
        // a depth needs no calibrating; inlined, not searching_by_depth(): a helper out of scope would throw
        // into the catch and silently disable the notice
        if (popup.config.search_mode === 'depth') return;
        if (Math.abs(want - popup.config.compute_time) < Math.max(100, popup.config.compute_time * 0.25)) return;
        const el = popup.PANEL_ROOT.getElementById('calibrate-notice');
        if (!el) return;
        el.textContent = i18n('panel.calibrated', 'This machine measures {nps}M nps - ', {nps: fmt_num(median / 1e6, 1)}) +
            i18n('panel.calibrated_apply', 'Search Time {want} ms matches the reference strength (now {now} ms). Click to apply.',
                {want, now: popup.config.compute_time});
        popup.show_notice(el);
        el.onclick = (e) => {
            e.preventDefault();
            popup.config.compute_time = want;
            MephistoConfig.set('compute_time', JSON.stringify(want)); // ordinary config key -> JSON
            MephistoConfig.set('calibrated', 'true');                 // raw flag, read as === 'true'
            const box = popup.PANEL_ROOT.getElementById('qs_search');
            if (box) box.value = want;
            popup.hide_notice(el);
            push_config();
            console.log(`Mephisto: search time calibrated to ${want}ms from ${(median / 1e6).toFixed(2)}M nps`);
        };
        el.onkeydown = popup.notice_key;
    } catch (e) { /* a suggestion is a nicety -- never let it break the panel */ }
}

// ENGINE ADVICE: a two-core laptop on the 112MB net crawls. The speed is MEASURED (live nps against a
// fixed-depth bench on its own client); offered once per install, applied on a click. Two candidates
// only (a native Stockfish, else the small net): benching every net would load half a gigabyte.
const ENGINE_ADVICE_CORES = 4;        // above this the heavy net is fine; say nothing
const ENGINE_ADVICE_MARGIN = 1.5;     // measured speed-up worth interrupting someone for
const ENGINE_ADVICE_DEPTH = 12;       // the live samples' depth floor, so both numbers compare
const ENGINE_ADVICE_SAMPLES = 4;      // live readings before the current engine's speed is settled
const ENGINE_ADVICE_TIMEOUT = 30000;  // a bench that never finishes must not leave a client behind
const BIG_NET_WASM = ['stockfish-19-nnue', 'stockfish-18-nnue'];
// SF19's 1.2MB small net benches more nodes than the full build (SF18 Small's is 15MB).
const SMALL_NET_WASM = 'stockfish-19-small-nnue';
let advice_nps = [];                  // live nps readings for the engine in use (null once spent)

// Pure, so it can be run. `nativeSf`: a native Stockfish whose host answered the probe, or null.
function engine_advice({engine, cores, nativeSf, currentNps, candidateNps}) {
    if (!BIG_NET_WASM.includes(engine)) return null;   // only the heavy defaults are worth advising off
    // a native host is the same engine without the browser tax, and installed: no bench needed
    if (nativeSf) return {engine: nativeSf, why: 'native'};
    if (!(cores > 0) || cores > ENGINE_ADVICE_CORES) return null;
    if (!(currentNps > 0) || !(candidateNps > 0)) return null;
    // measured: the small net is not automatically faster
    if (candidateNps < currentNps * ENGINE_ADVICE_MARGIN) return null;
    return {engine: SMALL_NET_WASM, why: 'small', currentNps, candidateNps};
}

// The first native Stockfish still visible: hide_unavailable_natives() hid those whose host did not answer,
// so visible IS installed, on any build's lineup.
function installed_native_sf() {
    const sel = popup.PANEL_ROOT.getElementById('qs_engine');
    if (!sel) return null;
    const opt = [...sel.options].find(o => !o.hidden && /^sf/.test(o.value)
                                           && NATIVE_ENGINES.includes(o.value));
    return opt ? opt.value : null;
}

// One fixed-depth search on an isolated offscreen client: the nps at the target depth, or null on any
// failure.
let bench_sink = null;
const bench_client = () => popup.ENGINE_CLIENT + ':bn';
function bench_engine(engine, depth) {
    return new Promise((resolve) => {
        let done = false, nps = 0, timer = null;
        const finish = (v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            bench_sink = null;
            try { chrome.runtime.sendMessage({toOffscreen: true, clientId: bench_client(), cmd: 'dispose'}); }
            catch (e) { /* the offscreen document is already gone */ }
            resolve(v);
        };
        bench_sink = (msg) => {
            if (msg.kind === 'error') return finish(null);
            if (msg.kind === 'ready') {
                send_bench_uci('position startpos');
                send_bench_uci(`go depth ${depth}`);
                return;
            }
            if (msg.kind !== 'line') return;
            const line = msg.line || '';
            const d = /\bdepth (\d+)/.exec(line), n = /\bnps (\d+)/.exec(line);
            if (d && n && Number(d[1]) >= depth) nps = Number(n[1]);
            if (/^bestmove\b/.test(line)) finish(nps || null);
        };
        timer = setTimeout(() => finish(null), ENGINE_ADVICE_TIMEOUT);
        try {
            chrome.runtime.sendMessage({toOffscreen: true, clientId: bench_client(), cmd: 'init',
                                        engine, variant: 'chess'});
        } catch (e) { finish(null); }
    });
}
// a message from the bench client, for the bench running now (if any)
function bench_on_message(msg) {
    bench_sink?.(msg);
}

function send_bench_uci(line) {
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: bench_client(), cmd: 'uci', line}); }
    catch (e) { /* offscreen gone; the timeout closes the bench */ }
}

// enough live readings are in, and the advice has not been given yet
function advice_bench_owed() {
    return !!(advice_nps && advice_nps.length >= ENGINE_ADVICE_SAMPLES);
}

function record_advice_nps(nps) {
    // full: a deferred bench (below) keeps its samples, and an open-ended search must not grow them
    if (advice_nps === null || advice_nps.length >= ENGINE_ADVICE_SAMPLES
        || !Number.isFinite(nps) || nps <= 0) return;
    advice_nps.push(nps);
    if (advice_nps.length >= ENGINE_ADVICE_SAMPLES) maybe_advise_engine();
}

async function maybe_advise_engine() {
    const samples = advice_nps;
    advice_nps = null;                                 // one look per panel, whatever happens next
    try {
        if (MephistoConfig.get('engine_advised') === 'true') return;  // raw flag, like `calibrated`
        const cores = navigator.hardwareConcurrency || 0;
        const nativeSf = installed_native_sf();
        // The cheap answer first: an installed native needs no bench at all.
        let advice = engine_advice({engine: popup.config.engine, cores, nativeSf, currentNps: 0, candidateNps: 0});
        if (!advice) {
            if (!BIG_NET_WASM.includes(popup.config.engine) || !(cores > 0) || cores > ENGINE_ADVICE_CORES) return;
            // The bench competes for these cores, so it waits for an idle panel. search_active, not
            // is_calculating (false from the depth-1 paint, so the bench ran beside every search). Retried
            // from the WASM bestmove branch; a `go infinite`-only panel is never benched: none beats biased.
            if (popup.search_active) { advice_nps = samples; return; }   // put the samples back; try again later
            const sorted = [...samples].sort((a, b) => a - b);
            const currentNps = sorted[Math.floor(sorted.length / 2)];
            const candidateNps = await bench_engine(SMALL_NET_WASM, ENGINE_ADVICE_DEPTH);
            advice = engine_advice({engine: popup.config.engine, cores, nativeSf, currentNps, candidateNps});
            if (advice) console.log(`Mephisto: ${popup.config.engine} ${(currentNps / 1000).toFixed(0)}k nps here, `
                + `${SMALL_NET_WASM} ${(candidateNps / 1000).toFixed(0)}k at depth ${ENGINE_ADVICE_DEPTH}`);
        }
        MephistoConfig.set('engine_advised', 'true');   // spent: measured once, said or not
        if (!advice) return;
        show_engine_advice(advice);
    } catch (e) { /* advice is a nicety -- never let it break the panel */ }
}

function show_engine_advice(advice) {
    const el = popup.PANEL_ROOT.getElementById('engine-notice');
    const sel = popup.PANEL_ROOT.getElementById('qs_engine');
    if (!el || !sel) return;
    const nameOf = (id) => [...sel.options].find(o => o.value === id)?.textContent?.trim() || id;
    el.textContent = advice.why === 'native'
        ? i18n('panel.engine_advice_native',
            '{name} is installed and runs outside the browser, which is faster here. Click to switch.',
            {name: nameOf(advice.engine)})
        // the count stands after a label, not before a noun: '1 cores', Russian 'ядер' and Polish
        // 'rdzeni' (wrong for 1-4, the only counts this notice shows) need plural rules i18n() lacks
        : i18n('panel.engine_advice_small',
            'Cores here: {cores}. {from} measures {a}k nps, {to} measures {b}k. Click to switch.',
            {cores: navigator.hardwareConcurrency || 0, from: nameOf(popup.config.engine), to: nameOf(advice.engine),
             a: Math.round(advice.currentNps / 1000), b: Math.round(advice.candidateNps / 1000)});
    popup.show_notice(el);
    el.onclick = (e) => {
        e.preventDefault();
        popup.hide_notice(el);
        // the dropdown's change handler owns everything a switch entails
        sel.value = advice.engine;
        sel.dispatchEvent(new Event('change'));
    };
    el.onkeydown = popup.notice_key;
}

return {record_nps_sample, bench_client, bench_on_message, advice_bench_owed, record_advice_nps,
    maybe_advise_engine};
};
