// Logic checks: the offscreen document (engines, models, vision).
// Run alone with: node test/logic/offscreen.test.js
const {fs, vm, ROOT, eq, suiteSource, declSrc, panelSource} = require('./harness');

// =================================================================================================
// REBUILT 2026-09-05. The suite this file used to be was damaged beyond repair while reconciling it
// with the 3.1.307 revert, and nothing had a copy of it: it was never in git, `release-zips.sh`
// excludes it from both archives, and the machine keeps no snapshots. What follows is written back
// from the code that actually ships, path by path, and every check below RUNS the real function
// rather than matching its source where that is possible at all.
//
// KEEP THIS FILE IN VERSION CONTROL. Everything else in this project is recoverable from a tag.
// =================================================================================================

// ---- the engine lineup: offered means loadable ---------------------------------------------------
{
    console.log('\nengine wiring:');
    const off = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    const pj = panelSource();
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const map = {};
    for (const m of declSrc(off, 'engineMap').matchAll(/'([\w-]+)':\s*'([^']+)'/g)) map[m[1]] = m[2];

    ok('the loader knows the engines this build ships', Object.keys(map).length >= 4, Object.keys(map));
    ok('...and every file it names is on disk',
        Object.entries(map).every(([, rel]) => fs.existsSync(`${ROOT}/lib/engine/${rel}`)),
        Object.entries(map).filter(([, r]) => !fs.existsSync(`${ROOT}/lib/engine/${r}`)));
    ok('...with its .wasm beside it',
        Object.entries(map).every(([, rel]) => fs.existsSync(`${ROOT}/lib/engine/${rel.replace(/\.js$/, '.wasm')}`)));
    // Stockfish 19 and its small build, which is what 3.1.308 is for
    ok('Stockfish 19 is one of them', 'stockfish-19-nnue' in map && 'stockfish-19-small-nnue' in map, Object.keys(map));
    ok('...and the small one carries the small net (a megabyte, not fifteen)',
        fs.statSync(`${ROOT}/lib/engine/stockfish-19-small/nn-61e7af4bb97d.nnue`).size < 2e6);
    // every bundled build the dropdowns offer must be one the loader can start
    const offered = (file) => {
        const html = fs.readFileSync(ROOT + file, 'utf8');
        const i = html.search(/<select[^>]*id="(qs_engine|engine_select)"/);
        return [...html.slice(i, html.indexOf('</select>', i)).matchAll(/<option value="([\w-]+)"/g)]
            .map(m => m[1]).filter(id => /^(stockfish|fairy)-/.test(id) && !/-native$/.test(id));
    };
    for (const f of ['/src/popup/popup.html', '/src/options/pages/settings/general/general.html']) {
        const bad = offered(f).filter(id => !(id in map));
        ok(`every bundled engine offered in ${f.split('/').pop()} can be loaded`, bad.length === 0, bad);
    }
    // a retired id must land on a live engine, not on nothing
    const csCtx = {console, self: {}, location: {protocol: 'chrome-extension:'}, navigator: {},
                   chrome: {storage: {local: {get: () => Promise.resolve({}), set() {}}, onChanged: {addListener() {}}}}};
    csCtx.self = csCtx;
    vm.createContext(csCtx);
    vm.runInContext(cs, csCtx);
    const live = (id) => csCtx.self.MephistoConfig.liveEngine(id);
    eq('a retired WASM engine is migrated', live('stockfish-dev-nnue'), 'stockfish-19-nnue');
    eq('...so is the small one it replaced', live('stockfish-18-small-nnue'), 'stockfish-19-small-nnue');
    {
        const retired = JSON.parse(JSON.stringify(csCtx.self.MephistoConfig.RETIRED_ENGINES));
        const offeredIds = new Set([...fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8')
            .matchAll(/<option value="([\w-]+)"/g)].map(m => m[1]));
        ok('every retired engine maps to one this build actually offers',
            Object.values(retired).every(id => offeredIds.has(id)), retired);
        ok('...and no retired id is still offered anywhere',
            Object.keys(retired).every(id => !offeredIds.has(id)), Object.keys(retired));
    }
    eq('a live engine is left alone', live('stockfish-18-nnue'), 'stockfish-18-nnue');
    eq('...and an unset value stays unset, so the caller default decides', live(undefined), undefined);
    ok('the panel names no retired WASM engine', !/stockfish-dev-nnue/.test(pj) && !/stockfish-dev-nnue/.test(off));
    // the native side: the host app name for every native engine the panel lists
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    {
        const hosts = {};
        for (const m of declSrc(bg, 'NATIVE_HOSTS').matchAll(/'([\w-]+)': \{app: '([\w.]+)'/g)) hosts[m[1]] = m[2];
        const nativeOffered = [...fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8')
            .matchAll(/<option value="([\w-]+)"/g)].map(m => m[1]).filter(id => /-native$/.test(id));
        ok('every native engine the panel offers has a host app registered',
            nativeOffered.length > 0 && nativeOffered.every(id => id in hosts), nativeOffered.filter(id => !(id in hosts)));
        const tbApps = (/const TB_HOST_APPS = \[([^\]]*)\]/.exec(bg)?.[1] || '').match(/'[\w.]+'/g)?.map(x => x.slice(1, -1)) || [];
        ok('...and every app the tablebase probe lists is one of them',
            tbApps.length > 0 && tbApps.every(a => Object.values(hosts).includes(a)),
            tbApps.filter(a => !Object.values(hosts).includes(a)));
    }
    ok('...and a native host that does not answer is probed a SECOND time before it is hidden',
        /await new Promise\(r => setTimeout\(r, 1000\)\);\s*\n\s*return native_host_available/.test(pj));
}
// ==== END AGENT ENGINE CHECKS ====

// ==== AGENT INFRA CHECKS (engines asset release, changelog) ====
// The slim full zip drops every net listed in src/offscreen/engine-assets.json, and a fresh install
// fetches them from the assets release by that manifest's sha256. A manifest that has drifted from
// lib/engine is a slim install whose engines refuse their own download, so the manifest is checked
// byte for byte here, and the REAL fetchModel runs against a mocked network and Cache API.
(async () => {
    const crypto = require('crypto'), path = require('path');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    console.log('\nengine assets manifest:');
    const man = JSON.parse(fs.readFileSync(ROOT + '/src/offscreen/engine-assets.json', 'utf8')).files || {};
    const disk = {};   // name -> {dir, whole?, parts[]}, the same grouping the manifest builder uses
    const walk = (d) => {
        for (const e of fs.readdirSync(d, {withFileTypes: true})) {
            if (e.isDirectory()) { walk(path.join(d, e.name)); continue; }
            const m = /^(.+\.(?:nnue|onnx))(?:\.part(\d+))?$/.exec(e.name);
            if (!m) continue;
            const f = disk[m[1]] ??= {dir: path.relative(ROOT, d).split(path.sep).join('/'), parts: []};
            if (m[2] === undefined) f.whole = path.join(d, e.name); else f.parts[+m[2]] = path.join(d, e.name);
        }
    };
    walk(ROOT + '/lib/engine');
    const notListed = Object.keys(disk).filter(n => !man[n]);
    ok('every net and model on disk is in the manifest (the slim zip drops exactly these)', notListed.length === 0, notListed);
    const gone = Object.keys(man).filter(n => !disk[n] || disk[n].dir !== man[n].dir);
    ok('...and every manifest entry is on disk, in the directory it names', gone.length === 0, gone);
    const drift = Object.keys(man).filter(n => disk[n]).filter(n => {
        const bytes = disk[n].whole ? fs.readFileSync(disk[n].whole) : Buffer.concat(disk[n].parts.map(p => fs.readFileSync(p)));
        return bytes.length !== man[n].size || sha(bytes) !== man[n].sha256;
    });
    ok('...byte for byte: size and sha256 match what is bundled', drift.length === 0, drift);
    ok('...each with a release tag the loader accepts', Object.values(man).every(e => /^[a-z]+-v\d+$/.test(e.tag)));
    const off = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    const variantNets = [...declSrc(off, 'variantNnueMap').matchAll(/:\s*'([^']+\.nnue)'/g)].map(m => m[1]);
    ok('every Fairy net the loader can ask for is in the manifest', variantNets.length > 5 && variantNets.every(n => man[n]),
        variantNets.filter(n => !man[n]));
    ok('the Stockfish/Fairy net loader goes through the shared model fetcher',
        declSrc(off, 'fetchNnue').includes("import('/src/offscreen/model-fetch.js')"));

    console.log('\nfetchModel (bundled -> cache -> release, sha256-checked):');
    const good = Buffer.from('the right net bytes. '.repeat(50));
    const tampered = Buffer.concat([Buffer.from('X'), good.subarray(1)]);   // same size, wrong bytes
    const entry = (tag) => ({dir: 'lib/engine/t', size: good.length, sha256: sha(good), tag});
    const files = {'a.nnue': entry('engines-v1'), 'bad.nnue': entry('engines-v1'), 'big.nnue': entry('engines-v1'),
                   'stale.nnue': entry('engines-v1'), 'local.nnue': entry('engines-v1'), 'm.onnx': entry('models-v1')};
    const served = {'a.nnue': good, 'bad.nnue': tampered, 'big.nnue': Buffer.concat([good, Buffer.from('more')]),
                    'stale.nnue': good, 'm.onnx': good};
    const requested = [], store = new Map();
    const fetchMock = async (url) => {
        requested.push(url);
        if (url === '/src/offscreen/engine-assets.json') return new Response(JSON.stringify({files}));
        if (url === '/lib/engine/t/local.nnue') return new Response(good);
        if (url.startsWith('/')) throw new TypeError('Failed to fetch');   // not in this archive
        const body = served[url.split('/').pop()];
        return body ? new Response(body) : new Response('', {status: 404});
    };
    const cachesMock = {open: async () => ({
        match: async (u) => store.has(u) ? new Response(store.get(u)) : undefined,
        put: async (u, r) => { store.set(u, Buffer.from(await r.arrayBuffer())); },
        delete: async (u) => store.delete(u),
    })};
    const mctx = vm.createContext({fetch: fetchMock, caches: cachesMock, crypto: globalThis.crypto, Response, console,
        setTimeout, clearTimeout, AbortController});   // the download's stall guard (audit 3.1.331 MODELFETCH-1)
    vm.runInContext(fs.readFileSync(ROOT + '/src/offscreen/model-fetch.js', 'utf8').replace(/^export /gm, ''), mctx);
    const fetchModel = vm.runInContext('fetchModel', mctx), releaseUrl = vm.runInContext('releaseUrl', mctx);
    const same = (buf) => Buffer.from(buf).equals(good);
    const fails_with = async (p, re) => { try { await p; return 'resolved'; } catch (e) { return re.test(String(e)) || String(e); } };
    const REL = 'https://github.com/IchNukeDichWeg/Mephisto/releases/download/';

    ok('a bundled net is used as-is, with no network', same(await fetchModel('/lib/engine/t', 'local.nnue'))
        && !requested.some(u => u.startsWith('https:')), requested);
    const notes = [];
    ok('a missing net comes from the release its manifest entry names', same(await fetchModel('/lib/engine/t', 'a.nnue', n => notes.push(n)))
        && requested.includes(REL + 'engines-v1/a.nnue'), requested.filter(u => u.startsWith('https:')));
    ok('...with progress the panel can draw, ending at 100%', notes.includes('downloading a.nnue')
        && notes.includes(`mephisto-download a.nnue ${good.length} ${good.length}`), notes);
    ok('...and it is cached under that URL', store.has(REL + 'engines-v1/a.nnue'));
    const before = requested.length;
    ok('the second load comes from the cache, not the network', same(await fetchModel('/lib/engine/t', 'a.nnue'))
        && !requested.slice(before).some(u => u.startsWith('https:')), requested.slice(before));
    ok('a download with the wrong bytes is refused by sha256', await fails_with(fetchModel('/lib/engine/t', 'bad.nnue'), /SHA-256/));
    ok('...and not cached', !store.has(REL + 'engines-v1/bad.nnue'));
    ok('a download longer than the manifest size is cut off', await fails_with(fetchModel('/lib/engine/t', 'big.nnue'), /larger than/));
    store.set(REL + 'engines-v1/stale.nnue', tampered);
    ok('a corrupt cache entry is dropped and downloaded again', same(await fetchModel('/lib/engine/t', 'stale.nnue'))
        && Buffer.from(store.get(REL + 'engines-v1/stale.nnue')).equals(good));
    await fetchModel('/lib/engine/t', 'm.onnx');
    ok('a model keeps its own release tag (models-v1)', requested.includes(REL + 'models-v1/m.onnx'));
    ok('a file in no manifest is an error, not a guess', await fails_with(fetchModel('/lib/engine/t', 'nope.nnue'), /not in its engine manifest/));
    ok('releaseUrl takes a bare name and a <word>-vN tag only',
        releaseUrl('engines-v1', '../x.nnue') === null && releaseUrl('../v1', 'a.nnue') === null
        && releaseUrl('engines-v2', 'a.nnue') === REL + 'engines-v2/a.nnue');

    // the panel half: the move-line text for a download in progress
    const pj = panelSource();
    const dctx = vm.createContext({});
    vm.runInContext(declSrc(pj, 'fmt_num') + '\n' + declSrc(pj, 'download_progress_text'), dctx);
    const dl = (m) => vm.runInContext('download_progress_text', dctx)(m);
    ok('the panel turns a download note into a percentage of the size',
        dl('info string mephisto-download nn-1a298aa575a0.nnue 49255592 98511183')
            === 'Downloading nn-1a298aa575a0.nnue: 50% of 98.5 MB (first use only)',
        dl('info string mephisto-download nn-1a298aa575a0.nnue 49255592 98511183'));
    ok('...and leaves every other engine line alone', dl('info string NNUE evaluation using nn-1a298aa575a0.nnue') === null
        && dl('info depth 12 score cp 30') === null && dl({bestmove: 'e2e4'}) === null);

    console.log('\nchangelog (tools/changelog.mjs):');
    const cl = fs.readFileSync(ROOT + '/tools/changelog.mjs', 'utf8');
    const cctx = vm.createContext({});
    vm.runInContext(['versionOf', 'byVersionDesc', 'releaseBreaks', 'archiveEntries', 'renderChangelog'].map(n => declSrc(cl, n)).join('\n'), cctx);
    const render = vm.runInContext('renderChangelog', cctx);
    const releases = [
        {tag_name: 'v3.1.2', name: 'v3.1.2 - two', body: '**two**\r\nChecks | 1\r\nHarness | 2', published_at: '2026-09-02T00:00:00Z'},
        {tag_name: 'models-v1', name: 'models', body: 'weights', published_at: '2026-09-01T00:00:00Z'},
        {tag_name: 'v3.1.10', name: 'v3.1.10 - ten', body: '# Big heading\nx', published_at: '2026-09-10T00:00:00Z'},
        {tag_name: 'v3.1.3', name: 'draft', draft: true, body: 'unreleased'},
    ];
    const archive = '# Archived release notes\n\nintro\n\n---\n\n## Mephisto 3.1.1 — old one\n\n*Tagged v3.1.1.*\n\n'
        + '## What\'s new since 3.1.0\n- a\n\n---\n\n## Second pass: releases nobody downloaded\n\nRemoved v3.1.0\n\n---\n\n'
        + '## v3.1.2 - archived copy\n\nstale text\n';
    const md = render(releases, archive);
    const heads = md.split('\n').filter(l => l.startsWith('## '));
    ok('newest first by version (10 before 2), live and archived merged',
        JSON.stringify(heads) === JSON.stringify(['## v3.1.10 - ten', '## v3.1.2 - two', '## Mephisto 3.1.1 — old one']), heads);
    ok('...a version on both sides is the live release, not the archive', !md.includes('stale text'));
    ok('...assets tags and drafts are not versions', !md.includes('weights') && !md.includes('unreleased'));
    ok('...an archived note\'s own "## What\'s new since 3.1.0" is demoted, not a second entry',
        md.includes("### What's new since 3.1.0"));
    ok('...release stats lines keep their line breaks', md.includes('Checks | 1  \nHarness | 2'));
    ok('with no archive (the local tree) it is the live releases alone',
        render(releases, '').split('\n').filter(l => l.startsWith('## ')).length === 2);
})().catch(e => { fails++; console.log('FAIL infra checks threw: ' + (e && e.stack || e)); });
(async () => {
    // THE OFFSCREEN HOST, executed on a simulated clock (the whole file, chrome stubbed): an engine
    // thrown away by the 5-minute abandon sweep comes back on its next command with its setoptions
    // replayed first; a client that pings keeps its search; one disposed on purpose stays gone.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    let now = 0; const timers = [];
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; };
    let listener, inits = 0; const got = [];
    const c = {console: {log() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() {}},
        __imp: async () => ({default: async () => { inits++; const n = inits; const e = {uci: (l) => { got.push([n, l]); if (l === 'stop') e.listen('bestmove e2e4'); },
                                                         getRecommendedNnue: () => null, setNnueBuffer() {}}; return e; }}),
        chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {});
    msg('7', {cmd: 'init', engine: 'stockfish-11-hce'}); await advance(10);
    msg('7', {cmd: 'uci', line: 'setoption name MultiPV value 3'});
    msg('7', {cmd: 'uci', line: 'setoption name Threads value 2'});
    await advance(330000);                                    // silent for 5.5 minutes: abandoned
    msg('7', {cmd: 'uci', line: 'position startpos'}); msg('7', {cmd: 'uci', line: 'go depth 5'});
    await advance(50);
    const second = got.filter(([n]) => n === 2).map(([, l]) => l);
    ok('an abandoned engine respawns on its next command, setoptions replayed before the position',
       inits === 2 && second.join('|') === 'setoption name MultiPV value 3|setoption name Threads value 2|position startpos|go depth 5', second);
    // a pinging client keeps an infinite search past the 60 s lease
    msg('8', {cmd: 'init', engine: 'stockfish-11-hce'}); await advance(10);
    msg('8', {cmd: 'uci', line: 'go infinite'});
    for (let i = 0; i < 8; i++) { await advance(15000); msg('8', {cmd: 'ping'}); }
    ok('a client that pings keeps its search for 2 minutes (no stop from the host)',
       !got.some(([n, l]) => n === 3 && l === 'stop'));
    // disposed on purpose: a late command does not bring it back
    msg('7', {cmd: 'dispose'}); await advance(10);
    const before = inits;
    msg('7', {cmd: 'uci', line: 'go depth 5'}); await advance(50);
    ok('a client disposed on purpose is never respawned', inits === before);
    const esrc = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    ok('options-page engines ping for as long as they hold an engine, and stop on dispose',
       /this\.keepAlive = setInterval\([\s\S]{0,200}cmd: 'ping'/.test(esrc) && /dispose\(\) \{\s*clearInterval\(this\.keepAlive\)/.test(esrc));
})().catch(e => { fails++; console.log('FAIL offscreen lease checks threw: ' + (e && e.stack || e)); });
(async () => {
    // A CLOSED OPTIONS PAGE FREES ITS ENGINE AT ONCE. The Analysis page's "No limit" search used to run
    // until the 60 s lease after its tab closed: a tab close sends no dispose. The page now holds a
    // lease port per engine and the host disposes on its unannounced close.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    let listener, onConnect, inits = 0; const said = [];
    const c = {console: {log() {}}, Date, setTimeout: () => 0, setInterval: () => 0, clearTimeout() {}, window: {close() {}},
        __imp: async () => ({default: async () => { const n = ++inits; return {uci: (l) => said.push([n, l]), getRecommendedNnue: () => null, setNnueBuffer() {}}; }}),
        chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}, onConnect: {addListener: (f) => onConnect = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {});
    const port = (name) => { const p = {name, m: [], d: [], onMessage: {addListener: (f) => p.m.push(f)}, onDisconnect: {addListener: (f) => p.d.push(f)}};
        p.post = (x) => p.m.forEach(f => f(x)); p.close = () => p.d.forEach(f => f()); onConnect(p); return p; };
    // setImmediate ticks, not a 20 ms timer: Node runs timers in lists by duration, and a 20 ms timer
    // armed here pulled CLICKA-5's own 20 ms timer ahead of its 0 ms one and broke that test.
    const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
    const stat = () => new Promise(r => listener({offscreenStat: true}, {}, r));
    const pa = port('mephisto-engine-lease:analysis'); msg('analysis', {cmd: 'init', engine: 'stockfish-11-hce'}); await settle();
    msg('analysis', {cmd: 'uci', line: 'go infinite'});
    pa.close(); await settle();
    const before = inits;
    msg('analysis', {cmd: 'uci', line: 'go depth 5'}); await settle();
    ok('LEASE-PORT: a page that closes without a dispose frees its engine at once, and a late line does not respawn it',
       !(await stat()).clients.includes('analysis') && said.some(([n, l]) => n === 1 && l === 'stop') && inits === before, [await stat(), said]);
    // a second tab on the same id: closing the FIRST must not take the second's engine
    const p1 = port('mephisto-engine-lease:analysis-b'); msg('analysis-b', {cmd: 'init', engine: 'stockfish-11-hce'}); await settle();
    const p2 = port('mephisto-engine-lease:analysis-b'); msg('analysis-b', {cmd: 'init', engine: 'stockfish-11-hce'}); await settle();
    p1.close(); await settle();
    ok('LEASE-PORT: only the newest page holding a client id disposes it', (await stat()).clients.includes('analysis-b'));
    // a dispose on purpose says release: its port closing is not a page close
    p2.post({release: true}); p2.close(); await settle();
    ok('LEASE-PORT: a released port leaves the engine to the explicit dispose', (await stat()).clients.includes('analysis-b'));
    ok('LEASE-PORT: unrelated port names are ignored', (port('stockfish-18-native').close(), true) && (await stat()).clients.includes('analysis-b'));
    const esrc = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    ok('LEASE-PORT: options-page engines open the port after the document exists and release it on dispose',
       /ensureOffscreen: true\}\);[\s\S]{0,900}chrome\.runtime\.connect\(\{name: `mephisto-engine-lease:\$\{this\.clientId\}`\}\)/.test(esrc)   // 900: room for the disposed check (ENGINES-3)
       && /this\.leasePort\?\.postMessage\(\{release: true\}\); this\.leasePort\?\.disconnect\(\);/.test(esrc));
})().catch(e => { fails++; console.log('FAIL lease port checks threw: ' + (e && e.stack || e)); });
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Maia-2 never trained on the first 10 plies (upstream first_n_moves: 10, counted in plies): those go to Maia-3
    const m2 = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8');
    const m2d = m2.replace(/^export /gm, ''), code = ['MAIA2_FIRST_PLY', 'plyOfFen'].map(n => declSrc(m2d, n)).join('\n');
    const c = vm.createContext({}); vm.runInContext(code, c);
    const ply = (f) => vm.runInContext(`plyOfFen(${JSON.stringify(f)})`, c);
    ok('the ply of a position is read from its FEN: start 0, after 1.e4 1, white at move 6 = 10, black at move 5 = 9',
       ply('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1') === 0 && ply('x b - - 0 1') === 1 && ply('x w - - 1 6') === 10 && ply('x b - - 0 5') === 9 && vm.runInContext('MAIA2_FIRST_PLY', c) === 10);
    ok('...and Maia-2 hands every ply below that to Maia-3 with both ratings, and frees it on terminate',
       /if \(openingPly\(board\.fen\(\)\) < MAIA2_FIRST_PLY\) \{[\s\S]*?createMaia3Engine\(listen, selfElo\)[\s\S]*?OppoElo value \$\{oppoElo\}[\s\S]*?net\.uci\('go'\);\s*return;/.test(m2) && /opening\?\.then\(net => net\.terminate\(\)\)/.test(m2)); }
// ---- ENG-6: the lease counts searches ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    ok('a go counts up, a bestmove counts down, a stop waits for its bestmove',
       /searching\[clientId\] = \(searching\[clientId\] \|\| 0\) \+ 1;/.test(osrc) && /searching\[clientId\] = Math\.max\(0, \(searching\[clientId\] \|\| 0\) - 1\);/.test(osrc)
       && !/\(stop\|quit\)\\b\/\.test\(line\)\) searching/.test(osrc));
    const c = vm.createContext({LEASE_MS: 100});
    vm.runInContext(`var searching = {a: 1}, lastSeen = {a: 0};` + declSrc(osrc, 'orphanedSearches') + '\n', c);
    vm.runInContext(`searching.a++; searching.a--;`, c);   // the superseded search's flush after the new go
    ok('after a position change the live search is still seen as an orphan', vm.runInContext('orphanedSearches(500)', c).join() === 'a');
}
// ---- ENG-8: a disposed engine says nothing ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    const c = vm.createContext({heard: []});
    vm.runInContext(`var epoch = {}, searching = {}, lastSeen = {}, engine = {uci() { this.listen('bestmove e2e4'); }, listen: (l) => heard.push(l)}, clients = {x: engine};
        var memoryOf = new WeakMap(), workersByMemory = new Map();
        function maybeGoIdle() {}` + declSrc(osrc, 'freeEngine') + '\n' + declSrc(osrc, 'disposeClient') + '\n' + `disposeClient('x');`, c);
    ok('the old search\'s flush never reaches the panel', c.heard.length === 0, c.heard);
}
// ---- a disposed WASM engine is FREED: its own pthread workers end, nobody else's ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole host with a fake Worker and a fake build that, like the real glue, starts its pthreads
    // through the global Worker and hands each the Memory it was given. Dispose used to send only
    // `stop`, so every Game Review's re-init left the previous pool's workers and heap alive (three
    // reviews at Normal: 4.7 -> 7.0 -> 9.1 GB). Now: `quit` (the build's clean exit) and, after a
    // grace period, any of ITS workers still alive are terminated.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    const workers = [];
    class FakeWorker { constructor(url, opts) { this.opts = opts; this.dead = false; workers.push(this); }
        postMessage() {} terminate() { this.dead = true; } }
    let maiaFreed = 0, sawMemory = 0; const engines = [], timers = [];
    const build = async (arg) => {
        const mem = arg && arg.wasmMemory;
        if (mem && mem.constructor && mem.constructor.name === 'Memory') sawMemory++;   // the vm's own WebAssembly
        const mine = [0, 1, 2].map(() => new c.Worker('sf.js', {type: 'module', name: 'em-pthread'}));   // the global, as the glue does
        for (const w of mine) w.postMessage({ha: 'load', La: [], Wa: mem, Xa: {}});
        const e = {mine, said: [], uci(l) { this.said.push(l); }, getRecommendedNnue: () => null, setNnueBuffer() {}};
        engines.push(e);
        return e;
    };
    let listener;
    const c = {console: {log() {}}, Date, setTimeout: (f, ms) => { timers.push({f, ms}); return timers.length; }, setInterval: () => 0, clearTimeout() {}, window: {close() {}},
        Worker: FakeWorker,
        __imp: async (u) => /maia/.test(u)
            ? {createMaiaEngine: async () => ({uci() {}, terminate() { maiaFreed++; }})}
            : {default: build},
        chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {});
    const settle = () => new Promise(r => setTimeout(r, 20));
    msg('review', {cmd: 'init', engine: 'stockfish-11-hce'}); msg('review-1', {cmd: 'init', engine: 'stockfish-11-hce'});
    msg('7', {cmd: 'init', engine: 'stockfish-11-hce'}); msg('review-human', {cmd: 'init', engine: 'maia'});
    await settle();
    ok('dispose contract: each load runs on a Memory the host holds', sawMemory === 3, sawMemory);
    const [a, b, panel] = [workers.slice(0, 3), workers.slice(3, 6), workers.slice(6, 9)];
    const grace = Number((src.match(/const QUIT_GRACE_MS = (\d+);/) || [])[1]);
    const graceRuns = () => { for (const t of timers.splice(0)) if (t.ms === grace) t.f(); };
    msg('review', {cmd: 'dispose'});
    ok('...a dispose sends that engine stop then quit (the build\'s own exit), and nobody else quit',
       engines[0].said.join('|') === 'stop|quit' && !engines.slice(1).some(e => e.said.includes('quit')), engines.map(e => e.said));
    graceRuns();
    ok('...after the grace period every pthread worker of that engine is terminated', a.every(w => w.dead), a.map(w => w.dead));
    ok('...and none of another review engine or the panel\'s', !b.some(w => w.dead) && !panel.some(w => w.dead));
    msg('review-1', {cmd: 'init', engine: 'stockfish-11-hce'}); await settle(); graceRuns();
    ok('...a re-init (the next review on the same client) frees the engine it replaces', b.every(w => w.dead) && !panel.some(w => w.dead)
       && engines[1].said.includes('quit') && !engines[2].said.includes('quit'));
    msg('review-human', {cmd: 'dispose'});
    ok('...a human-model engine is ended through its own terminate()', maiaFreed === 1, maiaFreed);
    ok('...the page-side dispose still sends cmd dispose',
       /dispose\(\) \{[\s\S]{0,700}cmd: 'dispose'/.test(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8')));
})().catch(e => { fails++; console.log('FAIL dispose contract checks threw: ' + (e && e.stack || e)); });
// ---- ENG-10: a failed load is not retried per UCI line ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    ok('every load goes through startEngine, and the respawn waits out the backoff',
       (osrc.match(/\.catch\(e => send\(clientId, \{kind: 'error'/g) || []).length === 0
       && /Date\.now\(\) - \(loadFailedAt\[clientId\] \|\| 0\) > RELOAD_BACKOFF_MS/.test(osrc)
       && /delete loadFailedAt\[clientId\];\s*startEngine\(clientId, msg\.engine/.test(osrc));
}
// ---- ENG-11: one Maia-3 session for Maia-2's openings ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const m = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8');
    ok('the session\'s promise is cached and terminate follows it', /opening = opening \|\| import\(/.test(m) && /opening\?\.then\(net => net\.terminate\(\)\)/.test(m));
}
// ---- audit 3.1.328 ENGINE-2: a disposed net engine is silenced too ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const o = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    const a = o.indexOf("const emit = (line) =>"), b = o.indexOf("if (superseded()) return abandon(engine);", a);
    const block = o.slice(a, b);
    ok('net adapters emit through an epoch-gated callback, all four', /if \(!superseded\(\)\) send\(clientId/.test(block) && (block.match(/\bemit\b/g) || []).length === 5 && !/\(line\) => send\(clientId/.test(block));
}
// ---- audit 3.1.328 ENGINE-3: Maia-2's opening net is not cached as a failure ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const m = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8');
    ok('a rejected opening load clears the cached promise', /createMaia3Engine\(listen, selfElo\)\)\s*\.catch\(e => \{ opening = null; throw e; \}\);/.test(m));
}
// ---- audit 3.1.328 SYS-4: an offscreen document with no client arms its idle close at load ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const o = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    ok('offscreen.js arms the idle timer once at top level', /\nmaybeGoIdle\(\);\n$/.test(o));
}
// ---- audit 3.1.329 SYS-1 / ENGINE-4: a screen read keeps the offscreen document open ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock, with no engine client (a native/cloud/Remote
    // panel): a recognition that takes 45 s (a first-use model download) must not be closed under.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/import\(/g, '__imp(');
    let now = 0; const timers = [];
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
    let listener, closedAt = null; const answers = [];
    const c = {console: {log() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        clearInterval: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() { if (closedAt === null) closedAt = now; }},
        __imp: async () => ({recognize: (a) => new Promise(r => mk(() => r({fen: 'x', id: a.id}), a.ms, 0))}),
        chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    await advance(10000);
    listener({recognizeBoard: {id: 1, ms: 45000}}, {}, (r) => answers.push(r));
    await advance(40000);                                  // 50 s after load, the read still going
    ok('SYS-1: no close while a screen read is in flight past the 30 s idle mark', closedAt === null, closedAt);
    await advance(10000);
    ok('...the read answers', answers.length === 1 && answers[0].id === 1, answers);
    // Follow Screen: a read every 500 ms for a minute keeps it open throughout
    for (let i = 0; i < 120; i++) { listener({recognizeBoard: {id: 2, ms: 200}}, {}, (r) => answers.push(r)); await advance(500); }
    ok('...a minute of back-to-back reads keeps it open', closedAt === null && answers.length === 121, [closedAt, answers.length]);
    const last = now;
    await advance(31000);
    ok('...and it still closes 30 s after the last read ends', closedAt !== null && closedAt - last >= 29000 && closedAt - last <= 30500, [closedAt, last]);
})().catch(e => { fails++; console.log('FAIL SYS-1 offscreen checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.329 PLAY-2 / ENGINE-5: Maia-2 answers in the order asked; a premove reply must be legal where it was meant ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The adapter itself, run with its nets stubbed: the opening (Maia-3) net takes 60 ms to load,
    // the Maia-2 session answers at once.
    const m2 = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8')
        .replace(/^import .*$/gm, '').replace(/^export /gm, '').replace("import('/src/offscreen/maia3.js')", '__imp()');
    const files = 'abcdefgh', all = [];
    for (let a = 0; a < 64; a++) for (let b = 0; b < 64; b++) all.push(files[a % 8] + (a / 8 + 1 | 0) + files[b % 8] + (b / 8 + 1 | 0));
    const c = vm.createContext({console: {log() {}}, setTimeout, Promise, TextDecoder, Float32Array, Float64Array, BigInt64Array, BigInt,
        fetchModel: async (dir, file) => new TextEncoder().encode(file.endsWith('.json') ? JSON.stringify({moves: all, elo_dict: {}}) : 'x'),
        readyEnv: async () => {},
        ort: {Tensor: function () {}, InferenceSession: {create: async () => ({run: async () => ({logits_maia: {data: new Float32Array(all.length)}, logits_value: {data: [0]}})})}},
        __imp: () => new Promise(r => setTimeout(() => r({createMaia3Engine: async (listen) => ({
            uci: (l) => { if (l === 'go') setTimeout(() => listen('bestmove h7h6'), 5); }, terminate() {}})}), 60))});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(m2, c);
    const heard = [];
    const eng = await vm.runInContext('createMaia2Engine', c)((l) => heard.push(l), 1500, 1500);
    eng.uci('position fen r1bqkb1r/1ppp1ppp/p1n2n2/4p3/B3P3/5N2/PPPP1PPP/RNBQ1RK1 b kq - 5 5');   // ply 9: Maia-3's
    eng.uci('go');
    eng.uci('position fen r1bqk2r/1pppbppp/p1n2n2/4p3/B3P3/5N2/PPPP1PPP/RNBQ1RK1 w kq - 6 6');   // ply 10: Maia-2's
    eng.uci('go');
    // wait for both answers (up to 5 s), not a fixed 150 ms: at load ~30 the 60 ms net load plus the
    // inference outran 150 ms and the check read [] with the ordering code unchanged
    for (let t = 0; t < 100 && heard.filter(l => /^bestmove/.test(l)).length < 2; t++) await new Promise(r => setTimeout(r, 50));
    const best = heard.filter(l => /^bestmove/.test(l));
    ok('PLAY-2: an opening go still loading its net is answered before the ply-10 go asked after it',
       best.length === 2 && best[0] === 'bestmove h7h6' && best[1] !== 'bestmove h7h6', best);
    const legal10 = (u) => { try { vm.runInContext(`new Chess('chess', 'r1bqk2r/1pppbppp/p1n2n2/4p3/B3P3/5N2/PPPP1PPP/RNBQ1RK1 w kq - 6 6').move(${JSON.stringify(u)})`, c); return true; } catch (e) { return false; } };
    ok('...and the ply-10 answer is for the position set before ITS go', legal10((best[1] || '').split(' ')[1]), best);
    // premove_is_safe: a reply illegal after every opponent move is not "bound to the prediction"
    const psrc = panelSource();
    const sc = vm.createContext({}); sc.self = sc;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), sc);
    vm.runInContext("var config = {variant: 'chess'};" + declSrc(psrc, 'premove_is_safe'), sc);
    const safe = (fen, pred, reply) => vm.runInContext(`premove_is_safe(${JSON.stringify(fen)}, ${JSON.stringify(pred)}, ${JSON.stringify(reply)})`, sc);
    ok('PLAY-2: a reply legal after no opponent move at all (another position\'s answer) is not safe',
       safe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', 'e7e5', 'g1g5') === false);
    ok('...a bound reply still is (the en-passant capture after a forced double step)',
       safe('k7/p2p4/8/4P3/8/8/7K/1R5B b - - 0 1', 'd7d5', 'e5d6') === true);
    ok('...a failed :m2 load drops the client, so the kick/answer count starts over',
       /if \(msg\.clientId === maia2_client\(\)\) \{ if \(msg\.kind === 'line'\) maia2_on_line\(msg\.line\); else if \(msg\.kind === 'error'\) maia2_dispose\(\); return; \}/.test(psrc));
})().catch(e => { fails++; console.log('FAIL PLAY-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 ENGINEB-1: a superseded load does not clear the newer load's "loading" mark ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock. Load 1 takes 100 ms, load 2 (an engine switch
    // 10 ms later) 300 ms; a `position` sent at 200 ms, after load 1 settled but while load 2 runs.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    let now = 1e6; const timers = [];   // a real clock reading: the 30 s respawn backoff is measured from 0
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
    let listener, inits = 0; const got = [], delays = [100, 300, 300];
    const c = {console: {log() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() {}},
        __imp: async () => ({default: () => { const n = ++inits; return new Promise(r => mk(() => r({
            uci: (l) => got.push([n, l]), getRecommendedNnue: () => null, setNnueBuffer() {}}), delays[n - 1], 0)); }}),
        chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (o) => listener({toOffscreen: true, clientId: '5', ...o}, {}, () => {});
    msg({cmd: 'init', engine: 'stockfish-11-hce'}); await advance(10);
    msg({cmd: 'init', engine: 'stockfish-18-nnue'}); msg({cmd: 'uci', line: 'isready'});
    await advance(190);                                       // load 1 has settled (superseded), load 2 has not
    msg({cmd: 'uci', line: 'position startpos'}); msg({cmd: 'uci', line: 'go depth 5'});
    await advance(400);
    ok('ENGINEB-1: a line sent while the newer load runs is queued for it, not a third respawned load', inits === 2, inits);
    ok('...and the newer load gets its whole queue in order', got.filter(([n]) => n === 2).map(([, l]) => l).join('|') === 'isready|position startpos|go depth 5', got);
})().catch(e => { fails++; console.log('FAIL ENGINEB-1 offscreen checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 ENGINEB-2: a superseded WASM load says nothing under the client id ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock. Client 5: a Stockfish net download that reports
    // progress and then fails, superseded at 100 ms by a switch to SF 11. Client 6: a Fairy load whose
    // variant handshake answers after the switch, and does not list the variant asked for.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    let now = 1e6; const timers = [];
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
    let listener; const out = [];
    const engine = (path) => { const e = {getRecommendedNnue: (i) => (i === 0 && /sf_18/.test(path) ? 'nn-x.nnue' : null), setNnueBuffer() {},
        uci: (l) => { if (l === 'uci') mk(() => { e.listen('option name UCI_Variant type combo default chess var chess'); e.listen('uciok'); }, 150, 0); }};
        return e; };
    const c = {console: {log() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() {}},
        __imp: async (path) => /model-fetch/.test(path)
            ? {fetchModel: (base, file, note) => new Promise((res, rej) => {
                mk(() => note(`mephisto-download ${file} 1 10`), 50, 0);
                mk(() => note(`mephisto-download ${file} 5 10`), 150, 0);
                mk(() => rej(new Error('MPH-N03: nn-x.nnue failed its SHA-256 check')), 200, 0); })}
            : {default: () => new Promise(r => mk(() => r(engine(path)), 10, 0))},
        chrome: {runtime: {sendMessage: (m) => out.push([now, m]), onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {});
    const t0 = now;
    msg('5', {cmd: 'init', engine: 'stockfish-18-nnue'});
    msg('6', {cmd: 'init', engine: 'fairy-stockfish-14-nnue', variant: 'atomic'});
    await advance(100);
    msg('5', {cmd: 'init', engine: 'stockfish-11-hce'});
    msg('6', {cmd: 'init', engine: 'stockfish-11-hce'});
    await advance(400);
    const after = (id) => out.filter(([t, m]) => t > t0 + 100 && m.clientId === id).map(([, m]) => m.kind === 'line' ? m.line : m.kind);
    ok('ENGINEB-2: the replaced load\'s download progress and its failure do not reach the engine that replaced it',
       JSON.stringify(after('5')) === JSON.stringify(['ready']), after('5'));
    ok('...nor its "not a variant this engine has" note', JSON.stringify(after('6')) === JSON.stringify(['ready']), after('6'));
    ok('...and the stale failure does not hold back a respawn', vm.runInContext("loadFailedAt['5']", c) === undefined);
    ok('...while the live load\'s own progress still shows', out.some(([t, m]) => t <= t0 + 100 && m.clientId === '5' && /mephisto-download nn-x.nnue 1 10/.test(m.line || '')));
})().catch(e => { fails++; console.log('FAIL ENGINEB-2 offscreen checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 ENGINEA-4: a lease ping from a panel with no engine here does not hold the document open ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock: a panel on SF 11 switches to a native engine
    // (dispose) and keeps pinging every 15 s, as popup.js does for as long as it is open.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    let now = 1e6; const timers = [];
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
    let listener, closedAt = null;
    const c = {console: {log() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() { if (closedAt === null) closedAt = now; }},
        __imp: async () => ({default: async () => ({uci() {}, getRecommendedNnue: () => null, setNnueBuffer() {}})}),
        chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {});
    msg('9', {cmd: 'init', engine: 'stockfish-11-hce'}); await advance(10);
    for (let i = 0; i < 4; i++) { await advance(15000); msg('9', {cmd: 'ping'}); }
    ok('ENGINEA-4: a pinging panel that holds an engine keeps the document open', closedAt === null, closedAt);
    msg('9', {cmd: 'dispose'});
    const gone = now;
    for (let i = 0; i < 8; i++) { await advance(15000); msg('9', {cmd: 'ping'}); }
    ok('...after a switch away from it, the pings no longer do: it closes 30 s after the dispose',
       closedAt !== null && closedAt - gone >= 29000 && closedAt - gone <= 31000, closedAt && closedAt - gone);
})().catch(e => { fails++; console.log('FAIL ENGINEA-4 offscreen checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 ENGINEB-4: one download per model however many loads ask at once; one recogniser pair ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sha = (b) => require('crypto').createHash('sha256').update(b).digest('hex');
    const good = Buffer.from('maia3 net bytes. '.repeat(64));
    const files = {'m3.onnx': {size: good.length, sha256: sha(good), tag: 'models-v1'}, 'gone.onnx': {size: 9, sha256: 'x', tag: 'models-v1'}};
    const requested = [], store = new Map();
    let failNext = true;
    const mctx = vm.createContext({console, Response, crypto: globalThis.crypto, setTimeout, clearTimeout, AbortController,
        fetch: async (url) => {
            requested.push(url);
            if (url === '/src/offscreen/engine-assets.json') return new Response(JSON.stringify({files}));
            if (url.startsWith('/')) throw new TypeError('Failed to fetch');
            await new Promise(r => setTimeout(r, 20));   // a download takes a while
            if (url.endsWith('/gone.onnx') && failNext) { failNext = false; return new Response('', {status: 503}); }
            return new Response(url.endsWith('/gone.onnx') ? Buffer.from('123456789') : good);
        },
        caches: {open: async () => ({match: async (u) => store.has(u) ? new Response(store.get(u)) : undefined,
            put: async (u, r) => { store.set(u, Buffer.from(await r.arrayBuffer())); }, delete: async (u) => store.delete(u)})}});
    vm.runInContext(fs.readFileSync(ROOT + '/src/offscreen/model-fetch.js', 'utf8').replace(/^export /gm, ''), mctx);
    const fetchModel = vm.runInContext('fetchModel', mctx);
    vm.runInContext('var slices = 0; { const real = ArrayBuffer.prototype.slice; ArrayBuffer.prototype.slice = function (...a) { slices++; return real.apply(this, a); }; }', mctx);
    const na = [], nb = [];
    const [a, b] = await Promise.all([fetchModel('/lib/engine/maia3', 'm3.onnx', m => na.push(m)), fetchModel('/lib/engine/maia3', 'm3.onnx', m => nb.push(m))]);
    const dl = requested.filter(u => u.startsWith('https:'));
    ok('ENGINEB-4: two loads of the same model at once download it once', dl.length === 1, dl);
    ok('...both get the right bytes, in one shared buffer', Buffer.from(a).equals(good) && a === b);
    ok('...and nothing copied the net on the way, while the cached copy is right too', mctx.slices === 0 && [...store.values()].some(v => v.equals(good)), mctx.slices);
    ok('...and both callers see the download progress', nb.some(m => /^mephisto-download m3\.onnx/.test(m)) && na.some(m => /^mephisto-download m3\.onnx/.test(m)), [na, nb]);
    const r1 = await Promise.allSettled([fetchModel('/lib/engine/maia3', 'gone.onnx'), fetchModel('/lib/engine/maia3', 'gone.onnx')]);
    ok('...a failed download fails both waiters', r1.every(r => r.status === 'rejected' && /MPH-N01/.test(String(r.reason))), r1.map(r => r.status));
    const r2 = await fetchModel('/lib/engine/maia3', 'gone.onnx').then(() => 'ok', e => String(e));
    ok('...and is not remembered: the next call downloads again', !/MPH-N01/.test(r2) && requested.filter(u => u.startsWith('https:') && u.endsWith('/gone.onnx')).length === 2, r2);

    // vision.js ready(): two first reads at once build one bbox and one position session
    const vsrc = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');
    let creates = 0, failOnce = true;
    const vctx = vm.createContext({console: {log() {}}, readyEnv: async () => {},
        fetchModel: async (dir, file) => { await new Promise(r => setTimeout(r, 20)); if (file === 'position.onnx' && failOnce) { failOnce = false; throw new Error('MPH-N01: offline'); } return new ArrayBuffer(4); },
        ort: {InferenceSession: {create: async () => ({n: ++creates})}}});
    vm.runInContext(vsrc, vctx);
    const ready = vm.runInContext('ready', vctx);
    const first = await Promise.allSettled([ready(), ready()]);
    ok('...a first screen read that fails is reported to both overlapping reads', first.every(r => r.status === 'rejected'), first.map(r => r.status));
    await Promise.all([ready(), ready()]);
    ok('...two overlapping reads build one recogniser pair, and a failure is retried without rebuilding what loaded',
       creates === 2 && vm.runInContext('bboxSession.n === 1 && posSession.n === 2', vctx), creates);
})().catch(e => { fails++; console.log('FAIL ENGINEB-4 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 CONTEXT-1, superseded by SIMP-VISION: the screen reader runs on a fixed two threads ----
// Screen Reader Cores is gone, so the offscreen document no longer asks the worker for it.
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // ort-env.js in the offscreen document's real world: chrome has runtime and nothing else
    const src = fs.readFileSync(ROOT + '/src/offscreen/ort-env.js', 'utf8').replace(/^import .*$/gm, '').replace(/^export .*$/gm, '');
    const env = (isolated) => {
        const asked = [];
        const c = vm.createContext({crossOriginIsolated: isolated, console, JSON, Number, Math, parseInt, Promise, setTimeout: (f) => setImmediate(f),
            ort: {env: {wasm: {}}},
            chrome: {csi() {}, loadTimes() {}, runtime: {sendMessage: async (m) => { asked.push(m); return {raw: '5'}; }}}});
        vm.runInContext(src, c);
        return {c, asked};
    };
    const a = env(true), b = env(false);
    ok('SIMP-VISION: two threads when the document is cross-origin isolated, one when not, and nothing is asked of the worker',
       vm.runInContext('ort.env.wasm.numThreads', a.c) === 2 && vm.runInContext('ort.env.wasm.numThreads', b.c) === 1 && a.asked.length === 0,
       [vm.runInContext('ort.env.wasm.numThreads', a.c), vm.runInContext('ort.env.wasm.numThreads', b.c), a.asked]);
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-VISION: the worker has no visionThreads handler; the settings row, its registration and both strings are gone',
       !/visionThreads|vision_threads/.test(bg + gh + gj) && locs.length === 14 && locs.every(l => !('set.vision_threads' in l) && !('set.tip.vision_threads' in l)));
})().catch(e => { fails++; console.log('FAIL SIMP-VISION checks threw: ' + (e && e.stack || e)); });
// ---- L9 (audit 3.1.330 follow-up): two reads waiting on the first vision-model download both hear its progress ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const vsrc = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');
    const vctx = vm.createContext({console: {log() {}}, performance: {now: () => 0}, readyEnv: async () => {},
        fetch: async () => { throw new Error('stop after the load'); },
        fetchModel: async (dir, file, note) => { for (const pct of [10, 60]) { await new Promise(r => setTimeout(r, 15)); note(`mephisto-download ${file} ${pct} 100`); } return new ArrayBuffer(4); },
        ort: {InferenceSession: {create: async () => ({})}}});
    vm.runInContext(vsrc, vctx);
    const recognize = vm.runInContext('recognize', vctx);
    const a = [], b = [], later = [];
    const pa = recognize({dataUri: 'data:,', clientId: '1'}, (m) => a.push(m));
    await new Promise(r => setTimeout(r, 5));
    const pb = recognize({dataUri: 'data:,', clientId: '2'}, (m) => b.push(m));
    await Promise.allSettled([pa, pb]);
    ok('L9: the read that started the download still hears it after a second tab starts reading',
       a.filter(m => /bbox\.onnx/.test(m)).length === 2 && a.some(m => /position\.onnx/.test(m)), a);
    ok('...and the second read hears the rest of it too', b.some(m => /position\.onnx 60/.test(m)), b);
    await Promise.allSettled([recognize({dataUri: 'data:,', clientId: '3'}, (m) => later.push(m))]);
    ok('...a read after the load hears nothing, and no listener is kept once its read has its models',
       later.length === 0 && vm.runInContext('typeof readNotes === "undefined" || readNotes.size === 0', vctx), later);
})().catch(e => { fails++; console.log('FAIL L9 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 OFFSCREEN-1: a dispose for a client with no engine, or a queued line, re-arms the idle close ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock, one fresh document per case.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    const host = (opts = {}) => {
        let now = 1e6, closedAt = null, listener; const timers = [];
        const tick = () => new Promise(r => setImmediate(r));
        const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
        const advance = async (ms) => { await tick(); const end = now + ms;
            for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
                now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
        const c = {console: {log() {}}, Date: {now: () => now},
            setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
            clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
            window: {close() { if (closedAt === null) closedAt = now; }},
            __imp: async (path) => /model-fetch/.test(path)
                ? {fetchModel: async () => { throw new Error('MPH-N01: offline'); }}
                : {default: () => new Promise(r => mk(() => r({uci() {}, getRecommendedNnue: (i) => (i === 0 && opts.net ? 'nn-a.nnue' : null), setNnueBuffer() {}}), opts.loadMs || 10, 0))},
            chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
        vm.createContext(c); vm.runInContext(src, c);
        return {advance, now: () => now, closedAt: () => closedAt, msg: (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {})};
    };
    // a tab on SF 11 closes: background-script.js tabs.onRemoved disposes '<tab>' and its four sub-clients
    let h = host();
    h.msg('7', {cmd: 'init', engine: 'stockfish-11-hce'}); await h.advance(50);
    h.msg('7', {cmd: 'dispose'}); for (const s of [':m2', ':hr', ':bn', ':ua']) h.msg('7' + s, {cmd: 'dispose'});
    let gone = h.now(); await h.advance(120000);
    ok('OFFSCREEN-1: a closed tab (dispose of the engine, then of four clients that never had one) closes the document 30 s later',
       h.closedAt() !== null && h.closedAt() - gone <= 31000, h.closedAt() && h.closedAt() - gone);
    // a switch to a native engine: dispose main, then ':m2', then the panel pings on
    h = host();
    h.msg('7', {cmd: 'init', engine: 'stockfish-11-hce'}); await h.advance(50);
    h.msg('7', {cmd: 'dispose'}); h.msg('7:m2', {cmd: 'dispose'}); gone = h.now();
    for (let i = 0; i < 8; i++) { await h.advance(15000); h.msg('7', {cmd: 'ping'}); }
    ok('...a switch to a native engine (dispose main + :m2, then pings) closes it too', h.closedAt() !== null && h.closedAt() - gone <= 31000, h.closedAt() && h.closedAt() - gone);
    // a clientless document (the worker's wake-up one) and an unrelated tab closing
    h = host();
    await h.advance(5000); h.msg('99', {cmd: 'dispose'}); gone = h.now(); await h.advance(120000);
    ok('...a clientless document still closes after an unrelated tab\'s dispose', h.closedAt() !== null && h.closedAt() - gone <= 31000, h.closedAt() && h.closedAt() - gone);
    // a failed net download, then one stray `stop` queued for the engine that never came
    h = host({net: true});
    h.msg('7', {cmd: 'init', engine: 'stockfish-19-nnue'}); await h.advance(1000);
    h.msg('7', {cmd: 'uci', line: 'stop'}); gone = h.now();
    for (let i = 0; i < 8; i++) { await h.advance(15000); h.msg('7', {cmd: 'ping'}); }
    ok('...a failed load followed by a queued `stop` closes it too', h.closedAt() !== null && h.closedAt() - gone <= 31000, h.closedAt() && h.closedAt() - gone);
    // while an engine loads for 60 s, lines queued for it never close the document under it
    h = host({loadMs: 60000});
    h.msg('7', {cmd: 'init', engine: 'stockfish-11-hce'});
    for (let i = 0; i < 5; i++) { await h.advance(10000); h.msg('7', {cmd: 'uci', line: 'isready'}); }
    await h.advance(60000);
    ok('...but a client still loading, then holding, an engine keeps it open', h.closedAt() === null, h.closedAt());
})().catch(e => { fails++; console.log('FAIL OFFSCREEN-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 OFFSCREEN-2: a failed net download does not leave one more engine instance per retry ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock; SF 19 recommends one net, and the download fails
    // until `netUp` (or setNnueBuffer throws when `badBuffer`).
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    const host = (st) => {
        let now = 1e6, listener; const timers = [], out = [], engines = [];
        const tick = () => new Promise(r => setImmediate(r));
        const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
        const advance = async (ms) => { await tick(); const end = now + ms;
            for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
                now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
        const c = {console: {log() {}}, Date: {now: () => now},
            setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
            clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
            window: {close() {}},
            __imp: async (path) => /model-fetch/.test(path)
                ? {fetchModel: async () => { if (!st.netUp) throw new Error('MPH-N01: offline'); return new ArrayBuffer(4); }}
                : {default: async () => { const e = {got: [], uci: (l) => { e.got.push(l); if (l === 'stop') e.listen && e.listen('bestmove e2e4'); },
                    getRecommendedNnue: (i) => (i === 0 ? 'nn-a.nnue' : null),
                    setNnueBuffer() { if (st.badBuffer) throw new Error('RuntimeError: unreachable'); }}; engines.push(e); return e; }},
            chrome: {runtime: {sendMessage: (m) => out.push(m), onMessage: {addListener: (f) => listener = f}}}};
        vm.createContext(c); vm.runInContext(src, c);
        return {advance, out, engines, c, msg: (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {})};
    };
    const st = {netUp: false};
    const h = host(st);
    h.msg('7', {cmd: 'init', engine: 'stockfish-19-nnue', variant: 'chess'});
    for (let i = 0; i < 30; i++) { await h.advance(10000); h.msg('7', {cmd: 'uci', line: `position fen x${i}`}); }
    const errors = h.out.filter(m => m.kind === 'error').length;
    ok('OFFSCREEN-2: 5 min of positions while the net download fails builds ONE engine instance, not one per retry',
       h.engines.length === 1 && errors >= 8, {instances: h.engines.length, errors});
    ok('...the failed load\'s instance is stopped, and says nothing to the panel', h.engines[0].got.includes('stop')
       && !h.out.some(m => m.kind === 'line' && /^bestmove/.test(m.line || '')), h.engines[0].got);
    st.netUp = true;
    await h.advance(31000); h.msg('7', {cmd: 'uci', line: 'position startpos'}); await h.advance(100);
    ok('...once the download works, the retry publishes that same instance and it gets the position',
       h.engines.length === 1 && h.out.some(m => m.kind === 'ready') && vm.runInContext("clients['7']", h.c) === h.engines[0]
       && h.engines[0].got.includes('position startpos'), {instances: h.engines.length, got: h.engines[0].got});
    // an instance that threw on its own (not the download) is not reused
    const st2 = {netUp: true, badBuffer: true};
    const b = host(st2);
    b.msg('8', {cmd: 'init', engine: 'stockfish-19-nnue', variant: 'chess'}); await b.advance(100);
    st2.badBuffer = false;
    await b.advance(31000); b.msg('8', {cmd: 'uci', line: 'position startpos'}); await b.advance(100);
    ok('...an instance whose setNnueBuffer threw is stopped and replaced by a fresh one',
       b.engines.length === 2 && b.engines[0].got.includes('stop') && vm.runInContext("clients['8']", b.c) === b.engines[1], b.engines.length);
})().catch(e => { fails++; console.log('FAIL OFFSCREEN-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 OFFSCREEN-3: an engine that is ready before its client's next line is not swept as abandoned ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock. The arrow engine (':ua') sends its init and then
    // nothing until 'ready'; the init lands 10 ms before the 20 s sweep and the load takes 5 ms.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    let now = 1e6, listener; const timers = [], out = [];
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
    const c = {console: {log() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() {}},
        __imp: async () => ({default: () => new Promise(r => mk(() => r({uci() {}, getRecommendedNnue: () => null, setNnueBuffer() {}}), 5, 0))}),
        chrome: {runtime: {sendMessage: (m) => out.push(m), onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {});
    const has = (id) => vm.runInContext(`Object.keys(clients).includes(${JSON.stringify(id)})`, c);
    await advance(19990);
    msg('7:ua', {cmd: 'init', engine: 'stockfish-11-hce', variant: 'chess'});
    await advance(30);   // ready at +5 ms, the sweep at +10 ms, no line from the client yet
    ok('OFFSCREEN-3: the init renews the lease, so the sweep right after ready keeps the fresh engine',
       out.some(m => m.clientId === '7:ua' && m.kind === 'ready') && has('7:ua'), vm.runInContext('Object.keys(clients)', c));
    await advance(330000);
    ok('...a client silent for 5 minutes after that is still disposed as abandoned', !has('7:ua'));
    msg('8', {cmd: 'init', engine: 'stockfish-11-hce'}); await advance(30);
    msg('8', {cmd: 'dispose'});
    ok('...and an explicit dispose forgets the client\'s lease', vm.runInContext("lastSeen['8'] === undefined && lastSeen['7:ua'] === undefined", c));
})().catch(e => { fails++; console.log('FAIL OFFSCREEN-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 VISION-2: a Read Position press re-detects the board instead of reusing the tab's cached box ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const vsrc = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');
    // the board sits one square further right on every frame; detectBoard finds it, a box read decodes
    // whatever is under the box (a legal, king-bearing placement either way, so staleRead never fires)
    let boardX = 400, detects = 0;
    const RIGHT = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR', SHIFTED = '1rnbqkbn/1ppppppp/8/8/5P2/8/1PPPP1PP/1RNBQKBN';
    const vctx = vm.createContext({console: {log() {}}, performance: {now: () => 0},
        fetch: async () => ({blob: async () => ({})}), createImageBitmap: async () => ({width: 1600, height: 1000})});
    vm.runInContext(vsrc, vctx);
    Object.assign(vctx, {ready: async () => {}, cornerLabelVerdict: () => null,
        detectBoard: async () => { detects++; return {x: boardX, y: 100, w: 640, h: 640}; },
        readBoard: async (bm, box) => ({placement: box.x === boardX ? RIGHT : SHIFTED, low: [], unresolved: [], lowCount: 0, upsideDown: false})});
    const recognize = vm.runInContext('recognize', vctx);
    let n = 0;
    // a longer dataUri each time: a new frame to the frame cache, which keys on length and sampled bytes
    const press = (extra) => recognize({dataUri: 'data:,' + 'f'.repeat(++n), clientId: '7', ...extra});
    const a = await press({fresh: true});
    boardX = 480;
    const b = await press({fresh: true}), b2 = await press({fresh: true});
    ok('VISION-2: a press after the board moved reads it where it is now, not through the old box',
       a.placement === RIGHT && b.placement === RIGHT && b.box.x === 480 && b2.box.x === 480 && detects === 3, [a.box, b.box, detects]);
    ok('...and reports that the box was detected, not cached', b.timing.cachedBox === false, b.timing);
    boardX = 560;
    const c = await press({});
    ok('...a read that does not ask for fresh still takes the cached box (the cache itself is unchanged)',
       c.timing.cachedBox === true && c.box.x === 480 && detects === 3, [c.box, detects]);
    // the panel's press asks for fresh, in the page and in the toolbar popup; the worker forwards it
    const s = panelSource();
    const fn = (head, end) => { const i = s.indexOf(head), j = s.indexOf(end, i); return i < 0 || j < 0 ? '' : s.slice(i, j); };
    const code = declSrc(s, 'panel_hide') + '\n' + declSrc(s, 'with_panel_hidden') + '\n'
        + declSrc(s, 'download_progress_text') + '\n'
        + fn('async function snap_position(', '\n    // The recogniser reports placement only') + '\n}\n';
    const sent = async (inPage) => {
        const wrap = {style: {opacity: '1'}}, out = [];
        const pc = vm.createContext({config: {variant: 'chess'}, console, Promise, Date, Math, String, setImmediate, ENGINE_CLIENT: '7', PANEL_BOOTED: true, snap_gen: 0,
            PANEL_ROOT: {getElementById: (id) => id === 'mephisto-overlay' ? (inPage ? wrap : null) : id === 'setup-fen-row' ? {style: {}} : null},
            requestAnimationFrame: (f) => setImmediate(f), setup_fen_msg() {}, err_line: (x) => x, err_code_line: () => null,
            request_drag_select() {}, resolve_click_tab: async () => 7,
            chrome: {runtime: {onMessage: {addListener() {}, removeListener() {}}, sendMessage: async (m) => { out.push(m); return {error: 'no board found'}; }}}});
        vm.runInContext(code, pc);
        await vm.runInContext('snap_position()', pc);
        return out[0]?.captureAndRecognize;
    };
    const ip = await sent(true), tb = await sent(false);
    ok('...the panel\'s Read Position press asks for a fresh detection, in the page and in the toolbar popup',
       ip?.fresh === true && tb?.fresh === true, [ip, tb]);
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    ok('...and the worker passes it on to the recogniser',
       /recognizeBoard: \{\s*dataUri, crop: msg\.captureAndRecognize\.crop, fresh: msg\.captureAndRecognize\.fresh === true,/.test(bg));
})().catch(e => { fails++; console.log('FAIL VISION-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 VISION-3: placement repair takes the flip that fixes the most, not the first that helps at all ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const v = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(['placementViolations', 'repairPlacement', 'flood', 'placementOf'].map(n => declSrc(v, n)).join('\n'), c);
    vm.runInContext(`function board(spec) { const sq = []; for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
        const n = String.fromCharCode(97 + f) + (8 - r);
        sq.push(Object.assign({square: n, piece: '', prob: 0.85, alt: 'P', altProb: 0.05}, spec[n] || {})); } return sq; }`, c);
    const run = (spec) => vm.runInContext(`(() => { const s = board(${JSON.stringify(spec)}); const r = repairPlacement(s); return {p: placementOf(s), r}; })()`, c);
    // the black king on e8 misread as a second white king (runner-up k); the real white king on e1 is the
    // less confident of the two, with a queen as its runner-up
    const a = run({e1: {piece: 'K', prob: 0.50, alt: 'Q', altProb: 0.30}, e8: {piece: 'K', prob: 0.55, alt: 'k', altProb: 0.40},
                   a1: {piece: 'R', prob: 0.9, alt: '', altProb: 0.05}});
    ok('VISION-3: two white kings and no black king are fixed by the one flip that gives the black king back',
       a.p === '4k3/8/8/8/8/8/8/R3K3' && a.r.unresolved.length === 0 && a.r.fixed.length === 1 && a.r.fixed[0].square === 'e8', a);
    // a pass where every flip helps by one still takes the least confident offender, as before
    const b = run({e1: {piece: 'K', prob: 0.50, alt: 'Q', altProb: 0.30}, e4: {piece: 'K', prob: 0.70, alt: 'B', altProb: 0.20},
                   e8: {piece: 'k', prob: 0.9, alt: '', altProb: 0.05}});
    ok('...a single broken rule still spends the least confident offender\'s runner-up',
       b.p === '4k3/8/8/8/4K3/8/8/4Q3' && b.r.fixed.length === 1 && b.r.fixed[0].square === 'e1' && b.r.unresolved.length === 0, b);
    // nothing that helps: reported, nothing flipped
    const d = run({e1: {piece: 'K', prob: 0.50, alt: null, altProb: 0}, e4: {piece: 'K', prob: 0.70, alt: null, altProb: 0},
                   e8: {piece: 'k', prob: 0.9, alt: '', altProb: 0.05}});
    ok('...and a violation no runner-up reduces is left alone and reported', d.r.fixed.length === 0 && d.r.unresolved.join() === 'two white kings', d);
}
// ---- audit 3.1.331 MAIA-3: Maia-2's en-passant plane is set only when an en-passant capture is legal, as in its training ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the real maia2.js, imports stubbed; the Tensor stub keeps the board planes the net was handed
    const m2 = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8')
        .replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, '').replace("import('/src/offscreen/maia3.js')", 'Promise.reject(new Error("no opening net"))');
    const files = 'abcdefgh', all = [];
    for (let a = 0; a < 64; a++) for (let b = 0; b < 64; b++) all.push(files[a % 8] + (a / 8 + 1 | 0) + files[b % 8] + (b / 8 + 1 | 0));
    const c = vm.createContext({console: {log() {}}, Promise, TextDecoder, Float32Array, Float64Array, BigInt64Array, BigInt, Math, planes: null,
        fetchModel: async (dir, file) => new TextEncoder().encode(file.endsWith('.json') ? JSON.stringify({moves: all, elo_dict: {}}) : 'x'),
        readyEnv: async () => {},
        ort: {Tensor: function (type, data) { if (type === 'float32') c.planes = data; },
              InferenceSession: {create: async () => ({run: async () => ({logits_maia: {data: new Float32Array(all.length)}, logits_value: {data: [0]}})})}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(m2, c);
    (async () => {
        const eng = await vm.runInContext('createMaia2Engine', c)(() => {}, 1500, 1500);
        const epPlane = async (fen) => {
            c.planes = null; eng.uci(`position fen ${fen}`); eng.uci('go');
            for (let k = 0; k < 5; k++) await new Promise(r => setTimeout(r, 0));
            if (!c.planes) return 'no pass';
            const on = []; for (let i = 0; i < 64; i++) if (c.planes[17 * 64 + i]) on.push(i);
            return on.join(',');
        };
        const got = {
            whiteNoCapture: await epPlane('5r1k/1p2qrp1/p2pbnpp/P1p5/1PP1PR2/3PN3/3QB1PP/5RK1 w - c6 0 24'),
            blackNoCapture: await epPlane('rnbqkbnr/pppppppp/8/8/P7/8/1PPPPPPP/RNBQKBNR b KQkq a3 0 10'),
            whiteCapture: await epPlane('rnbqkbnr/pppp1ppp/8/3Pp3/8/8/PPP1PPPP/RNBQKBNR w KQkq e6 0 10'),
            blackCapture: await epPlane('rnbqkbnr/p1pppppp/8/8/Pp6/8/1PPPPPPP/RNBQKBNR b KQkq a3 0 10'),   // mirrored: a6
        };
        ok('MAIA-3: after a double push nobody can take en passant, Maia-2\'s en-passant plane stays empty (python-chess fen() writes "-")',
           got.whiteNoCapture === '' && got.blackNoCapture === '', got);
        ok('...and it is still set on the target square when the capture is legal, for both colours',
           got.whiteCapture === '44' && got.blackCapture === '40', got);
    })().catch(e => { fails++; console.log('FAIL MAIA-3 checks threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.331 MODELFETCH-1: a download that stops sending fails, so the next load (the panel's rebuild) fetches afresh ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sha = (b) => require('crypto').createHash('sha256').update(b).digest('hex');
    const good = Buffer.from('stockfish net bytes. '.repeat(40));
    const files = {'s.nnue': {size: good.length, sha256: sha(good), tag: 'engines-v1'}, 'h.nnue': {size: good.length, sha256: sha(good), tag: 'engines-v1'},
                   'slow.nnue': {size: good.length, sha256: sha(good), tag: 'engines-v1'}};
    const hits = {}, store = new Map();
    const abortErr = () => Object.assign(new Error('The operation was aborted.'), {name: 'AbortError'});
    const mctx = vm.createContext({console, Response, ReadableStream, crypto: globalThis.crypto, setTimeout, clearTimeout, AbortController,
        fetch: async (url, opts) => {
            if (url === '/src/offscreen/engine-assets.json') return new Response(JSON.stringify({files}));
            if (url.startsWith('/')) throw new TypeError('Failed to fetch');
            const name = url.split('/').pop(), n = hits[name] = (hits[name] || 0) + 1, signal = opts && opts.signal;
            if (name === 'h.nnue' && n === 1)   // never answers: headers stall, settled only by the abort
                return new Promise((_, no) => signal && signal.addEventListener('abort', () => no(abortErr())));
            if (name === 'slow.nnue')            // alive but slow: a chunk every 30 ms, 150 ms in all
                return new Response(new ReadableStream({async start(c) {
                    for (let i = 0; i < 5; i++) { await new Promise(r => setTimeout(r, 30)); c.enqueue(new Uint8Array(good.subarray(i * good.length / 5, (i + 1) * good.length / 5))); }
                    c.close(); }}));
            if (name === 's.nnue' && n === 1)   // half the body, then silence (a half-open socket)
                return new Response(new ReadableStream({start(c) {
                    c.enqueue(new Uint8Array(good.subarray(0, good.length / 2)));
                    if (signal) signal.addEventListener('abort', () => c.error(abortErr()));
                }}));
            return new Response(good);
        },
        caches: {open: async () => ({match: async (u) => store.has(u) ? new Response(store.get(u)) : undefined,
            put: async (u, r) => { store.set(u, Buffer.from(await r.arrayBuffer())); }, delete: async (u) => store.delete(u)})}});
    const src = fs.readFileSync(ROOT + '/src/offscreen/model-fetch.js', 'utf8');
    ok('MODELFETCH-1: the download has a stall limit', /const STALL_MS = \d+;/.test(src));
    vm.runInContext(src.replace(/^export /gm, '').replace(/const STALL_MS = \d+;/, 'const STALL_MS = 60;'), mctx);
    const fetchModel = vm.runInContext('fetchModel', mctx);
    const settle = (p, ms = 1000) => Promise.race([p.then(b => 'resolved ' + b.byteLength, e => String(e)), new Promise(r => setTimeout(() => r('still pending'), ms))]);
    const first = fetchModel('/lib/engine/sf', 's.nnue');
    await new Promise(r => setTimeout(r, 20));
    const joined = fetchModel('/lib/engine/sf', 's.nnue');   // the panel's rebuild while the first is stuck
    const [r1, r2] = await Promise.all([settle(first), settle(joined)]);
    ok('...a body that stops arriving fails as MPH-N02 instead of hanging forever', /^Error: MPH-N02: s\.nnue download stalled at \d+ of \d+ bytes/.test(r1), r1);
    ok('...and so does a load that joined it', /^Error: MPH-N02: .*stalled/.test(r2), r2);
    const r3 = await settle(fetchModel('/lib/engine/sf', 's.nnue'));
    ok('...the next load starts a fresh download and gets the net', r3 === 'resolved ' + good.length && hits['s.nnue'] === 2, [r3, hits]);
    const h1 = await settle(fetchModel('/lib/engine/sf', 'h.nnue'));
    ok('...a host that never answers fails as MPH-N01, and the next load fetches again',
       /^Error: MPH-N01: h\.nnue: no answer/.test(h1) && await settle(fetchModel('/lib/engine/sf', 'h.nnue')) === 'resolved ' + good.length, [h1, hits]);
    const sl = await settle(fetchModel('/lib/engine/sf', 'slow.nnue'));
    ok('...a slow download that keeps sending outlives the limit (it is re-armed on every chunk)', sl === 'resolved ' + good.length, sl);
})().catch(e => { fails++; console.log('FAIL MODELFETCH-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 MODELFETCH-2: a connection cut mid-download reaches the panel as MPH-N02, not a bare TypeError ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sha = (b) => require('crypto').createHash('sha256').update(b).digest('hex');
    const good = Buffer.from('maia3 net bytes. '.repeat(40));
    const files = {'cut.onnx': {size: good.length, sha256: sha(good), tag: 'models-v1'}};
    let hits = 0;
    const store = new Map();
    const mctx = vm.createContext({console, Response, ReadableStream, crypto: globalThis.crypto, setTimeout, clearTimeout, AbortController,
        fetch: async (url) => {
            if (url === '/src/offscreen/engine-assets.json') return new Response(JSON.stringify({files}));
            if (url.startsWith('/')) throw new TypeError('Failed to fetch');
            if (++hits > 1) return new Response(good);
            return new Response(new ReadableStream({start(c) {   // headers and half the body, then the socket dies
                c.enqueue(new Uint8Array(good.subarray(0, good.length / 2)));
                setTimeout(() => c.error(new TypeError('network error')), 5);
            }}));
        },
        caches: {open: async () => ({match: async (u) => store.has(u) ? new Response(store.get(u)) : undefined,
            put: async (u, r) => { store.set(u, Buffer.from(await r.arrayBuffer())); }, delete: async (u) => store.delete(u)})}});
    vm.runInContext(fs.readFileSync(ROOT + '/src/offscreen/model-fetch.js', 'utf8').replace(/^export /gm, ''), mctx);
    const fetchModel = vm.runInContext('fetchModel', mctx);
    const msg = await fetchModel('/lib/engine/maia3', 'cut.onnx').then(() => 'resolved', e => String(e));
    ok('MODELFETCH-2: a body cut off after the headers fails as MPH-N02, with the bytes and the platform error kept for the console',
       /^Error: MPH-N02: cut\.onnx download broke off at \d+ of \d+ bytes \(TypeError: network error\)$/.test(msg), msg);
    const again = await fetchModel('/lib/engine/maia3', 'cut.onnx').then(b => b.byteLength, e => String(e));
    ok('...and the next load downloads it again', again === good.length, again);
    // the panel half: that exact text is shown as the translated "cut short, try again" line, not MPH-E05
    const psrc = panelSource();
    const helpers = ['err_line', 'err_code_line', 'err_fail'].map(n => declSrc(psrc, n)).join('\n'), onErr = declSrc(psrc, 'on_engine_error') + '\n';
    const pc = vm.createContext({console: {error() {}, warn() {}, log() {}}, String, Object, Error, RegExp, TypeError}); pc.self = pc;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), pc);
    vm.runInContext(`var shown = null, engine_restarting = false, engine_ready = true, engine_restarts = 0, engine = {}, last_engine_crash_at = 0;
        function update_best_move(t) { shown = t; } function toggle_calculating() {} function i18n(k, d) { return d; }
        function initialize_engine() { return Promise.resolve(); } let last_eval = {}; ${helpers} ${onErr}`, pc);
    pc.cut = msg;
    vm.runInContext('on_engine_error(cut)', pc);
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    ok('...which the panel shows as its MPH-N02 registry line', pc.shown === 'MPH-N02: ' + en['err.N02'], pc.shown);
})().catch(e => { fails++; console.log('FAIL MODELFETCH-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.332 VISION-1: placement repair fixes a rule broken twice over (10 pawns, 3 kings, 2 back-rank pawns) ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const v = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(['placementViolations', 'repairPlacement', 'flood', 'placementOf'].map(n => declSrc(v, n)).join('\n'), c);
    // every square read confidently, runner-up empty; spec overrides squares
    vm.runInContext(`function board(fen, spec) { const sq = [], rows = fen.split('/');
        for (let r = 0; r < 8; r++) { let f = 0; for (const ch of rows[r]) { const k = /\\d/.test(ch) ? +ch : 1;
            for (let i = 0; i < k; i++, f++) { const n = String.fromCharCode(97 + f) + (8 - r);
                sq.push(Object.assign({square: n, piece: /\\d/.test(ch) ? '' : ch, prob: 0.95, alt: /\\d/.test(ch) ? 'P' : '', altProb: 0.02}, spec[n] || {})); } } }
        return sq; }`, c);
    const run = (fen, spec) => vm.runInContext(`(() => { const s = board(${JSON.stringify(fen)}, ${JSON.stringify(spec)}); const r = repairPlacement(s); return {p: placementOf(s), r}; })()`, c);
    const S = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
    const a = run(S, {e4: {piece: 'P', prob: 0.55, alt: '', altProb: 0.45}, d4: {piece: 'P', prob: 0.60, alt: '', altProb: 0.40}});
    ok('VISION-1: two empty squares misread as white pawns (10 pawns, 18 pieces) are both flipped back',
       a.p === S && a.r.unresolved.length === 0 && a.r.fixed.map(x => x.square).sort().join() === 'd4,e4', a);
    const b = run('4k3/8/8/8/8/8/8/4K3', {a1: {piece: 'K', prob: 0.5, alt: '', altProb: 0.4}, h1: {piece: 'K', prob: 0.5, alt: '', altProb: 0.4}});
    ok('...three white kings, two of them misread empties, come back to one',
       b.p === '4k3/8/8/8/8/8/8/4K3' && b.r.unresolved.length === 0 && b.r.fixed.length === 2, b);
    const d = run('4k3/8/8/8/8/8/8/4K3', {a1: {piece: 'P', prob: 0.5, alt: '', altProb: 0.4}, h1: {piece: 'P', prob: 0.5, alt: '', altProb: 0.4}});
    ok('...two pawns on the back rank are both removed',
       d.p === '4k3/8/8/8/8/8/8/4K3' && d.r.unresolved.length === 0 && d.r.fixed.length === 2, d);
    // no runner-up helps: three kings reported with their real count, nothing flipped
    const e = run('4k3/8/8/8/8/8/8/K3K2K', {a1: {alt: null}, e1: {alt: null}, h1: {alt: null}});
    ok('...and three kings no runner-up can fix are reported as three, not two', e.r.fixed.length === 0 && e.r.unresolved.join() === '3 white kings', e);
}
// ---- audit 3.1.332 MODELFETCH-1: an unreadable cache entry is dropped and downloaded again, not a permanent failure ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const good = Buffer.from('cached net bytes. '.repeat(40));
    const sha = require('crypto').createHash('sha256').update(good).digest('hex');
    const REL = 'https://github.com/IchNukeDichWeg/Mephisto/releases/download/models-v1/x.onnx';
    for (const mode of ['body', 'match']) {
        let deletes = 0, downloads = 0;
        const store = new Map([[REL, 'damaged']]);
        const c = vm.createContext({crypto: globalThis.crypto, Response, console, setTimeout, clearTimeout, AbortController,
            fetch: async (u) => {
                if (u === '/src/offscreen/engine-assets.json') return new Response(JSON.stringify({files: {'x.onnx': {size: good.length, sha256: sha, tag: 'models-v1'}}}));
                if (u.startsWith('/')) throw new TypeError('Failed to fetch');   // not bundled
                downloads++; return new Response(good);
            },
            caches: {open: async () => ({
                match: async (u) => {
                    if (!store.has(u)) return undefined;
                    if (store.get(u) !== 'damaged') return new Response(store.get(u));
                    if (mode === 'match') throw new Error('UnknownError: Unexpected internal error');
                    return {arrayBuffer: async () => { throw new Error('NotReadableError: Failed to read blob'); }};
                },
                put: async (u, r) => { store.set(u, Buffer.from(await r.arrayBuffer())); },
                delete: async (u) => { deletes++; return store.delete(u); },
            })}});
        vm.runInContext(fs.readFileSync(ROOT + '/src/offscreen/model-fetch.js', 'utf8').replace(/^export /gm, ''), c);
        const fetchModel = vm.runInContext('fetchModel', c);
        let r1, r2;
        try { r1 = Buffer.from(await fetchModel('/lib/engine/m', 'x.onnx')).equals(good); } catch (e) { r1 = String(e); }
        try { r2 = Buffer.from(await fetchModel('/lib/engine/m', 'x.onnx')).equals(good); } catch (e) { r2 = String(e); }
        ok(`MODELFETCH-1 (${mode} read fails): the load still succeeds by downloading, the bad entry is deleted and replaced, the next load is served from the cache`,
           r1 === true && r2 === true && deletes === 1 && downloads === 1 && Buffer.isBuffer(store.get(REL)) && store.get(REL).equals(good),
           {r1, r2, deletes, downloads});
    }
})().catch(e => { fails++; console.log('FAIL MODELFETCH-1 block threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.347 GAP-25: a net the manifest replaced leaves the cache with the next download; nothing else does ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const good = Buffer.from('the new net. '.repeat(40)), REL = 'https://github.com/IchNukeDichWeg/Mephisto/releases/download/';
    const entry = (tag) => ({size: good.length, sha256: require('crypto').createHash('sha256').update(good).digest('hex'), tag});
    const files = {'nn-new.nnue': entry('engines-v2'), 'nn-same.nnue': entry('engines-v2'), 'maia.onnx': entry('models-v1')};
    const cached = ['engines-v2/nn-same.nnue', 'models-v1/maia.onnx',   // named by the manifest
        'engines-v1/nn-old.nnue', 'engines-v1/nn-same.nnue',            // replaced: by another file, by a newer tag
        'engines-v3/nn-later.nnue',                                     // a newer version's file, after a step back
        'books-v1/nn-old.nnue', 'engines-v1/notes.json', 'engines-v1/old.onnx'].map(u => REL + u).concat('https://example.org/engines-v1/nn-old.nnue');
    const load = async (over = {}) => {
        const store = new Map(cached.map(u => [u, good])), seen = [];
        const c = vm.createContext({crypto: globalThis.crypto, Response, console, setTimeout, clearTimeout, AbortController,
            fetch: async (u) => {
                if (u === '/src/offscreen/engine-assets.json') return new Response(over.manifest ?? JSON.stringify({files}));
                if (u.startsWith('/')) throw new TypeError('Failed to fetch');   // not bundled
                return new Response(over.body ?? good);
            },
            caches: {open: async () => ({
                match: async (u) => store.has(u) ? new Response(store.get(u)) : undefined,
                put: async (u, r) => { seen.push(store.has(REL + 'engines-v1/nn-old.nnue')); store.set(u, Buffer.from(await r.arrayBuffer())); },
                delete: async (u) => store.delete(u),
                keys: async () => { if (over.keysThrow) throw new Error('UnknownError'); return [...store.keys()].map(url => ({url})); },
            })}});
        vm.runInContext(fs.readFileSync(ROOT + '/src/offscreen/model-fetch.js', 'utf8').replace(/^export /gm, ''), c);
        const got = await vm.runInContext('fetchModel', c)('/lib/engine/t', over.file || 'nn-new.nnue').then(b => Buffer.from(b).equals(good), e => String(e));
        return {got, seen, gone: cached.filter(u => !store.has(u)).map(u => u.replace(REL, '')), kept: store.has(REL + 'engines-v2/nn-new.nnue')};
    };
    let r = await load();
    ok('GAP-25: a new net downloads and is cached, and the two files it replaced leave the cache', r.got === true && r.kept
        && r.gone.join() === 'engines-v1/nn-old.nnue,engines-v1/nn-same.nnue', r);
    ok('...before the new one is stored, so a full disk has room for it', r.seen.join() === 'false', r.seen);
    r = await load({file: 'nn-same.nnue'});
    ok('...a load served from the cache removes nothing', r.got === true && r.gone.length === 0, r);
    r = await load({manifest: 'not json'});
    ok('...nor does an unreadable manifest', /MPH-N04/.test(r.got) && r.gone.length === 0, r);
    r = await load({body: Buffer.from('x'.repeat(good.length))});
    ok('...nor a download that is refused', /MPH-N03/.test(r.got) && r.gone.length === 0, r);
    r = await load({keysThrow: true});
    ok('...and a cache that cannot be listed still keeps the new net', r.got === true && r.kept && r.gone.length === 0, r);
})().catch(e => { fails++; console.log('FAIL GAP-25 block threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.335 MAIA-1: a Maia-1 / Leela go answers the position it encoded, not one set while its pass ran ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const lib = (f) => fs.existsSync(ROOT + '/lib/' + f) ? ROOT + '/lib/' + f : ROOT + '/../tree/lib/' + f;
    // the real maia.js and the shipped policy table, imports stubbed; the "net" puts all its policy on
    // lc0's e2e4 slot (e2e4 for White, e7e5 for Black after the rank flip) and takes a few ms per pass
    const table = JSON.parse(fs.readFileSync(lib('engine/maia/lc0_policy_index.json'), 'utf8'));
    const src = fs.readFileSync(ROOT + '/src/offscreen/maia.js', 'utf8').replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, '');
    const c = vm.createContext({console: {log() {}}, performance: {now: () => 0}, TextDecoder, Float32Array, Promise, Math, JSON, Map, setTimeout,
        fetchModel: async (dir, file) => file.endsWith('.json') ? new TextEncoder().encode(JSON.stringify(table)) : new ArrayBuffer(4),
        readyEnv: async () => {},
        ort: {Tensor: function () {}, InferenceSession: {create: async () => ({run: async () => {
            await new Promise(r => setTimeout(r, 5));
            const p = new Float32Array(1858).fill(-10); p[table.indexOf('e2e4')] = 10;
            return {'/output/policy': {data: p}, '/output/wdl': {data: [0.3, 0.4, 0.3]}}; }})}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(lib('chess.js'), 'utf8'), c);
    vm.runInContext(src, c);
    (async () => {
        const lines = [];
        const eng = await vm.runInContext('createMaiaEngine', c)(1500, (l) => lines.push(l));
        // the load flush: every queued line handed over in one synchronous loop
        for (const l of ['position startpos', 'go', 'stop', 'setoption name MultiPV value 3', 'position startpos moves e2e4', 'go']) eng.uci(l);
        // wait on the answers, not a fixed 50 ms: two 5 ms passes missed a 50 ms sleep under load
        for (let i = 0; i < 300 && lines.filter(l => l.startsWith('bestmove')).length < 2; i++) await new Promise(r => setTimeout(r, 10));
        const best = lines.filter(l => l.startsWith('bestmove'));
        const firstPvs = lines.slice(0, lines.indexOf(best[0])).filter(l => / pv /.test(l)).map(l => l.split(' pv ')[1]);
        ok('MAIA-1 (3.1.335): a go whose position was replaced before its net pass returned still answers its own position (White\'s e2e4, not Black\'s e7e5)',
           best.length === 2 && best[0] === 'bestmove e2e4' && best[1] === 'bestmove e7e5', best);
        ok('MAIA-1 (3.1.335): ...and it emits the line count that was set when it started', firstPvs.join() === 'e2e4', firstPvs);
    })().catch(e => { fails++; console.log('FAIL MAIA-1 (3.1.335) checks threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.347 GAP-14: Maia-2 and Maia-3 play a whole move as BLACK, whose board the nets see mirrored; a failed Maia-1 pass still answers ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const files = 'abcdefgh', all = [];
    for (let a = 0; a < 64; a++) for (let b = 0; b < 64; b++) all.push(files[a % 8] + (a / 8 + 1 | 0) + files[b % 8] + (b / 8 + 1 | 0));
    const lichess = JSON.parse(fs.readFileSync(ROOT + '/lib/engine/maia/lc0_policy_index.json', 'utf8'));
    // the real file with a stand-in net that wants d2d3 on the board it sees, which is d7d6 for Black
    const play = async (file, make, fen, run) => {
        const lines = []; let planes = null;
        const c = vm.createContext({console: {log() {}}, performance: {now: () => 0}, Promise, TextDecoder, Float32Array, Float64Array, BigInt64Array, BigInt, Math, readyEnv: async () => {},
            fetchModel: async (d, f) => new TextEncoder().encode(f === 'lc0_policy_index.json' ? JSON.stringify(lichess) : f.endsWith('.json') ? JSON.stringify({moves: all, elo_dict: {}}) : 'x'),
            ort: {Tensor: function (t, d) { if (t === 'float32') planes = d; }, InferenceSession: {create: async () => ({run})}}});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/offscreen/' + file, 'utf8').replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, '')
            .replace("import('/src/offscreen/maia3.js')", 'Promise.reject(new Error("not an opening"))'), c);
        const e = await vm.runInContext(make, c)(l => lines.push(l));
        e.uci('position fen ' + fen); e.uci('go');
        for (let i = 0; i < 300 && !lines.some(l => l.startsWith('bestmove')); i++) await new Promise(r => setTimeout(r, 0));
        return {lines: lines.filter(l => !/^info string mephisto/.test(l)), planes};
    };
    const wants = (uci, n) => { const l = new Float32Array(n); l[all.indexOf(uci)] = 9; return {data: l}; };
    // Black to move at move 12; White has castled, Black still may on both sides
    const FEN = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQ1RK1 b kq - 5 12';
    let r = await play('maia2.js', 'l => createMaia2Engine(l, 1500, 1500)', FEN, async () => ({logits_maia: wants('d2d3', 4096), logits_value: {data: [0.5]}}));
    ok('GAP-14: Maia-2 as Black answers on the real board, not on the mirrored one', r.lines.at(-1) === 'bestmove d7d6' && / pv d7d6$/.test(r.lines.at(-2)), r.lines);
    ok('GAP-14: ...a position its value head calls won for the side to move has a positive score', / score cp 191 /.test(r.lines.at(-2)), r.lines.at(-2));
    const on = [13, 14, 15, 16].map(n => r.planes.slice(n * 64, (n + 1) * 64).reduce((a, b) => a + b, 0));
    ok('GAP-14: ...and Black\'s castling rights are "ours" to the net, White\'s none "theirs"', on.join() === '64,64,0,0', on);
    r = await play('maia3.js', 'l => createMaia3Engine(l, 1500)', FEN, async () => ({move_logits: wants('d2d3', 4352), value_logits: {data: [0, 0, 3]}}));
    ok('GAP-14: Maia-3 as Black reads each move\'s score at its mirrored place', r.lines.at(-1) === 'bestmove d7d6' && / score cp [1-9]\d* .* pv d7d6$/.test(r.lines.at(-2)), r.lines);
    r = await play('maia.js', 'l => createMaiaEngine(1500, l)', FEN, async () => { throw new Error('out of memory'); });
    ok('GAP-14: a failed Maia-1 pass says why and still sends a bestmove, or the panel would wait for good',
       r.lines.join('|') === 'info string maia error Error: out of memory|bestmove (none)', r.lines);
})().catch(e => { fails++; console.log('FAIL GAP-14 Maia checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.347 GAP-14: what the loader tells each engine: Fairy its variant and that variant's net, Stockfish one net per slot, Maia-2 both ratings ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    const load = async (init) => {
        const said = []; let listener, ready;
        const answered = new Promise(res => { ready = res; });
        const engine = () => { const e = {getRecommendedNnue: i => ['big.nnue', 'small.nnue'][i], setNnueBuffer: (b, slot) => said.push(`net ${slot} ${Buffer.from(b)}`),
            uci: l => { said.push(l); if (l === 'uci') setImmediate(() => { e.listen('option name UCI_Variant type combo default chess var chess var crazyhouse var atomic'); e.listen('uciok'); }); }}; return e; };
        const c = vm.createContext({console: {log() {}}, Date, setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, window: {close() {}},
            __imp: async p => /model-fetch/.test(p) ? {fetchModel: async (dir, f) => Uint8Array.from(Buffer.from(`${dir}/${f}`)).buffer}
                : /maia2/.test(p) ? {createMaia2Engine: async (l, self, oppo) => { said.push(`maia2 ${self} v ${oppo}`); return {uci() {}}; }} : {default: async () => engine()},
            chrome: {runtime: {sendMessage: m => { if (m.kind === 'ready' || m.kind === 'error') ready(m.kind); }, onMessage: {addListener: f => { listener = f; }}}}});
        vm.runInContext(src, c);
        listener({toOffscreen: true, clientId: '1', cmd: 'init', ...init}, {}, () => {});
        said.push(await Promise.race([answered, new Promise(r => setTimeout(() => r('no answer'), 5000))]));
        return said;
    };
    const F = '/lib/engine/fairy-stockfish-14/nnue';
    for (const [variant, net] of [['crazyhouse', 'crazyhouse-8ebf84784ad2.nnue'], ['atomic', 'atomic-2cf13ff256cc.nnue'], ['chess', 'nn-46832cfbead3.nnue']]) {
        const s = await load({engine: 'fairy-stockfish-14-nnue', variant});
        ok(`GAP-14: Fairy is told to play ${variant} and gets the ${variant} net`,
           JSON.stringify(s) === JSON.stringify(['uci', `setoption name UCI_Variant value ${variant}`, `net 0 ${F}/${net}`, 'ready']), s);
    }
    const sf = await load({engine: 'stockfish-18-nnue', variant: 'chess'});
    ok('GAP-14: a Stockfish with two nets gets the first in slot 0 and the second in slot 1',
       sf.join('|') === 'net 0 /lib/engine/stockfish-18/big.nnue|net 1 /lib/engine/stockfish-18/small.nnue|ready', sf);
    const m2 = await load({engine: 'maia2', elos: [1300, 1900]});
    ok('GAP-14: Maia-2 starts with your rating first and the opponent\'s second', m2.join('|') === 'maia2 1300 v 1900|ready', m2);
})().catch(e => { fails++; console.log('FAIL GAP-14 loader checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.335 OFFSCREEN-1: a disposed client's load whose net download then fails is freed, not parked ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock. SF 19 recommends one net; each download waits
    // until the test rejects it. An engine records every uci line and whether terminate() reached it
    // (freeEngine calls terminate, the parking path only sends `stop`).
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    const host = () => {
        let now = 1e6, listener; const timers = [], engines = [], downloads = [];
        const tick = () => new Promise(r => setImmediate(r));
        const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
        const advance = async (ms) => { await tick(); const end = now + ms;
            for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
                now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
        const c = {console: {log() {}}, Date: {now: () => now},
            setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
            clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
            window: {close() {}},
            __imp: async (path) => /model-fetch/.test(path)
                ? {fetchModel: () => new Promise((res, rej) => downloads.push(rej))}
                : {default: async () => { const e = {got: [], terminated: false, uci: (l) => e.got.push(l),
                    terminate() { e.terminated = true; },
                    getRecommendedNnue: (i) => (i === 0 ? 'nn-a.nnue' : null), setNnueBuffer() {}}; engines.push(e); return e; }},
            chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
        vm.createContext(c); vm.runInContext(src, c);
        return {advance, engines, downloads, msg: (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {})};
    };
    // a tab disposed while its net download is pending; the download fails afterwards
    let h = host();
    h.msg('7', {cmd: 'init', engine: 'stockfish-19-nnue', variant: 'chess'}); await h.advance(10);
    ok('OFFSCREEN-1 (3.1.335): setup, one instance waiting on its net', h.engines.length === 1 && h.downloads.length === 1, [h.engines.length, h.downloads.length]);
    h.msg('7', {cmd: 'dispose'}); await h.advance(10);
    h.downloads[0](new Error('MPH-N01: offline')); await h.advance(10);
    ok('OFFSCREEN-1 (3.1.335): a disposed client\'s failed download frees its instance (terminate reached it)',
       h.engines[0].terminated === true, h.engines[0]);
    // the same tab id inits the same engine again: it must get a fresh instance, not the forgotten one
    h.msg('7', {cmd: 'init', engine: 'stockfish-19-nnue', variant: 'chess'}); await h.advance(10);
    ok('OFFSCREEN-1 (3.1.335): nothing was parked for the forgotten client (a re-init instantiates anew)',
       h.engines.length === 2, h.engines.length);
    // contract kept: a live client's failed download still parks its instance for the retry
    h = host();
    h.msg('8', {cmd: 'init', engine: 'stockfish-19-nnue', variant: 'chess'}); await h.advance(10);
    h.downloads[0](new Error('MPH-N01: offline')); await h.advance(10);
    ok('OFFSCREEN-1 (3.1.335): a live client\'s failed download still parks (stopped, not terminated)',
       h.engines[0].terminated === false && h.engines[0].got.includes('stop'), h.engines[0]);
    await h.advance(31000);
    h.msg('8', {cmd: 'init', engine: 'stockfish-19-nnue', variant: 'chess'}); await h.advance(10);
    ok('OFFSCREEN-1 (3.1.335): ...and its retry reuses the parked instance', h.engines.length === 1, h.engines.length);
})().catch(e => { fails++; console.log('FAIL OFFSCREEN-1 (3.1.335) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.335 VISION-1: the corner-label verdict only runs on a detected box, never on a drag-select crop ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const vsrc = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');
    const START = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR';
    let labelCalls = 0;
    const vctx = vm.createContext({console: {log() {}}, performance: {now: () => 0},
        fetch: async () => ({blob: async () => ({})}), createImageBitmap: async () => ({width: 1600, height: 1000})});
    vm.runInContext(vsrc, vctx);
    // the corners of the box hold a two-hole glyph (a rating's '8' under a loose drag): the label
    // check says 'black'; the pieces read plainly White-at-the-bottom
    Object.assign(vctx, {ready: async () => {},
        cornerLabelVerdict: () => { labelCalls++; return 'black'; },
        detectBoard: async () => ({x: 400, y: 100, w: 640, h: 640}),
        readBoard: async () => ({placement: START, low: [], unresolved: [], lowCount: 0, upsideDown: false})});
    const recognize = vm.runInContext('recognize', vctx);
    const drag = await recognize({dataUri: 'data:,aa', clientId: '7', crop: {x: 400, y: 100, w: 640, h: 800}});
    ok('VISION-1 (3.1.335): a drag-select crop is not flipped by a glyph the label check finds in its loose corners',
       drag.upsideDown === false && drag.orientationFrom === 'none' && labelCalls === 0, [drag.upsideDown, drag.orientationFrom, labelCalls]);
    const pressed = await recognize({dataUri: 'data:,bbb', clientId: '7', fresh: true});
    ok('VISION-1 (3.1.335): ...a detected box still lets the board\'s own labels decide',
       pressed.upsideDown === true && pressed.orientationFrom === 'labels' && labelCalls === 1, [pressed.upsideDown, pressed.orientationFrom, labelCalls]);
    // a crop still takes the pieces' verdict when they are lopsided
    vctx.readBoard = async () => ({placement: START, low: [], unresolved: [], lowCount: 0, upsideDown: true});
    const dragFlipped = await recognize({dataUri: 'data:,cccc', clientId: '7', crop: {x: 400, y: 100, w: 640, h: 640}});
    ok('VISION-1 (3.1.335): ...and a crop still turns round when the pieces say so',
       dragFlipped.upsideDown === true && dragFlipped.orientationFrom === 'pieces', [dragFlipped.upsideDown, dragFlipped.orientationFrom]);
})().catch(e => { fails++; console.log('FAIL VISION-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 VISION-1: a repaired square that is already in the unsure top 3 keeps its `repaired` tag ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const vsrc = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');
    const vctx = vm.createContext({console: {log() {}}, performance: {now: () => 0}});
    vm.runInContext(vsrc, vctx);
    const SYMS = ['P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k'];
    // Build [64,13] logits for a board; `misread` maps square -> [top, runnerUp, pTop, pRunner].
    const makeLogits = (fen, misread) => {
        const rows = fen.split('/');
        const L = new Float32Array(64 * 13).fill(-20);
        for (let r = 0; r < 8; r++) {
            let f = 0;
            for (const ch of rows[r]) {
                if (/\d/.test(ch)) { for (let i = 0; i < +ch; i++) { L[(r * 8 + f) * 13 + 12] = 10; f++; } continue; }
                const sq = String.fromCharCode(97 + f) + (8 - r), base = (r * 8 + f) * 13;
                const m = misread[sq];
                if (m) {
                    // logits from the wanted probabilities; the remaining mass spreads over the other 11 classes
                    const rest = (1 - m[2] - m[3]) / 11;
                    for (let k = 0; k < 13; k++) L[base + k] = Math.log(rest);
                    L[base + SYMS.indexOf(m[0])] = Math.log(m[2]);
                    L[base + SYMS.indexOf(m[1])] = Math.log(m[3]);
                } else L[base + SYMS.indexOf(ch)] = 10;
                f++;
            }
        }
        return L;
    };
    // the model reads the black king on e8 as a white king (K 0.55, runner-up k 0.40): two white kings, no black king
    const logits = makeLogits('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR', {e8: ['K', 'k', 0.55, 0.40]});
    Object.assign(vctx, {draw: () => ({}), cropHash: () => 'h1', toTensor: () => ({})});
    vctx.__logits = logits;
    vm.runInContext("posSession = {inputNames: ['x'], outputNames: ['y'], run: async () => ({y: {data: __logits}})}; lastRead = null; lastCropHash = null;", vctx);
    const readBoard = vm.runInContext('readBoard', vctx);
    const res = await readBoard({width: 256, height: 256}, {x: 0, y: 0, w: 256, h: 256});
    const e8 = res.low.filter(sq => sq.square === 'e8');
    ok('VISION-1 (3.1.337): the rule fix happened (e8 now reads k, the original K is its runner-up)',
       res.placement.startsWith('rnbqkbnr/') && res.fixed.some(fx => fx.square === 'e8') && e8.length === 1 && e8[0].piece === 'k' && e8[0].alt === 'K',
       [res.placement, res.fixed, e8]);
    ok('VISION-1 (3.1.337): a repaired square already in the low-confidence top 3 is listed once and carries its rule',
       e8.length === 1 && typeof e8[0].repaired === 'string' && /white kings|black king/.test(e8[0].repaired), e8);
    // a repaired square that is NOT in the top 3 is still appended with its tag (the existing path)
    const logits2 = makeLogits('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR',
        {e8: ['K', 'k', 0.55, 0.44], a2: ['P', 'p', 0.35, 0.1], b2: ['P', 'p', 0.35, 0.1], c2: ['P', 'p', 0.35, 0.1]});
    vctx.__logits = logits2;
    vm.runInContext("lastRead = null; lastCropHash = null;", vctx);
    vctx.cropHash = () => 'h2';
    const res2 = await readBoard({width: 256, height: 256}, {x: 0, y: 0, w: 256, h: 256});
    const e8b = res2.low.filter(sq => sq.square === 'e8');
    ok('VISION-1 (3.1.337): ...and one outside the top 3 is still appended with its rule',
       res2.low.length === 4 && e8b.length === 1 && typeof e8b[0].repaired === 'string', res2.low.map(sq => [sq.square, sq.prob, sq.repaired]));
})().catch(e => { fails++; console.log('FAIL VISION-1 (3.1.337) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 OFFSCREEN-1: a parked instance of another engine is freed, not kept beside the new one ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock. Every engine recommends one net; the download
    // fails while st.netUp is false. An engine records whether terminate() reached it (freeEngine
    // calls terminate; parking only sends `stop`).
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    const host = (st) => {
        let now = 1e6, listener; const timers = [], engines = [];
        const tick = () => new Promise(r => setImmediate(r));
        const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
        const advance = async (ms) => { await tick(); const end = now + ms;
            for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
                now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
        const c = {console: {log() {}}, Date: {now: () => now},
            setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
            clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
            window: {close() {}},
            __imp: async (path) => /model-fetch/.test(path)
                ? {fetchModel: async () => { if (!st.netUp) throw new Error('MPH-N01: offline'); return new ArrayBuffer(4); }}
                : {default: async () => { const e = {path, got: [], terminated: false, uci: (l) => e.got.push(l),
                    terminate() { e.terminated = true; },
                    getRecommendedNnue: (i) => (i === 0 ? 'nn-a.nnue' : null), setNnueBuffer() {}}; engines.push(e); return e; }},
            chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
        vm.createContext(c); vm.runInContext(src, c);
        return {advance, engines, c, msg: (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {})};
    };
    try {
        // the toolbar popup: SF 18's download fails (parked), then it re-inits under the same id with
        // another engine and no dispose in between (engine changed on the Settings page)
        const st = {netUp: false};
        let h = host(st);
        h.msg('toolbar', {cmd: 'init', engine: 'stockfish-18-nnue', variant: 'chess'}); await h.advance(10);
        ok('OFFSCREEN-1 (3.1.337): setup, the failed SF 18 instance is parked (stopped, not freed)',
           h.engines.length === 1 && !h.engines[0].terminated && h.engines[0].got.includes('stop'), h.engines.map(e => e.got));
        st.netUp = true;
        h.msg('toolbar', {cmd: 'init', engine: 'stockfish-19-small-nnue', variant: 'chess'}); await h.advance(10);
        ok('OFFSCREEN-1 (3.1.337): a re-init with another engine frees the parked SF 18 instance',
           h.engines.length === 2 && h.engines[0].terminated === true && vm.runInContext("clients['toolbar']", h.c) === h.engines[1],
           h.engines.map(e => [e.path, e.terminated]));
        ok('OFFSCREEN-1 (3.1.337): ...and nothing stays parked for that client', vm.runInContext("!spare['toolbar']", h.c));
        // a switch to Maia (not a WASM build) frees it too
        st.netUp = false;
        h = host(st);
        h.c.__imp = ((orig) => async (path) => /maia\.js/.test(path)
            ? {createMaiaEngine: async () => ({uci() {}, terminate() {}})} : orig(path))(h.c.__imp);
        h.msg('7', {cmd: 'init', engine: 'stockfish-18-nnue', variant: 'chess'}); await h.advance(10);
        h.msg('7', {cmd: 'init', engine: 'maia', variant: 'chess', maiaLevel: '1500'}); await h.advance(10);
        ok('OFFSCREEN-1 (3.1.337): a re-init as Maia frees the parked SF 18 instance',
           h.engines.length === 1 && h.engines[0].terminated === true, h.engines.map(e => e.terminated));
        // contract kept: the same engine's retry still takes the parked instance back
        h = host(st);
        h.msg('8', {cmd: 'init', engine: 'stockfish-18-nnue', variant: 'chess'}); await h.advance(10);
        st.netUp = true;
        h.msg('8', {cmd: 'init', engine: 'stockfish-18-nnue', variant: 'chess'}); await h.advance(10);
        ok('OFFSCREEN-1 (3.1.337): the same engine\'s retry still reuses the parked instance',
           h.engines.length === 1 && !h.engines[0].terminated && vm.runInContext("clients['8']", h.c) === h.engines[0], h.engines.length);
        // a client that only holds a parked instance and goes silent is swept, while another tab keeps
        // the document open with a live engine and its pings
        st.netUp = false;
        h = host(st);
        h.msg('9', {cmd: 'init', engine: 'stockfish-18-nnue', variant: 'chess'}); await h.advance(10);
        st.netUp = true;
        h.msg('5', {cmd: 'init', engine: 'stockfish-19-nnue', variant: 'chess'}); await h.advance(10);
        for (let i = 0; i < 24; i++) { await h.advance(15000); h.msg('5', {cmd: 'ping'}); }
        ok('OFFSCREEN-1 (3.1.337): after 6 min of silence the abandoned client\'s parked instance is freed',
           h.engines[0].terminated === true && vm.runInContext("!spare['9']", h.c), h.engines.map(e => e.terminated));
        ok('OFFSCREEN-1 (3.1.337): ...and the pinging tab keeps its engine',
           h.engines[1].terminated === false && vm.runInContext("clients['5']", h.c) === h.engines[1]);
    } catch (e) { ok('OFFSCREEN-1 (3.1.337): ran', false, e && e.stack || String(e)); }
})().catch(e => { fails++; console.log('FAIL OFFSCREEN-1 (3.1.337) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 MAIA-2: Maia-2's no-vocabulary fallback names a move of the real board for Black ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const libRoot = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT : ROOT.replace(/\/snap$/, '/tree');
    // the real maia2.js, imports stubbed; a vocabulary with no legal move in it forces the fallback
    const m2 = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8')
        .replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, '').replace("import('/src/offscreen/maia3.js')", 'Promise.reject(new Error("no opening net"))');
    const c = vm.createContext({console: {log() {}}, Promise, TextDecoder, Float32Array, Float64Array, BigInt64Array, BigInt, Math,
        fetchModel: async (dir, file) => new TextEncoder().encode(file.endsWith('.json') ? JSON.stringify({moves: ['a1a1'], elo_dict: {}}) : 'x'),
        readyEnv: async () => {},
        ort: {Tensor: function () {},
              InferenceSession: {create: async () => ({run: async () => ({logits_maia: {data: new Float32Array(1)}, logits_value: {data: [0]}})})}}});
    c.self = c;
    vm.runInContext(fs.readFileSync(libRoot + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(m2, c);
    try {
        let done = null;
        const eng = await vm.runInContext('createMaia2Engine', c)((l) => { if (l.startsWith('bestmove') && done) done(l.split(' ')[1]); }, 1500, 1500);
        const best = async (fen) => {
            const fin = new Promise(r => { done = r; });
            eng.uci(`position fen ${fen}`); eng.uci('go');
            return fin;
        };
        const legalIn = (fen, uci) => new c.Chess('chess', fen).moves({verbose: true}).some(m => m.from + m.to + (m.promotion || '') === uci);
        const bFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 10';
        const wFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 10';
        const b = await best(bFen), w = await best(wFen);
        ok('MAIA-2 (3.1.337): with no legal move in the vocabulary, Black still gets a legal move of the real board',
           legalIn(bFen, b), b);
        ok('MAIA-2 (3.1.337): ...and White\'s fallback is unchanged', legalIn(wFen, w), w);
    } catch (e) { fails++; console.log('FAIL MAIA-2 (3.1.337): threw ' + (e && e.stack || e)); }
})();
// ---- G6: model-fetch.js, release URLs and the bundled .partN join ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/offscreen/model-fetch.js', 'utf8').replace(/^export /gm, '');
    const files = {'/d/f.bin.part0': [1, 2, 3], '/d/f.bin.part1': [4, 5], '/d/g.bin': [9], '/d/g.bin.part0': [7, 7]};
    const fetched = [];
    const c = vm.createContext({console: {log() {}}, Promise, Map, Set, Error, Date, setTimeout, clearTimeout,
        fetch: async (url) => {
            fetched.push(url);
            if (url === '/d/boom') throw new TypeError('Failed to fetch');
            return files[url] ? {ok: true, arrayBuffer: async () => Uint8Array.from(files[url]).buffer} : {ok: false, json: async () => { throw new Error('404'); }};
        }});
    vm.runInContext(src, c);
    const releaseUrl = vm.runInContext('releaseUrl', c);
    const u = releaseUrl('models-v1', 'maia3-23m.onnx');
    ok('G6: model-fetch: a tag of the form word-vN and a plain file name build a github release download URL',
       /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/models-v1\/maia3-23m\.onnx$/.test(u || ''), u);
    ok('G6: model-fetch: a path, "..", a leading dot, a bad tag or no tag build no URL',
       ['a/b.onnx', '../x', 'x..y', '.hidden'].every(f => releaseUrl('models-v1', f) === null)
       && ['models', 'Models-v1', 'models-v1/../x', '', undefined].every(t => releaseUrl(t, 'a.onnx') === null));
    const join = await c.fetchModel('/d', 'f.bin');
    ok('G6: model-fetch: a file bundled only as .part0, .part1 comes back as one buffer, in order',
       JSON.stringify(Array.from(new Uint8Array(join))) === '[1,2,3,4,5]', Array.from(new Uint8Array(join)));
    const whole = await c.fetchModel('/d', 'g.bin');
    ok('G6: model-fetch: a whole bundled file wins over its parts', JSON.stringify(Array.from(new Uint8Array(whole))) === '[9]'
       && !fetched.includes('/d/g.bin.part0'), Array.from(new Uint8Array(whole)));
    const err = await c.fetchModel('/d', 'none.bin').then(() => 'resolved', e => String(e.message));
    ok('G6: model-fetch: a file neither bundled nor in the manifest fails as MPH-N04 naming the file',
       err === 'MPH-N04: none.bin is not in this build and not in its engine manifest', err);
})().catch(e => { fails++; console.log('FAIL G6: model-fetch checks threw: ' + (e && e.stack || e)); });
// ---- G6: maia.js, the lc0 112-plane encoder and the policy decoder ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/offscreen/maia.js', 'utf8').replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, '');
    const c = vm.createContext({console: {log() {}}, fetchModel: async () => new ArrayBuffer(0), readyEnv: async () => {}, ort: {}});
    vm.runInContext(src, c);
    const M = vm.runInContext('({parseFen, encode, toPerspUci, scoreMoves, valueToCp, setTable: (m) => { moveToIdx = m; }})', c);
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const p = M.parseFen('r3k2r/8/8/8/8/8/8/R3K2R b Kq - 37 60');
    ok('G6: maia: parseFen puts a1 at 0 and h8 at 63, reads side to move, each castling right and the 50-move counter',
       p.board[0].type === 'r' && p.board[0].color === 'w' && p.board[60].type === 'k' && p.board[60].color === 'b' && p.board[1] === null
       && p.stm === 'b' && JSON.stringify(p.castle) === '{"K":true,"Q":false,"k":false,"q":true}' && p.rule50 === 37, [p.castle, p.rule50]);
    const plane = (out, n) => Array.from(out.slice((104 + n) * 64, (105 + n) * 64));
    const all = (arr, v) => arr.every(x => x === v);
    const w = M.encode([M.parseFen(START)]);
    ok('G6: maia: white to move with all rights: castling planes 0-3 set, colour plane 4 clear, plane 7 all ones',
       [0, 1, 2, 3, 7].every(n => all(plane(w, n), 1)) && all(plane(w, 4), 0) && all(plane(w, 5), 0));
    const b = M.encode([M.parseFen('r3k2r/8/8/8/8/8/8/R3K2R b Kq - 12 30')]);
    ok('G6: maia: black to move reads its own rights first (our O-O-O = q, their O-O = K), plane 4 set, plane 5 = the 50-move count',
       all(plane(b, 0), 1) && all(plane(b, 1), 0) && all(plane(b, 2), 0) && all(plane(b, 3), 1) && all(plane(b, 4), 1) && all(plane(b, 5), 12));
    const bs = M.encode([M.parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1')]);
    ok('G6: maia: pieces are encoded from the mover\'s side: a white e2 pawn is "ours" for White, a black e7 pawn is "ours" (rank-flipped) for Black',
       w[0 * 64 + 12] === 1 && w[6 * 64 + 52] === 1 && bs[0 * 64 + 12] === 1 && bs[6 * 64 + 12] === 0 && bs[6 * 64 + 52] === 1);
    const past = M.encode([M.parseFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'), M.parseFen(START)]), H1 = 13 * 64;
    ok('G6: maia: the positions before it are encoded for the side to move NOW: for Black, White\'s earlier e2 pawn is "theirs"',
       past[H1 + 0 * 64 + 12] === 1 && past[H1 + 6 * 64 + 52] === 1 && past[6 * 64 + 28 + 8] === 1 && past[6 * 64 + 52] === 0);
    const rep = M.encode([{...M.parseFen(START), rep: true}, M.parseFen(START)]);
    ok('G6: maia: a repeated position fills its slot\'s repetition plane (12) and only that slot\'s',
       all(Array.from(rep.slice(12 * 64, 13 * 64)), 1) && all(Array.from(rep.slice(13 * 64 + 12 * 64, 13 * 64 + 13 * 64)), 0));
    ok('G6: maia: toPerspUci maps only a king\'s castling to king-takes-rook, flips ranks for Black and drops the n of a knight promotion',
       M.toPerspUci('e1g1', false, true) === 'e1h1' && M.toPerspUci('e8c8', true, true) === 'e1a1' && M.toPerspUci('e1c1', false, false) === 'e1c1'
       && M.toPerspUci('a7a8n', false, false) === 'a7a8' && M.toPerspUci('a2a1q', true, false) === 'a7a8q' && M.toPerspUci('g8f6', true, false) === 'g1f3');
    M.setTable(new Map([['e2e4', 0], ['d2d4', 1]]));
    const s = M.scoreMoves([2, 1], ['g1f3', 'd2d4', 'e2e4'], false, new Set());
    const pe = Math.exp(1) / (Math.exp(1) + 1);
    ok('G6: maia: scoreMoves softmaxes over the legal moves the table knows, best first; an unknown move is dropped',
       s.length === 2 && s[0][0] === 'e2e4' && Math.abs(s[0][1] - pe) < 1e-12 && Math.abs(s[1][1] - (1 - pe)) < 1e-12, s);
    ok('G6: maia: scoreMoves with no move in the table plays the first legal move at 100%',
       JSON.stringify(M.scoreMoves([0, 0], ['h2h3', 'a2a3'], false, new Set())) === '[["h2h3",1]]');
    ok('G6: maia: valueToCp reads a WDL head as win + draw/2 and a scalar head as (v+1)/2, clamped to +-1600',
       M.valueToCp([0.5, 0, 0.5]) === 0 && M.valueToCp([1, 0, 0]) === 1600 && M.valueToCp([0, 0, 1]) === -1600 && M.valueToCp([0]) === 0
       && M.valueToCp([0.75, 0, 0.25]) === Math.round(-Math.log10(1 / 0.75 - 1) * 400), [M.valueToCp([1, 0, 0]), M.valueToCp([0.75, 0, 0.25])]);
}
// ---- G6: maia2.js and maia3.js, the pure helpers ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console: {log() {}}, fetchModel: async () => new ArrayBuffer(0), readyEnv: async () => {}, ort: {}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8').replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, ''), c);
    const M2 = vm.runInContext('({eloBucket, boardTensor, mirrorUci, plyOfFen, MAIA2_FIRST_PLY})', c);
    ok('G6: maia2: eloBucket: under 1100 is 0, then one per hundred, 2000 and up is 10; junk is 0',
       JSON.stringify([1099, 1100, 1199, 1200, 1550, 1999, 2000, 2600, 'x', '1550'].map(M2.eloBucket)) === '[0,1,1,2,5,9,10,10,0,5]');
    ok('G6: maia2: mirrorUci flips both ranks and keeps a promotion', M2.mirrorUci('e7e5') === 'e2e4' && M2.mirrorUci('b2b1q') === 'b7b8q');
    ok('G6: maia2: plyOfFen counts plies from the move number and side to move; a missing number is move 1',
       M2.plyOfFen('x w - - 0 1') === 0 && M2.plyOfFen('x b - - 0 1') === 1 && M2.plyOfFen('x b - - 0 5') === 9 && M2.plyOfFen('x w') === 0 && M2.MAIA2_FIRST_PLY === 10);
    const Chess = c.Chess;
    const t = M2.boardTensor(new Chess('chess', 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 1'));
    const sum = (a, n) => Array.from(a.slice(n * 64, (n + 1) * 64)).reduce((x, y) => x + y, 0);
    ok('G6: maia2: boardTensor: 16 white and 16 black pieces, the turn plane, one plane per castling right',
       [0, 1, 2, 3, 4, 5].reduce((x, n) => x + sum(t, n), 0) === 16 && [6, 7, 8, 9, 10, 11].reduce((x, n) => x + sum(t, n), 0) === 16
       && sum(t, 12) === 64 && [13, 14, 15, 16].every(n => sum(t, n) === 64) && t[0 * 64 + 28] === 1 && t[0 * 64 + 12] === 0);
    const noEp = M2.boardTensor(new Chess('chess', 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1'));
    const ep = M2.boardTensor(new Chess('chess', 'rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3'));
    ok('G6: maia2: the en-passant plane is set only when a capture there is legal, on the ep square',
       sum(noEp, 17) === 0 && sum(ep, 17) === 1 && ep[17 * 64 + 20] === 1 && sum(ep, 12) === 0);
    const d = vm.createContext({console: {log() {}}, fetchModel: async () => new ArrayBuffer(0), readyEnv: async () => {}, ort: {}});
    vm.runInContext(fs.readFileSync(ROOT + '/src/offscreen/maia3.js', 'utf8').replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, ''), d);
    const M3 = vm.runInContext('({vocab: buildVocab(), MOVE_TO_IDX, mirrorMove, wdlToCp, encode, TOKEN_DIM})', d);
    ok('G6: maia3: the vocabulary is 4096 square pairs then 256 white promotions, in the reference order',
       M3.vocab.length === 4352 && M3.MOVE_TO_IDX.get('a1a1') === 0 && M3.MOVE_TO_IDX.get('a1b1') === 1 && M3.MOVE_TO_IDX.get('a1a2') === 8
       && M3.MOVE_TO_IDX.get('b1a1') === 64 && M3.MOVE_TO_IDX.get('a7a8q') === 4096 && M3.MOVE_TO_IDX.get('h7h8n') === 4351);
    ok('G6: maia3: mirrorMove flips ranks and keeps the promotion; wdlToCp of equal win/loss is 0 and is clamped',
       M3.mirrorMove('e7e8q') === 'e2e1q' && M3.mirrorMove('g8f6') === 'g1f3' && M3.wdlToCp([0, 0, 0]) === 0 && M3.wdlToCp([-50, -50, 50]) === 1600
       && M3.wdlToCp([50, -50, -50]) === -1600);
    const ew = M3.encode('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    const eb = M3.encode('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1');
    ok('G6: maia3: the encoder mirrors and colour-swaps for Black (the symmetric start reads the same), the token is repeated over 8 slots, the clock channel is 0',
       ew.length === 64 * 97 && JSON.stringify(Array.from(ew)) === JSON.stringify(Array.from(eb)) && M3.TOKEN_DIM === 97
       && ew[12 * 97 + 0] === 1 && ew[12 * 97 + 7 * 12 + 0] === 1 && ew[12 * 97 + 96] === 0 && ew[60 * 97 + 6 + 5] === 1);
}
// ---- G6: vision.js, the pure board helpers ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const vsrc = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');
    const c = vm.createContext({console: {log() {}}, performance: {now: () => 0}});
    vm.runInContext(vsrc, c);
    const V = vm.runInContext(`({countHoles, orientationScore, looksUpsideDown, rotate180, placementOf, squareProbs, uriHash, boxKey,
        boxCacheSet, boxCache, BOX_CACHE_MAX, staleRead, pieceCount, placementViolations})`, c);
    const mask = (w, h, on) => { const m = new Uint8Array(w * h); for (const [x, y] of on) m[y * w + x] = 1; return m; };
    const rect = (x0, y0, x1, y1, holes = []) => { const out = []; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (!holes.some(([a, b]) => a === x && b === y)) out.push([x, y]); return out; };
    ok('G6: vision: countHoles: a solid blob 0, a ring 1, an "8" 2, nothing at all 0',
       V.countHoles(mask(5, 5, rect(1, 1, 3, 3)), 5, 5) === 0 && V.countHoles(mask(5, 5, rect(1, 1, 3, 3, [[2, 2]])), 5, 5) === 1
       && V.countHoles(mask(5, 7, rect(1, 1, 3, 5, [[2, 2], [2, 4]])), 5, 7) === 2 && V.countHoles(new Uint8Array(9), 3, 3) === 0);
    ok('G6: vision: countHoles: a gap that reaches the border is not a hole',
       V.countHoles(mask(5, 5, rect(1, 1, 3, 3, [[2, 2], [2, 3]])), 5, 5) === 0);
    const START = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR';
    ok('G6: vision: rotate180 reverses ranks and files and is its own inverse',
       V.rotate180('8/8/8/8/8/8/8/K6k') === 'k6K/8/8/8/8/8/8/8' && V.rotate180(V.rotate180(START)) === START);
    ok('G6: vision: an opening seen from White is not upside down, the same board turned round is, a bare-kings ending never is',
       !V.looksUpsideDown(START) && V.looksUpsideDown(V.rotate180(START)) && !V.looksUpsideDown('K7/8/8/8/8/8/8/7k') && !V.looksUpsideDown(V.rotate180('K7/8/8/8/8/8/8/7k')));
    ok('G6: vision: orientationScore counts non-pawn pieces on their own two home ranks, and refuses a malformed placement',
       V.orientationScore(START).home === 16 && V.orientationScore('8/8/8/8/8/8/8') === null && V.orientationScore('9/8/8/8/8/8/8/8') === null
       && V.orientationScore('pppppppp/8/8/8/8/8/8/PPPPPPPP').home === 0);
    const sq = (pieces) => Array.from({length: 64}, (_, i) => ({square: String.fromCharCode(97 + i % 8) + (8 - Math.floor(i / 8)), piece: pieces[i] || ''}));
    ok('G6: vision: placementOf writes FEN placement, rank 8 first, gaps as digits',
       V.placementOf(sq({})) === '8/8/8/8/8/8/8/8' && V.placementOf(sq({0: 'k', 7: 'r', 63: 'K', 61: 'P'})) === 'k6r/8/8/8/8/8/8/5P1K');
    const pr = V.squareProbs([0, 0, 1000, ...Array(11).fill(0), 5], 2);
    ok('G6: vision: squareProbs is a stable softmax over the 13 logits from `base` (no NaN on a huge logit)',
       pr.length === 13 && Math.abs(pr.reduce((a, b) => a + b, 0) - 1) < 1e-12 && pr[0] === 1 && pr.every(x => Number.isFinite(x)), pr.slice(0, 3));
    ok('G6: vision: uriHash carries the length, so two strings with the same samples but a different length differ',
       V.uriHash('abc').endsWith(':3') && V.uriHash('a'.repeat(65)) !== V.uriHash('a'.repeat(66)) && V.uriHash('xyz') === V.uriHash('xyz'));
    for (let i = 0; i < V.BOX_CACHE_MAX + 1; i++) V.boxCacheSet(V.boxKey(String(i), 10, 20), {i});
    ok('G6: vision: the box cache is keyed client|w|h ("anon" with no client) and evicts the oldest past BOX_CACHE_MAX',
       V.boxKey(undefined, 10, 20) === 'anon|10|20' && V.boxCache.size === V.BOX_CACHE_MAX && !V.boxCache.has('0|10|20') && V.boxCache.has(`${V.BOX_CACHE_MAX}|10|20`));
    ok('G6: vision: a stale read is fewer than two pieces or an unresolved king rule; a full board with a pawn rule open is not stale',
       V.staleRead({placement: 'k7/8/8/8/8/8/8/8'}) && V.staleRead({placement: START, unresolved: ['no white king']})
       && !V.staleRead({placement: START, unresolved: ['white pawn on the back rank']}) && !V.staleRead({placement: START}) && V.pieceCount({placement: START}) === 32);
    const rules = V.placementViolations(sq({0: 'K', 1: 'K', 8: 'P', 63: 'p'})).map(v => `${v.rule}:${v.excess}`);
    ok('G6: vision: placementViolations names each broken rule with how far off legal it is',
       JSON.stringify(rules) === JSON.stringify(['two white kings:1', 'no black king:1', 'black pawn on the back rank:1']), rules);
}
// ==== END EVALS ON ARROWS ARE WHITE'S VIEW ====

// ==== MAIA-2 SCORE IS FROM THE SIDE TO MOVE ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const m2 = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8');
    const go = m2.slice(m2.indexOf('const win = '), m2.indexOf('listen(`bestmove ${scored[0][0]}`)'));
    // UCI score is side-to-move and on_engine_response flips it for Black, so the adapter must not
    ok('Maia-2 emits the value head as it is (side to move): no flip for Black in the adapter',
       go.length > 0 && !/\bblack\b/.test(go) && !/1 - win/.test(m2), go.slice(0, 120));
}

// ==== MAIA-2: A MADE-UP '0 1' COUNTER DOES NOT MAKE A MIDDLEGAME AN OPENING ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const m2 = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8').replace(/^export /gm, '');
    const c = vm.createContext({});
    vm.runInContext(['MAIA2_FIRST_PLY', 'plyOfFen', 'START_ROWS', 'expandRow', 'changedStartSquares', 'openingPly'].map(n => declSrc(m2, n)).join('\n'), c);
    const op = (f) => vm.runInContext(`openingPly(${JSON.stringify(f)})`, c);
    const MID = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2Q1RK1 w - - 0 1';   // a QGD middlegame, screen-read counters
    // a real game at ply 6 and ply 9 with their true counters, and the same boards with '0 1'
    const P6 = 'r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';
    const P9 = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQK2R b KQkq - 0 5';
    ok('MAIA-2 ROUTING: a middlegame carrying a made-up "0 1" counter is past the opening plies, so Maia-2 answers it',
       op(MID) >= vm.runInContext('MAIA2_FIRST_PLY', c), op(MID));
    ok('MAIA-2 ROUTING: real opening plies stay openings, with true or made-up counters (a true counter is never below the board floor)',
       op('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1') === 0 && op(P6) === 6 && op(P9) === 9
       && op(P6.replace(/ \d+ \d+$/, ' 0 1')) < 10 && op(P9.replace(/ \d+ \d+$/, ' 0 1')) < 10, [op(P6), op(P9)]);
    ok('MAIA-2 ROUTING: kingside castling after Nf3 g3 Bg2 changes 5 start squares, and a true counter above that floor is kept',
       vm.runInContext(`changedStartSquares('rnbqkbnr/pppppppp/8/8/8/5NP1/PPPPPPBP/RNBQ1RK1 b kq - 0 1')`, c) === 5
       && op('rnbqkbnr/pppppppp/8/8/8/5NP1/PPPPPPBP/RNBQ1RK1 b kq - 0 4') === 7);
    ok('MAIA-2 ROUTING: a malformed placement falls back to the counter', op('x b - - 0 5') === 9);
}

// ==== MAIA SCORE IS THE POSITION'S, NOT THE RATING GAP ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Stub nets whose value head reads ONLY the rating gap (self minus oppo), as the real ones mostly
    // did at the start position (+273 cp at 1900 v 1500): any gap leaking into the score shows as non-zero.
    const files = 'abcdefgh', all = [];
    for (let a = 0; a < 64; a++) for (let b = 0; b < 64; b++) all.push(files[a % 8] + (a / 8 + 1 | 0) + files[b % 8] + (b / 8 + 1 | 0));
    const calls = [];
    const ort = {Tensor: function (type, data) { this.data = data; }, InferenceSession: {create: async () => ({run: async (f) => {
        const s = Number((f.elo_self || f.self_elo).data[0]), o = Number((f.elo_oppo || f.oppo_elo).data[0]);
        calls.push([s, o]);
        return f.boards ? {logits_maia: {data: new Float32Array(all.length)}, logits_value: {data: [(s - o) / 20]}}
                        : {move_logits: {data: new Float32Array(4352)}, value_logits: {data: [0, 0, (s - o) / 100]}};
    }})}};
    const base = {console: {log() {}}, setTimeout, Promise, TextDecoder, TextEncoder, Float32Array, Float64Array, BigInt64Array, BigInt, performance, ort, readyEnv: async () => {},
        fetchModel: async (dir, file) => new TextEncoder().encode(file.endsWith('.json') ? JSON.stringify({moves: all, elo_dict: {}}) : 'x')};
    const strip = (f) => fs.readFileSync(ROOT + f, 'utf8').replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, '');
    const c3 = vm.createContext({...base}); c3.self = c3;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c3);
    vm.runInContext(strip('/src/offscreen/maia3.js'), c3);
    const c2 = vm.createContext({...base, __imp: async () => ({createMaia3Engine: vm.runInContext('createMaia3Engine', c3)})}); c2.self = c2;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c2);
    vm.runInContext(strip('/src/offscreen/maia2.js').replace("import('/src/offscreen/maia3.js')", '__imp()'), c2);
    const heard = [];
    const eng = await vm.runInContext('createMaia2Engine', c2)((l) => heard.push(l), 1900, 1500);
    const ask = async (fen) => {
        heard.length = 0; eng.uci(`position fen ${fen}`); eng.uci('go');
        for (let t = 0; t < 100 && !heard.some(l => /^bestmove/.test(l)); t++) await new Promise(r => setTimeout(r, 20));
        return Number((/score cp (-?\d+)/.exec(heard.find(l => /score cp/.test(l)) || '') || [])[1]);
    };
    const opening = await ask('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');         // Maia-3's ply
    const middle = await ask('r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2Q1RK1 w - - 0 10');  // Maia-2's
    ok('MAIA SCORE: at 1900 v 1500 neither net scores the rating gap (start position via Maia-3, a middlegame via Maia-2)',
       opening === 0 && middle === 0, {opening, middle});
    ok('MAIA SCORE: the move passes still run at the real pair of ratings, 1900 v 1500',
       calls.some(([s, o]) => s === 1900 && o === 1500) && calls.some(([s, o]) => s === eloBucketOf(c2, 1900) && o === eloBucketOf(c2, 1500)), calls);
    function eloBucketOf(ctx, v) { return vm.runInContext(`eloBucket(${v})`, ctx); }
})().catch(e => { fails++; console.log('FAIL MAIA SCORE checks threw: ' + (e && e.stack || e)); });

// ==== A SYSTEM SLEEP DOES NOT READ AS EVERY PANEL GOING SILENT ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock. A suspend is the wall clock jumping while no timer
    // runs; at wake the 20 s sweep fires before the client's next ping.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    let now = 1e6, listener; const timers = [], out = [], uci = [];
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
    const sleepFor = (ms) => { now += ms; for (const t of timers) t.at += ms; };   // timers pause, Date.now() does not
    const c = {console: {log() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() {}},
        __imp: async () => ({default: () => new Promise(r => mk(() => r({uci(l) { uci.push(l); }, getRecommendedNnue: () => null, setNnueBuffer() {}}), 5, 0))}),
        chrome: {runtime: {sendMessage: (m) => out.push(m), onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {});
    const has = (id) => vm.runInContext(`Object.keys(clients).includes(${JSON.stringify(id)})`, c);
    msg('rv-0', {cmd: 'init', engine: 'stockfish-11-hce', variant: 'chess'});
    await advance(30);
    msg('rv-0', {cmd: 'uci', line: 'go depth 20'});
    await advance(5000);
    sleepFor(6 * 60000);                     // the lid closed for 6 minutes mid-search
    await advance(16000);                    // the sweep fires at wake, before the next ping
    ok('SLEEP: a 6 min suspend keeps the engine and its running search (no stop, no dispose)',
       has('rv-0') && !uci.includes('stop'), {has: has('rv-0'), uci});
    sleepFor(2 * 60000);
    await advance(16000);
    ok('SLEEP: a 2 min suspend does not stop the search either', !uci.includes('stop'), uci);
    await advance(90000);                    // awake now, and the client really went silent
    ok('SLEEP: ...a client silent past the lease while awake is still stopped', uci.includes('stop'), uci);
    await advance(300000);
    ok('SLEEP: ...and disposed once silent 5 min', !has('rv-0'));
})().catch(e => { fails++; console.log('FAIL SLEEP checks threw: ' + (e && e.stack || e)); });

// ==== A HOLD FROM THE WORKER PUSHES THE IDLE CLOSE BACK ====
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The whole offscreen host on a simulated clock, no client: it arms its 30 s close at load. The worker
    // checks it exists 10 ms before that and asks it to hold; the client's init would land a few ms later.
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    let now = 0, listener, closedAt = null; const timers = [], answers = [];
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; await tick(); };
    const c = {console: {log() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() { if (closedAt === null) closedAt = now; }},
        chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    await advance(29990);
    listener({offscreenHold: true}, {}, (r) => answers.push(r));
    await advance(50);
    ok('OFFSCREEN-HOLD: a hold 10 ms before the idle close answers and keeps the document open',
       closedAt === null && answers.length === 1 && answers[0].held === true, {closedAt, answers});
    await advance(30000);
    ok('OFFSCREEN-HOLD: ...and with no client after it, the document still closes 30 s after the hold',
       closedAt !== null && closedAt >= 59990 && closedAt <= 60000, closedAt);
})().catch(e => { fails++; console.log('FAIL OFFSCREEN-HOLD checks threw: ' + (e && e.stack || e)); });
// ---- RESPAWN-QUEUE-1: a respawn after a failed load keeps the lines queued during the backoff ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/await import\(/g, 'await __imp(');
    let now = 1e6; const timers = [];
    const tick = () => new Promise(r => setImmediate(r));
    const mk = (fn, ms, iv) => { const t = {at: now + ms, fn, iv}; timers.push(t); return t; };
    const advance = async (ms) => { await tick(); const end = now + ms;
        for (;;) { timers.sort((a, b) => a.at - b.at); const t = timers[0]; if (!t || t.at > end) break;
            now = t.at; if (t.iv) t.at += t.iv; else timers.shift(); t.fn(); await tick(); } now = end; };
    let listener, inits = 0; const got = [];
    const c = {console: {log() {}, warn() {}, error() {}}, Date: {now: () => now},
        setTimeout: (f, ms) => mk(f, ms, 0), setInterval: (f, ms) => mk(f, ms, ms),
        clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        window: {close() {}},
        __imp: async () => ({default: async () => { inits++; if (inits === 1) throw new Error('net fetch failed (offline)');
            const n = inits; return {uci: (l) => got.push([n, l]), getRecommendedNnue: () => null, setNnueBuffer() {}}; }}),
        chrome: {runtime: {sendMessage: () => {}, onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(c); vm.runInContext(src, c);
    const msg = (id, o) => listener({toOffscreen: true, clientId: id, ...o}, {}, () => {});
    msg('9', {cmd: 'init', engine: 'stockfish-11-hce'}); await advance(10);   // the load fails
    msg('9', {cmd: 'uci', line: 'setoption name MultiPV value 2'});
    msg('9', {cmd: 'uci', line: 'position fen 8/8/8/8/8/8/8/K6k w - - 0 1'});
    msg('9', {cmd: 'uci', line: 'go movetime 300'});                       // inside the backoff: queued
    await advance(31000);
    msg('9', {cmd: 'uci', line: 'isready'});                               // the panel's revive probe respawns it
    await advance(50);
    const lines = got.filter(([n]) => n === 2).map(([, l]) => l);
    ok('RESPAWN-QUEUE-1: the respawned engine gets the position and go queued in the backoff, then the probe (it came back idle)',
       inits === 2 && lines.join('|') === 'setoption name MultiPV value 2|position fen 8/8/8/8/8/8/8/K6k w - - 0 1|go movetime 300|isready', lines);
})().catch(e => { fails++; console.log('FAIL RESPAWN-QUEUE-1 threw: ' + (e && e.stack || e)); });
