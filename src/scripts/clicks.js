// The hand: where a click lands, how it reaches the page (Chrome's debugger or the Python clicker), the panel let
// through while it does, and the small drift during a long think. A page script: it shares one scope with
// content-script.js; page-moves.js decides what is clicked.

// Resolves with the time that ACTUALLY passed: a hidden tab clamps timers to one a second, so
// promiseTimeout(50) takes 1000ms, and callers summing requested delays were out by 20x (and the
// move watchdog, on real time, tore the move down). DevTools disables the clamp, hiding it.
function promiseTimeout(time) {
    const started = Date.now();
    return new Promise((resolve) => setTimeout(() => resolve(Date.now() - started), time));
}

// the rest of a time budget, on this page's clock; nothing once it is spent
const waitUntil = (at) => at > Date.now() ? promiseTimeout(at - Date.now()) : undefined;

// CSS pixels -> click coordinates. CDP clicks in CSS pixels; the Python backend moves the OS cursor
// in SCREEN pixels, which differ by the zoom factor (it missed at 125% and 80%). The factor is
// Chrome's own (tabs.getZoom), not a window-size ratio a docked DevTools would skew. Refreshed on resize.
let page_zoom = 1;
function refreshPageZoom() {
    try {
        chrome.runtime.sendMessage({getZoom: true}, (z) => {
            if (!chrome.runtime.lastError && z > 0) page_zoom = z;
        });
    } catch (e) { /* extension reloaded -- keep the last value */ }
}
window.addEventListener('resize', () => { if (config?.python_autoplay_backend) refreshPageZoom(); });
// A backend that is not answering must not stop the game: with nothing on localhost:8080 the same
// move was retried every ~170 ms until the clock ran out. The first refused click moves play to the
// debugger clicker for BACKEND_RETRY_MS, then the backend is asked again.
const BACKEND_RETRY_MS = 30000;
let backendDownUntil = 0;
// tabActive too: the backend moves the REAL mouse, so in a hidden tab it would click whatever is on top
const useBackend = () => !!config.python_autoplay_backend && Date.now() >= backendDownUntil && tabActive();
function backendRefused(r) {
    if (r?.backendFailed) { backendDownUntil = Date.now() + BACKEND_RETRY_MS; throw new Error('backend click refused'); }
    // Chrome refused the debugger here (the panel has said so): the throw ends the move, and
    // `clickRefused` tells the automove's failed() not to re-push it.
    if (r?.clickRefused) { const e = new Error(`click refused: ${r.clickRefused}`); e.clickRefused = true; throw e; }
    return r;
}
// Windows clicks in physical pixels: pyautogui is DPI-aware, while screenX, outerHeight and the page
// box are DIPs, so at 125%/150% scaling every click landed short. devicePixelRatio = OS scale x page
// zoom; one factor is exact only when every display has the same scale. macOS uses points on both
// sides; Linux is left as it was (not measured).
const BACKEND_PHYSICAL_PX = /^Win/.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '');
// Where the page's top-left corner is on screen, MEASURED from the last real mouse event: its screen
// point minus its page point (screen = window corner + origin + client x zoom, constant across zooms
// 0.8-1.5 in the rig). The outerHeight - innerHeight guess counted DevTools docked at the bottom as
// bar above the page (every click that much too low) and missed a side panel on the left (too far
// left). Kept relative to the window corner, so a moved window still fits; dropped on resize, which
// docking or a side panel causes. Until a mouse event comes, the guess stands (in the rig's window
// the guess was 17 px off in y, the measured origin exact).
let backendOrigin = null;
window.addEventListener('mousemove', (e) => {
    if (!e.isTrusted || !config?.python_autoplay_backend) return;
    backendOrigin = {sx: e.screenX - window.screenX, cx: e.clientX, sy: e.screenY - window.screenY, cy: e.clientY};
}, {capture: true, passive: true});
window.addEventListener('resize', () => { backendOrigin = null; });
function toClickXY(x, y) {
    if (!useBackend()) return [x, y];
    refreshPageZoom();   // for the next click: a zoom set before the backend was switched on
    const m = backendOrigin;
    // the guess: everything that is not page sits above it (both terms in screen pixels)
    const left = m ? m.sx - m.cx * page_zoom : 0;
    const top = m ? m.sy - m.cy * page_zoom : window.outerHeight - window.innerHeight * page_zoom;
    const k = BACKEND_PHYSICAL_PX ? (window.devicePixelRatio || 1) / (page_zoom || 1) : 1;
    return [(window.screenX + left + x * page_zoom) * k, (window.screenY + top + y * page_zoom) * k];
}

function getRandomSampledXY(bounds, range = 0.8) {
    const margin = (1 - range) / 2;
    // centre-weighted (triangular, the average of two uniforms) like a human aim, and bounded to the
    // central `range` so a click never lands on an adjacent square
    const centered = () => (Math.random() + Math.random()) / 2; // triangular in [0,1], peak at 0.5
    const x = bounds.x + (range * centered() + margin) * bounds.width;
    const y = bounds.y + (range * centered() + margin) * bounds.height;
    return toClickXY(x, y);
}

// Attach the debugger now, ahead of the think delay: the first click of a session raises Chrome's
// infobar, which shrinks the viewport, so a square measured just before it is stale. No-op later.
function warmClicker() {
    try { return Promise.resolve(sendToPanel({warm: true, backend: useBackend()})).catch(() => {}); }
    catch (e) { return Promise.resolve(); }   // orphaned content-script
}

// An open panel (pointer-events:auto, top right, over the board's right-hand files) eats a click
// under it, so it is made click-through while that click is dispatched and restored in a `finally`.
// Only when the click lands under it: going click-through for every click sent the user's own panel
// clicks to the page (Windows, 3+2 autoplay: 25 stretches in 1.5 min, median 0.5 s, 15% of the time).
// And on the CDP clicker only for the PRESS (`atPress`): the worker asks for it once its cursor has
// arrived (panelThrough), since over the whole reach (25%/75% of Move Time) a click on the panel's
// Autoplay toggle went to the board or a lichess button under it. A mouseMoved over the panel is
// harmless. The python backend aims in SCREEN pixels, not comparable with the panel box, and its
// reach is not ours to split, so it goes through for the whole call, capped at BACKEND_THROUGH_MS
// past the travel: a stalled clicker held the panel dead for its 28 s timeout.
// A depth count, not a per-call saved value: two clicks in flight restored each other's 'none'. A
// panel minimised mid-click stays click-through; one restored mid-click keeps the restore's 'auto'.
const BACKEND_THROUGH_MS = 4000;   // pyautogui's reach is ~120 ms at the clicker's defaults
function panelCoversPoint(wrap, points) {
    if (useBackend()) return true;
    const r = wrap.getBoundingClientRect();
    return points.some(([x, y]) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
}
// The restore badge too: its corner is picked once, at minimize, and a scroll, a window resize or a
// grown board can put a square under it later; the autoplay click then restored the panel instead
// of playing the move. Only while a click under it is in flight, so the user can still click it.
let badgeThroughDepth = 0;
function badgeClickThrough(points) {
    const badge = overlayEl(RESTORE_BADGE_ID);
    if (!badge || !panelCoversPoint(badge, points)) return null;
    badgeThroughDepth++;
    badge.style.pointerEvents = 'none';
    return () => {
        if (--badgeThroughDepth > 0) return;
        const b = overlayEl(RESTORE_BADGE_ID);   // the current one: a restore and re-minimize meanwhile made a new badge
        if (b) b.style.pointerEvents = '';
    };
}
let clickThroughDepth = 0, clickThroughSaved = null;
function panelClickThrough(wrap) {
    const frame = wrap.querySelector('.mephisto-panel-box');
    if (clickThroughDepth++ === 0) {
        clickThroughSaved = {wrap, frame, wrapPE: wrap.style.pointerEvents, framePE: frame ? frame.style.pointerEvents : ''};
        wrap.style.pointerEvents = 'none';
        if (frame) frame.style.pointerEvents = 'none';
    }
    return () => {
        if (--clickThroughDepth > 0) return;
        const s = clickThroughSaved;
        clickThroughSaved = null;
        try {
            if (!s || overlayEl(RESTORE_BADGE_ID)) return;   // minimised meanwhile: stays click-through
            if (s.wrap.style.pointerEvents !== 'none') return;   // restored from minimised meanwhile: theirs
            s.wrap.style.pointerEvents = s.wrapPE || '';
            // A saved 'none' is a drag or grip's own value, and its mouseup may already have passed.
            if (s.frame) s.frame.style.pointerEvents = s.framePE === 'none' ? 'auto' : s.framePE || '';
            if (s.frame) keepPanelInView(s.wrap, s.frame);   // a resize meanwhile skipped it
        } catch (e) { /* panel torn down mid-click */ }
    };
}
// token -> arm, for a click whose press the worker has not reached yet
const pressThroughArms = new Map();
let pressThroughSeq = 0;
// fn(token): the token goes to the worker with the click, which sends it back just before the press.
function withPanelClickThrough(fn, points = [], {atPress = false, capMs = 0} = {}) {
    const wrap = overlayEl(PANEL_OVERLAY_ID), badge = overlayEl(RESTORE_BADGE_ID);
    const underPanel = !!wrap && panelCoversPoint(wrap, points);
    if (!underPanel && !(badge && panelCoversPoint(badge, points))) return fn(null);
    let undo = null, done = false, token = null, cap = null;
    const arm = () => {
        if (undo || done) return;
        const unBadge = badgeClickThrough(points), unPanel = underPanel ? panelClickThrough(wrap) : null;
        undo = () => { if (unBadge) unBadge(); if (unPanel) unPanel(); };
    };
    const finish = () => {
        if (done) return;
        done = true;
        if (cap) clearTimeout(cap);
        if (token) pressThroughArms.delete(token);
        if (undo) undo();
    };
    if (atPress) {
        token = ++pressThroughSeq;
        pressThroughArms.set(token, arm);
    } else {
        arm();
        if (capMs > 0) cap = setTimeout(finish, capMs);
    }
    let out;
    try { out = fn(token); } catch (e) { finish(); throw e; }
    return Promise.resolve(out).then((v) => { finish(); return v; }, (e) => { finish(); throw e; });
}

// One gesture for the PANEL, which picks the debugger or the python backend; in our own realm when it is in-page,
// where runtime.sendMessage would never reach it. `points` are the places the press or its end lands on: under
// the panel they go through it. travelMs is the cursor's travel time before the click, or the drag's whole length.
function dispatchGesture(kind, message, points, travelMs) {
    // the backend is given a drag's length to spend, and no travel for a click
    const cap = useBackend() ? {capMs: BACKEND_THROUGH_MS + (kind === 'drag' ? Math.max(0, travelMs) : 0)} : {atPress: true};
    return withPanelClickThrough((through) => {
        try {
            // No cursor travel in a hidden tab: each step is an awaited worker round trip that costs
            // seconds there (8 steps timed out at 3 s, 3 steps took 77 ms), which wedged `moving`; and
            // nobody moves a cursor over a board they are not looking at.
            if (document.hidden) travelMs = 0;
            bgLog(`dispatching ${kind}`, {at: points.map(p => p.map(v => Math.round(v))), travelMs});
            const started = Date.now();
            // sentAt stamped HERE: the panel's own only timed the panel->worker hop (1-3 ms of a 1.6 s click)
            return Promise.resolve(sendToPanel({[kind]: true, ...message, travelMs, ...(kind === 'click' && {sentAt: started}), backend: useBackend(), through}))
                .then((r) => { bgLog(`${kind} returned`, {ms: Date.now() - started, r}); return backendRefused(r); })
                .catch((e) => { bgLog(`${kind} FAILED`, {ms: Date.now() - started, e: String(e)}); throw e; });
        } catch (e) {
            // orphaned by an extension reload ("Extension context invalidated"): swallowed like other sends
        }
    }, points, cap);
}

const dispatchSimulateClick = (x, y, travelMs = 0) => dispatchGesture('click', {x, y}, [[x, y]], travelMs);
// a drag under the panel landed on the panel and the piece never moved, so both its ends count
const dispatchSimulateDrag = (x1, y1, x2, y2, travelMs = 0) =>
    dispatchGesture('drag', {x1, y1, x2, y2}, [[x1, y1], [x2, y2]], travelMs);

function simulateDragSquares(fromBounds, toBounds, range = 0.8, travelMs = 0) {
    const [x1, y1] = getRandomSampledXY(fromBounds, range);
    const [x2, y2] = getRandomSampledXY(toBounds, range);
    return dispatchSimulateDrag(x1, y1, x2, y2, travelMs);
}

function simulateClickSquare(bounds, range = 0.8, travelMs = 0) {
    const [x, y] = getRandomSampledXY(bounds, range);
    return dispatchSimulateClick(x, y, travelMs);
}

// The rectangle a move is clicked into. ChessBase paints on a canvas with no board element, so its
// own model says where the board is (see cbGeometry).
function clickableBoardBounds() {
    if (site === 'chessbase') {
        // Ask the probe first (answered synchronously, in viewport pixels): the cached rectangle is
        // from the last scrape, and a scroll during the think changes no DOM (a 300 px miss measured).
        probeQuery();
        const g = cbGeometry();
        return g ? new DOMRect(g.x, g.y, g.size, g.size) : null;
    }
    const board = getBoard();
    return board ? board.getBoundingClientRect() : null;
}

// The hand drifts during a LONG think only. A recorded hand (two 1+0 games, 73 moves, 28.11.2026):
//   think under 300 ms   41 moves, 0 with any motion
//   300-700 ms           20 moves, 1
//   700-1000 ms           2 moves, 1
//   over 1 s             10 moves, 7 (one run each, once two), path 64-361 px, median 153 px
// So a think of DRIFT_MIN_THINK_MS+ drifts with DRIFT_P (8 of 12), one run, lognormal around 136 px
// (log-sd 0.6) on 60 px squares (kept in squares), at ~180 px/s = 3 squares/s (log-sd 0.35). Its
// start is uniform between two DRIFT_REST_MS rests (the recorder's stillness gap). Deliberate
// simplification: one run per think (the hand did two once, on a 3.3 s think).
const THINK_DRIFT = true;
const DRIFT_MIN_THINK_MS = 700, DRIFT_P = 0.67;
const DRIFT_SQ_MED = 2.27, DRIFT_SQ_LOG_SD = 0.6, DRIFT_SQ_MIN = 0.8, DRIFT_SQ_MAX = 6.5;
const DRIFT_SPEED_SQ_S = 3.0, DRIFT_SPEED_LOG_SD = 0.35;
const DRIFT_REST_MS = 300, DRIFT_MIN_RUN_MS = 150;
// a leg is one cdpMove (40 waypoints max): past ~600 ms it would be sparser than an approach path
const DRIFT_LEG_MS = 600;

// Pure: null, or {startMs, legs: [{dx, dy} in SQUARES, ms]} for a think of `thinkMs`.
function planThinkDrift(thinkMs, rnd = Math.random) {
    if (!THINK_DRIFT || !(thinkMs >= DRIFT_MIN_THINK_MS) || rnd() >= DRIFT_P) return null;
    const normal = () => {
        const u = Math.max(1e-9, rnd()), v = rnd();
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    const drawn = Math.min(DRIFT_SQ_MAX, Math.max(DRIFT_SQ_MIN, DRIFT_SQ_MED * Math.exp(DRIFT_SQ_LOG_SD * normal())));
    const speed = DRIFT_SPEED_SQ_S * Math.exp(DRIFT_SPEED_LOG_SD * normal());
    const room = thinkMs - 2 * DRIFT_REST_MS;
    const ms = Math.min(room, drawn / speed * 1000);
    if (!(ms >= DRIFT_MIN_RUN_MS)) return null;
    // a run cut short covers less ground at the drawn speed (squeezing the path in flicked at up to 5x)
    const len = speed * ms / 1000;
    const n = Math.max(1 + (rnd() < 0.5 ? 1 : 0), Math.ceil(ms / DRIFT_LEG_MS));
    // a wander, not a beeline: each leg turns 40-140 degrees off the last, either way
    let ang = rnd() * 2 * Math.PI;
    const legs = [];
    for (let i = 0; i < n; i++) {
        if (i > 0) ang += (rnd() < 0.5 ? -1 : 1) * (0.7 + rnd() * 1.75);
        legs.push({dx: Math.cos(ang) * len / n, dy: Math.sin(ang) * len / n, ms: Math.round(ms / n)});
    }
    return {startMs: Math.round(DRIFT_REST_MS + rnd() * (room - ms)), legs};
}

// Where the drift may wander: the board, half a square in (a hand over its own board), minus the
// panel or its restore badge where one floats over it. Unclipped, the drift's mouseMoved events lit
// the panel's hover states and opened its tooltips while the real mouse sat still. The largest strip
// of the board beside, above or below it; null (no drift) when that is under two squares.
const DRIFT_PANEL_GAP_PX = 4;
function driftRect(board, sq) {
    const r = {x: board.x + sq / 2, y: board.y + sq / 2, w: board.width - sq, h: board.height - sq};
    const badge = overlayEl(RESTORE_BADGE_ID);
    const p = (badge || overlayEl(PANEL_OVERLAY_ID))?.getBoundingClientRect?.();
    const L = r.x, T = r.y, R = r.x + r.w, B = r.y + r.h;
    if (!p || !(p.width > 0) || p.right <= L || p.left >= R || p.bottom <= T || p.top >= B) return r;
    const g = DRIFT_PANEL_GAP_PX;
    const best = [
        {x: L, y: T, w: p.left - g - L, h: r.h},
        {x: p.right + g, y: T, w: R - p.right - g, h: r.h},
        {x: L, y: T, w: r.w, h: p.top - g - T},
        {x: L, y: p.bottom + g, w: r.w, h: B - p.bottom - g},
    ].filter(q => q.w > 0 && q.h > 0).sort((a, b) => b.w * b.h - a.w * a.h)[0];
    return (best && best.w * best.h >= 2 * sq * sq) ? best : null;
}

// Arms the drift for one think; returns a cancel for a think that ends early. Only for a think the
// panel drew (Humanize on), only on the CDP clicker (the python backend moves the real mouse, and a
// person's hand is already on it), never in a hidden tab (nobody is moving a mouse over a board they
// are not looking at; see dispatchGesture).
function armThinkDrift(thinkMs, board) {
    if (!config.humanize || useBackend() || document.hidden || !board || !(board.width > 0)) return () => {};
    const plan = planThinkDrift(thinkMs);
    if (!plan) return () => {};
    const sq = board.width / 8;
    const timer = setTimeout(() => {
        if (document.hidden) return;
        try {
            const rect = driftRect(board, sq);   // measured now: the panel may have moved during the think
            if (!rect) return;
            Promise.resolve(sendToPanel({hover: true,
                legs: plan.legs.map(l => ({dx: l.dx * sq, dy: l.dy * sq, ms: l.ms})), rect}))
                .catch(() => {});
        } catch (e) { /* orphaned content script: nothing to drift */ }
    }, plan.startMs);
    return () => clearTimeout(timer);
}
