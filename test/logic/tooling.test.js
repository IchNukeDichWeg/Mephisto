// Logic checks: release tools, docs and the manifest.
// Run alone with: node test/logic/tooling.test.js
const {fs, vm, ROOT, eq, suiteSource, declSrc, panelFiles, panelSource} = require('./harness');
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the move classifier is injected into the page and Read from Screen captures the tab: both need host access to the page itself,
    // which lichess never had (Refute + class badges dead there) and captureVisibleTab only accepts as <all_urls> or a fresh toolbar click
    const man = JSON.parse(fs.readFileSync(ROOT + '/manifest.json', 'utf8'));
    ok('host access covers every page the content script already runs on (<all_urls>), so injection and screen capture need no toolbar click',
       man.host_permissions.includes('<all_urls>') && man.content_scripts[0].matches.includes('<all_urls>')); }
// ---- PAGE-1/SYS-2: the puzzle probe exists only while Puzzle Capture is on ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const man = JSON.parse(fs.readFileSync(ROOT + '/manifest.json', 'utf8'));
    ok('no static entry', !JSON.stringify(man.content_scripts).includes('puz-probe') && man.permissions.includes('scripting'));
    const src = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const body = ['storedJson', 'PUZ_PROBE_ID', 'PUZZLE_ROUTES', 'PUZ_PROBE_MATCHES', 'PUZZLE_PAGE_URL', 'puzProbeChain', 'syncPuzProbe'].map(n => declSrc(src, n)).join('\n');
    const world = (stored, registered) => {
        const log = []; let M = [];
        const chrome = {storage: {local: {get: async () => stored}}, scripting: {
            getRegisteredContentScripts: async () => registered ? [{id: 'pz', matches: M}] : [],
            registerContentScripts: async (l) => { log.push(['reg', l[0]]); },
            updateContentScripts: async (l) => { log.push(['update', l[0]]); },
            unregisterContentScripts: async () => { log.push(['unreg']); }}};
        const r = vm.runInNewContext(body + '; ({sync: syncPuzProbe, M: PUZ_PROBE_MATCHES})', {chrome, console, Promise});
        M = r.M;
        return {log, sync: r.sync};
    };
    (async () => {
        let w = world({}, false); await w.sync();
        ok('never enabled: nothing registers', w.log.length === 0, w.log);
        w = world({puzzle_capture: 'false'}, true); await w.sync();
        ok('switched off: unregisters', w.log.length === 1 && w.log[0][0] === 'unreg', w.log);
        w = world({puzzle_capture: 'true'}, false); await w.sync();
        ok('switched on: MAIN world at document_start on the two sites\' puzzle routes, never a whole site',
           w.log.length === 1 && w.log[0][1].world === 'MAIN' && w.log[0][1].runAt === 'document_start'
           && w.log[0][1].js[0] === 'src/scripts/puz-probe.js' && w.log[0][1].matches.length > 0
           && w.log[0][1].matches.every(m => !/\.(org|com)\/\*$/.test(m)), w.log);
        w = world({puzzle_capture: 'true'}, true); await w.sync();
        ok('already right: nothing to do', w.log.length === 0, w.log);
    })().catch(e => ok('syncPuzProbe ran', false, String(e)));
    ok('the worker reconciles at start, on install and on the setting',
       /\nsyncPuzProbe\(\);\nchrome\.runtime\.onInstalled\.addListener\(\(\) => \{ syncPuzProbe\(\); \}\);/.test(src)
       && /changes\.puzzle_capture\) syncPuzProbe\(\)/.test(src));
    const fails14 = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => {
        const d = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'));
        return !d['set.tip.puzzle_solution_source'] || ('set.tip.puzzle_capture' in d) || ('set.tip.puzzle_capture_cdp' in d); });
    ok('the Solution source tip is present in all 14 locales; the two per-switch tips are gone', fails14.length === 0, fails14);
}
// ---- DIRECT-4: the Direct Moves probe exists only while Direct Moves is on ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const man = JSON.parse(fs.readFileSync(ROOT + '/manifest.json', 'utf8'));
    ok('DIRECT-4: no static entry for mv-probe.js', !JSON.stringify(man).includes('mv-probe'));
    const src = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const body = ['storedJson', 'MV_PROBE_ID', 'MV_PROBE_MATCHES', 'mvProbeChain', 'syncMvProbe'].map(n => declSrc(src, n)).join('\n');
    const world = (stored, registered) => {
        const log = [];
        const chrome = {storage: {local: {get: async () => stored}}, scripting: {
            getRegisteredContentScripts: async (q) => (registered && q.ids[0] === 'mv') ? [{id: 'mv', matches: registered}] : [],
            registerContentScripts: async (l) => { log.push(['reg', l[0]]); },
            updateContentScripts: async (l) => { log.push(['update', l[0]]); },
            unregisterContentScripts: async (q) => { log.push(['unreg', q.ids]); }}};
        return {log, sync: vm.runInNewContext(body + '; syncMvProbe', {chrome, console, Promise})};
    };
    (async () => {
        let w = world({}, false); await w.sync();
        ok('DIRECT-4: never enabled: nothing registers', w.log.length === 0, w.log);
        w = world({direct_moves: 'true'}, false); await w.sync();
        ok('DIRECT-4: on: MAIN world at document_start on lichess and chess.com',
           w.log.length === 1 && w.log[0][1].world === 'MAIN' && w.log[0][1].runAt === 'document_start'
           && w.log[0][1].js[0] === 'src/scripts/mv-probe.js'
           && ['*://lichess.org/*', '*://www.chess.com/*'].every(m => w.log[0][1].matches.includes(m)), w.log);
        const M = vm.runInNewContext(declSrc(src, 'MV_PROBE_MATCHES') + '; MV_PROBE_MATCHES');
        w = world({direct_moves: 'true'}, [...M]); await w.sync();
        ok('DIRECT-4: already right: nothing to do', w.log.length === 0, w.log);
        w = world({direct_moves: 'true'}, ['*://lichess.org/*']); await w.sync();
        ok('DIRECT-4: an older match list is updated in place', w.log.length === 1 && w.log[0][0] === 'update', w.log);
        w = world({direct_moves: 'false'}, ['*://lichess.org/*']); await w.sync();
        ok('DIRECT-4: switched off: unregisters its own id only', w.log.length === 1 && w.log[0][0] === 'unreg'
           && JSON.stringify(w.log[0][1]) === '["mv"]', w.log);
    })().catch(e => ok('DIRECT-4: syncMvProbe ran', false, String(e)));
    ok('DIRECT-4: the worker reconciles at start, on install and on the setting',
       /\nsyncMvProbe\(\);\nchrome\.runtime\.onInstalled\.addListener\(\(\) => \{ syncMvProbe\(\); \}\);/.test(src)
       && /changes\.direct_moves\) syncMvProbe\(\)/.test(src));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const missing = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => {
        const d = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'));
        return !d['set.direct_moves'] || !d['set.tip.direct_moves']; });
    ok('DIRECT-4: the setting and its tip are in all 14 locales', missing.length === 0, missing);
    ok('DIRECT-4: the tip says it is off by default, visible to the site and not used in chess.com live games',
       /Off by default/.test(en['set.tip.direct_moves']) && /can see it/.test(en['set.tip.direct_moves'])
       && /not in live games/.test(en['set.tip.direct_moves']));
}
// ---- NATIVE-1: the suite reports its verdict ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const self = suiteSource(__filename);
    ok('NATIVE-1: the suite sets a non-zero exit code and prints a summary when anything failed',
       /process\.on\('beforeExit', \(\) => \{[\s\S]{0,120}?FAILED[\s\S]{0,80}?process\.exitCode = fails \? 1 : 0;/.test(self));
}
// ---- a block that never finishes fails its shard, whatever way it is written (audit 3.1.347) ----
// Its checks after the endless wait print nothing, so the missing lines alone show nowhere.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path'), dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mephisto-open-'));
    const run = (name, body) => {
        const file = path.join(dir, name + '.test.js');
        fs.writeFileSync(file, `const {eq} = require(${JSON.stringify(path.join(ROOT, 'test', 'logic', 'harness.js'))});\n${body}`);
        return new Promise(res => require('child_process').execFile(process.execPath, [file], {encoding: 'utf8', timeout: 300000},
            (e, stdout, stderr) => res({code: e ? e.code : 0, lines: stdout.trim().split('\n'), stderr})));
    };
    try {
        const never = 'await new Promise(() => {});';
        const shapes = {
            plain: `// ---- the wait ----\n(async () => {\n    eq('before', 1, 1);\n    ${never}\n    eq('after', 1, 1);\n})();`,
            caught: `// ---- the wait ----\n(async () => {\n    ${never}\n})().catch(e => { fails++; });`,
            nested: `// ---- the wait ----\n{\n    (async () => { ${never} })();\n}`,
            named: `// ---- the wait ----\nconst go = async () => { ${never} };\ngo().then(() => eq('after', 1, 1));`,
            looped: `// ---- the wait ----\n[1].forEach(async () => { ${never} });`,
            'then-looped': `// ---- the wait ----\n[1].forEach(() => new Promise(() => {}).then(() => eq('after', 1, 1)));`,
            helper: `// ---- the wait ----\nconst run = (f) => f();\nrun(async () => { ${never} });`,
            chained: `// ---- the wait ----\nPromise.resolve()\n    .then(() => new Promise(() => {}));`,
        };
        const at = {plain: 3, caught: 3, nested: 4, named: 4, looped: 3, 'then-looped': 3, helper: 4, chained: 4};
        for (const [name, body] of Object.entries(shapes)) {
            const r = await run(name, body);
            ok(`a block that never finishes (${name}) is one failure with its file, line and heading`, r.code === 1 && r.lines.at(-1) === '1 FAILED'
               && r.lines.filter(l => l.startsWith('FAIL')).length === 1
               && r.lines.some(l => l.startsWith(`FAIL the block at ${name}.test.js:${at[name]} did not finish`)) && r.lines.includes('       under "the wait"'), r);
        }
        const fine = await run('fine', `(async () => {\n    const silent = async () => { ${never} };\n    silent();\n    const settle = (p) => p.then(() => {});\n    settle(new Promise(() => {}));\n    await 1;\n    eq('end', 1, 1);\n})().catch(() => {});\nnew Promise(() => {});`);
        ok('...a stand-in left silent on purpose inside a block that ends is no failure', fine.code === 0 && fine.lines.join() === 'ok   end,all passed', fine);
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
})().catch(e => { fails++; console.log('FAIL the open-block checks threw: ' + (e && e.stack || e)); });
// ---- declSrc finds a declaration once per source text, and says the same the second time (audit 3.1.347) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = `// a text of this check's own\nfunction one(a,\n    b) {\n    return \`}\n}\`;\n}\nconst two = 1\n    + 2;\nclass Three {\n}\nasync function twice() {}\nlet twice = 2;\n`;
    const Script = vm.Script, depth = Error.stackTraceLimit;
    let parses = 0;
    vm.Script = class extends Script { constructor(...a) { parses++; super(...a); } };
    const cut = (text, name) => { const n = parses; let got; try { got = declSrc(text, name); } catch (e) { got = e.message; } return [got, parses - n]; };
    let first, again, other;
    try {
        first = ['one', 'two', 'Three', 'twice', 'none'].map(n => cut(src, n));
        again = ['one', 'two', 'Three', 'twice', 'none'].map(n => cut(src, n));
        other = cut(src.replace('return', 'throw'), 'one');
    } finally { vm.Script = Script; }
    ok('declSrc: the shortest whole declaration, over a template literal and an operator line; an unknown or doubled name is an error',
       JSON.stringify(first.map(r => r[0])) === JSON.stringify(['function one(a,\n    b) {\n    return `}\n}`;\n}', 'const two = 1\n    + 2;', 'class Three {\n}',
           'declSrc: twice is declared 2 times', 'declSrc: none is declared 0 times']), first);
    ok('declSrc: asked again it answers the same and parses nothing', JSON.stringify(again.map(r => r[0])) === JSON.stringify(first.map(r => r[0]))
       && first[0][1] > 1 && again.every(r => r[1] === 0), [first.map(r => r[1]), again.map(r => r[1])]);
    ok('declSrc: a changed text is read afresh, and stack traces keep their depth', /throw `/.test(other[0]) && other[1] > 0 && Error.stackTraceLimit === depth, [other, Error.stackTraceLimit]);
}
// ---- a busy machine does not fail the suite: the limits only end a hang (audit 3.1.347) ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const {CHILD_LIMIT_MS} = require('./harness'), cp = require('child_process');
    const slow = ['-e', 'setTimeout(() => console.log("done"), 300)'], opts = {encoding: 'utf8', timeout: 20};
    const out = [await new Promise(res => cp.execFile(process.execPath, slow, opts, (e, stdout) => res(stdout))), cp.spawnSync(process.execPath, slow, opts).stdout];
    ok('a child process that outlives a check\'s short limit is still read to its end', out.join() === 'done\n,done\n', out);
    const shard = +(/^const SHARD_LIMIT_S = (\d+);/m.exec(fs.readFileSync(ROOT + '/test_popup_logic.js', 'utf8')) || [])[1];
    ok('the runner gives a shard longer than any one child process may take', shard * 1000 >= 2 * CHILD_LIMIT_MS && CHILD_LIMIT_MS >= 300000, [shard, CHILD_LIMIT_MS]);
})().catch(e => { fails++; console.log('FAIL the limit checks threw: ' + (e && e.stack || e)); });
// ---- every name the source uses is declared somewhere it can see (audit 3.1.347, test/undeclared.js) ----
// Planted in every kind of place a file runs in, so the scan is known to see each of them.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // [what, file, the function the line goes into (its first line), the line, what must be reported; null = nothing]
    const PLANTS = [
        ['an undeclared call in a settings page', 'src/options/pages/settings/general/general.js', 'function groupDigits(n) {', 'planted(1);', 'planted (options.html)'],
        ['...an assignment is no declaration', 'src/options/pages/review/review.js', 'function cfg(key) {', 'planted = key;', 'planted (options.html)'],
        ['...in a script the options pages share', 'src/options/util/engines.js', 'function makeEngine(id, opts, clientId) {', 'planted(id);', 'planted (options.html)'],
        ['...in the panel', 'src/popup/popup.js', 'function health_state() {', 'planted();', 'planted (content script)'],
        ['...in a part of the panel', 'src/popup/playstyle.js', 'self.MephistoParts.playstyle = function (popup) {', 'const f = () => planted;', 'planted (content script)'],
        ['...in the content script', 'src/scripts/content-script.js', 'function scrapeStorming() {', 'planted();', 'planted (content script)'],
        ['...in the offscreen page', 'src/offscreen/offscreen.js', null, 'const f = () => planted();', 'planted (offscreen.html)'],
        ['...in a module the offscreen page imports late', 'src/offscreen/maia3.js', null, 'export const f = () => planted();', 'planted (offscreen.html)'],
        ['a page API in the service worker', 'src/scripts/background-script.js', 'function mark(what, at = Date.now()) {', 'document.title = what;', 'document (service worker)'],
        ['a worker name in a function sent to the page', 'src/scripts/background-script.js', 'func: (req) => {', 'mark(req);', 'mark (sent to the page)'],
        ['...also as a named arrow function', 'src/scripts/background-script.js', null, "const planted = () => mark(document.title); chrome.scripting.executeScript({target: {}, func: planted});", 'mark (sent to the content script)'],
        ['...and from another file than the worker', 'src/popup/popup.js', 'function health_state() {', "chrome.scripting.executeScript({target: {}, world: 'MAIN', func: () => last_eval});", 'last_eval (sent to the page)'],
        ['chrome in a script of the page\'s own world', 'src/scripts/mv-probe.js', null, 'const f = () => chrome.runtime;', 'chrome (page world)'],
        ['chrome in the sandboxed page', 'src/options/ee-sandbox.js', null, 'const f = () => chrome.runtime;', 'chrome (ee-sandbox.html)'],
        ['an import the other file does not export', 'src/options/pages/about/about.js', null, 'import {planted} from "../../util/limits.js";', 'planted (not exported by src/options/util/limits.js)'],
        ['an everyday window name', 'src/popup/popup.js', 'function health_state() {', 'log(name);', 'name (content script)'],
        ['a name asked for with typeof first is fine', 'src/popup/popup.js', 'function health_state() {', "if (typeof planted === 'function') planted();", null],
        ['...parameters, patterns, var and catch are declarations', 'src/popup/popup.js', 'function health_state() {',
            'for (const {a, b: [c = a]} of []) try { v = c; } catch (e) { var v = e; } l: for (;;) break l; ((x, ...y) => ({x, y, z: 1}).z)();', null],
        ['a file nothing loads', 'src/popup/planted.js', null, '', '- (no page, worker or content script known here loads this file)'],
    ];
    const script = `
        const {scan, tree, parser} = require(${JSON.stringify(ROOT + '/test/undeclared.js')}), acorn = parser(), t = tree();
        const out = [scan(acorn, t)];
        for (const [, file, into, line] of ${JSON.stringify(PLANTS)}) {
            const isNew = !t.files.includes(file), lines = isNew ? [] : t.read(file).split('\\n');
            const at = into === null ? 0 : lines.findIndex(l => l.includes(into)) + 1;
            if (into !== null && !at) throw new Error(file + ' has no line with ' + into);
            lines.splice(at, 0, line);
            out.push({line: at + 1, found: scan(acorn, {files: isNew ? [...t.files, file] : t.files, read: f => f === file ? lines.join('\\n') : t.read(f)})});
        }
        console.log(JSON.stringify(out));`;
    const r = await new Promise(res => require('child_process').execFile(process.execPath, ['--expose-internals', '-e', script], {encoding: 'utf8', timeout: 300000, maxBuffer: 1e8},
        (e, stdout, stderr) => res({code: e ? e.code : 0, stdout, stderr})));
    let out = null; try { out = JSON.parse(r.stdout); } catch { /* reported below */ }
    ok('UNDECLARED: the scan ran', out, r.stderr.slice(-600));
    if (!out) return;
    ok('UNDECLARED: every name in src/ is declared in every place its file is loaded (a browser API used for the first time goes into the lists of test/undeclared.js)', out[0].length === 0, out[0]);
    PLANTS.forEach(([what, file, , , want], i) => {
        const {line, found} = out[i + 1], fresh = found.filter(f => !out[0].includes(f));
        ok(`UNDECLARED: planted, ${what}`, want === null ? fresh.length === 0 : fresh.includes(`${file}:${line} ${want}`), fresh.slice(0, 5));
    });
})().catch(e => { fails++; console.log('FAIL UNDECLARED checks threw: ' + (e && e.stack || e)); });
// ---- NATIVE-6 (audit 3.1.329): the Windows recipe gives the native Fairy its nets ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const readme = fs.readFileSync(ROOT + '/README.md', 'utf8');
    const win = readme.slice(readme.indexOf('**Windows** - native messaging'), readme.indexOf('The installer registers the host for every'));
    ok('NATIVE-6: the Windows recipe runs fetch-fairy-nets.py and names the folder in fairy-native.nnue-dir, the file the host reads',
       /fetch-fairy-nets\.py src\\offscreen\\engine-assets\.json/.test(win) && /fairy-native\.nnue-dir/.test(win)
       && /_read_sibling\(f'\{_SLUG\}\.nnue-dir'\)/.test(fs.readFileSync(ROOT + '/native-host/uci-native-host.py', 'utf8')));
    const f = fs.readFileSync(ROOT + '/native-host/fetch-fairy-nets.py', 'utf8');
    ok('...the fetcher creates a missing folder and refuses the extension\'s own net folder (it would prune the WASM Fairy\'s nets)',
       /os\.makedirs\(dest, exist_ok=True\)/.test(f) && /os\.path\.samefile\(dest, own\)[\s\S]{0,200}?return 1/.test(f)
       && f.indexOf('os.makedirs(dest, exist_ok=True)') < f.indexOf('os.listdir(dest)'));
}
// ---- audit 3.1.330 BOUNDARY-5: an assets release is never published as the repository's "Latest" ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rd = fs.readFileSync(ROOT + '/tools/release/README.md', 'utf8'), bm = fs.readFileSync(ROOT + '/tools/release/build-engines-manifest.mjs', 'utf8');
    const creates = rd.split('\n').filter(l => /gh release create (engines|models)-v/.test(l));
    ok('BOUNDARY-5: every documented assets-release command passes --latest=false', creates.length >= 1 && creates.every(l => /--latest=false/.test(l)), creates);
    ok('BOUNDARY-5: ...and so does the command the manifest builder prints', /console\.log\(`  gh release create \$\{o\.tag\}[^`]*--latest=false/.test(bm));
    ok('BOUNDARY-5: --check (the release-zips gate) stops when Latest is not a version tag',
       /releases\/latest`/.test(bm) && /if \(latest !== null && !\/\^v\\d\+\(\\\.\\d\+\)\*\$\/\.test\(latest\)\) \{[\s\S]{0,300}process\.exit\(1\)/.test(bm));
}
// ---- NATIVEB-6 (audit 3.1.330): no release is cut by the pre-3.1.316 builder that skipped every gate ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rz = fs.readFileSync(ROOT + '/tools/release/release-zips.sh', 'utf8');
    ok('NATIVEB-6: tools/release/release-zips.sh no longer calls itself a PROPOSED replacement', !/PROPOSED/.test(rz.split('\n').slice(0, 5).join('\n')));
    const old = ROOT + '/release-zips.sh';
    if (!fs.existsSync(old)) console.log('ok   NATIVEB-6: no repo-root release-zips.sh here');
    else {
        const sh = fs.readFileSync(old, 'utf8');
        ok('NATIVEB-6: the repo-root release-zips.sh only forwards to the gated builder, it archives nothing itself',
           /^exec "\$\(dirname "\$0"\)\/tools\/release\/release-zips\.sh" "\$@"$/m.test(sh) && !/git archive/.test(sh));
    }
}
// ---- NATIVEB-3 (audit 3.1.330): the README says where the public installers look for Tetrarch: beside the Mephisto folder ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const readme = fs.readFileSync(ROOT + '/README.md', 'utf8'), ps1 = fs.readFileSync(ROOT + '/native-host/install-tetrarch.ps1', 'utf8');
    // install-tetrarch.ps1: $src is native-host/, its parent the Mephisto folder, and ITS parent holds Tetrarch
    ok('NATIVEB-3: install-tetrarch.ps1 looks in the Mephisto folder\'s own parent folder',
       /\$Tetrarch = Join-Path \(Split-Path -Parent \(Split-Path -Parent \$src\)\) 'Tetrarch'/.test(ps1));
    ok('...and the README and the installer header say "beside the Mephisto folder", not "beside Mephisto\'s parent folder"',
       !/beside Mephisto's parent folder/.test(readme) && (readme.match(/beside the Mephisto folder \(in the same parent folder\)/g) || []).length === 2
       && !/beside this repo's parent folder/.test(ps1) && /beside the Mephisto folder \(in the same parent\s+folder\)/.test(ps1));
}
// ---- the README names settings by the labels the pages show ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const labels = new Set(Object.values(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'))));
    const named = [...fs.readFileSync(ROOT + '/README.md', 'utf8').replace(/\s+/g, ' ').matchAll(/Settings → ([^|.,;:)*]+)/g)]
        .flatMap(m => m[1].split('→').map(x => x.trim()));
    const wrong = named.filter(x => !labels.has(x));
    ok('README-LABELS: every "Settings → X" in the README is a label of the English pages', named.length > 10 && wrong.length === 0, [named.length, wrong]);
}
// ---- the 14 language files, the html and the calls in src fit together (node tools/i18n.mjs check) ----
// This covers presence, {names}, html tags, order, the English at the call and unused keys for every text, so
// a new text needs no check of its own. What a translation MEANS is still for a check beside its feature.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    (async () => {
        const {check, problems, fillHtml, add, rename} = await import('file://' + ROOT + '/tools/i18n.mjs');
        const real = check();
        ok('I18N: every text is in all 14 languages with the same {names} and tags, is used, and its English stands in src as in en.json', real.length === 0, real.slice(0, 20));

        // a small tree of its own: every fault is planted once and found by name
        const en = {'panel.a': 'Depth {n}', 'panel.b': 'Bold <b>x</b>', 'panel.tip.c': 'Read & "go"'};
        const families = ['hk.', 'set.verdict.', 'rv.class.', 'rv.phase.', 'panel.live.', 'panel.why.', 'panel.msg.variant_reason.'].map(f => `'${f}' + x;`).join('\n');
        const js = families + "\nt('panel.a', 'Depth ' + '{n}', {n}); const T = {top: ['panel.a', 'Depth {n}'], b: 'panel.b', 'other name': 1};";
        const page = '<p data-i18n-html="panel.b">Bold <b>x</b></p> <i data-i18n="panel.a" class="k"> Depth {n}\n </i><a data-i18n-tip="panel.tip.c" data-tooltip="Read &amp; &quot;go&quot;"></a>';
        const found = (de, code = js, html = page) => problems({en, de}, {'/a.js': code, '/a.html': html}).join('; ');
        const without = (k) => Object.fromEntries(Object.entries(en).filter(([x]) => x !== k));
        const planted = {
            'nothing': found(en),
            'a lost key': found(without('panel.a')),
            'an empty text': found({...en, 'panel.a': ' '}),
            'a lost {name}': found({...en, 'panel.a': 'Tiefe'}),
            'a lost tag': found({...en, 'panel.b': 'Fett <b>x'}),
            'a key too many': found({...en, 'panel.z': 'x'}),
            'another order': found({...without('panel.a'), 'panel.a': 'Tiefe {n}'}),
            'other English at a call': found(en, js.replace("'{n}', {n}", "'{m}', {n}")),
            'other English in a table': found(en, js.replace("['panel.a', 'Depth {n}']", "['panel.a', 'Deep {n}']")),
            'an unknown key at a call': found(en, js + " t('panel.nope')"),
            'an unknown key in the html': found(en, js, page + '<b data-i18n="panel.nope">x</b>'),
            'other English in the html': found(en, js, page.replace(' Depth', ' Deep')),
            'another tooltip': found(en, js, page.replace('Read', 'Write')),
            'other html': found(en, js, page.replace('Bold', 'Fat')),
            'an unused key': found(en, js, page.replace(/<a .*/, '')),
            'a family nothing builds': found(en, js.replace("'hk.' + x;", '')),
        };
        eq('I18N: ...and each planted fault is found', planted, {
            'nothing': '',
            'a lost key': 'de.json: panel.a is missing',
            'an empty text': 'de.json: panel.a is missing',
            'a lost {name}': 'de.json: panel.a has other {names} than en.json',
            'a lost tag': 'de.json: panel.b has other html tags than en.json',
            'a key too many': 'de.json: panel.z is not in en.json',
            'another order': 'de.json: the keys are not in the order of en.json',
            'other English at a call': "/a.js: the English of panel.a is not en.json's",
            'other English in a table': "/a.js: the English of panel.a is not en.json's",
            'an unknown key at a call': '/a.js: panel.nope is not in en.json',
            'an unknown key in the html': '/a.html: panel.nope is not in en.json',
            'other English in the html': "/a.html: the English of panel.a is not en.json's",
            'another tooltip': "/a.html: the English of panel.tip.c is not en.json's",
            'other html': "/a.html: the English of panel.b is not en.json's",
            'an unused key': 'en.json: nothing in src uses panel.tip.c',
            'a family nothing builds': 'tools/i18n.mjs: src no longer builds keys from hk.',
        });

        const stale = page.replace('Depth {n}', 'Old').replace(/ data-tooltip="[^"]*"/, '').replace('Bold <b>x</b>', 'Old <p>1</p> text');
        const filled = fillHtml(stale, en);
        ok('I18N: `html` writes the English of en.json into text, tooltip and html, and leaves a page that fits alone',
           found(en, js, filled) === '' && filled.includes('class="k"> Depth {n}\n </i>') && fillHtml(page, en) === page, filled);
        const icon = '<a data-i18n="panel.a"><i></i> Old</a>';
        ok('...words behind an icon are reported, not written twice', fillHtml(icon, en) === icon && /panel\.a/.test(found(en, js, page + icon)));

        const tables = {en, de: {...en, 'panel.a': 'Tiefe {n}'}};
        const keysOf = (t) => [Object.keys(t.en).join(), Object.keys(t.de).join()];
        const refused = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
        eq('I18N: `add` puts a key behind its family in every file, or gives an old key its new text', [
            keysOf(add(tables, {'panel.d': {en: 'D', de: 'D'}, 'new.e': {en: 'E', de: 'E'}, 'panel.tip.f': {en: 'F', de: 'F'}})),
            add(tables, {'panel.a': {en: '{n} deep', de: '{n} tief'}}).de['panel.a']],
        [Array(2).fill('panel.a,panel.b,panel.d,panel.tip.c,panel.tip.f,new.e'), '{n} tief']);
        eq('...and refuses one with a language or a {name} missing, or a language nobody ships', [
            refused(() => add(tables, {'x.y': {en: 'X'}})), refused(() => add(tables, {'x.y': {en: '{n}', de: 'n'}})), refused(() => add(tables, {'x.y': {en: 'X', de: 'X', xx: 'X'}}))],
        ['de.json: x.y is missing', 'de.json: x.y has other {names} than en.json', 'x.y: no language "xx"']);
        eq('I18N: `mv` keeps the place and the texts, `rm` deletes, both refuse a wrong name', [
            keysOf(rename(tables, ['panel.a'], () => 'panel.z')), rename(tables, ['panel.a'], () => 'panel.z').de['panel.z'],
            keysOf(rename(tables, ['panel.a', 'panel.b'], () => null)),
            refused(() => rename(tables, ['panel.a'], () => 'panel.b')), refused(() => rename(tables, ['panel.q'], () => null))],
        [Array(2).fill('panel.z,panel.b,panel.tip.c'), 'Tiefe {n}', Array(2).fill('panel.tip.c'), 'panel.b exists already', 'panel.q is not in en.json']);
    })().catch(e => ok('I18N: the checks run', false, String(e.stack || e)));
}
// ---- audit 3.1.330 follow-up L44: the README's tablebase download line says DTZ needs WDL ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rd = fs.readFileSync(ROOT + '/README.md', 'utf8');
    const line = rd.slice(rd.indexOf('**WDL, DTZ or both**'), rd.indexOf('**WDL, DTZ or both**') + 260);
    ok('L44: the README offers "WDL, DTZ or both" and says DTZ only works beside the WDL files', /DTZ only works beside the WDL files/.test(line), line.slice(0, 200));
}
// ---- audit 3.1.331 RELEASETOOLS-1: an archived entry with its own `---` rule keeps the notes after it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cl = fs.readFileSync(ROOT + '/tools/changelog.mjs', 'utf8'), c = vm.createContext({});
    vm.runInContext(['versionOf', 'byVersionDesc', 'releaseBreaks', 'archiveEntries', 'renderChangelog'].map(n => declSrc(cl, n)).join('\n'), c);
    const entries = vm.runInContext('archiveEntries', c);
    // the shape of 3.1.135 / 3.1.136 in docs/RELEASES-ARCHIVE.md: a rule before the install line, then the next entry
    const arch = '# Archived release notes\n\nintro\n\n---\n\n## Mephisto 3.1.135 — x\n\nnotes\n\n---\n\nUnpacked extension — load it.\n\n'
        + '**Full Changelog**: .../compare/v3.1.134...v3.1.135\n\n---\n\n---\n\n## Second pass: nobody downloaded\n\nRemoved v3.1.135\n\n---\n\n'
        + '## Mephisto 3.1.136 — y\n\nmore\n\n---\n';
    const es = entries(arch), e135 = es.find(e => e.v.join('.') === '3.1.135');
    ok('RELEASETOOLS-1: the text after a rule inside an archived entry stays in that entry (install line and Full Changelog link)',
       !!e135 && /notes/.test(e135.body) && /Unpacked extension/.test(e135.body) && /v3\.1\.134\.\.\.v3\.1\.135/.test(e135.body), e135);
    ok('RELEASETOOLS-1: ...the preamble and the "Second pass" narrative are still dropped, and no entry is added or lost',
       JSON.stringify(es.map(e => e.v.join('.'))) === '["3.1.135","3.1.136"]' && !es.some(e => /intro|Removed v3/.test(e.body)), es);
}
// ---- audit 3.1.331 RELEASETOOLS-2: with no earlier version tag the release script skips the glue diff instead of dying silently ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rz = fs.readFileSync(ROOT + '/tools/release/release-zips.sh', 'utf8');
    const line = rz.split('\n').find(l => /^PREV="\$\(git tag -l/.test(l)) || '';
    // the real PREV line, run under the script's own set -euo pipefail in a scratch repo (async: see NATIVEA-3)
    const run = (cwd, script) => new Promise(res => require('child_process').execFile('/bin/bash', ['-c', script],
        {cwd, encoding: 'utf8', timeout: 300000}, (e, stdout) => res({status: e ? e.code : 0, stdout})));
    const dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'rt2-'));
    try {
        const init = await run(dir, 'git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m t');
        if (init.status !== 0) { console.log('ok   RELEASETOOLS-2: skipped (no git)'); return; }
        const prev = async () => run(dir, `set -euo pipefail; V=3.1.332\n${line}\necho "PREV=[$PREV]"`);
        const none = await prev();
        await run(dir, 'git tag v3.1.332'); const self = await prev();
        await run(dir, 'git tag v3.1.331'); const two = await prev();
        ok('RELEASETOOLS-2: no version tag at all, or only v$V: PREV is empty and the script carries on to its skip',
           none.status === 0 && none.stdout.trim() === 'PREV=[]' && self.status === 0 && self.stdout.trim() === 'PREV=[]', [line, none, self]);
        ok('RELEASETOOLS-2: ...an earlier tag is still found', two.status === 0 && two.stdout.trim() === 'PREV=[v3.1.331]', two);
        ok('RELEASETOOLS-2: ...and the skip is said out loud', /\[ -n "\$PREV" \] \|\| echo "WARNING: no earlier release tag/.test(rz));
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
})().catch(e => { fails++; console.log('FAIL RELEASETOOLS-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 RELEASETOOLS-3: a missing .partN stops the manifest builder with the file and part it lacks ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path');
    // the real builder in --check mode on a scratch root: collect() runs before any network call (async: see NATIVEA-3)
    const build = (root) => new Promise(res => require('child_process').execFile(process.execPath,
        [ROOT + '/tools/release/build-engines-manifest.mjs', '--check', '--root', root], {encoding: 'utf8', timeout: 300000},
        (e, stdout, stderr) => res({status: e ? e.code : 0, stderr})));
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rt3-'));
    try {
        const mk = (name, parts) => { const d = path.join(tmp, name, 'lib/engine/x'); fs.mkdirSync(d, {recursive: true});
            fs.mkdirSync(path.join(tmp, name, 'src/offscreen'), {recursive: true});
            fs.writeFileSync(path.join(tmp, name, 'src/offscreen/engine-assets.json'), '{"files":{}}');
            for (const p of parts) fs.writeFileSync(path.join(d, p), 'x'); return path.join(tmp, name); };
        const mid = await build(mk('mid', ['n.nnue.part0', 'n.nnue.part2'])), first = await build(mk('first', ['m.nnue.part1', 'm.nnue.part2']));
        ok('RELEASETOOLS-3: a hole in the middle of the git split names the file and the missing part',
           mid.status === 1 && /n\.nnue: \.partN files are not contiguous \(no \.part1\)/.test(mid.stderr), mid);
        ok('RELEASETOOLS-3: ...and so does a missing .part0', first.status === 1 && /m\.nnue: \.partN files are not contiguous \(no \.part0\)/.test(first.stderr), first);
    } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
})().catch(e => { fails++; console.log('FAIL RELEASETOOLS-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 RELEASETOOLS-4: the over-2-GiB split is staged by streaming, never one readFileSync of the whole net ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path');
    const bm = fs.readFileSync(ROOT + '/tools/release/build-engines-manifest.mjs', 'utf8');
    const branch = bm.slice(bm.indexOf('if (e.parts) {', bm.indexOf('fs.mkdirSync(o.out')), bm.indexOf('} else if (src.length === 1)')).replace(/\/\/.*$/gm, '');
    // a whole net over 2 GiB cannot go through fs.readFileSync (ERR_FS_FILE_TOO_LARGE); run end to end on a sparse 2.3 GB file
    ok('RELEASETOOLS-4: the split branch reads its sources as streams, not with readFileSync',
       branch.length > 0 && !/readFileSync/.test(branch) && /createReadStream/.test(branch), branch.slice(0, 200));
    // the real builder with the limits shrunk to bytes and the GitHub read stubbed (unpublished tag), on a two-part git split
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rt4-'));
    try {
        const root = path.join(tmp, 'root'), out = path.join(tmp, 'stage'), d = path.join(root, 'lib/engine/x');
        fs.mkdirSync(d, {recursive: true}); fs.mkdirSync(path.join(root, 'src/offscreen'), {recursive: true});
        const bytes = Buffer.from('abcdefghijklmnopqrstuvwxyz0123'); // 30 bytes: git parts of 13 + 17, staged at 8 -> 8/8/8/6
        fs.writeFileSync(path.join(d, 's.nnue.part0'), bytes.subarray(0, 13)); fs.writeFileSync(path.join(d, 's.nnue.part1'), bytes.subarray(13));
        const small = bm.replace(/^#!.*\n/, 'globalThis.fetch = async () => ({status: 404, ok: false});\n')
            .replace(/^const ASSET_LIMIT = .*$/m, 'const ASSET_LIMIT = 10;').replace(/^const PART_BYTES = .*$/m, 'const PART_BYTES = 8;');
        fs.writeFileSync(path.join(tmp, 'bm.mjs'), small);
        const r = await new Promise(res => require('child_process').execFile(process.execPath,
            [path.join(tmp, 'bm.mjs'), '--root', root, '--tag', 'zz-v1', '--out', out], {encoding: 'utf8', timeout: 300000},
            (e, stdout, stderr) => res({status: e ? e.code : 0, stderr})));
        const staged = fs.existsSync(out) ? fs.readdirSync(out).sort() : [];
        const man = JSON.parse(fs.readFileSync(path.join(root, 'src/offscreen/engine-assets.json'), 'utf8')).files['s.nnue'] || {};
        ok('RELEASETOOLS-4: ...the joined bytes come out re-split at PART_BYTES, as many parts as the manifest names',
           r.status === 0 && man.parts === 4 && JSON.stringify(staged) === '["s.nnue.part0","s.nnue.part1","s.nnue.part2","s.nnue.part3"]'
           && Buffer.concat(staged.map(f => fs.readFileSync(path.join(out, f)))).equals(bytes)
           && staged.slice(0, 3).every(f => fs.statSync(path.join(out, f)).size === 8), {r, staged, man});
    } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
})().catch(e => { fails++; console.log('FAIL RELEASETOOLS-4 checks threw: ' + (e && e.stack || e)); });
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The click table is compared against a hand's p50 line, so dwell and hold must be p50s too.
    // Drive the REAL row loop with canned clicks whose hold/dwell are right-skewed like a lognormal.
    const src = fs.readFileSync(ROOT + '/test/cursor-oracle.mjs', 'utf8');
    const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) throw new Error('anchor ' + (a < 0 ? from : to)); return src.slice(a, b); };
    const helpers = ['mean', 'sd', 'median', 'f'].map(n => declSrc(src, n)).join('\n') + '\n';
    const loop = cut('for (const travelMs of [8, 120, 300, 600])', "console.log('\\n  a hand");
    const lines = [];
    const holds = [80, 82, 84, 86, 300], dwells = [40, 45, 50, 55, 200];   // p50 84 / 50, means 126.4 / 78
    let k = 0;
    const ctx = vm.createContext({
        console: {log: (s) => lines.push(s)}, String, Math, Number,
        click: async () => null,
        clickShape: () => { const i = k++ % 5; return {dwell: dwells[i], hold: holds[i], pressDpx: 0, dtMean: 16, dtSd: 2, dts: [16, 16], moves: 5, force: 0.5}; },
        dtShape: () => ({p50: 16, onGrid: 1, skip: 0}),
    });
    vm.runInContext(helpers + '\nthis.__run = async () => {\n' + loop + '\n};', ctx);
    ctx.__run().then(() => {
        const row = lines.find(s => /^\s+120ms/.test(s)) || '';
        const cols = row.trim().split(/\s+/);
        ok('CURSORORACLE-1 (3.1.335): click table dwell column is the p50, not the mean', Number(cols[2]) === 50, row);
        ok('CURSORORACLE-1 (3.1.335): click table hold column is the p50, not the mean', Number(cols[3]) === 84, row);
        ok('CURSORORACLE-1 (3.1.335): dt_ms stays a mean', Number(cols[5]) === 16, row);
    }).catch((e) => ok('CURSORORACLE-1 (3.1.335): row loop runs', false, String(e)));
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // A snap click sends ONE mouseMoved, so there are no gaps to measure. The row must say so, not
    // print dt 0.0 / sd 0.00, the very "perfect grid" signature the oracle exists to flag.
    const src = fs.readFileSync(ROOT + '/test/cursor-oracle.mjs', 'utf8');
    const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) throw new Error('anchor ' + (a < 0 ? from : to)); return src.slice(a, b); };
    const helpers = ['mean', 'sd', 'median', 'f'].map(n => declSrc(src, n)).join('\n') + '\n';
    const dtShapeSrc = declSrc(src, 'dtShape') + '\n';
    const loop = cut('for (const travelMs of [8, 120, 300, 600])', "console.log('\\n  a hand");
    const lines = [];
    let travel = 0;
    const ctx = vm.createContext({
        console: {log: (s) => lines.push(s)}, String, Math, Number,
        click: async (_a, _b, _c, _d, t) => { travel = t; return null; },
        // the snap row: one move, dwell a real 0 (move and press share one clock tick), no gaps
        clickShape: () => travel === 8
            ? {dwell: 0, hold: 85, pressDpx: 0, dtMean: NaN, dtSd: NaN, dts: [], moves: 1, force: 0.5}
            : {dwell: 50, hold: 85, pressDpx: 0, dtMean: 16, dtSd: 2, dts: [16, 15, 17], moves: 4, force: 0.5},
    });
    vm.runInContext(helpers + dtShapeSrc + '\nthis.__run = async () => {\n' + loop + '\n};', ctx);
    ctx.__run().then(() => {
        const snap = (lines.find(s => /^\s+8ms/.test(s)) || '').trim().split(/\s+/);
        const path = (lines.find(s => /^\s+120ms/.test(s)) || '').trim().split(/\s+/);
        ok('CURSORORACLE-2 (3.1.335): snap row dt_ms is not a measured 0.0', snap[5] === '-', snap);
        ok('CURSORORACLE-2 (3.1.335): snap row dt_sd is not a measured 0.00', snap[6] === '-', snap);
        ok('CURSORORACLE-2 (3.1.335): snap row on_grid/skip print the same blank, not NaN', snap[7] === '-' && snap[8] === '-', snap);
        ok('CURSORORACLE-2 (3.1.335): snap dwell is a real 0 and still prints 0.0', snap[2] === '0.0', snap);
        ok('CURSORORACLE-2 (3.1.335): a pathed row still prints its gap numbers', path[5] === '16.0' && path[6] === '2.00', path);
    }).catch((e) => ok('CURSORORACLE-2 (3.1.335): row loop runs', false, String(e)));
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // 13 samples 16 ms apart, the first at t=0: 12 gaps over 192 ms is 62.5 events/s. Counting all 13
    // points over the span of 12 gaps read 67.7/s, n/(n-1) too high. Both instruments must agree.
    const decl = (file, name) => declSrc(fs.readFileSync(ROOT + '/' + file, 'utf8'), name);
    const pts = Array.from({length: 13}, (_, i) => ({t: i * 16, x: i * 10, y: 0}));
    const want = 12 / 0.192;
    const oc = vm.createContext({Math});
    vm.runInContext(decl('test/cursor-oracle.mjs', 'shape'), oc);
    const o = oc.shape(pts, 120);
    ok('CURSORORACLE-3 (3.1.335): oracle rate/s counts gaps, not points', Math.abs(o.rate - want) < 1e-9, o.rate);
    const rc = vm.createContext({Math, MIN_MOVES: 5, MIN_DIST: 30, OVERSHOOT_PX: 3});
    vm.runInContext(decl('test/record-cursor.html', 'shape'), rc);
    const r = rc.shape(pts.map(p => ({t: p.t + 1000, x: p.x, y: p.y})), {ox: 0, oy: 0, cx: 120, cy: 0, dist: 120});
    ok('CURSORORACLE-3 (3.1.335): recorder event_rate_per_s uses the same (n-1)/T', r && Math.abs(r.rate - want) < 1e-9, r && r.rate);
})();
// RECORDCURSOR-1: think_still_ms / think_max_still_ms must count the rest from the turn start to the
// first sample and the rest before the approach, not only the gaps between drift samples.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const PAUSE = Number((src.match(/const PAUSE_MS = (\d+);/) || [])[1]);
    const run = (log, nowMs) => {
        const ctx = {log, gJourney: {startIdx: 0}, gTurnStart: 0, gThinks: [], gMoveNo: 0, PAUSE_MS: PAUSE,
                     capped: false, performance: {now: () => nowMs}, Math};
        vm.createContext(ctx);
        vm.runInContext(fn('gRecordThink'), ctx);
        ctx.gRecordThink(log.length - 1);
        return ctx.gThinks[0];
    };
    const mm = (t, x, y) => ({t, type: 'mousemove', x, y});
    // rest 5 s, a 100 ms wiggle, rest 3 s, a 200 ms approach, press
    const a = [];
    for (let t = 5000; t <= 5100; t += 10) a.push(mm(t, 100 + (t - 5000) / 10, 100));
    for (let t = 8100; t <= 8300; t += 10) a.push(mm(t, 110 + (t - 8100), 100));
    a.push({t: 8320, type: 'pointerdown', x: 310, y: 100});
    const ra = run(a, 8320);
    ok('RECORDCURSOR-1 (3.1.335): rest-wiggle-rest think is 8100 ms', ra.think === 8100, ra.think);
    ok('RECORDCURSOR-1 (3.1.335): rest-wiggle-rest still counts both end rests (5000 + 3000)', ra.still === 8000, ra.still);
    ok('RECORDCURSOR-1 (3.1.335): rest-wiggle-rest longest rest is the 5 s lead-in', ra.maxStill === 5000, ra.maxStill);
    ok('RECORDCURSOR-1 (3.1.335): bursts unchanged at 1', ra.bursts === 1, ra.bursts);
    // still cursor for 6 s, then one unbroken approach
    const b = [];
    for (let t = 6000; t <= 6200; t += 10) b.push(mm(t, 100 + (t - 6000), 100));
    b.push({t: 6210, type: 'pointerdown', x: 300, y: 100});
    const rb = run(b, 6210);
    ok('RECORDCURSOR-1 (3.1.335): still-then-approach think is all rest', rb.still === 6000 && rb.maxStill === 6000, rb);
    // no mousemove at all before the press
    const rc = run([{t: 4000, type: 'pointerdown', x: 300, y: 100}], 4000);
    ok('RECORDCURSOR-1 (3.1.335): a think with no sample at all is all rest, not null', rc.still === 4000 && rc.maxStill === 4000, rc);
    // a drift-only think with no end rests keeps the old between-sample arithmetic
    const d = [];
    d.push(mm(100, 0, 0));
    for (let t = 1000; t <= 1100; t += 10) d.push(mm(t, t, 0));
    for (let t = 1500; t <= 1700; t += 10) d.push(mm(t, t, 0));
    d.push({t: 1710, type: 'pointerdown'});
    const rd = run(d, 1710);
    ok('RECORDCURSOR-1 (3.1.335): inner gap and trailing rest both counted, short lead-in not', rd.still === 900 + 400 && rd.maxStill === 900, rd);
})();
// RECORDCURSOR-2: a trimmed game flight is scored from where it set off, not from where the journey opened.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const line = (re) => { const m = src.match(re); if (!m) throw new Error('missing ' + re); return m[0] + '\n'; };
    const code = ['SQ', 'OVERSHOOT_PX', 'PAUSE_MS', 'MIN_MOVES', 'MIN_DIST', 'DIST_BANDS']
        .map(n => line(new RegExp('const ' + n + ' = [^;]+;'))).join('')
        + line(/const nearestBand = [^\n]+/)
        + fn('shape') + fn('trimApproach') + fn('analyse');
    const log = [];
    const mm = (t, x, y) => log.push({t, type: 'mousemove', x, y});
    // the journey opens with the cursor at (0,0); the hand drifts to (300,0), rests 2 s, then flies
    // straight down to the piece at (300,200) and presses it
    for (let i = 0; i <= 30; i++) mm(i * 10, i * 10, 0);
    for (let i = 0; i <= 20; i++) mm(2300 + i * 10, 300, i * 10);
    log.push({t: 2510, type: 'pointerdown', x: 300, y: 200, pid: 1, btn: 0, pr: 0.5});
    const trials = [{id: 1, sq: 'x', band: 360, dist: Math.hypot(300, 200), ox: 0, oy: 0, scorable: true,
                     cx: 300, cy: 200, rect: {l: 270, t: 170, r: 330, b: 230}, startIdx: 0, endIdx: log.length,
                     pressIdx: log.length - 1, hit: true, game: true, kind: 'pickup', trimmed: true}];
    const ctx = {log, trials, Math, Object, Number};
    vm.createContext(ctx);
    vm.runInContext(code, ctx);
    const a = vm.runInContext('analyse()', ctx);
    const s = a.shapes[0] || {};
    ok('RECORDCURSOR-2 (3.1.335): the flight is scored', a.shapes.length === 1, a.shapes.length);
    ok('RECORDCURSOR-2 (3.1.335): dist is the flight chord (200), not the open point (360)', Math.abs(s.dist - 200) < 1e-9, s.dist);
    ok('RECORDCURSOR-2 (3.1.335): band follows the flight', s.band === 180 || s.band === 240, s.band);
    ok('RECORDCURSOR-2 (3.1.335): a straight flight has no bow', s.dev < 1e-9, s.dev);
    ok('RECORDCURSOR-2 (3.1.335): d@half of a uniform straight flight is 0.5', Math.abs(s.dHalf - 0.5) < 1e-9, s.dHalf);
    // a short flight after a long drift is too short to score
    log.length = 0;
    for (let i = 0; i <= 30; i++) mm(i * 10, i * 10, 0);
    for (let i = 0; i <= 10; i++) mm(2300 + i * 10, 300, i * 2);
    log.push({t: 2410, type: 'pointerdown', x: 300, y: 20, pid: 1, btn: 0, pr: 0.5});
    trials[0] = Object.assign({}, trials[0], {cx: 300, cy: 20, dist: Math.hypot(300, 20), endIdx: log.length, pressIdx: log.length - 1});
    const b = vm.runInContext('analyse()', ctx);
    ok('RECORDCURSOR-2 (3.1.335): a 20px flight after a 300px drift is not scored', b.shapes.length === 0, b.shapes);
    // an untrimmed (targets) trial keeps its lit-time origin
    log.length = 0;
    for (let i = 0; i <= 20; i++) mm(i * 10, i * 10, 0);
    log.push({t: 210, type: 'pointerdown', x: 200, y: 0, pid: 1, btn: 0, pr: 0.5});
    trials[0] = {id: 1, sq: 'y', band: 240, dist: 250, ox: -50, oy: 0, scorable: true, cx: 200, cy: 0,
                 rect: {l: 170, t: -30, r: 230, b: 30}, startIdx: 0, endIdx: log.length, pressIdx: log.length - 1, hit: true};
    const c = vm.runInContext('analyse()', ctx);
    ok('RECORDCURSOR-2 (3.1.335): a targets trial keeps its own origin and band', c.shapes.length === 1 && c.shapes[0].dist === 250 && c.shapes[0].band === 240, c.shapes[0]);
})();
// RECORDCURSOR-3: one human move records one think, however many times an own piece is pressed.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const hs = src.indexOf("boardEl.addEventListener('pointerdown',");
    const handler = src.slice(hs, src.indexOf('\n});', hs) + 4);
    const cls = () => ({add() {}, remove() {}});
    const board = {};
    for (const sq of ['e2', 'd2', 'e4']) board[sq] = {el: {classList: cls()}, glyph: {}};
    const ctx = {
        Math, Object, log: [], trials: [], gThinks: [], gMoveNo: 0, gTurnStart: 0, gThinkTaken: false,
        PAUSE_MS: 250, MIN_DIST: 30, capped: false, trialSeq: 0, mode: 'game', gpos: {turn: 'w'}, gOver: null, gSide: 'w',
        gSel: null, gDrag: null, gJourney: null, lastPos: {x: 0, y: 0},
        pieces: {e2: 'P', d2: 'P'}, board, ghost: {style: {}}, GLYPH: {P: 'p'},
        isW: (p) => p >= 'A' && p <= 'Z', sqAt: (x) => x, centre: () => ({x: 100, y: 100}),
        rectOf: () => ({l: 70, t: 70, r: 130, b: 130}), nearestBand: () => 60,
        performance: {now: () => 1000}, gTryMove: () => false, render() {},
        boardEl: {addEventListener(t, h) { ctx.onDown = h; }},
    };
    vm.createContext(ctx);
    vm.runInContext(fn('gRecordThink') + fn('gOpenJourney') + fn('gCloseJourney') + handler, ctx);
    ctx.gOpenJourney();
    const press = (sq) => { ctx.log.push({t: ctx.log.length, type: 'pointerdown'}); ctx.onDown({button: 0, clientX: sq, clientY: 0}); ctx.gDrag = null; };
    press('e2');           // click to select
    press('e2');           // press again to drag it
    press('d2');           // change of mind: another candidate piece
    ok('RECORDCURSOR-3 (3.1.335): one move records one think row', ctx.gThinks.length === 1, ctx.gThinks);
    ok('RECORDCURSOR-3 (3.1.335): the re-press of the selected piece adds no pickup trial',
       ctx.trials.filter(t => t.kind === 'pickup').length === 2, ctx.trials.map(t => t.sq));
    ok('RECORDCURSOR-3 (3.1.335): the re-press still arms a drag of that piece', (() => {
        ctx.log.push({t: 99, type: 'pointerdown'}); ctx.onDown({button: 0, clientX: 'd2', clientY: 0});
        return ctx.gDrag && ctx.gDrag.from === 'd2' && ctx.gThinks.length === 1;
    })(), ctx.gDrag);
    // the next turn starts a fresh think
    for (const f of ['gNewGame', 'gBotReply']) {
        ok(`RECORDCURSOR-3 (3.1.335): ${f} re-arms the think for the new turn`, /gThinkTaken = false;/.test(fn(f)));
    }
})();
// RECORDCURSOR-4: drag holds and drag-release dwells stay out of the click hold_ms / dwell_ms.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const line = (re) => { const m = src.match(re); return m ? m[0] + '\n' : ''; };
    const code = ['SQ', 'OVERSHOOT_PX', 'PAUSE_MS', 'MIN_MOVES', 'MIN_DIST', 'DIST_BANDS', 'HOLD_DRAG_PX']
        .map(n => line(new RegExp('const ' + n + ' = [^;]+;'))).join('')
        + line(/const nearestBand = [^\n]+/)
        + fn('shape') + fn('trimApproach') + fn('analyse');
    const log = [];
    const ev = (t, type, x, y) => log.push({t, type, x, y, pid: 1, btn: 0, pr: 0.5});
    // two clicks of 90 and 85 ms
    ev(0, 'pointerdown', 10, 10); ev(90, 'pointerup', 10, 10);
    ev(1000, 'pointerdown', 50, 50); ev(1085, 'pointerup', 50.5, 50);
    // a drag: press on the piece, carry it 120px, release 650 ms later
    ev(2000, 'pointerdown', 100, 100);
    for (let i = 1; i <= 12; i++) ev(2000 + i * 50, 'mousemove', 100 + i * 10, 100);
    ev(2650, 'pointerup', 220, 100);
    const dropIdx = log.length - 1;
    const trials = [{id: 1, sq: 'x', band: 120, dist: 120, ox: 100, oy: 100, scorable: true, cx: 220, cy: 100,
                     rect: {l: 190, t: 70, r: 250, b: 130}, startIdx: 5, endIdx: log.length, pressIdx: dropIdx,
                     hit: true, game: true, kind: 'drop', trimmed: true}];
    const ctx = {log, trials, Math, Object, Number};
    vm.createContext(ctx);
    vm.runInContext(code, ctx);
    const a = vm.runInContext('analyse()', ctx);
    ok('RECORDCURSOR-4 (3.1.335): hold_ms keeps only the two clicks', JSON.stringify(a.hold) === '[90,85]', a.hold);
    ok('RECORDCURSOR-4 (3.1.335): a drag drop that ends on a release has no dwell', a.dwell.length === 0, a.dwell);
    // a click-click drop still has its dwell
    log.push({t: 3000, type: 'mousemove', x: 180, y: 100}, {t: 3100, type: 'mousemove', x: 200, y: 100});
    log.push({t: 3180, type: 'pointerdown', x: 200, y: 100, pid: 1, btn: 0, pr: 0.5});
    trials.push(Object.assign({}, trials[0], {id: 2, startIdx: log.length - 3, endIdx: log.length, pressIdx: log.length - 1}));
    const b = vm.runInContext('analyse()', ctx);
    ok('RECORDCURSOR-4 (3.1.335): a press drop keeps its arrival-to-press dwell', JSON.stringify(b.dwell) === '[180]', b.dwell);
})();
// RECORDCURSOR-5: time spent outside Game mode is not charged to the side to move.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    let now = 0;
    const el = {classList: {toggle() {}, remove() {}}};
    const ctx = {
        performance: {now: () => now}, Math,
        mode: 'game', modeSince: 0, modeMs: {idle: 0, targets: 0, free: 0, game: 0},
        gpos: {turn: 'w'}, gOver: null, gSide: 'w', gClock: {w: 60, b: 60, base: 60, at: 0, running: true},
        gTurnStart: 0, gSel: null, gDrag: null, selected: null,
        closeTrial() {}, clearHot() {}, render() {}, setStatus() {}, nextTarget() {}, gNewGame() {},
        gOpenJourney() {}, gSync() {}, paint() {},
        document: {querySelectorAll: () => [], getElementById: () => el},
    };
    vm.createContext(ctx);
    vm.runInContext(fn('gCharge') + fn('setMode') + 'function gameStatus() { gCharge(); }', ctx);
    now = 20000; ctx.gameStatus();                 // 20 s of human thinking: 40 s left
    now = 25000; ctx.setMode('idle');              // 5 more seconds, then Paused
    ok('RECORDCURSOR-5 (3.1.335): leaving Game charges the time up to the pause', Math.abs(ctx.gClock.w - 35) < 1e-9, ctx.gClock.w);
    now = 85000; ctx.setMode('game');              // a minute away, then back
    ok('RECORDCURSOR-5 (3.1.335): a minute in Paused does not flag the human', ctx.gOver === null, ctx.gOver);
    ok('RECORDCURSOR-5 (3.1.335): the clock resumes where it stopped', Math.abs(ctx.gClock.w - 35) < 1e-9, ctx.gClock.w);
    now = 86000; ctx.gameStatus();
    ok('RECORDCURSOR-5 (3.1.335): the clock runs again after the resume', Math.abs(ctx.gClock.w - 34) < 1e-9, ctx.gClock.w);
    now = 86500; ctx.setMode('game');              // pressing Game while already in Game keeps the clock running
    ok('RECORDCURSOR-5 (3.1.335): re-selecting Game does not hand time back', Math.abs(ctx.gClock.w - 33.5) < 1e-9, ctx.gClock.w);
})();
// RECORDCURSOR-6: resuming a live game repaints the board from the rules position and drops the selection.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const el = {classList: {toggle() {}, remove() {}}};
    const b = new Array(64).fill(null);
    const CH = 'abcdefgh';
    const ixOf = (sq) => (8 - Number(sq[1])) * 8 + CH.indexOf(sq[0]);
    b[ixOf('g1')] = 'N'; b[ixOf('e2')] = 'P';
    const ctx = {
        performance: {now: () => 1000}, Math,
        mode: 'free', modeSince: 0, modeMs: {idle: 0, targets: 0, free: 0, game: 0},
        gpos: {turn: 'w', b}, gOver: null, gSide: 'w', gClock: {w: 60, b: 60, base: 60, at: 0, running: true},
        gTurnStart: 0, gSel: 'g1', gDrag: null, selected: null,
        pieces: {e5: 'N', e2: 'P'},              // free play carried the g1 knight to e5
        sqOf: (ix) => CH[ix & 7] + (8 - (ix >> 3)),
        closeTrial() {}, clearHot() {}, render() {}, setStatus() {}, nextTarget() {}, gNewGame() {},
        gOpenJourney() {}, gameStatus() {}, gCharge() {}, paint() {},
        document: {querySelectorAll: () => [], getElementById: () => el},
    };
    vm.createContext(ctx);
    vm.runInContext(fn('gSync') + fn('setMode'), ctx);
    ctx.setMode('game');
    const p = vm.runInContext('pieces', ctx);
    ok('RECORDCURSOR-6 (3.1.335): the free-play knight on e5 is gone after resuming', !p.e5, p);
    ok('RECORDCURSOR-6 (3.1.335): the game knight is back on g1', p.g1 === 'N' && p.e2 === 'P', p);
    ok('RECORDCURSOR-6 (3.1.335): the stale selection is dropped', vm.runInContext('gSel', ctx) === null, vm.runInContext('gSel', ctx));
})();
// RECORDCURSOR-7: each side's time is charged before the turn flips; a flagged human cannot move.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    let now = 0;
    const el = {classList: {add() {}, remove() {}}};
    const mk = (w) => {
        const ctx = {
            performance: {now: () => now}, Math, Number,
            gpos: {turn: 'w'}, gOver: null, gSide: 'w', gMoveNo: 0, gTurnStart: 0,
            gClock: {w, b: 5, base: 60, at: 0, running: true},
            legalMoves: () => [{from: 52, to: 36}], sqOf: (ix) => ix === 52 ? 'e2' : 'e4',
            make: (p) => ({turn: p.turn === 'w' ? 'b' : 'w'}),
            botMove: () => { now += 7; return {from: 12, to: 28}; },
            gLevelEl: () => ({value: '2'}), gSync() {}, gOpenJourney() {}, render() {},
            setTimeout() {}, board: new Proxy({}, {get: () => ({el})}),
            document: {querySelectorAll: () => []},
        };
        vm.createContext(ctx);
        vm.runInContext(fn('gCharge') + fn('gTryMove') + fn('gBotReply') + 'function gameStatus() { gCharge(); }', ctx);
        return ctx;
    };
    // 0.1 s left at the last 250 ms tick, the move lands 240 ms later
    now = 0;
    const a = mk(0.1);
    now = 240;
    const moved = a.gTryMove('e2', 'e4');
    ok('RECORDCURSOR-7 (3.1.335): a human out of time cannot complete the move', moved === false && a.gOver === 'you ran out of time', {moved, over: a.gOver});
    ok('RECORDCURSOR-7 (3.1.335): the engine is not charged the human\'s 240 ms', Math.abs(a.gClock.b - 5) < 1e-9, a.gClock.b);
    // a normal move: the human's slice is the human's, the engine's search is the engine's
    now = 0;
    const b = mk(5);
    now = 240;
    b.gTryMove('e2', 'e4');
    ok('RECORDCURSOR-7 (3.1.335): the human pays for the slice before the move', Math.abs(b.gClock.w - 4.76) < 1e-9 && Math.abs(b.gClock.b - 5) < 1e-9, b.gClock);
    now = 360;
    b.gBotReply();
    ok('RECORDCURSOR-7 (3.1.335): the engine pays for its delay and its search', Math.abs(b.gClock.b - (5 - 0.127)) < 1e-9 && Math.abs(b.gClock.w - 4.76) < 1e-9, b.gClock);
})();
// RECORDCURSOR-8: a game journey's move window and dt_ms_in_move cover the flight, not the think before it.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const line = (re) => { const m = src.match(re); if (!m) throw new Error('missing ' + re); return m[0] + '\n'; };
    const code = ['SQ', 'OVERSHOOT_PX', 'PAUSE_MS', 'MIN_MOVES', 'MIN_DIST', 'DIST_BANDS']
        .map(n => line(new RegExp('const ' + n + ' = [^;]+;'))).join('')
        + line(/const nearestBand = [^\n]+/)
        + fn('shape') + fn('trimApproach') + fn('analyse');
    const log = [];
    const mm = (t, x, y) => log.push({t, type: 'mousemove', x, y});
    log.push({t: 0, type: 'pointerup', x: 0, y: 0, pid: 1, btn: 0});      // the engine's turn starts the log
    const open = log.length;
    // the hand fidgets at 100 ms gaps through a 3 s think, rests 400 ms, then flies 200px at 10 ms
    for (let t = 2100; t <= 5000; t += 100) mm(t, 100 + (t - 2100) / 100, 100);
    for (let i = 0; i <= 20; i++) mm(5400 + i * 10, 130, 100 + i * 10);
    log.push({t: 5610, type: 'pointerdown', x: 130, y: 300, pid: 1, btn: 0, pr: 0.5});
    mm(5700, 130, 300);
    const trials = [{id: 1, sq: 'x', band: 180, dist: 200, ox: 130, oy: 100, scorable: true, cx: 130, cy: 300,
                     rect: {l: 100, t: 270, r: 160, b: 330}, startIdx: open, endIdx: log.length - 1,
                     pressIdx: log.length - 2, hit: true, game: true, kind: 'pickup', trimmed: true}];
    const ctx = {log, trials, Math, Object, Number};
    vm.createContext(ctx);
    vm.runInContext(code, ctx);
    const a = vm.runInContext('analyse()', ctx);
    ok('RECORDCURSOR-8 (3.1.335): dt_ms_in_move holds only the flight\'s 10 ms gaps', a.dtMove.length === 20 && a.dtMove.every(d => d === 10), a.dtMove);
    ok('RECORDCURSOR-8 (3.1.335): the think counts as idle time', a.idleMs === 5400 + 100, a.idleMs);
})();
// RECORDCURSOR-9: idle_rate_per_s counts mousemoves, the same unit as event_rate_per_s.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const line = (re) => { const m = src.match(re); if (!m) throw new Error('missing ' + re); return m[0] + '\n'; };
    const code = ['SQ', 'OVERSHOOT_PX', 'PAUSE_MS', 'MIN_MOVES', 'MIN_DIST', 'DIST_BANDS']
        .map(n => line(new RegExp('const ' + n + ' = [^;]+;'))).join('')
        + line(/const nearestBand = [^\n]+/)
        + fn('shape') + fn('trimApproach') + fn('analyse');
    // a 120 Hz hand: 1 s idle, a 0.5 s target move, 1 s idle; each motion logs a pointermove and a mousemove
    const log = [];
    const step = 1000 / 120;
    const both = (t, x, y) => { log.push({t, type: 'pointermove', x, y, coal: 1}); log.push({t, type: 'mousemove', x, y}); };
    for (let t = 0; t < 1000; t += step) both(t, 10 + t / 100, 10);
    const start = log.length;
    for (let t = 1000; t <= 1500; t += step) both(t, 100 + (t - 1000) * 0.4, 100);
    log.push({t: 1505, type: 'pointerdown', x: 300, y: 100, pid: 1, btn: 0, pr: 0.5});
    const pressIdx = log.length - 1;
    for (let t = 1510; t <= 2500; t += step) both(t, 300 + (t - 1510) / 100, 100);
    const trials = [{id: 1, sq: 'x', band: 180, dist: 200, ox: 100, oy: 100, scorable: true, cx: 300, cy: 100,
                     rect: {l: 270, t: 70, r: 330, b: 130}, startIdx: start, endIdx: pressIdx + 1, pressIdx, hit: true}];
    const ctx = {log, trials, Math, Object, Number};
    vm.createContext(ctx);
    vm.runInContext(code, ctx);
    const a = vm.runInContext('analyse()', ctx);
    const ratio = a.idleRate / a.rate[0];
    ok('RECORDCURSOR-9 (3.1.335): idle and in-move rates agree for a hand moving at one speed', Math.abs(ratio - 1) < 0.1, {idle: a.idleRate, move: a.rate[0]});
    ok('RECORDCURSOR-9 (3.1.335): the doc calls idle_rate a mousemove rate', /idle_rate_per_s: 'mousemoves per second/.test(src));
})();
// RECORDCURSOR-10: the Paused status line must not claim nothing is logged while record() still logs.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    let status = '';
    const el = {classList: {toggle() {}, remove() {}}};
    const ctx = {
        performance: {now: () => 0}, Math, log: [], capped: false, MAX_EVENTS: 1000, openTrial: null, lastPos: null,
        mode: 'free', modeSince: 0, modeMs: {idle: 0, targets: 0, free: 0, game: 0},
        gpos: null, gOver: null, gClock: {}, gCharge() {}, selected: null,
        closeTrial() {}, clearHot() {}, render() {}, nextTarget() {}, gNewGame() {},
        setStatus: (s) => { status = s; },
        document: {querySelectorAll: () => [], getElementById: () => el},
    };
    vm.createContext(ctx);
    vm.runInContext(fn('record') + fn('setMode'), ctx);
    ctx.setMode('idle');
    ctx.record({type: 'mousemove', timeStamp: 5, clientX: 1, clientY: 2, isTrusted: true});
    ok('RECORDCURSOR-10 (3.1.335): a paused mousemove is still logged', ctx.log.length === 1 && ctx.log[0].mode === 'idle', ctx.log);
    ok('RECORDCURSOR-10 (3.1.335): the Paused status says events are still logged', /still logged/.test(status) && !/Nothing is being added/.test(status), status);
})();
// The README screenshot rig must start every shot in the DARK theme. A fresh puppeteer profile runs
// onInstalled, which stores theme "system"; the REAL SEED is layered on top of that, then the REAL
// config-store.js reads it with prefers-color-scheme light (headless Chrome, CI).
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const T = 'TESTRIG-1 (3.1.335): ';
    const src = fs.readFileSync(ROOT + '/test/screenshots.mjs', 'utf8');
    let seed = null;
    try { seed = declSrc(src, 'SEED'); } catch (e) { /* reported below */ }
    const j = src.match(/const jsonValues = [^\n]*;/);
    if (!seed || !j) { fails++; console.log('FAIL ' + T + 'could not slice SEED/jsonValues'); return; }
    const c = {};
    vm.createContext(c);
    vm.runInContext(seed + '\n' + j[0] + '\nthis.SEED = SEED; this.jsonValues = jsonValues;', c);
    const seeded = c.jsonValues(c.SEED);
    ok(T + 'SEED carries a theme the theme select knows', /^"(dark|light|system)"$/.test(seeded.theme || ''), seeded.theme);
    ok(T + 'SEED no longer relies on the retired dark_mode key', !('dark_mode' in c.SEED), Object.keys(c.SEED));
    // background-script.js onInstalled (fresh profile) writes System first; the seed lands after it
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    ok(T + 'onInstalled still writes theme "system" (the premise of this check)', /theme:\s*'"system"'/.test(bg));
    const store = Object.assign({theme: '"system"'}, seeded);
    const sctx = {console, location: {protocol: 'https:'}, navigator: {},
        matchMedia: () => ({matches: false}),   // headless Chrome: prefers-color-scheme light
        chrome: {storage: {local: {get: async () => ({...store}), set() {}, remove() {}}, onChanged: {addListener() {}}}}};
    sctx.self = sctx;
    sctx.globalThis = sctx;
    vm.createContext(sctx);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), sctx);
    const MC = sctx.MephistoConfig;
    return Promise.resolve(MC.ready).then(() => {
        ok(T + 'a seeded profile resolves to the dark theme', MC.theme() === 'dark', MC.theme());
        ok(T + 'and paints dark under a light system scheme', MC.themeIsDark() === true, MC.themeIsDark());
    }).catch(e => { fails++; console.log('FAIL ' + T + 'config-store run threw: ' + String(e).slice(0, 120)); });
})();
// THINKORACLE-1: the oracle's `rail` column must print the rail itself, not one jittered draw of
// hz_rail_cap, and a binding rail must show up in a plateau column (an exact-value count cannot see
// it since HZ_RAIL_JITTER). Runs the REAL test/think-oracle.mjs against the REAL popup.js at a small
// draw count and reads its first table back.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const T = 'THINKORACLE-1 (3.1.335): ';
    let src = fs.readFileSync(ROOT + '/test/think-oracle.mjs', 'utf8');
    const rootLine = 'const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));';
    ok(T + 'the oracle still derives ROOT the way this check rewrites it', src.includes(rootLine));
    src = src.replace(rootLine, 'const ROOT = ' + JSON.stringify(ROOT) + ';')
        .replace(/const DRAWS = \d+;/, 'const DRAWS = 2000;').replace(/const GAMES = 200,/, 'const GAMES = 10,');
    const r = require('child_process').spawnSync(process.execPath, ['--input-type=module'], {input: src, encoding: 'utf8', timeout: 60000});
    ok(T + 'the oracle runs to the end', r.status === 0, (r.stderr || '').slice(0, 300));
    const lines = (r.stdout || '').split('\n');
    const hi = lines.findIndex(l => /^\s+tc\s+clk\s+n\s+mean/.test(l));
    const head = hi >= 0 ? lines[hi].trim().split(/\s+/) : [];
    const rows = {};
    for (let i = hi + 1; hi >= 0 && i < lines.length && lines[i].trim(); i++) {
        const f = lines[i].trim().split(/\s+/);
        rows[f[0] + ' ' + f[1]] = Object.fromEntries(head.map((h, k) => [h, f[k]]));
    }
    const col = (cell, c) => rows[cell] ? rows[cell][c] : undefined;
    // T = clock-left: bullet 60 s x 15% = 9 s, rapid 600 s x 3% = 18 s, blitz 180 x 15% = 27 s. The oracle
    // thinks at fullmove 25, where the flag guard keeps 41 moves x 380 ms = 15.58 s in reserve and lets one
    // think take 2/41 of what is left over it (HZ_MOVES_LEFT_P90, HZ_FLOOR_MS, HZ_GUARD_SHARE).
    ok(T + 'bullet at 15% (T = 9 s) is under the guard\'s reserve: the rail is 0', col('bullet 15%', 'rail') === '0', col('bullet 15%', 'rail'));
    ok(T + 'rapid at 3% (T = 18 s) prints the guard under the 250 ms rail, 2 x (18000 - 15580) / 41 = 118', col('rapid 3%', 'rail') === '118', col('rapid 3%', 'rail'));
    ok(T + 'blitz at 15% (T = 27 s) prints the guard, 2 x (27000 - 15580) / 41 = 557, under 27000/15', col('blitz 15%', 'rail') === '557', col('blitz 15%', 'rail'));
    ok(T + 'classical at a full clock prints the guard, 2 x (1800000 - 15580) / 41 = 87045', col('classical 100%', 'rail') === '87045', col('classical 100%', 'rail'));
    ok(T + 'under 8 s the rail is 0', col('blitz 3%', 'rail') === '0', col('blitz 3%', 'rail'));
    ok(T + 'no exact-value =rail / =250 column counts hits on a jittered value', !head.includes('=rail') && !head.includes('=250'), head);
    // blitz at 15%: the table mean is 3744 ms against a 717 ms guard, so nearly every think sits on its plateau
    ok(T + 'a binding rail shows up in the plateau column (blitz 15% ~rail > 0.9)', Number(col('blitz 15%', '~rail')) > 0.9, col('blitz 15%', '~rail'));
    ok(T + 'a rail that barely binds stays low (classical 100% ~rail < 0.1)', Number(col('classical 100%', '~rail')) < 0.1, col('classical 100%', '~rail'));
}
// THINKORACLE-2: the oracle's section 2 must subtract the cursor travel the panel subtracts, which
// fresh_timing paces to the clock through the always-on clock_pace_timing, not the raw 400 ms slider
// x 1.5. Runs the REAL test/think-oracle.mjs against the REAL popup.js at a small draw count and
// reads its second table back.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const T = 'THINKORACLE-2 (3.1.335): ';
    let src = fs.readFileSync(ROOT + '/test/think-oracle.mjs', 'utf8');
    const rootLine = 'const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));';
    ok(T + 'the oracle still derives ROOT the way this check rewrites it', src.includes(rootLine));
    src = src.replace(rootLine, 'const ROOT = ' + JSON.stringify(ROOT) + ';')
        .replace(/const DRAWS = \d+;/, 'const DRAWS = 2000;').replace(/const GAMES = 200,/, 'const GAMES = 10,');
    const r = require('child_process').spawnSync(process.execPath, ['--input-type=module'], {input: src, encoding: 'utf8', timeout: 60000});
    ok(T + 'the oracle runs to the end', r.status === 0, (r.stderr || '').slice(0, 300));
    const lines = (r.stdout || '').split('\n');
    // section 2 is the table right after the "Simulated Move Time (400 ms slider" line
    const si = lines.findIndex(l => l.includes('the same draw with the shipped Simulated Move Time'));
    const hi = si >= 0 ? lines.findIndex((l, i) => i > si && /^\s+tc\s+clk/.test(l)) : -1;
    const head = hi >= 0 ? lines[hi].trim().split(/\s+/) : [];
    const rows = {};
    for (let i = hi + 1; hi >= 0 && i < lines.length && lines[i].trim(); i++) {
        const f = lines[i].trim().split(/\s+/);
        rows[f[0] + ' ' + f[1]] = Object.fromEntries(head.map((h, k) => [h, f[k]]));
    }
    const col = (cell, c) => rows[cell] ? Number(rows[cell][c]) : undefined;
    ok(T + 'section 2 prints the travel it subtracts per cell', head.includes('travel'), head);
    // clock_pace_timing with Think 0 / Move 400: cap = max(150, 0.35 x budget), budget = T/30 here
    ok(T + 'ultrabullet at a full clock (T = 15 s) subtracts 150 + 117/2 = 208.5', col('ultrabullet 100%', 'travel') === 208.5, col('ultrabullet 100%', 'travel'));
    ok(T + 'blitz at 15% (T = 27 s) subtracts 315, not 600', col('blitz 15%', 'travel') === 315, col('blitz 15%', 'travel'));
    ok(T + 'rapid at 3% (T = 18 s) subtracts 220', col('rapid 3%', 'travel') === 220, col('rapid 3%', 'travel'));
    ok(T + 'with clock to spare (bullet full, T = 60 s) the slider stands: 600', col('bullet 100%', 'travel') === 600, col('bullet 100%', 'travel'));
    // ultrabullet at a full clock is under the guard's reserve at the oracle's fullmove 25 (41 x 380 ms =
    // 15.58 s > 15 s), so it plays 0 by design; blitz below carries the travel check (raw-slider stub: 0.196)
    ok(T + 'ultrabullet full clock: under the flag guard\'s reserve, every think is 0', col('ultrabullet 100%', '=0') === 1, col('ultrabullet 100%', '=0'));
    // (bullet at 15% is under the flag guard's reserve at the oracle's fullmove 25, so it plays 0 by design)
    ok(T + 'blitz at 15%: =0 share is small once the travel is paced', col('blitz 15%', '=0') < 0.08, col('blitz 15%', '=0'));
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the action block holds only keys Chrome reads there; the options page comes from options_ui (BACKGROUND1-2)
    const man = JSON.parse(fs.readFileSync(ROOT + '/manifest.json', 'utf8'));
    const allowed = ['default_icon', 'default_title', 'default_popup', 'default_state'];
    const extra = Object.keys(man.action || {}).filter(k => !allowed.includes(k));
    ok('BACKGROUND1-2 (3.1.337): manifest "action" carries no key Chrome ignores there (options_page was dead)', extra.length === 0, extra);
    ok('BACKGROUND1-2 (3.1.337): ...the options page is still declared by options_ui',
       man.options_ui && man.options_ui.page === 'src/options/options.html' && man.options_ui.open_in_tab === true, man.options_ui); }
{
    // think-oracle section 5 (the move-class multiplier) must not claim "no rail bite" and must
    // report the class factor off the draw BEFORE the rails. Runs the real statistics helpers and
    // the real section 5 against a stubbed drawCell whose emitted thinks are shaved 15% by a rail,
    // as hz_clock_rail's 12 s cap at a full 3+0 clock does to the longer classes.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/think-oracle.mjs', 'utf8');
    const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) throw new Error('think-oracle anchor moved: ' + (a < 0 ? from : to)); return src.slice(a, b); };
    const stats = ['mean', 'q', 'logsd', 'lag1', 'share', 'RAIL_JITTER', 'onRail', 'tableMean', 'n0', 'pct', 'clk'].map(n => declSrc(src, n)).join('\n') + '\n';
    const sec5 = cut('// --- 5. the move-class multiplier', '// --- 6. the other think path');
    const FACT = [0.90, 1.14, 1.28, 1.39, 1.41];
    const lines = [];
    const box = vm.createContext({
        console: {log: (s) => lines.push(String(s))},
        vm: {runInContext: () => 0.25}, ctx: {hz_clock_bin: () => 0},
        TBL: {cls: {blitz: FACT}, mean: {blitz: {m: [1]}}},
        TCS: [['blitz', 180, 0]],
        drawCell: (base, inc, frac, cls) => {
            // table mean is 1000 ms (est 100 x 1 / 100 x 1000); raw sits AT the factor, out 15% under it
            const raw = [], out = [];
            for (let i = 0; i < 100; i++) { raw.push(FACT[cls] * 1000); out.push(Math.round(FACT[cls] * 850)); }
            return {x: {tc: 'blitz', est: 100, phase: 'm', frac: 1}, out, raw, rail: 12000, travel: 0};
        },
    });
    vm.runInContext(stats + '\n' + sec5, box);
    const text = lines.join('\n');
    ok('THINKORACLE-1 (3.1.337): section 5 no longer labels itself "no rail bite"', !/no rail bite/.test(text), lines[0]);
    const rows = lines.filter(l => /^\s+(good|2-5%|inaccuracy|mistake|blunder)\s/.test(l));
    ok('THINKORACLE-1 (3.1.337): section 5 prints one row per class', rows.length === 5, rows.length);
    ok('THINKORACLE-1 (3.1.337): each row reports the pre-rail draw against the table (raw x tbl = factor)',
        rows.length === 5 && rows.every((l, i) => l.includes(FACT[i].toFixed(3))), rows);
    ok('THINKORACLE-1 (3.1.337): the emitted, rail-shaved ratio is still printed beside it',
        rows.length === 5 && rows.every((l, i) => l.includes((Math.round(FACT[i] * 850) / 1000).toFixed(3))), rows);
}
{
    // think-oracle's header points to "the report at the bottom of this header" for the inputs it
    // supplies (phase, kind mix, move class, slider). The report must exist there, and it must say
    // that the panel never passes a null class, the caveat sections 1-4 depend on.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/think-oracle.mjs', 'utf8');
    const end = src.indexOf('\nimport ');
    const header = src.slice(0, end);
    const pointer = /see the report/.test(header);
    const at = header.indexOf('THE REPORT');
    const report = at >= 0 ? header.slice(at) : '';
    ok('THINKORACLE-2 (3.1.337): the header holds the report its pointer promises', !pointer || at >= 0, header.split('\n').slice(-4));
    ok('THINKORACLE-2 (3.1.337): the report sits at the bottom of the header, after the Run lines',
        at > header.indexOf('// Run:'), at);
    ok('THINKORACLE-2 (3.1.337): the report covers phase, kind, class and the slider',
        ['phase', 'kind', 'class', 'slider'].every(w => new RegExp('^//\\s+' + w + '\\s', 'm').test(report)), report.slice(0, 200));
    ok('THINKORACLE-2 (3.1.337): the report says the panel never passes a null class',
        /NEVER passes null/.test(report) && /hz_drop_class/.test(report));
    // and the claim it makes is true of the shipped caller
    const popup = panelSource();
    const call = popup.match(/const cls = played \? hz_drop_class\([^\n]*\) : (\w+);/);
    ok('THINKORACLE-2 (3.1.337): humanize_pick passes a class, never null', call && call[1] === '0', call && call[0]);
}
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // cdpMove waits for each point before sending it, so the first mousemove lands one slot after the
    // oracle's clock 0. The rate must be the cadence of the points themselves, (n-1) gaps over the
    // span from the first point to the last, as test/record-cursor.html measures it. Dividing by a
    // span that included the lead-in read the 80px row ~7.7% low.
    const decl = (file, name) => declSrc(fs.readFileSync(ROOT + '/' + file, 'utf8'), name);
    // a canned stream with a 14 ms lead-in: 13 points 14 ms apart, from t=14 to t=182
    const pts = Array.from({length: 13}, (_, i) => ({t: 14 + i * 14, x: i * 10, y: 0}));
    const oc = vm.createContext({Math});
    vm.runInContext(decl('test/cursor-oracle.mjs', 'shape'), oc);
    const o = oc.shape(pts, 120);
    ok('CURSORORACLE-1 (3.1.337): oracle rate/s ignores the lead-in before the first mousemove', Math.abs(o.rate - 12 / 0.168) < 1e-9, o.rate);
    const rc = vm.createContext({Math, MIN_MOVES: 5, MIN_DIST: 30, OVERSHOOT_PX: 3});
    vm.runInContext(decl('test/record-cursor.html', 'shape'), rc);
    const r = rc.shape(pts, {ox: 0, oy: 0, cx: 120, cy: 0, dist: 120});
    ok('CURSORORACLE-1 (3.1.337): oracle and recorder rate agree on the same samples', r && Math.abs(o.rate - r.rate) < 1e-9, [o.rate, r && r.rate]);

    // The same, on the REAL cdpMove with the oracle's stubs: the 80px/200ms row.
    const points = [];
    let clock = 0;
    const ctx = vm.createContext({
        Math, Date: {now: () => clock}, console: {log() {}, warn() {}},
        cdpDispatch: async (_t, e) => { points.push({t: clock, x: e.x, y: e.y}); },
        cdpSleep: async (ms) => { clock += ms; },
        pacedCalls: 0, pacedTotalMs: 0, stepCostMs: () => 16,
        moveStalled: new Map(), lastDrawn: new Map(),
    });
    vm.runInContext(['pathSteps', 'CDP_SNAP_MS', 'CDP_STEP_JITTER', 'STEP_JITTER', 'STEP_SKIP', 'easeAim', 'bezPoint', 'cdpMove', 'hoverRuns', 'driftTargets', 'stopHover', 'cdpHover']
        .map(n => decl('src/scripts/background-script.js', n)).join('\n'), ctx);
    let worst = 0, lead = 0;
    for (let i = 0; i < 30; i++) {
        points.length = 0; clock = 0;
        await ctx.cdpMove({tabId: 1}, 0, 0, 80, 0, 200);
        const p = points.slice(), n = p.length;
        const truth = (n - 1) / ((p[n - 1].t - p[0].t) / 1000);
        lead = Math.max(lead, p[0].t);
        worst = Math.max(worst, Math.abs(oc.shape(p, 80).rate - truth) / truth);
    }
    ok('CURSORORACLE-1 (3.1.337): the real path has a lead-in (precondition)', lead > 0, lead);
    ok('CURSORORACLE-1 (3.1.337): oracle rate on the real 80px path is the points\' own cadence', worst < 1e-9, worst);
})().catch((e) => { fails++; console.log('FAIL CURSORORACLE-1 (3.1.337): block threw  (got ' + JSON.stringify(String(e)) + ')'); });
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The oracle's click-table comment quotes the hold and dwell medians. It said HOLD_MED_MS 85 after
    // the refit to 83, so a reader checking hold_p50 against it saw a drift that did not exist. Every
    // "<NAME>_MED_MS <n>" the oracle quotes must equal the constant in background-script.js.
    const oracle = fs.readFileSync(ROOT + '/test/cursor-oracle.mjs', 'utf8');
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const quoted = [...oracle.matchAll(/\b(HOLD_MED_MS|DWELL_MED_MS) (\d+)\b/g)].map(m => [m[1], Number(m[2])]);
    const real = (name) => { const m = new RegExp(`\\b${name} = (\\d+)`).exec(bg); return m ? Number(m[1]) : NaN; };
    ok('CURSORORACLE-2 (3.1.337): the oracle still quotes the hold median', quoted.some(([n]) => n === 'HOLD_MED_MS'), quoted);
    const stale = quoted.filter(([n, v]) => real(n) !== v);
    ok('CURSORORACLE-2 (3.1.337): every median the oracle quotes matches background-script.js', stale.length === 0, stale.map(([n, v]) => `${n} ${v} vs ${real(n)}`));
})();
// RECORDCURSOR-1 (audit 3.1.337): the board's drag threshold is travel from the press, not offset from the square centre.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const handler = (type) => {
        const s = src.indexOf("boardEl.addEventListener('" + type + "',");
        if (s < 0) throw new Error('missing ' + type + ' handler');
        return src.slice(s, src.indexOf('\n});', s) + 4) + '\n';
    };
    const hold = (src.match(/const HOLD_DRAG_PX = [^;]+;/) || [''])[0] + '\n';
    const mk = (mode) => {
        const cls = () => ({add() {}, remove() {}});
        const board = {};
        for (const sq of ['e2', 'e4']) board[sq] = {el: {classList: cls()}, glyph: {textContent: 'p'}};
        const ctx = {
            Math, Object, log: [{t: 0, type: 'pointerdown'}], trials: [], gThinks: [], gMoveNo: 0, gTurnStart: 0,
            gThinkTaken: true, mode, gpos: {turn: 'w'}, gOver: null, gSide: 'w', gSel: null, gDrag: null, drag: null,
            pieces: {e2: 'P'}, board, ghost: {style: {}}, GLYPH: {P: 'p'}, openTrial: null,
            isW: (p) => p >= 'A' && p <= 'Z', sqAt: () => 'e2', centre: () => ({x: 100, y: 100}),
            gCloseJourney() {}, gOpenJourney() {}, gRecordThink() {}, render() {},
            boardEl: {addEventListener(t, h) { ctx['on_' + t] = h; }},
        };
        vm.createContext(ctx);
        vm.runInContext(hold + handler('pointerdown') + handler('pointermove'), ctx);
        return ctx;
    };
    for (const [mode, key] of [['game', 'gDrag'], ['free', 'drag']]) {
        // press 15px left of the centre, then a 1px wobble: a click, not a drag
        const a = mk(mode);
        a.on_pointerdown({button: 0, clientX: 85, clientY: 100});
        a.on_pointermove({clientX: 86, clientY: 100});
        const da = vm.runInContext(key, a);
        ok(`RECORDCURSOR-1 (3.1.337): ${mode}: an off-centre press with a 1px wobble stays a click`, da && da.moved === false, da);
        ok(`RECORDCURSOR-1 (3.1.337): ${mode}: the ghost stays hidden`, a.ghost.style.display !== 'block', a.ghost.style);
        // a press on the centre that travels 12px is a drag
        const b = mk(mode);
        b.on_pointerdown({button: 0, clientX: 100, clientY: 100});
        b.on_pointermove({clientX: 112, clientY: 100});
        const db = vm.runInContext(key, b);
        ok(`RECORDCURSOR-1 (3.1.337): ${mode}: 12px of travel from the press is a drag`, db && db.moved === true, db);
    }
})();
// RECORDCURSOR-2 (audit 3.1.337): a think in unbroken motion is left out of the think stats, not counted as a dead think.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => { try { return '\n' + declSrc(src, name); } catch (e) { return ''; } };
    const PAUSE = Number((src.match(/const PAUSE_MS = (\d+);/) || [])[1]);
    const run = (log, turnStart) => {
        const ctx = {log, gJourney: {startIdx: 0, ox: 0, oy: 0, tOpen: turnStart}, gTurnStart: turnStart, gThinks: [], gMoveNo: 0,
                     PAUSE_MS: PAUSE, MIN_DIST: 30, capped: false, trialSeq: 0, trials: [], performance: {now: () => 9999}, Math,
                     centre: () => ({x: 400, y: 0}), rectOf: () => ({}), nearestBand: () => 360};
        vm.createContext(ctx);
        vm.runInContext(fn('gRecordThink') + fn('gCloseJourney') + fn('scoredThinks'), ctx);
        ctx.gRecordThink(log.length - 1);
        ctx.gCloseJourney('e4', log.length - 1, 'pickup');
        const scored = typeof ctx.scoredThinks === 'function' ? ctx.scoredThinks() : ctx.gThinks.filter(t => t.think > 0);
        return {row: ctx.gThinks[0], scored, trial: ctx.trials[0]};
    };
    const mm = (t, x, y) => ({t, type: 'mousemove', x, y});
    // the hand is already moving when the engine replies at t=1000 and wanders for 2 s without a 250 ms stop
    const a = [];
    for (let t = 1005; t <= 3000; t += 20) a.push(mm(t, (t - 1005) / 5, 0));
    a.push({t: 3010, type: 'pointerdown', x: 400, y: 0});
    const ra = run(a, 1000);
    const deadA = ra.scored.filter(t => t.samples === 0).length;
    ok('RECORDCURSOR-2 (3.1.337): a think in unbroken motion is not counted as a dead think', deadA === 0, ra.row);
    ok('RECORDCURSOR-2 (3.1.337): the row is kept in the per-move list and marked', ra.row && ra.row.continuous === true, ra.row);
    ok('RECORDCURSOR-2 (3.1.337): the wander+flight pickup is not scored as one flight', ra.trial && ra.trial.scorable === false, ra.trial);
    // a first mousemove stamped before the reply (created during the search) is the same case
    const b = [mm(995, 0, 0)];
    for (let t = 1010; t <= 2000; t += 20) b.push(mm(t, (t - 1010) / 3, 0));
    b.push({t: 2010, type: 'pointerdown', x: 330, y: 0});
    const rb = run(b, 1000);
    ok('RECORDCURSOR-2 (3.1.337): an early-stamped first sample is marked too', rb.row && rb.row.continuous === true, rb.row);
    // a real rest then one unbroken approach is still a dead think and its flight is scorable
    const c = [];
    for (let t = 4000; t <= 4300; t += 10) c.push(mm(t, (t - 4000) * 1.3, 0));
    c.push({t: 4310, type: 'pointerdown', x: 390, y: 0});
    const rc = run(c, 1000);
    ok('RECORDCURSOR-2 (3.1.337): rest then approach stays a dead think', rc.scored.length === 1 && rc.scored[0].samples === 0 && !rc.row.continuous, rc.row);
    ok('RECORDCURSOR-2 (3.1.337): rest then approach keeps its flight scorable', rc.trial && rc.trial.scorable === true, rc.trial);
    // draw() and the JSON export read the same filtered list
    const draw = fn('draw');
    ok('RECORDCURSOR-2 (3.1.337): draw() uses scoredThinks()', /const T = scoredThinks\(\);/.test(draw));
    ok('RECORDCURSOR-2 (3.1.337): no think stat still filters gThinks on think > 0 alone', !/gThinks\.filter\(t => t\.think > 0\)/.test(src));
})();
// RECORDCURSOR-3 (audit 3.1.337): once the event cap stops the log, no trial or think row is added against the frozen log.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const mk = () => {
        const ctx = {
            Math, log: [], capped: false, MAX_EVENTS: 4, openTrial: null, lastPos: null, mode: 'game',
            trials: [], trialSeq: 0, gThinks: [], gMoveNo: 0, gTurnStart: 0, gJourney: null, PAUSE_MS: 250, MIN_DIST: 30,
            performance: {now: () => 5000}, setStatus() {},
            centre: () => ({x: 100, y: 0}), rectOf: () => ({}), nearestBand: () => 60,
        };
        vm.createContext(ctx);
        vm.runInContext(fn('record') + fn('closeTrial') + fn('gOpenJourney') + fn('gCloseJourney') + fn('gRecordThink'), ctx);
        return ctx;
    };
    const ev = (t) => ({type: 'mousemove', timeStamp: t, clientX: t, clientY: 0, isTrusted: true});
    // before the cap a move records its think and both journeys
    const a = mk();
    a.gOpenJourney();
    a.record(ev(10)); a.record(ev(20));
    a.gRecordThink(a.log.length - 1); a.gCloseJourney('e2', a.log.length - 1, 'pickup');
    ok('RECORDCURSOR-3 (3.1.337): before the cap the pickup records a think and a trial', a.gThinks.length === 1 && a.trials.length === 1, {thinks: a.gThinks.length, trials: a.trials.length});
    // fill to the cap, then play on
    a.record(ev(30)); a.record(ev(40)); a.record(ev(50));
    ok('RECORDCURSOR-3 (3.1.337): the cap stops the log', a.capped === true && a.log.length === 4, a.log.length);
    a.gOpenJourney();
    a.gRecordThink(a.log.length - 1); a.gCloseJourney('e4', a.log.length - 1, 'pickup');
    a.gOpenJourney(); a.gCloseJourney('e5', a.log.length - 1, 'drop');
    ok('RECORDCURSOR-3 (3.1.337): after the cap no think row is added', a.gThinks.length === 1, a.gThinks);
    ok('RECORDCURSOR-3 (3.1.337): after the cap no game trial is added', a.trials.length === 1, a.trials.length);
    // targets mode: a click after the cap closes the trial without scoring it
    a.openTrial = {id: 9, sq: 'b2', startIdx: a.log.length};
    a.closeTrial(a.log.length - 1, true);
    ok('RECORDCURSOR-3 (3.1.337): after the cap no target trial is added', a.trials.length === 1 && a.openTrial === null, a.trials.length);
})();
// RECORDCURSOR-4 (audit 3.1.337): an abandoned target trial does not hand its id to the next trial.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const board = {};
    'abcdefgh'.split('').forEach((f, c) => { for (let r = 1; r <= 8; r++) board[f + r] = {el: {classList: {add() {}, remove() {}}}, c, r}; });
    const ctx = {
        Math, Object, log: [], trials: [], openTrial: null, lastPos: {x: 0, y: 0}, capped: false, trialSeq: 0,
        SQ: 60, MIN_DIST: 30, board, gJourney: null, performance: {now: () => 0},
        clearHot() {}, nextBand: () => 120, nearestBand: () => 120,
        centre: (sq) => ({x: board[sq].c * 60 + 30, y: (8 - board[sq].r) * 60 + 30}), rectOf: () => ({}),
    };
    vm.createContext(ctx);
    vm.runInContext(fn('nextTarget') + fn('closeTrial') + fn('gOpenJourney') + fn('gCloseJourney'), ctx);
    const ids = [];
    ctx.nextTarget(); ids.push(ctx.openTrial.id);
    ctx.closeTrial(0, true);                      // trial scored
    ctx.nextTarget(); ids.push(ctx.openTrial.id);
    ctx.closeTrial(null, false);                  // mode switch: abandoned
    ctx.nextTarget(); ids.push(ctx.openTrial.id);
    ctx.closeTrial(1, true);
    ok('RECORDCURSOR-4 (3.1.337): an abandoned trial\'s id is not reused', new Set(ids).size === 3, ids);
    ctx.gOpenJourney(); ctx.gCloseJourney('e4', 2, 'pickup');
    const all = ids.concat(ctx.trials.map(t => t.id));
    ok('RECORDCURSOR-4 (3.1.337): a game journey after it gets a fresh id too', new Set(all).size === 4, ctx.trials.map(t => t.id));
    ok('RECORDCURSOR-4 (3.1.337): Clear log restarts the id counter', /trialSeq = 0;/.test(src.slice(src.indexOf("getElementById('reset')"))));
})();
// RECORDCURSOR-5 (audit 3.1.337): the live redraw waits for a rest and sorts each spread array once.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => { try { return '\n' + declSrc(src, name); } catch (e) { return ''; } };
    const line = (re) => { const m = src.match(re); return m ? m[0] + '\n' : ''; };
    // the timer: no redraw while the hand moved within PAUSE_MS, a redraw once it rests
    let now = 0, draws = 0;
    const ctx = {Math, log: [], mode: 'game', PAUSE_MS: 250, performance: {now: () => now}, draw: () => { draws++; }};
    vm.createContext(ctx);
    vm.runInContext(fn('liveTick'), ctx);
    const tick = typeof ctx.liveTick === 'function' ? ctx.liveTick : null;
    ok('RECORDCURSOR-5 (3.1.337): the live redraw is a named liveTick on the 700 ms timer', !!tick && /setInterval\(liveTick, 700\)/.test(src));
    if (tick) {
        ctx.log.push({t: 1000, type: 'mousemove'});
        now = 1100; tick();
        ok('RECORDCURSOR-5 (3.1.337): no redraw 100 ms after a mousemove', draws === 0, draws);
        now = 1400; tick();
        ok('RECORDCURSOR-5 (3.1.337): a redraw once the hand has rested past PAUSE_MS', draws === 1, draws);
        ctx.mode = 'idle'; ctx.log.length = 0; tick();
        ok('RECORDCURSOR-5 (3.1.337): nothing to draw when idle with an empty log', draws === 1, draws);
    }
    // spread: one sort per array, same percentiles as before
    const sctx = {Math, Number, Float64Array, cells: null};
    vm.createContext(sctx);
    vm.runInContext(line(/const sorted = [^\n]+/).replace('const sorted', 'var sorted') + fn('pct') + fn('pctSorted')
        + "const f = (x, d) => (x === null || x === undefined || Number.isNaN(x)) ? '-' : Number(x).toFixed(d === undefined ? 2 : d);\n"
        + 'function row(tbody, c) { cells = c; }\n' + fn('spread'), sctx);
    let sorts = 0;
    vm.runInContext('sorted = ((s) => (a) => { __count(); return s(a); })(sorted);', Object.assign(sctx, {__count: () => { sorts++; }}));
    const arr = [];
    for (let i = 0; i < 1001; i++) arr.push((i * 7919) % 1001 + 0.5);
    sctx.spread(null, 'dt_ms', arr, 2, '');
    ok('RECORDCURSOR-5 (3.1.337): spread sorts its array once, not once per percentile', sorts === 1, sorts);
    ok('RECORDCURSOR-5 (3.1.337): spread percentiles unchanged', JSON.stringify(sctx.cells.slice(1, 5)) === JSON.stringify(['100.50', '500.50', '900.50', 1001]), sctx.cells);
    ok('RECORDCURSOR-5 (3.1.337): pct still interpolates', sctx.pct([4, 1, 3, 2], 0.5) === 2.5 && sctx.pct([], 0.5) === null, sctx.pct([4, 1, 3, 2], 0.5));
})();
// RECORDCURSOR-6 (audit 3.1.337): 'target trials' and its hit/miss tally count target trials only, not game journeys.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const line = (re) => { const m = src.match(re); if (!m) throw new Error('missing ' + re); return m[0] + '\n'; };
    const code = ['SQ', 'OVERSHOOT_PX', 'PAUSE_MS', 'MIN_MOVES', 'MIN_DIST', 'DIST_BANDS', 'HOLD_DRAG_PX']
        .map(n => line(new RegExp('const ' + n + ' = [^;]+;'))).join('')
        + line(/const nearestBand = [^\n]+/)
        + fn('shape') + fn('trimApproach') + fn('analyse');
    const log = [{t: 0, type: 'pointerdown', x: 0, y: 0, pid: 1, btn: 0, pr: 0.5}];
    const base = {sq: 'x', band: 60, dist: 60, ox: 0, oy: 0, scorable: false, cx: 60, cy: 0, rect: {l: 30, t: -30, r: 90, b: 30},
                  startIdx: 0, endIdx: 1, pressIdx: 0};
    const trials = [
        Object.assign({id: 1, hit: true}, base), Object.assign({id: 2, hit: false}, base), Object.assign({id: 3, hit: true}, base),
    ];
    for (let i = 0; i < 6; i++) trials.push(Object.assign({id: 4 + i, hit: true, game: true, kind: i % 2 ? 'drop' : 'pickup', trimmed: true}, base));
    const ctx = {log, trials, Math, Object, Number};
    vm.createContext(ctx);
    vm.runInContext(code, ctx);
    const a = vm.runInContext('analyse()', ctx);
    ok('RECORDCURSOR-6 (3.1.337): target trials leave game journeys out', a.trials === 3, a.trials);
    ok('RECORDCURSOR-6 (3.1.337): target hits leave game journeys out', a.hits === 2, a.hits);
    ok('RECORDCURSOR-6 (3.1.337): game journeys are counted on their own', a.gameJourneys === 6, a.gameJourneys);
    ok('RECORDCURSOR-6 (3.1.337): the JSON session reports game journeys separately', /game_journeys: a\.gameJourneys/.test(src));
})();
// RECORDCURSOR-7 (audit 3.1.337): Clear log restarts recorded_at and clears the old game line.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const fn = (name) => '\n' + declSrc(src, name);
    const hs = src.indexOf("document.getElementById('reset').addEventListener(");
    const handler = src.slice(hs, src.indexOf('\n});', hs) + 4);
    const gameLine = {textContent: 'move 14  your turn   you 0:41.2   engine 0:50.0', className: 'warn'};
    let onReset = null;
    const ctx = {
        Math, Date, log: [1, 2, 3], trials: [1], openTrial: null, capped: false, trialSeq: 3,
        modeMs: {idle: 5, targets: 5, free: 5, game: 5}, modeSince: 0, gThinks: [1], gpos: {turn: 'w'}, gOver: null,
        gSel: null, gDrag: null, gJourney: null, t0Wall: new Date(0),
        performance: {now: () => 0}, confirm: () => true, buildBoard() {}, setMode() {},
        gameLineEl: () => gameLine,
        document: {getElementById: () => ({addEventListener(t, h) { onReset = h; }})},
    };
    vm.createContext(ctx);
    vm.runInContext(fn('gameStatus') + handler, ctx);
    onReset();
    const t0 = vm.runInContext('t0Wall', ctx);
    ok('RECORDCURSOR-7 (3.1.337): Clear log restarts recorded_at', t0 instanceof ctx.Date && t0.getTime() > 0, t0);
    ok('RECORDCURSOR-7 (3.1.337): Clear log clears the old game line', gameLine.textContent === 'No game. Press New game.', gameLine.textContent);
    ok('RECORDCURSOR-7 (3.1.337): a cleared Game over line drops its warn style', gameLine.className === 'note', gameLine.className);
    ok('RECORDCURSOR-7 (3.1.337): t0Wall is reassignable', /\nlet t0Wall = new Date\(\);/.test(src));
})();
// RECORDCURSOR-8 (audit 3.1.337): the level comment matches what the depth-0 level 2 search can see.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/record-cursor.html', 'utf8');
    const s = src.indexOf('// ---- the opponent'), e = src.indexOf('const VAL = ', s);
    const doc = src.slice(s, e);
    ok('RECORDCURSOR-8 (3.1.337): level 2 is not claimed to avoid recaptures', !/do not walk into an obvious recapture/.test(doc), doc);
    ok('RECORDCURSOR-8 (3.1.337): level 2 is documented as blind to the reply', /2\s+one ply[\s\S]{0,300}never looks at the reply[\s\S]{0,200}walks into recaptures/.test(doc), doc);
    ok('RECORDCURSOR-8 (3.1.337): botMove still runs level 2 at depth 0', /const depth = level >= 3 \? 2 : 0;/.test(src));
})();
// ---- G8: the humanize study's shared definitions and helpers (tools/humanize-study), against the JS they port ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const py = String.raw`import hashlib, io, json, math, os, sys, tempfile, shutil
sys.path.insert(0, sys.argv[1])
try:
    import chess
except ImportError:
    print(json.dumps({'skip': 'no python-chess'})); sys.exit(0)
import study_core as sc, accounts, aggregate, tables, extract
out = {}
CPS = (-100000, -99990, -3000, -2000, -500, -100, -1, 0, 1, 37, 100, 500, 1999, 2000, 2500, 99001, 100000)
out['win'] = [round(sc.win_percent(c), 9) for c in CPS]
out['region'] = [[[sc.phase_region_score(y, w, b) for b in range(6)] for w in range(6)] for y in range(1, 9)]
out['severity'] = [sc.severity(d) for d in (0, 4.99, 5, 9.99, 10, 19.99, 20, 80)]
out['panel'] = [sc.panel_class(*a) for a in ((50, 49, False), (50, 44, False), (50, 39, False), (50, 29, False), (50, 10, True),
                                             (80, 54, False), (80, 56, False), (75, 54.9, False), (74.9, 30, False), (90, 85, False))]
out['tc'] = [sc.tc_class(*a) for a in ((15, 0), (29, 0), (30, 0), (0, 1), (60, 0), (179, 0), (180, 0), (120, 2), (479, 0),
                                       (480, 0), (600, 0), (1499, 0), (1500, 0), (1800, 0), (0, 540), (86400, 0))]
out['band'] = [sc.rating_band(e) for e in (100, 599, 600, 799, 1500, 1799, 2799, 2800, 2999, 3500, 1999.9)]
out['winbin'] = [sc.win_bin(c) for c in (-99999, 99999, -1000, -300, -100, 0, 100, 300, 1000)]
out['clock'] = [sc.clock_bin(f) for f in (None, 0, 0.049, 0.05, 0.1, 0.2, 0.349, 0.5, 0.74, 0.99, 1.0, 2.5)]
out['dur'] = [sc.duration_bucket(e) for e in (0, 1, 2, 15, 180, 300, 1800)]
out['mate'] = [sc.mate_bucket(n) for n in (0, 1, -1, 2, -3, 4, 6, 7, -30)]
out['opp'] = [sc.opp_error_bucket(d) for d in (None, 0, 1.99, 2, 4.99, 5, 9.99, 10, 19.99, 20, 70)]
out['fmt'] = [sc.fmt_dur(s) for s in (None, float('nan'), float('inf'), -5, 0, 59.9, 61, 3661, 86399, 90061)]
out['phases'] = [list(sc.game_phases(m)) for m in (
    [(14, False, 0), (12, False, 0), (10, False, 0), (8, False, 0), (6, False, 0)],
    [(14, False, 0), (14, True, 0), (14, False, 0)],
    [(14, False, 0), (14, False, 151), (14, False, 0)],
    [(14, False, 0), (6, False, 0)],
    [(14, False, 0), (14, False, 150)],
    [])]
out['phase_of'] = [sc.phase_of(p, m, e) for p, m, e in ((0, 3, 9), (3, 3, 9), (8, 3, 9), (9, 3, 9), (20, None, None), (5, None, 5), (5, 6, None))]
# phase_metrics: the start position is no midgame marker, and mixedness is skipped on request
b = chess.Board()
mm = (b.occupied & ~b.pawns & ~b.kings).bit_count()
out['metrics'] = [list(sc.phase_metrics(b.occupied_co[chess.WHITE], b.occupied_co[chess.BLACK], mm)),
                  list(sc.phase_metrics(b.occupied_co[chess.WHITE], b.occupied_co[chess.BLACK], mm, False)),
                  list(sc.phase_metrics(chess.BB_E1 | chess.BB_D2, chess.BB_E8, 0))]
class FakeStream:
    def __init__(s, tty): s.tty, s.buf = tty, []
    def isatty(s): return s.tty
    def write(s, x): s.buf.append(x)
    def flush(s): pass
clock = [1000.0]
real_time = sc.time
sc.time = type('T', (), {'time': staticmethod(lambda: clock[0])})
p = sc.Progress('stage', total=200, unit='games', stream=FakeStream(False))
clock[0] = 1010.0
lines = [p.line(50, 'x=1'), p.line(0), sc.Progress('s', stream=FakeStream(False)).line(7)]
p.update(60); p.update(61)          # the first prints, the second is inside plain_every
clock[0] = 1050.0; p.update(80); p.done(200, 'end')
tp = sc.Progress('t', total=10, stream=FakeStream(True))
tp.update(5, 'long extra text'); clock[0] = 1051.0; tp.update(6); tp.done(10)
sc.time = real_time
out['progress'] = [lines, p.stream.buf, tp.stream.buf]
# accounts.py
log = [100.0, 200.0, 700.0, 86400.0 + 50.0]
out['acc_window'] = [list(accounts.window_counts(log, 86400.0 + 100.0)), list(accounts.window_counts([], 5.0))]
out['acc_wait'] = [accounts.wait_needed([0.0] * 5, 10.0, 1, 5, 100), accounts.wait_needed([0.0, 1.0, 2.0], 10.0, 2, 3, 100),
                   accounts.wait_needed([], 0.0, 300, 8000, 120000), accounts.wait_needed([5.0] * 4, 10.0, 1, 100, 4)]
out['acc_eta'] = [accounts.eta_seconds([], 0.0, 0, 300, 1000, 22.5), accounts.eta_seconds([], 0.0, 600, 300, 1000, 22.5),
                  accounts.eta_seconds([0.0] * 900, 100.0, 600, 300, 1000, 22.5)]
out['acc_verdict'] = [accounts.verdict(u) for u in ({}, {'tosViolation': True}, {'disabled': True}, {'tosViolation': True, 'disabled': True})]
out['acc_id'] = [bool(accounts.ID_RE.match(n)) for n in ('magnus', '_old', '-x', 'a' * 30, 'a' * 31, 'Upper', 'sp ace', '')]
d = tempfile.mkdtemp()
st = os.path.join(d, 'st.tsv')
open(st, 'w').write('bob\tok\t300\nann\ttos\t100\n!!\tinvalid\t50\ncut\tok\n')
done, lg = accounts.load_state(st)
out['acc_state'] = [done, lg, list(accounts.load_state(os.path.join(d, 'none.tsv')))]
# aggregate.py
out['agg_abs'] = [aggregate.abs_clock_bin(s) for s in (0, 9.9, 10, 29, 30, 59, 60, 179, 180, 599, 600, 5000)]
out['agg_move'] = [aggregate.move_bin(m) for m in (1, 10, 11, 20, 40, 41, 60, 61, 200)]
out['agg_type'] = [aggregate.type_key(*a) for a in (('hung', '3'), ('hung', '1'), ('mfree', 9), ('mfree', ''), ('quiet', ''), ('amate', 2))]
out['agg_se'] = [round(aggregate.se(k, n), 9) if n > 0 else str(aggregate.se(k, n)) for k, n in ((0, 20), (5, 100), (0, 0), (3, -1))]
a = aggregate.Acc(); a.add(0); a.add(2); a.add(3, 0.5); a.add(1, 2.0)
out['agg_acc'] = [a.n, a.e]
open(st, 'w').write('bob\tok\t1\nann\ttos\t2\nshort\tok\n')
out['agg_verdicts'] = [aggregate.load_verdicts(st), aggregate.load_verdicts(''), aggregate.load_verdicts(os.path.join(d, 'none'))]
shutil.rmtree(d, ignore_errors=True)
# tables.py: IPF fit + the shipped tables on a small deterministic grid
rows = []
for band in (1200, 1600):
    for i, tc in enumerate(tables.TCS):
        for ph in tables.PHASES:
            for win in (0, 2, 4):
                for clk in range(8):
                    n = 1000 + 37 * ((band // 100 + i * 7 + clk * 3 + win) % 11)
                    base = 0.02 + 0.01 * i + 0.004 * clk + 0.003 * win + (0.01 if ph == 'e' else 0)
                    rows.append(dict(band=band, tc=tc, ph=ph, win=win, clk=clk, n=float(n),
                                     e1=round(n * base * 3, 3), e2=round(n * base * 1.5, 3), e3=round(n * base, 3)))
fits = {k: tables.fit(rows, k, iters=20) for k in tables.CLASSES}
t = tables.tables(rows, fits)
blob = json.dumps(t, sort_keys=True)
out['tables_hash'] = hashlib.sha256(blob.encode()).hexdigest()
out['tables_blitz_level'] = [t[k]['level'][b]['blitz'] for k in tables.CLASSES for b in (1200, 1600)]
out['tables_e3_1200'] = t['e3']['level'][1200]
out['tables_phase_blitz'] = t['e1']['phase']['blitz']
# extract.py
out['ex_tc'] = [extract.parse_tc(s) for s in ('180+2', '60+0', '-', None, '1/2', 'a+b')]
tg, end = extract.parse_tags('[Event "Rated"]\n[White "A b"]\n\n1. e4 1-0')
out['ex_tags'] = [tg, end, list(extract.parse_tags('[Event "x"]'))]
see_cases = (('4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1', 'e4d5'), ('4k3/2p5/3p4/4P3/8/8/8/4K3 w - - 0 1', 'e5d6'),
             ('4k3/8/2n5/3q4/4P3/8/8/4K3 w - - 0 1', 'e4d5'), ('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', 'e5d6'),
             ('4k3/8/2n5/3q4/8/8/8/3QK3 w - - 0 1', 'd1d5'))
out['ex_see'] = [extract.see(chess.Board(f), chess.Move.from_uci(m)) for f, m in see_cases]
out['ex_best_see'] = [extract.best_capture_see(chess.Board(f)) for f, _ in see_cases] + [extract.best_capture_see(chess.Board())]
PGN = ('[Event "Rated Blitz tournament"]\n[Site "https://lichess.org/abcd1234"]\n[White "Alice"]\n[Black "Bob"]\n'
       '[Result "0-1"]\n[WhiteElo "1500"]\n[BlackElo "1620"]\n[TimeControl "180+2"]\n[Termination "Normal"]\n\n'
       '1. e4 { [%eval 0.3] [%clk 0:03:00] } 1... e5 { [%eval 0.3] [%clk 0:03:00] } '
       '2. Nf3 { [%eval 0.25] [%clk 0:02:58] } 2... Nc6 { [%eval 0.3] [%clk 0:02:57] } '
       '3. Bc4 { [%eval 0.2] [%clk 0:02:55] } 3... Nd4?! { [%eval 0.8] [%clk 0:02:50] } '
       '4. Nxe5? { [%eval -1.5] [%clk 0:02:40] } 4... Qg5 { [%eval -1.4] [%clk 0:02:45] } '
       '5. Nxf7?? { [%eval -6.0] [%clk 0:02:30] } 5... Qxg2 { [%eval -6.0] [%clk 0:02:44] } '
       '6. Rf1 { [%eval -7.0] [%clk 0:02:20] } 6... Qxe4+ { [%eval #-2] [%clk 0:02:43] } '
       '7. Be2 { [%eval #-1] [%clk 0:02:10] } 7... Nf3# { [%clk 0:02:42] } 0-1\n')
r = extract.analyse_game('abcd1234', PGN)
out['ex_game'] = [r[0], r[2], r[3].split('\n'), r[4], hashlib.sha256(r[3].encode()).hexdigest()]
out['ex_drops'] = [extract.analyse_game('g1', PGN.replace(' 0-1\n', '\n'))[2], extract.analyse_game('g2', PGN[:PGN.index('4. Nxe5')] + ' 0-1')[2],
                   extract.analyse_game('g3', '[Event "x"]'), extract.analyse_game('g4', PGN.replace('2. Nf3', '2. Nf6'))[2]]
stats = {'bytes': 0, 'truncated_tail': 0}
games = b'[Event "a"]\n\n1. e4 1-0\n\n[Event "b"]\n\n1. d4 *\n\n[Event "c"]\n\n1. c4 c5'
extract.CHUNK, real_chunk = 9, extract.CHUNK
out['ex_iter'] = [[g.decode() for g in extract.iter_games(io.BytesIO(games), stats)], stats]
extract.CHUNK = real_chunk
H = {b'TimeControl': b'180+0', b'WhiteElo': b'1500', b'BlackElo': b'1600'}
def w(**kw):
    h = dict(H)
    h.update({k.encode(): v for k, v in kw.items()})
    return h
out['ex_filter'] = [list(extract.header_filter(h)) for h in (
    H, w(WhiteTitle=b'BOT'), w(Termination=b'Abandoned'), w(FEN=b'x'), w(Variant=b'Atomic'), w(TimeControl=b'-'),
    w(TimeControl=b'0+600'), {b'TimeControl': b'60+0', b'WhiteElo': b'?', b'BlackElo': b'1'},
    w(Variant=b'Standard', Termination=b'Time forfeit'))]
print(json.dumps(out))
`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/tools/humanize-study']);
    let o = {}; try { o = JSON.parse(r.stdout); } catch (e) { o = {err: (r.stderr || '').slice(-600)}; }
    if (r.error || o.skip) { console.log('ok   G8: humanize study checks skipped (' + (r.error ? 'no python3' : o.skip) + ')'); return; }
    const J = JSON.stringify;
    // the JS originals the study ports: classify-core.js winPercent and review-core.js phaseRegionScore
    const cc = fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8');
    const rc = fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8');
    const js = vm.createContext({});
    js.self = js;
    vm.runInContext(cc, js);
    vm.runInContext(['PHASE_REGION_SCORE', 'phaseRegionScore'].map(n => declSrc(rc, n)).join('\n') + '\n', js);
    js.winPercent = js.MephistoClassify.winPercent;
    const CPS = [-100000, -99990, -3000, -2000, -500, -100, -1, 0, 1, 37, 100, 500, 1999, 2000, 2500, 99001, 100000];
    const jsWin = CPS.map(c => Math.round(js.winPercent(c) * 1e9) / 1e9);
    ok('G8: study_core.win_percent equals classify-core.js winPercent (clamp, mate, every sign)', J(o.win) === J(jsWin), [o.win, jsWin]);
    const jsRegion = [1, 2, 3, 4, 5, 6, 7, 8].map(y => [0, 1, 2, 3, 4, 5].map(w => [0, 1, 2, 3, 4, 5].map(b => js.phaseRegionScore(y, w, b))));
    ok('G8: study_core.phase_region_score equals review-core.js phaseRegionScore for every y, white and black count', J(o.region) === J(jsRegion));
    ok('G8: severity bands are 5 / 10 / 20 win% lost', J(o.severity) === J([0, 0, 1, 1, 2, 2, 3, 3]), o.severity);
    ok('G8: panel_class: drop bands, forced first, and a won position let go is a miss',
       J(o.panel) === J(['-', 'i', 'm', 'b', 'f', 'x', 'b', 'x', 'b', 'i']), o.panel);
    ok('G8: tc_class uses base + 40 x increment with the lichess bounds',
       J(o.tc) === J(['ultrabullet', 'ultrabullet', 'bullet', 'bullet', 'bullet', 'bullet', 'blitz', 'blitz', 'blitz', 'rapid', 'rapid', 'rapid',
           'classical', 'classical', 'correspondence', 'correspondence']), o.tc);
    ok('G8: rating_band floors to 200 with one band under 600 and one from 2800', J(o.band) === J([400, 400, 600, 600, 1400, 1600, 2600, 2800, 2800, 2800, 1800]), o.band);
    ok('G8: win_bin bins the mover\'s win% and gives mate its own M+ / M- bin', J(o.winbin) === J(['M-', 'M+', '0', '1', '2', '2', '2', '3', '4']), o.winbin);
    ok('G8: clock_bin: -1 with no clock, then the edge bins, 7 at or past a full clock', J(o.clock) === J([-1, 0, 0, 1, 2, 3, 3, 5, 5, 6, 7, 7]), o.clock);
    ok('G8: duration_bucket and mate_bucket', J(o.dur) === J([0, 0, 2, 8, 15, 16, 22]) && J(o.mate) === J(['1', '1', '1', '2', '3', '4-6', '4-6', '7+', '7+']), [o.dur, o.mate]);
    ok('G8: opp_error_bucket on the panel bands', J(o.opp) === J(['none', '<2', '<2', '2-5', '2-5', '5-10', '5-10', '10-20', '10-20', '20+', '20+']), o.opp);
    ok('G8: fmt_dur: placeholder for none / nan / inf, days only when there are any',
       J(o.fmt) === J(['--:--:--', '--:--:--', '--:--:--', '0:00:00', '0:00:00', '0:00:59', '0:01:01', '1:01:01', '23:59:59', '1d 1:01:01']), o.fmt);
    ok('G8: game_phases finds the midgame and endgame, and drops a midgame that does not come first',
       J(o.phases) === J([[2, 4], [1, null], [1, null], [null, 1], [null, null], [null, null]]), o.phases);
    ok('G8: phase_of', J(o.phase_of) === J(['o', 'm', 'm', 'e', 'o', 'e', 'o']), o.phase_of);
    ok('G8: phase_metrics on the start position, with mixedness skipped on request, and a sparse back rank',
       J(o.metrics) === J([[14, false, 0], [14, false, 0], [0, true, 46]]), o.metrics);
    const pg = o.progress || [];
    ok('G8: Progress.line: stage, %, count/total, rate, elapsed, ETA, extra; n/a ETA with no total',
       J(pg[0]) === J(['[stage]  25.0% 50/200 games | 5.0/s | elapsed 0:00:10 | ETA 0:00:30 | x=1',
           '[stage]   0.0% 0/200 games | 0.0/s | elapsed 0:00:10 | ETA --:--:--', '[s] 7 items | 0.0/s | elapsed 0:00:00 | ETA n/a']), pg[0]);
    ok('G8: ...piped output is one plain line per interval (the second update inside it prints nothing) and done always prints',
       J(pg[1]) === J(['[stage]  30.0% 60/200 games | 6.0/s | elapsed 0:00:10 | ETA 0:00:23\n', '[stage]  40.0% 80/200 games | 1.6/s | elapsed 0:00:50 | ETA 0:01:15\n',
           '[stage] 100.0% 200/200 games | 4.0/s | elapsed 0:00:50 | ETA 0:00:00 | end\n']), pg[1]);
    ok('G8: ...a TTY gets \\r lines padded over the longer previous one, and a newline at done',
       J(pg[2]) === J(['\r[t]  50.0% 5/10 items | 0.0/s | elapsed 0:00:00 | ETA 0:00:00 | long extra text',
           '\r[t]  60.0% 6/10 items | 6.0/s | elapsed 0:00:01 | ETA 0:00:00                  ', '\r[t] 100.0% 10/10 items | 10.0/s | elapsed 0:00:01 | ETA 0:00:00', '\n']), pg[2]);
    ok('G8: accounts window_counts counts the 24 h and 10 min windows', J(o.acc_window) === J([[4, 1], [0, 0]]), o.acc_window);
    ok('G8: accounts wait_needed waits for the oldest entries to age out of whichever window is full',
       J(o.acc_wait) === J([590, 591, 0, 86395]), o.acc_wait);
    ok('G8: accounts eta_seconds: paced within today\'s allowance, a day per further allowance past it', J(o.acc_eta) === J([0, 45, 86337.5]), o.acc_eta);
    ok('G8: accounts verdict and the lichess id rule (old ids may start with _ or -)',
       J(o.acc_verdict) === J(['ok', 'tos', 'closed', 'closed_tos']) && J(o.acc_id) === J([true, true, true, true, false, false, false, false]), [o.acc_verdict, o.acc_id]);
    ok('G8: accounts load_state skips invalid and cut lines and sorts the request log',
       J(o.acc_state) === J([{bob: 'ok', ann: 'tos'}, [100, 300], [{}, []]]), o.acc_state);
    ok('G8: aggregate abs_clock_bin and move_bin',
       J(o.agg_abs) === J(['<10', '<10', '10-30', '10-30', '30-60', '30-60', '60-180', '60-180', '180-600', '180-600', '600+', '600+'])
       && J(o.agg_move) === J(['1-10', '1-10', '11-20', '11-20', '31-40', '41-60', '41-60', '61+', '61+']), [o.agg_abs, o.agg_move]);
    ok('G8: aggregate type_key splits hung / missed material at a minor piece',
       J(o.agg_type) === J(['hung3+', 'hung1-2', 'mfree3+', 'mfree1-2', 'quiet', 'amate']), o.agg_type);
    ok('G8: aggregate se is never 0 for an empty cell, nan with no moves; Acc counts each severity cumulatively',
       J(o.agg_se) === J([0.03409005, 0.022691419, 'nan', 'nan']) && J(o.agg_acc) === J([4.5, [0, 3.5, 1.5, 0.5]]), [o.agg_se, o.agg_acc]);
    ok('G8: aggregate load_verdicts reads name -> status and tolerates a missing file', J(o.agg_verdicts) === J([{bob: 'ok', ann: 'tos'}, {}, {}]), o.agg_verdicts);
    ok('G8: tables.py: the blitz level is 1 at every band, by construction', J(o.tables_blitz_level) === J([1, 1, 1, 1, 1, 1]), o.tables_blitz_level);
    ok('G8: tables.py: the fitted tables on a fixed grid are unchanged (level, clock and phase for all three classes)',
       o.tables_hash === 'c24cd63b8d742fdecf67a0203ba8914b39411ef7d3a3ec54399f688b8644897b'
       && J(o.tables_e3_1200) === J({ultrabullet: 0.685, bullet: 0.843, blitz: 1, rapid: 1.159, classical: 1.319}) && J(o.tables_phase_blitz) === J([0.9473, 0.9473, 1.1054]),
       [o.tables_hash, o.tables_e3_1200, o.tables_phase_blitz]);
    ok('G8: extract parse_tc and parse_tags', J(o.ex_tc) === J([[180, 2], [60, 0], null, null, null, null])
       && J(o.ex_tags) === J([{Event: 'Rated', White: 'A b'}, 29, [{Event: 'x'}, -1]]), [o.ex_tc, o.ex_tags]);
    ok('G8: extract see: pawn takes pawn, a defended pawn, a queen behind a defender, en passant gains its pawn',
       J(o.ex_see) === J([1, 0, 9, 1, 9]) && J(o.ex_best_see) === J([1, 0, 9, 1, 9, 0]), [o.ex_see, o.ex_best_see]);
    const g = o.ex_game || [];
    ok('G8: extract analyse_game: the game row (players lowercased, berserk off, arena, cell)',
       g[0] === 'ok' && g[1] === 'abcd1234,alice,bob,1500,1620,180,2,blitz,0,0,0-1,Normal,14,13,1400|blitz,arena', g[1]);
    ok('G8: ...one row per graded move, with the errors typed (5 hung, 6 and 8 blunders) and the closing mate filled in',
       g[3] === 13 && (g[2] || [])[4] === 'abcd1234,5,1620,1500,blitz,260,0,o,-20,-80,5.47,0.92,i,177.0,0.983,9.0,hung,1,'
       && (g[2] || [])[5] === 'abcd1234,6,1500,1620,blitz,260,0,o,80,-150,20.78,5.47,b,175.0,0.972,17.0,quiet,,'
       && (g[2] || [])[12] === 'abcd1234,13,1620,1500,blitz,260,0,o,99999,100000,0.00,0.00,-,163.0,0.906,3.0,,,', g[2]);
    ok('G8: ...and the whole move table is byte-identical', g[4] === '266f6c0fccaf4a919aae22f2bd9407af9fffe911c813f91cc66bb163567b3c92', g[4]);
    ok('G8: extract drops a game with no result, too few plies, no movetext or an illegal move',
       J(o.ex_drops) === J(['truncated', 'short', ['drop', 'g3', 'truncated'], 'illegal']), o.ex_drops);
    ok('G8: extract iter_games splits on the blank line before [Event across chunk edges and counts a cut-off tail',
       J(o.ex_iter) === J([['"a"]\n\n1. e4 1-0', '"b"]\n\n1. d4 *'], {bytes: 67, truncated_tail: 1}]), o.ex_iter);
    ok('G8: extract header_filter: bot, termination, variant/FEN, no clock, correspondence, no rating, and a plain game passes',
       J(o.ex_filter) === J([[null, 180, 0, 1500, 1600], ['bot', 0, 0, 0, 0], ['termination', 0, 0, 0, 0], ['variant', 0, 0, 0, 0], ['variant', 0, 0, 0, 0],
           ['no_clock', 0, 0, 0, 0], ['no_clock', 0, 0, 0, 0], ['no_rating', 0, 0, 0, 0], [null, 180, 0, 1500, 1600]]), o.ex_filter);
})().catch(e => { fails++; console.log('FAIL G8: humanize study checks threw: ' + (e && e.stack || e)); });
// ---- G8: tools/changelog.mjs pure half: version parsing, ordering, release-note line breaks ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cl = fs.readFileSync(ROOT + '/tools/changelog.mjs', 'utf8'), c = vm.createContext({});
    vm.runInContext(['versionOf', 'byVersionDesc', 'releaseBreaks', 'archiveEntries', 'renderChangelog'].map(n => declSrc(cl, n)).join('\n'), c);
    const J = JSON.stringify;
    const vo = vm.runInContext('versionOf', c), rb = vm.runInContext('releaseBreaks', c), render = vm.runInContext('renderChangelog', c);
    ok('G8: versionOf reads v-tags and release names, never asset tags or a version glued to a word',
       J(['v3.1.315', 'Mephisto 3.1.57 - x', 'models-v1', 'engines-v2', 'x1.2.3', '1.2.3.4', null, '(v10.0.1)', 'v3.1.2-beta'].map(vo))
       === J([[3, 1, 315], [3, 1, 57], null, null, null, [1, 2, 3], null, [10, 0, 1], [3, 1, 2]]));
    const sorted = [[3, 1, 2], [3, 1, 10], [2, 9, 99], [3, 0, 500]].map(v => ({v})).sort(vm.runInContext('byVersionDesc', c)).map(e => e.v.join('.'));
    ok('G8: byVersionDesc sorts numerically, newest first', J(sorted) === J(['3.1.10', '3.1.2', '3.0.500', '2.9.99']), sorted);
    ok('G8: releaseBreaks demotes h1/h2, normalises CRLF, adds hard breaks between text lines but never inside a code fence',
       rb('# Title\r\nline a\nline b\n\n```\ncode 1\ncode 2\n```\n## Sub\nlast') === '### Title  \nline a  \nline b\n\n```\ncode 1\ncode 2\n```\n### Sub  \nlast');
    ok('G8: renderChangelog names an unversioned title after its tag and marks a pre-release',
       render([{tag_name: 'v1.0.0', name: '', body: 'b', published_at: '2026-01-02T03:04:05Z', prerelease: true},
               {tag_name: 'v1.0.1', name: 'Hotfix', body: '', published_at: null}], '')
       === '# Changelog\n\nNewest first: 2 releases from the Releases page. Generated by `tools/changelog.mjs`; do not edit by hand.\n\n'
         + '## v1.0.1 - Hotfix\n\n*Released .*\n\n\n\n## v1.0.0\n\n*Released 2026-01-02, pre-release.*\n\nb\n');
}
// ---- G8: tools/release/build-engines-manifest.mjs end to end with the GitHub reads stubbed ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path'), os = require('os'), crypto = require('crypto');
    const bm = fs.readFileSync(ROOT + '/tools/release/build-engines-manifest.mjs', 'utf8');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g8bm-'));
    const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
    // api: url suffix -> JSON body (null = 404); the builder only ever GETs
    const run = (api, argv) => {
        const file = path.join(tmp, 'bm-' + Math.random().toString(36).slice(2) + '.mjs');
        fs.writeFileSync(file, bm.replace(/^#!.*\n/, `const __API = ${JSON.stringify(api)};\nglobalThis.fetch = async (u) => { const k = Object.keys(__API).find(s => u.endsWith(s)); `
            + `const v = k === undefined ? null : __API[k]; return {status: v ? 200 : 404, ok: !!v, json: async () => v}; };\n`));
        return new Promise(res => require('child_process').execFile(process.execPath, [file, ...argv], {encoding: 'utf8', timeout: 300000},
            (e, stdout, stderr) => res({status: e ? e.code : 0, stdout, stderr})));
    };
    const root = path.join(tmp, 'root');
    fs.mkdirSync(path.join(root, 'lib/engine/x'), {recursive: true}); fs.mkdirSync(path.join(root, 'src/offscreen'), {recursive: true});
    fs.writeFileSync(path.join(root, 'lib/engine/x/a.nnue'), 'abc');
    fs.writeFileSync(path.join(root, 'lib/engine/x/glue.js'), 'not remote');
    const manifest = path.join(root, 'src/offscreen/engine-assets.json');
    const good = {files: {'a.nnue': {dir: 'lib/engine/x', size: 3, sha256: sha('abc'), tag: 'e-v1'}}};
    const published = {'/releases/tags/e-v1': {assets: [{name: 'a.nnue', digest: 'sha256:' + sha('abc')}]}, '/releases/latest': {tag_name: 'v3.1.1'}};
    try {
        const errs = await Promise.all([['--tag', 'Bad'], ['--bogus'], ['--tag'], ['--out', path.join(root, 'stage')]].map(a => run({}, ['--root', root, ...a])));
        ok('G8: build-engines-manifest refuses a bad --tag, an unknown option, a missing value and an --out inside the tree',
           errs.every(e => e.status === 1) && /--tag must look like engines-v1, got Bad/.test(errs[0].stderr) && /unknown option --bogus/.test(errs[1].stderr)
           && /--tag needs a value/.test(errs[2].stderr) && /--out must be outside the extension tree/.test(errs[3].stderr), errs.map(e => e.stderr));
        fs.writeFileSync(manifest, JSON.stringify(good));
        const pass = await run(published, ['--check', '--root', root]);
        ok('G8: --check passes when the manifest matches the disk, the tag holds the bytes and Latest is a version',
           pass.status === 0 && /matches lib\/engine \(1 files\) and e-v1 hold every one; Latest is v3.1.1/.test(pass.stdout), pass);
        const latest = await run({...published, '/releases/latest': {tag_name: 'engines-v2'}}, ['--check', '--root', root]);
        ok('G8: ...and fails when Latest is an assets release', latest.status === 1 && /"Latest" release is engines-v2/.test(latest.stderr), latest.stderr);
        const wrong = await run({...published, '/releases/tags/e-v1': {assets: [{name: 'a.nnue', digest: 'sha256:' + sha('old')}]}}, ['--check', '--root', root]);
        ok('G8: ...when the tag holds other bytes under that name', wrong.status === 1 && /a\.nnue: release e-v1 has no asset of that name with this sha256/.test(wrong.stderr), wrong.stderr);
        const unpub = await run({'/releases/latest': {tag_name: 'v3.1.1'}}, ['--check', '--root', root]);
        ok('G8: ...when the tag is not published', unpub.status === 1 && /a\.nnue: release e-v1 is not published/.test(unpub.stderr), unpub.stderr);
        fs.writeFileSync(manifest, JSON.stringify({files: {'gone.nnue': good.files['a.nnue']}}));
        const stale = await run(published, ['--check', '--root', root]);
        ok('G8: ...and when the manifest and the disk disagree (both directions, nothing about .js glue)',
           stale.status === 1 && /a\.nnue: on disk, not in the manifest/.test(stale.stderr) && /gone\.nnue: in the manifest, not on disk/.test(stale.stderr) && !/glue/.test(stale.stderr), stale.stderr);
        const taken = await run({'/releases/tags/e-v1': {assets: []}}, ['--root', root, '--tag', 'e-v1']);
        ok('G8: a rewrite refuses a published tag that lacks the bytes and names the next tag',
           taken.status === 1 && /--tag e-v1 is already published and does not hold 1 of these files \(a\.nnue\) -- pass a new --tag, e\.g\. e-v2/.test(taken.stderr), taken.stderr);
        const reuse = await run({'/releases/tags/m-v1': {assets: [{name: 'a.nnue', digest: 'sha256:' + sha('abc')}]}}, ['--root', root, '--tag', 'e-v2', '--reuse', 'm-v1']);
        const man = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        ok('G8: a rewrite keeps the --reuse tag for bytes already published there, and lists only *.nnue / *.onnx',
           reuse.status === 0 && man.repo === 'IchNukeDichWeg/Mephisto' && JSON.stringify(man.files) === JSON.stringify({'a.nnue': {dir: 'lib/engine/x', size: 3, sha256: sha('abc'), tag: 'm-v1'}}), [reuse, man]);
    } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
})().catch(e => { fails++; console.log('FAIL G8: build-engines-manifest checks threw: ' + (e && e.stack || e)); });
// ---- G8: test/screenshots.mjs helpers: the closed-shadow-root walk, the clip box, the wait loop, the CLI ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/screenshots.mjs', 'utf8');
    const c = vm.createContext({setTimeout, Date, Math, fs: {readFileSync: (f) => 'tok-' + f + '\n'}, path: require('path'), ROOT: '/R'});
    vm.runInContext(['args', 'sleep', 'until', 'findNode', 'boxOf'].map(n => declSrc(src, n)).join('\n')
        + '\nthis.args = args; this.until = until; this.findNode = findNode; this.boxOf = boxOf;', c);
    const tree = {nodeId: 1, children: [
        {nodeId: 2, attributes: ['class', 'x', 'id', 'top'], children: [{nodeId: 3, attributes: ['id', 'mephisto-panel-body']}]},
        {nodeId: 4, shadowRoots: [{nodeId: 5, children: [{nodeId: 6, attributes: ['data-id', 'mephisto-overlay', 'id', 'mephisto-overlay']}]}]},
        {nodeId: 7, contentDocument: {nodeId: 8, children: [{nodeId: 9, attributes: ['id', 'in-frame']}]}}]};
    const cdp = {send: async (m, p) => m === 'DOM.getDocument' ? {root: tree}
        : {model: {border: p.nodeId === 6 ? [30, 10, 130, 20, 120, 220, 20, 210] : [0, 0, 0, 0, 0, 0, 0, 0]}}};
    const ids = await Promise.all(['top', 'mephisto-panel-body', 'mephisto-overlay', 'in-frame', 'missing', 'x'].map(id => c.findNode(cdp, id)));
    ok('G8: screenshots findNode walks children, closed shadow roots and frames, by id only', JSON.stringify(ids) === JSON.stringify([2, 3, 6, 9, null, null]), ids);
    ok('G8: ...boxOf turns the border quad into its bounding box, and null for a missing node',
       JSON.stringify(await c.boxOf(cdp, 'mephisto-overlay')) === JSON.stringify({x: 20, y: 10, x2: 130, y2: 220}) && (await c.boxOf(cdp, 'missing')) === null);
    let n = 0;
    const got = await c.until('x', async () => (++n >= 3 ? 'ready' : (n === 2 ? Promise.reject(new Error('flaky')) : null)), 5000, 0);
    const late = await c.until('the panel', async () => null, 0, 0).then(() => 'resolved', e => e.message);
    ok('G8: ...until retries through falsy values and rejections, then times out naming what it waited for',
       got === 'ready' && n === 3 && late === 'timed out waiting for the panel', [got, n, late]);
    const a = c.args(['--out', '/tmp/o', '--only', 'hotkeys,maia3', '--chrome', '/c', '--headless', '--lichess-token-file', '/t']);
    ok('G8: ...args reads --out, --only, --chrome, --headless and the token FILE', a.out === '/tmp/o' && JSON.stringify(a.only) === '["hotkeys","maia3"]'
       && a.chrome === '/c' && a.headless === true && a.token === 'tok-/t' && c.args([]).out === '/R/docs' && c.args([]).only === null, a);
    let threw = ''; try { c.args(['--nope']); } catch (e) { threw = e.message; }
    ok('G8: ...and refuses an unknown option', threw === 'unknown option --nope', threw);
})().catch(e => { fails++; console.log('FAIL G8: screenshots checks threw: ' + (e && e.stack || e)); });
// ---- G8: test/think-oracle.mjs: the seeded generator, the kind mix and the statistics it prints ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/think-oracle.mjs', 'utf8');
    const c = vm.createContext({Math, Number, vm: {runInContext: () => 0.25}, ctx: {hz_clock_bin: (f) => (f < 0.5 ? 0 : 1)},
        TBL: {mean: {bullet: {m: [100, 50]}, blitz: {m: [200, 80]}}}, rnd: null});
    vm.runInContext(['rngFrom', 'KIND_MIX', 'pickKind', 'mean', 'q', 'logsd', 'lag1', 'share', 'RAIL_JITTER', 'onRail', 'tableMean', 'n0', 'pct', 'clk']
        .map(n => declSrc(src, n)).join('\n') + '\nthis.S = {rngFrom, pickKind, mean, q, logsd, lag1, share, onRail, tableMean, n0, pct, clk};', c);
    const S = c.S, r = S.rngFrom(20261128);
    ok('G8: think-oracle rngFrom is the same mulberry32 stream on every run', JSON.stringify([r(), r(), r()]) === JSON.stringify([0.9627261769492179, 0.18837198405526578, 0.3504589442163706]));
    const kinds = [0, 0.085, 0.087, 0.748, 0.75, 0.9999, 1].map(u => { c.rnd = () => u; return S.pickKind(); });
    ok('G8: ...pickKind walks the quick / normal / long mix in order (its shares sum to 1.001, so u = 1 is still long)',
       JSON.stringify(kinds) === JSON.stringify(['quick', 'quick', 'normal', 'normal', 'long', 'long', 'long']), kinds);
    ok('G8: ...mean, q (floor index) and share', S.mean([1, 2, 3, 6]) === 3 && S.q([5, 1, 4, 2, 3], 0.5) === 3 && S.q([5, 1, 4, 2, 3], 1) === 5
       && S.q([5, 1, 4, 2, 3], 0) === 1 && S.share([0, 1, 0, 2], v => v === 0) === 0.5);
    ok('G8: ...logsd is over the positive values only, NaN under two of them',
       Math.abs(S.logsd([0, Math.E, Math.E ** 3]) - 1) < 1e-12 && Number.isNaN(S.logsd([0, 0, 5])));
    ok('G8: ...lag1 skips pairs with a zero and reports NaN for a flat or too-short series',
       Math.abs(S.lag1([1, 2, 4, 8, 16]) - 1) < 1e-12 && Number.isNaN(S.lag1([5, 5, 5, 5])) && Number.isNaN(S.lag1([1, 0, 2]))
       && Math.abs(S.lag1([1, 0, 2, 4, 2, 4, 2]) + 1) < 1e-12);
    ok('G8: ...onRail is the jitter plateau [floor(rail x 0.75), rail], never for a 0 rail',
       [186, 187, 250, 251].map(S.onRail(250)).join() === 'false,true,true,false' && S.onRail(0)(0) === false);
    ok('G8: ...tableMean reads ultrabullet off the bullet row, in ms of the estimated game',
       S.tableMean({tc: 'ultrabullet', est: 15, phase: 'm', frac: 0.2}) === 15000 && S.tableMean({tc: 'blitz', est: 180, phase: 'm', frac: 0.9}) === 144000);
    ok('G8: ...the column formatters pad, and print - for a non-number',
       S.n0(3.14159, 2, 6) === '  3.14' && S.n0(NaN, 2, 3) === '  -' && S.pct(0.5) === ' 0.500' && S.clk(0.03) === '  3%' && S.clk(1) === '100%');
}
// ---- G8: test/cursor-oracle.mjs statistics and the gap-shape histogram ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/test/cursor-oracle.mjs', 'utf8');
    const c = vm.createContext({Math});
    vm.runInContext(['mean', 'sd', 'median', 'f', 'dtShape'].map(n => declSrc(src, n)).join('\n')
        + '\nthis.S = {mean, sd, median, f, dtShape};', c);
    const S = c.S;
    ok('G8: cursor-oracle sd is the population standard deviation', S.sd([2, 4, 4, 4, 5, 5, 7, 9]) === 2 && S.sd([3]) === 0);
    ok('G8: ...median of odd and even lists, without sorting the input in place', (() => { const a = [5, 1, 3]; return S.median(a) === 3 && a.join() === '5,1,3'; })() && S.median([4, 1, 3, 2]) === 2.5);
    ok('G8: ...f is fixed-point with 2 decimals by default', S.f(1.005) === (1.005).toFixed(2) && S.f(2, 1) === '2.0');
    const g = S.dtShape([8, 8, 8.2, 7.9, 16.4, 30, 8, 8.1, 16, 9]);
    ok('G8: ...dtShape: p50 is the upper median, on_grid within 10% of it, skip at 1.7-2.3x',
       g.p50 === 8.2 && g.onGrid === 0.7 && g.skip === 0.2, g);
    const none = S.dtShape([12]);
    ok('G8: ...and under two gaps every share is NaN', Number.isNaN(none.p50) && Number.isNaN(none.onGrid) && Number.isNaN(none.skip), none);
}
// ---- G8: test/harness.html check / finish (the verdict run-harness.js reads) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/test/harness.html', 'utf8');
    const els = {results: {kids: [], appendChild(li) { this.kids.push(li); }}, summary: {textContent: ''}};
    const doc = {title: '', getElementById: (id) => els[id], createElement: () => ({className: '', textContent: ''})};
    const c = vm.createContext({document: doc, String});
    vm.runInContext(['results', 'check', 'finish'].map(n => declSrc(html, n)).join('\n') + '\nthis.check = check; this.finish = finish; this.results = results;', c);
    c.check('one', true); c.check('two', 0, 7); c.check('three', false);
    c.finish();
    const lis = els.results.kids.map(li => li.className + ':' + li.textContent);
    ok('G8: harness check renders pass / fail rows with what the failing check got',
       JSON.stringify(lis) === JSON.stringify(['pass:one', 'fail:two   -- got: 7', 'fail:three   -- got: undefined']), lis);
    ok('G8: ...and finish writes the machine-readable summary and the title run-harness.js waits on',
       els.summary.textContent === 'HARNESS FAIL: 1/3 ok' && doc.title === 'FAIL 2' && c.results.map(r => r.detail).join('|') === '|7|', [els.summary.textContent, doc.title]);
    els.results.kids.length = 0; c.results.length = 0; c.check('only', 1); c.finish();
    ok('G8: ...an all-green run reads HARNESS PASS', els.summary.textContent === 'HARNESS PASS: 1/1 ok' && doc.title === 'PASS', [els.summary.textContent, doc.title]);
}
// ---- STUDY-PY39: the humanize study tools run on Python 3.9 (macOS /usr/bin/python3); int.bit_count is 3.10+ ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const dir = ROOT + '/tools/humanize-study';
    const calls = fs.readdirSync(dir).filter(f => f.endsWith('.py')).filter(f => /\.bit_count\(\)/.test(fs.readFileSync(dir + '/' + f, 'utf8')));
    ok('STUDY-PY39: no study tool calls .bit_count() (Python 3.10+); they count bits through study_core.popcount', calls.length === 0, calls);
    // Force the pre-3.10 branch on whatever Python runs the suite: the module sees an int with no bit_count.
    const py = `
import json, random
src = open(${JSON.stringify(dir + '/study_core.py')}).read()
def run(no_bit_count):
    g = {'__name__': 'sc'}
    if no_bit_count:
        g['hasattr'] = lambda o, n: False if n == 'bit_count' else hasattr(o, n)
    exec(compile(src, 'study_core.py', 'exec'), g)
    rnd = random.Random(7)
    boards = [(0xFFFF, 0xFFFF << 48, 14), (0, 0, 0), (0x10, 0x10 << 56, 0)] + \\
             [(rnd.getrandbits(64), rnd.getrandbits(64), rnd.randint(0, 14)) for _ in range(200)]
    return g['popcount'] is int.bit_count, [list(g['phase_metrics'](w & ~b, b, m)) for w, b, m in boards]
fast, a = run(False)
slow, b = run(True)
print(json.dumps([fast, slow, a == b, a[0]]))`;
    const r = require('child_process').spawnSync('python3', ['-c', py], {encoding: 'utf8', timeout: 60000});
    let got = null; try { got = JSON.parse(r.stdout.trim()); } catch (e) { got = r.stderr.slice(-300); }
    ok('STUDY-PY39: ...the pre-3.10 popcount gives the same phase metrics as int.bit_count on 203 boards, and 3.10+ keeps the builtin',
       Array.isArray(got) && got[0] === true && got[1] === false && got[2] === true && JSON.stringify(got[3]) === '[14,false,0]', got);
}
// FLAG GUARD (3.1.342): whole games against an instant opponent, on the REAL think chain (test/flag-oracle.mjs
// at 500 games a row). Since the oracle's lag was refit from WebSocket timings (08.12.2026) the guard's case
// is 75-move 60+0 games: 75 moves at 30+0 cannot fit in 30 s at the measured floor whatever the guard does.
// Asynchronous: a synchronous run held this shard's event loop for up to 120 s, and on a busy machine the
// other blocks' child processes (the G8 Python run) were cut off and failed with it.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    let src = fs.readFileSync(ROOT + '/test/flag-oracle.mjs', 'utf8');
    const rootLine = 'const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));';
    ok('FLAGORACLE: the oracle still derives ROOT the way this check rewrites it', src.includes(rootLine));
    src = src.replace(rootLine, 'const ROOT = ' + JSON.stringify(ROOT) + ';').replace(/GAMES = 4000,/, 'GAMES = 500,')
        .replace(/if \(process\.argv\[1\][\s\S]*$/, `const off = s => s.replace(/const HZ_GUARD_SHARE = [^;]+;/, 'const HZ_GUARD_SHARE = Infinity;');
const pick = rows => Object.fromEntries(rows.map(r => [(r.thinkTc ? 'T' : 'H') + r.tc, r.flag]));
// only the cells asserted on below: all 40 took most of this shard's time
console.log(JSON.stringify({on: pick(run(null, 'on', 60, ['H30+0', 'T30+0'])), on75: pick(run(null, 'on', 75, ['H60+0', 'T60+0'])),
    off75: pick(run(off, 'off', 75, ['H60+0'])), people: pick(run(null, 'on', null, ['30+0', '60+0', '60+1', '180+0'].flatMap(t => ['H' + t, 'T' + t])))}));`);
    const r = await new Promise(res => require('child_process').execFile(process.execPath, ['--input-type=module'], {encoding: 'utf8', timeout: 120000},
        (e, stdout, stderr) => res({status: e ? e.code : 0, stdout, stderr})).stdin.end(src));
    let d = null; try { d = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch (e) { /* reported below */ }
    ok('FLAGORACLE: the oracle runs to the end', r.status === 0 && d, (r.stderr || '').slice(0, 300));
    if (d) {
        // 4,000 games: 75-move 60+0, guard off 81% / on 0%
        ok('FLAGORACLE: 75-move 60+0 games, guard off: most lose on time (the instrument can see a flag)', d.off75['H60+0'] > 0.5, d.off75);
        ok('FLAGORACLE: ...guard on: under 2% with Humanize and with Think Like Your Time Control', d.on75['H60+0'] < 0.02 && d.on75['T60+0'] < 0.02, d.on75);
        // HZ_FLOOR_MS 300 -> 380 (the measured floor) took this from ~10% to ~0.1% at 4,000 games
        ok('FLAGORACLE: 60-move 30+0 games, guard on: under 2%', d.on['H30+0'] < 0.02 && d.on['T30+0'] < 0.02, d.on);
        // HZ_LOW_CLOCK_SEARCH_MS 100 -> 50 took 30+0 from 3.3% to 0.6% at 4,000 games
        ok('FLAGORACLE: at the lengths people play, 60 s and up lose nothing on time, 30 s under 3%',
           ['60+0', '60+1', '180+0'].every(t => d.people['H' + t] === 0 && d.people['T' + t] === 0)
           && d.people['H30+0'] < 0.03 && d.people['T30+0'] < 0.03, d.people);
    }
})();
// ---- PANEL-LOAD-1: the panel's files load in the manifest's order and boot the panel's entry point ----
// popup.js is split into several classic files, each its own IIFE handing its names on through `self`.
// A file that reads another before that one has loaded throws at load, in every page; this runs the
// whole content-script list (bar content-script.js itself) in one context with inert stubs to catch it.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const man = JSON.parse(fs.readFileSync(ROOT + '/manifest.json', 'utf8'));
    const files = man.content_scripts[0].js.filter(f => !f.endsWith('content-script.js'));
    const any = new Proxy(function () {}, {get: (t, k) => k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : any,
        apply: () => any, construct: () => any});
    const quiet = {log() {}, warn() {}, error() {}, debug() {}, info() {}};
    const c = vm.createContext({console: quiet, document: any, chrome: any, navigator: any, localStorage: any, sessionStorage: any,
        location: {protocol: 'https:', search: '', href: 'https://lichess.org/', hostname: 'lichess.org', pathname: '/', origin: 'https://lichess.org'},
        setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, clearInterval() {}, URLSearchParams, Intl,
        matchMedia: () => any, addEventListener() {}, MutationObserver: function () { return any; }, performance: {now: () => 0}});
    c.self = c; c.window = c; c.globalThis = c;
    const failed = [];
    // a factory part (self.MephistoParts.x = function (popup) {...}) is called by popup.js with its
    // `popup` object: wrap each one to keep what it was handed, for the check below
    const handed = {};
    for (const f of files) {
        try { vm.runInContext(fs.readFileSync(ROOT + '/' + f, 'utf8'), c, {filename: f}); }
        catch (e) { failed.push(`${f}: ${e.message}`); break; }
        for (const [k, v] of Object.entries(c.MephistoParts || {})) {
            if (typeof v === 'function' && !v.wrapped) {
                c.MephistoParts[k] = Object.assign((popup) => { handed[k] ||= popup; return v(popup); }, {wrapped: true});
            }
        }
    }
    ok('PANEL-LOAD-1: every content-script file loads in manifest order without a throw', failed.length === 0, failed);
    ok('PANEL-LOAD-1: ...and the panel\'s entry point is there afterwards', typeof c.MephistoPanel?.initPanel === 'function');
    // the toolbar popup loads the same panel files, in the same order, popup.js last
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const inHtml = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map(m => m[1].startsWith('/') ? m[1].slice(1) : 'src/popup/' + m[1])
        .filter(f => f.startsWith('src/popup/') && f !== 'src/popup/theme-early.js');
    ok('PANEL-LOAD-1: popup.html loads the manifest\'s panel files in the same order, popup.js last',
       JSON.stringify(inHtml) === JSON.stringify(panelFiles()) && panelFiles().at(-1) === 'src/popup/popup.js', [inHtml, panelFiles()]);
    // only popup.js waits (defer); a part that waited would run after it
    const waiting = [...html.matchAll(/<script([^>]*)src="([^"]+)"/g)].filter(m => /\b(defer|async)\b/.test(m[1])).map(m => m[2]);
    ok('PANEL-LOAD-1: in popup.html only popup.js is defer or async', JSON.stringify(waiting) === '["popup.js"]', waiting);
    ok('PANEL-LOAD-1: the registry (parts.js) loads before every other panel file', panelFiles()[0] === 'src/popup/parts.js', panelFiles());
    // every name a panel file takes from a part is one that part hands on: a missing key would read as a
    // silent undefined and throw only when called (a factory part is called with an inert `popup`)
    const missing = [];
    for (const f of panelFiles()) {
        for (const m of fs.readFileSync(ROOT + '/' + f, 'utf8').matchAll(/^const \{([^}]+)\} = self\.MephistoParts\.(\w+)(\(popup\))?;/gm)) {
            const part = c.MephistoParts?.[m[2]];
            const got = m[3] ? (typeof part === 'function' ? part(any) : null) : part;
            for (const k of m[1].split(',').map(x => x.trim()).filter(Boolean)) if (!got || got[k] === undefined) missing.push(`${f}: ${m[2]}.${k}`);
        }
    }
    ok('PANEL-LOAD-1: every name a panel file takes from a part is defined there', missing.length === 0, missing);
    // ...and the other way: every name a factory part takes from popup.js is on the `popup` object it is
    // handed (a destructured one defined, a live popup.NAME at least present). A part brings no stubs of
    // its own here, so a name missing from the object fails this instead of only failing in a game.
    const unwired = [];
    for (const f of panelFiles()) {
        const t = fs.readFileSync(ROOT + '/' + f, 'utf8').replace(/^\s*\/\/.*$/gm, '');
        const key = (/^self\.MephistoParts\.(\w+) = function \(popup\) \{/m.exec(t) || [])[1];
        if (!key) continue;
        const obj = handed[key];
        if (!obj) { unwired.push(`${f}: popup.js never called it`); continue; }
        for (const m of t.matchAll(/^const \{([^}]*)\} = popup;/gm)) {
            for (const n of m[1].split(',').map(x => x.trim()).filter(Boolean)) if (!(n in obj) || obj[n] === undefined) unwired.push(`${f}: ${n}`);
        }
        for (const m of t.matchAll(/(?<![\w$.])popup\.([\w$]+)/g)) if (!(m[1] in obj)) unwired.push(`${f}: popup.${m[1]}`);
    }
    ok('PANEL-LOAD-1: every name a factory part takes from popup.js is on the popup object it is handed', unwired.length === 0, [...new Set(unwired)]);
}
