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

// the panel's own Opacity / Dock rows, stored per site (see saveOverlayBox)
function setPanelStyle(st) {
    if (Number.isFinite(st.opacity)) panelOpacity = Math.max(40, Math.min(100, st.opacity));
    const wasDock = panelDock;
    if (['free', 'left', 'right'].includes(st.dock)) panelDock = st.dock;
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    // Right to Free kept the dock's `right: 0`, so the "free" panel went on following the right
    // edge on every window resize (until a drag, or a reload, which restores it by its left).
    if (wrap && panelDock === 'free' && wasDock !== 'free') {
        wrap.style.left = `${Math.round(wrap.getBoundingClientRect().left)}px`;
        wrap.style.right = 'auto';
    }
    applyPanelStyle();
    if (wrap) saveOverlayBox(wrap);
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

// In-page overlay: the whole panel (popup.html) as a draggable floating window.

// `k` is antichess, where a pawn may promote to a king; no other variant's engine prints one.
const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbnk]?$/;
// a four-player square, a1 to n14 (one letter, rank 1-14), as regex source: a 4PC square is 2 OR 3 characters
const SQ4 = '[a-n](?:1[0-4]|[1-9])';
const PANEL_OVERLAY_ID = 'mephisto-overlay';
const RESTORE_BADGE_ID = 'mephisto-restore-badge';
const POPUP_W = 568;       // the popup page's fixed layout width (popup.css html,body)
const POPUP_H = 520;       // its height until the content is in: popup.css #left-col's floor
const OVERLAY_SCALE = 0.8; // default render scale for fresh installs; resizing the panel persists a width
const LANG_WAIT_MS = 1000; // cap on the wait for the locale table after the assets; it lands first (rig: German from the first frame, 3 of 3 opens)

// Anti-detection: every injected node lives in one CLOSED shadow root under one attribute-less host
// div, so a page cannot query, pierce or enumerate it. Lazily created once per tab.
let overlayHost = null;
let overlayRoot = null;

// Everything drawn on the board sits one level below the panel's 2147483646, or, appended later, it
// painted over a panel docked beside the board. Only the screen-select veil stays above. A site
// popover over the board (a promotion picker, a game-over modal) hides them instead: hideUnderSitePopovers.
const BOARD_OVERLAY_Z = 2147483645;

function getOverlayRoot() {
    if (overlayRoot && overlayHost && overlayHost.isConnected) return overlayRoot;
    overlayHost = document.createElement('div'); // no id / class / attributes to grep for
    // the host must not establish a containing block, so board overlays resolve against the document
    document.body.appendChild(overlayHost);
    overlayRoot = overlayHost.attachShadow({mode: 'closed'});
    // Typing in the panel stays in the panel: composed key and text events leave the closed root
    // retargeted to the host, where a site handler saw a plain div and acted (stepped lichess's board,
    // logged every character). Stopped here in the bubble phase; key-guard.js does the capture phase.
    // Keys: only while a TEXT entry has focus (a focused checkbox must not swallow the site's keys or
    // our Panic). Text events: any editable, since a checkbox or select fires `input` too.
    const root = overlayRoot;
    for (const type of ['keydown', 'keyup', 'keypress']) root.addEventListener(type, (e) => {
        if (isTextEntry(root.activeElement)) e.stopPropagation();
    });
    for (const type of ['beforeinput', 'input', 'textInput', 'paste', 'cut', 'copy',
                        'compositionstart', 'compositionupdate', 'compositionend']) root.addEventListener(type, (e) => {
        const f = root.activeElement;
        if (f && (f.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName))) e.stopPropagation();
    });
    // A toggle, button or slider clicked with the mouse kept focus, so a later Space (let through as a
    // page scroll while Manual Mode is off) flipped it: Autoplay turned off mid-game. Focus that came
    // from a pointer is dropped; a keyboard user's matches :focus-visible and stays. A select is only
    // let go on `change`: blurring it on its opening click would shut the picker.
    const dropPointerFocus = (e) => {
        const f = root.activeElement;
        if (!f || isTextEntry(f) || (f.tagName === 'SELECT' && e.type === 'click')) return;
        if (f.matches?.(':focus-visible')) return;
        f.blur?.();
    };
    root.addEventListener('click', dropPointerFocus);
    root.addEventListener('change', dropPointerFocus);
    return overlayRoot;
}

// The host div and its closed root leave the page, except while a screen-select veil is up: its own
// tear-down clears dragVeil.
function dropOverlayRoot() {
    if (dragVeil) return;
    overlayHost?.remove();
    overlayHost = overlayRoot = null;
}

// Does a key pressed here type text? A checkbox or select keeps focus after a click but takes no
// text, so the hotkeys must keep working there. A missing `type` is text.
function isTextEntry(el) {
    if (!el) return false;
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT' && /^(text|search|url|email|password|number|tel)$/i.test(el.type || 'text');
}

// look up one of our overlay nodes inside the shadow root (replaces document.getElementById)
function overlayEl(id) {
    return overlayRoot ? overlayRoot.querySelector(`#${id}`) : null;
}

// The capture-phase half of the root's stop, called from key-guard.js. A trusted event from the host
// while a panel text field has focus is stopped before the page sees it, and a non-composed copy goes
// to that field; the original keeps its default action. Untrusted events are left alone, or a page
// could drive the panel through this hand-back.
const PANEL_EVENT_FIELDS = ['view', 'detail', 'which', 'key', 'code', 'location', 'repeat', 'isComposing',
    'ctrlKey', 'shiftKey', 'altKey', 'metaKey', 'keyCode', 'charCode', 'data', 'inputType', 'dataTransfer',
    'clipboardData'];
self.MephistoPanelTextGuard = (e) => {
    if (!e.isTrusted || !overlayHost || e.target !== overlayHost) return;
    const f = overlayRoot?.activeElement;
    if (!isTextEntry(f)) return;
    e.stopImmediatePropagation();
    const init = {bubbles: e.bubbles, cancelable: e.cancelable, composed: false};
    for (const k of PANEL_EVENT_FIELDS) if (k in e) init[k] = e[k];
    let copy;
    try { copy = new e.constructor(e.type, init); } catch (_) { return; }
    f.dispatchEvent(copy);
    if (copy.defaultPrevented) e.preventDefault();
};

// Opacity and the dock edge are per site, in the same record as the geometry.
let panelOpacity = 100;     // percent; 100 = as it always was
let panelDock = 'free';     // free | left | right
// The width the user chose. A window too short or too narrow for it shows less (resizePanelBox), and it
// comes back with the room; read off the panel, the cut width was what the next drag stored.
let panelWantW = 0;
// the window listeners one open of the panel registers; removeOverlay drops them, or each reopen
// pinned a dead panel in memory
let overlayListeners = null;
// Which open of the panel is current: bumped on every close and compared after every await, so a
// click during the asset wait cannot build a second panel.
let overlayOpenGen = 0;
function saveOverlayBox(wrap) {
    const r = wrap.getBoundingClientRect();
    saveSiteValue('box', {left: Math.round(r.left), top: Math.round(r.top), width: Math.round(panelWantW),
                          opacity: panelOpacity, dock: panelDock});
}

// Apply both to the panel now: on load, on a change, and on a window resize (a docked panel follows it).
function applyPanelStyle() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    if (!wrap) return;
    // Minimized is opacity 0: written here on any resize, it came back as an unclickable ghost.
    if (!overlayEl(RESTORE_BADGE_ID)) wrap.style.opacity = String(Math.max(40, Math.min(100, panelOpacity)) / 100);
    // a smaller window keeps the panel and its grip in sight too
    const frame = wrap.querySelector('.mephisto-panel-box');
    if (frame) keepPanelInView(wrap, frame);
    if (panelDock === 'free') return;
    // `right: 0`, not left = innerWidth - width: innerWidth counts a classic scrollbar, which then
    // covered the resize grip on Windows.
    if (panelDock === 'right') { wrap.style.left = 'auto'; wrap.style.right = '0px'; return; }
    wrap.style.right = 'auto';
    wrap.style.left = '0px';
}

// `box` is plain stored data (JSON), so nothing below can throw
function readOverlayBox() {
    const box = siteValues?.box;
    if (!box || !(box.width > 0)) return null;
    // validated here: junk in storage must not draw an invisible panel with no way back
    panelOpacity = (typeof box.opacity === 'number' && box.opacity >= 40 && box.opacity <= 100)
        ? box.opacity : 100;
    panelDock = ['free', 'left', 'right'].includes(box.dock) ? box.dock : 'free';
    // a non-numeric left/top would put the fixed box below the fold: refuse the geometry only
    if (!Number.isFinite(box.left) || !Number.isFinite(box.top)) return null;
    // The spot goes back into the viewport (saved on a bigger screen / window since resized). The width
    // stays as it was chosen: resizePanelBox cuts what is shown, and a cut one here was stored by the next drag.
    const width = Math.max(box.width, 340);
    const left = Math.min(Math.max(box.left, 0), window.innerWidth - 60);
    const top = Math.min(Math.max(box.top, 0), window.innerHeight - 40);
    return {left, top, width};
}

// Drag a box around the board when auto-detection misses. The capture is in device pixels, so the
// CSS-pixel rect is scaled by devicePixelRatio.
let dragVeil = null;   // in the closed root with the other overlays, and with no name
let endDragSelect = null;   // takes the veil down, while it is up
function startDragSelect() {
    if (dragVeil) return;
    const veil = document.createElement('div');
    dragVeil = veil;
    veil.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;pointer-events:auto;' +
        'background:rgba(0,0,0,0.25)';
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;border:2px solid #14b8a6;background:rgba(20,184,166,0.15);display:none';
    const hint = document.createElement('div');
    hint.textContent = uiText('panel.drag_hint', 'Drag a box around the board  ·  Esc to cancel');
    hint.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);' +
        'background:#1b1c22;color:#fff;padding:6px 12px;border-radius:6px;font:14px sans-serif';
    veil.appendChild(box); veil.appendChild(hint);
    getOverlayRoot().appendChild(veil);

    let sx = 0, sy = 0, dragging = false;
    const done = () => {
        veil.remove(); dragVeil = null; endDragSelect = null; document.removeEventListener('keydown', onKey, true);
        // removeOverlay leaves the host to this tear-down while the veil is up; none of our ids left = unused
        if (overlayRoot && !overlayRoot.querySelector('[id]')) { overlayHost?.remove(); overlayHost = null; overlayRoot = null; }
    };
    endDragSelect = done;
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); done(); } }
    document.addEventListener('keydown', onKey, true);
    veil.addEventListener('mousedown', (e) => {
        dragging = true; sx = e.clientX; sy = e.clientY;
        box.style.cssText += ';display:block';
        box.style.left = sx + 'px'; box.style.top = sy + 'px';
        box.style.width = box.style.height = '0px';
        e.preventDefault();
    });
    veil.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        box.style.left = Math.min(sx, e.clientX) + 'px';
        box.style.top = Math.min(sy, e.clientY) + 'px';
        box.style.width = Math.abs(e.clientX - sx) + 'px';
        box.style.height = Math.abs(e.clientY - sy) + 'px';
    });
    veil.addEventListener('mouseup', (e) => {
        if (!dragging) return;
        dragging = false;
        const r = window.devicePixelRatio || 1; // captureVisibleTab returns device pixels
        const crop = {
            x: Math.min(sx, e.clientX) * r, y: Math.min(sy, e.clientY) * r,
            w: Math.abs(e.clientX - sx) * r, h: Math.abs(e.clientY - sy) * r,
        };
        // A click (under 5 px of travel) cancels, as before. A real drag too small for a board keeps
        // the veil and its hint up for another try: closing on it said nothing about why.
        if ((crop.w < 40 * r || crop.h < 40 * r) && Math.max(crop.w, crop.h) >= 5 * r) {
            box.style.display = 'none';
            return;
        }
        done();
        if (crop.w < 40 * r || crop.h < 40 * r) return; // a stray click, not a selection
        // Back to the panel to recognise with detection skipped. Only the floating panel shares this
        // realm; the toolbar popup closes on the click that starts the drag. A panel closed before leaves
        // MephistoPanel here, unbooted: its read would run and be dropped.
        if (self.MephistoPanel?.isBooted?.() && self.MephistoPanel.snapWithCrop) self.MephistoPanel.snapWithCrop(crop);
        else console.warn('Mephisto: drag-select needs the floating panel (the toolbar popup closes when you click the page)');
    });
}

// Clear everything drawn on the page and stop scraping.
function clearPageDraws() {
    clearLayers();
    dropOverlayRoot();
    positionObserver?.disconnect(); positionObserver = null;
    clearTimeout(pushDebounce); pushDebounce = null;
}
function removeOverlay() {
    // Suspend (stops the search, disposes the engine) BEFORE tearing the panel DOM down.
    try { self.MephistoPanel?.suspend?.(); } catch (e) { /* not yet booted */ }
    overlayOpenGen++;            // an open still waiting on its assets is cancelled by this close
    overlayListeners?.abort();
    overlayListeners = null;
    overlayEl(PANEL_OVERLAY_ID)?.remove();
    overlayEl(RESTORE_BADGE_ID)?.remove();
    clearPageDraws();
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

// Page unload: stop any running search so a native host is not kept busy through the unload.
window.addEventListener('pagehide', () => {
    try { self.MephistoPanel?.suspend?.(); } catch (e) { /* */ }
});
// A page restored from the back/forward cache comes back with that suspended panel on screen: rebuild it.
window.addEventListener('pageshow', (e) => {
    if (!e.persisted || !overlayEl(PANEL_OVERLAY_ID)) return;
    removeOverlay();
    toggleOverlay();
});

// The height the panel's content asks for: the left column's (popup.css gives it a floor), or in Compact that of the
// quick settings beside it, whose scrolling part takes the room there is and asks for none.
function panelContentH(frame) {
    const left = frame.querySelector('#left-col'), right = frame.querySelector('#quick-settings');
    if (!left || !right) return POPUP_H;
    const rightH = [...right.children].reduce((h, el) => h + (el.classList.contains('qs-panels') ? 0 : el.offsetHeight), 0);
    return Math.ceil(Math.max(left.offsetHeight, rightH));
}

// The height the box gets, at the scale the user chose: its content's, up to the window's, past which popup.css lets
// it scroll. The column's floor is never cut: in a window too low for that much resizePanelBox draws it smaller. A box up to PANEL_SLACK taller than its content stays: a reason or a fifth line comes and goes with
// every move, and the buttons at the foot must not go up and down under the cursor with it.
const PANEL_SLACK = 48;
function panelTargetH(frame) {
    const ceiling = Math.floor(Math.max(POPUP_H, (window.innerHeight - 60) / (panelWantW / POPUP_W || 1)));
    const content = panelContentH(frame), h = Math.min(content, ceiling), now = parseFloat(frame.style.height) || 0;
    return now > h && now - content <= PANEL_SLACK && now <= ceiling ? now : h;
}

function resizePanelBox() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    const frame = wrap?.querySelector('.mephisto-panel-box');
    if (!wrap || !frame) return;
    let scale = wrap.offsetWidth / POPUP_W; // the live scale: the user may have resized the panel
    const h = panelTargetH(frame);
    // The height follows the width, so a width saved in a taller window (or a window made shorter)
    // stood taller than the window: a 681 px panel was 799 px in a 700 px window, its last rows and
    // the only resize grip below the fold. The width is cut to where the box fits, the grip's rule
    // (340 the floor, 95% of the width the cap), and goes back to panelWantW with the room. Not
    // during a drag, grip resize or minimize, as keepPanelInView.
    if (frame.style.pointerEvents !== 'none') {
        const w = Math.min(panelWantW, Math.max(Math.floor((panelViewH() - 24) / h * POPUP_W), 340),
            Math.round(window.innerWidth * 0.95));
        if (wrap.offsetWidth !== w) {
            scale = w / POPUP_W;
            wrap.style.width = `${w}px`;
            frame.style.transform = `scale(${scale})`;
        }
    }
    frame.style.height = `${h}px`;
    wrap.style.height = `${Math.round(24 + h * scale)}px`;
    keepPanelInView(wrap, frame);
}

// The visible size: innerWidth and innerHeight count a classic scrollbar, which would cover the grip.
function panelViewW() {
    return Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
}
function panelViewH() {
    return Math.min(window.innerHeight, document.documentElement.clientHeight || window.innerHeight);
}

// The bottom, where the resize grip is, stays inside the window: a box saved lower or in a taller
// window, or grown by its content, reopened with its grip out of reach (rig: grip at y 980 of 950).
// Here, not in readOverlayBox: only now is the content's height known. It moves the
// box up and keeps its size. It saves nothing itself, but the next drag, resize or Opacity/Dock change
// stores the spot it moved to. A box taller than the window goes to the top. The right edge the same
// way, a wider box stopping at 0: a panel dragged to x 1200 sat wholly outside a window snapped to
// 1024 px, the engine and autoplay running out of sight. One anchored by `right: 0` follows that edge
// by itself. Not during a drag, a grip resize, a minimize or a click-through: the frame's
// pointer-events are 'none' then, and each of those runs it again when it ends.
function keepPanelInView(wrap, frame) {
    if (frame.style.pointerEvents === 'none') return;
    const r = wrap.getBoundingClientRect(), vh = panelViewH(), vw = panelViewW();
    if (r.bottom > vh && r.top > 0) wrap.style.top = `${Math.max(0, Math.round(vh - r.height))}px`;
    if (r.right > vw && r.left > 0 && wrap.style.right !== '0px') wrap.style.left = `${Math.max(0, Math.round(vw - r.width))}px`;
}

// Re-size when the content changes its height: the observer fires for that only, and once at the start. The box's own
// height changes none of what it watches.
function watchPanelContent(frame) {
    const obs = new ResizeObserver(() => resizePanelBox());
    for (const el of frame.querySelectorAll('#left-col, #quick-settings > :not(.qs-panels)')) obs.observe(el);
}

// Undo a minimize: one copy for the restore badge and the hotkey, so neither leaves pointer-events off.
function restoreOverlay(wrap, badge) {
    const frame = wrap.querySelector('.mephisto-panel-box');
    // a badge restored from the keyboard hands its focus back to the control that minimized the panel
    const hadFocus = !!badge?.matches?.(':focus');
    wrap.style.pointerEvents = 'auto';
    if (frame) frame.style.pointerEvents = 'auto';
    wrap.inert = false;
    if (badge) badge.remove();
    self.MephistoPanel?.setMinimized?.(false);
    resizePanelBox();    // the window may have changed size meanwhile
    applyPanelStyle();   // the Opacity setting, not a hard 100%
    if (hadFocus) wrap.querySelector('.mephisto-overlay-min')?.focus();
}

// The title-bar controls and the restore badge are not <button>s, so Tab skipped them and a keyboard
// user could close, minimize or restore the panel only by hotkey. This gives each a button role, a tab
// stop and Enter/Space; the key stays ours (Space would scroll the site, and sites bind keys).
function keyboardPressable(el) {
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        el.click();
    });
}

// Hotkey entry point: minimize or restore. Returns whether it acted, so the key is only swallowed then.
function toggleMinimizeOverlay() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    if (!wrap) return false;
    const badge = overlayEl(RESTORE_BADGE_ID);
    if (badge) { restoreOverlay(wrap, badge); return true; }
    minimizeOverlay(wrap);
    return true;
}

// The restore badge's corner. Not top-right: that is the sites' account menu, and on lichess the badge
// sat on the Preferences button (a click restored the panel and never opened the menu). Bottom-right
// is free on lichess and chess.com (rig, 08.12.2026); bottom-left if the board reaches it, since a badge
// on a square would take the autoplay click that minimizing exists to let through.
const RESTORE_BADGE_SIZE = 38, RESTORE_BADGE_INSET = 12;
function restoreBadgeSpot() {
    const s = RESTORE_BADGE_SIZE, m = RESTORE_BADGE_INSET, W = window.innerWidth, H = window.innerHeight;
    let bb = null;
    try { bb = clickableBoardBounds(); } catch (e) { /* no board: any corner */ }
    const clear = (x, y) => !bb || !(x < bb.right && x + s > bb.left && y < bb.bottom && y + s > bb.top);
    if (clear(W - s - m, H - s - m)) return `right: ${m}px; bottom: ${m}px;`;
    if (clear(m, H - s - m)) return `left: ${m}px; bottom: ${m}px;`;
    return 'top: 4px; right: 4px;';
}

// A UI string in the panel's language (popup.js loads the table before the panel is built). Before the
// first open on a page the table is not loaded yet, so the opening placeholder says it in English.
function uiText(key, dflt, vars) {
    // the fallback fills {name} too: a raw "{why}" would hide the reason a start failed
    const own = () => dflt.replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
    try { return self.MephistoI18n?.t(key, dflt, vars) ?? own(); } catch (e) { return own(); }
}

// The badge says autoplay is running only when it is: the old fixed text claimed it with Autoplay off.
function badgeLabel() {
    return config?.autoplay
        ? uiText('panel.badge.restore_autoplay', 'Restore Mephisto (autoplay is still running)')
        : uiText('panel.badge.restore', 'Restore Mephisto');
}

// The title bar's buttons are glyphs, so each carries its text as the tooltip and the accessible name.
// No autoplay claim on Minimize: Autoplay may be off. Run again by popup.js's apply_language, so a
// language switch reaches the bar; baseTitle is the text annotate_hotkey_labels appends the key to.
const BAR_LABELS = [
    ['mephisto-overlay-compact', 'panel.bar.compact', 'Compact / expanded: collapse to just the move and score'],
    ['mephisto-overlay-min', 'panel.bar.minimize', 'Minimize (the panel keeps running)'],
    ['mephisto-overlay-close', 'panel.bar.close', 'Close'],
];
function labelPanelBar(scope = overlayEl(PANEL_OVERLAY_ID)) {
    for (const [cls, key, dflt] of BAR_LABELS) {
        const el = scope?.querySelector(`.${cls}`);
        if (!el) continue;
        const text = uiText(key, dflt);
        el.setAttribute('aria-label', text);
        el.dataset.baseTitle = text;
        el.title = text;
    }
    // the grip sits beside the bar, in the panel box: only the whole-box scope reaches it
    const grip = scope?.querySelector('.mephisto-overlay-grip');
    if (grip) grip.title = uiText('panel.grip.resize', 'Resize');
}

// The look of the frame (title bar, grip, badge) is in popup.css; here stand only place, size and scale.
// The horse of the icon as one path: a picture file would need an address that tells the page our id.
const HORSE_SVG = '<svg class="mephisto-horse" viewBox="0 0 286 310" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="' +
    'M97 18L122 48C188 54 238 106 256 175C267 218 270 255 270 294H80C80 264 92 246 110 230C130 211 139 198 137 178' +
    'C118 189 101 192 89 198L82 219C71 224 59 223 49 215C36 219 22 208 18 189C22 176 39 160 45 148C53 126 57 104 70 88L67 40L90 62Z' +
    'M76 124C82 110 96 106 106 113C102 125 88 129 76 124Z"/></svg>';
const barIcon = (path) => '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
    `stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;

function setPanelDark(dark) {
    for (const id of [PANEL_OVERLAY_ID, RESTORE_BADGE_ID]) overlayEl(id)?.classList.toggle('mephisto-dark', dark);
}

// Minimize = hide the panel without tearing it down, so the engine and autoplay keep running.
// pointer-events:none makes it click-through, so it cannot eat an autoplay click on a square.
// inert takes it off the keyboard too: opacity 0 alone left a keyboard-focused toggle focused under
// the minimize hotkey, for a later Space or arrow to change unseen, and Shift+Tab from the page
// walked into the hidden controls (rig, lichess analysis: focus stayed on Autoplay).
function minimizeOverlay(wrap) {
    const frame = wrap.querySelector('.mephisto-panel-box');
    wrap.style.opacity = '0';
    wrap.style.pointerEvents = 'none';
    // on the frame too: the drag's mouseup leaves an inline pointer-events:auto on it
    if (frame) frame.style.pointerEvents = 'none';
    wrap.inert = true;
    const f = overlayRoot?.activeElement;
    if (f && wrap.contains(f)) f.blur();
    self.MephistoPanel?.setMinimized?.(true);
    if (overlayEl(RESTORE_BADGE_ID)) return;
    // a button, so Tab reaches it and Enter or Space restores; a div was mouse-only
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.id = RESTORE_BADGE_ID;
    // read on hover and focus too: Autoplay can be switched by its hotkey while minimized
    const label = () => { const text = badgeLabel(); badge.title = text; badge.setAttribute('aria-label', text); };
    label();
    badge.innerHTML = HORSE_SVG;
    badge.style.cssText = `position: fixed; ${restoreBadgeSpot()} z-index: 2147483646; ` +
        `width: ${RESTORE_BADGE_SIZE}px; height: ${RESTORE_BADGE_SIZE}px;`;
    badge.addEventListener('pointerenter', label);
    badge.addEventListener('focus', label);
    badge.addEventListener('click', () => restoreOverlay(wrap, badge));
    keyboardPressable(badge);
    // minimized from the keyboard: focus would stay on a control that is now invisible and click-through
    const hadFocus = !!wrap.matches?.(':focus-within');
    getOverlayRoot().appendChild(badge);
    setPanelDark(MephistoConfig.themeIsDark());
    if (hadFocus) badge.focus();
}

// Tell the worker whether this tab has the panel open (see panelTabs there). Best-effort.
function notePanelState(state) {
    try { chrome.runtime.sendMessage({panelState: state}, () => void chrome.runtime.lastError); } catch (e) { /* worker asleep */ }
}

// Fresh installs open below the site's top bar, not on it: at top 4 px the title bar covered lichess's
// sign-in, Preferences and account menu (header#top, 0-60 px; rig, 17.12.2026). chess.com has no top
// bar on desktop, so it keeps 4 px. Only a short bar across most of the top counts: a tall or narrow
// <header> (an article's) is not the site's menu row.
function defaultPanelTop() {
    let top = 4;
    try {
        for (const h of document.querySelectorAll('header, [role=banner]')) {
            const r = h.getBoundingClientRect();
            if (r.top <= 4 && r.bottom > top && r.height <= 120 && r.width >= window.innerWidth / 2) {
                top = Math.round(r.bottom) + 4;
            }
        }
    } catch (e) { /* the corner it always had */ }
    return top;
}

// A failed open leaves the placeholder up so the failure is seen, now with a close button. Without
// one only the toolbar icon or a reload took down a box sitting on the site's account menu: the
// hotkeys stay dead until the panel boots. Its look is inline: the panel's styles have not arrived.
function placeholderFailed(placeholder, text) {
    placeholder.textContent = text;
    placeholder.style.paddingRight = '34px';   // the text clears the button
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'mephisto-overlay-close';
    x.textContent = '✕';
    const label = uiText('panel.bar.close', 'Close');
    x.title = label;
    x.setAttribute('aria-label', label);
    x.style.cssText = 'position: absolute; top: 6px; right: 6px; width: 24px; height: 24px; padding: 0; ' +
        'margin: 0; border: 0; background: none; color: inherit; font-family: inherit; font-size: 14px; ' +
        'line-height: 1; cursor: pointer; appearance: none;';
    x.addEventListener('click', () => closePanel());
    placeholder.appendChild(x);
}

// The bar leaves the status about 250 px at the default width (~45 characters at 11 px), so a long one
// ("X is not a variant this engine has - the analysis below is standard chess", the self-test line, a
// German or Russian status) lost the half that explains it to the ellipsis. Its full text rides along
// as the tooltip. Observed, not set by the writers: popup.js paints the line from several places.
function mirrorStatusTitle(el) {
    const sync = () => { el.title = el.textContent.trim(); };
    sync();
    new MutationObserver(sync).observe(el, {childList: true, characterData: true, subtree: true});
}

// The panel width a grip drag asks for. `g` is the drag's start: {fromX, fromY, startW, top, right},
// `right` the right edge to keep, or null to keep the left one.
// A grip on the window's right edge could only shrink the panel: in a maximized window the mouse
// cannot go further right. Such a panel grows by the grip's vertical travel instead (the bottom edge
// follows the mouse, the left edge moves out), which works in both directions.
// The height follows the width (aspect-locked), so the width is also capped where the bottom reaches
// the window's: uncapped, a 940px panel stood 1095px tall in a 950px window, its grip out of reach.
// 340 still wins in a window too short for even that. A panel already past the bottom keeps its start
// width as the cap (only shrinking), or the first wiggle snapped it.
function gripResizeW(g, x, y, frameH) {
    const fitW = Math.max(Math.floor((panelViewH() - g.top - 24) / frameH * POPUP_W), g.startW);
    const drag = g.right === null ? x - g.fromX : Math.round((y - g.fromY) * POPUP_W / frameH);
    return Math.min(Math.max(Math.min(g.startW + drag, fitW), 340), Math.round(window.innerWidth * 0.95));
}

// A press that may start a title-bar drag or a grip resize: the main button, no Ctrl. On macOS a
// right-click or Ctrl+click opens the context menu on mousedown and the menu takes the mouseup, so
// the window mouseup that ends the drag never came and the panel followed a mouse with no button
// held, its content unclickable, until the next click anywhere.
function panelPress(e) {
    return e.button === 0 && !e.ctrlKey;
}

// The panel's title bar: the brand, a slot for the status line and health dot (movePanelStatusIntoBar), and the
// compact, minimise and close buttons. Titles and aria-labels: labelPanelBar.
function buildPanelBar() {
    const bar = document.createElement('div');
    bar.className = 'mephisto-bar';
    bar.innerHTML = `${HORSE_SVG}<b>Mephisto</b><span class="mephisto-bar-slot"></span>` +
        `<button type="button" class="mephisto-overlay-compact">${barIcon('M4 10l4-4 4 4')}</button>` +
        `<button type="button" class="mephisto-overlay-min">${barIcon('M3.5 8h9')}</button>` +
        `<button type="button" class="mephisto-overlay-close">${barIcon('M4 4l8 8M12 4l-8 8')}</button>`;
    labelPanelBar(bar);
    return bar;
}

// Status line and engine-health dot are MOVED into the title bar (popup.js still finds them by id
// through the shadow root).
function movePanelStatusIntoBar(bar, panelBody) {
    const barSlot = bar.querySelector('.mephisto-bar-slot');
    const barStatus = panelBody.querySelector('#game-detection');
    const barHealth = panelBody.querySelector('#engine-health');
    if (barStatus) {
        barSlot.appendChild(barStatus);
        mirrorStatusTitle(barStatus);
    }
    if (barHealth) barSlot.appendChild(barHealth);
}

// The resize grip: rescales the whole panel (aspect-locked: the layout is fixed, the SCALE changes)
function makeResizeGrip() {
    const grip = document.createElement('div');
    grip.className = 'mephisto-overlay-grip';
    grip.title = uiText('panel.grip.resize', 'Resize');
    return grip;
}

// The panel's scripts are put into this page when a panel first opens here, and stay. Two opens in a row share one
// ask: a second popup.js would replace a live panel. Null until then, never a page element of that name.
self.MephistoPanel = null;
let panelLoad = null;
function loadPanelScripts() {
    if (self.MephistoPanel) return Promise.resolve();
    panelLoad ??= chrome.runtime.sendMessage({needPanel: true}).then(r => {
        if (!self.MephistoPanel) throw new Error(r?.error || 'the panel did not load');
    }).finally(() => { panelLoad = null; });
    return panelLoad;
}

// The panel's markup and CSS from the worker, once its scripts, its language and its settings are in too. null when
// they did not come (the placeholder says why) or the panel was closed meanwhile.
async function loadPanelAssets(placeholder) {
    const assetsAsked = Date.now();
    const myOpen = ++overlayOpenGen;
    const slow = setTimeout(() => {
        placeholder.textContent = uiText('panel.boot.slow', 'Mephisto - waiting for the extension’s ' +
            'background worker. It can be slow to start after a browser restart.');
    }, 2500);

    // The saved language's table rides beside the assets, so the panel paints translated (see below).
    let langReady = null;
    const preload = () => { langReady = self.MephistoPanel.preloadLanguage(); self.MephistoPanel.preloadPieces(); };
    let assets;
    try {
        await MephistoConfig.ready;   // an unreadable store leaves the defaults
        // only the chosen board theme's texture is inlined (784 KB of the old payload was the other two)
        let boardTheme = null;
        try { boardTheme = JSON.parse(MephistoConfig.get('board')) || null; } catch (e) { /* unset */ }
        [assets] = await Promise.race([
            Promise.all([chrome.runtime.sendMessage({getPanelAssets: {board: boardTheme, askedAt: assetsAsked}}),
                loadPanelScripts().then(preload)]),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after 20s')), 20000)),
        ]);
    } catch (e) {
        clearTimeout(slow);
        bgLogAlways('panel assets failed', {ms: Date.now() - assetsAsked, why: String(e && e.message || e)});
        placeholderFailed(placeholder, uiText('panel.boot.failed_start', 'Mephisto could not start: {why}. ' +
            'Reload this page, or reload the extension on chrome://extensions.', {why: e && e.message || e}));
        return null;   // the placeholder stays, so the failure is visible
    }
    clearTimeout(slow);
    bgLogAlways('panel assets', {ms: Date.now() - assetsAsked});
    // Built before the table landed, a German panel painted in English and switched a moment later, on
    // every open. Capped, so a slow locale costs a flash, never a panel.
    await Promise.race([langReady, new Promise(r => setTimeout(r, LANG_WAIT_MS))]);
    await loadSiteValues();
    // dismissed or reopened while the worker was answering
    if (myOpen !== overlayOpenGen || !placeholder.isConnected) {
        bgLogAlways('panel open cancelled while waiting for assets', {ms: Date.now() - assetsAsked});
        return null;
    }
    if (!assets || assets.error || !assets.html) {
        bgLogAlways('panel assets unavailable', {error: assets && assets.error});
        placeholderFailed(placeholder, assets?.error
            ? uiText('panel.boot.failed_load_why', 'Mephisto could not load its panel: {why}. Try reloading this page.',
                {why: assets.error})
            : uiText('panel.boot.failed_load', 'Mephisto could not load its panel. Try reloading this page.'));
        return null;
    }
    return assets;
}

// A left press on `handle` starts what onPress(e) returns, {move(e), end()} or null for none. The window is listened
// to from the press to the release only, and not after `signal` (the panel is gone).
function pressDrag(handle, frame, signal, onPress) {
    let held = null;
    signal.addEventListener('abort', () => held?.abort());
    handle.addEventListener('mousedown', e => {
        const drag = panelPress(e) && onPress(e);
        if (!drag) return;
        e.preventDefault();
        held?.abort();   // the last release never came
        held = new AbortController();
        frame.style.pointerEvents = 'none';   // the panel must not eat mousemove mid-drag
        window.addEventListener('mousemove', drag.move, {signal: held.signal});
        window.addEventListener('mouseup', () => {
            held.abort();
            // the minimize hotkey works with the button held: a minimized panel stays click-through
            if (!overlayEl(RESTORE_BADGE_ID)) frame.style.pointerEvents = 'auto';
            drag.end();
        }, {signal: held.signal});
    });
}

// The corner grip: resizes, and stores the size as a drag stores the spot
function startPanelResize(e, wrap, frame) {
    e.stopPropagation();
    const rect = wrap.getBoundingClientRect();
    // a panel on the right edge (Dock Right, the fresh-install spot, or dragged there) keeps that
    // edge and grows to the left, see gripResizeW
    const from = {fromX: e.clientX, fromY: e.clientY, startW: rect.width, top: rect.top,
                  right: panelDock === 'right' || rect.right >= panelViewW() - 1 ? rect.right : null};
    // positioned by left and top from here: a right-anchored panel's left follows its width below
    wrap.style.left = `${rect.left}px`;
    wrap.style.top = `${rect.top}px`;
    wrap.style.right = 'auto';
    return {
        move(e) {
            const frameH = parseFloat(frame.style.height) || POPUP_H;   // the frame's own height: it follows the content
            const w = panelWantW = gripResizeW(from, e.clientX, e.clientY, frameH), scale = w / POPUP_W;
            wrap.style.width = `${w}px`;
            wrap.style.height = `${Math.round(24 + frameH * scale)}px`;
            frame.style.transform = `scale(${scale})`;
            if (from.right !== null) wrap.style.left = `${Math.round(from.right - w)}px`;
        },
        end() {
            // re-dock (no-op for `free`) before persisting the box: the resize placed it by its left edge,
            // and a right-docked one goes back to `right: 0`
            applyPanelStyle();
            saveOverlayBox(wrap);
        },
    };
}

// The title bar: moves the panel
function startPanelDrag(e, wrap) {
    // A press anywhere on a bar button (its glyph and its shortcut hint are child spans) is that
    // button's: a drag from it moved the panel under the cursor, the mouseup landed on the same
    // button, and its click then toggled Compact or minimized the panel too.
    if (e.target.closest('.mephisto-overlay-compact, .mephisto-overlay-min, .mephisto-overlay-close')) return null;
    const {clientX: fromX, clientY: fromY} = e, start = wrap.getBoundingClientRect();
    let moved = false;
    return {
        move(e) {
            // a click is not a drag: a few pixels of hand tremor on a press must not move the panel
            if (!moved && Math.abs(e.clientX - fromX) < 4 && Math.abs(e.clientY - fromY) < 4) return;
            moved = true;
            // Inside the window: Chrome keeps sending mousemove past its edge while the button is held. A
            // panel dropped out there (close button included) stayed out of sight until a reopen, and one
            // past the bottom had its grip out of reach. The same rule as a window resize: a wider one at 0.
            const {width, height} = wrap.getBoundingClientRect();
            const inside = (at, room) => `${Math.min(Math.max(0, at), Math.max(0, room))}px`;
            wrap.style.left = inside(start.left + e.clientX - fromX, panelViewW() - width);
            wrap.style.top = inside(start.top + e.clientY - fromY, panelViewH() - height);
            wrap.style.right = 'auto';
        },
        end() {
            // a click on the bar is not a drag: it would store a right-docked panel as undocked
            if (!moved) return;
            // dragging a docked panel undocks it, unless it still touches its edge: moved only up or down,
            // a right-docked panel keeps its right edge as a left-docked one keeps left 0
            const r = wrap.getBoundingClientRect();
            if (panelDock === 'left' ? r.left === 0 : panelDock === 'right' && Math.abs(r.right - panelViewW()) <= 1) {
                applyPanelStyle();   // anchored by right: 0 again, so it follows the next window resize
            } else if (panelDock !== 'free') {
                panelDock = 'free';
                // the Dock select reads its value only on open; tell it
                self.MephistoPanel?.panelStyleChanged?.();
            }
            saveOverlayBox(wrap);
        },
    };
}

async function toggleOverlay() {
    if (overlayEl(PANEL_OVERLAY_ID)) return closePanel();
    notePanelState('open');
    // The panel's markup and CSS arrive as BYTES: a chrome-extension:// URL would hand the page our id
    // and land in its Resource Timing.
    const overlayRoot = getOverlayRoot();

    // Something on screen before anything is awaited: a slow-waking worker meant ten seconds of nothing.
    const placeholder = document.createElement('div');
    placeholder.id = PANEL_OVERLAY_ID;
    const dark = MephistoConfig.themeIsDark();   // inline, in the theme's colours: the styles come with the panel
    placeholder.style.cssText = `position: fixed; top: ${defaultPanelTop()}px; right: 0; z-index: 2147483646; ` +
        `width: 220px; padding: 12px 14px; border-radius: 8px; background: ${dark ? '#1c1e22' : '#f7f8f9'}; color: ${dark ? '#e8eaec' : '#14171a'}; ` +
        'font: 13px/18px -apple-system, "Roboto", system-ui, sans-serif; ' +
        'box-shadow: 0 6px 24px rgba(0,0,0,.3);';
    placeholder.textContent = uiText('panel.boot.starting', 'Mephisto - starting…');
    overlayRoot.appendChild(placeholder);
    const assets = await loadPanelAssets(placeholder);
    if (!assets) return;
    placeholder.remove();   // replaced by the real panel below
    // popup.js applies Compact only after its own config await, past the first resizePanelBox below. Sized in full
    // first, a compact panel parked low was pushed up ~300 px by keepPanelInView and stayed there once it shrank
    // (and the next drag saved that spot). Read here, it starts right.
    let compact = false;
    try { compact = !!JSON.parse(MephistoConfig.get('compact')); } catch (e) { /* unreadable reads as off */ }
    // saved geometry wins (drag/resize persists it); fresh installs get the scaled default at top-right,
    // under the site's top bar
    const saved = readOverlayBox();
    const startW = panelWantW = saved ? saved.width : Math.round(POPUP_W * OVERLAY_SCALE);
    const scale = startW / POPUP_W;
    const wrap = document.createElement('div');
    wrap.id = PANEL_OVERLAY_ID;
    wrap.style.cssText = 'position: fixed; z-index: 2147483646; ' +
        (saved ? `top: ${saved.top}px; left: ${saved.left}px; ` : `top: ${defaultPanelTop()}px; right: 0; `) +
        `width: ${startW}px; height: ${Math.round(24 + POPUP_H * scale)}px;`;
    wrap.className = `mephisto-frame${MephistoConfig.themeIsDark() ? ' mephisto-dark' : ''}`;

    const bar = buildPanelBar();

    // The panel itself, as a plain div in the closed root, not an iframe: a browsing context shows in
    // window.length, which a closed shadow root does not hide.
    const frame = document.createElement('div');
    frame.className = 'mephisto-panel-box';
    frame.style.cssText = `width: ${POPUP_W}px; height: ${POPUP_H}px; transform: scale(${scale}); transform-origin: top left;`;
    const panelBody = document.createElement('div');
    panelBody.id = 'mephisto-panel-body'; // stands in for popup.html's <body> (CSS is rehomed onto it)
    panelBody.classList.toggle('mephisto-compact', compact);
    panelBody.innerHTML = assets.html;
    frame.appendChild(panelBody);

    movePanelStatusIntoBar(bar, panelBody);
    if (!overlayRoot.querySelector('style[data-mp]')) {
        const style = document.createElement('style'); // scoped to the shadow root; never touches the page
        style.setAttribute('data-mp', '');
        style.textContent = assets.css;
        overlayRoot.appendChild(style);
    }

    const grip = makeResizeGrip();

    wrap.append(bar, frame, grip);
    overlayRoot.appendChild(wrap);
    bar.querySelector('.mephisto-overlay-close').addEventListener('click', () => self.MephistoContent.closePanel());
    bar.querySelector('.mephisto-overlay-min').addEventListener('click', () => minimizeOverlay(wrap));
    // popup.js owns the compact setting and calls back into MephistoContent.setPanelCompact
    bar.querySelector('.mephisto-overlay-compact')
        .addEventListener('click', () => self.MephistoPanel?.toggleCompact?.());
    for (const el of bar.querySelectorAll('.mephisto-overlay-compact, .mephisto-overlay-min, .mephisto-overlay-close')) keyboardPressable(el);
    // Boot the panel: popup.js runs in THIS isolated world, so a direct call (a module import would
    // need web_accessible_resources and leak the id via Resource Timing).
    try {
        self.MephistoPanel.initPanel(overlayRoot, assets.tabId);
        // the markup is in place: from then on the box follows its content
        resizePanelBox();
        watchPanelContent(frame);
    } catch (e) {
        console.warn('Mephisto: panel failed to start', e);
    }

    // every window listener of the panel goes under one signal, aborted by removeOverlay
    overlayListeners?.abort();
    overlayListeners = new AbortController();
    const {signal} = overlayListeners;
    pressDrag(grip, frame, signal, (e) => startPanelResize(e, wrap, frame));
    pressDrag(bar, frame, signal, (e) => startPanelDrag(e, wrap));
    applyPanelStyle();
    // the size first, then the spot: a narrower or shorter window can need both
    window.addEventListener('resize', () => { resizePanelBox(); applyPanelStyle(); }, {signal});
}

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

// A move was not played, and why: to the trace and to the panel ("it just does nothing" was the
// least actionable report). The reason goes as {key, text, vars}: the content script has no locale,
// so the panel translates it (English `text` is the fallback). A `piece` var is a letter (q/r/b/n).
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
