// Shared setup for the logic suite. Every shard in this folder starts with
//   const {fs, vm, ROOT, eq, suiteSource} = require('./harness');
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
vm.createContext = (o) => {
    o = o || {};
    if (!('i18n' in o)) {
        o.i18n = (key, dflt, vars) => String(dflt ?? key)
            .replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars) ? String(vars[k]) : m);
    }
    // A panel part split out of popup.js reads popup.js's state as `popup.NAME` (see the `popup` object
    // there). A slice under test has its state as the context's globals, so `popup` is the context.
    if (!('popup' in o)) o.popup = o;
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
}

// Derived from this file's location, never hardcoded: the suite runs against whichever tree holds it.
const ROOT = path.resolve(__dirname, '..', '..');

// The blocks were written against one script-wide counter and bump it with a bare fails++. A global
// keeps every one of them working unchanged.
globalThis.fails = 0;

// A block that waits on a promise nobody settles just stops: node exits once nothing is pending, so the
// block's remaining checks never print and the shard would still say "all passed". Every block the shard
// starts from its top level is therefore remembered, in whatever shape it is written: the call of an async
// function, or a .then/.catch/.finally on one. What a block makes inside itself (a stand-in that is silent
// on purpose) is not looked at, and neither is a bare `new Promise`.
const blocks = new Map();   // promise -> {line, parent}
{
    const shard = require.main?.filename;
    const stop = v8.promiseHooks.onInit((promise, parent) => {
        const {stackTraceLimit, prepareStackTrace} = Error, trace = {};
        Error.stackTraceLimit = 8;
        Error.prepareStackTrace = (e, frames) => frames;
        Error.captureStackTrace(trace);
        const frames = trace.stack.slice(1);
        Error.stackTraceLimit = stackTraceLimit;
        Error.prepareStackTrace = prepareStackTrace;
        // the engine's own frames (then, catch, forEach ...) have no file
        const [first, second, third] = frames.filter(f => f.getFileName()), file = (f) => f?.getFileName() ?? '';
        const isTop = (f, caller) => file(f) === shard && /^node:internal\/modules\//.test(file(caller));
        // the promise of an async function: its own frame, then the call
        const called = frames[0] === first && file(first) === shard && isTop(second, third);
        if (!called && !isTop(first, second) || frames[0].getFunctionName() === 'Promise') return;
        // inside an async function every `await` makes one more promise, which has a parent; its own has none
        if (called && parent) return;
        // `(async () => {` is named by the line it starts on, a named function by the line that calls it
        const at = called && first.getFunctionName() ? second : first;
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

function eq(name, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) { fails++; console.log(`FAIL ${name}\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`); }
    else console.log(`ok   ${name}`);
}

// A few checks read the suite's own text (its exit-code summary, another block's source). Split, that
// text is this harness plus the shard the check runs in.
const suiteSource = (shardFile) => fs.readFileSync(__filename, 'utf8') + '\n' + fs.readFileSync(shardFile, 'utf8');

// popup.js and the panel files split out of it, as one text (see test/panel-source.js)
const {panelFiles, panelSource, declSrc, clickWiring} = require('../panel-source');

module.exports = {fs, vm, ROOT, eq, suiteSource, declSrc, clickWiring, panelFiles, panelSource, CHILD_LIMIT_MS};
