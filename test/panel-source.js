// The source files as the checks read them: each part of the extension as one text, whatever files it is split
// into, and one declaration or method cut out of such a text by name. A function keeps its checks when it moves
// from one file of its part to another.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

// One file's text. Only files of this tree are kept: the checks plant files in temp trees and read them again.
const kept = new Map();
function source(file, root = ROOT) {
    if (root !== ROOT) return fs.readFileSync(path.join(root, file), 'utf8');
    if (!kept.has(file)) kept.set(file, fs.readFileSync(path.join(root, file), 'utf8'));
    return kept.get(file);
}

// The files of each part, in load order. A file split out of one of them is added to its list here.
const CONTENT_FILES = ['src/scripts/game-end.js', 'src/scripts/four-player-board.js', 'src/scripts/page-captures.js', 'src/scripts/board-overlay.js', 'src/scripts/clocks.js', 'src/scripts/start-positions.js', 'src/scripts/variants-board.js', 'src/scripts/move-list.js', 'src/scripts/board-readers.js', 'src/scripts/opponent.js', 'src/scripts/puzzle-next.js', 'src/scripts/clicks.js', 'src/scripts/page-moves.js', 'src/scripts/panel-frame.js', 'src/scripts/content-script.js'];
const WORKER_FILES = ['src/scripts/background-script.js', 'src/scripts/ccr-client.js'];
const REVIEW_FILES = ['src/options/util/page.js', 'src/options/pages/review/review-util.js', 'src/options/pages/review/review-export.js', 'src/options/pages/review/review-strength.js',
    'src/options/pages/review/review-graph.js', 'src/options/pages/review/review.js'];
const ANALYSIS_FILES = ['options/util/page.js', 'options/pages/analysis/lines.js', 'offscreen/opening-ply.js',
    ...['match.js', 'bands-chart.js', 'analysis.js'].map(f => 'options/pages/analysis/' + f)].map(f => 'src/' + f);
const GENERAL_FILES = ['src/options/util/page.js', ...['hotkey-editor.js', 'updater-ui.js', 'puzzle-db-ui.js', 'tb-download.js', 'general.js'].map(f => 'src/options/pages/settings/general/' + f)];
// what Chrome puts into every chess page, and what the worker adds there when a panel opens
const pageScripts = (root = ROOT) => JSON.parse(source('manifest.json', root)).content_scripts[0].js;
const panelScripts = (root = ROOT) => vm.runInNewContext(source('src/scripts/panel-files.js', root) + '; [...PANEL_FILES]');
// the panel's own files: two of them serve the page side too, so they are in the manifest's list
const panelFiles = (root = ROOT) => [...pageScripts(root), ...panelScripts(root)].filter(p => p.startsWith('src/popup/'));

const joined = (files, root = ROOT) => files.map(f => source(f, root)).join('\n');
const panelSource = (root = ROOT) => joined(panelFiles(root), root);
const contentSource = () => joined(CONTENT_FILES);
const workerSource = () => joined(WORKER_FILES);
const reviewSource = () => joined(REVIEW_FILES);
const analysisSource = () => joined(ANALYSIS_FILES);
const generalSource = () => joined(GENERAL_FILES);
// The Shogi/Xiangqi board of the Analysis page with the helpers it takes from page.js and lines.js, as a plain script
const largeBoardSource = () => ['util/page.js', 'pages/analysis/lines.js', 'pages/analysis/large-board.js'].map(f => source('src/options/' + f)
    .replace(/^(import|export) \{.*\n/gm, '')).join('\n');
// One module of src/offscreen/ with the ones it shares code with in front, as a plain script: its imports and
// exports are gone, and the caller supplies onnxruntime (`ort`), `fetchModel` and `__imp` for a late import.
function offscreenSource(file, seen = new Set(['model-fetch.js', 'ort-env.js'])) {
    if (seen.has(file)) return '';
    seen.add(file);
    const text = source('src/offscreen/' + file);
    const shared = [...text.matchAll(/^import .*'\/src\/offscreen\/([\w-]+\.js)';/gm)].map(m => offscreenSource(m[1], seen));
    return [...shared, text.replace(/^import .*\n/gm, '').replace(/^export /gm, '').replace(/\bimport\(/g, '__imp(')].join('\n');
}

// ONE declaration's source, found by NAME rather than by the text around it, so a check survives
// comment and code edits next to its subject: `function NAME(`, `async function NAME(`,
// `const|let|var NAME =` or `class NAME`, at any indent; an `export` in front is left out of the slice. The slice is the SHORTEST run of lines from
// there that parses on its own and is not continued on the next line (`.x`, `? :`, operators), so
// a template literal, a column-0 comment or a multi-line parameter list cannot cut it short. Throws
// unless the name is declared exactly once and some run parses.
//
// Each source text is indexed once and each slice kept: the shards ask for the same names hundreds of
// times, and finding them again was most of the popup shard's time.
const DECL = /^\s*(?:export\s+)?(?:async\s+)?(?:function\*?\s+([\w$]+)\s*\(|(?:const|let|var)\s+([\w$]+)\s*=|class\s+([\w$]+))/;
const SOURCES_KEPT = 32;
const sources = new Map();   // source text -> {lines, at: name -> its declaration lines, cut: name -> slice}
function indexed(src) {
    let s = sources.get(src);
    if (s) return s;
    s = {lines: src.split('\n'), at: new Map(), cut: new Map()};
    s.lines.forEach((l, i) => {
        const m = DECL.exec(l), name = m && (m[1] || m[2] || m[3]);
        if (name) s.at.set(name, [...(s.at.get(name) || []), i]);
    });
    if (sources.size >= SOURCES_KEPT) sources.delete(sources.keys().next().value);
    sources.set(src, s);
    return s;
}

// A name the file takes from the settings store, the texts or the review core (`const {A, b: c} = MephistoConfig;`) comes back as its
// value there. A function taken so may use nothing around it.
const TAKEN = /^const \{([^}]*)\} = (MephistoConfig|MephistoI18n|Core);/gm;
function takenSrc(src, name) {
    for (const [, names, from] of src.matchAll(TAKEN)) for (const [, key, as] of names.matchAll(/(\w+)(?:: (\w+))?/g)) {
        const value = (as || key) === name && ({MephistoConfig: settings, MephistoI18n: texts, Core: reviewCore()})[from][key];
        if (value) return `const ${name} = ${typeof value === 'function' ? value : JSON.stringify(value)};`;
    }
}

function declSrc(src, name) {
    const {lines, at, cut} = indexed(src);
    if (cut.has(name)) return cut.get(name);
    const hits = at.get(name) || [];
    if (!hits.length) {
        const taken = takenSrc(src, name);
        if (taken) { cut.set(name, taken); return taken; }
    }
    if (hits.length !== 1) throw new Error(`declSrc: ${name} is declared ${hits.length} times`);
    const i = hits[0];
    const continues = (j) => {
        let k = j + 1;
        while (k < lines.length && (!lines[k].trim() || /^\s*\/\//.test(lines[k]))) k++;
        return k < lines.length && /^\s*(\.[^.]|\?|:|&&|\|\||\+|-|\*|\/(?!\/)|,|=>)/.test(lines[k]);
    };
    // most trial parses fail, and the stack trace of each cost as much as the parse
    const {stackTraceLimit} = Error;
    Error.stackTraceLimit = 0;
    try {
        for (let j = i; j < lines.length; j++) {
            const t = lines[j].trim();
            if (!t || t.startsWith('//') || continues(j)) continue;
            const text = lines.slice(i, j + 1).join('\n').replace(/^(\s*)export\s+/, '$1');
            // inside an async function, so a nested declaration's `await` parses too
            try { new vm.Script(`(async function () {\n${text}\n})`); } catch { continue; /* not whole yet */ }
            cut.set(name, text);
            return text;
        }
    } finally { Error.stackTraceLimit = stackTraceLimit; }
    throw new Error(`declSrc: no run of lines from ${name} parses`);
}

// several declarations as one text, in the order of `names`
const declsOf = (src, names) => names.map(n => declSrc(src, n)).join('\n');

// ONE method (also static, async, a getter or a setter) of a class, by name: the same rule, inside `class X { ... }`.
function methodSrc(src, className, name) {
    const {cut} = indexed(src), key = `${className}.${name}`;
    if (cut.has(key)) return cut.get(key);
    const body = declSrc(src, className).split('\n').slice(1), indent = body.find(l => l.trim()).match(/^\s*/)[0];
    const heads = body.flatMap((l, i) => l.startsWith(indent) && new RegExp(`^(?:static |async |get |set |\\*)*${name.replace(/\$/g, '\\$&')}\\s*\\(`).test(l.slice(indent.length)) ? [i] : []);
    if (heads.length !== 1) throw new Error(`methodSrc: ${key} is declared ${heads.length} times`);
    for (let j = heads[0]; j < body.length; j++) {
        if (!body[j].trimEnd().endsWith('}')) continue;
        const text = body.slice(heads[0], j + 1).join('\n');
        try { new vm.Script(`(class extends Object {\n${text}\n})`); } catch { continue; /* not whole yet */ }
        cut.set(key, text);
        return text;
    }
    throw new Error(`methodSrc: no run of lines from ${key} parses`);
}

// A page button's real click wiring once its handler is a named function: the button's one registration
// line (any indentation) and the declaration of the function that line calls, as one text to run.
function clickWiring(src, id) {
    const lines = src.split('\n').filter(l => l.includes(`$('${id}')`) && l.includes(".addEventListener('click', "));
    if (lines.length !== 1) throw new Error(`clickWiring: ${id} is wired ${lines.length} times`);
    const m = lines[0].match(/addEventListener\('click', (?:\(\) => )?([\w$]+)/);
    if (!m) throw new Error(`clickWiring: ${id} does not call a named function`);
    return declSrc(src, m[1]) + '\n' + lines[0].trim() + '\n';
}

// The real settings store without a browser: its table of settings (SETTINGS, settingDefault) and its rules. Give
// Object.create(settings, {get: {value: ...}}) a store of your own to read by them.
const loaded = (...files) => {
    const c = vm.createContext({location: {protocol: 'https:'}, navigator: {}, console});
    c.self = c;
    for (const f of files) vm.runInContext(source(f), c);
    return c;
};
const settings = loaded('src/scripts/config-store.js').MephistoConfig, texts = loaded('src/i18n/i18n.js').MephistoI18n;
let core = null;
const reviewCore = () => core ||= loaded('src/popup/parts.js', 'src/popup/chess-utils.js', 'src/scripts/classify-core.js', 'src/options/pages/review/review-core.js').MephistoReviewCore;
// the settings an open panel takes at once, and their declaration for a slice of the panel
const liveKeys = () => vm.runInNewContext(declSrc(panelSource(), 'LIVE_CONFIG_KEYS') + '; LIVE_CONFIG_KEYS', {MephistoConfig: settings});
const liveKeysDecl = () => `const LIVE_CONFIG_KEYS = ${JSON.stringify(liveKeys())};\n`;

module.exports = {settings, texts, reviewCore, liveKeys, liveKeysDecl, largeBoardSource, source, CONTENT_FILES, WORKER_FILES, REVIEW_FILES, ANALYSIS_FILES, GENERAL_FILES, pageScripts, panelScripts, panelFiles, panelSource, contentSource,
    workerSource, reviewSource, analysisSource, generalSource, offscreenSource, declSrc, declsOf, methodSrc, clickWiring};
