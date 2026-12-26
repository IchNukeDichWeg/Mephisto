// Python for the checks: one way to run it, and one answer to what this machine has.
const {execFile} = require('child_process');
const path = require('path');
const {skip, ok, CHILD_LIMIT_MS} = require('./logic/harness');

// -E and a neutral folder keep the environment and the tree out of the imports. Not -I: a package is often
// installed for the user only, and -I hides those. The folder is the root of the disk, which is small: Python lists
// it for every import, and a temp folder of 57,000 entries made each start take twice as long (0.09 s, 0.04 s).
const run = (code, args) => new Promise(res => execFile('python3', ['-E', '-B', '-c', code, ...args],
    {encoding: 'utf8', timeout: CHILD_LIMIT_MS, cwd: path.parse(__dirname).root}, (e, stdout, stderr) => res({e, stdout, stderr})));

// What this machine lacks of `needs`, or ''. Asked once per shard. Only this answer skips a check: one whose
// Python dies says so.
let asked;
async function lacks(...needs) {
    asked ??= run('import importlib.util as u; print(*[m for m in ("chess", "flask") if u.find_spec(m)])', []);
    const {e, stdout} = await asked;
    if (e?.code === 'ENOENT') return 'python3';
    if (e) throw e;
    return needs.filter(m => !stdout.split(/\s+/).includes(m)).map(m => m === 'chess' ? 'python-chess' : m).join(' and ');
}

// Before every script below:
//   lift(path, names, ns)  runs only the named functions, classes and constants of a file, in ns
//   load(path, *argv)      the whole file as a module, started with these arguments
//   Host(path, uci)        a copy of the real Tetrarch host over a stand-in uci.py: send(), recv(), ask(), close()
const PRELUDE = `
import ast, importlib.util, json, os, shutil, struct, subprocess, sys, tempfile, threading, time, types
def lift(path, names, ns):
    body = [n for n in ast.parse(open(path, encoding='utf-8-sig').read()).body
            if (isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in names)
            or (isinstance(n, ast.Assign) and any(getattr(t, 'id', '') in names for t in n.targets))]
    exec(compile(ast.Module(body=body, type_ignores=[]), path, 'exec'), ns)
    return ns
def load(path, *argv):
    sys.argv = [path, *argv]; sys.path.insert(0, os.path.dirname(path))
    spec = importlib.util.spec_from_file_location('loaded', path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m
class Host:
    def __init__(s, path, uci, edit=lambda src: src):
        s.dir = tempfile.mkdtemp(); shutil.copy(os.path.join(os.path.dirname(path), 'host_common.py'), s.dir); repo = os.path.join(s.dir, 'Tetrarch'); os.mkdir(repo); host = os.path.join(s.dir, 'tetrarch-host.py')
        open(os.path.join(repo, 'uci.py'), 'w').write(uci); open(os.path.join(s.dir, 'tetrarch-path'), 'w').write(repo + '\\n')
        open(host, 'w', encoding='utf-8').write(edit(open(path, encoding='utf-8').read()))
        s.p = subprocess.Popen([sys.executable, '-E', '-B', host], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               env={k: v for k, v in os.environ.items() if k != 'TETRARCH_DIR'})
    def send(s, **m):
        b = json.dumps(m).encode(); s.p.stdin.write(struct.pack('<I', len(b)) + b); s.p.stdin.flush()
    def recv(s):
        h = s.p.stdout.read(4)
        return json.loads(s.p.stdout.read(struct.unpack('<I', h)[0])) if len(h) == 4 else None
    def ask(s, **m):
        s.send(**m)
        while True:
            r = s.recv()
            if r is None or 'info' not in r: return r
    def close(s):
        s.p.stdin.close(); s.p.wait(10); shutil.rmtree(s.dir, ignore_errors=True)
`;

// Runs `code` with `args` and gives the JSON of its last line. undefined = the check is over: skipped for want
// of a package, or failed because no answer came.
async function python(name, code, args = [], ...needs) {
    const lack = await lacks(...needs);
    if (lack) return skip(name, `no ${lack} here`);
    const r = await run(PRELUDE + code, args);
    try {
        const got = JSON.parse(r.stdout.trim().split('\n').pop());
        if (got !== null) return got;
    } catch { /* no answer */ }
    ok(`${name}: its Python answers`, false, (r.stderr || String(r.e || r.stdout)).slice(-600));
}

module.exports = {lacks, python};
