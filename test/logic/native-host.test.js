// Logic checks: the native hosts and Python helpers.
// Run alone with: node test/logic/native-host.test.js
const {fs, vm, ROOT, ok, declSrc, panelSource, workerSource} = require('./harness');
// ---- NATIVE-8 (audit 3.1.329): the Fairy net fetch survives a Python with no CA certificates ----
// (run end to end against a local HTTPS server with an empty CA store; this pins the shape the run checked)
{
    const f = fs.readFileSync(ROOT + '/native-host/fetch-fairy-nets.py', 'utf8');
    ok('NATIVE-8: every download uses one TLS context that falls back to certifi only when the default store is empty',
       /urllib\.request\.urlopen\(url, timeout=60, context=ctx\)/.test(f) && /ctx, cert_hint = tls_context\(\)/.test(f)
       && /cert_store_stats\(\)\.get\('x509_ca', 0\)/.test(f) && /create_default_context\(cafile=certifi\.where\(\)\)/.test(f));
    ok('...a certificate failure names Install Certificates.command when the store is empty, and stops after the first net',
       /Install Certificates\.command/.test(f) && /if cert_failure\(ex\):[\s\S]{0,120}?print\(cert_hint\)[\s\S]{0,80}?break/.test(f));
}
// ---- audit 3.1.330 NATIVEA-1: the Python clicker no longer folds a second display onto the primary's edge ----
// (behaviour is run by a stubbed-pyautogui script outside the suite; these pin the source shape)
{
    const py = fs.readFileSync(ROOT + '/src/scripts/mephisto-clicker.py', 'utf8');
    ok('NATIVEA-1: no clamp to pyautogui.size() (the primary display only)', !/pyautogui\.size\(\)\s*\n/.test(py) && !/min\(int\(x\), SCREEN_W/.test(py));
    ok('NATIVEA-1: the OS is asked whether any display holds the point (Windows and macOS)',
       /MonitorFromPoint/.test(py) && /CGGetDisplaysWithPoint/.test(py));
    ok('NATIVEA-1: a point on no display is refused (400), so the panel plays the move with its own clicks',
       /abort\(400, f'\(\{x\}, \{y\}\) is not on any display/.test(py));
}
// ---- audit 3.1.330 SWALLOW-9: a Mac clicker without Accessibility refuses instead of answering OK ----
{
    const py = fs.readFileSync(ROOT + '/src/scripts/mephisto-clicker.py', 'utf8');
    ok('SWALLOW-9: the clicker asks macOS whether it may post mouse events', /CGPreflightPostEventAccess/.test(py));
    ok('SWALLOW-9: ...and refuses every click route with a 503 when it may not',
       /request\.path\.startswith\('\/perform'\) and not may_post_events\(\):\s*\n\s*return \{'error': MAC_ACCESS_TEXT\}, 503/.test(py));
    const m = py.match(/MAC_ACCESS_TEXT = \(((?:'[^']*'\s*)+)\)/);
    const text = m ? m[1].replace(/'\s*'/g, '').replace(/^'|'$/g, '') : '';
    const s = panelSource();
    const c = vm.createContext({JSON, String, Error});
    vm.runInContext(declSrc(s, 'backend_clicked'), c);
    c.backend_clicked({ok: false, status: 503, text: async () => JSON.stringify({error: text})}).then(
        () => ok('SWALLOW-9: a 503 is a refusal', false),
        (e) => ok('SWALLOW-9: the panel carries the whole Accessibility text, not a cut-off part',
                  text.length > 100 && e.backendStatus === 503 && e.backendReason === 'HTTP 503: ' + text, e.backendReason));
}
// ---- NATIVEA-3 / NATIVEB-5 (audit 3.1.330): hand-written Windows path files (UTF-16 from PowerShell's `>`,
// quotes from Explorer's "Copy as path") are read, and an unreadable one is logged instead of killing the host ----
(async () => {
    // run asynchronously: a blocking spawnSync here holds the event loop while the timer-raced async
    // checks above (the CDP click rig's 1500 ms settle) are waiting, and fails them on a loaded machine
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    // the reader is lifted out of the hosts' shared file with ast and fed every shape
    const py = `import ast, json, os, shutil, sys, tempfile
P = 'C:\\\\Program Files\\\\Stockfish\\\\stockfish.exe'
shapes = {'utf16le': ('\\ufeff' + P + '\\r\\n').encode('utf-16-le'), 'utf16be': ('\\ufeff' + P + '\\r\\n').encode('utf-16-be'),
          'quoted': ('"' + P + '"\\r\\n').encode(), 'bom+quoted': ('\\ufeff"' + P + '"\\n').encode(), 'plain': (P + '\\n').encode()}
def lift(path, names, ns):
    tree = ast.parse(open(path, encoding='utf-8-sig').read())
    body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in names]
    exec(compile(ast.Module(body=body, type_ignores=[]), path, 'exec'), ns)
    return ns
out = {}
for k, data in list(shapes.items()) + [('cp1252', b'C:\\\\J\\xfcrgen\\\\sf.exe\\r\\n')]:
    d = tempfile.mkdtemp(); logs = []
    open(os.path.join(d, 'x.path'), 'wb').write(data)
    ns = lift(sys.argv[1], ['read_sibling'], {'os': os, 'DIR': d, 'dbg': logs.append})
    try:
        got = ns['read_sibling']('x.path')
    except Exception as e:
        got = 'RAISED ' + type(e).__name__
    shutil.rmtree(d, ignore_errors=True)
    out[k] = [got, len(logs)]
print(json.dumps(out))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/native-host/host_common.py'], {encoding: 'utf8'});
    if (r.error) console.log('ok   NATIVEA-3: skipped (no python3 here)');
    else {
        let res = {}; try { res = JSON.parse(r.stdout); } catch (e) { res = {err: (r.stderr || '').slice(-300)}; }
        const P = 'C:\\Program Files\\Stockfish\\stockfish.exe';
        for (const k of ['utf16le', 'utf16be', 'quoted', 'bom+quoted', 'plain'])
            ok(`NATIVEA-3: a ${k} .path file reads as the bare path`, (res[k] || [])[0] === P, res[k]);
        ok('NATIVEA-3: an undecodable .path is logged to host-debug.log, not raised at import',
           JSON.stringify(res.cp1252) === '[null,1]', res.cp1252);
    }
})();
// ---- NATIVEA-4 (audit 3.1.330): on Windows the native host opens its engine with CREATE_NO_WINDOW, elsewhere with no flags ----
(async () => {
    // run asynchronously: a blocking spawnSync here holds the event loop while the timer-raced async
    // checks above (the CDP click rig's 1500 ms settle) are waiting, and fails them on a loaded machine
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    // get_engine lifted out with ast and run against a stub popen_uci that records its keyword arguments
    const py = `import ast, json, subprocess, sys, threading, types
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'get_engine']
out = {}
for plat in ('win32', 'darwin', 'linux'):
    seen = []
    class SE:
        @staticmethod
        def popen_uci(path, **kw):
            seen.append(kw); return types.SimpleNamespace()
    chess = types.SimpleNamespace(engine=types.SimpleNamespace(SimpleEngine=SE))
    subprocess.CREATE_NO_WINDOW = 0x08000000   # absent off Windows; the host reads it with getattr
    ns = {'engine': None, 'load_chess': lambda: None, '_engine_dead': lambda e: False, 'dbg': lambda m: None,
          'chess': chess, '_ENGINE_PATH': 'sf.exe', 'engine_options': {}, 'DEFAULT_THREADS': 1, 'DEFAULT_HASH_MB': 16, 'FIRST_START_LIMIT_S': 60,
          '_apply_variant_net': lambda v: None, '_apply_option': lambda k, v: None,
          'sys': types.SimpleNamespace(platform=plat), 'os': __import__('os')}
    exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
    ns['get_engine']()
    out[plat] = seen
print(json.dumps(out))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/native-host/uci-native-host.py'], {encoding: 'utf8'});
    if (r.error) console.log('ok   NATIVEA-4: skipped (no python3 here)');
    else {
        let res = {}; try { res = JSON.parse(r.stdout); } catch (e) { res = {err: (r.stderr || '').slice(-300)}; }
        ok('NATIVEA-4: on win32 the engine is opened with creationflags CREATE_NO_WINDOW',
           JSON.stringify(res.win32) === JSON.stringify([{creationflags: 0x08000000}]), res);
        ok('...and with no creationflags on macOS and Linux (POSIX refuses any)',
           JSON.stringify(res.darwin) === '[{}]' && JSON.stringify(res.linux) === '[{}]', res);
    }
})();
// ---- BOUNDARY-1 (audit 3.1.330): the native host clamps a spin option (the Elo cap above all) to the engine's own min/max ----
// (run end to end through the real host over a stand-in engine declaring Stockfish 14.1's ranges; this runs the same function)
(async () => {
    // run asynchronously: a blocking spawnSync here holds the event loop while the timer-raced async
    // checks above (the CDP click rig's 1500 ms settle) are waiting, and fails them on a loaded machine
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const py = `import ast, json, sys, types
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == '_apply_option']
body += [n for n in ast.parse(open(sys.argv[2], encoding='utf-8-sig').read()).body if getattr(n, 'name', '') == 'clamp']
sent = []
def configure(d):
    k, v = next(iter(d.items())); o = opts[k]
    if o.type == 'spin' and not (o.min <= int(v) <= o.max): raise ValueError('out of range')   # what python-chess does
    sent.append([k, v])
spin = lambda lo, hi: types.SimpleNamespace(type='spin', min=lo, max=hi)
opts = {'UCI_Elo': spin(1350, 2850), 'Hash': spin(1, 1024), 'UCI_LimitStrength': types.SimpleNamespace(type='check', min=None, max=None)}
ns = {'engine': types.SimpleNamespace(options=opts, configure=configure), '_killed_engine': None, '_START_TIMEOUTS': (TimeoutError,), 'MANAGED_OPTIONS': ['uci_chess960', 'uci_variant', 'multipv', 'ponder'],
      '_apply_variant_net': lambda v: None, 'dbg': lambda m: None}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
ns['uci_engine'] = types.SimpleNamespace(clamp=ns['clamp'])
for k, v in (('UCI_LimitStrength', True), ('UCI_Elo', 3000), ('UCI_Elo', 1320), ('UCI_Elo', 2000), ('Hash', 4096), ('Hash', 64)):
    ns['_apply_option'](k, v)
print(json.dumps(sent))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/native-host/uci-native-host.py', ROOT + '/native-host/uci_engine.py'], {encoding: 'utf8'});
    if (r.error) console.log('ok   BOUNDARY-1: skipped (no python3 here)');
    else {
        let sent = null; try { sent = JSON.parse(r.stdout); } catch (e) { sent = (r.stderr || '').slice(-300); }
        ok('BOUNDARY-1: an Elo cap of 3000 on a 1350-2850 engine is set at 2850, not dropped with LimitStrength already on',
           JSON.stringify(sent) === JSON.stringify([['UCI_LimitStrength', true], ['UCI_Elo', 2850], ['UCI_Elo', 1350], ['UCI_Elo', 2000], ['Hash', 1024], ['Hash', 64]]), sent);
    }
})();
// ---- SWALLOW-2 (audit 3.1.330): remote-engine.py clamps an Elo cap (any spin) to the engine's own min/max instead of dropping it ----
// (run end to end: remote-engine.py over a stand-in engine with Stockfish 14.1's ranges, /configure and -o; this runs the same function)
(async () => {
    // run asynchronously: a blocking spawnSync here holds the event loop while the timer-raced async
    // checks above (the CDP click rig's 1500 ms settle) are waiting, and fails them on a loaded machine
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const py = `import ast, json, sys, types
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'set_option']
body += [n for n in ast.parse(open(sys.argv[2], encoding='utf-8-sig').read()).body if getattr(n, 'name', '') == 'clamp']
sent = []
def configure(d):
    k, v = next(iter(d.items())); o = opts[k]
    if o.type == 'spin' and not (o.min <= int(v) <= o.max): raise ValueError('out of range')   # what python-chess does
    sent.append([k, v])
spin = lambda lo, hi: types.SimpleNamespace(type='spin', min=lo, max=hi)
opts = {'UCI_Elo': spin(1350, 2850), 'Skill Level': spin(0, 20), 'UCI_LimitStrength': types.SimpleNamespace(type='check', min=None, max=None)}
ns = {'engine': types.SimpleNamespace(options=opts, configure=configure), 'engine_options': {}, 'print': lambda *a: None,
      'MANAGED_OPTIONS': ['uci_chess960', 'uci_variant', 'multipv', 'ponder']}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
for k, v in (('UCI_LimitStrength', True), ('UCI_Elo', 3000), ('UCI_Elo', 1320), ('UCI_Elo', 2200), ('Skill Level', '25'), ('Skill Level', '15')):
    ns['set_option'](k, v)
print(json.dumps([sent, ns['engine_options']]))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py', ROOT + '/native-host/uci_engine.py'], {encoding: 'utf8'});
    if (r.error) console.log('ok   SWALLOW-2: skipped (no python3 here)');
    else {
        let res = null; try { res = JSON.parse(r.stdout); } catch (e) { res = [(r.stderr || '').slice(-300)]; }
        ok('SWALLOW-2: an Elo cap of 3000 on a 1350-2850 engine is set at 2850 (1320 at 1350), and a CLI "-o Skill Level:25" at 20',
           JSON.stringify(res[0]) === JSON.stringify([['UCI_LimitStrength', true], ['UCI_Elo', 2850], ['UCI_Elo', 1350], ['UCI_Elo', 2200], ['Skill Level', 20], ['Skill Level', '15']]), res);
        ok('...while /config still reports the value the panel sent', res[1] && res[1].UCI_Elo === 2200 && res[1]['Skill Level'] === '15', res);
    }
})();
// ---- REGRESS-2 (audit 3.1.330): a fresh native host opens its engine at the first configure's Threads/Hash, not at its own defaults ----
// (run end to end through the real host over a stand-in engine that logs its setoption lines; this runs the same two functions)
(async () => {
    // run asynchronously: a blocking spawnSync here holds the event loop while the timer-raced async
    // checks above (the CDP click rig's 1500 ms settle) are waiting, and fails them on a loaded machine
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const py = `import ast, json, sys, threading, types
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in ('get_engine', 'do_configure')]
log = []
class SE:
    @staticmethod
    def popen_uci(path, **kw):
        log.append(['open']); return types.SimpleNamespace(close=lambda: log.append(['close']))
ns = {'engine': None, 'load_chess': lambda: None, '_engine_dead': lambda e: False, 'dbg': lambda m: None,
      'chess': types.SimpleNamespace(engine=types.SimpleNamespace(SimpleEngine=SE)), '_ENGINE_PATH': 'sf', 'engine_options': {},
      'DEFAULT_THREADS': 18, 'DEFAULT_HASH_MB': 2048, 'FIRST_START_LIMIT_S': 60, 'sys': types.SimpleNamespace(platform='darwin'), 'os': __import__('os'),
      '_apply_variant_net': lambda v: None, '_apply_option': lambda k, v: log.append(['set', k, v])}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
ns['do_configure']({'options': {'MultiPV': 1, 'Threads': 2, 'Hash': 64}})
ns['do_configure']({'options': {'Threads': 4, 'Hash': 128}})
ns['_engine_dead'], first = (lambda e: e is first), ns['engine']   # it dies
log.append(['died'])
ns['do_configure']({'options': {'UCI_Elo': 1500}})
ns['get_engine']()
print(json.dumps(log))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/native-host/uci-native-host.py'], {encoding: 'utf8'});
    if (r.error) console.log('ok   REGRESS-2: skipped (no python3 here)');
    else {
        let log = null; try { log = JSON.parse(r.stdout); } catch (e) { log = (r.stderr || '').slice(-300); }
        ok('REGRESS-2: the engine is opened once, at the first configure\'s Threads 2 / Hash 64 (not at the host\'s own 18 and 2048 first)',
           Array.isArray(log) && log.slice(0, log.findIndex(x => x[0] === 'died')).filter(x => x[0] === 'open').length === 1
           && JSON.stringify(log.slice(0, 3)) === JSON.stringify([['open'], ['set', 'Threads', 2], ['set', 'Hash', 64]]), log);
        ok('...and a later configure on the open engine still applies its new Threads/Hash',
           Array.isArray(log) && JSON.stringify(log.slice(log.findIndex(x => x[0] === 'died') - 2).slice(0, 2)) === JSON.stringify([['set', 'Threads', 4], ['set', 'Hash', 128]]), log);
        const again = Array.isArray(log) ? log.slice(log.findIndex(x => x[0] === 'died') + 1) : [];
        ok('...a dead engine is closed and opened again once, at the panel\'s Threads/Hash and with every option it had',
           again.filter(x => x[0] === 'open').length === 1 && JSON.stringify(again.slice(0, 4)) === JSON.stringify([['close'], ['open'], ['set', 'Threads', 4], ['set', 'Hash', 128]])
           && [['MultiPV', 1], ['UCI_Elo', 1500]].every(([k, v]) => again.filter(x => x[1] === k && x[2] === v).length === 1), again);
    }
})();
// ---- BOUNDARY-3 (audit 3.1.330): the Tetrarch host runs uci.py under its own (installer-pinned) Python, and an engine
// that dies at start is reported with its own stderr, not a bare "Broken pipe" ----
(async () => {
    // run asynchronously: a blocking spawnSync here holds the event loop while the timer-raced async
    // checks above (the CDP click rig's 1500 ms settle) are waiting, and fails them on a loaded machine
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    // 1. the interpreter choice, lifted out with ast: a venv/pyenv Python running the host must win over the fixed paths
    const pick = `import ast, json, sys, types
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == '_resolve_python']
ns = {'sys': types.SimpleNamespace(executable='/home/u/.venvs/tetrarch/bin/python'),
      'os': types.SimpleNamespace(path=types.SimpleNamespace(isfile=lambda p: True))}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
print(json.dumps(ns['_resolve_python']()))`;
    // 2. the real host (stdlib only) over a stand-in uci.py that dies on a missing import
    const run = `import json, os, shutil, struct, subprocess, sys, tempfile
d = tempfile.mkdtemp(); repo = os.path.join(d, 'Tetrarch'); os.mkdir(repo)
open(os.path.join(repo, 'uci.py'), 'w').write('import numpy_missing_in_this_python\\n')
shutil.copy(sys.argv[1], os.path.join(d, 'tetrarch-host.py')); shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), 'host_common.py'), d); open(os.path.join(d, 'tetrarch-path'), 'w').write(repo + '\\n')
env = dict(os.environ); env.pop('TETRARCH_DIR', None)
p = subprocess.Popen([sys.executable, os.path.join(d, 'tetrarch-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
b = json.dumps({'id': 1, 'cmd': 'configure', 'options': {'Mode': 'teams'}}).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
h = p.stdout.read(4); r = json.loads(p.stdout.read(struct.unpack('<I', h)[0])) if len(h) == 4 else None
p.stdin.close(); p.wait(10); shutil.rmtree(d, ignore_errors=True)
print(json.dumps(r))`;
    const a = await pyRun(['-I', '-B', '-c', pick, ROOT + '/native-host/tetrarch-host.py'], {encoding: 'utf8'});
    if (a.error) console.log('ok   BOUNDARY-3: skipped (no python3 here)');
    else {
        ok('BOUNDARY-3: uci.py runs under the host\'s own interpreter before any fixed path', (a.stdout || '').trim() === '"/home/u/.venvs/tetrarch/bin/python"', [a.stdout, (a.stderr || '').slice(-200)]);
        const b = await pyRun(['-I', '-B', '-c', run, ROOT + '/native-host/tetrarch-host.py'], {encoding: 'utf8', timeout: 300000});
        let r = null; try { r = JSON.parse(b.stdout); } catch (e) { r = (b.stderr || '').slice(-300); }
        ok('...and an engine that dies at start answers with its own last stderr line, not "Broken pipe"',
           r && typeof r.error === 'string' && /^Tetrarch did not start under /.test(r.error) && /ModuleNotFoundError: No module named 'numpy_missing_in_this_python'/.test(r.error), r);
    }
})();
// ---- NATIVEB-1 (audit 3.1.330): the public installer survives an empty SPECS under set -u on macOS's bash 3.2 ----
// (run with /bin/bash 3.2 and bash 5.3 in a sandboxed HOME: a Tetrarch-only install now registers Tetrarch; fork-only file)
{
    const p = ROOT + '/native-host/install-native.sh';
    if (!fs.existsSync(p)) console.log('ok   NATIVEB-1: skipped (install-native.sh is the public fork\'s installer)');
    else {
        const sh = fs.readFileSync(p, 'utf8');
        ok('NATIVEB-1: the UCI-host loop expands SPECS with the bash-3.2-safe ${SPECS[@]+...} form, since SPECS=() without python-chess',
           /\[ -n "\$PYBIN" \] \|\| SPECS=\(\)/.test(sh) && /for spec in \$\{SPECS\[@\]\+"\$\{SPECS\[@\]\}"\}; do/.test(sh) && !/for spec in "\$\{SPECS\[@\]\}"/.test(sh));
    }
}
// ---- NATIVEB-4 (audit 3.1.330): the public installer's skip hint names a flag its own parser accepts ----
{
    const p = ROOT + '/native-host/install-native.sh';
    if (!fs.existsSync(p)) console.log('ok   NATIVEB-4: skipped (install-native.sh is the public fork\'s installer)');
    else {
        const sh = fs.readFileSync(p, 'utf8');
        const parsed = [...sh.matchAll(/^\s+(--[a-z-]+)\) /gm)].map(m => m[1]);
        const specs = (sh.match(/^SPECS=\((.*)\)$/m) || ['', ''])[1];
        const flags = [...specs.matchAll(/"[a-z-]+\|[^"]*\|(--[a-z-]*)?"/g)].map(m => m[1]).filter(Boolean);
        ok('NATIVEB-4: each spec\'s hint flag is one the installer parses (--stockfish, --fairy), and the hint uses it',
           JSON.stringify(flags) === '["--stockfish","--fairy"]' && flags.every(f => parsed.includes(f))
           && /pass \$flag \/path/.test(sh) && !/--\$\{slug%-native\}/.test(sh), [flags, parsed]);
    }
}
// ---- NATIVEB-7 (audit 3.1.330): the public installer's usage header quotes the same Fairy net size as its block comment and the README ----
{
    const p = ROOT + '/native-host/install-native.sh';
    if (!fs.existsSync(p)) console.log('ok   NATIVEB-7: skipped (install-native.sh is the public fork\'s installer)');
    else {
        const sh = fs.readFileSync(p, 'utf8'), readme = fs.readFileSync(ROOT + '/README.md', 'utf8');
        const head = (sh.match(/--no-fairy-nets : [^\n]*\((\d+) MB/) || [])[1];
        const inner = (sh.match(/the nets \((\d+) MB\) are FETCHED/) || [])[1];
        const rd = (readme.match(/Fairy-Stockfish nets the zip leaves out \((\d+) MB/) || [])[1];
        ok('NATIVEB-7: --no-fairy-nets in the usage header quotes the same size as the block comment and the README',
           head && head === inner && head === rd, [head, inner, rd]);
    }
}
// ---- audit 3.1.347 GAP-23: a host pinned to a python under a folder with a space can start ----
// (the installer's own functions, run by the stock bash in a temporary folder)
{
    const p = ROOT + '/native-host/install-native.sh', os = require('os'), path = require('path');
    const run = (cmd, args, env) => require('child_process').spawnSync(cmd, args, {encoding: 'utf8', timeout: 30000, env: {...process.env, ...env}});
    const real = process.platform === 'win32' ? '' : (run('python3', ['-c', 'import sys; print(sys.executable)']).stdout || '').trim();
    if (!fs.existsSync(p) || !real) console.log('ok   GAP-23: skipped (no install-native.sh or no python3 here)');
    else {
        const sh = fs.readFileSync(p, 'utf8');
        const fns = ['real_python', 'shebang', 'install_host'].map(n => sh.match(new RegExp(`^${n}\\(\\) \\{[\\s\\S]*?^\\}\\n`, 'm'))[0]).join('');
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mephisto-shebang-')));
        const body = "import json, sys\nprint(json.dumps([sys.executable, sys.argv]))\n";
        try {
            for (const dir of ['plain', 'My Projects', 'a "b" $HOME `c']) {
                const bin = path.join(tmp, dir), py = path.join(bin, 'bin/python3');
                // a virtual environment, not a link: a framework python reports the path behind a link as its own
                const venv = run(real, ['-m', 'venv', '--without-pip', bin]);
                if (!fs.existsSync(py)) { console.log(`ok   GAP-23: "${dir}" skipped (python3 makes no virtual environment here: ${String(venv.stderr).slice(-80)})`); continue; }
                // as pyenv does it: a script in front of the python
                const shim = path.join(bin, 'shim'), host = path.join(bin, 'x host.py');
                fs.writeFileSync(shim, `#!/bin/sh\nexec '${py}' "$@"\n`, {mode: 0o755});
                fs.writeFileSync(path.join(bin, 'src.py'), '#!/usr/bin/env python3\n' + body);
                for (const [what, given] of [['', py], [', behind a shim', shim]]) {
                    const r = run('/bin/bash', ['-c', 'set -euo pipefail\n' + fns + 'install_host src.py "x host.py" "$(real_python "$GIVEN")"'],
                        {HOME: tmp, SRC_DIR: bin, RUNTIME_DIR: bin, GIVEN: given});
                    if (dir === 'plain') ok(`GAP-23: a path with no space keeps its one-line shebang, byte for byte${what}`,
                        fs.readFileSync(host, 'utf8') === `#!${py}\n` + body, r.stderr || fs.readFileSync(host, 'utf8'));
                    const s = run(host, ['chrome-extension://x/', 'two words']);
                    let out = null; try { out = JSON.parse(s.stdout); } catch (e) { /* did not start */ }
                    ok(`GAP-23: a host pinned to a python in "${dir}"${what} starts under it, with its own path and arguments`,
                       JSON.stringify(out) === JSON.stringify([py, [host, 'chrome-extension://x/', 'two words']]), [r.stderr, s.error?.code, s.stderr, out]);
                }
            }
        } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
    }
}
// ---- the installer, run whole in a home folder of its own: every host it registers starts and answers ----
(async () => {
    const os = require('os'), path = require('path'), {spawn, spawnSync} = require('child_process');
    if (process.platform === 'win32' || spawnSync('python3', ['-V']).error) return console.log('ok   INSTALL: skipped (needs bash and python3)');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mephisto-install-')), home = path.join(d, 'my home'), src = path.join(d, 'native-host');
    try {
        const mac = process.platform === 'darwin';
        const profile = path.join(home, mac ? 'Library/Application Support/Google/Chrome' : '.config/google-chrome');
        fs.mkdirSync(profile, {recursive: true}); fs.mkdirSync(path.join(d, 'Tetrarch')); fs.writeFileSync(path.join(d, 'Tetrarch/uci.py'), '');
        fs.mkdirSync(src);
        for (const f of fs.readdirSync(ROOT + '/native-host')) if (/\.(py|sh)$/.test(f)) fs.copyFileSync(ROOT + '/native-host/' + f, path.join(src, f));
        // a Rodent that is there already is not built from its source
        fs.mkdirSync(path.join(src, 'engines/rodent-iv'), {recursive: true});
        const eng = path.join(d, 'eng'); fs.writeFileSync(eng, '#!/bin/sh\n', {mode: 0o755}); fs.copyFileSync(eng, path.join(src, 'engines/rodent-iv/rodent-iv'));
        const install = (id) => new Promise(res => {
            const p = spawn('/bin/bash', [path.join(src, 'install-native.sh'), '--ext-id', id, '--stockfish', eng, '--fairy', eng, '--tetrarch', path.join(d, 'Tetrarch'),
                '--trapdoor', eng, '--no-fairy-nets'], {env: {...process.env, HOME: home}});
            let out = ''; p.stdout.on('data', x => { out += x; }); p.stderr.on('data', x => { out += x; });
            p.on('close', code => res([code, out]));
        });
        const A = 'a'.repeat(32), B = 'b'.repeat(32), first = await install(A), dir = path.join(profile, 'NativeMessagingHosts');
        const manifests = () => Object.fromEntries(fs.readdirSync(dir).sort().map(f => [f, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))]));
        const one = first[0] === 0 ? manifests() : {};
        const chess = !spawnSync('python3', ['-c', 'import chess.engine']).status;
        ok('INSTALL: every host given is registered under its own name, for this extension', JSON.stringify(Object.keys(one)) === JSON.stringify(
            [...(chess ? ['com.fairy_native.host.json', 'com.rodent_native.host.json', 'com.sf_native.host.json'] : []), 'com.tetrarch.host.json', 'com.trapdoor.host.json'])
            && Object.entries(one).every(([f, m]) => m.name + '.json' === f && m.type === 'stdio' && m.description && JSON.stringify(m.allowed_origins) === `["chrome-extension://${A}/"]`), [first, one]);
        const ping = (file) => new Promise(res => {
            const p = spawn(file, [`chrome-extension://${A}/`]), body = Buffer.from(JSON.stringify({id: 1, cmd: 'ping'})), len = Buffer.alloc(4);
            let out = Buffer.alloc(0), err = ''; p.stderr.on('data', x => { err += x; });
            p.stdout.on('data', x => { out = Buffer.concat([out, x]); p.stdin.end(); });   // the port closes once the answer is in
            p.on('error', e => res(String(e))); p.on('close', () => { try { res(JSON.parse(out.subarray(4))); } catch (e) { res(err.slice(-300)); } });
            len.writeUInt32LE(body.length); p.stdin.on('error', () => {}); p.stdin.write(Buffer.concat([len, body]));
        });
        for (const [f, m] of Object.entries(one)) { const r = await ping(m.path); ok(`INSTALL: ${f.slice(4, -10)} starts from its manifest and answers a ping`, r.ok === true && r.protocol > 1, r); }
        const second = await install(B), two = second[0] === 0 ? manifests() : {};
        ok('INSTALL: a run for a second extension id keeps the first', Object.keys(two).length === Object.keys(one).length
            && Object.values(two).every(m => JSON.stringify(m.allowed_origins) === `["chrome-extension://${B}/","chrome-extension://${A}/"]`), [second, two]);
    } finally { fs.rmSync(d, {recursive: true, force: true}); }
})().catch(e => { fails++; console.log('FAIL INSTALL threw: ' + (e && e.stack || e)); });
// ---- which search ends when: the real hosts over a stand-in engine that searches until its time or a `stop` ----
(async () => {
    const os = require('os'), path = require('path'), {spawn, spawnSync} = require('child_process');
    const FAKE = `import sys, threading, time
halt = threading.Event()
def say(*l): print(*l, sep='\\n', flush=True)
def search(ms):
    end = time.time() + ms / 1000
    while time.time() < end and not halt.is_set(): say('info depth 1 score cp 10 nodes 1 nps 1 pv e2e4 e7e5'); time.sleep(0.02)
    say('bestmove e2e4')
for line in sys.stdin:
    t = line.split()
    if t[0] == 'uci': say('option name UCI_Variant type combo default chess var chess var trapdoor', 'option name Hash type spin default 1 min 1 max 99', 'uciok')
    elif t[0] == 'isready': say('readyok')
    elif t[0] == 'go': open(__file__ + '.go', 'a').write('g'); halt.clear(); threading.Thread(target=search, args=(int(t[t.index('movetime') + 1]),), daemon=True).start()
    elif t[0] == 'stop': halt.set()
    elif t[0] == 'quit': break
`;
    for (const [host, files] of [['uci-native-host.py', {'uci-native.path': 'uci.py'}], ['trapdoor-host.py', {'trapdoor-path': 'uci.py'}], ['tetrarch-host.py', {'tetrarch-path': ''}]]) {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mephisto-stop-')), one = host.startsWith('tetrarch'), name = host.split('-host')[0];
        let p;
        try {
            const py = spawnSync('python3', ['-c', 'import sys; print(sys.executable)' + (host[0] === 'u' ? '; import chess.engine' : '')], {encoding: 'utf8'});
            if (py.status !== 0) { console.log(`ok   STOP: ${name} skipped (no python3, or no python-chess here)`); continue; }
            for (const f of fs.readdirSync(ROOT + '/native-host')) if (/\.py$/.test(f)) fs.copyFileSync(ROOT + '/native-host/' + f, path.join(d, f));
            fs.writeFileSync(path.join(d, 'uci.py'), `#!${py.stdout.trim()}\n` + FAKE, {mode: 0o755});
            for (const [f, to] of Object.entries(files)) fs.writeFileSync(path.join(d, f), path.join(d, to));
            p = spawn('python3', ['-B', path.join(d, host)], {env: {...process.env, TETRARCH_DIR: ''}, stdio: ['pipe', 'pipe', 'ignore']});
            const got = [], waits = []; let buf = Buffer.alloc(0);
            p.stdout.on('data', (b) => { buf = Buffer.concat([buf, b]);
                while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) { const n = 4 + buf.readUInt32LE(0); got.push(JSON.parse(buf.subarray(4, n))); buf = buf.subarray(n); }
                for (const w of [...waits]) w(); });
            const until = (f, ms = 20000) => new Promise(res => { const w = () => { const r = f(); if (r) end(r); }, end = (r) => { clearTimeout(t); waits.splice(waits.indexOf(w), 1); res(r); }, t = setTimeout(() => end(null), ms); waits.push(w); w(); });
            const send = (m) => { const b = Buffer.from(JSON.stringify(m)), l = Buffer.alloc(4); l.writeUInt32LE(b.length); p.stdin.write(Buffer.concat([l, b])); };
            const search = (id, time) => send({id, cmd: 'analyse', fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', fen4: 'x', time});
            const running = (id) => until(() => got.some(m => m.id === id && m.info)), answer = (id) => until(() => got.find(m => m.id === id && !m.info));
            const lives = async (id) => { const n = got.length; return !!await until(() => got.slice(n + 3).some(m => m.id === id && m.info)) && !got.some(m => m.id === id && !m.info); };
            const brief = (m) => m && [!!m.superseded, m.done === true, m.error];
            const is = (what, have, want) => ok(`STOP: ${name}: ${what}`, JSON.stringify(have) === JSON.stringify(want), have);
            search(1, 60000); await running(1);
            send({id: 2, cmd: 'stop', search: 99});
            is('a stop for another search changes nothing', [(await answer(2))?.ok, await lives(1)], [true, true]);
            send({id: 3, cmd: 'stop', search: 1});
            is('a stop ends the search it names at once, and that search says so', [(await answer(3))?.ok, brief(await answer(1))], [true, [true, true, undefined]]);
            search(4, 60000); await running(4); search(5, 60000); search(6, 60000); send({id: 7, cmd: 'stop', search: 6});
            if (one) {
                is('a newer search waits for the running one', [(await answer(7))?.ok, await lives(4)], [true, true]);
                send({id: 8, cmd: 'stop', search: 4});
            }
            is(one ? 'searches cut while they wait answer without running' : 'a newer search ends the ones before it', [brief(await answer(4)), brief(await answer(5)), brief(await answer(6))], Array(3).fill([true, true, undefined]));
            if (host[0] === 'u') {
                send({id: 20, cmd: 'configure', options: {Hash: 8}}); await answer(20);
                search(21, 60000); await running(21); send({id: 22, cmd: 'configure', options: {Hash: 8}});
                is('a configure that changes nothing is answered while the search goes on', [(await answer(22))?.ok, await lives(21)], [true, true]);
                send({id: 23, cmd: 'configure', options: {Hash: 9}});
                is('one that changes something ends the search', [brief(await answer(21)), (await answer(23))?.ok], [[true, true, undefined], true]);
            }
            search(9, 60); const last = await answer(9), went = fs.readFileSync(path.join(d, 'uci.py.go'), 'utf8').length;
            is('the next search is answered as usual', [brief(last), last?.bestmove, went], [[false, true, undefined], 'e2e4', one ? 3 : went]);
        } finally { try { p?.stdin.end(); } catch (e) { /* gone */ } p?.kill(); fs.rmSync(d, {recursive: true, force: true}); }
    }
})().catch(e => { fails++; console.log('FAIL STOP threw: ' + (e && e.stack || e)); });
// ---- a ping is asked for on every open of the panel, so it loads nothing that only a search needs ----
(async () => {
    const os = require('os'), path = require('path'), {spawn} = require('child_process');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mephisto-ping-'));
    try {
        for (const f of fs.readdirSync(ROOT + '/native-host')) if (/\.py$/.test(f)) fs.copyFileSync(ROOT + '/native-host/' + f, path.join(d, f));
        fs.writeFileSync(path.join(d, 'uci-native.path'), path.join(d, 'uci-native-host.py'));
        const ping = (...flags) => new Promise(res => {
            const p = spawn('python3', ['-B', ...flags, path.join(d, 'uci-native-host.py')]), body = Buffer.from('{"id": 1, "cmd": "ping"}'), len = Buffer.alloc(4); len.writeUInt32LE(body.length);
            let out = '', err = '';
            p.stdout.on('data', (b) => { out += b.toString('latin1'); p.stdin.end(); }); p.stderr.on('data', (b) => { err += b; });
            p.on('error', () => res(null)); p.on('close', () => res([out.slice(4), err]));
            p.stdin.on('error', () => {}); p.stdin.write(Buffer.concat([len, body]));
        });
        const bare = await ping('-S'), full = await ping('-X', 'importtime');   // -S: without the installed packages
        if (!bare) return console.log('ok   PING: skipped (no python3 here)');
        ok('PING: without python-chess the host ends unanswered (an answer of any kind reads as an installed engine)', bare[0] === '' && /python-chess is missing/.test(bare[1]), bare);
        if (!full[0]) return console.log('ok   PING: the rest skipped (no python-chess here)');
        const loaded = full[1].split('\n').map(l => l.split('|')[2]?.trim());
        ok('PING: a ping loads neither python-chess nor asyncio', /"ok": true/.test(full[0]) && loaded.includes('host_common') && !loaded.some(m => /^(chess|asyncio)\b/.test(m || '')), loaded.filter(m => /chess|asyncio/.test(m || '')));
    } finally { fs.rmSync(d, {recursive: true, force: true}); }
})().catch(e => { fails++; console.log('FAIL PING threw: ' + (e && e.stack || e)); });
// ---- the hosts' log is cut at a host's start once it is over 1 MB, and an ordinary request writes nothing to it ----
(async () => {
    const os = require('os'), path = require('path'), {spawn} = require('child_process');
    for (const host of ['uci-native-host.py', 'tetrarch-host.py', 'trapdoor-host.py']) {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mephisto-log-')), at = (n) => path.join(d, n), size = (n) => { try { return fs.statSync(at(n)).size; } catch (e) { return -1; } };
        try {
            for (const f of fs.readdirSync(ROOT + '/native-host')) if (/\.py$/.test(f)) fs.copyFileSync(ROOT + '/native-host/' + f, at(f));
            fs.writeFileSync(at('uci-native.path'), at(host));
            const start = (log) => new Promise(res => {
                fs.writeFileSync(at('host-debug.log'), log);
                const p = spawn('python3', ['-B', at(host)]), body = Buffer.from('{"id": 1, "cmd": "ping"}'), len = Buffer.alloc(4); len.writeUInt32LE(body.length);
                let answered = false; p.stdout.on('data', () => { answered = true; p.stdin.end(); });
                p.on('error', () => res(null)); p.on('close', () => res([answered, size('host-debug.log'), size('host-debug.old.log')]));
                p.stdin.on('error', () => {}); p.stdin.write(Buffer.concat([len, body]));
            });
            const small = await start('x'.repeat(1000)), big = await start('x'.repeat(1100000));
            if (!small || (host[0] === 'u' && !small[0])) { console.log(`ok   LOG: ${host} skipped (no python3, or no python-chess here)`); continue; }
            ok(`LOG: ${host} leaves a small log alone, and a start with a ping adds no line`, JSON.stringify(small) === '[true,1000,-1]', small);
            ok(`LOG: ${host} puts a log over 1 MB aside when it starts`, JSON.stringify(big) === '[true,-1,1100000]', big);
        } finally { fs.rmSync(d, {recursive: true, force: true}); }
    }
})().catch(e => { fails++; console.log('FAIL LOG threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.347 GAP-13: the native host's do_analyse, the real file with a stand-in engine that records what it is asked ----
(async () => {
    const py = `import importlib.util, json, os, shutil, sys, tempfile, threading, time, types
try:
    import chess, chess.engine
except Exception:
    print('NOCHESS'); sys.exit(0)
d = tempfile.mkdtemp(prefix='mephisto-analyse-')
out = {}
try:
    p = os.path.join(d, 'x-host.py')                  # the host reads x.path beside itself, and logs there
    shutil.copy(sys.argv[1], p)
    for shared in ('host_common.py', 'uci_engine.py'): shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), shared), d)
    open(os.path.join(d, 'x.path'), 'w').write(p)
    sys.argv = [p]; sys.path.insert(0, d)
    spec = importlib.util.spec_from_file_location('host', p)
    h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h); h.load_chess()
    E4, start = chess.Move.from_uci('e2e4'), chess.STARTING_FEN
    white = lambda s: chess.engine.PovScore(s, chess.WHITE)
    class Analysis:
        def __init__(s, slow, info):
            s.slow, s.stopped, s.multipv = slow, threading.Event(), [info]
        def __enter__(s): return s
        def __exit__(s, *a): pass
        def stop(s): s.stopped.set()
        def __iter__(s):
            yield s.multipv[0]
            if s.slow: s.stopped.wait(3)
        def wait(s): return types.SimpleNamespace(move=s.multipv[0]['pv'][0])
    class Engine:
        def __init__(s):
            s.calls, s.slow = [], False
            s.options = chess.engine.UciOptionMap(); s.options['MultiPV'] = types.SimpleNamespace(min=1, max=5)
            s.info = {'pv': [E4], 'score': white(chess.engine.Cp(10)), 'depth': 7}
        def analysis(s, board, limit, multipv):
            a = Analysis(s.slow, s.info); s.calls.append((board, limit, multipv, a)); return a
    e, sent = Engine(), []
    out['defaults'] = [h.DEFAULT_THREADS, os.cpu_count(), h.DEFAULT_HASH_MB]
    h.get_engine, h.send_message = (lambda: e), sent.append
    def ask(mid=1, **m):
        n, msg = len(e.calls), {'id': mid, 'cmd': 'analyse', 'fen': start, 'time': 100, **m}
        h._on_arrival(msg); h._searches.arrived(msg)
        try: r = h.do_analyse(msg)
        except Exception as x: r = {'error': str(x) or type(x).__name__}
        h._searches.answered(msg)
        return {**r, 'cut': msg.get('cut')}, (e.calls[-1] if len(e.calls) > n else None)
    r, c = ask(mid=4, multipv=3)
    out['plain'] = [r['bestmove'], bool(r['cut']), c[2], c[1].time, list(sent)]
    out['clamped'] = ask(multipv=20)[1][2]
    out['limits'] = [[c[1].depth, c[1].nodes, c[1].time] for c in (ask(depth=9)[1], ask(nodes=500, depth=9)[1])]
    r, c = ask(fen='8/8/8/8/8/8/8/8 w - - 0 1'); out['no_kings'] = [r.get('error'), c is None]
    r, c = ask(fen='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq e3 0 1')
    out['ep'] = [r.get('error'), c is not None and c[0].ep_square is None]
    r, c = ask(moves='e2e4 e7e5'); out['moves'] = c and c[0].fen()
    r, c = ask(moves='e2e5'); out['illegal'] = [bool(r.get('error')), c is None]
    out['c960'] = [ask()[1][0].chess960]
    for opts in ({'UCI_Variant': 'fischerandom'}, {'UCI_Chess960': True}):
        h.engine_options.update(opts); out['c960'].append(ask()[1][0].chess960)
        for k in opts: del h.engine_options[k]
    # Black to move gives mate: the score arrives from Black's side
    e.info = {'pv': [chess.Move.from_uci('d8h4')], 'score': chess.engine.PovScore(chess.engine.Mate(1), chess.BLACK), 'depth': 3}
    out['mate'] = ask(fen='rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2')[0]['lines'][0].get('mate')
    e.info = {'pv': [E4], 'score': white(chess.engine.Cp(10)), 'depth': 7}
    # a second request while the first still searches
    e.slow, first = True, {}
    t = threading.Thread(target=lambda: first.update(ask(mid=5, time=5000)[0])); t.start()
    end = time.time() + 10
    while h._searches.running is None and time.time() < end: time.sleep(0.005)
    running = e.calls[-1][3]; e.slow = False
    second = ask(mid=6)[0]; t.join(10)
    out['newer'] = [running.stopped.is_set(), first.get('cut'), second.get('cut'), second.get('bestmove')]
finally:
    shutil.rmtree(d, ignore_errors=True)
print(json.dumps(out))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-I', '-B', '-c', py, ROOT + '/native-host/uci-native-host.py'],
        {encoding: 'utf8', timeout: 60000}, (e, stdout, stderr) => res({gone: e?.code === 'ENOENT', stdout, stderr})));
    if (r.gone || r.stdout.trim() === 'NOCHESS') return console.log('ok   GAP-13: skipped (no python3 with python-chess here)');
    let o = null; try { o = JSON.parse(r.stdout); } catch (e) { return ok('GAP-13: the host check ran', false, r.stderr.slice(-400)); }
    const is = (name, got, want) => ok('GAP-13: ' + name, JSON.stringify(got) === JSON.stringify(want), got);
    const [best, over, width, time, sent] = o.plain;
    ok('GAP-13: with no setting a search takes half the cores at most, and 512 MB', o.defaults[0] >= 1 && o.defaults[0] <= Math.max(1, o.defaults[1] / 2) && o.defaults[2] === 512, o.defaults);
    is('a search answers its move, with the width and time of the request', [best, over, width, time], ['e2e4', false, 3, 0.1]);
    is('...and streams each depth under the request\'s own id', sent.map(m => [m.id, m.info?.depth, m.info?.score]), [[4, 7, 10]]);
    is('more lines than the engine allows are cut to its maximum', o.clamped, 5);
    is('a depth or node limit reaches the engine, with the time as its ceiling', o.limits, [[9, null, 0.1], [null, 500, 0.1]]);
    is('a board with no kings is refused and never reaches the engine', o.no_kings, ['illegal position', true]);
    is('an en-passant square no pawn could have left is dropped, and the position is searched', o.ep, [null, true]);
    is('the moves of the request are played on the board', o.moves, 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');
    is('...and an illegal one is an error, not sent to the engine', o.illegal, [true, true]);
    is('Chess960 is searched as Chess960, by variant or by option', o.c960, [false, true, true]);
    is('a mate for Black is negative', o.mate, -1);
    is('a newer request stops the running search, which is marked as cut; the newer one is not', o.newer, [true, true, null, 'e2e4']);
})().catch(e => { fails++; console.log('FAIL GAP-13 threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 follow-up L30: the native host's tbprobe answers a WDL-only folder's verdict instead of "missing table" ----
// (runs the host's own do_tbprobe over a stand-in KRvK set: WDL present, every DTZ lookup missing, as python-chess raises it)
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const py = `import ast, json, sys
try:
    import chess, chess.syzygy as S
except Exception:
    print('NOCHESS'); sys.exit(0)
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'do_tbprobe']
class TB:
    def __init__(s, dtz, wdl=True): s.dtz, s.wdl = dtz, wdl
    def probe_wdl(s, b):
        if not s.wdl: raise S.MissingTableError('did not find wdl table KRvK')
        return 2 if b.pieces(chess.ROOK, b.turn) else -2
    def probe_dtz(s, b):
        if s.dtz is None: raise S.MissingTableError('did not find dtz table KRvK')
        return s.dtz(b)
ns = {'_TB_CATEGORY': {2: 'win', 1: 'cursed-win', 0: 'draw', -1: 'blessed-loss', -2: 'loss'}}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
F = '8/8/8/8/8/8/R7/K6k w - - 0 1'
out = []
for tb in (TB(None), TB(None, wdl=False), TB(lambda b: 9 if not b.move_stack else (-5 if b.peek().uci() == 'a2a3' else -9))):
    ns['_tb_open'] = lambda p, tb=tb: tb
    r = ns['do_tbprobe']({'fen': F, 'path': '/x'})
    out.append({'error': r.get('error'), 'category': r.get('category'), 'dtz': r.get('dtz'),
                'moves': [[m['uci'], m['category'], m['dtz']] for m in r.get('moves', [])]})
# a pawn beside the rook, so a zeroing move exists; the other moves keep the shorter distance
def order(fen, zeroing, other):
    ns['_tb_open'] = lambda p: TB(lambda b: (zeroing if b.halfmove_clock == 0 else other))
    r = ns['do_tbprobe']({'fen': fen, 'path': '/x'})
    return [m['zeroing'] for m in r['moves']]
out.append({'winning': order('7k/8/8/8/8/8/R6P/K7 w - - 0 1', -30, -5), 'losing': order('7k/p7/8/8/8/8/6R1/K7 b - - 0 1', 30, 5),
            'castling': ns['do_tbprobe']({'fen': '7k/8/8/8/8/8/8/R3K3 w Q - 0 1', 'path': '/x'})})
print(json.dumps(out))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/native-host/uci-native-host.py'], {encoding: 'utf8'});
    if (r.error || (r.stdout || '').trim() === 'NOCHESS') console.log('ok   L30: skipped (no python3 with python-chess here)');
    else {
        let res = null; try { res = JSON.parse(r.stdout); } catch (e) { console.log('L30 python said: ' + (r.stderr || '').slice(-300)); res = []; }
        const [wdlOnly, noWdl, full, more] = res;
        ok('L30: a folder with the KRvK .rtbw and no .rtbz answers the verdict locally (it said "missing table" and went online)',
           wdlOnly && !wdlOnly.error && wdlOnly.category === 'win' && wdlOnly.dtz === null, wdlOnly);
        ok('L30: ...and every move keeps its verdict, with no distance',
           wdlOnly?.moves?.length > 0 && wdlOnly.moves.every(m => m[2] === null) && wdlOnly.moves.some(m => m[1] === 'loss'), wdlOnly && wdlOnly.moves);
        ok('L30: a missing WDL table still fails the probe (no verdict to give)', noWdl && /missing table/.test(noWdl.error || ''), noWdl);
        ok('L30: a full set still ranks by dtz (the shortest win first)', full && !full.error && full.moves?.[0]?.[0] === 'a2a3' && full.dtz === 9, full?.moves?.slice(0, 3));
        // the lichess order: a capture or pawn move restarts the count, so its larger distance is still progress
        ok('GAP-13: a winning side\'s pawn moves come before its other moves whatever the distance, a losing side\'s come after',
           more && [true, false].every(z => more.winning.includes(z) && more.losing.includes(z))
           && more.winning.lastIndexOf(true) < more.winning.indexOf(false) && more.losing.lastIndexOf(false) < more.losing.indexOf(true), more);
        ok('GAP-13: a position with castling rights is refused, not answered as if it had none',
           /castling/.test(more?.castling?.error || '') && !more.castling.moves, more?.castling);
    }
})();
// ---- audit 3.1.330 follow-up L36: a Tetrarch that dies mid-game is reported with its own stderr, not a bare "stopped responding" ----
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    // the real host (stdlib only) over a stand-in uci.py that starts fine and crashes on its first `go`
    const run = `import json, os, shutil, struct, subprocess, sys, tempfile
d = tempfile.mkdtemp(); repo = os.path.join(d, 'Tetrarch'); os.mkdir(repo)
open(os.path.join(repo, 'uci.py'), 'w').write('''import sys
for line in sys.stdin:
    c = line.split()
    if c[:1] == ['uci']: print('uciok', flush=True)
    elif c[:1] == ['isready']: print('readyok', flush=True)
    elif c[:1] == ['go']: raise MemoryError('search table too large for this machine')
''')
shutil.copy(sys.argv[1], os.path.join(d, 'tetrarch-host.py')); shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), 'host_common.py'), d); open(os.path.join(d, 'tetrarch-path'), 'w').write(repo + '\\n')
env = dict(os.environ); env.pop('TETRARCH_DIR', None)
p = subprocess.Popen([sys.executable, os.path.join(d, 'tetrarch-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
out = []
for m in ({'id': 1, 'cmd': 'configure', 'options': {'Mode': 'teams'}}, {'id': 2, 'cmd': 'analyse', 'setup': 'classic', 'time': 100}):
    b = json.dumps(m).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
    h = p.stdout.read(4); out.append(json.loads(p.stdout.read(struct.unpack('<I', h)[0])) if len(h) == 4 else None)
p.stdin.close(); p.wait(10); shutil.rmtree(d, ignore_errors=True)
print(json.dumps(out))`;
    const b = await pyRun(['-I', '-B', '-c', run, ROOT + '/native-host/tetrarch-host.py'], {encoding: 'utf8', timeout: 300000});
    if (b.error) console.log('ok   L36: skipped (no python3 here)');
    else {
        let r = null; try { r = JSON.parse(b.stdout); } catch (e) { r = [null, (b.stderr || '').slice(-300)]; }
        ok('L36: the stand-in engine starts (configure answers ok)', r && r[0] && r[0].ok === true, r && r[0]);
        ok('L36: an engine crash mid-search answers "stopped responding" WITH its last stderr line',
           r && r[1] && /^Tetrarch stopped responding: /.test(r[1].error || '') && /MemoryError: search table too large for this machine/.test(r[1].error), r && r[1]);
    }
})();
// ---- audit 3.1.330 follow-up L37: the native host's setup hints name what exists on each OS (no installer on Windows) ----
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    // _resolve_engine (+ its helper) and _apply_variant_net lifted out with ast; no .path, no net in the nets folder
    const py = `import ast, glob, json, os, sys, types
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in ('_setup_hint', '_resolve_engine', '_apply_variant_net')]
out = {}
for plat in ('win32', 'darwin', 'linux'):
    logs = []
    ns = {'sys': types.SimpleNamespace(platform=plat), 'os': os, 'glob': glob, 'NAME': 'sf-native', 'dbg': logs.append,
          'read_sibling': lambda name: None, '_NNUE_DIR': '/nonexistent-nets'}
    exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
    try:
        ns['_resolve_engine'](); exit_text = None
    except SystemExit as e:
        exit_text = str(e)
    ns['_apply_variant_net']('crazyhouse')
    out[plat] = [exit_text, logs]
print(json.dumps(out))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/native-host/uci-native-host.py'], {encoding: 'utf8'});
    if (r.error) console.log('ok   L37: skipped (no python3 here)');
    else {
        let res = {}; try { res = JSON.parse(r.stdout); } catch (e) { res = {err: (r.stderr || '').slice(-300)}; }
        const w = res.win32 || [], m = res.darwin || [];
        ok('L37: on Windows a missing engine path says to write sf-native.path, not to re-run an installer that does not exist there',
           /sf-native\.path/.test(w[0] || '') && !/installer/.test(w[0] || '') && (w[1] || []).some(l => /sf-native\.path beside this host/.test(l)), w);
        ok('L37: ...and a missing variant net points at fetch-fairy-nets.py', (w[1] || []).some(l => /no net for crazyhouse.*fetch-fairy-nets\.py/.test(l)), w[1]);
        ok('L37: macOS and Linux keep "re-run the native installer"', /re-run the native installer/.test(m[0] || '')
           && /re-run the native installer/.test((res.linux || [])[0] || '') && (m[1] || []).some(l => /no net for crazyhouse.*re-run the installer/.test(l)), [m, res.linux]);
    }
})();
// ---- audit 3.1.330 follow-up L18: remote-engine.py answers a wrong route or method in JSON, so the panel does not
// call it "something other than remote-engine.py" (MPH-E03 stays for HTML from a foreign server) ----
(async () => {
    // Flask's test client; no engine is started, since a 404/405 never reaches one. Not -I: flask is often a
    // user-site install, which -I hides; -E and a temp cwd keep the environment and the tree out of the imports.
    const py = `import importlib.util, json, sys
try:
    import flask, chess
except ImportError:
    print('null'); sys.exit(0)
src = sys.argv[1]; sys.argv = ['remote-engine.py', 'no-engine']
spec = importlib.util.spec_from_file_location('re_l18', src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
c = m.app.test_client(); out = []
for meth, url in (('post', '/nope'), ('get', '/analyse')):
    r = getattr(c, meth)(url)
    out.append([r.status_code, r.content_type, r.get_json(silent=True), r.headers.get('Allow', '')])
print(json.dumps(out))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(r.stdout); } catch (e) { got = (r.stderr || String(r.e)).slice(-300); }
    if (got === null) console.log('ok   L18: skipped (no python3 with flask + python-chess here)');
    else {
        const [nf, na] = Array.isArray(got) ? got : [[], []];
        ok('L18: a wrong route answers 404 as JSON with an error', nf[0] === 404 && /json/.test(nf[1]) && /^404 Not Found/.test(nf[2]?.error || ''), got);
        ok('L18: a wrong method answers 405 as JSON and keeps its Allow header', na[0] === 405 && /json/.test(na[1]) && /^405 /.test(na[2]?.error || '') && /POST/.test(na[3]), got);
    }
})();
// ---- audit 3.1.347 GAP-11: the two local servers answer this computer only (they start engines and move the mouse) ----
for (const f of ['remote-engine.py', 'mephisto-clicker.py']) {
    const runs = fs.readFileSync(ROOT + '/src/scripts/' + f, 'utf8').split('\n').filter(l => /^\s*app\.run\(/.test(l));
    const good = runs.length > 0 && runs.every(l => /[(,]\s*host='127\.0\.0\.1'\s*[,)]/.test(l));
    if (good) console.log(`ok   GAP-11: ${f} listens on 127.0.0.1 only`); else { fails++; console.log(`FAIL GAP-11: ${f} listens on 127.0.0.1 only  (got ${JSON.stringify(runs)})`); }
}
// ---- both local servers answer the extension and the user's own scripts, never a website ----
(async () => {
    const py = `import importlib.util, json, sys, types
try:
    import flask, chess
except ImportError:
    print('null'); sys.exit(0)
sys.modules['pyautogui'] = types.ModuleType('pyautogui')
out, files = {}, sys.argv[1:]
for path, name in ((files[0], '/analyse'), (files[1], '/performClick')):
    sys.argv = [path, 'no-engine'][:2 if name == '/analyse' else 1]
    spec = importlib.util.spec_from_file_location('server', path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    m.may_post_events = lambda: True
    c = m.app.test_client()
    out[name] = [c.post(name, headers={'Origin': o} if o else {}).status_code for o in (None, 'chrome-extension://abc', 'https://lichess.org', 'https://evil.example', 'null')]
print(json.dumps(out))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py', ROOT + '/src/scripts/mephisto-clicker.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(r.stdout); } catch (e) { got = {err: (r.stderr || String(r.e)).slice(-300)}; }
    if (got === null) return console.log('ok   ORIGIN: skipped (no python3 with flask + python-chess here)');
    for (const name of ['/analyse', '/performClick'])
        ok(`ORIGIN: ${name} takes a request of the extension or of a script (400: it is empty here), and refuses every website`, JSON.stringify(got[name]) === '[400,400,403,403,403]', got);
})();
// ---- audit 3.1.330 follow-up L19: remote-engine.py says the extension only calls 9090 (help, startup, port in use) ----
{
    const py = fs.readFileSync(ROOT + '/src/scripts/remote-engine.py', 'utf8');
    const bg = workerSource();
    const relayed = [...bg.matchAll(/'http:\/\/localhost:(\d+)\/(?:configure|analyse)'/g)].map(m => m[1]);
    ok('L19: the worker relays the Remote Engine on 9090 only (what the messages below promise)', relayed.length === 2 && relayed.every(p => p === '9090'), relayed);
    ok('L19: --port help says the extension only calls 9090', /'--port'[\s\S]{0,200}The extension only calls 9090/.test(py));
    ok('L19: another port prints a NOTE at startup', /if args\.port != 9090:\s*\n\s*print\(f'NOTE: the extension only calls port 9090/.test(py));
    ok('L19: a port in use no longer advises moving to another port', !/Try another port/.test(py) && /except SystemExit as ex:/.test(py));
}
// ---- audit 3.1.330 follow-up L38: remote-engine.py reports the options its engine did not take, and the panel stops
// showing an Elo cap the engine has no UCI_Elo for (Lc0 played at full strength under a "1500" label) ----
(async () => {
    // 1. the server, over two stand-in UCI engines: one without UCI_Elo (like Lc0), one with it (like Stockfish)
    const py = `import importlib.util, json, os, sys, tempfile
try:
    import flask, chess.engine
except ImportError:
    print('null'); sys.exit(0)
ENG = '''import sys
OPTS = %r
for l in sys.stdin:
    l = l.strip()
    if l == "uci":
        print("id name stand-in"); [print(o) for o in OPTS]; print("option name MultiPV type spin default 1 min 1 max 50"); print("uciok")
    elif l == "isready": print("readyok")
    elif l == "quit": break
    sys.stdout.flush()
'''
src = sys.argv[1]; d = tempfile.mkdtemp(); out = {}
for name, opts in (('noelo', []), ('elo', ['option name UCI_LimitStrength type check default false',
                                         'option name UCI_Elo type spin default 1350 min 1350 max 2850'])):
    eng = os.path.join(d, name + '.py'); open(eng, 'w').write(ENG % (opts,))
    sys.argv = ['remote-engine.py', eng]
    spec = importlib.util.spec_from_file_location('re_l38_' + name, src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    m.engine = chess.engine.SimpleEngine.popen_uci([sys.executable, '-E', eng])
    r = m.app.test_client().post('/configure', json={'MultiPV': 3, 'UCI_LimitStrength': True, 'UCI_Elo': 1500})
    out[name] = [r.status_code, (r.get_json() or {}).get('refused_options')]
    m.engine.quit()
print(json.dumps(out))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch (e) { got = (r.stderr || String(r.e)).slice(-300); }
    if (got === null) console.log('ok   L38: server half skipped (no python3 with flask + python-chess here)');
    else {
        ok('L38: an engine with no UCI_Elo gets the cap refused in the /configure answer', got?.noelo?.[0] === 200
           && JSON.stringify([...(got.noelo[1] || [])].sort()) === '["UCI_Elo","UCI_LimitStrength"]', got);
        ok('L38: ...and an engine that has it refuses nothing', got?.elo?.[0] === 200 && JSON.stringify(got.elo[1]) === '[]', got);
    }
    // 2. the panel: the label follows the answer, only for the Remote Engine and only while a cap is set
    const s = panelSource();
    const label = {textContent: ''}, slider = {value: '0', max: '1', style: {setProperty() {}}};
    const c = vm.createContext({i18n: (k, d) => d, PANEL_ROOT: {getElementById: (id) => id === 'qs_elo_val' ? label : id === 'qs_elo' ? slider : null},
        config: {engine: 'remote', elo: 1500}, remote_elo_refused: false});
    vm.runInContext(['ELO_RANGE', 'FULL_STRENGTH_ELO', 'elo_stops', 'engine_elo', 'paint_range', 'sync_elo_slider', 'note_remote_elo', 'paint_elo_slider']
        .map(n => declSrc(s, n)).join('\n') + ';var remote_elo_refused = false;', c);
    const note = c.note_remote_elo || (() => {});
    note({refused_options: ['UCI_LimitStrength', 'UCI_Elo']});
    ok('L38: a refused cap shows full strength, not the cap', /no Elo setting/.test(label.textContent), label.textContent);
    note({refused_options: []});
    ok('L38: ...and a cap the engine took shows its number again', label.textContent === 1500 || label.textContent === '1500', label.textContent);
    note({refused_options: ['UCI_Elo']}); note({});
    ok('L38: an older remote-engine.py (no list) leaves the label as it was', /no Elo setting/.test(label.textContent), label.textContent);
    vm.runInContext('config.engine = "sf18-native"; sync_elo_slider();', c);
    ok('L38: another engine never shows the Remote Engine\'s refusal', String(label.textContent) === '1500', label.textContent);
    ok('L38: both configures that carry the cap read the answer', (s.match(/\.then\(note_remote_elo\)/g) || []).length === 2);
})();
// ---- audit 3.1.330 follow-up L17: the HTTP Remote Engine's search carries its own MultiPV, so a configure beside it
// cannot lose the race and leave the first search at the old width ----
(async () => {
    // 1. the server: a recording stand-in for python-chess's engine, so no engine process is needed
    const py = `import importlib.util, json, sys, types
try:
    import flask, chess
except ImportError:
    print('null'); sys.exit(0)
src = sys.argv[1]; sys.argv = ['remote-engine.py', 'no-engine']
spec = importlib.util.spec_from_file_location('re_l17', src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
seen = []
class Search:
    multipv = []
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def __iter__(self): return iter(())
    def wait(self): return types.SimpleNamespace(move=None)
    def stop(self): pass
def analysis(board, limit, multipv=1): seen.append(multipv); return Search()
opt = types.SimpleNamespace(min=1, max=500)   # both spellings: python-chess's options are case-insensitive
m.engine = types.SimpleNamespace(options={'MultiPV': opt, 'multipv': opt}, analysis=analysis)
m.engine_options['MultiPV'] = 1                     # what the last /configure stored
c = m.app.test_client(); fen = chess.STARTING_FEN
c.post('/analyse', json={'fen': fen, 'time': 50, 'multipv': 4})   # the new width rides on the request
c.post('/analyse', json={'fen': fen, 'time': 50})                 # a request without it keeps the newest width
c.post('/analyse', json={'fen': fen, 'time': 50, 'multipv': True}) # not a width
print(json.dumps(seen))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch (e) { got = (r.stderr || String(r.e)).slice(-300); }
    if (got === null) console.log('ok   L17: server half skipped (no python3 with flask + python-chess here)');
    else ok('L17: remote-engine.py searches at the width the request carries over its stored MultiPV, and keeps it',
            JSON.stringify(got) === '[4,4,4]', got);
    // 2. the panel: /analyse carries the width the configure beside it pushes
    const s = panelSource();
    const c = vm.createContext({posted: []});
    vm.runInContext(`var config = {engine: 'remote'}; var remote_multipv_set = 5;
        function uses_native() { return false; } function uses_cloud() { return false; }
        async function call_backend(url, data) { posted.push([url, data]); return {}; }
        function parse_backend_json(x) { return x; } function remote_engine_options() { return {}; } ${declSrc(s, 'request_remote_analysis')}
`, c);
    await vm.runInContext(`request_remote_analysis('startfen', 300, 'e2e4')`, c);
    ok('L17: the HTTP /analyse request carries multipv', (c.posted[0] || [])[1]?.multipv === 5, c.posted[0]);
    vm.runInContext('remote_multipv_set = null', c); c.posted.length = 0;
    await vm.runInContext(`request_remote_analysis('startfen', 300, 'e2e4')`, c);
    ok('L17: ...and leaves the key out when no width is known (the server keeps its own)', c.posted[0] && !('multipv' in JSON.parse(JSON.stringify(c.posted[0][1]))), c.posted[0]);
    // 3. the panel's own Humanize switch takes the Multi Lines path (the HTTP search waits for the configure there)
    const tog = declSrc(s, 'on_toggle_changed'), h = tog.indexOf("if (key === 'humanize') {"), blk = tog.slice(h, tog.indexOf('\n    }\n', h));
    ok('L17: the panel\'s Humanize switch re-searches through search_again_at_new_width', h > 0 && /search_again_at_new_width\(\);/.test(blk)
       && !/request_remote_configure\(/.test(blk), blk.slice(0, 200));
})();
// ---- audit 3.1.330 follow-up L43: a Tetrarch that dies during configure is an error, not {ok: true} ----
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    // the real host (stdlib only) over a stand-in uci.py that starts fine and dies on a free-for-all Mode
    const run = `import json, os, shutil, struct, subprocess, sys, tempfile
d = tempfile.mkdtemp(); repo = os.path.join(d, 'Tetrarch'); os.mkdir(repo)
open(os.path.join(repo, 'uci.py'), 'w').write('''import sys
for line in sys.stdin:
    c = line.split()
    if c[:1] == ['uci']: print('uciok', flush=True)
    elif c[:1] == ['isready']: print('readyok', flush=True)
    elif c[:5] == ['setoption', 'name', 'Mode', 'value', 'ffa']: raise ValueError('no FFA tables in this build')
''')
shutil.copy(sys.argv[1], os.path.join(d, 'tetrarch-host.py')); shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), 'host_common.py'), d); open(os.path.join(d, 'tetrarch-path'), 'w').write(repo + '\\n')
env = dict(os.environ); env.pop('TETRARCH_DIR', None)
p = subprocess.Popen([sys.executable, os.path.join(d, 'tetrarch-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
out = []
for m in ({'id': 1, 'cmd': 'configure', 'options': {'Mode': 'teams'}}, {'id': 2, 'cmd': 'configure', 'options': {'Mode': 'ffa'}}):
    b = json.dumps(m).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
    h = p.stdout.read(4); out.append(json.loads(p.stdout.read(struct.unpack('<I', h)[0])) if len(h) == 4 else None)
p.stdin.close(); p.wait(10); shutil.rmtree(d, ignore_errors=True)
print(json.dumps(out))`;
    const b = await pyRun(['-I', '-B', '-c', run, ROOT + '/native-host/tetrarch-host.py'], {encoding: 'utf8', timeout: 300000});
    if (b.error) console.log('ok   L43: skipped (no python3 here)');
    else {
        let r = null; try { r = JSON.parse(b.stdout); } catch (e) { r = [null, (b.stderr || '').slice(-300)]; }
        ok('L43: a configure the engine survives still answers ok', r && r[0] && r[0].ok === true && !r[0].error, r && r[0]);
        ok('L43: an engine that dies during configure answers an error with its last stderr line, not ok',
           r && r[1] && !r[1].ok && /^Tetrarch stopped during configure: /.test(r[1].error || '') && /ValueError: no FFA tables in this build/.test(r[1].error), r && r[1]);
    }
})();
// ---- audit 3.1.330 follow-up L49: remote-engine.py's GET /config lists only the options its engine took ----
(async () => {
    const py = `import importlib.util, json, os, sys, tempfile
try:
    import flask, chess.engine
except ImportError:
    print('null'); sys.exit(0)
ENG = '''import sys
OPTS = %r
for l in sys.stdin:
    l = l.strip()
    if l == "uci":
        print("id name stand-in"); [print(o) for o in OPTS]; print("option name MultiPV type spin default 1 min 1 max 50"); print("uciok")
    elif l == "isready": print("readyok")
    elif l == "quit": break
    sys.stdout.flush()
'''
src = sys.argv[1]; d = tempfile.mkdtemp(); out = {}
for name, opts in (('noelo', []), ('elo', ['option name UCI_LimitStrength type check default false',
                                         'option name UCI_Elo type spin default 1350 min 1350 max 2850'])):
    eng = os.path.join(d, name + '.py'); open(eng, 'w').write(ENG % (opts,))
    sys.argv = ['remote-engine.py', eng]
    spec = importlib.util.spec_from_file_location('re_l49_' + name, src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    m.engine = chess.engine.SimpleEngine.popen_uci([sys.executable, '-E', eng])
    c = m.app.test_client()
    c.post('/configure', json={'MultiPV': 3, 'UCI_LimitStrength': True, 'UCI_Elo': 3000, 'Premove': False})
    cfg = c.get('/config').get_json()
    out[name] = {k: cfg.get(k) for k in ('MultiPV', 'UCI_LimitStrength', 'UCI_Elo', 'Premove')}
    m.engine.quit()
print(json.dumps(out))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch (e) { got = (r.stderr || String(r.e)).slice(-300); }
    if (got === null) console.log('ok   L49: skipped (no python3 with flask + python-chess here)');
    else {
        ok('L49: an engine without UCI_Elo: /config has no Elo keys and no Premove, only what it took',
           JSON.stringify(got?.noelo) === '{"MultiPV":3,"UCI_LimitStrength":null,"UCI_Elo":null,"Premove":null}', got);
        ok('L49: an engine with UCI_Elo: /config has the cap at the value it took (3000 clamped to its 2850)',
           JSON.stringify(got?.elo) === '{"MultiPV":3,"UCI_LimitStrength":true,"UCI_Elo":2850,"Premove":null}', got);
    }
})();
// ---- audit 3.1.330 follow-up L50: remote-engine.py's /configure stops the running search before it takes the engine lock,
// so a new line count does not wait out a whole search; the stopped search answers superseded ----
(async () => {
    // a stand-in engine that searches until its movetime or a `stop`, streaming info lines meanwhile
    const py = `import importlib.util, json, os, sys, tempfile, threading, time
try:
    import flask, chess.engine
except ImportError:
    print('null'); sys.exit(0)
ENG = '''import sys, threading, time
stop = threading.Event()
def search(ms):
    t0 = time.time(); d = 0
    while not stop.is_set() and time.time() - t0 < ms / 1000:
        d += 1; print("info depth %d score cp 10 pv e2e4" % d, flush=True); time.sleep(0.05)
    print("bestmove e2e4", flush=True)
for l in sys.stdin:
    l = l.strip()
    if l == "uci": print("id name stand-in\\\\noption name MultiPV type spin default 1 min 1 max 50\\\\nuciok", flush=True)
    elif l == "isready": print("readyok", flush=True)
    elif l.startswith("go"):
        w = l.split(); stop.clear(); threading.Thread(target=search, args=(int(w[w.index("movetime") + 1]),)).start()
    elif l == "stop": stop.set()
    elif l == "quit": break
'''
d = tempfile.mkdtemp(); eng = os.path.join(d, 'eng.py'); open(eng, 'w').write(ENG)
src = sys.argv[1]; sys.argv = ['remote-engine.py', eng]
spec = importlib.util.spec_from_file_location('re_l50', src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.engine = chess.engine.SimpleEngine.popen_uci([sys.executable, '-E', eng])
c = m.app.test_client(); fen = chess.STARTING_FEN; out = {}
c.post('/configure', json={'MultiPV': 1, 'Premove': False})
def run(kind):
    res = {}
    def search():
        t0 = time.time(); res['a'] = c.post('/analyse', json={'fen': fen, 'time': 3000}).get_json(); res['at'] = time.time() - t0
    t = threading.Thread(target=search); t.start(); time.sleep(0.4)
    t0 = time.time(); r = c.post('/configure', json={'MultiPV': 1, 'Premove': False} if kind == 'same' else {'MultiPV': 3}).get_json()
    ct = time.time() - t0; t.join()
    out[kind] = {'configure_s': round(ct, 2), 'search_s': round(res['at'], 2), 'superseded': bool(res['a'].get('superseded')),
                 'refused': r.get('refused_options')}
run('same'); run('change')
m.engine.quit()
print(json.dumps(out))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch (e) { got = (r.stderr || String(r.e)).slice(-300); }
    if (got === null) console.log('ok   L50: skipped (no python3 with flask + python-chess here)');
    else {
        const ch = got?.change || {}, same = got?.same || {};
        ok('L50: a /configure that changes something stops the 3 s search and answers at once', ch.configure_s < 1.5 && ch.search_s < 1.5, got);
        ok('L50: ...and the stopped search answers superseded, so the panel searches again', ch.superseded === true, got);
        ok('L50: a /configure that changes nothing leaves the search alone and still answers at once',
           same.configure_s < 1.5 && same.search_s > 2.5 && same.superseded === false, got);
        ok('L50: ...and still names the keys the engine did not take (L38)', JSON.stringify(same.refused) === '["Premove"]', got);
    }
})();
// ---- TETRARCHHOST-1 (audit 3.1.331): a position Tetrarch rejects does not leave its `go` output in the pipe to answer the NEXT analyse ----
// (run end to end through the real host over a stand-in uci.py that, like Tetrarch's dispatch guard, reports a bad
// `position` as `info string error handling 'position'` and then searches the OLD board on the `go` that follows)
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const run = `import json, os, shutil, struct, subprocess, sys, tempfile
d = tempfile.mkdtemp(); repo = os.path.join(d, 'Tetrarch'); os.mkdir(repo)
open(os.path.join(repo, 'uci.py'), 'w').write('''import sys
board = 'start'
for raw in sys.stdin:
    t = raw.split()
    if not t: continue
    if t[0] == 'uci': print('uciok')
    elif t[0] == 'isready': print('readyok')
    elif t[0] == 'position':
        if t[2].startswith('BAD'): print("info string error handling 'position': ValueError: bad turn")
        else: board = t[2]
    elif t[0] == 'go':
        print('info depth 1 score cp 0 pv mv' + board); print('bestmove mv' + board)
    sys.stdout.flush()
''')
shutil.copy(sys.argv[1], os.path.join(d, 'tetrarch-host.py')); shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), 'host_common.py'), d); open(os.path.join(d, 'tetrarch-path'), 'w').write(repo + '\\n')
env = dict(os.environ); env.pop('TETRARCH_DIR', None)
p = subprocess.Popen([sys.executable, os.path.join(d, 'tetrarch-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
def ask(o):
    b = json.dumps(o).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
    while True:
        h = p.stdout.read(4)
        if len(h) < 4: return None
        m = json.loads(p.stdout.read(struct.unpack('<I', h)[0]))
        if 'info' not in m: return m
out = [ask({'id': i, 'cmd': 'analyse', 'fen4': f, 'time': 50}) for i, f in enumerate(('P1', 'BAD2', 'P3', 'P4'), 1)]
p.stdin.close(); p.wait(10); shutil.rmtree(d, ignore_errors=True)
print(json.dumps(out))`;
    const r = await pyRun(['-I', '-B', '-c', run, ROOT + '/native-host/tetrarch-host.py'], {encoding: 'utf8', timeout: 300000});
    if (r.error) console.log('ok   TETRARCHHOST-1: skipped (no python3 here)');
    else {
        let out = null; try { out = JSON.parse(r.stdout); } catch (e) { out = (r.stderr || '').slice(-300); }
        const best = Array.isArray(out) ? out.map(m => m && (m.bestmove || (m.error ? 'error' : null))) : out;
        ok('TETRARCHHOST-1: the rejected position answers with the engine\'s own error',
           Array.isArray(out) && out[1] && /^Tetrarch: error handling 'position'/.test(out[1].error || ''), out);
        ok('...and the next two analyses get their OWN bestmove, not the abandoned search\'s (mvP1) one request late',
           JSON.stringify(best) === JSON.stringify(['mvP1', 'error', 'mvP3', 'mvP4']), best);
    }
})();
// ---- TETRARCHHOST-2 (audit 3.1.331): the Tetrarch host searches each analyse under the Mode configured just before it ----
// (run end to end through the real host over a stand-in uci.py whose bestmove names the Mode it searched under; the panel
// sends configure and analyse back to back, and one thread per message let about 1 search in 9 reach the engine first)
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const run = `import json, os, shutil, struct, subprocess, sys, tempfile, time
d = tempfile.mkdtemp(); repo = os.path.join(d, 'Tetrarch'); os.mkdir(repo)
open(os.path.join(repo, 'uci.py'), 'w').write('''import sys, time
board, mode = 'start', 'teams'
for raw in sys.stdin:
    t = raw.split()
    if not t: continue
    if t[0] == 'uci': print('uciok')
    elif t[0] == 'isready': print('readyok')
    elif t[0] == 'setoption' and t[2] == 'Mode': mode = t[4]
    elif t[0] == 'position': board = t[2]
    elif t[0] == 'go':
        if board.startswith('SLOW'): sys.stdout.flush(); time.sleep(0.5)
        print('bestmove mv%s@%s' % (board, mode))
    sys.stdout.flush()
''')
shutil.copy(sys.argv[1], os.path.join(d, 'tetrarch-host.py')); shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), 'host_common.py'), d); open(os.path.join(d, 'tetrarch-path'), 'w').write(repo + '\\n')
env = dict(os.environ); env.pop('TETRARCH_DIR', None)
p = subprocess.Popen([sys.executable, os.path.join(d, 'tetrarch-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
def send(o):
    b = json.dumps(o).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
def recv():
    h = p.stdout.read(4)
    return json.loads(p.stdout.read(struct.unpack('<I', h)[0])) if len(h) == 4 else None
wrong = []
for k in range(100):
    mode = 'ffa' if k % 2 else 'teams'
    send({'id': 2 * k, 'cmd': 'configure', 'options': {'Mode': mode}})
    send({'id': 2 * k + 1, 'cmd': 'analyse', 'fen4': 'K%d' % k, 'time': 10})
    got = {}
    while len(got) < 2:
        m = recv(); got[m['id']] = m
    if got[2 * k + 1].get('bestmove') != 'mvK%d@%s' % (k, mode): wrong.append([k, mode, got[2 * k + 1].get('bestmove')])
# a search in flight, two more positions behind it and a ping: the ping is answered at once and the middle position is superseded
send({'id': 900, 'cmd': 'analyse', 'fen4': 'SLOW', 'time': 10}); time.sleep(0.2); send({'id': 901, 'cmd': 'analyse', 'fen4': 'MID', 'time': 10})
send({'id': 902, 'cmd': 'analyse', 'fen4': 'LAST', 'time': 10}); send({'id': 903, 'cmd': 'ping'})
order = []
while len(order) < 4:
    m = recv(); order.append([m['id'], m.get('bestmove') or ('superseded' if m.get('superseded') else m.get('protocol'))])
p.stdin.close(); p.wait(10); shutil.rmtree(d, ignore_errors=True)
print(json.dumps({'wrong': wrong, 'order': order}))`;
    const r = await pyRun(['-I', '-B', '-c', run, ROOT + '/native-host/tetrarch-host.py'], {encoding: 'utf8', timeout: 45000});
    if (r.error) console.log('ok   TETRARCHHOST-2: skipped (no python3 here)');
    else {
        let res = null; try { res = JSON.parse(r.stdout); } catch (e) { res = (r.stderr || '').slice(-300); }
        ok('TETRARCHHOST-2: 100 back-to-back configure + analyse pairs, alternating Mode: every search ran under its own Mode',
           res && Array.isArray(res.wrong) && res.wrong.length === 0, res && res.wrong);
        const order = res && res.order || [];
        ok('...a ping is answered while a search runs, the position queued behind the newest one is superseded, the newest is searched',
           order.length === 4 && order[0][0] === 903
           && JSON.stringify(order.slice(1).sort((a, b) => a[0] - b[0])) === JSON.stringify([[900, 'mvSLOW@ffa'], [901, 'superseded'], [902, 'mvLAST@ffa']]), order);
    }
})();
// ---- TETRARCHHOST-3 (audit 3.1.331): Tetrarch's "search failed" fallback move is an error, not the engine's best move ----
// (the host run end to end over a stand-in uci.py that answers like Tetrarch's cmd_go on a refused search; the 4-player
// review's analyse() run in a vm over a stub port)
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const run = `import json, os, shutil, struct, subprocess, sys, tempfile
d = tempfile.mkdtemp(); repo = os.path.join(d, 'Tetrarch'); os.mkdir(repo)
open(os.path.join(repo, 'uci.py'), 'w').write('''import sys
board = 'start'
for raw in sys.stdin:
    t = raw.split()
    if not t: continue
    if t[0] == 'uci': print('uciok')
    elif t[0] == 'isready': print('readyok')
    elif t[0] == 'position': board = t[2]
    elif t[0] == 'go':
        if board.startswith('DEAD'):
            print('info string search failed: ValueError: Teams ends when a seat is mated'); print('bestmove first' + board)
        else:
            print('info depth 1 score cp 5 pv mv' + board); print('bestmove mv' + board)
    sys.stdout.flush()
''')
shutil.copy(sys.argv[1], os.path.join(d, 'tetrarch-host.py')); shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), 'host_common.py'), d); open(os.path.join(d, 'tetrarch-path'), 'w').write(repo + '\\n')
env = dict(os.environ); env.pop('TETRARCH_DIR', None)
p = subprocess.Popen([sys.executable, os.path.join(d, 'tetrarch-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
def ask(o):
    b = json.dumps(o).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
    while True:
        h = p.stdout.read(4)
        if len(h) < 4: return None
        m = json.loads(p.stdout.read(struct.unpack('<I', h)[0]))
        if 'info' not in m: return m
out = [ask({'id': i, 'cmd': 'analyse', 'fen4': f, 'time': 50}) for i, f in enumerate(('DEAD1', 'P2'), 1)]
p.stdin.close(); p.wait(10); shutil.rmtree(d, ignore_errors=True)
print(json.dumps(out))`;
    const r = await pyRun(['-I', '-B', '-c', run, ROOT + '/native-host/tetrarch-host.py'], {encoding: 'utf8', timeout: 300000});
    if (r.error) console.log('ok   TETRARCHHOST-3: skipped (no python3 here)');
    else {
        let out = null; try { out = JSON.parse(r.stdout); } catch (e) { out = (r.stderr || '').slice(-300); }
        ok('TETRARCHHOST-3: a refused search answers with the engine\'s "search failed" reason and no bestmove (not its first legal move)',
           Array.isArray(out) && out[0] && !out[0].bestmove && /^Tetrarch: search failed: ValueError: Teams ends/.test(out[0].error || ''), out);
        ok('...and the next position still gets its own searched move',
           Array.isArray(out) && out[1] && out[1].bestmove === 'mvP2', out);
    }
    // the review: a refused frame is ungraded (analyse resolves {}), any other host error still ends the run
    const vm = require('vm');
    const replyFor = {analyse: null};
    const sb = {self: {}, chrome: {runtime: {connect: () => {
        const ls = [];
        return {onMessage: {addListener: f => ls.push(f)}, onDisconnect: {addListener: () => {}},
                postMessage: m => setTimeout(() => ls.forEach(f => f({id: m.id, error: replyFor.analyse}))), disconnect() {}};
    }}}, setTimeout};
    vm.createContext(sb);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), sb);
    const A = sb.self.Mephisto4PC;
    replyFor.analyse = 'Tetrarch: search failed: ValueError: Teams ends when a seat is mated';
    const a = await A.analyse('DEAD', 100).then(v => JSON.stringify(v), e => 'rejected: ' + e.message);
    ok('TETRARCHHOST-3: the 4-player review grades a refused frame as nothing instead of ending the review', a === '{}', a);
    replyFor.analyse = "Tetrarch: error handling 'position': ValueError: bad turn";
    const b = await A.analyse('BAD', 100).then(v => JSON.stringify(v), e => 'rejected: ' + e.message);
    ok('...while any other host error still rejects', /^rejected: Tetrarch: error handling/.test(b), b);
})();
// ---- audit 3.1.331 REMOTEENGINE-1: the panel's settings ride on every HTTP /analyse, so a remote-engine.py started
// after the panel (or restarted) still gets the Elo cap and the variant: a Chess960 castle no longer reaches the engine
// as a standard position (which killed Stockfish) ----
(async () => {
    // 1. the server, over a stand-in UCI engine that logs what it is told; it never sees a /configure
    const py = `import importlib.util, json, os, sys, tempfile
try:
    import flask, chess.engine
except ImportError:
    print('null'); sys.exit(0)
ENG = '''import sys
LOG = %r
for l in sys.stdin:
    l = l.strip()
    if l.startswith(("setoption", "position")): open(LOG, "a").write(l + "\\\\n")
    if l == "uci":
        print("id name stand-in")
        print("option name UCI_LimitStrength type check default false")
        print("option name UCI_Elo type spin default 1350 min 1320 max 3190")
        print("option name UCI_Chess960 type check default false")
        print("option name MultiPV type spin default 1 min 1 max 50")
        print("option name Hash type spin default 16 min 1 max 1024")
        print("option name Threads type spin default 1 min 1 max 64")
        print("uciok")
    elif l == "isready": print("readyok")
    elif l.startswith("go"): print("bestmove 0000")
    elif l == "quit": break
    sys.stdout.flush()
'''
src = sys.argv[1]; d = tempfile.mkdtemp(); log = os.path.join(d, 'log.txt'); eng = os.path.join(d, 'eng.py')
open(eng, 'w').write(ENG % (log,)); open(log, 'w').close()
sys.argv = ['remote-engine.py', eng]
spec = importlib.util.spec_from_file_location('re_r1', src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.engine = chess.engine.SimpleEngine.popen_uci([sys.executable, '-E', eng])
c = m.app.test_client()
opts = {'Hash': 32, 'Threads': 2, 'UCI_Chess960': True, 'UCI_Variant': 'fischerandom',
        'UCI_LimitStrength': True, 'UCI_Elo': 1500}
start = 'nrbkqbrn/pppppppp/8/8/8/8/PPPPPPPP/NRBKQBRN w KQkq - 0 1'
moves = 'g2g3 g7g6 f1g2 f8g7 f2f4 f7f5 e1f2 e8f7 d1g1 d8g8'
r1 = c.post('/analyse', json={'fen': start, 'moves': moves, 'time': 50, 'options': opts})
n1 = len(open(log).read().splitlines())
r2 = c.post('/analyse', json={'fen': start, 'moves': moves, 'time': 50, 'options': opts})
m.engine.quit()
lines = open(log).read().splitlines()
print(json.dumps({'s1': r1.status_code, 'refused1': (r1.get_json() or {}).get('refused_options'),
                  's2': r2.status_code, 'refused2': (r2.get_json() or {}).get('refused_options', 'absent'),
                  'set': [l for l in lines if l.startswith('setoption')], 'pos': [l for l in lines if l.startswith('position')],
                  'set_after_first': [l for l in lines[n1:] if l.startswith('setoption')]}))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch (e) { got = (r.stderr || String(r.e)).slice(-300); }
    if (got === null) console.log('ok   REMOTEENGINE-1: server half skipped (no python3 with flask + python-chess here)');
    else {
        const set = (got && got.set) || [];
        ok('REMOTEENGINE-1: an /analyse on a server that never saw a /configure applies the Elo cap it carries',
           got.s1 === 200 && set.includes('setoption name UCI_LimitStrength value true') && set.includes('setoption name UCI_Elo value 1500'), got);
        ok('REMOTEENGINE-1: ...and builds the Chess960 position: the castle goes out with castling rights, not as "- -"',
           (got.pos || []).length === 2 && got.pos.every(p => /moves .* d1g1 d8g8$/.test(p) && !/ w - - 0 1 moves/.test(p)), got.pos);
        ok('REMOTEENGINE-1: the first answer lists the refused keys (none here), so the panel\'s Elo label can follow it',
           JSON.stringify(got.refused1) === '[]', got.refused1);
        ok('REMOTEENGINE-1: a second search with the same settings sets nothing and lists nothing',
           got.s2 === 200 && got.set_after_first.length === 0 && got.refused2 === 'absent', got);
    }
    // 2. the panel: the HTTP /analyse carries the whole configure but MultiPV, from config at send time
    const s = panelSource();
    const fn = (name) => declSrc(s, name) + '\n';
    const c = vm.createContext({posted: []});
    vm.runInContext(`var config = {engine: 'remote', variant: 'fischerandom', memory: 64, threads: 2, elo: 1500, premove: false};
        var remote_multipv_set = 3, NO_ELO_ENGINES = [], ELO_RANGE = {}, SKILL_ENGINES = [], RODENT_ENGINES = [];
        function effective_multipv() { return 7; } function engine_elo() { return config.elo; }
        function uses_native() { return false; } function uses_cloud() { return false; }
        async function call_backend(url, data) { posted.push([url, JSON.parse(JSON.stringify(data))]); return {}; }
        function parse_backend_json(x) { return x; }
        ${fn('remote_engine_options')} ${fn('request_remote_analysis')}`, c);
    await vm.runInContext(`request_remote_analysis('startfen', 300, 'e2e4')`, c);
    const o = (c.posted[0] || [])[1]?.options || {};
    ok('REMOTEENGINE-1: the panel\'s /analyse carries the variant and the Elo cap',
       o.UCI_Variant === 'fischerandom' && o.UCI_Chess960 === true && o.UCI_LimitStrength === true && o.UCI_Elo === 1500
       && o.Hash === 64 && o.Threads === 2, c.posted[0]);
    ok('REMOTEENGINE-1: ...but not MultiPV: the request\'s own multipv key is the width in force', !('MultiPV' in o) && c.posted[0][1].multipv === 3, c.posted[0]);
    vm.runInContext(`config.elo = 0; config.variant = 'chess'; posted.length = 0`, c);
    await vm.runInContext(`request_remote_analysis('startfen', 300, 'e2e4')`, c);
    const o2 = (c.posted[0] || [])[1]?.options || {};
    ok('REMOTEENGINE-1: a setting changed since the panel started rides on the next search (cap off, Standard)',
       o2.UCI_LimitStrength === false && !('UCI_Elo' in o2) && o2.UCI_Variant === 'chess' && o2.UCI_Chess960 === false, o2);
    ok('REMOTEENGINE-1: initialize_engine configures from the same builder', /request_remote_configure\(remote_engine_options\(\)\)\.then\(note_remote_elo\)/.test(s));
    ok('REMOTEENGINE-1: a search answer that lists refused keys updates the Elo label', /if \(Array\.isArray\(res\?\.refused_options\)\) note_remote_elo\(res\);/.test(fn('on_remote_result')));
})();
// ---- audit 3.1.331 REMOTEENGINE-2: remote-engine.py refuses an illegal move or position with a 400 before the engine
// sees it, and starts a dead engine again (with its options) instead of answering 500 "engine event loop dead" for good ----
(async () => {
    // a stand-in UCI engine that logs what it is told and exits, as Stockfish does on a CRITICAL ERROR, when asked to
    // search a position whose move list has h2h3
    const py = `import importlib.util, json, os, sys, tempfile
try:
    import flask, chess.engine
except ImportError:
    print('null'); sys.exit(0)
ENG = '''import sys
LOG = %r
pos = ""
for l in sys.stdin:
    l = l.strip()
    if l.startswith(("uci", "setoption", "position")): open(LOG, "a").write(l + "\\\\n")
    if l == "uci":
        print("id name stand-in")
        print("option name UCI_LimitStrength type check default false")
        print("option name UCI_Elo type spin default 1350 min 1320 max 3190")
        print("uciok")
    elif l == "isready": print("readyok")
    elif l.startswith("position"): pos = l
    elif l.startswith("go"):
        if "h2h3" in pos: sys.exit(1)
        print("bestmove 0000")
    elif l == "quit": break
    sys.stdout.flush()
'''
src = sys.argv[1]; d = tempfile.mkdtemp(); log = os.path.join(d, 'log.txt'); eng = os.path.join(d, 'eng.py')
open(eng, 'w').write(ENG % (log,)); open(log, 'w').close()
sys.argv = ['remote-engine.py', eng]
spec = importlib.util.spec_from_file_location('re_r2', src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.args.executable = [sys.executable, '-E', eng]   # what a relaunch starts
m.engine = chess.engine.SimpleEngine.popen_uci(m.args.executable)
c = m.app.test_client(); S = chess.STARTING_FEN; out = {}
def go(name, path, body):
    r = c.post(path, json=body); out[name] = [r.status_code, (r.get_json() or {}).get('error')]
go('cfg', '/configure', {'UCI_LimitStrength': True, 'UCI_Elo': 1500})
go('illegal', '/analyse', {'fen': S, 'moves': 'e2e4 e2e4', 'time': 50})
go('nonpseudo', '/analyse', {'fen': S, 'moves': 'e2e5', 'time': 50})
go('null', '/analyse', {'fen': S, 'moves': '0000', 'time': 50})
go('oppcheck', '/analyse', {'fen': '4k3/8/8/8/8/8/4R3/4K3 w - - 0 1', 'time': 50})
go('nokings', '/analyse', {'fen': '8/8/8/8/8/8/4R3/8 w - - 0 1', 'time': 50})
r = c.post('/analyse', json={'fen': 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', 'time': 50}).get_json(); out['mated'] = r.get('lines')
go('stalecastle', '/analyse', {'fen': 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN1 w KQkq - 0 1', 'time': 50})
go('castle', '/analyse', {'fen': S, 'moves': 'e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 e1g1', 'time': 50})
before = open(log).read().splitlines().count('uci')
go('dies', '/analyse', {'fen': S, 'moves': 'h2h3', 'time': 50})
go('after', '/analyse', {'fen': S, 'time': 50})
lines = open(log).read().splitlines()
go('dies2', '/analyse', {'fen': S, 'moves': 'h2h3', 'time': 50})
go('cfg_dead', '/configure', {'UCI_Elo': 1600})
try:
    m.engine.quit()
except Exception:
    pass
out['positions'] = [l for l in lines if l.startswith('position')]
out['launches'] = [before, lines.count('uci')]
at = [i for (i, l) in enumerate(lines) if l == 'uci']
out['reapplied'] = lines[at[before]:] if len(at) > before else []
print(json.dumps(out))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch (e) { got = (r.stderr || String(r.e)).slice(-300); }
    if (got === null) { console.log('ok   REMOTEENGINE-2: skipped (no python3 with flask + python-chess here)'); return; }
    const st = (k) => (got && got[k] || [])[0];
    ok('REMOTEENGINE-2: a move list with an illegal move is a 400 naming the move, never sent to the engine',
       st('illegal') === 400 && /move 2 \(e2e4\) is not legal/.test(got.illegal[1]) && st('nonpseudo') === 400 && st('null') === 400
       && !(got.positions || []).some(p => / e2e5$| 0000$| e2e4 e2e4$/.test(p)), got);
    ok('REMOTEENGINE-2: a position that is not chess (side not to move in check, no kings) is a 400',
       st('oppcheck') === 400 && /opposite check/.test(got.oppcheck[1]) && st('nokings') === 400, [got.oppcheck, got.nokings]);
    ok('REMOTEENGINE-2: a mated position is answered as mate, not as a draw', got.mated?.[0]?.mate === 0 && !('score' in got.mated[0]), got.mated);
    ok('REMOTEENGINE-2: ...while stale castling rights and a real castle still search', st('stalecastle') === 200 && st('castle') === 200, [got.stalecastle, got.castle]);
    ok('REMOTEENGINE-2: an engine that dies on a search answers 503, and the next request starts it again and searches',
       st('dies') === 503 && st('after') === 200 && got.launches[1] === got.launches[0] + 1, [got.dies, got.after, got.launches]);
    ok('REMOTEENGINE-2: ...with the Elo cap the panel set on the old process',
       (got.reapplied || []).includes('setoption name UCI_LimitStrength value true') && got.reapplied.includes('setoption name UCI_Elo value 1500'), got.reapplied);
    ok('REMOTEENGINE-2: a /configure after the engine died starts it again too, not a 500', st('dies2') === 503 && st('cfg_dead') === 200, [got.dies2, got.cfg_dead]);
})();
// ---- audit 3.1.331 REMOTEENGINE-3: remote-engine.py no longer recommends -o UCI_Variant:crazyhouse (the panel replaced
// it with "chess" at once) and says at startup which -o options the panel sets itself ----
(async () => {
    const src = fs.readFileSync(ROOT + '/src/scripts/remote-engine.py', 'utf8');
    const header = src.slice(0, src.indexOf('\nimport '));
    ok('REMOTEENGINE-3: the header has no -o UCI_Variant example any more', !/^#\s+python remote-engine\.py .*-o UCI_Variant/m.test(header), header);
    ok('REMOTEENGINE-3: ...and says the extension sets the variant itself', /The extension sets the variant/.test(header));
    const py = `import importlib.util, json, sys
try:
    import flask, chess
except ImportError:
    print('null'); sys.exit(0)
src = sys.argv[1]; sys.argv = ['remote-engine.py', 'no-engine']
spec = importlib.util.spec_from_file_location('re_r3', src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps([m.panel_owned(['UCI_Variant:crazyhouse', 'Hash:128', 'Skill Level:15', 'SyzygyPath:C:\\\\tb', 'uci_elo:1500', 'junk']),
                  m.panel_owned(None)]))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py'],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let got = null; try { got = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch (e) { got = (r.stderr || String(r.e)).slice(-300); }
    if (got === null) console.log('ok   REMOTEENGINE-3: server half skipped (no python3 with flask + python-chess here)');
    else ok('REMOTEENGINE-3: the startup note names the -o keys the panel replaces, and only those',
            JSON.stringify(got) === JSON.stringify([['UCI_Variant', 'Hash', 'uci_elo'], []]), got);
    const os = require('os'), alone = fs.mkdtempSync(os.tmpdir() + '/mephisto-server-');
    fs.copyFileSync(ROOT + '/src/scripts/remote-engine.py', alone + '/remote-engine.py');
    const lost = await new Promise(res => require('child_process').execFile('python3', ['-B', alone + '/remote-engine.py', 'x'], {encoding: 'utf8', timeout: 60000}, (e, stdout, stderr) => res(stderr)));
    fs.rmSync(alone, {recursive: true, force: true});
    if (got !== null) ok('REMOTEENGINE-3: copied out of the extension\'s folder it says what it misses', /needs native-host\/uci_engine\.py/.test(lost), lost);
    ok('REMOTEENGINE-3: the note is printed at startup', /replaced = panel_owned\(args\.options\)\s*\n\s*if replaced:\s*\n\s*print\(f"NOTE: the extension sets/.test(src));
})();
// ---- UCINATIVEHOST-1 (audit 3.1.332): the native host refuses boards Stockfish 19 rejects for having more
// promoted pieces than missing pawns (it exits on them), with the same budget formula as its FEN parser ----
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const host = fs.readFileSync(ROOT + '/native-host/uci-native-host.py', 'utf8');
    const da = host.slice(host.indexOf('def do_analyse('), host.indexOf("board = chess.variant.find_variant"));
    ok('UCINATIVEHOST-1: do_analyse refuses an over-budget standard board as an illegal position',
       /if uci_engine\.over_promotion_budget\(board\):[\s\S]{0,200}raise ValueError\('illegal position'\)/.test(da));
    // the budget function is lifted out of the hosts' shared file with ast and fed boards SF19 was run on (1 = refused)
    const py = `import ast, json, sys
try:
    import chess
except ImportError:
    print('null'); sys.exit(0)
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'over_promotion_budget']
ns = {'chess': chess}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
print(json.dumps([int(ns['over_promotion_budget'](chess.Board(f))) for f in sys.argv[2:]]))`;
    const fens = {
        '4k3/8/8/8/8/8/PPPPPPPP/QQ2K3 w - - 0 1': 1, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNQ w Qkq - 0 1': 1,
        '4k3/8/8/8/8/8/PPPPPPPP/NNN1K3 w - - 0 1': 1, '4k3/8/8/8/8/8/1PPPPPPP/QQQ1K3 w - - 0 1': 1,
        '4k3/8/8/8/8/8/1PPPPPPP/NNNBBBK1 w - - 0 1': 1, '4k3/pppppppp/8/8/8/8/8/1qq1K3 w - - 0 1': 1,
        '4k3/8/8/8/8/8/PPPPPPP1/QQ2K3 w - - 0 1': 0, '4k3/8/8/8/8/8/2PPPPPP/QQQ1K3 w - - 0 1': 0,
        '4k3/8/8/8/8/8/PPPPPPPP/RR2K3 w - - 0 1': 0, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1': 0,
        '4k3/8/8/8/8/R7/2PPPPPP/QQ2K2R w - - 0 1': 0, 'qqk5/8/8/8/8/8/8/4K3 w - - 0 1': 0};
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/native-host/uci_engine.py', ...Object.keys(fens)]);
    if (r.error) console.log('ok   UCINATIVEHOST-1: skipped (no python3 here)');
    else if (r.stdout.trim() === 'null') console.log('ok   UCINATIVEHOST-1: skipped (no python-chess here)');
    else {
        let got = null; try { got = JSON.parse(r.stdout); } catch (e) { got = r.stdout + r.stderr; }
        ok('UCINATIVEHOST-1: the promotion budget refuses exactly the boards Stockfish 19 refuses',
           Array.isArray(got) && JSON.stringify(got) === JSON.stringify(Object.values(fens)), got);
    }
})();
// ---- REMOTE-1 (audit 3.1.335): remote-engine.py runs the over-promotion guard for UCI_Variant 'chess', the value the
// panel sends for every standard game, not only with no variant set or for Chess960 ----
(async () => {
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    // build_board, over_promotion_budget and PLAYABLE_ANYWAY are lifted out of the real file with ast; each variant
    // value the panel can send is stored in engine_options as set_option would, then the board is built
    const py = `import ast, json, sys
try:
    import chess, chess.variant
except ImportError:
    print('null'); sys.exit(0)
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read() + '\\n' + open(sys.argv[3], encoding='utf-8-sig').read())
keep = {'build_board', 'over_promotion_budget', 'PLAYABLE_ANYWAY'}
body = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name in keep)
        or (isinstance(n, ast.Assign) and any(getattr(t, 'id', '') in keep for t in n.targets))]
ns = {'chess': chess, 'engine_options': {}}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
out = {}
for variant, fen in json.loads(sys.argv[2]):
    ns['engine_options'].clear()
    if variant is not None: ns['engine_options']['UCI_Variant'] = variant
    try:
        ns['build_board'](fen, '')
        out[str(variant) + ' ' + fen] = 'accepted'
    except ValueError as e:
        out[str(variant) + ' ' + fen] = str(e)
print(json.dumps(out))`;
    const OVER = '1QQ5/8/8/8/8/8/PPPPPPPP/k3K3 w - - 0 1', START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const cases = [[null, OVER], ['chess', OVER], ['standard', OVER], ['fischerandom', OVER], ['chess', START], ['crazyhouse', START]];
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py', JSON.stringify(cases), ROOT + '/native-host/uci_engine.py']);
    if (r.error) { console.log('ok   REMOTE-1 (3.1.335): skipped (no python3 here)'); return; }
    if (r.stdout.trim() === 'null') { console.log('ok   REMOTE-1 (3.1.335): skipped (no python-chess here)'); return; }
    let got = null; try { got = JSON.parse(r.stdout); } catch (e) { got = r.stdout + r.stderr; }
    const refused = (v, f) => got && /more promoted pieces than missing pawns/.test(got[(v === null ? 'None' : v) + ' ' + f] || '');
    ok('REMOTE-1 (3.1.335): UCI_Variant chess (the panel default) refuses an over-promoted board', refused('chess', OVER), got);
    ok('REMOTE-1 (3.1.335): ...and so does its alias standard', refused('standard', OVER), got);
    ok('REMOTE-1 (3.1.335): no variant and fischerandom still refuse it', refused(null, OVER) && refused('fischerandom', OVER), got);
    ok('REMOTE-1 (3.1.335): the start position is still accepted under chess and under a variant',
       got && got['chess ' + START] === 'accepted' && got['crazyhouse ' + START] === 'accepted', got);
})();
// ---- CLICKER-1 (audit 3.1.337): a gesture that fails after the press (pyautogui's corner fail-safe) releases the button ----
(async () => {
    // asynchronous for the same reason as the NATIVEA-3 block: a blocking spawnSync stalls timer-raced checks
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    // The gesture functions are lifted out of the clicker with ast and driven by a stub pyautogui that
    // keeps the real library's order: dragTo = mouseDown, a tween that runs the fail-safe check on every
    // step, mouseUp; mouseUp() runs the fail-safe check before it posts the release.
    const py = `import ast, json, sys
class FailSafeException(Exception): pass
class G:
    FailSafeException = FailSafeException
    def __init__(self, corner_at): self.FAILSAFE, self.ev, self.corner, self.corner_at = True, [], False, corner_at
    def _check(self):
        if self.FAILSAFE and self.corner: raise FailSafeException('fail-safe triggered from mouse moving to a corner')
    def moveTo(self, x, y, duration=0.0, **kw):
        self._check(); self.ev.append('move')
    def mouseDown(self, button='primary', **kw):
        self._check(); self.ev.append('down:' + button)
        if self.corner_at == 'after_down': self.corner = True     # the user reaches a corner in the PAUSE after the press
    def mouseUp(self, button='primary', **kw):
        self._check(); self.ev.append('up:' + button)
    def dragTo(self, x, y, duration=0.0, button='primary', **kw):
        self._check(); self.ev.append('down:' + button)
        for step in range(3):
            if self.corner_at == 'mid_carry' and step == 1: self.corner = True
            self._check(); self.ev.append('drag')
        self.mouseUp(button=button)
    def sleep(self, s): pass
class A: drag_time, drag_variance = 100, 20
class L:
    def exception(self, *a): pass
class App: logger = L()
src = open(sys.argv[1], encoding='utf-8').read()
tree = ast.parse(src)
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and (n.name.startswith('perform_') and not n.name.endswith('_api') or n.name == '_release_button')]
out = {}
for name, call, corner_at in (('drag_mid_carry', lambda ns: ns['perform_drag'](1, 2, 3, 4, 250), 'mid_carry'),
                              ('click_after_down', lambda ns: ns['perform_click'](1, 2), 'after_down'),
                              ('drag_ok', lambda ns: ns['perform_drag'](1, 2, 3, 4, 250), None),
                              ('click_ok', lambda ns: ns['perform_click'](1, 2), None)):
    g = G(corner_at)
    ns = {'pyautogui': g, 'args': A(), 'random': lambda: 0.5, 'app': App()}
    exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
    try:
        call(ns); raised = None
    except Exception as e:
        raised = type(e).__name__
    out[name] = {'ev': g.ev, 'raised': raised, 'failsafe': g.FAILSAFE}
print(json.dumps(out))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/src/scripts/mephisto-clicker.py']);
    if (r.error) { console.log('ok   CLICKER-1 (3.1.337): skipped (no python3 here)'); return; }
    let res = {}; try { res = JSON.parse(r.stdout); } catch (e) { res = {err: (r.stderr || '').slice(-400)}; }
    const ups = ev => (ev || []).filter(e => e.startsWith('up')).length, downs = ev => (ev || []).filter(e => e.startsWith('down')).length;
    const last = ev => (ev || [])[(ev || []).length - 1];
    const dm = res.drag_mid_carry || {}, ca = res.click_after_down || {}, dk = res.drag_ok || {}, ck = res.click_ok || {};
    ok('CLICKER-1 (3.1.337): a drag stopped by the fail-safe mid-carry still releases the left button', last(dm.ev) === 'up:left' && ups(dm.ev) === 1, dm);
    ok('CLICKER-1 (3.1.337): ...and still fails, so the panel replays the move by CDP', dm.raised === 'FailSafeException', dm);
    ok('CLICKER-1 (3.1.337): a click whose mouseUp() trips the fail-safe still releases the button', /^up/.test(last(ca.ev) || '') && ups(ca.ev) === 1 && downs(ca.ev) === 1, ca);
    ok('CLICKER-1 (3.1.337): ...and still fails', ca.raised === 'FailSafeException', ca);
    ok('CLICKER-1 (3.1.337): the fail-safe is switched back on after the forced release', dm.failsafe === true && ca.failsafe === true, [dm.failsafe, ca.failsafe]);
    ok('CLICKER-1 (3.1.337): a drag that succeeds posts exactly one press and one release',
       JSON.stringify(dk.ev) === JSON.stringify(['move', 'down:left', 'drag', 'drag', 'drag', 'up:left']) && dk.raised === null, dk);
    ok('CLICKER-1 (3.1.337): a click that succeeds posts exactly one press and one release',
       JSON.stringify(ck.ev) === JSON.stringify(['move', 'down:primary', 'up:primary']) && ck.raised === null, ck);
})().catch(e => { fails++; console.log('FAIL CLICKER-1 checks threw: ' + (e && e.stack || e)); });
// G5: remote-engine.py's options, run under python3 with python-chess
(async () => {
    const pyRun = (args) => new Promise(res => require('child_process').execFile('python3', args, {encoding: 'utf8', timeout: 60000},
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, stdout, stderr})));
    const py = `import ast, json, sys, types
try:
    import chess, chess.engine
except ImportError:
    print('null'); sys.exit(0)
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read() + '\\n' + open(sys.argv[2], encoding='utf-8-sig').read())
keep = {'clamp', 'apply_option', 'set_option', 'panel_owned', 'PANEL_SETS'}
body = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name in keep)
        or (isinstance(n, ast.Assign) and any(getattr(t, 'id', '') in keep for t in n.targets))]
sent = []
spin = lambda lo, hi: types.SimpleNamespace(type='spin', min=lo, max=hi)
opts = {'Hash': spin(1, 1024), 'Threads': spin(1, None), 'Style': types.SimpleNamespace(type='combo', min=None, max=None)}
ns = {'chess': chess, 'engine_options': {}, 'print': lambda *a: None, 'MANAGED_OPTIONS': ['multipv', 'uci_variant'],
      'engine': types.SimpleNamespace(options=opts, configure=lambda d: sent.append(list(d.items())[0]))}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
out = {}
for k, v in (('Hash', 4096), ('Hash', '0'), ('Threads', 99), ('Style', 'x'), ('MultiPV', 3), ('Nope', 1), (' ', 1)):
    ns['set_option'](k, v)
for o in ('Hash:64', 'bad', None, 'SyzygyPath:C:\\\\tb'):
    ns['apply_option'](o)
out['sent'] = sent
out['options'] = ns['engine_options']
out['owned'] = ns['panel_owned'](['hash:1', 'UCI_Elo : 1500', 'Contempt:0', 'nocolon'])
print(json.dumps(out))`;
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py', ROOT + '/native-host/uci_engine.py']);
    if (r.error) { console.log('ok   G5: remote-engine.py checks skipped (no python3 here)'); return; }
    let o = null; try { o = JSON.parse(r.stdout); } catch (e) { o = {err: (r.stderr || '').slice(-400)}; }
    if (o === null) { console.log('ok   G5: remote-engine.py checks skipped (no python-chess here)'); return; }
    ok('G5: set_option clamps a spin to its range (an open end unclamped), passes a combo through, and skips an unknown or empty key',
       JSON.stringify(o.sent) === JSON.stringify([['Hash', 1024], ['Hash', 1], ['Threads', 99], ['Style', 'x'], ['Hash', '64']]), o.sent);
    ok('G5: engine_options holds what was taken (clamped), the managed MultiPV as sent, and nothing refused',
       o.options?.Hash === '64' && o.options?.Threads === 99 && o.options?.MultiPV === 3 && !('Nope' in (o.options || {})) && !('SyzygyPath' in (o.options || {})), o.options);
    ok('G5: panel_owned names the -o keys the panel replaces, as typed', JSON.stringify(o.owned) === '["hash","UCI_Elo"]', o.owned);
})().catch(e => { fails++; console.log('FAIL G5: remote-engine checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.347 BUG-02: a Tetrarch that stops answering is killed at the limit, and the next request relaunches it ----
(async () => {
    const src = fs.readFileSync(ROOT + '/native-host/tetrarch-host.py', 'utf8');
    const grace = +(/^SEARCH_GRACE_S = (\d+)$/m.exec(src)?.[1] || 0);
    const panel = +(/const FOURPC_GRACE_MS = (\d+);/.exec(panelSource())?.[1] || 0);
    ok('BUG-02 (3.1.347): the host gives a search up before the panel does', grace > 0 && grace * 1000 < panel, [grace, panel]);
    // The real host, its limits scaled down, over a uci.py that goes silent on the command named in `hang` until
    // that file is gone. A reader thread with a deadline: the unfixed host never answers.
    const run = `import json, os, re, shutil, struct, subprocess, sys, tempfile, threading, time
out = {}
def case(hang, msgs):
    d = tempfile.mkdtemp(); repo = os.path.join(d, 'Tetrarch'); os.mkdir(repo)
    open(os.path.join(repo, 'hang'), 'w').write(hang)
    open(os.path.join(repo, 'uci.py'), 'w').write('''import os, sys, time
for raw in sys.stdin:
    t = raw.split()
    if not t: continue
    if os.path.exists('hang') and open('hang').read() == t[0]:
        os.remove('hang'); time.sleep(600)
    if t[0] == 'uci': print('uciok')
    elif t[0] == 'isready': print('readyok')
    elif t[0] == 'go': print('bestmove h2h3')
    sys.stdout.flush()
''')
    src = open(sys.argv[1], encoding='utf-8').read()
    src = re.sub(r'(?m)^START_LIMIT_S = .*$', 'START_LIMIT_S = 4', re.sub(r'(?m)^SEARCH_GRACE_S = .*$', 'SEARCH_GRACE_S = 1', src))
    shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), 'host_common.py'), d)
    open(os.path.join(d, 'tetrarch-host.py'), 'w', encoding='utf-8').write(src); open(os.path.join(d, 'tetrarch-path'), 'w').write(repo + '\\n')
    env = dict(os.environ); env.pop('TETRARCH_DIR', None)
    p = subprocess.Popen([sys.executable, os.path.join(d, 'tetrarch-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
    got = {}
    def read():
        while True:
            h = p.stdout.read(4)
            if len(h) < 4: return
            m = json.loads(p.stdout.read(struct.unpack('<I', h)[0]))
            if 'info' not in m: got[m['id']] = m
    threading.Thread(target=read, daemon=True).start()
    for i, m in enumerate(msgs, 1):
        b = json.dumps({**m, 'id': i}).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
        end = time.time() + 25
        while i not in got and time.time() < end: time.sleep(0.02)
        if i not in got: break
    p.kill(); p.wait(10); shutil.rmtree(d, ignore_errors=True)
    out[hang] = [got.get(i) for i in range(1, len(msgs) + 1)]
go = {'cmd': 'analyse', 'fen4': 'K', 'time': 100}
cases = [('go', [go, go]), ('uci', [go, go]), ('isready', [{'cmd': 'configure', 'options': {'Mode': 'ffa'}}, go])]
ts = [threading.Thread(target=case, args=c) for c in cases]
[t.start() for t in ts]; [t.join() for t in ts]
print(json.dumps(out))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-I', '-B', '-c', run, ROOT + '/native-host/tetrarch-host.py'],
        {encoding: 'utf8', timeout: 90000}, (e, stdout, stderr) => res({missing: e && e.code === 'ENOENT', stdout, stderr})));
    if (r.missing) return console.log('ok   BUG-02 (3.1.347): skipped (no python3 here)');
    let o = {}; try { o = JSON.parse(r.stdout); } catch (e) { o = {stderr: (r.stderr || '').slice(-300)}; }
    ok('BUG-02 (3.1.347): a search that never answers ends in an error', /stopped responding/.test(o.go?.[0]?.error || ''), o);
    ok('BUG-02 (3.1.347): ...and the next position is searched on a relaunched engine', o.go?.[1]?.bestmove === 'h2h3', o.go);
    ok('BUG-02 (3.1.347): an engine silent at start is reported and started again', /did not start/.test(o.uci?.[0]?.error || '') && o.uci?.[1]?.bestmove === 'h2h3', o.uci);
    ok('BUG-02 (3.1.347): ...as is one silent after its options', /stopped during configure/.test(o.isready?.[0]?.error || '') && o.isready?.[1]?.bestmove === 'h2h3', o.isready);
})().catch(e => { fails++; console.log('FAIL BUG-02 (3.1.347) threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.347 BUG-03: remote-engine.py kills an engine that hangs mid-search, as uci-native-host.py does ----
(async () => {
    // the hangs: silent from `go`, silent after some info lines, streaming info for good, never answering `isready`,
    // and streaming on while a newer search supersedes it (these two never start a search: the start limits, scaled
    // down). And one only slow to its first readyok, which must be waited for.
    const py = `import json, os, sys, tempfile, threading, time, importlib.util
try:
    import flask, chess.engine
except ImportError:
    print('null'); sys.exit(0)
ENG = '''import os, sys, time
flag = sys.argv[0] + '.hang'
slow = os.path.exists(flag) and open(flag).read() == 'slow'
for l in sys.stdin:
    l = l.strip()
    if l == "isready" and slow: slow = False; time.sleep(3)
    if l == "uci": print("id name stand-in\\\\noption name Hash type spin default 1 min 1 max 50\\\\noption name Threads type spin default 1 min 1 max 9\\\\nuciok", flush=True)
    elif l == "isready":
        if os.path.exists(flag) and open(flag).read() == 'unready': os.remove(flag); time.sleep(600)
        print("readyok", flush=True)
    elif l.startswith("go"):
        if os.path.exists(flag) and open(flag).read() != 'slow':
            kind = open(flag).read(); os.remove(flag)
            if kind != 'silent': print("info depth 1 score cp 10 pv e2e4", flush=True)
            while kind in ('chatty', 'superseded', 'configure'): print("info depth 2 score cp 10 pv e2e4", flush=True); time.sleep(0.05)
            time.sleep(600)
        print("info depth 1 score cp 10 pv e2e4\\\\nbestmove e2e4", flush=True)
    elif l == "quit": break
'''
kind = sys.argv[2]; src = sys.argv[1]
d = tempfile.mkdtemp(); eng = os.path.join(d, 'eng.py'); open(eng, 'w').write('#!' + sys.executable + '\\n' + ENG); os.chmod(eng, 0o755)
open(eng + '.hang', 'w').write(kind)
sys.argv = ['remote-engine.py', eng]
spec = importlib.util.spec_from_file_location('re_b03', src); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.HUNG_SEARCH_GRACE_S = 1; m.START_LIMIT_S = 1; m.FIRST_START_LIMIT_S = 5
m.engine = m.start_engine(eng); first = m.engine
c = m.app.test_client(); out = {}
c.post('/configure', json={'Hash': 7})
if kind in ('superseded', 'configure'):
    threading.Thread(target=lambda: c.post('/analyse', json={'fen': chess.STARTING_FEN, 'time': 20000}), daemon=True).start(); time.sleep(1)
def ask(name):
    r = c.post('/analyse', json={'fen': chess.STARTING_FEN, 'time': 200, **({'options': {'Hash': 9, 'Threads': 3, 'Foo': 1}} if kind == 'configure' and name == 'a' else {})}); out[name] = [r.status_code, r.get_json()]
for name in ('a', 'b'):
    t = threading.Thread(target=ask, args=(name,), daemon=True); t.start(); t.join(15)
    if t.is_alive(): break
out['kept'] = m.engine is first
out['hash'] = m.engine.protocol.config.get('Hash'); out['threads'] = m.engine.protocol.config.get('Threads')
print(json.dumps(out), flush=True); os._exit(0)`;
    const run = (kind) => new Promise(res => require('child_process').execFile('python3', ['-E', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py', kind],
        {encoding: 'utf8', timeout: 60000, cwd: require('os').tmpdir()}, (e, stdout, stderr) => {
            try { res(JSON.parse(String(stdout).trim().split('\n').pop())); } catch (x) { res({stderr: (stderr || String(e)).slice(-300)}); }
        }));
    await Promise.all([['silent', 'an engine silent from its `go`'], ['midway', 'one that falls silent after an info line'], ['chatty', 'one that streams on past its time'],
        ['unready', 'one that never answers isready'], ['superseded', 'one that ignores the stop of a newer search'],
        ['slow', 'an engine only slow to its first readyok'], ['configure', 'one that ignores the stop of a settings change']].map(async ([kind, what]) => {
        const o = await run(kind);
        if (o === null) return console.log('ok   BUG-03 (3.1.347): skipped (no python3 with flask + python-chess here)');
        if (kind === 'slow') return ok(`BUG-03 (3.1.347): ${what} is waited for and kept`,
            o.a?.[1]?.bestmove === 'e2e4' && o.b?.[1]?.bestmove === 'e2e4' && o.kept === true, o);
        if (kind === 'configure') return ok(`BUG-03 (3.1.347): ${what} is killed, and the search that brought it runs on a relaunched engine with the new options`,
            o.a?.[1]?.bestmove === 'e2e4' && o.b?.[1]?.bestmove === 'e2e4' && o.kept === false && o.hash === 9 && o.threads === 3
            && JSON.stringify(o.a[1].refused_options) === '["Foo"]', o);
        ok(`BUG-03 (3.1.347): ${what} is killed, the search answers the 503 error`, o.a?.[0] === 503 && /stopped on this position/.test(o.a?.[1]?.error || ''), o);
        ok('BUG-03 (3.1.347): ...and the next request is answered by a relaunched engine with its options', o.b?.[0] === 200 && o.b?.[1]?.bestmove === 'e2e4' && o.hash === 7, o);
    }));
})().catch(e => { fails++; console.log('FAIL BUG-03 (3.1.347) threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.347 follow-up: the two-player native host kills an engine that never starts a search ----
// (the release script runs the same file; here so that every suite run does)
(async () => {
    const run = () => new Promise(res => require('child_process').execFile('python3', ['-B', ROOT + '/native-host/test-hung-engine.py'],
        {encoding: 'utf8', timeout: 90000}, (e, stdout, stderr) => res({e, out: String(stdout), err: String(stderr)})));
    let r = await run();
    // its fake engines have 2 s to start, which a machine at a load of 60 misses now and then; a real fault fails twice
    if (r.e && r.e.code !== 'ENOENT') r = await run();
    if (r.e?.code === 'ENOENT' || /^SKIP/.test(r.out)) return console.log('ok   HUNG-START: skipped (no python3 with python-chess here)');
    const lines = r.out.split('\n');
    for (const [hang, what] of [['go', 'an engine silent from its `go`'], ['isready', 'one that never answers `isready`'], ['stop', 'one that ignores the stop of a newer search'],
        ['configure', 'one that ignores the stop of a settings change'],
        ['variant', 'one that ignores the stop of a variant change with its own net']])
        ok(`HUNG-START: ${what} is killed, and the next search runs on a relaunched one`,
           lines.filter(l => l.startsWith(`ok   [${hang}]`)).length === 2, r.out.slice(-600) + r.err.slice(-300));
    ok('HUNG-START: an engine only slow to its first readyok is waited for and kept', lines.filter(l => l.startsWith('ok   [slow]')).length === 2, r.out.slice(-600));
})().catch(e => { fails++; console.log('FAIL HUNG-START threw: ' + (e && e.stack || e)); });
