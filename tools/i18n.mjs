#!/usr/bin/env node
// Keeps the 14 language files, the html and the script calls in step. en.json leads: its key order is the
// order of every file, its text is the English that stands in the html and in the code.
//
//   node tools/i18n.mjs add FILE.json    {"key": {"en": "...", "de": "...", ...}}: new keys, or new text for old ones
//   node tools/i18n.mjs rm KEY...        delete keys
//   node tools/i18n.mjs mv OLD NEW       rename a key, same place (its uses in src are yours to change)
//   node tools/i18n.mjs html             write the English of en.json into the data-i18n* marks of the html
//   node tools/i18n.mjs check            list everything that does not fit, exit 1 if there is anything
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const LOCALES = SRC + '/i18n/locales/';

// built at run time: 'hk.' + action, `rv.class.${k}` and the like. A family counts only while src builds it.
const FAMILIES = ['hk.', 'set.arrow_color_', 'set.tip.arrow_color_', 'rv.class.', 'rv.phase.', 'panel.live.', 'panel.why.', 'panel.msg.variant_reason.', 'piece.'];
// quoted names in src that look like keys and are none: two storage keys and a CSS selector
const NO_KEYS = ['ui.pnl.box', 'ui.sp.cache', 'piece.anim'];
const ATTRS = {'data-i18n-tip': 'data-tooltip', 'data-i18n-title': 'title', 'data-i18n-ph': 'placeholder', 'data-i18n-aria': 'aria-label'};
const ENTITIES = {quot: '"', '#39': "'", lt: '<', gt: '>', nbsp: '\u00a0', times: '\u00d7', lsaquo: '\u2039', rsaquo: '\u203a', hellip: '\u2026', minus: '\u2212', amp: '&'};
const plain = (s) => s.replace(/&(#?\w+);/g, (m, x) => ENTITIES[x] ?? m).replace(/\s+/g, ' ').trim();
const escaped = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const textOf = (table) => JSON.stringify(table, null, 2) + '\n';

// {language: {key: text}}, English first
function loadTables() {
    const langs = fs.readdirSync(LOCALES).map(f => f.replace('.json', '')).sort((a, b) => (b === 'en') - (a === 'en'));
    return Object.fromEntries(langs.map(l => [l, JSON.parse(fs.readFileSync(LOCALES + l + '.json', 'utf8'))]));
}

// {path under src: text} of every script and page
function loadSources(dir = '') {
    return Object.assign({}, ...fs.readdirSync(SRC + dir, {withFileTypes: true}).map(e => {
        const f = dir + '/' + e.name;
        if (e.isDirectory()) return f === '/i18n/locales' ? {} : loadSources(f);
        return /\.(js|html)$/.test(f) ? {[f]: fs.readFileSync(SRC + f, 'utf8')} : {};
    }));
}

// A key that stands twice in a file, as a merge can leave it, is gone once the file is parsed: only the text shows it.
const formatProblems = (tables) => Object.entries(tables).filter(([l, d]) => fs.readFileSync(LOCALES + l + '.json', 'utf8') !== textOf(d))
    .map(([l]) => `${l}.json: a key stands twice, or the file is not written the way this tool writes it`);

// The places where a page's English differs from en.json: [{key, start, end, text}]. `text` null: the words
// stand behind a child element, where only a person can put them right.
function htmlEdits(html, en) {
    const edits = [];
    for (const m of html.matchAll(/<([a-z][a-z0-9]*)\b(?:[^>"]|"[^"]*")*>/gi)) {
        const attr = (n) => new RegExp(`\\s${n}="([^"]*)"`).exec(m[0]);
        const compare = (key, start, old, text) => {
            if (plain(old) !== plain(en[key])) edits.push({key, start, end: start + old.length, text});
        };
        for (const [mark, name] of Object.entries(ATTRS)) {
            const key = attr(mark)?.[1], now = attr(name);
            if (!(key in en)) continue;
            if (now) compare(key, m.index + now.index + now[0].length - 1 - now[1].length, now[1], escaped(en[key]));
            else compare(key, m.index + 1 + m[1].length, '', ` ${name}="${escaped(en[key])}"`);
        }
        const start = m.index + m[0].length, key = attr('data-i18n')?.[1], htmlKey = attr('data-i18n-html')?.[1];
        if (key in en) {
            const old = /^[^<]*/.exec(html.slice(start))[0];
            const fits = old.trim() || html.startsWith('</', start + old.length);
            compare(key, start, old, fits ? /^\s*/.exec(old)[0] + escaped(en[key]) + (old.trim() ? /\s*$/.exec(old)[0] : '') : null);
        }
        if (htmlKey in en) {
            let depth = 1, end = start;
            for (const t of html.slice(start).matchAll(new RegExp(`<(/?)${m[1]}\\b`, 'gi'))) {
                depth += t[1] ? -1 : 1;
                end = start + t.index;
                if (!depth) break;
            }
            compare(htmlKey, start, html.slice(start, end), en[htmlKey]);
        }
    }
    return edits;
}

export function fillHtml(html, en) {
    for (const e of htmlEdits(html, en).filter(x => x.text !== null).sort((a, b) => b.start - a.start)) {
        html = html.slice(0, e.start) + e.text + html.slice(e.end);
    }
    return html;
}

const parts = (s, re) => (s.match(re) || []).sort().join();

function tableProblems(tables) {
    const bad = [], en = tables.en, keys = Object.keys(en);
    for (const [lang, d] of Object.entries(tables)) {
        for (const k of keys) {
            if (typeof d[k] !== 'string' || !d[k].trim()) bad.push(`${lang}.json: ${k} is missing`);
            else if (parts(d[k], /\{\w+\}/g) !== parts(en[k], /\{\w+\}/g)) bad.push(`${lang}.json: ${k} has other {names} than en.json`);
            else if (parts(d[k], /<[^>]*>/g) !== parts(en[k], /<[^>]*>/g)) bad.push(`${lang}.json: ${k} has other html tags than en.json`);
            // a figure that is gone means a sentence is gone. Only percentages: other numbers are often words ("four", "Fünfzig")
            else if ((en[k].match(/\d+(?=%)/g) || []).some(n => !(d[k].match(/\d+/g) || []).includes(n))) bad.push(`${lang}.json: ${k} lacks a percentage of en.json`);
        }
        for (const k of Object.keys(d)) if (!(k in en)) bad.push(`${lang}.json: ${k} is not in en.json`);
        if (keys.every(k => k in d) && Object.keys(d).filter(k => k in en).join() !== keys.join()) bad.push(`${lang}.json: the keys are not in the order of en.json`);
    }
    return bad;
}

const STRING = `(?:'(?:[^'\\\\\\n]|\\\\.)*'|"(?:[^"\\\\\\n]|\\\\.)*")`;
// 'some.key', 'its English': a call or a table row. Followed by a colon it is the next name of an object,
// followed by a plus the text has a part that is known only at run time.
const PAIR = new RegExp(`'(\\w+(?:\\.\\w+)+)',\\s*(${STRING}(?:\\s*\\+\\s*${STRING})*)(?!\\s*[:+])`, 'g');

export function problems(tables, sources) {
    const bad = tableProblems(tables), en = tables.en;
    const all = Object.values(sources).join('\n'), named = new Set(all.match(/\w+(?:\.\w+)+/g));
    const heads = new Set(Object.keys(en).map(k => k.split('.')[0]));
    for (const [f, s] of Object.entries(sources)) {
        for (const m of s.matchAll(/data-i18n(?:-\w+)?="([^"$]*)"/g)) if (!(m[1] in en)) bad.push(`${f}: ${m[1]} is not in en.json`);
        if (f.endsWith('.html')) for (const e of htmlEdits(s, en)) bad.push(`${f}: the English of ${e.key} is not en.json's`);
        else {
            // at a call or in a table: a quoted name that starts like a key has to be one
            for (const m of s.matchAll(/(['"])(\w+)(\.\w+)+\1/g)) {
                const k = m[0].slice(1, -1);
                if (heads.has(m[2]) && !(k in en) && !NO_KEYS.includes(k)) bad.push(`${f}: ${k} is not in en.json`);
            }
            for (const m of s.matchAll(PAIR)) if (m[1] in en && Function('return ' + m[2])() !== en[m[1]]) bad.push(`${f}: the English of ${m[1]} is not en.json's`);
        }
    }
    const built = FAMILIES.filter(f => all.includes(`'${f}' +`) || all.includes('`' + f + '${'));
    for (const f of FAMILIES) if (!built.includes(f)) bad.push(`tools/i18n.mjs: src no longer builds keys from ${f}`);
    for (const k of Object.keys(en)) if (!named.has(k) && !built.some(f => k.startsWith(f))) bad.push(`en.json: nothing in src uses ${k}`);
    return bad;
}

// everything that does not fit in this tree
export function check() {
    const tables = loadTables();
    return [...formatProblems(tables), ...problems(tables, loadSources())];
}

// A new key goes behind its last neighbour: 'set.tip.x' behind the other set.tip keys, or else behind the set keys.
const parent = (key) => key.slice(0, Math.max(0, key.lastIndexOf('.')));
function placeFor(key, keys) {
    for (let p = parent(key); p; p = parent(p)) {
        const at = keys.findLastIndex(k => parent(k) === p);
        if (at >= 0) return at + 1;
    }
    return keys.length;
}

// The commands work on the tables in memory and throw, so a refused one has written nothing.
export function add(tables, entries) {
    const keys = Object.keys(tables.en), added = Object.keys(entries);
    for (const k of added) {
        for (const l of Object.keys(entries[k])) if (!tables[l]) throw new Error(`${k}: no language "${l}"`);
        if (!keys.includes(k)) keys.splice(placeFor(k, keys), 0, k);
    }
    const next = Object.fromEntries(Object.entries(tables).map(([l, d]) => [l, Object.fromEntries(keys.map(k => [k, k in entries ? entries[k][l] : d[k]]))]));
    const bad = tableProblems(next);
    if (bad.length) throw new Error(bad.join('\n'));
    return next;
}

// change(key) gives the new name, or null to delete it
export function rename(tables, keys, change) {
    for (const k of keys) {
        if (!(k in tables.en)) throw new Error(`${k} is not in en.json`);
        if (change(k) in tables.en) throw new Error(`${change(k)} exists already`);
    }
    return Object.fromEntries(Object.entries(tables).map(([l, d]) => [l, Object.fromEntries(Object.entries(d)
        .map(([k, v]) => [keys.includes(k) ? change(k) : k, v]).filter(([k]) => k !== null))]));
}

function main([command, ...args]) {
    const tables = loadTables();
    const save = (next) => {
        for (const [l, d] of Object.entries(next)) fs.writeFileSync(LOCALES + l + '.json', textOf(d));
    };
    if (command === 'add' && args.length === 1) save(add(tables, JSON.parse(fs.readFileSync(args[0], 'utf8'))));
    else if (command === 'rm' && args.length) save(rename(tables, args, () => null));
    else if (command === 'mv' && args.length === 2) save(rename(tables, [args[0]], () => args[1]));
    else if (command === 'html') {
        for (const [f, s] of Object.entries(loadSources())) {
            const next = f.endsWith('.html') ? fillHtml(s, tables.en) : s;
            if (next !== s) { fs.writeFileSync(SRC + f, next); console.log('src' + f); }
        }
    } else if (command !== 'check' || args.length) throw new Error('usage: node tools/i18n.mjs add FILE.json | rm KEY... | mv OLD NEW | html | check');
    const bad = check();
    console.log(bad.length ? bad.join('\n') : 'no problems');
    // after a change the list says what is left to do; only `check` is a verdict
    if (command === 'check' && bad.length) process.exitCode = 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
