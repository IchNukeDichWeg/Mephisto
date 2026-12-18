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

// ONE declaration's source, found by NAME rather than by the text around it, so a check survives
// comment and code edits next to its subject: `function NAME(`, `async function NAME(`,
// `const|let|var NAME =` or `class NAME`, at any indent. The slice is the SHORTEST run of lines from
// there that parses on its own and is not continued on the next line (`.x`, `? :`, operators), so
// a template literal, a column-0 comment or a multi-line parameter list cannot cut it short. Throws
// unless the name is declared exactly once and some run parses.
function declSrc(src, name) {
    const lines = src.split('\n');
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^\\s*(?:async\\s+)?(?:function\\*?\\s+${esc}\\s*\\(|(?:const|let|var)\\s+${esc}\\s*=|class\\s+${esc}(?![\\w$]))`);
    const hits = lines.flatMap((l, i) => re.test(l) ? [i] : []);
    if (hits.length !== 1) throw new Error(`declSrc: ${name} is declared ${hits.length} times`);
    const i = hits[0];
    const continues = (j) => {
        let k = j + 1;
        while (k < lines.length && (!lines[k].trim() || /^\s*\/\//.test(lines[k]))) k++;
        return k < lines.length && /^\s*(\.[^.]|\?|:|&&|\|\||\+|-|\*|\/(?!\/)|,|=>)/.test(lines[k]);
    };
    for (let j = i; j < lines.length; j++) {
        const t = lines[j].trim();
        if (!t || t.startsWith('//') || continues(j)) continue;
        const text = lines.slice(i, j + 1).join('\n');
        // inside an async function, so a nested declaration's `await` parses too
        try { new vm.Script(`(async function () {\n${text}\n})`); return text; } catch { /* not whole yet */ }
    }
    throw new Error(`declSrc: no run of lines from ${name} parses`);
}

// popup.js and the panel files split out of it, as one text (see test/panel-source.js)
const {panelFiles, panelSource} = require('../panel-source');

module.exports = {fs, vm, ROOT, eq, suiteSource, declSrc, panelFiles, panelSource};
