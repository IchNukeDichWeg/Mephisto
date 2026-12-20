// The panel's source as one text: popup.js and the src/popup/ files it is split into, in the order the
// manifest loads them. Checks and oracles slice declarations out of it by name, so a function keeps its
// tests when it moves from one panel file to another.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function panelFiles(root = ROOT) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    return manifest.content_scripts[0].js.filter(p => p.startsWith('src/popup/'));
}

function panelSource(root = ROOT) {
    return panelFiles(root).map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
}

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

// A page button's real click wiring once its handler is a named function: the button's one registration
// line (any indentation) and the declaration of the function that line calls, as one text to run.
function clickWiring(src, id) {
    const lines = src.split('\n').filter(l => l.includes(`$('${id}')`) && l.includes(".addEventListener('click', "));
    if (lines.length !== 1) throw new Error(`clickWiring: ${id} is wired ${lines.length} times`);
    const m = lines[0].match(/addEventListener\('click', (?:\(\) => )?([\w$]+)/);
    if (!m) throw new Error(`clickWiring: ${id} does not call a named function`);
    return declSrc(src, m[1]) + '\n' + lines[0].trim() + '\n';
}

module.exports = {panelFiles, panelSource, declSrc, clickWiring};
