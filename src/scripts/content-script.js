// The page side of the extension: its start, the settings, the panel's messages, the hotkeys and the loop that sends each
// new position to the panel. The page scripts before it in manifest.json do the rest, a subject each; all of them share
// one scope, and each writes only its own variables.

let site; // the site that the content-script was loaded on (lichess, chess.com, blitztactics.com)
let config; // configuration pulled from popup
let deferredWhileHidden = false; // an autoplay/premove was held because the tab wasn't focused/visible

// Background-play tracing: quiet while the tab is active. Forwarded to the service worker, whose
// console is in a separate window: DevTools on the tab would disable the throttling being traced.
function bgLog(...args) {
    // Verbose logging wins over every gate; Premove keeps the trace live in the foreground, because
    // the move-guard decisions it logs are foreground symptoms.
    if (config?.verbose_log) return bgLogAlways(...args);
    if (tabActive() && !config?.premove) return;
    bgLogAlways(...args);
}

// The same trace without the foreground gate, for the four-player lane (one search per move).
function bgLogAlways(...args) {
    console.log('[Mephisto/bg]', ...args);
    try {
        chrome.runtime.sendMessage({bgTrace: {from: 'content', args: args.map(bgSafe)}}, () => void chrome.runtime.lastError);
    } catch (e) { /* orphaned content-script */ }
}

// Messages are JSON-serialized, so anything unserializable would throw away the whole line.
function bgSafe(v) {
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) return v;
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return String(v); }
}

// Active = the visible tab AND the window has focus (focus inside our panel iframe still counts).
function tabActive() {
    return document.visibilityState === 'visible' && document.hasFocus();
}

// When the tab becomes active again after a move was held, re-push the unchanged position as a resume,
// which bypasses both dedupes (ours on lastPushKey, the popup's on last_eval.fen).
let resumePush = false; // next push is a resume: both dedupes must be bypassed for it
function repushAsResume(push = schedulePush) {
    lastPushKey = lastDisplayKey = null;
    resumePush = true;
    push();
}
// A click Chrome REFUSED (the debugger would not attach) used to end the move for good: "refused on every
// retry" holds for a policy, but not for a frame that goes away, DevTools closing or a tab that settles.
// So the same board is asked again, slowly: 10, 30, then every 60 s, REFUSED_RETRY_MAX times at most (a
// policy that never lifts would cost a search a minute for good); the panel shows the reason meanwhile.
const REFUSED_RETRY_MS = [10000, 30000, 60000];
const REFUSED_RETRY_MAX = 10;
let refusedRetry = {key: null, n: 0, timer: null};
function repushAfterRefusal() {
    const key = lastPushKey;
    if (refusedRetry.key !== key) refusedRetry = {key, n: 0, timer: null};
    clearTimeout(refusedRetry.timer);
    if (refusedRetry.n >= REFUSED_RETRY_MAX) return console.warn('Mephisto: the click is still refused -- no more retries on this board');
    const wait = REFUSED_RETRY_MS[Math.min(refusedRetry.n++, REFUSED_RETRY_MS.length - 1)];
    refusedRetry.timer = setTimeout(() => {
        refusedRetry.timer = null;
        // the board moved on: its own push asks. A key read as null (an earlier resume mid-move) cannot
        // tell, so it asks: a resume of a new board is only a search.
        if (!moving && (key === null || lastPushKey === key)) repushAsResume();
    }, wait);
}
const holdForReturn = () => { deferredWhileHidden = true; };   // resumeIfDeferred asks for the move again
function resumeIfDeferred() {
    if (deferredWhileHidden && tabActive()) {
        deferredWhileHidden = false;
        repushAsResume();
    }
}
document.addEventListener('visibilitychange', resumeIfDeferred);
window.addEventListener('focus', resumeIfDeferred);
// Auto-Next held while away: a finished puzzle makes no further mutation, so coming back is the trigger.
const advanceOnReturn = () => { if (tabActive()) try { maybeAdvancePuzzle(); } catch (e) { /* never break the page */ } };
document.addEventListener('visibilitychange', advanceOnReturn);
window.addEventListener('focus', advanceOnReturn);

// The panel's box and the custom-start cache, per site, in extension storage (not the site's
// localStorage, which the site can read). Loaded once: the panel build and the start hunt wait for it.
const SITE_KEYS = {box: 'site.box.' + location.hostname, cache: 'site.cache.' + location.hostname};
const SITE_LEGACY = {box: 'ui.pnl.box', cache: 'ui.sp.cache'};
let siteValues = null, siteValuesLoad = null;
function loadSiteValues() {
    return siteValuesLoad ||= (async () => {
        let got = {};
        try { got = await chrome.storage.local.get(Object.values(SITE_KEYS)); } catch (e) { /* defaults */ }
        const out = {};
        for (const [name, key] of Object.entries(SITE_KEYS)) {
            out[name] = got[key] ?? null;
            try {
                const old = localStorage.getItem(SITE_LEGACY[name]);
                if (old === null) continue;
                localStorage.removeItem(SITE_LEGACY[name]);
                if (out[name] === null) {
                    out[name] = JSON.parse(old);
                    chrome.storage.local.set({[key]: out[name]}).catch(() => {});
                }
            } catch (e) { /* junk, or storage blocked: start from nothing */ }
        }
        return (siteValues = out);
    })();
}
function saveSiteValue(name, value) {
    if (siteValues) siteValues[name] = value;
    try { chrome.storage.local.set({[SITE_KEYS[name]]: value}).catch(() => {}); } catch (e) { /* extension reloaded */ }
}

const MEPHISTO_BUILD = (() => {
    try { return chrome.runtime.getManifest().version; } catch (e) { return '?'; }
})();
// BOOT. Everything downstream needs `site`. Not `window.onload` alone: it never fires for a content
// script injected into an already-loaded page (an extension reload with a game open).
const bootContentScript = () => {
    console.log(`content-script build ${MEPHISTO_BUILD}`); // debranded: no product name in the page console
    const siteMap = {
        'lichess.org': 'lichess',
        'www.chess.com': 'chesscom',
        'blitztactics.com': 'blitztactics',
        'taketaketake.com': 'taketaketake',
        'www.taketaketake.com': 'taketaketake',
        'tactics.chessbase.com': 'chessbase'
    };
    site = siteMap[window.location.hostname];
    pullConfig();
    // On a site with no scraper the panel runs in manual mode; everything below is scraper-only.
    if (!site) return;
    determineStartPosition();
    // one timer, and only where a game's end can be clicked on; Grind Mode looks first, a rematch calls it off
    if (GRIND_SITES[site]) setInterval(() => { grindTick(); rematchTick(); }, GRIND_POLL_MS);
    // Reopen the panel if this tab had it open: lichess loads a new page for every game and rematch.
    try {
        chrome.runtime.sendMessage({panelWasOpen: true, askedAt: Date.now()}, (r) => {   // the time is for the startup record
            if (chrome.runtime.lastError || !r?.open || overlayEl(PANEL_OVERLAY_ID)) return;
            toggleOverlay();
        });
    } catch (e) { /* worker asleep: the toolbar click still works */ }
};

// Already loaded -> boot on the next task: boot needs things defined further down this file
// (self.MephistoContent), which onload would also have waited for.
if (document.readyState === 'complete') setTimeout(bootContentScript, 0);
else window.addEventListener('load', bootContentScript);

// A panel poll for the position. While moving or
// unconfigured the DOM is transient, so the answer is 'no' and the next push or poll picks it up.
function answerPositionPoll() {
    const ready = !moving && config, res = ready ? scrapeTimed() : 'no';
    try {
        // which page this is goes on the poll only: the panel switches engines on it
        sendToPanel(positionMessage(res, ready ? getOrientation() : undefined,
            {puzzlePage: isPuzzlePage(), fourPCPage: is4PC(), trapDoorPage: site ? isTrapDoor() : null}));
    } catch (e) { /* orphaned content script */ }
}

// The panel's settings arrive (on open, and after every change).
function adoptPanelConfig(response) {
    // A COPY: in-page, `response.config` IS the panel's own object, and nothing written here may reach its settings
    config = {...response.config};
    if (config.python_autoplay_backend) refreshPageZoom();   // before its first click
    applyHideOpponent(!!config.hide_opponent); // follows the setting on every config push
    syncUserArrowWatch();                      // Evals on Your Arrows, likewise
    maybeCheckStreamer();   // opt-in; one lookup per opponent, skipped entirely when off
    // config in hand = we can scrape; sync the panel now, not on the next mutation or poll
    startPositionObserver();
    lastPushKey = lastDisplayKey = null; // config may change how we scrape (variant) -> never dedupe across configs
    // A move held because the tab was away is released by switching Background Play on as well: only a
    // return to the tab released it, so a tab left hidden sat on its turn. A resume, past the panel's dedupe.
    if (deferredWhileHidden && config.background_play) { deferredWhileHidden = false; resumePush = true; }
    schedulePush();
}

function handleExtensionMessage(response, sender, sendResponse) {
    if (response.toggleOverlay) return void toggleOverlay();
    // sent to every tab when the user switches to toolbar-popup mode
    if (response.closeOverlay) return void closePanel();
    if (response.dragSelect) return void startDragSelect();
    // the panel decided this game is over (Auto Resign / Auto Draw)
    if (response.gameAction) return void doGameAction(response.gameAction);
    if (response.detectVariant) return void sendResponse(variantFacts());
    // the worker is about to press a click under the panel: see withPanelClickThrough
    if (response.panelThrough) {
        const arm = pressThroughArms.get(response.panelThrough);
        if (arm) arm();
        return void sendResponse({armed: !!arm});
    }
    // the toolbar popup is an extension page, where self.puzzleCaptureFor does not exist
    if (response.puzzleCaptureFor) return void sendResponse(puzzleCaptureFor(response.puzzleCaptureFor));
    // Copy Diagnostics from the toolbar popup: the page-side fields only this world can fill
    if (response.diagContext) {
        let content;
        try { content = self.MephistoContent.status(); } catch (e) { content = 'status threw: ' + (e && e.message); }
        sendResponse({site: site || '', path: location.pathname, content});
        return;
    }
    if (response.queryfen) return void answerPositionPoll();
    if (moving) {
        // Break a stale latch here rather than on a timer that may be throttled, but only once this
        // move's own budget has elapsed, so a long humanize think is never cut off.
        if (movingSince && Date.now() - movingSince > movingBudget) {
            console.warn(`Mephisto: clearing a stuck move guard after ` +
                `${Math.round((Date.now() - movingSince) / 1000)}s (budget ${Math.round(movingBudget / 1000)}s)`);
            endMoving();
        } else if (response.automove && response.verify && movingSpeculative) {
            // A blind premove is in flight and the real move for the current position arrived:
            // supersede the guess. Its clicks are already queued at the site, and this move starts
            // with its own `deselect`.
            bgLog('superseding an in-flight blind premove with the real move', {move: response.move});
        } else if (response.automove || response.premoves) {
            (response.fourpc ? bgLogAlways : bgLog)('DROPPED: a previous move is still in progress (moving=true)');
            return;
        }
        // Anything else (arrows, eval bar) falls through: the guard only stops overlapping click sessions.
    }
    if (response.automove) {
        playAutomove(response);
    } else if (response.pushConfig) {
        adoptPanelConfig(response);
    } else if (response.drawHint) {
        response.arrows?.length ? showLayer('hint', response) : clearLayer('hint');
    } else if (response.clearHint) {
        clearLayer('hint');
    } else if (response.drawUserArrows) {
        response.items?.length ? showLayer('userArrows', response) : clearLayer('userArrows');
    } else if (response.drawMoveClass) {
        showLayer('moveClass', response);
    } else if (response.clearMoveClass) {
        clearLayer('moveClass');
    } else if (response.panelStyle) {
        setPanelStyle(response.panelStyle);
    } else if (response.panelStyleRead) {
        // the panel asks for its Opacity / Dock rows when it opens, since they do not live in its config
        return {opacity: panelOpacity, dock: panelDock};
    } else if (response.drawEvalBar) {
        showLayer('evalBar', response);
    } else if (response.clearEvalBar) {
        clearLayer('evalBar');
    } else if (response.oppAlert) {
        showOppAlert(response.label, response.drop, response.san, response.uci);
    } else if (response.consoleMessage) {
        console.log(response.consoleMessage);
        // also to the worker console, ungated: bgLog's foreground gate would hide a panel diagnostic
        try {
            chrome.runtime.sendMessage({bgTrace: {from: 'panel', args: [String(response.consoleMessage)]}},
                () => void chrome.runtime.lastError);
        } catch (e) { /* orphaned content-script */ }
    }
}
chrome.runtime.onMessage.addListener(handleExtensionMessage); // background + toolbar-popup traffic
// The in-page panel is popup.js running in THIS isolated world, so it talks to us by direct call.
self.MephistoContent = {
    handle: (msg) => handleExtensionMessage(msg, {}, () => {}),
    // Every scrape answers 'no' in silence without config; this separates that from a page with no board.
    status: () => [
        `config=${config ? 'yes' : 'NO -- nothing can be scraped without it'}`,
        `site=${site || 'UNSET'}`,
        `observer=${positionObserver ? 'on' : 'off'}`,
        `board=${(() => { try { return getBoard() ? 'found' : 'not found'; } catch (e) { return 'threw'; } })()}`,
        `moving=${moving ? 'yes' : 'no'}`,
        clockStatus(),
        // "off" vs "on but nothing captured" (the site changed its payload)
        `puzzleProbe=${puzSid ? 'connected' : 'never announced'}`,
        `puzzleCaptures=${puzzleCaptures.size} seen=${puzzleSeen} unread=${puzzleUnread} rejected=${puzzleRejected}`,
        puzzleSample ? `puzzleLast=${puzzleSample}` : null,
        config?.direct_moves ? `directMoves=${mvSid ? 'connected' : 'never announced'}` : null,
        // a site dialog over the board takes every click and nothing lands, with no error anywhere
        (() => { try { const c = boardCover(); return c ? `boardCovered=${c}` : null; } catch (e) { return null; } })(),
        lastScrapeFail ? `lastScrapeFail=${lastScrapeFail}` : null,
        // what the last move's clicks were meant to be: a wrong answer and misplaced clicks need
        // opposite fixes. Here, not in the trace, because bgLog is quiet while the tab is focused.
        lastAimed ? `lastAimed=${lastAimed}` : null,
        missedMoves.n ? `missed=${missedMoves.n} (last ${missedMoves.last})` : null,
        // asked vs drawn: the gap is the coalescing
        `overlay=${overlayDraws}/${overlayMsgs} drawn/asked`,
        `scrape=${scrapeCount} avg ${scrapeCount ? (scrapeMs / scrapeCount).toFixed(1) : 0}ms`,
    ].filter(Boolean).join('  '),
    detectVariant: () => variantFacts(),
    // the title bar's minimize button lives out here, so its hotkey is answered here too
    toggleMinimize: () => toggleMinimizeOverlay(),
    // apply_language: the title bar's tooltips and accessible names follow a language switch
    labelBar: () => labelPanelBar(),
    // apply_compact: popup.css turns the title-bar icon, and the box takes its new height at once
    setPanelCompact: (on) => {
        overlayEl(PANEL_OVERLAY_ID)?.classList.toggle('mephisto-is-compact', on);
        resizePanelBox();
    },
    // apply_theme: the title bar and the restore badge are outside the panel's body
    setPanelDark: (dark) => setPanelDark(dark),
    // an engine/variant change rebuilds the panel (a page reload would reload the SITE)
    reopenPanel: async () => { removeOverlay(); await toggleOverlay(); },
    // the panic key and the panel's own X; a tab that closed it keeps it closed
    closePanel: () => closePanel(),
};
function closePanel() {
    // A move still in its think is called off: suspend stops the search, not this session, which then
    // clicked after Panic or the X with Humanize thinks of seconds. The bump makes it superseded at its
    // next click boundary. Here, not in removeOverlay: a rebuild (engine change, bfcache restore) is not
    // a close, and in Puzzle Mode the new panel will not resend a move it already sent. Before
    // removeOverlay, whose clearPageDraws cancels the push endMoving schedules. Not on the toolbar
    // popup's disconnect: that bubble closes on every page click.
    callOffMove();
    removeOverlay();
    endDragSelect?.();   // Panic with "Drag a box" up left its layer over the page, taking every click
    notePanelState('closed');
    // The blur is our one <style> in the page and no draw clears it: after Panic it stayed, and with
    // the observer gone a board flip left it on the wrong player. Not in removeOverlay, or a rebuild
    // (engine change) showed the name until the new panel's config push; the next open re-applies it.
    applyHideOpponent(false);
}
const variantFacts = () => ({variant: detectVariant(), href: location.href, stated: variantIsStated()});

// Hotkeys land on the GAME page, so the listener lives here and hands the action to the panel
// (do_hotkey in hotkeys.js). Bindings and the combo rule live in config-store.js.

// A held key auto-repeats (~30 keydowns/s after ~0.5 s): each repeat used to run the action again,
// so a held toggle ended in whatever state the count left it. Repeats never act; they stay swallowed
// when the first press was (a held F must not flip a lichess board), and pass on when it was not.
const hotkeyHeld = new Set();   // e.code of keys whose first press the panel swallowed
// Trusted events only: a page could press our hotkeys with made-up ones, or tell from a swallowed key that
// the panel is open.
document.addEventListener('keyup', onHotkeyUp, true);
document.addEventListener('keydown', onHotkeyDown, true);
function onHotkeyUp(e) { if (e.isTrusted) hotkeyHeld.delete(e.code || e.key); }
function onHotkeyDown(e) {
    // no in-page panel -> don't swallow the site's keys
    if (!e.isTrusted || !self.MephistoPanel?.isBooted?.()) return;
    const held = e.code || e.key;
    if (e.repeat) {
        if (hotkeyHeld.has(held)) { e.preventDefault(); e.stopPropagation(); }
        return;
    }
    hotkeyHeld.delete(held);   // a keyup lost to a focus change
    // The real target: a page's own open shadow root retargets e.target to its host, so a text box in
    // a web component read as no text field and its letters ran hotkeys. composedPath() hides a
    // closed root's insides, so for ours (and a page's closed one) the first entry is still the host.
    const t = (typeof e.composedPath === 'function' && e.composedPath()[0]) || e.target;
    if (isTextEntry(t)) return; // typing
    // A key in OUR panel is retargeted to the closed root's host, so ask the root who has focus.
    if (t === overlayHost && isTextEntry(overlayRoot?.activeElement)) return;
    const pressed = MephistoConfig.hotkeyString(e), typed = MephistoConfig.hotkeyTyped(e);
    const swallow = () => { hotkeyHeld.add(held); e.preventDefault(); e.stopPropagation(); };
    const bindings = MephistoConfig.hotkeys(), macros = MephistoConfig.hotkeyMacros();
    // The combo as typed first, then by the physical key (a Cyrillic layout types 'ф' on A, which
    // hotkeyString names 'a'): a key bound while that layout was on wins over the Latin default.
    const tries = [(k) => k && k === typed];
    if (pressed !== typed) tries.push((k) => k && k === pressed);
    for (const hit of tries) {
        for (const action in bindings) {
            if (hit(bindings[action])) {
                // swallowed only if the panel acted (Space stays a page scroll with Manual Mode off)
                if (self.MephistoPanel.hotkey(action)) swallow();
                return;
            }
        }
        // A macro presses its steps in order through the same call; it stops when a step takes the
        // panel away (panic). Swallowed if ANY step acted.
        for (const macro of macros) {
            if (!hit(macro.key)) continue;
            let acted = false;
            for (const step of macro.steps) {
                if (!self.MephistoPanel?.isBooted?.()) break;
                if (self.MephistoPanel.hotkey(step)) acted = true;
            }
            if (acted) swallow();
            return;
        }
    }
}

// Deliver to whichever panel is live: in-page by direct call (a promise a click dispatch can await),
// the toolbar popup by runtime messaging.
function sendToPanel(msg) {
    if (self.MephistoPanel?.isBooted?.()) { return self.MephistoPanel.onContentMessage(msg); }
    try { return chrome.runtime.sendMessage(msg); } catch (e) { /* orphaned content-script after a reload */ }
}

// `k` is antichess, where a pawn may promote to a king; no other variant's engine prints one.
const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbnk]?$/;
// a four-player square, a1 to n14 (one letter, rank 1-14), as regex source: a 4PC square is 2 OR 3 characters
const SQ4 = '[a-n](?:1[0-4]|[1-9])';

// Clear everything drawn on the page and stop scraping.
function clearPageDraws() {
    clearLayers();
    dropOverlayRoot();
    positionObserver?.disconnect(); positionObserver = null;
    clearTimeout(pushDebounce); pushDebounce = null;
}

// The toolbar popup draws here too and holds this port for its whole life, so the disconnect is the
// signal to clear what it drew, unless an open floating panel owns it. Not removeOverlay(): this
// tab's own panel copy is not the one that closed.
chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'mephisto-toolbar-popup') return;
    port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (overlayEl(PANEL_OVERLAY_ID)) return;
        clearPageDraws();
    });
});

// Asked once, as the page boots: an open toolbar popup answers when its page was reloaded. Any panel that
// starts later pushes its settings itself.
function pullConfig() {
    if (!config) sendToPanel({pullConfig: true});   // else a panel was faster than the page's load event
}

// Event-driven position pipeline: a MutationObserver pushes a scrape when the DOM changes (polling
// at 10ms meant 100 scrapes a second). The popup's {queryfen} poll stays as a >=1s fallback with the
// same response shape ({dom, orient, fenresponse}).

let positionObserver = null;
let pushDebounce = null;  // pending debounce timer id, or null
let lastPushKey = null;   // orientation|scrape of the last full (analysed) push, for dedupe
let lastDisplayKey = null; // orientation|scrape of the last displayOnly push (mid-move panel mirror)

function startPositionObserver() {
    if (positionObserver) return; // config re-pushes must not stack observers
    positionObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
            // our own UI lives in a closed shadow root; skip its light-DOM host (and any stray node of ours)
            const t = (m.target instanceof Element) ? m.target : m.target.parentElement;
            if (t && (t === overlayHost || t.closest('[id^="mephisto-"]'))) continue;
            schedulePush();
            return;
        }
    });
    positionObserver.observe(document.body, {
        subtree: true,
        childList: true,               // moves appended to the move list, pieces added/removed
        attributes: true,
        attributeFilter: ['class', 'style'], // piece moves = class/transform changes on both sites
        // characterData deliberately EXCLUDED: clock ticks are text mutations, every second, forever
    });
}

// Re-push once the board has stopped moving: the 30ms debounce is far shorter than a piece animation
// (~200ms on lichess), so a mismatch re-push read a half-moved board and looped, worst for puzzle
// database moves issued in the same tick. Bounded, for a site that animates forever.
function pushWhenSettled(tries = 12) {
    // never wait in a hidden tab: its timers are throttled to one a second, later one a minute, and
    // it paints no animation to wait for
    let moving = false;
    try { moving = !document.hidden && isAnimating(); } catch (e) { /* no board -- nothing to wait for */ }
    if (!moving || tries <= 0) { schedulePush(); return; }
    setTimeout(() => pushWhenSettled(tries - 1), 40);
}

// Everything that presses a button for you answers to this: a closed panel stops everything
// (`config` outlives it). Minimized still counts; the toolbar bubble cannot be seen from here.
function panelRunning() {
    return !!self.MephistoPanel?.isBooted?.();
}

// Background Play off holds the buttons that start the next game or puzzle too (Grind queued games it
// then refused to play). Held, not dropped: Grind and Rematch poll, Auto-Next re-checks on return.
function heldWhileAway() {
    return !!config && !config.background_play && !tabActive();
}

// One timer for the scrape after a change and for its retries: a change during a retry's wait folds into it.
function queuePush(wait) {
    pushDebounce = setTimeout(() => {
        pushDebounce = null;
        pushPosition();
        // the control row swapping is a mutation too, and often lands while our last move still animates
        try { maybeAdvancePuzzle(); } catch (e) { /* never let this break a scrape */ }
    }, wait);
}

// Debounce: one scrape 30ms after the FIRST mutation of a burst; at most ~33/s during a long burst.
function schedulePush() {
    if (pushDebounce) return;
    // a new burst gets a fresh retry budget: one spent streak (an SPA navigation with no board)
    // otherwise left every later animated move to the 1 s poll
    noScrapeRetries = 0;
    queuePush(30);
}

// A rejected scrape ('no') is usually mid-animation (~200ms on chess.com): retry quickly and boundedly
// instead of waiting up to a second for the fallback poll.
const NO_SCRAPE_RETRY_MS = 40;
const NO_SCRAPE_MAX_RETRIES = 10; // 10 x 40ms = 400ms, then let the fallback poll take over
// ...except a stuck animation: it scrapes only once ANIM_STALL_MS have passed, which the 400ms chain
// never reaches, so one last retry lands just past that threshold instead of up to 1 s later.
const NO_SCRAPE_STALL_PAD_MS = 10;
let noScrapeRetries = 0;

// No board to click on (a re-layout, a board swapped mid-move) dropped the move with nothing asking again:
// the panel dedupes the unchanged position. A resume push a little later asks. Capped per board: ChessBase
// and taketaketake read the position from the page's model while the click needs a geometry or canvas
// that can be missing, so each retry was a full search that dropped again, once a second.
const NO_BOARD_RETRY_MS = [1000, 3000, 10000];
let noBoardRetry = {key: null, n: 0};
function noBoardRepush() {
    const key = lastPushKey;
    if (noBoardRetry.key !== key) noBoardRetry = {key, n: 0};
    if (noBoardRetry.n >= NO_BOARD_RETRY_MS.length) return;
    // as after a refusal: a board that moved on has been pushed by itself, and a resume would search it twice
    setTimeout(() => { if (!moving && (key === null || lastPushKey === key)) repushAsResume(); }, NO_BOARD_RETRY_MS[noBoardRetry.n++]);
}

// A move was not played, and why: to the trace and to the panel ("it just does nothing" was the
// least actionable report). The reason goes as {key, text, vars}: the content script has no locale,
// so the panel translates it (English `text` is the fallback). A `piece` var is a letter (q/r/b/n).
function dropMove(reason, ...trace) {
    bgLogAlways(...trace);
    try { sendToPanel({moveDropped: reason}); } catch (e) { /* panel not booted */ }
}

// Timed: a scrape runs on the site's own thread (giving the engine fewer threads under load made it
// worse), and `scrape=` in the diagnostics reports the count and cost.
let scrapeCount = 0, scrapeMs = 0;
function scrapeTimed() {
    const t0 = performance.now(), res = tryScrapePosition();
    scrapeCount++;
    scrapeMs += performance.now() - t0;
    return res;
}

// what the panel is told about a position, by the 1 s poll and by a push; `more` is what only one of them sends
function positionMessage(res, orient, more) {
    return {dom: res, orient, mine: playerColor(), clocks: scrapeClocks(), fenresponse: true,
            oppRating: config?.engine === 'maia2' ? opponentRating() : null, ...more};
}

function pushPosition() {
    if (!config) return;           // no config yet -> can't scrape
    const res = scrapeTimed();
    if (res === 'no') {            // transient (animating): never push, never dedupe
        // A page without a board (a lobby, a profile): the board that appears is a change and asks again. The
        // diagnostics name the reason. ChessBase never has a board element.
        if (site !== 'chessbase' && !getBoard()) return;
        const stallWait = animStallSince ? animStallSince + ANIM_STALL_MS + NO_SCRAPE_STALL_PAD_MS - Date.now() : 0;
        const retry = noScrapeRetries < NO_SCRAPE_MAX_RETRIES || (noScrapeRetries === NO_SCRAPE_MAX_RETRIES && stallWait > 0);
        bgLog('scrape returned nothing', {why: lastScrapeFail, retry: noScrapeRetries,
            giveUp: !retry, build: MEPHISTO_BUILD});
        if (retry) {
            const wait = noScrapeRetries < NO_SCRAPE_MAX_RETRIES ? NO_SCRAPE_RETRY_MS : stallWait;
            noScrapeRetries++;
            queuePush(wait);
        }
        return;
    }
    if (noScrapeRetries) bgLog('scrape recovered', {afterRetries: noScrapeRetries});
    noScrapeRetries = 0;
    const orient = getOrientation();
    const key = `${orient}|${res}`;
    if (key === lastPushKey) return; // already delivered as a full (analysed) push -> nothing to do
    // a flip mid-game swaps which player box is the opponent's; rewritten only on a changed selector
    if (hideOppStyle) applyHideOpponent(true);
    try {
        if (moving) {
            if (wakeThink) wakeThink();   // a think in progress re-checks the board now (see thinkWait)
            // Mid-automove: mirror the position on the panel board at once, displayOnly (redraw, never
            // re-analyse). lastPushKey does not advance: the full push must still fire after `moving`.
            if (key === lastDisplayKey) return; // dedupe repeat display pushes of the same position
            lastDisplayKey = key;
            bgLog('push held back: a move is still in flight', {
                heldForMs: movingSince ? Date.now() - movingSince : 0, budget: movingBudget});
            sendToPanel(positionMessage(res, orient, {displayOnly: true}));
            return;
        }
        lastPushKey = key;
        const resume = resumePush;
        resumePush = false; // one-shot
        // the opponent's name only while Opponent Prep is on; the lookup is the worker's (oppPrepLookup)
        sendToPanel(positionMessage(res, orient, {resume, opponent: config.opp_prep ? opponentUsername() : null}));
        // every new position asks too: chess.com starts the next game with no config push
        maybeCheckStreamer();
    } catch (e) { /* orphaned content script */ }
}
