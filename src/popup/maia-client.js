// The shared Maia client (`<tab>:hr`, Maia-3 in the offscreen document): Human Reply, the Safety Net's
// choices, Second Opinion and Humanize's rating pass all ask it, one question at a time, with
// per-purpose caches. Split out of popup.js, which calls this with its `popup` object (the panel
// state it reads, live) and takes what it returns.
self.MephistoParts.maiaClient = function (popup) {

// WHAT A HUMAN WOULD REPLY to our best move: Maia-3 (live 600-2600 rating dial) in the offscreen
// document, over the options pages' wire (one clientId per purpose). One pass per position, cached,
// asked only while Threat Analysis is on.
let threat_human_id = null;      // offscreen clientId, minted per panel boot
let threat_human_elo_loaded = null;
let threat_human_ready = null;   // the in-flight init, so two asks share one load
let threat_human_cache = new Map();   // fen-after-our-move -> {uci, prob}, valid for ONE rating
// A failed load is not retried for this long. Every engine frame on our turn asks again, and each new
// 'init' clears the offscreen backoff and starts a fresh model download: an offline or blocked fetch
// fails in milliseconds, so it looped once per frame (the ':ua' client's UA_RETRY_MS, same fix).
const HUMAN_RETRY_MS = 30000;
let threat_human_failed_at = 0;

function threat_human_elo() {
    return Math.max(600, Math.min(2600, Math.round(Number(popup.config.threat_human_elo) || 1500)));
}

function ensure_threat_human() {
    if (!threat_human_ready && Date.now() - threat_human_failed_at < HUMAN_RETRY_MS) {
        return Promise.reject(new Error('maia load failed, retrying later'));
    }
    const elo = threat_human_elo();
    if (threat_human_ready && threat_human_elo_loaded === elo) return threat_human_ready;
    if (threat_human_ready && threat_human_elo_loaded !== null) {
        // the net is up -- retune it in place; the cached replies belong to the old rating
        threat_human_elo_loaded = elo;
        threat_human_cache.clear();
        safety_human_cache.clear();
        human_inflight.clear();
        for (const name of ['SelfElo', 'OppoElo']) {
            chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci',
                                        line: `setoption name ${name} value ${elo}`});
        }
        return threat_human_ready;
    }
    threat_human_elo_loaded = elo;
    // tab-prefixed: the background relays fromOffscreen to the tab by parseInt(clientId)
    if (!threat_human_id) threat_human_id = popup.ENGINE_CLIENT + ':hr';
    threat_human_ready = (async () => {
        await chrome.runtime.sendMessage({ensureOffscreen: true});
        if (threat_human_ready !== mine) throw new Error('disposed');   // or it loads a net for no panel
        const ready = new Promise((resolve, reject) => {
            // 60 s of silence, not 60 s in total: the model is a 92 MB download on first use
            const arm = () => setTimeout(() => { cleanup(); reject(new Error('maia load timed out')); }, 60000);
            let timer = arm();
            const onMsg = (m) => {
                if (!m || !m.fromOffscreen || m.clientId !== threat_human_id) return;
                if (m.kind === 'line' && /mephisto-download/.test(m.line || '')) { clearTimeout(timer); timer = arm(); }
                if (m.kind === 'ready') { cleanup(); resolve(); }
                if (m.kind === 'error') { cleanup(); reject(new Error(m.error)); }
            };
            const cleanup = () => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(onMsg); };
            chrome.runtime.onMessage.addListener(onMsg);
        });
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'init',
                                    engine: 'maia3', maiaLevel: elo});
        await ready;
        if (threat_human_ready !== mine) throw new Error('disposed');   // that 'ready' was the next client's
        // five lines: the safety net reads Maia's ordering off this client (the probabilities are a
        // softmax over all legal moves, so no number changes)
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci',
                                    line: 'setoption name MultiPV value 5'});
    })();
    // a failed load must not be handed back as the answer to every later ask
    const mine = threat_human_ready;
    mine.catch(() => {
        if (threat_human_ready !== mine) return;
        threat_human_ready = null;
        threat_human_elo_loaded = null;
        threat_human_failed_at = Date.now();
    });
    return threat_human_ready;
}

function dispose_threat_human() {
    if (!threat_human_id) return;
    human_cancel?.();
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'dispose'}); }
    catch (e) { /* the offscreen doc is already gone */ }
    threat_human_id = null;
    threat_human_ready = null;
    threat_human_elo_loaded = null;
    threat_human_failed_at = 0;
    threat_human_cache.clear();
    safety_human_cache.clear();
    human_inflight.clear();
}

// An unanswered question means the client is gone (with a native engine ':hr' is often the offscreen
// document's only client, swept after 5 minutes): forget the init the ask ran on, not a newer one.
function threat_human_lost(ready) {
    if (threat_human_ready !== ready) return;
    threat_human_ready = null;
    threat_human_elo_loaded = null;
}

// One question per position in flight: the cache fills only on an answer, and each multipv-1 info
// line asked again (a full forward pass on the engine's cores).
const human_inflight = new Map();   // 'reply|fen' / 'choices|fen' -> the answer's promise
function human_once(key, ask) {
    if (human_inflight.has(key)) return human_inflight.get(key);
    const p = ask().finally(() => { if (human_inflight.get(key) === p) human_inflight.delete(key); });
    human_inflight.set(key, p);
    return p;
}

async function threat_human_reply(fenAfter) {
    if (threat_human_cache.has(fenAfter)) return threat_human_cache.get(fenAfter);
    return human_once(`reply|${fenAfter}`, () => threat_human_ask(fenAfter));
}

// One client, one question at a time: Human Reply and the Safety Net each took the next bestmove,
// so the first answer resolved both.
let human_serial = Promise.resolve();
// Ends the pass in flight when its client is disposed: its answer can never come, and the next panel's
// first question waited out its 15 s. Nothing more is sent: the client id is the next panel's too.
let human_cancel = null;
function human_in_turn(ask) {
    const p = human_serial.then(ask, ask);
    human_serial = p.catch(() => {});
    return p;
}

// One pass on the shared client: Maia's [{uci, prob}] indexed by multipv (0 = its top move), null on a timeout.
function human_list_pass(ready, fen) {
    return human_in_turn(() => new Promise((resolve) => {
        if (threat_human_ready !== ready) return resolve(null);   // its client went while it queued
        const timer = setTimeout(() => { cleanup(); threat_human_lost(ready); resolve(null); }, 15000);
        const list = [];
        const onMsg = (m) => {
            if (!m || !m.fromOffscreen || m.clientId !== threat_human_id || m.kind !== 'line') return;
            const info = /info .*multipv (\d+) .*maiaprob (\d+) pv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(m.line || '');
            if (info) list[Number(info[1]) - 1] = {uci: info[3], prob: Number(info[2]) / 10000};
            if (/^bestmove\b/.test(m.line || '')) { cleanup(); resolve(list); }
        };
        const cleanup = () => { clearTimeout(timer); human_cancel = null; chrome.runtime.onMessage.removeListener(onMsg); };
        human_cancel = () => { cleanup(); resolve(null); };
        chrome.runtime.onMessage.addListener(onMsg);
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line: `position fen ${fen}`});
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line: 'go nodes 1'});
    }));
}

// One pass at another rating on the shared client: Maia's whole move -> probability Map, null on a timeout.
// The rating and width are set before the pass and put back after.
function human_probs_pass(ready, fen, elo) {
    return human_in_turn(() => new Promise((resolve) => {
        if (threat_human_ready !== ready) return resolve(null);   // its client went while it queued
        const send = (line) => chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line});
        const probs = new Map();
        const done = (v) => {
            cleanup();
            const back = threat_human_elo_loaded ?? threat_human_elo();
            send(`setoption name SelfElo value ${back}`);
            send(`setoption name OppoElo value ${back}`);
            send('setoption name MultiPV value 5');
            resolve(v);
        };
        const timer = setTimeout(() => { done(null); threat_human_lost(ready); }, 15000);
        const onMsg = (m) => {
            if (!m || !m.fromOffscreen || m.clientId !== threat_human_id || m.kind !== 'line') return;
            const info = /info .*maiaprob (\d+) pv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(m.line || '');
            if (info) probs.set(info[2], Number(info[1]) / 10000);
            if (/^bestmove\b/.test(m.line || '')) done(probs);
        };
        const cleanup = () => { clearTimeout(timer); human_cancel = null; chrome.runtime.onMessage.removeListener(onMsg); };
        human_cancel = () => { cleanup(); resolve(null); };
        chrome.runtime.onMessage.addListener(onMsg);
        send(`setoption name SelfElo value ${elo}`);
        send(`setoption name OppoElo value ${elo}`);
        send('setoption name MultiPV value 256');   // every legal move: the softmax covers them anyway
        send(`position fen ${fen}`);
        send('go nodes 1');
    }));
}

async function threat_human_ask(fenAfter) {
    const ready = ensure_threat_human();
    await ready;
    const answer = (await human_list_pass(ready, fenAfter))?.[0] || null;
    if (answer) threat_human_cache.set(fenAfter, answer);
    return answer;
}

// What YOU are likely to play here: one pass on the current position, same client, its own cache of
// Maia's whole top list (quiet mode reads the top, the drawn set is sorted by it).
const safety_human_cache = new Map();   // fen -> [{uci, prob}] in Maia's own order
async function safety_human_choices(fen) {
    if (safety_human_cache.has(fen)) return safety_human_cache.get(fen);
    return human_once(`choices|${fen}`, () => safety_human_ask(fen));
}

async function safety_human_ask(fen) {
    const ready = ensure_threat_human();
    await ready;
    const answer = (await human_list_pass(ready, fen))?.filter(Boolean);
    if (answer?.length) safety_human_cache.set(fen, answer);
    return answer || [];
}

// A rating change: the replies asked at the old one must not be handed out.
function forget_human_replies() {
    threat_human_cache.clear();
    human_inflight.clear();
}

// The Second Opinion rating changed: its cached choices are read before ensure_threat_human retunes.
function forget_human_choices() {
    safety_human_cache.clear();
}

return {threat_human_elo, ensure_threat_human, dispose_threat_human, human_once, threat_human_reply,
    human_probs_pass, safety_human_choices, forget_human_replies, forget_human_choices};
};
