// STARTUP TIMING, persisted (not traced): a cold start's ring dies with its worker, these marks reach
// the next Copy Diagnostics. `+0ms` excludes Chrome waking and parsing this script: a page whose message
// waited for that shows it, as a `page-asked` below zero (the page's own Date.now(), the same clock). A
// toolbar click wakes the worker before any page hears of it, so its wait is not visible here.
const WORKER_T0 = Date.now();
const startupMarks = [];
function mark(what, at = Date.now()) {
  const ms = at - WORKER_T0;
  startupMarks.push(`${what} ${ms < 0 ? '' : '+'}${ms}ms`);
}

// The puzzle DB and the book live in the EXTENSION's IndexedDB, which only this worker can reach for
// the panel (the panel's isolated world sees the SITE's). Same files the options page imports with.
importScripts('/src/scripts/puzzle-db.js', '/src/scripts/idb-kv.js');
mark('puzzle-db');
importScripts('/lib/polyglot-random.js', '/src/options/util/polyglot.js', '/src/scripts/book-store.js',
              '/lib/chess.js', '/src/scripts/syzygy.js', '/src/scripts/tb-store.js');
mark('book-store');   // also covers chess.js (the in-browser Syzygy decoder's board), syzygy.js and tb-store.js
importScripts('/src/i18n/i18n.js');
mark('i18n');
// The updater only answers "is it set up" and "start it" here: the install needs a page's showDirectoryPicker.
importScripts('/src/scripts/updater.js');
mark('updater');

// The browser itself started: its record is kept apart, and written now too, in case a later step hangs.
chrome.runtime.onStartup?.addListener(() => { browserStarted = true; saveStartup(); });

// CLOUD EVALUATION: THE POSITION LEAVES THIS MACHINE (the only code that sends one anywhere). In the
// worker because a page CSP (lichess) can block the panel's fetch; both providers answer ACAO *.
// Both report WHITE-relative evals and mates (measured); `rawScore` is UCI side-to-move, hence the flip.
const CLOUD_TIMEOUT_MS = 20000;
const CLOUD_RETRY_PAUSE_MS = 400;   // long enough for a blip, short enough to still make the move
const CLOUD_429_PAUSE_MS = 1500;    // a rate limit needs longer than a blip does
// The panel re-pushes the same position often, and each duplicate hit someone's rate limit
// (stockfish.online answered 429 in a normal game): same question inside this window, no request.
const CLOUD_CACHE_MS = 15000;
const cloudCache = new Map();       // key -> {at, value}
const cloudInFlight = new Map();    // key -> Promise, so two asks at once become one request
const CLOUD_PROVIDERS = {
  'cloud-chessapi': {
    label: 'chess-api.com',
    engineName: 'Stockfish 18',   // per chess-api.com's front page, 15.08.2026
    maxDepth: 18,        // their documented ceiling; asking for more is silently capped anyway
    defaultDepth: 12,
    // The real limiter, measured: 50ms -> depth 12, 500ms -> 14, 1000+ms -> 17 (plateau). Capped at
    // 10s so a request cannot outlive CLOUD_TIMEOUT_MS.
    takesThinkingTime: true,
    // It refuses ANY FEN with an en-passant square ("wrong FEN" after 1.e4 e5, measured), even a
    // legal one: the field goes, at the cost of not seeing that one capture.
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
    engineName: 'Stockfish 17.1',   // per stockfish.online's front page, 15.08.2026
    maxDepth: 15,        // measured: depth 16 is REFUSED ("Depth must be less than 16"), not capped
    defaultDepth: 12,
    takesThinkingTime: false,   // fen+depth only, so selecting it switches to Depth (config-store.js)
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

// EVERY panelTabs read-modify-write goes through this queue: two tabs writing from one snapshot lost
// a change. edit(panelTabs) returns the object to store, or nothing to leave it as is.
let panelTabsQueue = Promise.resolve();
function editPanelTabs(edit) {
  panelTabsQueue = panelTabsQueue.then(() => new Promise((done) => {
    chrome.storage.session.get('panelTabs', ({panelTabs = {}} = {}) => {
      const next = edit(panelTabs);
      if (next) chrome.storage.session.set({panelTabs: next}, () => done()); else done();
    });
  })).catch(() => {});
}

// The parsed locale tables, kept so that only the first open reads the files. A failed read is not kept.
const localeTables = new Map();   // lang -> Promise of its table, or of null
function localeTable(lang) {
  if (!localeTables.has(lang)) {
    localeTables.set(lang, MephistoI18n.fetchLocale(lang).catch(() => null).then((table) => {
      if (!table) localeTables.delete(lang);
      return table;
    }));
  }
  return localeTables.get(lang);
}

// The panel's language, with English for the keys it lacks only: the whole English table was another
// 150 KB on every open, and a complete translation uses none of it. All of English when the language is unreadable.
async function panelStrings(lang) {
  if (lang === MephistoI18n.DEFAULT_LANG) return {strings: await localeTable(lang), en: null};
  const [strings, en] = await Promise.all([localeTable(lang), localeTable(MephistoI18n.DEFAULT_LANG)]);
  return {strings, en: strings && en ? Object.fromEntries(Object.entries(en).filter(([k]) => strings[k] == null)) : en};
}

// A setting as stored (a JSON string), parsed; `d` when it is unset or corrupt. A storage error rejects.
async function storedJson(key, d) {
  const v = (await chrome.storage.local.get(key))[key];
  try { return JSON.parse(v ?? JSON.stringify(d)); } catch { return d; }
}

// The tab a request acts on: sender.tab (authenticated by Chrome), or a msg.tabId only from one of OUR
// pages (the toolbar popup has no sender.tab). A content script's sender.url is the site's, so a page
// cannot forge this.
function askerTabId(msg, sender) {
  const own = !sender.tab && sender.id === chrome.runtime.id
      && typeof sender.url === 'string' && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
  return sender.tab?.id ?? ((own && Number.isInteger(msg.tabId)) ? msg.tabId : undefined);
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  // Most handlers answer with an async result, or {error} when it rejects.
  const reply = (p) => { p.then(sendResponse).catch(e => sendResponse({error: String(e)})); return true; };
  // Which tabs have the panel open, so a full page load (every lichess rematch) can put it back.
  if (msg.panelState) {
    const id = sender.tab?.id;
    if (id != null) editPanelTabs((panelTabs) => {
      if (msg.panelState === 'open') panelTabs[id] = 1; else delete panelTabs[id];
      return panelTabs;
    });
    return;
  }
  // Never in toolbar-popup mode: a tab that missed the closeOverlay broadcast keeps its entry.
  if (msg.panelWasOpen) {   // the first message of every chess page
    if (!pageAskNoted && Number.isFinite(msg.askedAt)) { pageAskNoted = true; mark('page-asked', msg.askedAt); }
    chrome.storage.local.get('ui_mode', ({ui_mode}) => {
      if (ui_mode === 'popup') return sendResponse({open: false});
      chrome.storage.session.get('panelTabs', ({panelTabs = {}}) => sendResponse({open: !!panelTabs[sender.tab?.id]}));
    });
    return true;
  }
  // the toolbar popup is about to talk to its tab
  if (msg.needPage) return reply(ensurePage(askerTabId(msg, sender)).then(ok => ({ok})));
  if (msg.nativeHostsSeen) return reply(nativeHostsSeen());
  // For the Python click backend: a page cannot read its own zoom reliably.
  if (msg.getZoom) {
    try { chrome.tabs.getZoom(sender.tab?.id, (z) => sendResponse(chrome.runtime.lastError ? 1 : (z || 1))); }
    catch { sendResponse(1); }
    return true;
  }
  // answered when the document is ready, so 'init' only goes to a live listener; {error} when there is none
  if (msg.ensureOffscreen) return reply(ensureOffscreen().then(() => ({ok: true})));
  // Panel assets are shipped as bytes, so the page never sees a chrome-extension:// URL (Resource
  // Timing, issue #35 §3.4).
  if (msg.getPanelAssets) {
    const built = buildPanelAssets(msg.getPanelAssets.board);
    // The panel starts its engine right after this answer: the document loads meanwhile (251 ms measured).
    const engineHost = ensureOffscreen();
    engineHost.catch(() => { /* the engine asks again and hears why */ });
    notePanelOpen(msg.getPanelAssets.askedAt, built, engineHost);
    return reply(built.then(assets => ({...assets, tabId: sender.tab?.id})));   // the panel talks to its own tab only
  }
  // Every lookup about the game or the opponent is fetched HERE, never from the page's isolated
  // world, so the game tab's network log never carries it.
  if (msg.explorerLookup) return reply(explorerLookup(msg.explorerLookup));
  if (msg.streamerLookup) return reply(streamerLookup(msg.streamerLookup));
  if (msg.oppPrepLookup) return reply(oppPrepLookup(msg.oppPrepLookup));
  if (msg.playerBookLookup) return reply(playerBookLookup(msg.playerBookLookup));
  // Is this a COMPLETE install? The update-only archive omits lib/engine and lib/ort.
  if (msg.assetsCheck) { checkBundledAssets().then(sendResponse); return true; }
  // `ok` = can install right now; `enabled` = auto-update switched on (a half set-up switch sends the
  // notice to the Updates section, not the release page).
  if (msg.updateReady) {
    return reply(Promise.all([
      MephistoUpdater.isReady().catch(() => false),
      MephistoUpdater.enabled().catch(() => false),
    ]).then(([ok, enabled]) => ({ok, enabled})));
  }
  // openUpdates: the Updates section only. startUpdate: the install runs on the settings page (it holds
  // the folder permission), armed with a time so it is honoured only briefly.
  if (msg.openUpdates || msg.startUpdate) {
    chrome.storage.local.set(msg.openUpdates ? {mephisto_focus_updates: true} : {mephisto_autostart_update: Date.now()}, () => {
      openSettingsTab().finally(() => sendResponse({ok: true}));
    });
    return true;
  }
  // `true` from the panel (cached), `{force}` from the Updates page
  if (msg.updateCheck) return reply(updateCheck(msg.updateCheck?.force));
  if (msg.chesscomAnalyze) return reply(chesscomAnalyze(msg.chesscomAnalyze));
  if (msg.botExploit) {
    tabOfAsker(msg, sender).then(tab => botExploit(tab, msg.botExploit)).then(sendResponse)
      .catch(e => sendResponse({ok: false, why: String(e)}));
    return true;
  }
  if (msg.tablebaseLookup) return reply(tablebaseLookup(msg.tablebaseLookup));
  if (msg.tbInfo) return reply(tbInfoForSettings());
  // The classifier (~11KB) is only for opt-in features, so it is injected on demand into the content
  // scripts' isolated world. Twice is harmless.
  if (msg.needClassifier) {
    const injectTab = sender.tab?.id;   // not `tabId`: the ladder extracts cdpClick's by name
    if (!injectTab) { sendResponse({ok: false}); return false; }
    chrome.scripting.executeScript({target: {tabId: injectTab}, files: ['src/scripts/classify-core.js']})
      .then(() => sendResponse({ok: true}))
      .catch(e => sendResponse({ok: false, error: String(e)}));
    return true;
  }
  if (msg.tbChanged) {   // the options page changed the tablebase folder
    tbBrowserReset();
    tbHost = null;
    tablebaseCache.clear();
    sendResponse({ok: true});
    return false;
  }
  // A /practice/custom drill with no fen in the URL: read it off the page's board (MAIN world),
  // gated on the tab's REAL url.
  if (msg.ccPracticeFen) {
    return reply((async () => {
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
    })());
  }
  // chess.com /analysis: a position loaded through Set Up Position states its side to move nowhere in
  // the DOM or the URL, so the panel took White. The page's board keeps the start as the game's FEN
  // header. Analysis pages only (never a live game), gated on the tab's REAL url.
  if (msg.ccStartFen) {
    return reply((async () => {
      const tab = sender.tab;
      if (!tab || !/^https:\/\/www\.chess\.com\/analysis(\/|\?|#|$)/.test(tab.url || '')) return {error: 'not an analysis tab'};
      const out = await chrome.scripting.executeScript({
        target: {tabId: tab.id}, world: 'MAIN',
        func: () => {
          try {
            const g = document.querySelector('wc-chess-board')?.game;
            return {fen: g?.getHeaders?.()?.FEN || null};
          } catch (e) { return {error: String(e)}; }
        },
      });
      return out?.[0]?.result || {error: 'no result'};
    })());
  }
  // `moves: null` = NO BOOK LOADED (the panel stops asking); [] = loaded, nothing here.
  if (msg.bookLookup) return reply(MephistoBooks.probe(msg.bookLookup.fen).then(moves => ({moves})));
  // Relayed to every tab: a panel that latched "no book" would never ask again.
  if (msg.bookChanged) {
    MephistoBooks.dropCache();
    chrome.tabs.query({}, tabs => tabs.forEach(t => t.id &&
      chrome.tabs.sendMessage(t.id, {bookChanged: true}, () => void chrome.runtime.lastError)));
    sendResponse({ok: true});
    return;
  }
  // Page tracing, printed in THIS console: DevTools on the game tab would stop the background
  // throttling under investigation.
  if (msg.bgTrace) {
    const t = new Date().toISOString().slice(11, 23);
    console.log(`[bg ${t}] ${msg.bgTrace.from} |`, ...msg.bgTrace.args);
    const body = traceLineBody(msg.bgTrace.from, msg.bgTrace.args);
    // A repeat becomes a count with the latest time: Auto-Next alone would flush the whole ring.
    const prev = traceRing.at(-1);
    if (prev && prev.body === body) {
      prev.n++;
      prev.t = t;
      return;
    }
    traceRing.push({t, body, n: 1});
    if (traceRing.length > TRACE_RING) traceRing.shift();
    return;
  }
  if (msg.diagnostics) return reply(buildDiagnostics(msg.diagnostics));
  if (msg.puzzleLookup) {
    return reply(PuzzleDB.lookup(msg.puzzleLookup.fen, msg.puzzleLookup.site)
      .then(rec => ({solution: rec?.s || null, rating: rec?.r ?? null})));
  }
  if (msg.puzzleDbCount) return reply(PuzzleDB.count(msg.puzzleDbCount?.site).then(count => ({count})));
  // The panel cannot fetch extension URLs (web_accessible_resources is empty).
  if (msg.i18nStrings) return reply(panelStrings(msg.i18nStrings.lang));
  if (msg.cloudAnalyse) {
    (async () => {
      const {engine, fen, depth, thinkMs} = msg.cloudAnalyse;
      const p = CLOUD_PROVIDERS[engine];
      if (!p) return sendResponse({error: `unknown cloud engine ${engine}`});
      const turn = String(fen || '').split(/\s+/)[1] === 'b' ? 'b' : 'w';
      // By TIME there is no depth: the ceiling lets the time limit it (defaultDepth froze the slider).
      const fallback = p.takesThinkingTime && thinkMs ? p.maxDepth : p.defaultDepth;
      const want = Math.max(1, Math.min(p.maxDepth, Math.round(Number(depth) || fallback)));
      const asked = p.sanitizeFen ? p.sanitizeFen(fen) : fen;

      // One retry, only for what a retry can fix (timeout, rate limit, gateway): seen live, one
      // request hung past the timeout while curl got the same answer in 130ms.
      const RETRYABLE = [429, 500, 502, 503, 504];
      const attempt = async () => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), CLOUD_TIMEOUT_MS);
        try {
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
          try { json = JSON.parse(text); } catch { /* an error page, not JSON */ }
          if (!json) return {retry: false, error: `${p.label} did not return JSON`};
          // A provider's own refusal comes as 200 + an error body: an error, never a value, or it was
          // cached and served for 15 s without asking again.
          const parsed = p.parse(json, turn, want);
          return parsed?.error ? {retry: false, error: parsed.error} : {value: parsed};
        } catch (e) {
          return {retry: e.name === 'AbortError',
                  error: e.name === 'AbortError'
                    ? `${p.label} did not answer within ${CLOUD_TIMEOUT_MS / 1000}s`
                    : `${p.label}: ${e.message}`};
        } finally {
          clearTimeout(timer);
        }
      };
      const key = `${engine}|${want}|${thinkMs || 0}|${asked}`;
      const hit = cloudCache.get(key);
      if (hit && Date.now() - hit.at < CLOUD_CACHE_MS) return sendResponse(hit.value);
      const pending = cloudInFlight.get(key);
      if (pending) return sendResponse(await pending);

      const run = (async () => {
        let out = await attempt();
        if (!out.value && out.retry) {
          await new Promise(r => setTimeout(r, out.rateLimited ? CLOUD_429_PAUSE_MS : CLOUD_RETRY_PAUSE_MS));
          const second = await attempt();
          out = second.value ? second : {error: `${second.error} (retried once)`};  // the cause it ended on
        }
        const answer = out.value || {error: out.error};
        if (out.value) {
          cloudCache.set(key, {at: Date.now(), value: answer});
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
    return true;
  }

  // Capture here (only the worker can), recognise in the offscreen document (it has onnxruntime).
  if (msg.captureAndRecognize) {
    return reply((async () => {
      // Only the ASKER's own window, and only while it shows the asker: with no windowId a
      // Follow-screen loop in a background tab read another tab's board.
      const tab = await tabOfAsker(msg, sender);
      if (!tab || tab.id == null) return {error: 'no sender tab'};
      // sender.tab is a snapshot from the send, and the capture takes whatever the window shows NOW: the
      // window's active tab is read again before and after it, so a tab switch in between drops the
      // frame instead of reading another tab's board.
      const shown = async () => {
        const [act] = await chrome.tabs.query({active: true, windowId: tab.windowId}).catch(() => []);
        return act?.id === tab.id;
      };
      if (!tab.active || !(await shown())) return {error: 'tab is not visible'};
      // JPEG, not PNG: megabytes of lossless encode for a frame downsampled to 256x256 (see
      // SNAP_JPEG_QUALITY).
      const t0 = Date.now();
      const dataUri = await chrome.tabs.captureVisibleTab(tab.windowId,
                                                         {format: 'jpeg', quality: SNAP_JPEG_QUALITY});
      const tCap = Date.now() - t0;
      // a panel that hid itself for the frame can come back now, not after the read
      const notify = msg.captureAndRecognize.notify;
      if (typeof notify === 'string') chrome.tabs.sendMessage(tab.id, {snapCaptured: notify}, () => void chrome.runtime.lastError);
      if (!(await shown())) return {error: 'tab is not visible'};
      await ensureOffscreen();
      const t1 = Date.now();
      // clientId: the cached board box is per panel, or same-sized windows shared one crop
      const res = await chrome.runtime.sendMessage({recognizeBoard: {
          dataUri, crop: msg.captureAndRecognize.crop, fresh: msg.captureAndRecognize.fresh === true,
          variant: msg.captureAndRecognize.variant,
          clientId: String(tab.id)}});
      // Split: the encoder and the model need different fixes. Bytes, not base64 characters.
      snapCaptureMs = tCap; snapRecogniseMs = Date.now() - t1;
      snapStages = res?.timing || null;
      snapBytes = Math.round((dataUri.length - dataUri.indexOf(',') - 1) * 3 / 4);
      return res || {error: 'no response from recogniser'};
    })());
  }
  if (msg.getPieces) return reply(buildPieces(msg.pieceSet, msg.pieceExt).then(pieces => ({pieces})));
  // LOCAL BACKENDS GO THROUGH HERE: from the page a JSON POST needs a CORS preflight neither server
  // answers (GitHub issue 2). Only these endpoints, so this is no general localhost proxy.
  if (msg.backendFetch) {
    const {url, data} = msg.backendFetch;
    const BACKEND_URLS = ['http://localhost:8080/performClick', 'http://localhost:8080/performDrag',
                          'http://localhost:9090/configure', 'http://localhost:9090/analyse'];
    if (!BACKEND_URLS.includes(url)) { sendResponse({error: `not a backend endpoint: ${url}`}); return; }
    // Under Chrome's 30 s fetch limit, which kills the worker and all its state. The panel asks for
    // at most 25 s (REMOTE_HTTP_MAX_RT), so this only fires on a hung server.
    const BACKEND_TIMEOUT_MS = 28000;
    fetch(url, {method: 'POST', cache: 'no-store', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(data), signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS)})
      .then(async res => sendResponse({ok: res.ok, status: res.status, url: res.url, text: await res.text()}))
      // a TypeError is fetch's "nothing answered"; the panel keeps telling that apart from a real error
      .catch(e => sendResponse({error: String(e?.message || e), unreachable: e instanceof TypeError,
                                timedOut: e?.name === 'TimeoutError', ms: BACKEND_TIMEOUT_MS}));
    return true;
  }
  // Is somebody at the computer? Grind Mode asks before it starts a game; 15 s is the least Chrome takes.
  if (msg.idleSeconds) {
    chrome.idle.queryState(Math.max(15, msg.idleSeconds), state => sendResponse({state}));
    return true;
  }
  // Trusted clicks: chrome.debugger is unavailable to a content script. Tab rules: askerTabId.
  if (msg.cdpClick) {
    const tabId = askerTabId(msg, sender);
    if (!tabId) { sendResponse({error: 'no sender tab'}); return; }
    if (Number.isFinite(msg.sentAt)) {
      hopLastMs = Math.max(0, Date.now() - msg.sentAt);
      if (hopLastMs > hopWorstMs) hopWorstMs = hopLastMs;
    }
    // Per-click accounting (avg 6ms/dispatch cannot explain a 1.6s click): the caller subtracts
    // workerMs and dispMs from its round trip, and what is left is outside this file.
    const workerT0 = Date.now(), calls0 = cdpCalls, total0 = cdpTotalMs;
    const account = () => ({workerMs: Date.now() - workerT0, disp: cdpCalls - calls0, dispMs: cdpTotalMs - total0});
    cdpClick(tabId, msg.x, msg.y, msg.travelMs, msg.through)
      .then(() => sendResponse({ok: true, ...account()}))
      .catch(e => sendResponse({error: String(e), refused: !!e?.attachRefused, ...account()}));
    return true;
  }
  if (msg.cdpDrag) {
    const tabId = askerTabId(msg, sender);
    if (!tabId) { sendResponse({error: 'no sender tab'}); return; }
    cdpDrag(tabId, msg.x1, msg.y1, msg.x2, msg.y2, msg.travelMs, msg.through)
        .then(() => sendResponse({ok: true}))
        .catch(e => sendResponse({error: String(e), refused: !!e?.attachRefused}));
    return true;
  }
  if (msg.cdpHover) {   // nothing waits on a drift: answered at once
    const tabId = askerTabId(msg, sender);
    if (!tabId) { sendResponse({error: 'no sender tab'}); return; }
    cdpHover(tabId, msg.legs, msg.rect).catch(() => {});
    sendResponse({ok: true});
    return;
  }
  // Attach only: a move raises the infobar before it measures squares.
  if (msg.cdpWarm) {
    const tabId = askerTabId(msg, sender);
    if (!tabId) { sendResponse({error: 'no sender tab'}); return; }
    const doc = String(sender.tab ? sender.documentId ?? '' : msg.docId ?? '');   // see warmRefused
    if (warmRefused.get(tabId) === doc && !attached.has(tabId)) { sendResponse({skipped: true}); return; }
    cdpInputTabs.add(tabId);
    cdpAttach(tabId).then(() => { warmRefused.delete(tabId); sendResponse({ok: true}); })
      .catch(e => { if (e?.attachRefused) warmRefused.set(tabId, doc); sendResponse({refused: !!e?.attachRefused, error: String(e)}); });
    return true;
  }
  // Exact prefixes, never a host check: a page must not steer this at an arbitrary URL (issue #36 §1).
  if (msg.openUrl) {
    const ALLOWED = ['https://lichess.org/analysis/',
                     'https://github.com/IchNukeDichWeg/Mephisto/releases'];
    if (ALLOWED.some(prefix => msg.openUrl.startsWith(prefix))) chrome.tabs.create({url: msg.openUrl});
    return;
  }
  if (msg.openOptions) {
    chrome.runtime.openOptionsPage();
    return;
  }
  // Review Game: park the PGN (stamped, so an untaken one goes stale) and open Review in a NEW tab;
  // openOptionsPage would reuse a settings tab and throw away a review on screen there.
  if (msg.openReview) {
    if (typeof msg.openReview !== 'string' || msg.openReview.length > 200000) return;
    // A double-click or a hotkey fired twice sent the game twice: two tabs raced for the one parked PGN,
    // so one opened empty or both ran a full review. The same game again inside REVIEW_REPEAT_MS opens
    // no second tab. Compared without its comments: the evaluation of the last move changes while the engine thinks.
    const now = Date.now(), game = msg.openReview.replace(/\{[^}]*\}/g, '');
    if (game === lastReviewAsk.pgn && now - lastReviewAsk.at < REVIEW_REPEAT_MS) return;
    lastReviewAsk = {pgn: game, at: now};
    chrome.storage.local.set({mephisto_review_pgn: {pgn: msg.openReview, at: Date.now()}}, () =>
      chrome.tabs.create({url: chrome.runtime.getURL('src/options/options.html#review')}));
    return;
  }
  // Offscreen engine output reaches extension pages only: relay it to the panel's tab (clientId == tabId).
  if (msg.fromOffscreen && msg.clientId && msg.clientId !== 'toolbar') {
    const tabId = parseInt(msg.clientId, 10);
    if (tabId) chrome.tabs.sendMessage(tabId, msg, () => void chrome.runtime.lastError);
  }
});

// Panel assets, fetched extension-side and inlined (no page-visible extension URLs)
const PANEL_CSS = [
  'src/popup/popup.css',
  'lib/chessboard/chessboard.min.css',
  'lib/materialize/materialize.min.css',
];
const PIECES = ['wP', 'wN', 'wB', 'wR', 'wQ', 'wK', 'bP', 'bN', 'bB', 'bR', 'bQ', 'bK'];
const MIME = {svg: 'image/svg+xml', png: 'image/png', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp'};
let panelAssetCache = null; // {board: the texture inlined or null, p: Promise of {html, css}}

// Opening explorer: the documented host, then the older name; either can be edge-blocked.
const EXPLORER_HOSTS = ['https://explorer.lichess.org', 'https://explorer.lichess.ovh'];
const EXPLORER_DB = {
  masters: {path: '/masters', params: {}},
  lichess: {path: '/lichess', params: {variant: 'standard'}},
  club:    {path: '/lichess',
            params: {variant: 'standard', ratings: '1600,1800,2000', speeds: 'blitz,rapid,classical'}},  // each group runs to the next: 2200 meant 2200-2499
};
const explorerCache = new Map(); // `${db}|${fen}` -> response; the fallback poll rescrapes the same
const EXPLORER_CACHE_MAX = 300;  // position constantly, so without this every rescan is a request

// A genuinely new install only ('update' is a reload or upgrade): arm the calibration offer,
// follow the system theme (the theme migration reads "no theme" as an old Light install), and start
// in the browser's language when it ships. English is the default, so it is not stored.
chrome.runtime.onInstalled.addListener((details) => {
  chrome.storage.local.remove('player_book_cache').catch(() => {});   // it sat among the settings; see playerBookLookup
  // "What an update of ours wrote, not loaded yet": it is loaded now. Kept, the record hid the update notice
  // for that version after an older one was unpacked over the folder by hand.
  if (details.reason === 'update') chrome.storage.local.remove('mephisto_installed_version').catch(() => {});
  if (details.reason !== 'install') return;
  chrome.storage.local.set({calibrate_pending: 'true'}).catch(() => {});
  chrome.storage.local.set({theme: '"system"'}).catch(() => {});
  const lang = MephistoI18n.pickLanguage(navigator.languages);
  if (lang !== MephistoI18n.DEFAULT_LANG) chrome.storage.local.set({language: JSON.stringify(lang)}).catch(() => {});
});

// Update check against GitHub's newest release. Cached 12h in storage: the unauthenticated API allows
// 60 requests/hour/IP. Every failure is silent.
const UPDATE_REPO = 'IchNukeDichWeg/Mephisto';
const UPDATE_TTL_MS = 12 * 60 * 60 * 1000;

function isNewer(a, b) { return MephistoUpdater.isNewer(a, b); }   // "v3.1.133" vs "3.1.9", numerically

// Options pages whose work a switch to Settings would throw away: a review on screen, an analysis tree.
// options.js keeps the same list for its own switch.
const KEEP_OPTIONS_PAGES = ['review', 'analysis'];

// The update notice's way into Settings. Not openOptionsPage: it reuses ANY options tab (Chrome ignores
// the #fragment), a Review tab included, and the update flag then switched that tab to Settings. An
// options tab on another page is focused, else a new one opens. getContexts, not tabs.query: without the
// "tabs" permission a tab's url reads undefined, while a context's documentUrl follows the hash.
async function openSettingsTab() {
  const page = chrome.runtime.getURL('src/options/options.html');
  // getContexts came with Chrome 116 and the manifest sets no minimum: without it, a new tab, not a throw
  // that left the notice's click opening nothing
  const ctxs = chrome.runtime.getContexts
    ? await chrome.runtime.getContexts({contextTypes: ['TAB']}).catch(() => []) : [];
  const free = ctxs.find(c => c.tabId >= 0 && c.documentUrl?.startsWith(page)
                         && !KEEP_OPTIONS_PAGES.includes(new URL(c.documentUrl).hash.slice(1)));
  if (free) {
    try {
      await chrome.tabs.update(free.tabId, {active: true});
      await chrome.windows.update(free.windowId, {focused: true});
      return;
    } catch { /* closed in between: a new one below */ }
  }
  await chrome.tabs.create({url: page + '#settings/general'}).catch(() => {});
}

// Review Game's last hand-off, so a repeat of the same game a moment later opens no second tab
const REVIEW_REPEAT_MS = 2000;
let lastReviewAsk = {pgn: null, at: 0};

const STARTUP_KEEP = 5;   // enough to tell a one-off from a pattern
// Restarts of the browser have their own list: any page load after 30 s of quiet is a cold start, so five
// of those pushed the restart out before anybody pressed Copy Diagnostics.
const STARTUP_KEEP_BROWSER = 3;
let browserStarted = false;   // chrome.runtime.onStartup reached this worker
let startupSaved = null;      // this worker's record as stored: a later mark replaces it
let startupSaves = Promise.resolve();   // one read-modify-write at a time

function saveStartup() {
  startupSaves = startupSaves.then(async () => {
    // UTC, as the trace lines (local time would tell the reader the user's zone; the report says UTC),
    // and DD.MM: the five kept can span days
    const iso = new Date(WORKER_T0).toISOString();
    const rec = `${iso.slice(8, 10)}.${iso.slice(5, 7)} ${iso.slice(11, 19)}  ${startupMarks.join('  ')}`;
    const lists = {mephisto_startup: STARTUP_KEEP};
    if (browserStarted) lists.mephisto_startup_browser = STARTUP_KEEP_BROWSER;
    const stored = await chrome.storage.local.get(Object.keys(lists)), out = {};
    for (const [key, keep] of Object.entries(lists)) {
      out[key] = [...(stored[key] || []).filter(r => r !== startupSaved), rec].slice(-keep);
    }
    await chrome.storage.local.set(out);
    startupSaved = rec;
  }).catch(() => { /* storage full or the worker died first -- never break startup for a measurement */ });
  return startupSaves;
}

let pageAskNoted = false;   // the first page that spoke to this worker is in the record

// The first panel opened in this worker's life: when the page asked, when the worker heard it, when the
// answer left and when the engine document was up.
let panelOpenNoted = false;
function notePanelOpen(askedAt, built, engineHost) {
  if (panelOpenNoted) return;
  panelOpenNoted = true;
  if (Number.isFinite(askedAt)) mark('panel-asked', askedAt);
  mark('panel-heard');
  const done = (what) => () => { mark(what); saveStartup(); };
  built.then(done('panel-answered'), done('panel-failed'));
  engineHost.then(done('offscreen'), done('offscreen-failed'));
}

// Diagnostics: the recent traces, a few minutes of real play (small enough to paste).
const TRACE_RING = 200;
const traceRing = [];
// The extension id (a stable per-install identifier) is stripped at the one door every line passes:
// stack frames carried it into reports meant for public issues.
function traceLineBody(from, args) {
  return (`${from} | ` + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' '))
    .replace(/chrome-extension:\/\/[a-p]{32}\//g, '');
}

async function offscreenStat() {   // tells a silent engine from a missing one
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

// Enough to explain a failure and nothing that identifies you (no id, full URL or query string).
async function buildDiagnostics(ctx = {}) {
  const m = chrome.runtime.getManifest();
  const assets = await checkBundledAssets();
  const perm = await chrome.permissions.getAll().catch(() => ({origins: []}));
  const {mephisto_startup: starts = [], mephisto_startup_browser: browserStarts = []} =
    await chrome.storage.local.get(['mephisto_startup', 'mephisto_startup_browser']).catch(() => ({}));
  const hasToken = !!(await storedJson('lichess_token', '').catch(() => ''));   // only whether it is set
  const field = (k) => ctx[k] ? `${k.padEnd(9)} ${ctx[k]}` : null;   // "engine    <value>"
  const lines = [
    `Mephisto ${m.version}  (${m.name})`,
    `chrome    ${(navigator.userAgent.match(/Chrome\/[\d.]+/) || ['?'])[0]}  ${navigator.platform}`,
    `engines   ${assets.ok ? 'bundled assets present' : 'MISSING: ' + assets.missing.join(', ')}`,
    // ports used this session; read once as "installed", which cost a detour (12.09.2026)
    `hosts     ${Object.keys(nativePorts).join(', ') || 'none'} connected (not a list of what is installed)`,
    `perms     ${(perm.origins || []).includes('<all_urls>') ? 'every site' : 'NOT every site (site access is limited in chrome://extensions)'}`,
    `lichess   API token ${hasToken ? 'set' : 'not set'}`,
    ctx.site ? `site      ${ctx.site}${ctx.path ? '  ' + ctx.path : ''}` : null,
    ...['engine', 'detection', 'reason', 'search'].map(field),
    `host      ${await offscreenStat()}`,
    ...['toggles', 'content'].map(field),
    // beside `lastAimed` in `content`: tells a wrong ANSWER from a right one aimed at wrong squares
    ctx.puzzleAnswer ? `puzzle    ${ctx.puzzleAnswer}` : null,
    `worker    ${workerLoadLine()}`,
    ctx.fen ? `position  ${ctx.fen}` : null,
    '',
    '--- worker cold starts, UTC (most recent last) ---',
    ...(starts.length ? starts : ['(none recorded)']),
    '',
    '--- browser starts, UTC (most recent last; page-asked below 0 = a page waited that long for Chrome to start the worker) ---',
    ...(browserStarts.length ? browserStarts : ['(none recorded)']),
    '',
    `--- last ${traceRing.length} trace lines, UTC ---`,
    ...traceRing.map(l => `${l.t} ${l.body}` + (l.n > 1 ? `  (x${l.n}, last shown)` : '')),
  ].filter(l => l !== null);
  // through ANY field: the toolbar popup's `site` line carried it bare
  return {report: lines.join('\n').split(chrome.runtime.id).join('<extension id>')};
}

let bundledAssets = null;
async function checkBundledAssets() {
  if (bundledAssets) return bundledAssets;
  // One small file per omitted directory, plus every engine glue file this build needs (an update zip
  // over an install that skipped a glue-changing release lacks only the new one). Bodies unread.
  let probes = ['lib/engine/maia/lc0_policy_index.json', 'lib/ort/ort.wasm.bundle.min.mjs'];
  try {
    const r = await fetch(chrome.runtime.getURL('src/offscreen/engine-glue-files.txt'));
    if (r.ok) probes = [...new Set([...probes, ...(await r.text()).split('\n').map(s => s.trim()).filter(Boolean)])];
  } catch { /* an older tree without the list: the two probes above */ }
  const there = await Promise.all(probes.map(async (p) => {
    try {
      const r = await fetch(chrome.runtime.getURL(p));
      r.body?.cancel().catch(() => {});
      return r.ok;
    } catch {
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
async function updateCheck(force = false) {   // force: the Updates page's button only
  const current = chrome.runtime.getManifest().version;
  const cached = (await chrome.storage.local.get('mephisto_update_check')).mephisto_update_check;
  // A negative age means the check ran while the clock was ahead and it has since been corrected:
  // without the lower bound that stale answer would count as fresh until real time caught up (months).
  const age = cached ? Date.now() - cached.at : -1;
  if (!force && cached && age >= 0 && age < UPDATE_TTL_MS) {
    return {...cached.result, current, newer: isNewer(cached.result.latest, current), cached: true};
  }
  let result = null;
  try {
    const signal = AbortSignal.timeout(5000);   // one deadline for both requests
    const gh = (path) => fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases${path}`, {
      headers: {'Accept': 'application/vnd.github+json'}, signal,
    });
    const res = await gh('/latest');
    let json = res.ok ? await res.json() : null;
    // "Latest" can be an assets release (`engines-v2`): take the newest VERSION release from the list.
    if (json && !VERSION_TAG.test(json.tag_name || '')) {
      const list = await gh('?per_page=30');
      const all = list.ok ? await list.json() : [];
      json = (Array.isArray(all) ? all : [])
        .filter(r => r && !r.draft && !r.prerelease && VERSION_TAG.test(r.tag_name || ''))
        .reduce((best, r) => (!best || isNewer(r.tag_name, best.tag_name)) ? r : best, null);
    }
    if (json) {
      const latest = String(json.tag_name || '').replace(/^v/, '');
      // BY NAME: "the smaller asset" would start the full download for a full-only release
      const asset = (json.assets || []).find(a => a.name === `mephisto-${latest}-update.zip`);
      // The "what changed" note: the notes' first line, its first SENTENCE, markdown and the leading
      // version (the panel prints "Updated to v{v}") stripped, capped.
      const headline = String(json.body || '').split('\n').map(l => l.trim())
        .find(l => l && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('>')) || '';
      const plain = headline.replace(/\*\*|__|`/g, '').replace(/^v?\d+(\.\d+)*\s*-+\s*/, '');
      const stop = plain.search(/[.!?](\s|$)/);
      result = {latest, url: json.html_url, asset: asset?.browser_download_url || null,
                size: asset?.size || 0, digest: asset?.digest || null, name: json.name || '',
                headline: (stop > 0 ? plain.slice(0, stop + 1) : plain).slice(0, 200)};
    }
  } catch { /* offline, or no JSON: a failed check, as below */ }
  // A failed check backs off for the full TTL too, but it does not forget the release an earlier one
  // found. Only the page's button (`force`) is told that there was no answer.
  const known = result || cached?.result || {latest: null};
  await chrome.storage.local.set({mephisto_update_check: {at: Date.now(), result: known}});
  const answer = force ? result || {latest: null} : known;
  return {...answer, current, newer: isNewer(answer.latest, current), cached: false};
}

// ONE lichess budget for every lookup: a 429/503 parks them all until the cooldown (Retry-After when
// sent) ends. A blocked call fails at once, and every caller treats that as "no answer".
const LICHESS_COOLDOWN_MS = 60_000; // fallback when Retry-After is absent
// The block is mirrored in storage.session: the worker is evicted after ~30 s idle, and a global
// alone forgot a 60 s ban on every cold start, so the next lookup drew another 429.
let lichessBlock = {until: 0, status: 0};   // `status` started it: only a 429 is a rate limit, a 503 is an outage
let lichessBlockRead = null;   // the stored block, read once per worker

async function lichess_blocked() {
    lichessBlockRead ??= chrome.storage.session.get('lichess_block').then((o) => {
        if (o?.lichess_block?.until > lichessBlock.until) lichessBlock = o.lichess_block;
    }, () => {});
    await lichessBlockRead;
    return Date.now() < lichessBlock.until;
}

function lichess_note_response(res, label) {   // true if it was a rate limit
    if (!res || (res.status !== 429 && res.status !== 503)) return false;
    const retry = Number(res.headers?.get?.('Retry-After'));
    const ms = Number.isFinite(retry) && retry > 0 ? retry * 1000 : LICHESS_COOLDOWN_MS;
    lichessBlock = {until: Date.now() + ms, status: res.status};
    chrome.storage.session.set({lichess_block: lichessBlock}).catch(() => {});
    console.warn(`Mephisto: lichess rate-limited (${label}, HTTP ${res.status}) -- ` +
        `pausing all lichess lookups for ${Math.round(ms / 1000)}s`);
    return true;
}

// One lichess request: {json}, or {error, kind, status}. `kind` is what the panel shows, translated
// (explorer_note); `error` is the English detail for the console.
async function lichessGet(url, label, {headers, ms = 4000} = {}) {
    const failed = (status, note = '') => ({error: `HTTP ${status}${note}`, kind: status === 429 ? 'rate' : 'http', status});
    if (await lichess_blocked()) return failed(lichessBlock.status, ' (lichess cooling down)');
    try {
        const r = await fetch(url, {headers, signal: AbortSignal.timeout(ms)});
        lichess_note_response(r, label);
        return r.ok ? {json: await r.json()} : failed(r.status);
    } catch (e) {
        // too slow, or offline / DNS (fetch's TypeError); anything else is shown without a reason
        return {error: String(e), kind: /^(Timeout|Abort)Error$/.test(e?.name) ? 'timeout' : e instanceof TypeError ? 'offline' : undefined};
    }
}

// Syzygy tablebase, <=7 men: the user's own folder (in the browser, or the native host) first, lichess
// as the default and fallback. `moves` is best-first; each `category` is for the side to move AFTER it.
const TABLEBASE_HOST = 'https://tablebase.lichess.ovh';
// The only variants lichess serves (probed 26.07.2026). No Chess960: its castling rights are
// invisible to Syzygy.
const TABLEBASE_PATHS = {chess: 'standard', atomic: 'atomic', antichess: 'antichess'};
const tablebaseCache = new Map(); // `${variant}|${fen}` -> response
const TABLEBASE_CACHE_MAX = 300;
// not URLSearchParams: see explorerLookup
const tablebaseUrl = (path, fen) => `${TABLEBASE_HOST}/${path}?fen=${encodeURIComponent(fen)}`;

// In-browser Syzygy: syzygy.js decodes the folder chosen in Settings (tb-store.js handle). Tables load
// LAZILY, one per missing-table retry, and are kept until they pass TB_JS_MAX_BYTES.
let tbJs = null;             // {tb, names, maxMen, loaded, bytes}
const TB_JS_LOAD_CAP = 64;   // missing-table retries per probe; each loads exactly one file
// Looked at only when a probe begins, so a probe never loses a table it just read. 135 random positions
// held 720 MB without a limit, and at most 222 MB with this one.
const TB_JS_MAX_BYTES = 128 * 1024 * 1024;
// Tables are read WHOLE: a 3-4-5 file is <= ~30 MB, a 6-man one hundreds of MB. Upgrade path:
// block-sliced Blob reads, then lift this.
const TB_JS_MAX_MEN = 5;

function tbBrowserReset() { tbJs = null; }

// null = no folder to read. A grant that waits for the user throws as a refused read does.
async function tbBrowserEnsure() {
  if (tbJs) return tbJs;
  const perm = await MephistoTbStore.permission();
  if (perm === 'prompt') throw Object.assign(new Error('the folder needs Re-allow'), {name: 'NotAllowedError'});
  if (perm !== 'granted') return null;
  const inv = await MephistoTbStore.inventory();
  if (!inv || !inv.tables) return null;
  const maxMen = Math.max(0, ...Object.keys(inv.men).map(Number));
  tbJs = {tb: new self.MephistoSyzygy.Tablebase(self.Chess), names: inv.names, maxMen, loaded: new Set(), bytes: 0};
  return tbJs;
}

// The answer, null (ask elsewhere), or {needsAllow: true}: the folder is there, the grant is not.
async function tablebaseBrowserLocal(fen, men) {
  if (men > TB_JS_MAX_MEN) return null;
  try {
    if (tbJs?.bytes > TB_JS_MAX_BYTES) tbBrowserReset();
    const ctx = await tbBrowserEnsure();
    if (!ctx || men > ctx.maxMen) return null;
    for (let round = 0; round < TB_JS_LOAD_CAP; round++) {
      try {
        return ctx.tb.probeResponse(fen);
      } catch (e) {
        if (!(e instanceof self.MephistoSyzygy.MissingTableError)) throw e;
        const {kind, table, file} = e;
        // a "WDL only" set has no .rtbz: answer the verdict with dtz null rather than go online
        if (kind === 'dtz' && !ctx.names.has(file)) { ctx.tb.absentDtz.add(table); continue; }
        if (!ctx.names.has(file) || ctx.loaded.has(file)) return null;  // the folder lacks it -> online
        const buffer = await MephistoTbStore.readTable(file);
        ctx.tb.addBuffer(file, buffer);
        ctx.loaded.add(file);
        ctx.bytes += buffer.byteLength;
      }
    }
    return null;
  } catch (e) {
    console.warn('Mephisto: in-browser tablebase probe fell back online -', e && e.message);
    if (e?.name !== 'NotAllowedError') return null;
    tbBrowserReset();   // also a grant that lapsed after the folder was opened: then the read itself fails
    return {needsAllow: true};
  }
}

// A tb_path folder probed by the native UCI host (python-chess, one sendNativeMessage per probe).
// Standard chess only; EVERY local failure falls through to lichess unchanged.
const TB_HOST_APPS = ['com.sf_native.host', 'com.fairy_native.host'];
// A look that found no host, no folder (a drive not mounted yet) or too few pieces is final only this
// long: kept for the worker's life it sent every later endgame online. Not on every probe either, each
// look starts a native process.
const TB_RETRY_MS = 60000;
let tbHost = null;   // the last look: {app (null = none answered), folder, men (the most pieces its tables hold), at}

function tbNative(app, msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(app, msg, (res) => {
        if (chrome.runtime.lastError) resolve({error: chrome.runtime.lastError.message, noHost: true});
        else resolve(res || {error: 'empty reply'});
      });
    } catch (e) { resolve({error: String(e), noHost: true}); }
  });
}

async function tbLocalFolder() {
  return (await storedJson('tb_path', '').catch(() => '')) || null;
}

// What the folder holds. A host that answers at all is the host, also with "folder not found".
async function tbHostInfo(folder, apps = TB_HOST_APPS) {
  for (const app of apps) {
    const info = await tbNative(app, {cmd: 'tbinfo', path: folder});
    if (!info.noHost) return {app, info};
  }
  return null;
}

async function tablebaseLocal(fen, men) {
  const folder = await tbLocalFolder();
  if (!folder || men > 7) return null;
  let host = tbHost?.folder === folder ? tbHost : null;
  if (!host || ((!host.app || men > host.men) && Date.now() - host.at >= TB_RETRY_MS)) {
    const found = await tbHostInfo(folder, host?.app ? [host.app] : TB_HOST_APPS);
    const counts = found?.info.men && Object.keys(found.info.men).map(Number);
    // a failed look keeps the host and the count an earlier one found
    host = tbHost = {folder, at: Date.now(), app: found?.app ?? host?.app ?? null, men: counts ? Math.max(0, ...counts) : host?.men ?? 0};
  }
  if (!host.app || men > host.men) return null;
  const r = await tbNative(host.app, {cmd: 'tbprobe', fen, path: folder});
  if (!r || r.error || !r.category || !Array.isArray(r.moves)) {
    console.warn('Mephisto: local tablebase probe fell back online -', r?.error || 'no answer');
    return null;
  }
  return self.MephistoSyzygy.judgeAndRank(r, fen);   // the online response's shape; the clock and the order are ours
}

// Borrow lichess's Gaviota dtm (<=5 men only) into a LOCAL answer and re-rank like lichess's
// moves[0]; a WDL-only answer borrows dtz too. Every failure leaves the local answer untouched.
// Returns true when lichess was too slow: ask again at the next lookup.
// The verdict and the best move are known already, so the mate distance is worth only a short wait
// (a good answer took 40-70 ms here); a WDL-only answer has no usable move without the borrowed dtz.
const TB_DTM_WAIT_MS = 500;
async function tbMergeOnlineDtm(local, fen, men, path) {
  const noDtz = local.dtz == null || local.moves.some(m => m.dtz == null);
  if (men > 5 && !noDtz) return false;
  const {json: online, kind} = await lichessGet(tablebaseUrl(path, fen), 'tablebase', {ms: noDtz ? 4000 : TB_DTM_WAIT_MS});
  if (!Array.isArray(online?.moves)) return kind === 'timeout';
  const byUci = new Map(online.moves.map(m => [m.uci, m]));
  const withDtm = typeof online.dtm === 'number';
  if (withDtm) local.dtm = online.dtm;
  if (local.dtz == null && typeof online.dtz === 'number') local.dtz = online.dtz;
  for (const m of local.moves) {
    const o = byUci.get(m.uci);
    if (withDtm && typeof o?.dtm === 'number') m.dtm = o.dtm;
    if (m.dtz == null && typeof o?.dtz === 'number') m.dtz = o.dtz;
  }
  self.MephistoSyzygy.judgeAndRank(local, fen);   // again: a borrowed dtz can change a verdict
  return false;
}

// Settings' "Check": what the folder holds, or the error a user can fix (the probe path just goes online).
async function tbInfoForSettings() {
  const perm = await MephistoTbStore.permission();   // the in-browser route first
  if (perm === 'granted') {
    const inv = await MephistoTbStore.inventory();
    if (inv && inv.tables) return {tables: inv.tables, men: inv.men, route: 'browser'};
    if (inv) return {error: 'the chosen folder holds no Syzygy files (.rtbw)'};
  } else if (perm === 'prompt') {
    return {error: 'folder access needs re-allowing - use the Re-allow button'};
  }
  const folder = await tbLocalFolder();
  if (!folder) return perm === 'missing' ? {error: 'no folder chosen'} : {error: 'no folder set'};
  tbHost = null;                         // a just-installed host should be found NOW, not a minute later
  const found = await tbHostInfo(folder);
  if (!found) return {error: 'no native engine host installed - ' + MephistoI18n.nativeSetup()};
  if (found.info.error?.startsWith('unknown cmd')) {
    return {error: 'the installed native host predates tablebase probing - ' + MephistoI18n.nativeUpdate()};
  }
  return found.info;
}

// chess.com's game review v2 (wss://analysis.chess.com/v2/game-review) speaks PROTOBUF. The encoder
// reproduced a captured hello BYTE-FOR-BYTE (the capture stays out of the repo, the suite pins each field); promotion and castling were each
// mapped from captures. THE GAME LEAVES THIS MACHINE: it goes to chess.com, as on their own page.
// The strength tier is `.2.3.1` (1-4), the only field that moved across captures of their Strength
// select (depths 18/22/24/26). f3 is 10 in every capture and changed nothing. No player UUIDs.

// >>> CCR_PROTO_BEGIN  (pure; the suite slices this block and reads back what it encodes)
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

function ccrEncodeGameReview(g) {
  // A promotion adds f3 = n1 b2 r3 q4 (b bracketed, the rest captured); castling adds
  // f5 = {kingFrom, kingTo, rookFrom, rookTo}.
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
  // their current client also sends .1.1.3.14 = 1 (meaning unknown): left out, to keep the byte oracle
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

// >>> CCR_DECODE_BEGIN  (pure; the suite slices this and decodes an invented answer)
function ccrWalk(b) {
  const out = []; let i = 0;
  // A ten-byte varint is a sign-extended negative: re-read exactly as int64 (a double made -1 1.8e19).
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
// The score is zigzag (sint32): validated on the Immortal Game, 45 plies, mean |diff| 0.28 pawns vs
// our engine with every sign matching.
const ccrZig = (v) => (v == null) ? null : ((v >>> 1) ^ -(v & 1));
// Mate distance is a PLAIN varint (plies 39-44 decode to our M3..M1). Black mates are inferred, not
// captured; this branch covers a five-byte uint32-style form.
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
  } catch { return false; }
}

function ccrText(b) {
  if (!b) return '';   // proto3 omits a ply's unset commentary
  const parts = [];
  const rec = (x) => {
    for (const {f, w, v} of ccrWalk(x)) {
      if (w !== 2 || f === 2) continue;
      let txt = null;
      try { txt = new TextDecoder('utf-8', {fatal: true}).decode(v); } catch { txt = null; }
      // Short text also parses as a message ("h6" is field 13 = varint 54) that holds no text, so the word
      // vanished. Recurse only when the bytes cannot be text or the parse has a length-delimited field.
      if (ccrIsMsg(v) && (txt == null || ccrWalk(v).some(x => x.w === 2))) { rec(v); continue; }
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
    // a.f4.f1: the played move's score, a oneof of 1 = cp (zigzag, white-relative), 2 = mate in N
    const score = ccrSub(ccrSub(a, 4), 1);
    return {
      from: ccrAlg(ccrNum(ft, 1)),
      to: ccrAlg(ccrNum(ft, 2)),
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
  // 32 KB at a time: every byte is an argument of the call, and a whole texture is past the engine's limit
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64ToU8(b64) {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// The socket runs in the MAIN world of a chess.com tab: auth is the first-party session (Origin and
// cookies), which a worker socket cannot send (1008) and DNR cannot add (measured).
// Injected as a stringified function, so it must be SELF-CONTAINED.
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
    const done = (extra) => { if (settled) return; settled = true; try { ws.close(); } catch {} resolve(Object.assign({frames}, extra)); };
    const timer = setTimeout(() => done({note: 'stopped after 90s (no known terminal frame yet)'}), 90000);
    ws.onopen = () => { try { ws.send(bytes); } catch (e) { clearTimeout(timer); done({error: 'send failed: ' + e.message}); } };
    ws.onmessage = (ev) => {
      const u = new Uint8Array(ev.data); let bin = '';
      for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
      if (frames.length >= 300) frames.shift();   // the review comes last, after the progress frames
      frames.push(btoa(bin));
    };
    ws.onerror = () => { /* the close event carries the code */ };
    ws.onclose = (ev) => { clearTimeout(timer); done({closeCode: ev.code, closeReason: ev.reason || ''}); };
  });
}

// Load complete, or the timeout: the socket only needs the tab's origin, live long before load ends.
function ccrWaitComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; try { chrome.tabs.onUpdated.removeListener(onUpd); } catch {} resolve(); };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    try { chrome.tabs.onUpdated.addListener(onUpd); } catch { return resolve(); }
    setTimeout(finish, timeoutMs);
  });
}

// Borrow an open chess.com tab, or spawn one in the background (the caller closes it unless the user
// took it over). Never one with a game in it (page wrappers would see a socket the page never started),
// nor a discarded or frozen one.
const CCR_BUSY_PATH = /^\/(game|play|live|daily|variants|puzzles?)(\/|$)/;
function ccrCalmTab(t) {
  if (t.id == null || t.discarded || t.frozen) return false;
  try { return !CCR_BUSY_PATH.test(new URL(t.url || t.pendingUrl || '').pathname); } catch { return false; }
}

async function ccrEnsureTab() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({url: ['*://www.chess.com/*', '*://chess.com/*']}); } catch { /* */ }
  const existing = tabs.find(ccrCalmTab);
  if (existing) return {tab: existing, spawned: false};
  let tab;
  try { tab = await chrome.tabs.create({url: 'https://www.chess.com/', active: false}); }
  catch (e) { return {error: `could not open a chess.com tab (${e.message})`}; }
  await ccrWaitComplete(tab.id, 15000);
  return {tab, spawned: true};
}

// ONE REVIEW AT A TIME: B could adopt A's spawned tab, which A then closed under B's socket.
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
    // `code` is what the Review page shows (i18n.js); `error` stays the technical text
    if (res.error) return {sentBytes: bytes.length, sentB64: b64, viaTab: tab.url, spawnedTab: found.spawned, error: res.error,
                           code: /^(websocket refused|send failed)/.test(res.error) ? 'MPH-R03' : undefined};

    const raw = (res.frames || []).map(b64ToU8);
    const frames = raw.map((u, i) => ({b64: res.frames[i], len: u.length}));
    let decoded = null;
    try { decoded = ccrDecodeFrames(raw); } catch (e) { decoded = {error: String(e.message || e)}; }
    return {sentBytes: bytes.length, sentB64: b64, viaTab: tab.url, spawnedTab: found.spawned, decoded, frames, closeCode: res.closeCode, closeReason: res.closeReason, note: res.note};
  } finally {
    // Close our spawned tab only while it is still in the background on a calm page: the review takes
    // 20-100 s, and a user who switched to it or started a game there must not lose it.
    if (found.spawned) {
      try {
        const now = await chrome.tabs.get(tab.id);
        if (!now.active && ccrCalmTab(now)) await chrome.tabs.remove(tab.id);
      } catch { /* already closed */ }
    }
  }
}

// Bot-game tricks: a /play/computer game is refereed by the BROWSER, whose game object takes moves for
// both sides and a draw nobody offered. The panel sends moves already validated; this hands them to the
// page's own methods, injected on demand. /play/computer stays the url for the whole game (measured).
const BOT_PAGE_RE = /^https?:\/\/(www\.)?chess\.com\/play\/computer(\/|$|[?#])/;

// The asker's tab object (see askerTabId).
async function tabOfAsker(msg, sender) {
  if (sender.tab) return sender.tab;
  const id = askerTabId(msg, sender);
  return id === undefined ? undefined : chrome.tabs.get(id).catch(() => undefined);
}

async function botExploit(tab, req) {
  // The authenticated url: `wc-chess-board` exists in LIVE games too, where this desyncs the client.
  if (!tab || !tab.id || !BOT_PAGE_RE.test(tab.url || '')) return {ok: false, why: 'not-computer-page'};
  // the stored opt-in: the panel is not the trust boundary
  const st = await chrome.storage.local.get('bot_tricks');
  if (String(st.bot_tricks) !== 'true') return {ok: false, why: 'not-enabled'};

  const [r] = await chrome.scripting.executeScript({
    target: {tabId: tab.id}, world: 'MAIN', args: [req],
    func: (req) => {
      const board = document.querySelector('wc-chess-board');
      const game = board && board.game;
      if (!game) return {ok: false, why: 'no-board'};

      // Our colour first: every failure carries it, and a wrong Auto pick retries on it.
      let side = null;
      try {
        const p = game.getPlayingAs();
        side = (p === 1) ? 'white' : (p === 2) ? 'black' : null;
      } catch { /* different board build; fall through to the orientation */ }
      if (!side) { try { side = game.getOptions().flipped ? 'black' : 'white'; } catch { /* */ } }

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
      // Every line is an opening from the STANDARD start (a set-up or Chess960 start shares the
      // "w ... 0 1" tail). Fails closed on a short FEN, where NaN <= 1 is false.
      if (f.length < 6 || f[1] !== 'w' || !(Number(f[5]) <= 1)) return {ok: false, why: 'not-move-1', side, fen: before};
      if (f[0] !== 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR' || f[2] !== 'KQkq') return {ok: false, why: 'not-move-1', side, fen: before};
      if (!side) return {ok: false, why: 'no-side'};
      // the wrong colour's line hands the mate to the bot; a drawn line has no winner
      if (req.winner != null && req.winner !== side) return {ok: false, why: 'wrong-colour', side};

      // Measured: the bot does not answer a move made through game.move(), so the whole line (and a
      // closing draw claim) can be handed over with no race against a thinking opponent.
      const claimDraw = req.endWith === 'draw';
      const moves = Array.isArray(req.moves) ? req.moves : [];
      if (!moves.length) return {ok: false, why: 'no-moves', side};

      try { game.move(moves[0]); } catch (e) { return {ok: false, why: 'move-rejected', at: moves[0], side}; }
      // game.move() refuses by doing nothing: an unchanged position is the one reliable sign
      if (String(game.getFEN() || '') === before) return {ok: false, why: 'no-effect', side};

      // The rest plays in the page, NOT awaited (a worker may die mid-game). The first move that
      // finds the board off the line (a dragged piece, a refusal) stops it and skips the draw claim.
      const mean = Math.max(0, Math.min(5000, Number(req.delay) || 0));
      let last = String(game.getFEN() || '');
      (async () => {
        for (let i = 1; i < moves.length; i++) {
          // jittered: the archive keeps per-move clock times
          await new Promise(r => setTimeout(r, mean * (0.7 + Math.random() * 0.6)));
          if (String(game.getFEN() || '') !== last) return;
          try { game.move(moves[i]); } catch { return; }
          const now = String(game.getFEN() || '');
          if (now === last) return;
          last = now;
        }
        // no pause before the claim: measured both ways, it changed nothing
        if (claimDraw) { try { game.agreeDraw(); } catch { /* nothing left to end */ } }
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
  let needsAllow = false;   // the chosen folder could not be read: say so, not silence
  // LOCAL FIRST (in-browser, then the native host): standard chess without castling rights, which Syzygy
  // does not know
  const [placement, , castling] = fen.split(' ');
  if (path === 'standard' && castling === '-') {
    const men = (placement.match(/[a-z]/gi) || []).length;
    let local = await tablebaseBrowserLocal(fen, men);
    if (local?.needsAllow) { needsAllow = true; local = null; }
    local ||= await tablebaseLocal(fen, men);
    if (local) {
      const late = await tbMergeOnlineDtm(local, fen, men, path);   // Syzygy has no mate distances
      console.log('[Tablebase] local', fen, `${local.category} (${local.moves?.length ?? 0} moves${local.dtm != null ? ', dtm merged' : ''})`);
      if (!late) cacheAdd(tablebaseCache, TABLEBASE_CACHE_MAX, key, local);
      return local;
    }
  }
  const {json, error} = await lichessGet(tablebaseUrl(path, fen), 'tablebase');   // a miss just means the engine plays instead
  const out = error ? {error} : {...json, source: 'online'};
  console.log('[Tablebase]', fen, error || `${out.category} (${out.moves?.length ?? 0} moves)`);
  if (needsAllow) out.localNeedsAllow = true;   // the cache is cleared by Re-allow (tbChanged)
  if (out.error) console.warn('Mephisto: tablebase lookup failed -', out.error);
  else cacheAdd(tablebaseCache, TABLEBASE_CACHE_MAX, key, out);   // never cache a failure
  return out;
}

// Evict-oldest cache insert.
function cacheAdd(map, max, key, value) {
  if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
}

// Lichess's explorer needs OAuth (401 without), and its ACAO * forbids cookies: a per-user token is
// the only way in. No token is normal; the caller reports the 401.
async function lichessAuthHeader() {
  const t = await storedJson('lichess_token', '').catch(() => '');
  return t ? {Authorization: `Bearer ${t}`} : {};
}

async function explorerLookup({fen, db}) {
  const cfg = EXPLORER_DB[db] || EXPLORER_DB.masters;
  const key = `${db}|${fen}`;
  if (explorerCache.has(key)) return explorerCache.get(key);
  // NOT URLSearchParams: its '+' for the FEN's spaces matched nothing, a 200 that reads as "out of book"
  const params = Object.entries({...cfg.params, fen, topGames: '0', recentGames: '0'})
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  let out;
  for (const host of EXPLORER_HOSTS) {
    const url = `${host}${cfg.path}?${params}`;
    const {json, error, kind, status} = await lichessGet(url, 'explorer', {headers: await lichessAuthHeader()});
    out = status === 401 ? {error: 'Lichess needs an API token for the opening explorer - Settings > Beyond the engine > Lichess API token', kind: 'token'}
      : error ? {error, kind} : json;
    // the request, so "no moves" can be told from "wrong FEN" (never the Authorization header)
    console.log('[Explorer]', url, out.error || `${out.moves?.length ?? 0} moves`);
    // the other host is asked only when this one failed: it wants the same token and has the same rate limit
    if (!error || [401, 429, 503].includes(status)) break;
  }
  if (out.error) console.warn('Mephisto: opening explorer lookup failed -', out.error);
  else cacheAdd(explorerCache, EXPLORER_CACHE_MAX, key, out);   // never cache a failure
  return out;
}

async function text(path) {
  const r = await fetch(chrome.runtime.getURL(path));
  return r.ok ? r.text() : '';
}

async function dataUri(path, mime) {
  const r = await fetch(chrome.runtime.getURL(path));
  if (!r.ok) return null;
  return `data:${mime};base64,${toB64(new Uint8Array(await r.arrayBuffer()))}`;
}

// Only the texture of `board` (the theme about to be used) is inlined: all three were 784 KB of a
// 973 KB payload, parsed on EVERY open.
// The PROMISE is kept, not only its result, so two opens at once share one build. A failed or empty build is
// forgotten, so the next open tries again.
function buildPanelAssets(board) {
  const want = TEXTURED_THEMES.includes(board) ? board : null;
  if (panelAssetCache?.board === want) return panelAssetCache.p;
  const p = loadPanelAssets(want);
  panelAssetCache = {board: want, p};
  const forget = () => { if (panelAssetCache?.p === p) panelAssetCache = null; };
  p.then(({html}) => { if (!html) forget(); }, forget);
  return p;
}

async function loadPanelAssets(want) {
  const rawHtml = await text('src/popup/popup.html');
  // body markup only -- the scripts in <head> already run as content scripts. The popup's early theme
  // tag at the top of <body> goes too: in-page it would never run, and its src would point at the site.
  const body = rawHtml.replace(/[\s\S]*<body[^>]*>/i, '').replace(/<\/body>[\s\S]*/i, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>\s*/gi, '');
  let css = (await Promise.all(PANEL_CSS.map(text))).join('\n');
  // Rehome the popup PAGE's selectors onto the panel container. Every `body.mephisto-*` carries the
  // id too, or the id'd base rule would outrank dark mode (and a bare one would style the SITE's body).
  // `:host > *`, not :host: the host div sits in the site's body, whose computed style would carry
  // the --mp-* palette.
  css = css.replace(/\bbody\.mephisto-/g, '#mephisto-panel-body.mephisto-')
           .replace(/html,\s*body/g, '#mephisto-panel-body')
           .replace(/:root,\s*:host\b/g, ':host > *');
  // url() assets as bytes: a path would resolve against the SITE, an extension URL leaks our id.
  css = await inlineCssUrls(css, want);
  return {html: body, css};
}

const TEXTURED_THEMES = ['wood', 'marble', 'newspaper'];

// url(/path.ext) -> url(data:...) for every extension-local asset; `keep` is the one board texture
// carried. The others become `none`: a url() left in place would 404 against the SITE if applied.
async function inlineCssUrls(css, keep) {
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
    // a missing file costs that one piece, not the whole map
    const uri = await dataUri(`res/chesspieces/${pieceSet}/${p}.${pieceExt}`, mime).catch(() => null);
    if (uri) pieces[p] = uri;
  }));
  return pieces;
}

// Trusted CDP input (content scripts can't use chrome.debugger)
const attached = new Set();
// Tabs Autoplay's own input attached to. Switching the debugger capture off detaches every OTHER tab,
// or the "being debugged" bar stayed for the tab's life. Lost on restart: the safe direction.
const cdpInputTabs = new Set();
// tabId -> the document a warm attach was refused in: a refusal repeats every time, so cdpWarm skips
// that document until a navigation or a successful attach.
const warmRefused = new Map();
const lastPos = new Map(); // tabId -> {x, y}: where the synthetic cursor was left after the last click
const cdpSleep = (ms) => new Promise(r => setTimeout(r, ms));
// A mouseMoved is not acked until the page paints, so a hidden or covered tab never answers one
// (measured, Chrome for Testing 152: no reply in 4 s, while press/release acked in 5-13 ms). A move
// gets this long; the click still goes.
const CDP_MOVE_ACK_MS = 1000;
// Tabs with a mouseMoved unanswered: no further move is sent (one queued command per tab, not per retry).
const moveStalled = new Set();
// Stale this long past the travel, from the ask: the panel stops waiting at the same point (click_timeout_ms).
const CDP_CLICK_GRACE_MS = 3000;
// WHAT THE PAGE READS OFF THE BUTTON. Omitted `force` sent pointerdown.pressure 0, which no mouse
// produces; a mouse reports 0.5 while a button is down, 0 otherwise (measured, CfT 152). Applied in
// cdpDispatch, so every event is covered.
const CDP_FORCE = true;
const PRESS_FORCE = 0.5;
function withForce(e) {
    if (!CDP_FORCE || e.type === 'mouseWheel') return e;
    const down = e.type === 'mousePressed' || (e.buttons & 1) === 1;
    return {...e, force: down ? PRESS_FORCE : 0};
}
// A CLICK TAKES TIME. A hand holds the button and settles before pressing, lognormally. Fitted on
// test/record-cursor.html (28.11.2026, 82 clicks, small: re-fit on a longer one): hold p10/p50/p90
// 66.7/83.2/100.0 ms (log-sd 0.16), settle 15.6/23.4/81.7 ms (log-sd ~0.95, p99 256 ms).
const CDP_CLICK_HOLD = true;
const CDP_PRESS_AT_PATH_END = true;   // press on the path's own last point
const HOLD_MED_MS = 83, HOLD_LOG_SD = 0.16, HOLD_MIN_MS = 50, HOLD_MAX_MS = 160;
const DWELL_MED_MS = 23, DWELL_LOG_SD = 0.95, DWELL_MIN_MS = 8, DWELL_MAX_MS = 260;
function logNormalMs(medianMs, logSd, lo, hi) {   // Box-Muller
    const u = Math.max(1e-9, Math.random()), v = Math.random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return Math.round(Math.min(hi, Math.max(lo, medianMs * Math.exp(logSd * z))));
}
const clickHoldMs = () => CDP_CLICK_HOLD ? logNormalMs(HOLD_MED_MS, HOLD_LOG_SD, HOLD_MIN_MS, HOLD_MAX_MS) : 0;
const clickDwellMs = () => CDP_CLICK_HOLD ? logNormalMs(DWELL_MED_MS, DWELL_LOG_SD, DWELL_MIN_MS, DWELL_MAX_MS) : 0;
// Settle and hold are CARVED OUT of the humanizer's travel budget, never added; a short budget keeps
// half for the path and overruns by tens of ms.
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
    // Calibration reads only serially-awaited steps: batched snaps overlap (~6t recorded for 3t of
    // wall time) and ratcheted the worker into never drawing a path. A move given up on is not one
    // either: a hidden tab acks it when it paints again, minutes later, and pinned the average at 40.
    if (paced && !gaveUp) { pacedCalls++; pacedTotalMs += dt; }
    const err = chrome.runtime.lastError;
    if (isMove && target.tabId) moveStalled.delete(target.tabId);   // it answered, late or not
    if (gaveUp) return;   // the caller moved on a second ago; lastError is read above so Chrome does not log it
    // Our set said attached, Chrome says not (a detach nobody told us of):
    // attach for real and resend, once.
    if (err && !retried && target.tabId && /not attached/i.test(err.message || '')) {
      attached.delete(target.tabId);
      return cdpAttach(target.tabId).then(() => cdpDispatch(target, params, paced, true)).then(resolve, reject);
    }
    return err ? reject(new Error(err.message)) : resolve();
  });
});

// A click with no mouseMoved before it is a giveaway (issue #36 / M2): the cursor travels an eased,
// bowed, jittered path that spends the caller's travel budget. Steps are sized by what a paced
// dispatch costs HERE (measured ~26ms, not 60fps' 16), from this worker's running average.
let pacedCalls = 0, pacedTotalMs = 0;

function stepCostMs() {
  // [8, 40]: 8 = fastest paced dispatch on an idle M-series Mac; 40 stops one loaded stretch from
  // costing every later move its path.
  if (pacedCalls >= 10) return Math.min(40, Math.max(8, pacedTotalMs / pacedCalls));
  return 16; // no average worth trusting yet
}

function pathSteps(travelMs) {
  // press and release are not deducted: that collapsed ordinary 200-300ms moves to one waypoint
  return Math.max(1, Math.min(40, Math.round(travelMs / stepCostMs())));
}

// Snap vs path is the CALLER's budget (8ms snap, 0 hidden tab), never the calibrated step count.
const CDP_SNAP_MS = 10;

// Per-waypoint jitter (fraction of a step) and the chance an inner waypoint is dropped (a missed
// poll). Fitted on test/record-cursor.html (28.11.2026): spread 3.7% of the mean gap (uniform
// +-0.06 is 3.5%); 0.09 per point gives 91% / 8.2% / 0.7% gaps at one / two / three quanta.
const CDP_STEP_JITTER = true;
const STEP_JITTER = 0.06;
const STEP_SKIP = 0.09;

// Aimed movement peaks around a third of the way in (smoothstep measured tPeak 0.50-0.52): a shifted
// logistic, normalised so p(0) === 0 and p(1) === 1 exactly.
function easeAim(t, k, t0) {
    const L = (v) => 1 / (1 + Math.exp(-k * (v - t0)));
    const a = L(0), b = L(1);
    return (L(t) - a) / (b - a);
}

// A cubic Bezier: two independent control points make the arc lopsided, not mirror-symmetric.
function bezPoint(u, p0, c1, c2, p3) {
    const v = 1 - u;
    return v * v * v * p0 + 3 * v * v * u * c1 + 3 * v * u * u * c2 + u * u * u * p3;
}

// Returns {at, full}: the last point sent (jittered, so not the target), or the start when none was, and whether
// the whole path was drawn. It is not when none was asked for, the tab stalled or `expired()` said stop.
async function cdpMove(target, fromX, fromY, x, y, travelMs, held = false, expired = () => false) {
  // `held`: mid-DRAG, the events must say the button is down or the drop never lands.
  // travelMs 0 = no path at all (a hidden tab): every step is an awaited round trip.
  let at = {x: fromX, y: fromY};
  if (travelMs <= 0 || moveStalled.has(target.tabId)) return {at, full: false};   // a stalled tab is sent none
  const dist = Math.hypot(x - fromX, y - fromY);
  // A floor of ONE step: under load each await waits on a descheduled worker (measured workerMs 1466,
  // 132 of it in chrome.debugger), and one mouseMoved already makes the press not the cursor's first.
  const steps = pathSteps(travelMs);
  const px = dist ? -(y - fromY) / dist : 0, py = dist ? (x - fromX) / dist : 0; // perpendicular unit
  // Control points at 1/4 and 3/4 of the chord, each pushed sideways by its own amount (envelope 15%
  // of the distance, max 24px); sometimes the second flips and the path S-curves.
  const env = Math.min(dist * 0.15, 24);
  const side = Math.random() < 0.5 ? 1 : -1;
  const o1 = side * env * (0.2 + Math.random() * 0.8);
  const o2 = side * env * (0.2 + Math.random() * 0.8) * (Math.random() < 0.15 ? -1 : 1);
  const c1x = fromX + (x - fromX) * 0.25 + px * o1, c1y = fromY + (y - fromY) * 0.25 + py * o1;
  const c2x = fromX + (x - fromX) * 0.75 + px * o2, c2y = fromY + (y - fromY) * 0.75 + py * o2;
  const k = 7 + Math.random() * 4, t0 = 0.30 + Math.random() * 0.12;   // peak speed at 30-42%
  // OVERSHOOT AND CORRECT about a third of the time, as aimed movement does (what makes Fitts's law).
  // The correction is the last slice of the SAME steps: a growing path misses its deadline.
  const overshooting = dist > 45 && Math.random() < 0.3 && steps >= 6;
  const osMag = overshooting ? Math.min(dist * 0.05, 11) * (0.5 + Math.random()) : 0;
  const ux = dist ? (x - fromX) / dist : 0, uy = dist ? (y - fromY) / dist : 0;
  // where the cursor actually sails to before coming back; a touch off-axis, like a real miss
  const overX = x + ux * osMag + px * osMag * (Math.random() - 0.5);
  const overY = y + uy * osMag + py * osMag * (Math.random() - 0.5);
  const corrFrom = overshooting ? Math.max(2, Math.round(steps * 0.18)) : 0;  // last N steps correct
  const mainSteps = steps - corrFrom;
  // PACE TO A DEADLINE, not a sleep per step: with a native engine's frames relayed here, slice +
  // dispatch per step turned a 125ms move into 3s.
  const startedAt = Date.now();
  const span = Math.max(travelMs * 0.5, travelMs - stepCostMs());
  for (let i = 1; i <= steps; i++) {
    if (expired()) return {at, full: false};
    const t = i / steps;
    // Wait for the point, THEN send it, so the last one ends the path where the settle starts (sent
    // first, the press gap measured 46-54 ms against a hand's 23). `span` ends one dispatch early.
    // A hand's stream is a grid with dropped beats (6,532 gaps, 28.11.2026: 87.1% within 8.0-8.4 ms,
    // a spike at two quanta): small jitter per point, an inner point sometimes skipped.
    if (CDP_STEP_JITTER && i > 1 && i < steps && Math.random() < STEP_SKIP) continue;
    {
      const slip = (CDP_STEP_JITTER && i < steps) ? (Math.random() - 0.5) * 2 * STEP_JITTER * (span / steps) : 0;
      const wait = (startedAt + span * t + slip) - Date.now();
      if (wait > 0) await cdpSleep(wait);
    }
    // `u` is the Bezier parameter, not arc length (a few percent off). ponytail: arc-length
    // reparameterisation if a profile ever needs to be exact.
    let mx, my;
    if (overshooting && i > mainSteps) {
        // the correction: from where the cursor sailed to, back onto the target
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
    at = {x: mx, y: my};
    // A drift passes `retried` so cdpDispatch never attaches the debugger for it; see driftTargets.
    const r = await cdpDispatch(target, held ? {type: 'mouseMoved', x: mx, y: my, button: 'left', buttons: 1}
                                             : {type: 'mouseMoved', x: mx, y: my, button: 'none'}, true, driftTargets.has(target));
    if (r === 'stalled') return {at, full: false};   // not rendering: drawing more of the path only queues more
  }
  return {at, full: true};   // the last step is never skipped, so this is the path's end
}

// THE THINK-TIME DRIFT: legs planned by the content script (planThinkDrift), drawn with cdpMove from
// wherever the cursor is, inside `rect`. A click stops it first. Never on a tab Autoplay has not
// attached, a stalled tab, or before the first click (a drift from nowhere is the M2 jump).
const hoverRuns = new Map();   // tabId -> {stop, done}
// THE DRIFT NEVER ATTACHES: its moves skip cdpDispatch's re-attach, or a detach mid-drift brought the
// bar back on a page nothing would detach again.
const driftTargets = new WeakSet();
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
  const target = {tabId};
  driftTargets.add(target);
  const gone = () => run.stop || !attached.has(tabId);
  run.done = (async () => {
    let p = from;
    for (const leg of legs.slice(0, 12)) {
      if (gone() || !Number.isFinite(leg?.dx) || !Number.isFinite(leg?.dy)) break;
      const to = {x: clampX(p.x + leg.dx), y: clampY(p.y + leg.dy)};
      const {at, full} = await cdpMove(target, p.x, p.y, to.x, to.y, Math.min(2000, Math.max(0, leg.ms || 0)), false, gone);
      if (!attached.has(tabId)) break;   // detached: leave no cursor behind for a later click to start from
      p = at;
      lastPos.set(tabId, p);
      if (!full) break;
    }
  })();
  hoverRuns.set(tabId, run);
  try { await run.done; } finally { if (hoverRuns.get(tabId) === run) hoverRuns.delete(tabId); }
  return !run.stop;
}

// How long to let the page settle after the debugger infobar appears. Only ever paid once per tab.
const ATTACH_SETTLE_MS = 450;

// A click under the in-page panel: the content script makes the panel click-through when told the
// press is next (`through` is its token), not over the whole reach, where the user's own panel clicks
// went to the page. Awaited so the press finds it done; capped, so a lost answer still presses.
const PRESS_THROUGH_ACK_MS = 1000;
function pressThrough(tabId, through) {
  if (!through) return Promise.resolve();
  return Promise.race([
    chrome.tabs.sendMessage(tabId, {panelThrough: through}, {frameId: 0}).catch(() => {}),
    cdpSleep(PRESS_THROUGH_ACK_MS)]);
}

// The deadline of one click or drag, counted from the ask, as the panel counts its own wait: started after the
// attach and the drift's end, it let a click be pressed after the panel had given up on it and sent the next.
function cdpDeadline(travelMs, what) {
  const at = Date.now() + Math.max(0, travelMs) + CDP_CLICK_GRACE_MS;
  const expired = () => Date.now() > at;
  return {expired, stillWanted: () => { if (expired()) throw new Error(`${what} expired before it was pressed`); }};
}

async function cdpClick(tabId, x, y, travelMs = 0, through = null) {
  if (!tabId) throw new Error('no tabId');
  const {expired, stillWanted} = cdpDeadline(travelMs, 'click');
  cdpInputTabs.add(tabId);
  const target = {tabId};
  await cdpAttach(tabId);
  await stopHover(tabId);   // a think-time drift ends where the reach for this square begins
  // first click on a fresh tab: no known cursor pos -- start a short hop away so there's still travel
  const from = lastPos.get(tabId) || {x: x - 40 - Math.random() * 40, y: y - 30 - Math.random() * 30};
  const opts = {x, y, button: 'left', clickCount: 1};
  // A SNAP's events go out in one task (CDP keeps order per session): each await can wait
  // hundreds of ms for an idle, deprioritised worker (measured workerMs 1365, 19 in the debugger).
  if (travelMs <= CDP_SNAP_MS) {
    await pressThrough(tabId, through);
    stillWanted();
    const evts = (travelMs > 0 && !moveStalled.has(tabId)) ? [{type: 'mouseMoved', x, y, button: 'none'}] : [];
    evts.push({...opts, type: 'mousePressed'});
    lastPos.set(tabId, {x, y});
    const sent = evts.map(e => cdpDispatch(target, e));
    // The hold starts at the press's ack, never the move's: an unpainted tab leaves the move
    // unanswered until CDP_MOVE_ACK_MS, which held the button down a whole second.
    if (sent.length > 1) sent[0].catch(() => { /* the press reports a dead session too */ });
    await sent[sent.length - 1];
    // the one slot worth paying: the hold
    await cdpSleep(clickHoldMs());
    await cdpDispatch(target, {...opts, type: 'mouseReleased'});
    return;
  }
  const dwell = clickDwellMs(), hold = clickHoldMs();
  const {at, full} = await cdpMove(target, from.x, from.y, x, y, carvePath(Math.max(0, travelMs), dwell, hold), false, expired);
  lastPos.set(tabId, at);   // also where a click that is given up on leaves the cursor
  stillWanted();   // the path may have been parked on a hidden tab until now
  const armed = pressThrough(tabId, through);   // asked during the settle, not after it
  await cdpSleep(dwell);                    // the hand lands and settles before it presses
  await armed;
  stillWanted();
  // Press where the cursor IS, but only after a full path: one cut short stopped near the
  // PREVIOUS click's square and selected last turn's piece.
  const end = CDP_PRESS_AT_PATH_END && full ? at : {x, y};
  lastPos.set(tabId, end);
  const press = {...opts, x: end.x, y: end.y};
  await cdpDispatch(target, {...press, type: 'mousePressed'});
  await cdpSleep(hold);
  await cdpDispatch(target, {...press, type: 'mouseReleased'});
}

// Press at the origin, travel with the button DOWN, release at the destination.
async function cdpDrag(tabId, x1, y1, x2, y2, travelMs = 0, through = null) {
  if (!tabId) throw new Error('no tabId');
  const {expired, stillWanted} = cdpDeadline(travelMs, 'drag');
  cdpInputTabs.add(tabId);
  const target = {tabId};
  await cdpAttach(tabId);
  let pressed = false, released = false;
  try {
    await stopHover(tabId);   // as in cdpClick
    const from = lastPos.get(tabId) || {x: x1 - 40 - Math.random() * 40, y: y1 - 30 - Math.random() * 30};
    const reach = Math.max(0, travelMs) * 0.35, carry = Math.max(0, travelMs) * 0.65;   // one budget
    const {at} = await cdpMove(target, from.x, from.y, x1, y1, reach, false, expired);
    lastPos.set(tabId, at);   // as in cdpClick
    stillWanted();
    await pressThrough(tabId, through);   // through the carry too: the release lands under the panel
    stillWanted();
    pressed = true;
    await cdpDispatch(target, {type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1});
    await cdpMove(target, x1, y1, x2, y2, carry, true, expired);
    const [rx, ry] = expired() ? [x1, y1] : [x2, y2];   // a stale drag lets go where it picked up
    // land ON the destination first (the eased path stops a hair short), unless the tab is stalled
    if (!expired() && !moveStalled.has(tabId)) {
      await cdpDispatch(target, {type: 'mouseMoved', x: x2, y: y2, button: 'left', buttons: 1});
    }
    released = true;
    await cdpDispatch(target, {type: 'mouseReleased', x: rx, y: ry, button: 'left', buttons: 0, clickCount: 1});
    lastPos.set(tabId, {x: rx, y: ry});
  } catch (e) {
    // never leave the button down: release at the origin, best effort
    if (pressed && !released) {
      cdpDispatch(target, {type: 'mouseReleased', x: x1, y: y1, button: 'left', buttons: 0, clickCount: 1})
        .catch(() => { /* already gone */ });
    }
    throw e;
  }
}

// Attach, resolving once the page has settled under the infobar (it shrinks the viewport and the board
// re-lays out). The PROMISE is cached, so a second caller inside the settle waits too.
const attaching = new Map();   // tabId -> the attach still inside its settle
function cdpAttach(tabId) {
  if (attaching.has(tabId)) return attaching.get(tabId);
  if (attached.has(tabId)) return Promise.resolve();
  const p = new Promise((resolve, reject) => {
    chrome.debugger.attach({tabId}, '1.3', () => {
      // "Another debugger is already attached" is fine -- we stay attached after the first click
      if (chrome.runtime.lastError && !/already attached/i.test(chrome.runtime.lastError.message)) {
        // "refused", not "failed": a refusal repeats every time, so the move is not re-issued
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
// Everything kept per attached tab goes with the attachment, whoever ended it.
function forgetCdpTab(tabId) {
  for (const kept of [attaching, attached, cdpInputTabs, lastPos, moveStalled, puzzleNetTabs]) kept.delete(tabId);
}
chrome.debugger.onDetach?.addListener((src) => {
  if (src.tabId) forgetCdpTab(src.tabId);
});

// Puzzle payloads over the debugger: chess.com's Puzzle Rush takes its own fetch before the page probe
// installs (measured: 16-20KB of puzzles returned while the probe saw none). OPT-IN: it raises the
// "being debugged" infobar.
const puzzleNetTabs = new Set();          // tabs we have enabled the Network domain on
const PUZZLE_BODY_URL = /\/(callback\/tactics|puzzles?|tactics|training|storm|racer)\b|challenge\/puzzles|puzzle/i;
const PUZZLE_BODY_MAX = 4e6;
// Diagnostics only (self.puzzleNetDebug()): tells "off", "nothing sent" and "forwarded" apart.
const puzzleNet = {matched: 0, forwarded: 0, urls: []};   // urls: the last few matched
const PUZZLE_URLS_KEPT = 6;
self.puzzleNetDebug = () => ({tabs: [...puzzleNetTabs], ...puzzleNet});

// Both toggles, read fresh: values are JSON strings in this store, and "false" is a truthy string.
async function puzzleNetWanted() {
  try {
    const c = await chrome.storage.local.get(['puzzle_mode', 'puzzle_capture', 'puzzle_capture_cdp']);
    const on = (k) => { try { return JSON.parse(c[k] ?? 'false') === true; } catch { return false; } };
    return on('puzzle_mode') && on('puzzle_capture') && on('puzzle_capture_cdp');
  } catch { return false; }
}

// The page-world puzzle probe (it wraps fetch, XHR, WebSocket and Response, all readable by the page)
// is registered only while Puzzle Capture is on, on PUZZLE PAGES only, reconciled at every worker start.
// Not gated on Puzzle Mode: that switches on too late for a document_start script.
const PUZ_PROBE_ID = 'pz';
// ONE route table for the probe and the debugger capture, pinned against the content script's
// isPuzzlePage(). /daily is chess.com's Daily Puzzle; daily GAMES live under /game/daily.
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
  try { u = new URL(url); } catch { return false; }
  const rs = /^https?:$/.test(u.protocol) && PUZZLE_ROUTES[u.hostname];
  return !!rs && rs.some(r => u.pathname === '/' + r || u.pathname.startsWith('/' + r + '/'));
};
let puzProbeChain = Promise.resolve();   // one at a time: a quick off-on must not race its own register
function syncPuzProbe() {
  puzProbeChain = puzProbeChain.then(async () => {
    try {
      const want = (await storedJson('puzzle_capture', false)) === true;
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
// Direct Moves' page-world probe (mv-probe.js wraps WebSocket.prototype.send on lichess and calls chess.com's
// board API, both visible to the page) is registered only while Direct Moves is on, reconciled like the
// puzzle probe. Every page of both sites: a game is not a route that can be told from the URL.
const MV_PROBE_ID = 'mv';
const MV_PROBE_MATCHES = ['*://lichess.org/*', '*://www.chess.com/*', '*://chess.com/*'];
let mvProbeChain = Promise.resolve();
function syncMvProbe() {
  mvProbeChain = mvProbeChain.then(async () => {
    try {
      const want = (await storedJson('direct_moves', false)) === true;
      const reg = await chrome.scripting.getRegisteredContentScripts({ids: [MV_PROBE_ID]});
      const have = reg.length > 0;
      const sameMatches = have && [...(reg[0].matches || [])].sort().join() === [...MV_PROBE_MATCHES].sort().join();
      if (want && !have) {
        await chrome.scripting.registerContentScripts([{
          id: MV_PROBE_ID, matches: MV_PROBE_MATCHES,
          js: ['src/scripts/mv-probe.js'], world: 'MAIN', runAt: 'document_start', persistAcrossSessions: true,
        }]);
      } else if (want && !sameMatches) {
        await chrome.scripting.updateContentScripts([{id: MV_PROBE_ID, matches: MV_PROBE_MATCHES}]);
      } else if (!want && have) {
        await chrome.scripting.unregisterContentScripts({ids: [MV_PROBE_ID]});
      }
    } catch (e) { console.warn('Direct Moves probe registration failed:', e); }
  });
  return mvProbeChain;
}
syncMvProbe();
chrome.runtime.onInstalled.addListener(() => { syncMvProbe(); });

syncPuzProbe();
chrome.runtime.onInstalled.addListener(() => { syncPuzProbe(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.puzzle_capture) syncPuzProbe();
  if (area === 'local' && changes.direct_moves) syncMvProbe();
  // any of the three off stops the capture on watched tabs; back on re-arms open puzzle pages
  if (area === 'local' && (changes.puzzle_mode || changes.puzzle_capture || changes.puzzle_capture_cdp)) {
    puzzleNetWanted().then(want => {
      if (!want) for (const id of [...puzzleNetTabs]) puzzleNetStop(id);
      else puzzleNetRearm();
    });
  }
});

// Tabs already on a puzzle page when the capture comes on (a Rush run is one page): otherwise only a
// page load arms them. Enabling an armed tab is a no-op.
function puzzleNetRearm() {
  try {
    chrome.tabs.query({}, (tabs) => {
      if (chrome.runtime.lastError) return;
      for (const t of tabs || []) {
        if (t.id != null && PUZZLE_PAGE_URL(t.url || '')) puzzleNetEnable(t.id).catch(() => { /* declined */ });
      }
    });
  } catch { /* no tabs API in this context */ }
}

// A worker restart empties these sets but the debugger attachment survives: reconcile at every start.
// A target's `attached` says that a debugger is there, not whose: with DevTools open on a tab we never
// attached to, the puzzle capture then heard nothing. Only a tab that takes a command from us is ours.
// A puzzle tab is adopted only while the capture is wanted.
const takesOurCommands = (tabId) => new Promise((resolve) => chrome.debugger.sendCommand({tabId},
  'Input.setIgnoreInputEvents', {ignore: false}, () => resolve(!chrome.runtime.lastError)));   // false is its normal state
function adoptAttachedTabs() {
  try {
    chrome.debugger.getTargets(async (targets) => {
      if (chrome.runtime.lastError) return;
      const ours = [];
      for (const t of targets || []) if (t.attached && t.tabId && await takesOurCommands(t.tabId)) ours.push(t);
      for (const t of ours) attached.add(t.tabId);
      if (!(await puzzleNetWanted())) return;
      for (const t of ours) if (PUZZLE_PAGE_URL(t.url || '')) puzzleNetTabs.add(t.tabId);
    });
  } catch { /* no debugger permission granted yet */ }
}
adoptAttachedTabs();

// Capture off, tab kept: an attachment only the capture used is dropped (nothing else would detach
// it); one Autoplay's clicks used stays, with Network off.
function puzzleNetStop(tabId) {
  if (!cdpInputTabs.has(tabId)) return puzzleNetDetach(tabId);
  puzzleNetTabs.delete(tabId);
  try { chrome.debugger.sendCommand({tabId}, 'Network.disable', {}, () => void chrome.runtime.lastError); } catch { /* gone */ }
}

function puzzleNetDetach(tabId) {
  forgetCdpTab(tabId);   // our own detach fires no onDetach
  try { chrome.debugger.detach({tabId}, () => void chrome.runtime.lastError); } catch { /* gone */ }
}

// A puzzle page loaded: attach if wanted. The same tab navigating AWAY detaches (`info.url` catches SPA
// route changes too): the bar must not follow the user to another site.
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
  try { await puzzleNetEnable(tabId); } catch { /* the user can decline the attachment */ }
});

// Network.enable on every load, even for a tab in the set (the restart reconciliation cannot know).
// The page and the setting are read AGAIN after the attach settle: both teardowns only see tabs
// already in the set.
async function puzzleNetEnable(tabId) {
  await cdpAttach(tabId);
  await new Promise((res) => chrome.debugger.sendCommand({tabId}, 'Network.enable', {}, () => {
    void chrome.runtime.lastError; res();
  }));
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !PUZZLE_PAGE_URL(tab.url || '') || !(await puzzleNetWanted())) { puzzleNetStop(tabId); return; }
  puzzleNetTabs.add(tabId);
}

// A body goes straight into the MAIN world (an isolated->main event detail arrives null), on the
// probe's own random channel `<sid>c`, read from the content scripts' isolated world together with
// its document. No sid yet: asked again briefly, then dropped.
const PUZZLE_SID_RETRY_MS = 700, PUZZLE_SID_TRIES = 3;
async function puzzleNetDeliver(tabId, body, tries = 0) {
  let sid = null, documentId;
  try {
    const [r] = await chrome.scripting.executeScript({target: {tabId},
      func: () => (typeof puzSid === 'string' ? puzSid : null)});
    sid = r && r.result;
    documentId = r && r.documentId;
  } catch { return; }   // tab navigated or closed
  if (typeof sid !== 'string' || !/^[A-Za-z0-9]{1,24}$/.test(sid)) {
    if (tries < PUZZLE_SID_TRIES) setTimeout(() => puzzleNetDeliver(tabId, body, tries + 1), PUZZLE_SID_RETRY_MS);
    return;
  }
  try {
    await chrome.scripting.executeScript({
      target: documentId ? {tabId, documentIds: [documentId]} : {tabId}, world: 'MAIN',
      func: (name, body) => { try { document.dispatchEvent(new CustomEvent(name, {detail: body})); } catch { /* */ } },
      args: [sid + 'c', body],
    });
  } catch { /* that document is gone */ }
}

chrome.debugger.onEvent?.addListener((src, method, params) => {
  if (method !== 'Network.responseReceived' || !src.tabId || !puzzleNetTabs.has(src.tabId)) return;
  try {
    const url = params?.response?.url || '';
    const mime = params?.response?.mimeType || '';
    if (!/json/i.test(mime) || !PUZZLE_BODY_URL.test(url)) return;
    puzzleNet.matched++;
    puzzleNet.urls.push(url.replace(/^https?:\/\/[^/]+/, '').slice(0, 80));
    if (puzzleNet.urls.length > PUZZLE_URLS_KEPT) puzzleNet.urls.shift();
    // the body is fetchable only briefly: ask now, not at loadingFinished
    setTimeout(() => {
      chrome.debugger.sendCommand({tabId: src.tabId}, 'Network.getResponseBody',
        {requestId: params.requestId}, (r) => {
          if (chrome.runtime.lastError || !r || r.base64Encoded || typeof r.body !== 'string') return;
          if (!r.body || r.body.length > PUZZLE_BODY_MAX) return;
          puzzleNet.forwarded++;
          puzzleNetDeliver(src.tabId, r.body);
        });
    }, 60);
  } catch { /* a diagnostic path must never break the worker */ }
});

// Free a closed tab's offscreen engines: the panel's (clientId == String(tabId), ENGINE_CLIENT in
// popup.js) and its sub-clients (Maia second inference, Human Reply, :bn, Evals on Your Arrows).
chrome.tabs.onRemoved.addListener((tabId) => {
  warmRefused.delete(tabId);
  editPanelTabs((panelTabs) => {
    if (panelTabs[tabId]) { delete panelTabs[tabId]; return panelTabs; }
  });
  for (const sub of ['', ':m2', ':hr', ':bn', ':ua']) {
    chrome.runtime.sendMessage({toOffscreen: true, clientId: String(tabId) + sub, cmd: 'dispose'},
      () => void chrome.runtime.lastError);
  }
});

// The offscreen engine host: an extension-origin page (SharedArrayBuffer via COEP/COOP) that no site
// can count as a browsing context (issue #35 §3.1/§3.3).
async function hasOffscreen() {
  if (!chrome.runtime.getContexts) return false; // older Chrome: assume none, createDocument will guard
  const ctx = await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']});
  return ctx.length > 0;
}
// A document that exists can be in its 30 s idle countdown (after its last client, or before its first) and
// close before the caller's `init` lands: a Review pool starting then lost every engine. Asked to hold,
// it re-arms the countdown; no answer means it is gone, so a new one is made.
// 'held', 'gone' (no listener: closing or not there) or 'silent': the document is there and did not
// answer. A hung main thread (an engine wedged under it) answered nothing for good, and every caller,
// every panel's engine restart included, then waited forever on this create. Silent for two asks of
// OFFSCREEN_HOLD_MS each, it is closed and made again: a close ends every engine in it (the panels
// rebuild theirs through the silent-engine revive), so a main thread busy for a few seconds is spared.
const OFFSCREEN_HOLD_MS = 5000;
const holdOffscreen = () => Promise.race([
  chrome.runtime.sendMessage({offscreenHold: true}).then(r => (r?.held === true ? 'held' : 'gone'), () => 'gone'),
  new Promise(r => setTimeout(() => r('silent'), OFFSCREEN_HOLD_MS)),
]);
// Made only for a panel, a page or a screen read that asks. At every cold start, which any page load can
// be, it was made for nobody.
// ONE CREATE IN FLIGHT, SHARED: an overlapping call resolved at once (21 ms against a 251 ms load)
// and the panel's `init` reached no listener.
let offscreenCreating = null;
async function ensureOffscreen() {
  if (offscreenCreating) return offscreenCreating;
  offscreenCreating = (async () => {
    try {
      if (await hasOffscreen()) {
        const hold = await holdOffscreen();
        if (hold === 'held') return;
        if (hold === 'silent' && await holdOffscreen() === 'held') return;
        if (hold === 'silent' && await hasOffscreen()) {
          console.warn('[Mephisto] the engine document stopped answering -- replacing it');
          await chrome.offscreen.closeDocument().catch(() => { /* closed meanwhile */ });
        }
      }
      await chrome.offscreen.createDocument({
        url: 'src/offscreen/offscreen.html',
        reasons: ['WORKERS'], // the engine spawns pthread web workers
        justification: 'Runs the WASM chess engine off the page so the panel needs no in-page iframe.',
      });
    } catch (e) {
      // a create racing one from before this worker woke still throws "Only a single..." -- benign
      if (!/only a single/i.test(String(e))) throw e;
    }
  })().finally(() => { offscreenCreating = null; });
  return offscreenCreating;
}

mark('ready');
saveStartup();

// UI mode: 'floating' (default, the in-page overlay) or 'popup' (the toolbar bubble, no page
// footprint). A set popup makes the icon open the bubble; cleared, onClicked fires and toggles the overlay.
function applyUiMode(mode) {
  chrome.action.setPopup({popup: mode === 'popup' ? 'src/popup/popup.html' : ''});
}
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

// THE PAGE SCRIPTS (1.3 MB) LOAD BY THEMSELVES ON THE CHESS SITES ONLY. A panel can be opened on any page
// (Manual Mode, Follow Screen): there they are loaded when it is.
const PAGE_WAIT_MS = 200, PAGE_WAITS = 10;
// Runs in the tab, once its document is idle.
function claimPage(hosts) {
  if (!self.MephistoKeyGuard || !chrome.runtime?.id) return 'stale';
  if (self.MephistoContent) return 'ready';
  return hosts.includes(location.hostname) ? 'soon' : 'load';   // soon: Chrome is about to put them in
}
async function loadPage(tabId) {
  const {matches, js: files} = chrome.runtime.getManifest().content_scripts[0], hosts = matches.map(m => m.split('/')[2]);
  for (let i = 0; i < PAGE_WAITS; i++) {
    const [r] = await chrome.scripting.executeScript({target: {tabId}, func: claimPage, args: [hosts]});
    if (r.result === 'load') {   // into the document that was asked, not one the tab has gone to since
      await chrome.scripting.executeScript({target: {tabId, documentIds: [r.documentId]}, files});
      return true;
    }
    if (r.result !== 'soon') return r.result === 'ready';
    await new Promise(res => setTimeout(res, PAGE_WAIT_MS));
  }
  return false;
}
// Resolves to whether the tab's page scripts are there, false when it takes a reload; rejects on a page no
// extension may script (Web Store, chrome://). One load per tab: a second popup.js would replace a live panel.
const pageLoads = new Map();   // tabId -> Promise
function ensurePage(tabId) {
  if (!pageLoads.has(tabId)) pageLoads.set(tabId, loadPage(tabId).finally(() => pageLoads.delete(tabId)));
  return pageLoads.get(tabId);
}

const toggleOverlayIn = (tabId) => new Promise(res => chrome.tabs.sendMessage(tabId, {toggleOverlay: true},
  () => res(!/receiving end does not exist/i.test(chrome.runtime.lastError?.message || ''))));
const clickedTabs = new Set();   // an impatient second click would close the panel the first one is opening
async function clickTab(tabId) {
  if (clickedTabs.has(tabId)) return;
  clickedTabs.add(tabId);
  try {
    if (await toggleOverlayIn(tabId)) return;
    if (!await ensurePage(tabId) || !await toggleOverlayIn(tabId)) showReloadHint(tabId);
  } catch { /* no extension may script this page, or the tab is gone */
  } finally { clickedTabs.delete(tabId); }
}
chrome.action.onClicked.addListener((tab) => { if (tab.id) clickTab(tab.id); });
// The tab's content script was cut off by an update or reload (Chrome does not re-inject it) or the tab
// predates the install. The click did nothing at all; say why, as popup mode's panel does. Re-injecting
// is no fix: the orphaned script's overlay and page listeners are still there.
async function showReloadHint(tabId) {
  const KEY = 'panel.reload_the_page';
  let lang = MephistoI18n.DEFAULT_LANG;
  try { lang = JSON.parse((await chrome.storage.local.get('language')).language ?? 'null') || lang; } catch { /* unset */ }
  const [own, en] = await Promise.all([lang, MephistoI18n.DEFAULT_LANG]
    .map(l => MephistoI18n.fetchLocale(l).catch(() => null)));
  const text = own?.[KEY] || en?.[KEY] || 'Reload this page - the extension was updated';
  chrome.scripting.executeScript({target: {tabId}, args: [text], func: (msg) => {
    // the panel's own "starting" placeholder look, gone after 6 s or on a click
    const el = document.createElement('div');
    el.style.cssText = 'position: fixed; top: 4px; right: 0; z-index: 2147483646; ' +
      'width: 220px; padding: 12px 14px; border-radius: 8px; background: #23242a; color: #e6e6e6; ' +
      'font: 13px/18px -apple-system, "Roboto", system-ui, sans-serif; ' +
      'box-shadow: 0 6px 24px rgba(0,0,0,0.45); cursor: pointer;';
    el.textContent = 'Mephisto - ' + msg;
    el.addEventListener('click', () => el.remove());
    document.documentElement.appendChild(el);
    setTimeout(() => el.remove(), 6000);
  }}).catch(() => { /* a page no extension may script (Web Store, chrome://): nothing to say there */ });
}

// Native messaging, owned HERE (a page's connectNative() is torn down): panel Port <-> this worker <->
// native stdio port, streaming one frame per search depth. One host per port name.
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
  } catch { /* tracing must never break the relay */ }
}

const NATIVE_HOSTS = {
  // native-messaging host names allow only [a-z0-9._] -- NO hyphens -> underscores in the app id
  'sf-native': {app: 'com.sf_native.host', label: 'Stockfish (native)'},
  'fairy-native': {app: 'com.fairy_native.host', label: 'Fairy-Stockfish (native)'},
  'rodent-native': {app: 'com.rodent_native.host', label: 'Rodent IV (native)'},
  // four-player chess -- setup per OS is in the README's four-player section
  'tetrarch-native': {app: 'com.tetrarch.host', label: 'Tetrarch (4-player)'},
  // Trap Door Chess (native-host/trapdoor-host.py)
  'trapdoor-native': {app: 'com.trapdoor.host', label: 'Trap Door engine (native)'},
};
// Which hosts answered a ping lately: each panel open, so each new lichess game, started up to four Python
// processes only to fill its engine list. Only an answer is kept, and every real check (the health dot, the
// self-test, Settings) renews or drops it, so a host installed since is found by the next open. In
// storage.session because the worker is evicted when idle, one key per host as they answer at once.
const NATIVE_SEEN_MS = 10 * 60 * 1000;
const nativeSeenKey = (name) => 'nativeSeen:' + name.split('#')[0];
function noteNativeSeen(name, answered) {
  const key = nativeSeenKey(name), s = chrome.storage.session;
  (answered ? s.set({[key]: Date.now()}) : s.remove(key)).catch(() => {});
}
async function nativeHostsSeen(now = Date.now()) {
  const names = Object.keys(NATIVE_HOSTS), at = await chrome.storage.session.get(names.map(nativeSeenKey));
  return names.filter(n => now - at[nativeSeenKey(n)] < NATIVE_SEEN_MS);
}
const nativePorts = {};              // port name -> native stdio Port
const popupPortsByName = {};         // port name -> Set of popup Ports
// ONE host serves every tab, and each panel numbers its requests from 1, so broadcast replies reached
// the wrong board. Each request gets an id unique to this worker; the reply is renumbered back.
// outer id -> {port, innerId, at, budget, cmd}
const nativeRequestOwner = new Map();
let nativeSeq = 0;
// A request the host never answers leaks its entry (the `owners=` gauge): swept by AGE at insertion
// (an MV3 worker has no reliable timer), after its own `time` budget (Analysis asks an hour) plus this.
const NATIVE_OWNER_MAX_AGE_MS = 10 * 60 * 1000;

function sweepNativeOwners(now = Date.now()) {
  for (const [id, o] of nativeRequestOwner) {
    if (now - (o.at || 0) > (o.budget || 0) + NATIVE_OWNER_MAX_AGE_MS) nativeRequestOwner.delete(id);
  }
}
// THE WORKER'S OWN LOAD, counted: native frames and every click share this one thread.
// A click's time: hop = page -> worker (a fix here); cdp = the debugger call (a busy RENDERER, no fix
// here). Worst case matters: one 3s command is the timeout.
let hopWorstMs = 0, hopLastMs = 0;
let cdpWorstMs = 0, cdpCalls = 0, cdpTotalMs = 0;
// A command that never calls back hides behind a healthy average: counted separately.
let cdpPending = 0, cdpHung = 0;
const CDP_HUNG_MS = 1000;
let snapCaptureMs = 0, snapRecogniseMs = 0, snapBytes = 0, snapStages = null;
// The model read exact FENs down at q20 when it was integrated.
const SNAP_JPEG_QUALITY = 80;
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
    `books=${playerBookCache.size}/${oppPrepCache.size}/${streamerCache.size}`,   // should plateau at the caps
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
    // trimmed here too: an open port keeps this worker alive, and only Copy Diagnostics emptied the list
    const at = Date.now();
    while (nativeFramesRecent.length && at - nativeFramesRecent[0] >= 1000) nativeFramesRecent.shift();
    nativeFramesRecent.push(at);
    nativeTrace('<- host', name, frame);
    const owner = (frame && frame.id != null) ? nativeRequestOwner.get(frame.id) : null;
    if (owner) {
      // `info` is one of many; anything else is the terminal reply and spends the id
      if (!frame.info) nativeRequestOwner.delete(frame.id);
      if (owner.cmd === 'ping') noteNativeSeen(name, true);
      // renumber back to what the asking panel called it -- it knows nothing of our numbering
      try { nativeFramesOut++; owner.port.postMessage({...frame, id: owner.innerId}); } catch { nativeRequestOwner.delete(frame.id); }
      return;
    }
    // No owner: a host-initiated frame (`{fatal}`) is broadcast; one WITH an id belonged to a gone
    // asker, and a peer with the same inner id would take it as its own, so it goes nowhere.
    if (frame && frame.id != null) { nativeTrace('<- dropped (no owner)', name, frame); return; }
    for (const p of peers()) { try { p.postMessage(frame); } catch { /* port gone */ } }
  });
  np.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError;
    delete nativePorts[name];
    noteNativeSeen(name, false);
    console.warn(`[uci] ${name} native host DISCONNECTED`, err ? err.message : '(no error given)');
    const why = `${label} native host unavailable` + (err ? ` (${err.message})` : '') +
      ` - ${MephistoI18n.nativeSetup()}.`;   // the setup step for this OS
    for (const p of peers()) { try { p.postMessage({fatal: why}); } catch { /* */ } }
  });
  return np;
}

// What a page may ask of a native host. The panel's port is opened by a content script, which shares its
// process with the website, so anything else stops here: the hosts also read tablebase folders by path,
// and an engine has options that name a file to read or write.
const HOST_COMMANDS = ['ping', 'configure', 'analyse', 'stop', 'pgn4'];
const HOST_OPTIONS = ['Threads', 'Hash', 'MultiPV', 'Premove', 'UCI_Chess960', 'UCI_Variant',
  'UCI_LimitStrength', 'UCI_Elo', 'Personality', 'Mode', 'Setup'];
function hostRequest(req, name) {
  if (!HOST_COMMANDS.includes(req?.cmd)) throw new Error(`a page cannot send "${req?.cmd}" to a native host`);
  if (!req.options) return req;
  const known = ([key]) => HOST_OPTIONS.includes(key), all = Object.entries(req.options);
  const dropped = all.filter(o => !known(o));
  if (dropped.length) nativeTrace('-> dropped options', name, {options: Object.fromEntries(dropped)});
  return {...req, options: Object.fromEntries(all.filter(known))};
}

let optionsPortSeq = 0;   // makes each options-page port its own relay key, so its own host process
chrome.runtime.onConnect.addListener(port => {
  if (!NATIVE_HOSTS[port.name]) return;
  // Each options-page PORT gets its own host process: a shared one carried the panel's options into
  // reviews, and two engines on one page cancelled each other. The panel and toolbar popup share one.
  const fromOptions = /\/src\/options\//.test(port.sender?.url || '');
  const name = fromOptions ? `${port.name}#options${++optionsPortSeq}` : port.name;
  (popupPortsByName[name] = popupPortsByName[name] || new Set()).add(port);
  port.onDisconnect.addListener(() => {
    popupPortsByName[name].delete(port);
    for (const [id, o] of nativeRequestOwner) {
      if (o.port !== port) continue;
      nativeRequestOwner.delete(id);
      if (o.cmd === 'ping') noteNativeSeen(name, false);   // the asker gave up on it
      // Another tab keeps the host running, and with it this search, for up to an hour. (A host from
      // before `stop` answers it with an error that has no owner.)
      else if (o.cmd === 'analyse') { try { nativePorts[name].postMessage({id: ++nativeSeq, cmd: 'stop', search: id}); } catch { /* host gone */ } }
    }
    // the last user gone: shut the host down so a lingering search stops burning every core
    if (popupPortsByName[name].size === 0 && nativePorts[name]) {
      try { nativePorts[name].disconnect(); } catch { /* already gone */ }
      delete nativePorts[name];
    }
    // a per-port key is never used again: drop it, or the `panels=` load line lists every one
    if (fromOptions) delete popupPortsByName[name];
  });
  port.onMessage.addListener(req => {
    try {
      let out = hostRequest(req, name);
      if (req.cmd === 'stop') {   // `search` is the id this page gave the analyse
        const search = [...nativeRequestOwner].find(([, o]) => o.port === port && o.innerId === req.search)?.[0];
        if (search == null) return port.postMessage({id: req.id, ok: true});   // it is answered already
        out = {...out, search};
      }
      if (req.id != null) {
        const outer = ++nativeSeq;
        sweepNativeOwners();   // the map is only ever about to grow here
        nativeRequestOwner.set(outer, {port, innerId: req.id, at: Date.now(), budget: Math.max(0, +req.time || 0), cmd: req.cmd});
        out = {...out, id: outer};
      }
      nativeTrace('-> host', name, {...out, innerId: req.id});
      ensureNative(name).postMessage(out);
    } catch (e) {
      try { port.postMessage({id: req && req.id, error: String(e)}); } catch (_) { /* */ }
    }
  });
});

// ===== IS THE OPPONENT STREAMING? ================================================================
// From each site's own API only. `live` is the alert; `channel` alone only means that they have one.
const streamerCache = new Map();          // "site|user" -> {live, channel, at}
const STREAMER_TTL_MS = 10 * 60 * 1000;   // a stream that starts mid-game is not worth re-asking for
const STREAMER_CACHE_MAX = 200;           // the lightest of the three: one small record an entry

// The archive/streamer maps are keyed by a new opponent every game and TTLs are checked on read, so
// they are capped (per map: entries differ ~5x in size).
function capMap(map, max) {
    while (map.size > max) map.delete(map.keys().next().value);
}

// Opponent prep: their recent public games as movetext, from which moves_book makes the answer.
const OPP_PREP_TTL_MS = 6 * 60 * 60 * 1000;   // their repertoire does not change during a session
const OPP_PREP_MAX_GAMES = 40;
const OPP_PREP_CACHE_MAX = 100;               // ~8 KB an entry (see capMap)
const oppPrepCache = new Map();               // site|user -> {at, games}

// One PGN blob -> [{white, black, result, san}]; one unparseable game must not cost the others.
function splitPgnGames(text) {
    const out = [];
    for (const chunk of String(text || '').split(/\n\n(?=\[)/)) {
        const white = /\[White\s+"([^"]*)"/.exec(chunk)?.[1] || '';
        const black = /\[Black\s+"([^"]*)"/.exec(chunk)?.[1] || '';
        if (!white && !black) continue;
        // standard games from the standard start only: they are replayed as standard chess
        const variant = /\[Variant\s+"([^"]*)"/.exec(chunk)?.[1];
        if ((variant && !/^standard$/i.test(variant)) || /\[SetUp\s+"1"\]/.test(chunk) || /\[FEN\s+"/.test(chunk)) continue;
        // SAN only: no tags, comments, variations, NAGs or move numbers
        const body = chunk.replace(/\[[^\]]*\]\s*/g, ' ')
            .replace(/\{[^}]*\}/g, ' ')
            .replace(/\([^)]*\)/g, ' ')
            .replace(/\$\d+/g, ' ')
            .replace(/\d+\.(\.\.)?/g, ' ')
            // the result as a whole token: \b cannot sit next to '*'
            .trim().split(/\s+/).filter(tok => tok && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(tok));
        const result = /\[Result\s+"([^"]*)"/.exec(chunk)?.[1] || '*';   // for a book of the games won
        if (body.length) out.push({white, black, result, san: body.slice(0, 60).join(' ')});
    }
    return out;
}

// Somebody's recent public games as one PGN string (possibly empty), for opponent prep and the Player Book.
const ARCHIVE_TIMEOUT_MS = 8000;   // archives are megabytes, so longer than the explorer's 4s

// The timer is an INACTIVITY limit re-armed on every body chunk, not a deadline: lichess streams its
// export at ~20 games a second, and a stalled body held the panel's lookup latch for good.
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

// Standard chess at every time control on both sites: chess.com's branch keeps every time class, and a
// lichess list without bullet left a bullet player's Player Book (and prep) empty. perfType is also
// what keeps the lichess variants out.
async function fetchArchivePgn(site, user, max) {
    if (site === 'lichess') {
        if (await lichess_blocked()) throw new Error('lichess cooling down');
        const r = await archiveFetch(`https://lichess.org/api/games/user/${encodeURIComponent(user)}`
                              + `?max=${max}&perfType=ultraBullet,bullet,blitz,rapid,classical,correspondence`,
                              {headers: {Accept: 'application/x-chess-pgn'}});
        lichess_note_response(r, 'archive');
        if (r.status === 404) return '';   // "no such player" is an answer, not an error to retry
        if (!r.ok) throw new Error(`lichess answered ${r.status}`);
        return await r.text();
    }
    // a 404 for the archive list is "no such player": no archives, not a failure
    const arch = await archiveFetch(`https://api.chess.com/pub/player/${encodeURIComponent(user.toLowerCase())}/games/archives`)
        .then(r => r.ok ? r.json() : r.status === 404 ? {archives: []} : null).catch(() => null);
    if (!Array.isArray(arch?.archives)) throw new Error('no public archive');
    const months = Math.max(2, Math.ceil(max / 40));   // how far back to look, one file per month
    const parts = [];
    // Newest month first, one at a time (a month of an active player is megabytes, and often enough), each
    // PREPENDED, so the tail is the latest `max` games. A missing month before the cut THROWS (a gap read
    // as a normal book and was cached): a refused one (`false`) is asked once more, a timeout is not.
    for (const u of arch.archives.slice(-months).reverse()) {
        const ask = () => archiveFetch(u).then(r => r.ok ? r.json() : false).catch(() => null);
        let month = await ask();
        if (month === false) month = await ask();
        if (!month) throw new Error('chess.com archive unavailable');
        // chess.com's rules field: a variant PGN need not say so in a tag
        parts.unshift(...(month.games || []).filter(g => g.pgn && (g.rules || 'chess') === 'chess').map(g => g.pgn));
        if (parts.length >= max) break;
    }
    return parts.slice(-max).join('\n\n');
}

// What `name` played in the opening, 'placement turn' -> {uci: count}, their own moves only, and the number of games
// it came from. Made here, not in the panel: 200 games are about 0.4 s of chess.js (synthetic games, node), and
// the game page stood still for it. It lets go every few games, so that a click waiting for this worker goes out.
const MOVES_BOOK_MAX_PLY = 24;   // an opening question; past ply 24 they are on their own
async function moves_book(games, name, winsOnly) {
    const book = {}, lower = String(name || '').trim().toLowerCase();
    let used = 0;
    for (const [i, g] of games.entries()) {
        if (i % 5 === 4) await new Promise(r => setTimeout(r));
        const theirColour = (String(g.white || '').toLowerCase() === lower) ? 'w'
                          : (String(g.black || '').toLowerCase() === lower) ? 'b' : null;
        if (!theirColour || !g.san) continue;
        // A game with no Result tag ('*', an archive that dropped it) is not a win anyone can prove.
        if (winsOnly && g.result !== (theirColour === 'w' ? '1-0' : '0-1')) continue;
        try {
            const chess = new Chess('chess');
            for (const san of g.san.split(' ').slice(0, MOVES_BOOK_MAX_PLY)) {
                const key = chess.fen().split(' ', 2).join(' '), mv = chess.move(san);
                if (mv.color !== theirColour) continue;
                const at = book[key] ??= {}, uci = mv.from + mv.to + (mv.promotion || '');
                at[uci] = (at[uci] || 0) + 1;
            }
            used++;
        } catch (e) { /* one unparseable game must not cost the other thirty-nine */ }
    }
    return {book, used};
}

async function oppPrepLookup(req) {
    const res = await archiveGamesLookup(req, oppPrepCache, OPP_PREP_TTL_MS, OPP_PREP_MAX_GAMES, OPP_PREP_CACHE_MAX);
    return res.error ? res : moves_book(res.games, req.username, false);
}

// Opponent prep and the Player Book: somebody's last `maxGames` public games, cached per site|user.
async function archiveGamesLookup({site, username}, cache, ttlMs, maxGames, cacheMax) {
    const user = String(username || '').trim();
    if (!user || !/^[\w.-]{2,30}$/.test(user)) return {error: 'no usable username'};
    const key = `${site}|${user.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return {games: hit.games, cached: true};
    let text = '';
    try {
        text = await fetchArchivePgn(site, user, maxGames);
    } catch (e) {
        return {error: String(e.message || e)};
    }
    const games = splitPgnGames(text).slice(-maxGames);
    // No games is an answer the panel latches, but never cached here.
    if (!games.length) return {games: []};
    cache.set(key, {at: Date.now(), games});
    capMap(cache, cacheMax);
    return {games};
}

// THE PLAYER BOOK: the same archives for a player the USER named; more games (a repertoire is a
// distribution), cached longer.
const PLAYER_BOOK_MAX_GAMES = 200;
const PLAYER_BOOK_TTL_MS = 12 * 60 * 60 * 1000;
const PLAYER_BOOK_CACHE_MAX = 20;                // ~40 KB an entry (200 games), so a tighter cap
const playerBookCache = new Map();               // site|user -> {at, games}

// The built book is kept for a week beside the .bin book, so a reload or a new page does not pull hundreds of games
// again. Not in chrome.storage: the config store reads all of that into every tab of the browser (about 110 KB for
// 200 synthetic games). The key carries the filter: the same games make another book.
const PLAYER_BOOK_KEEP_MS = 7 * 24 * 60 * 60 * 1000;   // a week: a repertoire change still lands
async function playerBookLookup(req) {
    const key = `${req.site}|${String(req.username || '').trim().toLowerCase()}|${req.winsOnly ? 'wins' : 'all'}`;
    const kept = await MephistoBooks.playerBook().catch(() => null);   // unreadable: simply a miss
    if (kept?.key === key && Date.now() - kept.at < PLAYER_BOOK_KEEP_MS) return {book: kept.book, used: kept.used, cached: true};
    const res = await archiveGamesLookup(req, playerBookCache, PLAYER_BOOK_TTL_MS, PLAYER_BOOK_MAX_GAMES, PLAYER_BOOK_CACHE_MAX);
    if (res.error) return res;
    const built = await moves_book(res.games, req.username, req.winsOnly);
    // "no public games" is not kept: a new account's first games land on the next load
    if (res.games.length) MephistoBooks.keepPlayerBook({key, at: Date.now(), ...built}).catch(() => {});
    return built;
}

// chess.com has one list of all its streamers: kept as name -> {live, channel} for every opponent to come.
let ccStreamers = {at: -Infinity, byName: new Map()};
async function chesscomStreamers() {
  if (Date.now() - ccStreamers.at >= STREAMER_TTL_MS) {
    const r = await fetch('https://api.chess.com/pub/streamers', {signal: AbortSignal.timeout(4000)});
    if (!r.ok) throw new Error(`chess.com answered ${r.status}`);
    // being ON the list only means "is a streamer"
    const byName = new Map(((await r.json()).streamers || []).map(x =>
      [String(x.username || '').toLowerCase(), {live: !!x.is_live, channel: x.twitch_url || x.url || null}]));
    ccStreamers = {at: Date.now(), byName};
  }
  return ccStreamers;
}

async function streamerLookup({site, username}) {
  const user = String(username || '').trim();
  if (!user || !/^[\w.-]{2,30}$/.test(user)) return {error: 'no usable username'};
  const key = `${site}|${user.toLowerCase()}`;
  const hit = streamerCache.get(key);
  if (hit && Date.now() - hit.at < STREAMER_TTL_MS) return {...hit, cached: true};
  const out = {live: false, channel: null, at: Date.now()};
  try {
    // A failed answer is not "not streaming": errors are returned, never cached.
    if (site === 'lichess') {
      const {json: d, error} = await lichessGet(`https://lichess.org/api/user/${encodeURIComponent(user)}`, 'streamer');
      if (error) return {error};
      // `streaming` is the live flag; `streamer` only says a channel exists
      out.live = !!d.streaming;
      out.channel = d.streamer?.twitch?.channel || d.streamer?.youTube?.channel || null;
    } else if (site === 'chesscom') {
      const {at, byName} = await chesscomStreamers();
      Object.assign(out, byName.get(user.toLowerCase()), {at});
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
