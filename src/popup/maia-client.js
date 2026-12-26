// The shared Maia client (`<tab>:hr`, Maia-3 in the offscreen document): how likely each move is for a player of
// a given rating. Human Reply, the Safety Net, Second Opinion and Humanize all ask it; the net is loaded with
// the first question. Split out of popup.js, which calls this with its `popup` object (the panel state it reads,
// live) and takes what it returns.
self.MephistoParts.maiaClient = function (popup) {

let threat_human_id = null;      // offscreen clientId, one per panel
let threat_human_ready = null;   // the load of this client's net; null when there is none
// A failed load is not retried for this long. Every engine frame on our turn asks again, and each new
// 'init' clears the offscreen backoff and starts a fresh model download: an offline or blocked fetch
// fails in milliseconds, so it looped once per frame (the ':ua' client's UA_RETRY_MS, same fix).
const HUMAN_RETRY_MS = 30000;
let threat_human_failed_at = 0;

function threat_human_elo() {
    return Math.max(600, Math.min(2600, Math.round(Number(popup.config.threat_human_elo) || 1500)));
}

function ensure_threat_human() {
    if (threat_human_ready) return threat_human_ready;
    if (Date.now() - threat_human_failed_at < HUMAN_RETRY_MS) return Promise.reject(new Error('maia load failed, retrying later'));
    // tab-prefixed: the background relays fromOffscreen to the tab by parseInt(clientId)
    threat_human_id = popup.ENGINE_CLIENT + ':hr';
    const mine = threat_human_ready = (async () => {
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
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'init', engine: 'maia3'});
        await ready;
        if (threat_human_ready !== mine) throw new Error('disposed');   // that 'ready' was the next client's
    })();
    // a failed load must not be handed back as the answer to every later question
    mine.catch(() => {
        if (threat_human_ready !== mine) return;
        threat_human_ready = null;
        threat_human_failed_at = Date.now();
    });
    return mine;
}

// Ends the question in flight when its client is disposed: its answer can never come, and the next panel's
// first question waited out its 15 s.
let human_cancel = null;
function dispose_threat_human() {
    if (!threat_human_id) return;
    human_cancel?.();
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'dispose'}); }
    catch (e) { /* the offscreen doc is already gone */ }
    threat_human_id = null;
    threat_human_ready = null;
    threat_human_failed_at = 0;
    human_known.clear();
    human_asked.clear();
    human_serial = Promise.resolve();   // the next panel's questions do not wait behind this one's
}

// One forward pass: Map(uci -> probability), the likeliest move first; null when no answer came.
function human_pass(ready, fen, elo) {
    return new Promise((resolve) => {
        const send = (line) => chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line});
        let probs = null;
        const done = (answer) => {
            clearTimeout(timer);
            human_cancel = null;
            chrome.runtime.onMessage.removeListener(onMsg);
            resolve(answer);
        };
        // No answer means the client is gone (with a native engine ':hr' is often the offscreen document's
        // only client, swept after 5 minutes): the next question loads it again.
        const timer = setTimeout(() => { if (threat_human_ready === ready) threat_human_ready = null; done(null); }, 15000);
        const onMsg = (m) => {
            if (!m || !m.fromOffscreen || m.clientId !== threat_human_id || m.kind !== 'line') return;
            const [, said] = /^info string maiaprobs (.+)/.exec(m.line) || [];
            if (said) probs = new Map([...said.matchAll(/(\S+) (\d+)/g)].map(([, uci, p]) => [uci, p / 10000]));
            if (/^bestmove\b/.test(m.line)) done(probs);
        };
        human_cancel = () => done(null);
        chrome.runtime.onMessage.addListener(onMsg);
        send(`position fen ${fen}`);
        send(`go probs ${elo}`);
    });
}

const HUMAN_KNOWN_MAX = 64;
const human_known = new Map();   // `${elo}|${fen}` -> an answer
const human_asked = new Map();   // the same key -> a question not answered yet: {answer, wanted: [...]}
let human_serial = Promise.resolve();

function known_human_probs(fen, elo) { return human_known.get(`${elo}|${fen}`) || null; }

// The answer of human_pass for one position at one rating. Questions go out one at a time, since nothing in an
// answer says which question it belongs to, and the same question is asked once: every engine frame asks again.
// `wanted()` is read when the question's turn comes: false when the board has moved on, and it is dropped (null).
function human_probs(fen, elo, wanted) {
    const key = `${elo}|${fen}`;
    if (human_known.has(key)) return Promise.resolve(human_known.get(key));
    const open = human_asked.get(key);
    if (open) { open.wanted.push(wanted); return open.answer; }
    const question = {wanted: [wanted]};
    const due = () => human_asked.get(key) === question && question.wanted.some(w => w());
    question.answer = human_serial.then(async () => {
        if (!due()) return null;
        const ready = ensure_threat_human();
        await ready;
        if (!due()) return null;   // the board moved on during the load
        const probs = await human_pass(ready, fen, elo);
        if (probs) {
            if (human_known.size >= HUMAN_KNOWN_MAX) human_known.delete(human_known.keys().next().value);
            human_known.set(key, probs);
        }
        return probs;
    }).finally(() => { if (human_asked.get(key) === question) human_asked.delete(key); });
    human_asked.set(key, question);
    human_serial = question.answer.catch(() => {});
    return question.answer;
}

return {threat_human_elo, dispose_threat_human, human_probs, known_human_probs};
};
