// The end of a game on the site's page: Grind Mode starts the next one, Accept Rematch takes the opponent's
// offer, doGameAction presses resign or draw for the panel. A page script: it shares one scope with
// content-script.js, whose boot starts the timer.

// --- GRIND MODE ------------------------------------------------------------------------------
// When a game ends on Lichess or Chess.com, click the button that starts the next one. Opt-in, and
// only with Autoplay on. A rematch is never clicked here (Accept Rematch handles offers). Every
// failure is silent: if the button is not where it was, the game simply stays finished.
const GRIND_POLL_MS = 1000;
let grindTimer = null;      // the countdown to the click, so it can be called off
let grindSeenFollowUp = false;
// The latch above held for good when the click was lost (or nothing was found to click) and the end box
// stayed: the run sat on a finished game. A working click clears the box within GRIND_VERIFY_MS, so a box
// still there this long after the attempt is pressed for again, GRIND_REARMS times at most per box.
const GRIND_REARM_MS = 20000;
const GRIND_REARMS = 2;
let grindRearm = {box: null, n: 0};
function grindRearmLater() {
    const box = GRIND_SITES[site]?.box();
    if (!box) return;
    if (grindRearm.box !== box) grindRearm = {box, n: 0};
    if (grindRearm.n >= GRIND_REARMS) return;
    grindRearm.n++;
    setTimeout(() => {
        if (grindTimer || GRIND_SITES[site]?.box() !== box) return;   // counting down again, or moved on
        console.debug('Mephisto: grind -- the end box is still there, trying again');
        grindSeenFollowUp = false;
    }, GRIND_REARM_MS);
}

// A site control that is on screen and enabled.
const usableControl = (e) => e && e.offsetParent !== null && !e.disabled
    && (e.checkVisibility?.({checkOpacity: true, checkVisibilityCSS: true}) ?? true);

// Where a finished game puts the control that starts the next one, per site.
// Lichess (captured from a game against a person; an engine game never renders it): `.follow-up`
// holds `button.fbt.new-opponent`. The analysis link carries no class, only the game id in its href,
// and matching on the word "analysis" let it be clicked once in a live test.
// Chess.com: the game-over modal's buttons carry only utility classes (see pick below).
const GRIND_SITES = {
    lichess: {
        box: () => document.querySelector('.follow-up'),
        pick: (box) => {
            const named = [...box.querySelectorAll('.new-opponent')].find(usableControl);
            if (named) return named;
            const cls = (e) => (e.className || '').toString().toLowerCase();
            const href = (e) => (e.getAttribute?.('href') || '').toLowerCase();
            const gameId = (location.pathname.split('/')[1] || '').toLowerCase().slice(0, 8);
            const backIntoThisGame = (e) => {
                const h = href(e);
                if (!h) return false;
                return /\/analysis/.test(h) || (gameId.length >= 8 && h.includes(gameId));
            };
            const candidates = [...box.querySelectorAll('button, a')].filter(usableControl)
                .filter(e => !/analys/.test(cls(e)) && !backIntoThisGame(e))
                .filter(e => !/rematch/.test(cls(e)))
                .filter(e => !/\/study|\/download|\.pgn|\/tv|\/training/.test(href(e)));
            return candidates.find(e => (e.tagName || '').toUpperCase() === 'BUTTON')
                || candidates.find(e => /^\/(\?|$)/.test(href(e)))
                || null;
        },
    },
    chesscom: {
        // the variants boards keep the modal hidden in the page from the start: see ccGameEnded
        box: () => isChesscomVariants() && !ccGameEnded() ? null
            : document.querySelector('[class*="game-over-modal"], [class*="board-modal-container"]'),
        pick: (box) => {
            // the label span carries `new-game-buttons-label`, language-independent (captured from a
            // finished online game: <span class="cc-button-one-line new-game-buttons-label">New 1 min</span>)
            const labelled = [...box.querySelectorAll('.new-game-buttons-label')]
                .map(s => s.closest('button')).find(usableControl);
            if (labelled) return labelled;
            // fallback: the time control in the label. Digits and "min" survive translation where
            // "New" does not, and Game Review, Rematch and New Bot carry no time control.
            const text = (e) => `${e.getAttribute?.('aria-label') || ''} ${e.textContent || ''}`.trim();
            const TC = /\b\d+\s*(min|sec|hour|hr|std|min\.)\b|\b\d+\s*[|+]\s*\d+\b/i;
            return [...box.querySelectorAll('button')].filter(usableControl).find(b => TC.test(text(b))) || null;
        },
    },
};

function grindNewGameButton() {
    const rules = GRIND_SITES[site];
    if (!rules) return null;
    const box = rules.box();
    if (!box) return null;
    try { return rules.pick(box); } catch (e) { return null; }   // silent, like everything else here
}

function grindCancel(why) {
    if (!grindTimer) return;
    clearTimeout(grindTimer);
    grindTimer = null;
    console.debug('Mephisto: grind cancelled --', why);
}

// A trusted click first, then a CHECK: a coordinate click can be taken by whatever is over that
// point (our panel, a toast, a cookie bar). If the game is still finished a moment later, click the
// element itself: an ordinary site button, so nothing depends on the click being trusted. The moment
// is timed from the worker's REPLY, as pressControl does: timed from the send, a worker slow under
// load (1.4-1.6 s) pressed AFTER the fallback, on whatever had replaced the button.
const GRIND_VERIFY_MS = 800;
// Would a click at (x, y) land on `el`? Our panel covers lichess's end-of-game row at common window
// sizes, so a trusted click there pressed a PANEL control. Anything unreadable counts as covered.
function clickLandsOn(el, x, y) {
    try { const hit = document.elementFromPoint(x, y); return !!hit && (hit === el || el.contains(hit)); }
    catch (e) { return false; }
}
// One trusted press at CSS (x, y) for a game-end control; `done(ok)` once it settled. With the Python
// backend on it goes the way a move does: a raw cdpClick attached the debugger at game end (the infobar
// that backend exists to avoid) and clicked a point measured before that infobar shrank the page.
function trustedPress(x, y, done) {
    if (useBackend()) {
        let sent;
        try {
            const [sx, sy] = toClickXY(x, y);
            sent = sendToPanel({click: true, x: sx, y: sy, travelMs: 0, sentAt: Date.now(), backend: true});
        } catch (e) { done(false); return; }
        Promise.resolve(sent).then(backendRefused).then(() => done(true), () => done(false));
        return;
    }
    try {
        chrome.runtime.sendMessage({cdpClick: true, x, y, travelMs: 0},
            (res) => { void chrome.runtime.lastError; done(!!res?.ok); });
    } catch (e) { done(false); }
}
function grindClick(el) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const verify = () => setTimeout(() => {
        if (!GRIND_SITES[site]?.box()) return;   // it worked; the game is on its way
        try { el.click(); } catch (e) { /* silent by design */ }
    }, GRIND_VERIFY_MS);
    // covered: no coordinate click at all; the check clicks the element itself
    if (!clickLandsOn(el, x, y)) { verify(); return; }
    trustedPress(x, y, verify);
}

// ---- RESIGNING AND OFFERING A DRAW -------------------------------------------------------------
// The panel decides; this half presses the button, looks for the confirm, and presses that. Every
// failure is silent, like Grind Mode. Ceiling: class and label matches, which a redesign will break;
// upgrade path: capture the real markup and match its one meaningful hook, as Grind Mode did.
const END_ACTION_GAP_MS = 5000;   // never twice in a breath, whatever arrives from the panel
// Per kind: one shared stamp let a draw offer swallow a resign within 5 s, and the panel then
// withheld every move. A resign waits only for an earlier resign; a draw waits for either.
const endActionAt = {resign: 0, draw: 0};

// chess.com hangs its in-game controls off utility classes, so the class fragment is tried first
// (it survives translation) and the visible label second (it does not, hence the alternatives).
// Whole class words and whole label words only: a bare "draw" substring also matched a tournament's
// Withdraw button or a "drawer" panel, and the confirm poll then confirmed leaving the event.
function ccGameControl(labelRe, cls) {
    const named = (e) => (e.getAttribute('class') || '').toLowerCase().split(/[\s_-]+/).includes(cls);
    const byClass = [...document.querySelectorAll(`[class*="${cls}"]`)].filter(named)
        .flatMap((e) => (e.tagName || '').toUpperCase() === 'BUTTON' ? [e] : [...e.querySelectorAll('button')])
        .find(usableControl);
    if (byClass) return byClass;
    const text = (e) => `${e.getAttribute('aria-label') || ''} ${e.getAttribute('title') || ''} ${e.textContent || ''}`;
    return [...document.querySelectorAll('button')].filter(usableControl).find((b) => labelRe.test(text(b))) || null;
}

const END_ACTION_SITES = {
    lichess: {
        // the in-game control row; clicking resign or draw replaces it with a yes/no pair (the confirm)
        resign: () => document.querySelector('.rcontrols button.resign, .ricons button.resign, button.fbt.resign'),
        draw: () => document.querySelector('.rcontrols button.draw-yes, .ricons button.draw-yes, button.fbt.draw-yes'),
        confirm: () => document.querySelector('.act-confirm .yes, .rcontrols .yes, button.yes.fbt'),
    },
    chesscom: {
        resign: () => ccGameControl(/resign|aufgeben|abandonar|rendirse|abandonner/i, 'resign'),
        draw: () => ccGameControl(/\b(draw|remis|tablas|nulle|patta)\b/i, 'draw'),
        // any modal's primary button, so never once the game is over: a draw a bot accepts at once
        // brings the game-over modal inside the poll, and its Game Review button was pressed
        confirm: () => ccGameEnded() ? null
            : [...document.querySelectorAll(['[class*="modal"]', '[class*="popover"]']
                .flatMap(box => CC_PRIMARY.map(c => `${box} ${c}`)).join(', '))].find(usableControl) || null,
    },
};

// ONE press: a trusted click when the centre of `el` is on `el` itself, falling back to el.click()
// only when the worker (or the Python backend) reports the click failed; when covered (our panel
// sits over lichess's control row) el.click() directly. Clicking again because the control was
// "still there" double-clicked a control that stays mounted behind its own confirm, closing the
// confirm or offering twice.
// `landed` runs once the press has happened, so a caller times what it opens from then.
function pressControl(el, landed = () => {}) {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const direct = () => {
        if (!document.contains(el)) return;          // gone already: nothing left to press
        try { el.click(); } catch (e) { /* silent by design */ }
    };
    if (!r.width || !r.height || !clickLandsOn(el, x, y)) { direct(); landed(); return; }   // covered
    trustedPress(x, y, (ok) => {
        if (!ok) direct();                           // refused, failed, or no worker: the click never happened
        landed();
    });
}

// The panel withholds the move once it resigns, so a resign that did not happen is reported and the
// same position pushed again, or the game sat unmoved until the clock ran out. A draw needs none of this.
const RESIGN_CHECK_MS = 4000;
// The confirm is polled for 1.5 s after the first press LANDS: the worker can take 1.4-1.6 s under
// load (+450 ms on a first attach), so one look 900 ms after SENDING missed it. That leaves the
// confirm press its own worker time inside RESIGN_CHECK_MS.
const CONFIRM_POLL_MS = 150, CONFIRM_TRIES = 10;
// reason: 'not-found' (no rules or no control) or 'no-effect' (pressed, the game went on)
function resignFailed(reason = 'not-found') {
    try { sendToPanel({gameActionFailed: 'resign', reason}); } catch (e) { /* panel not booted */ }
    repushAsResume();
}
function doGameAction(kind) {
    const rules = END_ACTION_SITES[site];
    if (kind === 'resign' && !rules) { resignFailed(); return; }
    if (!rules || (kind !== 'resign' && kind !== 'draw')) return;
    const since = kind === 'resign' ? endActionAt.resign : Math.max(endActionAt.resign, endActionAt.draw);
    if (Date.now() - since < END_ACTION_GAP_MS) return;   // one press, not a stutter
    endActionAt[kind] = Date.now();
    const btn = rules[kind]();
    if (!btn) {
        bgLogAlways(`game action: no ${kind} control on this page`, {site});
        if (kind === 'resign') resignFailed();
        return;
    }
    bgLogAlways(`game action: ${kind}`, {site});
    pressControl(btn, () => {
        // the confirm exists only after the first press landed; a site that does not ask has none
        let tries = 0;
        const look = () => {
            const yes = rules.confirm();
            if (yes) pressControl(yes);
            else if (++tries < CONFIRM_TRIES) setTimeout(look, CONFIRM_POLL_MS);
        };
        setTimeout(look, CONFIRM_POLL_MS);
        // a resign button still there means nothing happened; timed from the landed press. So does a confirm
        // still open: lichess swaps the button for its yes/no pair, so a lost confirm press hid the button
        // and the panel withheld every move until the clock ran out.
        // (lichess only: chess.com's confirm is any modal's primary button, and its resign button stays anyway)
        if (kind === 'resign') setTimeout(() => { if (rules.resign() || (site === 'lichess' && rules.confirm())) resignFailed('no-effect'); }, RESIGN_CHECK_MS);
    });
}

// GRIND LIMITS: so many games in a run, so many a day, and nobody at the computer (each 0 = off). Extension
// storage, so every site and tab counts together; an object, which Export leaves out of the settings file.
const GRIND_GAMES_KEY = 'grind_games';
const GRIND_RUN_GAP_MS = 6 * 3600 * 1000;   // a longer break starts a new run
const GRIND_HELD_MS = 5000;                 // a held run looks again: a limit raised, a new day, you are back
let grindWasOff = false;                    // switched off and on again: a new run
let grindCounted = false;                   // this page's finished game is in the count
let grindLiveSince = Date.now();            // when the game on this page began: the page load, or the last end box going away
let grindSawLive = false;                   // a game was seen running here
let grindRunHeld = 0;                       // the run this page was held at: a new run in another tab does not release it
let grindHeldWhy = null;                    // the hold last logged: a night of re-checks is one log line
let grindCounting = Promise.resolve();
const grindLimited = () => !!(config.grind_max_games || config.grind_max_day || config.grind_idle_min);
async function grindGames() {
    const g = (await chrome.storage.local.get(GRIND_GAMES_KEY))[GRIND_GAMES_KEY] || {}, day = new Date().toDateString();
    return {run: 0, at: 0, full: 0, ids: [], ...g, day, today: g.day === day ? g.today : 0};
}
// Counts the finished game on this page once, a reload of its page included. A run is counted only under its
// limit, so a limit set in the middle of an evening starts at 0. A full run (`full`: since when) ends with a
// game that began after it was full, one you started: a game another tab was still playing is part of it.
function grindCountGame() {
    const id = (site === 'lichess' ? /^\/(\w{8})/ : /\/(\d{5,})/).exec(location.pathname)?.[1] || null;
    const fresh = grindWasOff, counted = grindCounted || (id === null && !grindSawLive), since = grindLiveSince;
    grindCounted = true;
    grindWasOff = false;
    if (fresh) grindRunHeld = 0;
    grindCounting = grindCounting.then(async () => {
        const g = await grindGames(), max = config.grind_max_games, seen = counted || g.ids.includes(id);
        if (seen && !fresh) return;
        if (g.run < max) g.full = 0;   // the limit was raised: the same run goes on
        if (fresh || !max || (g.full && since > g.full) || Date.now() - g.at > GRIND_RUN_GAP_MS) g.run = g.full = 0;
        if (!seen) { g.today++; if (max) g.run++; if (id) g.ids = [...g.ids, id].slice(-20); }
        if (max && g.run >= max) g.full ||= Date.now();
        await chrome.storage.local.set({[GRIND_GAMES_KEY]: {...g, at: Date.now()}});
    }).catch(() => { /* extension reloaded: nothing is counted, nothing is started */ });
}
// Which limit keeps the next game from starting: {why: 'run' | 'day' | 'away', n}, or null.
async function grindHeldBy() {
    try {
        await grindCounting;
        const {grind_max_games: max, grind_max_day: maxDay, grind_idle_min: idle} = config, g = await grindGames();
        if (maxDay && g.today >= maxDay) return {why: 'day', n: g.today};
        if (max && Math.max(g.run, grindRunHeld) >= max) {
            grindRunHeld = Math.max(g.run, grindRunHeld);
            return {why: 'run', n: grindRunHeld};
        }
        if (!idle) return null;
        const {state} = await chrome.runtime.sendMessage({idleSeconds: idle * 60});
        return state === 'active' ? null : {why: 'away'};
    } catch (e) { return {why: 'away'}; }   // unread: a limit that was asked for holds
}
// `ms`: how long the panel keeps saying so, until the next look
function grindSayHeld(held, ms) {
    if (held.why !== grindHeldWhy) bgLogAlways('grind: the next game is held', held);
    grindHeldWhy = held.why;
    try { sendToPanel({grindHeld: {...held, ms}}); } catch (e) { /* panel not booted */ }
}

function grindTick() {
    if (config && !config.grind_mode) grindWasOff = true;
    const stop = (!panelRunning() || !GRIND_SITES[site] || !config || !config.grind_mode || !config.autoplay) ? 'mode off'
        // the countdown starts over, in full, when you are back
        : heldWhileAway() ? 'the tab is inactive and Background Play is off'
        // back in a game (or never finished one): reset and wait
        : !GRIND_SITES[site].box() ? 'the game is not over' : null;
    if (stop) {
        grindCancel(stop);
        grindSeenFollowUp = false;
        if (!GRIND_SITES[site]?.box()) {   // a game is running
            if (grindCounted) grindLiveSince = Date.now();
            if (grindHeldWhy) sendToPanel({grindHeld: {}});   // what it said is over
            grindSawLive = true;
            grindCounted = false;
            grindHeldWhy = null;
            grindRunHeld = 0;
        }
        return;
    }
    if (grindSeenFollowUp) return;    // already counting down for THIS game
    grindSeenFollowUp = true;
    grindCountGame();
    // the delay is the window in which you can stop the next game (close the panel or tab, leave, switch off)
    const wait = Math.max(0, Math.min(600, Number(config.grind_delay) || 0)) * 1000;
    console.debug(`Mephisto: grind -- next game in ${wait / 1000}s`);
    const mine = grindTimer = setTimeout(async () => {
        let held = null;
        if (grindLimited()) {
            held = await grindHeldBy();
            if (grindTimer !== mine) return;   // called off while we asked
        }
        grindTimer = null;
        if (!panelRunning() || !config.grind_mode || !config.autoplay) return;   // switched off while we waited
        if (heldWhileAway()) { grindSeenFollowUp = false; return; }   // tabbed away while we waited
        // The opponent asked first: that is the next game. Re-armed, because an offer withdrawn before
        // Accept Rematch's pause ran out left grind waiting on a box nobody would click.
        if (config.accept_rematch && rematchOffer()) { grindSeenFollowUp = false; return; }
        if (held) {
            grindSayHeld(held, wait + 2 * GRIND_HELD_MS);
            setTimeout(() => { if (!grindTimer) grindSeenFollowUp = false; }, GRIND_HELD_MS);
            return;
        }
        const btn = grindNewGameButton();
        grindRearmLater();
        if (!btn) return console.debug('Mephisto: grind found nothing to click');
        console.debug('Mephisto: grind clicking', (btn.textContent || '').trim().slice(0, 30));
        grindClick(btn);
    }, wait);
}

// --- ACCEPT A REMATCH ------------------------------------------------------------------------
// Lichess only, opt-in, gated on Autoplay; takes the opponent's offer after a short pause. Captured
// live: the offer turns our rematch button into `button.fbt.rematch.glowing`, and `glowing` is there
// only while THEIR offer stands, so our own offer is never clicked back off. Chess.com's prompt has
// not been seen from a logged-in game. Wins over Grind Mode; every failure is silent.
const REMATCH_SITES = {lichess: () => document.querySelector('.follow-up button.rematch.glowing')};
const REMATCH_PAUSE_MS = [1200, 2800];   // read the result, then click: never the instant a bot would
const REMATCH_VERIFY_MS = 1500;          // the new game's redirect comes well inside this
const REMATCH_REARM_MS = 6000;           // after the check: a started rematch has long since navigated away
let rematchTimer = null;

function rematchOffer() {
    const find = REMATCH_SITES[site];
    if (!find) return null;
    try {
        const b = find();
        return (b && b.offsetParent !== null && !b.disabled) ? b : null;
    } catch (e) { return null; }
}

function rematchTick() {
    if (!panelRunning() || !config || !config.accept_rematch || !config.autoplay || heldWhileAway()) {
        if (rematchTimer) { clearTimeout(rematchTimer); rematchTimer = null; }
        return;
    }
    if (rematchTimer || !rematchOffer()) return;
    const [lo, hi] = REMATCH_PAUSE_MS;
    const mine = rematchTimer = setTimeout(async () => {
        // a rematch is a next game too: Grind Mode's limits hold it
        let held = null;
        if (config?.grind_mode && grindLimited()) {
            held = await grindHeldBy();
            if (rematchTimer !== mine) return;
        }
        rematchTimer = null;
        if (!panelRunning() || !config.accept_rematch || !config.autoplay) return;   // switched off while we waited
        if (heldWhileAway()) return;                               // tabbed away: the next poll re-arms
        const btn = rematchOffer();
        if (!btn) return;                                          // withdrawn while we waited
        if (held) { grindSayHeld(held, 2 * GRIND_HELD_MS); return; }
        grindCancel('the opponent offered a rematch');
        bgLogAlways('rematch: accepting the opponent\'s offer', {site});
        const r = btn.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        // only while the offer still glows: a click on a rematch already accepted reads as our own offer.
        // Timed from the worker's reply (see GRIND_VERIFY_MS): from the send, a slow worker's trusted
        // click landed after this fallback had already accepted.
        const verify = () => setTimeout(() => {
            if (document.contains(btn) && btn.classList.contains('glowing')) try { btn.click(); } catch (e) { /* silent */ }
            // The grind countdown this cancelled is owed again if the rematch did not start (an offer
            // withdrawn as we clicked). Not at once: the press above may still be redirecting, and a
            // rematch that starts navigates away and takes this timer with it.
            setTimeout(() => { grindSeenFollowUp = false; }, REMATCH_REARM_MS);
        }, REMATCH_VERIFY_MS);
        // covered by our panel: no coordinate click; the still-glowing check presses it
        if (!clickLandsOn(btn, x, y)) { verify(); return; }
        trustedPress(x, y, verify);
    }, lo + Math.random() * (hi - lo));
}
