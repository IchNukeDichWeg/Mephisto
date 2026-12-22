// Logic checks: the service worker and updater.
// Run alone with: node test/logic/background.test.js
const {fs, vm, ROOT, eq, suiteSource, declSrc, panelSource} = require('./harness');
// The source of several whole declarations, in source order, as the vm runs them.
const decls = (src, names) => names.map(n => declSrc(src, n)).join('\n') + '\n';

// ---- the diagnostics say what they mean ------------------------------------------------------------
{
    console.log('\ndiagnostics wording:');
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    // The line lists OPEN PORTS. Read as "what is installed" it says the opposite of the truth: a
    // machine with every host installed shows one entry if only one engine has been used.
    ok('the hosts line says it lists connections, not installations',
       /connected \(not a list of what is installed\)/.test(bg));
}
(async () => {
    // ensureOffscreen called twice while the document is still loading (the worker's own wake-up call
    // and the panel's request): the second caller must not resolve before the page has loaded.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const body = ['hasOffscreen', 'offscreenCreating', 'ensureOffscreen'].map(n => declSrc(bsrc, n)).join('\n');
    let doc = null;
    const chromeStub = {runtime: {getContexts: async () => (doc ? [{}] : [])},
        offscreen: {createDocument: async () => { if (doc) throw new Error('Only a single offscreen document may be created.');
            doc = 'loading'; await new Promise(r => setTimeout(r, 60)); doc = 'loaded'; }}};
    const ensure = new Function('chrome', 'console', body + '; return ensureOffscreen;')(chromeStub, {log() {}});
    const seen = [];
    const a = ensure().then(() => seen.push(doc));
    await new Promise(r => setTimeout(r, 10));
    const b = ensure().then(() => seen.push(doc));
    await Promise.all([a, b]);
    ok('two overlapping ensureOffscreen calls both resolve only once the document has loaded', seen.join(',') === 'loaded,loaded', seen);
})().catch(e => { fails++; console.log('FAIL ensureOffscreen race check threw: ' + (e && e.stack || e)); });
(async () => {
    // A tab our set believes attached (the post-restart reconciliation counts DevTools too) but Chrome
    // does not: the click attaches for real and goes through instead of failing for the session.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    // The dispatcher now puts every event through withForce (CDP_FORCE), so the helper has to come
    // with it: slicing the dispatcher alone leaves a ReferenceError, not a passing test.
    const frc = decls(b, ['CDP_FORCE', 'PRESS_FORCE', 'withForce']);
    const disp = frc + decls(b, ['cdpDispatch']);
    const att = decls(b, ['cdpAttach']);
    let really = false, sent = 0;
    const chromeStub = {runtime: {lastError: null}, debugger: {
        // lastError is scoped to each callback in Chrome, so the nested attach callback sees none
        attach: (t, v, cb) => { const prev = chromeStub.runtime.lastError; chromeStub.runtime.lastError = null; really = true; cb(); chromeStub.runtime.lastError = prev; },
        sendCommand: (t, m, p, cb) => { chromeStub.runtime.lastError = really ? null : {message: 'Debugger is not attached to the tab with id: 5.'}; if (really) sent++; cb(); chromeStub.runtime.lastError = null; }}};
    const run = new Function('chrome', 'setTimeout', 'clearTimeout',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0, pacedCalls = 0, pacedTotalMs = 0;'
        + 'const CDP_HUNG_MS = 1e9, CDP_MOVE_ACK_MS = 1e9, ATTACH_SETTLE_MS = 0; const attached = new Set([5]), attaching = new Map(), moveStalled = new Set();' + att + disp
        + 'return cdpDispatch({tabId: 5}, {type: "mousePressed"}).then(() => attached.has(5));');
    const stillAttached = await run(chromeStub, (f, ms) => setTimeout(f, ms), clearTimeout);
    ok('a stale "attached" tab re-attaches and the click goes through', really && sent === 1 && stillAttached, {really, sent});
})().catch(e => { fails++; console.log('FAIL cdp reattach check threw: ' + (e && e.stack || e)); });
(async () => {
    // A mouseMoved is only answered when the page paints a frame, so a tab that is not rendering (hidden,
    // minimised, covered) never answers one -- measured against a background tab on Chrome for Testing
    // 152, where mousePressed/mouseReleased on the same tab returned in 5-13 ms. Nothing rejected it, so
    // the click sequence parked until the window came back and then played the stale rest of itself.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const region = b.slice(b.indexOf('const attached = new Set();'), b.indexOf('chrome.debugger.onDetach?.addListener'))
        .replace('CDP_MOVE_ACK_MS = 1000', 'CDP_MOVE_ACK_MS = ' + 'ACKMS')
        .replace('CDP_CLICK_GRACE_MS = 3000', 'CDP_CLICK_GRACE_MS = GRACEMS')
        .replace('ATTACH_SETTLE_MS = 450', 'ATTACH_SETTLE_MS = 0')
        // no dropped waypoints here: these checks count the moves a stalled or answering tab gets, and
        // a 120 ms click is a 4-step path whose two inner points STEP_SKIP drops together 0.8% of the
        // time, which read as a path cut short (seen once, 28.11.2026)
        .replace('const STEP_SKIP = 0.09;', 'const STEP_SKIP = 0;');
    ok('the sliced region really holds the click path (guards against the slice silently emptying)',
       /function cdpClick\(/.test(region) && /function cdpDrag\(/.test(region) && /function cdpMove\(/.test(region) && /CDP_MOVE_ACK_MS = ACKMS/.test(region) && /CDP_CLICK_GRACE_MS = GRACEMS/.test(region)
       && /const STEP_SKIP = 0;/.test(region));
    // A fake debugger. `hover` says how a mouseMoved behaves: 'never' (hidden tab: no reply),
    // 'slow' (answers after 150 ms), or 'fast'. Everything else answers at once. Late replies are real timers.
    // graceMs: the click's deadline slack. 40 ms for the expiry check; the hover checks take 60 s, since
    // at a load of 30 a 40 ms slack expired the click before the path they test had run
    function rig(hover, ackMs = 60, graceMs = 40) {
        const sent = [], chromeStub = {runtime: {lastError: null}, debugger: {
            attach: (t, v, cb) => cb(),
            sendCommand: (t, m, p, cb) => {
                sent.push(p.type + (p.type === 'mouseMoved' && p.buttons ? '*' : ''));
                if (p.type === 'mouseMoved' && hover === 'never') return;
                setTimeout(cb, p.type === 'mouseMoved' && hover === 'slow' ? 150 : 0);
            }}};
        const api = new Function('chrome', 'setTimeout', 'clearTimeout',
            'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0;'
            + 'const CDP_HUNG_MS = 1e9;' + region.replace('ACKMS', ackMs).replace('GRACEMS', graceMs)
            + 'return {cdpClick, cdpDrag, moveStalled, pending: () => cdpPending};')(chromeStub, quiet, clearTimeout);
        return {sent, ...api};
    }
    // timers are unref'd: a never-answered command legitimately leaves its 1e9 ms "hung" timer behind
    const quiet = (f, ms) => { const t = setTimeout(f, ms); t.unref && t.unref(); return t; };
    // The watchdog counts event-loop turns, not wall-clock time: a 1500 ms timer armed while later sync
    // blocks held the loop was already overdue when it woke, and fired before the click's own 60 ms ack
    // timers could run -- the checks read HUNG at a load average of 30 with the click path unchanged.
    // `turns` 200 by default; the full-path check below takes 1000, since a 5 s ack per hover at a load
    // of 30 needs more than 200 turns to walk a whole path (it read 1 to 6 hovers and no press there)
    // the watchdog stops once the click has settled: left ticking, it held the process open up to 30 s
    const settle = (p, turns = 200) => {
        let settled = false;
        return Promise.race([p.then(() => 'resolved', e => 'rejected: ' + e.message).finally(() => { settled = true; }),
            new Promise(r => { let n = 0; const tick = () => settled ? undefined : ++n >= turns ? r('HUNG') : setTimeout(tick, 30); tick(); })]);
    };

    let r = rig('never', 60, 60000);
    const out1 = await settle(r.cdpClick(9, 100, 100, 200));
    ok('a click into a tab that never answers a mouseMoved still settles, and still presses and releases',
       out1 === 'resolved' && r.sent.includes('mousePressed') && r.sent.includes('mouseReleased'), {out1, sent: r.sent});
    ok('...only ONE hover went out (the path stopped at the first unanswered move)',
       r.sent.filter(t => t === 'mouseMoved').length === 1, r.sent);
    ok('...and the tab is remembered as not answering moves', r.moveStalled.has(9));
    r.sent.length = 0;
    const out2 = await settle(r.cdpClick(9, 120, 120, 200));
    ok('while a tab is not answering, the next click sends it NO hover at all (one unanswered command per tab, not one per retry)',
       out2 === 'resolved' && r.sent.join() === 'mousePressed,mouseReleased', {out2, sent: r.sent});
    r.sent.length = 0;
    await settle(r.cdpClick(9, 120, 120, 5));
    ok('...nor does the single-step snap click', r.sent.join() === 'mousePressed,mouseReleased', r.sent);

    r = rig('fast', 5000, 60000);   // the real ack: at load ~30 a 0 ms reply came after a 60 ms ack (and after 1000 ms) and cut the path short
    await settle(r.cdpClick(4, 100, 100, 120), 1000);
    ok('a tab that is rendering keeps its full cursor path (the fix does not touch the visible case)',
       r.sent.filter(t => t === 'mouseMoved').length >= 3 && r.sent.slice(-2).join() === 'mousePressed,mouseReleased' && !r.moveStalled.has(4), r.sent);

    r = rig('slow', 5000);   // answers in 150 ms: inside the ack window, but past the click's 140 ms deadline
    const out3 = await settle(r.cdpClick(6, 100, 100, 100));
    ok('a click that was parked past its deadline is NOT pressed afterwards (no stale click on a board that moved on)',
       out3.startsWith('rejected') && /expired/.test(out3) && !r.sent.includes('mousePressed'), {out3, sent: r.sent});

    r = rig('never');
    const out4 = await settle(r.cdpDrag(8, 100, 100, 300, 300, 300));
    ok('a drag into a tab that never answers a move still settles and lets go of the button',
       out4 === 'resolved' && r.sent.includes('mousePressed') && r.sent[r.sent.length - 1] === 'mouseReleased', {out4, sent: r.sent});

    // a throw between press and release must not strand the held button
    const sent5 = [];
    let n = 0;
    const stub5 = {runtime: {lastError: null}, debugger: {attach: (t, v, cb) => cb(),
        sendCommand: (t, m, p, cb) => { sent5.push(p.type); n++;
            // the press succeeds, the next command fails
            stub5.runtime.lastError = n === 2 ? {message: 'Debugger is not attached to the tab with id: 3.'} : null;
            // report the failure only once: the re-attach retry in cdpDispatch must not mask it
            setTimeout(() => { cb(); stub5.runtime.lastError = null; }, 0); }}};
    const d5 = new Function('chrome', 'setTimeout', 'clearTimeout',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0;'
        + 'const CDP_HUNG_MS = 1e9;' + region.replace('ACKMS', 60).replace('GRACEMS', 40)
        + 'return cdpDrag;')(stub5, quiet, clearTimeout);
    // travel 0: press, (no moves), final land-move errors with a non-"not attached" failure
    stub5.debugger.sendCommand = (t, m, p, cb) => { sent5.push(p.type);
        stub5.runtime.lastError = p.type === 'mouseMoved' ? {message: 'Target closed.'} : null;
        setTimeout(() => { cb(); stub5.runtime.lastError = null; }, 0); };
    const out5 = await settle(d5(3, 100, 100, 300, 300, 0));
    await new Promise(r2 => setTimeout(r2, 30));
    ok('a drag that fails after the press sends a release (at the origin) before rejecting',
       out5.startsWith('rejected') && sent5.join() === 'mousePressed,mouseMoved,mouseReleased', {out5, sent5});

    ok('the unanswered-move bookkeeping is cleared when the debugger detaches',
       /moveStalled\.delete\(src\.tabId\)/.test(b.slice(b.indexOf('chrome.debugger.onDetach?.addListener'), b.indexOf('chrome.debugger.onDetach?.addListener') + 300)));
})().catch(e => { fails++; console.log('FAIL cdp hidden-tab check threw: ' + (e && e.stack || e)); });
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const u = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const inst = declSrc(u, 'install').trimStart();
    const stagedLoop = inst.indexOf('await writeFile(staging, f.path, f.bytes);'), marker = inst.indexOf('await writeFile(staging, STAGED_MARKER');
    ok('updater: the staging marker is written after every staged file and before the backup',
       stagedLoop > 0 && marker > stagedLoop && marker < inst.indexOf('backupCurrent('));
    ok('updater: finishing and "interrupted update" both require the marker, and install exactly the files it lists',
       /pendingInstall\(\) \{[\s\S]{0,300}readFileAt\(staging, STAGED_MARKER\)/.test(u)
       && /finishStaged\([\s\S]{0,500}readFileAt\(staging, STAGED_MARKER\)[\s\S]{0,700}const \{version, paths, from: wentOver\} = parseJson\(raw\)/.test(u));
}
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // ---- the updater: run the REAL verifyFolder / zip reader against a fake directory handle ----
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise,
        chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: '3.1.0'})}, storage: {local: {get: async () => ({}), set: async () => {}}}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
    vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
    const U = vm.runInContext('MephistoUpdater', c), I = c.MephistoI18n;
    // audit 3.1.332 UPDATER-1: verifyFolder writes a check file and reads it back through the running extension
    const probes = new Map();
    c.chrome.runtime.getURL = (p) => 'probe:' + p;
    c.fetch = async (u) => { if (!probes.has(u.slice(6))) throw new TypeError('Failed to fetch'); const t = probes.get(u.slice(6)); return {ok: true, text: async () => t}; };
    const dirWith = (manifestText) => ({getFileHandle: async (name, o = {}) => {
        if (o.create && /^mephisto-folder-probe-/.test(name)) return {createWritable: async () => ({write: async (b) => { probes.set(name, new TextDecoder().decode(b)); }, close: async () => {}})};
        if (name !== 'manifest.json' || manifestText === null) throw new Error('NotFoundError');
        return {getFile: async () => ({text: async () => manifestText})}; }, removeEntry: async (n) => { probes.delete(n); }});
    const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
    const wrong = await caught(U.verifyFolder(dirWith(JSON.stringify({name: 'Some Other Extension', version: '9'}))));
    const empty = await caught(U.verifyFolder(dirWith(null)));
    const junk = await caught(U.verifyFolder(dirWith('not json')));
    const right = await U.verifyFolder(dirWith(JSON.stringify({name: 'Mephisto Chess Extension', version: '3.1.0'})));
    ok('updater: the folder of another extension is MPH-U02, a folder with no (or unreadable) manifest.json is MPH-U01, Mephisto\'s own folder passes',
       wrong && wrong.code === 'MPH-U02' && empty && empty.code === 'MPH-U01' && junk && junk.code === 'MPH-U01' && right.version === '3.1.0', [wrong && wrong.code, empty && empty.code, junk && junk.code]);
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + l + '.json', 'utf8'));
    ok('updater: what the user sees for a wrong folder is "MPH-U02: " plus the translated message, without the name of the other extension; the name stays in the log text',
       I.errMsg(wrong) === 'MPH-U02: ' + loc('en')['err.U02'] && /^MPH-U02: That isn't Mephisto's folder\./.test(I.errMsg(wrong)) && !/Some Other Extension/.test(I.errMsg(wrong)) && /Some Other Extension/.test(wrong.message),
       I.errMsg(wrong));
    I.setFallback(loc('en')); I.setStrings('ja', loc('ja'));
    ok('...and in another language it is the same code with that language\'s sentence', I.errMsg(wrong) === 'MPH-U02: ' + loc('ja')['err.U02']);
    let zipErr = null; try { U._readZip(new ArrayBuffer(64)); } catch (e) { zipErr = e; }
    ok('updater: a buffer that is not a zip is MPH-U10 (damaged), raised before anything is written', zipErr && zipErr.code === 'MPH-U10', zipErr && zipErr.message);
    let notFull = null; try { await U._readUpdateArchive(new ArrayBuffer(64), '1.0.0'); } catch (e) { notFull = e; }
    ok('updater: the update archive reader refuses a bad archive with a coded error', notFull && /^MPH-U\d\d$/.test(notFull.code || ''), notFull && notFull.message);
    ok('updater: no failure path throws a bare English Error any more (every throw carries a code)', !/new Error\(/.test(upSrc.replace(/\/\/.*$/gm, '')));
    ok('updater: the wiring that shows it: Settings uses errMsg for the coded error and keeps the console detail',
       (() => { const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
           return /const oops = \(e, fallback, changed\) => \{\s*console\.warn\('Mephisto updater:', e\);[\s\S]{0,300}MephistoI18n\.errMsg\(e\)/.test(g)
               && /failed\(oops\(e, fallback, true\)\)/.test(g) && /\}, t\('set\.upd_install_failed', 'Update failed, and nothing was changed'\)\);/.test(g)
               && /say\(oops\(e, t\('set\.upd_folder_failed', 'Could not use that folder'\), false\)\)/.test(g); })());
    // ---- the panel: a coded engine message (a model download, MPH-N..) is shown as its registry line ----
    const psrc = panelSource();
    const helpers = ['esc_html', 'err_line', 'err_code_line', 'err_fail'].map(n => declSrc(psrc, n)).join('\n');
    const onErr = decls(psrc, ['on_engine_error']);
    const pc = vm.createContext({console: {error() {}, warn() {}, log() {}}, String, Object, Error, RegExp, TypeError}); pc.self = pc;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), pc);
    vm.runInContext(`var shown = null, engine_restarting = false, engine_ready = true, engine_restarts = 0, engine = {}, last_engine_crash_at = 0;
        function update_best_move(t) { shown = t; } function toggle_calculating() {} function i18n(k, d) { return d; }
        function initialize_engine() { return Promise.resolve(); } let last_eval = {}; ${helpers} ${onErr}`, pc);
    vm.runInContext(`on_engine_error('Error: MPH-N03: maia3-23m.onnx failed its SHA-256 check against the engine manifest - not used, not kept')`, pc);
    const coded = pc.shown;
    vm.runInContext(`on_engine_error('Error: something nobody coded')`, pc);
    ok('panel: a model download that failed shows its MPH-N line (no file name, no 120-character cut); an engine error nobody coded is MPH-E05 with the detail',
       coded === 'MPH-N03: ' + loc('en')['err.N03'] && /^MPH-E05: Engine error - Error: something nobody coded$/.test(pc.shown), [coded, pc.shown]);
    const mf = fs.readFileSync(ROOT + '/src/offscreen/model-fetch.js', 'utf8');
    ok('model downloads: every failure of fetchModel carries an N code at the front of its message (they cross to the panel as text)',
       !/new Error\(/.test(mf.replace(/const coded = [^\n]*/, '')) && (mf.match(/coded\('MPH-N0[1-4]'/g) || []).length === 7);
})().catch(e => { fails++; console.log('FAIL error-code checks threw: ' + (e && e.stack || e)); });
// ---- SYS-10 / SYS-11: finishing an update ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const u = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(declSrc(u, 'manifestLast').trimStart() + '\n', c);
    ok('manifest.json is written last', vm.runInContext(`manifestLast([{path: 'lib/a'}, {path: 'manifest.json'}, {path: 'src/b'}]).map(f => f.path).join()`, c) === 'lib/a,src/b,manifest.json');
    ok('both write loops use that order', (u.match(/for \(const f of manifestLast\(files\)\)/g) || []).length === 1
       && /async function putInPlace\(dir, files, onStatus\) \{\s*let n = 0;\s*for \(const f of manifestLast\(files\)\)/.test(u)
       && (u.match(/await putInPlace\(dir, files, onStatus\);/g) || []).length === 2);
    ok('finishing a staged update answers in install()\'s shape', /return \{installed: version, from, files: files\.length, backedUp:/.test(u));
}
// ---- SYS-3: toolbar popup reaches its tab ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const w = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const c = vm.createContext({chrome: {runtime: {id: 'me'}, tabs: {get: async (id) => ({id})}}});
    vm.runInContext(decls(w, ['tabOfAsker']) + decls(w, ['askerTabId']), c);
    (async () => {
        const own = {id: 'me', url: 'chrome-extension://me/src/popup/popup.html'};
        const t1 = await vm.runInContext('tabOfAsker', c)({tabId: 5}, own);
        const t2 = await vm.runInContext('tabOfAsker', c)({tabId: 5}, {tab: {id: 9}});
        const t3 = await vm.runInContext('tabOfAsker', c)({tabId: 5}, {id: 'me', url: 'https://evil.example/'});
        ok('our own page may name a tab', t1?.id === 5, t1);
        ok('a content script always gets its own tab, whatever it names', t2?.id === 9, t2);
        ok('anything else gets none', t3 === undefined, t3);
    })();
    ok('Read Position and Bot Tricks both go through it', /tabOfAsker\(msg, sender\)\.then\(tab => botExploit/.test(w) && /const tab = await tabOfAsker\(msg, sender\);\s*if \(!tab \|\| tab\.id == null\)/.test(w));
}
// ---- the real worker, whole: what its messages and tab events do (audits 3.1.328 SYS-2, SYS-3, PAGE-1, 3.1.331 UPDATER-5) ----
// These were matched as text, which passes just as well when a `return` above the matched lines keeps them from
// ever running (audit 3.1.347). Here the file and all it imports run on a chrome stand-in with storage, tabs and a
// debugger, on a clock of its own, and each check reads the answer or what the worker did.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const same = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), got);
    const {fakeClock} = require('../fake-world');
    const read = (f) => fs.readFileSync(ROOT + '/' + f.replace(/^\//, ''), 'utf8');
    async function worker({local = {}, tabs = []} = {}) {
        const clock = fakeClock(), heard = {}, did = [], store = {local: {...local}, session: {}};
        const event = (name) => ({addListener: (f) => (heard[name] ||= []).push(f), removeListener() {}, hasListener: () => false});
        const fire = (name, ...a) => (heard[name] || []).forEach(f => f(...a));
        // answers to the callback and as a promise, like chrome's own
        const answer = (v, cb) => { const p = Promise.resolve(v); if (cb) p.then(cb); return p; };
        const area = (name) => ({
            get: (k, cb) => answer(Object.fromEntries((k === null ? Object.keys(store[name]) : [k].flat()).filter(x => x in store[name]).map(x => [x, structuredClone(store[name][x])])), cb),
            set: (o, cb) => { Object.assign(store[name], structuredClone(o)); return answer(undefined, cb); },
            remove: (k, cb) => { [k].flat().forEach(x => delete store[name][x]); return answer(undefined, cb); }});
        const rest = (known, name) => new Proxy(known, {get: (t, k) => k in t ? t[k] : /^on[A-Z]/.test(k) ? (t[k] = event(name + '.' + k)) : undefined});
        const chrome = {
            runtime: rest({id: 'ext', lastError: undefined, getURL: (f) => 'chrome-extension://ext/' + f, getManifest: () => ({version: '0'}), getContexts: async () => [], sendMessage: async () => {}}, 'runtime'),
            tabs: rest({query: (q, cb) => answer(tabs, cb), get: async (id) => tabs.find(t => t.id === id), create: async (o) => { did.push('open ' + o.url); return {id: 99}; },
                update: async () => {}, sendMessage: (id, m, cb) => answer(undefined, cb)}, 'tabs'),
            storage: {local: area('local'), session: area('session'), onChanged: event('changed')},
            debugger: rest({getTargets: (cb) => answer([], cb), attach: (t, v, cb) => { did.push('attach ' + t.tabId); answer(undefined, cb); }, detach: (t, cb) => { did.push('detach ' + t.tabId); answer(undefined, cb); },
                sendCommand: (t, m, o, cb) => { did.push(`${m} ${t.tabId}`); return answer(m === 'Network.getResponseBody' ? {body: '{"puzzles":1}', base64Encoded: false} : {}, cb); }}, 'debugger'),
            scripting: {getRegisteredContentScripts: async () => [], registerContentScripts: async () => {}, unregisterContentScripts: async () => {}, updateContentScripts: async () => {},
                // the two reads of a delivery: the content script's channel id, then the page's own world
                executeScript: async (o) => { if (o.world === 'MAIN') did.push(`page ${o.target.tabId} ${o.args.join(' ')}`); return [{result: 'sid', documentId: 'doc'}]; }},
            action: rest({setPopup() {}}, 'action'), offscreen: {createDocument: async () => {}, closeDocument: async () => {}}, windows: {update: async () => {}},
        };
        const c = vm.createContext({chrome, console: {log() {}, warn() {}, error() {}, debug() {}, info() {}}, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: () => 0, clearInterval() {},
            URL, TextDecoder, TextEncoder, AbortController, AbortSignal, navigator: {userAgent: ''}, fetch: async () => { throw new Error('no net'); }, structuredClone});
        c.self = c;
        c.importScripts = (...files) => files.forEach(f => vm.runInContext(read(f), c, {filename: f}));
        vm.runInContext(read('src/scripts/background-script.js'), c, {filename: 'background-script.js'});
        await clock.run(20000);
        did.length = 0;
        return {store, did, fire, clock,
            // the reply, or 'no answer' when the worker neither replies nor promises to
            async ask(msg, tab = 5) {
                let got = 'no answer';
                fire('runtime.onMessage', msg, {id: 'ext', tab: {id: tab}, documentId: 'd' + tab}, (r) => { got = r; });
                await clock.run(2000);
                return got;
            },
            async set(key, value) { store.local[key] = value; fire('changed', {[key]: {newValue: value}}, 'local'); await clock.run(2000); },
        };
    }

    {
        const w = await worker();
        await w.ask({panelState: 'open'}, 5);
        same('WORKER: a tab whose panel was open is told so after a page load, another tab is not',
            [await w.ask({panelWasOpen: true}, 5), await w.ask({panelWasOpen: true}, 6)], [{open: true}, {open: false}]);
        w.store.local.ui_mode = 'popup';   // a tab that missed the switch still has its entry
        same('WORKER: ...in toolbar-popup mode the answer is no, even with the entry there', [await w.ask({panelWasOpen: true}, 5), w.store.session.panelTabs], [{open: false}, {5: 1}]);
        await w.set('ui_mode', 'popup');
        same('WORKER: ...and the switch to toolbar-popup mode clears the entries', w.store.session.panelTabs, {});
    }
    {
        const w = await worker(), before = Date.now();
        const open = [await w.ask({openUpdates: true}), w.store.local.mephisto_focus_updates, 'mephisto_autostart_update' in w.store.local, w.did.splice(0)];
        same('WORKER: "what is new" opens Settings on the Updates section and arms no install', open, [{ok: true}, true, false, ['open chrome-extension://ext/src/options/options.html#settings/general']]);
        const start = [await w.ask({startUpdate: true}), w.did.splice(0)], at = w.store.local.mephisto_autostart_update;
        ok('WORKER: "Update" opens Settings and arms the install with the time of the click', JSON.stringify(start) === '[{"ok":true},["open chrome-extension://ext/src/options/options.html#settings/general"]]'
            && at >= before && at <= Date.now(), [start, at]);
    }
    {
        const storm = {id: 7, url: 'https://lichess.org/storm'}, on = {puzzle_mode: 'true', puzzle_capture: 'true', puzzle_capture_cdp: 'true'};
        const load = async (w, tab) => { w.fire('tabs.onUpdated', tab.id, {status: 'complete'}, tab); await w.clock.run(2000); return w.did.splice(0); };
        const body = async (w, url) => { w.fire('debugger.onEvent', {tabId: 7}, 'Network.responseReceived', {requestId: 'r', response: {url, mimeType: 'application/json'}}); await w.clock.run(2000); return w.did.splice(0); };
        const w = await worker({local: on, tabs: [storm]});
        same('WORKER: a puzzle page that loads with the capture on is attached and its network watched', await load(w, storm), ['attach 7', 'Network.enable 7']);
        same('WORKER: ...a puzzle answer it fetches is handed to the page on the panel\'s channel, another answer is not',
            [await body(w, 'https://lichess.org/api/storm/puzzles'), await body(w, 'https://lichess.org/api/timeline')], [['Network.getResponseBody 7', 'page 7 sidc {"puzzles":1}'], []]);
        same('WORKER: ...a game page is left alone', await load(w, {id: 8, url: 'https://lichess.org/abcdefgh'}), []);
        for (const key of Object.keys(on)) {
            const v = await worker({local: on, tabs: [storm]});
            await load(v, storm);
            await v.set(key, 'false');
            const off = v.did.splice(0);
            await v.set(key, 'true');
            same(`WORKER: ...${key} switched off lets go of the open tab, and back on takes it again`, [off, v.did.splice(0)], [['detach 7'], ['attach 7', 'Network.enable 7']]);
        }
        const r = await worker({local: on, tabs: [storm]});
        await load(r, storm); r.store.local.puzzle_capture = 'false';
        same('WORKER: ...and so does a reload after a switch the worker did not hear', await load(r, storm), ['detach 7']);
    }
    {
        const tab = {id: 7, url: 'https://lichess.org/storm'}, w = await worker({local: {puzzle_mode: 'true', puzzle_capture: 'true', puzzle_capture_cdp: 'true'}, tabs: [tab]});
        same('WORKER: the click warm-up attaches once and answers', [await w.ask({cdpWarm: true}, 7), await w.ask({cdpWarm: true}, 7), w.did.splice(0)], [{ok: true}, {ok: true}, ['attach 7']]);
        w.fire('tabs.onUpdated', 7, {status: 'complete'}, tab); await w.clock.run(2000); w.did.length = 0;
        await w.set('puzzle_capture', 'false');
        same('WORKER: ...and marks the tab as Autoplay\'s, so the end of the capture keeps it attached', w.did.splice(0), ['Network.disable 7']);
        w.fire('debugger.onDetach', {tabId: 7}); await w.set('puzzle_capture', 'true'); await w.set('puzzle_capture', 'false');
        same('WORKER: ...until the debugger is detached', w.did.splice(0), ['attach 7', 'Network.enable 7', 'detach 7']);
    }
})().catch(e => { fails++; console.log('FAIL WORKER checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.328 SYS-3 / PAGE-5: switching the debugger capture off stops it on open tabs ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const stop = decls(b, ['puzzleNetStop']);
    const cmds = [];
    const c = vm.createContext({puzzleNetTabs: new Set([7]), cdpInputTabs: new Set([7]), chrome: {runtime: {}, debugger: {sendCommand: (t, m) => cmds.push([t.tabId, m])}}});
    vm.runInContext(stop, c);
    vm.runInContext('puzzleNetStop(7)', c);
    ok('puzzleNetStop on a tab Autoplay clicked in: Network off and the tab out of the set, debugger kept', c.puzzleNetTabs.size === 0 && JSON.stringify(cmds) === '[[7,"Network.disable"]]', cmds);
}
// ---- audit 3.1.328 SYS-6: the chess.com archive cut keeps the newest games ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const archive = decls(bg, ['fetchArchivePgn']);
    const month = (tag, n) => ({games: Array.from({length: n}, (_, i) => ({pgn: `${tag}${i}`}))});
    const files = {'arch': {archives: ['m1', 'm2', 'm3']}, 'm3': month('new', 10), 'm2': month('mid', 50), 'm1': month('old', 50)};
    const ctx = vm.createContext({
        archiveFetch: async (u) => { const k = u.includes('/games/archives') ? 'arch' : u; return {ok: true, json: async () => files[k]}; },
        lichess_blocked: () => false, lichess_note_response: () => {}, encodeURIComponent, Promise, Error, Math,
    });
    vm.runInContext(archive, ctx);
    vm.runInContext(`fetchArchivePgn('chesscom', 'x', 40).then(t => { out = t.split('\\n\\n'); })`, ctx);
    setTimeout(() => {
        const out = ctx.out || [];
        ok('an opponent with 10 games this month keeps all 10, plus the latest 30 of last month, in play order',
           out.length === 40 && out[39] === 'new9' && out[30] === 'new0' && out[29] === 'mid49' && out[0] === 'mid20', out.slice(0, 2).concat(out.slice(-2)));
    }, 0);
}
// ---- audit 3.1.328 SYS-8: the streamer check honours the lichess budget and never caches a failure ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const lookup = decls(bg, ['streamerLookup']);
    const mk = (blocked, status) => {
        const c = vm.createContext({streamerCache: new Map(), STREAMER_TTL_MS: 600000, STREAMER_CACHE_MAX: 50, capMap: () => {},
            lichess_blocked: () => blocked, noted: [], lichess_note_response: (r) => c.noted.push(r.status),
            AbortSignal: {timeout: () => null}, encodeURIComponent, Date, String,
            calls: 0, fetch: async () => { c.calls++; return {ok: status === 200, status, json: async () => ({streaming: true, streamer: {twitch: {channel: 'x'}}, streamers: []})}; }});
        vm.runInContext(lookup, c);
        return c;
    };
    const runs = [[mk(true, 200), 'lichess'], [mk(false, 429), 'lichess'], [mk(false, 500), 'chesscom'], [mk(false, 200), 'lichess']];
    Promise.all(runs.map(([c, site]) => vm.runInContext(`streamerLookup({site: '${site}', username: 'someone'})`, c))).then(([r1, r2, r3, r4]) => {
        ok('a lichess cooldown answers an error without fetching', r1.error && runs[0][0].calls === 0 && runs[0][0].streamerCache.size === 0, r1);
        ok('a lichess 429 is noted for the shared budget and not cached as not-streaming',
           r2.error && runs[1][0].noted.includes(429) && runs[1][0].streamerCache.size === 0, r2);
        ok('a chess.com non-200 is an error, not a cached live:false', r3.error && runs[2][0].streamerCache.size === 0, r3);
        ok('a good lichess answer is still read and cached', r4.live === true && r4.channel === 'x' && runs[3][0].streamerCache.size === 1, r4);
    });
}
// ---- audit 3.1.328 PAGE-7: the review socket never borrows a tab with a game in it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const ccr = ['CCR_BUSY_PATH', 'ccrCalmTab', 'ccrEnsureTab'].map(n => declSrc(bg, n)).join('\n');
    const run = (urls) => {
        const created = [];
        const c = vm.createContext({URL, ccrWaitComplete: async () => {}, chrome: {tabs: {
            query: async () => urls.map((u, i) => ({id: i + 1, url: u})),
            create: async (o) => { created.push(o); return {id: 99}; }}}});
        vm.runInContext(ccr, c);
        return vm.runInContext('ccrEnsureTab()', c).then(r => ({r, created}));
    };
    Promise.all([
        run(['https://www.chess.com/game/live/123', 'https://www.chess.com/analysis']),
        run(['https://www.chess.com/game/live/123', 'https://www.chess.com/puzzles/rated']),
    ]).then(([mixed, busy]) => {
        ok('a calm chess.com tab is borrowed ahead of a live game', mixed.r.tab.id === 2 && !mixed.r.spawned && mixed.created.length === 0, mixed.r);
        ok('with only game or puzzle tabs open, a background tab is spawned', busy.r.spawned && busy.created.length === 1 && busy.created[0].active === false, busy.r);
    });
}
// ---- audit 3.1.328 OPT-2: options-page native engines run on their own, neutral host process ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const a = bg.indexOf('function ensureNative(name) {'), b = bg.indexOf('\n});\n', bg.indexOf('chrome.runtime.onConnect.addListener(port => {', a)) + 4;
    const hosts = [], listeners = [];
    const mkPort = (name, url) => { const p = {name, sender: {url}, sent: [], postMessage(m) { p.sent.push(m); }, onDisconnect: {addListener(f) { p.bye = f; }}, onMessage: {addListener(f) { p.hear = f; }}}; return p; };
    const c = vm.createContext({NATIVE_HOSTS: {'sf-native': {app: 'com.x.sf', label: 'Stockfish'}}, nativePorts: {}, popupPortsByName: {}, nativeRequestOwner: new Map(),
        nativeSeq: 0, nativeFramesIn: 0, nativeFramesRecent: [], nativeFramesOut: 0, sweepNativeOwners() {}, nativeTrace() {}, console, Date,
        chrome: {runtime: {lastError: null, onConnect: {addListener: (f) => listeners.push(f)},
            connectNative: (app) => { const h = {app, got: [], postMessage(m) { h.got.push(m); }, onMessage: {addListener() {}}, onDisconnect: {addListener() {}}, disconnect() {}}; hosts.push(h); return h; }}}});
    vm.runInContext(bg.slice(a, b), c);
    const panel = mkPort('sf-native', 'https://lichess.org/abc'), popup = mkPort('sf-native', 'chrome-extension://id/src/popup/popup.html'),
          review = mkPort('sf-native', 'chrome-extension://id/src/options/options.html#review');
    for (const p of [panel, popup, review]) { listeners[0](p); p.hear({id: 1, cmd: 'configure', options: {}}); }
    ok('the panel and the toolbar popup share one host; Review gets its own', hosts.length === 2 && hosts[0].got.length === 2 && hosts[1].got.length === 1
       && Object.keys(c.nativePorts).sort().join() === 'sf-native,sf-native#options1', Object.keys(c.nativePorts));
    const en = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    ok('an options-page native engine configures full strength, standard castling and no personality',
       /UCI_Variant: variant, UCI_Chess960: false, UCI_LimitStrength: false, Personality: '---',/.test(en));
}
// ---- the engine list asks each native host once in 10 minutes, not on every panel open ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const {fakeClock} = require('../fake-world');
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8'), ps = panelSource(), clock = fakeClock();
    const a = bg.indexOf('function ensureNative(name) {'), b = bg.indexOf('\n});\n', bg.indexOf('chrome.runtime.onConnect.addListener(port => {', a)) + 4;
    const ev = () => { const fs = []; return {addListener: f => fs.push(f), fire: (...x) => { for (const f of [...fs]) f(...x); }}; };
    const store = {}, host = {'com.sf_native.host': 'up', 'com.fairy_native.host': 'up', 'com.rodent_native.host': 'missing', 'com.tetrarch.host': 'missing'};
    let started = []; const live = new Set();
    // the worker, on the real relay code; the globals of an evicted worker are gone, storage.session is not
    let connect;
    const boot = () => {
        connect = ev();
        const w = vm.createContext({nativeSeq: 0, nativeFramesIn: 0, nativeFramesRecent: [], nativeFramesOut: 0, sweepNativeOwners() {}, nativeTrace() {}, console: {log() {}, warn() {}}, Date: {now: clock.now},
            nativePorts: {}, popupPortsByName: {}, nativeRequestOwner: new Map(), MephistoI18n: {nativeSetup: () => 'setup'},
            chrome: {storage: {session: {get: async (ks) => Object.fromEntries(ks.filter(k => k in store).map(k => [k, store[k]])), set: async (o) => { Object.assign(store, o); }, remove: async (k) => { delete store[k]; }}},
                runtime: {lastError: null, onConnect: connect, connectNative: (app) => { started.push(app.split('.')[1]);
                    const h = {onMessage: ev(), onDisconnect: ev(), disconnect() { live.delete(h); }, postMessage(m) {
                        clock.setTimeout(() => { if (!live.has(h) || host[app] === 'silent') return;
                            if (host[app] === 'missing') { live.delete(h); h.onDisconnect.fire(); } else h.onMessage.fire({id: m.id, ok: true, protocol: 2}); }, 60); }};
                    live.add(h); return h; }}}});
        vm.runInContext(['NATIVE_HOSTS', 'NATIVE_SEEN_MS', 'nativeSeenKey', 'noteNativeSeen', 'nativeHostsSeen'].map(n => { try { return declSrc(bg, n); } catch (e) { return ''; } }).join('\n') + '\n' + bg.slice(a, b), w);
        return w;
    };
    let worker = boot();
    const port = (name, url) => { const page = {onMessage: ev(), onDisconnect: ev()}, w = {name, sender: {url}, onMessage: ev(), onDisconnect: ev(), postMessage: m => page.onMessage.fire(m)};
        connect.fire(w); return Object.assign(page, {postMessage: m => w.onMessage.fire(m), disconnect: () => w.onDisconnect.fire()}); };
    const engines = ['sf-native', 'fairy-native', 'rodent-native', 'tetrarch-native'];
    const open = async () => {   // one panel open: the real list filter and the real probe
        started = []; const options = engines.map(value => ({value, hidden: false}));
        const c = vm.createContext({console: {log() {}}, setTimeout: clock.setTimeout, NATIVE_ENGINES: engines, config: {engine: 'stockfish-19-nnue'}, PANEL_ROOT: {getElementById: () => ({options})},
            chrome: {runtime: {connect: ({name}) => port(name, 'https://lichess.org/abc'), sendMessage: async (m) => m.nativeHostsSeen ? worker.nativeHostsSeen() : undefined}}});
        vm.runInContext(['hide_unavailable_natives', 'native_host_available', 'native_host_probe'].map(n => declSrc(ps, n)).join('\n'), c);
        c.probe = () => c.native_host_probe('sf-native');
        c.hide_unavailable_natives(); await clock.run(5000);
        return {started: started.filter((x, i) => started.indexOf(x) === i).sort().join(), shown: options.filter(o => !o.hidden).map(o => o.value).join(), c};
    };
    const first = await open(), second = await open();
    ok('NATIVE-SEEN: the first open asks every host and lists the two that answer', first.started === 'fairy_native,rodent_native,sf_native,tetrarch' && first.shown === 'sf-native,fairy-native', first.started + ' | ' + first.shown);
    ok('NATIVE-SEEN: the next one starts neither of them again and lists the same; the missing ones are asked again', second.started === 'rodent_native,tetrarch' && second.shown === first.shown, second.started + ' | ' + second.shown);
    worker = boot(); host['com.rodent_native.host'] = 'up';
    const third = await open();
    ok('NATIVE-SEEN: it outlives the worker, and a host installed meanwhile is in the list on the next open', third.started === 'rodent_native,tetrarch' && third.shown === 'sf-native,fairy-native,rodent-native', third.started + ' | ' + third.shown);
    host['com.sf_native.host'] = 'missing'; started = [];
    const gone = third.c.probe(); await clock.run(2000);
    ok('NATIVE-SEEN: the health dot and the self-test still ask the host itself', started.join() === 'sf_native' && await gone === false, started);
    const fourth = await open();
    ok('NATIVE-SEEN: ...and their failure takes the host off the list on the next open', fourth.shown === 'fairy-native,rodent-native' && /sf_native/.test(fourth.started), fourth.started + ' | ' + fourth.shown);
    host['com.sf_native.host'] = 'up';
    const settings = port('sf-native', 'chrome-extension://id/src/options/options.html'); settings.postMessage({id: -1, cmd: 'ping'}); await clock.run(100); settings.disconnect();
    const fifth = await open();
    ok('NATIVE-SEEN: a check in Settings counts for the panel', !/sf_native/.test(fifth.started) && fifth.shown === 'sf-native,fairy-native,rodent-native', fifth.started + ' | ' + fifth.shown);
    host['com.fairy_native.host'] = 'silent';
    const hung = third.c.native_host_probe('fairy-native'); await clock.run(2000); await hung;
    ok('NATIVE-SEEN: a host that says nothing within the second is forgotten too', (await open()).shown === 'sf-native,rodent-native', store);
    await clock.run(10 * 60 * 1000);
    ok('NATIVE-SEEN: after 10 minutes every host is asked again', (await open()).started === 'fairy_native,rodent_native,sf_native,tetrarch', started);
})().catch(e => { fails++; console.log('FAIL NATIVE-SEEN threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.329 REVIEW-1 + ANALYSIS-7: two native engines on one options page get two host processes ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const a = bg.indexOf('function ensureNative(name) {'), b = bg.indexOf('\n});\n', bg.indexOf('chrome.runtime.onConnect.addListener(port => {', a)) + 4;
    const hosts = [], listeners = [];
    const mkPort = (name, url) => { const p = {name, sender: {url}, sent: [], postMessage(m) { p.sent.push(m); }, onDisconnect: {addListener(f) { p.bye = f; }}, onMessage: {addListener(f) { p.hear = f; }}}; return p; };
    const c = vm.createContext({NATIVE_HOSTS: {'sf-native': {app: 'com.x.sf', label: 'Stockfish'}}, nativePorts: {}, popupPortsByName: {}, nativeRequestOwner: new Map(),
        nativeSeq: 0, nativeFramesIn: 0, nativeFramesRecent: [], nativeFramesOut: 0, sweepNativeOwners() {}, nativeTrace() {}, console, Date,
        chrome: {runtime: {lastError: null, onConnect: {addListener: (f) => listeners.push(f)},
            connectNative: (app) => { const h = {app, got: [], closed: false, postMessage(m) { h.got.push(m); }, onMessage: {addListener(f) { h.reply = f; }}, onDisconnect: {addListener() {}}, disconnect() { h.closed = true; }}; hosts.push(h); return h; }}}});
    vm.runInContext(bg.slice(a, b), c);
    const page = 'chrome-extension://id/src/options/options.html#review';
    const w0 = mkPort('sf-native', page), w1 = mkPort('sf-native', page);          // the review pool, Engines at once = 2
    const an1 = mkPort('sf-native', 'chrome-extension://id/src/options/options.html#analysis'),
          an2 = mkPort('sf-native', 'chrome-extension://id/src/options/options.html#analysis');   // Engine + Second engine
    const panel = mkPort('sf-native', 'https://lichess.org/abc'), popup = mkPort('sf-native', 'chrome-extension://id/src/popup/popup.html');
    for (const p of [w0, w1, an1, an2, panel, popup]) { listeners[0](p); p.hear({id: 1, cmd: 'analyse', fen: 'x', time: 1000}); }
    ok('REVIEW-1: each options-page engine gets its own host process; the panel and toolbar popup still share one',
       hosts.length === 5 && hosts.slice(0, 4).every(h => h.got.length === 1) && hosts[4].got.length === 2, hosts.map(h => h.got.length));
    // each host's answer goes back to the port that asked, under that port's own id
    hosts[1].reply({id: hosts[1].got[0].id, done: true, lines: []});
    ok('REVIEW-1: an answer reaches only the worker whose host searched it', w1.sent.length === 1 && w1.sent[0].id === 1 && w0.sent.length === 0, [w0.sent, w1.sent]);
    w0.bye();
    ok('REVIEW-1: closing one worker shuts its host only, and its key is dropped',
       hosts[0].closed && !hosts[1].closed && Object.keys(c.popupPortsByName).filter(k => k.startsWith('sf-native#options')).length === 3,
       [hosts.map(h => h.closed), Object.keys(c.popupPortsByName)]);
}
// ---- audit 3.1.329 PAGE-1: switching the debugger capture off detaches a tab only the capture used ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const fn = (name) => declSrc(b, name) + '\n';
    const cmds = [], detached = [];
    const c = vm.createContext({puzzleNetTabs: new Set([7, 8]), attached: new Set([7, 8]), attaching: new Map(), cdpInputTabs: new Set([8]), lastPos: new Map(), lastDrawn: new Map(),
        chrome: {runtime: {}, debugger: {sendCommand: (t, m) => cmds.push([t.tabId, m]), detach: (t) => detached.push(t.tabId)}}});
    vm.runInContext(fn('puzzleNetStop') + fn('puzzleNetDetach'), c);
    vm.runInContext('puzzleNetStop(7); puzzleNetStop(8)', c);
    ok('PAGE-1: a tab only the capture attached is detached when the capture stops', detached.join() === '7' && !c.attached.has(7), detached);
    ok('PAGE-1: a tab Autoplay clicked in keeps its attachment with Network off', c.attached.has(8) && JSON.stringify(cmds) === '[[8,"Network.disable"]]' && c.puzzleNetTabs.size === 0, cmds);
    const click = b.slice(b.indexOf('function cdpClick('), b.indexOf('function cdpClick(') + 300);
    const drag = b.slice(b.indexOf('function cdpDrag('), b.indexOf('function cdpDrag(') + 300);
    ok('PAGE-1: cdpClick and cdpDrag mark the tab as used by Autoplay (the warm-up and the detach: see WORKER)',
       /cdpInputTabs\.add\(tabId\)/.test(click) && /cdpInputTabs\.add\(tabId\)/.test(drag));
}
// ---- audit 3.1.329 SYS-4: a puzzle tab already in the set still gets Network.enable ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const enable = decls(b, ['puzzleNetEnable']);
    const cmds = [];
    // the tab is still on a puzzle page and the capture still wanted after the attach (3.1.330 PAGEB-3 re-reads both)
    const c = vm.createContext({puzzleNetTabs: new Set([7]), cdpAttach: async () => {},
        puzzleNetWanted: async () => true, PUZZLE_PAGE_URL: () => true, puzzleNetStop: () => {},
        chrome: {runtime: {}, tabs: {get: async (id) => ({id, url: 'https://lichess.org/storm'})},
            debugger: {sendCommand: (t, m, p, cb) => { cmds.push([t.tabId, m]); cb(); }}}});
    vm.runInContext(enable, c);
    vm.runInContext('puzzleNetEnable(7)', c).then(() => {
        ok('SYS-4: a tab the restart reconciliation adopted is sent Network.enable on the next puzzle load',
           JSON.stringify(cmds) === '[[7,"Network.enable"]]' && c.puzzleNetTabs.has(7), cmds);
    });
    ok('SYS-4: the restart reconciliation adopts puzzle tabs only while the capture is wanted',
       /getTargets\(async \(targets\) => \{[\s\S]{0,300}?if \(!\(await puzzleNetWanted\(\)\)\) return;\s*for \(const t of ours\) if \(PUZZLE_PAGE_URL\(t\.url \|\| ''\)\) puzzleNetTabs\.add\(t\.tabId\);/.test(b));
}
// ---- audit 3.1.329 PAGE-2: the puzzle probe is registered for the puzzle routes only ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const probe = decls(b, ['storedJson', 'PUZ_PROBE_ID', 'PUZZLE_ROUTES', 'PUZ_PROBE_MATCHES', 'PUZZLE_PAGE_URL', 'puzProbeChain', 'syncPuzProbe']);
    const calls = [];
    const mk = (existing) => {
        calls.length = 0;
        const c = vm.createContext({console, chrome: {
            storage: {local: {get: async () => ({puzzle_capture: 'true'})}},
            scripting: {getRegisteredContentScripts: async () => existing,
                registerContentScripts: async (x) => calls.push(['register', x[0].matches]),
                updateContentScripts: async (x) => calls.push(['update', x[0].matches]),
                unregisterContentScripts: async () => calls.push(['unregister'])}}});
        vm.runInContext(probe.replace(/^const /gm, 'var ').replace(/^let /gm, 'var '), c);
        return c;
    };
    // Chrome match pattern -> RegExp: scheme *, exact host, path glob.
    const toRe = (p) => { const m = p.match(/^\*:\/\/([^/]+)(\/.*)$/); return new RegExp('^https?://' + m[1].replace(/\./g, '\\.') + m[2].replace(/[.?+]/g, '\\$&').replace(/\*/g, '.*') + '$'); };
    const isPuzSrc = decls(cs, ['isPuzzlePage']);
    const isPuz = (url) => { const u = new URL(url); const c = vm.createContext({site: /lichess/.test(u.host) ? 'lichess' : 'chesscom', location: {pathname: u.pathname}}); vm.runInContext(isPuzSrc, c); return vm.runInContext('isPuzzlePage()', c); };
    const urls = ['https://lichess.org/training', 'https://lichess.org/training/mateIn2', 'https://lichess.org/storm', 'https://lichess.org/racer/abcd',
        'https://lichess.org/streak', 'https://www.chess.com/puzzles/rated', 'https://www.chess.com/puzzles/rush', 'https://chess.com/puzzles',
        'https://www.chess.com/lessons/practice/foo', 'https://www.chess.com/daily-chess-puzzle', 'https://www.chess.com/daily',
        'https://lichess.org/abcdEFGH', 'https://lichess.org/', 'https://lichess.org/tv', 'https://www.chess.com/game/live/123456789',
        'https://www.chess.com/game/daily/123', 'https://www.chess.com/play/online', 'https://www.chess.com/home'];
    (async () => {
        let c = mk([]);
        await vm.runInContext('syncPuzProbe()', c);
        const m = calls[0] && calls[0][1] || [];
        const res = (url) => m.some(p => toRe(p).test(url));
        const wrong = urls.filter(u => res(u) !== isPuz(u));
        ok('PAGE-2: a fresh registration matches exactly the pages isPuzzlePage() calls puzzle pages (no game page)',
           calls.length === 1 && calls[0][0] === 'register' && wrong.length === 0 && !res('https://www.chess.com/game/live/123456789'), wrong);
        c = mk([{id: 'pz', matches: ['*://lichess.org/*', '*://www.chess.com/*', '*://chess.com/*']}]);
        await vm.runInContext('syncPuzProbe()', c);
        ok('PAGE-2: an older whole-site registration is narrowed in place', calls.length === 1 && calls[0][0] === 'update' && calls[0][1].length === m.length, calls);
        c = mk([{id: 'pz', matches: [...m].reverse()}]);
        await vm.runInContext('syncPuzProbe()', c);
        ok('PAGE-2: an up-to-date registration is left alone', calls.length === 0, calls);
    })();
}
// ---- audit 3.1.329 PAGE-4: no trace line keeps the extension id ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const i = b.indexOf('function traceLineBody('), j = b.indexOf('\n}\n', i) + 3;
    const c = vm.createContext({});
    if (i >= 0) vm.runInContext(b.slice(i, j), c);
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    const line = i < 0 ? '' : c.traceLineBody('panel', ['PANEL THREW', {on: 'fen', error: 'x is undefined',
        at: `at on_new_pos (chrome-extension://${id}/src/popup/popup.js:5702:5) | at chrome-extension://${id}/src/popup/popup.js:13597:20`}]);
    ok('PAGE-4: a PANEL THREW stack keeps file, line and column but loses the extension id',
       line.startsWith('panel | PANEL THREW {') && !line.includes(id) && !line.includes('chrome-extension://') && line.includes('src/popup/popup.js:5702:5'), line);
    ok('PAGE-4: the bgTrace branch builds its ring line through traceLineBody',
       /if \(msg\.bgTrace\) \{[\s\S]{0,300}?const body = traceLineBody\(msg\.bgTrace\.from, msg\.bgTrace\.args\);/.test(b));
}
// ---- NATIVE-3 (audit 3.1.329): an update zip is refused over an install with other engine glue ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise,
        chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: '1.0.0'})}, storage: {local: {get: async () => ({}), set: async () => {}}}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
    vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
    const U = vm.runInContext('MephistoUpdater', c);
    const enc = (s) => new TextEncoder().encode(s);
    const glueFile = U._GLUE;
    const shipped = glueFile && fs.existsSync(ROOT + '/' + glueFile) ? fs.readFileSync(ROOT + '/' + glueFile, 'utf8').trim() : '';
    const files = (id) => [{path: 'manifest.json', bytes: enc('{}')}].concat(id === null ? [] : [{path: glueFile, bytes: enc(id + '\n')}]);
    const thrown = (f) => { try { f(); return null; } catch (e) { return e; } };
    ok('NATIVE-3: the glue id ships in src/ (both zips carry it, lib/engine is not in the update zip) and holds a 40-hex hash',
       /^src\//.test(glueFile || '') && /^[0-9a-f]{40}$/.test(shipped), [glueFile, shipped]);
    const skip = thrown(() => U._checkGlue(enc('aaaa\n'), files('bbbb')));
    ok('NATIVE-3: an update built for other glue than the installed one is MPH-U16, naming both ids in the console detail',
       skip && skip.code === 'MPH-U16' && /aaaa/.test(skip.message) && /bbbb/.test(skip.message), skip && skip.message);
    ok('...an update that carries no glue id over an install that has one is refused too',
       (thrown(() => U._checkGlue(enc('aaaa'), files(null))) || {}).code === 'MPH-U16');
    ok('...the same glue passes, whitespace aside', thrown(() => U._checkGlue(enc('aaaa\r\n'), files('aaaa'))) === null);
    ok('...an install from before the glue id has nothing to compare and is let through', thrown(() => U._checkGlue(null, files('bbbb'))) === null);
    const installSrc = declSrc(upSrc, 'install').trimStart(), inst = installSrc.slice(0, installSrc.indexOf("onStatus(t('set.upd_staging_files'"));
    ok('NATIVE-3: install() checks the glue against the installed folder after reading the archive and before staging anything',
       /const files = await readUpdateArchive\(buf, rel\.latest\);\s*checkGlue\(await readFileAt\(dir, GLUE\), files\);/.test(inst));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    ok('...MPH-U16 is registered and translated', c.MephistoI18n.ERRORS['MPH-U16'] && /full zip/.test(en['err.U16'] || ''));
    const rz = fs.readFileSync(ROOT + '/tools/release/release-zips.sh', 'utf8');
    ok('NATIVE-3: the release script recomputes the glue id from the tree, refuses a stale one, and checks both zips carry the file',
       /GLUE_FILE=src\/offscreen\/engine-glue\.txt/.test(rz) && /GLUE_ID="\$\(git ls-tree -r "\$REF" -- lib\/engine lib\/ort/.test(rz)
       && /git show "\$REF:\$GLUE_FILE"[\s\S]{0,80}= "\$GLUE_ID" \]/.test(rz) && /need=\([^)]*"\$GLUE_FILE"\)/.test(rz));
}
// ---- audit 3.1.329 X2-1: the debugger capture and the probe use the puzzle routes isPuzzlePage() does ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const probe = decls(b, ['PUZ_PROBE_ID', 'PUZZLE_ROUTES', 'PUZ_PROBE_MATCHES', 'PUZZLE_PAGE_URL']);
    const c = vm.createContext({URL});
    try { vm.runInContext(probe + ';this.page = PUZZLE_PAGE_URL; this.M = PUZ_PROBE_MATCHES;', c); } catch (err) { console.log('slice threw: ' + err.message); }
    const toRe = (p) => { const m = p.match(/^\*:\/\/([^/]+)(\/.*)$/); return new RegExp('^https?://' + m[1].replace(/\./g, '\\.') + m[2].replace(/[.?+]/g, '\\$&').replace(/\*/g, '.*') + '$'); };
    const isPuzSrc = decls(cs, ['isPuzzlePage']);
    const isPuz = (url) => { const u = new URL(url); const x = vm.createContext({site: /lichess/.test(u.host) ? 'lichess' : 'chesscom', location: {pathname: u.pathname}}); vm.runInContext(isPuzSrc, x); return vm.runInContext('isPuzzlePage()', x); };
    const urls = ['https://lichess.org/training', 'https://lichess.org/training/mateIn2', 'https://lichess.org/storm', 'https://lichess.org/racer/abcd',
        'https://lichess.org/streak', 'https://lichess.org/streak?x=1', 'https://www.chess.com/puzzles/rated', 'https://www.chess.com/puzzles/rush', 'https://chess.com/puzzles',
        'https://www.chess.com/lessons/practice/foo', 'https://www.chess.com/daily-chess-puzzle', 'https://www.chess.com/daily', 'https://www.chess.com/daily/2026-11-04',
        'https://lichess.org/abcdEFGH', 'https://lichess.org/', 'https://lichess.org/tv', 'https://www.chess.com/game/live/123456789',
        'https://www.chess.com/game/daily/123', 'https://www.chess.com/play/online', 'https://www.chess.com/home',
        'https://www.chess.com/member/someone/puzzles', 'https://www.chess.com/stats/puzzles/someone', 'https://lichess.org/abcd?from=/training'];
    const page = (u) => { try { return c.page(u); } catch (err) { return 'threw'; } };
    const wrongPage = urls.filter(u => page(u) !== isPuz(u));
    ok('X2-1: the capture\'s puzzle-page test agrees with isPuzzlePage() (Puzzle Streak and the Daily Puzzle included, no game page)',
       wrongPage.length === 0 && page('https://lichess.org/streak') === true && page('https://www.chess.com/daily') === true, wrongPage);
    const M = c.M || [];
    const wrongProbe = urls.filter(u => M.some(p => toRe(p).test(u)) !== isPuz(u));
    ok('X2-1: ...and so does the probe registration, from the same table', M.length > 0 && wrongProbe.length === 0, wrongProbe);
    ok('X2-1: not a page URL is not a puzzle page', page('') === false && page('chrome://extensions') === false && page('https://lichess.org.evil.test/training') === false);
}
// ---- audit 3.1.330 SWALLOW-3: a chess.com archive with a failed month is a failed lookup, not a partial book ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const archive = decls(bg, ['fetchArchivePgn']);
    const month = (tag, n) => ({games: Array.from({length: n}, (_, i) => ({pgn: `${tag}${i}`}))});
    // answers[url] = list of answers in order: 'ok', a status number, or 'timeout'
    const run = (max, answers, newest = 30) => new Promise((resolve) => {
        const files = {m1: month('m1-', 30), m2: month('m2-', 30), m3: month('m3-', 30), m4: month('m4-', 30), m5: month('m5-', newest)};
        const asked = [];
        const ctx = vm.createContext({
            archiveFetch: async (u) => {
                if (u.includes('/games/archives')) return {ok: true, json: async () => ({archives: ['m1', 'm2', 'm3', 'm4', 'm5']})};
                asked.push(u);
                const ans = (answers[u] || []).shift() ?? 'ok';
                if (ans === 'timeout') throw new Error('aborted');
                return ans === 'ok' ? {ok: true, json: async () => files[u]} : {ok: false, status: ans, json: async () => ({})};
            },
            lichess_blocked: () => false, lichess_note_response: () => {}, encodeURIComponent, Promise, Error, Math,
        });
        vm.runInContext(archive, ctx);
        ctx.done = (r) => resolve({...r, asked});
        vm.runInContext(`fetchArchivePgn('chesscom', 'x', ${max}).then(t => done({games: t.split('\\n\\n')}), e => done({error: String(e.message)}))`, ctx);
    });
    (async () => {
        const all = await run(200, {});
        ok('SWALLOW-3: five good months give a full book', all.games && all.games.length === 150 && all.games[149] === 'm5-29', all.error);
        const gap = await run(200, {m5: ['timeout']});
        ok('SWALLOW-3: the newest month timing out is a failed lookup, not a book of the other four', !!gap.error && !gap.games, gap.games?.length);
        const mid = await run(200, {m3: [404, 404]});
        ok('SWALLOW-3: one month refused twice (one in the middle) fails the lookup', !!mid.error, mid.games?.length);
        const retry = await run(200, {m5: [429]});
        ok('SWALLOW-3: a month refused with 429 is asked once more on its own, and then the book is complete',
           retry.games && retry.games.length === 150 && retry.asked.filter(u => u === 'm5').length === 2, {n: retry.games?.length, asked: retry.asked});
        const noRetry = await run(200, {m4: ['timeout']});
        ok('SWALLOW-3: a timed-out month is not asked again', noRetry.asked.filter(u => u === 'm4').length === 1, noRetry.asked);
        const past = await run(40, {m4: ['timeout']}, 50);
        ok('SWALLOW-3: a failed month past the cut was never needed: the newest month alone fills the 40',
           past.games && past.games.length === 40 && past.games[39] === 'm5-49' && past.games[0] === 'm5-10', past.games?.length ?? past.error);
    })();
}
// ---- audit 3.1.330 SWALLOW-6: an hour-long native analysis keeps its owner past the ten-minute sweep ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const sw = ['NATIVE_OWNER_MAX_AGE_MS', 'sweepNativeOwners'].map(n => declSrc(bg, n)).join('\n');
    const a = bg.indexOf('function ensureNative(name) {'), b = bg.indexOf('\n});\n', bg.indexOf('chrome.runtime.onConnect.addListener(port => {', a)) + 4;
    const hosts = [], listeners = [];
    let T = 1e12;
    const mkPort = (name, url) => { const p = {name, sender: {url}, sent: [], postMessage(m) { p.sent.push(m); }, onDisconnect: {addListener(f) { p.bye = f; }}, onMessage: {addListener(f) { p.hear = f; }}}; return p; };
    const c = vm.createContext({NATIVE_HOSTS: {'sf-native': {app: 'com.x.sf', label: 'Stockfish'}}, nativePorts: {}, popupPortsByName: {}, nativeRequestOwner: new Map(),
        nativeSeq: 0, nativeFramesIn: 0, nativeFramesRecent: [], nativeFramesOut: 0, nativeTrace() {}, console, Math, Date: {now: () => T},
        chrome: {runtime: {lastError: null, onConnect: {addListener: (f) => listeners.push(f)},
            connectNative: (app) => { const h = {app, got: [], postMessage(m) { h.got.push(m); }, onMessage: {addListener(f) { h.emit = f; }}, onDisconnect: {addListener() {}}, disconnect() {}}; hosts.push(h); return h; }}}});
    try { vm.runInContext(sw + bg.slice(a, b), c); } catch (e) { console.log('SWALLOW-6 slice threw: ' + e.message); }
    try {
        const analysis = mkPort('sf-native', 'chrome-extension://id/src/options/options.html#analysis');
        const panel = mkPort('sf-native', 'https://lichess.org/abc');
        listeners[0](analysis); listeners[0](panel);
        analysis.hear({id: 7, cmd: 'analyse', fen: 'x', time: 3600000});   // the startInfinite request
        const outer = hosts[0].got[0].id;
        T += 11 * 60 * 1000;                                                // eleven minutes on one position
        panel.hear({id: 1, cmd: 'analyse', fen: 'y', time: 300});           // any native traffic sweeps
        hosts[0].emit({id: outer, info: {depth: 41, pv: ['e2e4']}});
        ok('SWALLOW-6: after 11 minutes the Analysis page still gets its info frames, under its own id',
           analysis.sent.length === 1 && analysis.sent[0].id === 7 && analysis.sent[0].info.depth === 41, analysis.sent);
        hosts[0].emit({id: outer, lines: [], bestmove: 'e2e4'});
        ok('SWALLOW-6: ...and the terminal frame, which spends the owner', analysis.sent.length === 2 && analysis.sent[1].id === 7
           && !c.nativeRequestOwner.has(outer), analysis.sent.length);
        // the leak guard still holds for a short request whose host never answered
        const shortOuter = hosts[1].got[0].id;
        T += 11 * 60 * 1000;
        panel.hear({id: 2, cmd: 'analyse', fen: 'z', time: 300});
        ok('SWALLOW-6: a 300 ms request nobody answered is still swept after ten minutes', !c.nativeRequestOwner.has(shortOuter), [...c.nativeRequestOwner.keys()]);
        // and an hour-long one is swept once its own hour (plus the ten minutes) is gone
        analysis.hear({id: 8, cmd: 'analyse', fen: 'x', time: 3600000});
        const longOuter = hosts[0].got[1].id;
        T += 69 * 60 * 1000;
        panel.hear({id: 3, cmd: 'analyse', fen: 'z', time: 300});
        const kept = c.nativeRequestOwner.has(longOuter);
        T += 2 * 60 * 1000;
        panel.hear({id: 4, cmd: 'analyse', fen: 'z', time: 300});
        ok('SWALLOW-6: an hour-long request is kept for its hour plus ten minutes, then swept', kept && !c.nativeRequestOwner.has(longOuter), kept);
    } catch (e) { ok('SWALLOW-6: relay ran', false, e.message); }
}
// ---- audit 3.1.330 SWALLOW-1: a debugger click Chrome refuses is shown (MPH-E10) and not re-issued in a loop ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const REFUSAL = 'Cannot access a chrome-extension:// URL of different extension';
    // worker: a refused attach is marked, and the click and drag answers carry it
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const b = vm.createContext({setTimeout, Promise, Error, lastError: null});
    vm.runInContext(`const attached = new Set(), attaching = new Map(), ATTACH_SETTLE_MS = 0;
        const chrome = {runtime: {}, debugger: {attach(t, v, cb) { chrome.runtime.lastError = lastError; cb(); chrome.runtime.lastError = null; }}};
        ${decls(bsrc, ['cdpAttach'])}`, b);
    (async () => {
        b.lastError = {message: REFUSAL};
        const e = await vm.runInContext('cdpAttach(7)', b).then(() => null, (x) => x);
        ok('SWALLOW-1: an attach Chrome refuses rejects with attachRefused and Chrome\'s text', e && e.attachRefused === true && e.message === REFUSAL, e && e.message);
        b.lastError = {message: 'Another debugger is already attached to the tab'};
        ok('SWALLOW-1: "already attached" is still a success', await vm.runInContext('cdpAttach(8)', b).then(() => true, () => false));
    })();
    ok('SWALLOW-1: the worker\'s cdpClick and cdpDrag answers say when the attach was refused',
       (bsrc.match(/sendResponse\(\{error: String\(e\), refused: !!e\?\.attachRefused/g) || []).length === 2);

    // panel: a refused answer is said on the panel with its code and answered as a refusal; a plain error is not
    const psrc = panelSource();
    const p = vm.createContext({console: {log() {}, warn() {}}, Date, String, Promise, idle: null, answer: null,
        document: {hidden: false}});
    vm.runInContext(`var idle_hold_until = 0, MY_TAB_ID = 5, IS_CONTENT_SCRIPT = true;
        const chrome = {runtime: {sendMessage: async () => answer}};
        function set_idle_reason(t) { idle = t; } function bgTrace() {}
        ${declSrc(psrc, 'IDLE_HOLD_MS')}
        ${declSrc(psrc, 'hold_idle_reason')}
        const err_line = (code, vars) => code + ': ' + (vars ? vars.detail : '');
        ${declSrc(psrc, 'debugger_refused')}
        ${declSrc(psrc, 'do_debugger_click')}
        ${declSrc(psrc, 'resolve_click_tab')}
        ${declSrc(psrc, 'dispatch_drag_event')}`, p);
    (async () => {
        p.answer = {error: 'Error: ' + REFUSAL, refused: true, workerMs: 3};
        const r = await vm.runInContext('do_debugger_click(5, 10, 10, 0)', p);
        ok('SWALLOW-1: a refused click comes back as a refusal and the panel says MPH-E10 with Chrome\'s reason',
           r && r.clickRefused && p.idle === 'MPH-E10: ' + REFUSAL && vm.runInContext('idle_hold_until', p) > Date.now(), {r, idle: p.idle});
        p.idle = null;
        const d = await vm.runInContext('dispatch_drag_event(1, 1, 2, 2, 5, 0, false)', p);
        ok('SWALLOW-1: so does a refused drag', d && d.clickRefused && /^MPH-E10/.test(p.idle || ''), {d, idle: p.idle});
        p.idle = null; p.answer = {error: 'Error: Detached while handling command.'};
        const r2 = await vm.runInContext('do_debugger_click(5, 10, 10, 0)', p);
        ok('SWALLOW-1: a click error that is not a refused attach stays a logged failure (verify and retry handle it)',
           r2 && !r2.clickRefused && p.idle === null, {r2, idle: p.idle});
    })();

    // page: the refusal ends the move, and failed() does not re-push it
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({console: {log() {}, warn() {}}, Date, Error, pushes: 0, slow: 0});
    vm.runInContext(`var backendDownUntil = 0, BACKEND_RETRY_MS = 30000, lastPushKey = 'k', lastDisplayKey = 'k', resumePush = false;
        function schedulePush() { pushes++; } function repushAfterRefusal() { slow++; }
        ${declSrc(csrc, 'backendRefused')}
        ${declSrc(csrc, 'repushAsResume')}
        ${declSrc(csrc, 'failed').trimStart()}`, c);
    const thrown = (() => { try { vm.runInContext(`backendRefused({clickRefused: 'x'})`, c); return null; } catch (e) { return e; } })();
    ok('SWALLOW-1: the page turns a refused click into a rejection marked clickRefused', thrown && thrown.clickRefused === true);
    vm.runInContext('failed(' + 'Object.assign(new Error("click refused: x"), {clickRefused: true}))', c);
    // (it used to end there for good; a refusal that clears, a frame gone or DevTools closed, then sat)
    ok('SWALLOW-1: a refused click is not re-pushed at once (no fast loop), only asked again slowly',
       c.pushes === 0 && vm.runInContext('resumePush', c) === false && vm.runInContext('lastPushKey', c) === 'k' && c.slow === 1);
    vm.runInContext('failed(new Error("backend click refused"))', c);
    ok('SWALLOW-1: any other failed click still re-pushes the position as a resume', c.pushes === 1 && vm.runInContext('resumePush', c) === true);
}
// ---- audit 3.1.330 SYSA-1 / PAGEB-2: switching the debugger capture on re-arms tabs already on a puzzle page ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const li = b.indexOf('chrome.storage.onChanged.addListener((changes, area) => {\n  if (area === \'local\' && changes.puzzle_capture) syncPuzProbe();');
    const lj = b.indexOf('\n});\n', li) + 5;
    const ri = b.indexOf('function puzzleNetRearm() {');
    const rearm = ri < 0 ? '' : b.slice(ri, b.indexOf('\n}\n', ri) + 3);
    const routes = decls(b, ['PUZZLE_ROUTES', 'PUZ_PROBE_MATCHES', 'PUZZLE_PAGE_URL']);
    const run = async (want, tabs) => {
        const enabled = [], stopped = [];
        let listener = null;
        const c = vm.createContext({console, Promise, URL,
            puzzleNetTabs: new Set([5]), syncPuzProbe: () => {},
            puzzleNetWanted: async () => want,
            puzzleNetStop: (id) => stopped.push(id),
            puzzleNetEnable: async (id) => { enabled.push(id); },
            chrome: {runtime: {}, storage: {onChanged: {addListener: (f) => { listener = f; }}},
                tabs: {query: (q, cb) => cb(tabs)}}});
        vm.runInContext(routes.replace(/^const /gm, 'var ') + rearm + b.slice(li, lj), c);
        listener({puzzle_capture_cdp: {newValue: want ? 'true' : 'false'}}, 'local');
        for (let k = 0; k < 5; k++) await new Promise(r => setTimeout(r, 0));
        return {enabled, stopped};
    };
    const tabs = [{id: 1, url: 'https://www.chess.com/puzzles/rush'}, {id: 2, url: 'https://lichess.org/storm'},
        {id: 3, url: 'https://www.chess.com/game/live/123'}, {id: 4, url: 'https://lichess.org/abcdEFGH'}];
    const on = await run(true, tabs);
    ok('SYSA-1: switching the capture on attaches every tab already on a puzzle page, and no other',
       on.enabled.join() === '1,2' && on.stopped.length === 0, on);
    const off = await run(false, tabs);
    ok('SYSA-1: switching it off still stops the watched tabs and attaches nothing',
       off.enabled.length === 0 && off.stopped.join() === '5', off);
})().catch(e => { fails++; console.log('FAIL SYSA-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 PAGEB-3: a capture attach that outlived its page or its setting is undone ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const enable = decls(b, ['puzzleNetEnable']);
    const routes = decls(b, ['PUZZLE_ROUTES', 'PUZ_PROBE_MATCHES', 'PUZZLE_PAGE_URL']);
    // the tab's URL and the setting as they are AFTER the attach settle
    const run = async (urlAfter, wantAfter) => {
        const stopped = [], cmds = [];
        const c = vm.createContext({URL, Promise, puzzleNetTabs: new Set(), cdpAttach: async () => {},
            puzzleNetWanted: async () => wantAfter, puzzleNetStop: (id) => stopped.push(id),
            chrome: {runtime: {}, tabs: {get: async (id) => ({id, url: urlAfter})},
                debugger: {sendCommand: (t, m, p, cb) => { cmds.push(m); cb(); }}}});
        vm.runInContext(routes.replace(/^const /gm, 'var ') + enable, c);
        await vm.runInContext('puzzleNetEnable(7)', c);
        return {inSet: c.puzzleNetTabs.has(7), stopped, cmds};
    };
    const left = await run('https://www.chess.com/game/live/123', true);
    ok('PAGEB-3: a tab that left puzzle pages during the attach settle is stopped, not watched',
       !left.inSet && left.stopped.join() === '7', left);
    const off = await run('https://www.chess.com/puzzles/rush', false);
    ok('PAGEB-3: a capture switched off during the attach settle is stopped, not watched',
       !off.inSet && off.stopped.join() === '7', off);
    const fine = await run('https://www.chess.com/puzzles/rush', true);
    ok('PAGEB-3: a tab still on a puzzle page with the capture wanted is watched',
       fine.inSet && fine.stopped.length === 0 && fine.cmds.join() === 'Network.enable', fine);
})().catch(e => { fails++; console.log('FAIL PAGEB-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 PAGEA-7: debugger-read puzzle bodies go to the probe's own channel, never a fixed name ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const pz = fs.readFileSync(ROOT + '/src/scripts/puz-probe.js', 'utf8');
    const i = b.indexOf('async function puzzleNetDeliver(');
    const fn = i < 0 ? '' : b.slice(b.lastIndexOf('const PUZZLE_SID_RETRY_MS', i), b.indexOf('\n}\n', i) + 3).replace(/^const /gm, 'var ');
    // the tab's isolated world holds the content script's puzSid; the main world records what it is sent
    const run = async (sid) => {
        const sent = [], targets = [];
        const iso = vm.createContext({puzSid: sid});
        const main = vm.createContext({CustomEvent: function (n, o) { this.type = n; this.detail = o && o.detail; },
            document: {dispatchEvent: (e) => sent.push([e.type, e.detail])}});
        const c = vm.createContext({Promise, setTimeout: (f) => f(), chrome: {scripting: {executeScript: async (o) => {
            const w = o.world === 'MAIN' ? main : iso;
            if (o.world === 'MAIN') targets.push(o.target);
            const f = vm.runInContext('(' + o.func.toString() + ')', w);
            return [{result: f(...(o.args || [])), documentId: 'DOC1'}];
        }}}});
        vm.runInContext(fn, c);
        await vm.runInContext('puzzleNetDeliver(7, \'{"puzzles":[]}\')', c);
        for (let k = 0; k < 20; k++) await new Promise(r => setImmediate(r));
        return {sent, targets};
    };
    const got = await run('mabc123');
    ok('PAGEA-7: a body is dispatched on the probe\'s own channel, to the document that holds that id',
       fn !== '' && got.sent.length === 1 && got.sent[0][0] === 'mabc123c' && got.sent[0][1] === '{"puzzles":[]}'
       && JSON.stringify(got.targets) === '[{"tabId":7,"documentIds":["DOC1"]}]', got);
    const none = await run(null);
    ok('PAGEA-7: with no probe announced in the document nothing is dispatched into the page', fn !== '' && none.sent.length === 0, none);
    ok('PAGEA-7: no fixed m7 name is left on either side; the probe listens on SID + \'c\'',
       !/CustomEvent\('m7'/.test(b) && !/addEventListener\('m7'/.test(pz) && /document\.addEventListener\(SID \+ 'c', \(e\) => \{\s*try \{ scan\(/.test(pz)
       && /puzzleNet\.forwarded\+\+;\s*puzzleNetDeliver\(src\.tabId, r\.body\);/.test(b));
})().catch(e => { fails++; console.log('FAIL PAGEA-7 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 PAGEA-1: the page cannot read the panel palette off the host div, and close takes the host away ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const c = vm.createContext({panelAssetCache: null, TEXTURED_THEMES: ['wood', 'marble', 'newspaper'],
        PANEL_CSS: ['src/popup/popup.css', 'lib/chessboard/chessboard.min.css', 'lib/materialize/materialize.min.css'],
        text: async (p) => fs.readFileSync(ROOT + '/' + p, 'utf8'), inlineCssUrls: async (css) => css});
    vm.runInContext(decls(bsrc, ['buildPanelAssets', 'loadPanelAssets']), c);
    (async () => {
        const css = ((await vm.runInContext('buildPanelAssets(null)', c)).css || '').replace(/\/\*[\s\S]*?\*\//g, '');
        const hostRules = [...css.matchAll(/(^|[},])\s*([^{}]*:host[^{}]*)\{/g)].map(m => m[2].trim());
        ok('PAGEA-1: no in-page rule styles the host div itself (every :host selector reaches into the root)',
           css.length > 1000 && hostRules.every(sel => sel.split(',').every(s => !/:host/.test(s) || /:host\s*>/.test(s))), hostRules);
        const light = /:host > \*\s*\{([^}]*)\}/.exec(css);
        ok('PAGEA-1: ...and the light palette still reaches the panel, set on the root\'s top-level nodes',
           !!light && /--mp-bg:\s*#ffffff/.test(light[1]) && /--mp-on:\s*#2f7d41/.test(light[1]), light && light[0].slice(0, 80));
    })();
    // removeOverlay, real source: the host div leaves the site's body
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    let removed = 0;
    const host = {remove() { removed++; }};
    const noop = () => {};
    const k = vm.createContext({overlayHost: host, overlayRoot: {}, dragVeil: null, overlayOpenGen: 0, overlayListeners: null,
        self: {}, overlayEl: () => null, dropPendingOverlay: noop, clearEvalBar: noop, clearHintArrow: noop, clearMoveClass: noop,
        overlayFollow: noop, userArrowTimer: null, drawUserArrows: noop, positionObserver: null, pushDebounce: null,
        PANEL_OVERLAY_ID: 'p', RESTORE_BADGE_ID: 'b', clearInterval: noop, clearTimeout: noop});
    vm.runInContext(decls(csrc, ['clearPageDraws']) + decls(csrc, ['removeOverlay']) + 'removeOverlay();', k);
    ok('PAGEA-1: closing the panel (X or panic) removes the host div and forgets its root',
       removed === 1 && k.overlayHost === null && k.overlayRoot === null, [removed, k.overlayHost === null]);
    k.overlayHost = host; k.overlayRoot = {}; k.dragVeil = {};
    vm.runInContext('removeOverlay();', k);
    ok('PAGEA-1: ...but not while a screen-select veil is still up in it', removed === 1 && k.overlayHost === host);
    ok('PAGEA-1: a draw after the close builds a fresh host', /if \(overlayRoot && overlayHost && overlayHost\.isConnected\) return overlayRoot;/.test(csrc));
}
// ---- audit 3.1.330 ANALYSISB-1: a WDL-only tablebase folder answers locally instead of silently going online ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const pj = panelSource();
    const c = vm.createContext({console: {log() {}, warn() {}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/syzygy.js', 'utf8'), c);
    // no real table files in the repo: a stand-in KRvK WDL table (the side with the rook wins), loaded
    // through the worker's own lazy loader, and a folder that holds the .rtbw only (a "WDL only" download)
    c.MephistoSyzygy.Tablebase.prototype.addBuffer = function (file) {
        if (!file.endsWith('.rtbw')) throw new Error('stub holds WDL only');
        const t = {probeWdlTable: (b) => (b.squaresOf(4, true).length ? 1 : -1) * (b.turnWhite() ? 2 : -2)};
        this.wdl.KRvK = this.wdl.KvKR = t;
    };
    c.MephistoTbStore = {permission: async () => 'granted', readTable: async () => new ArrayBuffer(8),
        inventory: async () => ({tables: 1, men: {3: 1}, names: new Set(['KRvK.rtbw'])})};
    try { vm.runInContext(decls(bg, ['tbJs', 'TB_JS_LOAD_CAP', 'TB_JS_MAX_MEN', 'tbBrowserReset', 'tbBrowserNeedsAllow', 'tbBrowserEnsure', 'tablebaseBrowserLocal']) + '\nthis.probe = tablebaseBrowserLocal;', c); }
    catch (e) { console.log('slice threw: ' + e.message); }
    // the ranking with a partial dtz list (most moves null, the immediate capture counted)
    const S = c.MephistoSyzygy;
    const ranked = S ? S.sortMovesLikeLichess([{uci: 'e6e7', category: 'win', dtz: null, zeroing: false},
                                               {uci: 'h1h3', category: 'win', dtz: 1, zeroing: false}]).map(m => m.uci) : [];
    // the panel's pick over each kind of answer
    const pc = vm.createContext({config: {tablebase: true, variant: 'chess'}, tablebase_data: null});
    try { vm.runInContext(decls(pj, ['TABLEBASE_VARIANTS', 'tablebase_enabled']) + decls(pj, ['tablebase_pick']), pc); }
    catch (e) { console.log('slice threw: ' + e.message); }
    const F = '8/8/8/8/8/8/R7/K6k w - - 0 1';
    const pick = (data) => { pc.tablebase_data = {fen: F, ...data}; try { return pc.tablebase_pick(F); } catch (e) { return 'threw ' + e.message; } };
    const mv = (uci, category, dtz, extra) => ({uci, category, dtz, ...extra});
    (async () => {
        let r = null;
        try { r = await c.probe(F); } catch (e) { r = 'threw ' + e.message; }
        ok('ANALYSISB-1: a folder with KRvK.rtbw and no .rtbz answers KRvK locally (it went to lichess)', r && r.category === 'win', r);
        ok('ANALYSISB-1: ...with no distance rather than a made-up one', r && r.dtz === null && r.moves?.every(m => m.dtz === null || m.dtz === 0), r && r.moves);
        ok('ANALYSISB-1: ...and every move keeps its verdict (rook moves win, the rook hung next to the king draws)',
           r && r.moves?.find(m => m.uci === 'a2a3')?.category === 'loss' && r.moves?.find(m => m.uci === 'a2h2')?.category === 'draw'
           && r.moves?.[0]?.category === 'loss', r && r.moves?.slice(0, 3));
        ok('ANALYSISB-1: a partial dtz list does not rank the one counted move (a hung rook, dtz 1) first', ranked[0] === 'e6e7', ranked);
        ok('ANALYSISB-1: a local win with no distance does not dictate the move (the engine plays)',
           pick({category: 'win', dtz: null, source: 'local', moves: [mv('a2a3', 'loss', null), mv('a2h2', 'draw', 0)]}) === null);
        ok('ANALYSISB-1: ...nor a local loss with no distance',
           pick({category: 'loss', dtz: null, source: 'local', moves: [mv('a1b1', 'win', null), mv('a1a2', 'win', 1)]}) === null);
        ok('ANALYSISB-1: a mate on the board and a drawn root are still played from the verdict alone',
           pick({category: 'win', dtz: null, source: 'local', moves: [mv('a2a8', 'loss', null, {checkmate: true}), mv('a2a3', 'loss', null)]}) === 'a2a8'
           && pick({category: 'draw', dtz: 0, source: 'local', moves: [mv('a1b1', 'draw', 0), mv('a1a2', 'win', null)]}) === 'a1b1');
        ok('ANALYSISB-1: full local answers and online answers pick moves[0] as before',
           pick({category: 'win', dtz: 13, source: 'local', moves: [mv('a1b1', 'loss', -12), mv('a2h2', 'draw', 0)]}) === 'a1b1'
           && pick({category: 'win', dtz: null, source: 'online', moves: [mv('a2a3', 'loss', null)]}) === 'a2a3');
    })();
}
// ---- audit 3.1.330 ANALYSISB-2: the in-browser prober never reads a 6-7 man table whole into the worker ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const c = vm.createContext({console: {log() {}, warn() {}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/syzygy.js', 'utf8'), c);
    // a folder holding a full 3-6 man set (every table present); stand-in tables (none in the repo),
    // every read counted
    const reads = [];
    c.MephistoSyzygy.Tablebase.prototype.addBuffer = function (file) {
        const k = file.slice(0, -5), t = {probeWdlTable: () => 0, probeDtzTable: () => [0, 1]};
        (file.endsWith('.rtbw') ? this.wdl : this.dtz)[k] = t;
        (file.endsWith('.rtbw') ? this.wdl : this.dtz)[c.MephistoSyzygy.normalizeTablename(k, true)] = t;
    };
    c.MephistoTbStore = {permission: async () => 'granted', readTable: async (f) => { reads.push(f); return new ArrayBuffer(8); },
        inventory: async () => ({tables: 510, men: {3: 5, 6: 365}, names: {has: () => true}})};
    try { vm.runInContext(decls(bg, ['tbJs', 'TB_JS_LOAD_CAP', 'TB_JS_MAX_MEN', 'tbBrowserReset', 'tbBrowserNeedsAllow', 'tbBrowserEnsure', 'tablebaseBrowserLocal']) + '\nthis.probe = tablebaseBrowserLocal;', c); }
    catch (e) { console.log('slice threw: ' + e.message); }
    (async () => {
        let six = 'unset';
        try { six = await c.probe('1rr5/8/8/8/8/8/RR6/K6k w - - 0 1'); } catch (e) { six = 'threw ' + e.message; }
        ok('ANALYSISB-2: a 6-man position over a folder holding 6-man tables is not probed in-browser', six === null, six);
        ok('ANALYSISB-2: ...and reads no table file into the worker', reads.length === 0, reads);
        let three = null;
        try { three = await c.probe('8/8/8/8/8/8/R7/K6k w - - 0 1'); } catch (e) { three = 'threw ' + e.message; }
        ok('ANALYSISB-2: a 3-5 man position over the same folder is still read and answered here', reads.includes('KRvK.rtbw') && three && three.category, {reads, three});
    })();
    // Settings must not claim the folder answers 6-7 man positions in-browser
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    ok('ANALYSISB-2: the folder status names the 6-7 man limit (in every status line that says in-browser)',
       (gj.match(/bigNote\(/g) || []).length === 2 && !!en['set.tb_big_online']);
}
// ---- a look at the local tablebase folder that failed (drive not mounted, no host yet) is made again a minute later ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const world = () => {
        const w = {T: 1e12, host: true, info: {error: 'folder not found'}, asked: []};
        const runtime = {lastError: null, sendNativeMessage: (app, m, cb) => {
            w.asked.push(m.cmd);
            runtime.lastError = w.host ? null : {message: 'Specified native messaging host not found.'};
            cb(!w.host ? undefined : m.cmd === 'ping' ? {ok: true} : m.cmd === 'tbinfo' ? w.info : {category: 'win', dtz: 3, moves: []});
            runtime.lastError = null;
        }};
        const c = vm.createContext({console: {warn() {}}, Date: {now: () => w.T}, chrome: {runtime}, storedJson: async () => '/Volumes/tables',
            tbBrowserReset() {}, tablebaseCache: new Map(), MephistoTbStore: {permission: async () => 'missing'}, MephistoI18n: {}});
        const changed = bg.slice(bg.indexOf('  if (msg.tbChanged) {'), bg.indexOf('\n  }\n', bg.indexOf('  if (msg.tbChanged) {')) + 5);
        vm.runInContext(bg.slice(bg.indexOf('const TB_HOST_APPS = '), bg.indexOf('// Borrow lichess\'s Gaviota')) + declSrc(bg, 'tbInfoForSettings')
            + '\nfunction changed(msg, sendResponse) {' + changed + '}', c);
        w.probe = async (fen) => { w.asked.length = 0; const r = await c.tablebaseLocal(fen); return `${r?.category || r} ${w.asked.join()}`; };
        w.check = () => c.tbInfoForSettings();
        w.changed = () => c.changed({tbChanged: true}, () => {});
        return w;
    };
    const F3 = '8/8/8/8/8/8/R7/K6k w - - 0 1', F5 = '8/8/8/8/8/6pp/R7/K6k w - - 0 1';
    const d = world(), drive = [await d.probe(F3)];
    d.info = {men: {3: 5, 4: 30}}; drive.push(await d.probe(F3)); d.T += 61000; drive.push(await d.probe(F3), await d.probe(F3));
    ok('TB-RETRY: a drive mounted after the first lookup is found a minute later, with no native start in between',
       drive.join('|') === 'null ping,tbinfo|null |win tbinfo,tbprobe|win tbprobe', drive);
    const more = [await d.probe(F5)]; d.info = {men: {5: 100}}; d.T += 61000; more.push(await d.probe(F5));
    d.info = {error: 'folder not found'}; d.T += 61000; more.push(await d.probe('8/8/8/8/8/5ppp/R7/K6k w - - 0 1'), await d.probe(F5));
    ok('TB-RETRY: ...tables with more pieces added later are found too, and a failed look keeps the count known before',
       more.join('|') === 'null |win tbinfo,tbprobe|null tbinfo|win tbprobe', more);
    const h = world(); h.host = false; h.info = {men: {3: 5}};
    const host = [await h.probe(F3)]; h.host = true; host.push(await h.probe(F3)); h.T += 61000; host.push(await h.probe(F3));
    ok('TB-RETRY: a native host installed after the first lookup is found a minute later', host.join('|') === 'null ping,ping|null |win ping,tbinfo,tbprobe', host);
    for (const how of ['check', 'changed']) {
        const w = world(); await w.probe(F3); w.info = {men: {3: 5}}; await w[how]();
        const got = await w.probe(F3);
        ok(`TB-RETRY: ...and at once after ${how === 'check' ? 'Settings, Check' : 'the folder changed in Settings'}`, /^win .*tbprobe$/.test(got), got);
    }
})().catch(e => { fails++; console.log('FAIL TB-RETRY checks threw: ' + (e && e.stack || e)); });
// ---- a local tablebase answer still asks lichess for what the files lack, and every text about it says so ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const asked = async (fen, dtz) => {
        const sent = [];
        const local = {category: 'win', dtz, moves: [{uci: 'a2a3', category: 'loss', dtz: dtz == null ? null : -dtz}]};
        const c = vm.createContext({console: {log() {}, warn() {}}, AbortSignal, AbortController, setTimeout, clearTimeout,
            tbBrowserNeedsAllow: false, tablebaseBrowserLocal: async () => local, tablebaseLocal: async () => null,
            lichess_blocked: async () => false, lichess_note_response: () => false, fetch: async (u) => { sent.push(u); return {ok: false, status: 404}; }});
        vm.runInContext(decls(bg, ['TABLEBASE_HOST', 'TABLEBASE_PATHS', 'tablebaseCache', 'TABLEBASE_CACHE_MAX', 'tbMergeOnlineDtm', 'tablebaseLookup', 'cacheAdd']) + '\nthis.ask = tablebaseLookup;', c);
        await c.ask({fen, variant: 'chess'});
        return sent.length;
    };
    const FIVE = '8/8/8/8/8/k7/8/KQ2n1n1 w - - 0 1', SIX = '8/8/8/8/8/k7/8/KQ1rn1n1 w - - 0 1';
    const got = [await asked(FIVE, 5), await asked(SIX, 5), await asked(SIX, null)];
    ok('TB-ONLINE: a position the local files answer still goes to lichess at 5 men or fewer, and above that only without DTZ', got.join() === '1,0,1', got);
    // every language names lichess for the lookup AND for this request; the old texts promised that nothing left the machine
    const bad = [];
    for (const f of fs.readdirSync(ROOT + '/src/i18n/locales')) {
        const loc = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'));
        for (const k of ['set.tip.tb_local', 'set.tip.with_7_or_fewer_pieces', 'panel.tip.with_7_or_fewer_pieces']) {
            if ((loc[k].match(/lichess/g) || []).length < 2 || !/5/.test(loc[k])) bad.push(f + ' ' + k);
        }
        if (!/DTZ/.test(loc['set.tip.with_7_or_fewer_pieces'])) bad.push(f + ' DTZ');
    }
    ok('TB-ONLINE: ...and the three tablebase tooltips say so in every language', bad.length === 0, bad);
})();
// ---- audit 3.1.330 CONTEXT-3: a chosen tablebase folder the worker cannot read is named, not skipped in silence ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const pj = panelSource();
    const F = '8/8/8/8/8/8/R7/K6k w - - 0 1';
    let perm = 'prompt', online = true;
    const c = vm.createContext({console: {log() {}, warn() {}}, AbortController, setTimeout, clearTimeout,
        tablebaseLocal: async () => null, tbMergeOnlineDtm: async () => {}, lichess_blocked: () => false, lichess_note_response: () => {},
        fetch: async () => { if (!online) throw new Error('offline'); return {ok: true, status: 200, json: async () => ({category: 'win', dtz: 13, moves: [{uci: 'a1b1', category: 'loss', dtz: -12}]})}; },
        MephistoTbStore: {permission: async () => perm, inventory: async () => ({tables: 0, men: {}, names: new Set()}), readTable: async () => new ArrayBuffer(8)}});
    c.self = c;
    try { vm.runInContext(decls(bg, ['TABLEBASE_HOST', 'TABLEBASE_PATHS', 'tablebaseCache', 'TABLEBASE_CACHE_MAX', 'tbJs', 'TB_JS_LOAD_CAP', 'TB_JS_MAX_MEN', 'tbBrowserReset', 'tbBrowserNeedsAllow', 'tbBrowserEnsure', 'tablebaseBrowserLocal']) + decls(bg, ['tablebaseLookup', 'cacheAdd'])
        + '\nthis.lookup = tablebaseLookup; this.clear = () => tablebaseCache.clear();', c); } catch (e) { console.log('slice threw: ' + e.message); }
    // the panel's verdict line
    const pc = vm.createContext({our_side: () => 'white', last_eval: {fen: F}, tablebase_data: null});
    try { vm.runInContext(decls(pj, ['TB_FLIP', 'tablebase_category_for_us', 'tablebase_label']), pc); } catch (e) { console.log('slice threw: ' + e.message); }
    const label = (res) => { pc.tablebase_data = {fen: F, ...res}; try { return pc.tablebase_label(); } catch (e) { return 'threw ' + e.message; } };
    (async () => {
        const get = async () => { try { c.clear(); return await c.lookup({fen: F, variant: 'chess'}); } catch (e) { return {threw: e.message}; } };
        const lapsed = await get();
        ok('CONTEXT-3: a folder whose grant reads "prompt" in the worker marks the online answer', lapsed.localNeedsAllow === true && lapsed.category === 'win', lapsed);
        ok('CONTEXT-3: ...and the panel says the folder needs Re-allow instead of nothing', /needs Re-allow in Settings/.test(label(lapsed)), label(lapsed));
        online = false;
        const off = await get();
        ok('CONTEXT-3: offline, the failed lookup carries the mark too', off.error && off.localNeedsAllow === true, off);
        online = true; perm = 'missing';
        const none = await get();
        ok('CONTEXT-3: with no folder chosen the online answer is unmarked, as before', none.category === 'win' && !('localNeedsAllow' in none) && !/Re-allow/.test(label(none)), none);
        ok('CONTEXT-3: a local answer still reads "(local)"', /\(local\)$/.test(label({category: 'win', dtz: 13, source: 'local'})));
    })();
}
// ---- audit 3.1.330 SYSB-1: Roll Back / Finish are not offered over a folder that moved on (a hand install of the full zip) ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    // An in-memory FileSystemDirectoryHandle: enough of the API for the updater's read/write/remove.
    const mkdir = () => {
        const kids = new Map();
        const d = {kind: 'directory', kids,
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); },
            queryPermission: async () => 'granted', requestPermission: async () => 'granted', name: 'Mephisto'};
        return d;
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    const load = (root) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: ((r) => { try { return JSON.parse(new TextDecoder().decode(r.kids.get('manifest.json').bytes)).version; } catch (e) { return '1.0.0'; } })(root)}), sendMessage: (m, cb) => cb({latest: '9.9.9', newer: false})},
                     permissions: {contains: async () => true}, storage: {local: {get: async () => ({auto_update: true}), set: async () => {}}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return vm.runInContext('MephistoUpdater', c);
    };
    const GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v) => JSON.stringify({name: 'Mephisto Chess Extension', version: v});
    // A one-click A -> B left a backup of A (and, interrupted, a staging of B); glue g1 on both.
    const folder = async ({now, glueNow, to, from}) => {
        const root = mkdir();
        await put(root, 'manifest.json', man(now)); await put(root, GLUE, glueNow + '\n'); await put(root, 'src/a.js', 'NEW');
        await put(root, '.mephisto-backup/manifest.json', JSON.stringify(Object.assign({version: '3.1.330', saved: ['src/a.js', GLUE], added: []}, to ? {to} : {})));
        await put(root, '.mephisto-backup/3.1.330/src/a.js', 'OLD'); await put(root, '.mephisto-backup/3.1.330/' + GLUE, 'g1\n');
        await put(root, '.mephisto-staging/manifest.json', man('3.1.331')); await put(root, '.mephisto-staging/' + GLUE, 'g1\n'); await put(root, '.mephisto-staging/src/a.js', 'B');
        await put(root, '.mephisto-staging/.mephisto-staged.json', JSON.stringify(Object.assign({version: '3.1.331', paths: ['manifest.json', GLUE, 'src/a.js']}, from ? {from} : {})));
        return root;
    };
    const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
    // the legitimate states: the update went in (B), or it stopped mid-write (the manifest still says A)
    for (const now of ['3.1.331', '3.1.330']) {
        const r = await folder({now, glueNow: 'g1', to: '3.1.331', from: '3.1.330'}), U = load(r);
        ok(`SYSB-1: with the folder at v${now} (the update, or an interrupted one) Roll Back and Finish are still offered`,
           (await U.rollbackInfo())?.version === '3.1.330' && (await U.pendingInstall())?.version === '3.1.331');
    }
    // the hand install of a full zip C that changed the glue: both are stale
    {
        const r = await folder({now: '3.1.332', glueNow: 'g2', to: '3.1.331', from: '3.1.330'}), U = load(r);
        ok('SYSB-1: after a hand install of v3.1.332 Roll Back and Finish Interrupted Update are not offered', (await U.rollbackInfo()) === null && (await U.pendingInstall()) === null);
        const e = await caught(U.rollback());
        ok('SYSB-1: ...and a Roll Back pressed anyway is refused (MPH-U12) with nothing written: the new code and its glue id stay',
           e && e.code === 'MPH-U12' && (await get(r, 'src/a.js')) === 'NEW' && (await get(r, GLUE)).trim() === 'g2', [e && e.code, e && e.message]);
        const f = await caught(U.finishStaged());
        ok('SYSB-1: ...a Finish pressed anyway is MPH-U14, writes nothing, and drops the stale staging',
           f && f.code === 'MPH-U14' && (await get(r, 'src/a.js')) === 'NEW' && !r.kids.has('.mephisto-staging'), [f && f.code, f && f.message]);
    }
    {
        const r = await folder({now: '3.1.332', glueNow: 'g2', to: '3.1.331', from: '3.1.330'}), U = load(r);
        const res = await U.install();
        ok('SYSB-1: Install over a stale staging drops it and runs a normal update check instead of finishing old code over the new glue',
           res && res.already === true && (await get(r, 'src/a.js')) === 'NEW' && !r.kids.has('.mephisto-staging'), res);
    }
    // the same, with a backup and marker written before `to`/`from` existed: the glue check alone catches it
    {
        const r = await folder({now: '3.1.332', glueNow: 'g2'}), U = load(r);
        ok('SYSB-1: an older backup and marker (no to/from) are judged by the glue id: g1 under g2 is not offered',
           (await U.rollbackInfo()) === null && (await U.pendingInstall()) === null);
    }
    {
        const r = await folder({now: '3.1.332', glueNow: 'g1'}), U = load(r);
        ok('SYSB-1: ...and an older marker for a version below the installed one is not offered either', (await U.pendingInstall()) === null);
    }
    // same glue, hand-installed v3.1.332: the recorded versions catch it
    {
        const r = await folder({now: '3.1.332', glueNow: 'g1', to: '3.1.331', from: '3.1.330'}), U = load(r);
        ok('SYSB-1: a hand install with the same glue is caught by the recorded versions', (await U.rollbackInfo()) === null && (await U.pendingInstall()) === null);
    }
    ok('SYSB-1: install() records the version it installs over (marker `from`, backup `to`)',
       /JSON\.stringify\(\{version: rel\.latest, from: installed\.version, paths:/.test(upSrc) && /backupCurrent\(dir, installed\.version, files\.map\(f => f\.path\), onStatus, rel\.latest\)/.test(upSrc)
       && /backupCurrent\(dir, version, paths, onStatus, to\) \{[\s\S]{0,150}?\{version, to, saved: \[\], added: \[\],/.test(upSrc)
       && /JSON\.stringify\(\{\.\.\.m, to, saved, added\}/.test(upSrc));
})().catch(e => { fails++; console.log('FAIL SYSB-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 SYSB-2: a staged update with a missing file is dropped, so Install downloads again (and keeps the good backup) ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    // An in-memory FileSystemDirectoryHandle: enough of the API for the updater's read/write/remove.
    const mkdir = () => {
        const kids = new Map();
        const d = {kind: 'directory', kids,
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); },
            queryPermission: async () => 'granted', requestPermission: async () => 'granted', name: 'Mephisto'};
        return d;
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    const load = (root, rel, zip, over = {}) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, AbortController, indexedDB, DecompressionStream,
            setTimeout: over.setTimeout || setTimeout, clearTimeout: over.clearTimeout || clearTimeout, fetch: over.fetch || (async () => ({ok: true, status: 200, headers: {get: () => String(zip.byteLength)}, body: new Blob([zip]).stream()})),
            chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: ((r) => { try { return JSON.parse(new TextDecoder().decode(r.kids.get('manifest.json').bytes)).version; } catch (e) { return '1.0.0'; } })(root)}), sendMessage: (m, cb) => cb(rel || {latest: '9.9.9', newer: false})},
                     permissions: {contains: async () => true}, storage: {local: {get: async () => ({auto_update: true}), set: async () => {}}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return vm.runInContext('MephistoUpdater', c);
    };
    const GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v) => JSON.stringify({name: 'Mephisto Chess Extension', version: v});
    // A stored (method 0) zip, the shape readZip reads: local headers, central directory, end record.
    const zipOf = (entries) => {
        const parts = [], cds = []; let off = 0;
        for (const [name, text] of entries) {
            const n = enc(name), d = enc(text), lh = new DataView(new ArrayBuffer(30));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, d.length, true); lh.setUint32(22, d.length, true); lh.setUint16(26, n.length, true);
            const cd = new DataView(new ArrayBuffer(46));
            cd.setUint32(0, 0x02014b50, true); cd.setUint32(20, d.length, true); cd.setUint32(24, d.length, true); cd.setUint16(28, n.length, true); cd.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), n, d); cds.push(new Uint8Array(cd.buffer), n); off += 30 + n.length + d.length;
        }
        const cdLen = cds.reduce((a, b) => a + b.length, 0), end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, cdLen, true); end.setUint32(16, off, true);
        const all = [...parts, ...cds, new Uint8Array(end.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
    const V = '3.1.331', P = `Mephisto-${V}/`;
    const zip = zipOf([[P + 'manifest.json', man(V)], [P + 'src/popup/popup.js', 'x'], [P + 'src/scripts/content-script.js', 'x'], [P + 'lib/chess.js', 'x'],
                       [P + GLUE, 'g1\n'], [P + 'src/a.js', 'B']]);
    // v3.1.330 -> v3.1.331 was cut off while putting files in place: src/a.js is already the new one,
    // the manifest (written last) still says 3.1.330, the backup holds the real 3.1.330. Then a staged
    // file went missing.
    const r = mkdir();
    await put(r, 'manifest.json', man('3.1.330')); await put(r, GLUE, 'g1\n'); await put(r, 'src/a.js', 'B');
    await put(r, '.mephisto-backup/manifest.json', JSON.stringify({version: '3.1.330', to: V, saved: ['src/a.js', GLUE], added: []}));
    await put(r, '.mephisto-backup/3.1.330/src/a.js', 'OLD'); await put(r, '.mephisto-backup/3.1.330/' + GLUE, 'g1\n');
    await put(r, '.mephisto-staging/manifest.json', man(V)); await put(r, '.mephisto-staging/' + GLUE, 'g1\n');
    await put(r, '.mephisto-staging/.mephisto-staged.json', JSON.stringify({version: V, from: '3.1.330', paths: ['manifest.json', GLUE, 'src/a.js']}));
    const U = load(r, {latest: V, newer: true, asset: 'https://example.invalid/u.zip'}, zip);
    const e1 = await caught(U.finishStaged());
    ok('SYSB-2: finishing a staging that lost a file is MPH-U15 and drops the staging', e1 && e1.code === 'MPH-U15' && !r.kids.has('.mephisto-staging'), [e1 && e1.code, e1 && e1.message]);
    const e2 = await caught(U.install());
    ok('SYSB-2: ...so Install Update then downloads and installs, as the message says', (await get(r, 'manifest.json')) === man(V) && (await get(r, 'src/a.js')) === 'B', e2 && (e2.code || e2.message));
    ok('SYSB-2: ...and keeps the backup the cut-off run took, the real v3.1.330, instead of backing up the half-written folder',
       (await get(r, '.mephisto-backup/3.1.330/src/a.js')) === 'OLD', await get(r, '.mephisto-backup/3.1.330/src/a.js'));
    await U.rollback();
    ok('SYSB-2: ...so Roll Back still restores the old code', (await get(r, 'src/a.js')) === 'OLD');
    // audit 3.1.347 GAP-04: a download that never comes, breaks off or goes silent ends with a code; nothing is written
    const old = async () => { const d = mkdir(); await put(d, 'manifest.json', man('3.1.330')); await put(d, GLUE, 'g1\n'); await put(d, 'src/a.js', 'OLD'); return d; };
    const rel = {latest: V, newer: true, asset: 'https://example.invalid/u.zip'}, bytes = new Uint8Array(zip);
    // the 30 s limits are held here and fired by hand; one chunk of the archive per read, then `after`
    const net = async (after, {silent = false, big = 0, declared = null} = {}) => {
        const d = await old(), limits = new Set(); let armed = 0, read = 0;
        const over = {
            setTimeout: (f, ms) => { if (ms !== 30000) return setTimeout(f, ms); armed++; const t = {f}; limits.add(t); return t; },
            clearTimeout: (t) => { limits.delete(t); },
            fetch: (u, {signal} = {}) => {
                const cut = () => new Promise((_, no) => signal?.addEventListener('abort', () => no(new Error('aborted'))));
                if (silent) return cut();
                if (after === 'offline') return Promise.reject(new TypeError('Failed to fetch'));
                return Promise.resolve({ok: true, status: 200, headers: {get: () => declared}, arrayBuffer: () => cut(), body: {getReader: () => ({read: async () => {
                    if (big) return read++ < 500 ? {done: false, value: {byteLength: big}} : {done: true};   // ends, or a lost limit would read for ever
                    if (read < (after === 'end' ? bytes.length : 200)) return {done: false, value: bytes.slice(read, read += 100)};
                    if (after === 'end') return {done: true};
                    if (after === 'broken') throw new TypeError('network error');
                    return cut();
                }})}});
            }};
        const p = caught(load(d, rel, zip, over).install());
        for (let i = 0; i < 40 && !(limits.size && (silent || read >= 200)); i++) await new Promise(res => setTimeout(res, 5));
        if (after !== 'end') { await new Promise(res => setTimeout(res, 20)); for (const t of [...limits]) t.f(); }
        const e = await Promise.race([p, new Promise(res => setTimeout(() => res({code: 'still waiting'}), 3000))]);
        return {code: e && (e.code || e.message), a: await get(d, 'src/a.js'), staged: d.kids.has('.mephisto-staging'), armed, read, left: limits.size};
    };
    const same = (r) => r.a === 'OLD' && !r.staged && r.left === 0;
    const offline = await net('offline'), broken = await net('broken'), mute = await net('', {silent: true}), stalled = await net('silence'), slow = await net('end'), huge = await net('', {big: 1e12});
    ok('GAP-04 (3.1.347): an update with no connection says so with a code, not "Failed to fetch"', offline.code === 'MPH-U06' && same(offline), offline);
    ok('GAP-04 (3.1.347): ...and so does a download that breaks off', broken.code === 'MPH-U06' && same(broken), broken);
    ok('GAP-04 (3.1.347): a connection silent for 30 s ends the update, before the answer and in the middle of it',
       mute.code === 'MPH-U06' && same(mute) && stalled.code === 'MPH-U06' && same(stalled), [mute, stalled]);
    ok('GAP-04 (3.1.347): the answer and every chunk start the 30 s again, so a slow download is not cut', slow.code === null && slow.a === 'B' && slow.left === 0 && slow.armed === 2 + Math.ceil(bytes.length / 100), slow);
    ok('GAP-04 (3.1.347): a body past the size limit is refused while it arrives', huge.code === 'MPH-U09' && same(huge), huge);
    const [over, under] = [await net('end', {declared: String(64 * 1024 * 1024 + 1)}), await net('end', {declared: String(64 * 1024 * 1024)})];
    ok('GAP-11 (3.1.347): an archive announced over 64 MB is refused before any of it is read, one of 64 MB is not', over.code === 'MPH-U09' && over.read === 0 && same(over) && under.code === null, [over, under]);
})().catch(e => { fails++; console.log('FAIL SYSB-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 NATIVEB-2: an update checks the glue FILES are on disk, not only the stamped glue id ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    // An in-memory FileSystemDirectoryHandle: enough of the API for the updater's read/write/remove.
    const mkdir = () => {
        const kids = new Map();
        const d = {kind: 'directory', kids,
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); },
            queryPermission: async () => 'granted', requestPermission: async () => 'granted', name: 'Mephisto'};
        return d;
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    const load = (root, rel, zip) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB, DecompressionStream,
            fetch: async () => ({ok: true, status: 200, headers: {get: () => String(zip.byteLength)}, body: new Blob([zip]).stream()}),
            chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: ((r) => { try { return JSON.parse(new TextDecoder().decode(r.kids.get('manifest.json').bytes)).version; } catch (e) { return '1.0.0'; } })(root)}), sendMessage: (m, cb) => cb(rel || {latest: '9.9.9', newer: false})},
                     permissions: {contains: async () => true}, storage: {local: {get: async () => ({auto_update: true}), set: async () => {}}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return vm.runInContext('MephistoUpdater', c);
    };
    const GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v) => JSON.stringify({name: 'Mephisto Chess Extension', version: v});
    // A stored (method 0) zip, the shape readZip reads: local headers, central directory, end record.
    const zipOf = (entries) => {
        const parts = [], cds = []; let off = 0;
        for (const [name, text] of entries) {
            const n = enc(name), d = enc(text), lh = new DataView(new ArrayBuffer(30));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, d.length, true); lh.setUint32(22, d.length, true); lh.setUint16(26, n.length, true);
            const cd = new DataView(new ArrayBuffer(46));
            cd.setUint32(0, 0x02014b50, true); cd.setUint32(20, d.length, true); cd.setUint32(24, d.length, true); cd.setUint16(28, n.length, true); cd.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), n, d); cds.push(new Uint8Array(cd.buffer), n); off += 30 + n.length + d.length;
        }
        const cdLen = cds.reduce((a, b) => a + b.length, 0), end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, cdLen, true); end.setUint32(16, off, true);
        const all = [...parts, ...cds, new Uint8Array(end.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
    const V = '3.1.331', P = `Mephisto-${V}/`, LIST = 'src/offscreen/engine-glue-files.txt';
    const glue = ['lib/engine/stockfish-19/sf_19.js', 'lib/engine/fairy-stockfish-14-large/fsf_14_large.wasm'];
    const zip = zipOf([[P + 'manifest.json', man(V)], [P + 'src/popup/popup.js', 'x'], [P + 'src/scripts/content-script.js', 'x'], [P + 'lib/chess.js', 'x'],
                       [P + GLUE, 'g1\n'], [P + LIST, glue.join('\n') + '\n'], [P + 'src/a.js', 'B']]);
    const install = async ({id, have}) => {
        const r = mkdir();
        await put(r, 'manifest.json', man('3.1.330')); await put(r, 'src/a.js', 'A');
        if (id) await put(r, GLUE, id + '\n');
        for (const p of have) await put(r, p, 'glue');
        const U = load(r, {latest: V, newer: true, asset: 'https://example.invalid/u.zip'}, zip);
        return {r, e: await caught(U.install()), U};
    };
    // a 3.1.315-era install, updated in place: the id was stamped to the current one, the large Fairy glue never arrived
    const a = await install({id: 'g1', have: [glue[0]]});
    ok('NATIVEB-2: an install whose glue id matches but which lacks a listed glue file is refused with MPH-U16, naming the file',
       a.e && a.e.code === 'MPH-U16' && /fsf_14_large\.wasm/.test(a.e.message), a.e && a.e.message);
    ok('NATIVEB-2: ...before anything is staged, backed up or written', !a.r.kids.has('.mephisto-staging') && !a.r.kids.has('.mephisto-backup') && (await get(a.r, 'src/a.js')) === 'A');
    const b = await install({id: null, have: [glue[0]]});
    ok('NATIVEB-2: ...and so is one with no glue id at all (pre-3.1.330), which the id check lets through', b.e && b.e.code === 'MPH-U16', b.e && b.e.message);
    const c = await install({id: 'g1', have: glue});
    ok('NATIVEB-2: with every listed glue file present the update installs', c.e === null && (await get(c.r, 'src/a.js')) === 'B', c.e && c.e.message);
    // the list that ships is the tree's own glue: lib/engine + lib/ort, nets and dotfiles left out
    const walk = (d) => fs.readdirSync(ROOT + '/' + d, {withFileTypes: true}).filter(x => !x.name.startsWith('.'))
        .flatMap(x => x.isDirectory() ? walk(d + '/' + x.name) : [d + '/' + x.name]);
    const disk = [...walk('lib/engine'), ...walk('lib/ort')].filter(p => !/\.(nnue|onnx)(\.part[0-9]+)?$/.test(p)).sort();
    const shipped = fs.readFileSync(ROOT + '/' + LIST, 'utf8').split('\n').filter(Boolean).sort();
    ok('NATIVEB-2: engine-glue-files.txt lists exactly the glue files on disk', JSON.stringify(disk) === JSON.stringify(shipped),
       {missing: disk.filter(p => !shipped.includes(p)), extra: shipped.filter(p => !disk.includes(p))});
    const rz = fs.readFileSync(ROOT + '/tools/release/release-zips.sh', 'utf8');
    ok('NATIVEB-2: the release script stops on a stale list and checks both zips carry it',
       /GLUE_LIST=src\/offscreen\/engine-glue-files\.txt/.test(rz) && /\[ "\$\(git show "\$REF:\$GLUE_LIST" 2>\/dev\/null\)" = "\$GLUE_PATHS" \]/.test(rz)
       && /GLUE_PATHS="\$\(git ls-tree -r --name-only "\$REF" -- lib\/engine lib\/ort/.test(rz) && /need=\([^)]*"\$GLUE_LIST"/.test(rz));
    ok('NATIVEB-2: install() probes the files right after the id check', /checkGlue\(await readFileAt\(dir, GLUE\), files\);\s*await checkGlueFiles\(dir, files\);/.test(upSrc));
})().catch(e => { fails++; console.log('FAIL NATIVEB-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 SYSB-3: the bundled-asset check probes every listed glue file, so an update zip extracted over old glue is noticed ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const bundled = decls(bsrc, ['bundledAssets', 'checkBundledAssets']);
    const LIST = 'src/offscreen/engine-glue-files.txt';
    const listed = fs.readFileSync(ROOT + '/' + LIST, 'utf8');
    const run = async (disk) => {
        const c = vm.createContext({console: {warn() {}, log() {}}, Promise, Set,
            chrome: {runtime: {getURL: (p) => 'ext:/' + p}},
            fetch: async (u) => { const p = u.slice(5); const has = disk.has(p);
                return {ok: has, status: has ? 200 : 404, text: async () => p === LIST ? listed : '', body: {cancel: async () => {}}}; }});
        vm.runInContext(bundled, c);
        return vm.runInContext('checkBundledAssets()', c);
    };
    const all = new Set([LIST, 'lib/engine/maia/lc0_policy_index.json', 'lib/ort/ort.wasm.bundle.min.mjs', ...listed.split('\n').filter(Boolean)]);
    const full = await run(all);
    ok('SYSB-3: a complete install passes the bundled-asset check', full.ok === true && full.missing.length === 0, full);
    // an install from before 3.1.316 with the 3.1.330 update zip extracted over it by hand: no large Fairy glue
    const old = new Set([...all].filter(p => !p.startsWith('lib/engine/fairy-stockfish-14-large/')));
    const r = await run(old);
    ok('SYSB-3: an update zip extracted over glue that lacks a file this build lists is reported as missing engines (the panel says get the full zip)',
       r.ok === false && r.missing.length === 2 && r.missing.every(p => p.startsWith('lib/engine/fairy-stockfish-14-large/')), r);
    const none = await run(new Set([...all].filter(p => p !== LIST)));
    ok('SYSB-3: a tree without the list still runs the two original probes', none.ok === true, none);
    const readme = fs.readFileSync(ROOT + '/README.md', 'utf8');
    ok('SYSB-3: the README archive table says when the update zip is the wrong one',
       /`mephisto-<version>-update\.zip` \|[^\n]*skipped a release whose notes say it needs the full zip[^\n]*use the full zip then/.test(readme));
})().catch(e => { fails++; console.log('FAIL SYSB-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 SYSB-4: MPH-U09 and the Settings note describe the ~12 MB slim full zip, not a 585 MB one ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const enc = (s) => new TextEncoder().encode(s);
    // A stored (method 0) zip, the shape readZip reads: local headers, central directory, end record.
    const zipOf = (entries) => {
        const parts = [], cds = []; let off = 0;
        for (const [name, text] of entries) {
            const n = enc(name), d = enc(text), lh = new DataView(new ArrayBuffer(30));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, d.length, true); lh.setUint32(22, d.length, true); lh.setUint16(26, n.length, true);
            const cd = new DataView(new ArrayBuffer(46));
            cd.setUint32(0, 0x02014b50, true); cd.setUint32(20, d.length, true); cd.setUint32(24, d.length, true); cd.setUint16(28, n.length, true); cd.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), n, d); cds.push(new Uint8Array(cd.buffer), n); off += 30 + n.length + d.length;
        }
        const cdLen = cds.reduce((a, b) => a + b.length, 0), end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, cdLen, true); end.setUint32(16, off, true);
        const all = [...parts, ...cds, new Uint8Array(end.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise,
        chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: '1.0.0'})}, storage: {local: {get: async () => ({}), set: async () => {}}}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
    vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
    const U = vm.runInContext('MephistoUpdater', c);
    const P = 'Mephisto-1.0.0/';
    const full = zipOf([[P + 'manifest.json', JSON.stringify({version: '1.0.0'})], [P + 'src/popup/popup.js', 'x'], [P + 'src/scripts/content-script.js', 'x'],
                        [P + 'lib/chess.js', 'x'], [P + 'lib/engine/stockfish-19/sf_19.js', 'x']]);
    let e = null; try { await U._readUpdateArchive(full, '1.0.0'); } catch (x) { e = x; }
    ok('SYSB-4: a small full archive (it holds lib/engine) passes the size cap and is refused on its contents with MPH-U09', full.byteLength < 64 * 1024 * 1024 && e && e.code === 'MPH-U09', e && e.message);
    const readme = fs.readFileSync(ROOT + '/README.md', 'utf8'), row = (readme.match(/^\| `MPH-U09` \|.*$/m) || [''])[0];
    ok('SYSB-4: the README MPH-U09 row names the full archive by its lib/engine, not a 585 MB size, and says it is refused before anything is written',
       /lib\/engine/.test(row) && !/585/.test(row) && /before anything is written/.test(row), row);
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => {
        const v = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))['set.note.updates'] || '';
        return /585/.test(v) || !/<b>7 (MB|Mo|МБ)<\/b>/.test(v); });
    ok('SYSB-4: no locale\'s Updates note compares the download with 585 MB any more; each says about 7 MB', bad.length === 0, bad);
    ok('SYSB-4: ...nor does the page\'s own fallback text', !/585/.test(fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8')));
})().catch(e => { fails++; console.log('FAIL SYSB-4 checks threw: ' + (e && e.stack || e)); });
// ---- L7 (audit 3.1.330 follow-up): after Chrome refuses the warm attach once, a page's later moves do not attach again for it ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const s = b.indexOf('  if (msg.cdpWarm) {'), e = b.indexOf('\n  }\n', s) + 4;
    if (s < 0) { fails++; console.log('FAIL L7: could not slice the cdpWarm handler'); return; }
    const asker = decls(b, ['askerTabId']);
    const c = vm.createContext({tries: 0, refuse: true, Promise, Error});
    vm.runInContext(`const chrome = {runtime: {id: 'x'}}; const attached = new Set(), cdpInputTabs = new Set(), warmRefused = new Map();
        ${asker}
        function cdpAttach(t) { tries++; if (!refuse) { attached.add(t); return Promise.resolve(); }
            const err = new Error('Cannot access a chrome-extension:// URL of different extension'); err.attachRefused = true; return Promise.reject(err); }
        function onWarm(msg, sender, sendResponse) {\n${b.slice(s, e)}}`, c);
    const warm = (doc) => new Promise(r => { if (vm.runInContext('onWarm', c)({cdpWarm: true}, {tab: {id: 5}, documentId: doc}, r) !== true) {} });
    const a1 = await warm('D1'), a2 = await warm('D1'), a3 = await warm('D1');
    ok('L7: the first refusal is answered as refused, and the same page\'s next warms skip the attach',
       a1.refused === true && a2.skipped && a3.skipped && c.tries === 1, [a1, a2, a3, c.tries]);
    const n1 = await warm('D2');
    ok('...a new document (a navigation) tries again', n1.refused === true && c.tries === 2, [n1, c.tries]);
    c.refuse = false; vm.runInContext('attached.add(5)', c);   // the click path's attach went through since
    const s1 = await warm('D2'), s2 = await warm('D2');
    ok('...and once an attach has succeeded the warm runs again and the refusal is forgotten',
       s1.ok === true && s2.ok === true && vm.runInContext('warmRefused.size', c) === 0, [s1, s2]);
    c.refuse = true;
    const tb = (doc) => new Promise(r => vm.runInContext('onWarm', c)({cdpWarm: true, tabId: 9, docId: doc}, {id: 'x', url: 'chrome-extension://x/src/popup/popup.html'}, r));
    const t1 = await tb('T'), t2 = await tb('T'), t3 = await tb('U');
    ok('...the toolbar popup\'s warm (no sender tab) keys on the docId it forwards', t1.refused && t2.skipped && t3.refused, [t1, t2, t3]);
})();
// ---- L8 (audit 3.1.330 follow-up): a player with no public games is an answer, a failed fetch an error ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const ps = panelSource();
    const w = vm.createContext({list: null, archiveFetch: async (u) => w.list === 'down' ? {ok: false, status: 503} : {ok: true, json: async () => w.list},
        lichess_blocked: () => false, lichess_note_response() {}, encodeURIComponent, Promise, Error, Math, Map, Date, String, Array});
    vm.runInContext(decls(bg, ['capMap', 'OPP_PREP_TTL_MS', 'OPP_PREP_MAX_GAMES', 'OPP_PREP_CACHE_MAX', 'oppPrepCache', 'splitPgnGames']) + decls(bg, ['fetchArchivePgn', 'oppPrepLookup', 'archiveGamesLookup', 'PLAYER_BOOK_MAX_GAMES', 'PLAYER_BOOK_TTL_MS', 'PLAYER_BOOK_CACHE_MAX', 'playerBookCache', 'playerBookLookup']), w);
    const ask = (fn, list) => { w.list = list; return vm.runInContext(`${fn}({site: 'chesscom', username: 'Nobody'})`, w); };
    // the panel's Player Book, answered from `ans`
    const p = vm.createContext({Date, console: {log() {}, warn() {}}, JSON, Object, Map, config: {player_book: true, player_book_user: 'lichess:Nobody'},
        detected_prefix: 'li', ans: null, asked: 0, STORE: {}, update_best_move() {}, build_moves_book: () => ({book: new Map(), used: 0}),
        chrome: {runtime: {lastError: undefined, sendMessage: (m, cb) => { p.asked++; cb(p.ans); }}}});
    vm.runInContext('var MephistoConfig = {get: (k) => STORE[k] ?? null, set: (k, v) => { STORE[k] = v; }};'
        + decls(ps, ['LOOKUP_RETRY_MS', 'opp_prep_failed', 'lookup_cooling']) + decls(ps, ['PLAYER_BOOK_MAX_PLY', 'PLAYER_BOOK_MIN', 'player_book', 'player_book_for', 'player_book_games', 'player_book_failed', 'PLAYER_BOOK_USER_RE', 'parse_player_book_user', 'PLAYER_BOOK_TTL_MS', 'PLAYER_BOOK_CACHE_KEY', 'PLAYER_BOOK_CACHE_MAX', 'player_book_cache_read', 'player_book_cache_write', 'maybe_player_book']), p);
    (async () => {
        const none = await ask('oppPrepLookup', {archives: []});
        ok('L8: Opponent Prep answers a player with no public games with an empty list, not an error', Array.isArray(none.games) && none.games.length === 0 && !none.error, none);
        const nb = await ask('playerBookLookup', {archives: []});
        ok('...and so does the Player Book', Array.isArray(nb.games) && nb.games.length === 0 && !nb.error, nb);
        const down = await ask('playerBookLookup', 'down');
        ok('...while an archive list that did not come back is still an error', !!down.error && !down.games, down);
        p.ans = {games: []};
        vm.runInContext('maybe_player_book(); maybe_player_book();', p);
        ok('L8: the panel latches "no games" (asked once) and does not write an empty book to storage for a week',
           p.asked === 1 && !('player_book_cache' in p.STORE), {asked: p.asked, store: Object.keys(p.STORE)});
    })();
}
// ---- L29 (audit 3.1.330 follow-up): a corrupt staging marker is a coded error and is dropped, never a bare SyntaxError ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => new TextDecoder().decode(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const load = (root) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: ((r) => { try { return JSON.parse(new TextDecoder().decode(r.kids.get('manifest.json').bytes)).version; } catch (e) { return '1.0.0'; } })(root)}), sendMessage: (m, cb) => cb({latest: '3.1.330', newer: false})},
                     permissions: {contains: async () => true}, storage: {local: {get: async () => ({auto_update: true}), set: async () => {}}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return vm.runInContext('MephistoUpdater', c);
    };
    const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
    const folder = async (marker) => {
        const r = mkdir();
        await put(r, 'manifest.json', JSON.stringify({name: 'Mephisto Chess Extension', version: '3.1.330'}));
        await put(r, '.mephisto-staging/.mephisto-staged.json', marker);
        return r;
    };
    const r1 = await folder('{"version":"3.1.331","paths":["manif');   // cut off mid-write
    const e1 = await caught(load(r1).finishStaged());
    ok('L29: finishing a staging whose marker is corrupt is a coded MPH-U.. error, not a SyntaxError',
       !!e1 && /^MPH-U1[45]$/.test(e1.code || '') && !r1.kids.has('.mephisto-staging'), [e1 && e1.code, e1 && e1.name, e1 && e1.message]);
    const r2 = await folder('null');
    const e2 = await caught(load(r2).install());
    ok('...and Install over a marker that parses to null drops it and carries on instead of a TypeError',
       !e2 && !r2.kids.has('.mephisto-staging'), e2 && [e2.code, e2.name, e2.message]);
})().catch(e => { fails++; console.log('FAIL L29 checks threw: ' + (e && e.stack || e)); });
// ---- L28 (audit 3.1.330 follow-up): a "Latest" release whose tag is no version is ignored by the update check ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const rel = (tag, extra) => ({tag_name: tag, html_url: 'u', name: tag, body: '', assets: [{name: `mephisto-${tag.replace(/^v/, '')}-update.zip`, browser_download_url: 'zip', size: 1}], ...extra});
    const run = (latest, list) => {
        const c = vm.createContext({AbortController, AbortSignal, setTimeout, clearTimeout, Date, String, Array, parseInt, UPDATE_REPO: 'o/r', UPDATE_TTL_MS: 1,
            asked: [], chrome: {runtime: {getManifest: () => ({version: '3.1.330'})}, storage: {local: {get: async () => ({}), set: async () => {}}}}});
        c.fetch = async (u) => { c.asked.push(u.replace(/^.*\/releases/, '')); return u.endsWith('/latest') ? {ok: true, json: async () => latest} : {ok: true, json: async () => list}; };
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8') + '\n' + decls(bg, ['isNewer']) + decls(bg, ['VERSION_TAG', 'updateCheck']), c);
        return vm.runInContext('updateCheck(true)', c).then(r => ({...r, asked: c.asked}));
    };
    const list = [rel('engines-v2'), rel('v3.1.331'), rel('v3.1.332', {prerelease: true}), rel('v3.1.330'), rel('4pc-nets')];
    const a = await run(rel('engines-v2'), list);
    ok('L28: an assets release marked Latest is not the version: the newest version release in the list is (v3.1.331, newer)',
       a.latest === '3.1.331' && a.newer === true && a.asset === 'zip', {latest: a.latest, newer: a.newer});
    const b = await run(rel('4pc-nets'), list);
    ok('...a tag that only starts with a digit is not taken for version 4', b.latest === '3.1.331', b.latest);
    const c = await run(rel('engines-v2'), [rel('engines-v2')]);
    ok('...no version release at all reads as no answer, never as "vengines-v2"', c.latest === null && c.newer === false, c.latest);
    const d = await run(rel('v3.1.331'), list);
    ok('...and a normal Latest costs one request, as before', d.latest === '3.1.331' && d.asked.length === 1, d.asked);
})().catch(e => { fails++; console.log('FAIL L28 checks threw: ' + (e && e.stack || e)); });
// ---- L47 (audit 3.1.330 follow-up): Roll Back over an unreadable backup manifest is a coded error and restores nothing ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => new TextDecoder().decode(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const load = (root) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: '1.0.0'}), sendMessage: (m, cb) => cb({latest: '3.1.330', newer: false})},
                     permissions: {contains: async () => true}, storage: {local: {get: async () => ({auto_update: true}), set: async () => {}}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return vm.runInContext('MephistoUpdater', c);
    };
    const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
    for (const [label, text] of [['cut off mid-write', '{"version":"3.1.329","saved":["src/a'], ['parsed to null', 'null']]) {
        const r = mkdir();
        await put(r, 'manifest.json', JSON.stringify({name: 'Mephisto Chess Extension', version: '3.1.330'}));
        await put(r, 'src/a.js', 'NEW');
        await put(r, '.mephisto-backup/manifest.json', text);
        await put(r, '.mephisto-backup/3.1.329/src/a.js', 'OLD');
        const e = await caught(load(r).rollback());
        const a = await (await (await (await r.getDirectoryHandle('src')).getFileHandle('a.js')).getFile()).text();
        ok(`L47: Roll Back with a backup manifest ${label} is MPH-U13, restores nothing and keeps the backup`,
           !!e && e.code === 'MPH-U13' && a === 'NEW' && r.kids.has('.mephisto-backup'), [e && e.code, e && e.name, a]);
    }
})().catch(e => { fails++; console.log('FAIL L47 checks threw: ' + (e && e.stack || e)); });
// ---- the archive fetch notes a lichess rate limit before it gives up ---------------------------------
// The public build threw on !r.ok BEFORE lichess_note_response, so a 429/503 on an Opponent Prep or
// Player Book fetch never started the shared lichess cooldown and the explorer and tablebase kept asking.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const f = b.slice(b.indexOf('async function fetchArchivePgn('), b.indexOf("const arch = await archiveFetch("));
    const note = f.indexOf("lichess_note_response(r, 'archive')"), thr = f.indexOf('if (!r.ok) throw');
    ok('fetchArchivePgn notes a lichess 429/503 before it throws on the failed status', note > 0 && thr > 0 && note < thr, {note, thr});
}
// ---- L48 (audit 3.1.330 follow-up): a 404 for the player is "no such player", answered like no games; 5xx and network failures stay errors ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    // `ans` is the status every request gets, or 'net' for a fetch that throws
    const w = vm.createContext({ans: 404, archiveFetch: async () => { if (w.ans === 'net') throw new Error('Failed to fetch'); return {ok: false, status: w.ans, json: async () => ({message: 'x'})}; },
        lichess_blocked: () => false, lichess_note_response() {}, encodeURIComponent, Promise, Error, Math, Map, Date, String, Array});
    vm.runInContext(decls(bg, ['capMap', 'OPP_PREP_TTL_MS', 'OPP_PREP_MAX_GAMES', 'OPP_PREP_CACHE_MAX', 'oppPrepCache', 'splitPgnGames']) + decls(bg, ['fetchArchivePgn', 'oppPrepLookup', 'archiveGamesLookup', 'PLAYER_BOOK_MAX_GAMES', 'PLAYER_BOOK_TTL_MS', 'PLAYER_BOOK_CACHE_MAX', 'playerBookCache', 'playerBookLookup']), w);
    const ask = (fn, site, ans) => { w.ans = ans; return vm.runInContext(`${fn}({site: '${site}', username: 'NoSuchPlayer'})`, w); };
    (async () => {
        for (const site of ['lichess', 'chesscom']) {
            const prep = await ask('oppPrepLookup', site, 404), book = await ask('playerBookLookup', site, 404);
            ok(`L48: ${site} answering 404 for the player is an empty game list for Opponent Prep and the Player Book, not an error`,
               Array.isArray(prep.games) && !prep.games.length && !prep.error && Array.isArray(book.games) && !book.games.length && !book.error, [prep, book]);
            const down = await ask('playerBookLookup', site, 503), net = await ask('oppPrepLookup', site, 'net');
            ok(`...while a 503 or a network failure from ${site} is still an error`, !!down.error && !down.games && !!net.error && !net.games, [down, net]);
        }
    })().catch(e => { fails++; console.log('FAIL L48 checks threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.331 BACKGROUND-2: an ownerless native frame that carries an id reaches no panel ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const a = bg.indexOf('function ensureNative(name) {'), b = bg.indexOf('\n});\n', bg.indexOf('chrome.runtime.onConnect.addListener(port => {', a)) + 4;
    const listeners = []; let host = null;
    const mkPort = (url) => { const p = {name: 'sf-native', sender: {url}, sent: [], postMessage(m) { p.sent.push(m); }, onDisconnect: {addListener(f) { p.bye = f; }}, onMessage: {addListener(f) { p.hear = f; }}}; return p; };
    const c = vm.createContext({NATIVE_HOSTS: {'sf-native': {app: 'com.x.sf', label: 'Stockfish'}}, nativePorts: {}, popupPortsByName: {}, nativeRequestOwner: new Map(),
        nativeSeq: 0, nativeFramesIn: 0, nativeFramesRecent: [], nativeFramesOut: 0, sweepNativeOwners() {}, nativeTrace() {}, console, Date,
        MephistoI18n: {nativeSetup: () => 'setup'},
        chrome: {runtime: {lastError: null, onConnect: {addListener: (f) => listeners.push(f)},
            connectNative: () => { host = {postMessage() {}, onMessage: {addListener(f) { host.fire = f; }}, onDisconnect: {addListener() {}}, disconnect() {}}; return host; }}}});
    vm.runInContext(bg.slice(a, b), c);
    const B = mkPort('https://lichess.org/gameB'), A = mkPort('https://lichess.org/gameA');
    listeners[0](B); listeners[0](A);
    B.hear({id: 1, cmd: 'configure', options: {}}); B.hear({id: 2, cmd: 'analyse', fen: 'b1', time: 2000});   // outer 1, 2
    host.fire({id: 1, ok: true}); host.fire({id: 2, bestmove: 'b1c3', done: true});
    A.hear({id: 1, cmd: 'configure', options: {}}); host.fire({id: 3, ok: true});                            // outer 3
    A.hear({id: 2, cmd: 'analyse', fen: 'a', time: 5000});                                                   // outer 4
    A.bye();                                                                                                 // tab A reloads mid-search
    B.hear({id: 3, cmd: 'configure', options: {}}); B.hear({id: 4, cmd: 'analyse', fen: 'b2', time: 2000});   // B's inner 4 is pending
    const before = B.sent.length;
    host.fire({id: 4, info: {depth: 20, pv: ['g1f3']}}); host.fire({id: 4, bestmove: 'g1f3', done: true});  // A's orphaned search ends
    ok('BACKGROUND-2: the orphaned search\'s info and bestmove (outer id 4) are not delivered to the other tab, whose own inner 4 is pending',
       B.sent.length === before, B.sent.slice(before));
    host.fire({id: 6, bestmove: 'b8c6', done: true});
    ok('...B\'s real answer still arrives renumbered to its inner 4', B.sent.length === before + 1 && B.sent[before].id === 4 && B.sent[before].bestmove === 'b8c6', B.sent.slice(before));
    host.fire({note: 'host-initiated'});
    ok('...a frame without an id is still broadcast', B.sent.length === before + 2 && B.sent[before + 1].note === 'host-initiated', B.sent.length - before);
}
// ---- audit 3.1.331 BACKGROUND-3: a second cdpAttach inside the first one's settle waits for that settle ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const att = decls(b, ['attaching', 'cdpAttach']);
    const fnD = (name) => declSrc(b, name) + '\n';
    const timers = [], attaches = [];
    const c = vm.createContext({Promise, Error, setTimeout: (f, ms) => timers.push({f, ms}), puzzleNetTabs: new Set(), cdpInputTabs: new Set(), lastPos: new Map(), lastDrawn: new Map(),
        chrome: {runtime: {lastError: null}, debugger: {attach: (t, v, cb) => { attaches.push(t.tabId); cb(); }, detach() {}}}});
    vm.runInContext('const attached = new Set(), ATTACH_SETTLE_MS = 450;\n' + att + fnD('puzzleNetDetach'), c);
    const tick = () => new Promise(r => setImmediate(r));
    const done = [];
    vm.runInContext('cdpAttach(7)', c).then(() => done.push('first'));            // puzzleNetEnable on page load
    await tick();
    vm.runInContext('cdpAttach(7)', c).then(() => done.push('second'));           // the move's cdpWarm, inside the settle
    await tick();
    ok('BACKGROUND-3: a cdpAttach inside the first one\'s 450 ms settle does not resolve before that settle', done.length === 0 && attaches.length === 1, done);
    timers.splice(0).forEach(t => t.f()); await tick();
    ok('...both callers resolve once the settle is over, with one attach', done.join() === 'first,second' && attaches.length === 1, done);
    let third = false; vm.runInContext('cdpAttach(7)', c).then(() => { third = true; }); await tick();
    ok('...after the settle an attached tab answers at once', third && timers.length === 0);
    vm.runInContext('cdpAttach(8)', c); await tick(); vm.runInContext('puzzleNetDetach(8)', c);
    vm.runInContext('cdpAttach(8)', c); await tick();
    ok('...our own detach inside the settle drops the cached attach, so the next call attaches again', attaches.filter(x => x === 8).length === 2, attaches);
})().catch(e => { fails++; console.log('FAIL BACKGROUND-3 check threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 BACKGROUND-4: archiveFetch's timeout covers a body that stalls after the headers ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const fn = decls(b, ['archiveFetch']);
    const http = require('http');
    // /stall: headers and one chunk, then nothing; /slow: four chunks 400 ms apart (longer in all than the
    // 1000 ms limit). Was 120 ms chunks under a 300 ms limit, which aborted /slow at load ~30.
    const srv = http.createServer((req, res) => {
        res.writeHead(req.url === '/gone' ? 429 : 200, {'Content-Type': 'text/plain', 'Retry-After': '7'});
        if (req.url === '/stall') { res.write('[Event "x"]\n'); return; }
        if (req.url === '/gone') { res.end('slow down'); return; }
        let n = 0; const t = setInterval(() => { res.write(`part${n}\n`); if (++n === 4) { clearInterval(t); res.end(); } }, 400);
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const c = vm.createContext({fetch, AbortController, Response, Blob, setTimeout, clearTimeout});
    vm.runInContext('const ARCHIVE_TIMEOUT_MS = 1000;\n' + fn, c);
    try {
        const t0 = Date.now();
        let pending;
        const stalled = await Promise.race([
            c.archiveFetch(base + '/stall', {}).then(r => r.text()).then(t => 'resolved ' + t.length, e => 'rejected ' + (e && e.name)),
            new Promise(r => { pending = setTimeout(() => r('still pending'), 6000); })]);
        clearTimeout(pending);
        ok('BACKGROUND-4: a body that stalls after the headers ends the fetch within the timeout instead of holding it',
           /^rejected/.test(stalled) && Date.now() - t0 < 5000, stalled);
        const slow = await c.archiveFetch(base + '/slow', {}).then(r => r.text());
        ok('...an inactivity limit, not a deadline: a body that keeps arriving (1600 ms in all, 1000 ms limit) is read whole', slow === 'part0\npart1\npart2\npart3\n', slow);
        const g = await c.archiveFetch(base + '/gone', {});
        ok('...status, ok and headers reach the caller unchanged', g.status === 429 && g.ok === false && g.headers.get('Retry-After') === '7' && await g.text() === 'slow down', g.status);
    } finally { srv.closeAllConnections && srv.closeAllConnections(); srv.close(); }
})().catch(e => { fails++; console.log('FAIL BACKGROUND-4 check threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 BACKGROUND-5: a Black mate in chess.com's review (a ten-byte negative varint) decodes negative ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const src = ['ccrWalk', 'ccrSub', 'ccrSubs', 'ccrNum', 'ccrStr', 'ccrAlg', 'ccrZig', 'ccrSigned', 'ccrIsMsg', 'ccrText', 'ccrDecodeReview', 'ccrDecodeFrames']
        .map(n => declSrc(b, n)).join('\n');
    const d = new Function(src + '; return {ccrDecodeReview, ccrWalk};')();
    // protobuf spec varint (int32/int64: a negative is sign-extended to 64 bits, ten bytes) and a length-delimited field
    const vi = (n) => { let v = BigInt.asUintN(64, BigInt(n)); const o = []; while (v > 127n) { o.push(Number(v & 127n) | 128); v >>= 7n; } o.push(Number(v)); return o; };
    const vf = (f, n) => [...vi(f * 8), ...vi(n)], mf = (f, bytes) => [...vi(f * 8 + 2), ...vi(bytes.length), ...bytes];
    // outer.f2 game -> game.f3 moves -> f3 entry -> f2 annotation (f1 squares, f4.f1 score: f2 mate or f1 zigzag cp, f5 commentary)
    const review = (scores) => d.ccrDecodeReview(Uint8Array.from(mf(2, mf(3, [].concat(...scores.map(s =>
        mf(3, mf(2, [...mf(1, [...vf(1, 13), ...vf(2, 29)]), ...mf(4, mf(1, s)), ...mf(5, [])]))))))));
    const r = review([vf(2, 3), vf(2, -1), vf(2, -3), vf(1, 109)]);
    const mates = r.moves.map(m => m.mateIn);
    ok('BACKGROUND-5: White mate 3, Black mates -1 and -3 (ten-byte varints) decode as 3, -1, -3', JSON.stringify(mates.slice(0, 3)) === '[3,-1,-3]', mates);
    ok('...a zigzag score and the squares still decode as before (109 is -0.55, e2-e4)', r.moves[3].cp === -55 && r.moves[3].mateIn === null && r.moves[0].from === 'e2' && r.moves[0].to === 'e4', r.moves[3]);
    const five = Uint8Array.from([0x10, 0xff, 0xff, 0xff, 0xff, 0x0f]);   // a uint32-style -1, five bytes
    ok('...a five-byte uint32-style -1 still reads -1, and a nine-byte positive is unchanged',
       review([[...five]]).moves[0].mateIn === -1 && d.ccrWalk(Uint8Array.from(vf(1, 2 ** 53 - 1)))[0].v === 2 ** 53 - 1,
       review([[...five]]).moves[0].mateIn);
}
// ---- chess.com review: every field of the request and of the answer sits where chess.com has it ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const block = (name) => b.slice(b.indexOf(`// >>> CCR_${name}_BEGIN`), b.indexOf(`// <<< CCR_${name}_END`));
    const d = new Function(block('PROTO') + block('DECODE') + '; return {ccrEncodeGameReview, ccrWalk, ccrDecodeFrames};')();
    const sq = (s) => 'abcdefgh'.indexOf(s[0]) + 1 + 8 * (s[1] - 1);   // a1 = 1 to h8 = 64
    // a message as [field, value] pairs in wire order; `s` names the fields that are messages or text
    const read = (bytes, s) => d.ccrWalk(bytes).map(({f, v}) => [f, s[f] === 'text' ? new TextDecoder().decode(v) : s[f] ? read(v, s[f]) : v]);
    const player = {2: {}, 3: {1: 'text'}, 4: 'text'};
    const request = {1: {1: {1: {2: {1: {5: {}}, 2: {}}, 3: {1: player, 2: {1: {}}, 6: {1: 'text'}}}, 3: {}}}, 2: {3: {}}, 4: {}, 5: {3: {}}, 6: {}, 7: {1: 'text', 2: 'text'}};
    const sent = (g) => read(Uint8Array.from(d.ccrEncodeGameReview(g)), request);
    // an invented game: a plain move, White castling short, a promotion to a knight and one to a queen
    const game = {white: {name: 'WhiteTester', elo: 1612, uuid: 'uuid-w'}, black: {name: 'BlackTester', elo: 987}, tier: 3, tcMs: 180000, reqUuid: 'req-1', gameId: 77, winner: 2, ts: 1700000000, ns: 5,
        moves: [{from: sq('e2'), to: sq('e4'), clockMs: 179000}, {from: sq('e1'), to: sq('g1'), castle: {rookFrom: sq('h1'), rookTo: sq('f1')}, clockMs: 178500}, {from: sq('b7'), to: sq('a8'), promo: 1}, {from: sq('h2'), to: sq('h1'), promo: 4, clockMs: 300}]};
    const got = sent(game), at = (tree, ...path) => path.reduce((x, f) => x.find(e => e[0] === f)[1], tree);
    const one = at(got, 1, 1, 1), meta = at(one, 3);
    ok('CCR-FIELDS: a move carries from, to and its clock; a promotion its piece, castling the king and the rook',
       JSON.stringify(one.filter(e => e[0] === 2).map(e => e[1])) === JSON.stringify([
           [[1, [[1, 13], [2, 29]]], [2, [[2, 179000]]]],
           [[1, [[1, 5], [2, 7], [5, [[1, 5], [2, 7], [3, 8], [4, 6]]]]], [2, [[2, 178500]]]],
           [[1, [[1, 50], [2, 57], [3, 1]]], [2, [[2, 0]]]],
           [[1, [[1, 16], [2, 8], [3, 4]]], [2, [[2, 300]]]]]), one);
    ok('CCR-FIELDS: White is player 1 and Black player 2, each with the own rating and name; then the clock, the game and its winner',
       JSON.stringify(meta) === JSON.stringify([[1, [[1, 1], [2, [[1, 1612]]], [3, [[1, 'uuid-w']]], [4, 'WhiteTester']]], [1, [[1, 2], [2, [[1, 987]]], [4, 'BlackTester']]],
           [2, [[1, [[1, 180000]]]]], [6, [[1, 'req-1'], [2, 77], [4, 2]]], [10, 0]]), meta);
    ok('CCR-FIELDS: around the game: the strength tier, the time, the coach and the language',
       JSON.stringify(got.slice(1)) === JSON.stringify([[2, [[3, [[1, 3]]]]], [3, 10], [4, [[1, 1]]], [5, [[1, 1], [2, 2], [3, [[1, 1700000000], [2, 5]]]]], [6, [[4, 5], [5, 1]]], [7, [[1, 'Generic_coach'], [2, 'en-US']]]]), got.slice(1));
    ok('CCR-FIELDS: the tier stays within 1 to 4, and is 2 when none is set', [undefined, -3, 1, 4, 9].map(tier => at(sent({...game, tier}), 2, 3, 1)).join() === '2,1,1,4,4');

    // an invented answer with every field the page shows, and a neighbour beside each that must not be taken for it
    const vi = (n) => { const o = []; while (n > 127) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return o; };
    const vf = (f, n) => [...vi(f * 8), ...vi(n)], mf = (f, ...parts) => { const p = parts.flat(); return [...vi(f * 8 + 2), ...vi(p.length), ...p]; };
    const sf = (f, text) => mf(f, [...Buffer.from(text)]), fl = (f, x) => { const u = Buffer.alloc(4); u.writeFloatLE(x); return [...vi(f * 8 + 5), ...u]; };
    const ply = (from, to, klass, score, text) => mf(3, vf(1, 99), mf(2, mf(1, vf(1, from), vf(2, to)), vf(2, 77), vf(3, klass), mf(4, mf(1, score), vf(3, 55)), mf(5, mf(1, sf(1, text)))));
    const answer = Uint8Array.from([...mf(1, fl(1, 0.5)), ...mf(2, mf(2,
        mf(2, mf(3, fl(1, 91.5), fl(2, 64.25)), mf(5, mf(1, vf(1, 11), vf(4, 1850)), mf(2, vf(1, 22), vf(4, 1100)), sf(3, 'White was in control'))),
        mf(3, sf(1, 'A quick win'), ply(13, 29, 5, vf(1, 60), 'A book move'), ply(50, 57, 9, vf(2, 2), 'Promotes with mate to come')),
        mf(6, sf(1, 'Italian Game'), sf(2, 'nope'), sf(3, 'C50'))))]);
    const r = d.ccrDecodeFrames([answer]), rv = r.review;
    ok('CCR-FIELDS: accuracy and rating come back to the side they belong to', JSON.stringify([rv.accuracy, rv.ratings]) === '[{"white":91.5,"black":64.25},{"white":1850,"black":1100}]', [rv.accuracy, rv.ratings]);
    ok('CCR-FIELDS: every move has its squares, class, score and comment', JSON.stringify(rv.moves) === JSON.stringify([
        {from: 'e2', to: 'e4', classification: 5, commentary: 'A book move', cp: 30, mateIn: null}, {from: 'b7', to: 'a8', classification: 9, commentary: 'Promotes with mate to come', cp: null, mateIn: 2}]), rv.moves);
    ok('CCR-FIELDS: ...and the opening, the two lines of text and the progress', JSON.stringify([rv.opening, rv.summaryLine, rv.headline, r.progress]) === '[{"name":"Italian Game","eco":"C50"},"White was in control","A quick win",0.5]', rv);

    // two reviews asked for at once, the first one failing
    const log = [], c = vm.createContext({log, Promise, chesscomAnalyzeOne: async (n) => { log.push('start ' + n); await new Promise(res => setTimeout(res, 5)); log.push('end ' + n); if (n === 1) throw new Error('one failed'); return 'review ' + n; }});
    vm.runInContext(decls(b, ['ccrChain', 'chesscomAnalyze']), c);
    const both = await Promise.all([1, 2, 3].map(n => vm.runInContext(`chesscomAnalyze(${n})`, c).catch(e => e.message)));
    ok('CCR-FIELDS: reviews run one after the other, also past one that failed, and each caller gets its own',
       log.join() === 'start 1,end 1,start 2,end 2,start 3,end 3' && both.join() === 'one failed,review 2,review 3', {log, both});
})().catch(e => { fails++; console.log('FAIL CCR-FIELDS checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 SYZYGY-1: the local tablebase answer counts the halfmove clock (a 50-move save is blessed-loss, not loss) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const c = vm.createContext({console: {log() {}, warn() {}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/syzygy.js', 'utf8'), c);
    const S = c.MephistoSyzygy;
    // KQvKP, Black to move and lost on the tables (dtz -8); every reply wins for White in 7 plies.
    // At clock 93 only the pawn push b4b3 (clock back to 0) hands White the win; every king move
    // leaves 94 + 7 = 101 plies, so the 50-move rule saves Black (lichess: blessed-loss, a5a4 first).
    const FEN = (clock) => `7K/8/8/k7/1p6/8/7Q/8 b - - ${clock} 80`;
    const answer = (clock, wdlOnly) => {
        const tb = new S.Tablebase(c.Chess);
        tb.probeWdl = (b) => (b.turnWhite() ? 2 : -2);
        tb.probeDtz = (b) => { if (wdlOnly) throw new S.DtzAbsentError('KQvKP'); return b.turnWhite() ? 7 : -8; };
        try { return tb.probeResponse(FEN(clock)); } catch (e) { return {error: String(e.message)}; }
    };
    const r = answer(93);
    const kingMoves = (r.moves || []).filter(m => m.uci !== 'b4b3');
    ok('SYZYGY-1: at halfmove 93 a lost root the 50-move rule saves reads blessed-loss (it read loss)', r.category === 'blessed-loss', r.category);
    ok('SYZYGY-1: ...the zeroing pawn push stays a win for them, every king move is a cursed win',
       r.moves?.find(m => m.uci === 'b4b3')?.category === 'win' && kingMoves.length > 0 && kingMoves.every(m => m.category === 'cursed-win'),
       r.moves?.map(m => m.uci + ' ' + m.category));
    // the online dtm merge gives every move a mate distance; the longest mate is the pawn push
    for (const m of r.moves || []) m.dtm = m.uci === 'b4b3' ? 21 : 19;
    if (S.sortMovesLikeLichess) S.sortMovesLikeLichess(r.moves || []);
    ok('SYZYGY-1: ...so with dtm merged the top move keeps the save (it played b4b3 into the loss)', r.moves?.[0]?.uci !== 'b4b3', r.moves?.[0]);
    const r0 = answer(0);
    ok('SYZYGY-1: at halfmove 0 the verdicts are the plain tables (loss, every reply a win)',
       r0.category === 'loss' && r0.moves?.every(m => m.category === 'win'), [r0.category, r0.moves?.map(m => m.category)]);
    const rw = answer(93, true);
    ok('SYZYGY-1: with no DTZ table (WDL only) the clock cannot apply and the WDL verdict stands',
       rw.category === 'loss' && rw.moves?.every(m => m.category === 'win' && m.dtz === null), [rw.category, rw.moves?.[0]]);
    // a WDL-only local answer whose distances come from the online merge is judged by the clock too
    Object.assign(c, {setTimeout, clearTimeout, AbortController, AbortSignal});
    try { vm.runInContext(`var TABLEBASE_HOST = 'https://tb', lichess_blocked = () => false, lichess_note_response = () => {};
        var fetch = async () => ({ok: true, json: async () => ({dtm: -21, dtz: -9, category: 'blessed-loss', moves: [
            {uci: 'b4b3', category: 'win', dtz: 7, dtm: 21}, {uci: 'a5a4', category: 'cursed-win', dtz: 8, dtm: 19}]})});\n`
        + decls(bg, ['tbMergeOnlineDtm']) + 'this.merge = tbMergeOnlineDtm;', c); }
    catch (e) { console.log('slice threw: ' + e.message); }
    (async () => {
        const local = {category: 'loss', dtz: null, source: 'local', moves: [
            {uci: 'b4b3', category: 'win', dtz: null, zeroing: true}, {uci: 'a5a4', category: 'win', dtz: null, zeroing: false}]};
        try { await c.merge(local, FEN(93), 'standard'); } catch (e) { local.err = String(e.message); }
        ok('SYZYGY-1: a WDL-only answer given online distances reads blessed-loss and ranks the saving king move first',
           local.category === 'blessed-loss' && local.moves[0].uci === 'a5a4' && local.moves[0].category === 'cursed-win', local);
    })();
    // the native host's do_tbprobe, run over a stub tablebase that answers like the one above
    const py = `import ast, sys, os
src = open(sys.argv[1], encoding='utf-8-sig').read()
keep = {'_tb_cache', '_TB_CATEGORY', '_tb_halfmove_category', 'do_tbprobe'}
body = [n for n in ast.parse(src).body if (isinstance(n, ast.FunctionDef) and n.name in keep)
        or (isinstance(n, ast.Assign) and any(getattr(t, 'id', '') in keep for t in n.targets))]
g = {'os': os}
exec(compile(ast.Module(body=body, type_ignores=[]), 'host', 'exec'), g)
class TB:
    def probe_wdl(self, b): return 2 if b.turn else -2
    def probe_dtz(self, b): return 7 if b.turn else -8
g['_tb_open'] = lambda p: TB()
r = g['do_tbprobe']({'fen': sys.argv[2], 'path': 'x'})
print(r['category'], r['moves'][0]['uci'] if r['moves'] else '-', ','.join(sorted(set(m['category'] for m in r['moves'] if m['uci'] != 'b4b3'))),
      next(m['category'] for m in r['moves'] if m['uci'] == 'b4b3'))`;
    const hr = require('child_process').spawnSync('python3', ['-I', '-B', '-c', py, ROOT + '/native-host/uci-native-host.py', FEN(93)], {encoding: 'utf8'});
    if (/No module named 'chess'/.test(hr.stderr || '')) console.log('ok   SYZYGY-1: native host check skipped (no python-chess)');
    else ok('SYZYGY-1: the native host answers the same: blessed-loss root, king moves cursed-win, the pawn push a win',
            /^blessed-loss \S+ cursed-win win$/.test((hr.stdout || '').trim()), (hr.stdout || '') + (hr.stderr || '').slice(-300));
}
// ---- audit 3.1.331 UPDATER-1: only the folder Chrome runs Mephisto from is written, not another copy of the same name ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { if (f.fail) throw new Error('Simulated write failure'); f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    // a stored (method 0) zip of {path: text}
    const zip = (files) => {
        const parts = [], cd = []; let off = 0;
        for (const [name, text] of files) {
            const nb = enc(name), data = enc(text), lh = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nb.length, true);
            c.setUint32(0, 0x02014b50, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), nb, data); cd.push(new Uint8Array(c.buffer), nb); off += 30 + nb.length + data.length;
        }
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
        e.setUint32(12, cd.reduce((a, b) => a + b.length, 0), true); e.setUint32(16, off, true);
        const all = [...parts, ...cd, new Uint8Array(e.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const NAME = 'Mephisto Chess Extension', GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v, extra) => JSON.stringify(Object.assign({name: NAME, version: v}, extra || {}));
    const CODE = ['lib/chess.js', 'src/popup/popup.js', 'src/scripts/content-script.js'];
    const release = (v) => zip([...CODE.map(p => [`Mephisto-${v}/${p}`, `${p} ${v}`]), [`Mephisto-${v}/manifest.json`, man(v)], [`Mephisto-${v}/${GLUE}`, 'g1\n']]);
    const base = async (v, extra) => { const r = mkdir(); await put(r, 'manifest.json', man(v, extra)); for (const p of CODE) await put(r, p, `${p} ${v}`); await put(r, GLUE, 'g1\n'); return r; };
    const isNewer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
    // the REAL updater over `root`; `running` is the manifest Chrome runs, `latest` the newest release, `store` chrome.storage.local
    const load = (root, {running, latest, key, store = {}}) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const buf = release(latest);
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            fetch: async () => ({ok: true, headers: {get: () => String(buf.byteLength)}, body: new Blob([buf]).stream()}),
            chrome: {runtime: {getManifest: () => Object.assign({name: NAME, version: running}, key ? {key} : {}),
                               sendMessage: (m, cb) => cb({latest, newer: isNewer(latest, running), asset: 'https://example.invalid/u.zip'})},
                     permissions: {contains: async () => true},
                     storage: {local: {get: async (k) => Object.assign({auto_update: true}, store), set: async (o) => { Object.assign(store, o); }}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return Object.assign(vm.runInContext('MephistoUpdater', c), {I: c.MephistoI18n});
    };
    const caught = async (p) => { try { return {ok: await p}; } catch (e) { return {e}; } };
    const ver = async (r) => JSON.parse(await get(r, 'manifest.json')).version;
    // a mis-picked older copy (Downloads/Mephisto-3.1.300) while 3.1.331 runs
    const old = await base('3.1.300'), U = load(old, {running: '3.1.331', latest: '3.1.332'});
    const a = await caught(U.install());
    ok('UPDATER-1: Install into an older copy of Mephisto than the one running is MPH-U17 and writes nothing',
       a.e && a.e.code === 'MPH-U17' && await ver(old) === '3.1.300' && !old.kids.has('.mephisto-staging') && !old.kids.has('.mephisto-backup'), a.e ? a.e.message : a.ok);
    ok('UPDATER-1: ...and the user sees both versions in the translated line',
       a.e && U.I.errMsg(a.e) === 'MPH-U17: ' + U.I.format(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'))['err.U17'], {folder: '3.1.300', running: '3.1.331'})
       && /3\.1\.300/.test(U.I.errMsg(a.e)) && /3\.1\.331/.test(U.I.errMsg(a.e)), a.e && U.I.errMsg(a.e));
    // the running copy, and the running copy after our own update wrote it but before Chrome reloaded it
    // (the folder checked is the one the harness serves: audit 3.1.332 UPDATER-1 proves it is the loaded one)
    const vf = async (v, o, extra) => { const r = await base(v, extra); return caught(load(r, o).verifyFolder(r)); };
    const same = await vf('3.1.331', {running: '3.1.331', latest: '3.1.332'});
    const written = await vf('3.1.332', {running: '3.1.331', latest: '3.1.332', store: {mephisto_installed_version: '3.1.332'}});
    // a record from an update long ago does not vouch for an old copy at that version
    const stale = await vf('3.1.300', {running: '3.1.331', latest: '3.1.332', store: {mephisto_installed_version: '3.1.300'}});
    ok('UPDATER-1: the running version passes, so does an update of ours not yet reloaded, an old copy at an old recorded version does not',
       same.ok && written.ok && written.ok.version === '3.1.332' && stale.e && stale.e.code === 'MPH-U17', [same.e && same.e.code, written.e && written.e.code, stale.ok]);
    // a key pins the extension id: same version, other key (or none) is another extension's folder
    const k = {running: '3.1.331', latest: '3.1.332', key: 'KEY-A'};
    const keyed = await vf('3.1.331', k, {key: 'KEY-A'});
    const other = await vf('3.1.331', k, {key: 'KEY-B'});
    const none = await vf('3.1.331', k);
    ok('UPDATER-1: where the running manifest has a key, only a folder with that key passes',
       keyed.ok && other.e && none.e, [keyed.e && keyed.e.code, other.ok, none.ok]);
    // audit 3.1.333 LOCALEEN-14: a key mismatch is "not the copy Chrome runs" (U19), never U17's
    // "holds v3.1.331, but ... running is v3.1.331"
    ok('LOCALEEN-14: a folder with another key (or none) is MPH-U19, not a version mismatch',
       other.e && other.e.code === 'MPH-U19' && none.e && none.e.code === 'MPH-U19', [other.e && other.e.code, none.e && none.e.code]);
})().catch(e => { fails++; console.log('FAIL UPDATER-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 UPDATER-2: Roll Back after an interrupted update also drops its staging ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { if (f.fail) throw new Error('Simulated write failure'); f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    // a stored (method 0) zip of {path: text}
    const zip = (files) => {
        const parts = [], cd = []; let off = 0;
        for (const [name, text] of files) {
            const nb = enc(name), data = enc(text), lh = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nb.length, true);
            c.setUint32(0, 0x02014b50, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), nb, data); cd.push(new Uint8Array(c.buffer), nb); off += 30 + nb.length + data.length;
        }
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
        e.setUint32(12, cd.reduce((a, b) => a + b.length, 0), true); e.setUint32(16, off, true);
        const all = [...parts, ...cd, new Uint8Array(e.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const NAME = 'Mephisto Chess Extension', GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v, extra) => JSON.stringify(Object.assign({name: NAME, version: v}, extra || {}));
    const CODE = ['lib/chess.js', 'src/popup/popup.js', 'src/scripts/content-script.js'];
    const release = (v) => zip([...CODE.map(p => [`Mephisto-${v}/${p}`, `${p} ${v}`]), [`Mephisto-${v}/manifest.json`, man(v)], [`Mephisto-${v}/${GLUE}`, 'g1\n']]);
    const base = async (v, extra) => { const r = mkdir(); await put(r, 'manifest.json', man(v, extra)); for (const p of CODE) await put(r, p, `${p} ${v}`); await put(r, GLUE, 'g1\n'); return r; };
    const isNewer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
    // the REAL updater over `root`; `running` is the manifest Chrome runs, `latest` the newest release, `store` chrome.storage.local
    const load = (root, {running, latest, key, store = {}}) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const buf = release(latest);
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            fetch: async () => ({ok: true, headers: {get: () => String(buf.byteLength)}, body: new Blob([buf]).stream()}),
            chrome: {runtime: {getManifest: () => Object.assign({name: NAME, version: running}, key ? {key} : {}),
                               sendMessage: (m, cb) => cb({latest, newer: isNewer(latest, running), asset: 'https://example.invalid/u.zip'})},
                     permissions: {contains: async () => true},
                     storage: {local: {get: async (k) => Object.assign({auto_update: true}, store), set: async (o) => { Object.assign(store, o); }}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return Object.assign(vm.runInContext('MephistoUpdater', c), {I: c.MephistoI18n});
    };
    const caught = async (p) => { try { return {ok: await p}; } catch (e) { return {e}; } };
    const ver = async (r) => JSON.parse(await get(r, 'manifest.json')).version;
    // A -> B stops mid put-in-place: lib/ is B, the rest A, the staging of B is complete
    const r = await base('3.1.331');
    (await (await r.getDirectoryHandle('src')).getDirectoryHandle('popup')).kids.get('popup.js').fail = true;
    const cut = await caught(load(r, {running: '3.1.331', latest: '3.1.332'}).install());
    (await (await r.getDirectoryHandle('src')).getDirectoryHandle('popup')).kids.get('popup.js').fail = false;
    const back = await caught(load(r, {running: '3.1.331', latest: '3.1.332'}).rollback());
    ok('UPDATER-2: Roll Back of an interrupted update restores the old build and removes the staging with the backup',
       cut.e && back.ok && await get(r, 'lib/chess.js') === 'lib/chess.js 3.1.331' && !r.kids.has('.mephisto-staging') && !r.kids.has('.mephisto-backup'),
       [cut.e && cut.e.message, back.e && back.e.message, await get(r, 'lib/chess.js'), r.kids.has('.mephisto-staging')]);
    // after the reload: nothing reads as interrupted, and Install looks for the newest release instead of re-applying B
    const U = load(r, {running: '3.1.331', latest: '3.1.333'});
    const pending = await U.pendingInstall(), again = await caught(U.install());
    ok('UPDATER-2: ...so Settings no longer offers to finish it, and Install installs the newest release',
       pending === null && again.ok && again.ok.installed === '3.1.333' && await ver(r) === '3.1.333', [pending, again.ok || (again.e && again.e.message)]);
})().catch(e => { fails++; console.log('FAIL UPDATER-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 UPDATER-3: a re-download for a newer release keeps the good backup of the old version ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { if (f.fail) throw new Error('Simulated write failure'); f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    // a stored (method 0) zip of {path: text}
    const zip = (files) => {
        const parts = [], cd = []; let off = 0;
        for (const [name, text] of files) {
            const nb = enc(name), data = enc(text), lh = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nb.length, true);
            c.setUint32(0, 0x02014b50, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), nb, data); cd.push(new Uint8Array(c.buffer), nb); off += 30 + nb.length + data.length;
        }
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
        e.setUint32(12, cd.reduce((a, b) => a + b.length, 0), true); e.setUint32(16, off, true);
        const all = [...parts, ...cd, new Uint8Array(e.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const NAME = 'Mephisto Chess Extension', GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v, extra) => JSON.stringify(Object.assign({name: NAME, version: v}, extra || {}));
    const CODE = ['lib/chess.js', 'src/popup/popup.js', 'src/scripts/content-script.js'];
    const release = (v, extra = []) => zip([...[...CODE, ...extra].map(p => [`Mephisto-${v}/${p}`, `${p} ${v}`]), [`Mephisto-${v}/manifest.json`, man(v)], [`Mephisto-${v}/${GLUE}`, 'g1\n']]);
    const base = async (v, extra) => { const r = mkdir(); await put(r, 'manifest.json', man(v, extra)); for (const p of CODE) await put(r, p, `${p} ${v}`); await put(r, GLUE, 'g1\n'); return r; };
    const isNewer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
    // the REAL updater over `root`; `running` is the manifest Chrome runs, `latest` the newest release, `store` chrome.storage.local
    const load = (root, {running, latest, key, store = {}, extra = []}) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const buf = release(latest, extra);
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            fetch: async () => ({ok: true, headers: {get: () => String(buf.byteLength)}, body: new Blob([buf]).stream()}),
            chrome: {runtime: {getManifest: () => Object.assign({name: NAME, version: running}, key ? {key} : {}),
                               sendMessage: (m, cb) => cb({latest, newer: isNewer(latest, running), asset: 'https://example.invalid/u.zip'})},
                     permissions: {contains: async () => true},
                     storage: {local: {get: async (k) => Object.assign({auto_update: true}, store), set: async (o) => { Object.assign(store, o); }}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return Object.assign(vm.runInContext('MephistoUpdater', c), {I: c.MephistoI18n});
    };
    const caught = async (p) => { try { return {ok: await p}; } catch (e) { return {e}; } };
    const ver = async (r) => JSON.parse(await get(r, 'manifest.json')).version;
    const popupOf = async (r) => (await (await r.getDirectoryHandle('src')).getDirectoryHandle('popup')).kids;
    // A -> B stops mid put-in-place (lib/ is B now), then a staged file goes missing, so the staging is dropped
    const r = await base('3.1.331');
    (await popupOf(r)).get('popup.js').fail = true;
    await caught(load(r, {running: '3.1.331', latest: '3.1.332'}).install());
    (await popupOf(r)).get('popup.js').fail = false;
    (await popupOf(await r.getDirectoryHandle('.mephisto-staging'))).delete('popup.js');
    const lost = await caught(load(r, {running: '3.1.331', latest: '3.1.332'}).install());
    // v3.1.333 is out by the next Install, and it brings a file neither A nor B had
    const U = load(r, {running: '3.1.331', latest: '3.1.333', extra: ['src/scripts/new.js']});
    const inst = await caught(U.install());
    const bk = JSON.parse(await get(r, '.mephisto-backup/manifest.json'));
    ok('UPDATER-3: Install of a newer release after a cut-off update keeps the backup of the old version, not the half-written folder',
       lost.e && lost.e.code === 'MPH-U15' && inst.ok && inst.ok.installed === '3.1.333'
       && await get(r, '.mephisto-backup/3.1.331/lib/chess.js') === 'lib/chess.js 3.1.331' && bk.version === '3.1.331' && bk.to === '3.1.333',
       [lost.e && lost.e.code, inst.ok || (inst.e && inst.e.message), await get(r, '.mephisto-backup/3.1.331/lib/chess.js'), bk.to]);
    ok('UPDATER-3: ...and the kept backup now lists the file the newer release adds',
       bk.added.includes('src/scripts/new.js') && !bk.saved.includes('src/scripts/new.js'), bk);
    const back = await caught(load(r, {running: '3.1.333', latest: '3.1.333'}).rollback());
    ok('UPDATER-3: Roll Back then restores the clean old build: old lib/ under the old manifest, the new file removed',
       back.ok && await ver(r) === '3.1.331' && await get(r, 'lib/chess.js') === 'lib/chess.js 3.1.331' && await get(r, 'src/popup/popup.js') === 'src/popup/popup.js 3.1.331'
       && await get(r, 'src/scripts/new.js') === null, [back.e && back.e.message, await get(r, 'lib/chess.js'), await get(r, 'src/scripts/new.js')]);
    // audit 3.1.347 GAP-11: every file of the folder and what it holds, the backup's own files included
    const tree = async (d, at = '') => (await Promise.all([...d.kids].map(async ([n, k]) => k.kind === 'directory' ? tree(k, at + n + '/') : [[at + n, dec(k.bytes)]]))).flat().sort();
    const up = {running: '3.1.331', latest: '3.1.332', extra: ['src/scripts/new.js']}, now = {running: '3.1.332', latest: '3.1.332'};
    const half = await base('3.1.331', {key: 'PINNED'});
    const put332 = await caught(load(half, {...up, key: 'PINNED'}).install());
    ok('GAP-11: an update keeps the key of the installed manifest (the extension id hangs on it) when the archive has none',
       put332.ok && await get(half, 'manifest.json') === JSON.stringify({key: 'PINNED', name: NAME, version: '3.1.332'}, null, 2) + '\n', [put332.e && put332.e.message, await get(half, 'manifest.json')]);
    // the write grant lapsed: refused, then given again
    half.queryPermission = async () => 'prompt'; half.requestPermission = async () => 'denied';
    let before = await tree(half);
    const denied = await caught(load(half, now).rollback());
    ok('GAP-11: Roll Back without the write grant asks for it, and a refusal is MPH-U05 with nothing changed', denied.e && denied.e.code === 'MPH-U05'
       && JSON.stringify(await tree(half)) === JSON.stringify(before), denied.e && denied.e.message);
    half.requestPermission = async (o) => o && o.mode === 'readwrite' ? 'granted' : 'denied';
    // the last file of the backup is gone, so a restore that does not look ahead has written the others by then
    const saved = JSON.parse(await get(half, '.mephisto-backup/manifest.json')).saved, gone = saved.at(-1).split('/'), leaf = gone.pop();
    let at = await (await half.getDirectoryHandle('.mephisto-backup')).getDirectoryHandle('3.1.331');
    for (const p of gone) at = await at.getDirectoryHandle(p);
    const file = at.kids.get(leaf); at.kids.delete(leaf);
    before = await tree(half);
    const lacking = await caught(load(half, now).rollback());
    ok('GAP-11: Roll Back with one saved file missing from the backup is MPH-U13 and changes no file, so two builds never mix',
       saved.length > 3 && lacking.e && lacking.e.code === 'MPH-U13' && JSON.stringify(await tree(half)) === JSON.stringify(before), [saved, lacking.ok || lacking.e.message]);
    at.kids.set(leaf, file);
    const whole = await caught(load(half, now).rollback());
    ok('GAP-11: ...and with the file back the same Roll Back restores the old build, its key included', whole.ok && await get(half, 'lib/chess.js') === 'lib/chess.js 3.1.331'
       && await get(half, 'manifest.json') === man('3.1.331', {key: 'PINNED'}) && await get(half, 'src/scripts/new.js') === null, whole.e && whole.e.message);
})().catch(e => { fails++; console.log('FAIL UPDATER-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 UPDATER-4: Install over an update written but not yet reloaded only reloads it ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { if (f.fail) throw new Error('Simulated write failure'); f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    // a stored (method 0) zip of {path: text}
    const zip = (files) => {
        const parts = [], cd = []; let off = 0;
        for (const [name, text] of files) {
            const nb = enc(name), data = enc(text), lh = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nb.length, true);
            c.setUint32(0, 0x02014b50, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), nb, data); cd.push(new Uint8Array(c.buffer), nb); off += 30 + nb.length + data.length;
        }
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
        e.setUint32(12, cd.reduce((a, b) => a + b.length, 0), true); e.setUint32(16, off, true);
        const all = [...parts, ...cd, new Uint8Array(e.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const NAME = 'Mephisto Chess Extension', GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v, extra) => JSON.stringify(Object.assign({name: NAME, version: v}, extra || {}));
    const CODE = ['lib/chess.js', 'src/popup/popup.js', 'src/scripts/content-script.js'];
    const release = (v, extra = []) => zip([...[...CODE, ...extra].map(p => [`Mephisto-${v}/${p}`, `${p} ${v}`]), [`Mephisto-${v}/manifest.json`, man(v)], [`Mephisto-${v}/${GLUE}`, 'g1\n']]);
    const base = async (v, extra) => { const r = mkdir(); await put(r, 'manifest.json', man(v, extra)); for (const p of CODE) await put(r, p, `${p} ${v}`); await put(r, GLUE, 'g1\n'); return r; };
    const isNewer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
    // the REAL updater over `root`; `running` is the manifest Chrome runs, `latest` the newest release, `store` chrome.storage.local
    const load = (root, {running, latest, key, store = {}, extra = []}) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const buf = release(latest, extra);
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            fetch: async () => ({ok: true, headers: {get: () => String(buf.byteLength)}, body: new Blob([buf]).stream()}),
            chrome: {runtime: {getManifest: () => Object.assign({name: NAME, version: running}, key ? {key} : {}),
                               sendMessage: (m, cb) => cb({latest, newer: isNewer(latest, running), asset: 'https://example.invalid/u.zip'})},
                     permissions: {contains: async () => true},
                     storage: {local: {get: async (k) => Object.assign({auto_update: true}, store), set: async (o) => { Object.assign(store, o); }}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return Object.assign(vm.runInContext('MephistoUpdater', c), {I: c.MephistoI18n});
    };
    const caught = async (p) => { try { return {ok: await p}; } catch (e) { return {e}; } };
    const ver = async (r) => JSON.parse(await get(r, 'manifest.json')).version;
    const r = await base('3.1.331'), store = {};
    const first = await caught(load(r, {running: '3.1.331', latest: '3.1.332', store}).install());
    store.mephisto_installed_version = first.ok && first.ok.installed;   // what Settings records before it reloads
    // the reload never ran: Chrome still runs 3.1.331 over a folder that holds 3.1.332
    const again = await caught(load(r, {running: '3.1.331', latest: '3.1.332', store}).install());
    const bk = JSON.parse(await get(r, '.mephisto-backup/manifest.json') || 'null');
    ok('UPDATER-4: Install again answers "already there, reload" and writes nothing',
       again.ok && again.ok.already === true && again.ok.reload === true && again.ok.version === '3.1.332' && !r.kids.has('.mephisto-staging'),
       again.ok || (again.e && again.e.message));
    ok('UPDATER-4: ...so the backup is still the one of v3.1.331 Roll Back needs',
       bk && bk.version === '3.1.331' && await get(r, '.mephisto-backup/3.1.331/lib/chess.js') === 'lib/chess.js 3.1.331', bk);
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = g.indexOf('const res = await MephistoUpdater.install(say);'), blk = g.slice(a, g.indexOf('} else if (res.already) {', a));
    ok('UPDATER-4: Settings says so and reloads the extension for that answer',
       a > 0 && /if \(res\.already && res\.reload\)/.test(blk) && /\bt\('set\.update_in_folder'/.test(blk) && /return true;/.test(blk)
       && /if \(await fn\(\)\) \{\s*setTimeout\(\(\) => chrome\.runtime\.reload\(\), 1500\);/.test(g), blk.slice(0, 200));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json'));
    ok('UPDATER-4: ...in every language, with its {version}', locs.length === 14 && locs.every(f => /\{version\}/.test(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))['set.update_in_folder'] || '')));
})().catch(e => { fails++; console.log('FAIL UPDATER-4 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 UPDATER-6: a write failure part-way through putting files in place is MPH-U18, never "nothing was changed" ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { if (f.fail) throw new Error('Simulated write failure'); f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    // a stored (method 0) zip of {path: text}
    const zip = (files) => {
        const parts = [], cd = []; let off = 0;
        for (const [name, text] of files) {
            const nb = enc(name), data = enc(text), lh = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nb.length, true);
            c.setUint32(0, 0x02014b50, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), nb, data); cd.push(new Uint8Array(c.buffer), nb); off += 30 + nb.length + data.length;
        }
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
        e.setUint32(12, cd.reduce((a, b) => a + b.length, 0), true); e.setUint32(16, off, true);
        const all = [...parts, ...cd, new Uint8Array(e.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const NAME = 'Mephisto Chess Extension', GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v, extra) => JSON.stringify(Object.assign({name: NAME, version: v}, extra || {}));
    const CODE = ['lib/chess.js', 'src/popup/popup.js', 'src/scripts/content-script.js'];
    const release = (v, extra = []) => zip([...[...CODE, ...extra].map(p => [`Mephisto-${v}/${p}`, `${p} ${v}`]), [`Mephisto-${v}/manifest.json`, man(v)], [`Mephisto-${v}/${GLUE}`, 'g1\n']]);
    const base = async (v, extra) => { const r = mkdir(); await put(r, 'manifest.json', man(v, extra)); for (const p of CODE) await put(r, p, `${p} ${v}`); await put(r, GLUE, 'g1\n'); return r; };
    const isNewer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
    // the REAL updater over `root`; `running` is the manifest Chrome runs, `latest` the newest release, `store` chrome.storage.local
    const load = (root, {running, latest, key, store = {}, extra = []}) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const buf = release(latest, extra);
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            fetch: async () => ({ok: true, headers: {get: () => String(buf.byteLength)}, body: new Blob([buf]).stream()}),
            chrome: {runtime: {getManifest: () => Object.assign({name: NAME, version: running}, key ? {key} : {}),
                               sendMessage: (m, cb) => cb({latest, newer: isNewer(latest, running), asset: 'https://example.invalid/u.zip'})},
                     permissions: {contains: async () => true},
                     storage: {local: {get: async (k) => Object.assign({auto_update: true}, store), set: async (o) => { Object.assign(store, o); }}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p; { const f0 = c.fetch; c.fetch = async (u, o) => { if (!/^probe:/.test(u)) return f0(u, o); const k = root.kids.get(u.slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = new TextDecoder().decode(k.bytes); return {ok: true, text: async () => t}; }; } // audit 3.1.332 UPDATER-1: the loaded folder serves what is written into it
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return Object.assign(vm.runInContext('MephistoUpdater', c), {I: c.MephistoI18n});
    };
    const caught = async (p) => { try { return {ok: await p}; } catch (e) { return {e}; } };
    const ver = async (r) => JSON.parse(await get(r, 'manifest.json')).version;
    const fileAt = async (r, path) => { const parts = path.split('/'), n = parts.pop(); let d = r; for (const p of parts) d = await d.getDirectoryHandle(p); return d.kids.get(n); };
    // Install: lib/chess.js goes in, then src/popup/popup.js fails
    let r = await base('3.1.331');
    (await fileAt(r, 'src/popup/popup.js')).fail = true;
    const mid = await caught(load(r, {running: '3.1.331', latest: '3.1.332'}).install());
    ok('UPDATER-6: Install that fails after a file went in is MPH-U18, marked partial, with the browser\'s text in the log only',
       mid.e && mid.e.code === 'MPH-U18' && mid.e.partial === true && /Simulated write failure/.test(mid.e.message) && await get(r, 'lib/chess.js') === 'lib/chess.js 3.1.332',
       mid.e ? [mid.e.code, mid.e.message] : mid.ok);
    // Finish over the same folder, failing again part-way; then Roll Back, failing part-way
    const fin = await caught(load(r, {running: '3.1.331', latest: '3.1.332'}).finishStaged());
    (await fileAt(r, 'src/popup/popup.js')).fail = false;
    (await fileAt(r, 'src/scripts/content-script.js')).fail = true;
    const back = await caught(load(r, {running: '3.1.331', latest: '3.1.332'}).rollback());
    ok('UPDATER-6: ...and so are Finish Interrupted Update and Roll Back when they stop part-way',
       fin.e && fin.e.code === 'MPH-U18' && fin.e.partial && back.e && back.e.code === 'MPH-U18' && back.e.partial,
       [fin.e && fin.e.code, back.e && back.e.code]);
    // a failure on the very first write left the folder as it was: not partial
    r = await base('3.1.331');
    (await fileAt(r, 'lib/chess.js')).fail = true;
    const first = await caught(load(r, {running: '3.1.331', latest: '3.1.332'}).install());
    ok('UPDATER-6: a failure on the first file is not MPH-U18 (nothing in the folder changed)',
       first.e && !first.e.code && !first.e.partial && await get(r, 'lib/chess.js') === 'lib/chess.js 3.1.331', first.e && [first.e.code, first.e.message]);
    // Settings: no "Nothing was changed." after a partial failure, the section drawn again, then the line
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const said = [], c = vm.createContext({console: {warn() {}}, said, renders: 0,
        MephistoI18n: {errMsg: (e) => e.code + ': msg', t: (k, en) => en}});
    vm.runInContext('var st = {}; var say = (t) => said.push(t); var render = async () => { renders++; say("drawn"); };\n' + ['oops', 'failed'].map(n => declSrc(g, n)).join('\n') + '\nvar o = oops, f = failed;', c);
    const coded = c.o({code: 'MPH-U16'}, 'x', true), part = c.o({code: 'MPH-U18', partial: true}, 'x', true);
    await c.f(part);
    ok('UPDATER-6: Settings drops "Nothing was changed." for a partial failure only, and shows the line after drawing the section again',
       /Nothing was changed\.$/.test(coded) && part === 'MPH-U18: msg' && c.renders === 1 && said.join('|') === 'drawn|MPH-U18: msg', [coded, part, said]);
    ok('UPDATER-6: a failure also puts Choose Folder back on offer (SIMP-UPDBTN), the likeliest fix for a failed write', c.st.forceFolder === true);
    ok('UPDATER-6: ...for Install, Roll Back and Finish alike',
       ["t('set.upd_install_failed', 'Update failed, and nothing was changed')", "t('set.upd_rollback_failed', 'Roll back failed, and nothing was changed')",
        "t('set.upd_finish_failed', 'Could not finish the update, and nothing was changed')"]
           .every(f => g.includes('}, ' + f + ')')) && g.includes('await failed(oops(e, fallback, true));'));
})().catch(e => { fails++; console.log('FAIL UPDATER-6 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 BOTGAMES-1: Bot Tricks plays only from the standard start, and stops at the first desync ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const at = bsrc.indexOf('func: (req) => {', bsrc.indexOf('async function botExploit('));
    const body = bsrc.slice(at + 'func: '.length, bsrc.indexOf('\n    },\n  });', at) + 6);
    const c = vm.createContext({setTimeout}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/bot-games.js', 'utf8'), c);
    // the page board stand-in: like chess.com's game.move(), a refused SAN does nothing and throws nothing
    vm.runInContext(`var board; var document = {querySelector: () => board};
        function setBoard(fen) { const x = new Chess(undefined, fen); board = {chess: x, game: {
            getPlayingAs: () => 1, getOptions: () => ({flipped: false}), agreeDraw() {},
            getFEN: () => x.fen(), move: (m) => { try { x.move(m); } catch (e) { /* refused */ } }}}; }
        var botFunc = ${body};`, c);
    const scholars = vm.runInContext(`self.MephistoBotGames.find(g => g.id === 'scholars').moves`, c);
    const run = async (fen, between) => {
        vm.runInContext(`setBoard(${JSON.stringify(fen)})`, c);
        const r = vm.runInContext(`botFunc({what: 'mate', moves: ${JSON.stringify(scholars)}, winner: 'white', delay: 0})`, c);
        if (between) vm.runInContext(between, c);
        for (let k = 0; k < 20; k++) await new Promise(res => setTimeout(res, 1));
        return {r, hist: vm.runInContext('board.chess.history()', c), mate: vm.runInContext('board.chess.isCheckmate()', c)};
    };
    const std = await run('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    ok('BOTGAMES-1: from the standard start the line still plays through to mate', std.r.ok && std.mate && std.hist.length === 7, std);
    const c960 = await run('bbqnnrkr/pppppppp/8/8/8/8/PPPPPPPP/BBQNNRKR w - - 0 1');
    ok('BOTGAMES-1: a Chess960 start with white to move at move 1 is refused before a move is made',
       !c960.r.ok && c960.r.why === 'not-move-1' && c960.hist.length === 0, c960);
    const noCastle = await run('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1');
    ok('BOTGAMES-1: a set-up of the start without castling rights is refused too', !noCastle.r.ok && noCastle.r.why === 'not-move-1', noCastle);
    // a piece moved by hand (1...d5) before the replay's next move: the line's "e5" would now push WHITE's pawn, and
    // the replay would go on handing moves to the wrong side
    const desync = await run('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', `board.game.move('d5')`);
    ok('BOTGAMES-1: a move made on the board mid-replay stops the replay, no line move lands after it',
       desync.r.ok && JSON.stringify(desync.hist) === JSON.stringify(['e4', 'd5']), desync.hist);
    // a mating line belongs to one colour: played from the other seat it mates the user
    const seat = (n, winner) => { vm.runInContext(`setBoard('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'); board.game.getPlayingAs = () => ${n};`, c);
        const r = vm.runInContext(`botFunc({what: 'mate', moves: [], winner: ${JSON.stringify(winner)}, delay: 0})`, c); return `${r.ok} ${r.why || ''} ${r.side}`; };
    const seats = [seat(1, 'white'), seat(2, 'white'), seat(1, 'black'), seat(2, 'black'), seat(2, null)];
    ok('BOT-GUARD: a line that wins for the other colour is refused, with our colour in the answer; a drawn line fits both',
       seats.slice(1, 3).join() === 'false wrong-colour black,false wrong-colour white' && [0, 3, 4].every(i => !/wrong-colour/.test(seats[i])), seats);
    // the guard in front of the injection, real botExploit: a live game on the same site has the same board element
    const g = vm.createContext({stored: 'true', ran: [], chrome: {}});
    g.chrome = {storage: {local: {get: async () => g.stored === null ? {} : {bot_tricks: g.stored}}}, scripting: {executeScript: async (o) => { g.ran.push(o); return [{result: {ok: true, did: 'x'}}]; }}};
    vm.runInContext(decls(bsrc, ['BOT_PAGE_RE', 'botExploit']), g);
    const guard = async (url, stored = 'true') => { g.stored = stored; g.ran.length = 0; g.tab = url === null ? undefined : {id: 5, url};
        const r = await vm.runInContext(`botExploit(tab, {what: 'draw'})`, g); return `${r.ok} ${r.why || ''} ${g.ran.length}`; };
    const bot = 'https://www.chess.com/play/computer', elsewhere = [];
    for (const url of ['https://www.chess.com/game/live/123', 'https://www.chess.com/play/online/new', 'https://www.chess.com/play/computers', 'https://example.com/?x=https://www.chess.com/play/computer', '', null]) elsewhere.push(await guard(url));
    ok('BOT-GUARD: a live game, any other page or no tab is refused, and nothing is run in it', elsewhere.every(x => x === 'false not-computer-page 0'), elsewhere);
    const off = [await guard(bot, null), await guard(bot, 'false')];
    ok('BOT-GUARD: with the setting off, or never set, the computer page is refused too', off.every(x => x === 'false not-enabled 0'), off);
    const on = [await guard(bot), await guard(bot + '?bot=x'), await guard(bot + '/komodo')];
    ok('BOT-GUARD: on the computer page with the setting on the trick runs in that tab', on.every(x => x === 'true  1') && g.ran[0].target.tabId === 5 && g.ran[0].world === 'MAIN', on);
})().catch(e => { fails++; console.log('FAIL BOTGAMES-1 check threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.332 BACKGROUND-1: one review ply without a commentary field costs one empty string, not the whole review ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const src = ['ccrWalk', 'ccrSub', 'ccrSubs', 'ccrNum', 'ccrStr', 'ccrAlg', 'ccrZig', 'ccrSigned', 'ccrIsMsg', 'ccrText', 'ccrDecodeReview', 'ccrDecodeFrames']
        .map(n => declSrc(b, n)).join('\n');
    const d = new Function(src + '; return {ccrDecodeReview, ccrText};')();
    const vi = (n) => { const o = []; while (n > 127) { o.push((n & 127) | 128); n >>>= 7; } o.push(n); return o; };
    const vf = (f, n) => [...vi(f * 8), ...vi(n)], mf = (f, bytes) => [...vi(f * 8 + 2), ...vi(bytes.length), ...bytes];
    const txt = [...'A fine move'].map(ch => ch.charCodeAt(0));
    // a played-move annotation: f1 squares, f4.f1 score (zigzag 40 = +20), f5 commentary only when given
    const ply = (comment) => mf(3, mf(2, [...mf(1, [...vf(1, 13), ...vf(2, 29)]), ...mf(4, mf(1, vf(1, 40))), ...(comment ? mf(5, mf(1, comment)) : [])]));
    let r, err = null;
    try { r = d.ccrDecodeReview(Uint8Array.from(mf(2, mf(3, [...ply(txt), ...ply(null), ...ply(txt)])))); } catch (e) { err = e.message; }
    ok('BACKGROUND-1: a review whose middle ply has no f5 commentary still decodes (no throw)', err === null, err);
    ok('...the uncommented ply reads an empty commentary, its neighbours keep theirs, and every score survives',
       !err && JSON.stringify(r.moves.map(m => [m.commentary, m.cp, m.from, m.to])) === JSON.stringify([['A fine move', 20, 'e2', 'e4'], ['', 20, 'e2', 'e4'], ['A fine move', 20, 'e2', 'e4']]),
       err || r.moves);
    ok('...ccrText(null) is an empty string', (() => { try { return d.ccrText(null) === ''; } catch (e) { return false; } })());
}
// ---- audit 3.1.332 BACKGROUND-2: concurrent panelTabs updates from different tabs are all kept ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    // the REAL worker, with its onMessage / onRemoved / storage.onChanged listeners captured; storage.session is
    // a FIFO queue like Chrome's (ops run in issue order, callbacks after), so get A, get B, set A, set B is possible
    const listeners = {msg: [], removed: [], changed: []};
    let store = {}; const q = []; let busy = false, pending = 0;
    const pump = () => { if (busy || !q.length) return; busy = true; setTimeout(() => { q.shift()(); busy = false; pump(); }, 1); };
    const clone = (o) => JSON.parse(JSON.stringify(o));
    const session = {
        get(k, cb) { pending++; return new Promise(res => { q.push(() => { const s = {}; if (k in store) s[k] = clone(store[k]); setTimeout(() => { pending--; cb && cb(s); res(s); }, 0); }); pump(); }); },
        set(o, cb) { pending++; return new Promise(res => { q.push(() => { Object.assign(store, clone(o)); setTimeout(() => { pending--; cb && cb(); res(); }, 0); }); pump(); }); },
    };
    const ev = (arr) => ({addListener: (f) => arr.push(f), removeListener() {}, hasListener: () => false});
    const anyEv = () => ({addListener() {}, removeListener() {}, hasListener: () => false});
    const handler = {get: (t, p) => (p in t ? t[p] : (t[p] = new Proxy(function () {}, handler)))};
    const auto = () => new Proxy(function () {}, {get: (t, p) => p === 'then' ? undefined : (/^on[A-Z]/.test(p) ? anyEv() : auto()), apply: () => undefined});
    const chrome = new Proxy({
        runtime: new Proxy({onMessage: ev(listeners.msg), sendMessage() {}, lastError: undefined, getURL: (p) => p, id: 'x',
                            getManifest: () => ({version: '0'}), getContexts: async () => []}, {get: (t, p) => p in t ? t[p] : (/^on[A-Z]/.test(p) ? anyEv() : auto())}),
        tabs: new Proxy({onRemoved: ev(listeners.removed), query: (o, cb) => cb && cb([]), sendMessage() {}}, {get: (t, p) => p in t ? t[p] : (/^on[A-Z]/.test(p) ? anyEv() : auto())}),
        storage: {session, onChanged: ev(listeners.changed),
                  local: {get: (k, cb) => { cb && cb({}); return Promise.resolve({}); }, set: (o, cb) => { cb && cb(); return Promise.resolve(); }, remove() {}}},
    }, {get: (t, p) => p in t ? t[p] : auto()});
    let loadErr = null;
    try {
        const c = vm.createContext({chrome, console: {log() {}, warn() {}, error() {}, debug() {}, info() {}}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
            Promise, URL, TextDecoder, TextEncoder, fetch: async () => { throw new Error('no net'); }, self: {}, navigator: {userAgent: ''}, importScripts() {}, AbortController});
        c.globalThis = c;
        vm.runInContext(b, c, {filename: 'background-script.js'});
    } catch (e) { loadErr = e.message; }
    const msgL = listeners.msg[0], rmL = listeners.removed[0];
    if (!msgL || !rmL) { ok('BACKGROUND-2: the worker loads and registers its listeners', false, loadErr); return; }
    // done when no storage op is queued or awaiting its callback across a few idle turns (timing-free: the suite runs loaded)
    const settle = async () => { for (let idle = 0, n = 0; idle < 5 && n < 2000; n++) { await new Promise(r => setTimeout(r, 2)); idle = pending ? 0 : idle + 1; } };
    const panel = (state, tab) => msgL({panelState: state}, {tab: {id: tab}}, () => {});
    store = {panelTabs: {7: 1}}; panel('open', 11); rmL(7); await settle();
    ok('BACKGROUND-2: tab 11 opening its panel while tab 7 closes keeps 11 and drops 7', JSON.stringify(store.panelTabs) === '{"11":1}', store.panelTabs);
    store = {panelTabs: {}}; panel('open', 11); panel('open', 12); panel('open', 13); await settle();
    ok('...three tabs opening at once are all remembered', JSON.stringify(store.panelTabs) === '{"11":1,"12":1,"13":1}', store.panelTabs);
    store = {panelTabs: {5: 1}}; panel('closed', 5); panel('open', 9); await settle();
    ok('...a panel closed while another tab opens is not written back (no unwanted reopen)', JSON.stringify(store.panelTabs) === '{"9":1}', store.panelTabs);
    store = {panelTabs: {}}; panel('open', 11); listeners.changed.forEach(f => { try { f({ui_mode: {newValue: 'popup'}}, 'local'); } catch (e) {} }); await settle();
    ok('...switching to toolbar-popup mode clears every tab, even one whose open was still in flight', JSON.stringify(store.panelTabs) === '{}', store.panelTabs);
})().catch(e => { fails++; console.log('FAIL BACKGROUND-2 check threw: ' + (e && e.stack || e)); });
// ---- a tablebase probe reads each position once, and what it keeps is always the position on the board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console: {log() {}, warn() {}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/syzygy.js', 'utf8'), c);
    const calls = {board: 0, moves: 0, move: 0};
    for (const k of Object.keys(calls)) { const real = c.Chess.prototype[k]; c.Chess.prototype[k] = function (...a) { calls[k]++; return real.apply(this, a); }; }
    // Stand-in tables that look at the board they are handed, as the real ones do, and against a board of their
    // own when `check` is on. DTZ tables hold one side to move, so White's positions are searched one move deeper.
    let check = false, stale = null, looked = 0;
    const look = (b) => {
        if (!check) return;
        looked++;
        const fresh = new c.Chess('chess', b.c.fen()), men = fresh.board().flat().filter(Boolean);
        const at = (p) => 'abcdefgh'.indexOf(p.square[0]) + 8 * (p.square[1] - 1);
        const same = b.fen() === fresh.fen() && b.turnWhite() === (fresh.turn() === 'w') && b.menCount() === men.length
            && b.epSquare() === (fresh.fen().split(' ')[3] !== '-') && b.isCheckmate() === fresh.isCheckmate()
            && b.allMoves().map(m => m.lan).join() === fresh.moves({verbose: true}).map(m => m.lan).join()
            && [...'pnbrqk'].every((t, i) => [true, false].every(w => b.squaresOf(i + 1, w).join()
                === men.filter(p => p.type === t && p.color === (w ? 'w' : 'b')).map(at).join()));
        if (!same) stale = stale || [b.fen(), fresh.fen()];
    };
    const probe = (fen) => {
        const tb = new c.MephistoSyzygy.Tablebase(c.Chess);
        tb.wdl = new Proxy({}, {get: () => ({probeWdlTable: (b) => { look(b); return b.turnWhite() ? 2 : -2; }})});
        tb.dtz = new Proxy({}, {get: () => ({probeDtzTable: (b) => { look(b); return b.turnWhite() ? [0, -1] : [4, 1]; }})});
        return tb.probeResponse(fen);
    };
    const r = probe('8/8/8/3k4/8/8/4R3/4K3 w - - 0 1');
    const nodes = calls.move + 1;   // the root and every position a move led to
    ok('a KRvK probe copies the board and lists the moves at most once per position it visits',
       r.moves.length > 10 && nodes > 30 && calls.board <= nodes && calls.moves <= nodes, {...calls, nodes});
    check = true;
    // quiet, a promotion with captures, en passant, and a side in check
    for (const fen of ['8/8/8/3k4/8/8/4R3/4K3 w - - 0 1', '1n6/P7/8/8/8/2k5/8/K7 w - - 3 40', '8/8/8/3pP3/8/1k6/8/4K3 w - d6 0 1', '8/8/8/8/3pP3/1k6/8/4K3 b - e3 0 1', '4k3/8/8/8/8/8/4q3/R3K3 w - - 9 50']) {
        try { probe(fen); } catch (e) { stale = stale || [fen, e.message]; }
    }
    ok('...and a table is always shown the position on the board, after every move and take-back', !stale && looked > 100, stale || looked);
}
// ---- audit 3.1.332 SYZYGY-1: a checkmating move is a loss at any halfmove clock, so mate in 1 at halfmove 99 ranks first ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const c = vm.createContext({console: {log() {}, warn() {}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/syzygy.js', 'utf8'), c);
    const S = c.MephistoSyzygy;
    // KRQ v KN, White to move at halfmove 99: a7a8 mates; Qxd2 is a zeroing capture into a loss.
    // Stub tables like the real 3-4-5 set: White wins (dtz 1), a mated Black has dtz -1, any other Black position -2.
    const MATE_FEN = '7k/R7/6K1/8/8/8/3n4/3Q4 w - - 99 120', MATED_FEN = 'R6k/8/6K1/8/8/8/8/8 b - - 100 120';
    const answer = (fen) => {
        const tb = new S.Tablebase(c.Chess);
        tb.probeWdl = (b) => (b.turnWhite() ? 2 : -2);
        tb.probeDtz = (b) => (b.turnWhite() ? 1 : b.isCheckmate() ? -1 : -2);
        try { return tb.probeResponse(fen); } catch (e) { return {error: String(e.message)}; }
    };
    const r = answer(MATE_FEN);
    const mate = r.moves?.find(m => m.uci === 'a7a8');
    ok('SYZYGY-1 (332): at halfmove 99 the mating move reads loss, not blessed-loss', mate?.category === 'loss' && mate?.checkmate === true, mate);
    ok('SYZYGY-1 (332): ...and ranks first, ahead of the zeroing capture d1d2 (it played Qxd2)', r.moves?.[0]?.uci === 'a7a8', r.moves?.slice(0, 2));
    ok('SYZYGY-1 (332): ...a quiet rook move still reads blessed-loss (the 50-move rule is unchanged)',
       r.moves?.find(m => m.uci === 'a7b7')?.category === 'blessed-loss', r.moves?.find(m => m.uci === 'a7b7'));
    const rm = answer(MATED_FEN);
    ok('SYZYGY-1 (332): a checkmated root at halfmove 100 reads loss', rm.category === 'loss' && (rm.moves || []).length === 0, rm);
    ok('SYZYGY-1 (332): halfmoveCategory keeps a mate a loss and still demotes a non-mate',
       S.halfmoveCategory('loss', -1, 100, true) === 'loss' && S.halfmoveCategory('loss', -1, 100) === 'blessed-loss');
    // the online merge into a WDL-only local answer: lichess sends dtz -1 and dtm null for the mate
    Object.assign(c, {setTimeout, clearTimeout, AbortController, AbortSignal});
    try { vm.runInContext(`var TABLEBASE_HOST = 'https://tb', lichess_blocked = () => false, lichess_note_response = () => {};
        var fetch = async () => ({ok: true, json: async () => ({dtm: 1, dtz: 1, category: 'win', moves: [
            {uci: 'a7a8', category: 'loss', dtz: -1, dtm: null, checkmate: true}, {uci: 'd1d2', category: 'loss', dtz: -2, dtm: -2, zeroing: true},
            {uci: 'a7b7', category: 'loss', dtz: -2, dtm: -4}]})});\n`
        + decls(bg, ['tbMergeOnlineDtm']) + 'this.merge = tbMergeOnlineDtm;', c); }
    catch (e) { console.log('slice threw: ' + e.message); }
    (async () => {
        const local = {category: 'win', dtz: null, source: 'local', moves: [
            {uci: 'a7b7', category: 'loss', dtz: null, checkmate: false, zeroing: false},
            {uci: 'd1d2', category: 'loss', dtz: null, checkmate: false, zeroing: true},
            {uci: 'a7a8', category: 'loss', dtz: null, checkmate: true, zeroing: false}]};
        try { await c.merge(local, MATE_FEN, 'standard'); } catch (e) { local.err = String(e.message); }
        ok('SYZYGY-1 (332): a WDL-only answer given online distances keeps the mate a loss and ranks it first',
           local.moves[0].uci === 'a7a8' && local.moves[0].category === 'loss', local.moves);
        const root = {category: 'loss', dtz: null, source: 'local', moves: []};
        Object.assign(c, {fetch: async () => ({ok: true, json: async () => ({dtz: -1, category: 'loss', checkmate: true, moves: []})})});
        try { await c.merge(root, MATED_FEN, 'standard'); } catch (e) { root.err = String(e.message); }
        ok('SYZYGY-1 (332): ...and a mated root given its online dtz at halfmove 100 stays a loss', root.category === 'loss' && root.dtz === -1, root);
    })();
    // the native host's do_tbprobe over the same stub tables
    const py = `import ast, sys, os
src = open(sys.argv[1], encoding='utf-8-sig').read()
keep = {'_tb_cache', '_TB_CATEGORY', '_tb_halfmove_category', 'do_tbprobe'}
body = [n for n in ast.parse(src).body if (isinstance(n, ast.FunctionDef) and n.name in keep)
        or (isinstance(n, ast.Assign) and any(getattr(t, 'id', '') in keep for t in n.targets))]
g = {'os': os}
exec(compile(ast.Module(body=body, type_ignores=[]), 'host', 'exec'), g)
class TB:
    def probe_wdl(self, b): return 2 if b.turn else -2
    def probe_dtz(self, b): return 1 if b.turn else (-1 if b.is_checkmate() else -2)
g['_tb_open'] = lambda p: TB()
r = g['do_tbprobe']({'fen': sys.argv[2], 'path': 'x'})
m = g['do_tbprobe']({'fen': sys.argv[3], 'path': 'x'})
print(r['moves'][0]['uci'], r['moves'][0]['category'], m['category'])`;
    const hr = require('child_process').spawnSync('python3', ['-I', '-B', '-c', py, ROOT + '/native-host/uci-native-host.py', MATE_FEN, MATED_FEN], {encoding: 'utf8'});
    if (/No module named 'chess'/.test(hr.stderr || '')) console.log('ok   SYZYGY-1 (332): native host check skipped (no python-chess)');
    else ok('SYZYGY-1 (332): the native host answers the same: mate a7a8 first as loss, the mated root a loss',
            (hr.stdout || '').trim() === 'a7a8 loss loss', (hr.stdout || '') + (hr.stderr || '').slice(-300));
}
// ---- audit 3.1.332 UPDATER-1: another copy at the SAME version is not the loaded folder either: proven by a file it serves ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    const zip = (files) => {
        const parts = [], cd = []; let off = 0;
        for (const [name, text] of files) {
            const nb = enc(name), data = enc(text), lh = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46));
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nb.length, true);
            c.setUint32(0, 0x02014b50, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), nb, data); cd.push(new Uint8Array(c.buffer), nb); off += 30 + nb.length + data.length;
        }
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
        e.setUint32(12, cd.reduce((a, b) => a + b.length, 0), true); e.setUint32(16, off, true);
        const all = [...parts, ...cd, new Uint8Array(e.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const NAME = 'Mephisto Chess Extension', GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v) => JSON.stringify({name: NAME, version: v});
    const CODE = ['lib/chess.js', 'src/popup/popup.js', 'src/scripts/content-script.js'];
    const release = (v) => zip([...CODE.map(p => [`Mephisto-${v}/${p}`, `${p} ${v}`]), [`Mephisto-${v}/manifest.json`, man(v)], [`Mephisto-${v}/${GLUE}`, 'g1\n']]);
    const base = async (v) => { const r = mkdir(); await put(r, 'manifest.json', man(v)); for (const p of CODE) await put(r, p, `${p} ${v}`); await put(r, GLUE, 'g1\n'); return r; };
    // the REAL updater: `stored` is the handle IndexedDB holds, `served` the folder Chrome loaded (what chrome-extension:// URLs read)
    const load = (stored, served, store) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(stored), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const buf = release('3.1.333');
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            fetch: async (u) => {
                if (/^ext:\//.test(u)) { const k = served.kids.get(u.slice(5)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = dec(k.bytes); return {ok: true, text: async () => t}; }
                return {ok: true, headers: {get: () => String(buf.byteLength)}, body: new Blob([buf]).stream()}; },
            chrome: {runtime: {getManifest: () => ({name: NAME, version: '3.1.332'}), getURL: (p) => 'ext:/' + p,
                               sendMessage: (m, cb) => cb({latest: '3.1.333', newer: true, asset: 'https://example.invalid/u.zip'})},
                     permissions: {contains: async () => true},
                     storage: {local: {get: async () => Object.assign({auto_update: true}, store), set: async (o) => { Object.assign(store, o); }}}}});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return Object.assign(vm.runInContext('MephistoUpdater', c), {I: c.MephistoI18n});
    };
    const caught = async (p) => { try { return {ok: await p}; } catch (e) { return {e}; } };
    const ver = async (r) => JSON.parse(await get(r, 'manifest.json')).version;
    const probeLeft = (r) => [...r.kids.keys()].some(k => /probe/.test(k));
    // the zip extracted twice (or the copy the 3.1.331 bug updated, next to a real folder installed by hand): both 3.1.332
    const real = await base('3.1.332'), copy = await base('3.1.332');
    const U = load(copy, real, {mephisto_installed_version: '3.1.332'});
    const a = await caught(U.install());
    ok('UPDATER-1 (3.1.332): Install through a stored handle on a same-version copy is MPH-U19 and writes nothing there',
       a.e && a.e.code === 'MPH-U19' && await ver(copy) === '3.1.332' && await ver(real) === '3.1.332'
       && !copy.kids.has('.mephisto-staging') && !copy.kids.has('.mephisto-backup') && !probeLeft(copy) && !probeLeft(real), a.e ? a.e.message : a.ok);
    const pick = await caught(U.verifyFolder(copy));
    ok('UPDATER-1 (3.1.332): ...picking that copy is refused the same way, and the user sees the translated line',
       pick.e && pick.e.code === 'MPH-U19' && U.I.errMsg(pick.e) === 'MPH-U19: ' + JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'))['err.U19'], pick.e ? U.I.errMsg(pick.e) : pick.ok);
    // a staging left in the wrong copy is not finished there either
    await put(copy, '.mephisto-staging/.mephisto-staged.json', JSON.stringify({version: '3.1.333', from: '3.1.332', paths: ['lib/chess.js']}));
    await put(copy, '.mephisto-staging/lib/chess.js', 'lib/chess.js 3.1.333');
    const f = await caught(load(copy, real, {}).finishStaged());
    ok('UPDATER-1 (3.1.332): Finish Interrupted Update on a wrong copy is MPH-U19 and writes nothing', f.e && f.e.code === 'MPH-U19' && await get(copy, 'lib/chess.js') === 'lib/chess.js 3.1.332', f.e ? f.e.code : f.ok);
    // the loaded folder itself installs, and the check file does not stay behind
    const b = await caught(load(real, real, {}).install());
    ok('UPDATER-1 (3.1.332): the folder Chrome loaded installs the release, and leaves no check file behind',
       b.ok && b.ok.installed === '3.1.333' && await ver(real) === '3.1.333' && await get(real, 'lib/chess.js') === 'lib/chess.js 3.1.333' && !probeLeft(real), b.e ? b.e.message : b.ok);
})().catch(e => { fails++; console.log('FAIL UPDATER-1 (3.1.332) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.335 BACKGROUND1-1: the review socket never borrows a discarded or frozen tab ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const ccr = ['CCR_BUSY_PATH', 'ccrCalmTab', 'ccrEnsureTab'].map(n => declSrc(bg, n)).join('\n');
    const run = (tabs) => {
        const created = [];
        const c = vm.createContext({URL, ccrWaitComplete: async () => {}, chrome: {tabs: {
            query: async () => tabs.map((t, i) => Object.assign({id: i + 1}, t)),
            create: async (o) => { created.push(o); return {id: 99}; }}}});
        vm.runInContext(ccr, c);
        return vm.runInContext('ccrEnsureTab()', c).then(r => ({r, created}));
    };
    Promise.all([
        run([{url: 'https://www.chess.com/analysis', discarded: true}]),
        run([{url: 'https://www.chess.com/home', frozen: true}]),
        run([{url: 'https://www.chess.com/analysis', discarded: true}, {url: 'https://www.chess.com/home', discarded: false, frozen: false}]),
    ]).then(([disc, froz, mixed]) => {
        ok('BACKGROUND1-1 (3.1.335): a discarded calm tab is skipped and a background tab is spawned', disc.r.spawned && disc.created.length === 1 && disc.created[0].active === false, disc.r);
        ok('BACKGROUND1-1 (3.1.335): a frozen calm tab is skipped and a background tab is spawned', froz.r.spawned && froz.created.length === 1, froz.r);
        ok('BACKGROUND1-1 (3.1.335): a live calm tab is still borrowed past a discarded one', mixed.r.tab && mixed.r.tab.id === 2 && !mixed.r.spawned && mixed.created.length === 0, mixed.r);
    });
}
(async () => {
    // CDP_PRESS_AT_PATH_END pressed at lastDrawn even when cdpMove cut the path short. A tab that
    // stops answering mouseMoved mid-path (hidden, minimised, or a renderer slower than
    // CDP_MOVE_ACK_MS) leaves lastDrawn on the first waypoint, next to the PREVIOUS click's square,
    // and the press landed there: on autoplay's first click that selects the piece moved last turn.
    // The real click path is run against a fake debugger, as the CDP-move-ack block does.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const region = b.slice(b.indexOf('const attached = new Set();'), b.indexOf('chrome.debugger.onDetach?.addListener'))
        .replace('CDP_MOVE_ACK_MS = 1000', 'CDP_MOVE_ACK_MS = 60')
        .replace('CDP_CLICK_GRACE_MS = 3000', 'CDP_CLICK_GRACE_MS = 60000')
        .replace('ATTACH_SETTLE_MS = 450', 'ATTACH_SETTLE_MS = 0');
    ok('BACKGROUND2-1 (3.1.335): the slice holds the click path and the press-at-path-end toggle',
       /function cdpClick\(/.test(region) && /async function cdpMove\(/.test(region)
       && /CDP_MOVE_ACK_MS = 60/.test(region) && /const CDP_PRESS_AT_PATH_END = true;/.test(region));
    const quiet = (f, ms) => { const t = setTimeout(f, ms); t.unref && t.unref(); return t; };
    const state = {hover: 'fast'}, sent = [];
    const chromeStub = {runtime: {lastError: null}, debugger: {
        attach: (t, v, cb) => cb(),
        sendCommand: (t, m, p, cb) => {
            sent.push({type: p.type, x: p.x, y: p.y});
            if (p.type === 'mouseMoved' && state.hover === 'never') return;   // a tab that is not painting
            setTimeout(cb, 0);
        }}};
    const api = new Function('chrome', 'setTimeout', 'clearTimeout',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0;'
        + 'const CDP_HUNG_MS = 1e9;' + region
        + 'return {cdpClick, moveStalled, lastDrawn};')(chromeStub, quiet, clearTimeout);
    const near = (p, x, y) => p && Math.hypot(p.x - x, p.y - y) <= 0.01;
    const presses = () => sent.filter(e => e.type === 'mousePressed' || e.type === 'mouseReleased');
    // the rig's timers are unref'd (a never-answered move leaves its long timers behind), so hold the
    // loop open while the clicks run or node exits before the first sleep wakes
    const keep = setInterval(() => {}, 1000);
    try {
        // 1. a rendering tab: the path completes and the press sits on its last waypoint (the feature)
        await api.cdpClick(7, 400, 600, 300);
        const moves1 = sent.filter(e => e.type === 'mouseMoved');
        const last1 = moves1[moves1.length - 1], pr1 = presses();
        ok('BACKGROUND2-1 (3.1.335): a completed path still presses and releases on its last drawn point',
           moves1.length >= 2 && pr1.length === 2 && pr1.every(p => near(p, last1.x, last1.y))
           && Math.hypot(last1.x - 400, last1.y - 600) < 3, {last1, pr1});
        // 2. the tab stops painting mid-path: one hover goes out, never answers, the path is abandoned
        sent.length = 0; state.hover = 'never';
        await api.cdpClick(7, 400, 280, 300);
        const pr2 = presses(), mv2 = sent.filter(e => e.type === 'mouseMoved');
        ok('BACKGROUND2-1 (3.1.335): a path cut short by an unanswered move presses on the target, not on the stalled waypoint',
           mv2.length === 1 && pr2.length === 2 && pr2.every(p => near(p, 400, 280)), {mv2, pr2});
        ok('BACKGROUND2-1 (3.1.335): ...and the tab is remembered as not answering moves', api.moveStalled.has(7));
        // 3. moveStalled already holds the tab: cdpMove draws nothing and lastDrawn is an older path's point
        sent.length = 0;
        await api.cdpClick(7, 400, 440, 300);
        const pr3 = presses();
        ok('BACKGROUND2-1 (3.1.335): a click on a tab already stalled presses on its own target, not where an older path stopped',
           sent.filter(e => e.type === 'mouseMoved').length === 0 && pr3.length === 2 && pr3.every(p => near(p, 400, 440)), pr3);
    } catch (e) { fails++; console.log('FAIL BACKGROUND2-1 (3.1.335): click path threw: ' + (e && e.stack || e)); }
    finally { clearInterval(keep); }
})();
// ---- audit 3.1.335 UPDATER-1: Roll Back writes only the folder Chrome runs, like Install and Finish ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids, name: 'Mephisto', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); }};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    const NAME = 'Mephisto Chess Extension';
    const man = (v) => JSON.stringify({name: NAME, version: v});
    // a copy that an earlier update moved 1.0 -> 1.1, with the backup of 1.0 still in it
    const copy = async () => {
        const r = mkdir();
        await put(r, 'manifest.json', man('1.1')); await put(r, 'src/a.js', 'a 1.1');
        await put(r, '.mephisto-backup/manifest.json', JSON.stringify({version: '1.0', to: '1.1', saved: ['manifest.json', 'src/a.js'], added: []}));
        await put(r, '.mephisto-backup/1.0/manifest.json', man('1.0')); await put(r, '.mephisto-backup/1.0/src/a.js', 'a 1.0');
        return r;
    };
    // the REAL updater with `stored` as the remembered handle; `served` is the folder Chrome loaded
    const load = (stored, served, running) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(stored), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        let probes = 0;
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            fetch: async (u) => { probes++; const k = served.kids.get(String(u).slice(6)); if (!k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = dec(k.bytes); return {ok: true, text: async () => t}; },
            chrome: {runtime: {getManifest: () => ({name: NAME, version: running}), getURL: (p) => 'probe:' + p},
                     permissions: {contains: async () => true},
                     storage: {local: {get: async () => ({auto_update: true}), set: async () => {}}}}});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return Object.assign(vm.runInContext('MephistoUpdater', c), {probes: () => probes});
    };
    const caught = async (p) => { try { return {ok: await p}; } catch (e) { return {e}; } };
    // the stored handle is a copy Chrome does not run; the loaded folder (v1.2) is elsewhere
    const other = await copy(), loaded = mkdir(); await put(loaded, 'manifest.json', man('1.2'));
    const U = load(other, loaded, '1.2');
    const back = await caught(U.rollback());
    ok('UPDATER-1 (3.1.335): Roll Back into a copy Chrome does not run is MPH-U19 and restores nothing',
       back.e && back.e.code === 'MPH-U19' && await get(other, 'src/a.js') === 'a 1.1' && JSON.parse(await get(other, 'manifest.json')).version === '1.1',
       back.e ? [back.e.code, back.e.message] : back.ok);
    ok('UPDATER-1 (3.1.335): ...its backup is kept and the folder check file is removed again',
       other.kids.has('.mephisto-backup') && ![...other.kids.keys()].some(k => /^mephisto-folder-probe-/.test(k)) && U.probes() === 1, [[...other.kids.keys()], U.probes()]);
    // the loaded folder itself still rolls back
    const mine = await copy(), M = load(mine, mine, '1.1');
    const good = await caught(M.rollback());
    ok('UPDATER-1 (3.1.335): Roll Back in the folder Chrome runs still restores the backup',
       good.ok && good.ok.version === '1.0' && await get(mine, 'src/a.js') === 'a 1.0' && !mine.kids.has('.mephisto-backup')
       && ![...mine.kids.keys()].some(k => /^mephisto-folder-probe-/.test(k)), good.ok || (good.e && [good.e.code, good.e.message]));
})().catch(e => { fails++; console.log('FAIL UPDATER-1 (3.1.335) checks threw: ' + (e && e.stack || e)); });
(() => { const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // chess-api.com in Search Time mode: the panel sends depth null + thinkMs; the depth sent must not cap the time (BACKGROUND1-1)
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const providers = decls(bsrc, ['CLOUD_PROVIDERS']);
    const ha = bsrc.indexOf('  if (msg.cloudAnalyse) {'), hb = bsrc.indexOf('\n    return true;\n  }\n', ha) + '\n    return true;\n  }\n'.length;
    const bodies = [];
    const c = vm.createContext({Math, Number, String, JSON, Map, Promise, Date, Array, AbortController, setTimeout, clearTimeout, console,
        fetch: async (url, init) => { bodies.push({url, body: init.body ? JSON.parse(init.body) : null});
            return {ok: true, status: 200, text: async () => JSON.stringify(url.includes('chess-api') ? {move: 'e2e4', eval: 0.3, depth: 14}
                : {success: true, bestmove: 'bestmove e2e4', evaluation: 0.3, continuation: 'e2e4'})}; }});
    vm.runInContext(`const CLOUD_TIMEOUT_MS = 20000, CLOUD_CACHE_MS = 15000, CLOUD_RETRY_PAUSE_MS = 0, CLOUD_429_PAUSE_MS = 0;
        const cloudCache = new Map(), cloudInFlight = new Map();
        function cloudEnvelope(pv, m, cp, depth) { return {pv, depth}; }
        ${providers}
        function ask(q) { return new Promise(res => { (function (msg, sender, sendResponse) { ${bsrc.slice(ha, hb)} })({cloudAnalyse: q}, {}, res); }); }`, c);
    const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    return (async () => {
        await c.ask({engine: 'cloud-chessapi', fen, depth: null, thinkMs: 3000});
        await c.ask({engine: 'cloud-chessapi', fen, depth: 10, thinkMs: null});
        await c.ask({engine: 'cloud-chessapi', fen: fen.replace(' 0 1', ' 0 2'), depth: null, thinkMs: null});
        await c.ask({engine: 'cloud-stockfish-online', fen, depth: null, thinkMs: 3000});
        const [t, d, n, so] = bodies;
        ok('BACKGROUND1-1 (3.1.337): chess-api.com in Search Time mode is sent its ceiling depth 18 with the time, so the time limits the search',
           t && t.body.depth === 18 && t.body.maxThinkingTime === 3000, t && t.body);
        ok('BACKGROUND1-1 (3.1.337): ...a depth the panel asks for is still sent as is, with no time',
           d && d.body.depth === 10 && !('maxThinkingTime' in d.body), d && d.body);
        ok('BACKGROUND1-1 (3.1.337): ...no depth and no time still falls back to the default depth 12',
           n && n.body.depth === 12 && !('maxThinkingTime' in n.body), n && n.body);
        ok('BACKGROUND1-1 (3.1.337): ...stockfish.online, which takes no time, keeps its default depth 12 in time mode',
           so && /&depth=12$/.test(so.url), so && so.url);
    })();
})();
(async () => {
    // Two clicks in flight on one tab (the panel gave up on a slow from-click after 3 s and the
    // to-click went out at once, while the worker's from-click was still inside its own grace).
    // The press read the per-tab lastDrawn, which every waypoint of EITHER path writes, so the
    // from-click pressed on a waypoint of the to-click's path. Each click must press on the last
    // point of its OWN path. The real click path is run against a fake debugger.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const DWELL = /const clickDwellMs = \(\) => [^\n]*;/;
    const region = b.slice(b.indexOf('const attached = new Set();'), b.indexOf('chrome.debugger.onDetach?.addListener'))
        .replace('CDP_MOVE_ACK_MS = 1000', 'CDP_MOVE_ACK_MS = 60000')
        .replace('CDP_CLICK_GRACE_MS = 3000', 'CDP_CLICK_GRACE_MS = 60000')
        .replace('ATTACH_SETTLE_MS = 450', 'ATTACH_SETTLE_MS = 0')
        // a long settle, so the other click's path is certainly drawing while this one waits to press
        .replace(DWELL, 'const clickDwellMs = () => 200;');
    ok('BACKGROUND2-1 (3.1.337): the slice holds the click path, the press-at-path-end toggle and the dwell',
       /function cdpClick\(/.test(region) && /async function cdpMove\(/.test(region)
       && /const CDP_PRESS_AT_PATH_END = true;/.test(region) && /const clickDwellMs = \(\) => 200;/.test(region));
    const quiet = (f, ms) => { const t = setTimeout(f, ms); t.unref && t.unref(); return t; };
    const sent = [];
    const chromeStub = {runtime: {lastError: null}, debugger: {
        attach: (t, v, cb) => cb(),
        sendCommand: (t, m, p, cb) => { sent.push({type: p.type, x: p.x, y: p.y}); setTimeout(cb, 0); }}};
    const api = new Function('chrome', 'setTimeout', 'clearTimeout',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0;'
        + 'const CDP_HUNG_MS = 1e9;' + region
        + 'return {cdpClick};')(chromeStub, quiet, clearTimeout);
    const keep = setInterval(() => {}, 1000);
    try {
        // the to-click's long path (to 100,100) is drawing while the from-click (to 400,600) lands and settles
        const slow = api.cdpClick(5, 100, 100, 1200);
        const fast = api.cdpClick(5, 400, 600, 200);
        await Promise.all([slow, fast]);
        const moves = sent.filter(e => e.type === 'mouseMoved');
        const presses = sent.filter(e => e.type === 'mousePressed' || e.type === 'mouseReleased');
        const near = (p, x, y, r) => p && Math.hypot(p.x - x, p.y - y) <= r;
        const own = (p, x, y) => near(p, x, y, 2) && moves.some(m => near(m, p.x, p.y, 0.01));
        const atFast = presses.filter(p => own(p, 400, 600)), atSlow = presses.filter(p => own(p, 100, 100));
        ok('BACKGROUND2-1 (3.1.337): the two paths really overlapped (moves of both were interleaved)',
           moves.length >= 10, moves.length);
        ok('BACKGROUND2-1 (3.1.337): a click that settles while another click\'s path draws presses on its own path\'s end',
           atFast.length === 2, presses);
        ok('BACKGROUND2-1 (3.1.337): ...and the other click presses on its own path\'s end too',
           atSlow.length === 2 && presses.length === 4, presses);
    } catch (e) { fails++; console.log('FAIL BACKGROUND2-1 (3.1.337): click path threw: ' + (e && e.stack || e)); }
    finally { clearInterval(keep); }
})();
(async () => {
    // A think-time drift checked the attachment only when it started. The user cancelling the
    // "being debugged" bar, or a puzzle tab navigating away (puzzleNetDetach), detached the tab
    // mid-drift; the drift's next mouseMoved got "not attached", cdpDispatch's retry attached the
    // debugger again and the bar came straight back. A drift must stop on a detach and never attach
    // the debugger itself. The real worker path is run against a fake debugger.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const det = b.indexOf('chrome.debugger.onDetach?.addListener');
    const region = b.slice(b.indexOf('const attached = new Set();'), b.indexOf('\n});\n', det) + 5)
        .replace('CDP_MOVE_ACK_MS = 1000', 'CDP_MOVE_ACK_MS = 60000')
        .replace('CDP_CLICK_GRACE_MS = 3000', 'CDP_CLICK_GRACE_MS = 60000')
        .replace('ATTACH_SETTLE_MS = 450', 'ATTACH_SETTLE_MS = 0')
        + decls(b, ['puzzleNetDetach']);
    ok('BACKGROUND2-2 (3.1.337): the slice holds the drift, the click, the detach listener and puzzleNetDetach',
       /async function cdpHover\(/.test(region) && /function cdpClick\(/.test(region)
       && /chrome\.debugger\.onDetach\?\.addListener/.test(region) && /function puzzleNetDetach\(tabId\) \{/.test(region));
    const quiet = (f, ms) => { const t = setTimeout(f, ms); t.unref && t.unref(); return t; };
    const st = {on: false, attaches: 0, sent: [], watch: null};
    let onDetach = null;
    const chromeStub = {runtime: {lastError: null}, debugger: {
        onDetach: {addListener: (fn) => { onDetach = fn; }},
        // lastError is scoped to each callback in Chrome, so an attach nested in a failed command's
        // callback sees none (as the cdp reattach check stubs it)
        attach: (t, v, cb) => { const prev = chromeStub.runtime.lastError; chromeStub.runtime.lastError = null; st.on = true; st.attaches++; cb(); chromeStub.runtime.lastError = prev; },
        // async, as Chrome's is: the hover already in flight is still answered, so the drift has to
        // see the detach in `attached` rather than learn of it from a failed command
        detach: (t, cb) => { setTimeout(() => { st.on = false; cb && cb(); }, 0); },
        sendCommand: (t, m, p, cb) => {
            st.sent.push(p.type);
            if (st.watch && p.type === 'mouseMoved' && --st.watch.n === 0) { const w = st.watch; st.watch = null; w.resolve(); }
            // the answer reflects the attachment when it arrives: a move in flight across a detach fails
            setTimeout(() => {
                chromeStub.runtime.lastError = st.on ? null : {message: 'Debugger is not attached to the tab with id: 9.'};
                cb(); chromeStub.runtime.lastError = null;
            }, 0);
        }}};
    const api = new Function('chrome', 'setTimeout', 'clearTimeout',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0;'
        + 'const CDP_HUNG_MS = 1e9; const puzzleNetTabs = new Set();' + region
        + 'return {cdpClick, cdpHover, puzzleNetDetach, lastPos, lastDrawn, attached};')(chromeStub, quiet, clearTimeout);
    const keep = setInterval(() => {}, 1000);
    const rect = {x: 300, y: 300, w: 400, h: 400};
    // start a long drift and resolve once it has sent `n` hovers: counted, not timed
    const driftUntil = (n) => {
        const seen = new Promise(r => { st.watch = {n, resolve: r}; });
        const run = api.cdpHover(9, [{dx: -200, dy: -200, ms: 1800}, {dx: 200, dy: 200, ms: 1800}], rect).catch(() => 'rejected');
        return {seen, run};
    };
    try {
        await api.cdpClick(9, 600, 600, 200);
        ok('BACKGROUND2-2 (3.1.337): the click attached the tab once', st.attaches === 1 && api.attached.has(9), st.attaches);
        // 1. the user cancels the infobar mid-drift: Chrome detaches and fires onDetach
        let d = driftUntil(3);
        await d.seen;
        st.on = false; onDetach({tabId: 9});
        const at1 = st.sent.length;
        await d.run;
        ok('BACKGROUND2-2 (3.1.337): a drift cut by the user\'s detach does not attach the debugger again',
           st.attaches === 1 && !api.attached.has(9), st.attaches);
        ok('BACKGROUND2-2 (3.1.337): ...sends no hover after the detach', st.sent.slice(at1).every(t => t !== 'mouseMoved'), st.sent.slice(at1).length);
        ok('BACKGROUND2-2 (3.1.337): ...and leaves no cursor behind on the detached tab', !api.lastPos.has(9), api.lastPos.get(9));
        ok('GROWTH: the last drawn point of a tab goes with its attachment (a closed tab detaches too)', !api.lastDrawn.has(9), api.lastDrawn.get(9));
        // the next real click still attaches and plays
        st.sent.length = 0;
        await api.cdpClick(9, 500, 500, 200);
        ok('BACKGROUND2-2 (3.1.337): a click after the detach still attaches and presses',
           st.attaches === 2 && st.sent.includes('mousePressed') && st.sent.includes('mouseReleased'), {attaches: st.attaches, sent: st.sent});
        // 2. a puzzle tab navigates away mid-drift: our own detach, no onDetach event
        d = driftUntil(3);
        await d.seen;
        api.puzzleNetDetach(9);
        const at2 = st.sent.length;
        await d.run;
        ok('BACKGROUND2-2 (3.1.337): a drift cut by puzzleNetDetach does not attach the debugger again',
           st.attaches === 2 && !api.attached.has(9), st.attaches);
        ok('GROWTH: ...and with our own detach, which fires no event', !api.lastDrawn.has(9), api.lastDrawn.get(9));
        ok('BACKGROUND2-2 (3.1.337): ...and sends no hover after it', st.sent.slice(at2).every(t => t !== 'mouseMoved'), st.sent.slice(at2).length);
    } catch (e) { fails++; console.log('FAIL BACKGROUND2-2 (3.1.337): drift harness threw: ' + (e && e.stack || e)); }
    finally { clearInterval(keep); }
})();
// ---- audit 3.1.337 UPDATER-1: Finish Interrupted Update backs up the version it goes over, not any older kept backup ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
    // An in-memory FileSystemDirectoryHandle: enough of the API for the updater's read/write/remove.
    const mkdir = () => {
        const kids = new Map();
        return {kind: 'directory', kids,
            getDirectoryHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = mkdir()); if (!k || k.kind !== 'directory') throw new Error('NotFoundError'); return k; },
            getFileHandle: async (n, o = {}) => { let k = kids.get(n); if (!k && o.create) kids.set(n, k = {kind: 'file', bytes: new Uint8Array()}); if (!k || k.kind !== 'file') throw new Error('NotFoundError'); const f = k;
                return {getFile: async () => ({size: f.bytes.length, arrayBuffer: async () => f.bytes.slice().buffer, text: async () => dec(f.bytes)}),
                        createWritable: async () => { let buf; return {write: async (b) => { buf = b; }, close: async () => { f.bytes = new Uint8Array(buf); }}; }}; },
            removeEntry: async (n) => { if (!kids.delete(n)) throw new Error('NotFoundError'); },
            queryPermission: async () => 'granted', requestPermission: async () => 'granted', name: 'Mephisto'};
    };
    const put = async (root, path, text) => { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, {create: true}); const w = await (await d.getFileHandle(n, {create: true})).createWritable(); await w.write(enc(text)); await w.close(); };
    const get = async (root, path) => { try { const parts = path.split('/'), n = parts.pop(); let d = root; for (const p of parts) d = await d.getDirectoryHandle(p); return dec(new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer())); } catch (e) { return null; } };
    // The running version is fixed at load: Chrome has not reloaded while the folder is rewritten.
    const load = (root, running) => {
        const idbReq = (val) => { const q = {}; setTimeout(() => { q.result = val; q.onsuccess && q.onsuccess(); }); return q; };
        const indexedDB = {open: () => idbReq({transaction: () => ({objectStore: () => ({get: () => idbReq(root), put: () => idbReq(), delete: () => idbReq()})}), close() {}})};
        const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, Set, JSON, Promise, setTimeout, clearTimeout, AbortController, indexedDB,
            chrome: {runtime: {getManifest: () => ({name: 'Mephisto Chess Extension', version: running}), sendMessage: (m, cb) => cb({latest: '9.9.9', newer: false})},
                     permissions: {contains: async () => true}, storage: {local: {get: async () => ({auto_update: true}), set: async () => {}}}}});
        c.self = c;
        c.chrome.runtime.getURL = (p) => 'probe:' + p;
        c.fetch = async (u) => { const k = root.kids.get(String(u).slice(6)); if (!/^probe:/.test(u) || !k || k.kind !== 'file') throw new TypeError('Failed to fetch'); const t = dec(k.bytes); return {ok: true, text: async () => t}; };
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return vm.runInContext('MephistoUpdater', c);
    };
    const GLUE = 'src/offscreen/engine-glue.txt';
    const man = (v) => JSON.stringify({name: 'Mephisto Chess Extension', version: v});
    const V0 = '3.1.330', V1 = '3.1.331', V2 = '3.1.332';
    const paths = ['manifest.json', GLUE, 'src/a.js', 'src/b.js'];
    // The folder holds v1 untouched (src/a.js A1, src/b.js B1); v2 is fully staged with its marker.
    const base = async (backup) => {
        const r = mkdir();
        await put(r, 'manifest.json', man(V1)); await put(r, GLUE, 'g1\n'); await put(r, 'src/a.js', 'A1'); await put(r, 'src/b.js', 'B1');
        await put(r, '.mephisto-backup/manifest.json', JSON.stringify(backup.m));
        for (const [p, t] of Object.entries(backup.files)) await put(r, `.mephisto-backup/${backup.m.version}/${p}`, t);
        await put(r, '.mephisto-staging/manifest.json', man(V2)); await put(r, '.mephisto-staging/' + GLUE, 'g1\n');
        await put(r, '.mephisto-staging/src/a.js', 'A2'); await put(r, '.mephisto-staging/src/b.js', 'B2');
        await put(r, '.mephisto-staging/.mephisto-staged.json', JSON.stringify({version: V2, from: V1, paths}));
        return r;
    };
    const run = async (p) => { try { return await p; } catch (e) { return {threw: e.code || e.message}; } };

    // (a) v0 -> v1 went in and kept its backup {v0, to v1}; the v2 install was cut off before its own backup.
    {
        const r = await base({m: {version: V0, to: V1, saved: ['src/a.js', GLUE], added: ['src/b.js']}, files: {'src/a.js': 'A0', [GLUE]: 'g1\n'}});
        const U = load(r, V1);
        const res = await run(U.finishStaged());
        ok('UPDATER-1 (3.1.337): finishing v2 over v1 reports "over v1", not "over vundefined"', res && res.from === V1 && res.backedUp > 0 && res.installed === V2, res);
        const bm = JSON.parse(await get(r, '.mephisto-backup/manifest.json') || 'null');
        ok('UPDATER-1 (3.1.337): ...the older v0 backup is replaced by a backup of v1, the version written over',
           bm && bm.version === V1 && bm.to === V2 && (await get(r, `.mephisto-backup/${V1}/src/a.js`)) === 'A1' && (await get(r, `.mephisto-backup/${V1}/src/b.js`)) === 'B1', bm);
        ok('UPDATER-1 (3.1.337): ...v2 is in place', (await get(r, 'src/a.js')) === 'A2' && (await get(r, 'manifest.json')) === man(V2));
        const info = await run(U.rollbackInfo());
        ok('UPDATER-1 (3.1.337): ...and Settings offers Roll Back to v1', info && info.version === V1, info);
        await run(U.rollback());
        ok('UPDATER-1 (3.1.337): ...which restores the working v1', (await get(r, 'src/a.js')) === 'A1' && (await get(r, 'src/b.js')) === 'B1' && (await get(r, 'manifest.json')) === man(V1));
    }
    // (b) the v2 install kept a backup of v1 made for an earlier release, and its extendBackup was cut off
    //     before the new manifest: src/b.js (new in v2) is not in it yet.
    {
        const r = await base({m: {version: V1, to: '3.1.331.1', saved: ['manifest.json', 'src/a.js', GLUE], added: []}, files: {'manifest.json': man(V1), 'src/a.js': 'A1', [GLUE]: 'g1\n'}});
        const U = load(r, V1);
        const res = await run(U.finishStaged());
        const bm = JSON.parse(await get(r, '.mephisto-backup/manifest.json') || 'null');
        ok('UPDATER-1 (3.1.337): a kept backup of v1 whose extend was cut off is kept and extended by the staged paths',
           res && res.from === V1 && bm && bm.version === V1 && bm.to === V2 && bm.saved.includes('src/b.js') && (await get(r, `.mephisto-backup/${V1}/src/b.js`)) === 'B1', [res, bm]);
        await run(U.rollback());
        ok('UPDATER-1 (3.1.337): ...so Roll Back restores every file v2 replaced', (await get(r, 'src/a.js')) === 'A1' && (await get(r, 'src/b.js')) === 'B1');
    }
    // (c) unchanged: cut off while putting files in place, the backup of v1 is the only good copy and is kept.
    {
        const r = await base({m: {version: V1, to: V2, saved: paths, added: []}, files: {'manifest.json': man(V1), [GLUE]: 'g1\n', 'src/a.js': 'A1', 'src/b.js': 'B1'}});
        await put(r, 'src/a.js', 'A2');   // half written; the manifest (last) still says v1
        const U = load(r, V1);
        const res = await run(U.finishStaged());
        ok('UPDATER-1 (3.1.337): a run cut off mid-write still keeps its backup instead of backing up the mix',
           res && res.from === V1 && (await get(r, `.mephisto-backup/${V1}/src/a.js`)) === 'A1', [res, await get(r, `.mephisto-backup/${V1}/src/a.js`)]);
    }
    // (d) follow-up FU-2: a kept backup of v1 that already covers every staged path but names an older
    //     target. Left with that `to`, backupStale called it stale on the v2 folder and Roll Back went away.
    {
        const r = await base({m: {version: V1, to: '3.1.331.1', saved: paths, added: []}, files: {'manifest.json': man(V1), [GLUE]: 'g1\n', 'src/a.js': 'A1', 'src/b.js': 'B1'}});
        const U = load(r, V1);
        const res = await run(U.finishStaged());
        const bm = JSON.parse(await get(r, '.mephisto-backup/manifest.json') || 'null');
        ok('FU-2 (3.1.337): a kept v1 backup with a stale target gets this install as its target', res && res.from === V1 && bm && bm.to === V2, [res, bm]);
        const info = await run(U.rollbackInfo());
        ok('FU-2 (3.1.337): ...so Settings still offers Roll Back to v1', info && info.version === V1, info);
    }
})().catch(e => { fails++; console.log('FAIL UPDATER-1 checks threw: ' + (e && e.stack || e)); });
// G5: updater.js archive helpers (the real file in a vm)
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const enc = (s) => new TextEncoder().encode(s);
    const zipOf = (entries) => {
        const parts = [], cds = []; let off = 0;
        // `usize`: the file is deflated and the directory says this size; `extra`: bytes of extra field in the local header only
        for (const [name, text, {usize, extra = 0} = {}] of entries) {
            const n = enc(name), d = usize === undefined ? enc(text) : new Uint8Array(require('zlib').deflateRawSync(text)), lh = new DataView(new ArrayBuffer(30)), size = usize ?? d.length;
            lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, d.length, true); lh.setUint32(22, size, true); lh.setUint16(26, n.length, true); lh.setUint16(28, extra, true);
            const cd = new DataView(new ArrayBuffer(46));
            cd.setUint16(10, usize === undefined ? 0 : 8, true);
            cd.setUint32(0, 0x02014b50, true); cd.setUint32(20, d.length, true); cd.setUint32(24, size, true); cd.setUint16(28, n.length, true); cd.setUint32(42, off, true);
            parts.push(new Uint8Array(lh.buffer), n, new Uint8Array(extra).fill(88), d); cds.push(new Uint8Array(cd.buffer), n); off += 30 + n.length + extra + d.length;
        }
        const cdLen = cds.reduce((a, b) => a + b.length, 0), end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, cdLen, true); end.setUint32(16, off, true);
        const all = [...parts, ...cds, new Uint8Array(end.buffer)], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
        let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
        return out.buffer;
    };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, DecompressionStream, Set, JSON, Promise,
        chrome: {runtime: {getManifest: () => ({name: 'Mephisto', version: '1.0.0'})}, storage: {local: {get: async () => ({}), set: async () => {}}}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
    vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
    const U = vm.runInContext('MephistoUpdater', c);
    const thrown = async (f) => { try { await f(); return null; } catch (e) { return e; } };
    const P = 'Mephisto-2.0.0/', need = [[P + 'manifest.json', JSON.stringify({version: '2.0.0'})], [P + 'src/popup/popup.js', 'p'], [P + 'src/scripts/content-script.js', 'c'], [P + 'lib/chess.js', 'l']];
    const ents = U._readZip(zipOf([[P, ''], ...need]));
    ok('G5: readZip lists every central-directory entry with its method, sizes and name',
       ents.length === 5 && ents[0].name === P && ents[1].name === P + 'manifest.json' && ents[2].usize === 1 && ents[2].method === 0, ents.map(e => e.name));
    const files = await U._readUpdateArchive(zipOf([[P, ''], ...need, [P + 'src/x.js', 'hello']]), '2.0.0');
    ok('G5: readUpdateArchive strips the release folder, skips directory records and inflates stored files',
       files.map(f => f.path).join() === 'manifest.json,src/popup/popup.js,src/scripts/content-script.js,lib/chess.js,src/x.js'
       && new TextDecoder().decode(files[4].bytes) === 'hello', files.map(f => f.path));
    const bad = async (entries, ver = '2.0.0') => { const e = await thrown(() => U._readUpdateArchive(zipOf(entries), ver)); return e && e.code; };
    ok('G5: readUpdateArchive refuses a path outside the release folder, a parent hop, a backslash and a missing core file (MPH-U11)',
       (await bad([...need, ['other/x', '1']])) === 'MPH-U11' && (await bad([...need, [P + 'a/../b', '1']])) === 'MPH-U11'
       && (await bad([...need, [P + 'a\\b', '1']])) === 'MPH-U11' && (await bad(need.slice(0, 3))) === 'MPH-U11');
    const withPart = (extra = []) => [[P + 'manifest.json', JSON.stringify({version: '2.0.0', content_scripts: [{js: ['src/popup/part.js', 'src/popup/popup.js']}]})], ...need.slice(1), ...extra];
    ok('G5: readUpdateArchive refuses an archive missing a file its manifest injects (MPH-U11), and takes it with the file',
       (await bad(withPart())) === 'MPH-U11' && (await bad(withPart([[P + 'src/popup/part.js', 'x']]))) === null, await bad(withPart()));
    ok('G5: readUpdateArchive refuses a version mismatch (MPH-U11) and a manifest that is not JSON (MPH-U10)',
       (await bad(need, '2.0.1')) === 'MPH-U11' && (await bad([[P + 'manifest.json', '{'], ...need.slice(1)])) === 'MPH-U10');
    const other = await thrown(() => U._readUpdateArchive(zipOf([[P + 'manifest.json', '{"version": "1.9.0"}'], ...need.slice(1)]), '2.0.0'));
    ok('GAP-11: an archive in the right folder whose manifest is of another version is refused (MPH-U11)', other && other.code === 'MPH-U11' && /says v1\.9\.0/.test(other.message + other.detail), other && other.message);
    const last = async (...e) => { const f = await U._readUpdateArchive(zipOf([...need, [P + 'src/x.js', ...e]]), '2.0.0'); return new TextDecoder().decode(f.at(-1).bytes); };
    ok('GAP-11: a deflated file is inflated, and one that comes out at another size than the archive says is refused (MPH-U10)', await last('hello', {usize: 5}) === 'hello'
       && (await thrown(() => last('hello', {usize: 6})))?.code === 'MPH-U10' && (await thrown(() => last('hello', {usize: 4})))?.code === 'MPH-U10');
    ok('GAP-11: a local header with an extra field the directory does not have does not shift the file', await last('hello', {extra: 9}) === 'hello' && await last('hello', {extra: 9, usize: 5}) === 'hello', await last('hello', {extra: 9}));
    const key = U._carryKey(enc(JSON.stringify({name: 'M', version: '2.0.0'})), {key: 'K'});
    ok('G5: carryKey writes the installed key in front of the archive manifest',
       key && new TextDecoder().decode(key) === JSON.stringify({key: 'K', name: 'M', version: '2.0.0'}, null, 2) + '\n');
    ok('G5: carryKey leaves an archive with its own key, or an install with none, alone',
       U._carryKey(enc('{"key": "A"}'), {key: 'K'}) === null && U._carryKey(enc('{}'), {}) === null);
    ok('G5: the backup and staging folders are dot-directories Chrome does not load',
       [U._STAGING, U._BACKUP, U._STAGED_MARKER].every(n => n.startsWith('.')));
})().catch(e => { fails++; console.log('FAIL G5: updater checks threw: ' + (e && e.stack || e)); });
// G5: background-script.js pure helpers, sliced by name
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const fn = (name) => declSrc(bg, name) + '\n';
    const c = vm.createContext({console: {warn() {}, log() {}}, Date, TextEncoder, TextDecoder, Map, Set,
        chrome: {runtime: {id: 'abcdefghijklmnopabcdefghijklmnop'}, tabs: {get: async (id) => ({id})},
                 storage: {session: {get: async () => ({}), set: async () => {}}}}});
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8') + '\n' + ['cloudEnvelope', 'isNewer', 'traceLineBody', 'lichess_blocked', 'lichess_note_response', 'splitPgnGames', 'capMap', 'askerTabId', 'tabOfAsker', 'archiveGamesLookup']
        .map(fn).join('\n') + decls(bg, ['CLOUD_PROVIDERS']) + 'var LICHESS_COOLDOWN_MS = 60000, lichess_blocked_until = 0, lichessBlockRead = null;\n'
        + decls(bg, ['ccrVarint', 'ccrTag', 'ccrVf', 'ccrBf', 'ccrSf', 'ccrMf', 'ccrEncodeGameReview'])
        + decls(bg, ['ccrWalk', 'ccrSub', 'ccrSubs', 'ccrNum', 'ccrStr', 'ccrAlg', 'ccrZig', 'ccrSigned', 'ccrIsMsg', 'ccrText', 'ccrDecodeReview', 'ccrDecodeFrames'])
        + '\nthis.versionParts = MephistoUpdater._vparts; this.CP = CLOUD_PROVIDERS; this.zig = ccrZig; this.signed = ccrSigned; this.alg = ccrAlg; this.blockedUntil = () => lichess_blocked_until;', c);
    const env = c.cloudEnvelope(['e2e4', 'e7e5'], null, 35, 15, 'b');
    ok('G5: cloudEnvelope keeps a white-relative cp and flips the side-to-move rawScore for Black',
       env.bestmove === 'e2e4' && env.threat === 'e7e5' && env.lines[0].score === 35 && env.lines[0].rawScore === 'cp -35' && env.lines[0].depth === 15, env);
    const mate = c.cloudEnvelope(['h5f7'], -2, null, 9, 'w');
    ok('G5: cloudEnvelope reports a mate as mate, threat "(none)" without a second move, and a NaN mate as cp 0',
       mate.lines[0].mate === -2 && mate.lines[0].rawScore === 'mate -2' && mate.threat === '(none)' && !('score' in mate.lines[0])
       && c.cloudEnvelope(['a2a3'], NaN, NaN, 1, 'w').lines[0].rawScore === 'cp 0');
    const api = c.CP['cloud-chessapi'];
    ok('G5: chess-api.com gets the en-passant field blanked and everything else as given',
       api.sanitizeFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2') === 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'
       && api.sanitizeFen('8/8/8/8 w') === '8/8/8/8 w');
    const [, init] = api.request('F', 12, 99999);
    ok('G5: chess-api.com think time is capped at 10 s and left out when none is given',
       JSON.parse(init.body).maxThinkingTime === 10000 && !('maxThinkingTime' in JSON.parse(api.request('F', 12, null)[1].body)));
    const pa = api.parse({move: 'e2e4', continuationArr: ['e7e5'], mate: '1', depth: '14'}, 'w');
    ok('G5: chess-api.com parse reads a string mate, and an error or missing move as an error',
       pa.lines[0].mate === 1 && pa.lines[0].depth === 14 && pa.lines[0].pv.join() === 'e2e4,e7e5'
       && api.parse({type: 'error', text: 'wrong FEN'}, 'w').error === 'wrong FEN' && /no move/.test(api.parse({}, 'w').error));
    const so = c.CP['cloud-stockfish-online'];
    const sp = so.parse({success: true, bestmove: 'bestmove g1f3 ponder d7d5', continuation: 'g1f3 d7d5', evaluation: '0.42', mate: null}, 'w', 12);
    ok('G5: stockfish.online parse takes the move after "bestmove", keeps a pv that starts with it, and scores in cp',
       sp.bestmove === 'g1f3' && sp.lines[0].pv.join() === 'g1f3,d7d5' && sp.lines[0].score === 42 && sp.lines[0].depth === 12, sp);
    const sp2 = so.parse({success: true, bestmove: 'bestmove g1f3', continuation: 'b1c3 d7d5', mate: 3}, 'b', 10);
    ok('G5: stockfish.online parse puts the best move in front of a pv that does not start with it, and refuses an unsuccessful answer',
       sp2.lines[0].pv.join() === 'g1f3,b1c3,d7d5' && sp2.lines[0].rawScore === 'mate -3' && so.parse({success: false, data: 'nope'}).error === 'nope');
    ok('G5: isNewer compares versions numerically, with a leading v and uneven lengths',
       c.isNewer('v3.1.10', '3.1.9') && !c.isNewer('3.1.9', '3.1.10') && !c.isNewer('3.1', '3.1.0') && c.isNewer('3.1.0.1', '3.1') && !c.isNewer(null, '1.0') && !c.isNewer('1.0', '1.0'));
    ok('G5: versionParts reads junk parts as 0', JSON.stringify(c.versionParts('v2.x.7')) === '[2,0,7]');
    ok('G5: traceLineBody joins strings and JSON and strips extension URLs',
       c.traceLineBody('panel', ['at chrome-extension://abcdefghijklmnopabcdefghijklmnop/src/popup/popup.js:1', {a: 1}, 5]) === 'panel | at src/popup/popup.js:1 {"a":1} 5');
    ok('G5: lichess_note_response ignores a 200 and an absent response', c.lichess_note_response({status: 200}, 'x') === false && c.lichess_note_response(null, 'x') === false && !(await c.lichess_blocked()));
    const t0 = Date.now();
    ok('G5: a 429 with Retry-After blocks lichess for that many seconds', c.lichess_note_response({status: 429, headers: {get: () => '30'}}, 'x') === true
       && (await c.lichess_blocked()) && Math.abs(c.blockedUntil() - t0 - 30000) < 1000);
    c.lichess_note_response({status: 503, headers: {get: () => null}}, 'x');
    ok('G5: a 503 with no Retry-After blocks for the default minute', Math.abs(c.blockedUntil() - Date.now() - 60000) < 1000);
    const pgn = '[White "a"]\n[Black "b"]\n[Result "1-0"]\n\n1. e4 {book} e5 2. Nf3 $1 (2. d4) Nc6 1-0\n\n[White "c"]\n[Black "d"]\n[Variant "Chess960"]\n\n1. e4 *\n\n'
        + '[White "e"]\n[Black "f"]\n[SetUp "1"]\n[FEN "x"]\n\n1. d4 *\n\n[White "g"]\n[Black "h"]\n\n1... e5 *';
    const games = c.splitPgnGames(pgn);
    ok('G5: splitPgnGames keeps standard games only and strips comments, NAGs, variations, move numbers and the result, a bare * included',
       JSON.stringify(games) === JSON.stringify([{white: 'a', black: 'b', result: '1-0', san: 'e4 e5 Nf3 Nc6'}, {white: 'g', black: 'h', result: '*', san: 'e5'}]), games);
    const res = c.splitPgnGames('[White "a"]\n\n1. e4 e5 1/2-1/2\n\n[White "b"]\n\n1. d4 0-1\n\n[White "c"]\n\n1. c4 *');
    ok('PGN-STAR: no result token (1-0, 0-1, 1/2-1/2, *) is kept as a move', JSON.stringify(res.map(g => g.san)) === '["e4 e5","d4","c4"]', res);
    ok('G5: splitPgnGames caps a game at 60 tokens and skips a chunk with no players',
       c.splitPgnGames('[White "x"]\n\n' + Array(70).fill('e4').join(' ')).at(0).san.split(' ').length === 60 && c.splitPgnGames('[Event "x"]\n\n1. e4').length === 0);
    const m = new Map([[1, 'a'], [2, 'b'], [3, 'c']]);
    c.capMap(m, 2);
    ok('G5: capMap drops the oldest entries down to the cap', [...m.keys()].join() === '2,3');
    const own = {id: 'abcdefghijklmnopabcdefghijklmnop', url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/src/popup/popup.html'};
    ok('G5: askerTabId takes the sender\'s own tab, a tab named by our own page, and nothing a page names',
       c.askerTabId({tabId: 9}, {tab: {id: 4}}) === 4 && c.askerTabId({tabId: 9}, own) === 9 && c.askerTabId({tabId: 9}, {id: own.id, url: 'https://x/'}) === undefined
       && c.askerTabId({tabId: '9'}, own) === undefined);
    ok('G5: tabOfAsker resolves the named tab only for our own page', (await c.tabOfAsker({tabId: 3}, own))?.id === 3 && (await c.tabOfAsker({tabId: 3}, {id: 'other', url: own.url})) === undefined);
    ok('G5: chess.com zigzag scores, signed mates and square numbers decode',
       c.zig(109) === -55 && c.zig(110) === 55 && c.zig(null) === null && c.signed(0xffffffff) === -1 && c.signed(3) === 3 && c.alg(1) === 'a1' && c.alg(64) === 'h8' && c.alg(0) === null);
    ok('G5: a varint over 127 takes two bytes',
       JSON.stringify(c.ccrVarint(300)) === '[172,2]' && JSON.stringify(c.ccrVarint(5)) === '[5]');
    ok('G5: ccrWalk reads a ten-byte varint as a negative number', c.ccrWalk(new Uint8Array([8, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1]))[0].v === -1);
    const cache = new Map();
    let calls = 0, answer = '';
    vm.runInContext('var fetchArchivePgn = async () => { calls(); return answer(); };', Object.assign(c, {calls: () => calls++, answer: () => answer}));
    ok('G5: archiveGamesLookup refuses a missing or odd username without fetching',
       (await c.archiveGamesLookup({site: 'lichess', username: ' '}, cache, 1000, 5, 2)).error === 'no usable username'
       && (await c.archiveGamesLookup({site: 'lichess', username: 'a b'}, cache, 1000, 5, 2)).error === 'no usable username' && calls === 0);
    const empty = await c.archiveGamesLookup({site: 'lichess', username: 'Bob'}, cache, 1000, 5, 2);
    ok('G5: an empty archive is an answer, not cached', JSON.stringify(empty) === '{"games":[]}' && cache.size === 0);
    answer = '[White "Bob"]\n[Black "x"]\n\n1. e4 e5';
    const first = await c.archiveGamesLookup({site: 'lichess', username: 'Bob'}, cache, 1000, 5, 2);
    const second = await c.archiveGamesLookup({site: 'lichess', username: 'BOB'}, cache, 1000, 5, 2);
    ok('G5: games are cached per site and lower-cased name, and the second ask is served from the cache',
       first.games.length === 1 && !first.cached && second.cached === true && calls === 2 && cache.has('lichess|bob'), [first, second, calls]);
})().catch(e => { fails++; console.log('FAIL G5: background-script helper checks threw: ' + (e && e.stack || e)); });
// G5: the cdpWarm handler finds its tab through askerTabId's own rules
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const s = b.indexOf('  if (msg.cdpWarm) {'), e = b.indexOf('\n  }\n', s) + 4;
    const asker = decls(b, ['askerTabId']);
    const c = vm.createContext({Promise});
    vm.runInContext(`const chrome = {runtime: {id: 'x'}}; const attached = new Set(), cdpInputTabs = new Set(), warmRefused = new Map();
        function cdpAttach(t) { return Promise.resolve(); }
        ${asker}
        function onWarm(msg, sender, sendResponse) {\n${b.slice(s, e)}}`, c);
    const warm = (msg, sender) => new Promise(r => { vm.runInContext('onWarm', c)(msg, sender, r); });
    const page = await warm({cdpWarm: true, tabId: 7}, {id: 'x', url: 'https://evil.example/'});
    const mine = await warm({cdpWarm: true, tabId: 7}, {id: 'x', url: 'chrome-extension://x/src/popup/popup.html'});
    const tab = await warm({cdpWarm: true, tabId: 7}, {tab: {id: 3}, documentId: 'D'});
    ok('G5: cdpWarm refuses a tab id a web page names, takes one our own page names, and uses a content script\'s own tab',
       page.error === 'no sender tab' && mine.ok === true && tab.ok === true && vm.runInContext('[...cdpInputTabs].join()', c) === '7,3', [page, mine, tab]);
})().catch(e => { fails++; console.log('FAIL G5: cdpWarm checks threw: ' + (e && e.stack || e)); });

// --- CDP-FORCE: what the page reads off the button ----------------------------------------------
(() => {
    // Input.dispatchMouseEvent defaults `force` to 0, so every pointerdown this extension sent used
    // to carry PointerEvent.pressure 0 -- a value no mouse, pen or finger reports. Measured in
    // Chrome for Testing 152: no force field gives pointerdown.pressure 0, force 0.5 gives 0.5.
    // The real withForce is RUN here rather than grepped, so a rewrite that kept the shape is caught.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const force = ['CDP_FORCE', 'PRESS_FORCE', 'withForce'].map(n => declSrc(b, n)).join('\n');
    ok('CDP-FORCE: the slice really holds the constant and the helper', /function withForce/.test(force));
    const load = (on) => {
        const ctx = {};
        vm.runInNewContext(force.replace('const CDP_FORCE = true;', `const CDP_FORCE = ${on};`)
            + '\nthis.withForce = withForce;', ctx);
        return ctx.withForce;
    };
    const wf = load(true);
    const press = wf({type: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 1});
    const rel = wf({type: 'mouseReleased', x: 1, y: 2, button: 'left', buttons: 0, clickCount: 1});
    const hover = wf({type: 'mouseMoved', x: 1, y: 2, button: 'none'});
    const carry = wf({type: 'mouseMoved', x: 1, y: 2, button: 'left', buttons: 1});
    ok('CDP-FORCE: a press carries the pressure a real mouse reports', press.force === 0.5, press);
    ok('CDP-FORCE: a drag\'s buttons-down move carries it too', carry.force === 0.5, carry);
    ok('CDP-FORCE: a release and a plain hover carry 0, which is also what a mouse reports',
       rel.force === 0 && hover.force === 0, [rel.force, hover.force]);
    ok('CDP-FORCE: nothing else about the event is touched',
       press.x === 1 && press.y === 2 && press.button === 'left' && press.clickCount === 1, press);
    // the mutation check: with the toggle off the field is absent, not 0 -- so the constant is live
    const off = load(false)({type: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 1});
    ok('CDP-FORCE: the toggle is real, and off means the field is absent rather than zero',
       !('force' in off), off);
    // and it has to be wired into the one place every input event goes through
    ok('CDP-FORCE: every dispatched event passes through it',
       /sendCommand\(target, 'Input\.dispatchMouseEvent', withForce\(params\)/.test(b));
})();

// --- CDP-CLICK-HOLD: a click takes time -----------------------------------------------------------
(() => {
    // Press and release used to go out back to back: on the snap path inside one Promise.all, so
    // down and up carried the same millisecond. A real click holds the button 60-120 ms and the
    // hand settles before it presses. The draws are RUN here, not grepped, so a rewrite that kept
    // the shape is still caught.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const model = ['CDP_CLICK_HOLD', 'CDP_PRESS_AT_PATH_END', 'HOLD_MED_MS', 'DWELL_MED_MS', 'logNormalMs', 'clickHoldMs', 'clickDwellMs', 'carvePath']
        .map(n => declSrc(b, n)).join('\n');
    ok('CDP-HOLD: the slice really holds the model',
       /const CDP_CLICK_HOLD/.test(model) && /function carvePath/.test(model));
    const load = (on) => {
        const ctx = {Math};
        vm.runInNewContext(model.replace('const CDP_CLICK_HOLD = true;', `const CDP_CLICK_HOLD = ${on};`)
            + '\nthis.clickHoldMs = clickHoldMs; this.clickDwellMs = clickDwellMs; this.carvePath = carvePath;', ctx);
        return ctx;
    };
    const m = load(true);
    const holds = Array.from({length: 4000}, () => m.clickHoldMs()).sort((x, y) => x - y);
    const dwells = Array.from({length: 4000}, () => m.clickDwellMs()).sort((x, y) => x - y);
    const p = (a2, q) => a2[Math.floor(a2.length * q)];
    ok('CDP-HOLD: the median hold sits inside the 60-120 ms a real click takes',
       p(holds, 0.5) >= 60 && p(holds, 0.5) <= 120, p(holds, 0.5));
    ok('CDP-HOLD: the hold has real spread, and it is right-skewed as a hold time is',
       p(holds, 0.9) - p(holds, 0.5) > p(holds, 0.5) - p(holds, 0.1), [p(holds, 0.1), p(holds, 0.5), p(holds, 0.9)]);
    ok('CDP-HOLD: no hold ever escapes its bounds, so a stuck draw cannot hang a click',
       holds[0] >= 40 && holds[holds.length - 1] <= 220, [holds[0], holds[holds.length - 1]]);
    ok('CDP-HOLD: the settle before the press is shorter than the hold and never zero',
       p(dwells, 0.5) > 0 && p(dwells, 0.5) < p(holds, 0.5) && dwells[0] >= 8, [p(dwells, 0.5), dwells[0]]);
    // the budget: the settle and the hold come OUT of the travel, they are never added to it
    ok('CDP-HOLD: a roomy budget pays for the click out of its own travel',
       m.carvePath(600, 35, 85) === 480, m.carvePath(600, 35, 85));
    ok('CDP-HOLD: a budget too small to carve keeps half its path rather than collapsing to nothing',
       m.carvePath(120, 35, 85) === 60, m.carvePath(120, 35, 85));
    // the mutation check: with the toggle off there is no hold, no settle, and nothing is carved
    const off = load(false);
    ok('CDP-HOLD: the toggle is real -- off restores the back-to-back press and release',
       off.clickHoldMs() === 0 && off.clickDwellMs() === 0 && off.carvePath(600, 0, 0) === 600);
    // and it has to be wired into both branches of the click
    ok('CDP-HOLD: the snap branch sleeps between its press and its release',
       /await cdpSleep\(clickHoldMs\(\)\);\n\s*await cdpDispatch\(target, \{\.\.\.opts, type: 'mouseReleased'\}\)/.test(b));
    // The ORDER of the four steps, by position rather than by one long regex: what the press object
    // looks like is CDP_PRESS_AT_PATH_END's business, and a check that pins its shape here breaks
    // every time that constant's implementation moves.
    const after = (needle, from) => { const i = b.indexOf(needle, from); return i < 0 ? Infinity : i; };
    const iDwell = b.indexOf('await cdpSleep(dwell);');
    const iPress = after("type: 'mousePressed'}", iDwell);
    const iHold = after('await cdpSleep(hold);', iPress);
    const iRel = after("type: 'mouseReleased'}", iHold);
    ok('CDP-HOLD: the pathed branch settles, presses, holds, releases, and carves its path',
       /const dwell = clickDwellMs\(\), hold = clickHoldMs\(\);/.test(b)
       && /carvePath\(Math\.max\(0, travelMs\), dwell, hold\)/.test(b)
       && iDwell > 0 && iPress > iDwell && iHold > iPress && iRel > iHold,
       {iDwell, iPress, iHold, iRel});
})();

// --- CDP-PRESS-AT-PATH-END: the press lands where the cursor is ----------------------------------
(() => {
    // Every waypoint carries sub-pixel jitter and the press used the un-jittered nominal target, so
    // a press always sat a fraction of a pixel off the last mousemove it followed. A hand cannot do
    // that: it presses where it already is. Drags never had it, because a drag lands a final
    // mouseMoved on the destination before releasing.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    // audit 3.1.337 BACKGROUND2-1: the point is the path's OWN return value, not the per-tab
    // lastDrawn, which a second click in flight on the same tab also writes.
    ok('CDP-PRESS-END: the path reports the point it actually dispatched',
       /const lastDrawn = new Map\(\)/.test(b)
       && /last = \{x: mx, y: my\};\s*if \(target && target\.tabId\) lastDrawn\.set\(target\.tabId, last\);/.test(b)
       && /return last \|\| true;/.test(b));
    ok('CDP-PRESS-END: the click presses and releases on that point, not on the nominal target',
       /const end = \(CDP_PRESS_AT_PATH_END && drawn && drawn !== true\) \? drawn : \{x, y\};/.test(b)
       && /const drawn = await cdpMove\(/.test(b)
       && /const press = \{\.\.\.opts, x: end\.x, y: end\.y\};/.test(b)
       && /\{\.\.\.press, type: 'mousePressed'\}/.test(b) && /\{\.\.\.press, type: 'mouseReleased'\}/.test(b));
    ok('CDP-PRESS-END: a tab whose path never ran falls back to the nominal target',
       /drawn !== true\) \? drawn : \{x, y\}/.test(b));
    ok('CDP-PRESS-END: the toggle is a visible in-file constant', /const CDP_PRESS_AT_PATH_END = true;/.test(b));
})();

// --- CDP-STEP-JITTER: the gap between mousemoves is not a constant --------------------------------
(() => {
    // A real mousemove stream is a tight grid plus the odd dropped poll (recorded on a real hand,
    // 28.11.2026: 87.1% of 6,532 gaps within 8.0-8.4 ms, the tail spiking at two quanta). The old
    // model was an exact grid (sd 0.00), then a uniform +-35% smear; both are wrong shapes. The real
    // cdpMove is RUN here against a stubbed clock and the emitted stream is measured, the same way
    // test/cursor-oracle.mjs does it, so this is the shipped path.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const path = ['pathSteps', 'CDP_SNAP_MS', 'CDP_STEP_JITTER', 'STEP_JITTER', 'STEP_SKIP', 'easeAim', 'bezPoint', 'cdpMove', 'hoverRuns', 'driftTargets', 'stopHover', 'cdpHover']
        .map(n => declSrc(b, n)).join('\n');
    ok('CDP-JITTER: the slice really holds the path', /async function cdpMove/.test(path));
    const run = async (on, moves) => {
        const all = []; let cost = 0, sent = 0;
        for (let m = 0; m < moves; m++) {
            let clock = 0; const pts = [];
            const c = vm.createContext({Math, Date: {now: () => clock}, console,
                cdpDispatch: async (_t, ev) => { pts.push({t: clock, x: ev.x}); },
                cdpSleep: async (ms) => { clock += ms; },
                stepCostMs: () => 16, moveStalled: new Map(), lastDrawn: new Map()});
            vm.runInContext(path.replace('const CDP_STEP_JITTER = true;', `const CDP_STEP_JITTER = ${on};`), c);
            await c.cdpMove({tabId: 1}, 0, 0, 300, 0, 600);
            for (let i = 1; i < pts.length; i++) all.push(pts[i].t - pts[i - 1].t);
            cost = Math.max(cost, clock); sent += pts.length;
            if (m === 0) var last = pts[pts.length - 1];
        }
        const srt = all.slice().sort((p, q) => p - q), p50 = srt[srt.length >> 1];
        return {cost, sent: sent / moves, last, p50,
                onGrid: all.filter(d => Math.abs(d - p50) <= 0.10 * p50).length / all.length,
                skip: all.filter(d => d >= 1.7 * p50 && d <= 2.3 * p50).length / all.length,
                sd: Math.sqrt(all.reduce((p, q) => p + (q - p50) ** 2, 0) / all.length)};
    };
    Promise.all([run(true, 60), run(false, 1)]).then(([on, off]) => {
        ok('CDP-JITTER: with the toggle off every gap is identical', off.sd < 1e-9, off);
        ok('CDP-JITTER: with it on, most gaps sit on the grid like a hand\'s (0.80-0.97)', on.onGrid > 0.80 && on.onGrid < 0.97, on);
        ok('CDP-JITTER: ...and some are exactly a dropped beat, two slots (0.04-0.14)', on.skip > 0.04 && on.skip < 0.14, on);
        ok('CDP-JITTER: the grid itself does not move: same median gap on and off', Math.abs(on.p50 - off.p50) < 0.1 * off.p50, [on.p50, off.p50]);
        // the schedule ends one dispatch (stepCostMs, 16 here) before the budget; the last real round
        // trip fills it, so a move costs its caller the budget and the last point is the path's end
        ok('CDP-JITTER: the path never runs past its budget, and ends one dispatch short of it',
           on.cost <= 600 && off.cost === 600 - 16, [on.cost, off.cost]);
        ok('CDP-JITTER: the last point is never dropped: it is the press point', on.last && Math.abs(on.last.x - 300) < 2, on.last);
        ok('CDP-JITTER: dropped beats only thin the stream (fewer points, never more)', on.sent < off.sent && on.sent > off.sent * 0.8, [on.sent, off.sent]);
    });
})();

// ---- REVIEW-GAME: the panel's Review Game hands the game to Game Review and starts the run ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const pj = panelSource();
    const ba = bg.indexOf('  if (msg.openReview) {');
    const ra = rj.indexOf('async function takePanelGame('), pa = pj.indexOf('function review_game() {');
    if (ba < 0 || ra < 0 || pa < 0) return ok('REVIEW-GAME: the worker, Review page and panel halves are all there', false, [ba, ra, pa]);
    // the worker: parks the PGN with its time, then opens Review in a new tab
    const worker = (msg) => {
        const log = {set: null, url: null};
        const chrome = {storage: {local: {set: (o, cb) => { log.set = o; cb(); }}}, tabs: {create: ({url}) => { log.url = url; }},
                        runtime: {getURL: (p) => 'chrome-extension://x/' + p}};
        new Function('msg', 'chrome', 'Date', decls(bg, ['REVIEW_REPEAT_MS', 'lastReviewAsk']) + bg.slice(ba, bg.indexOf('\n  }\n', ba) + 4))(msg, chrome, {now: () => 5000});
        return log;
    };
    const w = worker({openReview: '1. e4 e5'});
    ok('REVIEW-GAME: the worker parks the PGN with the time it was sent',
       w.set?.mephisto_review_pgn?.pgn === '1. e4 e5' && w.set.mephisto_review_pgn.at === 5000, w.set);
    ok('REVIEW-GAME: ...and opens Game Review in a new tab', w.url === 'chrome-extension://x/src/options/options.html#review', w.url);
    const bad = [worker({openReview: {pgn: 'x'}}), worker({openReview: 'x'.repeat(200001)})];
    ok('REVIEW-GAME: a non-string or oversized PGN parks nothing and opens nothing', bad.every(l => !l.set && !l.url), bad);
    // the Review page: takes the parked game once and presses Analyse game
    const page = async ({at = 1000, now = 1000 + 59000, running = false, current = true, games = 1, hidden = false, pgn = '1. e4 e5'} = {}) => {
        let store = {mephisto_review_pgn: {pgn, at}};
        const log = {loaded: null, clicked: false};
        const run = {disabled: false, classList: {contains: (k) => k === 'hidden' && hidden}, click() { log.clicked = true; }};
        const c = vm.createContext({Date: {now: () => now}, running, games: [],
            $: (id) => (id === 'rv_run' ? run : null),
            loadPgnText(t) { log.loaded = t; c.games = Array(games).fill({}); },
            chrome: {storage: {local: {get: async (k) => ({[k]: store[k]}), remove: async (k) => { delete store[k]; }}}}});
        vm.runInContext(rj.slice(ra, rj.indexOf('\n}\n', ra) + 3), c);
        await c.takePanelGame(() => current);
        log.left = 'mephisto_review_pgn' in store;
        return log;
    };
    const fresh = await page();
    ok('REVIEW-GAME: a game sent under a minute ago is loaded and Analyse game is pressed',
       fresh.loaded === '1. e4 e5' && fresh.clicked, fresh);
    ok('REVIEW-GAME: ...and taken once: the parked game is gone', !fresh.left, fresh);
    const stale = await page({now: 1000 + 61000});
    ok('REVIEW-GAME: a game older than a minute is dropped, not reviewed', !stale.loaded && !stale.clicked && !stale.left, stale);
    const busy = await page({running: true}), gone = await page({current: false});
    ok('REVIEW-GAME: a run already going, or a page that was replaced, is not taken over',
       !busy.loaded && !busy.clicked && !gone.loaded && !gone.clicked, [busy, gone]);
    ok('REVIEW-GAME: ...and the replaced page leaves the game for the page that replaced it', gone.left, gone);
    const two = await page({games: 2}), noBtn = await page({hidden: true});
    ok('REVIEW-GAME: a text that reads as two games, or a mode without Analyse game, is loaded and not run',
       two.loaded && !two.clicked && noBtn.loaded && !noBtn.clicked, [two, noBtn]);
    const junk = await page({pgn: 42});
    ok('REVIEW-GAME: a parked value that is not a PGN string is dropped', !junk.loaded && !junk.left, junk);
    // the panel: the PGN Copy PGN writes, or a line saying there is nothing to review
    const panel = (pgn) => {
        const log = {sent: null, reason: null};
        const c = vm.createContext({current_pgn: (evals) => { log.evals = evals; return pgn; }, set_idle_reason: (t) => { log.reason = t; }, i18n: (k, d) => d, Date, idle_hold_until: 0,
            chrome: {runtime: {sendMessage: (m) => { log.sent = m; }}}});
        vm.runInContext(declSrc(pj, 'IDLE_HOLD_MS') + '\n' + declSrc(pj, 'hold_idle_reason') + '\n' + pj.slice(pa, pj.indexOf('\n}\n', pa) + 3), c);
        log.ret = c.review_game();
        log.hold = c.idle_hold_until - Date.now();
        return log;
    };
    const pg = panel('[Variant "chess"]\n\n1. e4 *'), none = panel(null);
    ok('REVIEW-GAME: the panel sends the game it would copy, always with its evaluations', pg.evals === true && pg.sent?.openReview === '[Variant "chess"]\n\n1. e4 *' && !pg.reason, pg);
    ok('REVIEW-GAME: with no moves it sends nothing and says so, held against the next engine frame',
       !none.sent && /No moves to review/.test(none.reason || '') && none.hold > 0, none);
    ok('REVIEW-GAME: the hotkey reaches it, and the settings page lists it',
       pj.includes("if (action === 'review_game') return review_game();")
       && fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8').includes("'review_game'")
       && /review_game: ''/.test(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8')));
})();

// Audit 3.1.343 POPUP2-VIS-2: explorerLookup tells the panel WHAT failed (kind), so the panel can say it in
// the user's language instead of showing String(e) or the English 401 hint. Runs the REAL explorerLookup.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
        const lookup = async (respond, blocked = 0, blockedBy = 429) => {
            const c = vm.createContext({console: {log() {}, warn() {}}, encodeURIComponent, AbortController, setTimeout, clearTimeout, Date, Number, TypeError,
                lichessAuthHeader: async () => ({}), fetch: async () => respond(),
                chrome: {storage: {session: {get: async () => ({}), set: async () => {}}}}});   // the cooldown's storage.session mirror
            vm.runInContext(['EXPLORER_HOSTS', 'EXPLORER_DB', 'explorerCache', 'EXPLORER_CACHE_MAX', 'LICHESS_COOLDOWN_MS', 'lichess_blocked_until',
                'lichess_blocked_status', 'lichessBlockRead', 'lichess_blocked', 'lichess_note_response', 'cacheAdd', 'explorerLookup'].map(n => declSrc(bg, n)).join('\n')
                + `\nlichess_blocked_until = ${blocked}; lichess_blocked_status = ${blockedBy};`, c);
            return c.explorerLookup({fen: '8/8/8/8/8/8/8/K6k w - - 0 1', db: 'masters'});
        };
        const res = (status) => () => ({status, ok: status === 200, headers: {get: () => null}, json: async () => ({moves: []})});
        const tok = await lookup(res(401)), rate = await lookup(res(429)), http = await lookup(res(500)), cool = await lookup(res(200), Date.now() + 60000);
        const tmo = await lookup(() => { const e = new Error('signal is aborted without reason'); e.name = 'AbortError'; throw e; });
        const off = await lookup(() => { throw new TypeError('Failed to fetch'); });
        const good = await lookup(res(200));
        ok('POPUP2-VIS-2 (3.1.343): 401 is kind token, 429 and the cooldown are rate, 500 is http',
           tok.kind === 'token' && rate.kind === 'rate' && cool.kind === 'rate' && http.kind === 'http' && http.error === 'HTTP 500', [tok, rate, cool, http]);
        ok('POPUP2-VIS-2 (3.1.343): the 4 s abort is timeout, a network failure is offline', tmo.kind === 'timeout' && off.kind === 'offline', [tmo, off]);
        ok('POPUP2-VIS-2 (3.1.343): an answer carries no error or kind', !good.error && !good.kind && Array.isArray(good.moves), good);
    } catch (e) { fails++; console.log('FAIL POPUP2-VIS-2 (3.1.343) threw: ' + (e && e.stack || e)); }
})();

// Review of POPUP2-VIS-2: a 503 parks lichess like a 429, but it is an outage, not a rate limit. It must not
// read "Lichess rate limit" in the panel, neither on the 503 itself nor during the cooldown it starts.
// Runs the REAL lichess_note_response and explorerLookup, sharing one cooldown between two lookups.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
        const pair = async (status) => {
            let first = true;
            const c = vm.createContext({console: {log() {}, warn() {}}, encodeURIComponent, AbortController, setTimeout, clearTimeout, Date, Number, TypeError,
                lichessAuthHeader: async () => ({}), chrome: {storage: {session: {get: async () => ({}), set: async () => {}}}},
                fetch: async () => { const s = first ? status : 200; first = false; return {status: s, ok: s === 200, headers: {get: () => null}, json: async () => ({moves: []})}; }});
            vm.runInContext(['EXPLORER_HOSTS', 'EXPLORER_DB', 'explorerCache', 'EXPLORER_CACHE_MAX', 'LICHESS_COOLDOWN_MS', 'lichess_blocked_until',
                'lichess_blocked_status', 'lichessBlockRead', 'lichess_blocked', 'lichess_note_response', 'cacheAdd', 'explorerLookup'].map(n => declSrc(bg, n)).join('\n'), c);
            const hit = await c.explorerLookup({fen: '8/8/8/8/8/8/8/K6k w - - 0 1', db: 'masters'});
            const parked = await c.explorerLookup({fen: '8/8/8/8/8/8/8/K5k1 w - - 0 1', db: 'masters'});
            return [hit, parked];
        };
        const [down, downParked] = await pair(503), [rate, rateParked] = await pair(429);
        ok('review POPUP2-VIS-2: a 503 and the cooldown it starts are kind http with the code, never rate',
           down.kind === 'http' && down.error === 'HTTP 503' && downParked.kind === 'http' && /^HTTP 503\b/.test(downParked.error), [down, downParked]);
        ok('review POPUP2-VIS-2: a 429 and its cooldown stay kind rate', rate.kind === 'rate' && rateParked.kind === 'rate', [rate, rateParked]);
    } catch (e) { fails++; console.log('FAIL review POPUP2-VIS-2 threw: ' + (e && e.stack || e)); }
})();

// ==== ensureOffscreen: a document in its idle countdown is asked to hold before the caller's init ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    // OFFSCREEN_HOLD_MS scaled down from 5 s
    const body = ['hasOffscreen', 'OFFSCREEN_HOLD_MS', 'holdOffscreen', 'offscreenCreating', 'ensureOffscreen'].map(n => declSrc(bsrc, n)).join('\n')
        .replace(/OFFSCREEN_HOLD_MS = \d+/, 'OFFSCREEN_HOLD_MS = 40');
    const run = async (answer) => {
        const log = [];
        const chromeStub = {runtime: {getContexts: async () => [{}],
            sendMessage: (m) => { log.push(Object.keys(m).join()); return Promise.resolve().then(answer); }},
            offscreen: {createDocument: async () => { log.push('create'); }, closeDocument: async () => { log.push('close'); }}};
        await new Function('chrome', 'console', body + '; return ensureOffscreen;')(chromeStub, {log() {}, warn() {}})();
        return log;
    };
    const held = await run(() => ({held: true}));
    const gone = await run(() => { throw new Error('Could not establish connection. Receiving end does not exist.'); });
    const mute = await run(() => undefined);
    ok('OFFSCREEN-HOLD: an existing document is asked to hold its idle close and, holding, is reused',
       held.join() === 'offscreenHold', held);
    ok('OFFSCREEN-HOLD: a document that no longer answers (closed in its countdown) is created anew',
       gone.join() === 'offscreenHold,create' && mute.join() === 'offscreenHold,create', [gone, mute]);
    const hung = await run(() => new Promise(() => {}));   // a wedged main thread answers nothing, ever
    ok('OFFSCREEN-HOLD: a document that is there but silent (hung) is closed and made again, not waited on forever',
       hung.join() === 'offscreenHold,offscreenHold,close,create', hung);
    let asks = 0;
    const slow = await run(() => (++asks === 1 ? new Promise(() => {}) : {held: true}));   // busy once, then answers
    ok('OFFSCREEN-HOLD: a document silent once but answering the second ask is kept (its engines live on)',
       slow.join() === 'offscreenHold,offscreenHold', slow);
})().catch(e => { fails++; console.log('FAIL OFFSCREEN-HOLD checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND1-RARE-1: the update notice opens Settings without taking over a Review tab ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const body = decls(b, ['KEEP_OPTIONS_PAGES', 'openSettingsTab']);
    const s = b.indexOf('  if (msg.openUpdates || msg.startUpdate) {'), e = b.indexOf('\n  }\n', s) + 4;
    const handler = b.slice(s, e);
    const run = async (pages) => {
        const log = {focused: null, created: null, optionsPage: false};
        const P = 'chrome-extension://x/src/options/options.html';
        const chrome = {
            runtime: {getURL: (p) => 'chrome-extension://x/' + p, openOptionsPage() { log.optionsPage = true; },
                      getContexts: async () => pages.map((h, i) => ({tabId: 10 + i, windowId: 1, documentUrl: h === 'popup' ? 'chrome-extension://x/src/popup/popup.html' : P + h}))},
            storage: {local: {set: (o, cb) => { log.set = o; cb(); }}},
            tabs: {update: async (id) => { log.focused = id; }, create: async (o) => { log.created = o.url; }},
            windows: {update: async () => {}}};
        await new Promise((res) => new Function('msg', 'chrome', 'sendResponse', body + handler)({openUpdates: true}, chrome, res));
        return log;
    };
    const onlyReview = await run(['#review', '#analysis', 'popup']);
    ok('BACKGROUND1-RARE-1: with only Review/Analysis open, the update notice opens Settings in a NEW tab',
       onlyReview.created === 'chrome-extension://x/src/options/options.html#settings/general' && onlyReview.focused === null
       && !onlyReview.optionsPage && onlyReview.set?.mephisto_focus_updates === true, onlyReview);
    const withAbout = await run(['#review', '#about']);
    ok('BACKGROUND1-RARE-1: ...and an options tab on another page is reused rather than the Review tab', withAbout.focused === 11 && !withAbout.created, withAbout);
    // the options page's own half (a Review tab ignores the flag) is checked in settings.test.js, UPDATER-5
})().catch(e => { fails++; console.log('FAIL BACKGROUND1-RARE-1 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND1-RARE-8: Copy Diagnostics says its times are UTC, and a cold start carries its day ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    let store = {mephisto_startup: []};
    const chrome = {storage: {local: {get: async (ks) => Object.fromEntries([ks].flat().map(k => [k, store[k]])), set: async (o) => { Object.assign(store, o); }}},
        runtime: {id: 'x', getManifest: () => ({version: '1', name: 'M'})}, permissions: {getAll: async () => ({origins: []})}};
    const c = vm.createContext({chrome, WORKER_T0: Date.UTC(2026, 11, 17, 18, 2, 11), startupMarks: ['ready +40ms'], mark() {},
        navigator: {userAgent: 'Chrome/152.0', platform: 'Mac'}, nativePorts: {}, traceRing: [{t: '18:02:11.123', body: 'x | y', n: 1}],
        checkBundledAssets: async () => ({ok: true}), offscreenStat: async () => 'ok', workerLoadLine: () => ''});
    vm.runInContext(decls(b, ['STARTUP_KEEP', 'STARTUP_KEEP_BROWSER', 'browserStarted', 'startupSaved', 'startupSaves', 'saveStartup', 'storedJson', 'buildDiagnostics']) + 'this.saveStartup = saveStartup; this.buildDiagnostics = buildDiagnostics;', c);
    await c.saveStartup();
    ok('BACKGROUND1-RARE-8: a cold start is stored with its DD.MM day and UTC clock time', store.mephisto_startup[0] === '17.12 18:02:11  ready +40ms', store.mephisto_startup);
    const rep = (await c.buildDiagnostics({})).report;
    ok('BACKGROUND1-RARE-8: the report labels the cold-start and trace times as UTC',
       /--- worker cold starts, UTC/.test(rep) && /--- last 1 trace lines, UTC ---/.test(rep) && rep.includes('17.12 18:02:11'), rep.split('\n').slice(-6));
})().catch(e => { fails++; console.log('FAIL BACKGROUND1-RARE-8 checks threw: ' + (e && e.stack || e)); });

// ==== the record of a browser restart is still there after a few minutes of browsing, with the panel's wait in it ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const store = {};
    let T = Date.UTC(2026, 11, 17, 18, 0, 0);
    class Clock extends Date { constructor(...a) { super(...(a.length ? a : [T])); } static now() { return T; } }
    // one life of the REAL worker over the shared storage; `hang` is an offscreen create that never ends
    const life = async ({hang = false, slowRead = false} = {}) => {
        let letRead; const inWrite = slowRead ? new Promise(r => { letRead = r; }) : null;
        const w = {writes: 0}, anyEv = () => ({addListener() {}, removeListener() {}, hasListener: () => false});
        const auto = () => new Proxy(function () {}, {get: (t, p) => p === 'then' ? undefined : (/^on[A-Z]/.test(p) ? anyEv() : auto()), apply: () => undefined});
        const part = (o) => new Proxy(o, {get: (t, p) => p in t ? t[p] : (/^on[A-Z]/.test(p) ? anyEv() : auto())});
        const local = {get: async (ks, cb) => { await null; const o = Object.fromEntries([ks].flat().filter(k => k in store).map(k => [k, JSON.parse(JSON.stringify(store[k]))])); cb?.(o); return o; },
                       set: async (o) => { w.writes++; if (letRead) { letRead(); letRead = null; for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); } Object.assign(store, JSON.parse(JSON.stringify(o))); }, remove() {}};
        const chrome = part({storage: {local, session: {get: async () => ({}), set: async () => {}}, onChanged: anyEv()},
            tabs: part({query: (o, cb) => cb && cb([]), sendMessage() {}}), offscreen: {createDocument: () => hang ? new Promise(() => {}) : Promise.resolve(), hasDocument: async () => false},
            permissions: {getAll: async () => ({origins: []})},
            runtime: part({id: 'x', lastError: undefined, getURL: (p) => p, getManifest: () => ({version: '1', name: 'M'}), getContexts: async () => [], sendMessage() {},
                onMessage: {addListener: (f) => { w.hear = f; }}, onStartup: {addListener: (f) => { w.browserStart = f; }}})});
        const c = vm.createContext({chrome, console: {log() {}, warn() {}, error() {}}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, Date: Clock,
            Promise, URL, TextDecoder, TextEncoder, self: {}, navigator: {userAgent: '', platform: ''}, importScripts() {}, AbortController,
            fetch: async () => (await inWrite, {ok: true, text: async () => '<body>x</body>', arrayBuffer: async () => new ArrayBuffer(1)})});
        c.globalThis = c;
        vm.runInContext(b, c, {filename: 'background-script.js'});
        w.idle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
        w.page = (askedAt) => w.hear({getTabId: true, askedAt}, {tab: {id: 1}}, () => {});
        w.open = (askedAt) => new Promise(res => w.hear({getPanelAssets: {board: null, askedAt}}, {tab: {id: 1}}, res));
        w.report = async () => (await c.buildDiagnostics({})).report;
        return w;
    };
    const boot = await life();
    boot.browserStart?.();
    boot.page(T - 3400); boot.page(T - 100);   // two restored tabs, the first asked 3.4 s before the worker ran its first line
    T += 40; await boot.open(T - 10); await boot.idle();
    const kept = (store.mephisto_startup_browser || [])[0] || '';
    ok('STARTUP: the restart record holds how long the page waited for the worker, and every step to the answer',
       /^17\.12 18:00:00 /.test(kept) && kept.includes('  page-asked -3400ms') && !kept.includes('-100ms') && kept.includes('  panel-asked +30ms') && ['panel-assets', 'offscreen', 'ready', 'panel-heard', 'panel-answered'].every(k => new RegExp(`  ${k} \\+40?ms`).test(kept)), kept);
    ok('STARTUP: ...as one line of each list, however often it was written again', store.mephisto_startup_browser?.length === 1 && store.mephisto_startup.length === 1 && store.mephisto_startup[0] === kept, store);
    T += 1000; await boot.open(T); await boot.idle();
    ok('STARTUP: ...a second open in the same life changes nothing', store.mephisto_startup_browser?.[0] === kept);
    let last;
    for (let i = 0; i < 6; i++) { T += 60000; last = await life(); await last.idle(); }
    ok('STARTUP: six ordinary wakes later the restart record is still in place, and the other list holds five', store.mephisto_startup_browser?.join() === kept && store.mephisto_startup.length === 5
       && !store.mephisto_startup.includes(kept), store);
    ok('STARTUP: ...an ordinary wake writes at most twice', last.writes <= 2, last.writes);
    const report = await last.report(), at = report.indexOf('--- browser starts, UTC');
    ok('STARTUP: Copy Diagnostics prints both lists', at > report.indexOf('--- worker cold starts, UTC') && report.slice(at).split('\n')[1] === kept, report.split('\n').slice(-12));
    // the panel's files are read while the record is being written: that mark is not lost
    T += 60000; const slow = await life({slowRead: true}); await slow.idle();
    ok('STARTUP: a step that ends during the first write is still added', / panel-assets /.test(store.mephisto_startup.at(-1) + ' ') && /ready/.test(store.mephisto_startup.at(-1)), store.mephisto_startup.at(-1));
    T += 60000; const hung = await life({hang: true}); hung.browserStart?.(); await hung.idle();
    ok('STARTUP: a restart whose engine document never comes up is on record all the same', store.mephisto_startup_browser?.length === 2 && !/ready/.test(store.mephisto_startup_browser[1]), store.mephisto_startup_browser);
    for (let i = 0; i < 3; i++) { T += 60000; const w = await life(); w.browserStart?.(); await w.idle(); }
    ok('STARTUP: three restarts are kept', store.mephisto_startup_browser?.length === 3 && !store.mephisto_startup_browser.includes(kept), store.mephisto_startup_browser);
})().catch(e => { fails++; console.log('FAIL STARTUP checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND1-RARE-6: a provider error inside a 200 answer is not cached as an answer ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const providers = decls(bsrc, ['CLOUD_PROVIDERS']);
    const ha = bsrc.indexOf('  if (msg.cloudAnalyse) {'), hb = bsrc.indexOf('\n    return true;\n  }\n', ha) + '\n    return true;\n  }\n'.length;
    // the first answer of each provider is its JSON-level failure, every later one a real move
    const answers = {'chess-api': [{type: 'error', text: 'overloaded'}], 'stockfish.online': [{success: false, data: 'busy'}]};
    let fetches = 0;
    const c = vm.createContext({Math, Number, String, JSON, Map, Promise, Date, Array, AbortController, setTimeout, clearTimeout, console,
        fetch: async (url) => { fetches++; const k = url.includes('chess-api') ? 'chess-api' : 'stockfish.online';
            const j = answers[k].shift() || (k === 'chess-api' ? {move: 'e2e4', eval: 0.3, depth: 14} : {success: true, bestmove: 'bestmove e2e4', evaluation: 0.3, continuation: 'e2e4'});
            return {ok: true, status: 200, text: async () => JSON.stringify(j)}; }});
    vm.runInContext(`const CLOUD_TIMEOUT_MS = 20000, CLOUD_CACHE_MS = 15000, CLOUD_RETRY_PAUSE_MS = 0, CLOUD_429_PAUSE_MS = 0;
        const cloudCache = new Map(), cloudInFlight = new Map();
        function cloudEnvelope(pv) { return {bestmove: pv[0]}; }
        ${providers}
        function ask(q) { return new Promise(res => { (function (msg, sender, sendResponse) { ${bsrc.slice(ha, hb)} })({cloudAnalyse: q}, {}, res); }); }`, c);
    const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    for (const engine of ['cloud-chessapi', 'cloud-stockfish-online']) {
        fetches = 0;
        const first = await c.ask({engine, fen, depth: 10, thinkMs: null});
        const again = await c.ask({engine, fen, depth: 10, thinkMs: null});
        const third = await c.ask({engine, fen, depth: 10, thinkMs: null});
        ok(`BACKGROUND1-RARE-6: ${engine}: a 200 with an error body is shown as the error, not cached: the next ask fetches and gets the move`,
           first.error && !first.bestmove && again.bestmove === 'e2e4' && fetches === 2, {first, again, fetches});
        ok(`BACKGROUND1-RARE-6: ${engine}: ...and a real answer is still cached`, third.bestmove === 'e2e4' && fetches === 2, {third, fetches});
    }
})().catch(e => { fails++; console.log('FAIL BACKGROUND1-RARE-6 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND1-RARE-2: a tab switch during the Follow-screen capture drops the frame ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const s = b.indexOf('  if (msg.captureAndRecognize) {'), e = b.indexOf('\n  }\n', s) + 4;
    const handler = b.slice(s, e);
    // `active`: the window's active tab id before the capture, then after it
    const run = (active) => new Promise((res) => {
        const log = {recognised: 0, queries: 0};
        const chrome = {runtime: {lastError: null, sendMessage: async () => { log.recognised++; return {fen: 'x'}; }},
            tabs: {query: async (q) => [{id: active[Math.min(log.queries++, active.length - 1)], windowId: q.windowId}],
                   captureVisibleTab: async () => 'data:image/jpeg;base64,AAAA', sendMessage() {}}};
        const sendResponse = (r) => res({r, log});
        new Function('msg', 'sender', 'chrome', 'sendResponse',
            'let snapCaptureMs, snapRecogniseMs, snapStages, snapBytes; const SNAP_JPEG_QUALITY = 80;'
            + 'const tabOfAsker = async (m, s) => s.tab; const ensureOffscreen = async () => {};'
            + 'const reply = (p) => { p.then(sendResponse).catch(e => sendResponse({error: String(e)})); return true; };'
            + handler)({captureAndRecognize: {crop: null}}, {tab: {id: 7, windowId: 1, active: true}}, chrome, sendResponse);
    });
    const stay = await run([7, 7]), away = await run([7, 9]), before = await run([9]);
    ok('BACKGROUND1-RARE-2: the asker still in front after the capture: the frame is recognised', stay.r.fen === 'x' && stay.log.recognised === 1, stay);
    ok('BACKGROUND1-RARE-2: a switch to another tab during the capture drops the frame unread',
       away.r.error === 'tab is not visible' && away.log.recognised === 0, away);
    ok('BACKGROUND1-RARE-2: ...and so does a switch made before the capture (sender.tab still says active)',
       before.r.error === 'tab is not visible' && before.log.recognised === 0, before);
})().catch(e => { fails++; console.log('FAIL BACKGROUND1-RARE-2 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND1-RARE-7: a double-click on Review Game opens one Review tab, not two racing for the game ====
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const ba = bg.indexOf('  if (msg.openReview) {');
    const urls = [], clock = {t: 5000};
    const chrome = {storage: {local: {set: (o, cb) => cb()}}, tabs: {create: ({url}) => urls.push(url)},
                    runtime: {getURL: (p) => 'chrome-extension://x/' + p}};
    const send = new Function('chrome', 'Date', decls(bg, ['REVIEW_REPEAT_MS', 'lastReviewAsk'])
        + 'return (msg) => {' + bg.slice(ba, bg.indexOf('\n  }\n', ba) + 4) + '};')(chrome, {now: () => clock.t});
    // the engine went a depth deeper between the two
    send({openReview: '1. e4 {[%eval 0.30] [%depth 18]} e5'}); clock.t += 300; send({openReview: '1. e4 {[%eval 0.31] [%depth 19]} e5'});
    ok('BACKGROUND1-RARE-7: the same game sent twice 300 ms apart opens ONE Review tab', urls.length === 1, urls.length);
    send({openReview: '1. d4 d5'});
    ok('BACKGROUND1-RARE-7: ...a different game still opens its own tab', urls.length === 2, urls.length);
    clock.t += 5000; send({openReview: '1. d4 d5'});
    ok('BACKGROUND1-RARE-7: ...and the same game asked for again seconds later opens again', urls.length === 3, urls.length);
})();

// ==== BACKGROUND1-RARE-1 (review): before Chrome 116 (no getContexts) the update notice still opens Settings ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const body = decls(b, ['KEEP_OPTIONS_PAGES', 'openSettingsTab']);
    const log = {created: null};
    const chrome = {runtime: {getURL: (p) => 'chrome-extension://x/' + p},
                    tabs: {update: async () => {}, create: async (o) => { log.created = o.url; }}, windows: {update: async () => {}}};
    let err = null;
    await new Function('chrome', body + 'return openSettingsTab();')(chrome).catch((e) => { err = String(e); });
    ok('BACKGROUND1-RARE-1: without chrome.runtime.getContexts the update notice opens Settings in a new tab, no throw',
       !err && log.created === 'chrome-extension://x/src/options/options.html#settings/general', {err, log});
})().catch(e => { fails++; console.log('FAIL BACKGROUND1-RARE-1 getContexts checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND1-RARE-5: an update check cached while the clock ran ahead is not fresh once the clock is corrected ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const run = (at) => {
        const c = vm.createContext({AbortController, AbortSignal, setTimeout, clearTimeout, Date, String, Array, parseInt, UPDATE_REPO: 'o/r', UPDATE_TTL_MS: 12 * 3600e3,
            asked: 0, chrome: {runtime: {getManifest: () => ({version: '3.1.330'})},
                storage: {local: {get: async () => ({mephisto_update_check: {at, result: {latest: '3.1.330'}}}), set: async () => {}}}}});
        c.fetch = async () => { c.asked++; return {ok: true, json: async () => ({tag_name: 'v3.1.331', html_url: 'u', body: '', assets: []})}; };
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8') + '\n' + decls(bg, ['isNewer']) + decls(bg, ['VERSION_TAG', 'updateCheck']), c);
        return vm.runInContext('updateCheck()', c).then(r => ({cached: r.cached, latest: r.latest, asked: c.asked}));
    };
    const ahead = await run(Date.now() + 365 * 86400e3);
    ok('BACKGROUND1-RARE-5: a cache stamped a year in the future is checked again, not served as fresh',
       ahead.cached === false && ahead.latest === '3.1.331' && ahead.asked === 1, ahead);
    const fresh = await run(Date.now() - 3600e3);
    ok('BACKGROUND1-RARE-5: ...while a one-hour-old cache is still served without a request',
       fresh.cached === true && fresh.asked === 0, fresh);
})().catch(e => { fails++; console.log('FAIL BACKGROUND1-RARE-5 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND1-RARE-4: the lichess cooldown survives a worker restart ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const session = {};   // chrome.storage.session outlives the worker, the module globals do not
    const worker = () => {
        const c = vm.createContext({console: {warn() {}, log() {}}, Date, Number, Math,
            chrome: {storage: {session: {get: async (k) => ({[k]: session[k]}), set: async (o) => { Object.assign(session, o); }}}}});
        vm.runInContext(decls(bg, ['LICHESS_COOLDOWN_MS', 'lichess_blocked_until', 'lichessBlockRead', 'lichess_blocked', 'lichess_note_response']), c);
        return c;
    };
    const first = worker();
    first.lichess_note_response({status: 429, headers: {get: () => null}}, 'explorer');
    await new Promise(r => setTimeout(r, 0));
    const second = worker();   // the cold start inside the 60 s ban
    ok('BACKGROUND1-RARE-4: a 429 in one worker still blocks lichess in the worker that replaces it', (await second.lichess_blocked()) === true, session);
    session.lichess_blocked_until = Date.now() - 1;
    ok('BACKGROUND1-RARE-4: ...and an expired stored deadline blocks nothing', (await worker().lichess_blocked()) === false);
})().catch(e => { fails++; console.log('FAIL BACKGROUND1-RARE-4 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND1-RARE-9: a short commentary piece that also parses as protobuf ("h6") is kept as text ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const d = new Function(decls(bg, ['ccrWalk', 'ccrIsMsg', 'ccrText']) + 'return {ccrText, ccrIsMsg};')();
    const vi = (n) => { const o = []; while (n > 127) { o.push((n & 127) | 128); n >>>= 7; } o.push(n); return o; };
    const mf = (f, bytes) => [...vi(f * 8 + 2), ...vi(bytes.length), ...bytes];
    const t = (s) => [...s].map(ch => ch.charCodeAt(0));
    const comment = Uint8Array.from([...mf(1, t('Black should play ')), ...mf(1, t('h6')), ...mf(1, t(' here.'))]);
    ok('BACKGROUND1-RARE-9: "h6" parses as a message (field 13, varint), the trap this guards', d.ccrIsMsg(Uint8Array.from(t('h6'))));
    ok('BACKGROUND1-RARE-9: ...and the commentary keeps it: "Black should play h6 here."', d.ccrText(comment) === 'Black should play h6 here.', d.ccrText(comment));
    const nested = Uint8Array.from(mf(5, mf(1, t('A fine move'))));
    ok('BACKGROUND1-RARE-9: ...while a nested message that holds text is still read through', d.ccrText(nested) === 'A fine move', d.ccrText(nested));
}

// ==== BACKGROUND1-RARE-3: a spawned chess.com review tab the user took over is left open ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    // `later` is the spawned tab as Chrome reports it when the review returns; `inject` throws for a tab the user navigated
    const run = async (later, injectFails = false) => {
        const removed = [];
        const c = vm.createContext({URL, Uint8Array, Array, String, ccrEncodeGameReview: () => [1], toB64: () => 'AQ==', b64ToU8: () => new Uint8Array(), ccrDecodeFrames: () => ({}),
            ccrEnsureTab: async () => ({tab: {id: 99, url: ''}, spawned: true}),
            chrome: {scripting: {executeScript: async () => { if (injectFails) throw new Error('Frame was removed'); return [{result: {frames: []}}]; }},
                     tabs: {get: async (id) => ({id, ...later}), remove: async (id) => { removed.push(id); }}}});
        vm.runInContext(decls(bg, ['CCR_BUSY_PATH', 'ccrCalmTab', 'chesscomAnalyzeOne']), c);
        await vm.runInContext('chesscomAnalyzeOne({game: {moves: ["e4"]}})', c);
        return removed.length;
    };
    ok('BACKGROUND1-RARE-3: a spawned tab still in the background on the home page is closed after the review',
       await run({active: false, url: 'https://www.chess.com/home'}) === 1);
    ok('BACKGROUND1-RARE-3: ...one the user switched to is left open', await run({active: true, url: 'https://www.chess.com/home'}) === 0);
    ok('BACKGROUND1-RARE-3: ...one the user started a game in is left open, even after switching away',
       await run({active: false, url: 'https://www.chess.com/game/live/123'}) === 0);
    ok('BACKGROUND1-RARE-3: ...and a failed injection (the user navigated it) does not close the tab they are on',
       await run({active: true, url: 'https://www.chess.com/play/online'}, true) === 0);
})().catch(e => { fails++; console.log('FAIL BACKGROUND1-RARE-3 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND2-RARE-3: a paced mouseMoved answered after its give-up is not a step-cost sample ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const held = [];   // the hidden tab's mouseMoved callbacks, answered when it "paints again"
    const chromeStub = {runtime: {lastError: null}, debugger: {sendCommand: (t, m, p, cb) => { if (p.hold) held.push(cb); else cb(); }}};
    const api = new Function('chrome', 'setTimeout', 'clearTimeout',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0, pacedCalls = 0, pacedTotalMs = 0;'
        + 'const CDP_HUNG_MS = 1e9, CDP_MOVE_ACK_MS = 5; const attached = new Set([5]), moveStalled = new Set();'
        + decls(b, ['CDP_FORCE', 'PRESS_FORCE', 'withForce', 'cdpDispatch'])
        + 'return {cdpDispatch, paced: () => [pacedCalls, pacedTotalMs]};')(chromeStub, setTimeout, clearTimeout);
    const r = await api.cdpDispatch({tabId: 5}, {type: 'mouseMoved', x: 1, y: 1, hold: true}, true);
    await new Promise(res => setTimeout(res, 40));
    held.forEach(cb => cb());   // the late ack, 40+ ms after a 5 ms give-up
    ok('BACKGROUND2-RARE-3: a paced move that stalled is given up on', r === 'stalled', r);
    ok('BACKGROUND2-RARE-3: ...and its late ack adds no sample to the step-cost average', api.paced()[0] === 0, api.paced());
    await api.cdpDispatch({tabId: 5}, {type: 'mouseMoved', x: 2, y: 2}, true);
    ok('BACKGROUND2-RARE-3: ...while a paced move answered in time is still counted', api.paced()[0] === 1, api.paced());
})().catch(e => { fails++; console.log('FAIL BACKGROUND2-RARE-3 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND2-RARE-2: a snap click's hold starts at the press, not at an unanswered mouseMoved ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const region = b.slice(b.indexOf('const attached = new Set();'), b.indexOf('chrome.debugger.onDetach?.addListener'))
        .replace('CDP_MOVE_ACK_MS = 1000', 'CDP_MOVE_ACK_MS = 1500')
        .replace('ATTACH_SETTLE_MS = 450', 'ATTACH_SETTLE_MS = 0');
    ok('BACKGROUND2-RARE-2: the sliced region holds cdpClick and the 1500 ms move give-up',
       /function cdpClick\(/.test(region) && /CDP_MOVE_ACK_MS = 1500/.test(region));
    const at = {};   // a tab that stops painting: the move is never answered, press and release are
    const chromeStub = {runtime: {lastError: null}, debugger: {attach: (t, v, cb) => cb(),
        sendCommand: (t, m, p, cb) => { at[p.type] = Date.now(); if (p.type !== 'mouseMoved') setTimeout(cb, 0); }}};
    const quiet = (f, ms) => { const t = setTimeout(f, ms); t.unref && t.unref(); return t; };
    const api = new Function('chrome', 'setTimeout', 'clearTimeout',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0;'
        + 'const CDP_HUNG_MS = 1e9;' + region
        + 'return {cdpClick};')(chromeStub, quiet, clearTimeout);
    await api.cdpClick(11, 100, 100, 8);
    const held = at.mouseReleased - at.mousePressed;
    ok('BACKGROUND2-RARE-2: the snap still sends its move before the press', at.mouseMoved <= at.mousePressed, at);
    // the hold is 50-160 ms; waiting on the 1500 ms move give-up would read ~1500+
    ok('BACKGROUND2-RARE-2: ...and an unanswered move does not stretch the press past its hold', held >= 40 && held < 1000, held);
})().catch(e => { fails++; console.log('FAIL BACKGROUND2-RARE-2 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND2-RARE-4: a toolbar click on a tab with no live content script says to reload ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const src = b.slice(b.indexOf('chrome.action.onClicked.addListener('), b.indexOf('// Native messaging, owned HERE'));
    const run = async (sendError, lang) => {
        let click = null; const injected = [];
        const chrome = {runtime: {lastError: null},
            action: {onClicked: {addListener: (f) => { click = f; }}},
            storage: {local: {get: async () => (lang ? {language: JSON.stringify(lang)} : {})}},
            tabs: {sendMessage: (id, msg, cb) => { chrome.runtime.lastError = sendError ? {message: sendError} : null; cb(); chrome.runtime.lastError = null; }},
            scripting: {executeScript: async (o) => { injected.push(o); return []; }}};
        const loc = {en: {'panel.reload_the_page': 'Reload this page - the extension was updated'}, de: {'panel.reload_the_page': 'Seite neu laden - die Erweiterung wurde aktualisiert'}};
        const MephistoI18n = {DEFAULT_LANG: 'en', fetchLocale: async (l) => loc[l] || null};
        new Function('chrome', 'MephistoI18n', src)(chrome, MephistoI18n);
        click({id: 7});
        await new Promise(r => setTimeout(r, 20));
        return injected;
    };
    const dead = await run('Could not establish connection. Receiving end does not exist.', 'de');
    ok('BACKGROUND2-RARE-4: a click on a tab whose content script is gone shows a hint in that tab',
       dead.length === 1 && dead[0].target.tabId === 7, dead.map(o => o.target));
    ok('BACKGROUND2-RARE-4: ...in the chosen language', dead[0] && dead[0].args[0] === 'Seite neu laden - die Erweiterung wurde aktualisiert', dead[0] && dead[0].args);
    // the injected function must run standalone: it shows the text and removes itself
    const kids = [];
    const el = {style: {}, addEventListener: () => {}, remove: () => kids.splice(kids.indexOf(el), 1)};
    const timers = [];
    new Function('document', 'setTimeout', 'return ' + dead[0].func.toString())(
        {createElement: () => el, documentElement: {appendChild: (e) => kids.push(e)}}, (f, ms) => timers.push([f, ms]))(dead[0].args[0]);
    ok('BACKGROUND2-RARE-4: ...the hint names Mephisto and goes away by itself',
       kids.length === 1 && /^Mephisto - Seite neu laden/.test(el.textContent) && timers.length === 1 && (timers[0][0](), kids.length === 0), el.textContent);
    ok('BACKGROUND2-RARE-4: a live tab gets no hint', (await run(null)).length === 0);
    ok('BACKGROUND2-RARE-4: ...nor does a tab that only closed its reply port',
       (await run('The message port closed before a response was received.')).length === 0);
    const en = await run('Receiving end does not exist.', null);
    ok('BACKGROUND2-RARE-4: no language set: the English text', en[0] && en[0].args[0] === 'Reload this page - the extension was updated', en[0] && en[0].args);
})().catch(e => { fails++; console.log('FAIL BACKGROUND2-RARE-4 checks threw: ' + (e && e.stack || e)); });

// ==== BACKGROUND2-RARE-5: the lichess archive asks for standard chess at every time control, as chess.com's does ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const asked = [];
    const c = vm.createContext({URL, encodeURIComponent, Error, setTimeout, clearTimeout, AbortController,
        lichess_blocked: async () => false, lichess_note_response: () => {},
        fetch: async (url) => { asked.push(url); return {ok: true, status: 200, body: null, text: async () => ''}; }});
    vm.runInContext(decls(bg, ['ARCHIVE_TIMEOUT_MS', 'archiveFetch', 'fetchArchivePgn']), c);
    await vm.runInContext("fetchArchivePgn('lichess', 'someone', 40)", c);
    const perf = (new URL(asked[0]).searchParams.get('perfType') || '').split(',');
    ok('BACKGROUND2-RARE-5: a lichess Player Book / prep archive includes bullet and ultraBullet games',
       perf.includes('bullet') && perf.includes('ultraBullet'), perf);
    // the Review page's own lichess import already asks for the full standard list: the two must agree
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const rvPerf = (/perfType=([\w,]+)/.exec(rv) || [])[1];
    ok('BACKGROUND2-RARE-5: ...the same standard time controls the Review import asks for (no variants)',
       rvPerf && perf.slice().sort().join() === rvPerf.split(',').sort().join(), {perf, rvPerf});
})().catch(e => { fails++; console.log('FAIL BACKGROUND2-RARE-5 checks threw: ' + (e && e.stack || e)); });

// ==== STORES-RARE-3: one updater writer at a time across pages (Web Locks) ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const upSrc = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    // Node's own navigator.locks is the real Web Locks API. Two pages = two loads of the updater.
    let held = [], asked = 0;
    const release = () => { held.splice(0).forEach(r => r({auto_update: false})); };
    const load = () => {
        const c = vm.createContext({console, TextDecoder, TextEncoder, Uint8Array, Set, JSON, Promise, setTimeout, navigator,
            chrome: {runtime: {getManifest: () => ({version: '3.1.343'})},
                     // the first run's opening read is held: that run owns the lock until it is let go
                     storage: {local: {get: () => { asked++; return new Promise(r => held.push(r)); }}}}});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(upSrc.replace('const MephistoUpdater =', 'var MephistoUpdater =').replace(/\nif \(typeof module[\s\S]*$/, ''), c);
        return vm.runInContext('MephistoUpdater', c);
    };
    const pageA = load(), pageB = load();
    // a run that waits on the held read reads HUNG, never silently passes
    const code = (p) => Promise.race([p.then(() => 'resolved', e => (e && e.code) || String(e)), new Promise(r => setTimeout(() => r('HUNG'), 3000))]);
    const first = code(pageA.install());
    await new Promise(r => setTimeout(r, 20));
    const [second, back, finish] = await Promise.all([code(pageB.install()), code(pageB.rollback()), code(pageB.finishStaged())]);
    ok('STORES-RARE-3: a second Install while one runs in another page is refused with MPH-U20', second === 'MPH-U20', second);
    ok('STORES-RARE-3: ...and so are Roll Back and Finish', back === 'MPH-U20' && finish === 'MPH-U20', [back, finish]);
    ok('STORES-RARE-3: ...without a single read of their own (nothing was touched)', asked === 1, asked);
    release();
    ok('STORES-RARE-3: the first run goes on to its own end', await first === 'MPH-U03', await first);
    const again = code(pageB.install());
    await new Promise(r => setTimeout(r, 20));
    release();
    ok('STORES-RARE-3: once it is done, the next Install runs', await again === 'MPH-U03' && asked === 2, [await again, asked]);
})().catch(e => { fails++; console.log('FAIL STORES-RARE-3 checks threw: ' + (e && e.stack || e)); });

// ---- audit 3.1.343 CONTENT1-VIS-17 (review): the popup's early theme tag stays out of the in-page markup ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const c = vm.createContext({panelAssetCache: null, TEXTURED_THEMES: ['wood', 'marble', 'newspaper'], PANEL_CSS: [],
        text: async (p) => fs.readFileSync(ROOT + '/' + p, 'utf8'), inlineCssUrls: async (css) => css});
    vm.runInContext(decls(bsrc, ['buildPanelAssets', 'loadPanelAssets']), c);
    vm.runInContext('buildPanelAssets(null)', c).then((a) => {
        ok('CONTENT1-VIS-17: the panel markup carries no <script> (theme-early.js is the toolbar popup\'s own)',
           /theme-early\.js/.test(fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8'))
           && a.html.includes('id="config"') && !/<script/i.test(a.html), a.html.slice(0, 120));
    }).catch(e => { fails++; console.log('FAIL CONTENT1-VIS-17 asset check threw: ' + (e && e.stack || e)); });
}
// ---- the panel's assets: one build for the warm-up and the click that overlaps it, and a failed one is not kept ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const w = {reads: 0, fail: null};
    const c = vm.createContext({panelAssetCache: null, TEXTURED_THEMES: ['wood', 'marble', 'newspaper'], PANEL_CSS: ['a.css'],
        text: async (p) => {
            if (p.endsWith('.html')) w.reads++;
            await new Promise(r => setTimeout(r, 2));
            if (w.fail === 'throw') throw new Error('Failed to fetch');
            return w.fail === 'empty' ? '' : p.endsWith('.html') ? '<html><body>PANEL</body></html>' : 'css';
        }, inlineCssUrls: async (css, keep) => `${css} ${keep}`});
    vm.runInContext(bsrc.slice(bsrc.search(/\n(async )?function buildPanelAssets\(/), bsrc.indexOf('const TEXTURED_THEMES')), c);
    const open = (theme) => { c.theme = theme; return vm.runInContext('buildPanelAssets(theme)', c).then(a => a.css, e => e.message); };
    const both = await Promise.all([open('blue'), open(null)]), later = await open('green');
    ok('ASSETS: a click during the warm-up build shares it, and later opens read nothing', w.reads === 1 && both.join() === 'css null,css null' && later === 'css null', [w.reads, both, later]);
    const mixed = await Promise.all([open('wood'), open('marble')]);
    ok('ASSETS: ...another board texture is its own build, each caller gets its own', w.reads === 3 && mixed.join() === 'css wood,css marble', [w.reads, mixed]);
    for (const fail of ['throw', 'empty']) {
        w.fail = fail; w.reads = 0;
        const bad = await Promise.all([open('newspaper'), open('newspaper')]);
        w.fail = null;
        const good = await open('newspaper');
        ok(`ASSETS: a build that ${fail === 'throw' ? 'failed' : 'came back empty'} is forgotten, the next open builds again`, w.reads === 2 && good === 'css newspaper' && bad[0] === bad[1], [w.reads, bad, good]);
        c.panelAssetCache = null;
    }
    const toB64 = new Function(declSrc(bsrc, 'toB64') + '; return toB64;')();
    const sizes = [0, 1, 0x7fff, 0x8000, 0x8001, 200001];
    ok('ASSETS: toB64 encodes every size as Buffer does, over its 32 KB steps',
       sizes.every(n => { const u = Uint8Array.from({length: n}, (_, i) => (i * 31 + (i >> 8)) & 255); return toB64(u) === Buffer.from(u).toString('base64'); }));
})().catch(e => { fails++; console.log('FAIL ASSETS checks threw: ' + (e && e.stack || e)); });
// ---- a translated panel gets English for the keys its language lacks, not the whole English table ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8'), isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const locale = (lang) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${lang}.json`, 'utf8'));
    const en = locale('en'), gone = 'panel.tab_play';
    // the REAL worker listener, over the real i18n.js; `files` answers the locale reads
    const worker = (files) => {
        const w = {reads: []};
        const chrome = {runtime: {getURL: (p) => p, id: 'x', onMessage: {addListener: (f) => { w.hear = f; }}}};
        const c = vm.createContext({chrome, console: {log() {}, warn() {}}, Promise, Map, Object, JSON,
            fetch: async (url) => { const lang = /locales\/(\w+)\.json/.exec(url)[1]; w.reads.push(lang); const t = files[lang]; return {ok: !!t, json: async () => JSON.parse(JSON.stringify(t))}; }});
        c.self = c;
        vm.runInContext(isrc, c);
        const at = bsrc.indexOf('chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {');
        vm.runInContext(bsrc.slice(bsrc.indexOf('function editPanelTabs('), bsrc.indexOf('\n});\n', at) + 5), c);
        w.ask = (lang) => new Promise((res) => w.hear({i18nStrings: {lang}}, {}, res)).then(r => JSON.parse(JSON.stringify(r)));
        return w;
    };
    // what the panel shows: load_language's two setters, then every key looked up
    const shown = (lang, r) => { const c = vm.createContext({}); c.self = c; vm.runInContext(isrc, c);
        c.MephistoI18n.setFallback(r.en || r.strings); c.MephistoI18n.setStrings(lang, r.strings || r.en); return (k) => c.MephistoI18n.t(k, 'MISSING'); };
    const de = locale('de'); delete de[gone];
    const w = worker({de, en}), r = await w.ask('de'), show = shown('de', r);
    ok('I18N-SEND: a language that lacks one key gets exactly that key in English', JSON.stringify(r.en) === JSON.stringify({[gone]: en[gone]}), Object.keys(r.en || {}).length);
    ok('I18N-SEND: ...the panel shows it in English and every other key in its language',
       show(gone) === en[gone] && Object.keys(en).every(k => show(k) === (k === gone ? en[k] : de[k])));
    await w.ask('de'); await w.ask('en');
    ok('I18N-SEND: later opens read no file again', w.reads.sort().join() === 'de,en', w.reads);
    const full = await worker({de: locale('de'), en}).ask('de'), english = await w.ask('en');
    ok('I18N-SEND: a complete translation gets no English at all, an English panel its one table', JSON.stringify(full.en) === '{}' && english.en === null && english.strings[gone] === en[gone]);
    const files = {en}, bad = worker(files), none = await bad.ask('de');
    ok('I18N-SEND: a language that cannot be read gets all of English, so nothing shows as a raw key', none.strings === null && shown('de', none)(gone) === en[gone]);
    files.de = de;
    ok('I18N-SEND: ...and it is read again at the next open', (await bad.ask('de')).strings?.['panel.tab_play'] === undefined && bad.reads.join() === 'de,en,de', bad.reads);
    const alone = await worker({de}).ask('de');
    ok('I18N-SEND: English missing costs the fallback only', alone.en === null && Object.keys(alone.strings).length === Object.keys(de).length);
})().catch(e => { fails++; console.log('FAIL I18N-SEND checks threw: ' + (e && e.stack || e)); });
// ---- lists that only grew: the frame times of a native engine, the matched puzzle addresses ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    let T = 1e12, emit;
    const c = vm.createContext({NATIVE_HOSTS: {'sf-native': {app: 'com.x.sf', label: 'Stockfish'}}, nativePorts: {}, popupPortsByName: {}, nativeRequestOwner: new Map(),
        nativeFramesIn: 0, nativeFramesRecent: [], nativeFramesOut: 0, nativeTrace() {}, Date: {now: () => T},
        chrome: {runtime: {connectNative: () => ({onMessage: {addListener(f) { emit = f; }}, onDisconnect: {addListener() {}}})}}});
    vm.runInContext(declSrc(b, 'ensureNative') + "\nensureNative('sf-native');", c);
    for (let i = 0; i < 10000; i++) { emit({id: 1, info: {depth: 1}}); T += 20; }
    ok('GROWTH: 10,000 native frames over 200 s leave the last second of them, and all are counted', c.nativeFramesRecent.length === 50 && c.nativeFramesIn === 10000, [c.nativeFramesRecent.length, c.nativeFramesIn]);
    let hear;
    const p = vm.createContext({self: {}, puzzleNetTabs: new Set([7]), setTimeout() {}, chrome: {debugger: {onEvent: {addListener(f) { hear = f; }}}}});
    const from = b.indexOf('chrome.debugger.onEvent?.addListener(');
    vm.runInContext(b.slice(b.indexOf('const PUZZLE_BODY_URL ='), b.indexOf('// Both toggles, read fresh')) + b.slice(from, b.indexOf('\n});\n', from) + 5), p);
    for (let i = 0; i < 40; i++) hear({tabId: 7}, 'Network.responseReceived', {requestId: 'r' + i, response: {url: 'https://lichess.org/training/' + i, mimeType: 'application/json'}});
    const seen = p.self.puzzleNetDebug();
    ok('GROWTH: of the matched puzzle addresses the last six are kept, and all are counted',
       vm.runInContext('puzzleNet.urls.length', p) === 6 && seen.matched === 40 && seen.urls.at(0) === '/training/34' && seen.urls.at(-1) === '/training/39', seen);
}
// ---- CONTENT3-VIS-4 (3.1.343): the worker tells the content script to make its panel click-through only once the reach is over ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const region = b.slice(b.indexOf('const attached = new Set();'), b.indexOf('chrome.debugger.onDetach?.addListener'))
        .replace('CDP_MOVE_ACK_MS = 1000', 'CDP_MOVE_ACK_MS = 60000')
        .replace('CDP_CLICK_GRACE_MS = 3000', 'CDP_CLICK_GRACE_MS = 60000')
        .replace('ATTACH_SETTLE_MS = 450', 'ATTACH_SETTLE_MS = 0');
    const quiet = (f, ms) => { const t = setTimeout(f, ms); t.unref && t.unref(); return t; };
    const log = [];
    let answer = true;   // false: the content script never answers
    const chromeStub = {runtime: {lastError: null},
        tabs: {sendMessage: (tab, msg, opts) => { log.push('through:' + msg.panelThrough + '@' + opts.frameId);
            return answer ? new Promise(r => setTimeout(() => { log.push('armed'); r({armed: true}); }, 15)) : new Promise(() => {}); }},
        debugger: {attach: (t, v, cb) => cb(),
            sendCommand: (t, m, p, cb) => { if (log[log.length - 1] !== p.type) log.push(p.type); setTimeout(cb, 0); }}};
    const api = new Function('chrome', 'setTimeout', 'clearTimeout',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0;'
        + 'const CDP_HUNG_MS = 1e9;' + region
        + 'return {cdpClick, cdpDrag};')(chromeStub, quiet, clearTimeout);
    const keep = setInterval(() => {}, 1000);
    try {
        await api.cdpClick(3, 300, 300, 300, 7);
        const click = log.splice(0).join(',');
        ok('CONTENT3-VIS-4 (3.1.343): a click under the panel asks for click-through after its cursor path and before the press, and waits for it',
           /^mouseMoved,through:7@0,armed,mousePressed,mouseReleased$/.test(click), click);
        await api.cdpClick(3, 320, 320, 300);
        ok('...a click with no token asks nothing', !log.splice(0).some(e => e.startsWith('through')));
        await api.cdpClick(3, 340, 340, 5, 8);
        const snap = log.splice(0).join(',');
        ok('...a snapped click asks before its single move and press', /^through:8@0,armed,mouseMoved,mousePressed,mouseReleased$/.test(snap), snap);
        await api.cdpDrag(3, 100, 100, 300, 300, 400, 9);
        const drag = log.splice(0).join(',');
        ok('...a drag asks after the reach and before the press, so the carry and release go through',
           /^mouseMoved,through:9@0,armed,mousePressed,mouseMoved,mouseReleased$/.test(drag), drag);
        answer = false;
        const t0 = Date.now();
        await api.cdpClick(3, 360, 360, 300, 10);
        const lost = log.splice(0).join(','), waited = Date.now() - t0;
        ok('...a content script that never answers still gets its press, after the capped wait',
           /^mouseMoved,through:10@0,mousePressed,mouseReleased$/.test(lost) && waited >= 1000 && waited < 3000, [lost, waited]);
    } catch (e) { fails++; console.log('FAIL CONTENT3-VIS-4 click path threw: ' + (e && e.stack || e)); }
    finally { clearInterval(keep); }
})();

// ---- a new install starts in the browser's language ----
(() => {
    const ok = (n, c, got) => { if (!c) fails++; console.log((c ? 'ok   ' : 'FAIL ') + n + (c ? '' : '  got ' + JSON.stringify(got))); };
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const at = bg.indexOf('chrome.runtime.onInstalled.addListener((details) => {');
    const listener = bg.slice(at, bg.indexOf('\n});\n', at) + 5);
    const run = (reason, languages) => {
        const c = vm.createContext({console, navigator: {languages}, stored: {},
            chrome: {runtime: {onInstalled: {addListener: (f) => { c.fire = f; }}},
                     storage: {local: {set: (o) => { Object.assign(c.stored, o); return Promise.resolve(); }}}}});
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(listener, c);
        c.fire({reason});
        return c.stored;
    };
    const lang = (languages) => run('install', languages).language;
    ok('a new install with a Swiss German browser starts in German', lang(['de-CH', 'en']) === '"de"', lang(['de-CH', 'en']));
    ok('...the first preferred language that ships wins', lang(['sv-SE', 'pt-BR', 'en']) === '"pt"', lang(['sv-SE', 'pt-BR', 'en']));
    ok('...an English reader with German second stays in English', lang(['en-US', 'de']) === undefined, lang(['en-US', 'de']));
    ok('...a language that does not ship, or none at all, stays English', lang(['sv-SE']) === undefined && lang([]) === undefined && lang(undefined) === undefined);
    const upd = run('update', ['de-CH']);
    ok('...and an update changes nothing', Object.keys(upd).length === 0, upd);
    ok('...the theme and the calibration offer are still set', run('install', ['de']).theme === '"system"' && run('install', ['de']).calibrate_pending === 'true');
})();
