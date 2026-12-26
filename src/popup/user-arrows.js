// Evals on Your Arrows: the arrows drawn on the site's board get the eval after that move from a small
// Stockfish of their own (`<tab>:ua`). Split out of popup.js, which calls this with its `popup` object
// (the panel state it reads, live) and takes what it returns.
self.MephistoParts.userArrows = function (popup) {

const {pawns_text, send_to_active_tab, arrow_pov} = popup;

// EVALS ON YOUR ARROWS: the arrows you draw on the site's board get the eval after that move, from the
// Arrow Evals From side; with Replies on Your Arrows, the opponent's best answers to the newest one.
// Its own small-net Stockfish in the offscreen document (`<tab>:ua`, one thread): one search of the
// position after the move, MultiPV = replies; line 1's score is the arrow's eval.
const UA_ENGINE = 'stockfish-19-small-nnue';
const UA_MOVETIME_MS = 700;
const UA_TIMEOUT_MS = 8000;
let user_arrows = [];            // ['e2e4', ...] as drawn on the site's board, newest last
let ua_id = null, ua_ready = null;
const ua_cache = new Map();      // `${fenAfter}|${replies}` -> {white: {cp}|{mate}, replies: [{uci, white}]}
let ua_serial = Promise.resolve();
let ua_cancel = null;            // ends the load or the question in flight when the engine is disposed
const ua_pending = new Set();   // keys queued and not answered yet: an arrow is asked about once
// A failed question shows UA_FAILED_LABEL for this long (an immediate re-ask looped on a failed load);
// a timeout also drops the client so the next question builds a new one.
const UA_RETRY_MS = 30000;
// a neutral "no eval": '?' next to your own arrow read as the chess mistake glyph (HZ_ERR_MARK)
const UA_FAILED_LABEL = '–';
const ua_failed = new Map();     // same key -> when it failed
let ua_retry_timer = null;       // draws again once the failed label's time is over: nothing else would
// The offscreen document closes a client that has been silent for 5 minutes, and nobody hears of it: an idle
// engine is dropped here first, so the next arrow loads it again.
const UA_IDLE_MS = 60000;
let ua_idle_timer = null;
let ua_last_sent = '';

// A drawn arrow -> its legal move and the position after, or null. A pawn to the last rank is the
// queen promotion.
function ua_move_after(fen, arrow, variant) {
    if (!/^[a-h][1-8][a-h][1-8]$/.test(arrow || '')) return null;
    try {
        const c = new Chess(variant, fen);
        const m = c.move({from: arrow.slice(0, 2), to: arrow.slice(2, 4), promotion: 'q'});
        if (!m) return null;
        return {uci: arrow + (m.promotion || ''), fenAfter: c.fen(), sideAfter: c.fen().split(' ')[1],
                mated: c.isCheckmate(), stalemate: c.isStalemate()};
    } catch (e) { return null; }
}

// Lines for the position after (scored for the opponent) -> White's view.
function ua_result(lines, sideAfter) {
    const sign = sideAfter === 'w' ? 1 : -1;
    const white = (l) => l.mate != null ? {mate: sign * l.mate} : {cp: sign * l.cp};
    const got = lines.filter(Boolean);
    if (!got.length) return null;
    return {white: white(got[0]), replies: got.map(l => ({uci: l.pv, white: white(l)}))};
}

// one UCI info line -> {k, cp|mate, pv} or null (bounds and lines without a pv do not count)
function ua_parse_info(line) {
    const m = /^info .*?\bmultipv (\d+) .*?\bscore (cp|mate) (-?\d+)\b(?! (?:lower|upper)bound).*?\bpv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(line || '');
    if (!m) return null;
    return {k: Number(m[1]), [m[2]]: Number(m[3]), pv: m[4]};
}

// White's-view score -> +0.35, -1.20, #3, #-3: signed, as walking into a mate must differ from giving one.
function ua_label(white) {
    if (!white) return '';
    if (white.mate != null) return white.mate === 0 ? '#' : `#${white.mate}`;
    return pawns_text(white.cp);
}

function ua_engine() {
    if (ua_ready) return ua_ready;
    ua_id = popup.ENGINE_CLIENT + ':ua';
    ua_ready = (async () => {
        await chrome.runtime.sendMessage({ensureOffscreen: true});
        if (ua_ready !== mine) throw new Error('disposed');
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { cleanup(); reject(new Error('arrow engine load timed out')); }, 60000);
            const onMsg = (m) => {
                if (!m || !m.fromOffscreen || m.clientId !== ua_id) return;
                if (m.kind === 'ready') { cleanup(); resolve(); }
                if (m.kind === 'error') { cleanup(); reject(new Error(m.error)); }
            };
            const cleanup = () => { clearTimeout(timer); ua_cancel = null; chrome.runtime.onMessage.removeListener(onMsg); };
            ua_cancel = () => { cleanup(); reject(new Error('disposed')); };
            chrome.runtime.onMessage.addListener(onMsg);
            chrome.runtime.sendMessage({toOffscreen: true, clientId: ua_id, cmd: 'init', engine: UA_ENGINE, variant: 'chess'});
        });
        for (const l of ['setoption name Threads value 1', 'setoption name Hash value 16']) {
            chrome.runtime.sendMessage({toOffscreen: true, clientId: ua_id, cmd: 'uci', line: l});
        }
    })();
    const mine = ua_ready;
    mine.catch(() => { if (ua_ready === mine) ua_ready = null; });   // a failed load is not the answer
    return ua_ready;
}

function ua_dispose() {
    clearTimeout(ua_idle_timer);
    if (!ua_id) return;
    ua_cancel?.();   // its answer can never come, and the next question waited out its timer
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: ua_id, cmd: 'dispose'}); } catch (e) { /* gone */ }
    ua_id = null; ua_ready = null;
}

// The label goes up for UA_RETRY_MS, then the arrow is asked about once more; failing again, it stays.
function ua_note_failure(key) {
    if (!ua_failed.has(key)) {
        clearTimeout(ua_retry_timer);
        ua_retry_timer = setTimeout(refresh_user_arrows, UA_RETRY_MS);
    }
    ua_failed.set(key, Date.now());
}

// One question at a time; one nobody wants any more is skipped when its turn comes.
function ua_ask(after, replies, wanted) {
    const key = `${after.fenAfter}|${replies}`;
    if (ua_pending.has(key)) return ua_serial;
    ua_pending.add(key);
    const p = ua_serial.then(async () => {
        if (ua_cache.has(key) || !wanted()) return;
        clearTimeout(ua_idle_timer);
        try { await ua_engine(); } catch (e) { if (e.message !== 'disposed') ua_note_failure(key); return; }
        const res = await new Promise((resolve) => {
            const lines = [];
            const send = (line) => chrome.runtime.sendMessage({toOffscreen: true, clientId: ua_id, cmd: 'uci', line});
            const timer = setTimeout(() => { cleanup(); send('stop'); resolve(null); }, UA_TIMEOUT_MS);
            const onMsg = (m) => {
                if (!m || !m.fromOffscreen || m.clientId !== ua_id || m.kind !== 'line') return;
                const info = ua_parse_info(m.line);
                if (info) lines[info.k - 1] = info;
                if (/^bestmove\b/.test(m.line || '')) { cleanup(); resolve(ua_result(lines, after.sideAfter)); }
            };
            const cleanup = () => { clearTimeout(timer); ua_cancel = null; chrome.runtime.onMessage.removeListener(onMsg); };
            ua_cancel = () => { cleanup(); resolve(undefined); };
            chrome.runtime.onMessage.addListener(onMsg);
            send(`setoption name MultiPV value ${Math.max(1, replies)}`);
            send(`position fen ${after.fenAfter}`);
            send(`go movetime ${UA_MOVETIME_MS}`);
        });
        if (res === undefined) return;   // cancelled: not a failure, and the client is not ours to drop
        if (res) {
            if (ua_cache.size >= 200) { ua_cache.clear(); ua_failed.clear(); }
            ua_cache.set(key, res);
            ua_failed.delete(key);
            ua_idle_timer = setTimeout(ua_dispose, UA_IDLE_MS);
        } else {
            ua_note_failure(key);
            ua_dispose();
        }
    });
    ua_serial = p.catch(() => {}).then(() => { ua_pending.delete(key); });
    return ua_serial;
}

// Draws what is known ("…" while pending) and asks for the rest, redrawing as answers land.
function refresh_user_arrows() {
    const on = !!popup.config.user_arrow_evals && (!popup.config.variant || popup.config.variant === 'chess');
    const fen = popup.last_eval.fen;
    if (!on || !fen || !user_arrows.length) {
        if (ua_last_sent !== '[]') { ua_last_sent = '[]'; send_to_active_tab({drawUserArrows: true, items: []}); }
        return;
    }
    const replies = Math.max(0, Math.min(5, parseInt(popup.config.user_arrow_replies) || 0));
    const items = [];
    // replies only for the newest arrow: two arrows' replies land on the same squares
    const legal = user_arrows.map(arrow => [arrow, ua_move_after(fen, arrow, popup.config.variant)]).filter(([, a]) => a);
    for (const [arrow, after] of legal) {
        const newest = arrow === legal[legal.length - 1][0];
        let label = '…', reply = [];
        if (after.mated) label = '#';
        else if (after.stalemate) label = '0.00';
        else {
            const hit = ua_cache.get(`${after.fenAfter}|${replies}`);
            if (hit) { label = ua_label(arrow_pov(hit.white, fen.split(' ')[1])); reply = replies && newest ? hit.replies.slice(0, replies).map(r => r.uci) : []; }
            else if (Date.now() - (ua_failed.get(`${after.fenAfter}|${replies}`) || 0) < UA_RETRY_MS) label = UA_FAILED_LABEL;
            else ua_ask(after, replies, () => popup.config.user_arrow_evals && popup.last_eval.fen === fen && user_arrows.includes(arrow))
                .then(() => { if (popup.last_eval.fen === fen) refresh_user_arrows(); }).catch(() => {});
        }
        items.push({move: arrow, label, replies: reply});
    }
    const key = JSON.stringify(items);
    if (key === ua_last_sent) return;
    ua_last_sent = key;
    send_to_active_tab({drawUserArrows: true, items});
}

// The arrows the page reports as drawn now (squares only; anything else is dropped).
function set_user_arrows(list) {
    user_arrows = list.filter(a => /^[a-h][1-8][a-h][1-8]$/.test(a));
    refresh_user_arrows();
}

// A setting changed: send the labels again even when they read the same.
function redraw_user_arrows() {
    ua_last_sent = '';
    refresh_user_arrows();
}

// The panel closes: drop the arrow engine and forget the arrows.
function close_user_arrows() {
    clearTimeout(ua_retry_timer);
    ua_dispose();
    user_arrows = [];
    ua_last_sent = '';
}

return {ua_dispose, refresh_user_arrows, set_user_arrows, redraw_user_arrows, close_user_arrows};
};
