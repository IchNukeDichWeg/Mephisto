// STARTUP TIMING, and it has to be persisted rather than traced. The trace ring below lives in this
// worker's memory, so when the WORKER is the thing that was asleep -- reported as ten seconds of
// nothing after a browser restart -- the ring is empty by definition and explains nothing. These
// marks are written to storage instead, so the next Copy Diagnostics shows where a cold start
// actually spent its time even though the worker that spent it is long gone.
const WORKER_T0 = Date.now();
// `+0ms` on the first mark is not "instant": WORKER_T0 is the first line of this file, so everything
// Chrome does BEFORE that (waking the worker, fetching and parsing this script) is invisible here
// and is exactly where a slow cold start can also hide.

const startupMarks = [];
function mark(what) { startupMarks.push(`${what} +${Date.now() - WORKER_T0}ms`); }

// The puzzle database lives in the EXTENSION's IndexedDB, and this worker is the only context the
// panel can reach that has it: the panel runs in the page's isolated world, whose indexedDB is the
// SITE's. Same file the options page uses for the import, so the key format cannot drift apart.
importScripts('/src/scripts/puzzle-db.js');
mark('puzzle-db');
// The panel's Polyglot book, same architecture as the puzzle database: the options page imports
// into the extension's IndexedDB, this worker answers the panel's per-position probes. The reader
// is the ONE verified implementation the options pages already use (classic scripts on purpose).
importScripts('/lib/polyglot-random.js');
importScripts('/src/options/util/polyglot.js');
importScripts('/src/scripts/book-store.js');
// In-browser Syzygy probing: chess.js is the decoder's board, tb-store holds the user's folder
// handle, syzygy.js is the ported prober (see its header).
importScripts('/lib/chess.js');
importScripts('/src/scripts/syzygy.js');
importScripts('/src/scripts/tb-store.js');
// This mark's time also covers chess.js, syzygy.js and tb-store.js, imported above it (not just book-store.js).
mark('book-store');
// The language list + the locale loader, shared with the options page and the panel so there is one
// definition of which codes exist -- which is also what makes the fetch below safe, since `lang`
// arrives from a setting.
importScripts('/src/i18n/i18n.js');
mark('i18n');
// The self-updater, for the two questions the PANEL cannot answer for itself: is auto-updating set
// up, and start it. The install proper never runs here -- it needs showDirectoryPicker, which only a
// page has. Imported rather than reimplemented so the origin list and the handle store have one
// definition (see updater.js).
importScripts('/src/scripts/updater.js');
mark('updater');

// PRELOAD THE PANEL'S ASSETS. The pieces and board textures are bundled, so nothing is downloaded
// -- but they are read, rehomed and inlined as data URIs on first use, and panelAssetCache dies with
// the worker. A worker is evicted constantly, so "first panel open" pays that cost again and again
// and reads as the board appearing a beat late. Warmed here, off the critical path: nothing awaits
// it, every failure is swallowed, and the on-demand build stays exactly as it was if this loses the
// race. Uses the SAVED board theme, since building the wrong one would warm a cache nobody wants.
try {
  chrome.storage.local.get('board', ({board}) => {
    if (chrome.runtime.lastError) return;
    let theme = null;
    try { theme = JSON.parse(board); } catch (e) { theme = null; }
    buildPanelAssets(theme).then(() => mark('panel-assets')).catch(() => {});
  });
} catch (e) { /* no storage here -- the on-demand path still builds them */ }

// --- CLOUD EVALUATION -----------------------------------------------------------------------
// A real Stockfish on somebody else's machine, over HTTPS. THE POSITION LEAVES THIS MACHINE:
// that is the entire cost of this engine and it is not hidden -- the dropdown entries say
// "cloud", the settings tooltip says it in words, and this is the only code in the extension
// that sends a position anywhere. A native host is faster AND private, so this is the fallback
// for a machine that cannot run a strong engine locally, not an upgrade for one that can.
//
// It lives in the WORKER rather than the panel because the panel runs inside the page, where a
// strict Content-Security-Policy (lichess ships one) can block a cross-origin fetch outright.
// Both providers answer `access-control-allow-origin: *` (measured), so no host permission is
// needed and none is requested.
//
// Both APIs report WHITE-RELATIVE evals and mate distances -- measured, not assumed: black
// winning reads -14.24 / -13.79, and a black mate-in-1 reads mate -1 on both. `rawScore` in the
// envelope below is UCI, which is SIDE-TO-MOVE relative, hence the sign flip.
const CLOUD_TIMEOUT_MS = 20000;
const CLOUD_RETRY_PAUSE_MS = 400;   // long enough for a blip, short enough to still make the move
const CLOUD_429_PAUSE_MS = 1500;    // a rate limit needs longer than a blip does
// A position asked for TWICE is a request nobody needed. The panel re-pushes the same position
// more often than you would think (the fallback poll, a re-render, a settings touch), and each
// duplicate is another hit against someone else's rate limit -- stockfish.online started
// answering 429 during a normal game. Same question inside this window: same answer, no request.
// Short enough that a real re-analysis of a position you are sitting on still happens.
const CLOUD_CACHE_MS = 15000;
const cloudCache = new Map();       // key -> {at, value}
const cloudInFlight = new Map();    // key -> Promise, so two asks at once become one request
const CLOUD_PROVIDERS = {
  'cloud-chessapi': {
    label: 'chess-api.com',
    // "Stockfish 18 NNUE", per chess-api.com's own front page (checked 2026-08-15). The dropdown
    // says the version because that is what tells you how strong the answer is.
    engineName: 'Stockfish 18',
    maxDepth: 18,        // their documented ceiling; asking for more is silently capped anyway
    defaultDepth: 12,
    // The ONE thing this provider takes beyond fen+depth, and it is the real limiter: measured
    // 50ms -> depth 12, 500ms -> 14, 1000ms -> 17, 3000ms -> 17 (it plateaus). Depth stays the
    // ceiling. Capped at 10s so a request cannot outlive CLOUD_TIMEOUT_MS.
    takesThinkingTime: true,
    // IT REFUSES ANY FEN WITH AN EN-PASSANT SQUARE. Measured against the live API: the ordinary
    // French position after 1.e4 e6 2.d4 d5 ("... w KQkq d6 0 3") comes back "Cannot evaluate
    // given position - wrong FEN", and so does 1.e4 e5; drop the field and the same position is
    // answered. It refuses it even when the capture is LEGAL, so this is not a validation rule we
    // can satisfy -- the field has to go. The cost is real and small: in a position where an en
    // passant capture is available, this provider cannot see that one move. stockfish.online takes
    // the field correctly and is the one to use if that matters.
    sanitizeFen: (fen) => {
      const p = String(fen).trim().split(/\s+/);
      if (p.length >= 4 && p[3] !== '-') p[3] = '-';
      return p.join(' ');
    },
    request: (fen, depth, thinkMs) => ['https://chess-api.com/v1', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({fen, depth,
        ...(thinkMs ? {maxThinkingTime: Math.max(1, Math.min(10000, Math.round(thinkMs)))} : {})}),
    }],
    parse: (j, turn) => {
      if (!j || j.type === 'error' || j.error) return {error: j?.text || j?.error || 'chess-api.com rejected that position'};
      if (!j.move) return {error: j.text || 'chess-api.com returned no move'};
      const cont = Array.isArray(j.continuationArr) ? j.continuationArr : [];
      // `mate` comes back as the string "1" when positive and the number -1 when negative
      const mate = (j.mate === null || j.mate === undefined || j.mate === '') ? null : Number(j.mate);
      return cloudEnvelope([j.move, ...cont], mate,
        mate === null ? Math.round(Number(j.eval) * 100) : null, Number(j.depth) || 0, turn);
    },
  },
  'cloud-stockfish-online': {
    label: 'stockfish.online',
    // "Stockfish 17.1 REST API", per stockfish.online's own front page (checked 2026-08-15).
    engineName: 'Stockfish 17.1',
    maxDepth: 15,        // measured: depth 16 is REFUSED ("Depth must be less than 16"), not capped
    defaultDepth: 12,
    // fen and depth are the whole API here -- there is no time control to give it, which is why
    // selecting this engine switches the search budget to Depth (see config-store.js).
    takesThinkingTime: false,
    request: (fen, depth) => [
      `https://stockfish.online/api/s/v2.php?fen=${encodeURIComponent(fen)}&depth=${depth}`, {method: 'GET'}],
    parse: (j, turn, depth) => {
      if (!j || !j.success) return {error: j?.data || j?.error || 'stockfish.online could not evaluate that position'};
      const best = String(j.bestmove || '').split(/\s+/)[1];
      if (!best) return {error: 'stockfish.online returned no move'};
      const cont = String(j.continuation || '').trim().split(/\s+/).filter(Boolean);
      const mate = (j.mate === null || j.mate === undefined) ? null : Number(j.mate);
      return cloudEnvelope(cont[0] === best ? cont : [best, ...cont], mate,
        mate === null ? Math.round(Number(j.evaluation) * 100) : null, depth, turn);
    },
  },
};

// The shape remote-engine.py answers with, so the panel's remote path needs no special case:
// white-relative `score`/`mate`, side-to-move-relative `rawScore`, pv as UCI strings.
function cloudEnvelope(pv, mateWhite, cpWhite, depth, turn) {
  const sign = turn === 'w' ? 1 : -1;
  const line = {move: pv[0], pv, depth, multipv: 1};
  if (mateWhite === null || Number.isNaN(mateWhite)) {
    const cp = Number.isFinite(cpWhite) ? cpWhite : 0;
    line.score = cp;
    line.rawScore = `cp ${cp * sign}`;
  } else {
    line.mate = mateWhite;
    line.rawScore = `mate ${mateWhite * sign}`;
  }
  return {bestmove: pv[0], threat: pv[1] || '(none)', lines: [line]};
}

// EVERY panelTabs read-modify-write goes through this one queue. Each writer used to get the whole
// object, change its copy and set it back, so two tabs at once (one opening while another closes)
// started from the same snapshot and the last set() dropped the other's change: a panel that did not
// come back on the next load, or one that came back after it was closed (audit 3.1.332 BACKGROUND-2).
// edit(panelTabs) returns the object to store, or nothing to leave it as is.
let panelTabsQueue = Promise.resolve();
function editPanelTabs(edit) {
  panelTabsQueue = panelTabsQueue.then(() => new Promise((done) => {
    chrome.storage.session.get('panelTabs', ({panelTabs = {}} = {}) => {
      const next = edit(panelTabs);
      if (next) chrome.storage.session.set({panelTabs: next}, () => done()); else done();
    });
  })).catch(() => {});
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  // the content-script asks for its own tab id so its popup iframe can talk to ONLY this tab
  // (not whatever tab is active) -- otherwise a background tab's popup drives the foreground tab.
  if (msg.getTabId) {
    sendResponse({tabId: sender.tab?.id});
  }
  // WHICH TABS HAVE THE PANEL OPEN, so a full page load in the same tab (lichess starts every new
  // game and rematch with one) can put it back. Kept in session storage: this worker sleeps, and a
  // Map would forget. Keyed by tab, cleared with the tab and with the browser.
  if (msg.panelState) {
    const id = sender.tab?.id;
    if (id != null) editPanelTabs((panelTabs) => {
      if (msg.panelState === 'open') panelTabs[id] = 1; else delete panelTabs[id];
      return panelTabs;
    });
    return;
  }
  // Never in toolbar-popup mode: a tab that missed the closeOverlay broadcast (discarded by Memory
  // Saver) kept its entry, and its next load reopened the floating panel in the zero-footprint mode,
  // with Autoplay if it was on (audit 3.1.328 SYS-2).
  if (msg.panelWasOpen) {
    chrome.storage.local.get('ui_mode', ({ui_mode}) => {
      if (ui_mode === 'popup') return sendResponse({open: false});
      chrome.storage.session.get('panelTabs', ({panelTabs = {}}) => sendResponse({open: !!panelTabs[sender.tab?.id]}));
    });
    return true;
  }
  // The tab's page zoom, for the Python click backend (content-script toClickXY): a page cannot read
  // its own zoom reliably, and Chrome's value is exact whatever DevTools is docked beside it.
  if (msg.getZoom) {
    try { chrome.tabs.getZoom(sender.tab?.id, (z) => sendResponse(chrome.runtime.lastError ? 1 : (z || 1))); }
    catch (e) { sendResponse(1); }
    return true;
  }
  // A panel is about to init its engine -- make sure the offscreen host exists first (it may not,
  // if the SW just spun up). Reply when ready so the popup only sends 'init' to a live listener.
  if (msg.ensureOffscreen) {
    ensureOffscreen().then(() => sendResponse({ok: true}));
    return true; // async sendResponse
  }
  // The in-page panel asks US for its markup/CSS/pieces. Fetching them HERE (extension context) and
  // shipping the bytes means the page never sees a chrome-extension:// URL -- no <link>/<img> to read
  // and, crucially, nothing recognizable in the page's Resource Timing (issue #35 §3.4).
  if (msg.getPanelAssets) {
    buildPanelAssets(msg.getPanelAssets?.board).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true;
  }
  // Opening-explorer lookup. Deliberately done HERE, in the service worker, and never in the panel:
  // the panel runs in the PAGE's isolated world, so a fetch from there is issued by the page's
  // renderer with the page's origin -- lichess/chess.com would see a request to the explorer
  // correlated with your game, exactly the footprint the toolbar-popup mode exists to avoid. From
  // the SW it is the extension's own request and the page makes none.
  if (msg.explorerLookup) {
    explorerLookup(msg.explorerLookup).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  if (msg.streamerLookup) {
    streamerLookup(msg.streamerLookup).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // OPPONENT PREP: what this opponent actually plays. Same shape and the same reason as the
  // streamer lookup above -- the request is made HERE, in the worker, so the game tab's network log
  // never carries a call about the person you are playing. Public archives only, no key, no login.
  if (msg.oppPrepLookup) {
    oppPrepLookup(msg.oppPrepLookup).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // THE PLAYER BOOK: the same archives, asked about whoever the user named. Here for the same
  // reason: the lookup is the worker's, not the game tab's.
  if (msg.playerBookLookup) {
    playerBookLookup(msg.playerBookLookup).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true;
  }
  // Is this a COMPLETE install? The update-only archive deliberately omits lib/engine and lib/ort,
  // so extracting it into a folder that never held a full install leaves an extension with no
  // engines -- and every failure after that is a confusing symptom (an engine that never loads, a
  // panel that analyses nothing) rather than a cause. Probe two small files inside the omitted
  // directories and let the panel say so plainly. Cached: the answer cannot change while we run.
  if (msg.assetsCheck) {
    checkBundledAssets().then(sendResponse);
    return true; // async sendResponse
  }
  // Can the panel offer a one-click update? Only when all three hold: the user switched it on, the
  // download permission is still granted, and a folder has been chosen. Anything less and the notice
  // stays a link to the release page, because there is nothing to click that would work.
  if (msg.updateReady) {
    // TWO facts, not one. `ok` is "can install right now"; `enabled` is "you asked for automatic
    // updates at all". The panel needs both to decide where its notice should send you -- a switch
    // that is ON but half set up wants the Updates section, not the release page.
    Promise.all([
      MephistoUpdater.isReady().catch(() => false),
      MephistoUpdater.enabled().catch(() => false),
    ]).then(([ok, enabled]) => sendResponse({ok, enabled}))
      .catch(() => sendResponse({ok: false, enabled: false}));
    return true; // async sendResponse
  }
  // Open the settings page AT the Updates section, without arming an install the way startUpdate
  // does -- this is "come and finish setting this up", not "run it now".
  if (msg.openUpdates) {
    chrome.storage.local.set({mephisto_focus_updates: true}, () => {
      chrome.runtime.openOptionsPage();
      sendResponse({ok: true});
    });
    return true; // async sendResponse
  }
  // The panel asking us to run it. The install lives on the settings page (only a page can hold the
  // directory handle's permission and show progress), so flag it and open that page -- it starts by
  // itself from there.
  if (msg.startUpdate) {
    // the click's time, not `true`: the page honours it only briefly (audit 3.1.331 UPDATER-5)
    chrome.storage.local.set({mephisto_autostart_update: Date.now()}, () => {
      chrome.runtime.openOptionsPage();
      sendResponse({ok: true});
    });
    return true; // async sendResponse
  }
  if (msg.updateCheck) {
    // `true` from the panel, `{force}` from the Updates settings page -- both truthy, and
    // `true?.force` is undefined, so the panel keeps the cached path it always had.
    updateCheck(msg.updateCheck?.force).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  if (msg.chesscomAnalyze) {
    chesscomAnalyze(msg.chesscomAnalyze).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // Bot-game tricks. Runs on the sender's own tab, and only on Play Computer -- see botExploit.
  if (msg.botExploit) {
    tabOfAsker(msg, sender).then(tab => botExploit(tab, msg.botExploit)).then(sendResponse)
      .catch(e => sendResponse({ok: false, why: String(e)}));
    return true; // async sendResponse
  }
  if (msg.tablebaseLookup) {
    tablebaseLookup(msg.tablebaseLookup).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // Settings' "Check" on the local tablebase folder: inventory or a fixable error, never a probe.
  if (msg.tbInfo) {
    tbInfoForSettings().then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // THE CLASSIFIER, ON DEMAND. It is about 11KB, wanted only by opt-in features (Live Stats, Move
  // Classification, the board badges, the opponent alert, Refute, Game Log), so it is not in the per-page bundle -- the panel asks for
  // it the moment one of them is on, and it lands in the SAME isolated world the content scripts
  // share. Injecting twice is harmless (the file re-assigns its one global).
  if (msg.needClassifier) {
    // NOT named `tabId`: that identifier belongs to the cdpClick sender-trust expression, which the
    // ladder extracts by name -- a second one here silently shadowed it in the test.
    const injectTab = sender.tab?.id;
    if (!injectTab) { sendResponse({ok: false}); return false; }
    chrome.scripting.executeScript({target: {tabId: injectTab}, files: ['src/scripts/classify-core.js']})
      .then(() => sendResponse({ok: true}))
      .catch(e => sendResponse({ok: false, error: String(e)}));
    return true; // async sendResponse
  }
  // The options page changed the tablebase folder (chose/re-allowed/forgot): drop the caches.
  if (msg.tbChanged) {
    tbBrowserReset();
    tablebaseCache.clear();
    sendResponse({ok: true});
    return false;
  }
  // A /practice/custom drill with no fen anywhere in the URL: read the start FEN off the page's
  // own board object. MAIN world only (content scripts cannot see it), one-shot injection, and
  // gated on the tab's REAL url -- the panel asking is convenience, this check is the gate.
  if (msg.ccPracticeFen) {
    (async () => {
      const tab = sender.tab;
      if (!tab || !/^https:\/\/www\.chess\.com\/practice\/custom/.test(tab.url || '')) return {error: 'not a practice tab'};
      const out = await chrome.scripting.executeScript({
        target: {tabId: tab.id}, world: 'MAIN',
        func: () => {
          try {
            const g = document.querySelector('wc-chess-board')?.game;
            // the SetUp/FEN header survives the whole game; getFEN() only helps at move 0
            return {fen: g?.getHeaders?.()?.FEN || null};
          } catch (e) { return {error: String(e)}; }
        },
      });
      return out?.[0]?.result || {error: 'no result'};
    })().then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // The panel's book probe: one binary search over the stored .bin, no network. `moves: null`
  // means NO BOOK IS LOADED (the panel then never asks again this game); an empty array means
  // "loaded, nothing here" (the out-of-book latch's food).
  if (msg.bookLookup) {
    MephistoBooks.probe(msg.bookLookup.fen)
      .then(moves => sendResponse({moves}))
      .catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // The options page changed the stored book; the worker's cached buffer is stale. Every open panel
  // is told too: one that latched "no book" would otherwise never ask again (audit 3.1.330
  // ANALYSISB-6 = SWALLOW-7). Content scripts only hear tabs.sendMessage, hence the relay.
  if (msg.bookChanged) {
    MephistoBooks.dropCache();
    chrome.tabs.query({}, tabs => tabs.forEach(t => t.id &&
      chrome.tabs.sendMessage(t.id, {bookChanged: true}, () => void chrome.runtime.lastError)));
    sendResponse({ok: true});
    return;
  }
  // Background-play tracing from the page. Printed HERE because this worker has its own console in
  // its own window -- opening DevTools on the game tab would disable the background throttling that
  // is usually the thing under investigation.
  if (msg.bgTrace) {
    const t = new Date().toISOString().slice(11, 23);
    console.log(`[bg ${t}] ${msg.bgTrace.from} |`, ...msg.bgTrace.args);
    const body = traceLineBody(msg.bgTrace.from, msg.bgTrace.args);
    // COLLAPSE A REPEAT INTO A COUNT instead of spending a slot on it. Auto-Next alone writes one
    // line every few seconds forever, and a 200-line ring made of that is a ring holding nothing:
    // a wrong move reported minutes later arrived with every line around it already flushed, which
    // is precisely the report where the surrounding lines were the evidence. The message body is
    // the identity -- the timestamp is not, or nothing would ever match -- and the kept line shows
    // the LATEST time it happened with a count, so a flood still reads as a flood.
    const prev = traceRing.length ? traceRing[traceRing.length - 1] : null;
    if (prev && prev.body === body) {
      prev.n++;
      prev.t = t;
      return;
    }
    traceRing.push({t, body, n: 1});
    if (traceRing.length > TRACE_RING) traceRing.shift();
    return;
  }
  // One clipboard-sized report of everything worth knowing when something is not working. Built
  // HERE because the worker is the only place that sees the whole picture -- it is the far end of
  // every trace, and it survives the page reloads that lose the panel's own state.
  if (msg.diagnostics) {
    buildDiagnostics(msg.diagnostics).then(sendResponse).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // One local IndexedDB read. No network and no cache: it is already a disk lookup, and a puzzle
  // position is asked about once.
  if (msg.puzzleLookup) {
    PuzzleDB.lookup(msg.puzzleLookup.fen, msg.puzzleLookup.site)
      .then(rec => sendResponse({solution: rec?.s || null, rating: rec?.r ?? null}))
      .catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  if (msg.puzzleDbCount) {
    PuzzleDB.count(msg.puzzleDbCount?.site).then(count => sendResponse({count})).catch(e => sendResponse({error: String(e)}));
    return true; // async sendResponse
  }
  // The panel asks for its UI strings. It runs in the page's isolated world, where fetching an
  // extension URL is blocked (web_accessible_resources is deliberately empty), so the worker reads
  // the file. English rides along as the fallback, so one round trip covers both.
  if (msg.i18nStrings) {
    (async () => {
      const lang = msg.i18nStrings.lang;
      const [strings, en] = await Promise.all([
        MephistoI18n.fetchLocale(lang).catch(() => null),
        lang === MephistoI18n.DEFAULT_LANG
          ? Promise.resolve(null)
          : MephistoI18n.fetchLocale(MephistoI18n.DEFAULT_LANG).catch(() => null),
      ]);
      sendResponse({strings, en});
    })();
    return true; // async sendResponse
  }
  if (msg.cloudAnalyse) {
    (async () => {
      const {engine, fen, depth, thinkMs} = msg.cloudAnalyse;
      const p = CLOUD_PROVIDERS[engine];
      if (!p) return sendResponse({error: `unknown cloud engine ${engine}`});
      const turn = String(fen || '').split(/\s+/)[1] === 'b' ? 'b' : 'w';
      const want = Math.max(1, Math.min(p.maxDepth, Math.round(Number(depth) || p.defaultDepth)));

      // ONE ATTEMPT, THEN ONE RETRY. These are other people's servers: a stall or a throttle happens
      // (seen live -- one request hung past the timeout while a curl to the same endpoint answered
      // in 130ms), and losing the move to it is worse than waiting another moment. Retried only for
      // the failures a retry can fix: a timeout, a rate limit, a gateway. A 400 means the position
      // was refused and asking again would just be rude.
      const RETRYABLE = [429, 500, 502, 503, 504];
      const attempt = async () => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), CLOUD_TIMEOUT_MS);
        try {
          const asked = p.sanitizeFen ? p.sanitizeFen(fen) : fen;
          const [url, init] = p.request(asked, want, p.takesThinkingTime ? thinkMs : null);
          const res = await fetch(url, {...init, signal: ctl.signal, cache: 'no-store'});
          if (!res.ok) {
            return {retry: RETRYABLE.includes(res.status), rateLimited: res.status === 429,
                    error: res.status === 429
                      ? `${p.label} is rate-limiting this machine (HTTP 429)`
                      : `${p.label} answered HTTP ${res.status}`};
          }
          const text = await res.text();
          let json = null;
          try { json = JSON.parse(text); } catch (e) { /* an error page, not JSON */ }
          if (!json) return {retry: false, error: `${p.label} did not return JSON`};
          return {value: p.parse(json, turn, want)};
        } catch (e) {
          return {retry: e.name === 'AbortError',
                  error: e.name === 'AbortError'
                    ? `${p.label} did not answer within ${CLOUD_TIMEOUT_MS / 1000}s`
                    : `${p.label}: ${e.message}`};
        } finally {
          clearTimeout(timer);
        }
      };
      const key = `${engine}|${want}|${thinkMs || 0}|${p.sanitizeFen ? p.sanitizeFen(fen) : fen}`;
      const now = Date.now();
      const hit = cloudCache.get(key);
      if (hit && now - hit.at < CLOUD_CACHE_MS) return sendResponse(hit.value);
      // Already asking this very question: wait for that answer instead of sending a second one.
      const pending = cloudInFlight.get(key);
      if (pending) return sendResponse(await pending);

      const run = (async () => {
        let out = await attempt();
        if (!out.value && out.retry) {
          await new Promise(r => setTimeout(r, out.rateLimited ? CLOUD_429_PAUSE_MS : CLOUD_RETRY_PAUSE_MS));
          const second = await attempt();
          out = second.value ? second : {error: `${second.error} (retried once)`};  // the cause it ended on (audit 3.1.333 BACKGROUND-5)
        }
        const answer = out.value || {error: out.error};
        if (out.value) {
          cloudCache.set(key, {at: Date.now(), value: answer});
          // keep the map from growing for ever in a long session
          if (cloudCache.size > 200) {
            for (const [k, v] of cloudCache) if (Date.now() - v.at > CLOUD_CACHE_MS) cloudCache.delete(k);
          }
        }
        return answer;
      })();
      cloudInFlight.set(key, run);
      try {
        sendResponse(await run);
      } finally {
        cloudInFlight.delete(key);
      }
    })();
    return true; // async sendResponse
  }

  // Panel asks to read the board off the screen. The SW is the only context that can capture a tab;
  // the offscreen document is the only one with onnxruntime loaded -- so capture here, recognise there.
  if (msg.captureAndRecognize) {
    (async () => {
      try {
        // Capture the window the ASKER is in, and only if the asker is the tab being shown there.
        // captureVisibleTab with no windowId grabs the active tab of the last-focused window, so a
        // panel whose Follow-screen loop kept ticking after you switched tabs was handed a DIFFERENT
        // tab's pixels -- and fed them to the recogniser, which happily read a placement out of
        // whatever was on screen and restarted that panel's search on someone else's board. Every
        // other route in this file is careful to address the sender's tab; this one was not.
        const tab = await tabOfAsker(msg, sender);
        if (!tab || tab.id == null) return sendResponse({error: 'no sender tab'});
        if (!tab.active) return sendResponse({error: 'tab is not visible'});
        // JPEG, NOT PNG. This is the dominant cost of a screen read and it was being paid three
        // times over: PNG makes the browser losslessly encode the whole visible tab, the result
        // travels to the offscreen document as a base64 string, and it is decoded again there. On a
        // large display that is megabytes per frame for an image the recogniser immediately
        // downsamples to 256x256.
        //
        // Safe on the evidence rather than on the hope: when the position model was integrated it
        // was verified to read EXACT FENs on boards degraded to JPEG q20, among other abuses. 80 is
        // far above that, and the board is the least compressible thing on screen anyway.
        const t0 = Date.now();
        const dataUri = await chrome.tabs.captureVisibleTab(tab.windowId,
                                                           {format: 'jpeg', quality: SNAP_JPEG_QUALITY});
        const tCap = Date.now() - t0;
        // The frame is taken: a panel that hid itself for it can come back now, rather than staying
        // invisible (and clickable) through the model download and the read (audit 3.1.330 ENGINEB-3).
        const notify = msg.captureAndRecognize.notify;
        if (typeof notify === 'string') chrome.tabs.sendMessage(tab.id, {snapCaptured: notify}, () => void chrome.runtime.lastError);
        await ensureOffscreen();
        const t1 = Date.now();
        // clientId: the board box is cached in the offscreen document, which serves EVERY panel, and
        // window size is per-window rather than per-tab -- so without this two game tabs in
        // same-sized windows shared one crop rectangle and read each other's boards.
        const res = await chrome.runtime.sendMessage({recognizeBoard: {
            dataUri, crop: msg.captureAndRecognize.crop, fresh: msg.captureAndRecognize.fresh === true,
            clientId: String(tab.id)}});
        // Split, because the two halves have completely different fixes: the capture is the
        // browser's encoder, the recognise is the model. Without the split "screen reading is slow"
        // points at neither.
        // BYTES, not base64 characters -- dataUri.length overstated every frame by ~33% and the
        // readout exists precisely to judge whether the encoding change paid off.
        snapCaptureMs = tCap; snapRecogniseMs = Date.now() - t1;
        // the recogniser's own split: which model actually costs the time, and whether the board
        // box came from the cache (see vision.js). "Screen reading is slow" is answerable now.
        snapStages = res?.timing || null;
        snapBytes = Math.round((dataUri.length - dataUri.indexOf(',') - 1) * 3 / 4);
        sendResponse(res || {error: 'no response from recogniser'});
      } catch (e) {
        sendResponse({error: String(e)});
      }
    })();
    return true; // async sendResponse
  }
  // the panel asks for its piece set separately -- only it knows the configured theme
  if (msg.getPieces) {
    buildPieces(msg.pieceSet, msg.pieceExt).then(pieces => sendResponse({pieces}))
      .catch(e => sendResponse({error: String(e)}));
    return true;
  }
  // LOCAL BACKENDS GO THROUGH HERE (audit 3.1.328 CLICK-1/PAGE-3/NATIVE-2). The panel lives in the
  // page's isolated world, so its own fetch to localhost ran under the SITE's origin and CORS: a JSON
  // POST needs a preflight that neither mephisto-clicker.py nor remote-engine.py answers, and every
  // call failed with "Failed to fetch" with the server running (likely the error in GitHub issue 2).
  // The worker holds host_permissions for both ports. Only these endpoints are relayed, so a
  // content script cannot be turned into a general localhost proxy.
  if (msg.backendFetch) {
    const {url, data} = msg.backendFetch;
    const BACKEND_URLS = ['http://localhost:8080/performClick', 'http://localhost:8080/performMove',
                          'http://localhost:8080/performDrag',
                          'http://localhost:9090/configure', 'http://localhost:9090/analyse'];
    if (!BACKEND_URLS.includes(url)) { sendResponse({error: `not a backend endpoint: ${url}`}); return; }
    // UNDER CHROME'S 30 s FETCH LIMIT. Chrome ends an extension worker whose fetch() response takes
    // more than 30 s, and with it every in-memory state here (native ports, the debugger set, caches);
    // the panel then printed Chrome's raw "message channel closed". The panel asks the Remote Engine
    // for at most 25 s (REMOTE_HTTP_MAX_RT), so this only fires on a server that hangs, and it fires
    // first, with a coded error (audit 3.1.329 ENGINE-1).
    const BACKEND_TIMEOUT_MS = 28000;
    fetch(url, {method: 'POST', cache: 'no-store', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(data), signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS)})
      .then(async res => sendResponse({ok: res.ok, status: res.status, url: res.url, text: await res.text()}))
      // a TypeError is fetch's "nothing answered"; the panel keeps telling that apart from a real error
      .catch(e => sendResponse({error: String(e?.message || e), unreachable: e instanceof TypeError,
                                timedOut: e?.name === 'TimeoutError', ms: BACKEND_TIMEOUT_MS}));
    return true;
  }
  // Trusted clicks: chrome.debugger is unavailable to a content script, so the panel routes CDP
  // clicks through here now that it lives in the page's isolated world.
  if (msg.cdpClick) {
    // sender.tab is authenticated by Chrome; never trust a message-supplied tab id from a CONTENT
    // SCRIPT (issue #36 §1) -- a hostile page could otherwise steer a click into another tab.
    //
    // But the TOOLBAR POPUP is an extension PAGE: it has no sender.tab at all, so this refused every
    // click it ever made. That is why popup mode could detect a board, analyse it, and never move --
    // "CDP click failed: no sender tab", once per click, forever.
    //
    // The guard is kept and NARROWED rather than dropped. An extension page is our own code at our
    // own origin, and a web page cannot forge that: Chrome sets sender.id and sender.url itself, and
    // a content script's sender.url is always the SITE's URL, never chrome-extension://. So a
    // message-supplied tab id is honoured only when the sender is genuinely one of our own pages.
    const fromOwnExtensionPage = !sender.tab
        && sender.id === chrome.runtime.id
        && typeof sender.url === 'string'
        && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
    const tabId = sender.tab?.id
        ?? ((fromOwnExtensionPage && Number.isInteger(msg.tabId)) ? msg.tabId : undefined);
    if (!tabId) { sendResponse({error: 'no sender tab'}); return; }
    if (Number.isFinite(msg.sentAt)) {
      hopLastMs = Math.max(0, Date.now() - msg.sentAt);
      if (hopLastMs > hopWorstMs) hopWorstMs = hopLastMs;
    }
    // Per-click accounting, because the CUMULATIVE counters cleared this path and the click was slow
    // anyway: avg 6ms/dispatch and cdpHung=0 cannot add up to a 1.6s click. workerMs is everything
    // this worker spent; dispMs is how much of that was actually in chrome.debugger. The caller
    // subtracts both from its own round trip, and what is left is outside this file entirely.
    const workerT0 = Date.now(), calls0 = cdpCalls, total0 = cdpTotalMs;
    const account = () => ({workerMs: Date.now() - workerT0, disp: cdpCalls - calls0, dispMs: cdpTotalMs - total0});
    cdpClick(tabId, msg.x, msg.y, msg.travelMs)
      .then(() => sendResponse({ok: true, ...account()}))
      .catch(e => sendResponse({error: String(e), refused: !!e?.attachRefused, ...account()}));
    return true;
  }
  if (msg.cdpDrag) {
    // Same authentication as cdpClick above, and for the same reason: never trust a tab id from a
    // content script, but do honour one from our own extension pages (the toolbar popup has no tab).
    const fromOwnExtensionPage = !sender.tab
        && sender.id === chrome.runtime.id
        && typeof sender.url === 'string'
        && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
    const tabId = sender.tab?.id
        ?? ((fromOwnExtensionPage && Number.isInteger(msg.tabId)) ? msg.tabId : undefined);
    if (!tabId) { sendResponse({error: 'no sender tab'}); return; }
    cdpDrag(tabId, msg.x1, msg.y1, msg.x2, msg.y2, msg.travelMs)
        .then(() => sendResponse({ok: true}))
        .catch(e => sendResponse({error: String(e), refused: !!e?.attachRefused}));
    return true;
  }
  // The think-time drift (cdpHover). Same tab rules as cdpClick; answered at once, since nothing
  // waits on a drift.
  if (msg.cdpHover) {
    const own = !sender.tab && sender.id === chrome.runtime.id
        && typeof sender.url === 'string' && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
    const tabId = sender.tab?.id ?? ((own && Number.isInteger(msg.tabId)) ? msg.tabId : undefined);
    if (!tabId) { sendResponse({error: 'no sender tab'}); return; }
    cdpHover(tabId, msg.legs, msg.rect).catch(() => {});
    sendResponse({ok: true});
    return;
  }
  // Same tab rules as cdpClick, but attaches only -- no input. A move calls this before it measures
  // anything, so the debugger infobar is already up and the board has stopped moving.
  if (msg.cdpWarm) {
    const own = !sender.tab && sender.id === chrome.runtime.id
        && typeof sender.url === 'string' && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
    const tabId = sender.tab?.id ?? ((own && Number.isInteger(msg.tabId)) ? msg.tabId : undefined);
    if (!tabId) { sendResponse({error: 'no sender tab'}); return; }
    const doc = String(sender.tab ? sender.documentId ?? '' : msg.docId ?? '');   // see warmRefused
    if (warmRefused.get(tabId) === doc && !attached.has(tabId)) { sendResponse({skipped: true}); return; }
    cdpInputTabs.add(tabId);
    cdpAttach(tabId).then(() => { warmRefused.delete(tabId); sendResponse({ok: true}); })
      .catch(e => { if (e?.attachRefused) warmRefused.set(tabId, doc); sendResponse({refused: !!e?.attachRefused, error: String(e)}); });
    return true;
  }
  // The panel can't open the options page itself: it's a content script, so a relative URL resolves
  // against the SITE and chrome-extension:// navigation from a page is blocked.
  if (msg.openUrl) { // analysis board etc. -- a content script can't reliably window.open
    // Pin to the destinations we actually open (issue #36 §1): the lichess analysis board, and this
    // fork's releases page for the update notice. Kept as exact prefixes rather than a host check --
    // a page-side message must never be able to steer this at an arbitrary URL.
    const ALLOWED = ['https://lichess.org/analysis/',
                     'https://github.com/IchNukeDichWeg/Mephisto/releases'];
    if (ALLOWED.some(prefix => msg.openUrl.startsWith(prefix))) {
      chrome.tabs.create({url: msg.openUrl});
    }
    return;
  }
  if (msg.openOptions) {
    chrome.runtime.openOptionsPage();
    return;
  }
  // Engine output -> in-page panel. The offscreen doc emits it with runtime.sendMessage, which reaches
  // extension contexts ONLY -- never a content script, which is what the in-page panel now is. Relay it
  // to that panel's tab (clientId == tabId). The toolbar popup IS an extension page, so it already got
  // the original broadcast and needs no relay.
  if (msg.fromOffscreen && msg.clientId && msg.clientId !== 'toolbar') {
    const tabId = parseInt(msg.clientId, 10);
    if (tabId) chrome.tabs.sendMessage(tabId, msg, () => void chrome.runtime.lastError);
  }
});

// --- Panel assets, fetched extension-side and inlined (no page-visible extension URLs) -----------
const PANEL_CSS = [
  'src/popup/popup.css',
  'lib/chessboard/chessboard.min.css',
  'lib/materialize/materialize.min.css',
];
const PIECES = ['wP', 'wN', 'wB', 'wR', 'wQ', 'wK', 'bP', 'bN', 'bB', 'bR', 'bQ', 'bK'];
const MIME = {svg: 'image/svg+xml', png: 'image/png', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp'};
let panelAssetCache = null; // {html, css} -- theme-independent parts

// --- Opening explorer (lichess) --------------------------------------------------------------
// Which database the dropdown in Settings maps to. Masters is the default: cleanest opening play,
// and its move list is small enough that a weighted pick stays sane.
// Two hosts, tried in order: explorer.lichess.org is what the current lichess API spec documents,
// explorer.lichess.ovh is the older name that a lot of clients still use. Either can be the live one
// (and either can be edge-blocked for a given network), so fall through rather than pick one.
const EXPLORER_HOSTS = ['https://explorer.lichess.org', 'https://explorer.lichess.ovh'];
const EXPLORER_DB = {
  masters: {path: '/masters', params: {}},
  lichess: {path: '/lichess', params: {variant: 'standard'}},
  club:    {path: '/lichess',
            params: {variant: 'standard', ratings: '1600,1800,2000', speeds: 'blitz,rapid,classical'}},  // each group runs to the next: 2200 meant 2200-2499 (audit 3.1.333 BACKGROUND-4)
};
const explorerCache = new Map(); // `${db}|${fen}` -> response; the fallback poll rescrapes the same
const EXPLORER_CACHE_MAX = 300;  // position constantly, so without this every rescan is a request

// Calibration is a FIRST-INSTALL offer, nothing else. It used to fire off nothing but "we have
// eight nps samples", which meant an existing install got the prompt during a normal game -- and a
// prompt in the panel is not free, it competes for attention with the position. Chrome tells us the
// difference: onInstalled fires with reason 'install' exactly once, on a genuinely new install, and
// with 'update' when the extension is merely reloaded or upgraded. Only the former arms the offer.
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== 'install') return;
  chrome.storage.local.set({calibrate_pending: 'true'}).catch(() => {});
  // A new install follows the system theme. The theme migration (config-store.js) reads an install
  // with no theme stored as one that has been showing Light all along, so this is what tells them apart.
  chrome.storage.local.set({theme: '"system"'}).catch(() => {});
});

// --- Update check ------------------------------------------------------------------------------
// Ask GitHub for this fork's newest release and compare it to the running manifest version. Done in
// the SERVICE WORKER, like the explorer lookup, so the chess page never makes the request. Cached
// for 12h in chrome.storage (survives SW restarts, which are frequent) because the unauthenticated
// GitHub API allows only 60 requests/hour/IP -- an uncached check on every panel open would burn
// that on a single session. Every failure path is silent: an update notice is a nicety, and a
// rate-limited or offline check must never surface as an error in the panel.
const UPDATE_REPO = 'IchNukeDichWeg/Mephisto';
const UPDATE_TTL_MS = 12 * 60 * 60 * 1000;

// "3.1.133" -> comparable tuple. Tolerates a leading v and any number of parts.
function versionParts(v) {
  return String(v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
}
function isNewer(candidate, current) {
  const [a, b] = [versionParts(candidate), versionParts(current)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

// Keep the last few cold starts. Five is enough to tell a one-off from a pattern and small enough
// that nobody has to think about the storage it uses.
const STARTUP_KEEP = 5;

async function saveStartup() {
  mark('ready');
  try {
    const {mephisto_startup: prev = []} = await chrome.storage.local.get('mephisto_startup');
    const rec = `${new Date(WORKER_T0).toISOString().slice(11, 19)}  ${startupMarks.join('  ')}`;
    await chrome.storage.local.set({mephisto_startup: [...prev, rec].slice(-STARTUP_KEEP)});
  } catch (e) { /* storage full or the worker died first -- never break startup for a measurement */ }
}

// --- Diagnostics ---------------------------------------------------------------------------------
// A ring of the most recent traces, so "it did nothing" can be answered from evidence instead of by
// asking someone to reproduce it with a console open. 200 lines is a few minutes of real play and a
// couple of hundred KB at worst -- small enough to paste, long enough to contain the cause.
const TRACE_RING = 200;
const traceRing = [];
// The extension id comes out HERE, at the one door every trace line passes, not at each caller. A
// panel exception's stack frames read chrome-extension://<id>/src/popup/popup.js:..., and the
// "PANEL THREW" line sent them unchanged into a report meant for public issues; on an unpacked
// install the id is derived from the folder path, a stable per-install identifier (audit 3.1.329
// PAGE-4). Same strip as the content script's scrapeFailLabel.
function traceLineBody(from, args) {
  return (`${from} | ` + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' '))
    .replace(/chrome-extension:\/\/[a-p]{32}\//g, '');
}

// What goes in: enough to explain a failure, and nothing that identifies you. The extension id, the
// full URL and the query string are all deliberately left out -- this is meant to be pasteable into
// a public issue without a second thought.
// The engine host's own account of itself, so a silent engine can be told apart from a missing one.
async function offscreenStat() {
  try {
    if (!(await chrome.offscreen.hasDocument())) return 'document CLOSED';
    const r = await Promise.race([
      new Promise((res) => chrome.runtime.sendMessage({offscreenStat: true},
                                                     (a) => { void chrome.runtime.lastError; res(a); })),
      new Promise((res) => setTimeout(() => res(null), 1000)),
    ]);
    if (!r) return 'document open, NO ANSWER (host wedged)';
    const q = Object.entries(r.queued || {}).filter(([, n]) => n).map(([k, n]) => `${k}:${n}`).join(' ');
    return `document open  engines=${r.clients.join(',') || 'NONE'}`
         + `  searching=${Object.keys(r.searching || {}).filter(k => r.searching[k]).join(',') || 'none'}`
         + `${r.loading?.length ? '  loading=' + r.loading.join(',') : ''}`
         + `${q ? '  queued=' + q : ''}`;
  } catch (e) { return 'unavailable: ' + String(e).slice(0, 60); }
}

async function buildDiagnostics(ctx = {}) {
  const m = chrome.runtime.getManifest();
  const assets = await checkBundledAssets();
  const perm = await chrome.permissions.getAll().catch(() => ({origins: []}));
  const {mephisto_startup: starts = []} = await chrome.storage.local.get('mephisto_startup').catch(() => ({}));
  // Whether a token is SET is worth knowing when the explorer is failing; the token itself never
  // leaves this machine. Read as a boolean so there is nothing here to redact.
  const {lichess_token: tok} = await chrome.storage.local.get('lichess_token').catch(() => ({}));
  const hasToken = !!(() => { try { return JSON.parse(tok ?? '""'); } catch (e) { return ''; } })();
  const lines = [
    `Mephisto ${m.version}  (${m.name})`,
    `chrome    ${(navigator.userAgent.match(/Chrome\/[\d.]+/) || ['?'])[0]}  ${navigator.platform}`,
    `engines   ${assets.ok ? 'bundled assets present' : 'MISSING: ' + assets.missing.join(', ')}`,
    // CONNECTED, NOT INSTALLED: one open port per native engine actually used this session. A short
    // list here is the normal state and says nothing about what is on the machine -- reading a
    // one-entry list as "only that one is installed" cost a detour on 2026-09-12, when every host on
    // the machine was installed and answering a ping in under a quarter second. The word is the fix.
    `hosts     ${Object.keys(nativePorts).join(', ') || 'none'} connected (not a list of what is installed)`,
    // getAll() lists required host_permissions and content-script matches; none is optional (audit 3.1.333 BACKGROUND-3)
    `perms     ${(perm.origins || []).length} host permission(s) granted (all required)`,
    `lichess   API token ${hasToken ? 'set' : 'not set'}`,
    ctx.site ? `site      ${ctx.site}${ctx.path ? '  ' + ctx.path : ''}` : null,
    ctx.engine ? `engine    ${ctx.engine}` : null,
    ctx.detection ? `detection ${ctx.detection}` : null,
    ctx.reason ? `reason    ${ctx.reason}` : null,
    // engine-side state: asked/answering/dropping. "It stopped evaluating" reads identically for
    // all three from outside the panel (see search_state in popup.js).
    ctx.search ? `search    ${ctx.search}` : null,
    `host      ${await offscreenStat()}`,
    ctx.toggles ? `toggles   ${ctx.toggles}` : null,
    ctx.content ? `content   ${ctx.content}` : null,
    // The answer the panel chose for the last puzzle position, beside the squares the content script
    // says the clicks were aimed at (`lastAimed`, inside `content`). A wrong move on the board is
    // either a wrong ANSWER or a right one aimed at the wrong squares; without both halves in the
    // report, a live sighting cannot be told apart from the other, and one already could not be.
    ctx.puzzleAnswer ? `puzzle    ${ctx.puzzleAnswer}` : null,
    `worker    ${workerLoadLine()}`,
    ctx.fen ? `position  ${ctx.fen}` : null,
    '',
    '--- worker cold starts (most recent last) ---',
    ...(starts.length ? starts : ['(none recorded)']),
    '',
    `--- last ${traceRing.length} trace lines ---`,
    ...traceRing.map(l => `${l.t} ${l.body}` + (l.n > 1 ? `  (x${l.n}, last shown)` : '')),
  ].filter(l => l !== null);
  // The id must not reach the report through ANY field, not only the trace lines traceLineBody
  // cleans: the toolbar popup's `site` line carried it bare (audit 3.1.330 SYSA-2).
  return {report: lines.join('\n').split(chrome.runtime.id).join('<extension id>')};
}

let bundledAssets = null;
async function checkBundledAssets() {
  if (bundledAssets) return bundledAssets;
  // Small files, one per omitted directory. A GET of an absent extension resource rejects or 404s;
  // both mean the same thing here.
  let probes = ['lib/engine/maia/lc0_policy_index.json', 'lib/ort/ort.wasm.bundle.min.mjs'];
  // ...AND EVERY GLUE FILE THIS BUILD NEEDS (audit 3.1.330 SYSB-3). The update zip extracted by hand
  // over an install that skipped a glue-changing release has both files above, every glue every
  // release has had, but not the new one, and its engines then fail like missing glue with nothing
  // saying why. engine-glue-files.txt (in both zips, held to the tree by the release script) lists
  // them. Headers only: each body is cancelled unread.
  try {
    const r = await fetch(chrome.runtime.getURL('src/offscreen/engine-glue-files.txt'));
    if (r.ok) probes = [...new Set([...probes, ...(await r.text()).split('\n').map(s => s.trim()).filter(Boolean)])];
  } catch (e) { /* an older tree without the list: the two probes above */ }
  const there = await Promise.all(probes.map(async (p) => {
    try {
      const r = await fetch(chrome.runtime.getURL(p));
      r.body?.cancel().catch(() => {});
      return r.ok;
    } catch (e) {
      return false;
    }
  }));
  const missing = probes.filter((p, i) => !there[i]);
  bundledAssets = {ok: missing.length === 0, missing};
  if (!bundledAssets.ok) {
    console.warn('Mephisto: bundled engines are missing --', missing.join(', '),
                 '-- this looks like the update-only archive extracted over an incomplete install');
  }
  return bundledAssets;
}

const VERSION_TAG = /^v?\d+(\.\d+)*$/;   // a release tag that names a version (v3.1.330), not engines-v2
// `force` skips the cache. Only the Updates settings page passes it, and only on a button press:
// the panel's own notice must keep using the cache or a busy session burns the 60/hour allowance.
async function updateCheck(force = false) {
  const current = chrome.runtime.getManifest().version;
  const cached = (await chrome.storage.local.get('mephisto_update_check')).mephisto_update_check;
  if (!force && cached && (Date.now() - cached.at) < UPDATE_TTL_MS) {
    return {...cached.result, current, newer: isNewer(cached.result.latest, current), cached: true};
  }
  let result = {latest: null};
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    const gh = (path) => fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases${path}`, {
      headers: {'Accept': 'application/vnd.github+json'}, signal: ctl.signal,
    });
    const res = await gh('/latest');
    let json = res.ok ? await res.json() : null;
    // "LATEST" CAN BE AN ASSETS RELEASE (audit 3.1.330 follow-up L28, the extension half of
    // BOUNDARY-5). Its tag is no version: `engines-v2` read as v0 (never newer, so a real update was
    // reported as "up to date" and cached for 12 h, and Install said "vengines-v2 is the newest"),
    // and a tag that starts with a digit parsed as a huge version and was offered as an update with
    // no archive. Such a tag is ignored and the newest version release is taken from the list
    // instead, one more request only while Latest is wrong.
    if (json && !VERSION_TAG.test(json.tag_name || '')) {
      const list = await gh('?per_page=30');
      const all = list.ok ? await list.json() : [];
      json = (Array.isArray(all) ? all : [])
        .filter(r => r && !r.draft && !r.prerelease && VERSION_TAG.test(r.tag_name || ''))
        .reduce((best, r) => (!best || isNewer(r.tag_name, best.tag_name)) ? r : best, null);
    }
    clearTimeout(timer);
    if (json) {
      const latest = String(json.tag_name || '').replace(/^v/, '');
      // The update archive is taken BY NAME. "the smaller of the two assets" would quietly start the
      // full download the day a release ships only the full one.
      const asset = (json.assets || []).find(a => a.name === `mephisto-${latest}-update.zip`);
      // The one-line story of the release, for the "what changed" note shown once after an update.
      // The notes always open with a bold headline sentence, so the first non-empty line is it --
      // stripped of the markdown that would otherwise read as literal asterisks in the panel, and
      // capped so a malformed release cannot push a paragraph into a one-line element.
      const headline = String(json.body || '').split('\n').map(l => l.trim())
        .find(l => l && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('>')) || '';
      // First SENTENCE, not first 240 characters: the notes open with a headline sentence followed
      // by context, and a character cap cut it mid-clause.
      // the panel already prints "Updated to v{v}", so drop the version the headline opens with (audit 3.1.333 BACKGROUND-2)
      const plain = headline.replace(/\*\*|__|`/g, '').replace(/^v?\d+(\.\d+)*\s*-+\s*/, '');
      const stop = plain.search(/[.!?](\s|$)/);
      result = {latest, url: json.html_url, asset: asset?.browser_download_url || null,
                size: asset?.size || 0, name: json.name || '',
                headline: (stop > 0 ? plain.slice(0, stop + 1) : plain).slice(0, 200)};
    }
  } catch (e) {
    // offline, rate-limited or aborted -- fall through with latest:null and cache it, so a broken
    // check backs off for the full TTL instead of retrying on every panel open
  }
  await chrome.storage.local.set({mephisto_update_check: {at: Date.now(), result}});
  return {...result, current, newer: isNewer(result.latest, current), cached: false};
}

// --- Shared lichess budget ----------------------------------------------------------------------
// The opening explorer and the tablebase are separate features with separate caches, and both hit
// lichess. Neither knew about the other, so a session with both on could spend two independent
// request streams into the same rate limit -- and when lichess pushed back, each would keep trying,
// because a 429 to one told the other nothing.
//
// One gate for both. A 429 (or a 503) parks EVERY lichess call until the cooldown expires, honouring
// Retry-After when it is sent. Calls during a cooldown fail instantly and locally: both callers
// already treat a miss as "no answer", so the engine's move is simply used, which is exactly the
// right behaviour and costs nothing.
const LICHESS_COOLDOWN_MS = 60_000; // fallback when Retry-After is absent
let lichess_blocked_until = 0;

function lichess_blocked() {
    return Date.now() < lichess_blocked_until;
}

// Read a rate-limit response and start the shared cooldown. Returns true if it was one.
function lichess_note_response(res, label) {
    if (!res || (res.status !== 429 && res.status !== 503)) return false;
    const retry = Number(res.headers?.get?.('Retry-After'));
    const ms = Number.isFinite(retry) && retry > 0 ? retry * 1000 : LICHESS_COOLDOWN_MS;
    lichess_blocked_until = Date.now() + ms;
    console.warn(`Mephisto: lichess rate-limited (${label}, HTTP ${res.status}) -- ` +
        `pausing all lichess lookups for ${Math.round(ms / 1000)}s`);
    return true;
}

// --- Syzygy tablebase (lichess, or the user's own files) --------------------------------------
// Perfect play once the position is down to <=7 men. The DEFAULT is the network lookup: the real
// tablebases are hundreds of gigabytes and nobody is downloading those to use a browser extension.
// But a user who HAS them on disk can choose the folder in Settings, and the answer then comes
// from this machine -- decoded IN THE BROWSER (see "In-browser Syzygy probing" below), or by the
// native host for whoever configured a path -- with the network as the fallback. Either way it happens HERE in the service worker, like the explorer, so the chess page
// itself never issues the request.
//
// A hit is not an opinion, it is the answer -- so unlike the opening book there is no "is the engine
// close enough" filter on the caller side. `moves` comes back sorted best-first; each move's
// `category` is from the perspective of the side to move AFTER it, so a move to `loss` is a move
// that loses FOR THEM, i.e. what we want.
const TABLEBASE_HOST = 'https://tablebase.lichess.ovh';
// Our variant name -> lichess's endpoint. Probed 2026-07-26: standard, atomic and antichess are the
// ONLY ones served -- crazyhouse, horde, kingofthehill, racingkings, threecheck and giveaway all 404.
// Chess960 is deliberately absent: a <=7-man 960 position can still carry castling rights, which
// Syzygy has no notion of, so mapping it to /standard would ask about a different position.
const TABLEBASE_PATHS = {chess: 'standard', atomic: 'atomic', antichess: 'antichess'};
const tablebaseCache = new Map(); // `${variant}|${fen}` -> response
const TABLEBASE_CACHE_MAX = 300;

// --- In-browser Syzygy probing -------------------------------------------------------------------
// The user picked their tablebase folder in Settings (a File System Access handle in tb-store.js:
// no copy, the gigabytes stay on disk) and the DECODER RUNS HERE -- syzygy.js, the JS port of
// python-chess's prober, verified position-for-position against it. No native host, no Python,
// no network. Table files load LAZILY: a probe that hits a missing table names it, that one file
// is read from the folder, and the probe retries -- so only the materials a game actually reaches
// are ever in memory. Ceiling: a long tablebase ending can accumulate tens of MB of tables for
// this worker's lifetime; they die with it. (Upgrade path if that ever matters: block-sliced
// Blob reads instead of whole-file buffers.)
let tbJs = null;             // {tb, names, maxMen, loaded} -- per worker life
const TB_JS_LOAD_CAP = 64;   // missing-table retries per probe; each loads exactly one file
// Each table is read WHOLE into this worker and kept. A 3-4-5 file is at most ~30 MB, but a 6-man
// one runs to hundreds of MB and more: one probe loads the root's pair plus its children's, which
// fails the allocation (and the lookup goes online anyway) or grows the extension by GBs mid-game
// (audit 3.1.330 ANALYSISB-2). So 6-7 man positions go to the native host or online. Upgrade path:
// block-sliced Blob reads instead of whole-file buffers, then lift this.
const TB_JS_MAX_MEN = 5;

function tbBrowserReset() { tbJs = null; }
// A chosen folder whose grant reads back 'prompt' here (Chrome may drop it with the Settings tab, or
// in a new browser session) was skipped in silence and every lookup went to lichess, while Check,
// run from the open Settings tab, said the folder works (audit 3.1.330 CONTEXT-3). Whether Chrome
// keeps the grant for the worker with no extension tab open is not measured; this makes the lapse
// visible either way: the answer carries localNeedsAllow and the panel says so.
let tbBrowserNeedsAllow = false;

async function tbBrowserEnsure() {
  if (tbJs) return tbJs;
  const perm = await MephistoTbStore.permission();
  tbBrowserNeedsAllow = perm === 'prompt';
  if (perm !== 'granted') return null;
  const inv = await MephistoTbStore.inventory();
  if (!inv || !inv.tables) return null;
  const maxMen = Math.max(0, ...Object.keys(inv.men).map(Number));
  tbJs = {tb: new self.MephistoSyzygy.Tablebase(self.Chess), names: inv.names, maxMen, loaded: new Set()};
  return tbJs;
}

async function tablebaseBrowserLocal(fen) {
  tbBrowserNeedsAllow = false;
  try {
    const [placement, , castling] = fen.split(' ');
    if (castling !== '-') return null;   // Syzygy has no notion of castling rights
    const men = (placement.match(/[a-zA-Z]/g) || []).length;
    if (men > 7) return null;
    if (men > TB_JS_MAX_MEN) return null;   // ANALYSISB-2: too large to read whole, see above
    const ctx = await tbBrowserEnsure();
    if (!ctx || men > ctx.maxMen) return null;
    for (let round = 0; round < TB_JS_LOAD_CAP; round++) {
      try {
        return ctx.tb.probeResponse(fen);
      } catch (e) {
        const m = /did not find (wdl|dtz) table (\w+)/.exec(String(e && e.message));
        if (!m) throw e;
        const file = self.MephistoSyzygy.normalizeTablename(m[2]) + (m[1] === 'wdl' ? '.rtbw' : '.rtbz');
        // A "WDL only" download (Settings offers it) has no .rtbz at all. Returning null here sent
        // every position to lichess with no word; mark the table absent and answer the verdict
        // with dtz null instead (audit 3.1.330 ANALYSISB-1).
        if (m[1] === 'dtz' && !ctx.names.has(file)) { ctx.tb.absentDtz.add(self.MephistoSyzygy.normalizeTablename(m[2])); continue; }
        if (!ctx.names.has(file) || ctx.loaded.has(file)) return null;  // the folder lacks it -> online
        ctx.tb.addBuffer(file, await MephistoTbStore.readTable(file));
        ctx.loaded.add(file);
      }
    }
    return null;
  } catch (e) {
    // a grant that lapsed after the folder was opened in this worker life fails the read itself
    if (e && e.name === 'NotAllowedError') { tbBrowserNeedsAllow = true; tbBrowserReset(); }
    console.warn('Mephisto: in-browser tablebase probe fell back online -', e && e.message);
    return null;
  }
}

// --- Local Syzygy probing ------------------------------------------------------------------------
// If the user points Mephisto at a Syzygy folder on disk (Settings -> Local Tablebase Folder), the
// lookup is answered HERE, off the network, by the native UCI host (python-chess probes the files
// directly -- no engine process is opened). The wire is chrome.runtime.sendNativeMessage: one shot,
// one reply, no port to manage; the host exits when Chrome closes its stdin. Standard chess only --
// the .rtbw/.rtbz set is standard chess, variants keep the online path. EVERY local failure (no
// host installed, a stale host copy that predates tbprobe, a missing table over a partial set)
// falls through to the lichess path unchanged, so the feature can only add, never subtract.
const TB_HOST_APPS = ['com.sf_native.host', 'com.fairy_native.host'];
let tbHostApp;              // undefined = not probed yet; null = none installed (this SW lifetime)
const tbMenByFolder = {};   // folder -> largest piece count installed, so 6-man positions over a
                            // 3-4-5 set go straight online instead of launching a doomed probe

function tbNative(app, msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(app, msg, (res) => {
        if (chrome.runtime.lastError) resolve({error: chrome.runtime.lastError.message});
        else resolve(res || {error: 'empty reply'});
      });
    } catch (e) { resolve({error: String(e)}); }
  });
}

async function tbLocalFolder() {
  const {tb_path} = await chrome.storage.local.get('tb_path').catch(() => ({}));
  try { return JSON.parse(tb_path ?? '""') || null; } catch (e) { return null; }
}

async function tbHost() {
  if (tbHostApp !== undefined) return tbHostApp;
  for (const app of TB_HOST_APPS) {
    if ((await tbNative(app, {cmd: 'ping'})).ok) return (tbHostApp = app);
  }
  return (tbHostApp = null);
}

async function tablebaseLocal(fen) {
  const folder = await tbLocalFolder();
  if (!folder) return null;
  const [board, , castling] = fen.split(' ');
  if (castling !== '-') return null;   // Syzygy has no notion of castling rights: ask online instead
  const men = (board.match(/[a-zA-Z]/g) || []).length;
  if (men > 7) return null;
  const app = await tbHost();
  if (!app) return null;
  if (tbMenByFolder[folder] === undefined) {
    const info = await tbNative(app, {cmd: 'tbinfo', path: folder});
    tbMenByFolder[folder] = info?.men ? Math.max(0, ...Object.keys(info.men).map(Number)) : 0;
  }
  if (men > tbMenByFolder[folder]) return null;
  const r = await tbNative(app, {cmd: 'tbprobe', fen, path: folder});
  if (!r || r.error || !r.category) {
    console.warn('Mephisto: local tablebase probe fell back online -', r?.error || 'no answer');
    return null;
  }
  return r; // {category, dtz, moves: [...best-first], source: 'local'} -- the online response's shape
}

// Borrow lichess's Gaviota dtm into a LOCAL answer (root + per move, matched by uci), then
// re-rank with the full lila key -- dtm outranks dtz there, so play maximizes the mate count
// exactly like lichess's own moves[0]. Only for <=5 men (no dtm exists beyond that anywhere),
// only when lichess is reachable and not cooling down, and every failure leaves the local
// answer untouched. A local answer from a WDL-only set (dtz null, ANALYSISB-1) borrows lichess's
// dtz the same way, at any size lichess serves, so online it ranks as well as before.
async function tbMergeOnlineDtm(local, fen, path) {
  try {
    const men = (fen.split(' ')[0].match(/[a-zA-Z]/g) || []).length;
    const noDtz = local.dtz == null || local.moves.some(m => m.dtz == null);
    if ((men > 5 && !noDtz) || lichess_blocked()) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    let online;
    try {
      const r = await fetch(`${TABLEBASE_HOST}/${path}?fen=${encodeURIComponent(fen)}`, {signal: ctl.signal});
      lichess_note_response(r, 'tablebase');
      online = r.ok ? await r.json() : null;
    } finally {
      clearTimeout(timer);
    }
    if (!online || !Array.isArray(online.moves)) return;
    const byUci = new Map(online.moves.map(m => [m.uci, m]));
    const withDtm = typeof online.dtm === 'number';
    if (withDtm) local.dtm = online.dtm;
    // a distance filled in here lets the halfmove clock judge the verdict, as probeResponse does when
    // the local set has the DTZ table itself (audit 3.1.331 SYZYGY-1)
    const {halfmoveCategory} = self.MephistoSyzygy;
    const clock = parseInt(fen.split(' ')[4], 10) || 0;
    if (local.dtz == null && typeof online.dtz === 'number') {
      local.dtz = online.dtz;
      // a lost root with no legal move is checkmate, a loss at any clock (audit 3.1.332 SYZYGY-1)
      local.category = halfmoveCategory(local.category, local.dtz, clock, local.category === 'loss' && local.moves.length === 0);
    }
    for (const m of local.moves) {
      const o = byUci.get(m.uci);
      if (withDtm && typeof o?.dtm === 'number') m.dtm = o.dtm;
      if (m.dtz == null && typeof o?.dtz === 'number') {
        m.dtz = o.dtz;
        m.category = halfmoveCategory(m.category, m.dtz, m.zeroing ? 0 : clock + 1, m.checkmate);
      }
    }
    self.MephistoSyzygy.sortMovesLikeLichess(local.moves);
  } catch (e) { /* offline / aborted: the local answer stands alone */ }
}

// Settings' "Check" button: what does the folder hold, and can the host see it at all? The errors
// are the product here -- "no host installed" and "host copy predates tbprobe" are the two states
// a user can actually fix, and neither is visible from the probe path (it just falls back online).
async function tbInfoForSettings() {
  // the in-browser route first: a chosen folder handle answers without any host installed
  const perm = await MephistoTbStore.permission();
  if (perm === 'granted') {
    const inv = await MephistoTbStore.inventory();
    if (inv && inv.tables) return {tables: inv.tables, men: inv.men, route: 'browser'};
    if (inv) return {error: 'the chosen folder holds no Syzygy files (.rtbw)'};
  } else if (perm === 'prompt') {
    return {error: 'folder access needs re-allowing - use the Re-allow button'};
  }
  const folder = await tbLocalFolder();
  if (!folder) return perm === 'missing' ? {error: 'no folder chosen'} : {error: 'no folder set'};
  tbHostApp = undefined;                 // a just-installed host should be found NOW, not next SW life
  delete tbMenByFolder[folder];
  const app = await tbHost();
  if (!app) return {error: 'no native engine host installed - ' + MephistoI18n.nativeSetup()};   // follow-up L42: per OS
  const r = await tbNative(app, {cmd: 'tbinfo', path: folder});
  if (r?.error?.startsWith('unknown cmd')) {
    return {error: 'the installed native host predates tablebase probing - ' + MephistoI18n.nativeUpdate()};
  }
  return r;
}

// ---- chess.com's game review, v2 -----------------------------------------------------------------
// The endpoint (wss://analysis.chess.com/v2/game-review) speaks PROTOBUF, not JSON. The first message
// IS the game natively encoded: moves as from/to square pairs (a1=1 .. h8=64) with a promotion piece
// (n=1,b=2,r=3,q=4) and, for castling, the rook's own from/to; clocks in ms; players + Elo; the game
// id; the winner; and an option envelope. The encoder below reproduces a real captured hello
// BYTE-FOR-BYTE (pinned in the ladder), and the promotion/castling encodings were each mapped from
// their own captures, so it is trustworthy on any standard game. The response is decoded the same way.
//
// AUTH IS THE BROWSER'S OWN chess.com SESSION: the socket must go out with a native
// Origin: https://www.chess.com and the first-party session cookie, neither of which a service-worker
// socket can send (that is a 1008). So it runs in the MAIN world of a chess.com TAB via
// chrome.scripting.executeScript -- an already-open one, or one opened in the background and closed
// again. THE GAME LEAVES THIS MACHINE (that is the point): the PGN goes to chess.com, as on their
// own analysis page.
//
// THE STRENGTH TIER IS `.2.3.1`, an ordinal 1-4, MEASURED by capturing chess.com's own outgoing
// request at each setting of their own Strength select and diffing the four frames -- it was the
// only field that moved:
//     Fast (~1 sec, 3270)      select 18 -> 1
//     Standard (~5 sec, 3430)  select 22 -> 2
//     Deep (~20 sec, 3500)     select 24 -> 3
//     Maximum (~1m30, 3560)    select 26 -> 4
// Their select's own values are search DEPTHS (18/22/24/26); the seconds in the label are just how
// long that depth takes. f3 is NOT the tier: it is 10 in every capture including theirs, and six
// different values of it returned byte-identical reviews. This was hardcoded to 2 here, so every
// review we ever asked for came back at Standard whatever the dropdown said -- which the ladder's
// own 340-byte capture confirms from the other side: that frame, taken from their site, carries
// .2.3.1 = 2. Player UUIDs are omitted (a PGN has none).

// >>> CCR_PROTO_BEGIN  (pure; the ladder slices this block and runs it against the captured bytes)
function ccrVarint(n) {
  const o = []; n = Math.trunc(n);
  while (n > 127) { o.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  o.push(n); return o;
}
function ccrTag(f, w) { return ccrVarint((f << 3) | w); }
function ccrVf(f, n) { return [...ccrTag(f, 0), ...ccrVarint(n)]; }
function ccrBf(f, b) { return [...ccrTag(f, 2), ...ccrVarint(b.length), ...b]; }
function ccrSf(f, str) { return ccrBf(f, [...new TextEncoder().encode(str)]); }
function ccrMf(f, arr) { return ccrBf(f, arr); }
// algebraic square -> chess.com's 1-based index: a1=1, b1=2, ... h8=64
function ccrSquare(alg) { return (alg.charCodeAt(0) - 96) + (Number(alg[1]) - 1) * 8; }

function ccrEncodeGameReview(g) {
  // The move's from/to sub-message. Two extensions, both mapped from real captures: a PROMOTION adds
  // f3 = the piece (n=1, b=2, r=3, q=4 -- q, r and n each verified from a capture, b bracketed between
  // them); CASTLING adds f5 = {kingFrom, kingTo, rookFrom, rookTo}, with f1/f2 staying the king's own
  // from/to. A check adds nothing to the move (it is a property of the position).
  const moveInner = (m) => {
    let parts = [].concat(ccrVf(1, m.from), ccrVf(2, m.to));
    if (m.promo) parts = parts.concat(ccrVf(3, m.promo));
    if (m.castle) parts = parts.concat(ccrMf(5, [].concat(
      ccrVf(1, m.from), ccrVf(2, m.to), ccrVf(3, m.castle.rookFrom), ccrVf(4, m.castle.rookTo))));
    return parts;
  };
  const move = (m) => [].concat(
    ccrMf(1, moveInner(m)),
    ccrMf(2, ccrVf(2, m.clockMs || 0)),
  );
  const player = (colour, pl) => [].concat(
    ccrVf(1, colour),
    ccrMf(2, ccrVf(1, pl.elo || 0)),
    pl.uuid ? ccrMf(3, ccrSf(1, pl.uuid)) : [],
    ccrSf(4, pl.name || ''),
  );
  const moves = g.moves.reduce((a, m) => a.concat(ccrMf(2, move(m))), []);
  const meta = ccrMf(3, [].concat(
    ccrMf(1, player(1, g.white)),
    ccrMf(1, player(2, g.black)),
    ccrMf(2, ccrMf(1, ccrVf(1, g.tcMs || 0))),
    ccrMf(6, [].concat(ccrSf(1, g.reqUuid), ccrVf(2, g.gameId || 0), ccrVf(4, g.winner || 0))),
    ccrVf(10, 0),
  ));
  const game = moves.concat(meta);
  // Their CURRENT client also sends .1.1.3.14 = 1, which the 340-byte capture the ladder pins
  // against does not. Not sent: our requests are accepted without it, its meaning is unknown, and
  // adding an unknown field would cost the byte-exact oracle for no measured gain.
  const inner = [].concat(ccrMf(1, game), ccrMf(3, ccrVf(3, 1)));
  const tier = Math.min(4, Math.max(1, Math.trunc(g.tier || 2)));
  return [].concat(
    ccrMf(1, ccrMf(1, inner)),
    ccrMf(2, ccrMf(3, ccrVf(1, tier))),
    ccrVf(3, g.strength || 10),
    ccrMf(4, ccrVf(1, 1)),
    ccrMf(5, [].concat(ccrVf(1, 1), ccrVf(2, 2), ccrMf(3, [].concat(ccrVf(1, g.ts || 0), ccrVf(2, g.ns || 0))))),
    ccrMf(6, [].concat(ccrVf(4, 5), ccrVf(5, 1))),
    ccrMf(7, [].concat(ccrSf(1, g.coach || 'Generic_coach'), ccrSf(2, g.locale || 'en-US'))),
  );
}
// <<< CCR_PROTO_END

// >>> CCR_DECODE_BEGIN  (pure; the ladder slices this and decodes the captured 5107-byte response)
function ccrWalk(b) {
  const out = []; let i = 0;
  // A TEN-BYTE VARINT IS A NEGATIVE NUMBER. Protobuf sign-extends a negative int32/int64 to 64 bits,
  // so -1 arrives as 2^64-1, and a double cannot hold that: every small negative rounded to 2^64
  // and a Black mate read about 1.8e19 (audit 3.1.331 BACKGROUND-5). Only that form is re-read,
  // exactly, as a signed 64-bit value; every shorter varint decodes as before.
  const varint = () => {
    const at = i; let v = 0, s = 0;
    for (;;) { const x = b[i++]; v += (x & 0x7f) * 2 ** s; if (!(x & 0x80)) break; s += 7; }
    if (s < 63) return v;
    let n = 0n; for (let k = i - 1; k >= at; k--) n = (n << 7n) | BigInt((b[k] | 0) & 0x7f);
    return Number(BigInt.asIntN(64, n));
  };
  while (i < b.length) {
    const t = varint(), f = t >>> 3, w = t & 7;
    if (w === 0) out.push({f, w, v: varint()});
    else if (w === 5) { out.push({f, w, v: new DataView(b.buffer, b.byteOffset + i, 4).getFloat32(0, true)}); i += 4; }
    else if (w === 1) { out.push({f, w, v: new DataView(b.buffer, b.byteOffset + i, 8).getFloat64(0, true)}); i += 8; }
    else if (w === 2) { const ln = varint(); out.push({f, w, v: b.subarray(i, i + ln)}); i += ln; }
    else break;
  }
  return out;
}
const ccrSub = (b, f) => { const e = b && ccrWalk(b).find(x => x.f === f && x.w === 2); return e ? e.v : null; };
const ccrSubs = (b, f) => (b ? ccrWalk(b).filter(x => x.f === f && x.w === 2).map(x => x.v) : []);
const ccrNum = (b, f) => { const e = b && ccrWalk(b).find(x => x.f === f && (x.w === 0 || x.w === 5)); return e ? e.v : null; };
const ccrStr = (b, f) => { const v = ccrSub(b, f); return v ? new TextDecoder().decode(v) : null; };
const ccrAlg = (n) => (n >= 1 && n <= 64) ? 'abcdefgh'[(n - 1) % 8] + (Math.floor((n - 1) / 8) + 1) : null;
// The score is a zigzag varint (sint32), which is why it was mistaken for an unsigned magnitude:
// 109 is not +1.09, it is -0.55. VALIDATED against our own engine over the Immortal Game -- 45
// plies, mean |difference| 0.28 pawns with the sign matching everywhere, and the raw reading would
// have made every ply positive in a game our engine scores at -0.6 through the King's Gambit.
const ccrZig = (v) => (v == null) ? null : ((v >>> 1) ^ -(v & 1));
// Mate distance is a PLAIN varint, not zigzag: plies 39-44 of that game decode to 3,2,2,1,1,0,
// matching our engine's M3,M2,M2,M1,M1 exactly (zigzag would have read the first as -2).
// Only White mates appear in the capture, so a negative (Black) mate is inferred, not measured.
// A spec encoder sends it as a ten-byte varint, which ccrWalk already returns negative; the 2^32
// branch is kept for a five-byte uint32-style form (BACKGROUND-5).
const ccrSigned = (v) => (v == null) ? null : (v > 0x7fffffff ? v - 0x100000000 : v);

function ccrIsMsg(b) {
  try {
    let i = 0, n = 0;
    const vi = () => { let v = 0, s = 0; for (;;) { const x = b[i++]; v += (x & 0x7f) * 2 ** s; if (!(x & 0x80)) return v; s += 7; } };
    while (i < b.length) {
      const t = vi(), f = t >>> 3, w = t & 7;
      if (f === 0 || w === 3 || w === 4 || w === 6 || w === 7) return false;
      if (w === 0) vi(); else if (w === 1) i += 8; else if (w === 5) i += 4;
      else { const ln = vi(); if (i + ln > b.length) return false; i += ln; }
      n++;
    }
    return i === b.length && n > 0;
  } catch (e) { return false; }
}

function ccrText(b) {
  // A ply with no commentary sub-message (proto3 omits an unset field) reaches here as null, and
  // ccrWalk(null) threw: one bare ply lost the whole review's decode (audit 3.1.332 BACKGROUND-1).
  if (!b) return '';
  const parts = [];
  const rec = (x) => {
    for (const {f, w, v} of ccrWalk(x)) {
      if (w !== 2 || f === 2) continue;
      if (ccrIsMsg(v)) { rec(v); continue; }
      let txt = null;
      try { txt = new TextDecoder('utf-8', {fatal: true}).decode(v); } catch (e) { txt = null; }
      if (txt != null && /[a-zA-Z]/.test(txt) && !/[\x00-\x08\x0e-\x1f]/.test(txt)) parts.push(txt);
    }
  };
  rec(b);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function ccrDecodeReview(outer) {
  const game = ccrSub(outer, 2);
  if (!game) return null;
  const summary = ccrSub(game, 2);
  const acc = ccrSub(summary, 3);
  const s5 = ccrSub(summary, 5);
  const op = ccrSub(game, 6);
  const md = ccrSub(game, 3);
  const moves = ccrSubs(md, 3).map((e) => {
    const a = ccrSub(e, 2);
    const ft = ccrSub(a, 1);
    // a.f4 is the score of the move that was PLAYED, i.e. the evaluation of the position it leads
    // to. a.f4.f1 is a oneof: field 1 = centipawns (zigzag, white-relative), field 2 = mate in N.
    // a.f4.f3 is a constant 13 on every ply and carries nothing.
    const score = ccrSub(ccrSub(a, 4), 1);
    return {
      from: ccrAlg(ccrNum(ft, 1)),
      to: ccrAlg(ccrNum(ft, 2)),
      // the played move's classification is a.f3
      classification: ccrNum(a, 3),
      commentary: ccrText(ccrSub(a, 5)),
      cp: ccrZig(ccrNum(score, 1)),
      mateIn: ccrSigned(ccrNum(score, 2)),
    };
  });
  return {
    accuracy: acc ? {white: ccrNum(acc, 1), black: ccrNum(acc, 2)} : null,
    ratings: s5 ? {white: ccrNum(ccrSub(s5, 1), 4), black: ccrNum(ccrSub(s5, 2), 4)} : null,
    summaryLine: ccrStr(s5, 3),
    opening: op ? {name: ccrStr(op, 1), eco: ccrStr(op, 3)} : null,
    headline: ccrStr(md, 1),
    moves,
  };
}

function ccrDecodeFrames(rawFrames) {
  let progress = null, review = null;
  for (const bytes of rawFrames) {
    for (const {f, w, v} of ccrWalk(bytes)) {
      if (w !== 2) continue;
      if (f === 1) { const pf = ccrWalk(v).find(x => x.f === 1 && x.w === 5); if (pf) progress = pf.v; }
      else if (f === 2) review = ccrDecodeReview(v);
    }
  }
  return {progress, review};
}
// <<< CCR_DECODE_END

function toB64(u8) {
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin);
}
function b64ToU8(b64) {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// THE SOCKET RUNS FROM A CHESS.COM PAGE, NOT FROM US. chess.com's v2 review authenticates by the
// FIRST-PARTY session: the site's own request carries Origin: https://www.chess.com and the logged-in
// cookies. A websocket opened from the extension's service worker carries Origin:
// chrome-extension://<id> and no chess.com cookies, and 1008s -- and DNR cannot rewrite a
// service-worker websocket handshake (measured: the rule is added but never matches the request). So
// the socket is opened in the MAIN world of a logged-in chess.com tab, where the browser attaches the
// right Origin and cookies natively. This is the tt-probe / cb-probe pattern: page context does what
// the extension context cannot. No cookie blob, nothing to keep fresh -- just a logged-in tab.
//
// Injected as a stringified function, so it must be SELF-CONTAINED (no closures, no worker consts).
function ccrPageSocket(b64) {
  return new Promise((resolve) => {
    let bytes;
    try { const bin = atob(b64); bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); }
    catch (e) { return resolve({error: 'bad payload'}); }
    let ws;
    try { ws = new WebSocket('wss://analysis.chess.com/v2/game-review'); }
    catch (e) { return resolve({error: 'websocket refused: ' + e.message}); }
    ws.binaryType = 'arraybuffer';
    const frames = [];
    let settled = false;
    const done = (extra) => { if (settled) return; settled = true; try { ws.close(); } catch (e) {} resolve(Object.assign({frames}, extra)); };
    const timer = setTimeout(() => done({note: 'stopped after 90s (no known terminal frame yet)'}), 90000);
    ws.onopen = () => { try { ws.send(bytes); } catch (e) { clearTimeout(timer); done({error: 'send failed: ' + e.message}); } };
    ws.onmessage = (ev) => {
      const u = new Uint8Array(ev.data); let bin = '';
      for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
      if (frames.length < 300) frames.push(btoa(bin));
    };
    ws.onerror = () => { /* the close event carries the code */ };
    ws.onclose = (ev) => { clearTimeout(timer); done({closeCode: ev.code, closeReason: ev.reason || ''}); };
  });
}

// Resolve when the tab finishes loading, or after a timeout -- chess.com is heavy, but the socket
// only needs the tab's ORIGIN (for its first-party cookies), which is live long before load finishes,
// so the timeout is a floor, not a failure.
function ccrWaitComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; try { chrome.tabs.onUpdated.removeListener(onUpd); } catch (e) {} resolve(); };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    try { chrome.tabs.onUpdated.addListener(onUpd); } catch (e) { return resolve(); }
    setTimeout(finish, timeoutMs);
  });
}

// The socket must run in a logged-in chess.com tab (native Origin + first-party session cookie). If
// one is already open we borrow it; otherwise we open one in the BACKGROUND -- the session cookie
// lives in the browser profile, so a fresh tab carries it -- and the caller closes it again after.
// NEVER A TAB WITH A GAME IN IT. The review socket is opened by `new WebSocket` in the tab's MAIN
// world, through the page's own window.WebSocket, so borrowing the first chess.com tab could open it
// inside a live game, where a page wrapper (chess.com's telemetry, or our own puzzle probe) sees a
// review socket the page never started (audit 3.1.328 PAGE-7). Only a tab on some other page is
// borrowed; otherwise a background tab is spawned, as when none is open.
// Nor a tab Memory Saver discarded or Chrome froze: a discarded tab has no renderer, so
// executeScript rejects (MPH-R04, "reload that tab"), and a frozen one stalls the injection until it
// thaws, where a spawned tab would just have worked (audit 3.1.335 BACKGROUND1-1).
const CCR_BUSY_PATH = /^\/(game|play|live|daily|variants|puzzles?)(\/|$)/;
function ccrCalmTab(t) {
  if (t.id == null || t.discarded || t.frozen) return false;
  try { return !CCR_BUSY_PATH.test(new URL(t.url || t.pendingUrl || '').pathname); } catch (e) { return false; }
}

async function ccrEnsureTab() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({url: ['*://www.chess.com/*', '*://chess.com/*']}); } catch (e) { /* */ }
  const existing = tabs.find(ccrCalmTab);
  if (existing) return {tab: existing, spawned: false};
  let tab;
  try { tab = await chrome.tabs.create({url: 'https://www.chess.com/', active: false}); }
  catch (e) { return {error: `could not open a chess.com tab (${e.message})`}; }
  await ccrWaitComplete(tab.id, 15000);
  return {tab, spawned: true};
}

// ONE REVIEW AT A TIME (audit finding #12): two concurrent requests could each spawn a helper tab,
// or B could adopt A's spawned tab as "existing" -- and A's finally then closed it under B's
// still-open game-review socket. The requests are seconds long and rare; a queue costs nothing.
let ccrChain = Promise.resolve();
function chesscomAnalyze(args) {
  const run = ccrChain.then(() => chesscomAnalyzeOne(args), () => chesscomAnalyzeOne(args));
  ccrChain = run.catch(() => {});
  return run;
}

async function chesscomAnalyzeOne({game}) {
  if (!game || !Array.isArray(game.moves) || !game.moves.length) return {error: 'no game to send'};
  let bytes;
  try { bytes = new Uint8Array(ccrEncodeGameReview(game)); }
  catch (e) { return {error: `encode failed: ${e.message}`}; }
  const b64 = toB64(bytes);

  const found = await ccrEnsureTab();
  if (found.error) return {sentBytes: bytes.length, error: `${found.error} - or open chess.com in a tab and log in, then retry`, needChesscomTab: true, code: 'MPH-R01'};
  const tab = found.tab;
  try {
    let res;
    try {
      const out = await chrome.scripting.executeScript({target: {tabId: tab.id}, world: 'MAIN', func: ccrPageSocket, args: [b64]});
      res = out && out[0] && out[0].result;
    } catch (e) { return {sentBytes: bytes.length, error: `could not run in the chess.com tab (${e.message}) - reload that tab and retry`, code: 'MPH-R04'}; }
    if (!res) return {sentBytes: bytes.length, error: 'the chess.com tab returned nothing', code: 'MPH-R04'};
    // `code` is the registry entry the Review page shows (src/i18n/i18n.js); `error` stays the
    // technical text for the console and the ticket. A socket that would not open or send is the same
    // thing to the user as one that closed without answering.
    if (res.error) return {sentBytes: bytes.length, sentB64: b64, viaTab: tab.url, spawnedTab: found.spawned, error: res.error,
                           code: /^(websocket refused|send failed)/.test(res.error) ? 'MPH-R03' : undefined};

    const frames = (res.frames || []).map((f) => ({b64: f, len: b64ToU8(f).length}));
    let decoded = null;
    try { decoded = ccrDecodeFrames((res.frames || []).map(b64ToU8)); } catch (e) { decoded = {error: String(e.message || e)}; }
    return {sentBytes: bytes.length, sentB64: b64, viaTab: tab.url, spawnedTab: found.spawned, decoded, frames, closeCode: res.closeCode, closeReason: res.closeReason, note: res.note};
  } finally {
    // close ONLY a tab we opened; one the user already had stays put.
    if (found.spawned) { try { await chrome.tabs.remove(tab.id); } catch (e) { /* */ } }
  }
}

// ---- bot-game tricks (chess.com Play Computer) --------------------------------------------------
// A game against a bot on /play/computer is refereed by the BROWSER. No server adjudicates it, and
// the board element's own game object checks neither whose turn it is nor that a draw was ever
// offered -- so the page will take moves for BOTH sides and accept an offer nobody made. Nothing
// here computes a chess move: the move list arrives already validated from the panel, which is the
// side that has chess.js, and this only hands it to the page's own methods.
//
// INJECTED ON DEMAND rather than declared as a MAIN-world content script. Until the button is
// pressed there is nothing of this in the page to find -- the same reasoning that put the panel in
// a closed shadow root.
// /play/computer ONLY, and measured rather than assumed: the url stays /play/computer for the whole
// game -- picking a bot, playing, and a resumed game that was left unfinished. chess.com moves to
// /game/computer/<id> when the game ENDS, and that page is the finished-game view with nothing left
// to do, so widening the gate to cover it would only add surface. Someone who presses the button
// there is told to go back, which is the right answer.
const BOT_PAGE_RE = /^https?:\/\/(www\.)?chess\.com\/play\/computer(\/|$|[?#])/;

// sender.tab for a content script. The toolbar popup is an extension page with no tab of its own, so
// it names one, honoured only from our own pages (see the guard on cdpClick).
async function tabOfAsker(msg, sender) {
  if (sender.tab) return sender.tab;
  const own = sender.id === chrome.runtime.id && typeof sender.url === 'string'
    && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
  if (!own || !Number.isInteger(msg.tabId)) return undefined;
  return chrome.tabs.get(msg.tabId).catch(() => undefined);
}

async function botExploit(tab, req) {
  // sender.tab.url is authenticated by Chrome; a message-supplied url is not (issue #36 SS1). This
  // gate matters more than most: `wc-chess-board` exists in LIVE games too, where moving for the
  // opponent is refused by the server, desyncs the client, and is worth somebody noticing.
  if (!tab || !tab.id || !BOT_PAGE_RE.test(tab.url || '')) return {ok: false, why: 'not-computer-page'};
  // Second gate on the stored opt-in. The panel already hides the row, but the panel is not the
  // trust boundary -- this is the only check that holds if a message arrives any other way.
  const st = await chrome.storage.local.get('bot_tricks');
  if (String(st.bot_tricks) !== 'true') return {ok: false, why: 'not-enabled'};

  const [r] = await chrome.scripting.executeScript({
    target: {tabId: tab.id}, world: 'MAIN', args: [req],
    func: (req) => {
      const board = document.querySelector('wc-chess-board');
      const game = board && board.game;
      if (!game) return {ok: false, why: 'no-board'};

      // WHICH COLOUR ARE WE. Read before anything else, because every failure below is more useful
      // to the panel with it attached -- an Auto pick that guessed wrong retries on this value.
      let side = null;
      try {
        const p = game.getPlayingAs();
        side = (p === 1) ? 'white' : (p === 2) ? 'black' : null;
      } catch (e) { /* different board build; fall through to the orientation */ }
      if (!side) { try { side = game.getOptions().flipped ? 'black' : 'white'; } catch (e) { /* */ } }

      if (req.what === 'draw') {
        if (typeof game.agreeDraw !== 'function') return {ok: false, why: 'no-agreedraw', side};
        game.agreeDraw();
        return {ok: true, did: 'draw', side};
      }

      if (typeof game.move !== 'function' || typeof game.getFEN !== 'function') {
        return {ok: false, why: 'no-move-api', side};
      }
      const before = String(game.getFEN() || '');
      const f = before.split(' ');
      // Every line in the library is an opening, so anything past the first move is a different
      // position and the moves would simply be refused one at a time.
      // FAIL CLOSED on a short FEN (audit finding #13): with fewer than 6 fields Number(undefined)
      // is NaN, and NaN > 1 is false -- the load-bearing "start of game" gate silently PASSED on a
      // malformed position. This invariant is what keeps the delivered line aimed at the bot.
      if (f.length < 6 || f[1] !== 'w' || !(Number(f[5]) <= 1)) return {ok: false, why: 'not-move-1', side, fen: before};
      // THE STANDARD START, not just "white to move at move 1" (audit 3.1.331 BOTGAMES-1). Every line
      // is legal only from the normal setup, and a set-up position or a Chess960 start carries the same
      // "w ... 0 1" tail. There the first move can still be legal, the no-effect oracle below passes,
      // and the rest of the line lands scattered, some of it for the bot's side.
      if (f[0] !== 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR' || f[2] !== 'KQkq') return {ok: false, why: 'not-move-1', side, fen: before};
      if (!side) return {ok: false, why: 'no-side'};
      // Never played on a hunch: the wrong colour's line hands the mate to the bot instead. A line
      // that ends in a DRAW has no winner and is fine from either side.
      if (req.winner != null && req.winner !== side) return {ok: false, why: 'wrong-colour', side};

      // WHY THE WHOLE GAME CAN BE HANDED OVER AT ONCE. Measured: the bot does not answer a move made
      // through game.move() -- whatever kicks its engine hangs off the page's own input handling, not
      // off the move itself. So there is no race with a thinking opponent, and the loop below never
      // has to wait for anything.
      // A LINE MAY ALSO END WITH A CLAIMED DRAW. That is what lets a real game be replayed move for
      // move without touching it: most games stop by resignation or agreement, neither of which is a
      // position, and the alternative was inventing a finish. Safe only because of the measurement
      // below -- the bot never gets a turn, so there is no race between the last move and the claim.
      const claimDraw = req.endWith === 'draw';
      const moves = Array.isArray(req.moves) ? req.moves : [];
      if (!moves.length) return {ok: false, why: 'no-moves', side};

      try { game.move(moves[0]); } catch (e) { return {ok: false, why: 'move-rejected', at: moves[0], side}; }
      // ORACLE, not an assumption. game.move() reports a refusal by doing nothing rather than by
      // throwing, so an unchanged position after the first move is the one reliable sign that
      // chess.com has closed this. Checked here, before the rest is committed to.
      if (String(game.getFEN() || '') === before) return {ok: false, why: 'no-effect', side};

      // THE REST PLAYS IN THE PAGE, DELIBERATELY NOT AWAITED. A long game is minutes of wall clock
      // and an MV3 worker sleeps; awaiting it here would tie the whole line to a worker that is
      // allowed to die halfway through. Everything diagnosable was checked above, so what is left
      // is replaying moves already known to be legal from this position.
      // ...as long as the board is still the line's. A piece dragged during the replay (which also
      // wakes the bot) or a refused move desyncs it, and from then on the remaining SANs would land by
      // coincidence, some for the wrong side. So the position is compared before each move and
      // checked to have changed after it, and the first mismatch stops the replay and skips the
      // draw claim (audit 3.1.331 BOTGAMES-1).
      const mean = Math.max(0, Math.min(5000, Number(req.delay) || 0));
      let last = String(game.getFEN() || '');
      (async () => {
        for (let i = 1; i < moves.length; i++) {
          // Jittered, not a metronome. chess.com keeps a per-move clock time in the game archive,
          // and 80 moves at exactly 500ms apart is a signature no human produces.
          await new Promise(r => setTimeout(r, mean * (0.7 + Math.random() * 0.6)));
          if (String(game.getFEN() || '') !== last) return;
          try { game.move(moves[i]); } catch (e) { return; }
          const now = String(game.getFEN() || '');
          if (now === last) return;
          last = now;
        }
        // The claim goes in here, at the end of the same detached loop, so it lands after the last
        // move rather than 90 moves before it. No pause before it: one was added on the theory that
        // the page needed its own move to settle first, and removing it again changed nothing --
        // the failure that prompted it was a stale extension, not a race. Measured both ways.
        if (claimDraw) { try { game.agreeDraw(); } catch (e) { /* nothing left to end */ } }
      })();
      return {ok: true, did: 'mate', side, moves: moves.length,
              seconds: Math.round((moves.length - 1) * mean / 1000)};
    },
  });
  return (r && r.result) || {ok: false, why: 'no-result'};
}

async function tablebaseLookup({fen, variant}) {
  const path = TABLEBASE_PATHS[variant || 'chess'];
  if (!path) return {error: `no tablebase for variant ${variant}`};
  const key = `${path}|${fen}`;
  if (tablebaseCache.has(key)) return tablebaseCache.get(key);
  let needsAllow = false;   // CONTEXT-3: the chosen folder could not be read -- say so, not silence
  // LOCAL FIRST: the chosen folder answers on this machine, off the network -- the in-browser
  // decoder first (works with nothing installed), the native-host route as second chance for
  // whoever configured a path. Standard chess only; anything local cannot answer falls through
  // to lichess unchanged.
  if ((variant || 'chess') === 'chess') {
    let local = await tablebaseBrowserLocal(fen);
    needsAllow = tbBrowserNeedsAllow;
    if (needsAllow) console.warn('Mephisto: local tablebase folder needs Re-allow in Settings - asking elsewhere');
    if (!local) local = await tablebaseLocal(fen);
    if (local) {
      // Syzygy files hold NO mate distances -- lichess adds dtm from separate Gaviota tables
      // (<=5 men only). Borrow it when the network allows: the label then counts MATE and the
      // pick becomes mate-optimal, exactly the lichess ordering. Offline or blocked, the local
      // answer stands alone with its dtz -- borrowing is an upgrade, never a dependency.
      await tbMergeOnlineDtm(local, fen, path);
      console.log('[Tablebase] local', fen, `${local.category} (${local.moves?.length ?? 0} moves${local.dtm != null ? ', dtm merged' : ''})`);
      if (tablebaseCache.size >= TABLEBASE_CACHE_MAX) tablebaseCache.delete(tablebaseCache.keys().next().value);
      tablebaseCache.set(key, local);
      return local;
    }
  }
  if (lichess_blocked()) return {error: 'lichess cooling down', ...(needsAllow ? {localNeedsAllow: true} : {})}; // cached hits above still answer
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 4000); // a miss just means the engine plays instead
  let out;
  try {
    // encodeURIComponent, not URLSearchParams: the latter form-encodes the FEN's spaces to '+'
    // (same trap as the explorer lookup).
    const url = `${TABLEBASE_HOST}/${path}?fen=${encodeURIComponent(fen)}`;
    const r = await fetch(url, {signal: ctl.signal});
    lichess_note_response(r, 'tablebase');
    out = r.ok ? {...await r.json(), source: 'online'} : {error: `HTTP ${r.status}`};
    console.log('[Tablebase]', r.status, fen, out.error ? out.error : `${out.category} (${out.moves?.length ?? 0} moves)`);
  } catch (e) {
    out = {error: String(e)}; // offline / aborted / DNS
  } finally {
    clearTimeout(timer);
  }
  if (needsAllow) out.localNeedsAllow = true;   // the cache is cleared by Re-allow (tbChanged)
  if (out.error) {
    console.warn('Mephisto: tablebase lookup failed -', out.error);
  } else { // never cache a failure: the next position should retry
    if (tablebaseCache.size >= TABLEBASE_CACHE_MAX) tablebaseCache.delete(tablebaseCache.keys().next().value);
    tablebaseCache.set(key, out);
  }
  return out;
}

// Lichess put the opening explorer behind OAuth: every explorer route answers 401 at its proxy
// without one, while the tablebase (which declares `security: []`) still answers anonymously. Their
// own site gets through on a session cookie, but the explorer answers `access-control-allow-origin:
// *` to every origin except lichess.org's -- and a wildcard forbids credentials -- so no extension
// can ever use that route. A per-user token is the only mechanism left open to us.
//
// Empty is the normal state and is NOT an error here: the caller reports the 401 it gets, which is
// what tells the user to go and make one.
async function lichessAuthHeader() {
  try {
    const {lichess_token} = await chrome.storage.local.get('lichess_token');
    const t = JSON.parse(lichess_token ?? '""');
    return t ? {Authorization: `Bearer ${t}`} : {};
  } catch (e) {
    return {};
  }
}

async function explorerLookup({fen, db}) {
  const cfg = EXPLORER_DB[db] || EXPLORER_DB.masters;
  const key = `${db}|${fen}`;
  if (explorerCache.has(key)) return explorerCache.get(key);
  if (lichess_blocked()) return {error: 'lichess cooling down'}; // shared with the tablebase probe
  // NOT URLSearchParams: it form-encodes, turning the FEN's spaces into '+'. A parser that doesn't
  // read '+' as a space then sees "...RNBQKBNR+w+KQkq+-+0+1" and matches nothing -- a 200 with an
  // empty move list, which is indistinguishable from "out of book". encodeURIComponent gives %20.
  const params = Object.entries({...cfg.params, fen, topGames: '0', recentGames: '0'})
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  let out = {error: 'no host reachable'};
  for (const host of EXPLORER_HOSTS) {
    // never let a hung request pile up: a miss means "no book" and the engine's move is played
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    try {
      const url = `${host}${cfg.path}?${params}`;
      const r = await fetch(url, {signal: ctl.signal, headers: await lichessAuthHeader()});
      if (lichess_note_response(r, 'explorer')) { out = {error: `HTTP ${r.status}`}; break; } // don't try the other host
      out = r.ok ? await r.json()
        : {error: r.status === 401
            ? 'Lichess needs an API token for the opening explorer - Settings > Beyond the engine > Lichess API token'
            : `HTTP ${r.status}`};
      // log the REQUEST, not just the verdict: "no moves" is indistinguishable from "wrong FEN"
      // without seeing exactly what was asked for
      // the URL only -- the Authorization header is deliberately not logged
      console.log('[Explorer]', r.status, url, out.error ? out.error : `${out.moves?.length ?? 0} moves`);
    } catch (e) {
      out = {error: String(e)}; // offline / aborted / DNS
    } finally {
      clearTimeout(timer);
    }
    if (!out.error) break; // this host answered -- don't try the other
  }
  if (out.error) {
    // Surface it. Failing silently here is what made a blocked endpoint look like "the feature is
    // broken": the panel drew nothing and said nothing. Same lesson as the scraper re-anchor.
    console.warn('Mephisto: opening explorer lookup failed -', out.error);
  } else { // never cache a failure: the next position should retry
    if (explorerCache.size >= EXPLORER_CACHE_MAX) explorerCache.delete(explorerCache.keys().next().value);
    explorerCache.set(key, out);
  }
  return out;
}

async function text(path) {
  const r = await fetch(chrome.runtime.getURL(path));
  return r.ok ? r.text() : '';
}

async function dataUri(path, mime) {
  const r = await fetch(chrome.runtime.getURL(path));
  if (!r.ok) return null;
  const buf = new Uint8Array(await r.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  return `data:${mime};base64,${btoa(bin)}`;
}

// `board` is the theme the panel is about to use. Only three themes have a texture (wood, marble,
// newspaper); the other nine are flat colours. Inlining all three put 784 KB of base64 into a 973 KB
// payload -- 80% of it for images that cannot all be on screen at once, shipped over sendMessage and
// parsed into the shadow root on EVERY open. Inline the one in use, or none.
async function buildPanelAssets(board) {
  const want = TEXTURED_THEMES.includes(board) ? board : null;
  if (panelAssetCache && panelAssetCache.board === want) return panelAssetCache.assets;
  {
    const rawHtml = await text('src/popup/popup.html');
    // body markup only -- the scripts in <head> already run as content scripts
    const body = rawHtml.replace(/[\s\S]*<body[^>]*>/i, '').replace(/<\/body>[\s\S]*/i, '');
    let css = (await Promise.all(PANEL_CSS.map(text))).join('\n');
    // popup.css targets the popup PAGE's document: rehome those selectors onto the panel container,
    // since a shadow root has no <html>/<body> for them to match.
    // ORDER MATTERS, and so does SPECIFICITY. `body.mephisto-dark` (0,1,1) originally beat the
    // `html, body` base rule (0,0,1). Rewriting the base to an ID (#..., 1,0,0) would flip that and
    // the light background would win over dark mode -- white text on a light panel. So the dark rules
    // must carry the id too: `#mephisto-panel-body.mephisto-dark` (1,1,0) > `#mephisto-panel-body` (1,0,0).
    // Matches EVERY `body.mephisto-*` state class, not just dark: a rule left as a bare `body.…`
    // would escape the rehome and style the SITE's <body> instead of our panel.
    css = css.replace(/\bbody\.mephisto-/g, '#mephisto-panel-body.mephisto-')
             .replace(/html,\s*body/g, '#mephisto-panel-body')
    // `:root, :host` carries the light palette. A :host rule styles the HOST DIV itself, which sits
    // in the site's body, so the page read all nine --mp-* values off it with getComputedStyle
    // (audit 3.1.330 PAGEA-1). `:host > *` is every top-level node of the shadow root instead (the
    // panel, its tooltip, the shortcut sheet), so everything inside inherits the same values and the
    // host's own computed style carries none.
             .replace(/:root,\s*:host\b/g, ':host > *');
    // Inline every url() asset (the wood/marble/newspaper board textures). Injected into the page's
    // shadow root, a path like /res/chessboards/wood.jpeg would resolve against the SITE (404), and a
    // chrome-extension:// URL would leak our id via Resource Timing. So ship the bytes.
    css = await inlineCssUrls(css, want);
    panelAssetCache = {board: want, assets: {html: body, css}};
  }
  return panelAssetCache.assets;
}

// rewrite url(/path.ext) -> url(data:...;base64,...) for every extension-local asset in the CSS
const TEXTURED_THEMES = ['wood', 'marble', 'newspaper'];

// `keep` is the one board texture worth carrying. Every other /res/chessboards/*.jpeg reference is
// left as-is: the rule it belongs to is for a theme that is not selected, so the browser never
// resolves the url and never notices that it points at nothing reachable from the page.
async function inlineCssUrls(css, keep) {
  // NEUTRALISE the textures we are not carrying, rather than leaving their url() in place. Left
  // alone, a rule like url(/res/chessboards/wood.jpeg) resolves against THE SITE if it is ever
  // applied -- a 404 the page can see in its Resource Timing, which is precisely the footprint this
  // whole asset-shipping design exists to avoid. `none` can never resolve to anything.
  css = css.replace(/url\(\s*["']?(\/res\/chessboards\/[^)"']+)["']?\s*\)/g,
    (m, ref) => (keep && ref.includes(`/${keep}.`)) ? m : 'none');
  const refs = [...new Set([...css.matchAll(/url\(\s*["']?(\/[^)"']+)["']?\s*\)/g)].map(m => m[1]))];
  for (const ref of refs) {
    const ext = ref.split('.').pop().toLowerCase();
    const uri = await dataUri(ref.replace(/^\//, ''), MIME[ext] || 'application/octet-stream');
    if (uri) css = css.split(ref).join(uri);
  }
  return css;
}

async function buildPieces(pieceSet, pieceExt) {
  const pieces = {};
  const mime = MIME[pieceExt] || 'image/svg+xml';
  await Promise.all(PIECES.map(async p => {
    // A fetch that throws (a file missing from the set) must cost that one piece, not the whole
    // map: rejecting here answered {error} and the in-page board got no pieces at all (audit
    // 3.1.330 PAGEA-6).
    const uri = await dataUri(`res/chesspieces/${pieceSet}/${p}.${pieceExt}`, mime).catch(() => null);
    if (uri) pieces[p] = uri;
  }));
  return pieces;
}

// --- Trusted CDP click (moved here from the panel; content scripts can't use chrome.debugger) -----
const attached = new Set();
// Tabs whose attachment Autoplay's own input has used (cdpClick, cdpDrag, cdpWarm). Switching the
// debugger capture off detaches every OTHER tab at once: the capture made that attachment alone,
// and keeping it left the "being debugged" bar on the tab for its whole life, on every site it
// visited afterwards (audit 3.1.329 PAGE-1). Lost on a worker restart, so a tab Autoplay clicked in
// before the restart is detached too; its next click attaches again, which is the safe direction.
const cdpInputTabs = new Set();
// ONE REFUSAL PER PAGE IS ENOUGH. An attach Chrome turns down fails the same way every time
// (SWALLOW-1), and cdpWarm runs before every move, so after the first refusal each move paid a wasted
// attach ahead of its click, whose own attach is what reports MPH-E10 (audit 3.1.330 follow-up L7).
// tabId -> the document the warm was refused in: skipped until the tab holds a new document (a
// navigation; the in-page sender's documentId, or the one the toolbar popup forwards) or an attach
// has since succeeded. Lost on a worker restart, which costs one more refused attach.
const warmRefused = new Map();
const lastPos = new Map(); // tabId -> {x, y}: where the synthetic cursor was left after the last click
// Where the PATH actually finished, which is not where it was aimed. Every waypoint carries sub-pixel
// jitter and the press used the un-jittered nominal target, so a press always sat a fraction of a
// pixel off the last mousemove -- a discontinuity between a move and the press that follows it, which
// a hand cannot produce because the hand IS where it last was. Only clicks had it: a drag already
// lands a final mouseMoved on the destination before releasing.
const lastDrawn = new Map(); // tabId -> {x, y}: the last point cdpMove actually dispatched
const cdpSleep = (ms) => new Promise(r => setTimeout(r, ms));
// A mouseMoved IS NOT ACKED UNTIL THE PAGE PAINTS A FRAME. Blink hands pointer-move events to the
// page in step with its rendering, so a tab that is not rendering (hidden, minimised, or covered by
// another window -- the window state a user is in when they are "not on the browser screen") never
// answers one. Measured on Chrome for Testing 152: against a background tab Input.dispatchMouseEvent
// mouseMoved sat for the whole 4 s test with no reply, while mousePressed/mouseReleased on the same
// tab returned in 5-13 ms. Nothing ever rejected it, so an `await` on it parked the click sequence
// until the tab was shown again -- and then the stale path, press and release all fired into
// whatever the board looked like by then. Every retry/watchdog cycle of the caller added one more
// unanswered command to the browser's per-session queue.
//
// So a move gets this long to answer and no longer. The click still goes: press and release ack on
// their own, and the move that was asked for is not worth waiting on a frame for.
const CDP_MOVE_ACK_MS = 1000;
// Tabs with a mouseMoved still unanswered. While a tab is in here NO further move is sent to it
// (cdpMove returns at once), which caps the unanswered commands at ONE per tab instead of one per
// retry. Cleared when the late answer finally arrives or the debugger detaches.
const moveStalled = new Set();
// A click or drag is stale this long after the panel stopped waiting for it (CLICK_TIMEOUT_MS =
// 3000 in popup.js) plus its own travel. Past that the move has been verified, retried or dropped
// by the page, and playing the rest of an old sequence would click a board it was never aimed at.
const CDP_CLICK_GRACE_MS = 3000;
// WHAT THE PAGE READS OFF THE BUTTON. Input.dispatchMouseEvent defaults `force` to 0 when the
// field is omitted, and it was omitted everywhere -- so every pointerdown this extension has ever
// sent carried PointerEvent.pressure 0. A real mouse reports 0.5 while a button is down and 0 the
// rest of the time (a mouse has no pressure sensor, so the spec pins those two values); 0 on a
// pointerdown is a value no mouse, pen or finger can produce, and it is readable from the page
// without any analysis of the path.
//
// Measured in Chrome for Testing 152, one page, two clicks: with no force field,
// pointerdown.pressure 0; with force 0.5, pointerdown.pressure 0.5. isTrusted was true either way,
// so this is not about trust -- it is one number that was simply wrong.
//
// Applied in cdpDispatch, which every input event goes through, so the click path, the snap path
// and both legs of a drag are covered by one line. Hover moves stay at 0: pressure 0 with no
// button down is exactly what a mouse reports.
const CDP_FORCE = true;
const PRESS_FORCE = 0.5;
function withForce(e) {
    if (!CDP_FORCE || e.type === 'mouseWheel') return e;
    const down = e.type === 'mousePressed' || (e.buttons & 1) === 1;
    return {...e, force: down ? PRESS_FORCE : 0};
}
// A CLICK TAKES TIME. Press and release went out back to back -- on the snap path inside one
// Promise.all, so down and up carried the same millisecond, and on the pathed one as two bare
// awaits. Nothing waited between arriving at the square and pressing either. A real click holds
// the button for tens of milliseconds and the hand settles before it presses; a zero-length press
// is not a fast human, it is a value a hand cannot produce, and click-duration spread is one of
// the strongest features in the published automation detectors.
//
// Lognormal rather than uniform: key and button hold times are right-skewed, a long press being
// far more likely than an impossibly short one. Fitted to a real hand on test/record-cursor.html
// (28.11.2026, 82 clicks): hold p10/p50/p90 66.7/83.2/100.0 ms (log-sd 0.16), settle from the last
// mousemove to the press 15.6/23.4/81.7 ms (log-sd ~0.95, a long right tail to 256 ms at p99). The
// previous values were the published 60-120 ms range: a hold twice as spread as the hand's and a
// settle half again as long. 82 clicks is a small sample; re-fit when a longer recording exists.
const CDP_CLICK_HOLD = true;
// Press on the path's own last point rather than the nominal target; see lastDrawn.
const CDP_PRESS_AT_PATH_END = true;
const HOLD_MED_MS = 83, HOLD_LOG_SD = 0.16, HOLD_MIN_MS = 50, HOLD_MAX_MS = 160;
const DWELL_MED_MS = 23, DWELL_LOG_SD = 0.95, DWELL_MIN_MS = 8, DWELL_MAX_MS = 260;
function logNormalMs(medianMs, logSd, lo, hi) {
    // Box-Muller: a plain Math.random() would give a flat spread, which is its own signature.
    const u = Math.max(1e-9, Math.random()), v = Math.random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return Math.round(Math.min(hi, Math.max(lo, medianMs * Math.exp(logSd * z))));
}
const clickHoldMs = () => CDP_CLICK_HOLD ? logNormalMs(HOLD_MED_MS, HOLD_LOG_SD, HOLD_MIN_MS, HOLD_MAX_MS) : 0;
const clickDwellMs = () => CDP_CLICK_HOLD ? logNormalMs(DWELL_MED_MS, DWELL_LOG_SD, DWELL_MIN_MS, DWELL_MAX_MS) : 0;
// The settle and the hold are CARVED OUT of the caller's travel budget, never added to it: the
// move-time budget is what the humanizer drew for this move, and a click that quietly costs 120 ms
// more than it was given would shift the whole move-time distribution right. Below about twice the
// settle plus hold there is not enough budget to carve, so the path keeps half and the click
// overruns by the remainder -- tens of milliseconds, well inside CDP_CLICK_GRACE_MS.
function carvePath(travelMs, dwell, hold) {
    return Math.max(travelMs - dwell - hold, Math.round(travelMs * 0.5));
}

const cdpDispatch = (target, params, paced = false, retried = false) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const isMove = params.type === 'mouseMoved';
  let gaveUp = false;
  cdpPending++;
  const hungAt = setTimeout(() => { cdpHung++; }, CDP_HUNG_MS);
  const giveUp = isMove ? setTimeout(() => {
    gaveUp = true;
    if (target.tabId) moveStalled.add(target.tabId);
    resolve('stalled');
  }, CDP_MOVE_ACK_MS) : null;
  chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', withForce(params), () => {
    clearTimeout(hungAt);
    clearTimeout(giveUp);
    cdpPending--;
    const dt = Date.now() - t0;
    cdpCalls++; cdpTotalMs += dt; if (dt > cdpWorstMs) cdpWorstMs = dt;
    // Calibration reads ONLY the serially-awaited path steps. The batched snap dispatches fire
    // concurrently but the protocol serializes them per session, so their measured durations
    // OVERLAP (~6t recorded for 3t of wall time) -- feeding those into the average was a positive
    // feedback loop: snaps inflated the estimate, the estimate shortened paths into snaps, and the
    // worker ratcheted itself into never drawing a cursor path again.
    if (paced) { pacedCalls++; pacedTotalMs += dt; }
    const err = chrome.runtime.lastError;
    if (isMove && target.tabId) moveStalled.delete(target.tabId);   // it answered, late or not
    if (gaveUp) return;   // the caller moved on a second ago; lastError is read above so Chrome does not log it
    // OUR SET SAID ATTACHED, CHROME SAYS NOT. After a worker restart the reconciliation below counts
    // every tab with ANY debugger on it -- DevTools included -- as ours, so cdpAttach skipped the
    // attach and every click of the session failed with "Debugger is not attached". Believe Chrome:
    // attach for real and send this event again, once.
    if (err && !retried && target.tabId && /not attached/i.test(err.message || '')) {
      attached.delete(target.tabId);
      return cdpAttach(target.tabId).then(() => cdpDispatch(target, params, paced, true)).then(resolve, reject);
    }
    return err ? reject(new Error(err.message)) : resolve();
  });
});

// Move the synthetic cursor from its last position to (x, y) as a series of mouseMoved events before
// we click there. A click dispatched with NO preceding mouseMoved is a dead giveaway -- a human's
// cursor always travels to the square first (issue #36 / audit M2). The path is eased (accelerate,
// decelerate), gently bowed, and jittered so it isn't a ruler-straight teleport, and it is spread
// across travelMs so the motion actually consumes the caller's move-time budget instead of snapping.
// How many mouseMoved events a path of this length is worth. cdpClick decides whether to batch on
// travelMs (against CDP_SNAP_MS), not on this count.
//
// SIZED BY WHAT A DISPATCH ACTUALLY COSTS HERE, not by 60fps. The old rate assumed 16ms a step; a
// dispatch measures ~26ms on a real machine, so every path overran the budget it was given -- a
// 183ms travel drew 13 events and took 372ms.
//
// Self-calibrating: it reads this worker's own running average once there is enough of one to
// trust, and falls back to the old assumption until then. A slow machine therefore draws a shorter
// path rather than a late one, which is the right trade -- a move that arrives on time with fewer
// waypoints beats a prettier one that misses its budget.
// Counters for the calibration below -- PACED dispatches only, see cdpDispatch.
let pacedCalls = 0, pacedTotalMs = 0;

function stepCostMs() {
  // Clamped [8, 40]: 8 is the fastest paced dispatch observed on the reference machine (an M-series
  // Mac, idle), and 40 caps how sparse a stalled stretch can make the path -- without the ceiling,
  // one loaded period inflated the lifetime average and every later move lost its cursor path
  // entirely, the M2 giveaway the path exists to prevent. 10 calls ~= one pathed move's worth.
  if (pacedCalls >= 10) return Math.min(40, Math.max(8, pacedTotalMs / pacedCalls));
  return 16; // no average worth trusting yet -- the old 60fps assumption until one exists
}

function pathSteps(travelMs) {
  // Waypoints over the travel only. Press and release are NOT deducted any more: subtracting them
  // collapsed every budget under ~4x the step cost to a single waypoint, which silently deleted the
  // path from the 50-75ms approach slice of perfectly ordinary 200-300ms moves. The two extra
  // dispatches cost ~2 steps of overrun on a pathed click; the page-side deadline absorbs it.
  return Math.max(1, Math.min(40, Math.round(travelMs / stepCostMs())));
}

// The batch-vs-path decision is the CALLER'S travel budget, not a derived step count: the content
// script sends 8ms for a snap and 0 for a hidden tab, and everything above that wants its path.
// Deriving it from pathSteps meant the calibration decided detection-relevant behaviour.
const CDP_SNAP_MS = 10;

// Spread on each waypoint's due time, as a fraction of one step, and the chance an inner waypoint is
// not sent at all (a dropped poll). Fitted to a real hand on test/record-cursor.html (28.11.2026):
// core spread 3.7% of the mean gap (sd of a uniform +-0.06 is 3.5%), and a dropped-beat share of
// ~0.08 at two quanta (0.09 per point gives 91% / 8.2% / 0.7% at one / two / three quanta).
const CDP_STEP_JITTER = true;
const STEP_JITTER = 0.06;
const STEP_SKIP = 0.09;

// HOW A HAND ACCELERATES, which is not how a tween does. The path used smoothstep --
// t*t*(3-2t) -- whose acceleration and deceleration are exact mirror images: peak speed lands at
// the midpoint and half the distance is covered in half the time. Measured on the emitted stream
// before this change: tPeak 0.50-0.52, d@half 0.49-0.52 across every distance. Aimed human
// movement is not symmetric -- it is ballistic early, peaking around a third of the way in, then
// spends the rest of the move homing in. A shifted logistic is that shape in one line.
//
// Normalised so p(0) === 0 and p(1) === 1 exactly: the raw logistic never reaches either, and an
// un-normalised curve would start the cursor slightly off its own origin and stop slightly short
// of the target -- which is a worse tell than the symmetry it replaces.
function easeAim(t, k, t0) {
    const L = (v) => 1 / (1 + Math.exp(-k * (v - t0)));
    const a = L(0), b = L(1);
    return (L(t) - a) / (b - a);
}

// One point on a cubic Bezier. The old arc was `sin(t*PI) * bow`: symmetric by construction, so
// every path bowed furthest at exactly the halfway point and both halves were mirror images. Two
// independent control points make the arc lopsided -- and lets the curvature sit near the target,
// where a real correction happens, instead of always mid-flight.
function bezPoint(u, p0, c1, c2, p3) {
    const v = 1 - u;
    return v * v * v * p0 + 3 * v * v * u * c1 + 3 * v * u * u * c2 + u * u * u * p3;
}

// Returns true when the whole path was drawn, false when it was cut short (the tab stopped
// answering moves, or `expired()` says the click is stale). The caller presses regardless: a click
// without its cursor path is the old hidden-tab behaviour, a click that never happens is the bug.
async function cdpMove(target, fromX, fromY, x, y, travelMs, held = false, expired = () => false) {
  // `held` = the left button is already down and this is the middle of a DRAG. Chrome only treats a
  // move as part of a drag when the event says the button is down (button + the buttons bitmask);
  // sent as a plain hover it reads as the cursor passing over the square and the drop never lands.
  // travelMs 0 means the caller wants no path at all (a hidden tab -- see dispatchSimulateClick).
  // Honour that literally: every step here is an awaited round-trip, and the minimum of three was
  // costing whole seconds in exactly the case the caller is trying to keep cheap.
  if (travelMs <= 0) return true;
  if (moveStalled.has(target.tabId)) return false;   // this tab is not answering moves: send it none
  const dist = Math.hypot(x - fromX, y - fromY);
  // Floor of ONE, not three. Every step is an awaited round trip through this worker, and this
  // worker is not scheduled as user-interactive -- measured under load, a click reported workerMs
  // 1466 with only 132ms of it inside chrome.debugger, the rest being the worker failing to resume
  // between awaits. Three was a floor on REALISM, but one mouseMoved already buys the thing that
  // matters (the press is not the cursor's first appearance at that point); steps two and three
  // bought nothing and cost two more chances to be descheduled. Above ~48ms the rate picks the
  // count as before, so a real path is unchanged.
  const steps = pathSteps(travelMs); // rate from stepCostMs (8-40 ms a step), bounded either way
  const px = dist ? -(y - fromY) / dist : 0, py = dist ? (x - fromX) / dist : 0; // perpendicular unit
  // The two control points: a quarter and three quarters along the chord, each pushed sideways by
  // its own amount so the arc is asymmetric. Same envelope as the old bow (15% of the distance,
  // capped at 24px) -- this changes the SHAPE of the deviation, not how far the cursor strays.
  // Mostly a lopsided arc; occasionally the second point flips and the path S-curves, which hands
  // also do. Randomised per move, so no two paths share a signature.
  const env = Math.min(dist * 0.15, 24);
  const side = Math.random() < 0.5 ? 1 : -1;
  const o1 = side * env * (0.2 + Math.random() * 0.8);
  const o2 = side * env * (0.2 + Math.random() * 0.8) * (Math.random() < 0.15 ? -1 : 1);
  const c1x = fromX + (x - fromX) * 0.25 + px * o1, c1y = fromY + (y - fromY) * 0.25 + py * o1;
  const c2x = fromX + (x - fromX) * 0.75 + px * o2, c2y = fromY + (y - fromY) * 0.75 + py * o2;
  // Per-move velocity shape: peak speed lands somewhere in the first 30-42% and the steepness
  // varies, so the profile is a family rather than one repeated curve.
  const k = 7 + Math.random() * 4, t0 = 0.30 + Math.random() * 0.12;
  // OVERSHOOT AND CORRECT. Every path so far landed dead centre on the first attempt, which no hand
  // does: a rapid aimed movement undershoots or sails past and makes a small corrective sub-movement
  // maybe a third of the time. It is also what MAKES Fitts's law -- the law is a consequence of that
  // speed-accuracy tradeoff, not a rule sitting beside it -- so the two belong together.
  //
  // Bought out of the SAME budget, never added to it: the last slice of the waypoints becomes the
  // correction rather than extra steps on the end. Every waypoint here is an awaited round-trip
  // through a worker that is not scheduled as user-interactive, so a path that grows is a path that
  // misses its deadline (measured: a 125ms move once took 3s that way).
  //
  // Short hops are left alone -- there is nothing to overshoot on a 20px move, and the correction
  // would be indistinguishable from the jitter.
  const overshooting = dist > 45 && Math.random() < 0.3 && steps >= 6;
  const osMag = overshooting ? Math.min(dist * 0.05, 11) * (0.5 + Math.random()) : 0;
  const ux = dist ? (x - fromX) / dist : 0, uy = dist ? (y - fromY) / dist : 0;
  // where the cursor actually sails to before coming back; a touch off-axis, like a real miss
  const overX = x + ux * osMag + px * osMag * (Math.random() - 0.5);
  const overY = y + uy * osMag + py * osMag * (Math.random() - 0.5);
  const corrFrom = overshooting ? Math.max(2, Math.round(steps * 0.18)) : 0;  // last N steps correct
  const mainSteps = steps - corrFrom;
  // PACE TO A DEADLINE, never by adding a fixed sleep after each step.
  //
  // Each dispatch is an awaited round-trip, and this worker also relays every frame a NATIVE engine
  // streams -- one per search depth. When that traffic makes a dispatch slow, sleeping a full slice
  // on top of it means the path costs (dispatch + slice) per step instead of max(dispatch, slice),
  // and the error compounds over the steps: a 125ms move measured 3s and hit the click timeout,
  // while the same settings on a WASM engine (which runs offscreen and never touches this worker)
  // were exact. Sleeping only until the step is DUE spends the caller's budget and not a millisecond
  // more -- and when the worker is idle the motion is spread exactly as before.
  const startedAt = Date.now();
  const span = Math.max(travelMs * 0.5, travelMs - stepCostMs());
  for (let i = 1; i <= steps; i++) {
    if (expired()) return false;
    const t = i / steps;
    // WAIT FOR THE POINT, THEN SEND IT. The loop used to send a point and then sleep until it was
    // due, so every point left one slot early and the last mousemove sat a whole step before the
    // press: the oracle measured the press gap at 46-54 ms with a 35 ms settle configured, against a
    // hand's 23 ms. Sleeping first puts the last point at the end of the path, where the settle
    // starts from. The schedule ends one dispatch early (`span`), so with the last round trip on top
    // the move still costs its caller the budget it was given, not a step more.
    //
    // ON A GRID, WITH DROPPED BEATS. A real stream is a tight grid at the polling rate plus the odd
    // missed poll: recorded on a real hand (6,532 gaps, 28.11.2026) 87.1% of gaps sat within 8.0-8.4
    // ms (spread 3.7% of the mean) and the tail spiked at exactly two quanta. A uniform +-35% smear
    // (the previous model) is a different wrong shape. So each point keeps a small jitter on its due
    // time, and an inner point is sometimes not sent at all: that gap reads as two slots, the next
    // point lands where the path has moved on to, and the move still costs its budget.
    if (CDP_STEP_JITTER && i > 1 && i < steps && Math.random() < STEP_SKIP) continue;
    {
      const slip = (CDP_STEP_JITTER && i < steps) ? (Math.random() - 0.5) * 2 * STEP_JITTER * (span / steps) : 0;
      const wait = (startedAt + span * t + slip) - Date.now();
      if (wait > 0) await cdpSleep(wait);
    }
    // `u` is the Bezier PARAMETER, not arc length, so the speed along the curve is the ease's
    // speed modulated a little by the curve's own parameterisation. With control points this close
    // to the chord that is a few percent, and it varies per move rather than repeating -- so it is
    // more variety, not less. ponytail: arc-length reparameterisation if a profile ever needs to
    // be exact rather than plausible.
    let mx, my;
    if (overshooting && i > mainSteps) {
        // the corrective sub-movement: from where the cursor sailed to, back onto the target. Slower
        // and shorter than the flight it follows, which is what a correction is.
        const c = (i - mainSteps) / corrFrom;
        const e = c * c * (3 - 2 * c);          // gentle in and out; no second ballistic phase
        mx = overX + (x - overX) * e;
        my = overY + (y - overY) * e;
    } else {
        // the main flight, aimed PAST the target when a correction is coming
        const u = easeAim(overshooting ? (t * steps) / mainSteps : t, k, t0);
        const endX = overshooting ? overX : x, endY = overshooting ? overY : y;
        mx = bezPoint(u, fromX, c1x, c2x, endX);
        my = bezPoint(u, fromY, c1y, c2y, endY);
    }
    mx += (Math.random() - 0.5) * 1.5;
    my += (Math.random() - 0.5) * 1.5;
    if (target && target.tabId) lastDrawn.set(target.tabId, {x: mx, y: my});
    const r = await cdpDispatch(target, held ? {type: 'mouseMoved', x: mx, y: my, button: 'left', buttons: 1}
                                             : {type: 'mouseMoved', x: mx, y: my, button: 'none'}, true);
    if (r === 'stalled') return false;   // not rendering: drawing more of the path only queues more
  }
  return true;
}

// THE THINK-TIME DRIFT. The content script plans it (planThinkDrift: when a think drifts, how far,
// how fast) and sends its legs as displacements; this draws them from wherever the cursor is, with
// the same cdpMove a click's path uses, kept inside `rect` (the board, half a square in). A click or
// drag that arrives while a drift is running stops it first and starts from where it stopped, so the
// path into the next square begins where the cursor really is.
// Nothing is drawn on a tab Autoplay has not attached itself (the infobar is never raised for a
// drift), on a tab that is not answering moves, or before the first click (no known cursor: a
// drift from nowhere would be a jump onto the board, the M2 tell the paths exist to prevent).
const hoverRuns = new Map();   // tabId -> {stop, done}
async function stopHover(tabId) {
  const run = hoverRuns.get(tabId);
  if (!run) return;
  run.stop = true;
  await run.done.catch(() => {});
}
async function cdpHover(tabId, legs, rect) {
  if (!Array.isArray(legs) || !legs.length || !rect) return false;
  if (!attached.has(tabId) || !cdpInputTabs.has(tabId) || moveStalled.has(tabId)) return false;
  const from = lastPos.get(tabId);
  if (!from) return false;
  await stopHover(tabId);
  const clampX = (v) => Math.min(rect.x + rect.w, Math.max(rect.x, v));
  const clampY = (v) => Math.min(rect.y + rect.h, Math.max(rect.y, v));
  const run = {stop: false};
  run.done = (async () => {
    let p = from;
    for (const leg of legs.slice(0, 12)) {
      if (run.stop || !Number.isFinite(leg?.dx) || !Number.isFinite(leg?.dy)) break;
      const to = {x: clampX(p.x + leg.dx), y: clampY(p.y + leg.dy)};
      const drawn = await cdpMove({tabId}, p.x, p.y, to.x, to.y, Math.min(2000, Math.max(0, leg.ms || 0)), false, () => run.stop);
      p = lastDrawn.get(tabId) || to;
      lastPos.set(tabId, p);
      if (!drawn) break;
    }
  })();
  hoverRuns.set(tabId, run);
  try { await run.done; } finally { if (hoverRuns.get(tabId) === run) hoverRuns.delete(tabId); }
  return !run.stop;
}

// How long to let the page settle after the debugger infobar appears. Only ever paid once per tab.
const ATTACH_SETTLE_MS = 450;

function cdpClick(tabId, x, y, travelMs = 0) {
  return new Promise((resolve, reject) => {
    if (!tabId) return reject(new Error('no tabId'));
    cdpInputTabs.add(tabId);
    const target = {tabId};
    const send = async () => {
      try {
        await stopHover(tabId);   // a think-time drift ends where the reach for this square begins
        // first click on a fresh tab: no known cursor pos -- start a short hop away so there's still travel
        const from = lastPos.get(tabId) || {x: x - 40 - Math.random() * 40, y: y - 30 - Math.random() * 30};
        const opts = {x, y, button: 'left', clickCount: 1};
        // ONE SCHEDULING SLOT, NOT FOUR. Every `await` here needs this worker's process scheduled
        // again, and that process is only busy when a WASM engine is running in the offscreen
        // document beside it. With a NATIVE engine it is idle, so a loaded machine deprioritises it
        // and each resumption waits hundreds of ms -- measured: workerMs 1365 with 19ms of it inside
        // chrome.debugger, and the same load stretched this worker's own i18n load from ~10ms to
        // 3.8s. The click path is identical for both engines; only the process's state differs.
        //
        // The DevTools protocol keeps command order per session, so a snap click's events can be
        // issued in ONE task and awaited together instead of one at a time. Only when the path is a
        // snap (travelMs <= CDP_SNAP_MS): a real path has to be PACED, and pacing is what the awaits are for.
        const deadline = Date.now() + Math.max(0, travelMs) + CDP_CLICK_GRACE_MS;
        const expired = () => Date.now() > deadline;
        if (travelMs <= CDP_SNAP_MS) {
          const evts = (travelMs > 0 && !moveStalled.has(tabId)) ? [{type: 'mouseMoved', x, y, button: 'none'}] : [];
          evts.push({...opts, type: 'mousePressed'});
          lastPos.set(tabId, {x, y});
          await Promise.all(evts.map(e => cdpDispatch(target, e)));
          // ONE extra scheduling slot, bought deliberately. Batching the three events was worth it
          // because each await costs this worker a resumption it may wait hundreds of ms for under
          // load; the release still cannot be batched with the press, because the whole point is
          // that a measurable gap separates them. One slot, not the three the pathed branch pays.
          await cdpSleep(clickHoldMs());
          await cdpDispatch(target, {...opts, type: 'mouseReleased'});
          return resolve();
        }
        const dwell = clickDwellMs(), hold = clickHoldMs();
        const drawn = await cdpMove(target, from.x, from.y, x, y, carvePath(Math.max(0, travelMs), dwell, hold), false, expired);
        lastPos.set(tabId, {x, y});
        // The path may have been parked on a hidden tab until now; see CDP_CLICK_GRACE_MS.
        if (expired()) throw new Error('click expired before it was pressed');
        await cdpSleep(dwell);                    // the hand lands and settles before it presses
        // PRESS WHERE THE CURSOR IS. The path ends a fraction of a pixel off the nominal target
        // because every waypoint is jittered; pressing on the nominal target put a sub-pixel jump
        // between the last mousemove and the press. Still inside the square either way -- this is
        // about the two events agreeing, not about where the click lands.
        // ONLY WHEN THE PATH RAN TO ITS END. A path cut short (the tab stopped answering moves, or
        // moveStalled already held it so nothing was drawn) leaves lastDrawn on the waypoint that
        // stalled, which sits next to the PREVIOUS click's square: pressing there selected the piece
        // moved last turn. Such a click presses on its nominal target, as cdpMove's header promises.
        const end = (CDP_PRESS_AT_PATH_END && drawn) ? (lastDrawn.get(tabId) || {x, y}) : {x, y};
        const press = {...opts, x: end.x, y: end.y};
        await cdpDispatch(target, {...press, type: 'mousePressed'});
        await cdpSleep(hold);
        await cdpDispatch(target, {...press, type: 'mouseReleased'});
        resolve();
      } catch (e) { reject(e); }
    };
    cdpAttach(tabId).then(send, reject);
  });
}

// Press at the origin, travel with the button DOWN, release at the destination.
//
// Click-click is not enough on chess.com's variants board: a plain move registers, but a CAPTURE
// does not -- you have to drag the piece onto the one it takes. That is what "it fails to reach some
// squares" was: every quiet move worked and every capture silently did nothing.
function cdpDrag(tabId, x1, y1, x2, y2, travelMs = 0) {
  return new Promise((resolve, reject) => {
    if (!tabId) return reject(new Error('no tabId'));
    cdpInputTabs.add(tabId);
    const target = {tabId};
    const send = async () => {
      let pressed = false, released = false;
      try {
        await stopHover(tabId);   // as in cdpClick
        const from = lastPos.get(tabId) || {x: x1 - 40 - Math.random() * 40, y: y1 - 30 - Math.random() * 30};
        const deadline = Date.now() + Math.max(0, travelMs) + CDP_CLICK_GRACE_MS;
        const expired = () => Date.now() > deadline;
        // Reach for the piece, then carry it: the budget is split so the whole gesture still costs
        // what the caller's move-time budget says, exactly like the two clicks it replaces.
        const reach = Math.max(0, travelMs) * 0.35, carry = Math.max(0, travelMs) * 0.65;
        await cdpMove(target, from.x, from.y, x1, y1, reach, false, expired);
        if (expired()) throw new Error('drag expired before it was pressed');
        pressed = true;
        await cdpDispatch(target, {type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1});
        await cdpMove(target, x1, y1, x2, y2, carry, true, expired);
        // A STALE DRAG LETS GO WHERE IT PICKED UP, never at the destination: dropping a piece on a
        // square for a move the page has already given up on would play it.
        const [rx, ry] = expired() ? [x1, y1] : [x2, y2];
        // Land ON the destination before releasing: the eased path stops a hair short of it. Skipped
        // for a tab that stopped answering moves -- the release carries the coordinates itself.
        if (!expired() && !moveStalled.has(tabId)) {
          await cdpDispatch(target, {type: 'mouseMoved', x: x2, y: y2, button: 'left', buttons: 1});
        }
        released = true;
        await cdpDispatch(target, {type: 'mouseReleased', x: rx, y: ry, button: 'left', buttons: 0, clickCount: 1});
        lastPos.set(tabId, {x: rx, y: ry});
        resolve();
      } catch (e) {
        // NEVER LEAVE THE BUTTON DOWN. A throw between press and release (debugger detached, a
        // command rejected) used to strand the page with a held button and a half-finished drag.
        // Best effort, at the origin so nothing is dropped anywhere.
        if (pressed && !released) {
          cdpDispatch(target, {type: 'mouseReleased', x: x1, y: y1, button: 'left', buttons: 0, clickCount: 1})
            .catch(() => { /* already gone */ });
        }
        reject(e);
      }
    };
    cdpAttach(tabId).then(send, reject);
  });
}

// Attach the debugger, resolving only once the page has settled underneath the infobar it raises.
// Split out from cdpClick so a move can raise the bar BEFORE it measures any squares: the bar shrinks
// the viewport, chess.com re-sizes the board to fit, and coordinates taken before that point aim at
// where the square used to be. Idempotent and cached, so only the first call per tab ever waits.
// THE PROMISE IS CACHED, not just the flag. `attached` is set in the attach callback, BEFORE the
// settle, so a second caller inside those 450 ms (a move's cdpWarm while puzzleNetEnable attaches
// the same tab) was answered at once and measured squares while the board was still re-laying out
// under the bar (audit 3.1.331 BACKGROUND-3). Every caller in that window now gets the same promise.
const attaching = new Map();   // tabId -> the attach still inside its settle
function cdpAttach(tabId) {
  if (attaching.has(tabId)) return attaching.get(tabId);
  if (attached.has(tabId)) return Promise.resolve();
  const p = new Promise((resolve, reject) => {
    chrome.debugger.attach({tabId}, '1.3', () => {
      // "Another debugger is already attached" is fine -- we stay attached after the first click
      if (chrome.runtime.lastError && !/already attached/i.test(chrome.runtime.lastError.message)) {
        // Marked so the click relay can say "refused" rather than "failed": an attach Chrome turns
        // down (another extension's frame in the page, a policy) fails the same way every time, so
        // the move must not be re-issued in a loop (audit 3.1.330 SWALLOW-1).
        const err = new Error(chrome.runtime.lastError.message);
        err.attachRefused = true;
        return reject(err);
      }
      attached.add(tabId);
      setTimeout(resolve, ATTACH_SETTLE_MS);
    });
  });
  attaching.set(tabId, p);
  const settled = () => { if (attaching.get(tabId) === p) attaching.delete(tabId); };
  p.then(settled, settled);
  return p;
}
chrome.debugger.onDetach?.addListener((src) => {
  if (src.tabId) { attaching.delete(src.tabId); attached.delete(src.tabId); cdpInputTabs.delete(src.tabId); lastPos.delete(src.tabId); puzzleNetTabs.delete(src.tabId); moveStalled.delete(src.tabId); }
});

// --- reading puzzle payloads over the debugger -----------------------------------------------------
// WHY THIS EXISTS RATHER THAN A PAGE PATCH. The page-world probe wraps fetch, XHR and the Response
// body readers, and on most sites that is enough. On chess.com's Puzzle Rush it is not: their bundle
// takes its own reference to fetch before a MAIN-world content script can install, so the request
// that carries the puzzles never passes through anything we own. Measured repeatedly -- 16-20KB of
// puzzles returned by /callback/tactics/challenge/puzzles while the probe recorded seen=0.
//
// The debugger sees the response whatever the page did to get it. We already hold that permission and
// already stay attached for autoplay's clicks, so the cost here is the attachment lasting while a
// puzzle page is open, which is exactly what the setting is for. It is OPT-IN and off by default: the
// attachment raises Chrome's "being debugged" infobar, and that is the user's call to make, not ours.
const puzzleNetTabs = new Set();          // tabs we have enabled the Network domain on
const PUZZLE_BODY_URL = /\/(callback\/tactics|puzzles?|tactics|training|storm|racer)\b|challenge\/puzzles|puzzle/i;
const PUZZLE_BODY_MAX = 4e6;
// Diagnostics only, parallel to the content script's counters: "off", "attached but the page sent
// nothing", and "sent bodies we forwarded" are three different states and one flag cannot tell them
// apart. Read via self.puzzleNetDebug().
const puzzleNet = {matched: 0, forwarded: 0, urls: []};
self.puzzleNetDebug = () => ({tabs: [...puzzleNetTabs], ...puzzleNet, urls: puzzleNet.urls.slice(-6)});

// Both toggles, read fresh: values are JSON strings in this store, and "false" is a truthy string.
async function puzzleNetWanted() {
  try {
    const c = await chrome.storage.local.get(['puzzle_mode', 'puzzle_capture', 'puzzle_capture_cdp']);
    const on = (k) => { try { return JSON.parse(c[k] ?? 'false') === true; } catch (e) { return false; } };
    return on('puzzle_mode') && on('puzzle_capture') && on('puzzle_capture_cdp');
  } catch (e) { return false; }
}

// The page-world puzzle probe wraps fetch, XHR, WebSocket and Response, all of it readable by the
// page, so it exists only while Puzzle Capture is on. As a static manifest entry it ran on every
// lichess and chess.com page for everyone and read no setting. Reconciled at every worker start and
// on install, so an update cannot leave the registration out of step with the setting.
//
// PUZZLE PAGES ONLY. Registered for whole sites it patched every live game too, with Puzzle Mode off
// and in toolbar-popup mode, where the capture is never used (audit 3.1.329 PAGE-2). The routes are
// the content script's isPuzzlePage(), the same set that switches Puzzle Mode on. Not gated on
// Puzzle Mode itself: that switches on only after the first puzzle page has loaded, too late for a
// document_start script. A registration from an older version with the whole-site matches is
// narrowed in place.
const PUZ_PROBE_ID = 'pz';
// ONE route table for the probe registration and for the debugger capture's PUZZLE_PAGE_URL below.
// The capture kept a regex of its own without lichess /streak and chess.com /daily, so it never
// attached on Puzzle Streak or the Daily Puzzle, and its navigate-away detach took those for other
// sites (audit 3.1.329 X2-1). A test pins both against the content script's isPuzzlePage().
// /daily is chess.com's Daily Puzzle; daily GAMES live under /game/daily.
const PUZZLE_ROUTES = {
  'lichess.org': ['training', 'storm', 'racer', 'streak'],
  'www.chess.com': ['puzzles', 'lessons/practice', 'daily', 'daily-chess-puzzle'],
  'chess.com': ['puzzles', 'lessons/practice', 'daily', 'daily-chess-puzzle'],
};
// A match pattern is a prefix, so a route another one already covers (daily-chess-puzzle) adds none.
const PUZ_PROBE_MATCHES = Object.entries(PUZZLE_ROUTES).flatMap(([h, rs]) =>
  rs.filter(r => !rs.some(o => o !== r && r.startsWith(o))).map(r => `*://${h}/${r}*`));
const PUZZLE_PAGE_URL = (url) => {
  let u;
  try { u = new URL(url); } catch (e) { return false; }
  const rs = /^https?:$/.test(u.protocol) && PUZZLE_ROUTES[u.hostname];
  return !!rs && rs.some(r => u.pathname === '/' + r || u.pathname.startsWith('/' + r + '/'));
};
let puzProbeChain = Promise.resolve();   // one at a time: a quick off-on must not race its own register
function syncPuzProbe() {
  puzProbeChain = puzProbeChain.then(async () => {
    try {
      const {puzzle_capture: v} = await chrome.storage.local.get('puzzle_capture');
      let want = false;
      try { want = JSON.parse(v ?? 'false') === true; } catch (e) { /* not a value we wrote */ }
      const reg = await chrome.scripting.getRegisteredContentScripts({ids: [PUZ_PROBE_ID]});
      const have = reg.length > 0;
      const sameMatches = have && [...(reg[0].matches || [])].sort().join() === [...PUZ_PROBE_MATCHES].sort().join();
      if (want && !have) {
        await chrome.scripting.registerContentScripts([{
          id: PUZ_PROBE_ID, matches: PUZ_PROBE_MATCHES,
          js: ['src/scripts/puz-probe.js'], world: 'MAIN', runAt: 'document_start', persistAcrossSessions: true,
        }]);
      } else if (want && !sameMatches) {
        await chrome.scripting.updateContentScripts([{id: PUZ_PROBE_ID, matches: PUZ_PROBE_MATCHES}]);
      } else if (!want && have) {
        await chrome.scripting.unregisterContentScripts({ids: [PUZ_PROBE_ID]});
      }
    } catch (e) { console.warn('Puzzle probe registration failed:', e); }
  });
  return puzProbeChain;
}
syncPuzProbe();
chrome.runtime.onInstalled.addListener(() => { syncPuzProbe(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.puzzle_capture) syncPuzProbe();
  // Any of the three switched off stops the debugger capture on tabs already watched. Only the probe
  // registration followed the setting, so an attached puzzle tab kept having its puzzle responses
  // read and injected into the page as m7 events until it left puzzle pages (audit 3.1.328 SYS-3).
  // Switched back on, it re-arms tabs already on a puzzle page (puzzleNetRearm).
  if (area === 'local' && (changes.puzzle_mode || changes.puzzle_capture || changes.puzzle_capture_cdp)) {
    puzzleNetWanted().then(want => {
      if (!want) for (const id of [...puzzleNetTabs]) puzzleNetStop(id);
      else puzzleNetRearm();
    });
  }
});

// The only other way in is a puzzle page load finishing, so a tab already on a puzzle page when the
// capture was switched on stayed uncaptured until a reload: a Rush/Storm/Racer run is one page for
// the whole run, and Puzzle Mode's auto-switch stops the capture whenever another board tab is
// viewed and turns it back on when the puzzle tab is. Its solutions then came from the database or
// the engine with nothing said (audit 3.1.330 SYSA-1, PAGEB-2). Enabling an armed tab is a no-op.
function puzzleNetRearm() {
  try {
    chrome.tabs.query({}, (tabs) => {
      if (chrome.runtime.lastError) return;
      for (const t of tabs || []) {
        if (t.id != null && PUZZLE_PAGE_URL(t.url || '')) puzzleNetEnable(t.id).catch(() => { /* declined */ });
      }
    });
  } catch (e) { /* no tabs API in this context */ }
}

// AN MV3 WORKER RESTART EMPTIES THESE SETS, BUT THE DEBUGGER ATTACHMENT SURVIVES -- it belongs to
// the extension, not to this worker instance. After a restart the onEvent guard below dropped every
// body from a tab that was still genuinely attached and streaming, and nothing ever re-armed it:
// capture went silently dark for the rest of the session (audit finding #8, 2026-08-26). Module
// top-level runs on every worker start, so the reconciliation happens exactly when the state was
// lost. A puzzle tab is adopted only while the capture is wanted: an attached puzzle tab can also be
// one Autoplay clicked in, or one whose capture was switched off (Network disabled, still attached),
// and adopting it with the capture off only gets it stopped later (audit 3.1.329 SYS-4).
try {
  chrome.debugger.getTargets(async (targets) => {
    if (chrome.runtime.lastError) return;
    const ours = (targets || []).filter(t => t.attached && t.tabId);
    for (const t of ours) attached.add(t.tabId);
    if (!(await puzzleNetWanted())) return;
    for (const t of ours) if (PUZZLE_PAGE_URL(t.url || '')) puzzleNetTabs.add(t.tabId);
  });
} catch (e) { /* no debugger permission granted yet */ }

// The capture off, the tab kept. An attachment only the capture used is dropped with it: once the
// tab is out of puzzleNetTabs the navigate-away detach below never looks at it again, so the bar
// stayed up for the life of the tab (audit 3.1.329 PAGE-1). One Autoplay's clicks have used stays
// attached with Network off, as every click attachment does.
function puzzleNetStop(tabId) {
  if (!cdpInputTabs.has(tabId)) return puzzleNetDetach(tabId);
  puzzleNetTabs.delete(tabId);
  try { chrome.debugger.sendCommand({tabId}, 'Network.disable', {}, () => void chrome.runtime.lastError); } catch (e) { /* gone */ }
}

function puzzleNetDetach(tabId) {
  puzzleNetTabs.delete(tabId);
  attaching.delete(tabId);   // our own detach fires no onDetach: a later attach must not reuse it
  attached.delete(tabId);
  cdpInputTabs.delete(tabId);
  lastPos.delete(tabId);
  try { chrome.debugger.detach({tabId}, () => void chrome.runtime.lastError); } catch (e) { /* gone */ }
}

// A puzzle page finished loading: if the user asked for it, stay attached and watch the network.
chrome.tabs?.onUpdated?.addListener(async (tabId, info, tab) => {
  const url = tab?.url || '';
  if ((info.url !== undefined || info.status === 'complete')
      && puzzleNetTabs.has(tabId) && !PUZZLE_PAGE_URL(url)) {
    puzzleNetDetach(tabId);
    return;
  }
  if (info.status !== 'complete') return;
  if (!PUZZLE_PAGE_URL(url)) return;
  if (!(await puzzleNetWanted())) { if (puzzleNetTabs.has(tabId)) puzzleNetStop(tabId); return; }
  try { await puzzleNetEnable(tabId); } catch (e) { /* the user can decline the attachment */ }
});

// Network.enable is sent on every puzzle page load, even for a tab already in the set. Being in the
// set does not prove Network is on there: the restart reconciliation above adopts attached puzzle
// tabs without knowing, and the early return this had then kept capture dark in that tab for good
// (audit 3.1.329 SYS-4). Enabling an enabled domain is a no-op.
//
// The page and the setting are read AGAIN after the attach settle. Both teardowns (leaving puzzle
// pages, switching the capture off) act only on tabs already in the set, and the tab joins it only
// here, so a tab that left within that half second, or a capture switched off in it, stayed attached
// and read on a game page until its next navigation (audit 3.1.330 PAGEB-3).
async function puzzleNetEnable(tabId) {
  await cdpAttach(tabId);
  await new Promise((res) => chrome.debugger.sendCommand({tabId}, 'Network.enable', {}, () => {
    void chrome.runtime.lastError; res();
  }));
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !PUZZLE_PAGE_URL(tab.url || '') || !(await puzzleNetWanted())) { puzzleNetStop(tabId); return; }
  puzzleNetTabs.add(tabId);
}

// Inject a body straight into the page's MAIN world, where the probe lives. It MUST land in the
// main world: a content script cannot pass an event detail to the page (isolated->main hands over
// null), so bouncing through the content script silently dropped the body. executeScript's args
// cross worlds cleanly, and the dispatch then happens in the same world as the listener.
//
// ON THE PROBE'S OWN RANDOM CHANNEL, `<sid>c`, never a fixed name. A fixed `m7` told any page
// listening for it that the debugger capture was running in that tab, and went to the page alone
// where no probe was loaded (audit 3.1.330 PAGEA-7). The worker cannot know the id, but the content
// script took it from the probe's announce, and both content scripts and executeScript's default
// world share one isolated world per document: one read there gives the id AND the document it
// belongs to, so the body goes to that document only. No id (no probe announced in this document)
// is asked again briefly, for a body read before the announce landed, then the body is dropped.
const PUZZLE_SID_RETRY_MS = 700, PUZZLE_SID_TRIES = 3;
async function puzzleNetDeliver(tabId, body, tries = 0) {
  let sid = null, documentId;
  try {
    const [r] = await chrome.scripting.executeScript({target: {tabId},
      func: () => (typeof puzSid === 'string' ? puzSid : null)});
    sid = r && r.result;
    documentId = r && r.documentId;
  } catch (e) { return; }   // tab navigated or closed
  if (typeof sid !== 'string' || !/^[A-Za-z0-9]{1,24}$/.test(sid)) {
    if (tries < PUZZLE_SID_TRIES) setTimeout(() => puzzleNetDeliver(tabId, body, tries + 1), PUZZLE_SID_RETRY_MS);
    return;
  }
  try {
    await chrome.scripting.executeScript({
      target: documentId ? {tabId, documentIds: [documentId]} : {tabId}, world: 'MAIN',
      func: (name, body) => { try { document.dispatchEvent(new CustomEvent(name, {detail: body})); } catch (e) { /* */ } },
      args: [sid + 'c', body],
    });
  } catch (e) { /* that document is gone */ }
}

chrome.debugger.onEvent?.addListener((src, method, params) => {
  if (method !== 'Network.responseReceived' || !src.tabId || !puzzleNetTabs.has(src.tabId)) return;
  try {
    const url = params?.response?.url || '';
    const mime = params?.response?.mimeType || '';
    if (!/json/i.test(mime) || !PUZZLE_BODY_URL.test(url)) return;
    puzzleNet.matched++;
    puzzleNet.urls.push(url.replace(/^https?:\/\/[^/]+/, '').slice(0, 80));
    // The body is only fetchable for a short window after the response lands, so ask straight away
    // rather than waiting for loadingFinished.
    setTimeout(() => {
      chrome.debugger.sendCommand({tabId: src.tabId}, 'Network.getResponseBody',
        {requestId: params.requestId}, (r) => {
          if (chrome.runtime.lastError || !r || r.base64Encoded || typeof r.body !== 'string') return;
          if (!r.body || r.body.length > PUZZLE_BODY_MAX) return;
          puzzleNet.forwarded++;
          puzzleNetDeliver(src.tabId, r.body);
        });
    }, 60);
  } catch (e) { /* a diagnostic path must never break the worker */ }
});

// Free a panel's offscreen engine when its tab closes (the popup iframe is gone with it). Tab events
// don't need the "tabs" permission. clientId == String(tabId), matching ENGINE_CLIENT in popup.js.
chrome.tabs.onRemoved.addListener((tabId) => {
  warmRefused.delete(tabId);
  editPanelTabs((panelTabs) => {
    if (panelTabs[tabId]) { delete panelTabs[tabId]; return panelTabs; }
  });
  chrome.runtime.sendMessage({toOffscreen: true, clientId: String(tabId), cmd: 'dispose'},
    () => void chrome.runtime.lastError);
  // the panel's Maia second-inference client shares the tab's lifetime under its own id
  chrome.runtime.sendMessage({toOffscreen: true, clientId: String(tabId) + ':m2', cmd: 'dispose'},
    () => void chrome.runtime.lastError);
  // ...and so does the human-reply Maia client (threat analysis asking "what would a human do")
  chrome.runtime.sendMessage({toOffscreen: true, clientId: String(tabId) + ':hr', cmd: 'dispose'},
    () => void chrome.runtime.lastError);
  chrome.runtime.sendMessage({toOffscreen: true, clientId: String(tabId) + ':bn', cmd: 'dispose'},
    () => void chrome.runtime.lastError);
  // ...and the Evals on Your Arrows engine
  chrome.runtime.sendMessage({toOffscreen: true, clientId: String(tabId) + ':ua', cmd: 'dispose'},
    () => void chrome.runtime.lastError);
});

// --- Offscreen engine host (N1). An offscreen document is an invisible EXTENSION-ORIGIN page, so it
// gets cross-origin isolation (SharedArrayBuffer) from the manifest COEP/COOP -- but is NOT an
// in-page iframe, so no browsing context is countable by the site (defeats issue #35 §3.1/§3.3).
// Phase 1 just stands it up and runs the probe; later phases move the real engine here.
async function hasOffscreen() {
  if (!chrome.runtime.getContexts) return false; // older Chrome: assume none, createDocument will guard
  const ctx = await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']});
  return ctx.length > 0;
}
// ONE CREATE IN FLIGHT, SHARED. The worker calls this at top level on every wake, and the panel
// asks for it too; two overlapping calls used to see "a document exists" (it is still loading) or
// hit "Only a single offscreen document may be created", and resolve AT ONCE -- 21 ms against the
// real 251 ms load in simulation. The panel then sent `init` before offscreen.js had a listener and
// the engine never started, until the silence watchdog rebuilt it. Everyone now waits on the one
// create, which is Chrome's own documented pattern for offscreen documents.
let offscreenCreating = null;
async function ensureOffscreen() {
  if (offscreenCreating) return offscreenCreating;
  offscreenCreating = (async () => {
    try {
      if (await hasOffscreen()) return;
      await chrome.offscreen.createDocument({
        url: 'src/offscreen/offscreen.html',
        reasons: ['WORKERS'], // the engine spawns pthread web workers
        justification: 'Runs the WASM chess engine off the page so the panel needs no in-page iframe.',
      });
    } catch (e) {
      // a create racing one from before this worker woke still throws "Only a single..." -- benign
      console.log('[Mephisto] ensureOffscreen:', String(e));
    }
  })().finally(() => { offscreenCreating = null; });
  return offscreenCreating;
}
// Every cold start pays for this, so it is worth knowing what it costs before assuming it is free.
ensureOffscreen().then(() => mark('offscreen')).finally(saveStartup);

// UI mode toggle (Settings -> General). Two ways to show the panel:
//   'floating' (default) -- an in-page overlay injected on toolbar click. Richer UX, but the panel
//               and its iframe live in the page DOM (a larger, page-detectable footprint).
//   'popup'    -- the classic toolbar bubble. It renders in the browser's own chrome, so the page
//               has NO handle to it at all (zero page footprint = the "safer" mode).
// Implemented purely with chrome.action.setPopup: when a popup is SET the icon opens the bubble and
// onClicked never fires; when it's CLEARED onClicked fires and we inject the overlay. The service
// worker can't read the popup's localStorage, so this one setting lives in chrome.storage.local.
function applyUiMode(mode) {
  chrome.action.setPopup({popup: mode === 'popup' ? 'src/popup/popup.html' : ''});
}
// re-applied on every service-worker spin-up (top-level), so the mode survives SW restarts
chrome.storage.local.get('ui_mode', ({ui_mode}) => applyUiMode(ui_mode || 'floating'));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.ui_mode) return;
  const mode = changes.ui_mode.newValue || 'floating';
  applyUiMode(mode);
  if (mode === 'popup') { // tear down any overlay that's open when the user switches to the safe mode
    chrome.tabs.query({}, tabs => tabs.forEach(t => t.id &&
      chrome.tabs.sendMessage(t.id, {closeOverlay: true}, () => void chrome.runtime.lastError)));
    editPanelTabs(() => ({}));   // ...including tabs that could not hear it (SYS-2); queued behind any open in flight
  }
});

// Floating mode only: clicking the icon toggles the draggable in-page overlay. (In popup mode a
// popup is set, so this listener never fires -- Chrome shows the bubble instead.)
chrome.action.onClicked.addListener(function (tab) {
  if (!tab.id) return;
  chrome.tabs.sendMessage(tab.id, {toggleOverlay: true}, () => void chrome.runtime.lastError);
});

// --- Native messaging (opt-in full-power native engines), owned HERE in the service worker
// (connectNative() from a content script is torn down by Chrome). A persistent Port pipes BOTH ways
// so a host can STREAM many frames per request (one per search depth) to the panel: panel Port <->
// this worker <-> native stdio port. Keyed by port name so each engine gets its own host. The
// default WASM engines need none of this; native engines need a host set up once (per OS, see the README).
function nativeTrace(dir, name, frame) {
  try {
    const t = new Date().toISOString().slice(11, 23);
    const f = frame || {};
    // the interesting fields, flattened -- a whole `lines` array per info frame is unreadable
    const brief = {};
    for (const k of ['id', 'innerId', 'cmd', 'fen', 'time', 'moves', 'bestmove', 'threat',
                     'done', 'error', 'fatal']) {
      if (f[k] !== undefined) brief[k] = f[k];
    }
    if (f.info) brief.info = `depth ${f.info.depth ?? '?'} pv ${(f.info.pv || []).slice(0, 2).join(' ')}`;
    if (f.options) brief.options = f.options;
    if (f.replies) brief.replies = f.replies.length + ' pairs';
    console.log(`[uci ${t}] ${dir} ${name}`, brief);
  } catch (e) { /* tracing must never break the relay */ }
}

const NATIVE_HOSTS = {
  // native-messaging host names allow only [a-z0-9._] -- NO hyphens -> underscores in the app id
  'sf-native': {app: 'com.sf_native.host', label: 'Stockfish (native)'},
  'fairy-native': {app: 'com.fairy_native.host', label: 'Fairy-Stockfish (native)'},
  'rodent-native': {app: 'com.rodent_native.host', label: 'Rodent IV (native)'},
  // four-player chess -- setup per OS is in the README's four-player section
  'tetrarch-native': {app: 'com.tetrarch.host', label: 'Tetrarch (4-player)'},
};
const nativePorts = {};              // port name -> native stdio Port
const popupPortsByName = {};         // port name -> Set of popup Ports
// ONE native host serves every tab -- that is the point, they share one engine process -- and replies
// used to be BROADCAST to all of them, matched by id at the far end. But each panel numbers its own
// requests from 1, so two tabs both had a request 1 in flight and each accepted the other's frames as
// its own: evaluations, and the bestmove that follows them, delivered to the wrong board.
//
// The ids are therefore rewritten here rather than trusted. Every request going out is given an id
// unique to THIS worker, and the reply is renumbered back to whatever the asking panel called it. That
// makes the routing exact instead of probable: two panels may both use id 1 and it still cannot be
// ambiguous, which "make the panels pick different numbers" could only ever make unlikely.
// outer id -> {port, innerId, at, budget}
const nativeRequestOwner = new Map();
let nativeSeq = 0;

// AN ABANDONED SEARCH NEVER SPENDS ITS ID. An entry is deleted on the terminal reply, on a
// postMessage throw, or when the asking port disconnects -- so a request whose host simply never
// answers (a crashed engine, a superseded search the host dropped) leaks one entry for the life of
// the worker. That is what the `owners=` gauge below was put there to show, and it does climb.
//
// Swept by AGE at insertion rather than on a timer: an MV3 service worker is killed and restarted
// at the browser's discretion, so a setInterval here is not a thing that can be relied on, and the
// only moment that matters is when the map is about to grow. No live search runs for ten minutes
// (the panel's own native release is rt + 6000ms), so anything older than that is dead by
// definition. ponytail: a linear scan of a map that holds single digits in practice.
// EXCEPT A REQUEST THAT ASKED FOR LONGER. The Analysis page's native `go infinite` stand-in asks
// the host for an hour (NATIVE_INFINITE_MS), so after ten minutes its owner was swept: every later
// info frame and the terminal one fell to the broadcast path under the worker's id, which no
// NativeEngine knows, and were dropped -- the lines froze with the search still running, and the
// next stop() waited out its 8 s race (audit 3.1.330 SWALLOW-6). So each owner carries the
// request's own `time` budget, and is swept only once that budget plus the same ten minutes is gone.
const NATIVE_OWNER_MAX_AGE_MS = 10 * 60 * 1000;

function sweepNativeOwners(now = Date.now()) {
  for (const [id, o] of nativeRequestOwner) {
    if (now - (o.at || 0) > (o.budget || 0) + NATIVE_OWNER_MAX_AGE_MS) nativeRequestOwner.delete(id);
  }
}
// THE WORKER'S OWN LOAD, because nothing has ever reported it. A native engine's frames are relayed
// HERE, one per search depth, on the same single thread that dispatches every click -- so "clicks
// get slower the longer the game runs" and "it stays slow in the next game" are both questions about
// numbers only this file can see. Counted, never inferred.
// WHERE A CLICK'S TIME ACTUALLY GOES. A click is two costs and they need opposite fixes:
//   hop  = page -> worker. Big means the worker was asleep or busy, and the fix is here.
//   cdp  = chrome.debugger.sendCommand. Big means the RENDERER is busy -- input dispatch is handled
//          by the page's main thread, so a blocked page makes a trivial click take seconds, and no
//          amount of work in this file would help.
// Worst-case is what matters, not the average: one 3s command is the timeout.
let hopWorstMs = 0, hopLastMs = 0;
let cdpWorstMs = 0, cdpCalls = 0, cdpTotalMs = 0;
// A COMMAND THAT NEVER CALLS BACK IS INVISIBLE to the stats above, and that is exactly the failure:
// the averages stay at single-digit ms while a click sits at 3s and hits the panel's cap. Input
// dispatch is executed by the PAGE's renderer, so a hang here means the renderer stopped servicing
// input -- nothing in this worker can be the cause OR the fix. Counted separately so it stops
// hiding behind a healthy average.
// Screen reading, split into the browser's encode and the model's inference (see captureAndRecognize)
let snapCaptureMs = 0, snapRecogniseMs = 0, snapBytes = 0, snapStages = null;
// Quality for the capture. Verified reading exact FENs down at q20 when the model was integrated,
// so this is not near the edge; lower would shrink the frame further for no measured gain in accuracy.
const SNAP_JPEG_QUALITY = 80;
let cdpPending = 0, cdpHung = 0;
const CDP_HUNG_MS = 1000;
let nativeFramesIn = 0;       // frames received from any native host since this worker started
let nativeFramesOut = 0;      // ...and how many panel messages they turned into
let nativeFramesRecent = [];  // arrival times in the last second, for a live rate
const workerStarted = Date.now();

function workerLoadLine() {
  const now = Date.now();
  nativeFramesRecent = nativeFramesRecent.filter(t => now - t < 1000);
  const peers = Object.entries(popupPortsByName).map(([n, s]) => `${n}:${s.size}`).join(',') || 'none';
  return [
    `frames=${nativeFramesIn}`,
    `fanout=${nativeFramesOut}`,
    `rate=${nativeFramesRecent.length}/s`,
    `owners=${nativeRequestOwner.size}`,   // leaks one per ABANDONED search: watch it climb
    // the three archive/streamer caches, which are keyed on a name that changes every game. Read
    // this after a session: it should PLATEAU at the caps, not track the opponents faced.
    `books=${playerBookCache.size}/${oppPrepCache.size}/${streamerCache.size}`,
    `panels=${peers}`,
    `attached=${attached.size}`,
    `hop=${hopLastMs}/${hopWorstMs}ms`,                                   // last / worst page->worker
    `cdp=${cdpCalls ? Math.round(cdpTotalMs / cdpCalls) : 0}/${cdpWorstMs}ms`, // avg / worst debugger call
    `cdpHung=${cdpHung}`,        // dispatches that took over a second -- the renderer stalling
    `cdpPending=${cdpPending}`,  // ...and any still outstanding right now
    `snap=${snapCaptureMs}+${snapRecogniseMs}ms/${Math.round(snapBytes / 1024)}KB`, // capture + recognise
    snapStages ? `stages=decode${snapStages.decodeMs}/detect${snapStages.detectMs}/read${snapStages.readMs}`
               + `${snapStages.cachedBox ? '(box cached)' : ''}${snapStages.boxMisses ? ` misses=${snapStages.boxMisses}` : ''}`
               : 'stages=none',
    `up=${Math.round((now - workerStarted) / 1000)}s`,
  ].join('  ');
}

// `name` is a relay key: the engine's port name, or `<engine>#options<n>` for an options-page port
// (see onConnect below); the host is chosen by the engine part.
function ensureNative(name) {
  if (nativePorts[name]) return nativePorts[name];
  const {app, label} = NATIVE_HOSTS[name.split('#')[0]];
  const np = chrome.runtime.connectNative(app);
  nativePorts[name] = np;
  const peers = () => popupPortsByName[name] || new Set();
  np.onMessage.addListener(frame => {
    nativeFramesIn++;
    nativeFramesRecent.push(Date.now());
    nativeTrace('<- host', name, frame);
    const owner = (frame && frame.id != null) ? nativeRequestOwner.get(frame.id) : null;
    if (owner) {
      // An `info` frame is one of many for this request; anything else is its terminal reply, so the
      // id is spent. Also dropped when the port disconnects, so a request that never completes
      // (engine died mid-search) cannot pin the entry forever.
      if (!frame.info) nativeRequestOwner.delete(frame.id);
      // renumber back to what the asking panel called it -- it knows nothing of our numbering
      try { nativeFramesOut++; owner.port.postMessage({...frame, id: owner.innerId}); } catch (e) { nativeRequestOwner.delete(frame.id); }
      return;
    }
    // No known owner: an unsolicited frame, or one whose asker has gone. Broadcast as before --
    // this is the path `{fatal: ...}` and any host-initiated message takes.
    // EXCEPT A FRAME THAT CARRIES AN ID. That id is the worker's outer number for a request whose
    // asker disconnected or was swept, and every peer matches frames by its OWN inner ids: a peer
    // whose pending request happened to have that number took another tab's info and bestmove as
    // its own (audit 3.1.331 BACKGROUND-2). Nobody can claim it correctly, so it goes nowhere.
    if (frame && frame.id != null) { nativeTrace('<- dropped (no owner)', name, frame); return; }
    for (const p of peers()) { try { p.postMessage(frame); } catch (e) { /* port gone */ } }
  });
  np.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError;
    delete nativePorts[name];
    console.warn(`[uci] ${name} native host DISCONNECTED`,
                 chrome.runtime.lastError ? chrome.runtime.lastError.message : '(no error given)');
    const why = `${label} native host unavailable` + (err ? ` (${err.message})` : '') +
      ` - ${MephistoI18n.nativeSetup()}.`;   // the setup step for this OS (audit 3.1.330 follow-up L42)
    for (const p of peers()) { try { p.postMessage({fatal: why}); } catch (e) { /* */ } }
  });
  return np;
}

let optionsPortSeq = 0;   // makes each options-page port its own relay key, so its own host process
chrome.runtime.onConnect.addListener(port => {
  if (!NATIVE_HOSTS[port.name]) return;
  // THE OPTIONS PAGES GET THEIR OWN HOST PROCESS. The host keeps every option it is configured with,
  // and one process per engine was shared by the panel and Game Review / Analysis: a review ran at
  // the panel's Elo cap, Skill Level or Rodent personality with nothing on screen saying so, and the
  // review's own configure reset the live game's Threads, Hash, MultiPV and variant (audit 3.1.328
  // OPT-2). Separate keys, separate processes; the panel and the toolbar popup still share one.
  // ONE PROCESS PER OPTIONS-PAGE PORT, not per page. Each NativeEngine there is its own port, and a
  // page runs two of one engine at once: the review pool (CPU use, 2 engines at Normal) and Analysis
  // with the same native engine as Engine and Second engine. On one shared `#options` process the
  // host lets each newer analyse stop the running one, so the review's two workers cancelled each
  // other until "Another tab or page is using this native engine" and Analysis's first column stopped at
  // once (audit 3.1.329 REVIEW-1, ANALYSIS-7). The port is the engine instance, so it is the key.
  const fromOptions = /\/src\/options\//.test(port.sender?.url || '');
  const name = fromOptions ? `${port.name}#options${++optionsPortSeq}` : port.name;
  (popupPortsByName[name] = popupPortsByName[name] || new Set()).add(port);
  port.onDisconnect.addListener(() => {
    popupPortsByName[name].delete(port);
    for (const [id, o] of nativeRequestOwner) { if (o.port === port) nativeRequestOwner.delete(id); }
    // Last popup using this engine went away (you switched engines, or closed the page). Shut the
    // native host DOWN so a lingering search -- e.g. a long pure-analysis, or any in-flight go --
    // can't keep burning all cores and throttle the engine you just selected. It relaunches on next use.
    if (popupPortsByName[name].size === 0 && nativePorts[name]) {
      try { nativePorts[name].disconnect(); } catch (e) { /* already gone */ }
      delete nativePorts[name];
    }
    // a per-port key is never used again: drop it, or the `panels=` load line lists every one
    if (fromOptions) delete popupPortsByName[name];
  });
  port.onMessage.addListener(req => {
    try {
      let out = req;
      if (req && req.id != null) {
        const outer = ++nativeSeq;
        sweepNativeOwners();   // the map is only ever about to grow here
        nativeRequestOwner.set(outer, {port, innerId: req.id, at: Date.now(), budget: Math.max(0, +req.time || 0)});
        out = {...req, id: outer};
      }
      nativeTrace('-> host', name, {...out, innerId: req && req.id});
      ensureNative(name).postMessage(out);
    } catch (e) {
      try { port.postMessage({id: req && req.id, error: String(e)}); } catch (_) { /* */ }
    }
  });
});

// ===== IS THE OPPONENT STREAMING? ================================================================
// Both sites publish this themselves, so nothing here scrapes a stream or touches a third party
// beyond the site already being played on:
//   lichess   /api/user/<u>        -> `streaming` is LIVE RIGHT NOW, `streamer` is "has a channel"
//   chess.com /pub/streamers       -> the list of who is live right now; membership is the answer
// The two are not the same question, and the answer says which one it managed to answer rather than
// flattening them into a claim the data does not support.
//
// THE REQUEST GOES FROM THE WORKER, never the page: asking from the game tab would put a lookup of
// your opponent's name in that tab's network log, which is worse than not having the feature.
// Cached per name for the session -- a game is one lookup, and a rematch is none.
const streamerCache = new Map();          // "site|user" -> {live, channel, kind, at}
const STREAMER_TTL_MS = 10 * 60 * 1000;   // a stream that starts mid-game is not worth re-asking for
const STREAMER_CACHE_MAX = 200;           // the lightest of the three: one small record an entry

// The three archive/streamer maps are keyed `site|username`, and the username is a NEW OPPONENT
// EVERY GAME. Their TTLs are checked on read, so nothing ever deletes an expired entry and the map
// only grows: a long session of blitz is hundreds of opponents against a service-worker heap, and
// playerBookCache entries are the heavy ones (200 games x up to 60 SAN tokens, order 40 KB each).
// Same evict-oldest idiom as EXPLORER_CACHE_MAX/TABLEBASE_CACHE_MAX above; caps are per-map because
// the entries differ in size by ~5x.
function capMap(map, max) {
    while (map.size > max) map.delete(map.keys().next().value);
}

// ---- opponent prep ------------------------------------------------------------------------------
// Their recent public games, as movetext. The MAPPING from positions to moves is built in the panel,
// which has chess.js; this half is the fetch and nothing else, because the worker has no board.
// Cached per opponent for the session: a game is one opponent, and asking again per position would
// be both slow and rude to a public API.
const OPP_PREP_TTL_MS = 6 * 60 * 60 * 1000;   // their repertoire does not change during a session
const OPP_PREP_MAX_GAMES = 40;
const OPP_PREP_CACHE_MAX = 100;               // ~8 KB an entry (see capMap)
const oppPrepCache = new Map();               // site|user -> {at, games}

// One PGN blob -> [{white, black, san}]. Deliberately tolerant: an archive carries variants,
// abandoned games and comments, and one unparseable game must not cost the other thirty-nine.
function splitPgnGames(text) {
    const out = [];
    for (const chunk of String(text || '').split(/\n\n(?=\[)/)) {
        const white = /\[White\s+"([^"]*)"/.exec(chunk)?.[1] || '';
        const black = /\[Black\s+"([^"]*)"/.exec(chunk)?.[1] || '';
        if (!white && !black) continue;
        // STANDARD GAMES FROM THE STANDARD START ONLY. The panel replays every game from the normal
        // array as standard chess, so a Chess960, odds or From Position game (SetUp/FEN) or a variant
        // game put moves made in other positions or under other rules into the books (audit 3.1.330 PLAYA-3).
        const variant = /\[Variant\s+"([^"]*)"/.exec(chunk)?.[1];
        if ((variant && !/^standard$/i.test(variant)) || /\[SetUp\s+"1"\]/.test(chunk) || /\[FEN\s+"/.test(chunk)) continue;
        // movetext = everything after the tag block, stripped of comments, NAGs, variations and
        // move numbers. What is left is SAN, which is what the panel replays.
        const body = chunk.replace(/\[[^\]]*\]\s*/g, ' ')
            .replace(/\{[^}]*\}/g, ' ')
            .replace(/\([^)]*\)/g, ' ')
            .replace(/\$\d+/g, ' ')
            .replace(/\d+\.(\.\.)?/g, ' ')
            .replace(/\b(1-0|0-1|1\/2-1\/2|\*)\b/g, ' ')
            .trim().split(/\s+/).filter(Boolean);
        // The RESULT comes along now: a book built from the games somebody WON needs to know which
        // those were, and the tag block is the only place that says so. '*' for an unfinished game.
        const result = /\[Result\s+"([^"]*)"/.exec(chunk)?.[1] || '*';
        if (body.length) out.push({white, black, result, san: body.slice(0, 60).join(' ')});
    }
    return out;
}

// Somebody's recent public games as one PGN blob, from whichever site they play on. Split out of
// oppPrepLookup so the Player Book can ask the same two archives for more games without a second
// copy of the two APIs' quirks. Throws nothing: a string, possibly empty.
// NEVER LET A HUNG REQUEST HOLD THE CHANNEL. Every other fetch in this file is timed out; these two
// were not, so a stalled archive kept the caller's sendResponse channel open indefinitely -- and
// opponent prep only runs on games >=300s, so that stall is a long think spent waiting rather than
// analysing. Same AbortController-plus-cleared-timer pattern the explorer uses.
const ARCHIVE_TIMEOUT_MS = 8000;   // archives are megabytes, so longer than the explorer's 4s

// THE TIMER STAYS ARMED THROUGH THE BODY. It used to be cleared once the headers were in, and the
// callers' r.text()/r.json() then read a multi-MB body with no limit: a body that stalled after the
// headers held the lookup, and the panel's opp_prep_for/player_book_for latch, for good (audit
// 3.1.331 BACKGROUND-4). The body is read here, the timer re-armed on every chunk: an INACTIVITY
// limit, not a deadline, because lichess streams its export at about 20 games a second and a
// 200-game Player Book body alone can take ten. The callers get the same status, headers and bytes.
async function archiveFetch(url, init) {
    const ctl = new AbortController();
    let timer = 0;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), ARCHIVE_TIMEOUT_MS); };
    arm();
    try {
        const r = await fetch(url, {...init, signal: ctl.signal});
        if (!r.body) return r;
        const reader = r.body.getReader(), chunks = [];
        for (;;) {
            arm();
            const {done, value} = await reader.read();   // an abort rejects this read
            if (done) break;
            chunks.push(value);
        }
        const nullBody = [101, 204, 205, 304].includes(r.status);
        return new Response(nullBody ? null : new Blob(chunks), {status: r.status, statusText: r.statusText, headers: r.headers});
    }
    finally { clearTimeout(timer); }
}

async function fetchArchivePgn(site, user, max) {
    if (site === 'lichess') {
        // THIS BRANCH HITS LICHESS, so it is bound by the shared budget like the explorer and the
        // tablebase. It used to consult neither, so a prep lookup could keep hammering lichess
        // through a cooldown the other two were honouring -- and extend it for them.
        if (lichess_blocked()) throw new Error('lichess cooling down');
        const r = await archiveFetch(`https://lichess.org/api/games/user/${encodeURIComponent(user)}`
                              + `?max=${max}&perfType=blitz,rapid,classical`,
                              {headers: {Accept: 'application/x-chess-pgn'}});
        lichess_note_response(r, 'archive');
        // A 404 HERE IS "NO SUCH PLAYER", an answer like no games: as an error it was asked again
        // every two minutes for a mistyped name. Only the status decides; other failures stay
        // errors (audit 3.1.330 follow-up L48).
        if (r.status === 404) return '';
        if (!r.ok) throw new Error(`lichess answered ${r.status}`);
        return await r.text();
    }
    // a 404 for the player's archive list is "no such player": no archives, not a failure (L48)
    const arch = await archiveFetch(`https://api.chess.com/pub/player/${encodeURIComponent(user.toLowerCase())}/games/archives`)
        .then(r => r.ok ? r.json() : r.status === 404 ? {archives: []} : null).catch(() => null);
    // chess.com serves ONE FILE PER MONTH, so how far back to reach depends on how many games are
    // wanted -- forty is a month or two, two hundred is half a year for most people.
    const months = Math.max(2, Math.ceil(max / 40));
    // NO LIST IS A FAILURE, AN EMPTY LIST IS AN ANSWER: a player with no public games has an archive
    // list with nothing in it, and that '' must reach the callers as "no games" rather than an error
    // they retry every two minutes (audit 3.1.330 follow-up L8).
    if (!Array.isArray(arch?.archives)) throw new Error('no public archive');
    const urls = arch.archives.slice(-months).reverse();
    if (!urls.length) return '';
    // ONE ROUND TRIP, NOT `months` OF THEM. The loop used to await each monthly file in turn -- up
    // to five multi-megabyte files for PLAYER_BOOK_MAX_GAMES, so months x RTT. They are independent,
    // so they go together and the `max` cut is applied afterwards.
    const fetched = await Promise.all(urls.map(u =>
        archiveFetch(u).then(r => r.ok ? r.json() : false).catch(() => null)));
    const parts = [];
    // A PER-MONTH FAILURE USED TO READ AS "no games": each monthly file is swallowed with
    // `.catch(() => null)`, so a 429 across all of them returned '' -- and the callers cached that
    // as an empty repertoire for six hours. Count them: if not one month came back, that is a fetch
    // failure and it has to throw, so "rate-limited" and "genuinely no games" stop reading alike.
    // NEWEST MONTH FIRST, EACH MONTH PREPENDED. `fetched` runs newest month to oldest and every
    // month lists its games oldest first; appending them in that order put the newest month at the
    // FRONT, so the `slice(-max)` below kept the oldest month and an early-in-the-month opponent's
    // recent games were the ones dropped (audit 3.1.328 SYS-6). Prepending keeps `parts` in play
    // order, so the tail is the latest `max` games.
    // A GAP IS A FAILURE TOO, not only all months failing (audit 3.1.330 SWALLOW-3): one failed
    // month among five passed as a normal book, usually missing the newest month, and was cached
    // here for 12 h and in the panel for a week. A month the server REFUSED (`false`, any HTTP
    // status) is asked once more, alone: chess.com's PubAPI may answer parallel requests with 429
    // but does not rate-limit serial ones. A timeout or network error (`null`) is not re-asked, as
    // an 8 s multi-MB month would only hold the caller's channel for another 8 s. A month still
    // missing before `max` games are in throws, so the caller caches nothing and asks again later;
    // a month past the cut was never needed and is not checked.
    for (let i = 0; i < fetched.length; i++) {
        if (fetched[i] === false)
            fetched[i] = await archiveFetch(urls[i]).then(r => r.ok ? r.json() : null).catch(() => null);
        const month = fetched[i];
        if (!month) throw new Error('chess.com archive unavailable');
        // chess.com's own rules field: a Three-check or King of the Hill PGN need not say so in a tag (PLAYA-3)
        parts.unshift(...(month.games || []).filter(g => g.pgn && (g.rules || 'chess') === 'chess').map(g => g.pgn));
        if (parts.length >= max) break;   // the cut the serial loop made: same games out, one RTT in
    }
    return parts.slice(-max).join('\n\n');
}

async function oppPrepLookup({site, username}) {
    const user = String(username || '').trim();
    if (!user || !/^[\w.-]{2,30}$/.test(user)) return {error: 'no usable username'};
    const key = `${site}|${user.toLowerCase()}`;
    const hit = oppPrepCache.get(key);
    if (hit && Date.now() - hit.at < OPP_PREP_TTL_MS) return {games: hit.games, cached: true};
    let text = '';
    try {
        text = await fetchArchivePgn(site, user, OPP_PREP_MAX_GAMES);
    } catch (e) {
        return {error: String(e.message || e)};
    }
    const games = splitPgnGames(text).slice(-OPP_PREP_MAX_GAMES);
    // NEVER CACHE AN EMPTY RESULT. Its sibling playerBookLookup has had this guard all along: an
    // empty answer was far more likely a swallowed 429 than a player with no public games, and the
    // TTL here is SIX HOURS -- one rate-limited moment used to report "no repertoire" for the rest
    // of the session with no way for the user to retry.
    // BUT IT IS AN ANSWER, NOT AN ERROR. fetchArchivePgn throws on every failed fetch now (SWALLOW-3),
    // so an empty list here is a player with no public games. Sent as an error, the panel could not
    // tell it from a failed fetch and downloaded the whole archive again every two minutes
    // (SWALLOW-4b's retry); `games: []` is an answer the panel latches (audit 3.1.330 follow-up L8).
    if (!games.length) return {games: []};
    oppPrepCache.set(key, {at: Date.now(), games});
    capMap(oppPrepCache, OPP_PREP_CACHE_MAX);
    return {games};
}

// ---- THE PLAYER BOOK ---------------------------------------------------------------------------
// The same two archives, asked about a person the USER named -- themselves, or anyone whose openings
// they want to borrow. More games than the prep lookup takes, because a repertoire is a distribution
// and forty games is not one, and cached for longer: this book is a property of the player, not of
// the game in front of you.
const PLAYER_BOOK_MAX_GAMES = 200;
const PLAYER_BOOK_TTL_MS = 12 * 60 * 60 * 1000;
const PLAYER_BOOK_CACHE_MAX = 20;                // ~40 KB an entry (200 games), so a tighter cap
const playerBookCache = new Map();               // site|user -> {at, games}

async function playerBookLookup({site, username}) {
    const user = String(username || '').trim();
    if (!user || !/^[\w.-]{2,30}$/.test(user)) return {error: 'no usable username'};
    const key = `${site}|${user.toLowerCase()}`;
    const hit = playerBookCache.get(key);
    if (hit && Date.now() - hit.at < PLAYER_BOOK_TTL_MS) return {games: hit.games, cached: true};
    let text = '';
    try {
        text = await fetchArchivePgn(site, user, PLAYER_BOOK_MAX_GAMES);
    } catch (e) {
        return {error: String(e.message || e)};
    }
    const games = splitPgnGames(text).slice(-PLAYER_BOOK_MAX_GAMES);
    if (!games.length) return {games: []};   // an answer, not an error: see oppPrepLookup (L8)
    playerBookCache.set(key, {at: Date.now(), games});
    capMap(playerBookCache, PLAYER_BOOK_CACHE_MAX);
    return {games};
}

async function streamerLookup({site, username}) {
  const user = String(username || '').trim();
  if (!user || !/^[\w.-]{2,30}$/.test(user)) return {error: 'no usable username'};
  const key = `${site}|${user.toLowerCase()}`;
  const hit = streamerCache.get(key);
  if (hit && Date.now() - hit.at < STREAMER_TTL_MS) return {...hit, cached: true};
  const out = {live: false, channel: null, kind: null, at: Date.now()};
  try {
    // A FAILED ANSWER IS NOT "NOT STREAMING". A non-200 used to fall through with `out` at its
    // live:false defaults and be cached for ten minutes, so a rate-limited lookup silently missed a
    // live streamer for the game and its rematch; and the lichess call ignored the shared budget the
    // explorer and tablebase honour (audit 3.1.328 SYS-8). Errors are returned, never cached.
    if (site === 'lichess') {
      if (lichess_blocked()) return {error: 'lichess cooling down'};
      const r = await fetch(`https://lichess.org/api/user/${encodeURIComponent(user)}`,
                            {signal: AbortSignal.timeout(4000)});
      lichess_note_response(r, 'streamer');
      if (!r.ok) return {error: `lichess answered ${r.status}`};
      {
        const d = await r.json();
        // `streaming` is the live flag; `streamer` only says a channel exists
        out.live = !!d.streaming;
        out.kind = d.streaming ? 'live' : (d.streamer ? 'has-channel' : null);
        out.channel = d.streamer?.twitch?.channel || d.streamer?.youTube?.channel || null;
      }
    } else if (site === 'chesscom') {
      const r = await fetch('https://api.chess.com/pub/streamers', {signal: AbortSignal.timeout(4000)});
      if (!r.ok) return {error: `chess.com answered ${r.status}`};
      {
        const d = await r.json();
        const me = (d.streamers || []).find(x => String(x.username || '').toLowerCase() === user.toLowerCase());
        // their list carries is_live; being ON the list at all only means "is a streamer"
        out.live = !!(me && me.is_live);
        out.kind = me ? (me.is_live ? 'live' : 'has-channel') : null;
        out.channel = me?.twitch_url || me?.url || null;
      }
    } else {
      return {error: `no streamer directory for ${site}`};
    }
  } catch (e) {
    return {error: String(e.message || e)};   // offline, rate-limited, or the shape changed
  }
  streamerCache.set(key, out);
  capMap(streamerCache, STREAMER_CACHE_MAX);
  return out;
}
