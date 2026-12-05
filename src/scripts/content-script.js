let site; // the site that the content-script was loaded on (lichess, chess.com, blitztactics.com)
let config; // configuration pulled from popup
let startPosCache; // cache of non-standard starting positions as puzzle strings (to support chess960)
let moving = false; // whether the content-script is performing a move
let mephistoTabId = null; // this tab's id, so the popup iframe talks to ONLY this tab (see below)
let deferredWhileHidden = false; // an autoplay/premove was held because the tab wasn't focused/visible

// Background-play tracing. Quiet during normal play -- it only speaks when the tab is NOT active,
// which is exactly the situation that is hard to observe: you cannot watch the console of the tab
// you have tabbed away from while it happens, so the trail has to be there when you come back.
//
// It ALSO forwards to the service worker, and that is the point: the page's own console is useless
// here, because opening DevTools on the tab disables the very background throttling being
// investigated. The worker has a SEPARATE console in a separate window, so the game tab stays
// genuinely backgrounded while you read it. Fire-and-forget: tracing must never be able to break the
// thing it is tracing.
function bgLog(...args) {
    // Verbose logging is the explicit way to see everything, and it wins over every gate below.
    // The gate exists so ordinary play does not fill the worker console; it also spent three
    // sessions hiding the cause of a bug from the only person who could report it, so there is now
    // a switch that does not require guessing which incantation turns the trace back on.
    // Premove additionally keeps it live in the foreground, because the move-guard decisions it
    // logs (a dropped move, a superseded premove) are foreground symptoms.
    if (config?.verbose_log) return bgLogAlways(...args);
    if (tabActive() && !config?.premove) return;
    bgLogAlways(...args);
}

// The same trace WITHOUT the foreground gate. For the four-player lane, which is one search per move
// (nowhere near enough volume to be worth suppressing) and is still being brought up. Gating it cost
// three sessions of "autoplay does nothing in 4PC" with no evidence: the lines that name the cause
// were silent in precisely the situation being investigated -- someone sitting in front of the board
// with the tab focused and Premove off.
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

// The tab is "active" only when it's the visible tab AND the window has system focus. `hasFocus()`
// stays true when focus is inside our floating-panel iframe (same top-level browsing context), so
// using the panel doesn't count as tabbed-away.
function tabActive() {
    return document.visibilityState === 'visible' && document.hasFocus();
}

// When the tab becomes active again after a move was held, re-scrape so the popup re-analyses the
// (still-current) position and re-issues the move -- now that we're allowed to click.
//
// The position has NOT changed while we were away, and both ends dedupe on exactly that: pushPosition
// drops a push whose key matches lastPushKey, and the popup skips analysis when last_eval.fen already
// equals the incoming fen. Two independent "nothing new here" guards, and between them the held move
// was never re-issued -- coming back to the tab just froze. Clear our key and mark the push a resume
// so the popup clears its own.
let resumePush = false; // next push is a resume: both dedupes must be bypassed for it
function resumeIfDeferred() {
    if (deferredWhileHidden && tabActive()) {
        deferredWhileHidden = false;
        resumePush = true;
        lastPushKey = lastDisplayKey = null;
        schedulePush();
    }
}
document.addEventListener('visibilitychange', resumeIfDeferred);
window.addEventListener('focus', resumeIfDeferred);
// Auto-Next held while away (heldWhileAway): a finished puzzle's end screen makes no further
// mutation, so the press would wait for one forever. Coming back is the trigger.
const advanceOnReturn = () => { if (tabActive()) try { maybeAdvancePuzzle(); } catch (e) { /* never break the page */ } };
document.addEventListener('visibilitychange', advanceOnReturn);
window.addEventListener('focus', advanceOnReturn);

// ask the background for our own tab id as early as possible (content-script sender.tab is always
// populated). The popup iframe uses it to message just this tab instead of the globally-active tab.
try {
    chrome.runtime.sendMessage({getTabId: true}, r => {
        if (!chrome.runtime.lastError) mephistoTabId = r?.tabId ?? null;
    });
} catch (e) { /* extension context not ready; popup falls back to active-tab messaging */ }

// The panel's box and the custom-start cache, per site. They used to sit in the SITE's localStorage,
// where a site can read them and an uninstall leaves them behind. Non-strings, so the settings
// export and import pass over them. Loaded once: the panel build and the start hunt wait for it.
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
            // moved out of the page once, whatever else happens to it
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

const DEFAULT_POSITION = 'w*****b-r-a8*****b-n-b8*****b-b-c8*****b-q-d8*****b-k-e8*****b-b-f8*****b-n-g8*****' +
    'b-r-h8*****b-p-a7*****b-p-b7*****b-p-c7*****b-p-d7*****b-p-e7*****b-p-f7*****b-p-g7*****b-p-h7*****' +
    'w-p-a2*****w-p-b2*****w-p-c2*****w-p-d2*****w-p-e2*****w-p-f2*****w-p-g2*****w-p-h2*****w-r-a1*****' +
    'w-n-b1*****w-b-c1*****w-q-d1*****w-k-e1*****w-b-f1*****w-n-g1*****w-r-h1*****';

// Read from the manifest, never typed here. It was a hand-maintained constant with a comment saying
// "bump on every content-script change", and it sat at 3.1.213 through eighty-one commits to this
// file -- so every diagnostics report and every page-console line named a build that had not been
// running for four releases. A version marker nobody can trust is worse than none.
const MEPHISTO_BUILD = (() => {
    try { return chrome.runtime.getManifest().version; } catch (e) { return '?'; }
})();
// BOOT. `site` is assigned here and everything downstream is dead without it: getBoard() returns
// undefined, scrapePosition bails on `if (!getBoard()) return;`, and NO position ever reaches the
// panel -- which then sits on the start position showing "try reloading the page".
//
// This hung off `window.onload` alone, and that event NEVER FIRES for a content script injected into
// a page that has already finished loading. Reloading the extension with a game open is exactly that
// case, so the extension came back dead on every tab that was already open, on every site. Reloading
// the PAGE fixed it, which is why it read as flaky rather than as the deterministic thing it is.
const bootContentScript = () => {
    console.log(`content-script build ${MEPHISTO_BUILD}`); // debranded: no product name in the page console (L8)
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
    // Mephisto now loads on EVERY site so a position can be read off any page (a video, a diagram,
    // a screenshot). On a site we have no scraper for there is simply nothing to detect: skip the
    // board hunt and let the panel run in manual mode -- set up a position by FEN, play moves on the
    // panel board, or capture one from the screen. Everything below this line is scraper-only.
    if (!site) return;
    determineStartPosition();
    // THE PANEL SURVIVES A PAGE LOAD IN ITS OWN TAB. Lichess loads a new page for every new game and
    // every rematch, and the panel went with the old one: it had to be reopened from the toolbar
    // each game. If this tab had it open, open it again. Chess sites only -- on any other site the
    // panel is something you opened for one page.
    try {
        chrome.runtime.sendMessage({panelWasOpen: true}, (r) => {
            if (chrome.runtime.lastError || !r?.open || overlayEl(PANEL_OVERLAY_ID)) return;
            toggleOverlay();
        });
    } catch (e) { /* worker asleep: the toolbar click still works */ }
};

// Already loaded (injected into an open tab) -> the load event is never coming, so boot ourselves.
//
// DEFERRED, not called here. `window.onload` fires after the WHOLE script has run, and boot reaches
// forward into things this file has not defined yet at this line -- `self.MephistoContent` (the
// panel's only way back to us) is ~200 lines below. Calling boot inline sent the config request out
// before the answer had anywhere to land, and the reply was dropped in silence. A task boundary
// reproduces onload's ordering exactly.
if (document.readyState === 'complete') setTimeout(bootContentScript, 0);
else window.addEventListener('load', bootContentScript);

function handleExtensionMessage(response, sender, sendResponse) {
    if (response.toggleOverlay) {
        toggleOverlay();
        return;
    }
    if (response.closeOverlay) { // sent to every tab when the user switches to toolbar-popup mode
        removeOverlay();
        notePanelState('closed');
        return;
    }
    if (response.hideOpponent !== undefined) {
        applyHideOpponent(response.hideOpponent);
        return;
    }
    if (response.dragSelect) {
        startDragSelect();
        return;
    }
    // The panel decided this game is over (Auto Resign / Auto Draw). It has the score; this side has
    // the buttons.
    if (response.gameAction) {
        doGameAction(response.gameAction);
        return;
    }
    if (response.detectVariant) {
        sendResponse({variant: detectVariant(), href: location.href, stated: variantIsStated()});
        return;
    }
    // The toolbar popup's way to the page's captured solution: it is an extension page, where
    // self.puzzleCaptureFor does not exist (audit 3.1.328 PAGE-4).
    if (response.puzzleCaptureFor) {
        sendResponse(puzzleCaptureFor(response.puzzleCaptureFor));
        return;
    }
    // Copy Diagnostics from the toolbar popup: the page-side fields only this world can fill. Read in
    // the popup they were the extension id and "no page script" (audit 3.1.330 SYSA-2, CONTEXT-4).
    if (response.diagContext) {
        let content;
        try { content = self.MephistoContent.status(); } catch (e) { content = 'status threw: ' + (e && e.message); }
        sendResponse({site: site || '', path: location.pathname, content});
        return;
    }
    if (response.queryfen) {
        // ALWAYS answer so the popup's in-flight poll guard clears immediately -- otherwise a poll
        // sent while we're mid-move (or before config) gets no reply and the board freezes for up
        // to the fallback timeout. While moving/unconfigured the DOM is transient, so answer 'no'
        // (skip); the next push or the >=1s fallback poll picks up the real position once we're idle.
        let res = 'no', orient;
        if (!moving && config) {
            res = tryScrapePosition();
            orient = getOrientation();
        }
        try {
            sendToPanel({ dom: res, orient: orient, mine: playerColor(), clocks: scrapeClocks(), fenresponse: true,
                          puzzlePage: isPuzzlePage(), fourPCPage: is4PC(),
                          oppRating: config?.engine === 'maia2' ? opponentRating() : null });
        } catch (e) {
            // extension was reloaded - this orphaned content-script can't reach it anymore
        }
        // Turn is shown by the panel's header king-switch (driven off the parsed FEN), not here.
        return;
    }
    if (moving) {
        // Stale latch? Break it here rather than waiting for a timer that may be throttled to a
        // crawl. Only once the budget this move was actually given has elapsed, so a legitimately
        // slow move (a long humanize think) is never cut off.
        if (movingSince && Date.now() - movingSince > movingBudget) {
            console.warn(`Mephisto: clearing a stuck move guard after ` +
                `${Math.round((Date.now() - movingSince) / 1000)}s (budget ${Math.round(movingBudget / 1000)}s)`);
            endMoving();
        } else if (response.automove && response.verify && movingSpeculative) {
            // A BLIND PREMOVE is in flight and a REAL move for the current position has arrived.
            // The premove was a guess about a position the opponent has now decided; this move is
            // the actual answer to what they played. Dropping the real one to protect the guess is
            // backwards, and it is why enabling Premove could stop autoplay entirely: with a chain
            // armed on nearly every move, a premove click session was in flight
            // most of the time, so the next real move kept landing on this guard.
            // Superseding is safe: the premove's clicks are already queued at the SITE, and this
            // move carries its own `deselect`, so it starts by clearing any half-made selection.
            bgLog('superseding an in-flight blind premove with the real move', {move: response.move});
        } else if (response.automove || response.premoves) {
            // Trace only: this is transient and self-correcting, and saying it in the panel on
            // every fast sequence is noise.
            (response.fourpc ? bgLogAlways : bgLog)('DROPPED: a previous move is still in progress (moving=true)');
            return;
        }
        // ANYTHING ELSE FALLS THROUGH. This guard exists to stop two CLICK SESSIONS overlapping --
        // it used to `return` for every message shape, so while a move was in flight the panel could
        // not draw a hint arrow, clear one, or repaint the eval bar. None of those touch the board;
        // they are drawing. Autoplay in four-player chess moves almost continuously, which is why
        // Help Mode looked like it drew nothing there while the same code worked on an 8x8 board.
    }
    if (response.automove) {
        // Manual Mode moves (response.manual) are triggered by YOUR keypress, so they're allowed even
        // with Autoplay off. Otherwise: never auto-move if Autoplay was turned off since the message.
        // `pv` is the shape a PUZZLE move arrives in -- without it this line read
        // `{move: undefined, premoves: undefined}` for every database move, which is exactly the
        // case most likely to be under investigation when someone is reading this log.
        // Ungated for four-player moves: this line and the two guards under it are the ones that say
        // WHY a move never reached the board, and the gate hid them from the only person who could
        // have reported them.
        const alog = response.fourpc ? bgLogAlways : bgLog;
        alog('automove received', {move: response.move, pv: response.pv, premoves: response.premoves,
            autoplay: config.autoplay, background_play: config.background_play, moving,
            visible: document.visibilityState, focused: document.hasFocus()});
        // `config` here is the CONTENT SCRIPT's copy, pushed separately from the panel's. The panel
        // already decided to send this move against its own copy, so a disagreement between the two
        // drops a move the user did ask for -- which is what the log above exists to make visible.
        // Trace only. The panel does not SEND a move with autoplay off, so this fires only when the
        // two config copies disagree -- and the toggle is on screen anyway, so a panel line saying
        // what the switch already says is noise.
        if (!config.autoplay && !response.manual) { alog('DROPPED: autoplay is off'); return; }
        // undetectability: don't click while the tab is backgrounded/unfocused -- a human wouldn't
        // move while tabbed away, and "moved while hidden" is an easy anomaly to flag. It's still our
        // turn (or a queued premove), so the position is stable: hold the move and re-scrape the
        // instant the tab is active again, which makes the popup re-issue it. Opt out with background_play.
        if (!config.background_play && !tabActive()) {
            // tabActive() is visibility AND document.hasFocus(), so an open DevTools window on the
            // game tab counts as inactive -- autoplay stops the moment you go to read the console
            // about autoplay not working, which is its own small trap.
            // Trace only, and necessarily so: by definition you are not looking at this panel when
            // it happens.
            alog('DEFERRED: tab inactive and Background Play is off');
            deferredWhileHidden = true;
            return;
        }
        // The board must still be the position the panel analysed (see boardStillMatchesAnalysis).
        // If it moved on, throw this move away and re-scrape: the panel re-analyses what is actually
        // there. Never click into a position the move was not computed for.
        // boardStillMatchesAnalysis re-scrapes through the 8x8 path and compares against the
        // analysed FEN. On a 14x14 board that comparison can never succeed, so it dropped every 4PC
        // move after the first. The lane has its own protection: it re-analyses whatever is actually
        // on the board, and a move computed for a stale position simply loses to the next scrape.
        // Kept for the SECOND check, taken after the think delay -- see performSimulatedMoveClicks.
        // One module var is enough: `moving` already forbids two click sequences at once.
        pendingForPush = response.forPush || null;
        pendingManual = !!response.manual;
        if (!response.fourpc && !boardStillMatchesAnalysis(response.forPush)) {
            dropMove('The board moved on while it was thinking - re-analysing.',
                'DROPPED: board no longer matches the analysed position');
            mismatchAborts++;
            console.warn(`Mephisto: board changed since the analysed position -- move dropped, re-scraping (${mismatchAborts} so far)`);
            // BOTH dedupes, not just ours. Clearing lastPushKey lets the re-push leave here, but the
            // popup has its own guard (`last_eval.fen !== fen`) and the position we are re-pushing is
            // very often the SAME one -- so without `resume` the push arrived and was silently
            // swallowed at the far end. That is the whole "it drops the move and then never
            // re-scrapes" failure: the warning above fired, and nothing ever followed it.
            lastPushKey = lastDisplayKey = null;
            resumePush = true;
            pushWhenSettled();
            return;
        }
        // apply the think/move timing the popup read FRESH from storage for this move, so changing the
        // Think/Move Time sliders mid-game takes effect on the very next move (not the game-start snapshot)
        if (response.timing) Object.assign(config, response.timing);
        const gen = beginMoving(response.think, response.verify === false);
        // A REJECTED click (dispatchSimulateClickInner / dispatchSimulateDrag rethrow) escaped every
        // chain below: the try catches sync throws only and `.finally` merely released the guard.
        // Worse, the rejection also skipped simulateMoveVerified's dedupe reset, so the unchanged
        // board produced the same push key, both dedupes swallowed it, and the panel sat on an
        // unplayed answer until the opponent moved (C5). Same recovery as the mismatch abort.
        const failed = (e) => {
            console.warn('Mephisto: automove failed:', e);
            // A click Chrome refuses is refused the same way on every retry, so re-pushing only
            // replayed the move every few seconds until the clock ran out. The panel shows the reason;
            // the next position (the move played by hand) tries again (audit 3.1.330 SWALLOW-1).
            if (e?.clickRefused) return;
            lastPushKey = lastDisplayKey = null;
            resumePush = true;
            schedulePush();
        };
        try {
            // Dispatch on the SHAPE OF THE MESSAGE, never on our own copy of the config.
            //
            // This used to branch on `config.puzzle_mode`, but the popup picked the shape it sent
            // from ITS copy of the config and these are two separately-synced snapshots. Whenever
            // they disagreed -- the window around any Puzzle Mode toggle, hotkey or options page,
            // and the panel's config is a snapshot -- the wrong reader ran: `simulatePvMoves`
            // against a message carrying `move`, or `simulateMoveVerified` against one carrying
            // `pv`. Either way the argument was undefined, no click was ever issued, and
            // `.finally(endMoving)` tidied up behind it, so autoplay simply skipped a move with
            // nothing stuck and nothing logged. The sender already decided; read what it sent.
            if (response.fourpc && !is4PCGame()) {
                dropMove('This four-player board is not playable - open a game or the analysis board.',
                    'DROPPED: 4PC move outside a game url', {path: location.pathname});
                endMoving();
            } else if (response.fourpc) {
                // FIRST, and on an explicit flag: 4PC must not be reachable by shape inference,
                // which is how Puzzle Mode silently stole these moves into the 8x8 simulator.
                simulateMove4PC(response.move, response.think ?? null, gen).catch(failed).finally(() => endMoving(gen));
            } else if (response.pv) {
                simulatePvMoves(response.pv, gen).catch(failed).finally(() => endMoving(gen));
            } else if (response.premoves) {
                simulatePremoveSequence(response.premoves, gen).catch(failed).finally(() => endMoving(gen));
            } else if (response.move) {
                simulateMoveVerified(response.move, response.deselect, response.verify, response.think ?? null,
                                     2, null, gen)
                    .catch(failed).finally(() => endMoving(gen));
            } else {
                // No move in a message that claimed to carry one. Nothing to click, so release the
                // guard rather than sitting on it until the watchdog.
                endMoving();
                console.warn('Mephisto: automove with no move to play -- ignored');
            }
        } catch (e) {
            endMoving(); // a sync throw (e.g. board vanished) must not leave `moving` stuck true
            console.warn('Mephisto: automove failed:', e);
        }
    } else if (response.pushConfig) {
        // A COPY. The in-page panel calls handle() in this same realm, so `response.config` IS the
        // panel's own config object, and the automove's Object.assign(config, response.timing) then
        // wrote one move's paced/time-trouble timing into the panel's settings, where fresh_timing
        // falls back to it for every later move (audit 3.1.331 CONTENT1-1). The toolbar popup's
        // messages are already copies; this makes the in-page path behave the same.
        config = {...response.config};
        // The Move Time SETTING, kept apart from config.move_time: every automove overwrites that with
        // the clock-paced value for one move, and the Drag Pieces gate must not follow it (CONTENT2-1).
        config.move_time_setting = config.move_time;
        applyHideOpponent(!!config.hide_opponent); // follows the setting on every config push
        syncUserArrowWatch();                      // Evals on Your Arrows, likewise
        maybeCheckStreamer();   // opt-in; one lookup per opponent, skipped entirely when off
        // config in hand = we can scrape. Start the event-driven pipeline and sync the panel
        // immediately (a re-opened panel must not wait for the next board mutation or fallback poll).
        startPositionObserver();
        lastPushKey = lastDisplayKey = null; // config may change how we scrape (variant) -> never dedupe across configs
        schedulePush();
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
        // The panel's own Opacity / Dock rows. Per-site, so it is stored here rather than in the
        // settings: see saveOverlayBox.
        const st = response.panelStyle;
        // isFinite, not typeof: `typeof NaN === 'number'`, and Math.min(100, NaN) wrote
        // `opacity: NaN` (ignored by CSS) and saved it as null.
        if (Number.isFinite(st.opacity)) panelOpacity = Math.max(40, Math.min(100, st.opacity));
        if (['free', 'left', 'right'].includes(st.dock)) panelDock = st.dock;
        applyPanelStyle();
        const wrap = overlayEl(PANEL_OVERLAY_ID);
        if (wrap) saveOverlayBox(wrap);
    } else if (response.panelStyleRead) {
        // ...and the panel asks for them when it opens, since they do not live in its config.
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
        // ALSO to the worker console, unconditionally -- not through bgLog, whose foreground gate
        // (tab active and premove off -> silent) exists for the premove trace and would hide a
        // panel-side diagnostic exactly while someone is sitting there watching the board. This is
        // where every other Mephisto trace lands, so it is where people look.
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
    // THE HALF OF THE STORY NO REPORT HAS EVER CARRIED. Every scrape sits behind
    // `if (!moving && config)` and answers 'no' in silence, so a content script that never received
    // its config is indistinguishable from a page with no board -- the panel just sits on the start
    // position telling you to reload. One line in the diagnostics separates them for good.
    status: () => [
        `config=${config ? 'yes' : 'NO -- nothing can be scraped without it'}`,
        `asks=${configTries}`,
        `site=${site || 'UNSET'}`,
        `observer=${positionObserver ? 'on' : 'off'}`,
        `board=${(() => { try { return getBoard() ? 'found' : 'not found'; } catch (e) { return 'threw'; } })()}`,
        `moving=${moving ? 'yes' : 'no'}`,
        // Whether the page-world probe was ever heard from AT ALL, and what it captured. "Off" and "on
        // but nothing captured" look identical from the outside, and the second one is the report
        // worth having: it means the site changed its payload, not that the user forgot the toggle.
        `puzzleProbe=${puzSid ? 'connected' : 'never announced'}`,
        `puzzleCaptures=${puzzleCaptures.size} seen=${puzzleSeen} unread=${puzzleUnread} rejected=${puzzleRejected}`,
        puzzleSample ? `puzzleLast=${puzzleSample}` : null,
        lastScrapeFail ? `lastScrapeFail=${lastScrapeFail}` : null,
        // WHAT THE LAST MOVE ACTUALLY AIMED AT, in squares. A wrong move on the board is one of two
        // completely different faults -- the answer was wrong, or the answer was right and the
        // CLICKS went somewhere else -- and they need opposite fixes. Reading it back as squares
        // (from the same rect and orientation the clicks were computed with) is what tells them
        // apart, and it is here rather than in the trace because bgLog is suppressed while the tab
        // is focused, which is precisely when someone is watching it happen.
        lastAimed ? `lastAimed=${lastAimed}` : null,
        // What the page thread was actually asked to do, and what it did: the gap between them is
        // the coalescing, and a report from a machine that felt slow says which side to look at.
        `overlay=${overlayDraws}/${overlayMsgs} drawn/asked`,
        `scrape=${scrapeCount} avg ${scrapeCount ? (scrapeMs / scrapeCount).toFixed(1) : 0}ms`,
    ].filter(Boolean).join('  '),
    detectVariant: () => ({variant: detectVariant(), href: location.href, stated: variantIsStated()}),
    // popup.js's apply_explorer calls this when the overlay is shown/hidden, so the fixed-size box
    // grows to fit the book block instead of clipping it (the overlay never scrolls).
    setPanelBook: (on) => setPanelBook(on),
    // the panel's hotkey dispatcher calls this: the title bar's minimize button lives out here, so
    // the key has to be answered out here too
    toggleMinimize: () => toggleMinimizeOverlay(),
    // popup.js's apply_compact calls this: the panel is a fixed-size scaled box, so hiding its
    // contents can't shrink it -- see setPanelCompact. Also keeps the title-bar icon in sync when
    // the panel boots with a compact state remembered from last time.
    setPanelCompact: (on) => {
        setPanelCompact(on);
        const icon = overlayEl(PANEL_OVERLAY_ID)?.querySelector('.mephisto-overlay-compact');
        // the glyph only -- `icon.textContent` would take the shortcut hint with it
        const glyph = icon?.querySelector('.mephisto-bar-glyph') || icon;
        if (glyph) glyph.textContent = on ? '▤' : '▣';
    },
    // Settings that need a full engine re-init (engine/variant/elo) used to reload the popup page.
    // In-page that would reload the SITE, so tear the panel down and rebuild it: fresh config, fresh
    // engine, same effect. See panel_reload() in popup.js.
    reopenPanel: async () => { removeOverlay(); await toggleOverlay(); },
    // the panic key's landing: suspend + remove + clear the eval bar and every arrow, in one call
    // and the panel's own X, which is why it notes the close: a tab that closed it keeps it closed
    closePanel: () => { removeOverlay(); notePanelState('closed'); },
};

// ------------------------------------------------------------------------------------------
// Hotkeys. Keys land on the GAME page, so the listener lives here (isolated world); it maps the key
// to an action and hands it to the panel (do_hotkey in popup.js). Bindings are ACTION -> key-combo
// in config.hotkeys (one JSON key -> rides along in settings export/import); defaults + merge live in
// config-store.js so the listener, the rebind UI and the panel labels can't drift.
// canonical combo string for a keydown: "Alt+a", "Ctrl+Shift+k", " " (space), "ArrowUp", "?".
// The rule itself lives in config-store.js so the options page stores exactly what this compares.
function hotkeyString(e) {
    return MephistoConfig.hotkeyString(e);
}
// exposed so the options page can capture a new binding with the same normalization
self.MephistoHotkeyString = hotkeyString;

document.addEventListener('keydown', (e) => {
    if (!self.MephistoPanel?.isBooted?.()) return; // no in-page panel -> don't swallow the site's keys
    const t = e.target;
    if (isTextEntry(t)) return; // typing
    // ...but a key pressed inside OUR panel never looks like typing from out here: the shadow root is
    // mode:'closed', so the event is retargeted to the host DIV and composedPath() stops there. The
    // test above therefore passed for every keystroke into the panel's own FEN box, and typing a FEN
    // fired a hotkey per character. We hold the closed root, so ask it who actually has focus.
    if (t === overlayHost && isTextEntry(overlayRoot?.activeElement)) return;
    const pressed = hotkeyString(e);
    const bindings = MephistoConfig.hotkeys();
    for (const action in bindings) {
        if (bindings[action] && bindings[action] === pressed) {
            // only swallow the key if the panel actually acted on it -- so e.g. Space stays a page
            // scroll while Manual Mode is off (its handler returns false there).
            if (self.MephistoPanel.hotkey(action)) { e.preventDefault(); e.stopPropagation(); }
            return;
        }
    }
    // A macro is its steps pressed in order: each goes through MephistoPanel.hotkey, the very call
    // a single key makes, so a step behaves exactly like its own key (Space inert with Manual Mode
    // off, and so on). It stops when a step takes the panel away (panic) -- the rest would flip
    // checkboxes on a panel that is gone. Swallowed if ANY step acted, same contract as one key.
    for (const macro of MephistoConfig.hotkeyMacros()) {
        if (!macro.key || macro.key !== pressed) continue;
        let acted = false;
        for (const step of macro.steps) {
            if (!self.MephistoPanel?.isBooted?.()) break;
            if (self.MephistoPanel.hotkey(step)) acted = true;
        }
        if (acted) { e.preventDefault(); e.stopPropagation(); }
        return;
    }
}, true);

// Deliver a scrape/clock push to whichever panel is live: the in-page one shares our realm (direct
// call); the toolbar popup is a real extension page and needs runtime messaging.
function sendToPanel(msg) {
    // returns a promise for the in-page panel so a click dispatch can be awaited (its cursor travel
    // paces the move); pushes ignore the return.
    if (self.MephistoPanel?.isBooted?.()) { return self.MephistoPanel.onContentMessage(msg); }
    try { return chrome.runtime.sendMessage(msg); } catch (e) { /* orphaned content-script after a reload */ }
}

// ------------------------------------------------------------------------------------------
// In-page overlay: the whole Mephisto panel (popup.html) injected into the page as a
// draggable floating window, like Chessvision's. Toggled by clicking the toolbar icon.
// Unlike the anchored popup it can be moved anywhere and stays open while you play.

// `k` is antichess, where a pawn may promote to a king; no other variant's engine prints one.
const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbnk]?$/;
const PANEL_OVERLAY_ID = 'mephisto-overlay';
const RESTORE_BADGE_ID = 'mephisto-restore-badge';
const COMPACT_H = 280;     // compact: status/move/score + up to 4 lines, and the 7 mid-game toggles
                           // (board + full settings hidden). Keep in sync with popup.css .mephisto-compact
let panelCompact = false;  // popup.js owns the setting; this mirrors it for the sizing math below
const BOOK_H = 132;        // extra height for the opening-explorer overlay (heading + 5 book moves at
                           // 21px, no scrolling). Keep in sync with popup.css body.mephisto-book.
let panelBook = false;     // likewise mirrored: the overlay only grows the panel while it's shown
const panelH = () => panelCompact ? COMPACT_H : (POPUP_H + (panelBook ? BOOK_H : 0));
const POPUP_W = 568;       // the popup page's fixed layout size (popup.css html,body)
const POPUP_H = 646; // matches popup.css body height (whichever column is taller)
const OVERLAY_SCALE = 0.8; // default render scale for fresh installs; resizing the panel persists a width

// 1b (anti-detection): every injected node -- the panel + its chrome-extension:// iframe, the
// restore badge, the on-board hint arrows and the eval bar -- lives inside a single CLOSED shadow
// root under one unstyled, attribute-less host div. A page cannot pierce a closed shadow root:
// `document.querySelector('[id^="mephisto-"]')` finds nothing, `host.shadowRoot` is null, and
// enumerating `<iframe>`s can't reach the panel's extension-URL frame. The internal ids keep the
// `mephisto-` prefix on purpose -- they're only reachable from inside this closed root, so renaming
// them would add churn for zero extra hiding. Lazily created once per tab.
let overlayHost = null;
let overlayRoot = null;

// THE PANEL IS THE TOP LAYER. Everything Mephisto draws on the board (arrows, the eval bar, the eval
// history and live stats, the move badge, the status banner) sits one level BELOW the panel's
// 2147483646. They used to share it, or sit above it, and being appended after the panel they
// painted over it -- the eval bar beside the board showed through a panel docked on that side
// (3.1.321 audit). Only the screen-select veil, which must cover everything, stays above.
const BOARD_OVERLAY_Z = 2147483645;

function getOverlayRoot() {
    if (overlayRoot && overlayHost && overlayHost.isConnected) return overlayRoot;
    overlayHost = document.createElement('div'); // no id / class / attributes to grep for
    // The host must NOT establish a containing block (no position/transform/filter/contain), so the
    // absolutely-positioned board overlays inside still resolve against the document exactly as they
    // did when they were direct children of <body>.
    document.body.appendChild(overlayHost);
    overlayRoot = overlayHost.attachShadow({mode: 'closed'});
    // TYPING IN THE PANEL STAYS IN THE PANEL. Key events are composed, so they left the closed root
    // retargeted to the bare host div; a site handler that ignores keys only when the target is an
    // INPUT saw a plain div and acted, so typing a FEN or arrowing a Quick Settings number stepped
    // lichess's board through history or flipped it, and the page could log every character
    // (audit 3.1.328 PAGE-2). Stopped at the root, bubble phase, only while an editable inside has
    // focus: our own capture-phase listeners have run by then, and a focused panel BUTTON still lets
    // the site's keys through as before.
    // The text events are composed too: a page listener for paste read a pasted FEN from
    // clipboardData, and beforeinput/input carried every typed character in e.data (audit 3.1.329
    // PAGE-5). Same stop, same gate. Blink's legacy textInput carries the same text in e.data and is
    // composed as well (audit 3.1.337 STORES-1).
    // The KEY gate is text entry only (isTextEntry): a clicked Quick Settings checkbox or a chosen
    // panel select keeps focus, and counting those as typing swallowed every key, the site's and
    // our own Panic included, until the page was clicked (audit 3.1.330 CLICKB-1, measured). The
    // text events keep the wider gate: a checkbox or select fires `input` too, and the site has no
    // use for it.
    const root = overlayRoot;
    for (const type of ['keydown', 'keyup', 'keypress']) root.addEventListener(type, (e) => {
        if (isTextEntry(root.activeElement)) e.stopPropagation();
    });
    for (const type of ['beforeinput', 'input', 'textInput', 'paste', 'cut', 'copy',
                        'compositionstart', 'compositionupdate', 'compositionend']) root.addEventListener(type, (e) => {
        const f = root.activeElement;
        if (f && (f.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName))) e.stopPropagation();
    });
    return overlayRoot;
}

// Does a key pressed on this element type text? Text-like inputs, textareas and contenteditable
// only. A checkbox, radio, range, button or select holds focus after a click but takes no text,
// so the hotkeys and the site's keys must keep working there (audit 3.1.330 CLICKB-1). A missing
// `type` is the DOM default, text.
function isTextEntry(el) {
    if (!el) return false;
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT' && /^(text|search|url|email|password|number|tel)$/i.test(el.type || 'text');
}

// look up one of our overlay nodes inside the shadow root (replaces document.getElementById)
function overlayEl(id) {
    return overlayRoot ? overlayRoot.querySelector(`#${id}`) : null;
}

// The capture-phase half of the root's stop, called from key-guard.js, whose window capture
// listeners are registered at document_start and so run before any the page adds. The root's
// bubble-phase stop comes after every page capture listener, which still read the typed keys, e.data
// and pasted text (audit 3.1.330 PAGEA-5). A trusted event from the host while a text field in the
// panel has focus is stopped here, before the page sees it, and a non-composed copy is handed to
// that field, so the panel's own listeners (Enter in the FEN box) still run and cannot leak it
// again. The original keeps its default action (the text still goes in); a copy whose
// preventDefault was called cancels it. Untrusted events are left alone: a page could dispatch one at
// the host to drive the panel through this hand-back.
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

// Opacity and the dock edge ride in the SAME per-site record as the geometry, because they are the
// same kind of fact: where and how this panel sits on THIS site. They are deliberately not in
// chrome.storage with the settings -- a panel parked on the right of lichess has no business moving
// the one on chess.com.
let panelOpacity = 100;     // percent; 100 = as it always was
let panelDock = 'free';     // free | left | right
// The window listeners one open of the panel registers (drag/resize mousemove + mouseup, the dock
// resize). They close over the whole injected panel DOM, and removeOverlay used to remove none of
// them: every reopenPanel (engine/variant/Elo change) pinned one more dead panel in memory (C1).
let overlayListeners = null;
// Which open of the panel is current. The placeholder carries PANEL_OVERLAY_ID so a second click
// dismisses it, but the first toggleOverlay was still parked on the asset wait and built the panel
// anyway when the worker answered; a third click meant two panels and initPanel twice. A bump on
// every close, a compare after every await.
let overlayOpenGen = 0;
function saveOverlayBox(wrap) {
    const r = wrap.getBoundingClientRect();
    saveSiteValue('box', {left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width),
                          opacity: panelOpacity, dock: panelDock});
}

// Apply both to the panel that exists right now. Called on load, on a change from the panel's own
// controls, and on a window resize -- a docked panel that did not follow a resize would end up
// half off screen, which is the whole reason to dock it.
function applyPanelStyle() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    if (!wrap) return;
    // Minimized is opacity 0: written here on any resize, it came back as an unclickable ghost.
    if (!overlayEl(RESTORE_BADGE_ID)) wrap.style.opacity = String(Math.max(40, Math.min(100, panelOpacity)) / 100);
    if (panelDock === 'free') return;
    // Right docks with `right: 0`, not a left of innerWidth - width: innerWidth counts a classic
    // vertical scrollbar, so the panel's last 15-17 px (the resize grip, part of the close button)
    // sat under it on Windows. A fixed box's right edge resolves against the viewport WITHOUT the
    // scrollbar, as the undocked default's does, and it stays docked when a scrollbar comes or goes
    // with no resize event (audit 3.1.330 CLICKB-4).
    if (panelDock === 'right') { wrap.style.left = 'auto'; wrap.style.right = '0px'; return; }
    wrap.style.right = 'auto';
    wrap.style.left = '0px';
}

function readOverlayBox() {
    try {
        const box = siteValues?.box;
        if (!box || !(box.width > 0)) return null;
        // Adopted before the clamping below so a saved record restores the whole look, not just
        // the position. Both are validated here rather than at use: junk in storage must not be
        // able to draw an invisible panel with no way back to it.
        panelOpacity = (typeof box.opacity === 'number' && box.opacity >= 40 && box.opacity <= 100)
            ? box.opacity : 100;
        panelDock = ['free', 'left', 'right'].includes(box.dock) ? box.dock : 'free';
        // A non-numeric left/top clamps to NaN, `top: NaNpx` is dropped as invalid, and the fixed
        // box falls to its static position below the fold: the invisible panel this comment
        // promises against. Look, opacity and dock are already adopted above; only the geometry
        // is refused.
        if (!Number.isFinite(box.left) || !Number.isFinite(box.top)) return null;
        // clamp back into the viewport (saved on a bigger screen / window since resized)
        const width = Math.min(Math.max(box.width, 340), Math.round(window.innerWidth * 0.95));
        const left = Math.min(Math.max(box.left, 0), window.innerWidth - 60);
        const top = Math.min(Math.max(box.top, 0), window.innerHeight - 40);
        return {left, top, width};
    } catch (e) {
        return null;
    }
}

// Drag a box around the board when auto-detection misses. The captured image is the VISIBLE tab at
// devicePixelRatio, so the CSS-pixel rect the user drags has to be scaled by that ratio to line up
// with the pixels the recogniser sees -- on a retina screen it is 2x and skipping this reads the
// wrong quarter of the screen.
let dragVeil = null;   // in the closed root with the other overlays, and with no name
function startDragSelect() {
    if (dragVeil) return;
    const veil = document.createElement('div');
    dragVeil = veil;
    veil.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;pointer-events:auto;' +
        'background:rgba(0,0,0,0.25)';
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;border:2px solid #14b8a6;background:rgba(20,184,166,0.15);display:none';
    const hint = document.createElement('div');
    hint.textContent = 'Drag a box around the board  ·  Esc to cancel';
    hint.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);' +
        'background:#1b1c22;color:#fff;padding:6px 12px;border-radius:6px;font:14px sans-serif';
    veil.appendChild(box); veil.appendChild(hint);
    getOverlayRoot().appendChild(veil);

    let sx = 0, sy = 0, dragging = false;
    const done = () => {
        veil.remove(); dragVeil = null; document.removeEventListener('keydown', onKey, true);
        // removeOverlay and the toolbar-popup disconnect keep the host while the veil is up and leave
        // it to this tear-down, which never took it down: an empty div and closed root stayed in the
        // site's body (audit 3.1.335 CONTENT1-4). Every overlay of ours has an id, so none left = unused.
        if (overlayRoot && !overlayRoot.querySelector('[id]')) { overlayHost?.remove(); overlayHost = null; overlayRoot = null; }
    };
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
        done();
        if (crop.w < 40 * r || crop.h < 40 * r) return; // a stray click, not a selection
        // Hand it back to the panel, which re-runs the recognise path with detection skipped. Only
        // the FLOATING panel shares this realm; in toolbar-popup mode the popup page is the panel and
        // Chrome closes it the moment you click the page to drag, so say so rather than no-op.
        if (self.MephistoPanel?.snapWithCrop) self.MephistoPanel.snapWithCrop(crop);
        else console.warn('Mephisto: drag-select needs the floating panel (the toolbar popup closes when you click the page)');
    });
}

// Blur the opponent's name and avatar on the PAGE (opt-in, off by default). Purely cosmetic and
// local -- it changes nothing the site sees. Worth knowing: this is the one feature that
// deliberately adds a <style> to the page, so it is off unless you ask for it.
// EVERY ONE OF THESE IS A GUESS ABOUT SOMEBODY ELSE'S MARKUP, and nothing else in this file
// corroborates them -- the scrapers read the board and the move list, never the player boxes. So
// when a site renames a class this list silently matches nothing, the stylesheet is injected over
// an empty set, and the setting looks broken with no error anywhere. That is exactly how it was
// reported. The list is broadened below, and applyHideOpponent now COUNTS what it matched so a
// future rename is a line in the diagnostics rather than a mystery.
// ONLY THE TOP BOX, the opponent's, as opponentUsername reads it (oppBox swaps it on a flipped
// board). The list named no side, so it blurred your own name and avatar too (audit 3.1.333
// CONTENT1-2); lichess's meta panel lists both players by colour and is left alone.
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

// IS THE OPPONENT STREAMING? Read their name off the TOP player box -- the board is always
// oriented with us at the bottom, so the top box is the opponent whichever colour we are. Only the
// name: the lookup that follows is a worker-side call to the site's own public directory (see
// streamerLookup), and it never leaves this tab's network log.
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
        // strip a rating suffix and any title prefix -- "GM Hikaru (3210)" -> "Hikaru"
        const name = raw.replace(/\s*\(\d+\)\s*$/, '').replace(/^(GM|IM|FM|WGM|WIM|WFM|CM|NM|WCM|WNM|LM|BOT)\s+/i, '').trim();
        if (/^[\w.-]{2,30}$/.test(name)) return name;
    }
    return null;
}
// The opponent's rating off the same top player box, for Maia-2's "use opponent's rating". Read
// only while that engine is selected -- like the name above, it is about a person, not a position.
// lichess: <rating>2893</rating> (checked on lichess TV); chess.com: the tagline rating (unverified
// markup -- the panel's own number box is the fallback either way).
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
// A FAILED LOOKUP WAITS BEFORE IT ASKS AGAIN (audit 3.1.330 SWALLOW-4): the un-latch below lets a 429
// or a sleeping worker recover, and this keeps an opponent whose lookup keeps failing from being
// asked on every config push, which would only prolong a rate limit. Same two minutes as the panel's
// LOOKUP_RETRY_MS: long next to a push, short next to a game.
const STREAMER_RETRY_MS = 2 * 60 * 1000;
let streamerFailed = null;  // {name, at}: the last lookup that failed
function maybeCheckStreamer() {
    if (!config.streamer_alert) return;
    const name = opponentUsername();
    if (!name || name === streamerAsked) return;
    if (streamerFailed?.name === name && Date.now() - streamerFailed.at < STREAMER_RETRY_MS) return;
    streamerAsked = name;
    // A FAILED LOOKUP UN-LATCHES. streamerAsked is set before the ask and nothing else resets it,
    // so an error answer (lichess cooling down, a 429, a worker that died mid-ask) used to end the
    // checks on that opponent for the life of the page, rematches included, while the worker
    // carefully never caches a failure (audit 3.1.330 SWALLOW-4). "Not live" is an answer and stays.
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
// The opponent's box, whichever way the board faces, plus lichess's meta panel by colour: a
// finished or reloaded lichess game has no .ruser-top row, only the panel that lists both players
// by colour, so the opponent's colour row is added there (the panel was left out in CONTENT1-2 and
// the release harness then matched nothing on the lichess fixture).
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
    // A STYLESHEET THAT MATCHES NOTHING IS INDISTINGUISHABLE FROM ONE THAT WORKS, from in here --
    // which is why this was reported as "does not work" with nothing to go on. Count instead, and
    // say so once. Re-counted on every config push and new position: these boxes render after the board.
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

function removeOverlay() {
    // Stop the search + go inert BEFORE tearing the panel DOM down, so nothing keeps burning cores
    // while the panel is closed. MephistoPanel.suspend also disposes the engine (offscreen dispose
    // plus native port close), so a closed panel costs nothing and reopening pays a normal engine init.
    try { self.MephistoPanel?.suspend?.(); } catch (e) { /* not yet booted */ }
    overlayOpenGen++;            // an open still waiting on its assets is cancelled by this close
    overlayListeners?.abort();   // the window listeners go with the panel they belong to (C1)
    overlayListeners = null;
    overlayEl(PANEL_OVERLAY_ID)?.remove();
    overlayEl(RESTORE_BADGE_ID)?.remove();
    dropPendingOverlay('evalbar');   // a queued frame must not repaint what we just took off
    dropPendingOverlay('hint');
    clearEvalBar();   // closing removes the iframe; the board overlays it drew must go too
    clearHintArrow();
    clearMoveClass();   // the badge is page furniture too
    for (const kind of ['hint', 'bar', 'moveClass']) overlayFollow(kind, null);
    clearInterval(userArrowTimer); userArrowTimer = null;   // nobody to rate them for now
    drawUserArrows([]);
    // The host div and its closed root go too: a closed panel, or the panic key, left them in the
    // site's body for the rest of the tab, with the panel's stylesheet and tooltip still inside
    // (audit 3.1.330 PAGEA-1). The next draw or open builds a fresh one (getOverlayRoot). Kept only
    // while a screen-select veil is up: its own Esc/mouseup tear-down is what clears dragVeil.
    if (!dragVeil) { overlayHost?.remove(); overlayHost = null; overlayRoot = null; }
    // The next config push starts it again. Left running, a closed panel scraped once per mutation
    // burst and sent each result to the worker, which kept it awake.
    positionObserver?.disconnect(); positionObserver = null;
    clearTimeout(pushDebounce); pushDebounce = null;
}

// THE TOOLBAR POPUP DRAWS HERE TOO, and closes on the click that plays the move. It holds this port
// for its whole life, so the disconnect is the one signal that it is gone: clear what it drew (arrows,
// eval bar, badge, user-arrow labels) and stop the scraping its config push started, as closing the
// floating panel does. Left alone they stayed on the board, frozen on the old position, until the
// page reloaded (audit 3.1.330 CLICKB-2 = PAGEA-2). An open floating panel owns them and is left
// alone. Not removeOverlay(): this tab's own panel copy is not the one that closed, so there is
// nothing of its to suspend or cancel.
chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'mephisto-toolbar-popup') return;
    port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (overlayEl(PANEL_OVERLAY_ID)) return;
        dropPendingOverlay('evalbar');
        dropPendingOverlay('hint');
        clearEvalBar();
        clearHintArrow();
        clearMoveClass();
        for (const kind of ['hint', 'bar', 'moveClass']) overlayFollow(kind, null);
        clearInterval(userArrowTimer); userArrowTimer = null;
        drawUserArrows([]);
        // ...and the host they were drawn in, as removeOverlay does: the cleared overlays left an
        // empty attribute-less div and its closed root in the site's body for the rest of the tab
        // (audit 3.1.330 follow-up L13, PAGEA-1's other way in). The next draw builds a fresh one.
        // A screen-select veil the popup started keeps it: its own tear-down clears dragVeil.
        if (!dragVeil) { overlayHost?.remove(); overlayHost = null; overlayRoot = null; }
        positionObserver?.disconnect(); positionObserver = null;
        clearTimeout(pushDebounce); pushDebounce = null;
    });
});

// Page unload = tab is going away (navigation, close, reload). Stop any running search cleanly so a
// long analysis doesn't keep a native host busy through the unload; the tab teardown itself frees
// the engine (tabs.onRemoved disposes the offscreen doc; the native Port dies with the page).
window.addEventListener('pagehide', () => {
    try { self.MephistoPanel?.suspend?.(); } catch (e) { /* */ }
});
// ...and a page that comes BACK (the browser's Back button restoring it from its cache) comes back
// with that suspended panel still on screen: visible, no engine, deaf to hotkeys, and the first
// toolbar click only closed it. Build it again.
window.addEventListener('pageshow', (e) => {
    if (!e.persisted || !overlayEl(PANEL_OVERLAY_ID)) return;
    removeOverlay();
    toggleOverlay();
});

// A FIXED height clips whatever the panel happens to be showing. Measured with five lines, the eval
// history, live stats and the FEN row all up: 648px of content inside a 540px box, `overflow: hidden`
// on the wrapper -- so the rows at the bottom, `next-move` among them, were not merely crowded, they
// were unreachable. panelH() only ever grew for the opening-explorer overlay, which is one of the
// many things that can appear.
//
// So the box grows to its CONTENT, with panelH() as the floor (nothing ever gets shorter than it was)
// and the viewport as the ceiling (a tall panel that runs off the screen is not an improvement). When
// the ceiling bites, popup.css lets the body scroll, so nothing is ever out of reach.
function panelContentH(frame) {
    const body = frame.querySelector('#mephisto-panel-body');
    return body ? body.scrollHeight : 0;
}

function resizePanelBox() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    const frame = wrap?.querySelector('.mephisto-panel-box');
    if (!wrap || !frame) return;
    const scale = wrap.offsetWidth / POPUP_W; // the live scale: the user may have resized the panel
    let h = panelH();
    if (!panelCompact) {                       // compact is a deliberate fixed shape; leave it alone
        const content = panelContentH(frame);
        const ceiling = Math.floor(Math.max(240, (window.innerHeight - 60) / (scale || 1)));
        if (content > h) h = Math.min(content, Math.max(h, ceiling));
    }
    frame.style.height = `${h}px`;
    wrap.style.height = `${Math.round(24 + h * scale)}px`;
}

// The panel re-renders constantly (every engine update rewrites the lines), so this watches for the
// content CHANGING SHAPE and re-sizes then -- debounced, and only when the height it would set is
// actually different, so a depth update does not touch the DOM at all.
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
            const want = Math.max(panelH(), panelCompact ? 0 : panelContentH(f));
            if (Math.abs(parseFloat(f.style.height) - want) > 1) resizePanelBox();
        }, 150);
    });
    obs.observe(body, {childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class']});
}

// Compact mode's resize half. popup.js owns the setting and the class on the panel body; hiding the
// contents can't shrink anything by itself, because the panel is a FIXED POPUP_W x POPUP_H box that
// we scale -- so the box and its wrapper have to be told the new height. Called by popup.js's
// apply_compact (see MephistoContent above). No-op in the toolbar popup: no overlay there, and
// Chrome sizes the bubble around the content anyway.
function setPanelCompact(on) {
    panelCompact = !!on;
    resizePanelBox();
}

// Called once the panel's markup is in place: from then on the box follows its content.
function startPanelGrowth() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    const frame = wrap?.querySelector('.mephisto-panel-box');
    if (frame) { watchPanelContent(frame); resizePanelBox(); }
}

// Same story as compact, the other direction: the opening-explorer overlay adds a block under the
// alternative lines, and a fixed-size scaled box can't grow just because content appeared.
function setPanelBook(on) {
    panelBook = !!on;
    resizePanelBox();
}

// Undo a minimize. Extracted so the restore badge and the hotkey do exactly the same thing -- two
// copies of this is how one of them ends up leaving pointer-events off and the panel invisibly
// eating clicks (the failure the minimize path already carries a comment about).
function restoreOverlay(wrap, badge) {
    const frame = wrap.querySelector('.mephisto-panel-box');
    wrap.style.pointerEvents = 'auto';
    if (frame) frame.style.pointerEvents = 'auto';
    if (badge) badge.remove();
    applyPanelStyle();   // the Opacity setting, not a hard 100%
}

// Hotkey entry point: minimize if the panel is up, restore if it is already minimized. Returns
// whether it did anything, so the keydown listener only swallows the key when it acted (a key that
// silently eats itself on a page with no panel is worse than an unbound one).
function toggleMinimizeOverlay() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    if (!wrap) return false;                       // no panel on this page -- leave the key alone
    const badge = overlayEl(RESTORE_BADGE_ID);
    if (badge) { restoreOverlay(wrap, badge); return true; }
    minimizeOverlay(wrap);
    return true;
}

// Minimize = HIDE the panel without tearing it down, so the engine + autoplay/premove/help keep
// running exactly as if it were open (closing with X, which removes the panel, is what STOPS
// everything). opacity:0 + pointer-events:none rather than visibility:hidden/display:none. The
// timer-throttling reason this was originally written for is GONE -- that applied to the N1
// cross-origin iframe, and the panel is a plain div in this document now, which Chrome never
// throttles. What still matters is pointer-events:none: it makes the box click-through so it cannot
// sit over a destination square and eat the autoplay click.
function minimizeOverlay(wrap) {
    const frame = wrap.querySelector('.mephisto-panel-box'); // the panel is a plain div now, not an iframe
    wrap.style.opacity = '0';
    wrap.style.pointerEvents = 'none';
    // set it on the iframe TOO, explicitly: the drag handler's mouseup leaves an inline
    // pointer-events:auto on the frame, which would override the wrap's inherited 'none' and keep
    // the invisible panel eating clicks. This makes the whole minimized panel click-through.
    if (frame) frame.style.pointerEvents = 'none';
    if (overlayEl(RESTORE_BADGE_ID)) return;
    const badge = document.createElement('div');
    badge.id = RESTORE_BADGE_ID;
    badge.title = 'Restore Mephisto (autoplay is still running)';
    badge.textContent = '♞';
    badge.style.cssText = 'position: fixed; top: 4px; right: 4px; z-index: 2147483646; ' +
        'width: 38px; height: 38px; border-radius: 50%; display: flex; align-items: center; ' +
        'justify-content: center; cursor: pointer; background: #2d2d2d; color: #eee; ' +
        'font-size: 22px; line-height: 1; box-shadow: 0 3px 12px rgba(0,0,0,0.5); user-select: none;';
    badge.addEventListener('click', () => restoreOverlay(wrap, badge));
    getOverlayRoot().appendChild(badge);
}

// Tell the worker whether this tab has the panel open (see panelTabs there). Best-effort.
function notePanelState(state) {
    try { chrome.runtime.sendMessage({panelState: state}, () => void chrome.runtime.lastError); } catch (e) { /* worker asleep */ }
}

async function toggleOverlay() {
    if (overlayEl(PANEL_OVERLAY_ID)) {
        removeOverlay();
        notePanelState('closed');
        return;
    }
    notePanelState('open');
    // The panel's markup + CSS arrive from the background as BYTES. They are deliberately NOT loaded
    // by URL: a <link>/<iframe> pointing at chrome-extension://<id>/... would both hand the page our
    // id and land in its Resource Timing (issue #35 §3.1/§3.4). getOverlayRoot() first -- the style
    // is injected into the shadow root, which must exist.
    const overlayRoot = getOverlayRoot();

    // SOMETHING ON SCREEN BEFORE ANYTHING IS AWAITED. The assets come from the service worker, and a
    // worker that is slow to wake used to mean TEN SECONDS OF NOTHING -- no frame, no spinner, no
    // error, indistinguishable from the extension being broken. Reported exactly that way. Inline
    // styles because the panel's own CSS is the thing we are still waiting for.
    const placeholder = document.createElement('div');
    placeholder.id = PANEL_OVERLAY_ID;
    placeholder.style.cssText = 'position: fixed; top: 4px; right: 0; z-index: 2147483646; ' +
        'width: 220px; padding: 12px 14px; border-radius: 8px; background: #23242a; color: #e6e6e6; ' +
        'font: 13px/18px -apple-system, "Roboto", system-ui, sans-serif; ' +
        'box-shadow: 0 6px 24px rgba(0,0,0,0.45);';
    placeholder.textContent = 'Mephisto - starting…';
    overlayRoot.appendChild(placeholder);
    // How long the worker takes to answer is the number the "waiting for the background worker"
    // message is about, so it is stamped out here where BOTH the success and the failure path can
    // read it -- inside the try it was in scope for neither.
    const assetsAsked = Date.now();
    const myOpen = ++overlayOpenGen;
    // Say more the longer it takes, rather than sitting on one word. Cleared either way below.
    const slow = setTimeout(() => {
        placeholder.textContent = 'Mephisto - waiting for the extension’s background worker. ' +
            'It can be slow to start after a browser restart.';
    }, 2500);

    let assets;
    try {
        // Tell the worker which board theme this panel will use, so it inlines that texture and
        // not the other two. 784 KB of the old payload was base64 for themes that were not selected.
        // MephistoConfig, not raw localStorage: it is a content script loaded ahead of this one and
        // it reads chrome.storage, which is where the setting actually lives.
        let boardTheme = null;
        try { boardTheme = JSON.parse(MephistoConfig.get('board')) || null; } catch (e) { /* unset */ }
        // Time-boxed. sendMessage to a worker that never answers hangs for as long as Chrome feels
        // like, and the old code awaited that with nothing on screen.
        assets = await Promise.race([
            chrome.runtime.sendMessage({getPanelAssets: {board: boardTheme}}),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after 20s')), 20000)),
        ]);
    } catch (e) {
        clearTimeout(slow);
        bgLogAlways('panel assets failed', {ms: Date.now() - assetsAsked, why: String(e && e.message || e)});
        placeholder.textContent = 'Mephisto could not start: ' + (e && e.message || e) +
            '. Reload this page, or reload the extension on chrome://extensions.';
        return;   // the placeholder stays, so the failure is visible; click the icon again to dismiss
    }
    clearTimeout(slow);
    bgLogAlways('panel assets', {ms: Date.now() - assetsAsked});
    await loadSiteValues();
    // Dismissed (or reopened) while the worker was answering: this open is no longer wanted. The
    // placeholder being gone is the same fact seen from the DOM, and the second test also covers a
    // close that raced the increment.
    if (myOpen !== overlayOpenGen || !placeholder.isConnected) {
        bgLogAlways('panel open cancelled while waiting for assets', {ms: Date.now() - assetsAsked});
        return;
    }
    if (!assets || assets.error || !assets.html) {
        bgLogAlways('panel assets unavailable', {error: assets && assets.error});
        placeholder.textContent = 'Mephisto could not load its panel' +
            (assets && assets.error ? `: ${assets.error}` : '.') + ' Try reloading this page.';
        return;
    }
    placeholder.remove();   // replaced by the real panel below
    // saved geometry wins (drag/resize persists it); fresh installs get the scaled default at top-right
    const saved = readOverlayBox();
    const startW = saved ? saved.width : Math.round(POPUP_W * OVERLAY_SCALE);
    let scale = startW / POPUP_W;
    const wrap = document.createElement('div');
    wrap.id = PANEL_OVERLAY_ID;
    wrap.style.cssText = 'position: fixed; z-index: 2147483646; ' +
        (saved ? `top: ${saved.top}px; left: ${saved.left}px; ` : 'top: 4px; right: 0; ') +
        `width: ${startW}px; height: ${Math.round(24 + POPUP_H * scale)}px; ` +
        'border-radius: 8px; overflow: hidden; background: #f0f0f0; ' +
        'box-shadow: 0 6px 24px rgba(0,0,0,0.45);';

    const bar = document.createElement('div');
    bar.style.cssText = 'height: 24px; background: #2d2d2d; color: #ddd; display: flex; ' +
        'align-items: center; justify-content: space-between; padding: 0 10px; ' +
        'font: 12px Roboto, sans-serif; cursor: move; user-select: none;';
    // The brand, then a slot the panel's own status line and engine-health dot get moved into (see
    // below). They used to sit inside the panel body: the status ate a full 26px row at the top of
    // the left column, and the dot floated in the corner with nothing to belong to.
    bar.innerHTML = '<span style="display: flex; align-items: center; gap: 7px; min-width: 0;">' +
        '<span style="flex: none;">Mephisto</span>' +
        '<span class="mephisto-bar-slot" style="display: flex; align-items: center; gap: 6px; ' +
        'min-width: 0; overflow: hidden;"></span>' +
        '</span>' +
        '<span style="display: flex; align-items: center; gap: 2px;">' +
        // The glyph sits in its OWN span. It used to be the button's text, and the compact swap set
        // textContent -- which wipes every child, so the shortcut hint appended beside it vanished
        // the first time you went compact and never came back (the annotator only re-runs on boot,
        // a language change or a rebind). Anything added to this button now survives the swap.
        '<span class="mephisto-overlay-compact" title="Compact / expanded: collapse to just the move and score" ' +
        'style="cursor: pointer; padding: 0 6px; font-size: 13px; line-height: 1;">' +
        '<span class="mephisto-bar-glyph">▣</span></span>' +
        '<span class="mephisto-overlay-min" title="Minimize (autoplay keeps running)" ' +
        'style="cursor: pointer; padding: 0 6px; font-size: 18px; line-height: 1;">–</span>' +
        '<span class="mephisto-overlay-close" title="Close" ' +
        'style="cursor: pointer; padding: 0 4px; font-size: 14px;">✕</span>' +
        '</span>';

    // THE PANEL ITSELF -- no iframe. popup.html's body is injected straight into the closed shadow
    // root and driven by popup.js running in this isolated world. An <iframe> is a browsing CONTEXT:
    // the page counts it in window.length and gets a throw from window[i].location, which a closed
    // shadow root does NOT hide (issue #35 §3.1/§3.3). A plain <div> has no such tell. The markup,
    // CSS and piece images are all delivered as bytes by the background, so no chrome-extension://
    // URL is ever visible to the page or its Resource Timing (§3.4).
    const frame = document.createElement('div');
    frame.className = 'mephisto-panel-box';
    frame.style.cssText = `width: ${POPUP_W}px; height: ${POPUP_H}px; border: none; display: block; background: #f0f0f0; ` +
        `overflow: hidden; transform: scale(${scale}); transform-origin: top left;`;
    const panelBody = document.createElement('div');
    panelBody.id = 'mephisto-panel-body'; // stands in for popup.html's <body> (CSS is rehomed onto it)
    panelBody.innerHTML = assets.html;
    frame.appendChild(panelBody);

    // Status line + engine-health dot move into the title bar. They are MOVED, not copied: popup.js
    // finds them by id through PANEL_ROOT (the shadow root), which still contains them, so every
    // existing writer keeps working with no change. The class tells popup.css the left column no
    // longer starts with a status row -- the toolbar popup has no bar, never gets the class, and
    // keeps the status where it is. Sizes are inline because these nodes now sit OUTSIDE the scaled
    // panel body, where popup.css's rules for them no longer apply.
    const barSlot = bar.querySelector('.mephisto-bar-slot');
    const barStatus = panelBody.querySelector('#game-detection');
    const barHealth = panelBody.querySelector('#engine-health');
    if (barSlot && barStatus) {
        barStatus.style.cssText = 'width: auto; font: 11px Roboto, sans-serif; color: #9aa0a6; ' +
            'white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;';
        barSlot.appendChild(barStatus);
        panelBody.classList.add('mephisto-bar-host');
    }
    if (barSlot && barHealth) {
        // Only the positioning is dropped. Set property by property, NOT cssText: `background` must
        // stay unset inline or it would beat the #engine-health.ok / .down rules that are the whole
        // point of the dot, and `display` must survive -- refresh_engine_health toggles it, and it
        // starts hidden until the first probe answers.
        for (const [k, v] of [['position', 'static'], ['top', 'auto'], ['right', 'auto'],
                              ['flex', 'none'], ['width', '7px'], ['height', '7px']]) {
            barHealth.style.setProperty(k, v);
        }
        barSlot.appendChild(barHealth);
    }
    if (!overlayRoot.querySelector('style[data-mp]')) {
        const style = document.createElement('style'); // scoped to the shadow root; never touches the page
        style.setAttribute('data-mp', '');
        style.textContent = assets.css;
        overlayRoot.appendChild(style);
    }

    // resize grip: a corner handle that rescales the whole panel (aspect-locked -- the popup is a
    // fixed layout, so resizing changes the SCALE, not the layout). Native CSS `resize` doesn't
    // work here: the iframe sits over the corner and eats the mouse.
    const grip = document.createElement('div');
    grip.title = 'Resize';
    grip.style.cssText = 'position: absolute; right: 0; bottom: 0; width: 18px; height: 18px; ' +
        'cursor: nwse-resize; z-index: 10; ' +
        'background: linear-gradient(135deg, transparent 50%, rgba(120,120,120,0.7) 50%); ' +
        'border-bottom-right-radius: 8px;';

    wrap.append(bar, frame, grip);
    overlayRoot.appendChild(wrap);
    bar.querySelector('.mephisto-overlay-close').addEventListener('click', () => self.MephistoContent.closePanel());
    bar.querySelector('.mephisto-overlay-min').addEventListener('click', () => minimizeOverlay(wrap));
    // popup.js owns the compact setting (persists it, drives the class) and calls straight back into
    // MephistoContent.setPanelCompact -- which resizes us AND repaints this icon. Just ask it to flip.
    bar.querySelector('.mephisto-overlay-compact')
        .addEventListener('click', () => self.MephistoPanel?.toggleCompact?.());
    // Boot the panel. popup.js is a content script in THIS isolated world, so this is a direct call --
    // no module import (which would need web_accessible_resources and leak the id via Resource Timing).
    // It looks its elements up through the shadow root we hand it, and talks to our tab by id.
    try {
        self.MephistoPanel.initPanel(overlayRoot, mephistoTabId);
        startPanelGrowth();   // from here the box follows its content instead of clipping it
    } catch (e) {
        console.warn('Mephisto: panel failed to start', e);
    }

    // Every window listener below is registered under one signal, aborted by removeOverlay, so a
    // closed panel leaves nothing behind that still references its DOM (C1).
    overlayListeners?.abort();
    overlayListeners = new AbortController();
    const signal = overlayListeners.signal;
    // corner-drag resize; persists like drag does
    let resizing = false, resizeFromX, resizeStartW;
    grip.addEventListener('mousedown', e => {
        resizing = true;
        frame.style.pointerEvents = 'none'; // the iframe must not eat mousemove mid-resize
        const rect = wrap.getBoundingClientRect();
        [resizeFromX, resizeStartW] = [e.clientX, rect.width];
        // anchor the top-left corner: growing a right-anchored panel would push it off-screen
        wrap.style.left = `${rect.left}px`;
        wrap.style.top = `${rect.top}px`;
        wrap.style.right = 'auto';
        e.preventDefault();
        e.stopPropagation();
    });
    window.addEventListener('mousemove', e => {
        if (!resizing) return;
        const w = Math.min(Math.max(resizeStartW + e.clientX - resizeFromX, 340),
            Math.round(window.innerWidth * 0.95));
        scale = w / POPUP_W;
        wrap.style.width = `${w}px`;
        // the frame's own height, which is panelH() or more: a grown panel lost its bottom rows
        wrap.style.height = `${Math.round(24 + (parseFloat(frame.style.height) || panelH()) * scale)}px`;
        frame.style.transform = `scale(${scale})`;
    }, {signal});
    window.addEventListener('mouseup', () => {
        if (!resizing) return; // see the drag mouseup below for why this must be conditional
        resizing = false;
        frame.style.pointerEvents = 'auto';
        // The grip anchors the top-left corner and grows rightwards, so a right-docked panel's
        // right edge is now past innerWidth until the next window resize re-docks it. Re-dock
        // first (no-op for `free`), then persist the corrected box.
        applyPanelStyle();
        saveOverlayBox(wrap);
    }, {signal});

    // drag by the title bar; the iframe must not eat mousemove while dragging
    let dragFromX, dragFromY, startLeft, startTop, dragging = false, dragMoved = false;
    bar.addEventListener('mousedown', e => {
        if (e.target.classList.contains('mephisto-overlay-close')) return;
        if (e.target.classList.contains('mephisto-overlay-min')) return;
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
        dragMoved = true;
        wrap.style.left = `${startLeft + e.clientX - dragFromX}px`;
        wrap.style.top = `${Math.max(0, startTop + e.clientY - dragFromY)}px`;
        wrap.style.right = 'auto';
    }, {signal});
    window.addEventListener('mouseup', () => {
        // ONLY a real drag-end may touch the frame: this global listener fires on every mouseup
        // on the page forever, and unconditionally restoring pointer-events:auto re-armed the
        // invisible MINIMIZED panel on the user's next click (a child with explicit 'auto' is
        // hit-testable even under a pointer-events:none parent) -- eating clicks again.
        if (!dragging) return;
        dragging = false;
        frame.style.pointerEvents = 'auto';
        // A CLICK ON THE BAR (the Compact button, or the bar itself) IS NOT A DRAG. It used to run the
        // lines below anyway, and a panel docked Right never has left === 0, so one click stored it as
        // undocked: it stopped following window resizes and reopened floating, while its own Dock
        // control still said Right.
        if (!dragMoved) return;
        // Dragging a docked panel is a request to undock it: the alternative is a panel that snaps
        // back to the edge and looks broken. The dock control is how you get it back.
        if (panelDock !== 'free' && (wrap.getBoundingClientRect().left !== 0)) {
            panelDock = 'free';
            // The Dock select reads the value only when the panel opens. Left saying Right, picking
            // Right again fired no 'change', so the panel could not re-dock (audit 3.1.335 CONTENT1-1).
            self.MephistoPanel?.panelStyleChanged?.();
        }
        saveOverlayBox(wrap);
    }, {signal});
    applyPanelStyle();
    window.addEventListener('resize', applyPanelStyle, {signal});
}

// ------------------------------------------------------------------------------------------
// Help mode: instead of autoplaying, overlay the engine's best move as an arrow directly on
// the site's board so the user can play it themselves at their own pace.

const HINT_OVERLAY_ID = 'mephisto-hint-overlay';
let lastHintKey = null;

function clearHintArrow() {
    lastHintKey = null;
    overlayEl(HINT_OVERLAY_ID)?.remove();
}

// The page board's arrows honour the same opacity setting the panel's do. Clamped so a slider at
// zero cannot render an invisible arrow that reads as "help mode is broken".
function arrowAlpha() {
    // a PERCENTAGE from the panel (1..100); < 1 is the pre-3.1.229 fraction, kept working (1 is the
    // slider's 1%, not the fraction 1.0: audit 3.1.333 CONTENT1-1)
    const raw = Number(config?.arrow_opacity);
    const pct = !Number.isFinite(raw) || raw <= 0 ? 75 : (raw < 1 ? raw * 100 : raw);
    return Math.max(0.05, Math.min(1, pct / 100)).toFixed(3);
}

// An 8x8 square's [column, row] counted from the board's top-left corner, as white sees it unless
// `flipped`.
const squareIndex8 = (coords, flipped) => !flipped
    ? [coords.charCodeAt(0) - 'a'.charCodeAt(0), 8 - parseInt(coords[1])]
    : ['h'.charCodeAt(0) - coords.charCodeAt(0), parseInt(coords[1]) - 1];

// WHERE THE BOARD IS, AND WHERE EACH SQUARE SITS ON IT. Four different answers -- a 14x14 four-
// player board with its four rotations, ChessBase's canvas (no element to measure at all), a board
// the SCREEN READER found in a captured image, and the ordinary DOM board -- and every overlay drawn
// onto the page needs the same one. Returns null when there is no board to draw on.
let fourPCGeoLogKey = null;    // last '4PC board geometry' trace, so it is sent on change only
let fourPCHintLogKey = null;   // same for '4PC hint'
function boardGeometry(fourpc, region) {
    let bounds, square, squareCenter;
    if (fourpc) {
        const geo = fourPCGeometry();
        // Help Mode on a 4PC board has been reported as drawing nothing twice. Everything upstream
        // of here checks out by reading, so log what actually arrives rather than guess a third time.
        // ON CHANGE ONLY: this ran per coalesced frame, up to 120 worker messages/s while the engine
        // streamed, for a rectangle that does not move (same dedupe as fourPCModeLog).
        const geoFacts = {geo: !!geo, rect: geo && [Math.round(geo.rect.left), Math.round(geo.rect.top),
                                                    Math.round(geo.rect.width)]};
        const geoKey = JSON.stringify(geoFacts);
        if (geoKey !== fourPCGeoLogKey) { fourPCGeoLogKey = geoKey; bgLogAlways('4PC board geometry', geoFacts); }
        if (!geo) return null;
        bounds = geo.rect;
        square = geo.size;
        // fourPCSquareXY already handles all four seat rotations and returns VIEWPORT coords; the
        // overlay is positioned at the board's origin, so subtract it back off.
        squareCenter = (sq) => {
            const pt = fourPCSquareXY(sq, geo);
            return pt ? [pt.x - bounds.left, pt.y - bounds.top] : [0, 0];
        };
    } else if (site === 'chessbase' && cbGeometry()) {
        // CHESSBASE PAINTS ON A CANVAS: no board element to measure, no class to match, which is
        // exactly why arrows never worked here. Its own model carries the rectangle (see
        // cbGeometry), so the ordinary arrow arithmetic applies to it unchanged.
        const g = cbGeometry();
        bounds = {left: g.x, top: g.y, width: g.size, height: g.size};
        square = g.size / 8;
        squareCenter = (coords) => {
            const [xIdx, yIdx] = squareIndex8(coords, g.flipped);
            return [(xIdx + 0.5) * square, (yIdx + 0.5) * square];
        };
    } else if (region) {
        const dpr = window.devicePixelRatio || 1;
        // A read board is square by construction (the recogniser crops to it), so one edge would do;
        // both are used so a slightly non-square box still lands the arrows inside it.
        bounds = {left: region.x / dpr, top: region.y / dpr,
                  width: region.w / dpr, height: region.h / dpr};
        square = bounds.width / 8;
        const sqH = bounds.height / 8;
        squareCenter = (coords) => {
            const [xIdx, yIdx] = squareIndex8(coords, region.flipped);
            return [(xIdx + 0.5) * square, (yIdx + 0.5) * sqH];
        };
    } else {
        const board = getBoard();
        if (!board) return null;
        bounds = board.getBoundingClientRect();
        const orientation = getOrientation();
        square = bounds.width / 8;
        squareCenter = (coords) => {
            const [xIdx, yIdx] = squareIndex8(coords, orientation !== 'white');
            return [(xIdx + 0.5) * square, (yIdx + 0.5) * square];
        };
    }

    return {bounds, square, squareCenter};
}

// arrows: [{move: 'e2e4', width: 0..0.25 (in squares), color: '#rrggbb'}, ...] best line first --
// the same set the popup draws on its mini board (multipv lines weighted by score, threat in red)
// `region`, when given, is the board the SCREEN READER is following: {x, y, w, h} in CAPTURED
// IMAGE pixels (what the recogniser reports), plus whether that board is seen from black's side.
// The capture is the visible tab at devicePixelRatio, so image pixels / dpr are page pixels --
// which is what lets the answer be drawn onto the board it was read from, screenshot or video,
// instead of only in the panel.
function drawHintArrows(arrows, region) {
    // FOUR-PLAYER. The 8x8 filter below rejects a move like `m8l8` outright, which is why Help Mode
    // drew nothing at all on a 4PC board -- the arrows were requested, then discarded here. The
    // geometry differs on every axis (14 files, 14 ranks, four rotations), so it gets its own
    // measurements; everything after this point is shared.
    const fourpc = is4PC();
    const SQ4 = '[a-n](?:1[0-4]|[1-9])';
    const moveRe = fourpc ? new RegExp(`^${SQ4}${SQ4}[qrbnQRBN]?$`) : UCI_RE;
    arrows = (arrows || []).filter(a => a && moveRe.test(a.move ?? ''));
    // help mode redraws on every engine update; skip the DOM churn while the arrows are unchanged
    // ...and where the board is: the same arrows on a board that has since been resized, moved or
    // flipped are not the same drawing. Left out of the key, the arrows stayed where the old board
    // was (after a flip they pointed at the mirrored squares) until the engine changed its mind.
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
    // 4PC ONLY, as before: "Help Mode draws nothing on a four-player board" has been reported twice
    // and the arrows themselves are what that report needs. An 8x8 board is not logged at all.
    // On change only, like the geometry trace above: the redraw runs on every engine update.
    if (fourpc) {
        const hintFacts = {arrows: arrows.length, move: arrows[0]?.move, board: !!geo8};
        const hintKey = JSON.stringify(hintFacts);
        if (hintKey !== fourPCHintLogKey) { fourPCHintLogKey = hintKey; bgLogAlways('4PC hint', hintFacts); }
    }
    if (!geo8) return;
    const {bounds, square, squareCenter} = geo8;

    const markerId = color => `mephisto-hint-head-${color.replace(/[^\w]/g, '')}`;
    let defs = '';
    for (const color of new Set(arrows.map(a => a.color || '#15781b'))) {
        defs += `<marker id="${markerId(color)}" markerWidth="3" markerHeight="3" refX="0.1" refY="1.5" orient="auto">
            <path d="M0,0 L2.4,1.5 L0,3 Z" fill="${color}"/></marker>`;
    }

    let lines = '';
    for (const arrow of [...arrows].reverse()) { // best line comes first; draw it last so it sits on top
        const color = arrow.color || '#15781b';
        const stroke = Math.max(2, (arrow.width || 0.2) * square);
        // a 4PC square is 2 OR 3 characters (`a1` .. `n14`), so the split cannot be a fixed offset
        const [from, to] = fourpc
            ? arrow.move.match(new RegExp(`^(${SQ4})(${SQ4})`)).slice(1, 3)
            : [arrow.move.substring(0, 2), arrow.move.substring(2, 4)];
        const [x0, y0] = squareCenter(from);
        const [x1, y1] = squareCenter(to);
        // pull the line back so the arrowhead tip lands on the target square's center
        const dist = Math.hypot(x1 - x0, y1 - y0) || 1;
        const xh = x1 - (x1 - x0) / dist * square * 0.4;
        const yh = y1 - (y1 - y0) / dist * square * 0.4;
        lines += `<line x1="${x0}" y1="${y0}" x2="${xh}" y2="${yh}" stroke="${color}" stroke-width="${stroke}"
            stroke-linecap="round" opacity="${arrowAlpha()}" marker-end="url(#${markerId(color)})"/>`;
        // The rank and the line's own eval, at the head of the arrow. Same information the panel
        // board draws, in page pixels rather than board units, so Help Mode does not need the panel
        // open to say WHICH line an arrow is.
        const r = square * 0.17;
        if (arrow.rank) {
            lines += `<circle cx="${x1}" cy="${y1 - square * 0.34}" r="${r}" fill="${color}" opacity="0.92"/>` +
                `<text x="${x1}" y="${y1 - square * 0.34}" text-anchor="middle" dominant-baseline="central"` +
                ` font-size="${square * 0.24}" font-weight="700" fill="#fff"` +
                ` font-family="system-ui, sans-serif">${arrow.rank}</text>`;
        }
        if (arrow.label) {
            const safe = String(arrow.label).replace(/[<>&]/g, '');
            lines += `<text x="${x1}" y="${y1 + square * 0.42}" text-anchor="middle" dominant-baseline="central"` +
                ` font-size="${square * 0.30}" font-weight="700" fill="${color}" opacity="0.95"` +
                ` stroke="#000" stroke-width="${square * 0.05}" paint-order="stroke"` +
                ` font-family="system-ui, sans-serif">${safe}</text>`;
        }
    }

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = HINT_OVERLAY_ID;
    svg.setAttribute('width', bounds.width);
    svg.setAttribute('height', bounds.height);
    svg.style.cssText = `position: absolute; left: ${bounds.left + window.scrollX}px; ` +
        `top: ${bounds.top + window.scrollY}px; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none;`;
    svg.innerHTML = `<defs>${defs}</defs>${lines}`;
    getOverlayRoot().appendChild(svg);
    lastHintKey = key;
}

// EVALS ON YOUR ARROWS: the arrows the USER draws on the site's board (right-drag). Read here, rated
// by the panel (see USER ARROWS in popup.js), and the verdict written back at each arrow's head, with
// the opponent's best replies drawn thin and numbered when Replies on Your Arrows asks for them.
// The markup, captured live (2026-10-16):
//   lichess:   svg.cg-shapes > g > g[cgHash="696,696,1,e2,e4,green"] -- squares and brush in the hash.
//              User brushes are green / red / blue / yellow; the site's own shapes use the pale ones.
//   chess.com: wc-chess-board svg.arrows > polygon.arrow[data-arrow="e2e4"] -- square names, so the
//              board's orientation never enters into it.
// Polled at 400 ms while the setting is on, sent only when the set changes: the arrow layer is
// rebuilt by the site on every redraw, and a tiny querySelectorAll is cheaper than watching it.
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
    };
    userArrowTimer = setInterval(tick, 400);
    tick();
}

function drawUserArrows(items) {
    userArrowItems = Array.isArray(items) ? items : [];
    const geo = userArrowItems.length ? boardGeometry(false, null) : null;
    const key = geo ? JSON.stringify([userArrowItems, Math.round(geo.bounds.left), Math.round(geo.bounds.top),
                                      Math.round(geo.bounds.width), getOrientation()]) : '';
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
        const [x1, y1] = squareCenter(it.move.slice(2, 4));
        body += `<text x="${x1}" y="${y1 + square * 0.36}" text-anchor="middle" dominant-baseline="central"` +
            ` font-size="${square * 0.3}" font-weight="800" fill="#fff" stroke="#000" stroke-width="${square * 0.06}"` +
            ` paint-order="stroke" font-family="system-ui, sans-serif">${esc(it.label)}</text>`;
    }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = USER_ARROW_OVERLAY_ID;
    svg.setAttribute('width', bounds.width);
    svg.setAttribute('height', bounds.height);
    svg.style.cssText = `position: absolute; left: ${bounds.left + window.scrollX}px; ` +
        `top: ${bounds.top + window.scrollY}px; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none;`;
    svg.innerHTML = `<defs><marker id="mephisto-ua-head" markerWidth="3" markerHeight="3" refX="0.1" refY="1.5"` +
        ` orient="auto"><path d="M0,0 L2.4,1.5 L0,3 Z" fill="#9aa0a6"/></marker></defs>${body}`;
    getOverlayRoot().appendChild(svg);
}

// THE SAME VERDICT, ON THE BOARD YOU ARE PLAYING ON. Move Classification badges the move on the
// PANEL's little board, which is the right default -- the panel owns that board, and an opinion
// drawn over a live game is not what everyone wants. Its own toggle puts the identical badge on the
// site's board instead, on the square the move landed on, sized to that board's squares.
//
// Its own overlay, deliberately NOT the hint layer: help-mode arrows are replaced wholesale on
// every engine frame, so a badge sharing that layer would flicker with the search and vanish the
// moment Help Mode was switched off.
const MOVECLASS_OVERLAY_ID = 'mephisto-moveclass-overlay';
let lastMoveClassKey = null;

function clearMoveClass() {
    lastMoveClassKey = null;
    overlayEl(MOVECLASS_OVERLAY_ID)?.remove();
}

function drawMoveClass(msg) {
    const sq = String(msg?.square || '');
    const fourpc = is4PC();
    const ok = fourpc ? /^[a-n](?:1[0-4]|[1-9])$/.test(sq) : /^[a-h][1-8]$/.test(sq);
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
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = MOVECLASS_OVERLAY_ID;
    svg.setAttribute('width', bounds.width);
    svg.setAttribute('height', bounds.height);
    svg.style.cssText = `position: absolute; left: ${bounds.left + window.scrollX}px; ` +
        `top: ${bounds.top + window.scrollY}px; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none;`;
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

// ------------------------------------------------------------------------------------------
// Opponent-mistake toast: a small label that fades in over the TOP of the board when the popup
// judges the opponent's last move an inaccuracy/mistake/blunder. Lives in the same CLOSED shadow
// root as everything else, so it adds no page-detectable DOM (the point of "undetectable").
const OPP_ALERT_ID = 'mephisto-opp-alert';
// Miss came with the classifier: a win let go reads very differently from a slip, which is exactly
// why chess.com shows it separately -- and a label with no style here would silently never fire.
const OPP_ALERT_STYLE = {
    inaccuracy: {text: 'Inaccuracy', bg: '#1e6fb8'},
    mistake:    {text: 'Mistake',    bg: '#c8901a'},
    miss:       {text: 'Miss',       bg: '#b5482f'},
    blunder:    {text: 'Blunder',    bg: '#c0392b'},
};
let oppAlertTimer = null;

function showOppAlert(label, drop, san, uci) {
    const style = OPP_ALERT_STYLE[label];
    // clickableBoardBounds, not getBoard: ChessBase paints on a canvas and has no board element, so
    // the toast was dropped there (audit 3.1.337 CONTENT1-1)
    if (!style) return;
    const bounds = clickableBoardBounds();
    if (!bounds) return;
    overlayEl(OPP_ALERT_ID)?.remove();
    const el = document.createElement('div');
    el.id = OPP_ALERT_ID;
    const title = `⚠ Opponent ${style.text}${Number.isFinite(drop) ? ` (−${drop}%)` : ''}`;
    // move in SAN and UCI on a second, smaller line (e.g. "Nf6 · g8f6")
    const moveBits = [san, uci].filter(Boolean);
    const moveLine = moveBits.length ? `<div style="font-size:15px;font-weight:500;opacity:0.92;margin-top:2px">${moveBits.join(' · ')}</div>` : '';
    el.innerHTML = `<div>${title}</div>${moveLine}`;
    // centred over the top of the board; fixed so it tracks the viewport, high z-index, no pointer capture
    el.style.cssText =
        `position: fixed; left: ${bounds.left + bounds.width / 2}px; top: ${bounds.top + 10}px; ` +
        `transform: translateX(-50%); z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; text-align: center; ` +
        `background: ${style.bg}; color: #fff; font: 700 19px Roboto, sans-serif; ` +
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

// ------------------------------------------------------------------------------------------
// Eval bar: a vertical evaluation bar drawn just to the LEFT of the site board, styled like the
// popup's own bar (dark = black's share, white = white's share), with the score shown inside it
// chess.com-style. The popup computes the numbers and pushes them on every eval update.

const EVALBAR_OVERLAY_ID = 'mephisto-evalbar-overlay';
const EVALHIST_OVERLAY_ID = 'mephisto-evalhist-overlay';

// ---- THE OVERLAYS REDRAW ON THE PAGE'S OWN THREAD ------------------------------------------------
// Every engine `info` line repositioned the eval bar, the graph, the stats strip and the hint
// arrows, and each of those draws calls getBoundingClientRect on the board -- a forced layout, on
// the very thread the site is using to draw itself. MEASURED with the shipped search settings
// (Stockfish, 1 thread, MultiPV 3, 2s): 51 info lines, so ~25 full overlay redraws a second, none
// of which a person can see as separate frames.
//
// So the draws are coalesced to one per animation frame: the newest payload wins, which is all
// these overlays ever are -- each message is an absolute redraw, never an increment. A hidden tab
// gets no frames at all (and nobody is watching it), so it falls back to a slow timer rather than
// stalling until the tab is looked at again.
//
// CLEARS ARE NOT COALESCED. "Take it off the board" has to be immediate, and it drops whatever draw
// was queued behind it -- otherwise a stale bar or arrow could land one frame after being cleared.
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

// THE OVERLAYS FOLLOW THE BOARD. They are absolute, in document coordinates, and were only placed on
// an engine message, so an idle engine left arrows, bar, graph and badge where the board used to be
// after a resize, a collapsed sidebar or a flip. A timer rather than a ResizeObserver: a board that
// only moved has not resized. Runs only while something is drawn.
const overlayPlaced = {hint: null, bar: null, moveClass: null};
let overlayFollowTimer = null, overlayFollowPlace = null;
// clickableBoardBounds, not getBoard: ChessBase paints on a canvas and has no board element, so the
// follow timer and the hint key never saw it move (audit 3.1.328 CLICK-5).
function boardPlace() {
    try {
        const r = clickableBoardBounds();
        if (!r) return null;
        return [r.left + window.scrollX, r.top + window.scrollY, r.width, r.height].map(Math.round).join() + getOrientation();
    } catch (e) { return null; }
}
function overlayFollow(kind, payload) {
    overlayPlaced[kind] = payload;
    if (!overlayPlaced.hint && !overlayPlaced.bar && !overlayPlaced.moveClass) {
        clearInterval(overlayFollowTimer);
        overlayFollowTimer = null;
        return;
    }
    if (overlayFollowTimer) return;
    overlayFollowPlace = boardPlace();
    overlayFollowTimer = setInterval(() => {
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

function clearEvalBar() {
    overlayEl(LIVESTATS_OVERLAY_ID)?.remove();
    overlayEl(EVALHIST_OVERLAY_ID)?.remove();
    overlayEl(EVALBAR_OVERLAY_ID)?.remove();
}

// frac = white's share of the bar (0..1); text = score magnitude ("1.1" / "M3"); winningWhite
// decides which end the number sits at and its colour. Repositioned every update (like the hint
// arrows) so it tracks the board; pointer-events:none so it never eats a click.
function drawEvalBar({frac, text, winningWhite, history, phases, stats, bar: wantBar = true}) {
    // clickableBoardBounds, not getBoard: ChessBase paints on a canvas and has no board element, so
    // every frame cleared the bar, the graph and Live Stats there (audit 3.1.337 CONTENT1-1). It
    // returns viewport pixels like getBoundingClientRect, so the scroll offsets below still hold.
    const bounds = clickableBoardBounds();
    if (!bounds || !bounds.width || typeof frac !== 'number') { clearEvalBar(); return; }
    const flipped = getOrientation() === 'black';
    const BAR_W = 28, GAP = 8;

    // The graph and the stats strip are drawn from this same message and are wanted on their own:
    // with the bar switched off the bar goes away and they still get their bounds. (Default true, so
    // an older caller that sends no `bar` field behaves exactly as before.)
    if (!wantBar) {
        overlayEl(EVALBAR_OVERLAY_ID)?.remove();
        drawEvalHistory(history, bounds, flipped, phases);
        drawLiveStats(stats, bounds);
        return;
    }
    let bar = overlayEl(EVALBAR_OVERLAY_ID);
    let white, num;
    if (!bar) {
        bar = document.createElement('div');
        bar.id = EVALBAR_OVERLAY_ID;
        bar.style.cssText = `position: absolute; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; ` +
            'background: #403d39; border-radius: 3px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.4);';
        white = document.createElement('div');
        white.className = 'mephisto-evalbar-white';
        white.style.cssText = 'position: absolute; left: 0; width: 100%; background: #f0f0f0; ' +
            'transition: height 0.2s, top 0.2s, bottom 0.2s;';
        num = document.createElement('div');
        num.className = 'mephisto-evalbar-num';
        num.style.cssText = 'position: absolute; left: 0; width: 100%; text-align: center; ' +
            'font: 700 12px/1.4 Roboto, Arial, sans-serif;';
        bar.append(white, num);
        getOverlayRoot().appendChild(bar);
    } else {
        white = bar.querySelector('.mephisto-evalbar-white');
        num = bar.querySelector('.mephisto-evalbar-num');
    }

    bar.style.left = `${bounds.left + window.scrollX - GAP - BAR_W}px`;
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

    drawEvalHistory(history, bounds, flipped, phases);
    drawLiveStats(stats, bounds);
}

// LIVE STATS: one strip under the eval graph, board width, same origin as everything else drawn on
// the page -- so it follows the board wherever the site puts it and however it is flipped, and it
// costs nothing when the toggle is off. Placed BELOW the graph rather than inside it: the graph
// answers "how did the game go", this answers "how well have we each played", and stacking them
// keeps both readable on a small board.
function drawLiveStats(stats, bounds) {
    // Gated on the STATS, not on the graph's history: Live Stats has its own toggle and its own
    // recording, so requiring the graph to be on as well made the strip look broken with the very
    // setting that turns it on.
    if (!stats || !stats.plies) { overlayEl(LIVESTATS_OVERLAY_ID)?.remove(); return; }
    let box = overlayEl(LIVESTATS_OVERLAY_ID);
    if (!box) {
        box = document.createElement('div');
        box.id = LIVESTATS_OVERLAY_ID;
        box.style.cssText = `position: absolute; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; ` +
            'background: #262421; border-radius: 3px; box-shadow: 0 1px 3px rgba(0,0,0,0.4); ' +
            'font: 11px system-ui, sans-serif; color: #d8d8d8; padding: 4px 6px; ' +
            'display: flex; justify-content: space-between; gap: 8px;';
        getOverlayRoot().appendChild(box);
    }
    box.style.left = `${bounds.left + window.scrollX}px`;
    // under the graph (itself 8px under the board) when the graph is there, else directly under the board
    const graph = overlayEl(EVALHIST_OVERLAY_ID);
    const below = graph ? (8 + EVALHIST_H + 4) : 8;
    box.style.top = `${bounds.top + window.scrollY + bounds.height + below}px`;
    box.style.width = `${Math.max(1, Math.round(bounds.width))}px`;
    box.style.boxSizing = 'border-box';
    // NAMED, not glyphed. The strip used to read "1✓ 2✦ 1??", which is unreadable unless you
    // already know the scheme; it now names what actually happened, worst first, in the class's own
    // colour, and says "clean" when nothing did. The names and colours come from the shared
    // classifier, so the strip, the board badge and the report cannot disagree.
    const C = self.MephistoClassify || {};
    const NOTABLE = C.CLASS_NOTABLE || ['blunder', 'mistake', 'inaccuracy'];
    // the bare +'s' printed "misss" and "inaccuracys" (audit 3.1.333 CONTENT1-5)
    const PLURAL = {miss: 'misses', inaccuracy: 'inaccuracies'};
    const side = (name, s) => {
        const acc = (s.accuracy == null) ? ' - ' : `${s.accuracy}%`;
        const c = s.counts || {};
        const nameAll = (n) => NOTABLE.filter(k => n[k]).slice(0, 3).map(k =>
            `<span style="color:${(C.CLASS_COLOR || {})[k] || '#d8d8d8'}">${n[k]} ${n[k] > 1 ? (PLURAL[k] || ((C.CLASS_LABEL || {})[k] || k) + 's') : ((C.CLASS_LABEL || {})[k] || k)}</span>`);
        const named = nameAll(c);
        // Nothing graded yet (classifier not loaded, or no ply pair deep enough): name the coarse
        // counters the same way. This printed only s.blunder, so 2 mistakes read "0 blunders"
        // (audit 3.1.331 CONTENT1-3).
        const coarse = nameAll(s);
        const fallback = coarse.length ? coarse.join(' \u00b7 ') : 'clean';
        const detail = named.length ? named.join(' \u00b7 ')
            : (Object.keys(c).length ? 'clean' : fallback);
        return `<span><b style="color:#fff">${name}</b> ${acc}` +
               `<span style="opacity:.85"> \u00b7 ${detail}</span></span>`;
    };
    box.innerHTML = side('White', stats.white) + side('Black', stats.black);
}

// The eval graph: the game so far as a curve, in the shape lichess's computer-analysis graph uses.
// White's advantage rides above the midline, black's below, the area between curve and midline is
// filled, and a cursor marks the move you are on. Sits UNDER the board, full board width -- a curve
// needs a time axis, and the only free axis next to a vertical eval bar is horizontal.
//
// The fill trick: instead of clipping two coloured areas at the midline (which needs the crossing
// points solved), the area is ONE path from the curve to the midline, filled with a gradient whose
// hard stop sits exactly at the midline. Above it the gradient is light, below it dark, so each
// segment is coloured correctly by construction and crossings need no maths at all.
const EVALHIST_H = 96;   // tall enough that a swing is a shape, not a wobble

const LIVESTATS_OVERLAY_ID = 'mephisto-live-stats';

function drawEvalHistory(history, bounds, flipped, phases) {
    if (!Array.isArray(history) || history.length < 2) {
        overlayEl(EVALHIST_OVERLAY_ID)?.remove();
        return;
    }
    let box = overlayEl(EVALHIST_OVERLAY_ID);
    if (!box) {
        box = document.createElement('div');
        box.id = EVALHIST_OVERLAY_ID;
        box.style.cssText = `position: absolute; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; ` +
            'background: #262421; border-radius: 3px; overflow: hidden; ' +
            'box-shadow: 0 1px 3px rgba(0,0,0,0.4);';
        getOverlayRoot().appendChild(box);
    }
    const W = Math.max(1, Math.round(bounds.width));
    box.style.left = `${bounds.left + window.scrollX}px`;
    box.style.top = `${bounds.top + window.scrollY + bounds.height + 8}px`;
    box.style.width = `${W}px`;
    box.style.height = `${EVALHIST_H}px`;

    const H = EVALHIST_H, mid = H / 2, n = history.length;
    const xAt = (i) => (n === 1) ? 0 : (i / (n - 1)) * W;
    // frac is white's share (0..1). White up, black down -- NOT mirrored for a flipped board: this
    // is a graph, and every eval graph puts white on top.
    const pts = history.map((f, i) => {
        // NOT `Number(f) || 0.5`: frac 0 is black completely winning, and 0 is falsy -- that
        // silently redrew a lost position as dead level.
        const v = Number(f);
        const y = (1 - Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5))) * H;
        return [xAt(i), y];
    });
    const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    const area = `${line}L${W},${mid}L0,${mid}Z`;

    // Phase dividers, from lichess's own Divider algorithm (ported in the panel). A phase only gets
    // a line and a label when it actually occurred -- a game that never left the opening draws one
    // label and no lines, rather than three labels crammed against the left edge.
    const marks = [];
    const label = (x, text) =>
        `<text x="${(x + 3).toFixed(1)}" y="4" fill="#8a8580" font-size="10" ` +
        `font-family="Roboto, Arial, sans-serif" transform="rotate(90 ${(x + 3).toFixed(1)},4)">` +
        `${text}</text>`;
    marks.push(label(0, 'Opening'));
    for (const [ply, text] of [[phases?.mid, 'Middlegame'], [phases?.end, 'Endgame']]) {
        if (!Number.isInteger(ply) || ply <= 0 || ply >= n) continue;
        const x = xAt(ply);
        marks.push(`<line x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${H}" ` +
                   `stroke="#4d4a46" stroke-width="1"/>`);
        marks.push(label(x, text));
    }

    box.innerHTML =
        `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" ` +
        `xmlns="http://www.w3.org/2000/svg">` +
        // gradientUnits="userSpaceOnUse" is load-bearing, not decoration. The DEFAULT is
        // objectBoundingBox, which maps 0..1 onto the PATH's own bounding box -- and this path only
        // ever spans from the curve to the midline. So the hard stop landed in the middle of whatever
        // band happened to be filled rather than on the midline, painting the lower half of a white
        // advantage solid black. In user space the stop sits at `mid`, which IS the midline, whatever
        // shape the curve takes.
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
        marks.join('') +
        `<line x1="${pts[n - 1][0].toFixed(1)}" y1="0" ` +
        `x2="${pts[n - 1][0].toFixed(1)}" y2="${H}" stroke="#d64f00" stroke-width="1"/>` +
        `</svg>`;
}

// chess.com runs variants at www.chess.com/variants/<slug>/game/<id> with a React "TheBoard"
// component whose DOM is nothing like the main site's -- own board, move list and piece markup.
function isChesscomVariants() {
    return site === 'chesscom' && /\/variants\//.test(location.pathname);
}

function detectVariant() {
    if (site === 'lichess') return detectLichessVariant();
    if (site === 'chesscom') return detectChesscomVariant();
    return null;
}

// Best-effort: read the variant off lichess's game page. The variant name is a link to /variant/<key>
// (a stable URL, unlike lichess's obfuscated CSS classes). Returns a config.variant value, or null if
// it can't tell (standard games have no such link) so the caller keeps the current setting.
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

// Is detectVariant()'s answer read from something that states the variant outright? chess.com says it
// in the URL; a lichess GAME page says it in its header. Anywhere else it is a guess, and a guess is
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
        // Setup Chess: you BUY your back rank out of a points budget, then play ordinary chess with
        // it. There is no engine variant for that and none is needed -- the resulting position is a
        // legal chess position with an unusual first rank, which is exactly what `chess` plays.
        // (Its board is read geometrically; see CC_GEOMETRIC_VARIANTS.)
        'setup-chess': 'chess',
    };
    return map[slug] || map[slug.replace(/-/g, '')] || null;
}

// ==================================================================================================
// READING THE CHESS.COM VARIANTS BOARD GEOMETRICALLY
//
// The variants adapter normally replays the SAN move list from a known start position. Setup Chess
// has NEITHER: you build the start position yourself out of a 39-point budget, and until the setup
// phase ends there is no move list at all. So read the pieces themselves.
//
// MEASURED on the live boards (Setup Chess and Crazyhouse, 2026-08-08) -- none of this is inferred:
//   * pieces are `.piece` carrying `data-piece` (PNBRQK) and `data-color`, 5 = White, 6 = Black.
//     The same two codes on both boards, so they are the two-player codes rather than a per-variant
//     thing. (They are NOT the 4PC seat codes 0=R/1=B/2=Y/3=G -- that lane stays separate.)
//   * position comes from `transform: translate(Xpx, Ypx)`, relative to `.TheBoard-squares`, whose
//     rect is IDENTICAL to `.TheBoard-layers` -- which is what getBoard() returns, so the existing
//     click geometry already lands on the right squares and autoplay needed no new code.
//   * THE PIECE BANK SHARES THE SAME CONTAINER as the board pieces and sits at NEGATIVE
//     coordinates. Nothing in the markup separates them, so being inside the board is the only
//     test there is -- read the bank as board pieces and every Setup Chess position is garbage.
//   * the `Coordinates-component` svg carries one text label per file and per rank, in board units,
//     which is what makes a flipped board read correctly without a flip class to look for.
const CC_VARIANTS_COLORS = {'5': 'w', '6': 'b'};
// Only boards the SAN path cannot do. The other variants replay their move list and work; routing
// them through here would be churn for no gain and would risk seven working adapters.
const CC_GEOMETRIC_VARIANTS = ['setup-chess'];

function isGeometricVariantsBoard() {
    if (!isChesscomVariants()) return false;
    const slug = (location.pathname.match(/\/variants\/([^/]+)/) || [])[1];
    return CC_GEOMETRIC_VARIANTS.includes(slug);
}

// ponytail: an 8x8-only twin of fourPCGeometry, which is hardcoded to 14x14. Kept separate rather
// than parameterised because that one is load-bearing for a shipped lane and this is new; fold them
// together once this has run on real games.
function variantsGeometry() {
    const svg = [...document.querySelectorAll('svg')]
        .find(e => /Coordinates/.test(String(e.getAttribute('class') || '')));
    if (!svg) return null;
    const labels = [...svg.querySelectorAll('text')].map(t => ({
        v: (t.textContent || '').trim(), x: parseFloat(t.getAttribute('x')), y: parseFloat(t.getAttribute('y')),
    })).filter(t => isFinite(t.x) && isFinite(t.y));
    const digits = labels.filter(t => /^\d+$/.test(t.v));
    const letters = labels.filter(t => /^[a-h]$/.test(t.v));
    if (digits.length !== 8 || letters.length !== 8) return null; // not an 8x8 board; 4PC has its own
    const spread = (a, k) => new Set(a.map(t => Math.floor(t[k]))).size;
    const rankAxis = spread(digits, 'x') > spread(digits, 'y') ? 'x' : 'y';
    const fileAxis = rankAxis === 'x' ? 'y' : 'x';
    const rankAt = {}, fileAt = {};
    for (const t of digits) rankAt[Math.floor(t[rankAxis])] = parseInt(t.v, 10);
    for (const t of letters) fileAt[Math.floor(t[fileAxis])] = t.v;
    const host = document.querySelector('.TheBoard-squares') || svg.parentElement;
    const rect = host.getBoundingClientRect();
    if (!rect.width) return null;
    return {rankAxis, fileAxis, rankAt, fileAt, size: rect.width / 8, rect};
}

// piece elements -> {square: 'K'|'k'|...}, board squares only.
function variantsBoard(geo) {
    const board = {};
    for (const p of document.querySelectorAll('.piece')) {
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(p.getAttribute('style') || '');
        if (!m) continue;
        const cx = parseFloat(m[1]) / geo.size, cy = parseFloat(m[2]) / geo.size;
        const col = Math.round(cx), row = Math.round(cy);
        // A settled piece sits on an integer coordinate; a fraction means mid-slide -- rounding it
        // snaps the piece to whichever square the animation is nearest, which for a short move can
        // be a square it never stopped on (audit finding #6, mirroring the 8x8 reader's guard).
        // null = not scrapeable this tick; the next poll gets the settled board.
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

// THE CHESS960 START ON THE VARIANTS BOARD, for capture960Start: {square: piece}, or null (mid-slide,
// or not a start). capture960Start read it through the main site's piece reader, which needs
// `square-NN` classes these pieces do not have, so it threw, nothing was captured and a
// /variants/chess960 game replayed from the standard array (audit 3.1.329 SCRAPE-1). Same transform
// and settledness rule as variantsBoard, but no coordinate labels needed: square size from the board
// box, files and ranks from the orientation the click path already uses. COLOUR BY HALF: at a start
// each side fills its own two rows, and the bottom two are the orientation's colour, so this holds
// whatever the per-game data-color codes are; a code seen in both halves is not a start.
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

// Whose move. From the MOVE LIST, not from any text on the page.
//
// The first attempt matched the name in the "X's move" readout against the player boxes, on the
// theory that it needed no vocabulary. It was wrong in the only place that mattered: in a real game
// the boxes carry USERNAMES while the readout still says "White's move", so nothing matched, the
// fallback returned 'w' every time, and the panel thought it was our turn for the whole game.
//
// The move table is the FOUR-player one with two seats unused, so a row is four cells and the COLUMN
// says who moved: 0 = White, 2 = Black. Reading the column beats counting plies because a Setup
// Chess opening is not strictly alternating -- the two sides buy different numbers of pieces out of
// the same points budget, so a parity count drifts the moment one of them finishes placing first.
function variantsTurn() {
    const cells = [...document.querySelectorAll('.moves-table-cell.moves-move')];
    const played = cells.map((c, i) => ({san: (c.innerText || '').trim(), seat: i % 4}))
                        .filter(m => m.san);
    // chess.com's own "<at>/<total>" counter follows you back through the move list, so a position
    // you have browsed to reads ITS turn rather than the live one.
    const m = /^(\d+)\s*\/\s*(\d+)$/.exec(
        (document.querySelector('.moves-atMoveOfTotal')?.innerText || '').trim());
    const upto = m ? Math.min(parseInt(m[1], 10), played.length) : played.length;
    return variantsTurnFrom(played, upto);
}

// Pure, so the ladder can check the part that was wrong without a DOM.
function variantsTurnFrom(played, upto) {
    if (!upto) return 'w';                             // nothing played yet: White opens
    return (played[upto - 1].seat === 0) ? 'b' : 'w';  // the other side to whoever just moved
}

// A board map -> a FEN placement field. Pure, so the ladder can check it without a DOM.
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
    // An empty board is the setup phase before anything is placed, not a position. Analysing it
    // would park the engine on a bare board and report mate.
    const kings = Object.values(board).filter(p => p === 'K' || p === 'k').length;
    if (kings < 2) return undefined;
    // Castling '-' on purpose: a Setup Chess back rank is bought, not dealt, so the usual
    // king-and-rook-on-home-squares inference means nothing here.
    return `${variantsPlacement(board)} ${variantsTurn()} - - 0 1`;
}

// MISMATCH GUARD. The panel analysed the position we last pushed (lastPushKey); by the time its move
// comes back the board may not be that position any more -- the opponent replied, a takeback landed,
// or the DOM was mid-update when we read it. Clicking then plays a correct answer to a stale board,
// which is indistinguishable from a blunder and is exactly how the torn-read bug presented.
//
// Cheap: one extra scrape per move, of class names we already read. It compares the SAME key the
// push used, so anything that would have produced a different push produces a mismatch here.
// A scrape we cannot take ('no', i.e. mid-animation) counts as a mismatch on purpose -- unverifiable
// is not the same as unchanged, and the cost of waiting is one re-push.
let mismatchAborts = 0; // surfaced in the console; a rising count means the board is outrunning us

// `forPush` is the scrape the PANEL says this move was computed from, and it is the reference that
// actually matters. Comparing against our own last push answers a different question -- "has the
// board changed since we last told anyone about it" -- and those come apart precisely when the panel
// declines a push (a puzzle misread leaves it holding the previous position on purpose). The board
// then matches our newest push, this guard passes, and a move belonging to an older position is
// clicked into a live one: measured three times, each a previous puzzle's answer played into the
// next puzzle, legal enough for the site to accept it.
//
// Absent (a pasted FEN, the panel's own board) it falls back to lastPushKey, which is the check
// exactly as it was. Four-player never reaches here: every caller skips this guard for 4PC, because
// the 8x8 re-scrape cannot match a 14x14 board (see the automove handler).
function boardStillMatchesAnalysis(forPush) {
    const reference = forPush || lastPushKey;
    if (!reference) return true; // nothing analysed yet -- nothing to contradict
    const res = tryScrapePosition();
    if (res === 'no') return false;
    return `${getOrientation()}|${res}` === reference;
}

// Both "board is animating" aborts below are WAITS, and a wait needs a deadline. chessground
// animates in ~200ms, so past this the DOM is stuck, not moving -- a piece left tagged `.anim`
// or parked on a fractional coordinate by an animation that got cut short. Storm/Racer swap the
// whole position between puzzles and hit that constantly. Unbounded, one stuck piece froze the
// panel on a dead position FOREVER: it kept re-issuing the old puzzle's move into a board that
// had moved on, and the half-completed two-click left a piece selected -- the "board gets
// bugged" report. Same reasoning as PUZ_TEAR_RETRIES below: accept a state that PERSISTS rather
// than stall the panel. Degrading is safe -- a stuck piece reads at its rounded-off square.
const ANIM_STALL_MS = 700;
let animStallSince = 0;

function animationStalled() {
    const now = Date.now();
    if (!animStallSince) {
        animStallSince = now; // first refusal: this is a real animation, wait for it
        return false;
    }
    return now - animStallSince > ANIM_STALL_MS;
}

let lastScrapeFail = '';
// The 4-player lane's reason for THIS scrape's failure; the generic "board but N pieces" overwrote it
// before any reader saw it (audit 3.1.333 CONTENT2-1).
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

// THE FRAME MATTERS AS MUCH AS THE MESSAGE -- an unexpected TypeError anywhere in the scrape wedges
// the panel exactly like the deliberate aborts do, but needs a completely different fix. It used to
// be reported as 70 characters of `at chrome-extension://<32-char id>/src/scripts/con`, which is the
// id and nothing else: no file, no line, no column. Dropping the origin leaves the part that
// identifies the bug -- and takes the EXTENSION ID out of a report written to be pasted in public,
// which is the one thing in this dump that should never leave the machine.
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
        // 4PC url but is4PC() said no -- that can only be `site`, which is assigned in window.onload
        // and so is undefined in a content script injected into an already-loaded page.
        return fourPCFail(`4-player url but site=${JSON.stringify(site)} -- reload the page`);
    }
    // Read the pieces, not a move list. Returns early like the ChessBase path because the sanitizer
    // below strips the '/' and ' ' a FEN is made of.
    if (isGeometricVariantsBoard()) {
        const fen = scrapePositionVariantsFen();
        // '***ccgeo***'. NOT 'ccfen' -- that tag ALREADY EXISTS: chess.com's ordinary move-list
        // scrape ships '***cc' + 'fen***', and teaching the panel to read ccfen as a bare FEN
        // hijacked every normal chess.com game into the wrong parser, which produced an empty
        // position and a dead panel in every game while the lobby (which uses 'ccpuz') kept working.
        // The first two characters still pick the "detected on" label, so this stays Chess.com.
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
            // "From Position" custom starts only exist on lichess. DEFAULT_POSITION matches
            // lichess's scrape order/turn but NOT chess.com's (h8-first, turn 'b' at load), so
            // on chess.com a normal game's standard start reads as "custom" and corrupts every
            // scrape (ships startpos + moves that don't apply -> "Invalid move: e3"). Gate to lichess.
            // lichess: the cached From-Position start (see onPositionLoad). chess.com: the
            // /practice/custom page carries its starting FEN in the URL itself, which sidesteps
            // the piece-scrape turn/order problem this gate exists for -- without it the panel
            // analyzed startpos + the session's SANs, i.e. a different game (found 2026-08-14
            // driving an engineered mate position vs a bot).
            const customStart = (site === 'lichess') ? readStartPos(startPosKey())?.position
                : (site === 'chesscom') ? ccPracticeCustomStart() : null;
            if (customStart && customStart !== DEFAULT_POSITION) {
                // "From Position" game (custom start, e.g. endgame practice vs the AI): the SANs
                // only make sense from THAT position, so ship it along like the chess960 path does
                prefix += 'var***';
                res = customStart + '&*****';
                res += (getMoveRecords()?.length) ? scrapePositionFen() : '?';
            } else {
                prefix += 'fen***';
                res = scrapePositionFen();
            }
        } else {
            res = scrapePositionPuz();
            const stated = (site === 'lichess') ? statedStartOnBoard(res) : null;
            if (stated) {   // a page-stated start still on the board: see statedStartOnBoard
                prefix += 'var***';
                res = stated + '&*****?';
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
            // Off lichess only capture960Start files a start, and 3.1.329 filed boards already past
            // move 0 (audit 3.1.329 SCRAPE-2): a stored one that is not a 960 start is not used.
            const stored = readStartPos(key960())?.position;
            const startPos = ((site === 'lichess') ? stored : chess960Start(puzBoard(stored)))
                || (site !== 'lichess' && seen960Start) || DEFAULT_POSITION;
            res = startPos + '&*****';
        }
        const moves = getMoveRecords();
        res += (moves?.length) ? scrapePositionFen(moves) : '?';
    }

    return (res != null) ? prefix + res.replace(/[^\w-+=#*@&]/g, '') : 'no';
}

// Has this chess.com game ENDED? Only positive evidence counts, because a wrong "ended" in a live
// game brings back the history-board click of 3.1.328 SCRAPE-2 and holds every Autoplay click
// (moveHeldBack, audit 3.1.330 SCRAPEA-1), while a wrong "live" only costs history review. Two
// signs, neither on the repo's fixture (a game in progress): the game-over modal (the class
// GRIND_SITES matches), or a result in the move list's text, which no SAN can contain.
// ponytail: unmeasured markup; if neither sign shows on a finished page this stays "live", as before.
const RESULT_IN_TEXT = /(^|\s)(1-0|0-1|1\/2-1\/2|½-½)(\s|$)/;
function chesscomGameOver() {
    if (document.querySelector('[class*="game-over-modal"]')) return true;
    return RESULT_IN_TEXT.test(knownMoveContainer()?.textContent || '');
}

// `moves` is the caller's own getMoveRecords() result when it has one (the variant branch already
// queried it to decide whether to come here); the default keeps every other caller as it was.
function scrapePositionFen(moves = getMoveRecords()) {
    let res = '';
    // The selected move only truncates the scrape when reviewing history. At the LIVE
    // position lichess often marks no move as selected (notably right after you move,
    // while the opponent is to reply) -- don't bail to an empty start position then;
    // fall through and scrape ALL moves, which is the current position.
    const selectedMove = getSelectedMoveRecord();
    if (isChesscomVariants()) {
        // live variant game: scrape every ply's SAN straight through to the latest move (the
        // current position). Fairy-Stockfish rebuilds the position from UCI_Variant + these SANs.
        for (const cell of moves) {
            res += cell.textContent.trim() + '*****';
        }
        return res;
    }
    if (site === 'chesscom') {
        // PLAYING A GAME READS TO THE LATEST MOVE, as lichess's live list does. The viewed-move marker
        // is the node's last child in the repo's fixture, so stepping back stopped the scrape there:
        // the panel analysed the history position and, once the 5 s hold ran out, Autoplay clicked
        // that move onto the history board (audit 3.1.328 SCRAPE-2). History review (Autoplay off,
        // or an analysis page) still follows the viewed move, and so does a FINISHED game: a game page
        // keeps its /game path after the end and for archived games, so with Autoplay left on review
        // stuck on the final position (audit 3.1.329 SCRAPE-3).
        const toLatest = !!config.autoplay && CC_GAME_PATH.test(location.pathname) && !chesscomGameOver();
        for (const moveWrapper of moves) {
            const move = moveWrapper.lastElementChild;
            // This branch takes `.node` unfiltered, unlike the variants branch above which already
            // skips "trailing empty placeholder cells". A childless one made this a TypeError, and
            // tryScrapePosition catches that and returns 'no' for the WHOLE scrape -- so a single
            // placeholder meant the extension saw nothing at all. Skip rather than break: a trailing
            // placeholder makes them equivalent, and if one ever landed mid-list the resulting gap
            // makes the popup's SAN replay throw (caught, safe), whereas truncating to a valid
            // shorter prefix would silently analyse a stale position and play a move for it.
            if (!move) continue;
            if (move.lastElementChild?.classList.contains('icon-font-chess')) {
                res += figurineSan(move.lastElementChild.getAttribute('data-figurine'), move.innerText) + '*****';
            } else {
                res += move.innerText + '*****';
            }
            if (!config.simon_says_mode && !toLatest && move === selectedMove) {
                break;
            }
        }
    } else if (site === 'lichess') {
        // In the LIVE game move list, always scrape through to the latest move (= the current
        // position). lichess obfuscates the selected-move class (`.a1t`) and it varies between
        // deploys/sessions -- if it's misread, breaking on it stops one move short and Mephisto
        // then analyses the wrong side's turn (shows the opponent's move, never autoplays). In
        // the analysis/puzzle tree (.tview2) there's no live position, so honour the selected
        // move there to keep history review working.
        const isLiveGame = !!getLichessMovesApp();
        for (const move of moves) {
            // a sideline's first move carries its number INSIDE the node ("1...c5"); the SAN is the <san>
            const san = move.querySelector?.('san');
            res += (san ? san.textContent : move.innerText.replace(/\n.*/, '')) + '*****';
            if (!config.simon_says_mode && !isLiveGame && move === selectedMove) {
                break;
            }
        }
    }
    return res;
}

// "square-54" (chess.com's file-then-rank digit pair, on pieces AND highlight overlays) -> "e4".
// Same conversion the piece loop below does inline; named here because the last-move highlights
// need it too. Returns null for anything that isn't a square class.
function chesscomSquareOf(el) {
    const m = (el?.className || '').match(/square-(\d)(\d)/);
    return m ? String.fromCharCode('a'.charCodeAt(0) + parseInt(m[1]) - 1) + m[2] : null;
}

// Last ACCEPTED chess.com piece-only scrape, for the second torn-read guard in scrapePositionPuz.
// A tear is "the highlight pair moved but the pieces didn't"; these hold what to compare against.
let lastPuzPlacement = '';
let lastPuzHighlight = '';
let puzTearKey = '';
let puzTearCount = 0;
const PUZ_TEAR_RETRIES = 3; // a real tear closes in a frame or two; anything that persists is real

// Are we on a puzzle page? From the URL, because the SCRAPE cannot tell: a lichess puzzle has a
// real move list (.tview2), so it comes through the ordinary `fen***` path exactly like a game --
// only chess.com's puzzles, which ship no move list at all, fall to the `puz***` prefix.
//
// Puzzle Rush / Storm / Racer / Streak are included: they are puzzles, played under a clock.
function isPuzzlePage() {
    const path = location.pathname;
    if (site === 'lichess') return /^\/(training|storm|racer|streak)(\/|$)/.test(path);
    // /daily is the Daily Puzzle (/daily-chess-puzzle redirects there); daily GAMES live under /game/daily
    if (site === 'chesscom') return /^\/(puzzles|lessons\/practice|daily|daily-chess-puzzle)(\/|$)/.test(path);
    if (site === 'blitztactics') return true; // the whole site is puzzles
    // tactics.chessbase.com too. As `false` the panel switched an auto-enabled Puzzle Mode off there,
    // and Auto-Next's ChessBase Solve button answers only to Puzzle Mode (audit 3.1.330 SCRAPEB-3).
    return site === 'chessbase';
}

function scrapePositionPuz() {
    if (isAnimating() && !animationStalled()) {
        throw Error("Board is animating. Can't scrape.")
    }
    let res = '';
    const occupied = new Set(); // squares holding a piece, for the torn-read guard below
    if (site === 'chesscom') {
        for (const piece of getPieces()) {
            let [colorTypeClass, coordsClass] = [piece.classList[1], piece.classList[2]];
            if (!coordsClass.includes('square')) {
                [colorTypeClass, coordsClass] = [coordsClass, colorTypeClass];
            }
            const [color, type] = colorTypeClass;
            const coordsStr = coordsClass.split('-')[1];
            const coords = String.fromCharCode('a'.charCodeAt(0) + parseInt(coordsStr[0]) - 1) + coordsStr[1];
            occupied.add(coords);
            res += `${color}-${type}-${coords}*****`;
        }
        // A chess.com puzzle ships PIECES ONLY -- there is no move list on the page, so the FEN the
        // popup rebuilds from them carries an empty en-passant field and ep captures simply do not
        // exist for the engine. That silently breaks the pawn endgames these puzzles are full of.
        // The last move IS on the page, as the two highlighted squares: ship it and let the popup
        // decide whether it was a double pawn push. Best-effort -- no highlights (the puzzle's
        // opening position) just means there is no ep right to declare.
        const placement = res; // pieces only, before any lm- suffix -- the torn-read comparison key
        let highlightKey = '';
        try {
            const [from, to] = getLastMoveHighlights().map(chesscomSquareOf);
            if (from && to) {
                highlightKey = `${from}${to}`;
                // SECOND TORN-READ GUARD, and the one that actually catches a QUIET move.
                // getLastMoveHighlights swaps from/to so that `to` is whichever end holds a piece
                // (the DOM order of .highlight is arbitrary, so that swap is how the destination is
                // identified at all). The consequence is that the `occupied.has(from)` test below is
                // structurally unable to fire for a quiet move: in a torn read the only occupied end
                // IS the origin, so the swap renames it `to` and `from` is the empty square. It only
                // ever caught CAPTURES, where the captured piece keeps the destination occupied so no
                // swap happens. A torn quiet move sailed through as a REVERSED last move.
                //
                // What a tear cannot fake: every real move moves a piece. So if the highlight pair
                // changed since the last accepted scrape while the placement did not, the highlight
                // overlay has been updated and the pieces have not -- exactly the gap. Bounded by
                // PUZ_TEAR_RETRIES so a state that PERSISTS is accepted rather than stalling the
                // panel forever (the failure mode the guard below is deliberately shaped to avoid).
                const tearKey = `${placement}|${highlightKey}`;
                if (lastPuzPlacement && placement === lastPuzPlacement && highlightKey !== lastPuzHighlight) {
                    puzTearCount = (puzTearKey === tearKey) ? puzTearCount + 1 : 1;
                    puzTearKey = tearKey;
                    if (puzTearCount <= PUZ_TEAR_RETRIES) {
                        throw Error('Board mid-update (highlight moved but no piece did).');
                    }
                } else {
                    puzTearKey = ''; puzTearCount = 0;
                }
                // TORN-READ GUARD. Pieces come from `.piece.square-NN` classes and the last move from
                // the separate `.highlight` overlays -- two independent bits of DOM that chess.com does
                // not update in one paint. In the gap the highlight can already name the opponent's
                // reply while the moved piece is STILL ON ITS ORIGIN square. That scrape is a position
                // which never existed; it is perfectly legal so nothing downstream rejects it, and the
                // turn getTurn() derives from that same highlight says it is our move -- so the engine
                // analyses a fiction and plays a move for it. That is the "didn't wait for the opponent
                // and then blundered" bug; data-test-animating does not reliably cover the window.
                //
                // ONLY `from` still being occupied proves a tear. Deliberately NOT also requiring `to`
                // to be occupied: chess.com highlights castling by the KING's squares here, but if it
                // ever highlights the rook's, both ends read empty afterwards -- and rejecting on that
                // would reject the settled position too, on every retry and every fallback poll, which
                // stalls the panel on that position permanently. When only `to` looks wrong we simply
                // don't claim a last move (so no ep right) and scrape the position as before.
                if (occupied.has(from)) {
                    throw Error('Board mid-update (piece still on the last move\'s origin square).');
                }
                if (occupied.has(to)) res += `lm-${from}${to}*****`;
            }
        } catch (e) {
            if (/mid-update/.test(e.message)) throw e; // torn read: must NOT be scraped at all
            /* no readable last move -- fall through with pieces only, as before */
        }
        // Only an ACCEPTED read updates the baseline; a rejected one threw above, so the next attempt
        // still compares against the last position we actually believed.
        lastPuzPlacement = placement;
        lastPuzHighlight = highlightKey;
    } else {
        const pieceMap = {pawn: 'p', rook: 'r', knight: 'n', bishop: 'b', queen: 'q', king: 'k'};
        const colorMap = {white: 'w', black: 'b'};
        // One layout read per scrape, not one per piece (C4): every piece is a square wide, and
        // the board is the element isAnimating() just measured.
        const squarePx = getBoard().getBoundingClientRect().width / 8;
        for (const piece of getPieces()) {
            if (piece.classList[0] === 'ghost') continue; // the drag placeholder, not a real piece
            const transform = piece.classList.contains('dragging')
                ? document.querySelector('.ghost')?.style.transform ?? piece.style.transform
                : piece.style.transform;
            const xyCoords = transform.substring(transform.indexOf('(') + 1, transform.length - 1)
                .replaceAll('px', '').replace(' ', '').split(',')
                .map(num => Number(num) / squarePx + 1);
            // A settled piece sits on an integer file/rank. Fractional coords mean the board
            // is mid-animation (a piece sliding, or the whole-board flip at game start).
            // chessground no longer tags animating pieces with `.anim`, so isAnimating() above
            // misses it; scraping now would drop the moving pieces and emit a corrupt partial
            // position (e.g. "8/8/8/8/8/8/8/NB1QBN1R"). Abort and let the next poll retry.
            const file = Math.round(xyCoords[0]);
            const rank = Math.round(xyCoords[1]);
            if ((Math.abs(xyCoords[0] - file) > 0.1 || Math.abs(xyCoords[1] - rank) > 0.1)
                    && !animationStalled()) {
                throw Error("Board is animating. Can't scrape.");
            }
            const coords = (getOrientation() === 'black')
                ? String.fromCharCode('h'.charCodeAt(0) - file + 1) + rank
                : String.fromCharCode('a'.charCodeAt(0) + file - 1) + (9 - rank);
            occupied.add(coords);
            res += `${colorMap[piece.classList[0]]}-${pieceMap[piece.classList[1]]}-${coords}*****`;
        }
        // The last move, as chess.com's branch ships it, so the popup can declare an en-passant right.
        // Storm and Racer have no move list, so without it an ep capture never existed for the engine
        // (audit 3.1.328 SCRAPE-4). Same transform math as the pieces; only when the destination is
        // occupied and the origin empty, so a half-painted board declares nothing. BlitzTactics too: its
        // puzzles are the same pieces-only scrape, and its .move-from/.move-to carry the transform
        // getTurn already matches against the pieces (audit 3.1.330 SCRAPEB-4).
        if (site === 'lichess' || site === 'blitztactics') {
            try {
                const sqOf = el => {
                    const t = el?.style?.transform || '';
                    const [x, y] = t.substring(t.indexOf('(') + 1, t.length - 1).replaceAll('px', '').replace(' ', '')
                        .split(',').map(n => Math.round(Number(n) / squarePx + 1));
                    if (!(x >= 1 && x <= 8 && y >= 1 && y <= 8)) return null;
                    return (getOrientation() === 'black')
                        ? String.fromCharCode('h'.charCodeAt(0) - x + 1) + y
                        : String.fromCharCode('a'.charCodeAt(0) + x - 1) + (9 - y);
                };
                const [from, to] = getLastMoveHighlights().map(sqOf);
                if (from && to && occupied.has(to) && !occupied.has(from)) res += `lm-${from}${to}*****`;
            } catch (e) { /* no readable last move: pieces only, as before */ }
        }
    }
    return (res) ? getTurn() + '*****' + res : null;
}

// Is this chess.com board drawn from Black's side, read off the board itself: the `flipped` class
// when it carries one, otherwise the pieces -- a piece on a low rank drawn ABOVE one on a higher
// rank means the board is upside down. Pieces carry `square-FR` (file, rank) classes. False when it
// cannot tell (no board, or every piece on one rank), which is the old answer.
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

// chess.com's figurine notation draws the piece as an icon, so the text alone is "e5" for a knight
// move -- the piece letter goes back in FRONT. Except on a promotion, where the icon is the piece
// promoted TO: "e8=" + Q is e8=Q, and prefixing it made "Qe8=", which the SAN replay rejects -- and
// with it every later scrape of that game. (Only the prefix case was seen on a live page.)
function figurineSan(figurine, text) {
    const t = String(text || '');
    return t.includes('=') ? t.replace('=', '=' + (figurine || '')) : (figurine || '') + t;
}

// The colour WE play, when the page says so apart from its board orientation; null otherwise (the
// panel then uses the orientation, which is right everywhere else). Lichess never turns a Racing
// Kings board round, so orientation reads "white" for a Black player there; the clock layout still
// puts the player's own clock at the bottom, coloured. Spectating, the bottom clock is the
// orientation's colour, so this agrees with it.
//
// PINNED PER GAME. Both readings are screen positions, so pressing the site's flip control swapped
// them mid-game: real moves were sent for the opponent's pieces and Autoplay stopped on our own turn.
// Read afresh only for a new game: a new path, or a move list back under two plies (one chess.com
// URL hosts many games).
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
// The player has flipped the board, so "bottom" is the opponent. Not an orientation test: lichess
// never turns a Racing Kings board round, and there the bottom clock is the player's either way.
function boardFlippedFromSide() {
    const me = playerColor();
    return !!me && bottomColor() !== me;
}

function getOrientation() {
    let orientedBlack = true;
    if (site === 'taketaketake') {
        // the app keeps the viewer's color at the bottom ('blackDown' when playing black);
        // spectators default to white-down
        return (ttQuery()?.myColor === 'black') ? 'black' : 'white';
    }
    if (site === 'chessbase') {
        // no site board to overlay; orientation from the model when it says so, otherwise from the
        // side to move, so the solver sees the puzzle from the moving side's perspective
        const geo = cbGeometry();
        if (geo) return geo.flipped ? 'black' : 'white';
        const fen = cbFen();
        return (fen && fen.split(' ')[1] === 'b') ? 'black' : 'white';
    }
    // Four-player never uses this answer (the lane reads its seat from the coordinate labels), but
    // the variants branch below would decode a base64 sprite per piece -- up to 64 -- on every push
    // and every poll to produce it, since 4PC's data-color 0-3 misses the fast path.
    if (is4PC()) return 'white';
    if (isChesscomVariants()) return getChesscomVariantsOrientation();
    if (site === 'chesscom') {
        const topLeftCoord = document.querySelector('.coordinate-light')
            || document.querySelector('.coords-light');
        // The labels exist only while the player shows coordinates; without them this used to fall
        // through to 'white' and a Black player got every move mirrored. The board itself says it.
        orientedBlack = topLeftCoord ? topLeftCoord.innerHTML === '1' : boardShowsBlack(getBoard());
    } else if (site === 'lichess') {
        const topLeftCoord = document.querySelector('.files');
        // same trap: .files is the coordinate strip. chessground always sets orientation-* on the
        // board's own wrapper, coordinates or not.
        orientedBlack = topLeftCoord ? topLeftCoord.classList.contains('black')
            : !!getBoard()?.querySelector?.('.cg-wrap')?.classList.contains('orientation-black');
    } else if (site === 'blitztactics') {
        const topLeftCoord = document.querySelector('.files');
        orientedBlack = topLeftCoord && topLeftCoord.classList.contains('black');
    }
    return (orientedBlack) ? 'black' : 'white';
}

// The chess.com variants board has no coordinate labels or flip class, and piece data-color codes
// are assigned per-game (5/6/7...), so we can't hardcode "white=N". Classify the two sides
// RELATIVELY: decode each colour's SVG sprite -- the lighter-filled side is White. The board is
// White-oriented (a1 bottom-left) when White's pieces sit LOWER on screen (larger translateY).
// ponytail: relative-lightness heuristic; needs both colours present on the board (true except in
// near-empty antichess/atomic endgames) -- falls back to 'white' (un-flipped) when it can't tell.
function getChesscomVariantsOrientation() {
    const pieces = [...document.querySelectorAll('.piece.BasePiece-component:not([data-dead])')];
    // TWO-PLAYER BOARDS SAY IT OUTRIGHT. data-color is 5=White / 6=Black there (measured on Setup
    // Chess and Crazyhouse), so which colour sits lower needs no guessing -- and this runs on every
    // scrape and every click, where the fallback below decodes a base64 SVG per piece to average its
    // fill colours. That heuristic stays for 4PC, whose four seats are not light-vs-dark at all.
    const two = pieces.filter(p => CC_VARIANTS_COLORS[p.getAttribute('data-color')]);
    if (two.length >= 2) {
        const ys = {w: [], b: []};
        for (const p of two) {
            const y = parseFloat((/,\s*(-?\d+(?:\.\d+)?)px/.exec(p.getAttribute('style')) || [0, 0])[1]);
            ys[CC_VARIANTS_COLORS[p.getAttribute('data-color')]].push(y);
        }
        const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
        if (ys.w.length && ys.b.length) return (avg(ys.w) > avg(ys.b)) ? 'white' : 'black';
    }
    const groups = {}; // colour code -> {ys:[...], light}
    for (const p of pieces) {
        const c = p.getAttribute('data-color');
        const y = parseFloat((/,\s*(-?\d+(?:\.\d+)?)px/.exec(p.getAttribute('style')) || [0, 0])[1]);
        (groups[c] || (groups[c] = {ys: [], light: spriteLightness(p)})).ys.push(y);
    }
    const sides = Object.values(groups).filter(g => g.light != null);
    if (sides.length < 2) return 'white';
    const avgY = g => g.ys.reduce((a, b) => a + b, 0) / g.ys.length;
    const white = sides.reduce((a, b) => (b.light > a.light ? b : a));
    const black = sides.reduce((a, b) => (b.light < a.light ? b : a));
    return (avgY(white) > avgY(black)) ? 'white' : 'black';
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

// -------------------------------------------------------------------------------------------
// TakeTakeTake (taketaketake.com): the board is a WebGPU canvas with NO DOM pieces/squares, so
// the position comes from the page's React state via tt-probe.js (MAIN-world content script).
// The probe answers its query event SYNCHRONOUSLY on a random per-session state channel (tt-probe.js)
// (JSON: fen, moves[{san,uci}], myColor, clocks in ms, increment), so ttQuery() is a plain
// synchronous read from the scrapers' point of view.

// item 1: the MAIN-world probes (tt-probe.js / cb-probe.js) each pick a RANDOM per-session channel
// id and announce it over the fixed 'm9' rendezvous. We capture it and wire the state/update
// listeners onto that random channel, so the data-carrying events have no fixed name to fingerprint.
// (state = query RESPONSE, update only, never schedulePush or it self-loops; update = unsolicited
// PUSH from the probe's subscription, which refreshes + schedules a scrape.)
let ttState = null, ttSid = null;
let cbState = null, cbSid = null; // cb is wired in the SAME rendezvous below; declared here for it
function onProbeAnnounce(e) {
    let d;
    try { d = JSON.parse(e.detail); } catch (err) { return; }
    if (!d || !d.s) return;
    if (!PROBE_TYPES.includes(d.t)) return;   // only the probe this host can have (see below)
    // One channel per probe per document: every new name a page offered stacked another permanent
    // listener, and the replay below answered it.
    if (d.t === 'tt' && !ttSid) {
        ttSid = d.s;
        document.addEventListener(ttSid + 's', ev => { try { ttState = JSON.parse(ev.detail); } catch (err) { ttState = null; } });
        // Gated on the observer as well as the config: a closed panel keeps its config but stops the
        // observer, and this push kept scraping and waking the worker on every move (audit 3.1.335
        // CONTENT1-3). The next config push starts both again.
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
        // the probe runs at document_start and has almost certainly already caught the page's own
        // bootstrap payload by now; ask it to replay what it is holding
        try { document.dispatchEvent(new CustomEvent(puzSid + 'r')); } catch (err) { /* */ }
    }
}

// Only where a probe can exist. Listening on every site made one synthetic event an install check
// for any page: this answered at once on a name the caller chose. On lichess and chess.com the probe
// is only registered while Puzzle Capture is on, and there a reply tells a page nothing the probe's
// own patches do not.
// AND ONLY THAT HOST'S PROBE. Gating by host still let TakeTakeTake and ChessBase answer a `puz`
// announce, the one type that replies on the caller's chosen name, so a page script could run an
// install check there long after the probes' own announce window (audit 3.1.328 PAGE-6).
// AND ONLY ON A PUZZLE ROUTE. The probe is registered for puzzle routes only since 3.1.330, so on a
// game page no probe announces and the reply above was the one thing a page could detect: one
// synthetic `puz` announce during a rated game told it Read Solutions was on (audit 3.1.330 PAGEB-1,
// PAGEA-3). Read from the URL the document loaded with, as the probe's registration is. The routes
// are isPuzzlePage()'s, which cannot be called here (`site` is set at load); a test pins the two.
const PUZ_ROUTE_AT_LOAD = /(^|\.)lichess\.org$/.test(location.hostname)
    ? /^\/(training|storm|racer|streak)(\/|$)/ : /^\/(puzzles|lessons\/practice|daily|daily-chess-puzzle)(\/|$)/;
const PROBE_TYPES = /(^|\.)taketaketake\.com$/.test(location.hostname) ? ['tt']
    : location.hostname === 'tactics.chessbase.com' ? ['cb'] : ['puz'];
if (/(^|\.)taketaketake\.com$/.test(location.hostname) || location.hostname === 'tactics.chessbase.com') {
    document.addEventListener('m9', onProbeAnnounce);
} else if (/^(www\.)?(chess\.com|lichess\.org)$/.test(location.hostname)
        && PUZ_ROUTE_AT_LOAD.test(location.pathname || '')) {
    chrome.storage.local.get('puzzle_capture', ({puzzle_capture: v}) => {
        if (v === 'true') document.addEventListener('m9', onProbeAnnounce);
    });
}

// --- captured puzzle solutions ---------------------------------------------------------------
// The page-world probe (puz-probe.js) reports things SHAPED like a puzzle: a position next to a line
// of moves. Nothing it reports is trusted on that basis. A line is kept only if chess.js can replay
// it in full from the position it came with -- an illegal or half-legal line is a payload we have
// misread, and the one outcome worth engineering against is playing a confident wrong move into a
// puzzle. Whether the position is the one on the BOARD is a separate check again, and it happens at
// lookup time in popup.js, which is where the rendered board is known.
//
// Storing by placement+side means a capture for a DIFFERENT run (the failure that got the earlier
// version of this reverted) can only ever MISS. It cannot mis-answer: a key that is not the board's
// key is never read.
const puzzleCaptures = new Map();   // "placement stm" -> {line, id, where}
let puzSid = null;
let puzzleReported = 0;
// unread-shape lines logged per page, capped like puzzleReported but kept apart so they cannot
// suppress the summary (audit 3.1.333 CONTENT2-2)
let puzzleUnreadLogged = 0;
// Bookkeeping for the diagnostics. "Nothing was captured" has three very different causes -- the
// probe saw no payload, it saw one in an encoding we cannot read, or it read one and the moves did
// not replay -- and a single count of zero cannot tell them apart. It cost a full round trip with a
// user to learn that, so the counts and one raw sample are kept and reported.
let puzzleSeen = 0;       // candidate payloads the probe offered
let puzzleUnread = 0;     // ...whose solution field was in an encoding we could not decode
let puzzleRejected = 0;   // ...that decoded but would not replay from any candidate position
let puzzleSample = null;  // a short look at the last thing we could not use

function puzzleCaptureKey(fen) {
    const p = String(fen).trim().split(/\s+/);
    return `${p[0]} ${p[1] === 'b' ? 'b' : 'w'}`;
}

// chess.js THROWS on a move it does not like rather than returning false, which matters here more
// than anywhere else: rejecting a payload is the normal path, not the error path.
function puzzleTryMove(c, m) {
    try { return !!c.move(m); } catch (e) { return false; }
}

// chess.com encodes its solution as TCN, two characters per move. Same algorithm as the puzzle
// database's importer (src/scripts/puzzle-db.js) -- that copy lives in the service worker, which the
// page world cannot reach, and pulling the whole IndexedDB module into every tab to borrow twenty
// lines of string arithmetic is the wrong trade. If either copy changes, both must.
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

// chess.com's Daily Puzzle ships its solution as SAN under the SAME `tcnMoveList` key the rated
// tactics use for TCN (`Rd8+ Kh7 Ra8`, as the importer's daily rows do), and SAN needs the position
// to mean anything, so it is read here against the fen that came beside it. Without this every daily
// capture was counted unread and dropped (audit 3.1.331 PUZPROBE-1). Only a line legal all the way
// through comes back; anything else is null, and the TCN reading is still offered beside it.
// The field carries the same tokens the importer meets in it (puzzle-db.js ccDailySans): about one
// line in eight ends in the result ('Rd8+ Kh7 Rb1 1-0') and some carry move numbers, and chess.js
// cannot play either, so they rejected the whole capture. They are dropped here by the same rule; a
// variation in parentheses is still refused, as there (audit 3.1.332 CONTENT1-1 / PUZPROBE-1).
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

// Does this whole line replay from this position? Nothing is stored on a partial answer -- a line
// that fits for three moves and then does not is a payload we have misread, and misreading it is
// exactly how the reverted version played confident wrong moves.
function puzzleLineFits(fen, moves) {
    try {
        const c = new Chess('chess', fen);
        for (const m of moves) {
            if (!puzzleTryMove(c, {from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4]})) return false;
        }
        return true;
    } catch (e) { return false; }
}

function acceptPuzzleCaptures(found) {
    // OPT-IN GATE. The worker registers the probe only while the setting is on, but a tab loaded
    // before it was switched off still has one, and nothing is retained unless the user asked for it.
    // Before config has arrived the intent is unknown, so a capture is not dropped on that account.
    if (config && !config.puzzle_capture) return;
    if (!Array.isArray(found) || !found.length) return;
    let kept = 0, unknown = 0;
    for (const f of found) {
        if (!f) continue;
        puzzleSeen++;
        // Every reading of this payload that might be a solution. The page world offers what it could
        // not decide between (square indices from either corner, say); TCN is decoded here because the
        // decoder lives here. Only a reading that replays legally survives, so offering several costs
        // nothing and picking one blind would be the actual risk.
        const lineStrs = [];
        if (f.line) lineStrs.push(f.line);
        if (Array.isArray(f.alts)) for (const a of f.alts) if (a) lineStrs.push(a);
        if (!lineStrs.length && f.raw && typeof f.raw.value === 'string') {
            const tcn = puzzleTcnToUci(f.raw.value.trim());
            if (tcn) lineStrs.push(tcn);
            const san = puzzleSanToUci(f.fen, f.raw.value);
            if (san) lineStrs.push(san);
        }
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

        // Candidate starting positions. A payload either states the position, or (lichess) states the
        // game's moves and leaves the position to be derived -- and where in that game the puzzle
        // starts is a CONVENTION, not something to hardcode. So the candidates are offered and the
        // one where the whole solution is legal is the one that is kept. If a site changes its mind
        // about the convention this keeps working; if none of them fit, nothing is stored.
        const cands = [];
        let moves = null;
        if (typeof f.fen === 'string' && f.fen.trim()) {
            const parts = f.fen.trim().split(/\s+/);
            cands.push(parts.length >= 4 ? f.fen.trim()
                     : `${parts[0]} ${parts[1] || 'w'} ${parts[2] || '-'} ${parts[3] || '-'} 0 1`);
        }
        if (typeof f.pgn === 'string' && f.pgn.trim()) {
            const san = f.pgn.trim().split(/\s+/).filter(Boolean);
            // measured on lichess /training: the puzzle position is after the FULL move list, and
            // solution[0] is the SOLVER's move -- which is what puzzle_expand already assumes. The
            // ply the payload carries is offered too, in case that is ever the cut instead.
            const cuts = [san.length];
            if (Number.isInteger(f.ply) && f.ply >= 0 && f.ply <= san.length) { cuts.push(f.ply, f.ply + 1); }
            for (const cut of cuts) {
                if (cut > san.length) continue;
                try {
                    const c = new Chess('chess');
                    let ok = true;
                    for (let i = 0; i < cut; i++) if (!puzzleTryMove(c, san[i])) { ok = false; break; }
                    if (ok) cands.push(c.fen());
                } catch (e) { /* not a game we can replay */ }
            }
        }

        // Every (position, reading) pair, and the first one that is legal all the way through wins.
        let start = null;
        for (const cand of cands) {
            for (const s of lineStrs) {
                const mv = String(s).split(/\s+/).filter(Boolean);
                if (mv.length && puzzleLineFits(cand, mv)) { start = cand; moves = mv; break; }
            }
            if (start) break;
        }
        if (!start || !moves) {
            // We understood the encoding and still could not use it: the moves do not replay from any
            // position the payload offered. That is the interesting failure -- it means the pairing or
            // the convention is wrong, not the decoding -- so it is counted apart from the unread ones.
            puzzleRejected++;
            puzzleSample = `rejected ${String(lineStrs[0]).slice(0, 40)} vs ${cands.length} position(s)`;
            if (puzzleReported < 3) {
                puzzleReported++;
                console.log(`puzzle capture: read a solution (${String(lineStrs[0]).slice(0, 40)}) but it does `
                          + `not replay from any of the ${cands.length} position(s) offered with it`);
            }
            continue;
        }

        // WHOSE MOVE IS FIRST DIFFERS BY SITE AND BY MODE, and getting it wrong shifts the whole
        // solution by a ply. Lichess Storm and chess.com's rated tactics both store the position
        // BEFORE the opponent's setup move, so their line[0] is the OPPONENT's; lichess /training
        // hands over the position with the solver already to move. That is a convention, and the
        // note in puzzle-db.js is there because reading it wrong once already cost a release.
        //
        // Rather than detect it, store BOTH readings under their own positions and let the board
        // choose: the puzzle you are looking at is at exactly one of them. The pre-setup position is
        // the opponent to move, so even if the board is caught there, it is not our turn and nothing
        // is played from it.
        const rating = (typeof f.rating === 'number' && f.rating > 0) ? f.rating : null;
        const store = (fen, line) => {
            if (!line.length) return;
            const key = puzzleCaptureKey(fen);
            if (!puzzleCaptures.has(key)) kept++;
            // delete first: Map.set on an existing key keeps its FIRST insertion slot, so a puzzle
            // served again in a later run would stay at the front and be the first one the cap evicts
            puzzleCaptures.delete(key);
            puzzleCaptures.set(key, {line: line.join(' '), id: f.id || null, where: f.where || null, rating});
        };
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
        // a Storm run is ~137 and a long session can stack several; keep the most recently captured
        const drop = puzzleCaptures.size - 400;
        let i = 0;
        for (const k of puzzleCaptures.keys()) { if (i++ >= drop) break; puzzleCaptures.delete(k); }
    }
    // Say what was captured, at most 3 times per page, and say it plainly: a shape we could not read
    // is the one thing worth reporting, because it is the difference between "this site is not
    // supported yet" and "this site is supported and the position simply is not one of these".
    if ((kept || unknown) && puzzleReported < 3) {
        puzzleReported++;
        console.log(`puzzle capture: ${puzzleCaptures.size} position(s) with a verified line`
                  + (unknown ? `, ${unknown} candidate(s) in an encoding not recognised` : ''));
    }
}

// Answer for the position ACTUALLY ON THE BOARD, or nothing. This is the check the revert note is
// about: compare against the rendered board, never against another copy of the same guess.
// Exposed on `self` rather than leaned on as a bare global: popup.js loads BEFORE this file, so the
// binding it would close over is not initialised yet at its load time. (The isolated world is not
// reachable from the page, so this name is not page-visible footprint.)
function puzzleCaptureFor(fen) {
    return puzzleCaptures.get(puzzleCaptureKey(fen)) || null;
}
self.puzzleCaptureFor = puzzleCaptureFor;

// The debugger route delivers its body to the MAIN world directly (the service worker injects it
// there), not through here -- an isolated-world content script cannot hand an event detail to the
// page. So there is nothing to ingest on this side; the extraction and the store both happen the
// same way a page-world catch does, and this file only sees the finished `found` array.

// which SOURCES the stored captures came from (page / fetch / xhr / ws / res.json / res.text / cdp),
// so a test can tell the debugger route apart from a lucky page-world catch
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

// ==================================================================================================
// FOUR-PLAYER CHESS (chess.com /variants/4-player-*)
//
// A 14x14 board with the four 3x3 corners removed, four seats, and positions in FEN4 -- none of
// which chess.js can represent, so this adapter does NOT feed the normal pipeline. It produces a
// FEN4 string straight from the DOM and the panel hands that to Tetrarch untouched.
//
// Everything here was measured against a live rotated game rather than assumed. Two facts carried
// the design:
//   * `data-color` is a COLOUR IDENTITY (0=R 1=B 2=Y 3=G), not a seat position. Verified by
//     comparing an unrotated lobby board against a game where the user sat Green: the pieces moved
//     around the screen, the ids stayed with their colours.
//   * the board ROTATES so your seat is at the bottom, and chess.com re-renders its coordinate
//     labels when it does. So orientation is READ from those labels, never inferred -- which is why
//     this works for any seat without a special case.
// ==================================================================================================

const FOURPC_SEATS = ['R', 'B', 'Y', 'G'];              // FEN4's array order, and data-color's
const FOURPC_FILES = 'abcdefghijklmn'.split('');
// each seat's back row: the 8 squares between (and including) its two rook corners. Setup-independent
// -- classic/modern/by/byg/rg only move the king between index 7 and 8 (RULES.md 3.3, 6.1).
const FOURPC_BACK = {R: ['rank', 1], B: ['file', 'a'], Y: ['rank', 14], G: ['file', 'n']};
let fourPCPrev = null;   // previous board, for the en-passant diff
let fourPCPrevKey = null, fourPCEp = null;   // ...its identity, and the field that diff produced
let fourPCTurn = null;   // last KNOWN side to move; sticky across scrapes that saw no move
let fourPCLastMover = null;   // {seat, lastFilled, key}: the last clean diff's mover, while the table lags
let fourPCCastleMem = null;   // seat -> {k, short, long}: castling rights only ever DECREASE in a game
// KEYED BY PATH, like fourPCModeCache below already is (audit finding #4, 2026-08-26): chess.com is
// a client-routed SPA, so browsing from a lobby preview or a finished game into a live one keeps
// this module alive -- and the first scrape of the new game then diffed its board against the
// unrelated leftover, which can name a bogus mover. A path change resets both.
let fourPCPrevPath = null;
function fourPCResetIfNavigated() {
    if (fourPCPrevPath === location.pathname) return;
    fourPCPrevPath = location.pathname;
    fourPCPrev = fourPCPrevKey = fourPCEp = null;
    fourPCTurn = null;
    fourPCLastMover = null;
    fourPCCastleMem = null;
}

// Commissioning diagnostic for the four-player lane. bgLog is silent while the tab is focused unless
// Premove is on, and a 4PC bring-up failure is exactly the thing you are staring at when it happens --
// so this reports to the PAGE console instead, once per distinct reason.
const fourPCSeen = new Set();
function fourPCFail(reason) {
    lastScrapeFail = '4PC: ' + reason;
    scrapeFail4pc = reason;
    if (fourPCSeen.has(reason)) return undefined;
    fourPCSeen.add(reason);
    console.warn(`Mephisto 4PC: ${reason}`);
    return undefined;
}

function is4PC() {
    return site === 'chesscom' && /\/variants\/4-player/.test(location.pathname);
}

// ...but CLICKING is gated harder. Boards it is sensible to click on: a real game, and the analysis
// board -- which is your own private board, so playing a line out on it is a normal thing to want
// and cannot affect anyone else's game. What stays excluded is the lobby's preview board and the
// variant setup pages: they render a full, perfectly scrapeable position, and autoplay would happily
// click pieces around a board that is not a game. The setup slug varies (4-player-chess,
// 4-player-classic, ...) while the game path does not: /variants/<slug>/game/<id>. Measured: the
// analysis board is /variants/4-player-chess/analysis, and autoplay silently refused every move there.
function is4PCGame() {
    return site === 'chesscom'
        && /^\/variants\/4-player[\w-]*\/(game\/\d+|analysis)/.test(location.pathname);
}

// Whose turn it is, as a pure function of what the page showed. Kept out of scrapePosition4PC so it
// can be driven without a DOM: elimination has never been seen in a real game, so a synthetic
// position is the only test it is ever going to get.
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
    // The board repaints before the move table does. When the diff names a seat, it is the fresher
    // of the two and the table has simply not caught up.
    const lastMover = movedSeat || (lastFilled >= 0 ? FOURPC_SEATS[lastFilled % 4] : null);
    if (lastMover) return nextLiving(lastMover);
    // No move yet: Red starts, unless Red is somehow already out.
    return isAlive('R') ? 'R' : nextLiving('R');
}

// The board's own coordinate labels -> which screen axis carries ranks, and what sits at each index.
// viewBox is "0 0 14 14", so one SVG unit is one square and Math.floor(x) is the column.
function fourPCGeometry() {
    const svg = [...document.querySelectorAll('svg')]
        .find(e => /Coordinates/.test(String(e.getAttribute('class') || '')));
    if (!svg) return fourPCFail('no Coordinates svg on the page') || null;
    const labels = [...svg.querySelectorAll('text')].map(t => ({
        v: (t.textContent || '').trim(), x: parseFloat(t.getAttribute('x')), y: parseFloat(t.getAttribute('y')),
    })).filter(t => isFinite(t.x) && isFinite(t.y));
    const digits = labels.filter(t => /^\d+$/.test(t.v));
    const letters = labels.filter(t => /^[a-n]$/.test(t.v));
    if (digits.length !== 14 || letters.length !== 14) {
        return fourPCFail(`coordinate labels: ${digits.length} digits, ${letters.length} letters (want 14/14)`) || null;
    }
    // ranks vary along whichever axis has 14 distinct values; files take the other
    const spread = (a, k) => new Set(a.map(t => Math.floor(t[k]))).size;
    const rankAxis = spread(digits, 'x') > spread(digits, 'y') ? 'x' : 'y';
    const fileAxis = rankAxis === 'x' ? 'y' : 'x';
    const rankAt = {}, fileAt = {};
    for (const t of digits) rankAt[Math.floor(t[rankAxis])] = parseInt(t.v, 10);
    for (const t of letters) fileAt[Math.floor(t[fileAxis])] = t.v;
    const host = document.querySelector('.TheBoard-squares') || svg.parentElement;
    const rect = host.getBoundingClientRect();
    return {rankAxis, fileAxis, rankAt, fileAt, size: rect.width / 14, rect};
}

// piece elements -> {square: {seat, type}}. Corners carry data-invisible and are skipped; FEN4
// writes them as ordinary empty squares anyway (RULES.md 11.2).
function fourPCBoard(geo) {
    const board = {};
    for (const p of document.querySelectorAll('.piece')) {
        if (p.hasAttribute('data-invisible')) continue;
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(p.getAttribute('style') || '');
        if (!m) continue;
        const cx = parseFloat(m[1]) / geo.size, cy = parseFloat(m[2]) / geo.size;
        const col = Math.round(cx), row = Math.round(cy);
        // same settledness rule as variantsBoard above (audit finding #6): a fractional coordinate
        // is a piece mid-slide, and rounding it corrupts the scraped position for this tick
        if (Math.abs(cx - col) > 0.1 || Math.abs(cy - row) > 0.1) return null;
        const file = geo.fileAt[geo.fileAxis === 'x' ? col : row];
        const rank = geo.rankAt[geo.rankAxis === 'x' ? col : row];
        const type = p.getAttribute('data-piece'), seat = FOURPC_SEATS[+p.getAttribute('data-color')];
        if (!file || !rank || !type || !seat) continue;
        board[file + rank] = {seat, type};
    }
    return board;
}

const fourPCSquare = (seat, i) =>
    FOURPC_BACK[seat][0] === 'rank' ? FOURPC_FILES[i - 1] + FOURPC_BACK[seat][1] : FOURPC_BACK[seat][1] + i;

// Castling rights, DERIVED (RULES.md 6.1 -- "squares are derived, never tabulated"). The king starts
// at index 7 or 8 of its back row with rooks at 4 and 11; the SHORT side is the end it starts nearer.
// A king that has left its home square loses both, which is the conservative direction: the cost of
// a missed castle is one ordinary move, the cost of an invented one is an illegal move.
// One board cannot say "unmoved": 7 and 8 are BOTH home squares, so a king that stepped h1-g1 (or
// went out and came back) read as castle-ready, Tetrarch offered g1e1 and chess.com refused it
// (audit 3.1.331 CONTENT2-2). So the rights are ANDed with what earlier scrapes of this game saw,
// and a seat whose king is ever seen off the square it was first seen on loses both for good.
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

// The single move between two scrapes: the square that emptied and the one that gained a piece.
// Returns null for anything that is not one quiet move (a capture leaves `lost` empty, castling
// moves two pieces), which is exactly when the callers should fall back.
function fourPCDiff(board, prev) {
    if (!prev) return null;
    const same = (a, b) => (!a && !b) || (a && b && a.seat === b.seat && a.type === b.type);
    // ARRIVED means "the occupant CHANGED", not "the square was empty and now is not". A capture
    // leaves its destination occupied before AND after, so the old test never saw one -- and since
    // captures are most of a middlegame, the turn fell back to the broken move-count almost every
    // ply. Vacated is squares that emptied.
    const arrived = [], vacated = [];
    for (const sq of new Set([...Object.keys(board), ...Object.keys(prev)])) {
        if (same(board[sq], prev[sq])) continue;
        if (board[sq]) arrived.push(sq); else vacated.push(sq);
    }
    if (!arrived.length || !vacated.length) return null;
    // Castling moves two pieces; the king is the one that identifies the mover, and its seat is the
    // same either way, so prefer it and fall back to whatever arrived.
    const to = arrived.find(sq => board[sq].type === 'K') || arrived[0];
    const moved = board[to];
    // the origin must have held the SAME piece -- otherwise a promotion or a shuffle picks the wrong one
    const from = vacated.find(sq => prev[sq] && prev[sq].seat === moved.seat && prev[sq].type === moved.type)
              || vacated.find(sq => prev[sq] && prev[sq].seat === moved.seat)
              || vacated[0];
    // ONE CLEAN PLY, or the mover's seat is a guess (audit finding #5): after missed scrapes -- a
    // backgrounded tab's timers run ~1/minute -- the diff spans several plies and `arrived[0]` is
    // DOM order, not the most recent mover. Every real single ply arrives at most two squares
    // (castling: king + rook), all of ONE seat; anything messier must fall back to the move table,
    // which is the stated authority. Without this, a multi-ply diff could pin the turn to the wrong
    // seat -- the exact bug the authority comment says was already fixed, back via another path.
    const cleanPly = arrived.length <= 2 && vacated.length <= 2
        && arrived.every(sq => board[sq].seat === moved.seat);
    return {from, to, moved, cleanPly, arrived: arrived.length, vacated: vacated.length};
}

// En passant, from the diff against the previous scrape. FEN4 stores BOTH squares as `M:T` -- the
// square the pusher skipped and the square the pawn now stands on -- because fairy pawns can move
// diagonally and one square would be ambiguous (RULES.md 5.2). SAN alone cannot give us this: the
// move list writes a bare destination for pawns, so a single push onto the double-push rank looks
// identical to a double push. The diff knows the origin, so it is exact.
function fourPCEnPassant(board, prev, carry) {
    const d = fourPCDiff(board, prev);
    // The square belongs to the PUSHER and lives until that same seat moves again (Tetrarch RULES.md
    // 5.1: three plies, one per other seat). Starting from four empty entries every ply dropped it after
    // one ply, so the seat two plies after the pusher never saw its legal capture (audit 3.1.332
    // CONTENT2-1). So carry the other seats' entries across ONE clean ply, clearing only the mover's own
    // (as athena's make_move does) and any whose pushed pawn is gone (taken, en passant or not). A
    // multi-ply or unreadable diff cannot say who moved in between, so it starts empty as before.
    const ep = (d && d.cleanPly && Array.isArray(carry)) ? carry.map((e, i) => {
        if (!e || FOURPC_SEATS[i] === d.moved.seat) return '';
        const p = board[e.split(':')[1]];
        return p && p.seat === FOURPC_SEATS[i] && p.type === 'P' ? e : '';
    }) : ['', '', '', ''];
    if (!d) return ep;
    // a double push is one piece moving to an empty square: anything else (capture, castle) is not
    // an en-passant opportunity even when the geometry happens to look like one
    if (d.arrived !== 1 || d.vacated !== 1) return ep;
    const to = d.to, from = d.from, moved = d.moved;
    if (!moved || moved.type !== 'P') return ep;
    // fourPCDiff counts a CAPTURE as arrived 1 / vacated 1 too (its destination changed occupant),
    // so the count above no longer rules one out: the destination must have been empty. A diagonal
    // pawn capture also passes |df|+|dr| === 2 and then halves df=+-1 into FOURPC_FILES[x.5], which
    // wrote 'NaN:f3' into the FEN4 and Tetrarch refused the position (audit 3.1.331 CONTENT2-1).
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

// Teams or free-for-all? It decides the RULES (promotion rank) and, more bluntly, whether Tetrarch
// searches under which rules -- Teams and FFA are searched differently (FFA since Tetrarch v8), so
// guessing "teams" on an FFA board produces confident nonsense. Signals in order of trustworthiness;
// everything considered is logged, so a mode we read wrongly can be pinned from one real game rather
// than guessed at twice.
let fourPCModeCache = null;   // {path, override, mode}
function fourPCMode() {
    // The user's override wins outright and skips the detection entirely. Reading the mode off
    // someone else's markup can only ever be a guess, and the mode changes the RULES the search runs
    // under (promotion is the 8th rank in FFA, the 11th in Teams) -- so a wrong guess is a wrong
    // search, and there has to be a way to say so. Panel: Mode, in the Variant row's place.
    const override = config && config.fourpc_mode;
    if (override === 'teams' || override === 'ffa') return override;
    // COMPUTED ONCE PER GAME. This is called from scrapePosition4PC, which runs on every mutation
    // and on the fallback poll -- and the work below reads innerText, which forces a layout. A
    // forced reflow per scrape is what made the ChessBase board lookup unusable; the mode cannot
    // change inside a game, so it is cached against the path and re-derived when that changes.
    // The override is part of the key too: switching back to Auto has to re-detect rather than serve
    // whatever was cached before the override was set.
    if (fourPCModeCache && fourPCModeCache.path === location.pathname
        && fourPCModeCache.override === override) return fourPCModeCache.mode;
    const mode = fourPCModeDetect();
    fourPCModeCache = {path: location.pathname, override, mode};
    return mode;
}

function fourPCModeDetect() {
    const seen = {};
    // 1. chess.com's own mode chip. VERIFIED on a live board: a free-for-all game renders
    //    `.game-details-type` as "1 | 7 | FFA" and a Teams game as "2 | 10 Teams", on the game page
    //    and in every list. This is the signal; everything below is a fallback.
    const chip = document.querySelector('.game-details-type');
    seen.chip = chip ? (chip.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40) : null;
    if (seen.chip) {
        if (/\bFFA\b|free[\s-]?for[\s-]?all/i.test(seen.chip)) return fourPCModeLog('ffa', seen);
        if (/\bteams?\b/i.test(seen.chip)) return fourPCModeLog('teams', seen);
    }
    // 2. the URL, if chess.com ever puts it there. Measured: today it does NOT -- a live FFA game is
    //    just /variants/4-player-chess/game/<id> -- so this can only ever confirm, never decide.
    seen.path = location.pathname + location.search;
    if (/\bffa\b|free-for-all|freeforall/i.test(seen.path)) return fourPCModeLog('ffa', seen);
    if (/\bteams?\b|team-battle/i.test(seen.path)) return fourPCModeLog('teams', seen);
    // 3. the whole page's text. NOT `main` or `.board-layout-sidebar`, which is what this used to
    //    read: on a real game page those are empty or absent, so the scan saw nothing, found neither
    //    word, and fell through to the default -- an FFA board analysed under Teams rules.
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

// The whole position as a canonical FEN4 -- the spelling Tetrarch itself writes, so a round trip is
// byte-identical. Field order is turn-dead-castleK-castleQ-points-halfmove[-{extra}]-board, board
// LAST (RULES.md 11.1), rank 14 first, empty runs as counts.
function scrapePosition4PC() {
    const geo = fourPCGeometry();
    if (!geo) return;                             // fourPCGeometry already said why
    const board = fourPCBoard(geo);
    if (!board) return fourPCFail('board mid-animation, retrying next poll');
    if (Object.keys(board).length < 4) {
        return fourPCFail(`only ${Object.keys(board).length} pieces mapped to squares`);
    }
    // WHOSE TURN. `moveCount % 4` was wrong: it assumes every round has exactly four cells, which
    // stops being true the moment a seat is eliminated or skipped -- and the counts already do not
    // reconcile (24 cells against rows of 4,4,4,4,4,1). So ask the BOARD instead: the piece that
    // appeared since the last scrape names the seat that just moved, and the turn is the next seat
    // still holding a king. When the diff names no clean mover, the move table's last filled column
    // (its index, not a count) decides, on every scrape.
    const alive = (seat) => Object.values(board).some(p => p.seat === seat && p.type === 'K');
    fourPCResetIfNavigated();   // a different page's leftover board must never seed this diff
    const d = fourPCDiff(board, fourPCPrev);
    // THE MOVE LIST IS THE AUTHORITY, ON EVERY SCRAPE. It used to seed the turn on the first scrape
    // only, after which the value was advanced by the board diff and otherwise kept as-is -- so a
    // single diff the board could not explain (a capture, a castle, two moves landing between polls,
    // the panel opening mid-move) left the turn one seat behind FOREVER, with nothing able to correct
    // it. That is the "it does not realise it is my turn" case, and why it looked intermittent: a
    // stale turn is only visible when it happens to be yours.
    //
    // chess.com renders all four seat cells for the current round and leaves the unplayed ones empty,
    // so only non-empty cells count as moves.
    // POSITION, NOT COUNT. chess.com lays the move table out as four columns in seat order and
    // leaves a seat's cell empty until it plays, so the INDEX of the last filled cell names the seat
    // that moved last. Counting filled cells and taking `count % 4` gives the same answer only while
    // all four are alive: once a seat is eliminated its column stops filling, every later round has
    // three moves instead of four, and the modulo drifts one seat further out per round. That is the
    // elimination bug, and it is why this reads the position instead.
    const cells = [...document.querySelectorAll('.moves-table-cell.moves-move')];
    let lastFilled = -1;
    for (let i = 0; i < cells.length; i++) if (cells[i].textContent.trim()) lastFilled = i;
    // The diff names the mover on the FIRST scrape of a new board only: fourPCPrev advances to it on
    // that same scrape, so a second scrape before the table catches up diffed the board against itself
    // and fell back to the lagging table, flipping the turn back to the seat that just moved -- a new
    // FEN4 the panel searched (and could autoplay) for the wrong seat (audit 3.1.332 CONTENT2-2). So
    // the diff's mover stands while the board AND the table are both unchanged since it was seen; any
    // table change hands the turn back to the table, which stays the authority.
    let movedSeat = d && d.moved && d.cleanPly ? d.moved.seat : null;
    const moverKey = Object.keys(board).sort().map(k => k + board[k].seat + board[k].type).join();
    if (movedSeat) fourPCLastMover = {seat: movedSeat, lastFilled, key: moverKey};
    else if (fourPCLastMover && fourPCLastMover.lastFilled === lastFilled && fourPCLastMover.key === moverKey) movedSeat = fourPCLastMover.seat;
    else fourPCLastMover = null;
    const turn = fourPCTurnFrom(lastFilled, movedSeat, alive);
    if (turn !== fourPCTurn) {
        bgLogAlways('4PC turn', {turn, lastFilled, cells: cells.length,
            diff: d && d.moved && d.moved.seat, dead: FOURPC_SEATS.filter(x => !alive(x)).join('') || 'none'});
    }
    fourPCTurn = turn;
    // `dead` is no longer hardcoded either -- a seat with no king is out, and in Teams that changes
    // the evaluation substantially.
    const dead = FOURPC_SEATS.map(seat => alive(seat) ? 0 : 1);
    // an empty move table is a fresh game (or a reset analysis board): the rights start from it again
    if (lastFilled < 0) fourPCCastleMem = null;
    const {short, long} = fourPCCastling(board);
    // Only a real change advances this. The right came from the diff, so a second scrape of the same
    // board lost it: the FEN4 changed with no board change, the panel threw its first search away, and
    // the capture could never be chosen.
    const boardKey = Object.keys(board).sort().map(k => k + board[k].seat + board[k].type).join();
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
    // the extra block is omitted entirely when empty -- never written as {} (RULES.md 11.1)
    const extra = ep.some(Boolean) ? `-{'enPassant':(${ep.map(e => `'${e}'`).join(',')})}` : '';
    return `4PC:${fourPCOurSeat(geo) || '?'}:${fourPCMode()}:${turn}-${dead.join(',')}-${short.join(',')}-${long.join(',')}-0,0,0,0-0${extra}-${ranks.join('/')}`;
}

// square -> viewport point, for clicking a move the engine returned. Same coordinate map in reverse,
// so a rotated board needs no special case.
// `geo` is passed by callers that already hold one: fourPCGeometry scans every svg, reads 28 labels
// and forces a layout, and was being re-run per square, per scrape and per click (7 calls for a
// three-arrow hint frame, 2 per click). A bare call still measures fresh.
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

// Which seat is OURS. chess.com always seats you at the bottom, but you can be any colour, so this
// asks the coordinate map which back row lies along the bottom edge rather than trusting a position.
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
// chess.com opens a small panel over the board holding the four promotion pieces in a 2x2 grid --
// queen, bishop on the top row; rook, knight on the bottom -- with a dismiss control under them.
//
// FOUND BY SHAPE, NOT BY CLASS NAME. Every class on that board is generated, and a selector guessed
// from a screenshot is a selector that clicks the wrong thing the day it changes. Instead: look for
// a small container that has appeared over the board and holds exactly four clickable children
// arranged two-by-two. If nothing matches that description, NOTHING IS CLICKED -- the move is
// already played, and leaving the piece to you is the same behaviour as before. A wrong guess must
// never turn into a wrong piece.
// CONFIRMED FOR EVERY SEAT (2026-08-07, in real games). The open question was whether chess.com
// ROTATES this picker the way it rotates the board itself -- it does NOT. The picker is drawn in
// screen orientation, so index 0 is the top-left cell whichever seat is promoting, and one order
// serves all four. Nothing here needs to know which seat it is.
const FOURPC_PROMO_ORDER = ['q', 'b', 'r', 'n'];
const FOURPC_PROMO_WAIT_MS = 1800;

function fourPCFindPromoPicker() {
    return findTheBoardPromoPicker(fourPCGeometry());
}

// The promotion picker on chess.com's TheBoard component, found BY SHAPE -- a 2x2 grid of four
// similar children sitting over the board -- because it carries no class worth anchoring on. Shared
// by the 14x14 four-player lane and the 8x8 variants boards, which are the same component; only the
// geometry it measures against differs.
function findTheBoardPromoPicker(geo) {
    if (!geo) return null;
    const sq = geo.size;
    for (const el of document.querySelectorAll('div, dialog')) {
        // The shape needs four sizeable children, so anything with fewer is out BEFORE its rect is
        // read: getBoundingClientRect forces layout and this ran on every div of the document, per
        // element and per child, polled at 40 ms (variants) / 120 ms (4PC) for 1.5-1.8 s (C3).
        // ponytail: a child-count pre-filter, not a board-ancestor scope -- the picker's place in
        // the tree is generated markup nobody has pinned; scope it if the poll still shows up.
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
        return {el, kids: kids.map(k => k.r)};
    }
    return null;
}

async function promote4PC(piece) {
    const want = String(piece || '').toLowerCase();
    const idx = FOURPC_PROMO_ORDER.indexOf(want);
    if (idx < 0) return;                       // not a piece we know how to pick
    // The picker is drawn after the move lands, so poll briefly rather than looking once. A REAL
    // deadline, not a sum of the step size: Chrome clamps timers to one a second in a hidden tab, so
    // a loop that adds up what it ASKED for is out by up to 20x. Same rule as the animation wait.
    const deadline = Date.now() + FOURPC_PROMO_WAIT_MS;
    let found = null;
    while (!found && Date.now() < deadline) {
        found = fourPCFindPromoPicker();
        if (!found) await promiseTimeout(120);
    }
    if (!found) {
        dropMove(`Promotion to ${want.toUpperCase()} - pick the piece on the board yourself.`,
            'PROMOTION: no picker matched the expected shape', {piece: want});
        return;
    }
    const r = found.kids[idx];
    bgLogAlways('4PC promotion', {piece: want, idx,
        x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)});
    await simulateClickSquare(r, 0.8, 220);
}

// Play a 4PC move. simulateMove is 8x8 to its bones -- an [a-h][1-8] regex and boardBounds/8 -- so
// this is a separate path rather than a parameterisation of it. Only the square->rect step differs;
// the clicking itself is the same primitive, so cursor travel and the move-time budget behave
// exactly as they do everywhere else.
function simulateMove4PC(move, think = null, sessionGen = undefined) {
    const SQ = '[a-n](?:1[0-4]|[1-9])';
    // Same supersession rule as simulateMove (C2): a session that is no longer the current one
    // clicks nothing more, checked at every click boundary. Without it a real move superseding
    // this one interleaved its clicks with these on the live board.
    const superseded = () => sessionGen !== undefined && sessionGen !== moveGen;
    const m = new RegExp(`^(${SQ})(${SQ})([qrbnQRBN]?)$`).exec(move ?? '');
    if (!m) {
        dropMove('The engine returned a move this board does not understand.',
            'DROPPED: invalid 4PC move', {move});
        return Promise.resolve();
    }
    // Measured fresh for EACH click, never once up front. The first click of a game is what raises
    // Chrome's debugger infobar, and that shrinks the viewport out from under a board chess.com sizes
    // to it -- so a destination measured before that click points at where the square USED to be, and
    // the move dies half-played. The two-player path already measures per click (getBoundsFromCoords
    // below); this one did not, which is the whole bug.
    const rectOf = (sq) => {
        const geo = fourPCGeometry();
        const pt = geo && fourPCSquareXY(sq, geo);
        return pt ? new DOMRect(pt.x - geo.size / 2, pt.y - geo.size / 2, geo.size, geo.size) : null;
    };
    if (!rectOf(m[1]) || !rectOf(m[2])) {
        dropMove('Could not find that square on the board - is it fully visible?',
            'DROPPED: 4PC move has no on-screen square', {move});
        return Promise.resolve();
    }
    return (async () => {
        await warmClicker();
        await promiseTimeout(think != null ? think : config.think_time + Math.random() * (config.think_variance ?? config.think_time));
        const total = config.move_time + Math.random() * (config.move_variance ?? config.move_time);
        // Asked before the FROM-click only, like the 8x8 path: once the piece is picked up, the pair is
        // finished. Held back between the two, the piece stayed selected, and the re-issue on return
        // clicked it again, which deselects it, so the move never landed (audit 3.1.329 CLICK-3).
        let pickedUp = false;
        const click = async (sq, travel) => {
            if (superseded()) {
                bgLogAlways('4PC move superseded: click abandoned', {move, sq, sessionGen, moveGen});
                return false;
            }
            // Autoplay switched off, or the tab left, during the think: the 8x8 path's PAGE-5 check,
            // which this lane never called, so it clicked anyway (audit 3.1.328 CLICK-3).
            if (!pickedUp) {
                const held = moveHeldBack();
                if (held) {
                    bgLogAlways('4PC move held back after the think', {move, sq, held});
                    if (held === 'hidden') deferredWhileHidden = true;   // resumeIfDeferred re-issues it
                    return false;
                }
            }
            const r = rectOf(sq);
            if (!r) { console.warn(`Mephisto: 4PC square '${sq}' vanished mid-move`); return false; }
            bgLogAlways('4PC click', {sq, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
                                size: Math.round(r.width), vh: window.innerHeight});
            await simulateClickSquare(r, 0.8, travel);
            pickedUp = true;
            return true;
        };
        if (await click(m[1], total * 0.25) === false) return;
        if (await click(m[2], total * 0.75) === false) return;
        if (m[3] && !superseded()) {
            // Promotion: the picker chess.com opens over the board once the pawn lands.
            await promote4PC(m[3]);
        }
    })();
}

// scrape = the SAN move list from the probe, shipped through the same 'fen***' path lichess and
// chess.com use (standard start + SANs; the popup rebuilds the position with chess.js)
function scrapePositionTT() {
    const st = ttQuery();
    if (!st || !st.fen) return; // no active game on this page
    let res = '***ttfen***';
    for (const m of st.moves) res += m.san + '*****';
    return res.replace(/[^\w-+=#*@&]/g, '');
}

// -------------------------------------------------------------------------------------------
// ChessBase Tactics (tactics.chessbase.com): the board is ChessBase's proprietary CB.* engine, with
// no scrapeable FEN in the DOM. cb-probe.js (MAIN-world content script) reads the live model at
// window.V35s.gameKernel.getCurPos().toFEN() and bridges it: the query channel is answered
// synchronously on the state channel (random per-session names), and the update channel is PUSHED
// on every move so a newly-solved/taken-back position is seen instantly instead of on the fallback poll.

// cbState + its state/update listeners are wired in the shared 'm9' rendezvous handler above
// (same mechanism as tt); cbQuery just fires a query on the captured random channel.
function cbQuery() {
    if (cbSid) { try { document.dispatchEvent(new CustomEvent(cbSid + 'q')); } catch (e) { /* stale */ } }
    return cbFen();
}

// The probe sends {fen, geo} now and used to send the FEN as a bare string. Both are accepted: a
// stale probe against a fresh content script is a real combination during an update.
function cbFen() {
    if (cbState && typeof cbState === 'object') return cbState.fen || null;
    return cbState || null;
}

// The board's rectangle on the page, in CSS pixels, straight from ChessBase's own model -- there is
// no element to measure and no class to match, which is why this was the blocker for arrows and
// clicks. {x, y, size, flipped} or null when no board is up.
function cbGeometry() {
    if (!cbState || typeof cbState !== 'object') return null;
    const g = cbState.geo;
    return (g && g.size > 0) ? g : null;
}

// Square -> page pixels on the ChessBase board. The same arithmetic every other board uses, over a
// rectangle that came from the model rather than from the DOM.
function cbSquareXY(square) {
    const g = cbGeometry();
    if (!g || !/^[a-h][1-8]$/.test(square || '')) return null;
    const file = square.charCodeAt(0) - 97;
    const rank = parseInt(square[1], 10) - 1;
    const f = g.flipped ? 7 - file : file;
    const r = g.flipped ? rank : 7 - rank;
    const sq = g.size / 8;
    return {x: g.x + (f + 0.5) * sq, y: g.y + (r + 0.5) * sq};
}

// scrape = the current FEN straight from the model, shipped WHOLE (spaces/slashes intact, no
// sanitizer) as '***cbfen***<FEN>'. Puzzles start from arbitrary positions, so the popup feeds the
// FEN to the engine directly rather than replaying moves from the standard start.
function scrapePositionCB() {
    const fen = cbQuery();
    return (fen) ? '***cbfen***' + fen : undefined;
}

// -------------------------------------------------------------------------------------------
// Clocks: best-effort scrape of both players' remaining time + the game's increment, shipped
// with every position push so the popup's Clock Mode can budget its thinking. Missing/unparsable
// clocks yield null fields -- the popup then just behaves as if Clock Mode were off.

function parseClockText(txt) {
    // "1:23:45(.6)" / "2:41" / "0:45.3" / "45.3" -> seconds
    const m = (txt || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:[.,]\d+)?)$|^(\d+(?:[.,]\d+)?)$/);
    if (!m) return null;
    if (m[4] != null) return parseFloat(m[4].replace(',', '.'));
    const h = m[1] ? parseInt(m[1]) : 0;
    return h * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3].replace(',', '.'));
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
        tcText = document.querySelector('.game__meta .setup')?.textContent || '';
    } else if (isChesscomVariants()) {
        mineTxt = document.querySelector('.playerbox-bottom .clock-component')?.textContent;
        theirsTxt = document.querySelector('.playerbox-top .clock-component')?.textContent;
    } else if (site === 'chesscom') {
        // chess.com's clock DOM varies by surface: live games use `.clock-component`, the Play Bots
        // layout reuses `.move-time` inside the player row. Read whichever exists in each player's
        // container (bottom = us, top = them). Prefer the real clock; fall back to move-time only
        // when there is no clock component (bot games, where move-time IS the running clock).
        const clockIn = (container) => {
            const c = document.querySelector(container);
            if (!c) return null;
            const el = c.querySelector('.clock-component')
                || c.querySelector('.move-time-content') || c.querySelector('.move-time-time');
            return el ? el.textContent : null;
        };
        mineTxt = clockIn('.board-layout-bottom') || clockIn('#board-layout-player-bottom')
            || document.querySelector('.clock-bottom')?.textContent;
        theirsTxt = clockIn('.board-layout-top') || clockIn('#board-layout-player-top')
            || document.querySelector('.clock-top')?.textContent;
        tcText = document.querySelector('.time-control-component, .game-time-control')?.textContent || '';
    }
    if (boardFlippedFromSide()) [mineTxt, theirsTxt] = [theirsTxt, mineTxt];
    const mine = parseClockText(mineTxt), theirs = parseClockText(theirsTxt);
    if (mine == null && theirs == null) return null;
    // increment from the time-control text; null when unknown. lichess writes "3+2" / "½+0 • Rated";
    // chess.com writes "3 | 2" -- PIPE, not plus -- so the plus-only regex never matched there and
    // Clock Mode budgeted every incremental chess.com game as sudden death (audit finding, 2026-08-26).
    const inc = tcText.match(/[\d½¼¾]+\s*[+|]\s*(\d+)/);   // ¾+N is a real lichess time control
    return {mine, theirs, increment: inc ? parseInt(inc[1]) : null, base: tcBaseSeconds(tcText)};
}

// The base time in seconds from the same time-control text, or null: lichess "5+3", "½+0", "1½+1";
// chess.com "3 | 2", "10 min", "30 sec". Humanize's clock tables key on the clock left as a share
// of it; without it the panel falls back to the longest clock this game has shown.
function tcBaseSeconds(text) {
    const t = String(text || '');
    const sec = t.match(/(\d+)\s*sec/i);
    if (sec) return parseInt(sec[1]);
    // a decimal minute count too: lichess writes a 90 s base as "1.5" (scalachess Clock limitString),
    // and the digits-only pattern matched just its "5+", reading 1.5+1 as a 5-minute base
    // (audit 3.1.332 CONTENT2-3)
    const m = t.match(/(\d+(?:\.\d+)?)?([½¼¾]?)\s*(?:[+|]|min\b)/);
    if (!m || (!m[1] && !m[2])) return null;
    const v = (m[1] ? parseFloat(m[1]) : 0) + ({'½': 0.5, '¼': 0.25, '¾': 0.75}[m[2]] || 0);
    return v > 0 ? Math.round(v * 60) : null;
}

let movingWatchdog = null;

// When `moving` began and how long it was allowed. The watchdog below is a setTimeout, and in a
// BACKGROUND tab that is not a reliable escape: if the keep-alive tone lapses, Chrome's intensive
// throttling pushes timers out to roughly one a minute, so a 15s watchdog may not fire for far
// longer. Meanwhile `moving` blocks EVERY message in handle(), so one move that fails to resolve
// silently latches the extension off -- which is exactly what "works, then randomly stops, and stays
// stopped" looks like. These let the next automove notice the latch is stale and break it itself,
// without depending on a timer that may not be running.
let movingSince = 0;
let movingBudget = 0;
let movingSpeculative = false; // the in-flight session is a blind premove, not a real move
let moveGen = 0;               // identifies a session, so a superseded one can't clear its successor

// `moving` is set/cleared explicitly, never toggled. Both the watchdog and the move's own `.finally`
// call endMoving, and for a think longer than the watchdog BOTH fire -- a toggle flipped the second
// call false->true and stranded `moving` true with no move in progress, freezing every scrape for a
// further 15s (and re-arming the watchdog to do it again).
function beginMoving(thinkMs = null, speculative = false) {
    moving = true;
    // A BLIND PREMOVE is speculative: it is queued at the site during the OPPONENT'S turn, for a
    // move they may never make. A real on-turn move is not. The panel already tells them apart --
    // it sends verify=false for exactly the blind case (popup.js request_automove) -- and the
    // difference matters here because a speculative session must never outrank a real move.
    movingSpeculative = !!speculative;
    movingSince = Date.now();
    // A move with no explicit think (plain autoplay, Puzzle Mode, 4PC: the panel sends think=null)
    // still waits one: getThinkTime draws config.think_time + random * think_variance from the timing
    // the caller has just applied, and that is uncapped, scaled for mates and complexity, and under
    // Human Move Times a log-normal draw well past 15 s. Budgeting 0 for it let the watchdog drop the
    // guard mid-think (audit 3.1.332 CONTENT1-2), so the budget takes the largest think that draw can
    // give, plus the largest click budget (move_time + variance at Fitts' 1.6 ceiling).
    const num = (v) => Number(v) || 0;
    const think = (thinkMs != null) ? num(thinkMs) : num(config?.think_time) + num(config?.think_variance ?? config?.think_time);
    movingBudget = think + (num(config?.move_time) + num(config?.move_variance ?? config?.move_time)) * 1.6 + 15000;
    // Safety net: while `moving` is true the content-script ignores ALL scrape requests, so a move
    // simulation that never resolves (a hung click / promotion) would freeze the extension ("gets
    // stuck and doesn't play anything"). The grace sits ON TOP of this move's think, which is
    // user-configurable and uncapped: a flat timeout would expire mid-think on a legitimately slow
    // move and drop the `moving` guard -- and that guard is what stops a second automove starting
    // on top of the one still waiting to click.
    clearTimeout(movingWatchdog);
    const gen = ++moveGen;
    movingWatchdog = setTimeout(() => endMoving(gen), movingBudget);
    return gen;
}

function endMoving(gen) {
    // A superseded session finishing late must not clear the guard belonging to the move that
    // replaced it -- otherwise the winner's own clicks run unprotected and the next scrape lands
    // mid-move. Sessions started before the current one simply do nothing here.
    if (gen !== undefined && gen !== moveGen) return;
    clearTimeout(movingWatchdog);
    moving = false;
    movingSpeculative = false;
    movingSince = 0;
    schedulePush(); // catch up: board mutations during the automove were suppressed
}

// ASK THE PANEL, AND KEEP ASKING.
//
// The handler for this lives in the panel's own message handler, and the panel is a SIBLING content
// script in this page -- chrome.runtime.sendMessage cannot reach it. (The panel says exactly that
// where it registers its runtime listener.) The service worker has no pullConfig handler at all, so
// with the in-page panel -- which is every real game -- this request went NOWHERE. config was then
// only ever set if the panel happened to push it unprompted while we were already listening.
//
// Miss that one push and this content script is dead for the life of the tab. Every scrape sits
// behind `if (!moving && config)` and yields 'no' SILENTLY: no error, no trace line, nothing in the
// log to find -- just a panel parked on the start position telling you to reload the page. Which
// worked, but only because it rebuilt both halves in the right order.
//
// So: ask over the channel that reaches the panel, and retry until it answers. A single attempt at
// boot is a coin flip -- the panel is frequently built after us, and sendToPanel falls back to the
// runtime (i.e. nowhere) while it isn't booted yet.
const CONFIG_RETRY_MS = 400;
const CONFIG_RETRY_MAX = 25;   // ~10s, then stop: this tab has no panel, which is normal and fine
let configTries = 0;

function pullConfig() {
    if (config) return;                       // answered -- pushConfig set it and started the pipeline
    sendToPanel({pullConfig: true});
    if (++configTries >= CONFIG_RETRY_MAX) return;
    setTimeout(pullConfig, CONFIG_RETRY_MS);
}

// -------------------------------------------------------------------------------------------
// Event-driven position pipeline. The panel used to learn about position changes by POLLING
// {queryfen} every fen_refresh ms (10ms default) -- 100 full DOM scrapes + forced layout flushes
// per second to observe a board that changes a few times a minute, running for the lifetime of
// the tab. Instead, a MutationObserver PUSHES a scrape to the panel when the page's DOM actually
// changes: zero work at idle, and detection within one debounce window of the move committing.
// The {queryfen} poll survives popup-side as a >=1s fallback (heals a missed push), and this
// pipeline reuses its exact response shape ({dom, orient, fenresponse}), so the panel consumes
// pushes and poll replies through one code path.

let positionObserver = null;
let pushDebounce = null;  // pending debounce timer id, or null
let lastPushKey = null;   // orientation|scrape of the last full (analysed) push, for dedupe
let lastDisplayKey = null; // orientation|scrape of the last displayOnly push (mid-move panel mirror)

function startPositionObserver() {
    if (positionObserver) return; // config re-pushes must not stack observers
    positionObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
            // ignore mutations from our own injected UI. It now lives in a closed shadow root, so
            // its churn (panel drag, eval bar / hint redraws) never reaches this body observer at
            // all; the only light-DOM node we add is the shadow HOST, so skip that. (The legacy
            // `[id^="mephisto-"]` guard stays as a belt-and-suspenders for any stray light-DOM node.)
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

// Re-push once the board has stopped moving.
//
// schedulePush's 30ms debounce is far shorter than a piece animation (~200ms on lichess), so a
// re-push fired from the mismatch guard lands mid-flight, reads a half-moved board, and mismatches
// again -- a loop that gets TIGHTER the faster we answer. That is why it shows up now: a move from
// the puzzle database is issued in the same tick as the position that produced it, with no search in
// between to let the board settle, so the guard meets an animation every time instead of rarely.
//
// An animating board is not a changed board, it is a board mid-repaint. Bounded, so a site that
// animates forever (or a stuck class) still gets its push rather than nothing at all.
function pushWhenSettled(tries = 12) {
    // Never wait in a HIDDEN tab. Chrome throttles timers there to about one a second, and to one a
    // MINUTE after five minutes hidden -- so this retry chain, which costs 480ms in a visible tab,
    // costs up to twelve minutes in a backgrounded one. That is the opposite of what Background Play
    // is for. There is nothing to wait for anyway: the settle-wait exists to dodge a piece animation
    // that a hidden tab is not painting, and pushPosition already retries a scrape that comes back
    // transient.
    let moving = false;
    try { moving = !document.hidden && isAnimating(); } catch (e) { /* no board -- nothing to wait for */ }
    if (!moving || tries <= 0) { schedulePush(); return; }
    setTimeout(() => pushWhenSettled(tries - 1), 40);
}

// --- Auto-advance chess.com puzzles ---------------------------------------------------------------
// When a puzzle ends, chess.com swaps the control row under the board: mid-puzzle it holds a single
// secondary "Hint", and once the puzzle is over (solved OR failed) it holds Retry, Analysis and one
// PRIMARY button, which is Next Puzzle. That primary-vs-secondary difference is the signal, read off
// the live page in both states -- not the aria-label, which is whatever language the site runs in,
// and not a generated class name.
//
// OPT IN (Settings -> General -> Puzzles -> Auto-Next Puzzle), and only with Puzzle Mode and
// Autoplay also on -- advancing for someone who is solving by hand would take the board away.
//
// TWO PAGES ONLY, listed rather than pattern-matched. Puzzle Rush, Streak and Battle advance
// themselves, so there is nothing to press there; lesson practice and the daily puzzle have their
// own end-of-exercise UI that this has never been shown. A primary button on a page nobody checked
// is a button clicked for reasons nobody predicted, so the list is exactly what was verified.
const PUZZLE_NEXT_PATHS = ['/puzzles/rated', '/puzzles/learning'];
const PUZZLE_NEXT_SEL = '.primary-control-buttons-component';
// How long to wait before pressing it, so you still see whether you got the puzzle right before the
// board changes. FIXED, not a setting: this was an Auto-Next Delay row until the settings
// simplification, and 300 was its default; a value saved by the old row is ignored.
const PUZZLE_NEXT_DELAY_MS = 300;

function puzzleNextDelayMs() { return PUZZLE_NEXT_DELAY_MS; }
// The button is re-created per puzzle, so remembering the ELEMENT is what stops a double click --
// a boolean would have to guess when to reset, and clicking twice skips a puzzle unsolved.
let puzzleNextClicked = null;
let puzzleNextTimer = null;

// LICHESS TRAINING (/training, a theme, a puzzle id, the daily). The end of a puzzle is the
// feedback box turning `.after`, with "Continue training" as its button -- classes, not the label,
// which follows the site language. Storm, Racer and Streak advance on their own and are not matched.
// A WRONG MOVE does not end a lichess puzzle the way it ends a chess.com one: the box turns `.fail`
// and waits for a retry the panel will never make (it does not replay a refuted move), so with
// Auto-Next on that state is ended by its own last button, "View the solution", which turns the box
// `.after` and lets the press above follow. Before this, Auto-Next covered chess.com only and a
// lichess run stopped at its first puzzle (3.1.321 audit).
const LICHESS_TRAINING_RE = /^\/training(\/[\w-]+)?$/;
const shown = (el) => !!el && !el.disabled && !!(el.offsetWidth || el.offsetHeight);

function lichessTrainingButton() {
    if (site !== 'lichess' || !LICHESS_TRAINING_RE.test(location.pathname.replace(/\/+$/, ''))) return null;
    const next = document.querySelector('.puzzle__feedback.after button.continue');
    if (shown(next)) return next;
    const giveUp = [...document.querySelectorAll('.puzzle__feedback.fail .view_solution button')].pop();
    return shown(giveUp) ? giveUp : null;
}

// CHESSBASE TACTICS, Solve only (Sprint plays on by itself). The end of a position is the status
// box `#tpiPosmsg` turning from `.PosMessage` to `.PosFinished` ("Solved! Click 'Next Position'...");
// a class, so the site language does not matter. "Next Position" is on screen the whole time, as the
// ribbon button carrying the site's command id 2 (1 Flip, 3 Take Back, 4 Make Move). Its shake
// animation looked like the signal but only ran on the first position of a session.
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
    const btn = document.querySelector(PUZZLE_NEXT_SEL)?.querySelector('button.cc-button-primary');
    // Present, enabled and actually on screen. Mid-puzzle this row holds only a secondary button,
    // so finding a PRIMARY one in it is itself the end-of-puzzle signal.
    return shown(btn) ? btn : null;
}

// Everything that presses a button for you on the site answers to this. `config` outlives the panel,
// so a closed panel left Grind Mode queueing games, Accept Rematch accepting them and Puzzle Next
// advancing with no engine to play any of it, when closing is what the X promises STOPS everything.
// Minimized still counts: that panel is hidden, not gone. The toolbar bubble does not count (its
// panel lives in another page and the content script cannot see it), and the same reasoning holds:
// the bubble closes on the first click on the page.
function panelRunning() {
    return !!self.MephistoPanel?.isBooted?.();
}

// Background Play off holds MOVES while the tab is hidden or unfocused (handle()). The buttons that
// start the next game or puzzle answer to the same switch: without it Grind queued a game while you
// were tabbed away that the extension then refused to play, so it was aborted for no first move, and
// the next follow-up box queued another (audit 3.1.335 CONTENT2-2). Held, not dropped: Grind and
// Rematch poll, and Auto-Next is re-checked on return (advanceOnReturn).
function heldWhileAway() {
    return !!config && !config.background_play && !tabActive();
}

function maybeAdvancePuzzle() {
    if (!panelRunning() || !config || !config.puzzle_auto_next || !config.puzzle_mode || !config.autoplay) return;
    if (heldWhileAway()) return;   // nothing latched: advanceOnReturn looks again
    const btn = puzzleNextButton();
    if (!btn) {
        // the row is back to its mid-puzzle shape: a new puzzle is live, so arm for the next end.
        // ChessBase keeps the SAME button for every position, so there the end state going away is
        // the re-arm; elsewhere the button is rebuilt and its removal is.
        if (puzzleNextClicked && (!document.contains(puzzleNextClicked) || site === 'chessbase')) puzzleNextClicked = null;
        return;
    }
    if (btn === puzzleNextClicked || puzzleNextTimer) return;
    puzzleNextTimer = setTimeout(() => {
        puzzleNextTimer = null;
        // re-read everything: the wait is long enough for the page, or you, to have moved on
        const now = puzzleNextButton();
        if (!now || now === puzzleNextClicked) return;
        if (!panelRunning() || !config || !config.puzzle_auto_next || !config.puzzle_mode || !config.autoplay) return;
        if (heldWhileAway()) return;   // tabbed away during the wait
        puzzleNextClicked = now;
        bgLogAlways('puzzle: advancing to the next one', {label: now.getAttribute('aria-label') || ''});
        // A TRUSTED CLICK, through the same path as the moves (debugger or Python backend, with the
        // panel click-through). `now.click()` sent the page a click with isTrusted false and no
        // pointerdown/mousedown/mouseup before it, once per puzzle, beside board moves that are all
        // trusted (audit 3.1.330 PAGEA-4). No untrusted fallback: if the trusted click cannot be
        // made, the puzzle stays on its end screen for you to press Next, as Autoplay's moves would
        // not have been played either. A refused backend is benched for BACKEND_RETRY_MS, so the
        // button is re-armed and the next push presses it over the debugger.
        Promise.resolve(simulateClickSquare(now.getBoundingClientRect(), 0.6, 220)).catch(() => {
            if (puzzleNextClicked === now) puzzleNextClicked = null;
        });
    }, puzzleNextDelayMs());
}

// Debounce: fire one scrape 30ms after the FIRST mutation of a burst (a piece animation is dozens
// of mutations). Later mutations in that window ride along, so a burst still ends with a scrape
// after its last mutation (0-30ms later). During a continuous burst this samples at most ~33/s, and
// a mid-animation sample is rejected by the scrapers ('no') without being pushed.
function schedulePush() {
    if (pushDebounce) return;
    pushDebounce = setTimeout(() => {
        pushDebounce = null;
        pushPosition();
        // Same trigger, no second observer: the control row swapping IS a DOM mutation, so the push
        // a finished puzzle causes is exactly the moment to look for the Next button.
        try { maybeAdvancePuzzle(); } catch (e) { /* never let this break a scrape */ }
    }, 30);
}

// A rejected scrape ('no') used to just give up until the NEXT board mutation or the 1s fallback
// poll. But 'no' overwhelmingly means "mid-animation", and a chess.com piece animation runs ~200ms
// -- longer than the 30ms debounce -- so the settling scrape landed inside it, was dropped, and the
// panel then sat on a stale position for up to a FULL SECOND waiting for the fallback poll. That is
// the real source of the lag, not the debounce. Retry quickly a bounded number of times instead.
const NO_SCRAPE_RETRY_MS = 40;
const NO_SCRAPE_MAX_RETRIES = 10; // 10 x 40ms = 400ms, then let the fallback poll take over
let noScrapeRetries = 0;

// SCRAPE WATCHDOG. Every scrape reads the DOM, and the mutation observer that triggers them watches
// a subtree the page is free to churn. A page that mutates continuously (or an observer that ends up
// seeing something we caused) turns that into a loop that pins the main thread -- which is how a
// browser gets wedged with nothing in the log but thousands of identical lines.
//
// So: count them over a rolling second and stop scraping when the rate is impossible for real play.
// A chess move produces a handful; sixty per second is never a game. The fallback poll still runs,
// so the panel keeps working at 1 Hz instead of dying, and the cooldown lets a genuinely busy page
// recover on its own. Reported ONCE per episode -- a storm must not also be a log storm.
const SCRAPE_BURST_MAX = 60;      // per second; real play peaks in the low single digits
const SCRAPE_COOLDOWN_MS = 2000;
let scrapeTimes = [];
let scrapeThrottledUntil = 0;
let scrapeThrottleReported = false;

function scrapeStorming() {
    const now = Date.now();
    if (now < scrapeThrottledUntil) return true;
    scrapeTimes = scrapeTimes.filter(t => now - t < 1000);
    scrapeTimes.push(now);
    if (scrapeTimes.length <= SCRAPE_BURST_MAX) { scrapeThrottleReported = false; return false; }
    scrapeThrottledUntil = now + SCRAPE_COOLDOWN_MS;
    scrapeTimes = [];
    if (!scrapeThrottleReported) {
        scrapeThrottleReported = true;
        // The route shape, never the raw path: on a game page the path IS the game id, and the
        // worker's trace ring goes into the diagnostics report verbatim (audit 3.1.329 PAGE-3).
        // diagnostics_path_shape is popup.js's, loaded just before this file in the same world.
        bgLogAlways('THROTTLED: scrape storm', {rate: `>${SCRAPE_BURST_MAX}/s`,
            cooldownMs: SCRAPE_COOLDOWN_MS, site,
            path: typeof diagnostics_path_shape === 'function' ? diagnostics_path_shape(location.pathname) : '<path>'});
    }
    return true;
}

// A move was not played, and here is why -- to the trace for me and to the PANEL for whoever is
// sitting in front of it. Every one of these used to be trace-only, which is why "it just does
// nothing" was the most common bug report and the least actionable one.
function dropMove(userText, ...trace) {
    bgLogAlways(...trace);
    try { sendToPanel({moveDropped: userText}); } catch (e) { /* panel not booted */ }
}

// Timed, because the page thread is where the "playing while the machine is busy" cost was never
// measured: handing the engine fewer threads under load was tried and made it WORSE, so the engine
// is not the contended resource. A scrape runs here, on the site's own thread, once per settled
// mutation burst; `scrape=` in the diagnostics says how many and how long they took, so the next
// change to this path is aimed by a number rather than by a theory.
let scrapeCount = 0, scrapeMs = 0;
function pushPosition() {
    if (!config) return;           // no config yet -> can't scrape
    if (scrapeStorming()) return;  // see the watchdog above
    const t0 = performance.now();
    const res = tryScrapePosition();
    scrapeCount++;
    scrapeMs += performance.now() - t0;
    if (res === 'no') {            // transient (animating, no board): never push, never dedupe
        bgLog('scrape returned nothing', {why: lastScrapeFail, retry: noScrapeRetries,
            giveUp: noScrapeRetries >= NO_SCRAPE_MAX_RETRIES, build: MEPHISTO_BUILD});
        if (noScrapeRetries < NO_SCRAPE_MAX_RETRIES) {
            noScrapeRetries++;
            // reuse pushDebounce so a mutation arriving mid-retry doesn't schedule a second chain. That
            // mutation is folded into this chain, so the chain looks for the Next button too: the end
            // of a puzzle often lands while our last move is still animating, and nothing else
            // re-checked once the page went quiet (audit 3.1.335 CONTENT2-3).
            pushDebounce = setTimeout(() => {
                pushDebounce = null;
                pushPosition();
                try { maybeAdvancePuzzle(); } catch (e) { /* never let this break a scrape */ }
            }, NO_SCRAPE_RETRY_MS);
        }
        return;
    }
    if (noScrapeRetries) bgLog('scrape recovered', {afterRetries: noScrapeRetries});
    noScrapeRetries = 0;
    const orient = getOrientation();
    const key = `${orient}|${res}`;
    if (key === lastPushKey) return; // already delivered as a full (analysed) push -> nothing to do
    // A flip mid-game swaps which player box is the opponent's, and the blur was picked at the last
    // config push: it then blurred your own name and showed theirs (audit 3.1.335 CONTENT1-2). Once
    // per new position; the stylesheet is rewritten only when the selector changed.
    if (hideOppStyle) applyHideOpponent(true);
    try {
        if (moving) {
            if (wakeThink) wakeThink();   // a think in progress re-checks the board now (see thinkWait)
            // mid-automove: mirror the position on the panel board the INSTANT it settles, so the
            // small board tracks the move in real time instead of freezing until the move verifies.
            // Flag it displayOnly -- the popup only redraws, never re-analyses/auto-moves mid-move
            // (the `moving` guard on incoming automoves is the real double-move protection). Do NOT
            // advance lastPushKey: the authoritative full push must still fire once `moving` clears.
            if (key === lastDisplayKey) return; // dedupe repeat display pushes of the same position
            lastDisplayKey = key;
            // A display-only push is the one shape that looks exactly like nothing happening: the
            // panel redraws and never re-analyses, so "the extension stopped" and "the move guard is
            // still set" are indistinguishable from the outside. Say which.
            bgLog('push held back: a move is still in flight', {
                heldForMs: movingSince ? Date.now() - movingSince : 0, budget: movingBudget});
            sendToPanel({ dom: res, orient, mine: playerColor(), clocks: scrapeClocks(), fenresponse: true, displayOnly: true });
            return;
        }
        lastPushKey = key;
        const resume = resumePush;
        resumePush = false; // one-shot: only the push that follows the tab regaining focus
        // The opponent's name rides along ONLY while Opponent Prep is on -- it is the one thing in
        // this payload that is about a person rather than a position, and a feature nobody switched
        // on has no business reading it. The lookup it feeds happens in the worker (see
        // oppPrepLookup), never from this tab.
        sendToPanel({ dom: res, orient: orient, mine: playerColor(), clocks: scrapeClocks(), fenresponse: true, resume,
                      opponent: config.opp_prep ? opponentUsername() : null,
                      oppRating: config.engine === 'maia2' ? opponentRating() : null });
        // Every new position asks too, not only a config push: on chess.com the next game starts in
        // the same document with no push, and a failed lookup's two-minute retry needs a later ask
        // (audit 3.1.331 CONTENT1-2). Cheap: it returns at once for an opponent already asked.
        maybeCheckStreamer();
    } catch (e) {
        // extension was reloaded -- this orphaned content-script can't reach it anymore
    }
}

// -------------------------------------------------------------------------------------------
// The live-game move list is an `<app>` holding <z7yx> moves. In REAL-TIME games it sits under
// `.col1-moves`; in CORRESPONDENCE games it sits directly under `<i5d>` with NO `.col1-moves`
// wrapper -- so `.col1-moves app` alone misses it and the scraper wrongly falls to the puzzle
// path (analysing the starting position -> premoving opening moves). Match both.
function getLichessMovesApp() {
    return document.querySelector('.col1-moves app') || document.querySelector('i5d app');
}

function getSelectedMoveRecord() {
    let selectedMove;
    if (site === 'chesscom') {
        selectedMove = document.querySelector('.node .selected') // vs player + computer (new)
            || document.querySelector('.move-node-highlighted .move-text-component') // vs player + computer (old)
            || document.querySelector('.move-node.selected .move-text'); // analysis
    } else if (site === 'lichess') {
        selectedMove = getLichessMovesApp()?.querySelector('.a1t') // live game (real-time + correspondence)
            || document.querySelector('kwdb.a1t') // live game (older lichess DOM)
            || document.querySelector('.tview2 move.active') // analysis / puzzle / finished game
            || document.querySelector('move.active');
    }
    return selectedMove;
}

// A move-list cell holds a real SAN when it has a destination square, or is castling (a drop like
// P@e4 matches the first test too). Sites put non-moves in the same list -- move-number tags, the
// game-result line, trailing placeholder cells, and lichess's `<move class="empty">...</move>`,
// which it renders for White's skipped half-move whenever a position starts with BLACK to move.
function hasSanText(el) {
    // The <san> child where lichess has one: the node also holds a move number, a glyph or an inline
    // eval, and a castle ("12.O-O", "O-O?!") failed the anchored test and vanished from the line
    // (audit 3.1.328 SCRAPE-3). Other moves passed only because their text holds a square.
    const t = (el.querySelector?.('san') || el).textContent.trim();
    return /[a-h][1-8]/.test(t) || /^O-O(-O)?[+#]?$/.test(t);
}

// THE ANALYSIS TREE IS A TREE, and `.tview2 move` in document order is not a game: with one sideline
// it reads "e4 e5 c5 Nf3", which either fails to replay ("Invalid move: 1c5", on every poll, with
// Re-detect no help) or replays into a position that is not on the board. Lichess stamps every
// node with its path -- `p`, two characters per ply -- so the moves that lead to the ACTIVE node are
// exactly the nodes whose path is a prefix of its path. Returns them in order, [] at the root of the
// tree (no active move: the start position, which used to read as the END of the line), or null when
// the page has no such tree and the caller should scrape as before. The root is the start on
// /analysis, a study and a broadcast; only /analysis had the [] answer and the other two replayed
// every node, sidelines included (audit 3.1.337 CONTENT3-4). A finished GAME's page keeps null: it
// shows the last move with no node marked active (the release harness's lichess game fixture), so []
// there read every finished game as the start position. A puzzle keeps null too: its root is not the
// position the puzzle is played from.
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
    if (site === 'taketaketake') {
        return ttQuery()?.moves || []; // move-count verification reads .length
    }
    if (isChesscomVariants()) {
        // one <div.moves-table-cell.moves-move> per ply, textContent = SAN. Keep only real moves
        // (a SAN has a destination square, is castling, or a drop like P@e4) so trailing empty
        // placeholder cells and any result/annotation marker don't get scraped as bogus moves.
        return Array.from(document.querySelectorAll('.moves-table-cell.moves-move')).filter(hasSanText);
    }
    if (site === 'chesscom') {  // wc-chess-board
        moves = document.querySelectorAll('.node'); // vs player + computer (new)
        if (moves.length === 0) {
            moves = document.querySelectorAll('.move-text-component'); // vs player + computer (old)
        }
        if (moves.length === 0) {
            moves = document.querySelectorAll('.move-text'); // analysis
        }
    } else if (site === 'lichess') { // cg-board
        const liveMoves = getLichessMovesApp(); // live game (real-time + correspondence)
        if (liveMoves) {
            // Keep only real moves: a SAN has a destination square [a-h][1-8], or it's castling.
            // This drops the move-number tags AND the game-result/status element lichess appends
            // to the move list on game end (e.g. "0-1 White resigned • Black is victorious"),
            // which would otherwise be scraped as a bogus move and abort the whole parse.
            moves = Array.from(liveMoves.children).filter(hasSanText);
        } else {
            moves = document.querySelectorAll('kwdb'); // live game (older lichess DOM)
            if (moves.length === 0) {
                // Filtered like the live list above: on a BLACK-TO-MOVE analysis board the tree is
                // `<index>4</index><move class="empty">...</move>`, and that placeholder was scraped
                // as a move with an empty SAN -- the panel replayed "" and said "Invalid move: " on
                // every poll, i.e. board not detected. It also made getMoveRecords() non-empty at
                // move 0, which skips onPositionLoad's custom-start capture entirely.
                moves = lichessTreePath() || Array.from(document.querySelectorAll('.tview2 move')).filter(hasSanText);
            }
        }
    }
    // Every known selector came up empty -> read the moves off the re-anchored container instead
    // (a renamed tag inside an otherwise-intact move list lands here rather than above).
    //
    // ...but ONLY when the move list itself is missing. "No moves" and "our selector is broken" are
    // different states and this used to conflate them: an EMPTY move list is completely normal -- a
    // fresh analysis board, move 0 of a game, a puzzle -- and treating it as a broken selector sent
    // the structural scan hunting for anything that looks like moves. On a lichess analysis board it
    // duly found the ENGINE'S PRINCIPAL VARIATION (div.pv, ten SAN spans) and the panel replayed
    // lichess's suggested line as if it had been played, analysing a position from a game that never
    // happened. If the container is there and holds nothing, nothing is what it means.
    if (!moves?.length && !knownMoveContainer() && (site === 'lichess' || site === 'chesscom')) {
        const recovered = recoverMoveContainer();
        if (recovered) moves = sanChildren(recovered);
    }
    return moves;
}

// --- Auto-recover from a site DOM change ------------------------------------------------------
// Sites rename or re-obfuscate their move-list tags without warning (lichess went kwdb -> z7yx once
// already). When that happens the site-specific selectors quietly return nothing and a LIVE game
// falls through to the puzzle path: it still looks like it works, but it scrapes pieces instead of
// the move list, so castling rights, en-passant and repetition are silently lost -- the worst kind
// of failure. Rather than chase each new tag name, find the move list STRUCTURALLY: the element with
// the most SAN-looking leaf children. LAST RESORT ONLY -- it runs where the normal selectors already
// came up empty, so a working scrape can never be affected.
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
    // chess.com puzzle pages ship no move list at all, so "no container" is the expected state
    // there, not a renamed tag -- and this full-DOM walk (textContent on every leaf under body)
    // was paid every 2 s for the whole puzzle session. Here rather than at the two callers, so
    // both the container lookup and the move-records fallback skip it.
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
        // An engine's suggested line is made of SAN too, and there is nothing about its SHAPE that
        // says it is not a game -- so the shape-based scan cannot tell them apart and has to be told.
        // These are lines the site is PROPOSING, not moves anybody played; adopting one makes the
        // panel analyse a game that does not exist. (lichess: div.pv / span.pv-san under .ceval.)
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

// The site's own selectors, with NO structural fallback -- "is there a move list on this page at
// all", asked separately from "what is in it". getMoveContainer adds the fallback on top.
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
    // nothing matched on a site that should have a move list -> try the structural re-anchor before
    // letting scrapePosition fall through to the puzzle path and quietly drop the move history
    const known = knownMoveContainer();
    if (known) return known;
    if (site === 'lichess' || site === 'chesscom') return recoverMoveContainer();
    return undefined;
}

function getLastMoveHighlights() {
    // DEFENSIVE ON PURPOSE (audit finding #10): this used to throw a TypeError whenever the
    // highlight DOM was half there -- no highlights yet, a missing hover square during the
    // 3-highlight disambiguation, no board at all. One caller wrapped it in a catch that then
    // swallowed the torn-read guards along with the error; another (the puzzle-PV confirm loop)
    // called it bare. An unreadable highlight pair is an ANSWER -- "no last move readable" --
    // not an exception, so every half-mounted state returns [] and each caller's own no-highlight
    // path handles it.
    let fromSquare, toSquare;
    if (site === 'chesscom') {
        const board = getBoard();
        if (!board) return [];
        let highlights = Array.from(document.querySelectorAll('.highlight'));
        if (highlights.length === 3) {
            // If there are 3 highlights, we need to figure out which of them is a user action.
            // Either a piece is being dragged or a piece was clicked and let go.
            const dragPiece = board.querySelector('.piece.dragging');
            const hoverSquare = board.querySelector('.hover-square');
            if (dragPiece) {
                const dragSquareId = dragPiece.className.match('square-[0-9][0-9]')?.[0];
                if (dragSquareId) highlights = highlights.filter(ht => !ht.classList.contains(dragSquareId));
            } else if (hoverSquare) {
                const hoverSquareId = hoverSquare.className.match('square-[0-9][0-9]')?.[0];
                if (hoverSquareId) highlights = highlights.filter(ht => !ht.classList.contains(hoverSquareId));
            }
        }
        [fromSquare, toSquare] = [highlights[0], highlights[1]];
        if (!fromSquare || !toSquare) return [];
        const toPiece = document.querySelector(`.piece.${toSquare.classList[1]}`);
        if (!toPiece) {
            [fromSquare, toSquare] = [toSquare, fromSquare];
        }
    } else if (site === 'lichess') {
        [toSquare, fromSquare] = Array.from(document.querySelectorAll('.last-move'));
        if (!toSquare || !fromSquare) return []; // zero or one .last-move: the contract above, not a TypeError
        const toPiece = Array.from(document.querySelectorAll('.main-board piece'))
            .filter(piece => !!piece.classList[1])
            .find(piece => piece.style.transform === toSquare.style.transform);
        if (!toPiece) {
            [toSquare, fromSquare] = [fromSquare, toSquare];
        }
    } else if (site === 'blitztactics') {
        [fromSquare, toSquare] = [document.querySelector('.move-from'), document.querySelector('.move-to')];
    }

    if (!fromSquare || !toSquare) {
        throw Error('Last move highlights not found');
    }
    return [fromSquare, toSquare];
}

function getTurn() {
    // Auto-detect the side to move from the board. Any manual override lives in the PANEL now (the
    // header king switch rewrites the parsed FEN's turn), so this stays a pure detector.
    // Every read below can come up empty, and NONE of them used to be guarded: `.find` returns
    // undefined when no piece sits on the last-move destination, which happens whenever the
    // highlight overlay and the pieces disagree -- constantly on Storm/Racer, where the whole
    // position is swapped between puzzles. The deref threw out of getTurn, out of the scrape, and
    // tryScrapePosition turned it into a permanent 'no': the panel froze on the dead position and
    // spent the rest of the run re-issuing its move into a board that had moved on. There is
    // already a considered fallback for "the board won't tell us the turn" -- it just sat in a
    // catch that only covered the first line. Route every failure into it.
    function turnFromContext() {
        // no last-move highlight to read the turn from. If a move list exists, derive the turn from
        // how many moves have been played. Normally White moved first, so an even count => White to
        // move. But a lichess "From Position" game can START with Black to move -- its cached start
        // string leads with the side-to-move token -- so count parity from THAT side (M4). Absent a
        // custom start (every normal game) firstTurn stays 'w' and this is unchanged.
        if (getMoveContainer()) {
            let firstTurn = 'w';
            if (site === 'lichess') {
                const startPos = startPosCache?.get?.(startPosKey())?.position;
                if (startPos && startPos[0] === 'b') firstTurn = 'b';
            } else if (site === 'chesscom') {
                firstTurn = chesscomUrlFenTurn() || 'w';
            }
            const secondTurn = (firstTurn === 'w') ? 'b' : 'w';
            return (getMoveRecords().length % 2 === 0) ? firstTurn : secondTurn;
        }
        // no move list at all: on lichess that's a GAME at the starting position -- white
        // moves first (regardless of which colour the user plays), so autoplay must fire for
        // white's opening move. (The old code returned orientation-based here, which said
        // "black to move" for a white player at the start -> it never played move 1.)
        if (site === 'lichess') {
            return 'w';
        }
        // THE SAME IS TRUE ON CHESS.COM, and it was left on the orientation rule below -- which is a
        // PUZZLE rule: a puzzle is a set-up position drawn from the solver's side, a game at move 0
        // is not. So a fresh game read as "Black to play" over an untouched board, evaluated for the
        // wrong side, and never played move 1. Reported on Play Computer 2026-09-12, where it is the
        // whole game: that page ships no move list at all, so this branch decides the opening turn.
        // White moves first whichever colour you are, which is why this does not consult orientation.
        // ...unless the page was opened ON a position: chess.com's analysis board takes `?fen=`, and
        // a Black-to-move one read as White to move -- the panel recommended a White move under a
        // board whose own engine line began "3... Bc5". The FEN states the side to move.
        if (site === 'chesscom' && !isPuzzlePage()) {
            return chesscomUrlFenTurn() || 'w';
        }
        // The Daily Puzzle starts on the SOLVER's move: nothing is played for the opponent first, so
        // the rule below (a rated puzzle opens with the opponent's move still to come) is backwards
        // there. Black-to-move days read as White to move and Puzzle Mode never started.
        if (site === 'chesscom' && /^\/daily(-chess-puzzle)?(\/|$)/.test(location.pathname)) {
            return (getOrientation() === 'black') ? 'b' : 'w';
        }
        return (getOrientation() === 'black') ? 'w' : 'b'; // chess.com / blitztactics puzzle
    }

    // Storm and Racer never need the guess. Every position the site renders is YOURS to move --
    // it plays the opponent's reply itself and never stops on it -- and the board is always
    // oriented with the player at the bottom. Reading the turn off the last-move highlight infers
    // it from which colour landed on the destination square, which is wrong whenever the overlay
    // and the pieces disagree, and they disagree constantly here because the whole position is
    // swapped between puzzles. Orientation is stated by the site, so use it. /training is NOT
    // included: it renders the opponent's reply as a real position, so there the turn genuinely
    // alternates and the highlight read is still the right instrument.
    if (site === 'lichess' && /^\/(storm|racer)(\/|$)/.test(location.pathname)) {
        return (getOrientation() === 'black') ? 'b' : 'w';
    }

    // AN EMPTY READ IS AN ANSWER, NOT AN EXCEPTION -- and this caller was still only listening for
    // the exception. getLastMoveHighlights was made defensive (it returns [] for "no last move
    // readable" instead of throwing), which left `[1]` as undefined, sailing past a catch that could
    // no longer fire, into `toSquare.style` two branches below. On lichess that is every position
    // with no `.last-move` on the board -- the START OF A GAME -- so the very first scrape threw,
    // the retries threw with it, and the panel gave up before the game had a move in it. Spectating
    // an existing game worked, because there the highlight is already on the board.
    let toSquare;
    try {
        toSquare = getLastMoveHighlights()[1];
    } catch (e) {
        toSquare = undefined;   // blitztactics still throws; treat it as the same answer
    }
    if (!toSquare) return turnFromContext(); // no last-move highlight to read the turn from

    let turn;
    if (site === 'chesscom') {
        const hlPiece = document.querySelector(`.piece.${toSquare.classList[1]}`);
        const hlColorType = hlPiece && Array.from(hlPiece.classList).find(c => c.match(/[wb][prnbkq]/));
        turn = hlColorType ? ((hlColorType[0] === 'w') ? 'b' : 'w') : null;
    } else if (site === 'lichess' || site === 'blitztactics') {
        const scope = (site === 'lichess') ? '.main-board piece' : '.board-area piece';
        const toPiece = Array.from(document.querySelectorAll(scope))
            .filter(piece => !!piece.classList[1])
            .find(piece => piece.style.transform === toSquare.style.transform);
        turn = toPiece ? (toPiece.classList.contains('white') ? 'b' : 'w') : null;
    }
    return turn || turnFromContext();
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
        // the WebGPU canvas is exactly the 8x8 board (aspect-square) -- clicks, the eval bar and
        // hint arrows all key off its bounding rect
        return document.querySelector('canvas[class*="aspect-square"]') || document.querySelector('canvas');
    }
    if (isChesscomVariants()) {
        // .TheBoard-squares, NOT .TheBoard-layers. Pieces are positioned by a transform relative to
        // the SQUARES, so that is the rect a square's coordinates have to come from -- every click
        // and every arrow is derived from this. The two measured identical on the analysis board,
        // but layers is the outer box and also hosts the banks and the player boxes; anywhere they
        // differ, clicks drift further the further across the board they go, which is what "it
        // fails to reach some squares" looks like. Fall back to layers if the inner box is missing.
        return document.querySelector('.TheBoard-squares') || document.querySelector('.TheBoard-layers');
    }
    if (site === 'chesscom') return document.querySelector('.board');
    if (site === 'lichess') return document.querySelector('.main-board');
    if (site === 'blitztactics') return document.querySelector('.chessground-board');
    return undefined;
}

function getPieces() {
    if (site === 'taketaketake') return []; // no DOM pieces; determineStartPosition's lichess-only cache never applies here
    if (site === 'chesscom') {
        // SCOPED TO THE BOARD (audit finding #11): the lichess and blitztactics selectors below have
        // always been container-scoped, and this one was a bare document-wide '.piece' -- a page
        // rendering a second mini-board with the same component (a next-puzzle preview) would have
        // merged both boards' pieces into one impossible position. Falls back to document-wide only
        // when no board container is found, which is the old behaviour.
        const board = getBoard();
        return (board?.querySelectorAll?.('.piece')?.length ? board.querySelectorAll('.piece')
                                                            : document.querySelectorAll('.piece'));
    }
    const pieceSelector = {lichess: '.main-board piece', blitztactics: '.board-area piece'}[site];
    return Array.from(document.querySelectorAll(pieceSelector)).filter(piece => !!piece.classList[1]);
}

function getPromotionSelection(promotion) {
    // taketaketake: the promotion picker is part of the canvas app; there is no DOM to click yet.
    // Returning undefined skips the promotion click cleanly (the site may auto-queen; if not, the
    // move-verify retry + watchdog keep the extension unstuck).
    if (site === 'taketaketake') return undefined;
    let promotions;
    // The variants board is a different React component and has no `.promotion-piece` -- looking for
    // one there is why promotion has never worked on it. Same picker as four-player chess, so the
    // same shape-based finder answers for both.
    if (isChesscomVariants()) {
        const found = findTheBoardPromoPicker(variantsGeometry());
        if (!found) return undefined;
        const idx = FOURPC_PROMO_ORDER.indexOf(String(promotion || '').toLowerCase());
        // kids are the four pieces in screen order; the picker's raw children also hold its dismiss control
        const r = found.kids[idx];
        return r ? {getBoundingClientRect: () => r} : undefined;
    }
    if (site === 'chesscom') {
        // BY IDENTITY: each piece carries its piece class (wq, bn). The index below is only for a
        // picker without them, because its alphabetical order has never been seen on a live board.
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
    let anim;
    if (site === 'taketaketake') {
        return false; // state-based scrape -- there is no mid-animation DOM to misread
    }
    if (site === 'chesscom') {
        anim = getBoard().getAttribute('data-test-animating');
    } else if (site === 'lichess' || site === 'blitztactics') {
        anim = getBoard().querySelector('piece.anim');
    }
    return !!anim;
}

function loadStartPosCache() {
    const cache = new LRU(10);
    // Older installs kept this in the site's localStorage, so anything can have been moved here. A
    // non-array (`{}`) threw out of determineStartPosition, startPosCache stayed undefined, and
    // readStartPos then threw on every lichess/chess960 scrape: panel dead on the start position.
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

// What a custom start is filed under. On lichess the hash follows the ply and an analysis board
// rewrites its path as you play, and the start is only captured once per document, so a full href
// stopped matching and the game replayed from the standard position.
//
// Off lichess only a page that names ONE game gets a key (null: nothing is filed or read). Only the
// Chess960 start is filed there, and chess.com hosts game after game on /play/online or a variants
// lobby: a 960 game joined after move 0 replayed from a PREVIOUS game's start filed under the same
// href, which passes the 960 shape test like any start (audit 3.1.329 X2-2). Such a page keeps only
// this document's capture (seen960Start). ponytail: game paths are /game/<id>, /game/live/<id> and
// /variants/<slug>/game/<id> as recorded; a site naming its games otherwise just never persists one.
let analysisStartKey = null;
const ONE_GAME_PATH = /\/game\/(?:[a-z]+\/)?[\w-]*\d[\w-]*(?:\/|$)/i;
function startPosKey() {
    if (site !== 'lichess') return ONE_GAME_PATH.test(location.pathname) ? location.href : null;
    const here = location.pathname + location.search;
    if (location.pathname.startsWith('/analysis')) return (analysisStartKey ||= here);
    return here;
}

// CHESS960 OFF LICHESS. Only lichess files a custom start (onPositionLoad), so a chess.com 960 game
// was replayed from the standard array: the opening move was for the wrong position and later SANs
// threw or landed somewhere else (audit 3.1.328 SCRAPE-1). At move 0 the board IS the start, so it
// is read there and kept, under the page's key (a page naming one game, see startPosKey) and in this
// document, because chess.com can change the URL once the game begins. A game joined after move 0
// still has no start to read.
//
// ONLY A REAL 960 START IS KEPT. "The move list is empty" is not "no move was played": chess.com
// draws a premove on its destination square, and the list can lag the board (on Play Computer it
// does not exist until move 1). Every new reading used to overwrite the start, so a board already a
// move in was filed, persisted under the href, and the SAN replay threw on that move for the whole
// game (audit 3.1.329 SCRAPE-2). Any first move breaks a pawn rank or empties a back-rank square, so
// the shape test below is exactly "nothing has moved"; anything else keeps the last good capture.
let seen960Start = null;
function capture960Start() {
    let board;
    try {   // throws while still animating in: the next scrape retries
        board = isChesscomVariants() ? variants960Board() : puzBoard(scrapePositionPuz());
    } catch (e) { return; }
    const start = chess960Start(board);
    if (!start || start === seen960Start) return;
    seen960Start = start;   // position 518 included: it IS this game's start, and replaces an older one
    writeStartPos(key960(), {position: start, timestamp: Date.now()});
}

// THE CAPTURE BELONGS TO ONE GAME. seen960Start lives as long as the document, and chess.com moves
// from game to game without a page load: a 960 game opened mid-game on another /game/<id> (nothing
// stored under it) replayed from the PREVIOUS game's start, a real 960 start that the shape test
// passes (audit 3.1.329 X2-3). So a capture is dropped once the page leaves the game page it was
// last used on. Lobby -> game page keeps it: chess.com can change the URL once the game begins.
//
// A NEW GAME ON THE SAME PATH. A page with no game in its path (/play/computer, /play/online) hosts
// game after game, and when the next game's move 0 was missed (a premove drawn on the board, or the
// list lagging it) the scrape fell back to the PREVIOUS game's capture (audit 3.1.329 X3-1). The
// sign used is the move list emptying: within one game it only shrinks by takebacks, and a takeback
// to move 0 shows the start again, which the same scrape re-captures. So the capture is dropped when
// a list that held moves reads empty and the board does not show the same game (boardFrom960Start);
// a missed move 0 then gets no start rather than a wrong one.
// ponytail: a game left at move 0 (aborted) followed by one whose move 0 is missed never shows a
// list with moves in between, so that one pair still falls back to the older capture.
//
// LOBBY -> GAME PAGE FILES THE CAPTURE. A start seen on a page with no key (the lobby) was kept in
// this document only, so once chess.com turned the URL into the game page a reload of that game had
// nothing filed and replayed from the standard array (audit 3.1.329 X3-2). On that one change of
// path, a held start that still passes the shape test is filed under the game page's key, unless a
// real 960 start is already filed there: that one was read on the game page itself at move 0. A
// list that emptied on the same scrape is a new game (above), so its old start is dropped first.
let seen960Page;   // the one-game path at the last 960 scrape; null = a page naming no game
let seen960Plies = 0;   // the move list's length at the last 960 scrape
// A NEW GAME UNDER THE OLD GAME'S URL. A one-game key holds one game's start, but chess.com can show
// the next game's board before the URL leaves the previous /game/<id>, and its move-0 capture was then
// filed under that href, over the real start of the game the href names: a reload or review of it
// replayed its moves from the next game's start (audit 3.1.330 SCRAPEA-3). Once the board shows a
// new game (an emptied list, and a board that is not the filed start's game, see boardFrom960Start),
// that page's key is not used until the page changes: the new capture is kept in this document only
// and the filed start is neither read for the new game nor overwritten.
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

// ONE EMPTY READ IS NOT A NEW GAME BY ITSELF. The list can read empty for one scrape mid-game (it
// re-mounts, e.g. on the lobby -> game page URL change), and dropping the start then replayed the rest
// of a game on a page naming no game from the standard array, and skipped the lobby filing (audit
// 3.1.330 SCRAPEA-2). So the board has the last word: true = the board on screen is still the game
// `start` began. A capture means play has gone on (a new game's array holds 32 pieces). With 32, two
// different 960 starts differ on at least two files, so four home squares; a game's own first plies,
// a premove or a lagging list move at most three. An unreadable board says nothing: the old drop.
// ponytail: an uncaptured game more than three plies in, read empty once, still loses its start.
// null = nothing to compare (no start, or no board), which the caller treats as "not the same game"
// but not as proof of a new one.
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

// A scraped piece string ("w*****b-r-a8*****...") -> {square: 'K'|'p'|...}, or null. The turn and
// any lm-/cr-/mc- token are not pieces and are dropped.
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

// MOVE 0 OF A LICHESS FROM-POSITION GAME. lichess draws no move list before the first move, so the
// scrape took the piece path, whose turn reads 'w' with no last-move highlight: a Black-to-move start
// showed White to move, and the page's castling, counters and ep square were lost, although
// onPositionLoad had filed the page's own start (audit 3.1.330 SCRAPEB-2). Returns that start when
// the page stated it (`stated`, never a piece scrape: a Storm board is filed too) and the board still
// holds exactly its pieces, else null. Once anything has moved the piece scrape stands, as before.
function statedStartOnBoard(scraped) {
    const entry = readStartPos(startPosKey());
    if (!entry?.stated || !scraped) return null;
    const a = puzBoard(scraped), b = puzBoard(entry.position);
    if (!a || !b || Object.keys(a).length !== Object.keys(b).length) return null;
    return Object.keys(a).every(sq => a[sq] === b[sq]) ? entry.position : null;
}

// {square: piece} -> the start in DEFAULT_POSITION's own token order and turn, or null when the
// board is not a Chess960 start: 32 pieces, both pawn ranks full, both back ranks full and mirrored,
// one K and Q and two each of R/B/N, bishops on opposite colours, king between the rooks. The fixed
// order makes position 518 compare equal to DEFAULT_POSITION (chess.com scrapes h-file first).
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

// Both accessors can run before determineStartPosition has loaded the cache (or after it failed):
// an empty LRU is the right answer then, not a TypeError that kills the scrape.
// Read-only: this used to re-serialise the cache to storage on every read (every lichess
// `chess` scrape, every chess960 scrape) purely to persist LRU recency. A 10-entry LRU does not
// need per-read touching; recency is persisted by the next write.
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
// gated on AUTOPLAY being on (user call): grinding games without the engine playing them is not a
// thing anyone asked for, and it makes the mode impossible to trigger by accident.
//
// Lichess renders its end-of-game controls into `.follow-up` -- captured live rather than guessed:
// a computer game shows `button.fbt.rematch` plus an analysis link; a pool game shows the
// "New <time control>" button instead ("New 1+1"). The analysis link is excluded by construction,
// and a rematch is NOT a new opponent and is never clicked here (Accept Rematch handles offers).
//
// EVERY FAILURE HERE IS SILENT. It is a convenience on someone else's markup: if the button is not
// where it was, the right outcome is that nothing happens and the game simply stays finished.
const GRIND_POLL_MS = 1000;
let grindTimer = null;      // the countdown to the click, so it can be called off
let grindSeenFollowUp = false;

// A site control that is on screen and enabled.
const usableControl = (e) => e && e.offsetParent !== null && !e.disabled;

// WHERE A FINISHED GAME PUTS ITS CONTROLS, per site, and which one starts the next game.
//
// LICHESS -- captured from a real game against a person (an engine game never renders it):
//   <div class="follow-up">
//     <button class="fbt rematch white" disabled><span>Revanche</span></button>
//     <button class="fbt new-opponent">Neuer Gegner</button>
//     <a class="fbt" href="/KTJ9Whbm/white#2">Analysebrett</a>
//   </div>
// The button carries its own class, so that is the match. The analysis link does NOT carry one --
// its only tell is the game id in its href, and matching on the word "analysis" let it be clicked
// once in a live test.
//
// CHESS.COM -- the modal is `board-modal-container-container` with a `game-over-modal-*` header,
// and its buttons carry nothing but utility classes:
//   <button class="cc-button-component cc-button-secondary cc-button-large cc-bg-secondary"
//           type="button"><span>New 1 min</span></button>
// There is no semantic hook at all, so the match is the TIME CONTROL in the label: "1 min",
// "3 | 2", "10 min". Digits and "min" survive translation where "New" does not, and neither
// Rematch nor Game Review nor New Bot carries a time control.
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
        box: () => document.querySelector('[class*="game-over-modal"], [class*="board-modal-container"]'),
        pick: (box) => {
            // THE REAL BUTTON (markup captured from a finished online game):
            //   <button class="cc-button-component cc-button-secondary cc-button-medium cc-bg-secondary"
            //           aria-label="New 1 min">
            //     <span class="cc-icon-glyph ..."><svg data-glyph="mark-plus"></svg></span>
            //     <span class="cc-button-one-line new-game-buttons-label">New 1 min</span>
            //   </button>
            // The button's own classes are utility soup, but the LABEL SPAN carries
            // `new-game-buttons-label` -- a real hook, and language-independent. Match that first.
            const labelled = [...box.querySelectorAll('.new-game-buttons-label')]
                .map(s => s.closest('button')).find(usableControl);
            if (labelled) return labelled;
            // Fallback if that class ever moves: the time control in the label or the aria-label.
            // Digits and "min" survive translation where "New" does not, and Game Review, Rematch
            // and New Bot carry no time control at all.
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

// A trusted click first, the same way a move is played. Then CHECK, because a click dispatched at
// screen coordinates can be taken by whatever happens to be over that point -- our own panel, a
// toast, a cookie bar -- and the outcome is a click that goes nowhere quietly. If the game is still
// sitting there a moment later, click the element itself: this is a Lichess or Chess.com button with
// an ordinary listener, not a move on the board, so nothing here depends on the click being trusted.
const GRIND_VERIFY_MS = 800;
// Would a click at (x, y) land on `el`? A CDP click is hit-tested, and our own panel (pointer-events
// on, top right) covers lichess's end-of-game row at common window sizes, so a trusted click sent
// there pressed a PANEL control while the element fallback quietly started the game (audit 3.1.332
// CONTENT2-4). Same check pressControl makes; anything unreadable counts as covered.
function clickLandsOn(el, x, y) {
    try { const hit = document.elementFromPoint(x, y); return !!hit && (hit === el || el.contains(hit)); }
    catch (e) { return false; }
}
function grindClick(el) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    // covered: no coordinate click at all; the check below clicks the element itself
    if (clickLandsOn(el, x, y)) try {
        chrome.runtime.sendMessage({cdpClick: true, x, y, travelMs: 0},
            () => void chrome.runtime.lastError);
    } catch (e) { /* silent by design */ }
    setTimeout(() => {
        if (!GRIND_SITES[site]?.box()) return;   // it worked; the game is on its way
        try { el.click(); } catch (e) { /* silent by design */ }
    }, GRIND_VERIFY_MS);
}

// ---- RESIGNING AND OFFERING A DRAW -------------------------------------------------------------
// The panel decides (it is the half with the score); this half presses the button. Both sites put a
// CONFIRM step behind the first click, so this is a click, a look, and a second click -- and it
// uses pressControl (below), not grindClick, so the same trusted-then-element logic does not apply.
//
// EVERY FAILURE IS SILENT, exactly like Grind Mode: this is a convenience on somebody else's markup,
// and when the button is not where it was the right outcome is that nothing happens and you resign
// with your own hand. Ceiling: class and label matches, which a redesign will break. The upgrade
// path is the one Grind Mode already took -- capture the real markup from a live game and match the
// one hook in it that carries meaning.
const END_ACTION_GAP_MS = 5000;   // never twice in a breath, whatever arrives from the panel
// PER KIND. One shared stamp let a draw offer swallow a resign that came within 5 s of it, with no
// click and no gameActionFailed, and the panel then withheld every move until the flag fell
// (audit 3.1.331 CONTENT2-3). A resign waits only for an earlier resign; a draw waits for either.
const endActionAt = {resign: 0, draw: 0};

// chess.com hangs its in-game controls off utility classes, so the class fragment is tried first
// (it survives translation) and the visible label second (it does not, hence the alternatives).
function ccGameControl(labelRe, cls) {
    const byClass = [...document.querySelectorAll(`button[class*="${cls}"], [class*="${cls}"] button`)].find(usableControl);
    if (byClass) return byClass;
    const text = (e) => `${e.getAttribute('aria-label') || ''} ${e.getAttribute('title') || ''} ${e.textContent || ''}`;
    return [...document.querySelectorAll('button')].filter(usableControl).find((b) => labelRe.test(text(b))) || null;
}

const END_ACTION_SITES = {
    lichess: {
        // The in-game control row: <button class="fbt resign" title="Resign"> and its draw-offer
        // neighbour. Clicking either replaces the row with a yes/no pair, which is the confirm.
        resign: () => document.querySelector('.rcontrols button.resign, .ricons button.resign, button.fbt.resign'),
        draw: () => document.querySelector('.rcontrols button.draw-yes, .ricons button.draw-yes, button.fbt.draw-yes'),
        confirm: () => document.querySelector('.act-confirm .yes, .rcontrols .yes, button.yes.fbt'),
    },
    chesscom: {
        resign: () => ccGameControl(/resign|aufgeben|abandonar|rendirse|abandonner/i, 'resign'),
        draw: () => ccGameControl(/draw|remis|tablas|nulle|patta/i, 'draw'),
        confirm: () => document.querySelector('[class*="modal"] .cc-button-primary, [class*="popover"] .cc-button-primary'),
    },
};

// A TRUSTED CLICK OR THE ELEMENT'S OWN -- and the second one is not optional here.
// grindClick (above) verifies by asking whether the end-of-game box is still on screen, which is the
// right check for ITS button and useless for this one. Measured in a live game: the coordinate click
// landed on OUR OWN PANEL, which sits exactly over lichess's control row, the game carried on, and
// grindClick's fallback never fired because there was no `.follow-up` box to see. These are ordinary
// buttons with ordinary listeners, so nothing here needs the click to be trusted.
// ONE CLICK, NEVER TWO. This used to send the trusted click and then click the element itself
// whenever it was still in the document 400 ms later, taking "still there" for "the click missed".
// A control that stays mounted behind its own confirm (a chess.com modal over the resign button, a
// draw button that only changes its label) then got a second, untrusted click every time, which can
// close the confirm it just opened or offer twice (audit 3.1.330 follow-up L15). So the page is asked
// BEFORE clicking where a click at the centre would land: on the control (or inside it) the trusted
// click is the only one, and the element is clicked directly only when the worker reports that click
// failed; anywhere else (our panel over the row) the coordinate click would hit the wrong thing, so
// the element gets the one click direct.
// `landed` runs once the press has happened (the worker's reply, or the direct click), so a caller can
// look for what the press opens from when it opened, not from when it was sent.
function pressControl(el, landed = () => {}) {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const direct = () => {
        if (!document.contains(el)) return;          // gone already: nothing left to press
        try { el.click(); } catch (e) { /* silent by design */ }
    };
    let hit = null;
    try { if (r.width && r.height) hit = document.elementFromPoint(x, y); } catch (e) { /* treated as covered */ }
    if (!hit || !(hit === el || el.contains(hit))) { direct(); landed(); return; }
    try {
        chrome.runtime.sendMessage({cdpClick: true, x, y, travelMs: 0}, (res) => {
            void chrome.runtime.lastError;
            if (!res?.ok) direct();                  // refused, failed, or no worker: the click never happened
            landed();
        });
    } catch (e) { direct(); landed(); }
}

// The panel withholds the move once it resigns, so a resign that did not happen left the game sitting
// on an unmoved position until the clock ran out, with one console line to show for it (PLAY-7). The
// panel is told, and the same position is pushed again so the move it held back gets played. A draw
// offer withholds nothing and needs none of this.
const RESIGN_CHECK_MS = 4000;
// The confirm is looked for every CONFIRM_POLL_MS for CONFIRM_TRIES tries (1.5 s) after the first press
// LANDS. One look 900 ms after the press was SENT missed it whenever the worker took longer than that
// to click (1.4-1.6 s measured under load, plus 450 ms on a first attach): the resign or draw was
// never confirmed (audit 3.1.337 CONTENT3-2). The confirm press is then sent by 1.5 s, which leaves
// its own worker time inside RESIGN_CHECK_MS.
const CONFIRM_POLL_MS = 150, CONFIRM_TRIES = 10;
// reason: 'not-found' (no rules or no control) or 'no-effect' (pressed, the game went on). One text
// for both said "could not find the resign button" after pressing it (audit 3.1.333 CONTENT3-3).
function resignFailed(reason = 'not-found') {
    try { sendToPanel({gameActionFailed: 'resign', reason}); } catch (e) { /* panel not booted */ }
    lastPushKey = lastDisplayKey = null;
    resumePush = true;
    schedulePush();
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
        // The confirm only exists after the first click, so it is looked for once that click has landed
        // and never assumed: a site that does not ask simply has nothing here to find. Pressed once.
        let tries = 0;
        const look = () => {
            const yes = rules.confirm();
            if (yes) pressControl(yes);
            else if (++tries < CONFIRM_TRIES) setTimeout(look, CONFIRM_POLL_MS);
        };
        setTimeout(look, CONFIRM_POLL_MS);
        // A finished game has no resign button any more, so one still there means nothing happened.
        // Timed from the landed press, so a slow worker is not read as a refusal.
        if (kind === 'resign') setTimeout(() => { if (rules.resign()) resignFailed('no-effect'); }, RESIGN_CHECK_MS);
    });
}

function grindTick() {
    if (!panelRunning() || !GRIND_SITES[site] || !config || !config.grind_mode || !config.autoplay) {
        grindCancel('mode off');
        grindSeenFollowUp = false;
        return;
    }
    if (heldWhileAway()) {            // the countdown starts over, in full, when you are back
        grindCancel('the tab is inactive and Background Play is off');
        grindSeenFollowUp = false;
        return;
    }
    const box = GRIND_SITES[site].box();
    if (!box) {                       // back in a game (or never finished one): reset and wait
        grindCancel('the game is not over');
        grindSeenFollowUp = false;
        return;
    }
    if (grindSeenFollowUp) return;    // already counting down for THIS game
    grindSeenFollowUp = true;
    // The delay is the whole point of the setting: it is the window in which you can stop the next
    // game from being searched for, by closing the panel or the tab, navigating away, or switching
    // the mode off.
    const wait = Math.max(0, Math.min(600, Number(config.grind_delay) || 0)) * 1000;
    console.debug(`Mephisto: grind -- next game in ${wait / 1000}s`);
    grindTimer = setTimeout(() => {
        grindTimer = null;
        if (!panelRunning() || !config.grind_mode || !config.autoplay) return;   // switched off while we waited
        if (heldWhileAway()) { grindSeenFollowUp = false; return; }   // tabbed away while we waited
        // The opponent asked first: that is the next game. Re-armed like the line above, because an offer
        // withdrawn before Accept Rematch's own pause ran out left grind waiting on a box nobody would
        // click (audit 3.1.337 CONTENT3-5); a standing offer is accepted first and cancels the re-arm.
        if (config.accept_rematch && rematchOffer()) { grindSeenFollowUp = false; return; }
        const btn = grindNewGameButton();
        if (!btn) return console.debug('Mephisto: grind found nothing to click');
        console.debug('Mephisto: grind clicking', (btn.textContent || '').trim().slice(0, 30));
        grindClick(btn);
    }, wait);
}

setInterval(grindTick, GRIND_POLL_MS);

// --- ACCEPT A REMATCH ------------------------------------------------------------------------
// accept_rematch, opt-in, Lichess only, and gated on Autoplay like Grind Mode. When the opponent
// offers a rematch, take it after a short pause. Captured live (two browsers, a friend game, one
// side offering): the offer turns the other side's rematch button into
//   <div class="follow-up"><button class="rematch-decline" title="Decline"></button>
//     <button class="fbt rematch white glowing" title="Your opponent wants to play a new game with you">
//       <span>Rematch</span></button><a class="fbt" href="/k2OylijX/white#4">Analysis board</a></div>
// `glowing` is there only while THEIR offer stands, so our own offer can never be clicked back off.
// Chess.com is not covered: its rematch prompt has not been seen from a logged-in game. It wins over
// Grind Mode -- an opponent asking for another game is the next game -- and every failure is silent.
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
    rematchTimer = setTimeout(() => {
        rematchTimer = null;
        if (!panelRunning() || !config.accept_rematch || !config.autoplay) return;   // switched off while we waited
        if (heldWhileAway()) return;                               // tabbed away: the next poll re-arms
        const btn = rematchOffer();
        if (!btn) return;                                          // withdrawn while we waited
        grindCancel('the opponent offered a rematch');
        bgLogAlways('rematch: accepting the opponent\'s offer', {site});
        const r = btn.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        // covered by our panel (CONTENT2-4): no coordinate click; the still-glowing check below presses it
        if (clickLandsOn(btn, x, y)) try {
            chrome.runtime.sendMessage({cdpClick: true, x, y, travelMs: 0},
                () => void chrome.runtime.lastError);
        } catch (e) { /* silent by design */ }
        // Only while the offer still glows: a second click on a rematch already accepted would be
        // read as an offer of our own, so nothing is clicked twice.
        setTimeout(() => {
            if (document.contains(btn) && btn.classList.contains('glowing')) try { btn.click(); } catch (e) { /* silent */ }
            // The grind countdown this cancelled is owed again if the rematch did not start: an offer
            // withdrawn as we clicked left the finished game up, and grindSeenFollowUp kept grind from
            // ever re-arming for it (follow-up to audit 3.1.337 CONTENT3-5). Not at once: the press just
            // above may be the real accept, still redirecting. A rematch that starts navigates to the
            // new game and takes this timer with it, so it only fires on a page still showing the end.
            setTimeout(() => { grindSeenFollowUp = false; }, REMATCH_REARM_MS);
        }, REMATCH_VERIFY_MS);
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
            // THESE SITES ARE SINGLE-PAGE APPS. Starting a game from the lobby is a client-side
            // navigation: the document never reloads, boot never runs again, and this hunt had
            // already given up ten seconds earlier -- so the panel sat there saying it could not
            // find a board until the user reloaded the tab by hand. Reproduced live on lichess:
            // lobby -> "Gegen den Computer spielen" -> a real game with no panel.
            // So: stop hunting every 100ms, but keep looking once a second. getBoard() measured
            // 0.3-1.3us, which makes this watch free. ONCE PER DOCUMENT: found() clears the
            // interval on the first board and nothing re-arms it (pinned in the ladder), so a
            // From-Position game reached by a later SPA hop does not get its start cached here.
            console.debug('Mephisto: no chess board yet -- watching for one');
            clearInterval(intervalId);
            intervalId = setInterval(found, 1000);
        }
    }, 100);
}

// A "From Position" game's custom start could only ever be captured at move 0, by scraping the
// pieces off the board. Reload such a game at move 20 and the capture was skipped entirely -- every
// later scrape then replayed the moves from the STANDARD start, so the analysis was of a different
// game (or aborted on the first move that didn't fit). The page still knows the real start, so read
// it from the embedded game data instead of the board. Returns the start in the same piece-string
// form scrapePositionPuz produces, or null.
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
    // THE PAGE'S CASTLING RIGHTS ride along as a `cr-` token (the `lm-` token's convention). A piece
    // string cannot carry them, so the panel used to grant every right the board could back -- a
    // set-up "R3K3 ... w - -" came out with Q, which the tablebase refuses outright, and the DTZ
    // read 0 (3.1.321 audit F7/F8). The standard start keeps its plain form, which callers compare
    // against DEFAULT_POSITION.
    if (castle && /^(-|[KQkqA-Ha-h]{1,4})$/.test(castle) && out !== DEFAULT_POSITION) out += `cr-${castle}*****`;
    // THE EN-PASSANT SQUARE rides as the `lm-` token of the double push that made it (f6 -> lm-f7f5),
    // the protocol's only carrier of it; the panel's apply_ep_square turns that back into the field.
    // Dropped, a start whose ep capture is possible was analysed without it, and once the capture
    // was played the SAN replay from the start was illegal, so every later scrape failed to parse
    // (audit 3.1.330 SCRAPEB-1). Rank 6 only with White to move, rank 3 only with Black.
    if (/^[a-h][36]$/.test(ep || '') && (ep[1] === '6') === (turn === 'w')) {
        out += (ep[1] === '6') ? `lm-${ep[0]}7${ep[0]}5*****` : `lm-${ep[0]}2${ep[0]}4*****`;
    }
    // The MOVE COUNTERS ride the same way (`mc-<halfmove>-<fullmove>`): without them a set-up
    // "... w - - 0 8" came back as "0 1" in Copy FEN, the PGN and every counter-keyed heuristic
    // (3.1.321 audit F4). "0 1" is what the panel assumes anyway, so it is left off.
    if (/^\d+$/.test(half || '') && /^[1-9]\d*$/.test(full || '') && `${half} ${full}` !== '0 1') out += `mc-${half}-${full}*****`;
    return out;
}

// lichess states an analysis board's start position in the URL itself:
// /analysis[/<variant>]/<FEN, underscores for spaces> (slashes and all), or ?fen=<FEN>. On an
// analysis page that is the ONLY copy -- there is no round JSON and no editor link -- so without it
// a set-up position has no turn, no castling rights and no en-passant square.
function lichessUrlFen() {
    const q = (new URLSearchParams(location.search).get('fen') || '').replace(/_/g, ' ').trim();
    if (q) return q;
    const m = decodeURIComponent(location.pathname)
        .match(/(?:^|\/)((?:[1-8pnbrqkPNBRQK]{1,8}\/){7}[1-8pnbrqkPNBRQK]{1,8}_[wb](?:_[^/?#]*)?)$/);
    return m ? m[1].replace(/_/g, ' ').trim() : null;
}

// lichess ships the game's starting FEN in the page (the round data calls it initialFen). Read it
// from the raw HTML rather than a DOM path, so a markup reshuffle doesn't break it -- and validate
// hard, because a wrong start position corrupts every scrape that follows.
function readInitialFenFromPage() {
    if (site !== 'lichess') return null;
    try {
        // The URL first: an analysis board has nothing else, and where both exist they agree.
        const urlFen = lichessUrlFen();
        let m = urlFen ? [null, urlFen]
            : document.documentElement.innerHTML.match(/"initialFen"\s*:\s*"([^"]+)"/);
        // vs-AI From-Position pages ship no round JSON at all; their one copy of the start is the
        // variant-link's editor href, underscores for spaces, TURN INCLUDED -- which matters,
        // because the piece-scrape fallback cannot see the turn (found 2026-08-14 when a
        // black-to-move custom start was captured as white-to-move and every scrape failed the
        // en-prise validator).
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

// chess.com /practice/custom ships the game's starting FEN as a URL parameter. Validate as hard
// as the lichess paths do -- a wrong start corrupts every scrape that follows -- and memoize on
// the query string, because this runs on every scrape.
let cc_practice_memo; // scoped to one DRILL, not one page load -- see the navigate hook below
let cc_practice_navigated = false;  // an SPA hop happened: the navigation-timing URL is stale now
let cc_practice_navFen = null;      // the fen the SPA hop's URL carried, if any
// chess.com never reloads the document between drills (SPA), so a memo scoped to the page load
// outlives the drill that produced it: /practice/custom?fen=B after ?fen=A kept answering A's
// start, and drill B's moves were replayed from drill A's position (audit finding #7, 2026-08-26).
// The Navigation API sees the SPA hop from the isolated world; the page's own replaceState strip
// (which removes the query right after load) arrives as a 'replace' and must NOT reset the memo
// that query just produced.
try {
    self.navigation?.addEventListener('navigate', (e) => {
        if (e.navigationType === 'replace') return;
        try {
            const u = new URL(e.destination.url);
            cc_practice_navigated = true;
            cc_practice_navFen = (u.searchParams.get('fen') || '').trim() || null;
            cc_practice_memo = undefined;   // re-resolve for the new drill
            cc_practice_asked = false;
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
            // the practice page strips its query with history.replaceState right after load, so by
            // scrape time location.search is EMPTY -- but the original URL survives in the
            // navigation timing entry (found 2026-08-14: the first version read location.search and
            // silently got nothing). After an SPA hop that entry describes the WRONG drill, so it
            // is only consulted for the original document; a hop's own fen was captured above.
            if (!/[?&]fen=/.test(search) && cc_practice_navFen) search = `?fen=${encodeURIComponent(cc_practice_navFen)}`;
            if (!/[?&]fen=/.test(search) && !cc_practice_navigated) {
                search = new URL(performance.getEntriesByType('navigation')[0].name).search;
            }
            const fen = (new URLSearchParams(search).get('fen') || '').trim();
            if (FEN_RE.test(fen)) { new Chess('chess', fen); cc_practice_memo = fenToPuzString(fen); }
        } catch (e) { /* no fen anywhere -> the page-object fallback below */ }
    }
    // NOTE this block sits BELOW the memo guard's scope on purpose: while the answer is still
    // null it must run on EVERY scrape, or a board-not-ready first answer could never retry
    // (the first cut early-returned on the null memo and the re-arm was dead code -- caught by
    // the ladder's branch test, not by the rig, whose board was always ready).
    // No fen in any URL: the drill was set up IN the page (the editor flow), reached by SPA
    // navigation, or the tab was reloaded after the page stripped its query -- all three leave
    // no fen anywhere a content script can see (found 2026-08-25: a drill built in the editor
    // showed "not detected" because the move list cannot replay from the standard start). The
    // page's own board object still knows: game.getHeaders().FEN carries the start at ANY point
    // mid-game, but it lives in the MAIN world, so the worker reads it with a one-shot injected
    // script. Async on purpose: this scrape returns "not detected" and the next poll gets the
    // memoized answer a beat later.
    if (cc_practice_memo === null && !cc_practice_asked) {
        cc_practice_asked = true;   // one request in flight; re-armed below unless it ANSWERED
        try {
            chrome.runtime.sendMessage({ccPracticeFen: true}, (res) => {
                const fen = (res && res.fen || '').trim();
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
    // STORM AND RACER HAVE NO CUSTOM START. They swap whole puzzle boards in with no move list, so
    // the piece-scrape fallback below filed the first puzzle's board as a "From Position" start under
    // /storm or /racer/<id> on every load. Nothing reads it there, but each one took a slot of the
    // 10-entry start LRU and pushed out a real From-Position game's start (audit 3.1.330 follow-up L1).
    if (site === 'lichess' && /^\/(storm|racer)(\/|$)/.test(location.pathname)) return;
    // Loaded mid-game (a refresh, or opening a game already in progress): the board no longer shows
    // the start, so ask the page for it. This is the only path that can recover a custom start after
    // move 0 -- without it the game is replayed from the standard position.
    if (getMoveRecords()?.length) {
        const fromPage = readInitialFenFromPage();
        if (fromPage && fromPage !== DEFAULT_POSITION && !readStartPos(startPosKey())) {
            console.log('Mephisto: recovered this game\'s custom start position from the page');
            writeStartPos(startPosKey(), {position: fromPage, timestamp: Date.now(), stated: true});
        }
        return;
    }
    // Move 0: cache the start position if it is non-standard.
    //
    // The page's initialFen carries the TURN, which a piece scrape cannot see: a From-Position
    // game where BLACK moves first was captured as white-to-move, and the off-by-a-tempo
    // reconstruction then failed the en-prise validator on every scrape -- the panel just said
    // "not detected" (found 2026-08-14 driving an engineered black-to-move start vs the AI).
    // So at move 0 the embedded FEN wins; the piece scrape stays the fallback for pages
    // without the data.
    const atStart = readInitialFenFromPage();
    if (site === 'lichess' && atStart && atStart !== DEFAULT_POSITION) {
        writeStartPos(startPosKey(), {position: atStart, timestamp: Date.now(), stated: true});   // stated: see statedStartOnBoard
        return;
    }
    let position;
    try {
        position = scrapePositionPuz();
    } catch (e) {
        // board still animating in; a failed scrape here would lose the custom start
        // position for the whole game, so retry until the pieces settle
        if (retries > 0) setTimeout(() => onPositionLoad(retries - 1), 300);
        return;
    }
    // only lichess has "From Position" games; caching elsewhere risks a wrong-turn/order
    // scrape of the standard start being mistaken for a custom position (see scrapePosition)
    if (site === 'lichess' && position !== DEFAULT_POSITION) {
        writeStartPos(startPosKey(), {position, timestamp: Date.now()});
    }
}

// Resolves with the time that ACTUALLY passed, not the time that was asked for. Those are the same
// number in a foreground tab and wildly different in a background one: Chrome clamps timers in a
// hidden tab to one per second, so `promiseTimeout(50)` really takes 1000ms. Callers that summed the
// requested delay to build a deadline were therefore out by 20x -- a "10 second" wait became 200 real
// seconds, long enough for the move watchdog (which does use real time) to tear the move down
// underneath them. That is why background play worked with DevTools open and not with it closed:
// DevTools disables the clamp, so the lie was true exactly while anyone was watching.
function promiseTimeout(time) {
    const started = Date.now();
    return new Promise((resolve) => {
        setTimeout(() => resolve(Date.now() - started), time);
    });
}

// CSS pixels -> the coordinates a click needs. The CDP path clicks in CSS pixels (identity). The
// Python backend moves the OS cursor, which lives in SCREEN pixels: board bounds are CSS, window
// position and size are screen, and at any zoom but 100% the two differ by the zoom factor -- which
// is why it missed at 125% or 80%. The factor is Chrome's own (tabs.getZoom via the worker), not a
// ratio of window sizes, which a docked DevTools panel would throw off. Refreshed on every resize,
// which a zoom change also fires.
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
// A BACKEND THAT IS NOT ANSWERING MUST NOT STOP THE GAME (GitHub issue 2). With the setting on and
// nothing on localhost:8080 every click rejected with "Failed to fetch" and the same move was retried
// every ~170 ms (62 times in 10 s in the report) until the clock ran out. The first refused click now
// moves play to the debugger clicker for BACKEND_RETRY_MS, so the retry lands, and the backend is
// asked again afterwards in case the script was started. Decided here because the coordinates are:
// screen pixels for the backend, viewport pixels for the debugger.
const BACKEND_RETRY_MS = 30000;
let backendDownUntil = 0;
// tabActive too: the backend moves the REAL mouse to screen pixels, so with Background Play in a
// hidden or unfocused tab it would click whatever window is on top there (audit 3.1.328 CLICK-1).
const useBackend = () => !!config.python_autoplay_backend && Date.now() >= backendDownUntil && tabActive();
function backendRefused(r) {
    if (r?.backendFailed) { backendDownUntil = Date.now() + BACKEND_RETRY_MS; throw new Error('backend click refused'); }
    // Chrome refused the debugger for this tab. The panel has said so; the throw ends the move here,
    // and `clickRefused` tells the automove's failed() not to re-push it (audit 3.1.330 SWALLOW-1).
    if (r?.clickRefused) { const e = new Error(`click refused: ${r.clickRefused}`); e.clickRefused = true; throw e; }
    return r;
}
// WINDOWS CLICKS IN PHYSICAL PIXELS. pyautogui calls SetProcessDPIAware() on import, so the clicker
// moves in physical pixels, while screenX, outerHeight and the page box here are DIPs. At 125% or 150%
// display scaling every click landed short, up and to the left of its square, answered OK (audit
// 3.1.330 BOUNDARY-4). devicePixelRatio is the OS scale times the page zoom. One factor for the whole
// point is exact when every display has the same scale; mixed scales across displays are not handled.
// macOS uses points on both sides; Linux is left as it was (not measured).
const BACKEND_PHYSICAL_PX = /^Win/.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '');
function toClickXY(x, y) {
    if (!useBackend()) return [x, y];
    refreshPageZoom();   // for the next click: a zoom set before the backend was switched on
    const topBarHeight = window.outerHeight - window.innerHeight * page_zoom;   // both in screen pixels
    const k = BACKEND_PHYSICAL_PX ? (window.devicePixelRatio || 1) / (page_zoom || 1) : 1;
    return [(window.screenX + x * page_zoom) * k, (window.screenY + topBarHeight + y * page_zoom) * k];
}

function getRandomSampledXY(bounds, range = 0.8) {
    const margin = (1 - range) / 2;
    // CENTER-WEIGHTED, not uniform: a human aims for the middle of the square and scatters softly
    // around it, so draw a triangular distribution peaking at the centre (average of two uniforms)
    // instead of spreading clicks flatly across the band. Still bounded to the central `range`
    // (default 80%), so a click can never land on an adjacent square.
    const centered = () => (Math.random() + Math.random()) / 2; // triangular in [0,1], peak at 0.5
    const x = bounds.x + (range * centered() + margin) * bounds.width;
    const y = bounds.y + (range * centered() + margin) * bounds.height;
    return toClickXY(x, y);
}

// Ask the panel to attach the debugger now. The FIRST click of a session is what raises Chrome's
// infobar, which shrinks the viewport and re-lays-out the board -- so the click that triggers it, and
// anything measured just before it, aims at stale geometry. Doing it up front, ahead of the think
// delay, means the bar is already up and settled by the time a single square is measured. No-op on
// every later move.
function warmClicker() {
    try { return Promise.resolve(sendToPanel({warm: true, backend: useBackend()})).catch(() => {}); }
    catch (e) { return Promise.resolve(); }   // orphaned content-script
}

// THE PANEL SITS OVER THE BOARD, AND AN OPEN ONE EATS THE CLICK. Minimising already sets
// pointer-events:none for exactly this reason ("it cannot sit over a destination square and eat the
// autoplay click") -- but an OPEN panel keeps pointer-events:auto, so any square underneath it is
// unreachable. The panel is a fixed box at the top right and the board's right-hand files run under
// it, which is why the moves that stalled were on the h-file (h4h8, g8h6) while everything on the
// left half played fine, and why tabbing away "fixes" it: a CDP click into a background tab is
// dispatched to the page rather than hit-tested against the panel on screen.
//
// So the box is made click-through for the moment the click is dispatched, and put back afterwards.
// Restored in a `finally` and guarded on its own state, so an exception mid-click can never leave
// the panel permanently unclickable.
//
// ONLY WHEN THE CLICK LANDS UNDER THE PANEL. It used to go click-through for EVERY click, for the
// whole cursor travel + round trip, and the user's own clicks on the panel in that window went to the
// page underneath -- onto ads, as reported on Windows ("won't let you drag or click"). Measured there
// in a 3+2 autoplay game: 25 stretches in 1.5 min, median 0.5 s, max 0.9 s, 15% of the time. A click
// the panel does not cover needs nothing. The python backend aims in SCREEN pixels, which cannot be
// compared with the panel's viewport box, so it keeps the blanket behaviour.
//
// A depth count, not a saved-and-restored value per call: two clicks in flight together (a premove
// and a move) captured each other's 'none' as the value to restore, and the later restore left the
// panel click-through for good. And a panel minimised mid-click stays click-through -- writing back
// 'auto' would leave an invisible panel eating clicks; one restored from minimised mid-click keeps
// the 'auto' the restore gave it.
function panelCoversPoint(wrap, points) {
    if (useBackend()) return true;
    const r = wrap.getBoundingClientRect();
    return points.some(([x, y]) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
}
let clickThroughDepth = 0, clickThroughSaved = null;
function withPanelClickThrough(fn, points = []) {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    if (!wrap || !panelCoversPoint(wrap, points)) return fn();
    const frame = wrap.querySelector('.mephisto-panel-box');
    if (clickThroughDepth++ === 0) {
        clickThroughSaved = {wrap, frame, wrapPE: wrap.style.pointerEvents, framePE: frame ? frame.style.pointerEvents : ''};
        wrap.style.pointerEvents = 'none';
        if (frame) frame.style.pointerEvents = 'none';
    }
    const restore = () => {
        if (--clickThroughDepth > 0) return;
        const s = clickThroughSaved;
        clickThroughSaved = null;
        try {
            if (!s || overlayEl(RESTORE_BADGE_ID)) return;   // minimised meanwhile: stays click-through
            if (s.wrap.style.pointerEvents !== 'none') return;   // restored from minimised meanwhile: theirs
            s.wrap.style.pointerEvents = s.wrapPE || '';
            // A saved 'none' is a drag or grip's own value, and its mouseup may already have passed.
            if (s.frame) s.frame.style.pointerEvents = s.framePE === 'none' ? 'auto' : s.framePE || '';
        } catch (e) { /* panel torn down mid-click */ }
    };
    let out;
    try { out = fn(); } catch (e) { restore(); throw e; }
    return Promise.resolve(out).then(
        (v) => { restore(); return v; },
        (e) => { restore(); throw e; });
}

function dispatchSimulateClick(x, y, travelMs = 0) {
    return withPanelClickThrough(() => dispatchSimulateClickInner(x, y, travelMs), [[x, y]]);
}

function dispatchSimulateClickInner(x, y, travelMs = 0) {
    try {
        // NO CURSOR TRAVEL IN A HIDDEN TAB, for two independent reasons.
        //
        // Practical: each step of the travel is its own awaited round-trip into the service worker,
        // and the background trace showed those costing seconds rather than milliseconds once the tab
        // is hidden -- 8 steps (travelMs 131) timed out at 3s while 3 steps (travelMs 44) returned in
        // 77ms. The move sequence awaits every one of them, and that is what wedges `moving` and
        // stops background play.
        //
        // And it is the more faithful behaviour anyway: the travel exists so a click looks like a
        // human reached for the square (audit M2). But a human who has tabbed away is not moving
        // their cursor over this board AT ALL -- synthesising a cursor path across a board nobody is
        // looking at is the anomaly, not the fix for one.
        if (document.hidden) travelMs = 0;
        // goes to the PANEL (it picks CDP vs the python backend), which is in our own realm when the
        // panel is in-page -- runtime.sendMessage would only reach the extension, never our sibling.
        // travelMs is how long the cursor should take travelling to (x, y) before the click (M2).
        bgLog('dispatching click', {x: Math.round(x), y: Math.round(y), travelMs});
        // A click that is dispatched but never returns, and one that returns and changes nothing, are
        // different failures; the log could not tell them apart.
        const clickStarted = Date.now();
        // sentAt is stamped HERE, not in the panel. The panel's own `sentAt` only ever measured the
        // panel->worker hop (it read 1-3ms while a click measured 1.6s), so the content->panel leg
        // and the panel's own queueing were the one part of the round trip nothing timed.
        return Promise.resolve(sendToPanel({click: true, x: x, y: y, travelMs, sentAt: Date.now(), backend: useBackend()}))
            .then((r) => { bgLog('click returned', {ms: Date.now() - clickStarted, r}); return backendRefused(r); })
            .catch((e) => { bgLog('click FAILED', {ms: Date.now() - clickStarted, e: String(e)}); throw e; });
    } catch (e) {
        // "Extension context invalidated" -- this content-script was orphaned by an extension reload
        // (a fresh one loads on the next page refresh). Swallow it like the other sendMessage sites.
    }
}

// Drag a piece from one square to another. Same transport as a click, one gesture instead of two.
// Through the same panel click-through as a click: a drag whose squares were under the panel landed
// on the panel and the piece never moved (live on lichess analysis: e2e4 under the panel NOT MOVED,
// the same drag with the panel elsewhere MOVED).
function dispatchSimulateDrag(x1, y1, x2, y2, travelMs = 0) {
    return withPanelClickThrough(() => dispatchSimulateDragInner(x1, y1, x2, y2, travelMs), [[x1, y1], [x2, y2]]);
}

function dispatchSimulateDragInner(x1, y1, x2, y2, travelMs = 0) {
    try {
        if (document.hidden) travelMs = 0; // same reasoning as dispatchSimulateClick
        bgLog('dispatching drag', {x1: Math.round(x1), y1: Math.round(y1),
                                   x2: Math.round(x2), y2: Math.round(y2), travelMs});
        const started = Date.now();
        return Promise.resolve(sendToPanel({drag: true, x1, y1, x2, y2, travelMs, backend: useBackend()}))
            .then((r) => { bgLog('drag returned', {ms: Date.now() - started, r}); return backendRefused(r); })
            .catch((e) => { bgLog('drag FAILED', {ms: Date.now() - started, e: String(e)}); throw e; });
    } catch (e) {
        // orphaned content-script (extension reloaded) -- swallowed like the click path
    }
}

// CRAZYHOUSE DROPS (`N@d5`). A drop has no from-square: the piece is carried from the pocket beside
// the board, which on lichess is a `.pocket` holding one `piece` per role with its count in data-nb.
// The one to carry from is the pocket lichess marks `usable`: the bottom one only while the board is
// not flipped. A flipped game draws your pocket on top, and an analysis board marks the side to move's
// wherever it sits, so a fixed `.pocket-bottom` dragged the opponent's piece (or reported none) there
// (audit 3.1.337 CONTENT3-3, from lichess's crazyView source; not yet checked on a live flipped page).
// A page with no `usable` mark keeps the bottom pocket. A trusted drag from it onto the square plays
// the drop (checked live on an analysis board: N@d5 registered). Other sites are not wired, and the move is handed back
// to you with a reason rather than clicked somewhere (3.1.321 audit: autoplay flagged with a drop owed).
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

// The rectangle a move is clicked into. Every site but one has a board ELEMENT to measure; ChessBase
// paints on a canvas and has none, which is why clicking never worked there -- the same blocker as
// the arrows, and the same answer: its own model says where the board is (see cbGeometry).
function clickableBoardBounds() {
    if (site === 'chessbase') {
        // Ask the probe first. Its rectangle is in VIEWPORT pixels, measured when it answered, and the
        // cached one is from the last scrape: a scroll during the think changes no DOM, so nothing
        // re-scraped, and the late re-measure in performSimulatedMoveClicks aimed the drag where the
        // board was before the scroll (300 px = 3.66 squares). The query is answered synchronously,
        // so the next line reads a live rectangle like every other site's getBoundingClientRect
        // (audit 3.1.331 CBPROBE-1).
        cbQuery();
        const g = cbGeometry();
        return g ? new DOMRect(g.x, g.y, g.size, g.size) : null;
    }
    const board = getBoard();
    return board ? board.getBoundingClientRect() : null;
}

// The last move's intent, recorded in the terms the failure is argued in: the move that was asked
// for, and the squares the clicks were actually pointed at. If those two disagree the fault is in
// the coordinates; if they agree and the board still shows something else, the fault is upstream in
// the answer. Diagnostics-only -- nothing reads this to decide anything.
let lastAimed = null;
// The reference for the move currently in flight, so the check can be repeated at the moment the
// clicks actually happen rather than only when the move arrived.
let pendingForPush = null;
let pendingManual = false;   // this move was asked for by hand, so Autoplay being off does not stop it
// A superseded move's from-click can leave its piece selected. If the real move starts on that
// square its first click deselects, the to-click does nothing, and the move costs the 1.5 s verify
// wait, which matters in bullet. Only lichess shows the selection in the DOM, so only there is a
// lead click known to be needed; on a board with nothing selected it would cause what it prevents.
let halfClicked = null;
// The from-click of the session in flight, settled (never rejected) once it lands or fails, so a
// superseding move can wait for it before deciding its lead click (audit 3.1.330 CLICKA-5).
let fromClickInFlight = null;
function leftSelected(move) {
    const sq = halfClicked;
    halfClicked = null;
    return sq && sq === move.substring(0, 2) && site === 'lichess' && document.querySelector('cg-board square.selected') ? sq : null;
}
// STEPPED BACK THROUGH A LIVE CHESS.COM GAME. The move list marks the viewed move with a `.selected`
// child, so on a public game page (measured 2026-11-02) the scrape still reads to the end and the
// analysis stays on the live position, but the board shows history and a click lands on that. The
// move waits for the user to come back. Bounded, because the site's response to a click there was
// not determinable and a wrong reading of this DOM must cost seconds, not the game.
const HISTORY_HOLD_MS = 5000;
function chesscomViewingHistory() {
    if (site !== 'chesscom' || isChesscomVariants() || !CC_GAME_PATH.test(location.pathname)) return false;
    const moves = getMoveRecords(), sel = getSelectedMoveRecord();
    const last = moves?.[moves.length - 1];
    return !!sel && !!last && last !== sel && !last.contains?.(sel);
}

// What the arrival checks ruled on can change during a think of several seconds, so the last moment
// before the clicks asks again: the pushed config already holds the new Autoplay value, and tabbing
// away would otherwise land a trusted click in a hidden tab (PAGE-5).
function moveHeldBack() {
    if (!config.autoplay && !pendingManual) return 'autoplay';
    if (!config.background_play && !tabActive()) return 'hidden';
    // A FINISHED chess.com game is review, not play. Since 3.1.329 SCRAPE-3 the scrape follows the
    // viewed move there, so a stepped-back position with our side to move was analysed and, once the
    // 5 s history hold ran out, Autoplay clicked a move onto the finished game's board (audit 3.1.330
    // SCRAPEA-1). The same positive-evidence test as the scrape; a move asked for by hand still goes.
    if (!pendingManual && site === 'chesscom' && !isChesscomVariants() && CC_GAME_PATH.test(location.pathname)
        && chesscomGameOver()) return 'over';
    return null;
}

// THE THINK ENDS THE MOMENT THE BOARD MOVES ON. The think delay used to be a plain timer, and the
// position guard only looked again once it ran out -- while `moving` turned every push in between into
// a display-only one. So in bullet, a move that landed during a Humanize think left the panel blind
// for the REST of that think, and then it dropped the move it had been waiting to play: measured on
// lichess at 1+0 with 20 plies fired 300 ms apart, the final position reached the panel 2,750 ms
// after the last move. Now any new board reading wakes the wait, the same guard the clicks use is
// asked at once, and a board that really moved on drops the stale move right away. A reading that
// still matches (a repaint, a torn read) goes back to sleep for what is left, so this never turns a
// think into an instant move.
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

// THE HAND MOVES WHILE IT THINKS, BUT ONLY ON A LONG THINK. Humanize sent nothing between moves:
// the cursor sat where the last click left it for the whole think. A recorded hand (two 1+0 games on
// test/record-cursor.html, 28.11.2026, 73 moves) does the same on short thinks and not on long ones:
//   think under 300 ms   41 moves, 0 with any motion
//   300-700 ms           20 moves, 1
//   700-1000 ms           2 moves, 1
//   over 1 s             10 moves, 7 (one run each, once two), path 64-361 px, median 153 px
// So a think of DRIFT_MIN_THINK_MS or more drifts with DRIFT_P (8 of the 12 at 700 ms+), as one run.
// The run's path is lognormal around 136 px (median of the 8 runs, log-sd 0.6) on that recording's
// 60 px squares, so it is kept in squares and scales with the board. Its speed is the runs' median,
// ~180 px/s (3 squares a second, log-sd 0.35). Where in the think it falls was not recorded (the
// summary has no timestamps inside a think), so it starts uniformly between two DRIFT_REST_MS rests,
// the gap the recorder counts as stillness, which keeps the final approach a separate motion as it
// was in every recorded think. Deliberate simplification: one run per think (the hand did two once,
// on a 3.3 s think); a second run waits for a longer recording.
const THINK_DRIFT = true;
const DRIFT_MIN_THINK_MS = 700, DRIFT_P = 0.67;
const DRIFT_SQ_MED = 2.27, DRIFT_SQ_LOG_SD = 0.6, DRIFT_SQ_MIN = 0.8, DRIFT_SQ_MAX = 6.5;
const DRIFT_SPEED_SQ_S = 3.0, DRIFT_SPEED_LOG_SD = 0.35;
const DRIFT_REST_MS = 300, DRIFT_MIN_RUN_MS = 150;
// A leg is one cdpMove, whose waypoints are capped at 40: past ~600 ms a single leg would thin out to
// a sparser stream than the approach paths send, so a long run is cut into several legs.
const DRIFT_LEG_MS = 600;

// Pure. The drift for a think of `thinkMs`, or null for none: when it starts (ms into the think) and
// its legs, each a displacement in SQUARES and a duration in ms.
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
    // A run cut short by the think covers less ground at the drawn speed. Squeezing the whole path into
    // the shorter time flicked it at up to 5x the recorded speed (a median path in a 750 ms think:
    // 15 sq/s against the hand's 3), which is a reach, not a drift.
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
            Promise.resolve(sendToPanel({hover: true,
                legs: plan.legs.map(l => ({dx: l.dx * sq, dy: l.dy * sq, ms: l.ms})),
                // kept inside the board, half a square in: a hand over its own board, not over the panel
                rect: {x: board.x + sq / 2, y: board.y + sq / 2, w: board.width - sq, h: board.height - sq}}))
                .catch(() => {});
        } catch (e) { /* orphaned content script: nothing to drift */ }
    }, plan.startMs);
    return () => clearTimeout(timer);
}

function simulateMove(move, deselect, think = null, sessionGen = undefined) {
    const isDrop = DROP_RE.test(move ?? '');
    if (!isDrop && !UCI_RE.test(move ?? '')) {
        console.warn(`Mephisto: refusing to play invalid move '${move}'`); // e.g. '(none)'
        return Promise.resolve(false);
    }
    // false, not undefined, on every refusal here: simulateMoveVerified only skips its verify, two
    // retries and the give-up re-push on `=== false`, so a refused drop was asked for again every few
    // seconds with its notice repeated three times a cycle (audit 3.1.328 CLICK-4).
    if (isDrop && site !== 'lichess') {
        dropMove(`The best move is a drop (${move}). Autoplay places pocket pieces on lichess only: play it yourself.`,
            'DROPPED: a drop on a site without pocket support', {move, site});
        return Promise.resolve(false);
    }
    let boardBounds = clickableBoardBounds();
    if (!boardBounds) {
        console.warn('Mephisto: no board to click on');
        return Promise.resolve(false);
    }
    const orientation = getOrientation();

    // MEASURE LATE, NOT EARLY. The geometry above is read the moment the move is requested, but the
    // first click does not happen until the THINK delay has elapsed -- 0 by default, seconds under
    // Humanize or Clock Mode. Anything that reflows the page in that window (a board
    // resize, the left nav expanding, a late-loading panel beside the board, a window resize) leaves
    // every coordinate here pointing at where the board USED to be, and the clicks land off-square.
    // A horizontal shift is worst on the a-file: one square of drift there falls off the board
    // entirely, while the same drift anywhere else merely hits the neighbouring square.
    // Re-reading costs one getBoundingClientRect immediately before the clicks, which is nothing
    // beside the click round-trips that follow it.
    // THE RECTANGLE ONLY, DELIBERATELY NOT THE ORIENTATION. Where the board IS can change under us
    // and re-reading it is strictly better. Which way it FACES is different: this move was chosen
    // for the position that was scraped when the move was requested, so the orientation that turns
    // it into coordinates has to be that same reading. Re-reading it here would let a board caught
    // mid-flip (the next puzzle loading) mirror a move belonging to the previous one -- and a move
    // played into a board that has moved on is cancelled a layer up anyway, by the position guard
    // in maybe_play_puzzle_move / simulateMoveVerified.
    function refreshBoardGeometry() {
        const fresh = clickableBoardBounds();
        if (fresh && fresh.width > 0) boardBounds = fresh;
    }

    function getBoundsFromCoords(coords) {
        const squareSide = boardBounds.width / 8;
        const [xIdx, yIdx] = (orientation === 'white')
            ? [coords[0].charCodeAt(0) - 'a'.charCodeAt(0), 8 - parseInt(coords[1])]
            : ['h'.charCodeAt(0) - coords[0].charCodeAt(0), parseInt(coords[1]) - 1];
        return new DOMRect(boardBounds.x + xIdx * squareSide, boardBounds.y + yIdx * squareSide, squareSide, squareSide);
    }

    function getThinkTime() {
        // an explicit per-move think (humanize / clock mode, computed in the popup) overrides the
        // static configured delay
        if (think != null) return think;
        // the timing the popup sent carries the variance; a config without one draws up to the time
        // itself, as the popup's fresh_timing does (the Variance settings were folded into the times)
        return config.think_time + Math.random() * (config.think_variance ?? config.think_time);
    }

    function getMoveTime() {
        return config.move_time + Math.random() * (config.move_variance ?? config.move_time);
    }

    async function performSimulatedMoveClicks(approachMs, travelMs, total) {
        await warmClicker();
        // The think delay is over and the infobar (if any) has settled: this is the last moment
        // before a coordinate is used, so it is the right one to measure at.
        // SUPERSEDED SESSIONS STOP HERE. When a real move supersedes an in-flight blind premove,
        // beginMoving bumps moveGen for the new session -- but nothing used to stop the OLD
        // session's remaining clicks, which then interleaved with the new session's on the live
        // board (audit finding #1, 2026-08-26). Worse, the old session's board check below reads
        // the module-level pendingForPush that the NEW message just overwrote (#2), so a stale
        // click could pass a check that should have aborted it. One generation compare closes both:
        // a session that is no longer the current one clicks nothing, ever.
        if (sessionGen !== undefined && sessionGen !== moveGen) {
            bgLog('superseded mid-think: clicks abandoned', {move, sessionGen, moveGen});
            lastAimed = `${move}->NOT CLICKED (superseded by a newer move session)`;
            return false;
        }
        refreshBoardGeometry();
        // AND THE POSITION IS CHECKED AGAIN, HERE, for the same reason the rectangle is measured
        // here. The check on arrival happens BEFORE the think delay -- 0 by default, seconds
        // under Humanize or Clock Mode -- and on a page that advances itself (Auto-Next on rated
        // puzzles fires constantly) the board can move on inside that window. The move then lands in
        // a position it was never computed for, which is a correct answer to a board nobody is
        // looking at any more: measured as g1g2, right for the endgame it was found in, played into
        // an unrelated middlegame. Checking on arrival alone can only catch a board that had ALREADY
        // moved on; this catches the one that moves on while we wait.
        if (!is4PC() && pendingForPush && !boardStillMatchesAnalysis(pendingForPush)) {
            dropMove('The board moved on while it was thinking - re-analysing.',
                'DROPPED: board moved on during the think delay');
            mismatchAborts++;
            lastAimed = `${move}->NOT CLICKED (board moved on during the think)`;
            // Same recovery as the arrival-time drop: clear both dedupes and re-push, or the panel
            // sits on a position it has already analysed and nothing follows the refusal.
            lastPushKey = lastDisplayKey = null;
            resumePush = true;
            pushWhenSettled();
            return false;
        }
        const held = moveHeldBack();
        if (held) {
            bgLog('DROPPED after the think', {move, held});
            lastAimed = `${move}->NOT CLICKED (${held === 'hidden' ? 'tab went inactive' : held === 'over' ? 'the game is over' : 'Autoplay switched off'} during the think)`;
            if (held === 'hidden') deferredWhileHidden = true;   // resumeIfDeferred re-issues it on return
            return false;
        }
        // Record the intent, in squares, from the geometry these clicks are about to use. Read back
        // through the SAME rect and orientation, so `aimed` is what the pixels mean -- if it does not
        // read back as the move that was asked for, the coordinates are the fault.
        try {
            const backRead = (rect) => {
                const s = boardBounds.width / 8;
                const col = Math.floor((rect.x + rect.width / 2 - boardBounds.x) / s);
                const row = Math.floor((rect.y + rect.height / 2 - boardBounds.y) / s);
                if (col < 0 || col > 7 || row < 0 || row > 7) return 'OFF-BOARD';
                return (orientation === 'white')
                    ? String.fromCharCode(97 + col) + (8 - row)
                    : String.fromCharCode(104 - col) + (row + 1);
            };
            lastAimed = isDrop ? `${move}->pocket ${backRead(getBoundsFromCoords(move.substring(2, 4)))} (${orientation})`
                      : `${move}->${backRead(getBoundsFromCoords(move.substring(0, 2)))}`
                      + `${backRead(getBoundsFromCoords(move.substring(2, 4)))}`
                      + ` (${orientation}, board ${Math.round(boardBounds.x)},${Math.round(boardBounds.y)}`
                      + ` ${Math.round(boardBounds.width)}px)`;
        } catch (e) { lastAimed = `${move}->read-back threw`; }
        // Clear a stale selection (a piece left selected by a prior failed click would be DESELECTED
        // by our from-click, making the move a no-op). `deselect` is an empty square the moving piece
        // can't reach, so clicking it only ever deselects -- never moves anything. ONLY on a RETRY:
        // simulateMoveVerified passes deselect=null on the first attempt (a bare from->to). Retries
        // are rare, so its short lead click sits OUTSIDE the move_time budget on purpose.
        // THE FIRST ATTEMPT DECIDES ITS LEAD CLICK HERE, after the think, not on arrival: a superseded
        // premove whose from-click was still in flight when the real move arrived set halfClicked only
        // after the arrival read, so the real from-click deselected that piece and the move cost the
        // 1.5 s verify wait anyway (audit 3.1.330 CLICKA-5). Wait (bounded) for that click to land first.
        // null only: a premove sequence or a pv passes `false`, which has never taken a lead click.
        if (deselect == null) {
            if (fromClickInFlight) await Promise.race([fromClickInFlight, promiseTimeout(1500)]);
            if (sessionGen !== undefined && sessionGen !== moveGen) return false;
            deselect = leftSelected(move);
        }
        if (/^[a-h][1-8]$/.test(deselect ?? '')) {
            await simulateClickSquare(getBoundsFromCoords(deselect), 0.8, 80);
            await promiseTimeout(40 + Math.random() * 90);
            if (sessionGen !== undefined && sessionGen !== moveGen) return false;  // superseded during the lead click
        }
        // Two clicks: piece then target. Both are awaited, and each is a real cursor path -- so the
        // wall-clock IS approachMs + travelMs, spent as motion (M2). The caller splits the total
        // move_time budget between them (default 25% / 75%).
        // DRAG, either because you asked for it or because the board demands it. Chess.com's variants
        // boards play a quiet move from two clicks but do NOT play a CAPTURE -- the piece has to be
        // carried onto the one it takes -- so they drag whatever the setting says. Everywhere else it
        // is opt-in (Settings -> General -> Drag Pieces) and off by default, because two clicks is
        // what every other board has always taken. Quiet moves accept a drag too, so this needs no
        // guess about which moves capture.
        //
        // A DRAG NEVER SNAPS (user call 2026-08-09). The held motion IS what a drop handler reads,
        // so below DRAG_MIN_MS the opt-in toggle goes INERT and the move falls back to the two
        // clicks, which work everywhere the toggle is optional. The variants board cannot fall
        // back -- a capture is not playable there any other way -- so a short Move Time is FLOORED
        // to DRAG_MIN_MS instead of honoured.
        const started = Date.now();
        if (isDrop) {
            // Measured now, like the board: the pocket sits beside it and moves with it.
            const pocket = pocketPieceBounds(move[0]);
            if (!pocket) {
                dropMove(`The best move is a drop (${move}), but that piece is not in your pocket on the page: play it yourself.`,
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
        // Gated on the SETTING, not this move's randomized total: with Move Variance a total-based
        // gate would flip a game between drags and clicks move by move. Nor on config.move_time,
        // which the automove overwrote with this move's clock-paced value: a 300 ms setting is paced
        // to 233 ms on a 2 s budget and to 200 ms in time trouble, so a game turned to clicks as the
        // clock ran down (audit 3.1.335 CONTENT2-1).
        // ChessBase demands it too: its board sets singleClickDisabled, so two clicks select the
        // piece and then do nothing (3.1.321 audit F16). Its model says so (cbGeometry().dragOnly).
        const mustDrag = isChesscomVariants() || (site === 'chessbase' && !!cbGeometry()?.dragOnly);
        if (mustDrag || (config.drag_moves && (config.move_time_setting ?? config.move_time) >= DRAG_MIN_MS)) {
            // Floored for the opt-in toggle too: the gate passes on the setting, but the clock can pace
            // this move under DRAG_MIN_MS, and a drag is never allowed to snap (see above).
            const dragMs = Math.max(approachMs + travelMs, DRAG_MIN_MS);
            await simulateDragSquares(getBoundsFromCoords(move.substring(0, 2)),
                                      getBoundsFromCoords(move.substring(2)), 0.8, dragMs);
            // The gesture is the budget here; top up only if it came home early.
            const dueDrag = dragMs - (Date.now() - started);
            if (dueDrag > 0) await promiseTimeout(dueDrag);
            return;
        }
        // Below CURSOR_PATH_MIN_MS there is no path at all -- see the constant. The BUDGET is
        // unaffected: it is paid below, on this page's clock.
        const pathA = cursorPathFor(total, approachMs), pathB = cursorPathFor(total, travelMs);
        // MOVE TIME IS A DEADLINE, measured here on the page's own clock. Whatever the clicks
        // actually cost, the gap between them is the budget you asked for -- if the first click ran
        // over, the second fires at once instead of adding its share on top. Set 125ms and the first
        // click to the second is 125ms, cursor travel included, which is the whole point of the
        // setting. Without this a busy worker turned a 125ms move into three seconds.
        //
        // The clock lives HERE and not in the worker deliberately. The page's renderer is scheduled
        // as user-interactive; the extension's service worker is not, and under load it stops
        // resuming between awaits (measured: workerMs 1466 with only 132ms of it inside
        // chrome.debugger). A deadline kept on this side survives that; one kept there does not.
        let fromDone;
        const fromFlight = fromClickInFlight = new Promise(r => { fromDone = r; });
        try {
            await simulateClickSquare(getBoundsFromCoords(move.substring(0, 2)), 0.8, pathA);
            // Recorded the moment the from-click lands, not when this session finds it was superseded:
            // a superseding move reads it before this session resumes from the await below, so a flag
            // set on discovery was always read as empty (audit 3.1.328 CLICK-2).
            halfClicked = move.substring(0, 2);
        } finally {
            fromDone();
            if (fromClickInFlight === fromFlight) fromClickInFlight = null;
        }
        const dueSecond = approachMs - (Date.now() - started);
        if (dueSecond > 0) await promiseTimeout(dueSecond);
        // the pause between the clicks is the widest window for a supersede -- check again
        if (sessionGen !== undefined && sessionGen !== moveGen) {
            lastAimed = `${move}->HALF-CLICKED then superseded (from-click only)`;
            return false;
        }
        await simulateClickSquare(getBoundsFromCoords(move.substring(2)), 0.8, pathB);
        if (halfClicked === move.substring(0, 2)) halfClicked = null;   // both clicks landed
        const dueEnd = (approachMs + travelMs) - (Date.now() - started);
        if (dueEnd > 0) await promiseTimeout(dueEnd);
    }

    // FITTS'S LAW: a move's duration depends on how far the hand travels and how big the target is.
    // MT = a + b*log2(D/W + 1) (Shannon form). Only the SHAPE matters here -- a and b are
    // per-person constants nobody has measured for this user -- so the law is used as a RATIO
    // against a reference move rather than as an absolute time.
    //
    // WHAT THIS CHANGES ABOUT THE MOVE TIME SETTING, said plainly: it was a guaranteed total (v3.1.90
    // -- "whatever number you set is what a move takes"). It is now the time for a REFERENCE move of
    // three squares, and short moves come in under it while long ones go over. Measured before this:
    // a 57px move and an 894px move took the same time to within 8%, which is not a hand -- it is
    // the one regularity no amount of prettier curve fixes.
    //
    // Clamped either side: without a floor a one-square shuffle would click almost instantly, and
    // without a ceiling a corner-to-corner move on a huge board would crawl. The clamp is what keeps
    // the setting recognisable as the number the user typed.
    const FITTS_REF_ID = 2;          // log2(3 + 1): a three-square move, the reference
    const FITTS_MIN = 0.6, FITTS_MAX = 1.6;
    function fittsId(distPx, widthPx) {
        return Math.log2(Math.max(distPx, 0) / Math.max(widthPx, 1) + 1);
    }
    function fittsScale(fromSq, toSq) {
        try {
            const a = getBoundsFromCoords(fromSq), b2 = getBoundsFromCoords(toSq);
            const d = Math.hypot((b2.x - a.x), (b2.y - a.y));
            const w = Math.max(1, boardBounds.width / 8);
            const id = fittsId(d, w);
            return Math.max(FITTS_MIN, Math.min(FITTS_MAX, id / FITTS_REF_ID));
        } catch (e) { return 1; }   // no geometry -> the setting behaves exactly as it always did
    }

    // move_time (+ variance) is the budget for the click sequence, scaled by the move's own
    // difficulty (see FITTS above). On a normal move: piece (25%) + target (75%). On a promotion:
    // piece (20%) + target (55%) + promo picker (25%). Think time stays a separate slider (that's
    // the pause BEFORE the move; this budget is the physical act of playing it).
    async function waitOutHistoryView() {
        const until = Date.now() + HISTORY_HOLD_MS;
        while (chesscomViewingHistory() && Date.now() < until) {
            if (sessionGen !== undefined && sessionGen !== moveGen) return;
            await promiseTimeout(100);
        }
    }

    async function waitOutThink(ms) {
        const until = Date.now() + ms;
        // only a think the panel drew for this move (think != null): the configured static delay is
        // not Humanize's, and a premove's 0 never reaches DRIFT_MIN_THINK_MS
        const cancelDrift = think != null ? armThinkDrift(ms, boardBounds) : () => {};
        while (await thinkWait(until - Date.now())) {
            if (sessionGen !== undefined && sessionGen !== moveGen) return cancelDrift();           // superseded: stop now
            if (!is4PC() && pendingForPush && !boardStillMatchesAnalysis(pendingForPush)) return cancelDrift(); // moved on
        }
    }

    async function performSimulatedMoveSequence() {
        await waitOutThink(getThinkTime());
        await waitOutHistoryView();
        const total = getMoveTime() * (isDrop ? 1 : fittsScale(move.substring(0, 2), move.substring(2, 4)));
        // false = nothing landed: no picker to wait for, nothing to verify (see simulateMoveVerified)
        if (move[4]) {
            if (await performSimulatedMoveClicks(total * 0.20, total * 0.55, total) === false) return false;
            if (sessionGen !== undefined && sessionGen !== moveGen) return false;   // the picker may be the newer session's
            await simulatePromotionClicks(move[4], total * 0.25);
        } else {
            return performSimulatedMoveClicks(total * 0.25, total * 0.75, total);
        }
    }

    return performSimulatedMoveSequence();
}

// Autoplay clicks can silently fail (a mis-timed click during a board animation, a click landing
// a hair off after a resize, a promotion race). Play the move, then CONFIRM it registered by
// checking the move list actually grew; if not, retry. The move-count check is safe from
// double-moving: if a move was played (count went up) we treat it as success even if the
// opponent has already replied, so we never re-fire a move into a changed position.
async function simulateMoveVerified(move, deselect, verify, think = null, retries = 2, before = null,
                                    sessionGen = undefined) {
    if (!DROP_RE.test(move ?? '') && !UCI_RE.test(move ?? '')) {
        return simulateMove(move, deselect); // invalid -> simulateMove logs + no-ops
    }
    // Human moves are a bare from->to. The `deselect` lead-click only exists to recover from a stale
    // selection -- which is precisely what makes an attempt FAIL -- so spend it only on a retry, not
    // on every move (see performSimulatedMoveClicks). `before !== null` == we're in the retry
    // recursion, since the first call always enters with the default null.
    // The first attempt's lead click is decided at click time (see performSimulatedMoveClicks).
    const ds = (before !== null) ? deselect : null;
    // A BLIND premove (verify=false) is clicked while it is NOT our turn: the site queues it and it
    // won't appear in the move list until the opponent moves. Verifying/retrying it would re-click
    // and clobber the queued premove -- so only verify real moves played on our own turn. The popup
    // decides this from the position's side-to-move and passes it in (see request_automove). It is a
    // single attempt; its lead click, like the first attempt of a real move, is decided at click time
    // (see performSimulatedMoveClicks).
    if (!verify) return simulateMove(move, ds, think, sessionGen);
    // Capture the move count ONCE, before the FIRST attempt. Re-reading it on each retry breaks the
    // check: chess.com's move list can update later than a fixed wait (board animation), so a move
    // that DID land shows up only after we'd have re-read `before` as the already-grown count -- the
    // retry then replays into a changed board and still reports "failed". Compare against the
    // original count throughout, and POLL for it to grow instead of a single snapshot.
    // ChessBase and BlitzTactics have no move list, so the count never grew: every move there ran the
    // whole failed path, and a wrong move the site took back was replayed. Those compare the board.
    const noList = getMoveRecords() === undefined;
    const progress = () => noList ? tryScrapePosition() : (getMoveRecords()?.length ?? 0);
    const landed = () => { const now = progress(); return noList ? now !== 'no' && now !== before : now > before; };
    if (before === null) before = progress();
    // A move that was dropped or superseded clicked nothing, so there is nothing to verify: waiting
    // kept `moving` set for up to 4.5 s after the panel was told it was re-analysing, and pushes are
    // display-only until it clears (PAGE-16).
    if (await simulateMove(move, ds, think, sessionGen) === false) return;
    // Real elapsed time, not a count of intended steps -- see promiseTimeout. Under a background
    // tab's 1s timer clamp the step-counting version polled for 30 real seconds, not 1.5.
    for (const deadline = Date.now() + 1500; Date.now() < deadline; ) { // poll up to 1.5s
        await promiseTimeout(50);
        if (landed()) return; // a move was played -> success
    }
    if (retries > 0) {
        console.warn(`Mephisto: move '${move}' did not register, retrying (${retries} left)`);
        // think=0: the "thinking" already happened on the first attempt; a retry is just re-clicking
        return simulateMoveVerified(move, deselect, verify, 0, retries - 1, before, sessionGen);
    }
    console.warn(`Mephisto: move '${move}' failed to register after retries`);
    // Giving up used to be a DEAD END. The board is unchanged, so the next scrape produces the same
    // key as the last push -- lastPushKey swallows it here, and even if it got through, the popup's
    // own `last_eval.fen !== fen` guard swallows it there. Nothing re-analysed and nothing re-tried:
    // the panel simply sat on a position it had already answered, with the answer unplayed. Clear
    // both dedupes the way the mismatch abort does, so the position is pushed again as a resume.
    lastPushKey = lastDisplayKey = null;
    resumePush = true;
    schedulePush();
}

// Double premove: click each of our forced moves from->to back-to-back, no verify and no waiting for
// the opponent (a queued premove won't appear in the move list until they move). chess.com renders a
// premoved piece at its destination, so the second click lands on the right square. The popup only
// sends this when the whole 2-ply line is forced, so neither click can misfire.
async function simulatePremoveSequence(moves, sessionGen = undefined) {
    for (const move of moves) {
        // a real move superseding this blind session bumps moveGen; the remaining premove clicks
        // belong to a position the opponent has already decided against -- stop, do not fire them
        if (sessionGen !== undefined && sessionGen !== moveGen) {
            bgLog('premove sequence superseded: remaining clicks abandoned', {left: moves.length});
            return;
        }
        await simulateMove(move, false, null, sessionGen);
    }
}

function simulatePvMoves(pv, sessionGen = undefined) {
    // clickableBoardBounds, not getBoard: ChessBase paints on a canvas and has no board ELEMENT, so
    // getBoard() is null there and every Puzzle Mode move (sent as a one-move line) was dropped here
    // without a word -- the board read, the answer found, nothing clicked (3.1.321 audit F16).
    // simulateMove already aims through clickableBoardBounds, which knows the ChessBase geometry.
    if (!clickableBoardBounds()) {
        bgLog('DROPPED: no board to click on', {site});
        return Promise.resolve(); // nothing to click on; the panel's retry re-asks
    }

    function deriveLastMove() {
        function deriveCoords(square) {
            if (!square) return 'no';
            // Measured per read, never once for the whole line: the first click of a session raises
            // the debugger infobar and reflows the board (the case simulateMove4PC.rectOf was fixed
            // for), so a rectangle hoisted above the sequence misnamed every highlight after our
            // first move, confirmResponse returned false and the line was silently abandoned.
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
            // fixed 50ms cadence: this used to piggyback on the panel's poll interval back when that
            // was a 10ms setting; the poll is now a fixed 1 s fallback and would make puzzle
            // replies crawl (highlight checks are two getBoundingClientRect calls -- cheap).
            runtime += await promiseTimeout(50);
            try {
                const observedLastMove = deriveLastMove();
                if (observedLastMove !== lastMove) {
                    return observedLastMove === move;
                }
            } catch (error) {
                // retry on failure
            }
        }
        return false;
    }

    async function performSimulatedPvMoveSequence() {
        for (let i = 0; i < pv.length; i++) {
            // A newer move session owns the board now (C2): the rest of this line belongs to a
            // position that has moved on. simulateMove checks the same generation at its own
            // click boundaries, so the ply being clicked cannot outlive a supersede either.
            if (sessionGen !== undefined && sessionGen !== moveGen) {
                bgLog('puzzle line superseded: remaining plies abandoned', {left: pv.length - i});
                return;
            }
            const lastMove = pv[i - 1];
            const move = pv[i];
            if (i % 2 === 0) { // even index -> my move
                await simulateMove(move, false, null, sessionGen);
            } else { // odd index -> their move
                if (!await confirmResponse(move, lastMove)) return;
            }
        }
    }

    return performSimulatedPvMoveSequence();
}

// A move time under this gets NO cursor path: press and release on the two squares, nothing between.
//
// The path is 3-40 awaited round trips per click through the service worker, and each await is a
// chance for that worker to be descheduled -- it does not get the tab renderer's user-interactive
// priority, and with a NATIVE engine it is also relaying a frame per search depth. Measured under
// load: a click reported workerMs 1466 of which only 132ms was inside chrome.debugger, and 12
// dispatches per move turned that into whole seconds. WASM never showed it because an idle worker
// resumes instantly.
//
// 200ms is where the path stops fitting: a dispatch costs ~20ms, and the floor of 3 steps per click
// is 12 dispatches for a two-click move, so ~250ms of unavoidable motion. Asking for less than that
// was never honoured anyway -- pacing can wait, it cannot make a round trip cheaper.
// NOT zero. A press whose point the cursor was never at is the giveaway the path exists to avoid
// (M2) -- so a short move still sends ONE mouseMoved, which is one round trip instead of five to
// forty-two. Zero stays reserved for a HIDDEN tab, where a real cursor is not over the board either
// and drawing one is itself the anomaly; dispatchSimulateClick still overrides this to 0 there.
// 8ms is one step at the path's own ~16ms-per-step rate.
const CURSOR_SNAP_MS = 8;
const CURSOR_PATH_MIN_MS = 200;
const cursorPathFor = (total, slice) =>
    (Number.isFinite(total) && total < CURSOR_PATH_MIN_MS) ? CURSOR_SNAP_MS : slice;
// A drag below this is not played as a drag (user call 2026-08-09). Where dragging is optional the
// toggle goes inert and the two clicks play instead; where the board demands it (chess.com
// variants) the gesture is floored to this, because a snapped drag is exactly the shape that
// dropped captures silently in 3.1.221.
const DRAG_MIN_MS = 250;
// A promotion picker click always gets a real cursor path and at least this much time, on TOP of
// the configured Move Time if need be (user call 2026-08-09: promotions may run over). Only the
// picker leg is floored -- the two board clicks keep the configured budget.
const PROMO_MIN_MS = 200;

async function simulatePromotionClicks(promotion, travelMs = 250) {
    // taketaketake has no DOM picker (canvas app; it auto-queens) -- don't poll, just skip.
    if (site === 'taketaketake') return;
    // The promotion picker renders a frame or two AFTER the to-click lands, and on a slow render it
    // isn't in the DOM when we first look. Checking once (the old behaviour) meant we'd skip the
    // promo click on those, leaving the pawn stuck on the 8th rank with the dialog open -- the
    // intermittent "promotion sometimes fails" on lichess. Poll up to ~1.5s for the picker instead.
    // ON SCREEN, not merely in the DOM. BlitzTactics mounts its picker at page load at 0x0 and only
    // fills it in when a promotion is due, so the first look found its (sizeless) queen at once and
    // clicked the page's top-left corner: every speedrun stopped at its first promotion, f8=Q, in
    // 3.1.321 and before. A choice counts once it has a size.
    const onScreen = (el) => { const r = el?.getBoundingClientRect?.(); return r && r.width > 0 && r.height > 0 ? el : undefined; };
    let promotionChoice = onScreen(getPromotionSelection(promotion));
    for (const deadline = Date.now() + 1500; !promotionChoice && Date.now() < deadline; ) {
        await promiseTimeout(40);
        promotionChoice = onScreen(getPromotionSelection(promotion));
    }
    if (promotionChoice) {
        // The picker click never snaps: it gets a real cursor path over at least PROMO_MIN_MS,
        // whatever Move Time says -- a promotion is allowed to run over the budget (user call
        // 2026-08-09). At the default Move Time the picker slice is below this floor, so it always
        // gets PROMO_MIN_MS.
        const promoMs = Math.max(travelMs, PROMO_MIN_MS);
        const started = Date.now();
        await simulateClickSquare(promotionChoice.getBoundingClientRect(), 0.8, promoMs);
        const due = promoMs - (Date.now() - started);
        if (due > 0) await promiseTimeout(due);
    } else {
        console.warn('Mephisto: promotion picker never appeared; move may need a retry');
    }
}
