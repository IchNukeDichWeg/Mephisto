// Shared setup for the logic suite. Every shard in this folder starts with
//   const {fs, vm, ROOT, eq, suiteSource} = require('./harness');
// and runs alone (node test/logic/<name>.test.js) or under the runner (node test_popup_logic.js).
const fs = require('fs');
const vm = require('vm');
const path = require('path');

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

// Derived from this file's location, never hardcoded: the suite runs against whichever tree holds it.
const ROOT = path.resolve(__dirname, '..', '..');

// The blocks were written against one script-wide counter and bump it with a bare fails++. A global
// keeps every one of them working unchanged.
globalThis.fails = 0;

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

module.exports = {fs, vm, ROOT, eq, suiteSource, declSrc, clickWiring, panelFiles, panelSource};
