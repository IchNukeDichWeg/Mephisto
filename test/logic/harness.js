// Shared setup for the logic suite. Every shard in this folder starts with
//   const {fs, vm, ROOT, ok, eq} = require('./harness');
// and runs alone (node test/logic/<name>.test.js) or under the runner (node test_popup_logic.js).
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const util = require('util');
const v8 = require('v8');

// popup.js routes its user-facing text through i18n(key, english, vars). The slices under test do not
// load the locale layer, so every context gets the passthrough the real one falls back to when a key
// is missing: English with its placeholders filled in.
const createContext = vm.createContext.bind(vm);
// the chess helpers of the panel; the ones that nearly every part uses, a slice has without naming them
const CHESS_PART = (() => {
    const c = createContext({MephistoParts: {}}); c.self = c;
    return vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../src/popup/chess-utils.js'), 'utf8') + ';MephistoParts.chess', c);
})();
vm.createContext = (o) => {
    o = o || {};
    if (!('i18n' in o)) {
        o.i18n = (key, dflt, vars) => String(dflt ?? key)
            .replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars) ? String(vars[k]) : m);
    }
    // A panel part split out of popup.js reads popup.js's state as `popup.NAME` (see the `popup` object
    // there). A slice under test has its state as the context's globals, so `popup` is the context.
    if (!('popup' in o)) o.popup = o;
    for (const name of ['is_uci', 'win_percent', 'ply_move', 'std_normal', 'PILL_H', 'arrow_disc', 'arrow_pill']) if (!(name in o)) o[name] = CHESS_PART[name];
    if (!('MephistoParts' in o)) o.MephistoParts = {chess: CHESS_PART};   // review-core.js reads it as it loads
    if (!('AbortController' in o)) o.AbortController = AbortController;   // every page and worker has it
    return createContext(o);
};

// The limit a check gives a child process is there to end a hang, not to measure it. Dozens of them run at
// once, on a machine that may be busy with other work (at a load of 65 one took 29 s of its 60), so a
// shorter limit is raised to this. The runner's own limit per shard is twice it.
const CHILD_LIMIT_MS = 300000;
const children = require('child_process');
for (const name of ['execFile', 'execFileSync', 'spawnSync']) {
    const start = children[name];
    children[name] = (...args) => start(...args.map(a =>
        a && typeof a === 'object' && !Array.isArray(a) && a.timeout ? {...a, timeout: Math.max(a.timeout, CHILD_LIMIT_MS)} : a));
    children[name][util.promisify.custom] = start[util.promisify.custom];
}

// Derived from this file's location, never hardcoded: the suite runs against whichever tree holds it.
const ROOT = path.resolve(__dirname, '..', '..');

// The blocks were written against one script-wide counter and bump it with a bare fails++. A global
// keeps every one of them working unchanged.
globalThis.fails = 0;

// A block that waits on a promise nobody settles just stops: node exits once nothing is pending, so the
// block's remaining checks never print and the shard would still say "all passed". Every block the shard
// starts while it loads is therefore remembered, in whatever shape it is written: the call of an async
// function, or a .then/.catch/.finally on one, also from a loop callback or a plain helper. What an async
// block makes inside itself (a stand-in that is silent on purpose) is not looked at, and neither is a bare
// `new Promise`. Not seen: a block that a timer starts later (sections() in test/fake-world.js covers those).
const blocks = new Map();   // promise -> {line, parent}
{
    const shard = require.main?.filename, asyncStarts = new Set();
    const stop = v8.promiseHooks.onInit((promise, parent) => {
        const {stackTraceLimit, prepareStackTrace} = Error, trace = {};
        Error.stackTraceLimit = 30;
        Error.prepareStackTrace = (e, frames) => frames;
        Error.captureStackTrace(trace);
        const frames = trace.stack.slice(1);
        Error.stackTraceLimit = stackTraceLimit;
        Error.prepareStackTrace = prepareStackTrace;
        if (frames.some(f => f.isEval())) return;   // the code under test, compiled by new Function
        // the engine's own frames (then, catch, forEach ...) have no file
        const calls = frames.filter(f => f.getFileName());
        const top = calls.findIndex(f => /^node:internal\/modules\//.test(f.getFileName())) - 1;
        if (top < 0 || calls.slice(0, top + 1).some(f => f.getFileName() !== shard) || frames[0].getFunctionName() === 'Promise') return;
        // The promise of an async function is made at that function's first character; one that an `await`
        // makes inside it has a parent.
        const startOf = (f) => `${f.getEnclosingLineNumber()}:${f.getEnclosingColumnNumber()}`;
        const called = frames[0] === calls[0] && !parent && startOf(calls[0]) === `${calls[0].getLineNumber()}:${calls[0].getColumnNumber()}`;
        if (called) asyncStarts.add(startOf(calls[0]));
        if (calls.slice(called ? 1 : 0, top).some(f => asyncStarts.has(startOf(f)))) return;   // made inside a block that is itself remembered
        // `(async () => {` is named by the line it starts on, a named function by the line that calls it
        const at = called && calls[0].getFunctionName() ? calls[1] : calls[0];
        blocks.set(promise, {line: at.getLineNumber(), parent});
    });
    process.nextTick(stop);   // runs when the shard's top level is through
}

process.on('beforeExit', () => {
    const open = [...blocks.keys()].filter(p => util.inspect(p, {depth: 0}).startsWith('Promise { <pending>'));
    // of `(async ...)().catch(...)` both are open: one line for the pair
    const lines = [...new Set(open.filter(p => !open.includes(blocks.get(p).parent)).map(p => blocks.get(p).line))];
    const text = lines.length ? fs.readFileSync(require.main.filename, 'utf8').split('\n') : [];
    for (const line of lines) {
        const title = text.slice(0, line).findLast(l => /^\s*\/\/ ?-{2,}/.test(l))?.replace(/^[\s/-]+|[\s-]+$/g, '');
        fails++;
        console.log(`FAIL the block at ${path.basename(require.main.filename)}:${line} did not finish: it waits on a promise nobody settles`
            + (title ? `\n       under "${title}"` : ''));
    }
    blocks.clear();
});

// The verdict: a summary line last and a non-zero exit on any failure, so a caller that reads the exit
// status or the tail sees a red shard. beforeExit fires once the async blocks have settled.
process.on('beforeExit', () => {
    console.log(fails ? `${fails} FAILED` : 'all passed');
    process.exitCode = fails ? 1 : 0;
});

// The two checks. `got` is shown when ok() fails; eq() compares by value and shows both sides.
function ok(name, cond, got) {
    if (cond) return console.log(`ok   ${name}`);
    fails++;
    console.log(`FAIL ${name}${got === undefined ? '' : `  (got ${JSON.stringify(got)})`}`);
}
function eq(name, got, want) {
    if (JSON.stringify(got) === JSON.stringify(want)) return console.log(`ok   ${name}`);
    fails++;
    console.log(`FAIL ${name}\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);
}

// A check that cannot run here. It is no "ok": the runner counts it apart.
const skip = (name, why) => console.log(`skip ${name}: ${why}`);

// A few checks read the suite's own text (its exit-code summary, another block's source). Split, that
// text is this harness plus the shard the check runs in.
const suiteSource = (shardFile) => fs.readFileSync(__filename, 'utf8') + '\n' + fs.readFileSync(shardFile, 'utf8');

// the source files by part, and one declaration cut out by name (see test/panel-source.js)
const sources = require('../panel-source');

// A page's or worker's world with real files in it: `state` as its globals, `self` as the world itself, then
// chess.js, then `files`. Each file is compiled once for the shard.
const compiled = new Map();
function chessWorld(state = {}, files = []) {
    const c = vm.createContext(state); c.self = c;
    for (const f of ['lib/chess.js', ...files]) {
        if (!compiled.has(f)) compiled.set(f, new vm.Script(sources.source(f), {filename: f}));
        compiled.get(f).runInContext(c);
    }
    return c;
}

// The `chrome` most checks need: storage on plain objects that the check can read and write itself, its change
// events, and messages. `onMessage` answers what the code under test sends; runtime.onMessage.fire() sends it one.
// As in Chrome, stored values are copies, a value that stays the same fires nothing, and a reply comes as a
// promise and to the callback. Anything else (tabs, debugger ...) the check adds to the result.
function fakeChrome({storage = {}, session = {}, onMessage = () => undefined} = {}) {
    const event = () => {
        const heard = new Set();
        return {addListener: f => { heard.add(f); }, removeListener: f => { heard.delete(f); }, hasListener: f => heard.has(f),
            fire: (...a) => { for (const f of heard) f(...a); }, count: () => heard.size};
    };
    const reply = async (v, cb) => { v = await v; cb?.(v); return v; };
    const onChanged = event(), copy = (v) => JSON.parse(JSON.stringify(v));
    const area = (kept, name) => {
        const write = (o) => {
            const changes = {};
            for (const [k, v] of Object.entries(o)) {
                if (JSON.stringify(kept[k]) === JSON.stringify(v)) continue;
                changes[k] = {...(k in kept && {oldValue: kept[k]}), ...(v !== undefined && {newValue: copy(v)})};
                if (v === undefined) delete kept[k]; else kept[k] = copy(v);
            }
            if (Object.keys(changes).length) queueMicrotask(() => onChanged.fire(changes, name));
        };
        return {
            get: (keys, cb) => {
                if (typeof keys === 'function') [keys, cb] = [null, keys];
                const defaults = keys && typeof keys === 'object' && !Array.isArray(keys) ? keys : {};
                const names = keys == null ? Object.keys(kept) : typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
                return reply(copy({...defaults, ...Object.fromEntries(names.filter(k => k in kept).map(k => [k, kept[k]]))}), cb);
            },
            set: (o, cb) => { write(copy(o)); return reply(undefined, cb); },
            remove: (keys, cb) => { write(Object.fromEntries([keys].flat().map(k => [k, undefined]))); return reply(undefined, cb); },
        };
    };
    return {
        storage: {local: area(storage, 'local'), session: area(session, 'session'), onChanged},
        runtime: {id: 'ext', lastError: undefined, getURL: f => 'chrome-extension://ext/' + f, getManifest: () => ({version: '0'}),
            sendMessage: (m, cb) => reply(onMessage(m), cb), onMessage: event()},
    };
}

// The colours of src/theme.css by theme and short name ({light: {bg, text ...}, dark: ...}), the contrast of two of
// them, and the panel's own stylesheets as the worker rewrites them for a page's shadow root.
function theme() {
    const css = fs.readFileSync(ROOT + '/src/theme.css', 'utf8');
    const read = (at) => Object.fromEntries([...css.slice(at, css.indexOf('}', at)).matchAll(/--mp-([\w-]+):\s*(#[0-9a-f]{6})/g)].map(m => [m[1], m[2]]));
    return {light: read(css.indexOf(':root, :host {')), dark: read(css.indexOf('html.dark, '))};
}
function contrast(a, b) {
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i], 0);
    const [x, y] = [lum(a), lum(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function themedPanelCss() {
    const bg = sources.workerSource(), css = ['theme.css', 'ui/base.css', 'popup/popup.css'].map(f => fs.readFileSync(ROOT + '/src/' + f, 'utf8')).join('\n');
    return new Function('css', bg.slice(bg.indexOf('css = css.replace(/\\bbody\\.mephisto-/g'), bg.indexOf('css = await inlineCssUrls')) + '; return css;')(css);
}

// ui/controls.js as a page gets it; only its paintRange works without a document
const MephistoControls = (() => { const self = {}; vm.runInNewContext(sources.source('src/ui/controls.js'), {self, WeakMap}); return self.MephistoControls; })();

// scoreText and evalLabel of review-core.js, for a context without the review core: its text declares both.
const SCORES = `var {scoreText, evalLabel} = (() => { ${sources.declsOf(sources.source('src/scripts/classify-core.js'), ['MATE_CP', 'isMateScore'])}
${sources.declsOf(sources.source('src/options/pages/review/review-core.js'), ['scoreText', 'evalLabel'])} return {scoreText, evalLabel}; })();\n`;

module.exports = {CHESS_PART, fs, vm, SCORES, ROOT, ok, MephistoControls, theme, contrast, themedPanelCss, eq, skip, suiteSource, chessWorld, fakeChrome, CHILD_LIMIT_MS, ...sources};
