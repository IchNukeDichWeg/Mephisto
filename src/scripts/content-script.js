let site; // the site that the content-script was loaded on (lichess, chess.com, blitztactics.com)
let config; // configuration pulled from popup
let startPosCache; // cache of non-standard starting positions as puzzle strings (to support chess960)
let moving = false; // whether the content-script is performing a move
let mephistoTabId = null; // this tab's id, so the popup iframe talks to ONLY this tab (see below)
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

// our own tab id, so the popup iframe messages just this tab instead of the globally-active one
try {
    chrome.runtime.sendMessage({getTabId: true, askedAt: Date.now()}, r => {   // the time is for the startup record
        if (!chrome.runtime.lastError) mephistoTabId = r?.tabId ?? null;
    });
} catch (e) { /* extension context not ready; popup falls back to active-tab messaging */ }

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
// Every tab on a site writes its WHOLE start list back (saveStartPosCache), from a copy loaded once.
// A tab whose copy predated another tab's new start dropped that start on its next write, and a
// chess.com 960 game reloaded mid-game then replayed from the standard start. So other tabs' lists
// are merged in as they land: per game the newer timestamp wins, the 10 newest stay. A merge that
// keeps something the stored list lacks (two tabs writing at once) writes back; the order is fixed by
// timestamp then key, so two tabs agree and stop.
function mergeStoredStarts(list) {
    if (!siteValues || !Array.isArray(list)) return;   // not loaded yet: the load reads the newest list
    const mine = startPosCache ? startPosCache.toJSON() : (Array.isArray(siteValues.cache) ? siteValues.cache : []);
    const stamp = (e) => Number(e.value?.timestamp) || 0;
    const byKey = new Map();
    for (const e of [...mine, ...list]) {
        if (!e || typeof e !== 'object' || e.key == null) continue;
        const had = byKey.get(e.key);
        if (!had || stamp(e) > stamp(had)) byKey.set(e.key, e);
    }
    const merged = [...byKey.values()]
        .sort((a, b) => stamp(b) - stamp(a) || (String(a.key) < String(b.key) ? -1 : 1)).slice(0, 10);
    siteValues.cache = merged;
    if (startPosCache) startPosCache = loadStartPosCache();
    const stored = new Set(list.filter(e => e && typeof e === 'object').map(e => e.key + '\n' + stamp(e)));
    if (merged.some(e => !stored.has(e.key + '\n' + stamp(e)))) saveSiteValue('cache', merged);
}
try {
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[SITE_KEYS.cache]) mergeStoredStarts(changes[SITE_KEYS.cache].newValue);
    });
} catch (e) { /* extension context not ready */ }

const DEFAULT_POSITION = 'w*****b-r-a8*****b-n-b8*****b-b-c8*****b-q-d8*****b-k-e8*****b-b-f8*****b-n-g8*****' +
    'b-r-h8*****b-p-a7*****b-p-b7*****b-p-c7*****b-p-d7*****b-p-e7*****b-p-f7*****b-p-g7*****b-p-h7*****' +
    'w-p-a2*****w-p-b2*****w-p-c2*****w-p-d2*****w-p-e2*****w-p-f2*****w-p-g2*****w-p-h2*****w-r-a1*****' +
    'w-n-b1*****w-b-c1*****w-q-d1*****w-k-e1*****w-b-f1*****w-n-g1*****w-r-h1*****';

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
    // Reopen the panel if this tab had it open: lichess loads a new page for every game and rematch.
    try {
        chrome.runtime.sendMessage({panelWasOpen: true}, (r) => {
            if (chrome.runtime.lastError || !r?.open || overlayEl(PANEL_OVERLAY_ID)) return;
            toggleOverlay();
        });
    } catch (e) { /* worker asleep: the toolbar click still works */ }
};

// Already loaded -> boot on the next task: boot needs things defined further down this file
// (self.MephistoContent), which onload would also have waited for.
if (document.readyState === 'complete') setTimeout(bootContentScript, 0);
else window.addEventListener('load', bootContentScript);

// A panel poll for the position. ALWAYS answered, so the popup's in-flight poll guard clears; while
// moving or unconfigured the DOM is transient, so the answer is 'no' and the next push or poll picks it up.
function answerPositionPoll() {
    let res = 'no', orient;
    if (!moving && config) {
        res = tryScrapePosition();
        orient = getOrientation();
    }
    try {
        sendToPanel({ dom: res, orient, mine: playerColor(), clocks: scrapeClocks(), fenresponse: true,
                      puzzlePage: isPuzzlePage(), fourPCPage: is4PC(), trapDoorPage: site ? isTrapDoor() : null,
                      oppRating: config?.engine === 'maia2' ? opponentRating() : null });
    } catch (e) { /* orphaned content script */ }
}

// An automove from the panel: the checks a move must pass at arrival, then the clicks, by the message's shape.
function playAutomove(response) {
    // Manual Mode moves (your keypress) are allowed with Autoplay off. Ungated trace for 4PC.
    const alog = response.fourpc ? bgLogAlways : bgLog;
    alog('automove received', {move: response.move, pv: response.pv, premoves: response.premoves,
        autoplay: config.autoplay, background_play: config.background_play, moving,
        visible: document.visibilityState, focused: document.hasFocus()});
    // the content script's own config copy can disagree with the panel's: trace only
    if (!config.autoplay && !response.manual) { alog('DROPPED: autoplay is off'); return; }
    // Don't click while the tab is backgrounded (an easy anomaly to flag): hold the move and
    // re-push when the tab is active again. Opt out with background_play. DevTools on the tab
    // counts as inactive.
    if (!config.background_play && !tabActive()) {
        alog('DEFERRED: tab inactive and Background Play is off');
        deferredWhileHidden = true;
        return;
    }
    // The board must still be the analysed position, or the move is dropped and the board
    // re-scraped. 4PC skips this 8x8 comparison: its lane re-analyses whatever is on the board.
    // pendingForPush is kept for the second check after the think delay.
    pendingForPush = response.forPush || null;
    pendingManual = !!response.manual;
    // An earlier attempt at this promotion left the site's picker open (its piece click was lost: a
    // debugger click that timed out, measured on chess.com puzzles). The board then shows the pawn on the
    // last rank, so the check below dropped every retry and the puzzle stalled for good. Only the piece
    // is chosen now.
    if (!response.fourpc && !response.pv && !response.premoves && openPickerFor(response.move, response.forPush)) {
        alog('PROMOTION: the picker is still open, choosing the piece only', {move: response.move});
        lastAimed = `${response.move}->PICKER ONLY (left open by an earlier attempt)`;
        const gen = beginMoving(0, false);
        simulatePromotionClicks(response.move[4])
            .then(() => new Promise(r => setTimeout(r, PICKER_RECHECK_MS)))
            .then(() => {
                // the click did not take: ask again, as a resume so the popup's dedupe lets it through
                if (openPickerFor(response.move, response.forPush)) repushAsResume();
            })
            .catch(e => {
                console.warn('Mephisto: promotion pick failed:', e);
                // a click Chrome refuses is asked again only slowly; the panel shows the reason
                if (!e?.clickRefused) repushAsResume(); else repushAfterRefusal();
            })
            .finally(() => endMoving(gen));
        return;
    }
    if (!response.fourpc && !boardStillMatchesAnalysis(response.forPush)) {
        dropMove({key: 'panel.msg.board_moved_on', text: 'The board moved on while it was thinking: re-analysing.'},
            'DROPPED: board no longer matches the analysed position');
        mismatchAborts++;
        console.warn(`Mephisto: board changed since the analysed position -- move dropped, re-scraping (${mismatchAborts} so far)`);
        // a resume, so the popup's own dedupe does not swallow the (often identical) re-push
        repushAsResume(pushWhenSettled);
        return;
    }
    // the think/move timing the popup read fresh for this move, so slider changes apply at once
    moveTiming = response.timing || null;
    if (moveTiming) Object.assign(config, moveTiming);
    const gen = beginMoving(response.think, response.verify === false);
    // A rejected click escapes the sync try below: re-push as a resume, as the mismatch abort does.
    const failed = (e) => {
        console.warn('Mephisto: automove failed:', e);
        // a click Chrome refuses is asked again only slowly; the panel shows the reason
        if (e?.clickRefused) { repushAfterRefusal(); return; }
        repushAsResume();
    };
    try {
        // Dispatch on the SHAPE of the message, never on our own config copy: the two copies can
        // disagree, and the wrong reader then silently skipped the move.
        if (response.fourpc && !is4PCGame()) {
            dropMove({key: 'panel.msg.fourpc_not_playable',
                text: 'This four-player board is not playable: open a game or the analysis board.'},
                'DROPPED: 4PC move outside a game url', {path: location.pathname});
            endMoving();
        } else if (response.fourpc) {
            // first, on an explicit flag: 4PC must never be reached by shape inference
            simulateMove4PC(response.move, response.think ?? null, gen).catch(failed).finally(() => endMoving(gen));
        } else if (response.pv?.length === 1 && response.verify) {
            // Puzzle Mode's one move on our turn: verified like any move (retries, then a resume re-push,
            // which also lifts the panel's "already moved from this position"). Unverified, one lost click
            // left the puzzle sitting for good whenever the move came from the engine.
            simulateMoveVerified(response.pv[0], response.deselect, true, null, 2, null, gen)
                .catch(failed).finally(() => endMoving(gen));
        } else if (response.pv) {
            simulatePvMoves(response.pv, gen).catch(failed).finally(() => endMoving(gen));
        } else if (response.premoves) {
            simulatePremoveSequence(response.premoves, gen).catch(failed).finally(() => endMoving(gen));
        } else if (response.move) {
            simulateMoveVerified(response.move, response.deselect, response.verify, response.think ?? null,
                                 2, null, gen)
                .catch(failed).finally(() => endMoving(gen));
        } else {
            endMoving();
            console.warn('Mephisto: automove with no move to play -- ignored');
        }
    } catch (e) {
        endMoving(); // a sync throw (e.g. board vanished) must not leave `moving` stuck true
        console.warn('Mephisto: automove failed:', e);
    }
}

// The panel's settings arrive (on open, and after every change).
function adoptPanelConfig(response) {
    // A COPY: in-page, `response.config` IS the panel's own object, and the automove's
    // Object.assign(config, response.timing) would write one move's timing into the panel's settings.
    config = {...response.config};
    // the Move Time setting; config.move_time is overwritten per automove with the paced value
    config.move_time_setting = config.move_time;
    // A push during a move (a quick setting, an adopted Maia rating) carries the raw settings: the
    // clicks still to come keep this move's paced timing, or a scramble's capped travel went back
    // to the full Move Time.
    if (moving && moveTiming) Object.assign(config, moveTiming);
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
        scheduleOverlayDraw('hint', response);
    } else if (response.clearHint) {
        dropPendingOverlay('hint');
        clearHintArrow();
        overlayFollow('hint', null);
    } else if (response.drawUserArrows) {
        drawUserArrows(response.items);
    } else if (response.drawMoveClass) {
        drawMoveClass(response);
        overlayFollow('moveClass', response);
    } else if (response.clearMoveClass) {
        clearMoveClass();
        overlayFollow('moveClass', null);
    } else if (response.panelStyle) {
        setPanelStyle(response.panelStyle);
    } else if (response.panelStyleRead) {
        // the panel asks for its Opacity / Dock rows when it opens, since they do not live in its config
        return {opacity: panelOpacity, dock: panelDock};
    } else if (response.drawEvalBar) {
        scheduleOverlayDraw('evalbar', response);
    } else if (response.clearEvalBar) {
        dropPendingOverlay('evalbar');
        clearEvalBar();
        overlayFollow('bar', null);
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
        `asks=${configTries}`,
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
        // the squares the last move's clicks aimed at: a wrong answer and misplaced clicks need
        // opposite fixes. Here, not in the trace, because bgLog is quiet while the tab is focused.
        lastAimed ? `lastAimed=${lastAimed}` : null,
        missedMoves.n ? `missed=${missedMoves.n} (last ${missedMoves.last})` : null,
        // asked vs drawn: the gap is the coalescing
        `overlay=${overlayDraws}/${overlayMsgs} drawn/asked`,
        `scrape=${scrapeCount} avg ${scrapeCount ? (scrapeMs / scrapeCount).toFixed(1) : 0}ms`,
    ].filter(Boolean).join('  '),
    detectVariant: () => variantFacts(),
    // apply_explorer: the fixed-size box grows to fit the book block or its one-line status (the overlay never scrolls)
    setPanelBook: (mode) => setPanelBook(mode),
    // the title bar's minimize button lives out here, so its hotkey is answered here too
    toggleMinimize: () => toggleMinimizeOverlay(),
    // apply_language: the title bar's tooltips and accessible names follow a language switch
    labelBar: () => labelPanelBar(),
    // apply_compact: the panel is a fixed-size scaled box (see setPanelCompact); also syncs the title-bar icon
    setPanelCompact: (on) => {
        setPanelCompact(on);
        const icon = overlayEl(PANEL_OVERLAY_ID)?.querySelector('.mephisto-overlay-compact');
        // the glyph only -- `icon.textContent` would take the shortcut hint with it
        const glyph = icon?.querySelector('.mephisto-bar-glyph') || icon;
        if (glyph) glyph.textContent = on ? '▤' : '▣';
    },
    // an engine/variant/elo change rebuilds the panel (a page reload would reload the SITE)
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
    moveGen++;
    endMoving();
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
// (do_hotkey in popup.js). Bindings and the combo rule live in config-store.js.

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
const COMPACT_H = 280;     // compact's ceiling: status/move/score, up to 3 lines and the pinned quick
                           // settings (board, tabs and panels hidden). Keep in sync with popup.css .mephisto-compact
const COMPACT_MIN_H = 150; // compact's floor; compactContentH() fits the box between the two
let panelCompact = false;  // popup.js owns the setting; this mirrors it for the sizing math below (read
                           // from the store at each open too, see toggleOverlay)
const BOOK_H = 146;        // extra height for the opening-explorer overlay (heading, the 14px W/D/L header
                           // and 5 book moves at 21px, no scrolling). Keep in sync with popup.css body.mephisto-book.
const BOOK_NOTE_H = 27;    // the explorer's one-line status alone (Out of book, unavailable): the 6px gap
                           // + one 21px row. Keep in sync with popup.css body.mephisto-book-note.
let panelBook = false;     // likewise mirrored (false, 'book' or 'note'): the overlay only grows the panel while it's shown
const panelH = () => panelCompact ? COMPACT_H
    : (POPUP_H + (panelBook === 'book' ? BOOK_H : panelBook === 'note' ? BOOK_NOTE_H : 0));
const POPUP_W = 568;       // the popup page's fixed layout size (popup.css html,body)
const POPUP_H = 646; // matches popup.css body height (whichever column is taller)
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
// the window listeners one open of the panel registers; removeOverlay drops them, or each reopen
// pinned a dead panel in memory
let overlayListeners = null;
// Which open of the panel is current: bumped on every close and compared after every await, so a
// click during the asset wait cannot build a second panel.
let overlayOpenGen = 0;
function saveOverlayBox(wrap) {
    const r = wrap.getBoundingClientRect();
    saveSiteValue('box', {left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width),
                          opacity: panelOpacity, dock: panelDock});
}

// Apply both to the panel now: on load, on a change, and on a window resize (a docked panel follows it).
function applyPanelStyle() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    if (!wrap) return;
    // Minimized is opacity 0: written here on any resize, it came back as an unclickable ghost.
    if (!overlayEl(RESTORE_BADGE_ID)) wrap.style.opacity = String(Math.max(40, Math.min(100, panelOpacity)) / 100);
    // a window made shorter keeps the grip reachable too
    const frame = wrap.querySelector('.mephisto-panel-box');
    if (frame) keepPanelInView(wrap, frame);
    if (panelDock === 'free') {
        // ...and so does a narrower one: a panel dragged to x 1200 sat wholly outside a window
        // snapped to 1024 px, the engine and autoplay running out of sight. It slides left until its
        // right edge is back in (size kept, a wider one stops at 0), under the same rules as the
        // bottom. A right-anchored one (the fresh-install spot) follows the edge by itself.
        if (frame && frame.style.pointerEvents !== 'none' && wrap.style.right !== '0px') {
            const r = wrap.getBoundingClientRect();
            const vw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
            if (r.right > vw && r.left > 0) wrap.style.left = `${Math.max(0, Math.round(vw - r.width))}px`;
        }
        return;
    }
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
    // clamp back into the viewport (saved on a bigger screen / window since resized)
    const width = Math.min(Math.max(box.width, 340), Math.round(window.innerWidth * 0.95));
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
        // realm; the toolbar popup closes on the click that starts the drag. popup.js is loaded here
        // as a content script, so MephistoPanel exists unbooted too: its read then ran and was dropped.
        if (self.MephistoPanel?.isBooted?.() && self.MephistoPanel.snapWithCrop) self.MephistoPanel.snapWithCrop(crop);
        else console.warn('Mephisto: drag-select needs the floating panel (the toolbar popup closes when you click the page)');
    });
}

// Blur the opponent's name and avatar on the PAGE (opt-in; the one feature that adds a <style> to the
// page). These selectors are guesses about the site's markup that nothing else corroborates, so
// applyHideOpponent counts its matches for the diagnostics. Only the TOP box, the opponent's (oppBox
// swaps it on a flipped board).
const HIDE_OPP_SELECTORS = [
    // chess.com -- the top player box across its layouts: name, tagline name, avatar
    '#board-layout-player-top .user-username-component', '#board-layout-player-top .cc-user-username-component',
    '#board-layout-player-top [data-test-element="user-tagline-username"]', '#board-layout-player-top .user-tagline-username',
    '#board-layout-player-top .player-avatar', '#board-layout-player-top .user-avatar-component',
    '.player-top .user-username-component', '.player-top .cc-user-username-component',
    '.player-top .player-avatar', '.player-top .user-avatar-component',
    '.board-layout-top .cc-user-username-component', '.board-layout-top .user-avatar-component',
    // lichess -- the top player row beside the board
    '.ruser-top a', '.ruser-top .name',
].join(', ');

// Is the opponent streaming? Their name off the top player box; the lookup is a worker-side call.
const OPP_NAME_SELECTORS = [
    // chess.com: the top player box, across the layouts it ships
    '.player-top .user-username-component', '.player-component.player-top .user-username-component',
    '#board-layout-top .user-username-component', '.board-layout-top .cc-user-username-component',
    '#board-layout-player-top .user-username-component',
    // lichess: the top player row beside the board
    '.ruser-top .user-link name', '.ruser-top .user-link', '.ruser-top .name',
];
const oppBox = (sel) => boardFlippedFromSide() ? sel.replace(/-top\b/g, '-bottom') : sel;
function opponentUsername() {
    for (const sel of OPP_NAME_SELECTORS) {
        const el = document.querySelector(oppBox(sel));
        const raw = (el?.textContent || '').trim();
        // "GM Hikaru (3210)" -> "Hikaru"
        const name = raw.replace(/\s*\(\d+\)\s*$/, '').replace(/^(GM|IM|FM|WGM|WIM|WFM|CM|NM|WCM|WNM|LM|BOT)\s+/i, '').trim();
        if (/^[\w.-]{2,30}$/.test(name)) return name;
    }
    return null;
}
// The opponent's rating, for Maia-2's "use opponent's rating", read only while that engine is selected.
// lichess markup checked on lichess TV; chess.com unverified (the panel's number box is the fallback).
const OPP_RATING_SELECTORS = [
    '.ruser-top rating',
    '#board-layout-player-top [data-cy="user-tagline-rating"]', '.board-layout-top [data-cy="user-tagline-rating"]',
    '#board-layout-player-top .user-tagline-rating', '.player-top .user-tagline-rating',
];
function opponentRating() {
    for (const sel of OPP_RATING_SELECTORS) {
        const m = /(\d{3,4})/.exec(document.querySelector(oppBox(sel))?.textContent || '');
        if (m && +m[1] >= 100 && +m[1] <= 3500) return +m[1];
    }
    return null;
}
let streamerAsked = null;   // one lookup per opponent, not per scrape
// A failed lookup un-latches but waits before asking again, so a rate limit is not prolonged.
// Same two minutes as the panel's LOOKUP_RETRY_MS.
const STREAMER_RETRY_MS = 2 * 60 * 1000;
let streamerFailed = null;  // {name, at}: the last lookup that failed
function maybeCheckStreamer() {
    if (!config.streamer_alert) return;
    const name = opponentUsername();
    if (!name || name === streamerAsked) return;
    if (streamerFailed?.name === name && Date.now() - streamerFailed.at < STREAMER_RETRY_MS) return;
    streamerAsked = name;
    const unlatch = () => {
        if (streamerAsked === name) streamerAsked = null;
        streamerFailed = {name, at: Date.now()};
    };
    try {
        chrome.runtime.sendMessage({streamerLookup: {site, username: name}}, (res) => {
            void chrome.runtime.lastError;
            if (!res || res.error) { unlatch(); return; }
            if (streamerFailed?.name === name) streamerFailed = null;
            if (!res.live) return;
            bgLog('opponent is streaming');   // no name: the trace ring goes into public bug reports
            sendToPanel({streamerNotice: true, username: name, channel: res.channel || null});
        });
    } catch (e) { unlatch(); /* worker asleep; the next push asks again */ }
}

let hideOppMatched = null;   // last match count, for the diagnostics; null = never applied

let hideOppStyle = null;      // by reference: an id on a node in the page is a name the page can look up
// A finished or reloaded lichess game has no .ruser-top row, only the meta panel that lists both
// players by colour, so the opponent's colour row is added there.
function hideOppSelector() {
    let sel = oppBox(HIDE_OPP_SELECTORS);
    if (site === 'lichess') {
        const me = playerColor() || getOrientation();   // no clocks on a finished game: the board's own side
        if (me === 'white' || me === 'black')
            sel += `, .game__meta__players .player.${me === 'white' ? 'black' : 'white'} .user-link`;
    }
    return sel;
}
function applyHideOpponent(on) {
    if (!on) { hideOppStyle?.remove(); hideOppStyle = null; hideOppMatched = null; return; }
    const sel = hideOppSelector();
    if (!hideOppStyle?.isConnected) {
        const st = document.createElement('style');
        hideOppStyle = st;
        (document.head || document.documentElement).appendChild(st);
    }
    // blur rather than hide: the layout stays intact, so the page looks normal
    const css = `${sel} { filter: blur(6px) !important; }`;
    if (hideOppStyle.textContent !== css) hideOppStyle.textContent = css;
    // A stylesheet matching nothing looks like one that works, so count and say so once. Re-counted on
    // every config push and new position: these boxes render after the board.
    let n = 0;
    try { n = document.querySelectorAll(sel).length; } catch (e) { n = -1; }
    if (n !== hideOppMatched) {
        hideOppMatched = n;
        bgLog('hide opponent', {matched: n, site});
        if (n === 0) {
            console.warn('Mephisto: Hide Opponent Name matched nothing on this page - the site has ' +
                         'most likely renamed the classes it used to use.');
        }
    }
}

// Clear everything drawn on the board and stop scraping. The host div and its closed root go too,
// except while a screen-select veil is up: its own tear-down clears dragVeil.
function clearPageDraws() {
    dropPendingOverlay('evalbar');   // a queued frame must not repaint what we just took off
    dropPendingOverlay('hint');
    clearEvalBar();
    clearHintArrow();
    clearMoveClass();
    for (const kind of ['hint', 'bar', 'moveClass']) overlayFollow(kind, null);
    clearInterval(userArrowTimer); userArrowTimer = null;
    drawUserArrows([]);
    if (!dragVeil) { overlayHost?.remove(); overlayHost = null; overlayRoot = null; }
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

// The box grows to its CONTENT (measured: 648px of content in a 540px box clipped the bottom rows),
// with panelH() as the floor and the viewport as the ceiling, past which popup.css lets the body scroll.
function panelContentH(frame) {
    const body = frame.querySelector('#mephisto-panel-body');
    return body ? body.scrollHeight : 0;
}

// Compact fits its content: the fixed 280px left about 150px blank in both columns with no engine lines
// (rig, lichess at 1580x1020: the left column ended at 91px, the pinned quick settings at 134px). The
// height each column needs, in unscaled px: the left column's rows, then a visible notice and the button
// row, which are absolute at the bottom; the pinned quick settings on the right.
function compactContentH(frame) {
    const body = frame.querySelector('#mephisto-panel-body');
    if (!body) return COMPACT_H;
    const fitScale = frame.getBoundingClientRect().height / (frame.offsetHeight || 1) || 1;
    const bodyTop = body.getBoundingClientRect().top;
    const bottomOf = (el) => (el.getBoundingClientRect().bottom - bodyTop) / fitScale + body.scrollTop;
    const isShown = (el) => el && !el.hidden && el.offsetHeight > 0;
    let leftEnd = 0;
    for (const el of body.children) {
        const pos = getComputedStyle(el).position;
        if (isShown(el) && pos !== 'absolute' && pos !== 'fixed') leftEnd = Math.max(leftEnd, bottomOf(el));
    }
    const underH = (el) => isShown(el) ? el.offsetHeight + (parseFloat(getComputedStyle(el).bottom) || 0) : 0;
    let belowH = underH(body.querySelector('#config'));
    for (const id of ['#update-notice', '#calibrate-notice', '#engine-notice']) belowH = Math.max(belowH, underH(body.querySelector(id)));
    const pinnedEl = body.querySelector('#quick-settings .qs-pinned');
    const needH = Math.max(leftEnd + 6 + belowH, isShown(pinnedEl) ? bottomOf(pinnedEl) + 8 : 0);
    return Math.ceil(Math.min(COMPACT_H, Math.max(COMPACT_MIN_H, needH)));
}
// Grow-only while compact stays on: the line count and the reason row change every move, and a box that
// shrank and grew with them would move the button row under the cursor. setPanelCompact() starts over.
let compactFitH = 0;

// The frame height resizePanelBox sets at the panel's live scale. One copy for it and the content
// watcher: the watcher's own max(panelH, content) never matched a ceiling-capped height, so content
// taller than the ceiling re-ran the resize on every mutation burst (~7 a second while lines stream).
function panelTargetH(wrap, frame) {
    if (panelCompact) return Math.max(compactFitH, compactContentH(frame));   // grow-only, see compactFitH
    let h = panelH();
    const scale = wrap.offsetWidth / POPUP_W;  // the live scale: the user may have resized the panel
    const content = panelContentH(frame);
    const ceiling = Math.floor(Math.max(240, (window.innerHeight - 60) / (scale || 1)));
    if (content > h) h = Math.min(content, Math.max(h, ceiling));
    return h;
}

function resizePanelBox() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    const frame = wrap?.querySelector('.mephisto-panel-box');
    if (!wrap || !frame) return;
    let scale = wrap.offsetWidth / POPUP_W; // the live scale: the user may have resized the panel
    const h = panelTargetH(wrap, frame);
    if (panelCompact) compactFitH = h;
    // The height follows the width, so a width saved in a taller window (or a window made shorter)
    // stood taller than the window: a 681 px panel was 799 px in a 700 px window, its last rows and
    // the only resize grip below the fold. The width is cut to where the box fits, the grip's rule
    // (340 the floor, 95% of the width the cap). Not saved: the next drag or resize stores it. Not
    // during a drag, grip resize or minimize, as keepPanelInView.
    if (frame.style.pointerEvents !== 'none') {
        const fitW = Math.min(Math.max(Math.floor((panelViewH() - 24) / h * POPUP_W), 340),
            Math.round(window.innerWidth * 0.95));
        if (wrap.offsetWidth > fitW) {
            scale = fitW / POPUP_W;
            wrap.style.width = `${fitW}px`;
            frame.style.transform = `scale(${scale})`;
        }
    }
    frame.style.height = `${h}px`;
    wrap.style.height = `${Math.round(24 + h * scale)}px`;
    keepPanelInView(wrap, frame);
}

// The visible height: innerHeight counts a classic horizontal scrollbar, which would cover the grip.
function panelViewH() {
    return Math.min(window.innerHeight, document.documentElement.clientHeight || window.innerHeight);
}

// The bottom, where the resize grip is, stays inside the window: a box saved lower or in a taller
// window, or grown by its content, reopened with its grip out of reach (rig: grip at y 980 of 950).
// Here, not in readOverlayBox: only now are compact, book and the content height known. It moves the
// box up and keeps its size. It saves nothing itself, but the next drag, resize or Opacity/Dock change
// stores the spot it moved to. A box taller than the window goes to the top. Not during a drag, a
// grip resize, a minimize or a click-through: the frame's pointer-events are 'none' then, and each
// of those runs it again when it ends.
function keepPanelInView(wrap, frame) {
    if (frame.style.pointerEvents === 'none') return;
    const r = wrap.getBoundingClientRect(), vh = panelViewH();
    if (r.bottom <= vh || r.top <= 0) return;
    wrap.style.top = `${Math.max(0, Math.round(vh - r.height))}px`;
}

// Re-size when the content changes shape: debounced, and only when the height would differ.
let panelGrowTimer = null;
function watchPanelContent(frame) {
    const body = frame.querySelector('#mephisto-panel-body');
    if (!body || body.dataset.mephistoGrowWatched) return;
    body.dataset.mephistoGrowWatched = '1';
    const obs = new MutationObserver(() => {
        if (panelGrowTimer) return;
        panelGrowTimer = setTimeout(() => {
            panelGrowTimer = null;
            const wrap = overlayEl(PANEL_OVERLAY_ID);
            const f = wrap?.querySelector('.mephisto-panel-box');
            if (!f) return;
            if (Math.abs(parseFloat(f.style.height) - panelTargetH(wrap, f)) > 1) resizePanelBox();
        }, 150);
    });
    obs.observe(body, {childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class']});
}

// Compact mode's resize half: the panel is a fixed POPUP_W x POPUP_H box that we scale, so hiding
// content cannot shrink it by itself. No-op in the toolbar popup (no overlay there).
function setPanelCompact(on) {
    panelCompact = !!on;
    compactFitH = 0;
    resizePanelBox();
}

// the opening-explorer overlay adds a block under the alternative lines
function setPanelBook(mode) {
    panelBook = mode === 'note' ? 'note' : mode ? 'book' : false;   // a bare true is the full book block
    resizePanelBox();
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

// Keyboard focus ring for the bar buttons and the badge: Materialize's button:focus sets outline none
// (and a teal background, which the buttons' inline background beats). The hover tint needs !important
// for the same reason, the other way round: their inline background:none beat a plain :hover rule.
const BAR_FOCUS_CSS = '\n.mephisto-overlay-compact:focus-visible, .mephisto-overlay-min:focus-visible, ' +
    '.mephisto-overlay-close:focus-visible { outline: 2px solid #8ab4f8; outline-offset: -2px; border-radius: 4px; }\n' +
    `#${RESTORE_BADGE_ID}:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }\n` +
    '.mephisto-overlay-compact:hover, .mephisto-overlay-min:hover, .mephisto-overlay-close:hover ' +
    '{ background: rgba(255,255,255,0.14) !important; border-radius: 4px; color: #fff !important; }\n' +
    `#${RESTORE_BADGE_ID}:hover { background: #444 !important; }\n`;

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
    if (overlayEl(RESTORE_BADGE_ID)) return;
    // a button, so Tab reaches it and Enter or Space restores; a div was mouse-only
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.id = RESTORE_BADGE_ID;
    // read on hover and focus too: Autoplay can be switched by its hotkey while minimized
    const label = () => { const text = badgeLabel(); badge.title = text; badge.setAttribute('aria-label', text); };
    label();
    badge.textContent = '♞';
    badge.style.cssText = `position: fixed; ${restoreBadgeSpot()} z-index: 2147483646; ` +
        'width: 38px; height: 38px; border-radius: 50%; display: flex; align-items: center; ' +
        'justify-content: center; cursor: pointer; background: #2d2d2d; color: #eee; border: 0; ' +
        'padding: 0; margin: 0; appearance: none; font-family: inherit; ' +
        'font-size: 22px; line-height: 1; box-shadow: 0 3px 12px rgba(0,0,0,0.5); user-select: none;';
    badge.addEventListener('pointerenter', label);
    badge.addEventListener('focus', label);
    badge.addEventListener('click', () => restoreOverlay(wrap, badge));
    keyboardPressable(badge);
    // minimized from the keyboard: focus would stay on a control that is now invisible and click-through
    const hadFocus = !!wrap.matches?.(':focus-within');
    getOverlayRoot().appendChild(badge);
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
// hotkeys stay dead until the panel boots. The bar's class, but BAR_FOCUS_CSS arrives with the assets:
// it rings the button only if a panel loaded earlier on this page; else the browser's default ring shows.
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

// The panel's title bar: the brand, a slot for the status line and health dot, and the compact,
// minimise and close buttons.
function buildPanelBar() {
    // the controls are buttons, so Tab and Enter reach them: Materialize's button defaults are reset inline
    const BAR_BTN = 'display: inline-flex; align-items: center; height: 24px; ' +
        'background: none; border: 0; margin: 0; color: inherit; font-family: inherit; appearance: none;';
    const bar = document.createElement('div');
    bar.style.cssText = 'height: 24px; background: #2d2d2d; color: #ddd; display: flex; ' +
        'align-items: center; justify-content: space-between; padding: 0 10px; ' +
        'font: 12px Roboto, sans-serif; cursor: move; user-select: none;';
    // the brand, then a slot the panel's status line and engine-health dot are moved into (movePanelStatusIntoBar)
    bar.innerHTML = '<span style="display: flex; align-items: center; gap: 7px; min-width: 0;">' +
        '<span style="flex: none;">Mephisto</span>' +
        '<span class="mephisto-bar-slot" style="display: flex; align-items: center; gap: 6px; ' +
        'min-width: 0; overflow: hidden;"></span>' +
        '</span>' +
        '<span style="display: flex; align-items: center; gap: 2px;">' +
        // the glyph has its own span, so the compact swap keeps the shortcut hint beside it
        // each button is an inline flex box centring its glyph and the "(V)" hint popup.js appends: as
        // inline text the hint sat on the bigger glyph's baseline, 2.5 px under the bar's centre
        // titles and aria-labels: labelPanelBar, below
        '<button type="button" class="mephisto-overlay-compact" ' +
        'style="cursor: pointer; padding: 0 6px; font-size: 13px; line-height: 1; ' + BAR_BTN + '">' +
        '<span class="mephisto-bar-glyph">▣</span></button>' +
        '<button type="button" class="mephisto-overlay-min" ' +
        'style="cursor: pointer; padding: 0 6px; font-size: 18px; line-height: 1; ' + BAR_BTN + '">–</button>' +
        '<button type="button" class="mephisto-overlay-close" ' +
        'style="cursor: pointer; padding: 0 4px; font-size: 14px; line-height: 1; ' + BAR_BTN + '">✕</button>' +
        '</span>';
    labelPanelBar(bar);
    return bar;
}

// Status line and engine-health dot are MOVED into the title bar (popup.js still finds them by id
// through the shadow root). Inline sizes: popup.css's rules do not reach outside the panel body.
function movePanelStatusIntoBar(bar, panelBody) {
    const barSlot = bar.querySelector('.mephisto-bar-slot');
    const barStatus = panelBody.querySelector('#game-detection');
    const barHealth = panelBody.querySelector('#engine-health');
    if (barSlot && barStatus) {
        // margin, height and line-height too: popup.css's #game-detection rule (4 px over, 2 under, an 18 px
        // line) still reaches it here and lifted the text 2.5 px above the bar's centre
        barStatus.style.cssText = 'width: auto; height: auto; margin: 0; font: 11px/16px Roboto, sans-serif; ' +
            'color: #9aa0a6; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;';
        barSlot.appendChild(barStatus);
        mirrorStatusTitle(barStatus);
        panelBody.classList.add('mephisto-bar-host');
    }
    if (barSlot && barHealth) {
        // property by property: an inline `background` would beat the .ok/.down rules, and
        // refresh_engine_health owns `display`
        for (const [k, v] of [['position', 'static'], ['top', 'auto'], ['right', 'auto'],
                              ['flex', 'none'], ['width', '7px'], ['height', '7px']]) {
            barHealth.style.setProperty(k, v);
        }
        barSlot.appendChild(barHealth);
    }
}

// The resize grip: rescales the whole panel (aspect-locked: the layout is fixed, the SCALE changes)
function makeResizeGrip() {
    const grip = document.createElement('div');
    grip.className = 'mephisto-overlay-grip';
    grip.title = uiText('panel.grip.resize', 'Resize');
    grip.style.cssText = 'position: absolute; right: 0; bottom: 0; width: 18px; height: 18px; ' +
        'cursor: nwse-resize; z-index: 10; ' +
        'background: linear-gradient(135deg, transparent 50%, rgba(120,120,120,0.7) 50%); ' +
        'border-bottom-right-radius: 8px;';
    return grip;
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
    placeholder.style.cssText = `position: fixed; top: ${defaultPanelTop()}px; right: 0; z-index: 2147483646; ` +
        'width: 220px; padding: 12px 14px; border-radius: 8px; background: #23242a; color: #e6e6e6; ' +
        'font: 13px/18px -apple-system, "Roboto", system-ui, sans-serif; ' +
        'box-shadow: 0 6px 24px rgba(0,0,0,0.45);';
    placeholder.textContent = uiText('panel.boot.starting', 'Mephisto - starting…');
    overlayRoot.appendChild(placeholder);
    const assetsAsked = Date.now();
    const myOpen = ++overlayOpenGen;
    const slow = setTimeout(() => {
        placeholder.textContent = uiText('panel.boot.slow', 'Mephisto - waiting for the extension’s ' +
            'background worker. It can be slow to start after a browser restart.');
    }, 2500);

    // The saved language's table rides beside the assets, so the panel paints translated (see below).
    let langReady = null;
    try { langReady = self.MephistoPanel?.preloadLanguage?.(); } catch (e) { /* English then */ }
    try { self.MephistoPanel?.preloadPieces?.(); } catch (e) { /* the panel asks for them itself */ }
    let assets;
    try {
        // only the chosen board theme's texture is inlined (784 KB of the old payload was the other two)
        let boardTheme = null;
        try { boardTheme = JSON.parse(MephistoConfig.get('board')) || null; } catch (e) { /* unset */ }
        assets = await Promise.race([
            chrome.runtime.sendMessage({getPanelAssets: {board: boardTheme, askedAt: assetsAsked}}),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after 20s')), 20000)),
        ]);
    } catch (e) {
        clearTimeout(slow);
        bgLogAlways('panel assets failed', {ms: Date.now() - assetsAsked, why: String(e && e.message || e)});
        placeholderFailed(placeholder, uiText('panel.boot.failed_start', 'Mephisto could not start: {why}. ' +
            'Reload this page, or reload the extension on chrome://extensions.', {why: e && e.message || e}));
        return;   // the placeholder stays, so the failure is visible
    }
    clearTimeout(slow);
    bgLogAlways('panel assets', {ms: Date.now() - assetsAsked});
    // Built before the table landed, a German panel painted in English and switched a moment later, on
    // every open. Capped, so a slow locale costs a flash, never a panel.
    if (langReady) await Promise.race([langReady, new Promise(r => setTimeout(r, LANG_WAIT_MS))]);
    try { await MephistoConfig.ready; } catch (e) { /* an empty cache: not compact, as before */ }
    await loadSiteValues();
    // dismissed or reopened while the worker was answering
    if (myOpen !== overlayOpenGen || !placeholder.isConnected) {
        bgLogAlways('panel open cancelled while waiting for assets', {ms: Date.now() - assetsAsked});
        return;
    }
    if (!assets || assets.error || !assets.html) {
        bgLogAlways('panel assets unavailable', {error: assets && assets.error});
        placeholderFailed(placeholder, assets?.error
            ? uiText('panel.boot.failed_load_why', 'Mephisto could not load its panel: {why}. Try reloading this page.',
                {why: assets.error})
            : uiText('panel.boot.failed_load', 'Mephisto could not load its panel. Try reloading this page.'));
        return;
    }
    placeholder.remove();   // replaced by the real panel below
    // popup.js applies Compact only after its own config await, past the first resizePanelBox below.
    // Sized at the full 646 px first, a compact panel parked low was pushed up ~300 px by keepPanelInView
    // and stayed there once it shrank (and the next drag saved that spot). Read here, it starts right.
    try { panelCompact = !!JSON.parse(MephistoConfig.get('compact')); } catch (e) { panelCompact = false; }
    // saved geometry wins (drag/resize persists it); fresh installs get the scaled default at top-right,
    // under the site's top bar
    const saved = readOverlayBox();
    const startW = saved ? saved.width : Math.round(POPUP_W * OVERLAY_SCALE);
    let scale = startW / POPUP_W;
    const wrap = document.createElement('div');
    wrap.id = PANEL_OVERLAY_ID;
    wrap.style.cssText = 'position: fixed; z-index: 2147483646; ' +
        (saved ? `top: ${saved.top}px; left: ${saved.left}px; ` : `top: ${defaultPanelTop()}px; right: 0; `) +
        `width: ${startW}px; height: ${Math.round(24 + POPUP_H * scale)}px; ` +
        'border-radius: 8px; overflow: hidden; background: #f0f0f0; ' +
        'box-shadow: 0 6px 24px rgba(0,0,0,0.45);';

    const bar = buildPanelBar();

    // The panel itself, as a plain div in the closed root, not an iframe: a browsing context shows in
    // window.length, which a closed shadow root does not hide.
    const frame = document.createElement('div');
    frame.className = 'mephisto-panel-box';
    frame.style.cssText = `width: ${POPUP_W}px; height: ${POPUP_H}px; border: none; display: block; background: #f0f0f0; ` +
        `overflow: hidden; transform: scale(${scale}); transform-origin: top left;`;
    const panelBody = document.createElement('div');
    panelBody.id = 'mephisto-panel-body'; // stands in for popup.html's <body> (CSS is rehomed onto it)
    panelBody.innerHTML = assets.html;
    frame.appendChild(panelBody);

    movePanelStatusIntoBar(bar, panelBody);
    if (!overlayRoot.querySelector('style[data-mp]')) {
        const style = document.createElement('style'); // scoped to the shadow root; never touches the page
        style.setAttribute('data-mp', '');
        style.textContent = assets.css + BAR_FOCUS_CSS;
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
        self.MephistoPanel.initPanel(overlayRoot, mephistoTabId);
        // the markup is in place: from then on the box follows its content
        watchPanelContent(frame);
        resizePanelBox();
    } catch (e) {
        console.warn('Mephisto: panel failed to start', e);
    }

    // every window listener below goes under one signal, aborted by removeOverlay
    overlayListeners?.abort();
    overlayListeners = new AbortController();
    const signal = overlayListeners.signal;
    // corner-drag resize; persists like drag does
    let resizing = false, resizeAt = null;
    grip.addEventListener('mousedown', e => {
        if (!panelPress(e)) return;
        resizing = true;
        frame.style.pointerEvents = 'none'; // the panel must not eat mousemove mid-resize
        const rect = wrap.getBoundingClientRect();
        const vw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
        // a panel on the right edge (Dock Right, the fresh-install spot, or dragged there) keeps that
        // edge and grows to the left, see gripResizeW
        resizeAt = {fromX: e.clientX, fromY: e.clientY, startW: rect.width, top: rect.top,
                    right: panelDock === 'right' || rect.right >= vw - 1 ? rect.right : null};
        // positioned by left and top from here: a right-anchored panel's left follows its width below
        wrap.style.left = `${rect.left}px`;
        wrap.style.top = `${rect.top}px`;
        wrap.style.right = 'auto';
        e.preventDefault();
        e.stopPropagation();
    });
    window.addEventListener('mousemove', e => {
        if (!resizing) return;
        // the frame's own height, which is panelH() or more: a grown panel lost its bottom rows
        const frameH = parseFloat(frame.style.height) || panelH();
        const w = gripResizeW(resizeAt, e.clientX, e.clientY, frameH);
        scale = w / POPUP_W;
        wrap.style.width = `${w}px`;
        wrap.style.height = `${Math.round(24 + frameH * scale)}px`;
        frame.style.transform = `scale(${scale})`;
        if (resizeAt.right !== null) wrap.style.left = `${Math.round(resizeAt.right - w)}px`;
    }, {signal});
    window.addEventListener('mouseup', () => {
        if (!resizing) return; // see the drag mouseup below for why this must be conditional
        resizing = false;
        // the minimize hotkey may have fired mid-resize: see the drag mouseup below
        if (!overlayEl(RESTORE_BADGE_ID)) frame.style.pointerEvents = 'auto';
        // re-dock (no-op for `free`) before persisting the box: the resize placed it by its left edge,
        // and a right-docked one goes back to `right: 0`
        applyPanelStyle();
        saveOverlayBox(wrap);
    }, {signal});

    // drag by the title bar
    let dragFromX, dragFromY, startLeft, startTop, dragging = false, dragMoved = false;
    bar.addEventListener('mousedown', e => {
        if (!panelPress(e)) return;
        // A press anywhere on a bar button (its glyph and its shortcut hint are child spans) is that
        // button's: a drag from it moved the panel under the cursor, the mouseup landed on the same
        // button, and its click then toggled Compact or minimized the panel too.
        if (e.target.closest('.mephisto-overlay-compact, .mephisto-overlay-min, .mephisto-overlay-close')) return;
        dragging = true; dragMoved = false;
        frame.style.pointerEvents = 'none';
        const rect = wrap.getBoundingClientRect();
        [dragFromX, dragFromY, startLeft, startTop] = [e.clientX, e.clientY, rect.left, rect.top];
        e.preventDefault();
    });
    window.addEventListener('mousemove', e => {
        if (!dragging) return;
        // a click is not a drag: a few pixels of hand tremor on a press must not move the panel
        if (!dragMoved && Math.abs(e.clientX - dragFromX) < 4 && Math.abs(e.clientY - dragFromY) < 4) return;
        // Inside the window across too: Chrome keeps sending mousemove past the window's edge while
        // the button is held, and a panel dropped out there (close button included) stayed out of
        // sight until a reopen. The same rule as a window resize: the whole panel in, a wider one at 0.
        const vw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
        const maxLeft = Math.max(0, vw - wrap.getBoundingClientRect().width);
        dragMoved = true;
        wrap.style.left = `${Math.min(Math.max(0, startLeft + e.clientX - dragFromX), maxLeft)}px`;
        // ...and not past the bottom either: dropped there, the grip was out of reach and the next
        // content change snapped the panel up by itself
        const maxTop = Math.max(0, panelViewH() - wrap.getBoundingClientRect().height);
        wrap.style.top = `${Math.min(Math.max(0, startTop + e.clientY - dragFromY), maxTop)}px`;
        wrap.style.right = 'auto';
    }, {signal});
    window.addEventListener('mouseup', () => {
        // Only a real drag-end may touch the frame: this fires on every page mouseup, and an explicit
        // 'auto' re-armed the invisible MINIMIZED panel to eat clicks.
        if (!dragging) return;
        dragging = false;
        // ...nor may a drag that the minimize hotkey interrupted: the key works with the button held
        if (!overlayEl(RESTORE_BADGE_ID)) frame.style.pointerEvents = 'auto';
        // a click on the bar is not a drag: it would store a right-docked panel as undocked
        if (!dragMoved) return;
        // dragging a docked panel undocks it, unless it still touches its edge: moved only up or down,
        // a right-docked panel keeps its right edge as a left-docked one keeps left 0 (the old check
        // was left !== 0 alone, so every vertical move of a right-docked panel undocked it)
        if (panelDock !== 'free') {
            const r = wrap.getBoundingClientRect();
            const vw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
            if (panelDock === 'left' ? r.left !== 0 : Math.abs(r.right - vw) > 1) {
                panelDock = 'free';
                // the Dock select reads its value only on open; tell it
                self.MephistoPanel?.panelStyleChanged?.();
            } else {
                applyPanelStyle(); // anchored by right: 0 again, so it follows the next window resize
            }
        }
        saveOverlayBox(wrap);
    }, {signal});
    applyPanelStyle();
    // the size first, then the spot: a narrower or shorter window can need both
    window.addEventListener('resize', () => { resizePanelBox(); applyPanelStyle(); }, {signal});
}

// Help mode: the engine's best move as an arrow on the site's board, to play yourself.

const HINT_OVERLAY_ID = 'mephisto-hint-overlay';
let lastHintKey = null;

// the label rows at each hinted square, in squares: the first row's centre (a 0.28-square pill, 0.36
// from the head, as before the rows), then one row's height
const HINT_LABEL_Y = 0.36, HINT_LABEL_STEP = 0.30;
let hintLabelRows = {};   // target square -> rows the hint marks fill below its centre

function clearHintArrow() {
    lastHintKey = null;
    hintLabelRows = {};
    overlayEl(HINT_OVERLAY_ID)?.remove();
}

// The page board's arrows use the panel's opacity, clamped so they never vanish.
function arrowAlpha() {
    // a percentage (1..100); < 1 is the old fraction (1 is the slider's 1%, not 1.0)
    const raw = Number(config?.arrow_opacity);
    const pct = !Number.isFinite(raw) || raw <= 0 ? 75 : (raw < 1 ? raw * 100 : raw);
    return Math.max(0.05, Math.min(1, pct / 100)).toFixed(3);
}

// An 8x8 square's [column, row] counted from the board's top-left corner, as white sees it unless
// `flipped`.
const squareIndex8 = (coords, flipped) => !flipped
    ? [coords.charCodeAt(0) - 'a'.charCodeAt(0), 8 - parseInt(coords[1])]
    : ['h'.charCodeAt(0) - coords.charCodeAt(0), parseInt(coords[1]) - 1];

// Where the board is and where each square sits on it: a 4PC board (four rotations), ChessBase's
// canvas, a board the screen reader found in a captured image, or the DOM board. null = no board.
let fourPCGeoLogKey = null;    // last '4PC board geometry' trace, so it is sent on change only
let fourPCHintLogKey = null;   // same for '4PC hint'
function boardGeometry(fourpc, region) {
    let bounds, square, squareCenter;
    if (fourpc) {
        const geo = fourPCGeometry();
        // traced on change only (this runs per coalesced frame)
        const geoFacts = {geo: !!geo, rect: geo && [Math.round(geo.rect.left), Math.round(geo.rect.top),
                                                    Math.round(geo.rect.width)]};
        const geoKey = JSON.stringify(geoFacts);
        if (geoKey !== fourPCGeoLogKey) { fourPCGeoLogKey = geoKey; bgLogAlways('4PC board geometry', geoFacts); }
        if (!geo) return null;
        bounds = geo.rect;
        square = geo.size;
        // fourPCSquareXY returns viewport coords; the overlay sits at the board's origin
        squareCenter = (sq) => {
            const pt = fourPCSquareXY(sq, geo);
            return pt ? [pt.x - bounds.left, pt.y - bounds.top] : [0, 0];
        };
    } else {
        let flipped, readBoard = false;
        if (site === 'chessbase' && cbGeometry()) {
            // ChessBase paints on a canvas: its own model carries the rectangle (see cbGeometry)
            const g = cbGeometry();
            bounds = {left: g.x, top: g.y, width: g.size, height: g.size};
            flipped = g.flipped;
        } else if (region) {
            const dpr = window.devicePixelRatio || 1;
            bounds = {left: region.x / dpr, top: region.y / dpr, width: region.w / dpr, height: region.h / dpr};
            flipped = region.flipped; readBoard = true;
        } else {
            const board = getBoard();
            if (!board) return null;
            bounds = board.getBoundingClientRect();
            flipped = getOrientation() !== 'white';
        }
        square = bounds.width / 8;
        // a read board uses both edges, so a slightly non-square box still lands the arrows inside it
        const sqH = readBoard ? bounds.height / 8 : square;
        squareCenter = (coords) => {
            const [xIdx, yIdx] = squareIndex8(coords, flipped);
            return [(xIdx + 0.5) * square, (yIdx + 0.5) * sqH];
        };
    }
    return {bounds, square, squareCenter};
}

// an SVG layer over the board rectangle, in page coordinates, under the panel. Overflow visible: the
// move-class badge pokes ~0.06 square past its square (4 px on a 75 px one) and the arrow labels and
// rank circles past the edge rank, so the UA's `svg:not(:root) {overflow: hidden}` cut them flat on
// the board's outer files and ranks. The layer takes no clicks, so drawing past the board costs nothing.
function boardSvg(id, bounds) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = id;
    svg.setAttribute('width', bounds.width);
    svg.setAttribute('height', bounds.height);
    svg.style.cssText = `position: absolute; left: ${bounds.left + window.scrollX}px; ` +
        `top: ${bounds.top + window.scrollY}px; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; overflow: visible;`;
    return svg;
}

// The rank digit's colour on a badge filled with `fill`: black where it out-contrasts white (relative
// luminance above 0.179), as arrow_badge_ink in popup.js does for the panel board. White read 2.2:1 on
// line 3's amber and 3.5:1 on line 2's green.
function hintBadgeInk(fill) {
    if (!/^#[0-9a-fA-F]{6}$/.test(fill)) return '#fff';
    const lum = [1, 3, 5].map(i => parseInt(fill.slice(i, i + 2), 16) / 255)
        .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    return lum > 0.179 ? '#000' : '#fff';
}

// The arrows as drawn: each with its squares, the side its marks go on, and its label text, in drawing order.
function hintArrowItems(arrows, fourpc, isDrop, squareCenter) {
    // The stacking of the panel: the arrows it draws under the engine lines (PV walk, forced line,
    // tablebase pick; flagged `under`) first, in their own order, then the rest bottom-up, as the best
    // line comes first and must end on top. A plain reverse put the walk's numbered discs over line 1.
    const order = [...arrows.filter(a => a.under), ...arrows.filter(a => !a.under).reverse()];
    return order.map(arrow => {
        // side: the badge goes above the head and the label below, mirrored when the shaft climbs into
        // the head square (a label below sat on its own shaft); a drop has no shaft
        if (isDrop(arrow.move)) return {arrow, from: null, to: arrow.move.slice(2, 4), side: 1, text: String(arrow.label ?? '')};
        // a 4PC square is 2 OR 3 characters (`a1` .. `n14`), so the split cannot be a fixed offset
        const [from, to] = fourpc
            ? arrow.move.match(new RegExp(`^(${SQ4})(${SQ4})`)).slice(1, 3)
            : [arrow.move.substring(0, 2), arrow.move.substring(2, 4)];
        // The promotion piece leads the label, as SAN writes it (=N): the panel shows the piece, and a
        // bare arrow read e7e8n as a pawn push the user then queened.
        const promo = (arrow.move.match(/[qrbnk]$/i) || [])[0];
        return {arrow, from, to, side: squareCenter(to)[1] < squareCenter(from)[1] ? -1 : 1,
                text: [promo ? `=${promo.toUpperCase()}` : '', arrow.label || ''].filter(Boolean).join(' ')};
    });
}

// Arrows that end on one square share its marks: on each side of the head the rank discs sit side
// by side and the labels take one row each, best nearest the head (the reverse of the drawing
// order), past the other side's discs if any. At one fixed spot, Nxe5's and dxe5's numbers hid each
// other and their evals overprinted into one smear.
// Sets each item's disc and row; returns the per-spot counts, keyed square + side.
function stackHintMarks(items) {
    const discs = {}, rows = {};
    for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it.arrow.rank) it.disc = (discs[it.to + it.side] = (discs[it.to + it.side] || 0) + 1) - 1;
    }
    for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i], k = it.to + it.side;
        if (it.text) it.row = (rows[k] = (rows[k] ?? (discs[it.to + -it.side] ? 1 : 0)) + 1) - 1;
    }
    return {discs, rows};
}

// One arrow's marks as SVG: the shaft and head (a ring and letter for a drop), its rank disc and its label pill.
function hintItemSvg({arrow, from, to, side, text, disc, row}, discs, {bounds, square, squareCenter}, markerId) {
    const r = square * 0.17;
    let svg = '';
    const color = arrow.color || '#15781b', ink = hintBadgeInk(color);
    const stroke = Math.max(2, (arrow.width || 0.2) * square);
    const [x1, y1] = squareCenter(to);
    if (!from) {
        svg += `<circle cx="${x1}" cy="${y1}" r="${Math.max(1, square / 2 - stroke / 2)}" fill="none"` +
            ` stroke="${color}" stroke-width="${stroke}" opacity="${arrowAlpha()}"/>` +
            `<text x="${x1}" y="${y1}" text-anchor="middle" dominant-baseline="central"` +
            ` font-size="${square * 0.36}" font-weight="800" fill="${color}" stroke="#000"` +
            ` stroke-width="${square * 0.05}" paint-order="stroke"` +
            ` font-family="system-ui, sans-serif">${arrow.move[0]}</text>`;
    } else {
        const [x0, y0] = squareCenter(from);
        // pull the line back so the arrowhead tip lands on the target square's center
        const dist = Math.hypot(x1 - x0, y1 - y0) || 1;
        const xh = x1 - (x1 - x0) / dist * square * 0.4;
        const yh = y1 - (y1 - y0) / dist * square * 0.4;
        svg += `<line x1="${x0}" y1="${y0}" x2="${xh}" y2="${yh}" stroke="${color}" stroke-width="${stroke}"
            stroke-linecap="round" opacity="${arrowAlpha()}" marker-end="url(#${markerId(color)})"/>`;
    }
    // the rank and the line's eval at the head of the arrow; the label is a pill in the arrow colour
    // like the badge (arrow_badge_svg in popup.js draws the panel's the same way)
    if (arrow.rank) {
        const cx = x1 + (disc - (discs[to + side] - 1) / 2) * r * 2.1, by = y1 - side * square * 0.34;
        svg += `<circle cx="${cx}" cy="${by}" r="${r}" fill="${color}" opacity="0.92"/>` +
            `<text x="${cx}" y="${by}" text-anchor="middle" dominant-baseline="central"` +
            ` font-size="${square * 0.24}" font-weight="700" fill="${ink}"` +
            ` font-family="system-ui, sans-serif">${arrow.rank}</text>`;
    }
    if (text) {
        // escaped, not stripped: a Maia '<1%' must keep its '<'
        const safe = text.replace(/[<>&]/g, (c) => ({'<': '&lt;', '>': '&gt;', '&': '&amp;'})[c]);
        const h = square * 0.28, w = square * (0.12 + 0.16 * text.length);
        // rows that would leave the board (a target on the edge the labels point at) fold back
        // inward past the first one: clamped, rows 1, 2.. all landed on row 0's spot
        const room = side > 0 ? bounds.height - h / 2 - y1 : y1 - h / 2;   // to the edge, in px
        const fits = Math.floor((room / square - HINT_LABEL_Y) / HINT_LABEL_STEP + 1e-9);
        const at = row <= fits ? row : 2 * Math.max(fits, 0) - row;
        const ly = Math.min(bounds.height - h / 2, Math.max(h / 2, y1 + side * square * (HINT_LABEL_Y + at * HINT_LABEL_STEP)));
        svg += `<rect x="${x1 - w / 2}" y="${ly - h / 2}" width="${w}" height="${h}" rx="${h / 2}"` +
            ` fill="${color}" opacity="0.92"/>` +
            `<text x="${x1}" y="${ly}" text-anchor="middle" dominant-baseline="central"` +
            ` font-size="${square * 0.26}" font-weight="700" fill="${ink}"` +
            ` font-family="system-ui, sans-serif">${safe}</text>`;
    }
    return svg;
}

// arrows: [{move: 'e2e4' (or a drop, 'N@d5'), width: 0..0.25 squares, color, rank, label, under}, ...], best line
// first among those without `under`.
// `region`: the board the screen reader follows, {x, y, w, h, flipped} in captured-image (device) pixels.
function drawHintArrows(arrows, region) {
    // four-player moves (`m8l8`) need their own pattern and geometry; everything after is shared
    const fourpc = is4PC();
    const moveRe = fourpc ? new RegExp(`^${SQ4}${SQ4}[qrbnQRBN]?$`) : UCI_RE;
    // a crazyhouse drop (`N@d5`) has no from-square: it gets a ring and its piece letter, as the panel
    // draws it; filtered out with the moves, the best line of a drop showed nothing on the site's board
    const isDrop = m => !fourpc && DROP_RE.test(m);
    arrows = (arrows || []).filter(a => a && (moveRe.test(a.move ?? '') || isDrop(a.move ?? '')));
    // redrawn on every engine update: skip while the arrows AND the board's place are unchanged
    let where = null;
    try {
        const r = region ? null : clickableBoardBounds();
        if (r) where = [Math.round(r.left), Math.round(r.top), Math.round(r.width), getOrientation()];
    } catch (e) { /* no board to measure: the arrows alone decide */ }
    const key = JSON.stringify([arrows, region || null, where]);
    if (key === lastHintKey && overlayEl(HINT_OVERLAY_ID)) return;
    clearHintArrow();
    if (!arrows.length) return;

    const geo8 = boardGeometry(fourpc, region);
    // 4PC only, on change only: the arrows are what a "Help Mode draws nothing" report needs
    if (fourpc) {
        const hintFacts = {arrows: arrows.length, move: arrows[0]?.move, board: !!geo8};
        const hintKey = JSON.stringify(hintFacts);
        if (hintKey !== fourPCHintLogKey) { fourPCHintLogKey = hintKey; bgLogAlways('4PC hint', hintFacts); }
    }
    if (!geo8) return;
    const {bounds, squareCenter} = geo8;

    const markerId = color => `mephisto-hint-head-${color.replace(/[^\w]/g, '')}`;
    let defs = '';
    for (const color of new Set(arrows.map(a => a.color || '#15781b'))) {
        defs += `<marker id="${markerId(color)}" markerWidth="3" markerHeight="3" refX="0.1" refY="1.5" orient="auto">
            <path d="M0,0 L2.4,1.5 L0,3 Z" fill="${color}"/></marker>`;
    }

    const items = hintArrowItems(arrows, fourpc, isDrop, squareCenter);
    const {discs, rows} = stackHintMarks(items);
    const lines = items.map(item => hintItemSvg(item, discs, geo8, markerId)).join('');

    const svg = boardSvg(HINT_OVERLAY_ID, bounds);
    svg.innerHTML = `<defs>${defs}</defs>${lines}`;
    getOverlayRoot().appendChild(svg);
    lastHintKey = key;
    // Evals on Your Arrows puts its label under what sits below each head (label rows, or the discs of
    // a shaft that climbs in), now, not at its next 400 ms poll (the screen reader's region is not the
    // page board those arrows are read from)
    const below = {};
    for (const {to} of items) below[to] = rows[to + 1] ?? (discs[to + -1] ? 1 : 0);
    hintLabelRows = region ? {} : below;
    if (userArrowItems.length) drawUserArrows(userArrowItems);
}

// Evals on Your Arrows: the arrows the USER draws on the site's board, rated by the panel (USER
// ARROWS in popup.js) and labelled at each head, with the opponent's replies when asked. Markup:
//   lichess:   svg.cg-shapes > g > g[cgHash="696,696,1,e2,e4,green"]; user brushes are the four
//              in USER_ARROW_BRUSHES, the site's own shapes use pale ones.
//   chess.com: wc-chess-board svg.arrows > polygon.arrow[data-arrow="e2e4"].
// Polled at 400 ms and sent only on a change: the site rebuilds the arrow layer on every redraw.
const USER_ARROW_OVERLAY_ID = 'mephisto-userarrow-overlay';
const USER_ARROW_BRUSHES = new Set(['green', 'red', 'blue', 'yellow']);
let userArrowTimer = null, userArrowKey = null, userArrowItems = [], userArrowDrawKey = null;

function parseCgHash(hash) {
    const t = String(hash || '').split(',');
    for (let i = 0; i + 2 < t.length; i++) {
        if (/^[a-h][1-8]$/.test(t[i]) && /^[a-h][1-8]$/.test(t[i + 1]) && USER_ARROW_BRUSHES.has(t[i + 2])) return t[i] + t[i + 1];
    }
    return null;   // a circle (one square), or one of the site's own pale shapes
}

function readUserArrows() {
    let moves = [];
    if (site === 'lichess') {
        moves = [...document.querySelectorAll('cg-container svg.cg-shapes g[cgHash]')]
            .map(g => parseCgHash(g.getAttribute('cgHash')));
    } else if (site === 'chesscom') {
        moves = [...document.querySelectorAll('wc-chess-board svg.arrows polygon.arrow[data-arrow], ' +
                                              'chess-board svg.arrows polygon.arrow[data-arrow]')]
            .map(p => p.getAttribute('data-arrow'));
    }
    return [...new Set(moves.filter(m => /^[a-h][1-8][a-h][1-8]$/.test(m || '')))];
}

function syncUserArrowWatch() {
    const on = !!config?.user_arrow_evals && (site === 'lichess' || site === 'chesscom');
    userArrowKey = null;   // a (re)opened panel has not been told yet
    if (!on) {
        clearInterval(userArrowTimer); userArrowTimer = null;
        drawUserArrows([]);
        return;
    }
    if (userArrowTimer) return;
    const tick = () => {
        const moves = readUserArrows();
        const key = moves.join(' ');
        if (key !== userArrowKey) { userArrowKey = key; sendToPanel({userArrows: moves}); }
        if (userArrowItems.length) drawUserArrows(userArrowItems);   // follows a resized or moved board
        hideUnderSitePopovers();
    };
    userArrowTimer = setInterval(tick, 400);
    tick();
}

function drawUserArrows(items) {
    userArrowItems = Array.isArray(items) ? items : [];
    const geo = userArrowItems.length ? boardGeometry(false, null) : null;
    const key = geo ? JSON.stringify([userArrowItems, Math.round(geo.bounds.left), Math.round(geo.bounds.top),
                                      Math.round(geo.bounds.width), getOrientation(), hintLabelRows]) : '';
    if (key === userArrowDrawKey && (key === '' || overlayEl(USER_ARROW_OVERLAY_ID))) return;
    userArrowDrawKey = key;
    overlayEl(USER_ARROW_OVERLAY_ID)?.remove();
    if (!geo) return;
    const {bounds, square, squareCenter} = geo;
    const esc = (t) => String(t).replace(/[<>&"]/g, '');
    let body = '';
    for (const it of userArrowItems) {
        // the opponent's replies first, so the labels sit on top of them
        (it.replies || []).forEach((r, i) => {
            if (!/^[a-h][1-8][a-h][1-8]/.test(r)) return;
            const [x0, y0] = squareCenter(r.slice(0, 2)), [x1, y1] = squareCenter(r.slice(2, 4));
            const d = Math.hypot(x1 - x0, y1 - y0) || 1;
            const xh = x1 - (x1 - x0) / d * square * 0.3, yh = y1 - (y1 - y0) / d * square * 0.3;
            body += `<line x1="${x0}" y1="${y0}" x2="${xh}" y2="${yh}" stroke="#9aa0a6" stroke-width="${square * 0.07}"` +
                ` stroke-linecap="round" stroke-dasharray="${square * 0.12} ${square * 0.1}" opacity="0.9"` +
                ` marker-end="url(#mephisto-ua-head)"/>` +
                `<circle cx="${x1}" cy="${y1 - square * 0.3}" r="${square * 0.14}" fill="#5f6368" opacity="0.95"/>` +
                `<text x="${x1}" y="${y1 - square * 0.3}" text-anchor="middle" dominant-baseline="central"` +
                ` font-size="${square * 0.2}" font-weight="700" fill="#fff" font-family="system-ui, sans-serif">${i + 1}</text>`;
        });
    }
    for (const it of userArrowItems) {
        if (!it.label || !/^[a-h][1-8][a-h][1-8]/.test(it.move)) continue;
        const to = it.move.slice(2, 4), [x1, y1] = squareCenter(to);
        // the next row under a Help Mode label on the same square: drawing the hinted move put the two
        // labels 0.06 square apart, and neither could be read
        const below = HINT_LABEL_Y + (hintLabelRows[to] || 0) * HINT_LABEL_STEP;
        body += `<text x="${x1}" y="${y1 + square * below}" text-anchor="middle" dominant-baseline="central"` +
            ` font-size="${square * 0.3}" font-weight="800" fill="#fff" stroke="#000" stroke-width="${square * 0.06}"` +
            ` paint-order="stroke" font-family="system-ui, sans-serif">${esc(it.label)}</text>`;
    }
    const svg = boardSvg(USER_ARROW_OVERLAY_ID, bounds);
    svg.innerHTML = `<defs><marker id="mephisto-ua-head" markerWidth="3" markerHeight="3" refX="0.1" refY="1.5"` +
        ` orient="auto"><path d="M0,0 L2.4,1.5 L0,3 Z" fill="#9aa0a6"/></marker></defs>${body}`;
    getOverlayRoot().appendChild(svg);
}

// Move Classification's badge on the SITE's board (its own toggle), on the square the move landed on.
// Its own overlay: the hint layer is replaced on every engine frame.
const MOVECLASS_OVERLAY_ID = 'mephisto-moveclass-overlay';
let lastMoveClassKey = null;

function clearMoveClass() {
    lastMoveClassKey = null;
    overlayEl(MOVECLASS_OVERLAY_ID)?.remove();
}

function drawMoveClass(msg) {
    const sq = String(msg?.square || '');
    const fourpc = is4PC();
    const ok = fourpc ? new RegExp(`^${SQ4}$`).test(sq) : /^[a-h][1-8]$/.test(sq);
    if (!ok || !msg.glyph) return clearMoveClass();
    const key = `${sq}|${msg.glyph}|${msg.color}|${boardPlace()}`;
    if (key === lastMoveClassKey && overlayEl(MOVECLASS_OVERLAY_ID)) return;
    clearMoveClass();
    const geo = boardGeometry(fourpc, null);
    if (!geo) return;
    const {bounds, square, squareCenter} = geo;
    const [cx, cy] = squareCenter(sq);
    const r = square * 0.22;
    // top-right of the square, like the review's own board badge, so the piece stays visible
    const x = cx + square * 0.32, y = cy - square * 0.32;
    const svg = boardSvg(MOVECLASS_OVERLAY_ID, bounds);
    const glyph = String(msg.glyph).replace(/[<>&]/g, '');
    const color = /^#[0-9a-f]{3,8}$/i.test(String(msg.color || '')) ? msg.color : '#8b8987';
    svg.innerHTML =
        `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}" stroke="#1b1b1b" stroke-width="${r * 0.15}"/>` +
        `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central"` +
        ` font-size="${r * 1.15}" font-weight="700" fill="#111"` +
        ` font-family="system-ui, sans-serif">${glyph}</text>`;
    getOverlayRoot().appendChild(svg);
    lastMoveClassKey = key;
}

// Opponent-mistake toast over the top of the board, in the closed shadow root.
const OPP_ALERT_ID = 'mephisto-opp-alert';
// a label with no style here never fires; the title is one string per class, so a language can put
// "opponent" and the class word in its own order (it was English over a translated panel).
// fg: white on the amber was 2.8:1, under even the 3:1 large-text floor; near-black there is 6.1:1
// (5.5:1 for the 0.92-opacity move line). White on the other three is 5.2-5.4:1.
const OPP_ALERT_STYLE = {
    inaccuracy: {key: 'panel.opp_alert.inaccuracy', text: 'Opponent Inaccuracy', bg: '#1e6fb8'},
    mistake:    {key: 'panel.opp_alert.mistake',    text: 'Opponent Mistake',    bg: '#c8901a', fg: '#1b1b1b'},
    miss:       {key: 'panel.opp_alert.miss',       text: 'Opponent Miss',       bg: '#b5482f'},
    blunder:    {key: 'panel.opp_alert.blunder',    text: 'Opponent Blunder',    bg: '#c0392b'},
};
let oppAlertTimer = null;

function showOppAlert(label, drop, san, uci) {
    const style = OPP_ALERT_STYLE[label];
    // clickableBoardBounds, not getBoard: ChessBase has no board element
    if (!style) return;
    const bounds = clickableBoardBounds();
    if (!bounds) return;
    overlayEl(OPP_ALERT_ID)?.remove();
    const el = document.createElement('div');
    el.id = OPP_ALERT_ID;
    const title = `⚠ ${uiText(style.key, style.text)}${Number.isFinite(drop) ? ` (−${drop}%)` : ''}`;
    // "Nf6 · g8f6" on a second, smaller line
    const moveBits = [san, uci].filter(Boolean);
    const moveLine = moveBits.length ? `<div style="font-size:15px;font-weight:500;opacity:0.92;margin-top:2px">${moveBits.join(' · ')}</div>` : '';
    el.innerHTML = `<div>${title}</div>${moveLine}`;
    el.style.cssText =
        `position: fixed; left: ${bounds.left + bounds.width / 2}px; top: ${bounds.top + 10}px; ` +
        `transform: translateX(-50%); z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; text-align: center; ` +
        `background: ${style.bg}; color: ${style.fg || '#fff'}; font: 700 19px Roboto, sans-serif; ` +
        `padding: 9px 18px; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,0.5); ` +
        `opacity: 0; transition: opacity 0.2s;`;
    getOverlayRoot().appendChild(el);
    requestAnimationFrame(() => { el.style.opacity = '1'; });
    clearTimeout(oppAlertTimer);
    oppAlertTimer = setTimeout(() => { // stay ~3.5s, then fade
        el.style.opacity = '0';
        setTimeout(() => el.remove(), 300);
    }, 3500);
}

// Eval bar left of the site board, like the popup's own; the popup pushes the numbers.

const EVALBAR_OVERLAY_ID = 'mephisto-evalbar-overlay';
const EVALHIST_OVERLAY_ID = 'mephisto-evalhist-overlay';

// The overlays redraw on the page's own thread, each forcing a layout. Measured (Stockfish, 1 thread,
// MultiPV 3, 2s): 51 info lines, ~25 redraws a second. So draws are coalesced to one per animation
// frame, newest payload wins (each is an absolute redraw); a hidden tab falls back to a slow timer.
// Clears are immediate and drop the draw queued behind them.
const pendingOverlay = {};   // kind -> newest payload waiting for the frame
let overlayFrame = null;
let overlayMsgs = 0, overlayDraws = 0;   // the ratio IS the measurement; both go in the diagnostics
function scheduleOverlayDraw(kind, payload) {
    overlayMsgs++;
    pendingOverlay[kind] = payload;
    if (overlayFrame !== null) return;
    const run = () => { overlayFrame = null; flushOverlayDraws(); };
    overlayFrame = (document.visibilityState === 'hidden') ? setTimeout(run, 250)
                                                           : requestAnimationFrame(run);
}
function flushOverlayDraws() {
    const hint = pendingOverlay.hint, bar = pendingOverlay.evalbar;
    delete pendingOverlay.hint;
    delete pendingOverlay.evalbar;
    if (hint) { overlayDraws++; drawHintArrows(hint.arrows, hint.region); overlayFollow('hint', hint.arrows?.length ? hint : null); }
    if (bar) { overlayDraws++; drawEvalBar(bar); overlayFollow('bar', bar); }
}

// The overlays follow the board: placed in document coordinates on an engine message, they stayed
// put after a resize, a collapsed sidebar or a flip. A timer, not a ResizeObserver (a board that only
// moved has not resized); runs only while something is drawn.
const overlayPlaced = {hint: null, bar: null, moveClass: null};
let overlayFollowTimer = null, overlayFollowPlace = null;
// clickableBoardBounds, not getBoard: ChessBase has no board element
function boardPlace() {
    try {
        const r = clickableBoardBounds();
        if (!r) return null;
        return [r.left + window.scrollX, r.top + window.scrollY, r.width, r.height].map(Math.round).join() + getOrientation();
    } catch (e) { return null; }
}
function overlayFollow(kind, payload) {
    overlayPlaced[kind] = payload;
    hideUnderSitePopovers();   // a fresh draw under an open picker must not flash over it
    if (!overlayPlaced.hint && !overlayPlaced.bar && !overlayPlaced.moveClass) {
        clearInterval(overlayFollowTimer);
        overlayFollowTimer = null;
        return;
    }
    if (overlayFollowTimer) return;
    overlayFollowPlace = boardPlace();
    overlayFollowTimer = setInterval(() => {
        hideUnderSitePopovers();
        const place = boardPlace();
        if (!place || place === overlayFollowPlace) return;
        overlayFollowPlace = place;
        const {hint, bar, moveClass} = overlayPlaced;
        if (hint) drawHintArrows(hint.arrows, hint.region);
        if (bar) drawEvalBar(bar);
        if (moveClass) drawMoveClass(moveClass);
    }, 400);
}
function dropPendingOverlay(kind) { delete pendingOverlay[kind]; }

// The board layers sit in the page's root stacking context at BOARD_OVERLAY_Z (they must beat every
// site's board), so they painted over what a site opens on top of the board: the promotion pickers,
// chess.com's game-over modal, lichess's nav dropdowns over ranks 8-7. No z-index sits between a
// board and its own picker, so a layer that overlaps an open one is hidden until it closes. Checked
// on every hint, bar and badge draw and by the two 400ms follow timers.
const SITE_POPOVER_SEL = [
    '#promotion-choice',                          // lichess promotion picker
    '.promotion-window', '.promotion-piece',      // chess.com promotion picker
    '.piece-promotion-modal',
    '[class*="game-over-modal"]',                 // chess.com game end (chesscomGameOver reads it too)
    '#topnav section:hover > div', '#topnav section:focus-within > div',   // lichess nav dropdowns
].join(', ');
// What sits over the middle of the board, when it is not the board itself or our own overlay: a site
// dialog there (chess.com's "Sign up to keep solving puzzles!" after a guest's few puzzles, measured)
// takes every click, so moves stop landing with no error. null = the board is on top.
function boardCover() {
    const board = getBoard();
    const r = board?.getBoundingClientRect?.();
    if (!r || !(r.width > 0 && r.height > 0)) return null;
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    // chess.com variants: getBoard() is the squares layer; pieces and coordinates are its siblings
    const whole = board.closest?.('.TheBoard-layers') || board;
    if (!top || whole.contains(top) || top === overlayHost) return null;
    // the dialog itself, not a part of it ("modal-trial-title" also matches *modal*)
    const box = top.closest?.('dialog, [role="dialog"]') || top.closest?.('[class*="modal"]') || top;
    // getAttribute: an SVG element's className is an object
    const cls = String(box.getAttribute?.('class') || '').trim().split(/\s+/)[0];
    const text = String(box.innerText ?? box.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return `${String(box.tagName).toLowerCase()}${cls ? '.' + cls : ''} "${text}"`;
}

function hideUnderSitePopovers() {
    if (!overlayRoot) return;
    const pops = [];
    for (const e of document.querySelectorAll(SITE_POPOVER_SEL)) {
        const r = e.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) pops.push(r);
    }
    for (const el of overlayRoot.children) {
        if (el.style.zIndex !== String(BOARD_OVERLAY_Z)) continue;   // the panel and veil stay
        const r = el.getBoundingClientRect();
        const under = pops.some(p => r.left < p.right && p.left < r.right && r.top < p.bottom && p.top < r.bottom);
        el.style.visibility = under ? 'hidden' : '';
    }
}

// An eval bar, graph or stats box in page coordinates under the panel, made (and `init`ed) on first use.
function overlayBox(id, css, init) {
    let box = overlayEl(id);
    if (box) return box;
    box = document.createElement('div');
    box.id = id;
    box.style.cssText = `position: absolute; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; ${css}`;
    init?.(box);
    getOverlayRoot().appendChild(box);
    return box;
}

function clearEvalBar() {
    overlayEl(LIVESTATS_OVERLAY_ID)?.remove();
    overlayEl(EVALHIST_OVERLAY_ID)?.remove();
    overlayEl(EVALBAR_OVERLAY_ID)?.remove();
}

// frac = white's share (0..1); text = score magnitude ("1.1" / "M3"); winningWhite places the number.
function drawEvalBar({frac, text, winningWhite, history, phases, stats, bar: wantBar = true}) {
    // clickableBoardBounds (viewport pixels), not getBoard: ChessBase has no board element
    const bounds = clickableBoardBounds();
    if (!bounds || !bounds.width || typeof frac !== 'number') { clearEvalBar(); return; }
    const flipped = getOrientation() === 'black';
    const BAR_W = 28, GAP = 8;

    // the graph and stats strip come from this same message and are wanted with the bar off too
    const graphH = (Array.isArray(history) && history.length >= 2) ? EVALHIST_H + 4 : 0;
    const stripH = stats?.plies ? (overlayEl(LIVESTATS_OVERLAY_ID)?.offsetHeight || 24) : 0;
    const under = (graphH || stripH) ? underBoardTop(bounds, graphH + stripH) : undefined;
    if (!wantBar) {
        overlayEl(EVALBAR_OVERLAY_ID)?.remove();
        drawEvalHistory(history, bounds, flipped, phases, under);
        drawLiveStats(stats, bounds, under);
        return;
    }
    const bar = overlayBox(EVALBAR_OVERLAY_ID,
        'background: #403d39; border-radius: 3px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.4);', (box) => {
            const fill = document.createElement('div');
            fill.className = 'mephisto-evalbar-white';
            fill.style.cssText = 'position: absolute; left: 0; width: 100%; background: #f0f0f0; ' +
                'transition: height 0.2s, top 0.2s, bottom 0.2s;';
            const label = document.createElement('div');
            label.className = 'mephisto-evalbar-num';
            label.style.cssText = 'position: absolute; left: 0; width: 100%; text-align: center; ' +
                'font: 700 12px/1.4 Roboto, Arial, sans-serif;';
            box.append(fill, label);
        });
    const white = bar.querySelector('.mephisto-evalbar-white');
    const num = bar.querySelector('.mephisto-evalbar-num');

    // left of the board, or right of it when that would start off the page: lichess's two-column layout
    // puts the board 11-14 px from the left edge (1024x768, 960x1000), and the bar sat at x -25, unseen.
    // On the right the gap is 2 px, not 8: lichess's side column starts 15 px past the board and its clock
    // digits 30 px (measured at 960-1024 px), so the bar ends just short of them. Over the board it would
    // hide pieces, so x 0 is only the last resort for a board with no room on either side.
    let barX = bounds.left + window.scrollX - GAP - BAR_W;
    if (barX < 0) {
        const right = bounds.left + bounds.width + 2;
        barX = (right + BAR_W <= document.documentElement.clientWidth) ? right + window.scrollX : 0;
    }
    bar.style.left = `${barX}px`;
    bar.style.top = `${bounds.top + window.scrollY}px`;
    bar.style.width = `${BAR_W}px`;
    bar.style.height = `${bounds.height}px`;

    // white's share hangs from the bottom (or the top when the board is flipped for black)
    white.style.height = `${Math.max(0, Math.min(1, frac)) * 100}%`;
    white.style.top = flipped ? '0' : 'auto';
    white.style.bottom = flipped ? 'auto' : '0';

    // the number sits at the winning side's end, coloured to contrast that end (dark on white, light on black)
    const numAtBottom = winningWhite ? !flipped : flipped;
    num.textContent = text ?? '';
    num.style.top = numAtBottom ? 'auto' : '2px';
    num.style.bottom = numAtBottom ? '2px' : 'auto';
    num.style.color = winningWhite ? '#403d39' : '#f0f0f0';

    drawEvalHistory(history, bounds, flipped, phases, under);
    drawLiveStats(stats, bounds, under);
}

// The graph and strip go under the board, where sites keep their own UI: lichess's one-column layout
// has the bottom clock and the resign/draw row there, chess.com the bottom player bar with your clock.
// Painted at BOARD_OVERLAY_Z they hid it (lichess at 500x900: the graph sat on the clock). So the band
// they need is hit-tested and moved below any site element in it shorter than the board: layout
// containers are taller, real UI is not. Our layers are pointer-events: none and the panel's host is
// skipped, so only the site answers. Only the viewport can be tested; a band below it counts as free.
// Returns a viewport y. Cached for a second per board place: ~90 hit tests, ~25 draws a second.
let underBoardCache = null;
function underBoardTop(bounds, height) {
    const vw = window.innerWidth, vh = window.innerHeight;
    const key = [bounds.left, bounds.top, bounds.width, bounds.height, height, vw, vh].map(Math.round).join();
    const now = Date.now();
    if (underBoardCache && underBoardCache.key === key && now - underBoardCache.at < 1000) return underBoardCache.top;
    let top = bounds.top + bounds.height + 8;
    const x0 = Math.max(0, bounds.left + 4), x1 = Math.min(vw - 1, bounds.left + bounds.width - 4);
    // a few passes: moving below one row can land on the next (lichess: clock, then the meta box)
    for (let pass = 0; pass < 6 && x1 > x0; pass++) {
        let clear = -Infinity;
        for (let y = top; y < top + height + 10; y += 10) {
            const yy = Math.min(y, top + height - 1);
            if (yy < 0 || yy >= vh) continue;
            for (let i = 0; i <= 6; i++) {
                const el = document.elementFromPoint(x0 + (x1 - x0) * i / 6, yy);
                if (!el || el === document.documentElement || el === document.body || el === overlayHost) continue;
                const r = el.getBoundingClientRect();
                if (r.height >= bounds.height || r.bottom <= yy) continue;
                clear = Math.max(clear, r.bottom + 8);
            }
        }
        if (clear === -Infinity) break;
        top = clear;
    }
    underBoardCache = {key, at: now, top};
    return top;
}

// Live Stats: one strip under the eval graph, board width, so it follows the board. `top` is the
// viewport y of the band under the board (underBoardTop); without it, 8 px under the board.
function drawLiveStats(stats, bounds, top) {
    // gated on the stats, not the graph's history: Live Stats has its own toggle
    if (!stats || !stats.plies) { overlayEl(LIVESTATS_OVERLAY_ID)?.remove(); return; }
    const box = overlayBox(LIVESTATS_OVERLAY_ID,
        'background: #262421; border-radius: 3px; box-shadow: 0 1px 3px rgba(0,0,0,0.4); ' +
        'font: 11px system-ui, sans-serif; color: #d8d8d8; padding: 4px 6px; ' +
        'display: flex; justify-content: space-between; gap: 8px;');
    box.style.left = `${bounds.left + window.scrollX}px`;
    // under the graph when the graph is there, else at the top of the band
    const graph = overlayEl(EVALHIST_OVERLAY_ID);
    const band = top ?? (bounds.top + bounds.height + 8);
    box.style.top = `${band + window.scrollY + (graph ? EVALHIST_H + 4 : 0)}px`;
    box.style.width = `${Math.max(1, Math.round(bounds.width))}px`;
    box.style.boxSizing = 'border-box';
    // named, worst first, in the class's own colour ("clean" when nothing happened); names and
    // colours come from the shared classifier, so strip, badge and report agree. The panel sends its
    // list and colours with the counts: a toolbar popup's classifier never reaches this world.
    const C = self.MephistoClassify || {};
    const NOTABLE = stats.notable || C.CLASS_NOTABLE || ['blunder', 'mistake', 'inaccuracy'];
    const COLOR = stats.colors || C.CLASS_COLOR || {};
    // tricky is an adjective: "2 tricky", never "2 trickys"
    // brilliant and great are adjectives: "2 brilliants" read as a typo; the fallback says "move"
    const ONE = {brilliant: 'brilliant move', great: 'great move'};
    const PLURAL = {miss: 'misses', inaccuracy: 'inaccuracies', tricky: 'tricky', brilliant: 'brilliant moves', great: 'great moves'};
    // the panel's language: a whole "{n} blunders" string per class and number form, so a language
    // can inflect or reorder it; the English plural rule stays the fallback for a class with no key
    // on this #262421 strip the shared blunder and great colours were 4.3:1 (3.5:1 under the old .85
    // detail opacity), under the 4.5:1 that 11px text needs; these lighter shades of the same hues are
    // 4.9:1 and 5.3:1; tricky's #7a66f4 was 3.71:1, its 20%-lighter #9585f6 is 5.1:1. The panel and
    // report keep the shared ones, on their own backgrounds.
    const STRIP_COLOR = {blunder: '#fb5a48', great: '#6f9cc2', tricky: '#9585f6'};
    const counted = (k, n) => {
        const word = (C.CLASS_LABEL || {})[k] || k;
        return n > 1 ? uiText(`panel.live.${k}_many`, `{n} ${PLURAL[k] || word + 's'}`, {n})
            : uiText(`panel.live.${k}_one`, `{n} ${ONE[k] || word}`, {n});
    };
    const clean = uiText('panel.live.clean', 'clean');
    const side = (name, s) => {
        // no move of this side graded yet (Black after White's first move): a dash, not a verdict;
        // " - · clean" read as a clean game with no accuracy
        if (!s.moves) return `<span><b style="color:#fff">${name}</b> \u2013</span>`;
        const acc = (s.accuracy == null) ? '\u2013' : `${s.accuracy}%`;
        const c = s.counts || {};
        const nameAll = (n) => NOTABLE.filter(k => n[k]).slice(0, 3).map(k =>
            `<span style="color:${STRIP_COLOR[k] || COLOR[k] || '#d8d8d8'}">${counted(k, n[k])}</span>`);
        const named = nameAll(c);
        // nothing graded yet: name the coarse counters the same way
        const coarse = nameAll(s);
        const fallback = coarse.length ? coarse.join(' \u00b7 ') : clean;
        const detail = named.length ? named.join(' \u00b7 ')
            : (Object.keys(c).length ? clean : fallback);
        return `<span><b style="color:#fff">${name}</b> ${acc}` +
               `<span> \u00b7 ${detail}</span></span>`;
    };
    box.innerHTML = side(uiText('panel.live.white', 'White'), stats.white) +
                    side(uiText('panel.live.black', 'Black'), stats.black);
}

// The eval graph under the board, shaped like lichess's: the area between the curve and the midline
// is ONE path filled with a gradient whose hard stop sits at the midline, so crossings need no maths.
const EVALHIST_H = 96;   // tall enough that a swing is a shape, not a wobble

const LIVESTATS_OVERLAY_ID = 'mephisto-live-stats';

function drawEvalHistory(history, bounds, flipped, phases, top) {
    if (!Array.isArray(history) || history.length < 2) {
        overlayEl(EVALHIST_OVERLAY_ID)?.remove();
        return;
    }
    const box = overlayBox(EVALHIST_OVERLAY_ID,
        'background: #262421; border-radius: 3px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.4);');
    const W = Math.max(1, Math.round(bounds.width));
    box.style.left = `${bounds.left + window.scrollX}px`;
    // at the top of the band under the board (underBoardTop), clear of the site's own UI there
    box.style.top = `${(top ?? (bounds.top + bounds.height + 8)) + window.scrollY}px`;
    box.style.width = `${W}px`;
    box.style.height = `${EVALHIST_H}px`;

    const H = EVALHIST_H, mid = H / 2, n = history.length;
    const xAt = (i) => (n === 1) ? 0 : (i / (n - 1)) * W;
    // white up, black down, NOT mirrored for a flipped board: every eval graph puts white on top
    const pts = history.map((f, i) => {
        // not `Number(f) || 0.5`: frac 0 (black winning) is falsy
        const v = Number(f);
        const y = (1 - Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5))) * H;
        return [xAt(i), y];
    });
    const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    const area = `${line}L${W},${mid}L0,${mid}Z`;

    // phase dividers (lichess's Divider, ported in the panel), only for phases that occurred
    const marks = [];
    // #a8a39d is 6.2:1 on the #262421 graph; the old #8a8580 was 4.3:1, under 4.5:1 for 10px text.
    // The dark halo keeps a label readable where it crosses the light white-ahead fill.
    // Rotated 90 degrees, the glyphs stand ~8 px to the right of x + 3, so a divider in the last 12 px
    // (a phase that began a ply or two ago) puts its label on the left of its line, inside the box.
    const label = (x, text) => {
        const lx = (x + 12 <= W ? x + 3 : x - 11).toFixed(1);
        return `<text x="${lx}" y="4" fill="#a8a39d" font-size="10" ` +
            `stroke="#262421" stroke-width="2.5" stroke-linejoin="round" paint-order="stroke" ` +
            `font-family="Roboto, Arial, sans-serif" transform="rotate(90 ${lx},4)">` +
            `${text}</text>`;
    };
    const midText = uiText('panel.evalhist.middlegame', 'Middlegame');
    const endText = uiText('panel.evalhist.endgame', 'Endgame');
    // x 0 names the phase the game STARTED in: game_phases gives ply 0 to a puzzle or from-position
    // start already past the opening, and a ply-0 divider is skipped below, so it read "Opening"
    marks.push(label(0, phases?.end === 0 ? endText : phases?.mid === 0 ? midText
        : uiText('panel.evalhist.opening', 'Opening')));
    for (const [ply, text] of [[phases?.mid, midText], [phases?.end, endText]]) {
        if (!Number.isInteger(ply) || ply <= 0 || ply >= n) continue;
        const x = xAt(ply);
        marks.push(`<line x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${H}" ` +
                   `stroke="#4d4a46" stroke-width="1"/>`);
        marks.push(label(x, text));
    }

    box.innerHTML =
        `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" ` +
        `xmlns="http://www.w3.org/2000/svg">` +
        // userSpaceOnUse: the default objectBoundingBox maps the stop onto the path's own box, not the midline
        `<defs><linearGradient id="mp-eh" gradientUnits="userSpaceOnUse" ` +
        `x1="0" y1="0" x2="0" y2="${H}">` +
        `<stop offset="0" stop-color="#e8e6e3"/>` +
        `<stop offset="${(mid / H).toFixed(6)}" stop-color="#e8e6e3"/>` +
        `<stop offset="${(mid / H).toFixed(6)}" stop-color="#0e0d0c"/>` +
        `<stop offset="1" stop-color="#0e0d0c"/>` +
        `</linearGradient></defs>` +
        `<line x1="0" y1="${mid}" x2="${W}" y2="${mid}" stroke="#8a8580" stroke-width="1"/>` +
        `<path d="${area}" fill="url(#mp-eh)" fill-opacity="0.85"/>` +
        `<path d="${line}" fill="none" stroke="#d64f00" stroke-width="1.5" ` +
        `stroke-linejoin="round" stroke-linecap="round"/>` +
        // no current-ply marker: the history ends at the current ply, so it always sat on the right
        // edge, half clipped, a 0.5 px sliver saying no more than where the curve ends
        marks.join('') +
        `</svg>`;
}

// chess.com variants (/variants/<slug>/game/<id>): a React "TheBoard" with its own markup throughout.
function isChesscomVariants() {
    return site === 'chesscom' && /\/variants\//.test(location.pathname);
}

// Trap Door Chess (/variants/trap-door): the same 8x8 board and move list as the other variants
function isTrapDoor() {
    return site === 'chesscom' && /^\/variants\/trap-door(\/|$)/.test(location.pathname);
}

function detectVariant() {
    if (site === 'lichess') return detectLichessVariant();
    if (site === 'chesscom') return detectChesscomVariant();
    return null;
}

// The variant off lichess's game page, from the /variant/<key> link (a stable URL); null = can't tell.
function detectLichessVariant() {
    if (site !== 'lichess') return null;
    // the game's own header first: a link anywhere else on the page can name some other variant
    const meta = document.querySelector('.game__meta');
    const href = (meta || document).querySelector('a[href*="/variant/"]')?.getAttribute('href') || '';
    const key = (href.match(/\/variant\/(\w+)/) || [])[1];
    const map = {
        threeCheck: '3check', kingOfTheHill: 'kingofthehill', racingKings: 'racingkings',
        chess960: 'fischerandom', crazyhouse: 'crazyhouse', atomic: 'atomic',
        antichess: 'antichess', horde: 'horde', standard: 'chess', fromPosition: 'chess',
    };
    // a game header with no variant link at all is a standard game
    return map[key] || ((meta && !key) ? 'chess' : null);
}

// Does the page state the variant outright (chess.com's URL, a lichess game header)? A guess is only
// for the Detect button, never applied by itself.
function variantIsStated() {
    if (site === 'lichess') return !!document.querySelector('.game__meta');
    return /\/variants\//.test(location.pathname);
}

// read the Fairy-Stockfish variant key straight out of the chess.com variants URL slug.
function detectChesscomVariant() {
    const slug = (location.pathname.match(/\/variants\/([^/]+)/) || [])[1];
    if (!slug) return null;
    const map = {
        '3-check': '3check', 'king-of-the-hill': 'kingofthehill', 'racing-kings': 'racingkings',
        'crazyhouse': 'crazyhouse', 'atomic': 'atomic', 'horde': 'horde',
        'antichess': 'antichess', 'giveaway': 'antichess', 'chess960': 'fischerandom',
        'duck': 'duck', 'minihouse': 'minihouse', 's-chess': 'seirawan', 'seirawan': 'seirawan',
        'chaturanga': 'chaturanga', 'standard': 'chess',
        // Setup Chess buys its back rank, then plays ordinary chess (read geometrically: CC_GEOMETRIC_VARIANTS)
        'setup-chess': 'chess',
        'trap-door': 'trapdoor',
    };
    // compared without dashes ('kingofthehill', 'chess-960'); own keys only, never Object.prototype's
    const bare = (x) => x.replace(/-/g, '');
    return Object.entries(map).find(([k]) => bare(k) === bare(slug))?.[1] ?? null;
}

// Reading the chess.com variants board geometrically: Setup Chess has no move list until its setup
// phase ends. Measured on the live boards (Setup Chess, Crazyhouse, 2026-08-08):
//   * pieces are `.piece` with `data-piece` (PNBRQK) and `data-color` 5 = White, 6 = Black;
//   * position is `transform: translate(Xpx, Ypx)` relative to `.TheBoard-squares`, whose rect equals
//     getBoard()'s `.TheBoard-layers`, so the click geometry already fits;
//   * the piece BANK shares the container at negative coordinates: being inside the board is the only test;
//   * the `Coordinates-component` svg labels files and ranks in board units, which reads a flipped board.
const CC_VARIANTS_COLORS = {'5': 'w', '6': 'b'};
// only boards the SAN-replay path cannot do
const CC_GEOMETRIC_VARIANTS = ['setup-chess'];

function isGeometricVariantsBoard() {
    if (!isChesscomVariants()) return false;
    const slug = (location.pathname.match(/\/variants\/([^/]+)/) || [])[1];
    return CC_GEOMETRIC_VARIANTS.includes(slug);
}

// The 8x8 twin of fourPCGeometry (4PC has its own). Without labels (coordinates are a chess.com setting,
// off for guests, 22.12.2026) the board box and the orientation say the same.
function variantsGeometry() {
    const geo = labelGeometry(8);
    if (typeof geo === 'object') return geo.rect.width ? geo : null;
    const rect = getBoard()?.getBoundingClientRect();
    if (!rect?.width) return null;
    const black = getChesscomVariantsOrientation() === 'black', fileAt = {}, rankAt = {};
    for (let i = 0; i < 8; i++) {
        fileAt[i] = 'abcdefgh'[black ? 7 - i : i];
        rankAt[i] = black ? i + 1 : 8 - i;
    }
    return {rankAxis: 'y', fileAxis: 'x', rankAt, fileAt, size: rect.width / 8, rect};
}

// piece elements -> {square: 'K'|'k'|...}, board squares only.
function variantsBoard(geo) {
    const board = {};
    for (const p of document.querySelectorAll('.piece')) {
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(p.getAttribute('style') || '');
        if (!m) continue;
        const cx = parseFloat(m[1]) / geo.size, cy = parseFloat(m[2]) / geo.size;
        const col = Math.round(cx), row = Math.round(cy);
        // a fraction means mid-slide: not scrapeable this tick
        if (Math.abs(cx - col) > 0.1 || Math.abs(cy - row) > 0.1) return null;
        if (col < 0 || col > 7 || row < 0 || row > 7) continue; // the bank, beside the board
        const file = geo.fileAt[geo.fileAxis === 'x' ? col : row];
        const rank = geo.rankAt[geo.rankAxis === 'x' ? col : row];
        const type = p.getAttribute('data-piece');
        const colour = CC_VARIANTS_COLORS[p.getAttribute('data-color')];
        if (!file || !rank || !type || !colour) continue;
        board[file + rank] = (colour === 'w') ? type.toUpperCase() : type.toLowerCase();
    }
    return board;
}

// The Chess960 start on the variants board, for capture960Start: {square: piece}, or null (mid-slide,
// or not a start). Square size from the board box, files and ranks from the click path's orientation.
// Colour by half: the bottom two rows are the orientation's colour, whatever the data-color codes;
// a code seen in both halves is not a start.
function variants960Board() {
    const size = (getBoard()?.getBoundingClientRect().width || 0) / 8;
    if (!size) return null;
    const black = getChesscomVariantsOrientation() === 'black';
    const half = {}, board = {};
    for (const p of document.querySelectorAll('.piece.BasePiece-component:not([data-dead])')) {
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(p.getAttribute('style') || '');
        if (!m) continue;
        const cx = parseFloat(m[1]) / size, cy = parseFloat(m[2]) / size;
        const col = Math.round(cx), row = Math.round(cy);
        if (Math.abs(cx - col) > 0.1 || Math.abs(cy - row) > 0.1) return null;   // sliding in
        if (col < 0 || col > 7 || row < 0 || row > 7) continue;                    // off the board
        const type = String(p.getAttribute('data-piece') || '').toLowerCase();
        const side = (row >= 6) ? 'bottom' : (row <= 1) ? 'top' : null;
        const code = p.getAttribute('data-color');
        if (!/^[pnbrqk]$/.test(type) || !side || (half[code] && half[code] !== side)) return null;
        half[code] = side;
        const white = (side === 'bottom') !== black;
        board['abcdefgh'[black ? 7 - col : col] + (black ? row + 1 : 8 - row)] = white ? type.toUpperCase() : type;
    }
    return board;
}

// Whose move, from the move list: the "X's move" readout says "White's move" while the player boxes
// carry usernames. The table is the four-player one with two seats unused, so the COLUMN says who
// moved (0 = White, 2 = Black); a parity count drifts in a Setup Chess opening.
function variantsTurn() {
    const cells = [...document.querySelectorAll('.moves-table-cell.moves-move')];
    const played = cells.map((c, i) => ({san: (c.innerText || '').trim(), seat: i % 4}))
                        .filter(m => m.san);
    // the "<at>/<total>" counter, so a browsed-to position reads its own turn
    const m = /^(\d+)\s*\/\s*(\d+)$/.exec(
        (document.querySelector('.moves-atMoveOfTotal')?.innerText || '').trim());
    const upto = m ? Math.min(parseInt(m[1], 10), played.length) : played.length;
    return variantsTurnFrom(played, upto);
}

function variantsTurnFrom(played, upto) {
    if (!upto) return 'w';                             // nothing played yet: White opens
    return (played[upto - 1].seat === 0) ? 'b' : 'w';  // the other side to whoever just moved
}

// a board map -> a FEN placement field
function variantsPlacement(board) {
    const rows = [];
    for (let r = 8; r >= 1; r--) {
        let row = '', empty = 0;
        for (const f of 'abcdefgh') {
            const pc = board[f + r];
            if (pc) { if (empty) { row += empty; empty = 0; } row += pc; }
            else empty++;
        }
        rows.push(row + (empty || ''));
    }
    return rows.join('/');
}

function scrapePositionVariantsFen() {
    const geo = variantsGeometry();
    if (!geo) return undefined;
    const board = variantsBoard(geo);
    if (!board) return undefined;   // mid-animation: not a position, retry next poll
    // fewer than two kings = the setup phase, not a position
    const kings = Object.values(board).filter(p => p === 'K' || p === 'k').length;
    if (kings < 2) return undefined;
    // castling '-': a bought back rank says nothing about rights
    return `${variantsPlacement(board)} ${variantsTurn()} - - 0 1`;
}

// chess.com's viewed position on an analysis board, as plies from the start ("38/40" -> 38); null = no counter
function variantsPliesShown() {
    const m = /^(\d+)\s*\/\s*\d+$/.exec((document.querySelector('.moves-atMoveOfTotal')?.textContent || '').trim());
    return m ? parseInt(m[1], 10) : null;
}

// The position a variants move list leads to, as a chess.js board; null for a list that does not replay
// (a sideline in it, a custom start, a rule set chess.js does not have). One entry: polls repeat the list.
let variantsReplayMemo = {key: null, chess: null};
function variantsReplay(moves) {
    const variant = detectChesscomVariant(), sans = moves.map(c => c.textContent.trim());
    const key = `${variant}|${sans.join(' ')}`;
    if (variantsReplayMemo.key !== key) {
        let chess = null;
        try {
            chess = new Chess(variant || 'chess');
            for (const san of sans) if (!chess.move(san)) throw Error(san);
        } catch (e) { chess = null; }
        variantsReplayMemo = {key, chess};
    }
    return variantsReplayMemo.chess;
}

// Trap Door on the analysis board: the FEN of what is shown when the list cannot give it (a sideline, whose
// moves sit in the list in brackets, or a start of your own). The move number decides when the ring drops, so
// without the page's "19.B" there is no position. En passant is not on the page. '' = the list is right.
const TRAPDOOR_LIST_WAIT_MS = 400;   // the list repaints before the board: a mismatch must stand this long
let trapDoorMismatch = {key: null, since: 0};
function trapDoorShownFen(moves, half = null) {
    const listed = variantsReplay(moves), geo = variantsGeometry(), board = geo && variantsBoard(geo);
    if (!board) return undefined;   // mid-slide
    if (half) board[half.from] = half.from[1] === '7' ? 'P' : 'p';   // the position before the turn
    const placement = variantsPlacement(board);
    if (listed?.fen().split(' ')[0] === placement) return '';
    const now = Date.now(), key = `${placement}|${moves.length}`;
    if (trapDoorMismatch.key !== key) trapDoorMismatch = {key, since: now};
    if (now - trapDoorMismatch.since < TRAPDOOR_LIST_WAIT_MS) {
        schedulePush();
        return undefined;
    }
    const nr = trapDoorMoveNr();
    // half a turn in a sideline, whose brackets hide the entry: no position until the turn is done
    if (!nr || (!half && trapDoorSameSideAgain())) return undefined;
    // the side that is NOT to move: the one that made the last move, except half-way through its turn
    const black = nr.black !== !!half;
    const home = (sq, pc) => board[sq] === pc;
    const rights = [['K', 'e1', 'K', 'h1', 'R'], ['Q', 'e1', 'K', 'a1', 'R'], ['k', 'e8', 'k', 'h8', 'r'], ['q', 'e8', 'k', 'a8', 'r']]
        .filter(([, ks, k, rs, r]) => home(ks, k) && home(rs, r)).map(([flag]) => flag).join('');
    return `${placement} ${black ? 'w' : 'b'} ${rights || '-'} - 0 ${nr.number + (black && !half ? 1 : 0)}`;
}

// the analysis board keeps the whole list while you step back: read up to the shown move
function trapDoorShownMoves() {
    const moves = getMoveRecords(), at = /\/analysis(\/|$)/.test(location.pathname) ? variantsPliesShown() : null;
    return at != null ? moves?.slice(0, at) : moves;
}

// the page's own readout of the last move made: "13.W" is White's 13th
function trapDoorMoveNr() {
    const m = /^(\d+)\s*\.\s*([WB])/i.exec((document.querySelector('.moves-curr-nr')?.textContent || '').trim());
    return m && {number: parseInt(m[1], 10), black: m[2].toUpperCase() === 'B'};
}

// Trap Door: a pawn that the drop left on the last rank promotes where it stands, and the new piece then moves in
// the same turn (measured on the board, 23.12.2026). The list has two entries for that. {from, promotion} while the
// first is the last entry. `d7=Q` is also how a pawn from d6 is written, so the list is replayed; where it does not
// replay, the side the page says is to move decides: after half a turn it is still the side of the last entry.
function trapDoorHalfTurn(moves = getMoveRecords()) {
    const last = isTrapDoor() && /^([b-g][27])=([QRBN])/.exec(moves?.[moves.length - 1]?.textContent.trim() || '');
    if (!last) return null;
    const listed = variantsReplay(moves);
    return (listed ? listed.halfTurn : trapDoorSameSideAgain()) ? {from: last[1], promotion: last[2].toLowerCase()} : null;
}
// does the page say that the side of the last entry is to move again?
function trapDoorSameSideAgain() {
    const nr = trapDoorMoveNr(), next = /^(white|black)/i.exec((document.querySelector('.next-to-move-item')?.textContent || '').trim());
    return !!(nr && next) && nr.black === (next[1].toLowerCase() === 'black');
}

// ...the half turn that is ours to finish, and the move it was begun for
let trapDoorBegun = null;
function ourTrapDoorHalfTurn(orientation) {
    const half = trapDoorHalfTurn(trapDoorShownMoves());
    return half && (half.from[1] === '7') === (orientation === 'white') ? half : null;
}

// Mismatch guard: by the time a move comes back the board may have moved on (a reply, a takeback, a
// torn read), and a correct answer to a stale board plays like a blunder. One extra scrape, compared
// on the same key the push used; an unreadable scrape ('no') counts as a mismatch.
let mismatchAborts = 0; // a rising count means the board is outrunning us

// `forPush` is the scrape the PANEL computed this move from. Our own last push differs when the panel
// declined one (a puzzle misread), which played a previous puzzle's answer into the next (measured 3x).
// Absent (a pasted FEN, the panel's own board, or in four-player), lastPushKey is the reference.
function boardStillMatchesAnalysis(forPush) {
    const reference = forPush || lastPushKey;
    if (!reference) return true; // nothing analysed yet -- nothing to contradict
    const res = tryScrapePosition();
    if (res === 'no') return false;
    return `${getOrientation()}|${res}` === reference;
}

// The "board is animating" aborts are waits with a deadline: chessground animates in ~200ms, so past
// this a piece left `.anim` or on a fractional coordinate is stuck (Storm/Racer hit it constantly),
// and waiting forever froze the panel. A stuck piece reads at its rounded-off square.
const ANIM_STALL_MS = 700;
let animStallSince = 0;

function animationStalled() {
    const now = Date.now();
    if (!animStallSince) {
        animStallSince = now;
        return false;
    }
    return now - animStallSince > ANIM_STALL_MS;
}

let lastScrapeFail = '';
// the 4-player lane's reason for THIS scrape's failure
let scrapeFail4pc = null;

function tryScrapePosition() {
    try {
        scrapeFail4pc = null;
        const res = scrapePosition(); // undefined when there is no board
        animStallSince = 0; // scraped clean -- restart the stall clock
        if (!res || res === 'no') {
            let pieces = -1;
            try { pieces = getPieces().length; } catch (e) { /* selector itself failed */ }
            lastScrapeFail = scrapeFail4pc ? '4PC: ' + scrapeFail4pc
                : !getBoard() ? 'no board element' : `board but ${pieces} pieces`;
        }
        return res || 'no';
    } catch (e) {
        lastScrapeFail = scrapeFailLabel(e);
        return 'no'; // skip the current attempt, if we can't scrape
    }
}

// The message and the failing frame, with the chrome-extension://<id>/ origin dropped: it identified
// nothing, and the extension id must not reach a report pasted in public.
function scrapeFailLabel(e) {
    const msg = String(e && e.message).slice(0, 70);
    const frame = String((String(e && e.stack).split('\n')[1] || '').trim())
        .replace(/chrome-extension:\/\/[a-p]{32}\//g, '')
        .replace(/^at\s+/, '')
        .slice(0, 70);
    return frame ? `${msg} @ ${frame}` : msg;
}

function scrapePosition() {
    if (is4PC()) return scrapePosition4PC();   // 14x14 FEN4, not a chess.js position
    if (/\/variants\/4-player/.test(location.pathname)) {
        // 4PC url but is4PC() said no: `site` is unset
        return fourPCFail(`4-player url but site=${JSON.stringify(site)} -- reload the page`);
    }
    // read the pieces; returns early because the sanitizer below strips a FEN's '/' and ' '
    if (isGeometricVariantsBoard()) {
        const fen = scrapePositionVariantsFen();
        // '***ccgeo***', not 'ccfen' (that is the ordinary chess.com move-list tag, '***cc' + 'fen***')
        return fen ? '***ccgeo***' + fen : undefined;
    }
    if (site === 'taketaketake') return scrapePositionTT(); // state-based, no DOM to scrape
    if (site === 'chessbase') return scrapePositionCB(); // FEN straight from the page's CB.* model
    if (!getBoard()) return;

    let prefix = {chesscom: '***cc', lichess: '***li', blitztactics: '***bt'}[site] || '';

    let res = '';
    if (config.variant === 'chess') {
        const moveContainer = getMoveContainer();
        if (moveContainer != null) {
            // A custom start: lichess's cached From-Position start (see onPositionLoad), chess.com's
            // /practice/custom FEN in the URL. Not read off a chess.com board: its scrape order and
            // turn differ from DEFAULT_POSITION, so every normal game read as "custom".
            const customStart = (site === 'lichess') ? readStartPos(startPosKey())?.position
                : (site === 'chesscom') ? ccPracticeCustomStart() : null;
            if (customStart && customStart !== DEFAULT_POSITION) {
                // the SANs only make sense from the custom start, so ship it as the chess960 path does
                prefix += 'var***';
                res = customStart + '&*****';
                if (getMoveRecords()?.length) res += scrapePositionFen();
            } else {
                prefix += 'fen***';
                res = scrapePositionFen();
            }
        } else {
            res = scrapePositionPuz();
            const stated = (site === 'lichess') ? statedStartOnBoard(res) : null;
            if (stated) {   // a page-stated start still on the board: see statedStartOnBoard
                prefix += 'var***';
                res = stated + '&*****';
            } else {
                prefix += 'puz***';
            }
        }
    } else {
        prefix += 'var***';
        if (config.variant === 'fischerandom') {
            if (site !== 'lichess') {
                const plies = getMoveRecords()?.length || 0;
                forget960OnNewGame(plies);
                if (!plies) capture960Start();
            }
            // a stored start that is not a 960 start is not used
            const stored = readStartPos(key960())?.position;
            const startPos = ((site === 'lichess') ? stored : chess960Start(puzBoard(stored)))
                || (site !== 'lichess' && seen960Start) || DEFAULT_POSITION;
            res = startPos + '&*****';
        }
        let moves = getMoveRecords();
        const onAnalysis = isTrapDoor() && /\/analysis(\/|$)/.test(location.pathname);
        if (onAnalysis) moves = trapDoorShownMoves();
        // `c7=Q` with the queen still to move is half a turn: the position is the one before it
        const half = isTrapDoor() ? trapDoorHalfTurn(moves) : null;
        if (half) moves = moves.slice(0, -1);
        if (onAnalysis) {
            const geoFen = trapDoorShownFen(moves, half);
            if (geoFen == null) return 'no';
            if (geoFen) return '***ccgeo***' + geoFen;
        }
        if (moves?.length) res += scrapePositionFen(moves);
    }

    return (res != null) ? prefix + res.replace(/[^\w-+=#*@&]/g, '') : 'no';
}

// Has this chess.com game ENDED? Positive evidence only: a wrong "ended" in a live game holds every
// Autoplay click, a wrong "live" only costs history review. The game-over modal, or a result in the
// move list's text. Unmeasured markup: with neither sign a finished page stays "live".
const RESULT_IN_TEXT = /(^|\s)(1-0|0-1|1\/2-1\/2|½-½)(\s|$)/;
function chesscomGameOver() {
    if (document.querySelector('[class*="game-over-modal"]')) return true;
    return RESULT_IN_TEXT.test(knownMoveContainer()?.textContent || '');
}

// Has the game on this chess.com page ended? On the variants boards the modal and the move list say nothing
// (the modal sits hidden in the page from the start). Their panel draws its replay controls and the final
// standings only once the game is no longer live (read in chess.com's own code, 22.12.2026), whatever ended it:
// a resignation, the clock, a draw, a mate.
function ccGameEnded() {
    if (!isChesscomVariants()) return chesscomGameOver();
    return /\/game\/\d+/.test(location.pathname)
        && !!document.querySelector('[class*="moves-controls-row"], [class*="gameover-standings"]');
}

// `moves`: the caller's own getMoveRecords() result, when it has one
function scrapePositionFen(moves = getMoveRecords()) {
    let res = '';
    // the selected move only truncates history review; at the live position lichess often marks none
    const selectedMove = getSelectedMoveRecord();
    if (isChesscomVariants()) {
        // every ply's SAN; Fairy-Stockfish rebuilds the position from UCI_Variant + these
        for (const cell of moves) {
            res += cell.textContent.trim() + '*****';
        }
        return res;
    }
    if (site === 'chesscom') {
        // A live game reads to the latest move, or Autoplay clicked onto the history board. History
        // review (Autoplay off, an analysis page, a finished game) follows the viewed move.
        const toLatest = !!config.autoplay && CC_GAME_PATH.test(location.pathname) && !chesscomGameOver();
        for (const moveWrapper of moves) {
            const move = moveWrapper.lastElementChild;
            // skip a childless placeholder: a TypeError would fail the WHOLE scrape, and a gap
            // only makes the popup's SAN replay throw (safe), unlike a silently truncated prefix
            if (!move) continue;
            const icon = move.lastElementChild?.classList.contains('icon-font-chess') ? move.lastElementChild : null;
            res += (icon ? figurineSan(icon.getAttribute('data-figurine'), move.innerText) : move.innerText) + '*****';
            if (!config.simon_says_mode && !toLatest && move === selectedMove) break;
        }
    } else if (site === 'lichess') {
        // The live game list always reads to the latest move: lichess's obfuscated selected-move
        // class varies, and misreading it stopped one move short. The analysis/puzzle tree
        // (.tview2) honours the selected move for history review.
        const isLiveGame = !!getLichessMovesApp();
        for (const move of moves) {
            // a sideline's first move carries its number inside the node ("1...c5"); the SAN is the <san>
            const san = move.querySelector?.('san');
            res += (san ? san.textContent : move.innerText.replace(/\n.*/, '')) + '*****';
            if (!config.simon_says_mode && !isLiveGame && move === selectedMove) break;
        }
    }
    return res;
}

// "square-54" (chess.com's file-then-rank digit pair, on pieces and highlights) -> "e4"; null otherwise.
function chesscomSquareOf(el) {
    const m = (el?.className || '').match(/square-(\d)(\d)/);
    return m ? String.fromCharCode('a'.charCodeAt(0) + parseInt(m[1]) - 1) + m[2] : null;
}

// the last ACCEPTED chess.com piece-only scrape, for the torn-read guard in scrapePositionPuz
let lastPuzPlacement = '';
let lastPuzHighlight = '';
let puzTearKey = '';
let puzTearCount = 0;
const PUZ_TEAR_RETRIES = 3; // a real tear closes in a frame or two; anything that persists is real
// Guard 2 had no bound: a highlight that stays on a square a piece sits on (a retry that put the piece
// back, a stale overlay) refused every scrape for good. A tear closes in a frame or two; one that holds
// for PUZ_ORIGIN_STALE_MS is a stale highlight, dropped (no ep right). Timed, not counted: other callers
// (the underpromotion check reads every 60 ms) would use up a read count in a burst.
let puzOriginKey = '';
let puzOriginSince = 0;
const PUZ_ORIGIN_STALE_MS = 3000;

// A puzzle page, from the URL (a lichess puzzle has a real move list, so the scrape cannot tell).
// Rush, Storm, Racer and Streak count: they are puzzles under a clock.
const LI_PUZZLE_ROUTE = /^\/(training|storm|racer|streak)(\/|$)/;
// /daily is the Daily Puzzle (/daily-chess-puzzle redirects there); daily GAMES live under /game/daily
const CC_PUZZLE_ROUTE = /^\/(puzzles|lessons\/practice|daily|daily-chess-puzzle)(\/|$)/;
function isPuzzlePage() {
    if (site === 'lichess') return LI_PUZZLE_ROUTE.test(location.pathname);
    if (site === 'chesscom') return CC_PUZZLE_ROUTE.test(location.pathname);
    if (site === 'blitztactics') return true; // the whole site is puzzles
    // tactics.chessbase.com too: Auto-Next's Solve button answers only to Puzzle Mode
    return site === 'chessbase';
}

function scrapePositionPuz() {
    if (isAnimating() && !animationStalled()) throw Error("Board is animating. Can't scrape.");
    let res = '';
    const occupied = new Set(); // squares holding a piece, for the torn-read guard below
    if (site === 'chesscom') {
        for (const piece of getPieces()) {
            let [colorTypeClass, coordsClass] = [piece.classList[1], piece.classList[2]];
            if (!coordsClass.includes('square')) [colorTypeClass, coordsClass] = [coordsClass, colorTypeClass];
            const [color, type] = colorTypeClass;
            const coordsStr = coordsClass.split('-')[1];
            const coords = String.fromCharCode('a'.charCodeAt(0) + parseInt(coordsStr[0]) - 1) + coordsStr[1];
            occupied.add(coords);
            res += `${color}-${type}-${coords}*****`;
        }
        // A chess.com puzzle ships pieces only, so the last move (the two highlighted squares) goes
        // along for the popup to derive an en-passant right. No highlights = no ep right.
        const placement = res; // pieces only, before any lm- suffix -- the torn-read comparison key
        let highlightKey = '';
        try {
            const [from, to] = getLastMoveHighlights().map(chesscomSquareOf);
            if (from && to) {
                highlightKey = `${from}${to}`;
                // Torn-read guard 1: chess.com paints the highlight overlay and the pieces separately.
                // getLastMoveHighlights names whichever end holds a piece `to`, so in a torn QUIET move
                // the origin reads as `to`. Every real move moves a piece: a changed highlight pair over
                // an unchanged placement is a tear, retried up to PUZ_TEAR_RETRIES, then accepted.
                const tearKey = `${placement}|${highlightKey}`;
                if (lastPuzPlacement && placement === lastPuzPlacement && highlightKey !== lastPuzHighlight) {
                    puzTearCount = (puzTearKey === tearKey) ? puzTearCount + 1 : 1;
                    puzTearKey = tearKey;
                    if (puzTearCount <= PUZ_TEAR_RETRIES) throw Error('Board mid-update (highlight moved but no piece did).');
                } else {
                    puzTearKey = ''; puzTearCount = 0;
                }
                // Torn-read guard 2: the highlight already names the opponent's reply while the moved
                // piece is still on its origin, a legal position that never existed (the "didn't wait
                // for the opponent and blundered" bug). Only `from` occupied proves it: requiring `to`
                // too would reject a settled castle highlighted by the rook's squares forever.
                if (occupied.has(from)) {
                    if (puzOriginKey !== tearKey) { puzOriginKey = tearKey; puzOriginSince = Date.now(); }
                    // stale: pieces only (the highlight stays the baseline, so guard 1 does not see it "move")
                    if (Date.now() - puzOriginSince < PUZ_ORIGIN_STALE_MS) throw Error('Board mid-update (piece still on the last move\'s origin square).');
                } else {
                    puzOriginKey = '';
                    if (occupied.has(to)) res += `lm-${from}${to}*****`;
                }
            }
        } catch (e) {
            if (/mid-update/.test(e.message)) throw e; // torn read: must NOT be scraped at all
            /* no readable last move: pieces only */
        }
        // only an accepted read updates the baseline
        lastPuzPlacement = placement;
        lastPuzHighlight = highlightKey;
    } else {
        const pieceMap = {pawn: 'p', rook: 'r', knight: 'n', bishop: 'b', queen: 'q', king: 'k'};
        const colorMap = {white: 'w', black: 'b'};
        // one layout read per scrape: every piece is a square wide
        const squarePx = getBoard().getBoundingClientRect().width / 8;
        const sqName = (file, rank) => (getOrientation() === 'black')
            ? String.fromCharCode('h'.charCodeAt(0) - file + 1) + rank
            : String.fromCharCode('a'.charCodeAt(0) + file - 1) + (9 - rank);
        // a translate(x, y) in squares, 1-based
        const cellOf = (t) => t.substring(t.indexOf('(') + 1, t.length - 1).replaceAll('px', '').replace(' ', '')
            .split(',').map(num => Number(num) / squarePx + 1);
        for (const piece of getPieces()) {
            if (piece.classList[0] === 'ghost') continue; // the drag placeholder
            const transform = piece.classList.contains('dragging')
                ? document.querySelector('.ghost')?.style.transform ?? piece.style.transform
                : piece.style.transform;
            const xyCoords = cellOf(transform);
            // fractional = mid-animation, which chessground no longer tags `.anim`: scraping now
            // emits a corrupt partial position ("8/8/8/8/8/8/8/NB1QBN1R")
            const file = Math.round(xyCoords[0]);
            const rank = Math.round(xyCoords[1]);
            if ((Math.abs(xyCoords[0] - file) > 0.1 || Math.abs(xyCoords[1] - rank) > 0.1)
                    && !animationStalled()) {
                throw Error("Board is animating. Can't scrape.");
            }
            const coords = sqName(file, rank);
            occupied.add(coords);
            res += `${colorMap[piece.classList[0]]}-${pieceMap[piece.classList[1]]}-${coords}*****`;
        }
        // The last move, as on chess.com, for an en-passant right (Storm/Racer/BlitzTactics have no
        // move list); only with the destination occupied and the origin empty.
        if (site === 'lichess' || site === 'blitztactics') {
            try {
                const sqOf = el => {
                    const [x, y] = cellOf(el?.style?.transform || '').map(Math.round);
                    if (!(x >= 1 && x <= 8 && y >= 1 && y <= 8)) return null;
                    return sqName(x, y);
                };
                const [from, to] = getLastMoveHighlights().map(sqOf);
                if (from && to && occupied.has(to) && !occupied.has(from)) res += `lm-${from}${to}*****`;
            } catch (e) { /* no readable last move: pieces only */ }
        }
    }
    return (res) ? getTurn() + '*****' + res : null;
}

// Is this chess.com board drawn from Black's side? The `flipped` class, else the pieces: a low rank
// drawn above a higher one. False when it cannot tell.
function boardShowsBlack(board) {
    if (!board) return false;
    if (board.classList?.contains('flipped')) return true;
    let lo = null, hi = null;
    for (const p of board.querySelectorAll?.('.piece') || []) {
        const m = /square-(\d)(\d)/.exec(p.className || '');
        if (!m) continue;
        const rank = +m[2];
        if (!lo || rank < lo.rank) lo = {rank, p};
        if (!hi || rank > hi.rank) hi = {rank, p};
    }
    if (!lo || lo.rank === hi.rank) return false;
    return lo.p.getBoundingClientRect().top < hi.p.getBoundingClientRect().top;
}

// chess.com's figurine notation draws the piece as an icon: the letter goes in front ("Ne5"), except on
// a promotion, where the icon is the piece promoted to ("e8=Q").
function figurineSan(figurine, text) {
    const t = String(text || '');
    return t.includes('=') ? t.replace('=', '=' + (figurine || '')) : (figurine || '') + t;
}

// The colour WE play when the page says so apart from the orientation (lichess never turns a Racing
// Kings board round; the bottom clock is still the player's); null otherwise. Pinned per game: the
// site's flip control swapped both readings mid-game. Re-read on a new path or under two plies.
const CC_GAME_PATH = /^\/(game|play)(\/|$)/;
let sidePin = null, sidePinGame = null;
function bottomColor() {
    if (site === 'lichess') {
        const c = document.querySelector('.rclock-bottom');
        if (!c) return null;
        return c.classList.contains('rclock-black') ? 'black' : c.classList.contains('rclock-white') ? 'white' : null;
    }
    if (site === 'chesscom' && !isChesscomVariants() && CC_GAME_PATH.test(location.pathname)) return getOrientation();
    return null;
}
function playerColor() {
    const now = bottomColor();
    if (!now) return null;
    if (location.pathname !== sidePinGame || (getMoveRecords()?.length ?? 0) < 2) {
        sidePinGame = location.pathname;
        sidePin = now;
    }
    return sidePin;
}
// the player has flipped the board, so "bottom" is the opponent
function boardFlippedFromSide() {
    const me = playerColor();
    return !!me && bottomColor() !== me;
}

function getOrientation() {
    let orientedBlack = true;
    if (site === 'taketaketake') return (ttQuery()?.myColor === 'black') ? 'black' : 'white';
    if (site === 'chessbase') {
        // from the model, else from the side to move
        const geo = cbGeometry();
        if (geo) return geo.flipped ? 'black' : 'white';
        const fen = cbFen();
        return fen?.split(' ')[1] === 'b' ? 'black' : 'white';
    }
    // 4PC never uses this answer, and the variants branch would decode a sprite per piece for it
    if (is4PC()) return 'white';
    if (isChesscomVariants()) return getChesscomVariantsOrientation();
    if (site === 'chesscom') {
        const topLeftCoord = document.querySelector('.coordinate-light')
            || document.querySelector('.coords-light');
        // the labels exist only while coordinates are shown; otherwise the board itself says it. The
        // first light label is the top rank: '1'/'8' Inside, 'h1'/'a8' with chess.com's "Each square"
        // labels (an exact '1' test read every such board as White, issue 3). Outside labels are
        // `coordinate-grey` and fall through to the board.
        orientedBlack = topLeftCoord ? /1\s*$/.test(topLeftCoord.textContent) : boardShowsBlack(getBoard());
    } else if (site === 'lichess') {
        const topLeftCoord = document.querySelector('.files');
        // same trap: chessground always sets orientation-* on the board's own wrapper
        orientedBlack = topLeftCoord ? topLeftCoord.classList.contains('black')
            : !!getBoard()?.querySelector?.('.cg-wrap')?.classList.contains('orientation-black');
    } else if (site === 'blitztactics') {
        const topLeftCoord = document.querySelector('.files');
        orientedBlack = topLeftCoord && topLeftCoord.classList.contains('black');
    }
    return (orientedBlack) ? 'black' : 'white';
}

// The chess.com variants board has no flip class. Its labels say it, while coordinates are shown; else the
// move list does: the position it leads to fits the pieces one way round only. A list that does not replay (a
// sideline, a shuffled start) keeps the last answer, turned when more pieces stand on the opposite squares of
// the last reading than on its own. Before any answer the pieces' heights decide, below, which alone read an
// endgame with the kings across upside down.
let variantsSide = {path: null, side: null, men: []};
function getChesscomVariantsOrientation() {
    const geo = labelGeometry(8);
    if (typeof geo === 'object') return geo.rankAt[0] === 1 ? 'black' : 'white';
    const men = variantsMen();
    if (!men.length) return variantsSideByHeight();   // a board with colour codes of its own
    const known = variantsSide.path === location.pathname ? variantsSide.side : null;
    if (men.some(m => m.moving)) return known || variantsSideByHeight();   // mid-slide, or mid-flip: not a reading
    const at = ({col, row, piece}) => `${col}${row}${piece}`, last = new Set(variantsSide.men);
    const stood = men.filter(m => last.has(at(m))).length;
    const turned = men.filter(({col, row, piece}) => last.has(at({col: 7 - col, row: 7 - row, piece}))).length;
    let side = variantsSideFromList(men);
    if (!side && known) side = turned > stood ? (known === 'white' ? 'black' : 'white') : known;
    if (!side) return variantsSideByHeight();
    variantsSide = {path: location.pathname, side, men: men.map(at)};
    return side;
}
// the two sides' pieces on the board: {col, row} from the top left, `piece` as a FEN letter, `moving` between squares
function variantsMen() {
    const size = (getBoard()?.getBoundingClientRect?.().width || 0) / 8, men = [];
    for (const p of (size ? document.querySelectorAll('.piece') : [])) {
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(p.getAttribute('style') || '');
        const colour = CC_VARIANTS_COLORS[p.getAttribute('data-color')], type = p.getAttribute('data-piece');
        if (!m || !colour || !type || p.getAttribute('data-dead') != null) continue;
        const x = parseFloat(m[1]) / size, y = parseFloat(m[2]) / size, col = Math.round(x), row = Math.round(y);
        if (col < 0 || col > 7 || row < 0 || row > 7) continue;   // the bank
        men.push({col, row, piece: colour === 'w' ? type.toUpperCase() : type.toLowerCase(),
                  moving: Math.abs(x - col) > .1 || Math.abs(y - row) > .1});
    }
    return men;
}
function variantsSideFromList(men) {
    let moves = getMoveRecords();
    const at = variantsPliesShown();
    if (at != null) moves = moves.slice(0, at);
    if (!moves.length) return variantsSideByHeight();   // nobody has crossed the board yet
    const chess = variantsReplay(moves);
    if (!chess) return null;
    const placed = new Map(), total = chess.fen().split(' ')[0].split('/').slice(0, 8);   // no pockets
    total.forEach((rank, row) => {
        let col = 0;
        for (const ch of rank.replace(/\[.*|~/g, '')) { if (/\d/.test(ch)) col += +ch; else placed.set(`${col++}${row}`, ch); }
    });
    const fits = (black) => men.length === placed.size
        && men.every(({col, row, piece}) => placed.get(black ? `${7 - col}${7 - row}` : `${col}${row}`) === piece);
    const white = fits(false), black = fits(true);
    return white === black ? null : white ? 'white' : 'black';
}
// White-oriented when White's pieces sit LOWER (larger translateY). Two-player boards say the colour outright
// (data-color 5/6, measured); otherwise the lighter-filled sprite is White, 'white' when it cannot tell.
function variantsSideByHeight() {
    const pieces = [...document.querySelectorAll('.piece.BasePiece-component:not([data-dead])')];
    const yOf = (p) => parseFloat((/,\s*(-?\d+(?:\.\d+)?)px/.exec(p.getAttribute('style')) || [0, 0])[1]);
    const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
    const two = pieces.filter(p => CC_VARIANTS_COLORS[p.getAttribute('data-color')]);
    if (two.length >= 2) {
        const ys = {w: [], b: []};
        for (const p of two) ys[CC_VARIANTS_COLORS[p.getAttribute('data-color')]].push(yOf(p));
        if (ys.w.length && ys.b.length) return (avg(ys.w) > avg(ys.b)) ? 'white' : 'black';
    }
    const groups = {}; // colour code -> {ys:[...], light}
    for (const p of pieces) {
        const c = p.getAttribute('data-color');
        (groups[c] || (groups[c] = {ys: [], light: spriteLightness(p)})).ys.push(yOf(p));
    }
    const sides = Object.values(groups).filter(g => g.light != null);
    if (sides.length < 2) return 'white';
    const white = sides.reduce((a, b) => (b.light > a.light ? b : a));
    const black = sides.reduce((a, b) => (b.light < a.light ? b : a));
    return (avg(white.ys) > avg(black.ys)) ? 'white' : 'black';
}

// mean luminance of the fill colours in a variants piece's data-URI SVG sprite (0=black..1=white)
function spriteLightness(piece) {
    const b64 = getComputedStyle(piece).backgroundImage.match(/base64,([^")]+)/);
    if (!b64) return null;
    let svg;
    try { svg = atob(b64[1]); } catch (e) { return null; }
    const fills = [...svg.matchAll(/fill\s*[:=]\s*["']?(#[0-9a-fA-F]{3,6})/g)].map(m => m[1]);
    if (!fills.length) return null;
    const lum = hex => {
        hex = hex.slice(1);
        if (hex.length === 3) hex = [...hex].map(c => c + c).join('');
        const n = parseInt(hex, 16);
        return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    };
    return fills.map(lum).reduce((a, b) => a + b, 0) / fills.length;
}

// TakeTakeTake (a WebGPU canvas) and ChessBase (a canvas) are read from MAIN-world probes
// (tt-probe.js, cb-probe.js), which answer a query SYNCHRONOUSLY, so ttQuery() is a plain read. Each
// probe announces a random per-session channel id on the fixed 'm9' rendezvous. State = the query
// response (never schedulePush, or it self-loops); update = the probe's push, which schedules a scrape.
// PUSH from the probe's subscription, which refreshes + schedules a scrape.)
let ttState = null, ttSid = null;
let cbState = null, cbSid = null;
function onProbeAnnounce(e) {
    let d;
    try { d = JSON.parse(e.detail); } catch (err) { return; }
    if (!d || !d.s) return;
    if (!PROBE_TYPES.includes(d.t)) return;   // only the probe this host can have (see below)
    // one channel per probe per document, or every name a page offered stacked another listener
    if (d.t === 'tt' && !ttSid) {
        ttSid = d.s;
        document.addEventListener(ttSid + 's', ev => { try { ttState = JSON.parse(ev.detail); } catch (err) { ttState = null; } });
        // gated on the observer too: a closed panel keeps its config but must not scrape per move
        document.addEventListener(ttSid + 'u', ev => { try { ttState = JSON.parse(ev.detail); } catch (err) { return; } if (config && positionObserver) schedulePush(); });
    } else if (d.t === 'cb' && !cbSid) {
        cbSid = d.s;
        document.addEventListener(cbSid + 's', ev => { try { cbState = JSON.parse(ev.detail); } catch (err) { cbState = null; } });
        document.addEventListener(cbSid + 'u', ev => { try { cbState = JSON.parse(ev.detail); } catch (err) { return; } if (config && positionObserver) schedulePush(); });   // gated as tt above
    } else if (d.t === 'puz' && !puzSid) {
        puzSid = d.s;
        document.addEventListener(puzSid + 'p', ev => {
            let got;
            try { got = JSON.parse(ev.detail); } catch (err) { return; }
            acceptPuzzleCaptures(got?.found);
        });
        // the probe has most likely caught the page's bootstrap payload already: ask for a replay
        try { document.dispatchEvent(new CustomEvent(puzSid + 'r')); } catch (err) { /* */ }
    } else if (d.t === 'mv' && !mvSid) {
        mvSid = d.s;
        document.addEventListener(mvSid + 'd', ev => {
            let r;
            try { r = JSON.parse(ev.detail); } catch (err) { return; }
            const settle = r && directMoveWaits.get(r.id);
            if (settle) { directMoveWaits.delete(r.id); settle(r); }
        });
    }
}

// Listen only where a probe can exist, only for that host's probe type, and for `puz` only on a
// puzzle route of the URL loaded: anything else made one synthetic announce an install check (the
// `puz` reply goes to a name the caller chooses). isPuzzlePage() cannot run here: `site` is set at load.
const PUZ_ROUTE_AT_LOAD = /(^|\.)lichess\.org$/.test(location.hostname) ? LI_PUZZLE_ROUTE : CC_PUZZLE_ROUTE;
// On lichess and chess.com each probe's type is added as its listener goes on, so a page announcing on
// m9 is answered only by the probe that setting turned on (a `puz` reply on a game page was an install check).
const PROBE_TYPES = /(^|\.)taketaketake\.com$/.test(location.hostname) ? ['tt']
    : location.hostname === 'tactics.chessbase.com' ? ['cb'] : [];
if (/(^|\.)taketaketake\.com$/.test(location.hostname) || location.hostname === 'tactics.chessbase.com') {
    document.addEventListener('m9', onProbeAnnounce);
} else if (/^(www\.)?(chess\.com|lichess\.org)$/.test(location.hostname)
        && PUZ_ROUTE_AT_LOAD.test(location.pathname || '')) {
    chrome.storage.local.get('puzzle_capture', ({puzzle_capture: v}) => {
        if (v === 'true') { PROBE_TYPES.push('puz'); document.addEventListener('m9', onProbeAnnounce); }
    });
}
// Direct Moves (mv-probe.js) on every lichess and chess.com page, only while the setting is on. A second
// addEventListener of the same function is a no-op, so a puzzle page with both probes listens once.
if (/^(www\.)?(chess\.com|lichess\.org)$/.test(location.hostname)) {
    chrome.storage.local.get('direct_moves', ({direct_moves: v}) => {
        // `mv` only: nothing is sent back on an announce, the probe is only listened to
        if (v === 'true') { PROBE_TYPES.push('mv'); document.addEventListener('m9', onProbeAnnounce); }
    });
}

// --- captured puzzle solutions ---------------------------------------------------------------
// The probe (puz-probe.js) reports things SHAPED like a puzzle. A line is kept only if chess.js
// replays it in full from its position; whether that position is the BOARD's is checked at lookup in
// popup.js. Keyed by placement + side, so a capture from a different run can only miss.
const puzzleCaptures = new Map();   // "placement stm" -> {line, id, where}
let puzSid = null;
// --- Direct Moves ----------------------------------------------------------------------------------
// The move goes to the page through mv-probe.js instead of two clicks: the lichess game socket, or
// chess.com's board API. null = not tried or not confirmed in time, and the caller clicks as before.
let mvSid = null;
const directMoveWaits = new Map();   // request id -> settle(answer)
let directMoveId = 0;
// lichess echoes in ~20-30 ms (measured); chess.com answers synchronously. Past this the clicks take over.
// Resolves true (played), false (refused because an earlier direct move still waits for its echo: play
// nothing, the echo brings a new position) or null (not played: click it).
const DIRECT_MOVE_WAIT_MS = 1500;
// mv-probe.js's PENDING_MS (5 s) plus a margin: a move it refused as pending is asked for again after this
const DIRECT_PENDING_RETRY_MS = 5500;
// chess.com: the board's game.move is confirmed by the board's own FEN only, which cannot tell whether a LIVE
// game's server got the move (a board that shows our move while the server never saw it loses on time).
// So only where that was tested, against the computer, and on puzzle pages, which the page checks itself.
const CC_COMPUTER_ROUTE = /^\/play\/computer(\/|$)/;
function directMoveWanted(move) {
    // an antichess king promotion (k) is not a move the probe takes
    return !!(config?.direct_moves && mvSid && UCI_RE.test(move ?? '') && move[4] !== 'k'
              && (site === 'lichess' || (site === 'chesscom' && !isChesscomVariants()
                                         && (CC_COMPUTER_ROUTE.test(location.pathname) || CC_PUZZLE_ROUTE.test(location.pathname)))));
}
function directMove(move) {
    if (!directMoveWanted(move)) return Promise.resolve(null);
    const id = ++directMoveId;
    return new Promise((resolve) => {
        const timer = setTimeout(() => { directMoveWaits.delete(id); resolve(null); }, DIRECT_MOVE_WAIT_MS);
        directMoveWaits.set(id, (r) => {
            clearTimeout(timer);
            bgLog('direct move', {move, ok: !!r.ok, why: r.why || null, ms: r.ms ?? null});
            resolve(r.ok ? true : r.why === 'pending' ? false : null);
        });
        try { document.dispatchEvent(new CustomEvent(mvSid + 'm', {detail: JSON.stringify({id, u: move})})); }
        catch (e) { clearTimeout(timer); directMoveWaits.delete(id); resolve(null); }
    });
}
let puzzleReported = 0;
let puzzleUnreadLogged = 0; // unread-shape lines logged, capped apart from the summary's
// "Nothing captured" has three causes (no payload, an unreadable encoding, a line that does not
// replay), so the diagnostics carry a count for each and one raw sample.
let puzzleSeen = 0;       // candidate payloads the probe offered
let puzzleUnread = 0;     // ...whose solution field was in an encoding we could not decode
let puzzleRejected = 0;   // ...that decoded but would not replay from any candidate position
let puzzleSample = null;  // a short look at the last thing we could not use

function puzzleCaptureKey(fen) {
    const p = String(fen).trim().split(/\s+/);
    return `${p[0]} ${p[1] === 'b' ? 'b' : 'w'}`;
}

// chess.js throws on an illegal move, and rejecting a payload is the normal path here
function puzzleTryMove(c, m) {
    try { return !!c.move(m); } catch (e) { return false; }
}

// chess.com's TCN, two characters per move. Same algorithm as the importer in puzzle-db.js (the
// service worker's copy, out of reach of this world): if either copy changes, both must.
const PUZ_TCN_ALPHABET =
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++=';

function puzzleTcnToUci(tcn) {
    if (typeof tcn !== 'string' || !tcn.length || tcn.length % 2) return null;
    const sq = (i) => String.fromCharCode(97 + (i % 8)) + (Math.floor(i / 8) + 1);
    const out = [];
    for (let i = 0; i < tcn.length; i += 2) {
        const from = PUZ_TCN_ALPHABET.indexOf(tcn[i]);
        let to = PUZ_TCN_ALPHABET.indexOf(tcn[i + 1]);
        if (from < 0 || to < 0 || from > 63) return null;
        let promo = '';
        if (to > 63) {
            promo = 'qnrbkp'[Math.floor((to - 64) / 3)] || '';
            to = from + (from < 16 ? -8 : 8) + ((to - 64) % 3) - 1;
            if (to < 0 || to > 63) return null;
        }
        out.push(sq(from) + sq(to) + promo);
    }
    return out.join(' ');
}

// chess.com's Daily Puzzle ships SAN under the same `tcnMoveList` key the rated tactics use for TCN,
// read against the fen beside it; null unless legal all the way through. Result tokens and move
// numbers are dropped as puzzle-db.js ccDailySans does; a variation in parentheses is refused.
function puzzleSanToUci(fen, text) {
    if (typeof fen !== 'string' || !fen.trim() || typeof text !== 'string') return null;
    if (/[()]/.test(text)) return null;
    const san = text.trim().split(/\s+/).filter(t => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t) && !/^\d+\.+$/.test(t));
    if (!san.length || san.length > 400) return null;
    try {
        const c = new Chess('chess', fen.trim());
        const out = [];
        for (const s of san) {
            let m = null;
            try { m = c.move(s); } catch (e) { return null; }
            if (!m) return null;
            out.push(m.from + m.to + (m.promotion || ''));
        }
        return out.join(' ');
    } catch (e) { return null; }
}

// Does this whole line replay from this position? A partial fit is a misread payload.
function puzzleLineFits(fen, moves) {
    try {
        const c = new Chess('chess', fen);
        for (const m of moves) {
            if (!puzzleTryMove(c, {from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4]})) return false;
        }
        return true;
    } catch (e) { return false; }
}

// Every reading that might be the solution (TCN and SAN are decoded here); only one that replays
// legally survives, so offering several costs nothing.
function puzzleSolutionReadings(f) {
    const lineStrs = [f.line, ...(Array.isArray(f.alts) ? f.alts : [])].filter(Boolean);
    if (!lineStrs.length && f.raw && typeof f.raw.value === 'string') {
        lineStrs.push(...[puzzleTcnToUci(f.raw.value.trim()), puzzleSanToUci(f.fen, f.raw.value)].filter(Boolean));
    }
    return lineStrs;
}

// Candidate starting positions: the stated FEN, or (lichess) positions derived from the game's
// moves, where the puzzle starts by convention; the one the whole line replays from is kept.
function puzzleStartCandidates(f) {
    const cands = [];
    if (typeof f.fen === 'string' && f.fen.trim()) {
        const parts = f.fen.trim().split(/\s+/);
        cands.push(parts.length >= 4 ? f.fen.trim()
                 : `${parts[0]} ${parts[1] || 'w'} ${parts[2] || '-'} ${parts[3] || '-'} 0 1`);
    }
    if (typeof f.pgn === 'string' && f.pgn.trim()) {
        const san = f.pgn.trim().split(/\s+/).filter(Boolean);
        // measured on lichess /training: the position after the FULL move list, solution[0] the
        // solver's move; the payload's ply is offered too
        const cuts = [san.length];
        if (Number.isInteger(f.ply) && f.ply >= 0 && f.ply <= san.length) { cuts.push(f.ply, f.ply + 1); }
        for (const cut of cuts) {
            if (cut > san.length) continue;
            try {
                const c = new Chess('chess');
                if (san.slice(0, cut).every(m => puzzleTryMove(c, m))) cands.push(c.fen());
            } catch (e) { /* not a game we can replay */ }
        }
    }
    return cands;
}

// The first (position, reading) pair legal all the way through: {start, moves}, both null when none is.
function puzzleFirstFit(cands, lineStrs) {
    for (const cand of cands) {
        for (const s of lineStrs) {
            const mv = String(s).split(/\s+/).filter(Boolean);
            if (mv.length && puzzleLineFits(cand, mv)) return {start: cand, moves: mv};
        }
    }
    return {start: null, moves: null};
}

// One verified line under its position, most recent last; true when the position was new.
function storePuzzleCapture(fen, line, f, rating) {
    if (!line.length) return false;
    const key = puzzleCaptureKey(fen);
    const fresh = !puzzleCaptures.has(key);
    // delete first: Map.set keeps an existing key's first slot, so the cap would evict it first
    puzzleCaptures.delete(key);
    puzzleCaptures.set(key, {line: line.join(' '), id: f.id || null, where: f.where || null, rating});
    return fresh;
}

function acceptPuzzleCaptures(found) {
    // Opt-in: a tab loaded before the setting went off still has a probe. Before config arrives the
    // intent is unknown, so nothing is dropped on that account.
    if (config && !config.puzzle_capture) return;
    if (!Array.isArray(found) || !found.length) return;
    let kept = 0, unknown = 0;
    for (const f of found) {
        if (!f) continue;
        puzzleSeen++;
        const lineStrs = puzzleSolutionReadings(f);
        if (!lineStrs.length) {
            if (f.raw) {
                unknown++;
                puzzleUnread++;
                puzzleSample = `unread ${f.raw.key}=${String(f.raw.value).slice(0, 90)}`;
                if (puzzleUnreadLogged < 3) {
                    puzzleUnreadLogged++;
                    console.log(`puzzle capture: a solution field "${f.raw.key}" in an encoding that is `
                              + `neither UCI nor TCN nor SAN nor move objects: ${String(f.raw.value).slice(0, 120)}`);
                }
            } else {
                puzzleSample = `no solution field beside fen=${String(f.fen || f.pgn || '?').slice(0, 40)}`;
            }
            continue;
        }

        const cands = puzzleStartCandidates(f);
        const {start, moves} = puzzleFirstFit(cands, lineStrs);
        if (!start || !moves) {
            // decoded but does not replay from any offered position: the pairing or convention is wrong
            puzzleRejected++;
            puzzleSample = `rejected ${String(lineStrs[0]).slice(0, 40)} vs ${cands.length} position(s)`;
            if (puzzleReported < 3) {
                puzzleReported++;
                console.log(`puzzle capture: read a solution (${String(lineStrs[0]).slice(0, 40)}) but it does `
                          + `not replay from any of the ${cands.length} position(s) offered with it`);
            }
            continue;
        }

        // Whose move is first differs by site and mode (Storm and chess.com rated tactics store the
        // position BEFORE the opponent's setup move; lichess /training after it; see puzzle-db.js).
        // Both readings are stored under their own positions and the board picks; the pre-setup one
        // has the opponent to move, so nothing is played from it.
        const rating = (typeof f.rating === 'number' && f.rating > 0) ? f.rating : null;
        const store = (fen, line) => { if (storePuzzleCapture(fen, line, f, rating)) kept++; };
        store(start, moves);
        if (moves.length >= 2) {
            try {
                const c = new Chess('chess', start);
                const m = moves[0];
                if (puzzleTryMove(c, {from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4]})) {
                    store(c.fen(), moves.slice(1));
                }
            } catch (e) { /* the direct reading is still stored */ }
        }
    }
    if (puzzleCaptures.size > 400) {
        // a Storm run is ~137; keep the most recently captured
        const drop = puzzleCaptures.size - 400;
        let i = 0;
        for (const k of puzzleCaptures.keys()) { if (i++ >= drop) break; puzzleCaptures.delete(k); }
    }
    // at most 3 times per page; an unreadable shape is the report worth having
    if ((kept || unknown) && puzzleReported < 3) {
        puzzleReported++;
        console.log(`puzzle capture: ${puzzleCaptures.size} position(s) with a verified line`
                  + (unknown ? `, ${unknown} candidate(s) in an encoding not recognised` : ''));
    }
}

// The answer for the position actually on the board, or nothing. On `self` because popup.js loads
// before this file (the isolated world is not page-visible).
function puzzleCaptureFor(fen) {
    return puzzleCaptures.get(puzzleCaptureKey(fen)) || null;
}
self.puzzleCaptureFor = puzzleCaptureFor;


// which sources the stored captures came from (page / fetch / xhr / ws / res.json / res.text / cdp)
self.puzzleCaptureDebug = () => ({
    size: puzzleCaptures.size,
    wheres: [...new Set([...puzzleCaptures.values()].map(v => v.where))],
    probe: puzSid ? 'connected' : 'no',
    seen: puzzleSeen, unread: puzzleUnread, rejected: puzzleRejected, last: puzzleSample,
});

function ttQuery() {
    if (ttSid) { try { document.dispatchEvent(new CustomEvent(ttSid + 'q')); } catch (e) { /* stale */ } }
    return ttState;
}

// FOUR-PLAYER CHESS (chess.com /variants/4-player-*): a 14x14 board with cut corners, four seats and
// FEN4, none of which chess.js can represent, so this adapter builds FEN4 from the DOM for Tetrarch.
// Measured on a live rotated game:
//   * `data-color` is a COLOUR identity (0=R 1=B 2=Y 3=G), not a seat position;
//   * the board rotates your seat to the bottom and re-renders its coordinate labels, so orientation
//     is READ from those labels, for any seat.

const FOURPC_SEATS = ['R', 'B', 'Y', 'G'];              // FEN4's array order, and data-color's
const FOURPC_FILES = 'abcdefghijklmn'.split('');
// each seat's back row between its rook corners; setups only move the king between index 7 and 8
const FOURPC_BACK = {R: ['rank', 1], B: ['file', 'a'], Y: ['rank', 14], G: ['file', 'n']};
let fourPCPrev = null;   // previous board, for the en-passant diff
let fourPCPrevKey = null, fourPCEp = null;   // ...its identity, and the field that diff produced
let fourPCTurn = null;   // last KNOWN side to move; sticky across scrapes that saw no move
let fourPCLastMover = null;   // {seat, lastFilled, key}: the last clean diff's mover, while the table lags
let fourPCCastleMem = null;   // seat -> {k, short, long}: castling rights only ever DECREASE in a game
// keyed by path: chess.com is an SPA, and a new game's first scrape diffed against a leftover board
let fourPCPrevPath = null;
function fourPCResetIfNavigated() {
    if (fourPCPrevPath === location.pathname) return;
    fourPCPrevPath = location.pathname;
    fourPCPrev = fourPCPrevKey = fourPCEp = fourPCTurn = fourPCLastMover = fourPCCastleMem = null;
}

// The 4PC lane's failure reason, to the PAGE console once per reason: bgLog is quiet while you watch.
const fourPCSeen = new Set();
function fourPCFail(reason) {
    lastScrapeFail = '4PC: ' + reason;
    scrapeFail4pc = reason;
    if (fourPCSeen.has(reason)) return;
    fourPCSeen.add(reason);
    console.warn(`Mephisto 4PC: ${reason}`);
}

function is4PC() {
    return site === 'chesscom' && /\/variants\/4-player/.test(location.pathname);
}

// Clicking is gated harder: a real game (/variants/<slug>/game/<id>) or the analysis board (your own
// board; measured: /variants/4-player-chess/analysis). Never the lobby preview or the setup pages.
function is4PCGame() {
    return site === 'chesscom'
        && /^\/variants\/4-player[\w-]*\/(game\/\d+|analysis)/.test(location.pathname);
}

// Whose turn it is, as a pure function of the page (elimination has never been seen live, so a
// synthetic position is its only test).
//
//   lastFilled -- index of the last filled cell in the four-column move table, or -1 before any move
//   movedSeat  -- the seat the BOARD DIFF says just moved, when the two disagree
//   isAlive    -- seat -> does it still have a king
function fourPCTurnFrom(lastFilled, movedSeat, isAlive) {
    const nextLiving = (from) => {
        let i = FOURPC_SEATS.indexOf(from);
        for (let n = 0; n < 4; n++) {
            i = (i + 1) % 4;
            if (isAlive(FOURPC_SEATS[i])) return FOURPC_SEATS[i];
        }
        return FOURPC_SEATS[(FOURPC_SEATS.indexOf(from) + 1) % 4]; // nobody left; the game is over
    };
    // the board repaints before the move table, so the diff's seat is the fresher
    const lastMover = movedSeat || (lastFilled >= 0 ? FOURPC_SEATS[lastFilled % 4] : null);
    if (lastMover) return nextLiving(lastMover);
    return isAlive('R') ? 'R' : nextLiving('R');
}

// The board's own coordinate labels (n files, n ranks) -> which screen axis carries ranks, and what sits
// at each index; a string says why not. The 4PC viewBox is "0 0 14 14", so one SVG unit is one square
// and Math.floor(x) is the column.
function labelGeometry(n) {
    const svg = [...document.querySelectorAll('svg')]
        .find(e => /Coordinates/.test(String(e.getAttribute('class') || '')));
    if (!svg) return 'no Coordinates svg on the page';
    const labels = [...svg.querySelectorAll('text')].map(t => ({
        v: (t.textContent || '').trim(), x: parseFloat(t.getAttribute('x')), y: parseFloat(t.getAttribute('y')),
    })).filter(t => isFinite(t.x) && isFinite(t.y));
    const digits = labels.filter(t => /^\d+$/.test(t.v));
    const letters = labels.filter(t => new RegExp(`^[a-${FOURPC_FILES[n - 1]}]$`).test(t.v));
    if (digits.length !== n || letters.length !== n) {
        return `coordinate labels: ${digits.length} digits, ${letters.length} letters (want ${n}/${n})`;
    }
    // ranks vary along whichever axis has n distinct values; files take the other
    const spread = (a, k) => new Set(a.map(t => Math.floor(t[k]))).size;
    const rankAxis = spread(digits, 'x') > spread(digits, 'y') ? 'x' : 'y';
    const fileAxis = rankAxis === 'x' ? 'y' : 'x';
    const rankAt = {}, fileAt = {};
    for (const t of digits) rankAt[Math.floor(t[rankAxis])] = parseInt(t.v, 10);
    for (const t of letters) fileAt[Math.floor(t[fileAxis])] = t.v;
    const host = document.querySelector('.TheBoard-squares') || svg.parentElement;
    const rect = host.getBoundingClientRect();
    return {rankAxis, fileAxis, rankAt, fileAt, size: rect.width / n, rect};
}

function fourPCGeometry() {
    const geo = labelGeometry(14);
    return (typeof geo === 'string') ? fourPCFail(geo) || null : geo;
}

// piece elements -> {square: {seat, type, dead?}}. Corners carry data-invisible and are skipped; FEN4
// writes them as ordinary empty squares anyway (RULES.md 11.2).
function fourPCBoard(geo) {
    const board = {};
    for (const p of document.querySelectorAll('.piece')) {
        if (p.hasAttribute('data-invisible')) continue;
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(p.getAttribute('style') || '');
        if (!m) continue;
        const cx = parseFloat(m[1]) / geo.size, cy = parseFloat(m[2]) / geo.size;
        const col = Math.round(cx), row = Math.round(cy);
        // same settledness rule as variantsBoard
        if (Math.abs(cx - col) > 0.1 || Math.abs(cy - row) > 0.1) return null;
        const file = geo.fileAt[geo.fileAxis === 'x' ? col : row];
        const rank = geo.rankAt[geo.rankAxis === 'x' ? col : row];
        // a missing or foreign colour code is skipped: +null is 0, which read a colourless node as Red
        const type = p.getAttribute('data-piece'), code = p.getAttribute('data-color') ?? '';
        const seat = /^[0-3]$/.test(code) ? FOURPC_SEATS[+code] : null;
        if (!file || !rank || !type || !seat) continue;
        // data-dead (the 8x8 readers drop it): an eliminated FFA seat's pieces still stand and block, so
        // they are kept for occupancy, but never over a live occupant, and alive() skips a dead king.
        // Elimination has never been seen live; this follows the 8x8 TheBoard's attribute.
        const dead = p.hasAttribute('data-dead');
        if (dead && board[file + rank] && !board[file + rank].dead) continue;
        board[file + rank] = dead ? {seat, type, dead: true} : {seat, type};
    }
    return board;
}

const fourPCSquare = (seat, i) =>
    FOURPC_BACK[seat][0] === 'rank' ? FOURPC_FILES[i - 1] + FOURPC_BACK[seat][1] : FOURPC_BACK[seat][1] + i;

// Castling rights, derived (RULES.md 6.1): the king starts at index 7 or 8 with rooks at 4 and 11,
// SHORT is the nearer end; a king off its home square loses both (a missed castle costs a move, an
// invented one an illegal move). 7 and 8 are both home squares, so one board cannot say "unmoved":
// the rights are ANDed with earlier scrapes of this game, and a king ever seen elsewhere loses both.
function fourPCCastling(board) {
    const short = [], long = [];
    if (!fourPCCastleMem) fourPCCastleMem = {};
    for (const seat of FOURPC_SEATS) {
        let kingIdx = null;
        for (const i of [7, 8]) {
            const p = board[fourPCSquare(seat, i)];
            if (p && p.seat === seat && p.type === 'K') kingIdx = i;
        }
        const rookAt = (i) => {
            const p = board[fourPCSquare(seat, i)];
            return (p && p.seat === seat && p.type === 'R') ? 1 : 0;
        };
        const s = kingIdx === null ? 0 : rookAt(kingIdx === 8 ? 11 : 4);
        const l = kingIdx === null ? 0 : rookAt(kingIdx === 8 ? 4 : 11);
        const m = fourPCCastleMem[seat];
        if (!m) fourPCCastleMem[seat] = {k: kingIdx, short: s, long: l};
        else if (m.k !== kingIdx) m.short = m.long = 0;
        else { m.short &= s; m.long &= l; }
        short.push(fourPCCastleMem[seat].short);
        long.push(fourPCCastleMem[seat].long);
    }
    return {short, long};
}

// The single move between two scrapes; null when it is not one move.
function fourPCDiff(board, prev) {
    if (!prev) return null;
    const same = (a, b) => (!a && !b) || (a && b && a.seat === b.seat && a.type === b.type);
    // arrived = the occupant CHANGED (a capture's destination is occupied before and after)
    const arrived = [], vacated = [];
    for (const sq of new Set([...Object.keys(board), ...Object.keys(prev)])) {
        if (same(board[sq], prev[sq])) continue;
        if (board[sq]) arrived.push(sq); else vacated.push(sq);
    }
    if (!arrived.length || !vacated.length) return null;
    // castling moves two pieces: the king identifies the mover
    const to = arrived.find(sq => board[sq].type === 'K') || arrived[0];
    const moved = board[to];
    // the origin must have held the SAME piece -- otherwise a promotion or a shuffle picks the wrong one
    const from = vacated.find(sq => prev[sq] && prev[sq].seat === moved.seat && prev[sq].type === moved.type)
              || vacated.find(sq => prev[sq] && prev[sq].seat === moved.seat)
              || vacated[0];
    // One clean ply, or the mover's seat is a guess: after missed scrapes (a hidden tab's timers run
    // ~1/minute) the diff spans plies and arrived[0] is DOM order. A real ply arrives at most two
    // squares, all of one seat; anything messier falls back to the move table.
    const cleanPly = arrived.length <= 2 && vacated.length <= 2
        && arrived.every(sq => board[sq].seat === moved.seat);
    return {from, to, moved, cleanPly, arrived: arrived.length, vacated: vacated.length};
}

// En passant, from the diff: FEN4 stores `M:T`, the skipped square and the pawn's square (RULES.md
// 5.2). The move list's SAN cannot tell a single push onto the double-push rank from a double push.
function fourPCEnPassant(board, prev, carry) {
    const d = fourPCDiff(board, prev);
    // The square lives until the pusher moves again (RULES.md 5.1), so carry the other seats' entries
    // across ONE clean ply, clearing the mover's own and any whose pawn is gone; a multi-ply or
    // unreadable diff starts empty.
    const ep = (d && d.cleanPly && Array.isArray(carry)) ? carry.map((e, i) => {
        if (!e || FOURPC_SEATS[i] === d.moved.seat) return '';
        const p = board[e.split(':')[1]];
        return p && p.seat === FOURPC_SEATS[i] && p.type === 'P' ? e : '';
    }) : ['', '', '', ''];
    if (!d) return ep;
    if (d.arrived !== 1 || d.vacated !== 1) return ep;
    const to = d.to, from = d.from, moved = d.moved;
    if (!moved || moved.type !== 'P') return ep;
    // a double push lands on an empty square (a capture also counts arrived 1 / vacated 1)
    if (prev[to]) return ep;
    const f = (sq) => sq.replace(/\d+$/, ''), r = (sq) => parseInt(sq.match(/\d+$/)[0], 10);
    const df = FOURPC_FILES.indexOf(f(to)) - FOURPC_FILES.indexOf(f(from)), dr = r(to) - r(from);
    if (Math.abs(df) + Math.abs(dr) !== 2 || (df !== 0 && dr !== 0)) return ep;   // not a straight two-square push
    const mid = (df !== 0)
        ? FOURPC_FILES[FOURPC_FILES.indexOf(f(from)) + df / 2] + r(from)
        : f(from) + (r(from) + dr / 2);
    ep[FOURPC_SEATS.indexOf(moved.seat)] = `${mid}:${to}`;
    return ep;
}

// Teams or free-for-all decides the rules Tetrarch searches under (promotion rank; FFA since
// Tetrarch v8). Everything considered is logged, so a misread mode is pinned from one game.
let fourPCModeCache = null;   // {path, override, mode}
function fourPCMode() {
    // the user's override (panel: Mode) wins outright: a guess here is a wrong search
    const override = config && config.fourpc_mode;
    if (override === 'teams' || override === 'ffa') return override;
    // computed once per game (innerText forces a layout, and this runs per scrape); the override is
    // in the key, so switching back to Auto re-detects
    if (fourPCModeCache && fourPCModeCache.path === location.pathname
        && fourPCModeCache.override === override) return fourPCModeCache.mode;
    const mode = fourPCModeDetect();
    fourPCModeCache = {path: location.pathname, override, mode};
    return mode;
}

function fourPCModeDetect() {
    const seen = {};
    // 1. chess.com's mode chip, verified live: "1 | 7 | FFA" vs "2 | 10 Teams"
    const chip = document.querySelector('.game-details-type');
    seen.chip = chip ? (chip.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40) : null;
    if (seen.chip) {
        if (/\bFFA\b|free[\s-]?for[\s-]?all/i.test(seen.chip)) return fourPCModeLog('ffa', seen);
        if (/\bteams?\b/i.test(seen.chip)) return fourPCModeLog('teams', seen);
    }
    // 2. the URL (measured: it carries no mode today, so this can only confirm)
    seen.path = location.pathname + location.search;
    if (/\bffa\b|free-for-all|freeforall/i.test(seen.path)) return fourPCModeLog('ffa', seen);
    if (/\bteams?\b|team-battle/i.test(seen.path)) return fourPCModeLog('teams', seen);
    // 3. the whole page's text (`main` and the sidebar are empty on a real game page)
    const text = (document.body.innerText || '').slice(0, 6000);
    seen.ffaWord = /free[\s-]?for[\s-]?all|\bFFA\b/i.test(text);
    seen.teamWord = /\bteams?\b/i.test(text);
    if (seen.ffaWord && !seen.teamWord) return fourPCModeLog('ffa', seen);
    if (seen.teamWord && !seen.ffaWord) return fourPCModeLog('teams', seen);
    return fourPCModeLog('teams', seen);   // default: the mode Tetrarch can actually search
}

let fourPCModeLast = null;
function fourPCModeLog(mode, seen) {
    if (mode !== fourPCModeLast) {
        fourPCModeLast = mode;
        bgLogAlways('4PC mode', {mode, ...seen});
    }
    return mode;
}

// The position as canonical FEN4, byte-identical to Tetrarch's own: turn-dead-castleK-castleQ-points-
// halfmove[-{extra}]-board, board last (RULES.md 11.1), rank 14 first, empty runs as counts.
function scrapePosition4PC() {
    const geo = fourPCGeometry();
    if (!geo) return;                             // fourPCGeometry already said why
    const board = fourPCBoard(geo);
    if (!board) return fourPCFail('board mid-animation, retrying next poll');
    if (Object.keys(board).length < 4) {
        return fourPCFail(`only ${Object.keys(board).length} pieces mapped to squares`);
    }
    // Whose turn: the seat the board diff says just moved, else the move table's last filled column
    // (its INDEX, not a count: an eliminated seat's column stops filling, and `count % 4` drifted a
    // seat per round), then the next seat with a king. The table decides on every scrape, so one
    // unexplained diff cannot leave the turn a seat behind for good.
    const alive = (seat) => Object.values(board).some(p => p.seat === seat && p.type === 'K' && !p.dead);
    fourPCResetIfNavigated();
    const d = fourPCDiff(board, fourPCPrev);
    // only non-empty cells count: unplayed seat cells of the current round are rendered empty
    const cells = [...document.querySelectorAll('.moves-table-cell.moves-move')];
    let lastFilled = -1;
    for (let i = 0; i < cells.length; i++) if (cells[i].textContent.trim()) lastFilled = i;
    // The diff names the mover only on the first scrape of a new board (fourPCPrev advances then), so
    // that mover stands while the board AND the table are unchanged; a table change hands it back.
    let movedSeat = d?.moved && d.cleanPly ? d.moved.seat : null;
    const boardKey = Object.keys(board).sort().map(k => k + board[k].seat + board[k].type).join();
    if (movedSeat) fourPCLastMover = {seat: movedSeat, lastFilled, key: boardKey};
    else if (fourPCLastMover?.lastFilled === lastFilled && fourPCLastMover.key === boardKey) movedSeat = fourPCLastMover.seat;
    else fourPCLastMover = null;
    const turn = fourPCTurnFrom(lastFilled, movedSeat, alive);
    if (turn !== fourPCTurn) {
        bgLogAlways('4PC turn', {turn, lastFilled, cells: cells.length,
            diff: d && d.moved && d.moved.seat, dead: FOURPC_SEATS.filter(x => !alive(x)).join('') || 'none'});
    }
    fourPCTurn = turn;
    // a seat with no live king is out
    const dead = FOURPC_SEATS.map(seat => alive(seat) ? 0 : 1);
    // an empty move table is a fresh game (or a reset analysis board): the rights start from it again
    if (lastFilled < 0) fourPCCastleMem = null;
    const {short, long} = fourPCCastling(board);
    // Only a real change advances this. A second scrape of the same board lost the ep right.
    if (boardKey !== fourPCPrevKey) {
        fourPCEp = fourPCEnPassant(board, fourPCPrev, fourPCEp);
        fourPCPrev = board;
        fourPCPrevKey = boardKey;
    }
    const ep = fourPCEp;
    const ranks = [];
    for (let r = 14; r >= 1; r--) {
        const out = []; let run = 0;
        for (const f of FOURPC_FILES) {
            const p = board[f + r];
            if (p) { if (run) { out.push(String(run)); run = 0; } out.push(p.seat.toLowerCase() + p.type); }
            else run++;
        }
        if (run) out.push(String(run));
        ranks.push(out.join(','));
    }
    // the extra block is omitted when empty, never written as {} (RULES.md 11.1)
    const extra = ep.some(Boolean) ? `-{'enPassant':(${ep.map(e => `'${e}'`).join(',')})}` : '';
    return `4PC:${fourPCOurSeat(geo) || '?'}:${fourPCMode()}:${turn}-${dead.join(',')}-${short.join(',')}-${long.join(',')}-0,0,0,0-0${extra}-${ranks.join('/')}`;
}

// square -> viewport point (the coordinate map in reverse, so rotation needs no special case). Pass
// `geo` when you hold one: fourPCGeometry forces a layout (it ran 7x per three-arrow hint frame).
function fourPCSquareXY(sq, geo = fourPCGeometry()) {
    if (!geo) return null;
    const file = sq.replace(/\d+$/, ''), rank = parseInt(sq.match(/\d+$/)[0], 10);
    const colOf = (map, want) => Object.keys(map).find(k => String(map[k]) === String(want));
    const rIdx = colOf(geo.rankAt, rank), fIdx = colOf(geo.fileAt, file);
    if (rIdx == null || fIdx == null) return null;
    const col = geo.rankAxis === 'x' ? +rIdx : +fIdx;
    const row = geo.rankAxis === 'x' ? +fIdx : +rIdx;
    return {x: geo.rect.left + (col + 0.5) * geo.size, y: geo.rect.top + (row + 0.5) * geo.size};
}

// Which seat is OURS: chess.com seats you at the bottom, so ask which back row lies along it.
function fourPCOurSeat(geo = fourPCGeometry()) {
    if (!geo) return null;
    const bottom = 13;   // screen row 13 is the last rank of the board as drawn
    if (geo.fileAxis === 'y') {
        const f = geo.fileAt[bottom];
        if (f === 'n') return 'G';
        if (f === 'a') return 'B';
    } else {
        const r = geo.rankAt[bottom];
        if (r === 1) return 'R';
        if (r === 14) return 'Y';
    }
    return null;
}

// --- 4PC promotion picker -------------------------------------------------------------------
// chess.com's picker: queen, bishop on top, rook, knight below. Found by SHAPE (every class on that
// board is generated); if nothing matches, nothing is clicked and the piece is left to you.
// Confirmed for every seat in real games (2026-08-07): the picker is NOT rotated with the board.
const FOURPC_PROMO_ORDER = ['q', 'b', 'r', 'n'];
const FOURPC_PROMO_WAIT_MS = 1800;

// The promotion picker on chess.com's TheBoard, found by shape: a 2x2 grid of four similar children
// over the board. Shared by the 4PC lane and the 8x8 variants boards. `kids` are the four rects by piece:
// near the bottom edge the grid is mirrored, rook and knight on top (measured 22.12.2026), so the pieces'
// own data-piece decides, and the place only where a picker does not name them.
function findTheBoardPromoPicker(geo) {
    if (!geo) return null;
    const sq = geo.size;
    for (const el of document.querySelectorAll('div, dialog')) {
        // fewer than four children is out BEFORE the rect is read: getBoundingClientRect forces a
        // layout, polled at 40-120 ms for 1.5-1.8 s. A board-ancestor scope would be tighter.
        if (el.children.length < 4) continue;
        const r = el.getBoundingClientRect();
        // Roughly two squares wide and two to three tall, sitting over the board.
        if (r.width < sq * 1.4 || r.width > sq * 3.2) continue;
        if (r.height < sq * 1.4 || r.height > sq * 4) continue;
        if (r.right < geo.rect.left || r.left > geo.rect.right) continue;
        if (r.bottom < geo.rect.top || r.top > geo.rect.bottom) continue;
        // Four children of similar size laid out as two rows of two.
        const kids = [...el.children].map(c => ({c, r: c.getBoundingClientRect()}))
            .filter(k => k.r.width > sq * 0.4 && k.r.height > sq * 0.4);
        if (kids.length !== 4) continue;
        const tops = [...new Set(kids.map(k => Math.round(k.r.top)))];
        const lefts = [...new Set(kids.map(k => Math.round(k.r.left)))];
        if (tops.length !== 2 || lefts.length !== 2) continue;
        kids.sort((a, b) => (a.r.top - b.r.top) || (a.r.left - b.r.left));
        const named = {};
        for (const {c, r: at} of kids) {
            const p = c.getAttribute?.('data-piece') || c.querySelector?.('[data-piece]')?.getAttribute('data-piece');
            if (p) named[p.toLowerCase()] = at;
        }
        const byName = FOURPC_PROMO_ORDER.map(p => named[p]);
        return {el, kids: byName.every(Boolean) ? byName : kids.map(k => k.r)};
    }
    return null;
}

async function promote4PC(piece) {
    const want = String(piece || '').toLowerCase();
    const idx = FOURPC_PROMO_ORDER.indexOf(want);
    if (idx < 0) return;
    // poll against a REAL deadline: a hidden tab clamps timers to one a second
    const deadline = Date.now() + FOURPC_PROMO_WAIT_MS;
    let found = null;
    while (!found && Date.now() < deadline) {
        found = findTheBoardPromoPicker(fourPCGeometry());
        if (!found) await promiseTimeout(120);
    }
    if (!found) {
        dropMove({key: 'panel.msg.promo_by_hand', text: 'Promotion to {piece}: pick the piece on the board yourself.',
            vars: {piece: want}},
            'PROMOTION: no picker matched the expected shape', {piece: want});
        return false;   // left to you: the landing check must not click over your pick
    }
    const r = found.kids[idx];
    bgLogAlways('4PC promotion', {piece: want, idx,
        x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)});
    await simulateClickSquare(r, 0.8, 220);
}

// Play a 4PC move: simulateMove is 8x8 to its bones, so only the square->rect step differs here.
function simulateMove4PC(move, think = null, sessionGen = undefined) {
    // a superseded session clicks nothing more, checked at every click boundary
    const superseded = () => sessionGen !== undefined && sessionGen !== moveGen;
    const m = new RegExp(`^(${SQ4})(${SQ4})([qrbnQRBN]?)$`).exec(move ?? '');
    if (!m) {
        dropMove({key: 'panel.msg.move_not_understood', text: 'The engine returned a move this board does not understand.'},
            'DROPPED: invalid 4PC move', {move});
        return Promise.resolve();
    }
    // measured per click: the first click of a game raises the debugger infobar, which shrinks the viewport
    const rectOf = (sq) => {
        const geo = fourPCGeometry();
        const pt = geo && fourPCSquareXY(sq, geo);
        return pt ? new DOMRect(pt.x - geo.size / 2, pt.y - geo.size / 2, geo.size, geo.size) : null;
    };
    if (!rectOf(m[1]) || !rectOf(m[2])) {
        dropMove({key: 'panel.msg.square_not_found', text: 'Could not find that square on the board. Is it fully visible?'},
            'DROPPED: 4PC move has no on-screen square', {move});
        if (!fourPCGeometry()) noBoardRepush();   // the board itself is gone for now, not just a square
        return Promise.resolve();
    }
    return (async () => {
        await warmClicker();
        await promiseTimeout(think != null ? think : config.think_time + Math.random() * (config.think_variance ?? config.think_time));
        const total = config.move_time + Math.random() * (config.move_variance ?? config.move_time);
        // held back before the FROM-click only: once the piece is picked up, the pair is finished
        let pickedUp = false;
        // `to`: carried there with the button down, one gesture instead of two clicks
        const click = async (sq, travel, to = null) => {
            if (superseded()) {
                bgLogAlways('4PC move superseded: click abandoned', {move, sq, sessionGen, moveGen});
                return false;
            }
            if (!pickedUp) {
                // the board again: a move you played yourself during the think starts no new search here
                if (!boardStillMatchesAnalysis(null)) {
                    dropMove({key: 'panel.msg.board_moved_on', text: 'The board moved on while it was thinking: re-analysing.'},
                        'DROPPED: 4PC board moved on during the think delay', {move, sq});
                    repushAsResume(pushWhenSettled);
                    return false;
                }
                // Autoplay switched off, or the tab left
                const held = moveHeldBack();
                if (held) {
                    bgLogAlways('4PC move held back after the think', {move, sq, held});
                    if (held === 'hidden') deferredWhileHidden = true;   // resumeIfDeferred re-issues it
                    if (held === 'over') { sayGameOver(); recheckOverLater(); }
                    return false;
                }
            }
            const r = rectOf(sq), dest = to && rectOf(to);
            if (!r || (to && !dest)) {   // the panel dedupes the unchanged board, so without a new push our turn sat for good
                bgLogAlways('4PC square vanished mid-move: asking again', {move, sq});
                noBoardRepush();
                return false;
            }
            bgLogAlways('4PC click', {sq, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
                                size: Math.round(r.width), vh: window.innerHeight});
            await (dest ? simulateDragSquares(r, dest, 0.8, travel) : simulateClickSquare(r, 0.8, travel));
            pickedUp = true;
            return true;
        };
        const pieceOn = (sq) => { const g = fourPCGeometry(); const b = g && fourPCBoard(g); return b ? JSON.stringify(b[sq] || null) : undefined; };
        const was = pieceOn(m[1]);
        // a capture is dragged, as on the 8x8 variants boards (variantsPieceOn): it is the same board
        if (![undefined, 'null'].includes(pieceOn(m[2]))) {
            if (await click(m[1], Math.max(total, DRAG_MIN_MS), m[2]) === false) return;
        } else {
            if (await click(m[1], total * 0.25) === false) return;
            if (await click(m[2], total * 0.75) === false) return;
        }
        if (m[3] && !superseded() && await promote4PC(m[3]) === false) return;
        // LANDED = the piece left its square. Unchecked, one lost click left our turn sitting for good: the
        // panel dedupes the unchanged FEN4, and a resume push is what lifts that.
        // With no settled read before the click, only an empty square says it left.
        const left = (now) => now !== undefined && (was === undefined ? now === 'null' : now !== was);
        for (const deadline = Date.now() + FOURPC_LAND_MS; Date.now() < deadline; ) {
            await promiseTimeout(100);
            if (left(pieceOn(m[1]))) { fourPCLandMiss = {key: null, n: 0}; return; }
        }
        if (superseded()) return;
        // At most FOURPC_LAND_RETRIES re-pushes for one move on one board: a move the site keeps refusing
        // would otherwise be searched and clicked again every few seconds for good.
        const key = `${move}|${lastPushKey}`;
        fourPCLandMiss = {key, n: fourPCLandMiss.key === key ? fourPCLandMiss.n + 1 : 1};
        if (fourPCLandMiss.n > FOURPC_LAND_RETRIES) {
            console.warn(`Mephisto: 4PC move '${move}' did not land after ${FOURPC_LAND_RETRIES} retries -- leaving it to you`);
            return;
        }
        console.warn(`Mephisto: 4PC move '${move}' did not land within ${FOURPC_LAND_MS}ms -- asking again`);
        bgLogAlways('4PC move did not land: re-pushing', {move, n: fourPCLandMiss.n});
        repushAsResume();
    })();
}
// 2 s: a 4PC move animates in ~200 ms; past this the click was lost
const FOURPC_LAND_MS = 2000;
const FOURPC_LAND_RETRIES = 2;
let fourPCLandMiss = {key: null, n: 0};

// the probe's SAN move list, through the same 'fen***' path as lichess and chess.com
function scrapePositionTT() {
    const st = ttQuery();
    if (!st || !st.fen) return; // no active game on this page
    let res = '***ttfen***';
    for (const m of st.moves) res += m.san + '*****';
    return res.replace(/[^\w-+=#*@&]/g, '');
}

// ChessBase Tactics: the position comes from cb-probe.js (see onProbeAnnounce); cbQuery fires a query
// on the captured channel and reads the synchronous answer.
function cbQuery() {
    if (cbSid) { try { document.dispatchEvent(new CustomEvent(cbSid + 'q')); } catch (e) { /* stale */ } }
    return cbFen();
}

// {fen, geo}, or a bare FEN from an older probe still in the page after an update
function cbFen() {
    if (cbState && typeof cbState === 'object') return cbState.fen || null;
    return cbState || null;
}

// the board's rectangle in CSS pixels, from ChessBase's own model: {x, y, size, flipped, dragOnly} or null
function cbGeometry() {
    if (!cbState || typeof cbState !== 'object') return null;
    const g = cbState.geo;
    return g?.size > 0 ? g : null;
}

// the FEN shipped WHOLE (no sanitizer): puzzles start from arbitrary positions
function scrapePositionCB() {
    const fen = cbQuery();
    return (fen) ? '***cbfen***' + fen : undefined;
}

// Clocks: both players' remaining time and the increment, with every push, for Clock Mode; missing
// or unparsable clocks yield null fields.

function parseClockText(txt) {
    // "1:23:45(.6)" / "2:41" / "0:45.3" / "45.3" -> seconds
    const m = (txt || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:[.,]\d+)?)$|^(\d+(?:[.,]\d+)?)$/);
    if (!m) return null;
    if (m[4] != null) return parseFloat(m[4].replace(',', '.'));
    const h = m[1] ? parseInt(m[1]) : 0;
    return h * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3].replace(',', '.'));
}

// chess.com put a build hash on its button classes on 18.12.2026 (see CC_PRIMARY). Were the clock's next,
// Clock Mode, Mirror Time and the flag guard would all stop without a word, so a hashed clock class counts
// too. Only after every exact one failed, and only when the element's whole text is a clock ("2:41", "9.5";
// a bare "10" may be anything) and no other one in that player's box says something else.
function chesscomHashedClock(container) {
    const box = document.querySelector(container);
    if (!box) return null;
    for (const cls of ['clock-component', 'move-time-content', 'move-time-time']) {
        const texts = new Set([...box.querySelectorAll(`[class*="${cls}"]`)].map(el => (el.textContent || '').trim())
            .filter(t => /[:.,]/.test(t) && parseClockText(t) != null));
        if (texts.size) return texts.size === 1 ? [...texts][0] : null;
    }
    return null;
}

function timeControlText() {
    return document.querySelector(site === 'lichess' ? '.game__meta .setup'
        : '.time-control-component, .game-time-control')?.textContent || '';
}

// Copy Diagnostics: a timed game whose clocks cannot be read (a renamed class) looks like an untimed one
// everywhere else, so the page's time control text is named beside it.
function clockStatus() {
    try {
        const c = scrapeClocks();
        return c ? `clocks=${c.mine ?? '?'}/${c.theirs ?? '?'}`
            : `clocks=none (time control text: ${tcBaseSeconds(timeControlText()) != null ? 'yes' : 'no'})`;
    } catch (e) { return 'clocks=threw'; }
}

function scrapeClocks() {
    if (site === 'taketaketake') { // exact server clocks (ms) from the probe, no DOM parsing
        const st = ttQuery();
        if (!st || st.whiteClockMs == null || st.blackClockMs == null) return null;
        const black = (st.myColor === 'black');
        return {
            mine: (black ? st.blackClockMs : st.whiteClockMs) / 1000,
            theirs: (black ? st.whiteClockMs : st.blackClockMs) / 1000,
            increment: st.increment,
        };
    }
    let mineTxt = null, theirsTxt = null, tcText = '';
    if (site === 'lichess') {
        mineTxt = document.querySelector('.rclock-bottom .time')?.textContent;
        theirsTxt = document.querySelector('.rclock-top .time')?.textContent;
        tcText = timeControlText();
    } else if (isChesscomVariants()) {
        mineTxt = document.querySelector('.playerbox-bottom .clock-component')?.textContent
            || chesscomHashedClock('.playerbox-bottom');
        theirsTxt = document.querySelector('.playerbox-top .clock-component')?.textContent
            || chesscomHashedClock('.playerbox-top');
    } else if (site === 'chesscom') {
        // live games use `.clock-component`; Play Bots reuses `.move-time` as the running clock
        const clockIn = (container) => {
            const c = document.querySelector(container);
            if (!c) return null;
            const el = c.querySelector('.clock-component')
                || c.querySelector('.move-time-content') || c.querySelector('.move-time-time');
            return el ? el.textContent : null;
        };
        mineTxt = clockIn('.board-layout-bottom') || clockIn('#board-layout-player-bottom')
            || document.querySelector('.clock-bottom')?.textContent
            || chesscomHashedClock('.board-layout-bottom') || chesscomHashedClock('#board-layout-player-bottom');
        theirsTxt = clockIn('.board-layout-top') || clockIn('#board-layout-player-top')
            || document.querySelector('.clock-top')?.textContent
            || chesscomHashedClock('.board-layout-top') || chesscomHashedClock('#board-layout-player-top');
        tcText = timeControlText();
    }
    if (boardFlippedFromSide()) [mineTxt, theirsTxt] = [theirsTxt, mineTxt];
    const mine = parseClockText(mineTxt), theirs = parseClockText(theirsTxt);
    if (mine == null && theirs == null) return null;
    // the increment: lichess "3+2" / "½+0 • Rated", chess.com "3 | 2" (a pipe)
    const inc = tcText.match(/[\d½¼¾]+\s*[+|]\s*(\d+)/);   // ¾+N is a real lichess time control
    return {mine, theirs, increment: inc ? parseInt(inc[1]) : null, base: tcBaseSeconds(tcText)};
}

// The base time in seconds, or null: lichess "5+3", "½+0", "1½+1"; chess.com "3 | 2", "10 min",
// "30 sec". Humanize's clock tables key on the clock left as a share of it.
function tcBaseSeconds(text) {
    const t = String(text || '');
    const sec = t.match(/(\d+)\s*sec/i);
    if (sec) return parseInt(sec[1]);
    // a decimal minute count too: lichess writes a 90 s base as "1.5"
    const m = t.match(/(\d+(?:\.\d+)?)?([½¼¾]?)\s*(?:[+|]|min\b)/);
    if (!m || (!m[1] && !m[2])) return null;
    const v = (m[1] ? parseFloat(m[1]) : 0) + ({'½': 0.5, '¼': 0.25, '¾': 0.75}[m[2]] || 0);
    return v > 0 ? Math.round(v * 60) : null;
}

let movingWatchdog = null;

// When `moving` began and its budget: in a background tab the watchdog timer can be throttled to
// one a minute, and `moving` blocks every move meanwhile, so the next automove breaks a stale latch.
let movingSince = 0;
let movingBudget = 0;
let movingSpeculative = false; // the in-flight session is a blind premove, not a real move
let moveTiming = null;          // the paced think/move timing of the latest automove (fresh_timing)
let moveGen = 0;               // identifies a session, so a superseded one can't clear its successor

// set and cleared explicitly, never toggled: the watchdog and the move's `.finally` can both fire
function beginMoving(thinkMs = null, speculative = false) {
    moving = true;
    // a blind premove (verify=false) is speculative and must never outrank a real move
    movingSpeculative = !!speculative;
    movingSince = Date.now();
    // With no explicit think the move still waits one: budget the largest draw of think_time +
    // think_variance (uncapped; Human Move Times draws well past 15 s), plus the largest click budget
    // (move_time + variance at Fitts' 1.6 ceiling).
    const num = (v) => Number(v) || 0;
    const think = (thinkMs != null) ? num(thinkMs) : num(config?.think_time) + num(config?.think_variance ?? config?.think_time);
    movingBudget = think + (num(config?.move_time) + num(config?.move_variance ?? config?.move_time)) * 1.6 + 15000;
    // safety net for a move that never resolves; the grace sits ON TOP of this move's own budget
    clearTimeout(movingWatchdog);
    const gen = ++moveGen;
    movingWatchdog = setTimeout(() => endMoving(gen), movingBudget);
    return gen;
}

function endMoving(gen) {
    // a superseded session finishing late must not clear its successor's guard
    if (gen !== undefined && gen !== moveGen) return;
    clearTimeout(movingWatchdog);
    moving = false;
    movingSpeculative = false;
    movingSince = 0;
    schedulePush(); // catch up: board mutations during the automove were suppressed
}

// ASK THE PANEL, AND KEEP ASKING. The panel is a sibling content script (runtime messaging cannot
// reach it) and is often built after us; without config every scrape yields 'no' silently.
// With no panel in this page the ask is a runtime message, and every site's every page sent the worker 25
// of them. The first always goes out: popup.html opened as a tab answers it when a page reloads. The rest
// go out only where one can be answered later, in toolbar-popup mode; any panel that starts pushes its
// settings itself. The mode is read at each try, so a change of Panel Style counts at once.
const CONFIG_RETRY_MS = 400;
const CONFIG_RETRY_MAX = 25;   // ~10s, then stop: this tab has no panel, which is normal and fine
let configTries = 0;

function pullConfig() {
    if (config) return;                       // answered: pushConfig set it
    if (configTries === 0 || self.MephistoPanel?.isBooted?.() || MephistoConfig.get('ui_mode') === 'popup') {
        sendToPanel({pullConfig: true});
    }
    if (++configTries >= CONFIG_RETRY_MAX) return;
    setTimeout(pullConfig, CONFIG_RETRY_MS);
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

// --- Auto-advance chess.com puzzles ---------------------------------------------------------------
// When a puzzle ends (solved or failed), the control row under the board gains one PRIMARY button,
// Next Puzzle; mid-puzzle it holds a secondary Hint. Opt-in, and only with Puzzle Mode and Autoplay
// on. Only the two verified pages: Rush, Streak and Battle advance themselves, and lessons and the
// daily puzzle have their own end UI.
const PUZZLE_NEXT_PATHS = ['/puzzles/rated', '/puzzles/learning'];
const PUZZLE_NEXT_SEL = '.primary-control-buttons-component';
// chess.com's primary button: since 12.2026 its classes carry a build hash (cc-button-primary_08ae8e4), so
// the plain class matched nothing and Auto-Next never found Next Puzzle. Both forms, the hash never spelled.
const CC_PRIMARY = ['.cc-button-primary', '[class*="cc-button-primary_"]'];
// so you still see whether you got it right; fixed (an old saved Auto-Next Delay is ignored)
const PUZZLE_NEXT_DELAY_MS = 300;

function puzzleNextDelayMs() { return PUZZLE_NEXT_DELAY_MS; }
// The button is re-created per puzzle, so remembering the ELEMENT stops a double click (which skips a puzzle).
let puzzleNextClicked = null;
let puzzleNextTimer = null;
// ...but a click that was lost (a CDP click expired in a covered window resolves quietly) left that same
// button latched for good: the run sat on a solved puzzle. Still there this long after our click, it is
// pressed again. 6 s: well past a slow next-puzzle load, which removes or disables the button first.
// At most PUZZLE_NEXT_REPRESSES times per button: ChessBase keeps the same button, so a click that DID
// take before a load slower than that would skip a position on every press.
const PUZZLE_NEXT_REARM_MS = 6000;
const PUZZLE_NEXT_REPRESSES = 2;
let puzzleNextClickedAt = 0;
let puzzleNextRepressed = 0;
const puzzleNextLatched = (b) => b === puzzleNextClicked
    && (Date.now() - puzzleNextClickedAt < PUZZLE_NEXT_REARM_MS || puzzleNextRepressed >= PUZZLE_NEXT_REPRESSES);

// Lichess Training: the feedback box turns `.after` with "Continue training" (classes, not labels).
// Storm, Racer and Streak advance on their own. A wrong move turns it `.fail` and waits for a retry
// the panel never makes, so "View the solution" ends it.
const LICHESS_TRAINING_RE = /^\/training(\/[\w-]+)?$/;
const shown = (el) => !!el && !el.disabled && !!(el.offsetWidth || el.offsetHeight);

function lichessTrainingButton() {
    if (site !== 'lichess' || !LICHESS_TRAINING_RE.test(location.pathname.replace(/\/+$/, ''))) return null;
    const next = document.querySelector('.puzzle__feedback.after button.continue');
    if (shown(next)) return next;
    const giveUp = [...document.querySelectorAll('.puzzle__feedback.fail .view_solution button')].pop();
    return shown(giveUp) ? giveUp : null;
}

// ChessBase Tactics, Solve only (Sprint plays on): the status box `#tpiPosmsg` turns `.PosFinished`;
// "Next Position" is the ribbon button with the site's command id 2 (1 Flip, 3 Take Back, 4 Make Move).
const CHESSBASE_SOLVE_RE = /^\/[a-z]{2}\/solve$/i;

function chessbaseSolveButton() {
    if (site !== 'chessbase' || !CHESSBASE_SOLVE_RE.test(location.pathname.replace(/\/+$/, ''))) return null;
    if (!document.querySelector('#tpiPosmsg.PosFinished')) return null;
    const next = document.querySelector('.ribbonBtnTextR[id="2"]');
    return shown(next) ? next : null;
}

function puzzleNextButton() {
    if (site === 'lichess') return lichessTrainingButton();
    if (site === 'chessbase') return chessbaseSolveButton();
    if (site !== 'chesscom') return null;
    const path = location.pathname.replace(/\/+$/, '');   // a trailing slash is the same page
    if (!PUZZLE_NEXT_PATHS.includes(path)) return null;
    const btn = document.querySelector(PUZZLE_NEXT_SEL)?.querySelector(CC_PRIMARY.map(c => 'button' + c).join(', '));
    return shown(btn) ? btn : null;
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

function maybeAdvancePuzzle() {
    const autoNextOn = () => panelRunning() && config?.puzzle_auto_next && config.puzzle_mode && config.autoplay;
    if (!autoNextOn()) return;
    if (heldWhileAway()) return;   // nothing latched: advanceOnReturn looks again
    const btn = puzzleNextButton();
    if (!btn) {
        // a new puzzle is live: re-arm. ChessBase keeps the SAME button, so there the end state going
        // away is the re-arm; elsewhere the button's removal is.
        if (puzzleNextClicked && (!document.contains(puzzleNextClicked) || site === 'chessbase')) puzzleNextClicked = null;
        return;
    }
    if (puzzleNextLatched(btn) || puzzleNextTimer) return;
    puzzleNextTimer = setTimeout(() => {
        puzzleNextTimer = null;
            // re-read everything: the page, or you, may have moved on
        const now = puzzleNextButton();
        if (!now || puzzleNextLatched(now)) return;
        if (!autoNextOn()) return;
        if (heldWhileAway()) return;   // tabbed away during the wait
        const again = now === puzzleNextClicked;
        puzzleNextRepressed = again ? puzzleNextRepressed + 1 : 0;
        puzzleNextClicked = now;
        puzzleNextClickedAt = Date.now();
        bgLogAlways(again ? 'puzzle: the Next click did not take -- pressing it again' : 'puzzle: advancing to the next one',
                    {label: now.getAttribute('aria-label') || ''});
        // a still page sends no push to look again: this does
        setTimeout(() => { try { maybeAdvancePuzzle(); } catch (e) { /* never break the page */ } }, PUZZLE_NEXT_REARM_MS + 100);
            // A TRUSTED click through the move path (`click()` is isTrusted false with no pointer
            // events). No untrusted fallback: on failure the button is re-armed for the next push.
        Promise.resolve(simulateClickSquare(now.getBoundingClientRect(), 0.6, 220)).catch(() => {
            if (puzzleNextClicked === now) puzzleNextClicked = null;
        });
    }, puzzleNextDelayMs());
}

// Debounce: one scrape 30ms after the FIRST mutation of a burst; at most ~33/s during a long burst.
function schedulePush() {
    if (pushDebounce) return;
    pushDebounce = setTimeout(() => {
        pushDebounce = null;
        // a new burst gets a fresh retry budget: one spent streak (an SPA navigation with no board)
        // otherwise left every later animated move to the 1 s poll
        noScrapeRetries = 0;
        pushPosition();
        // the control row swapping is a mutation too: look for the Next button
        try { maybeAdvancePuzzle(); } catch (e) { /* never let this break a scrape */ }
    }, 30);
}

// A rejected scrape ('no') is usually mid-animation (~200ms on chess.com): retry quickly and boundedly
// instead of waiting up to a second for the fallback poll.
const NO_SCRAPE_RETRY_MS = 40;
const NO_SCRAPE_MAX_RETRIES = 10; // 10 x 40ms = 400ms, then let the fallback poll take over
// ...except a stuck animation: it scrapes only once ANIM_STALL_MS have passed, which the 400ms chain
// never reaches, so one last retry lands just past that threshold instead of up to 1 s later.
const NO_SCRAPE_STALL_PAD_MS = 10;
let noScrapeRetries = 0;

// Scrape watchdog: a page that mutates continuously turns scrapes into a loop that pins the main
// thread. Over sixty a second is never a game: stop for a cooldown (the 1 Hz fallback poll keeps the
// panel alive) and report it, so at most one report per cooldown.
const SCRAPE_BURST_MAX = 60;      // per second; real play peaks in the low single digits
const SCRAPE_COOLDOWN_MS = 2000;
let scrapeTimes = [];
let scrapeThrottledUntil = 0;

function scrapeStorming() {
    const now = Date.now();
    if (now < scrapeThrottledUntil) return true;
    scrapeTimes = scrapeTimes.filter(t => now - t < 1000);
    scrapeTimes.push(now);
    if (scrapeTimes.length <= SCRAPE_BURST_MAX) return false;
    scrapeThrottledUntil = now + SCRAPE_COOLDOWN_MS;
    scrapeTimes = [];   // a clock set back would keep these "future" times and trip after every cooldown
    // the route shape, never the raw path (it is the game id, and the trace ring goes into reports)
    bgLogAlways('THROTTLED: scrape storm', {rate: `>${SCRAPE_BURST_MAX}/s`,
        cooldownMs: SCRAPE_COOLDOWN_MS, site,
        path: typeof diagnostics_path_shape === 'function' ? diagnostics_path_shape(location.pathname) : '<path>'});
    return true;
}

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
function pushPosition() {
    if (!config) return;           // no config yet -> can't scrape
    if (scrapeStorming()) return;  // see the watchdog above
    const t0 = performance.now();
    const res = tryScrapePosition();
    scrapeCount++;
    scrapeMs += performance.now() - t0;
    if (res === 'no') {            // transient (animating, no board): never push, never dedupe
        const stallWait = animStallSince ? animStallSince + ANIM_STALL_MS + NO_SCRAPE_STALL_PAD_MS - Date.now() : 0;
        const retry = noScrapeRetries < NO_SCRAPE_MAX_RETRIES || (noScrapeRetries === NO_SCRAPE_MAX_RETRIES && stallWait > 0);
        bgLog('scrape returned nothing', {why: lastScrapeFail, retry: noScrapeRetries,
            giveUp: !retry, build: MEPHISTO_BUILD});
        if (retry) {
            const wait = noScrapeRetries < NO_SCRAPE_MAX_RETRIES ? NO_SCRAPE_RETRY_MS : stallWait;
            noScrapeRetries++;
            // reuse pushDebounce so a mutation mid-retry folds into this chain; it looks for the Next
            // button too, since a puzzle's end often lands while our last move is still animating
            pushDebounce = setTimeout(() => {
                pushDebounce = null;
                pushPosition();
                try { maybeAdvancePuzzle(); } catch (e) { /* never let this break a scrape */ }
            }, wait);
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
            sendToPanel({ dom: res, orient, mine: playerColor(), clocks: scrapeClocks(), fenresponse: true, displayOnly: true });
            return;
        }
        lastPushKey = key;
        const resume = resumePush;
        resumePush = false; // one-shot
        // the opponent's name only while Opponent Prep is on; the lookup is the worker's (oppPrepLookup)
        sendToPanel({ dom: res, orient, mine: playerColor(), clocks: scrapeClocks(), fenresponse: true, resume,
                      opponent: config.opp_prep ? opponentUsername() : null,
                      oppRating: config.engine === 'maia2' ? opponentRating() : null });
        // every new position asks too: chess.com starts the next game with no config push
        maybeCheckStreamer();
    } catch (e) { /* orphaned content script */ }
}

// The live-game move list is an `<app>` holding <z7yx> moves: under `.col1-moves` in real-time games,
// directly under `<i5d>` in correspondence games; in the wide layout, the move box's list.
function getLichessMovesApp() {
    return document.querySelector('.col1-moves app') || document.querySelector('i5d app') || lichessMoveBoxList();
}

// lichess renames the wide layout's tags now and then (rm6 > l4x > kwdb, then r7lv > dv2x > aux8 by
// 07.12.2026) but not the box's back/forward buttons (button.fbt[data-ply]): the list is the box's child
// that holds no buttons. Without it the first 5 plies had no list (the structural fallback wants 6), so a
// played move read as not registered and the scrape lost the side to move: 15 s games flagged after 1.e4.
function lichessMoveBoxList() {
    const bar = document.querySelector('.round__app button.fbt[data-ply]')?.parentElement;
    const box = bar?.parentElement;
    if (!box?.parentElement?.classList.contains('round__app')) return null;
    const lists = Array.from(box.children).filter(c => c !== bar && !c.querySelector('button'));
    // at move 0 the list is there but empty; any other move-less child is not a list, and claiming it
    // would switch off the structural fallback (getMoveRecords asks it only when no list is known)
    return lists.find(c => Array.from(c.children).some(hasSanText))
        || (lists.length === 1 && !lists[0].children.length ? lists[0] : null);
}

function getSelectedMoveRecord() {
    if (site === 'chesscom') {
        return document.querySelector('.node .selected') // vs player + computer (new)
            || document.querySelector('.move-node-highlighted .move-text-component') // vs player + computer (old)
            || document.querySelector('.move-node.selected .move-text'); // analysis
    }
    if (site === 'lichess') {
        return getLichessMovesApp()?.querySelector('.a1t') // live game (real-time + correspondence)
            || document.querySelector('kwdb.a1t') // live game (older lichess DOM)
            || document.querySelector('.tview2 move.active') // analysis / puzzle / finished game
            || document.querySelector('move.active');
    }
}

// A real SAN has a destination square or is castling (a drop like P@e4 too). Not move numbers, the
// result line, placeholders, or lichess's `<move class="empty">` for White's skipped half-move.
function hasSanText(el) {
    // the <san> child where lichess has one: the node also holds a number, a glyph or an eval
    const t = (el.querySelector?.('san') || el).textContent.trim();
    return /[a-h][1-8]/.test(t) || /^O-O(-O)?[+#]?$/.test(t);
}

// The analysis tree is a tree: `.tview2 move` in document order mixes in sidelines. Every node carries
// its path `p` (two characters per ply), so the line to the ACTIVE node is the nodes whose path
// prefixes its own. [] at the root (no active move) on /analysis, a study or a broadcast; null when
// there is no tree, and on a finished game or a puzzle page, which mark no node at the end of the line.
function lichessTreePath() {
    const tree = document.querySelector('.tview2');
    if (!tree) return null;
    const nodes = Array.from(tree.querySelectorAll('move[p]')).filter(hasSanText);
    if (!nodes.length) return null;
    const active = tree.querySelector('move.active[p]');
    if (!active) return /^\/(analysis|study|broadcast)(\/|$)/.test(location.pathname) ? [] : null;
    const byPath = new Map(nodes.map(m => [m.getAttribute('p'), m]));
    const path = active.getAttribute('p'), out = [];
    for (let i = 2; i <= path.length; i += 2) {
        const m = byPath.get(path.slice(0, i));
        if (!m) return null;   // a collapsed or unrendered ancestor: not a path we can replay
        out.push(m);
    }
    return out;
}

function getMoveRecords() {
    let moves;
    if (site === 'taketaketake') return ttQuery()?.moves || []; // move-count verification reads .length
    if (isChesscomVariants()) {
        // one cell per ply; real moves only (no placeholders or result markers)
        return Array.from(document.querySelectorAll('.moves-table-cell.moves-move')).filter(hasSanText);
    }
    if (site === 'chesscom') {  // wc-chess-board
        // vs player + computer (new), the same (old), analysis
        for (const sel of ['.node', '.move-text-component', '.move-text']) {
            moves = document.querySelectorAll(sel);
            if (moves.length) break;
        }
    } else if (site === 'lichess') { // cg-board
        const liveMoves = getLichessMovesApp(); // live game (real-time + correspondence)
        if (liveMoves) {
            // real moves only: drops move numbers and the game-result line
            moves = Array.from(liveMoves.children).filter(hasSanText);
        } else {
            moves = document.querySelectorAll('kwdb'); // live game (older lichess DOM)
            if (moves.length === 0) {
                // filtered too: a black-to-move analysis board has an empty placeholder move
                moves = lichessTreePath() || Array.from(document.querySelectorAll('.tview2 move')).filter(hasSanText);
            }
        }
    }
    // Every known selector came up empty: read the moves off the re-anchored container, but ONLY when
    // the move list itself is missing. An empty list is normal (move 0, a puzzle), and scanning then
    // adopted lichess's engine PV as if it had been played.
    if (!moves?.length && !knownMoveContainer() && (site === 'lichess' || site === 'chesscom')) {
        const recovered = recoverMoveContainer();
        if (recovered) moves = sanChildren(recovered);
    }
    return moves;
}

// --- Auto-recover from a site DOM change ------------------------------------------------------
// Sites re-obfuscate move-list tags (lichess went kwdb -> z7yx), and a live game then silently fell
// to the piece scrape, losing castling, en passant and repetition. Last resort only: the element
// with the most SAN-looking leaf children.
const SAN_TEXT = /^(?:[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|O-O(?:-O)?)[+#]?$/;
const RECOVER_MIN_MOVES = 6; // a real game's list -- not a stray "e4" in prose or a 2-move puzzle
// Containers that hold ENGINE OUTPUT rather than played moves. Excluded from the structural scan.
const ENGINE_LINE_SEL = '.pv, .ceval, .analyse__ceval, .engine, [class*="pv-"]';
let recoveredMoves = null;   // cached container the scan found
let lastRecoverScan = 0;     // throttle: don't rescan the whole DOM on every poll

function sanChildren(el) {
    return el ? Array.from(el.children).filter(c => SAN_TEXT.test(c.textContent.trim())) : [];
}

function recoverMoveContainer() {
    // chess.com puzzle pages have no move list by design: skip the full-DOM walk there
    if (site === 'chesscom' && isPuzzlePage()) return null;
    // still good? keep it -- this is the common path once we've re-anchored
    if (recoveredMoves?.isConnected && sanChildren(recoveredMoves).length >= RECOVER_MIN_MOVES) {
        return recoveredMoves;
    }
    const now = Date.now();
    if (now - lastRecoverScan < 2000) return null; // a page with genuinely no move list (puzzles)
    lastRecoverScan = now;
    const counts = new Map();
    for (const el of document.querySelectorAll('body *')) {
        if (el.children.length) continue; // the SAN sits on a leaf
        const t = el.textContent.trim();
        if (!t || t.length > 8 || !SAN_TEXT.test(t)) continue;
        // an engine's proposed line is SAN too (lichess: div.pv / span.pv-san under .ceval)
        if (el.closest(ENGINE_LINE_SEL)) continue;
        const p = el.parentElement;
        if (p) counts.set(p, (counts.get(p) || 0) + 1);
    }
    let best = null, most = 0;
    for (const [el, n] of counts) if (n > most) { best = el; most = n; }
    if (most < RECOVER_MIN_MOVES) return (recoveredMoves = null);
    if (best !== recoveredMoves) {
        console.warn(`Mephisto: move-list selectors matched nothing - re-anchored on <${best.tagName.toLowerCase()}>`
            + ` holding ${most} moves. The site's DOM has probably changed.`);
    }
    return (recoveredMoves = best);
}

// the site's own selectors, with no structural fallback (getMoveContainer adds it)
function knownMoveContainer() {
    if (site === 'taketaketake') return getBoard(); // unused on this site (scrapePositionTT bypasses the DOM paths)
    if (isChesscomVariants()) return document.querySelector('.moves-moves-list');
    if (site === 'chesscom') return document.querySelector('wc-simple-move-list');
    if (site === 'lichess') {
        return getLichessMovesApp() // live game (real-time + correspondence)
            || document.querySelector('l4x') // live game (older lichess DOM)
            || document.querySelector('.tview2'); // analysis / puzzle / training
    }
    return undefined;
}

function getMoveContainer() {
    // try the structural re-anchor before a live game falls through to the puzzle path
    const known = knownMoveContainer();
    if (known) return known;
    if (site === 'lichess' || site === 'chesscom') return recoverMoveContainer();
    return undefined;
}

// chess.com draws a right-click square mark as a `.highlight` too, same data-test-type, and can put
// it BEFORE the last-move pair: the turn and the ep token were read off a marked square. Measured
// 17.12.2026 on /analysis: marks are these four colours (plain, Shift, Ctrl, Alt) at opacity 0.8;
// the last move is the board theme's colour at 0.5. A mark needs BOTH: a theme may colour its last
// move like a mark (none of chess.com's built-in themes does, but a theme-asset board takes any colour
// from a CSS variable), and dropping a real last-move square loses the turn and ep reads.
const CHESSCOM_MARK_COLORS = new Set(['rgb(235, 97, 80)', 'rgb(172, 206, 89)', 'rgb(255, 170, 0)', 'rgb(82, 176, 220)']);
const CHESSCOM_MARK_OPACITY = '0.8';
const isChesscomMark = (ht) => CHESSCOM_MARK_COLORS.has(ht.style?.backgroundColor) && ht.style?.opacity === CHESSCOM_MARK_OPACITY;

// The chess.com root that holds the last-move highlights and pieces: the board, so a second board
// on the page cannot lend its own; the variants board keeps the document-wide read it always had.
function chesscomHighlightScope() {
    return (!isChesscomVariants() && getBoard()) || document;
}

function getLastMoveHighlights() {
    // An unreadable highlight pair is an ANSWER, "no last move readable": every half-mounted state
    // returns [] (a throw here also swallowed the torn-read guards in one caller's catch).
    let fromSquare, toSquare;
    if (site === 'chesscom') {
        const board = getBoard();
        if (!board) return [];
        const scope = chesscomHighlightScope();
        let highlights = Array.from(scope.querySelectorAll('.highlight'))
            .filter(ht => !isChesscomMark(ht));
        if (highlights.length === 3) {
            // three highlights: one is a user action (a dragged piece, or a clicked and released one)
            const held = board.querySelector('.piece.dragging') || board.querySelector('.hover-square');
            const heldSquareId = held?.className.match('square-[0-9][0-9]')?.[0];
            if (heldSquareId) highlights = highlights.filter(ht => !ht.classList.contains(heldSquareId));
        }
        [fromSquare, toSquare] = [highlights[0], highlights[1]];
        if (!fromSquare || !toSquare) return [];
        const toPiece = scope.querySelector(`.piece.${toSquare.classList[1]}`);
        if (!toPiece) [fromSquare, toSquare] = [toSquare, fromSquare];
    } else if (site === 'lichess') {
        [toSquare, fromSquare] = Array.from(document.querySelectorAll('.last-move'));
        if (!toSquare || !fromSquare) return [];
        const toPiece = getPieces().find(piece => piece.style.transform === toSquare.style.transform);
        if (!toPiece) [toSquare, fromSquare] = [fromSquare, toSquare];
    } else if (site === 'blitztactics') {
        [fromSquare, toSquare] = [document.querySelector('.move-from'), document.querySelector('.move-to')];
    }

    if (!fromSquare || !toSquare) throw Error('Last move highlights not found');
    return [fromSquare, toSquare];
}

function getTurn() {
    // The side to move, detected (the panel's header king switch is the override). Every read can
    // come up empty (constantly on Storm/Racer, where highlights and pieces disagree), and a throw
    // froze the panel on a dead position: every failure goes to turnFromContext.
    function turnFromContext() {
        // With a move list, the turn is the move count's parity from the first side to move: 'w',
        // or the custom start's (a lichess From Position game, a chess.com ?fen=).
        if (getMoveContainer()) {
            let firstTurn = 'w';
            if (site === 'lichess') {
                const startPos = startPosCache?.get?.(startPosKey())?.position;
                if (startPos && startPos[0] === 'b') firstTurn = 'b';
            } else if (site === 'chesscom') {
                firstTurn = chesscomSetupTurn() || chesscomUrlFenTurn() || 'w';
            }
            if (getMoveRecords().length % 2 === 0) return firstTurn;
            return (firstTurn === 'w') ? 'b' : 'w';
        }
        // No move list: a lichess GAME at its start, so White moves first whatever colour you play.
        if (site === 'lichess') return 'w';
        // The same on chess.com outside puzzles (Play Computer ships no move list at all), unless the
        // page was opened on a `?fen=`, which states the side to move.
        if (site === 'chesscom' && !isPuzzlePage()) return chesscomSetupTurn() || chesscomUrlFenTurn() || 'w';
        // the Daily Puzzle starts on the SOLVER's move, unlike a rated puzzle (opponent's move first)
        if (site === 'chesscom' && /^\/daily(-chess-puzzle)?(\/|$)/.test(location.pathname)) {
            return (getOrientation() === 'black') ? 'b' : 'w';
        }
        return (getOrientation() === 'black') ? 'w' : 'b'; // chess.com / blitztactics puzzle
    }

    // Storm and Racer never need the guess: every position is yours to move, and the board is
    // oriented with you at the bottom; the highlight read is wrong whenever overlay and pieces
    // disagree, constantly here. Not /training: there the turn genuinely alternates.
    if (site === 'lichess' && /^\/(storm|racer)(\/|$)/.test(location.pathname)) {
        return (getOrientation() === 'black') ? 'b' : 'w';
    }

    // an empty read ([], e.g. no `.last-move` at the start of a game) goes to turnFromContext
    let toSquare;
    try { toSquare = getLastMoveHighlights()[1]; } catch (e) { /* blitztactics still throws */ }
    if (!toSquare) return turnFromContext();

    let turn;
    if (site === 'chesscom') {
        const hlPiece = chesscomHighlightScope().querySelector(`.piece.${toSquare.classList[1]}`);
        const hlColorType = hlPiece && Array.from(hlPiece.classList).find(c => c.match(/[wb][prnbkq]/));
        turn = hlColorType ? ((hlColorType[0] === 'w') ? 'b' : 'w') : null;
    } else if (site === 'lichess' || site === 'blitztactics') {
        const toPiece = getPieces().find(piece => piece.style.transform === toSquare.style.transform);
        turn = toPiece ? (toPiece.classList.contains('white') ? 'b' : 'w') : null;
    }
    return turn || turnFromContext();
}

// The side to move a chess.com /analysis position was SET UP with ('w' / 'b'), or null: Set Up Position
// leaves it in no URL and no DOM (a Black-to-move FEN was analysed for White, its best move illegal).
// It outranks the URL's ?fen=, which is only what the page opened with.
// The worker reads the page board's FEN header; the answer is cached and refreshed at most every
// CC_SETUP_POLL_MS, so the first scrape after a new setup can still say White for one poll.
// An SPA hop (to another /analysis board too) forgets the reading: the navigate hook marks it as it
// happens, because the reads below run only on scrapes that reach the turn fallback (a page with a
// last-move highlight never calls them). Only the newest ask's reply counts, so an answer for a board we
// left, or one overtaken by a later ask, is dropped. An ask that never answers (a frozen tab) stops
// blocking after CC_SETUP_ASK_MS.
const CC_SETUP_POLL_MS = 1500, CC_SETUP_ASK_MS = 5000;
let cc_setup_turn = null, cc_setup_at = 0, cc_setup_asked = 0, cc_setup_path = '', cc_setup_seq = 0;
function ccSetupOnNavigate(e) {
    try { if (new URL(e.destination.url).pathname !== location.pathname) cc_setup_path = ''; } catch (err) { cc_setup_path = ''; }
}
try { self.navigation?.addEventListener('navigate', ccSetupOnNavigate); } catch (e) { /* no Navigation API: the read-time path check still runs */ }
function chesscomSetupTurn() {
    const path = location.pathname;
    if (path !== cc_setup_path) { cc_setup_path = path; cc_setup_turn = null; cc_setup_at = 0; cc_setup_asked = 0; cc_setup_seq++; }
    if (!/^\/analysis(\/|$)/.test(path)) return null;
    const now = Date.now();
    if (now - cc_setup_asked >= CC_SETUP_ASK_MS && now - cc_setup_at >= CC_SETUP_POLL_MS) {
        cc_setup_asked = now;
        const seq = ++cc_setup_seq;
        try {
            chrome.runtime.sendMessage({ccStartFen: true}, (res) => {
                void chrome.runtime.lastError;
                if (seq !== cc_setup_seq) return;   // a hop or a newer ask since: this answer is stale
                cc_setup_asked = 0;
                cc_setup_at = Date.now();
                if (!res || res.error) return;   // keep the last answer: a hiccup is not a new setup
                const t = String(res.fen || '').trim().split(/\s+/)[1];
                cc_setup_turn = (t === 'w' || t === 'b') ? t : null;
            });
        } catch (e) { cc_setup_asked = 0; }   // worker asleep: the next scrape retries
    }
    return cc_setup_turn;
}

// The side to move of the `?fen=` a chess.com page was opened with ('w' / 'b'), or null without one.
function chesscomUrlFenTurn() {
    try {
        const t = (new URLSearchParams(location.search).get('fen') || '').trim().split(/\s+/)[1];
        return (t === 'w' || t === 'b') ? t : null;
    } catch (e) { return null; }
}

function getBoard() {
    if (site === 'taketaketake') {
        // the WebGPU canvas is exactly the 8x8 board
        return document.querySelector('canvas[class*="aspect-square"]') || document.querySelector('canvas');
    }
    if (isChesscomVariants()) {
        // .TheBoard-squares, not .TheBoard-layers: pieces are positioned relative to the SQUARES, and
        // the outer layers box also hosts the banks and player boxes (clicks drifted where they differ)
        return document.querySelector('.TheBoard-squares') || document.querySelector('.TheBoard-layers');
    }
    if (site === 'chesscom') return document.querySelector('.board');
    if (site === 'lichess') return document.querySelector('.main-board');
    if (site === 'blitztactics') return document.querySelector('.chessground-board');
    return undefined;
}

function getPieces() {
    if (site === 'taketaketake') return []; // no DOM pieces
    if (site === 'chesscom') {
        // scoped to the board: a second mini-board (a next-puzzle preview) would merge into one position
        const board = getBoard();
        return (board?.querySelectorAll?.('.piece')?.length ? board.querySelectorAll('.piece')
                                                            : document.querySelectorAll('.piece'));
    }
    const pieceSelector = {lichess: '.main-board piece', blitztactics: '.board-area piece'}[site];
    return Array.from(document.querySelectorAll(pieceSelector)).filter(piece => !!piece.classList[1]);
}

function getPromotionSelection(promotion) {
    // taketaketake's picker is in the canvas: skip the click (move verify and the watchdog cover it)
    if (site === 'taketaketake') return undefined;
    let promotions;
    // the variants board has no `.promotion-piece`; its picker is four-player chess's
    if (isChesscomVariants()) {
        // by name first: Trap Door offers only the pieces that can move on, so there can be two
        const named = document.querySelector(`.TheBoard-options [data-piece="${String(promotion || '').toUpperCase()}"]`);
        if (named) return named;
        const found = findTheBoardPromoPicker(variantsGeometry());
        if (!found) return undefined;
        const idx = FOURPC_PROMO_ORDER.indexOf(String(promotion || '').toLowerCase());
        // the four pieces (the raw children also hold the dismiss control)
        const r = found.kids[idx];
        return r ? {getBoundingClientRect: () => r} : undefined;
    }
    if (site === 'chesscom') {
        // by identity (wq, bn); the index below is for a picker without the classes
        const promotionElems = document.querySelectorAll('.promotion-piece');
        const named = [...promotionElems].find(e => e.classList.contains(`w${promotion}`) || e.classList.contains(`b${promotion}`));
        if (named) return named;
        if (promotionElems.length) promotions = promotionElems;
    } else if (site === 'lichess') {
        const promotionModal = document.querySelector('#promotion-choice');
        if (promotionModal) promotions = promotionModal.children;
    } else if (site === 'blitztactics') {
        promotions = document.querySelector('.piece-promotion-modal .pieces')?.children;
    }

    const promoteMap = (site === 'chesscom')
        ? { 'b': 0, 'n': 1, 'q': 2, 'r': 3 }
        : (site === 'lichess')
            ? { 'q': 0, 'n': 1, 'r': 2, 'b': 3, 'k': 4 }   // the king is lichess's fifth choice in antichess
            : { 'q': 0, 'r': 1, 'n': 2, 'b': 3 };
    const idx = promoteMap[promotion];
    return (promotions) ? promotions[idx] : undefined;
}

function isAnimating() {
    if (site === 'chesscom') return !!getBoard().getAttribute('data-test-animating');
    if (site === 'lichess' || site === 'blitztactics') return !!getBoard().querySelector('piece.anim');
    return false; // taketaketake: state-based scrape, no animating DOM
}

function loadStartPosCache() {
    const cache = new LRU(10);
    // the value may have been migrated from the site's localStorage: anything but an array is dropped
    const v = siteValues?.cache;
    const entries = Array.isArray(v) ? [...v] : [];
    for (const entry of entries.reverse()) {
        if (entry && typeof entry === 'object') cache.set(entry.key, entry.value);
    }
    return cache;
}

function saveStartPosCache() {
    saveSiteValue('cache', startPosCache.toJSON());
}

// The key a custom start is filed under. Lichess: path + search (the hash follows the ply), and an
// analysis board's first path, since it rewrites its path as you play. Elsewhere only a page naming
// ONE game gets a key (chess.com hosts game after game on /play/online, and a 960 game replayed from
// a previous game's start); null = nothing filed or read. Game paths as recorded: /game/<id>,
// /game/live/<id>, /variants/<slug>/game/<id>.
let analysisStartKey = null;
const ONE_GAME_PATH = /\/game\/(?:[a-z]+\/)?[\w-]*\d[\w-]*(?:\/|$)/i;
function startPosKey() {
    if (site !== 'lichess') return ONE_GAME_PATH.test(location.pathname) ? location.href : null;
    const here = location.pathname + location.search;
    if (location.pathname.startsWith('/analysis')) return (analysisStartKey ||= here);
    return here;
}

// Chess960 off lichess: at move 0 the board IS the start, so read it there and keep it under the
// page's key and in this document (chess.com can change the URL once the game begins). Only a real
// 960 start is kept: an empty move list is not "no move played" (a premove is drawn on its square,
// and the list can lag), and any first move breaks the shape test, so the last good capture stays.
let seen960Start = null;
function capture960Start() {
    let board;
    try {   // throws while still animating: the next scrape retries
        board = isChesscomVariants() ? variants960Board() : puzBoard(scrapePositionPuz());
    } catch (e) { return; }
    const start = chess960Start(board);
    if (!start || start === seen960Start) return;
    seen960Start = start;   // position 518 included: it IS this game's start
    writeStartPos(key960(), {position: start, timestamp: Date.now()});
}

// The capture belongs to one game (chess.com moves between games without a page load):
//  - dropped once the page leaves the game page it was last used on (lobby -> game page keeps it);
//  - dropped when a list that held moves reads empty and the board is not the same game
//    (boardFrom960Start): a missed move 0 then gets no start rather than a wrong one. An aborted
//    move-0 game followed by a missed move 0 still falls back to the older capture.
//
//  - on lobby -> game page, a held start that passes the shape test is filed under the game page's
//    key, unless a real 960 start is already filed there (read on that page at move 0).
let seen960Page;   // the one-game path at the last 960 scrape; null = a page naming no game
let seen960Plies = 0;   // the move list's length at the last 960 scrape
//  - chess.com can show the next game's board before the URL leaves the previous /game/<id>: once
//    the board shows a new game, that page's key is unused until the page changes, so the filed
//    start is neither read for the new game nor overwritten.
let stale960Page = null;
function key960() { return stale960Page != null ? null : startPosKey(); }
function forget960OnNewGame(plies) {
    const m = ONE_GAME_PATH.exec(location.pathname);
    const page = m ? location.pathname.slice(0, m.index + m[0].length).replace(/\/$/, '') : null;
    if (page !== stale960Page) stale960Page = null;
    if (seen960Plies > 0 && plies === 0) {
        const same = boardFrom960Start(chess960Start(puzBoard(readStartPos(key960())?.position)) || seen960Start);
        if (!same) seen960Start = null;
        if (same === false && page != null) stale960Page = page;
    }
    if (seen960Page === null && page != null && chess960Start(puzBoard(seen960Start))
        && !chess960Start(puzBoard(readStartPos(startPosKey())?.position))) {
        writeStartPos(startPosKey(), {position: seen960Start, timestamp: Date.now()});
    }
    if (seen960Page != null && page !== seen960Page) seen960Start = null;
    seen960Page = page;
    seen960Plies = plies;
}

// One empty read is not a new game by itself (the list re-mounts on the lobby -> game page change),
// so the board has the last word: true = still the game `start` began. A capture means play went on
// (a new array holds 32 pieces). With 32, two 960 starts differ on at least four home squares; a
// game's first plies, a premove or a lagging list at most three. null = nothing to compare (not the
// same game, but no proof of a new one). An uncaptured game three plies in, read empty once, still
// loses its start.
function boardFrom960Start(start) {
    const home = puzBoard(start);
    let board;
    try { board = isChesscomVariants() ? variants960Board() : puzBoard(scrapePositionPuz()); } catch (e) { return null; }
    if (!home || !board) return null;
    if (Object.keys(board).length < 32) return true;
    let off = 0;
    for (const sq in home) if (board[sq] !== home[sq]) off++;
    return off < 4;
}

// a scraped piece string ("w*****b-r-a8*****...") -> {square: 'K'|'p'|...}, or null; other tokens dropped
function puzBoard(str) {
    if (!str) return null;
    const board = {};
    for (const t of String(str).split('*****').slice(1)) {
        const m = /^([wb])-([pnbrqk])-([a-h][1-8])$/.exec(t);
        if (!m) continue;
        if (board[m[3]]) return null;   // two pieces on one square: not a board
        board[m[3]] = (m[1] === 'w') ? m[2].toUpperCase() : m[2];
    }
    return board;
}

// Move 0 of a lichess From-Position game: no move list yet, so the piece scrape lost the stated
// side to move, castling, counters and ep square. Returns the page-STATED start while the board holds
// exactly its pieces, else null.
function statedStartOnBoard(scraped) {
    const entry = readStartPos(startPosKey());
    if (!entry?.stated || !scraped) return null;
    const a = puzBoard(scraped), b = puzBoard(entry.position);
    if (!a || !b || Object.keys(a).length !== Object.keys(b).length) return null;
    return Object.keys(a).every(sq => a[sq] === b[sq]) ? entry.position : null;
}

// {square: piece} -> the start in DEFAULT_POSITION's token order and turn, or null when not a Chess960
// start (32 pieces, full mirrored back ranks of K Q 2R 2B 2N, bishops on opposite colours, king between
// the rooks). The fixed order makes position 518 equal DEFAULT_POSITION.
function chess960Start(board) {
    if (!board || Object.keys(board).length !== 32) return null;
    let back = '';
    for (const f of 'abcdefgh') {
        const w = board[f + '1'];
        if (board[f + '2'] !== 'P' || board[f + '7'] !== 'p' || !/^[RNBQK]$/.test(w || '')
            || board[f + '8'] !== w.toLowerCase()) return null;
        back += w;
    }
    const n = c => back.split(c).length - 1;
    if (n('K') !== 1 || n('Q') !== 1 || n('R') !== 2 || n('B') !== 2 || n('N') !== 2) return null;
    if ((back.indexOf('B') + back.lastIndexOf('B')) % 2 === 0) return null;
    const k = back.indexOf('K');
    if (!(back.indexOf('R') < k && k < back.lastIndexOf('R'))) return null;
    let out = 'w*****';
    for (const [rank, row] of [[8, back.toLowerCase()], [7, 'pppppppp'], [2, 'PPPPPPPP'], [1, back]]) {
        for (let i = 0; i < 8; i++) {
            const pc = row[i];
            out += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${'abcdefgh'[i]}${rank}*****`;
        }
    }
    return out;
}

// Both can run before determineStartPosition loaded the cache: an empty LRU then, not a TypeError.
// Reads do not persist LRU recency (a 10-entry LRU does not need it).
function readStartPos(url) {
    if (url == null) return undefined;   // a page with no key of its own (startPosKey)
    if (!startPosCache) startPosCache = new LRU(10);
    return startPosCache.get(url);
}

function writeStartPos(url, startPos) {
    if (url == null) return;
    if (!startPosCache) startPosCache = new LRU(10);
    startPosCache.set(url, startPos);
    saveStartPosCache();
}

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

setInterval(grindTick, GRIND_POLL_MS);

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

setInterval(rematchTick, GRIND_POLL_MS);

async function determineStartPosition() {
    await loadSiteValues();
    startPosCache = loadStartPosCache();
    // scrape the position when the board and pieces are present
    let retryCount = 0;
    const found = () => {
        if (!getBoard() || !getPieces()?.length) return false;
        clearInterval(intervalId);
        onPositionLoad();
        return true;
    };
    let intervalId = setInterval(() => {
        if (found()) return;
        if (++retryCount >= 100) {
            // Single-page apps: a game started from the lobby never reloads the document, so after 10 s
            // keep looking once a second (getBoard() measured 0.3-1.3us). Once per document: found()
            // clears it and nothing re-arms it, so a later SPA From-Position game is not cached here.
            console.debug('Mephisto: no chess board yet -- watching for one');
            clearInterval(intervalId);
            intervalId = setInterval(found, 1000);
        }
    }, 100);
}

// A From-Position game reloaded past move 0 cannot have its start scraped off the board, but the
// page still states it: read that, in scrapePositionPuz's piece-string form, or null.
const FEN_RE = /^([rnbqkpRNBQKP1-8]+\/){7}[rnbqkpRNBQKP1-8]+ [wb] /;

function fenToPuzString(fen) {
    const [placement, turn, castle, ep, half, full] = fen.trim().split(/\s+/);
    let out = `${turn}*****`;
    const rows = placement.split('/');
    if (rows.length !== 8) return null;
    for (let r = 0; r < 8; r++) {
        let file = 0;
        for (const ch of rows[r]) {
            if (ch >= '1' && ch <= '8') { file += ch.charCodeAt(0) - 48; continue; }
            const sq = String.fromCharCode(97 + file) + (8 - r);
            out += `${ch === ch.toUpperCase() ? 'w' : 'b'}-${ch.toLowerCase()}-${sq}*****`;
            file++;
        }
        if (file !== 8) return null;
    }
    // Castling rights ride as a `cr-` token (else the panel grants every right the board could back,
    // which the tablebase refuses). The standard start keeps its plain form, compared to DEFAULT_POSITION.
    if (castle && /^(-|[KQkqA-Ha-h]{1,4})$/.test(castle) && out !== DEFAULT_POSITION) out += `cr-${castle}*****`;
    // The ep square rides as the `lm-` token of the double push that made it (f6 -> lm-f7f5); without
    // it the SAN replay after an ep capture is illegal. Rank 6 only with White to move, rank 3 with Black.
    if (/^[a-h][36]$/.test(ep || '') && (ep[1] === '6') === (turn === 'w')) {
        out += (ep[1] === '6') ? `lm-${ep[0]}7${ep[0]}5*****` : `lm-${ep[0]}2${ep[0]}4*****`;
    }
    // Move counters ride as `mc-<halfmove>-<fullmove>`; "0 1" is the panel's default, so it is left off.
    if (/^\d+$/.test(half || '') && /^[1-9]\d*$/.test(full || '') && `${half} ${full}` !== '0 1') out += `mc-${half}-${full}*****`;
    return out;
}

// lichess states an analysis board's start in the URL: /analysis[/<variant>]/<FEN, _ for spaces> or
// ?fen=<FEN>. There it is the ONLY copy (no round JSON, no editor link).
function lichessUrlFen() {
    const q = (new URLSearchParams(location.search).get('fen') || '').replace(/_/g, ' ').trim();
    if (q) return q;
    const m = decodeURIComponent(location.pathname)
        .match(/(?:^|\/)((?:[1-8pnbrqkPNBRQK]{1,8}\/){7}[1-8pnbrqkPNBRQK]{1,8}_[wb](?:_[^/?#]*)?)$/);
    return m ? m[1].replace(/_/g, ' ').trim() : null;
}

// lichess ships the starting FEN in the page (initialFen): read from the raw HTML so a markup
// reshuffle does not break it, and validated hard, since a wrong start corrupts every later scrape.
function readInitialFenFromPage() {
    if (site !== 'lichess') return null;
    try {
        // The URL first: an analysis board has nothing else, and where both exist they agree.
        const urlFen = lichessUrlFen();
        let m = urlFen ? [null, urlFen]
            : document.documentElement.innerHTML.match(/"initialFen"\s*:\s*"([^"]+)"/);
        // vs-AI From-Position pages ship no round JSON: the editor link's href is the one copy, TURN
        // INCLUDED (the piece-scrape fallback cannot see the turn).
        if (!m) m = document.documentElement.innerHTML.match(/\/editor\?fen=([^"&#]+)/);
        if (!m) return null;
        const fen = decodeURIComponent(m[1]).replace(/\\\//g, '/').replace(/_/g, ' ').trim();
        if (fen === 'startpos' || !FEN_RE.test(fen)) return null;
        new Chess('chess', fen); // throws on anything chess.js can't read
        return fenToPuzString(fen);
    } catch (e) {
        return null;
    }
}

// chess.com /practice/custom ships the start as a URL parameter: validated as hard, memoized because
// this runs on every scrape.
let cc_practice_memo; // scoped to one DRILL, not one page load -- see the navigate hook below
let cc_practice_navigated = false;  // an SPA hop happened: the navigation-timing URL is stale now
let cc_practice_navFen = null;      // the fen the SPA hop's URL carried, if any
let cc_practice_seq = 0;            // bumped per SPA hop, so a page-board answer for the last drill is dropped
// chess.com never reloads between drills, so the memo is reset on each SPA hop (a page-load memo
// replayed drill B from drill A's start). The page's own replaceState strip of the query arrives as
// a 'replace' and must NOT reset the memo that query just produced.
try {
    self.navigation?.addEventListener('navigate', (e) => {
        if (e.navigationType === 'replace') return;
        try {
            const u = new URL(e.destination.url);
            cc_practice_navigated = true;
            cc_practice_navFen = (u.searchParams.get('fen') || '').trim() || null;
            cc_practice_memo = undefined;   // re-resolve for the new drill
            cc_practice_asked = false;
            cc_practice_seq++;
        } catch (err) { /* an opaque destination; the page-object fallback still answers */ }
    });
} catch (e) { /* Navigation API unavailable: behaviour is what it was before the fix */ }
let cc_practice_asked = false; // the page-object fallback is requested ONCE, answered async
function ccPracticeCustomStart() {
    if (!/\/practice\/custom/.test(location.pathname)) return null;
    if (cc_practice_memo === undefined) {
        cc_practice_memo = null;
        try {
            let search = location.search;
            // the page strips its query with replaceState right after load, but the original URL
            // survives in the navigation timing entry; after an SPA hop that entry is the WRONG drill,
            // so it is read only for the original document (a hop's own fen was captured above)
            if (!/[?&]fen=/.test(search) && cc_practice_navFen) search = `?fen=${encodeURIComponent(cc_practice_navFen)}`;
            if (!/[?&]fen=/.test(search) && !cc_practice_navigated) {
                search = new URL(performance.getEntriesByType('navigation')[0].name).search;
            }
            const fen = (new URLSearchParams(search).get('fen') || '').trim();
            if (FEN_RE.test(fen)) { new Chess('chess', fen); cc_practice_memo = fenToPuzString(fen); }
        } catch (e) { /* no fen anywhere -> the page-object fallback below */ }
    }
    // Outside the memo guard on purpose: while the answer is null this runs on EVERY scrape, so a
    // board-not-ready first answer retries. No fen in any URL (a drill set up in the page's editor, an
    // SPA hop, a reload after the strip): the page's board still has game.getHeaders().FEN in the MAIN
    // world, so the worker reads it with a one-shot injected script. This scrape says "not detected";
    // the next poll gets the memoized answer.
    if (cc_practice_memo === null && !cc_practice_asked) {
        cc_practice_asked = true;   // one request in flight; re-armed below unless it ANSWERED
        const seq = cc_practice_seq;
        try {
            chrome.runtime.sendMessage({ccPracticeFen: true}, (res) => {
                void chrome.runtime.lastError;
                // asked for the drill before a hop: its start would replay the new drill's moves
                if (seq !== cc_practice_seq) return;
                const fen = (res?.fen || '').trim();
                try {
                    if (FEN_RE.test(fen)) {
                        new Chess('chess', fen);
                        cc_practice_memo = fenToPuzString(fen);
                        console.log('Mephisto: recovered the practice drill\'s start from the page board');
                        return;
                    }
                } catch (e) { /* the page offered garbage; stay undetected rather than wrong */ }
                cc_practice_asked = false;   // board not ready yet -- the next scrape retries
            });
        } catch (e) {
            cc_practice_asked = false;       // worker asleep -- the next scrape retries
        }
    }
    return cc_practice_memo;
}

function onPositionLoad(retries = 10) {
    // Storm and Racer have no custom start: their swapped-in puzzle boards would be filed as starts
    // and push real ones out of the 10-entry start LRU.
    if (site === 'lichess' && /^\/(storm|racer)(\/|$)/.test(location.pathname)) return;
    // Loaded mid-game: the board no longer shows the start, so ask the page. The only path that
    // recovers a custom start after move 0.
    if (getMoveRecords()?.length) {
        const fromPage = readInitialFenFromPage();
        if (fromPage && fromPage !== DEFAULT_POSITION && !readStartPos(startPosKey())) {
            console.log('Mephisto: recovered this game\'s custom start position from the page');
            writeStartPos(startPosKey(), {position: fromPage, timestamp: Date.now(), stated: true});
        }
        return;
    }
    // Move 0: cache a non-standard start. The page's initialFen carries the TURN, which a piece
    // scrape cannot see (a black-to-move start failed the en-prise validator on every scrape), so
    // it wins; the piece scrape is the fallback for pages without the data.
    const atStart = readInitialFenFromPage();
    if (site === 'lichess' && atStart && atStart !== DEFAULT_POSITION) {
        writeStartPos(startPosKey(), {position: atStart, timestamp: Date.now(), stated: true});   // stated: see statedStartOnBoard
        return;
    }
    let position;
    try {
        position = scrapePositionPuz();
    } catch (e) {
        // still animating in: retry until the pieces settle, or the custom start is lost for the game
        if (retries > 0) setTimeout(() => onPositionLoad(retries - 1), 300);
        return;
    }
    // only lichess has From-Position games; elsewhere a wrong-turn scrape of the standard start could be filed
    if (site === 'lichess' && position !== DEFAULT_POSITION) writeStartPos(startPosKey(), {position, timestamp: Date.now()});
}

// Resolves with the time that ACTUALLY passed: a hidden tab clamps timers to one a second, so
// promiseTimeout(50) takes 1000ms, and callers summing requested delays were out by 20x (and the
// move watchdog, on real time, tore the move down). DevTools disables the clamp, hiding it.
function promiseTimeout(time) {
    const started = Date.now();
    return new Promise((resolve) => setTimeout(() => resolve(Date.now() - started), time));
}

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
refreshPageZoom();   // once per page; after that only while the backend that needs it is on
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

function dispatchSimulateClick(x, y, travelMs = 0) {
    return withPanelClickThrough((through) => dispatchSimulateClickInner(x, y, travelMs, through), [[x, y]],
        useBackend() ? {capMs: BACKEND_THROUGH_MS} : {atPress: true});
}

function dispatchSimulateClickInner(x, y, travelMs = 0, through = null) {
    try {
        // No cursor travel in a hidden tab: each step is an awaited worker round trip that costs
        // seconds there (8 steps timed out at 3 s, 3 steps took 77 ms), which wedged `moving`; and
        // nobody moves a cursor over a board they are not looking at.
        if (document.hidden) travelMs = 0;
        // to the PANEL (it picks CDP vs the python backend), in our own realm when it is in-page, where
        // runtime.sendMessage would never reach it; travelMs = the cursor's travel time before the click
        bgLog('dispatching click', {x: Math.round(x), y: Math.round(y), travelMs});
        const clickStarted = Date.now();
        // sentAt stamped HERE: the panel's own only timed the panel->worker hop (1-3 ms of a 1.6 s click)
        return Promise.resolve(sendToPanel({click: true, x: x, y: y, travelMs, sentAt: Date.now(), backend: useBackend(), through}))
            .then((r) => { bgLog('click returned', {ms: Date.now() - clickStarted, r}); return backendRefused(r); })
            .catch((e) => { bgLog('click FAILED', {ms: Date.now() - clickStarted, e: String(e)}); throw e; });
    } catch (e) {
        // orphaned by an extension reload ("Extension context invalidated"): swallowed like other sends
    }
}

// Drag a piece: the same transport as a click, one gesture instead of two, and through the same
// click-through (a drag under the panel landed on the panel and the piece never moved).
function dispatchSimulateDrag(x1, y1, x2, y2, travelMs = 0) {
    return withPanelClickThrough((through) => dispatchSimulateDragInner(x1, y1, x2, y2, travelMs, through), [[x1, y1], [x2, y2]],
        useBackend() ? {capMs: BACKEND_THROUGH_MS + Math.max(0, travelMs)} : {atPress: true});
}

function dispatchSimulateDragInner(x1, y1, x2, y2, travelMs = 0, through = null) {
    try {
        if (document.hidden) travelMs = 0; // same reasoning as dispatchSimulateClick
        bgLog('dispatching drag', {x1: Math.round(x1), y1: Math.round(y1),
                                   x2: Math.round(x2), y2: Math.round(y2), travelMs});
        const started = Date.now();
        return Promise.resolve(sendToPanel({drag: true, x1, y1, x2, y2, travelMs, backend: useBackend(), through}))
            .then((r) => { bgLog('drag returned', {ms: Date.now() - started, r}); return backendRefused(r); })
            .catch((e) => { bgLog('drag FAILED', {ms: Date.now() - started, e: String(e)}); throw e; });
    } catch (e) {
        // orphaned content-script (extension reloaded) -- swallowed like the click path
    }
}

// Crazyhouse drops (`N@d5`): dragged from the lichess `.pocket` (one `piece` per role, count in
// data-nb) that lichess marks `usable`, since a flipped game draws yours on top (from lichess's
// crazyView source; not yet checked on a live flipped page); without the mark, `.pocket-bottom`. Checked
// live on an analysis board: N@d5 registered. Other sites hand the move back with a reason.
const DROP_RE = /^[PNBRQ]@[a-h][1-8]$/;
const POCKET_ROLE = {P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen'};
function pocketPieceBounds(letter) {
    if (site !== 'lichess') return null;
    const role = POCKET_ROLE[letter];
    const el = document.querySelector('.pocket.usable')
        ? document.querySelector(`.pocket.usable piece[data-role="${role}"]`)
        : document.querySelector(`.pocket-bottom piece[data-role="${role}"]`);
    if (!el || !(Number(el.dataset.nb) > 0)) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 ? r : null;
}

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
        cbQuery();
        const g = cbGeometry();
        return g ? new DOMRect(g.x, g.y, g.size, g.size) : null;
    }
    const board = getBoard();
    return board ? board.getBoundingClientRect() : null;
}

// The last move's intent: the move asked for and the squares the clicks aimed at. Disagreeing = a
// coordinate fault; agreeing with a different board = an upstream fault. Diagnostics only.
let lastAimed = null;
// Tries that were played and never showed in the move list, and what the page has on the two squares
// afterwards. A piece still on its square: the site did not take the move. A piece on the target: the site
// took it and its server did not confirm. A Trap Door report (22.12.2026) could not tell these apart,
// because the trace is quiet while the tab is focused.
const missedMoves = {n: 0, last: null};
function noteMissedMove(move) {
    missedMoves.n++;
    try {
        const bounds = clickableBoardBounds();
        // lichess leaves a hidden drag placeholder on the square a piece was dragged from
        const pieces = Array.from(getPieces()).filter(p => !p.classList.contains('ghost')).map(p => p.getBoundingClientRect());
        const on = (sq) => {
            const r = squareRect(bounds, getOrientation(), sq), x = r.x + r.width / 2, y = r.y + r.height / 2;
            // by rectangle: a hit test cannot see lichess's pieces (pointer-events: none). `top` is what a
            // click there reaches, so a cover shows. No pieces at all = a canvas board.
            const held = !pieces.length ? 'unread'
                       : pieces.some(p => p.left <= x && x < p.right && p.top <= y && y < p.bottom) ? 'piece' : 'empty';
            const top = document.elementFromPoint(x, y);
            const cls = String(top?.getAttribute('class') || '').trim().split(/\s+/)[0];
            return `${sq} ${held} (top ${top ? top.tagName.toLowerCase() + (cls && '.' + cls) : 'none'})`;
        };
        // a drop (N@d5) has no from-square
        missedMoves.last = `${move}: ${String(move).match(/[a-h][1-8]/g).map(on).join(', ')}`;
    } catch (e) { missedMoves.last = `${move}: board not readable`; }
}
// the reference for the move in flight, so the check repeats at the moment the clicks happen
let pendingForPush = null;
let pendingManual = false;   // this move was asked for by hand, so Autoplay being off does not stop it
// A superseded move's from-click can leave its piece selected; a real move from that square would
// then deselect it and cost the 1.5 s verify wait. Only lichess shows the selection in the DOM, so
// only there is a lead click known to be needed (on an unselected board it would cause the problem).
let halfClicked = null;
// the in-flight session's from-click, settled (never rejected) once it lands or fails, so a
// superseding move can wait for it before deciding its lead click
let fromClickInFlight = null;
function leftSelected(move) {
    const sq = halfClicked;
    halfClicked = null;
    return sq && sq === move.substring(0, 2) && site === 'lichess' && document.querySelector('cg-board square.selected') ? sq : null;
}
// Stepped back in a live chess.com game: the move list marks the viewed move with a `.selected`
// child (measured 02.11.2026); the analysis stays live, but a click would land on the history board,
// so the move waits for the user. Bounded: a misread of this DOM must cost seconds, not the game.
const HISTORY_HOLD_MS = 5000;
function chesscomViewingHistory() {
    if (site !== 'chesscom' || isChesscomVariants() || !CC_GAME_PATH.test(location.pathname)) return false;
    const moves = getMoveRecords(), sel = getSelectedMoveRecord();
    const last = moves?.[moves.length - 1];
    return !!sel && !!last && last !== sel && !last.contains?.(sel);
}

// A move held because the game read as OVER was never asked for again when that reading was wrong (a
// result string in the move list, a modal that closed): the panel dedupes the unchanged position. The
// page is looked at again for a while; once it no longer reads as over, the position goes out as a resume.
const OVER_RECHECK_MS = 3000;
const OVER_RECHECKS = 10;
let overRecheckTimer = null;
function recheckOverLater(n = 0, key = lastPushKey) {
    clearTimeout(overRecheckTimer);
    overRecheckTimer = setTimeout(() => {
        overRecheckTimer = null;
        // a new position (the game went on, a new game) was pushed the normal way: nothing is owed
        if (moving || lastPushKey !== key) return;
        if (!ccGameEnded()) { repushAsResume(); return; }
        if (n + 1 < OVER_RECHECKS) recheckOverLater(n + 1, key);
    }, OVER_RECHECK_MS);
}

// the panel would go on saying it plays now
function sayGameOver() {
    dropMove({key: 'panel.msg.variant_over', text: 'Game over'}, 'HELD: the game on this page is over');
}

// Asked again just before the clicks: Autoplay or the tab can change during a long think.
function moveHeldBack() {
    if (!config.autoplay && !pendingManual) return 'autoplay';
    if (!config.background_play && !tabActive()) return 'hidden';
    // a FINISHED chess.com game is review: Autoplay must not click into it (a move asked by hand still goes)
    if (!pendingManual && site === 'chesscom' && (isChesscomVariants() || CC_GAME_PATH.test(location.pathname))
        && ccGameEnded()) return 'over';
    return null;
}

// The think ends the moment the board moves on: as a plain timer, a move landing mid-think left the
// panel blind for the rest of it (lichess 1+0: the final position reached the panel 2,750 ms late).
// Any new reading wakes the wait and asks the click guard; a reading that still matches (a repaint,
// a torn read) sleeps again for what is left, so a think never becomes an instant move.
let wakeThink = null;
function thinkWait(ms) {   // resolves true when woken early, false when the time ran out
    return new Promise(resolve => {
        const done = (woken) => {
            clearTimeout(timer);
            if (wakeThink === wake) wakeThink = null;
            resolve(woken);
        };
        const wake = () => done(true);
        const timer = setTimeout(() => done(false), Math.max(0, ms));
        wakeThink = wake;
    });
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
// are not looking at; see dispatchSimulateClickInner).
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

// The moves autoplay cannot play here, said and logged: not a move at all, a drop off lichess, an
// underpromotion on taketaketake. true = refused.
function refuseUnplayable(move, isDrop) {
    if (!isDrop && !UCI_RE.test(move ?? '')) {
        console.warn(`Mephisto: refusing to play invalid move '${move}'`); // e.g. '(none)'
        return true;
    }
    // false, not undefined, on every refusal: simulateMoveVerified skips its verify, retries and
    // give-up re-push only on `=== false` (a refused drop was re-asked every few seconds)
    if (isDrop && site !== 'lichess') {
        dropMove({key: 'panel.msg.drop_lichess_only', vars: {move},
            text: 'The best move is a drop ({move}). Autoplay places pocket pieces on lichess only: play it yourself.'},
            'DROPPED: a drop on a site without pocket support', {move, site});
        return true;
    }
    // An UNDERPROMOTION taketaketake cannot take from us: there is no DOM picker to click and it
    // queens, so it is handed back like a drop on a site without pockets, not played as a queen.
    if (site === 'taketaketake' && /^[a-h][1-8][a-h][1-8][rbn]$/.test(move)) {
        dropMove({key: 'panel.msg.promo_by_hand', text: 'Promotion to {piece}: pick the piece on the board yourself.',
            vars: {piece: move[4]}}, 'DROPPED: an underpromotion on taketaketake', {move});
        return true;
    }
    return false;
}

// A square's rectangle as clicked: `bounds` is the board's clickable rectangle, `coords` a square like 'e4'.
function squareRect(bounds, orientation, coords) {
    const squareSide = bounds.width / 8;
    const [xIdx, yIdx] = squareIndex8(coords, orientation !== 'white');
    return new DOMRect(bounds.x + xIdx * squareSide, bounds.y + yIdx * squareSide, squareSide, squareSide);
}

// Does a piece stand on this square of a chess.com variants board? A move onto one is dragged. The page has
// a "Shift is held" flag that only the key's release clears, and a release that goes elsewhere (a macOS
// screenshot) leaves it set. From then on a click on an enemy piece selects that piece instead of taking it,
// so every capture fails while quiet moves land; a drag takes it either way (both run on chess.com's own
// board code, 22.12.2026: flag set, two clicks 0 of 1, drag 1 of 1; reported live over two games).
// Read from the style, not the rectangle: a piece still sliding in already stands there for the page.
function variantsPieceOn(sq, orientation) {
    const size = (getBoard()?.getBoundingClientRect().width || 0) / 8, [col, row] = squareIndex8(sq, orientation !== 'white');
    return !!size && Array.from(document.querySelectorAll('.piece')).some(p => {
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(p.getAttribute('style') || '');
        return m && p.getAttribute('data-invisible') == null
            && Math.round(m[1] / size) === col && Math.round(m[2] / size) === row;
    });
}

// Is the piece on this square of a chess.com variants board selected? The page marks its square then, and the
// squares it can go to. The squares of the last move are marked as well, so the targets have to be there too.
function variantsSelected(sq, orientation) {
    const board = getBoard()?.getBoundingClientRect(), {x, y, width} = squareRect(board, orientation, sq);
    const covers = (r) => r.left < x + width / 2 && r.right > x + width / 2 && r.top < y + width / 2 && r.bottom > y + width / 2;
    const squares = [...document.querySelectorAll('.TheBoard-squares .square')];
    return squares.some(el => el.getAttribute('data-legal') != null)
        && squares.some(el => el.getAttribute('data-highlight') != null && covers(el.getBoundingClientRect()));
}

// ...and back: the square under a rectangle's centre, or 'OFF-BOARD'. The aim log reads every click
// back through it, so a click that does not read as the move points at the coordinates.
function squareUnder(bounds, orientation, rect) {
    const s = bounds.width / 8;
    const col = Math.floor((rect.x + rect.width / 2 - bounds.x) / s);
    const row = Math.floor((rect.y + rect.height / 2 - bounds.y) / s);
    if (col < 0 || col > 7 || row < 0 || row > 7) return 'OFF-BOARD';
    return (orientation === 'white')
        ? String.fromCharCode(97 + col) + (8 - row)
        : String.fromCharCode(104 - col) + (row + 1);
}

// Fitts's law, MT = a + b*log2(D/W + 1), used only as a RATIO against a three-square reference
// move (a and b are per-person and unmeasured). So Move Time is the time of that reference move:
// short moves come in under it, long ones over (before, a 57px and an 894px move took the same
// time within 8%, which is not a hand). Clamped both ways so the setting stays recognisable.
const FITTS_REF_ID = 2, FITTS_MIN = 0.6, FITTS_MAX = 1.6;   // log2(3 + 1): a three-square move, the reference
function fittsScale(bounds, orientation, fromSq, toSq) {
    try {
        const a = squareRect(bounds, orientation, fromSq), b2 = squareRect(bounds, orientation, toSq);
        const d = Math.hypot((b2.x - a.x), (b2.y - a.y));
        const w = Math.max(1, bounds.width / 8);
        const id = Math.log2(Math.max(d, 0) / w + 1);
        return Math.max(FITTS_MIN, Math.min(FITTS_MAX, id / FITTS_REF_ID));
    } catch (e) { return 1; }   // no geometry -> the setting behaves exactly as it always did
}

// The think before a move: an explicit per-move think (Humanize / Clock Mode, from the panel) overrides
// the configured delay; without one the variance defaults to the time itself, as the panel's fresh_timing does.
function plannedThinkMs(think) {
    if (think != null) return think;
    return config.think_time + Math.random() * (config.think_variance ?? config.think_time);
}

// the Move Time budget before Fitts's scaling
function plannedMoveMs() {
    return config.move_time + Math.random() * (config.move_variance ?? config.move_time);
}

function simulateMove(move, deselect, think = null, sessionGen = undefined, direct = false) {
    const isDrop = DROP_RE.test(move ?? '');
    if (refuseUnplayable(move, isDrop)) return Promise.resolve(false);
    let boardBounds = clickableBoardBounds();
    if (!boardBounds) {
        console.warn('Mephisto: no board to click on');
        noBoardRepush();
        return Promise.resolve(false);
    }
    const orientation = getOrientation();
    // a newer move session has taken over: this one must click nothing more
    const superseded = () => sessionGen !== undefined && sessionGen !== moveGen;

    // Measure late: the first click waits out the THINK delay, and any reflow in that window (a board
    // resize, the left nav, a late panel) leaves the coordinates where the board USED to be (one
    // square of drift on the a-file falls off the board). The rectangle only, NOT the orientation:
    // the move was chosen for the position scraped on request, and a board caught mid-flip (the next
    // puzzle loading) would mirror it; a moved-on board is cancelled a layer up by the position guard.
    function refreshBoardGeometry() {
        const fresh = clickableBoardBounds();
        if (fresh?.width > 0) boardBounds = fresh;
    }

    function getBoundsFromCoords(coords) {
        return squareRect(boardBounds, orientation, coords);
    }

    // The last checks before anything reaches the page, for the clicks and for a direct move alike.
    // false = do not play (the reason is logged and lastAimed says it).
    function stillPlayable() {
        // The think is over and the infobar settled: the right moment to measure. Superseded sessions
        // stop here, or the old session's clicks interleave with the new one's, and its board check
        // below would read the pendingForPush the NEW message overwrote.
        if (superseded()) {
            bgLog('superseded mid-think: clicks abandoned', {move, sessionGen, moveGen});
            lastAimed = `${move}->NOT CLICKED (superseded by a newer move session)`;
            return false;
        }
        refreshBoardGeometry();
        // The position is checked again here: the arrival check runs BEFORE the think, and a page that
        // advances itself (Auto-Next puzzles) can move on inside it (measured: g1g2, right for an
        // endgame, played into an unrelated middlegame).
        if (!is4PC() && pendingForPush && !boardStillMatchesAnalysis(pendingForPush)) {
            dropMove({key: 'panel.msg.board_moved_on', text: 'The board moved on while it was thinking: re-analysing.'},
                'DROPPED: board moved on during the think delay');
            mismatchAborts++;
            lastAimed = `${move}->NOT CLICKED (board moved on during the think)`;
            // same recovery as the arrival-time drop: clear both dedupes and re-push
            repushAsResume(pushWhenSettled);
            return false;
        }
        const held = moveHeldBack();
        if (held) {
            bgLog('DROPPED after the think', {move, held});
            lastAimed = `${move}->NOT CLICKED (${held === 'hidden' ? 'tab went inactive' : held === 'over' ? 'the game is over' : 'Autoplay switched off'} during the think)`;
            if (held === 'hidden') deferredWhileHidden = true;   // resumeIfDeferred re-issues it on return
            if (held === 'over') { sayGameOver(); recheckOverLater(); }
            return false;
        }
        return true;
    }

    async function performSimulatedMoveClicks(approachMs, travelMs, total) {
        await warmClicker();
        if (!stillPlayable()) return false;
        // Record the intent through the SAME rect and orientation the clicks use, so `aimed` is what
        // the pixels mean; if it does not read back as the move, the coordinates are at fault.
        try {
            const backRead = (rect) => squareUnder(boardBounds, orientation, rect);
            lastAimed = isDrop ? `${move}->pocket ${backRead(getBoundsFromCoords(move.substring(2, 4)))} (${orientation})`
                      : `${move}->${backRead(getBoundsFromCoords(move.substring(0, 2)))}`
                      + `${backRead(getBoundsFromCoords(move.substring(2, 4)))}`
                      + ` (${orientation}, board ${Math.round(boardBounds.x)},${Math.round(boardBounds.y)}`
                      + ` ${Math.round(boardBounds.width)}px)`;
        } catch (e) { lastAimed = `${move}->read-back threw`; }
        // A lead click on `deselect` (an empty square the piece cannot reach, so it only deselects)
        // clears a stale selection that would turn our from-click into a deselect. Retries only:
        // simulateMoveVerified passes null on the first attempt, which decides its lead click HERE,
        // after the think, waiting (bounded) for a superseded premove's from-click to land first.
        // Retries are rare, so the lead click sits outside the move_time budget. A premove sequence
        // or a pv passes `false`: never a lead click.
        if (deselect == null) {
            if (fromClickInFlight) await Promise.race([fromClickInFlight, promiseTimeout(1500)]);
            if (superseded()) return false;
            deselect = leftSelected(move);
        }
        if (/^[a-h][1-8]$/.test(deselect ?? '')) {
            await simulateClickSquare(getBoundsFromCoords(deselect), 0.8, 80);
            await promiseTimeout(40 + Math.random() * 90);
            if (superseded()) return false;  // superseded during the lead click
        }
        // Two clicks, piece then target, each a real cursor path: the wall clock IS approachMs +
        // travelMs (the caller splits move_time 25% / 75%). Or a DRAG: opt-in (Drag Pieces, off by
        // default). A drag never snaps (user call 09.08.2026): below DRAG_MIN_MS the opt-in toggle falls
        // back to clicks, and a forced drag is floored to DRAG_MIN_MS. A capture on chess.com's variants
        // boards is forced too, see variantsPieceOn; every other move there is two clicks.
        const started = Date.now();
        if (isDrop) {
            // measured now, like the board: the pocket sits beside it and moves with it
            const pocket = pocketPieceBounds(move[0]);
            if (!pocket) {
                dropMove({key: 'panel.msg.drop_not_in_pocket', vars: {move},
                    text: 'The best move is a drop ({move}), but that piece is not in your pocket on the page: play it yourself.'},
                    'DROPPED: pocket piece not found', {move});
                lastAimed = `${move}->NOT CLICKED (no ${POCKET_ROLE[move[0]]} in the pocket)`;
                return false;
            }
            // A drop is a drag by nature, so it takes the drag floor whatever Drag Pieces says.
            const dragMs = Math.max(approachMs + travelMs, DRAG_MIN_MS);
            await simulateDragSquares(pocket, getBoundsFromCoords(move.substring(2, 4)), 0.6, dragMs);
            const dueDrop = dragMs - (Date.now() - started);
            if (dueDrop > 0) await promiseTimeout(dueDrop);
            return;
        }
        // Gated on the SETTING: a randomized total would flip drags and clicks move by move, and the
        // clock-paced config.move_time turned a game to clicks as the clock ran down. ChessBase must
        // drag too (singleClickDisabled: two clicks select and do nothing), per cbGeometry().dragOnly.
        const mustDrag = (site === 'chessbase' && !!cbGeometry()?.dragOnly)
            || (isChesscomVariants() && variantsPieceOn(move.substring(2, 4), orientation));
        if (mustDrag || (config.drag_moves && (config.move_time_setting ?? config.move_time) >= DRAG_MIN_MS)) {
            // floored for the toggle too: the clock can pace this move under DRAG_MIN_MS
            const dragMs = Math.max(approachMs + travelMs, DRAG_MIN_MS);
            await simulateDragSquares(getBoundsFromCoords(move.substring(0, 2)),
                                      getBoundsFromCoords(move.substring(2)), 0.8, dragMs);
            // the gesture is the budget; top up only if it came home early
            const dueDrag = dragMs - (Date.now() - started);
            if (dueDrag > 0) await promiseTimeout(dueDrag);
            return;
        }
        // below CURSOR_PATH_MIN_MS no path at all; the budget is still paid below, on this page's clock
        const pathA = cursorPathFor(total, approachMs), pathB = cursorPathFor(total, travelMs);
        // Move Time is a DEADLINE on the page's clock: if the first click ran over, the second fires
        // at once (a busy worker once turned a 125 ms move into three seconds). It lives here, not in
        // the worker: the renderer is user-interactive, the service worker stops resuming between
        // awaits under load (measured workerMs 1466, only 132 ms inside chrome.debugger).
        let fromDone;
        const fromFlight = fromClickInFlight = new Promise(r => { fromDone = r; });
        try {
            await simulateClickSquare(getBoundsFromCoords(move.substring(0, 2)), 0.8, pathA);
            // recorded the moment the from-click lands: a superseding move reads it before this resumes
            halfClicked = move.substring(0, 2);
        } finally {
            fromDone();
            if (fromClickInFlight === fromFlight) fromClickInFlight = null;
        }
        const dueSecond = approachMs - (Date.now() - started);
        if (dueSecond > 0) await promiseTimeout(dueSecond);
        // the pause between the clicks is the widest window for a supersede -- check again
        if (superseded()) {
            lastAimed = `${move}->HALF-CLICKED then superseded (from-click only)`;
            return false;
        }
        await simulateClickSquare(getBoundsFromCoords(move.substring(2)), 0.8, pathB);
        if (halfClicked === move.substring(0, 2)) halfClicked = null;   // both clicks landed
        const dueEnd = (approachMs + travelMs) - (Date.now() - started);
        if (dueEnd > 0) await promiseTimeout(dueEnd);
    }

    async function waitOutHistoryView() {
        const until = Date.now() + HISTORY_HOLD_MS;
        while (chesscomViewingHistory() && Date.now() < until) {
            if (superseded()) return;
            await promiseTimeout(100);
        }
    }

    async function waitOutThink(ms) {
        const until = Date.now() + ms;
        // only a think the panel drew (think != null); a premove's 0 never reaches DRIFT_MIN_THINK_MS
        const cancelDrift = think != null ? armThinkDrift(ms, boardBounds) : () => {};
        while (await thinkWait(until - Date.now())) {
            if (superseded()) return cancelDrift();
            if (!is4PC() && pendingForPush && !boardStillMatchesAnalysis(pendingForPush)) return cancelDrift(); // moved on
        }
    }

    async function performSimulatedMoveSequence() {
        await waitOutThink(plannedThinkMs(think));
        await waitOutHistoryView();
        // Direct Moves: no cursor travel and no promotion picker, so Move Time does not apply. Unconfirmed
        // (no socket yet, no answer in time) falls through to the clicks; a late echo then shows as a board
        // that moved on, which the clicks' own check drops.
        if (direct && directMoveWanted(move)) {
            if (!stillPlayable()) return false;
            const played = await directMove(move);
            if (played) {
                lastAimed = `${move}->DIRECT (${site === 'lichess' ? 'game socket' : 'board API'})`;
                return;
            }
            if (played === false) {
                lastAimed = `${move}->NOT SENT (an earlier direct move still waits for its echo)`;
                // That echo never coming (a frame the server lost) left the turn sitting for good: nothing
                // else pushes a board that does not change. Past the probe's own wait, still the same
                // board and no newer session: the panel is asked again, and the probe sends this time.
                const forPush = pendingForPush, gen = moveGen;
                setTimeout(() => {
                    if (moveGen === gen && !moving && boardStillMatchesAnalysis(forPush)) repushAsResume();
                }, DIRECT_PENDING_RETRY_MS);
                return false;
            }
        }
        const total = plannedMoveMs() * (isDrop ? 1 : fittsScale(boardBounds, orientation, move.substring(0, 2), move.substring(2, 4)));
        // The Fitts-scaled move_time is the click budget: piece 25% + target 75%, or with a promotion
        // 20% + 55% + picker 25%. false = nothing landed: no picker, nothing to verify.
        if (config.variant === 'trapdoor' && (TrapDoorChess.inPlace(move) || ourTrapDoorHalfTurn(orientation))) return performPromotionInPlace(total);
        if (move[4]) {
            if (await performSimulatedMoveClicks(total * 0.20, total * 0.55, total) === false) return false;
            if (superseded()) return false;   // the picker may be the newer session's
            await simulatePromotionClicks(move[4], total * 0.25);
        } else {
            return performSimulatedMoveClicks(total * 0.25, total * 0.75, total);
        }
    }

    // Trap Door, c7c5q: the pawn on c7 becomes a queen there, and the queen goes to c5. The pawn is clicked twice, the
    // picker once, and the page then has the queen selected already (measured 23.12.2026): one more click on it would
    // let go of it, so only the target is clicked. A capture is dragged, see variantsPieceOn. With the first half on
    // the board already, only the second is played: a retry, or an answer that changed in between, which goes where
    // the turn was begun for. false = nothing landed.
    async function performPromotionInPlace(total) {
        await warmClicker();
        if (!stillPlayable()) return false;
        const standing = ourTrapDoorHalfTurn(orientation);
        const goesOn = (m) => TrapDoorChess.inPlace(m) && (!standing || (m.startsWith(standing.from) && m[4] === standing.promotion));
        const plan = [move, trapDoorBegun].find(goesOn);
        if (!plan) {
            dropMove({key: 'panel.msg.trap_finish_turn', text: 'Your new piece on {square} has to move now: play it yourself.', vars: {square: standing.from}},
                'DROPPED: a promotion stands half-way', {move, standing});
            lastAimed = `${move}->NOT CLICKED (${standing.from}=${standing.promotion} is already on the board)`;
            return false;
        }
        const from = plan.slice(0, 2), to = plan.slice(2, 4), promotion = plan[4], clickFrom = () => simulateClickSquare(getBoundsFromCoords(from), 0.8, cursorPathFor(total, total * 0.15));
        lastAimed = `${move}->${from}=${promotion}, then ${to} (${orientation})`;
        if (!standing) {
            trapDoorBegun = plan;
            // the second click opens the picker; the first does if the pawn was selected already
            for (let click = 0; click < 2 && !getPromotionSelection(promotion); click++) {
                await clickFrom();
                await promiseTimeout(60 + Math.random() * 60);
                if (superseded()) return false;
            }
            await simulatePromotionClicks(promotion, total * 0.25);
            for (const deadline = Date.now() + 1500; !trapDoorHalfTurn(); await promiseTimeout(40)) {
                if (Date.now() > deadline || superseded()) return;   // the caller sees that nothing was played
            }
            await promiseTimeout(60 + Math.random() * 60);
            if (superseded()) return false;
        }
        if (variantsPieceOn(to, orientation)) {
            await simulateDragSquares(getBoundsFromCoords(from), getBoundsFromCoords(to), 0.8, Math.max(total * 0.45, DRAG_MIN_MS));
            return;
        }
        if (!variantsSelected(from, orientation)) await clickFrom();
        if (superseded()) return false;
        await simulateClickSquare(getBoundsFromCoords(to), 0.8, cursorPathFor(total, total * 0.45));
    }

    return performSimulatedMoveSequence();
}

// Autoplay clicks can silently fail (an animation, a resize, a promotion race): play the move, then
// CONFIRM the move list grew, else retry. Any growth counts as success, even with the opponent's
// reply in, so a move is never re-fired into a changed position.
async function simulateMoveVerified(move, deselect, verify, think = null, retries = 2, before = null,
                                    sessionGen = undefined) {
    if (!DROP_RE.test(move ?? '') && !UCI_RE.test(move ?? '')) {
        return simulateMove(move, deselect); // invalid -> simulateMove logs + no-ops
    }
    // The `deselect` lead click recovers a stale selection, so only a retry (before !== null) gets
    // it; the first attempt's is decided at click time (see performSimulatedMoveClicks).
    const ds = (before !== null) ? deselect : null;
    const firstAttempt = before === null;   // read now: `before` is filled in below
    // A BLIND premove (verify=false, decided by the panel from the side to move) is queued by the site
    // and not in the move list until the opponent moves; retrying would clobber it. One attempt.
    if (!verify) return simulateMove(move, ds, think, sessionGen);
    // The count is read ONCE, before the first attempt, and POLLED: chess.com's list can update late,
    // and a re-read `before` made a landed move look failed and replayed it into a changed board.
    // ChessBase and BlitzTactics have no move list, so they compare the board instead; so do chess.com
    // puzzles and lichess Storm/Racer, whose list is EMPTY rather than missing: counted, every landed
    // puzzle move read as failed and cost a 1.5 s retry and a false "board moved on".
    const recs = getMoveRecords();
    const noList = recs === undefined || (!recs.length && isPuzzlePage() && !getMoveContainer());
    const listed = () => {
        const now = getMoveRecords();
        // a promotion on the spot with the new piece still to move is no move yet
        return (now?.length ?? 0) - (config.variant === 'trapdoor' && trapDoorHalfTurn(now) ? 1 : 0);
    };
    const progress = () => noList ? tryScrapePosition() : listed();
    const landed = () => { const now = progress(); return noList ? now !== 'no' && now !== before : now > before; };
    if (before === null) before = progress();
    // dropped or superseded = nothing clicked, nothing to verify (waiting kept `moving` set up to 4.5 s)
    // Direct Moves only here: a verified move is our own turn's; a blind premove has to queue on the site.
    // First attempt only: a retry clicks, so an answer that said played when nothing landed (a page faking
    // the probe's channel) costs one attempt, not every move of the game.
    if (await simulateMove(move, ds, think, sessionGen, firstAttempt) === false) return;
    // real elapsed time (see promiseTimeout): counted steps polled 30 real seconds in a hidden tab
    for (const deadline = Date.now() + 1500; Date.now() < deadline; ) { // poll up to 1.5s
        await promiseTimeout(50);
        if (landed()) { reportQueenedUnderpromotion(move); return; } // a move was played -> success
    }
    noteMissedMove(move);
    if (retries > 0) {
        console.warn(`Mephisto: move '${move}' did not register, retrying (${retries} left)`);
        // think=0: the think already happened on the first attempt
        return simulateMoveVerified(move, deselect, verify, 0, retries - 1, before, sessionGen);
    }
    console.warn(`Mephisto: move '${move}' failed to register after retries`);
    // Giving up must re-push: the unchanged board makes the same key, which lastPushKey and the
    // panel's `last_eval.fen !== fen` guard both swallow, leaving the answer unplayed.
    repushAsResume();
}

// A site set to queen by itself (lichess "Promote to Queen automatically: Always", chess.com "Always
// Promote to Queen") opens no picker and its move list grows all the same, so an underpromotion played
// as a queen read as a success. The square is read back once the move lands, and a queen where a
// rook, bishop or knight was asked for is said in the panel; the move itself cannot be taken back.
async function reportQueenedUnderpromotion(move) {
    if (!/^[a-h][1-8][a-h][1-8][rbn]$/.test(move ?? '') || (site !== 'lichess' && site !== 'chesscom')
        || isChesscomVariants()) return;
    const to = move.slice(2, 4), queen = (to[1] === '8') ? 'Q' : 'q';
    for (const deadline = Date.now() + 1000; Date.now() < deadline; await promiseTimeout(60)) {
        let piece;
        try { piece = puzBoard(scrapePositionPuz())?.[to]; } catch (e) { continue; }   // animating: read again
        if (!piece || piece.toLowerCase() === 'p') continue;
        if (piece === queen) {
            dropMove({key: 'panel.msg.promo_auto_queened', vars: {piece: move[4]},
                text: 'The site promoted to a queen instead of {piece}: turn off its automatic queen promotion so Autoplay can underpromote.'},
                'PROMOTION: the site queened an underpromotion', {move});
        }
        return;
    }
}

// Double premove: click each of our forced moves from->to back-to-back, no verify and no waiting for
// the opponent (a queued premove won't appear in the move list until they move). chess.com renders a
// premoved piece at its destination, so the second click lands on the right square. The popup only
// sends this when the whole 2-ply line is forced, so neither click can misfire.
async function simulatePremoveSequence(moves, sessionGen = undefined) {
    for (const move of moves) {
        // a real move superseded this blind session: the rest belong to a position already decided against
        if (sessionGen !== undefined && sessionGen !== moveGen) {
            bgLog('premove sequence superseded: remaining clicks abandoned', {left: moves.length});
            return;
        }
        await simulateMove(move, false, null, sessionGen);
    }
}

function simulatePvMoves(pv, sessionGen = undefined) {
    // clickableBoardBounds, not getBoard: ChessBase paints on a canvas and has no board element, so
    // every Puzzle Mode move there was dropped silently
    if (!clickableBoardBounds()) {
        bgLog('DROPPED: no board to click on', {site});
        noBoardRepush();
        return Promise.resolve();
    }

    function deriveLastMove() {
        function deriveCoords(square) {
            if (!square) return 'no';
            // measured per read: the first click raises the debugger infobar and reflows the board,
            // so a hoisted rectangle misnamed every later highlight and the line was abandoned
            const boardBounds = getBoard().getBoundingClientRect();
            const squareBounds = square.getBoundingClientRect();
            const xIdx = Math.floor(((squareBounds.x + 1) - boardBounds.x) / squareBounds.width);
            const yIdx = Math.floor(((squareBounds.y + 1) - boardBounds.y) / squareBounds.height);
            return getOrientation() === 'white'
                ? String.fromCharCode('a'.charCodeAt(0) + xIdx) + (8 - yIdx)
                : String.fromCharCode('h'.charCodeAt(0) - xIdx) + (yIdx + 1);
        }

        const [fromSquare, toSquare] = getLastMoveHighlights();
        return deriveCoords(fromSquare) + deriveCoords(toSquare);
    }

    async function confirmResponse(move, lastMove) {
        let runtime = 0;
        while (runtime < 10000) {
            // fixed 50 ms cadence: the panel's 1 s fallback poll would make puzzle replies crawl
            runtime += await promiseTimeout(50);
            try {
                const observedLastMove = deriveLastMove();
                if (observedLastMove !== lastMove) return observedLastMove === move;
            } catch (error) { /* retry on failure */ }
        }
        return false;
    }

    async function performSimulatedPvMoveSequence() {
        for (let i = 0; i < pv.length; i++) {
            // a newer move session owns the board: the rest of this line belongs to a moved-on position
            if (sessionGen !== undefined && sessionGen !== moveGen) {
                bgLog('puzzle line superseded: remaining plies abandoned', {left: pv.length - i});
                return;
            }
            if (i % 2 === 0) { // even index -> my move
                await simulateMove(pv[i], false, null, sessionGen);
            } else if (!await confirmResponse(pv[i], pv[i - 1])) { // odd index -> their move
                return;
            }
        }
    }

    return performSimulatedPvMoveSequence();
}

// A move time under this gets NO cursor path. A path is 3-40 awaited worker round trips per click,
// and the worker, without the renderer's priority, gets descheduled under load (a click reported
// workerMs 1466, only 132 ms inside chrome.debugger). At ~20 ms a dispatch, the 3-step floor is
// ~250 ms of motion, so less was never honoured. NOT zero: a press where the cursor never was is
// the giveaway, so a short move sends ONE mouseMoved (8 ms = one step at ~16 ms per step). Zero is
// for a hidden tab only (dispatchSimulateClick forces it).
const CURSOR_SNAP_MS = 8;
const CURSOR_PATH_MIN_MS = 200;
const cursorPathFor = (total, slice) =>
    (Number.isFinite(total) && total < CURSOR_PATH_MIN_MS) ? CURSOR_SNAP_MS : slice;
// A drag below this is not played as a drag (user call 09.08.2026): an optional toggle falls back to
// clicks, a forced drag (a drag-only ChessBase board) is floored: a snapped drag dropped captures silently.
const DRAG_MIN_MS = 250;
// The promotion picker click always gets a real path and at least this long, over Move Time if need
// be (user call 09.08.2026); only the picker leg is floored.
const PROMO_MIN_MS = 200;

// The site's promotion picker, when it is open on screen for THIS promotion; else null. It must sit over
// the move's target file, and the move's pawn must be gone from its from-square (it stood there in the
// analysed position): a picker left by another pawn's promotion onto the same square (axb8 vs cxb8) leaves
// this pawn in place, and the picker cannot say which pawn opened it.
const PICKER_RECHECK_MS = 1500;
function openPickerFor(move, forPush) {
    if (!UCI_RE.test(move ?? '') || move.length !== 5 || move[4] === 'k' || site === 'taketaketake' || isChesscomVariants()) return null;
    const ref = forPush || lastPushKey;
    const before = puzBoard(ref?.slice(ref.indexOf('|') + 1));
    const from = move.slice(0, 2);
    if (before?.[from]?.toLowerCase() !== 'p' || squareOccupied(from) !== false) return null;
    const el = getPromotionSelection(move[4]);
    const r = el?.getBoundingClientRect?.();
    if (!r || !(r.width > 0 && r.height > 0)) return null;
    const bb = clickableBoardBounds();
    if (!(bb?.width > 0)) return null;
    const side = bb.width / 8;
    const [xIdx] = squareIndex8(move.slice(2, 4), getOrientation() !== 'white');
    return Math.abs(r.x + r.width / 2 - (bb.x + (xIdx + 0.5) * side)) < side / 2 ? el : null;
}

// true/false whether a piece stands on `sq`, null when the board cannot be read. chess.com is read by the
// square class itself: under an open picker the promoting pawn can carry `dragging` where the full scrape
// expects its square class, and that scrape then fails as a whole.
function squareOccupied(sq) {
    if (site === 'chesscom') {
        const cls = `square-${sq.charCodeAt(0) - 96}${sq[1]}`;
        return [...getPieces()].some(p => p.classList.contains(cls));
    }
    const res = tryScrapePosition();
    const now = res === 'no' ? null : puzBoard(res);   // 'no' parses as an empty board
    return now ? !!now[sq] : null;
}

async function simulatePromotionClicks(promotion, travelMs = 250) {
    // taketaketake has no DOM picker (canvas app; it auto-queens)
    if (site === 'taketaketake') return;
    // The picker renders a frame or two AFTER the to-click, so poll up to ~1.5 s (one look left the
    // pawn stuck with the dialog open). ON SCREEN, not merely in the DOM: BlitzTactics mounts a 0x0
    // picker at page load, and its sizeless queen sent the click to the page's top-left corner.
    const onScreen = (el) => { const r = el?.getBoundingClientRect?.(); return r && r.width > 0 && r.height > 0 ? el : undefined; };
    let promotionChoice = onScreen(getPromotionSelection(promotion));
    for (const deadline = Date.now() + 1500; !promotionChoice && Date.now() < deadline; ) {
        await promiseTimeout(40);
        promotionChoice = onScreen(getPromotionSelection(promotion));
    }
    if (promotionChoice) {
        // never snaps: at least PROMO_MIN_MS (at the default Move Time the picker slice is below it)
        const promoMs = Math.max(travelMs, PROMO_MIN_MS);
        const started = Date.now();
        await simulateClickSquare(promotionChoice.getBoundingClientRect(), 0.8, promoMs);
        const due = promoMs - (Date.now() - started);
        if (due > 0) await promiseTimeout(due);
    } else {
        console.warn('Mephisto: promotion picker never appeared; move may need a retry');
    }
}
