// The real updater (src/scripts/updater.js) over folders held in memory: the folder API it writes through, the
// zip a release is, and the page it runs in.
const {deflateRawSync} = require('zlib');
const {vm, source} = require('./logic/harness');

const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
const NAME = 'Mephisto Chess Extension', GLUE = 'src/offscreen/engine-glue.txt';
const CODE = ['lib/chess.js', 'src/popup/popup.js', 'src/scripts/content-script.js'];   // what no archive may lack

// A FileSystemDirectoryHandle: enough of the API to read, write and remove. A file node with `fail` set refuses
// the next write, as a full disk or a locked file does.
const missing = () => { throw new Error('NotFoundError'); };
function mkdir() {
    const kids = new Map();
    const child = (kind, make) => async (name, {create} = {}) => {
        if (!kids.has(name) && create) kids.set(name, make());
        return kids.get(name)?.kind === kind ? kids.get(name) : missing();
    };
    return {kind: 'directory', name: 'Mephisto', kids,
        getDirectoryHandle: child('directory', mkdir), getFileHandle: child('file', mkfile),
        removeEntry: async (name) => { kids.delete(name) || missing(); },
        queryPermission: async () => 'granted', requestPermission: async () => 'granted'};
}
function mkfile() {
    const file = {kind: 'file', bytes: new Uint8Array(),
        getFile: async () => ({size: file.bytes.length, arrayBuffer: async () => file.bytes.slice().buffer, text: async () => dec(file.bytes)}),
        createWritable: async () => {
            let written;
            return {write: async (b) => { written = b; }, close: async () => {
                if (file.fail) throw new Error('Simulated write failure');
                file.bytes = new Uint8Array(written);
            }};
        }};
    return file;
}
// the file or folder at a path (undefined: not there), a file's text (null: not there), and writing one
const at = (root, path) => path.split('/').reduce((d, name) => d?.kids?.get(name), root);
const get = (root, path) => { const f = at(root, path); return f?.bytes ? dec(f.bytes) : null; };
function put(root, path, text) {
    const names = path.split('/'), last = names.pop();
    const dir = names.reduce((d, name) => d.kids.get(name) || d.kids.set(name, mkdir()).get(name), root);
    if (!dir.kids.has(last)) dir.kids.set(last, mkfile());
    dir.kids.get(last).bytes = enc(text);
}
const versionOf = (root) => JSON.parse(get(root, 'manifest.json')).version;

// A zip of [name, text, options] entries, stored. `usize`: that file is deflated and the directory says this size;
// `extra`: bytes of extra field in the local header only.
function zipOf(entries) {
    const files = [], directory = [];
    let offset = 0;
    const header = (size, fields) => { const v = new DataView(new ArrayBuffer(size)); for (const [bits, pos, n] of fields) v[`setUint${bits}`](pos, n, true); return new Uint8Array(v.buffer); };
    const size = (list) => list.reduce((n, b) => n + b.length, 0);
    for (const [name, text, {usize, extra = 0} = {}] of entries) {
        const n = enc(name), data = usize === undefined ? enc(text) : new Uint8Array(deflateRawSync(text)), out = usize ?? data.length;
        const local = [header(30, [[32, 0, 0x04034b50], [32, 18, data.length], [32, 22, out], [16, 26, n.length], [16, 28, extra]]), n, new Uint8Array(extra).fill(88), data];
        directory.push(header(46, [[32, 0, 0x02014b50], [16, 10, usize === undefined ? 0 : 8], [32, 20, data.length], [32, 24, out], [16, 28, n.length], [32, 42, offset]]), n);
        files.push(...local);
        offset += size(local);
    }
    const end = header(22, [[32, 0, 0x06054b50], [16, 8, entries.length], [16, 10, entries.length], [32, 12, size(directory)], [32, 16, offset]]);
    return new Uint8Array(Buffer.concat([...files, ...directory, end])).buffer;
}

const man = (version, more) => JSON.stringify({name: NAME, version, ...more});
// an installed copy of version v, and the update archive of version v (`more`: paths it has besides)
function folder(v, more) {
    const root = mkdir();
    put(root, 'manifest.json', man(v, more));
    for (const p of CODE) put(root, p, `${p} ${v}`);
    put(root, GLUE, 'g1\n');
    return root;
}
const release = (v, more = []) => zipOf([...[...CODE, ...more].map(p => [p, `${p} ${v}`]), ['manifest.json', man(v)], [GLUE, 'g1\n']]
    .map(([path, text]) => [`Mephisto-${v}/${path}`, text]));

// what a call came to: {ok: its answer} or {e: what it threw}
const caught = async (p) => { try { return {ok: await p}; } catch (e) { return {e}; } };
const isNewer = (a, b) => a.localeCompare(b, 'en', {numeric: true}) > 0;

// The updater of a page. `stored`: the folder it remembers; `served`: the folder Chrome loaded, whose files the
// extension's own URLs read; `picks`: the folder the user picks; `running`: the version Chrome runs (default: what the loaded folder holds now), `key`
// its manifest key; `latest`: the newest release (default: the running one), `more` the paths that one adds;
// `archive`: its zip, when it is not release(latest); `listed`: what the release says of it (size, digest); `store`: chrome.storage.local; `globals`: over the page's own.
// On top of the updater's own names: `I` (its MephistoI18n) and probes(), how often a served file was asked for.
const scripts = {};
function updater({stored, served = stored, picks, running, key, latest, more, archive, listed, store = {}, local, globals = {}} = {}) {
    const request = (result) => { const r = {result}; setTimeout(() => r.onsuccess?.()); return r; };
    const version = () => running || (served && get(served, 'manifest.json') ? versionOf(served) : '1.0.0');
    const download = async () => {
        const zip = archive || release(latest, more);
        return {ok: true, status: 200, headers: {get: () => String(zip.byteLength)}, body: new Blob([zip]).stream()};
    };
    let probes = 0;
    const c = vm.createContext({console, TextDecoder, TextEncoder, DataView, Uint8Array, Blob, Response, DecompressionStream, Set, JSON, Promise,
        setTimeout, clearTimeout, AbortController, crypto, showDirectoryPicker: async () => picks, ...globals,
        indexedDB: {open: () => request({close() {}, transaction: () => { const tx = {objectStore: () => ({get: () => ({result: stored}), put: () => ({})})}; setTimeout(() => tx.oncomplete()); return tx; }})},
        fetch: async (url, options) => {
            if (!url.startsWith('ext:/')) return (globals.fetch || download)(url, options);
            probes++;
            const text = get(served, url.slice(5));
            if (text === null) throw new TypeError('Failed to fetch');
            return {ok: true, text: async () => text};
        },
        chrome: {
            runtime: {getURL: (p) => 'ext:/' + p, getManifest: () => ({name: NAME, version: version(), ...(key && {key})}),
                sendMessage: (m, cb) => cb({latest: latest || version(), newer: !!latest && isNewer(latest, version()), asset: 'https://example.invalid/u.zip', ...listed})},
            permissions: {contains: async () => true},
            storage: {local: local || {get: async () => ({auto_update: true, ...store}), set: async (o) => { Object.assign(store, o); }}},
        }});
    c.self = c;
    for (const file of ['src/i18n/i18n.js', 'src/scripts/idb-kv.js', 'src/scripts/updater.js']) (scripts[file] ||= new vm.Script(source(file), {filename: file})).runInContext(c);
    return {...vm.runInContext('MephistoUpdater', c), I: c.MephistoI18n, probes: () => probes};
}

module.exports = {NAME, GLUE, CODE, enc, dec, mkdir, at, get, put, versionOf, zipOf, man, folder, release, caught, updater};
