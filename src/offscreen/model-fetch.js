// ONE WAY TO GET A NET OR MODEL FILE. The archives do not carry lib/engine's nets and models (~690 MB);
// they live on versioned assets releases (engines-v1, models-v1, tools/release). Order: the bundled
// file, its git .partN split, the cache, then one download from the release engine-assets.json names.
// Every byte not from the package is SHA-256 checked against that manifest. A tag changes only with
// its bytes, so a cached file is never out of date; one a newer file replaced is removed (dropReplaced).
export const MODEL_CACHE = 'mephisto-nets-v1';   // the name the Stockfish net cache always used
const MODEL_REPO = 'IchNukeDichWeg/Mephisto';
const MANIFEST_URL = '/src/offscreen/engine-assets.json';
// progress twice a second: a silent 98 MB download trips the panel's silence watchdog
const NOTE_EVERY_MS = 500;
// A download that hears nothing for this long is aborted: a half-open socket never settles, and every
// later load of the file would join it. Chosen, not measured; inside the panel's 60 s load grace.
const STALL_MS = 30000;

// errors reach the panel as text: the MPH-N code (src/i18n/i18n.js) leads, so it can show a translation
const coded = (code, detail) => new Error(`${code}: ${detail}`);

// narrow on purpose: a bare file name and a <word>-v<N> tag, so nothing can point it elsewhere
export function releaseUrl(tag, file) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file) || file.includes('..')) return null;
    if (!/^[a-z]+-v\d+$/.test(tag || '')) return null;
    return `https://github.com/${MODEL_REPO}/releases/download/${tag}/${file}`;
}

let manifest = null;
async function assetEntry(file) {
    // a failed read is retried on the next call
    manifest ??= fetch(MANIFEST_URL).then(r => r.json()).catch(() => { manifest = null; return {}; });
    return (await manifest).files?.[file] || null;
}

export async function sha256Hex(buf) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

const matches = async (buf, entry) => buf.byteLength === entry.size && await sha256Hex(buf) === entry.sha256;

// null: not in this archive
const bundled = (url) => fetch(url).then(r => (r.ok ? r.arrayBuffer() : null)).catch(() => null);

// sized by the MANIFEST: exact progress, and an oversized answer is cut off instead of filling memory
async function download(urls, entry, file, onNote) {
    const out = new Uint8Array(entry.size);
    let got = 0, shown = 0;
    for (const url of urls) {
        const ctl = new AbortController();
        let timer;
        const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), STALL_MS); };
        arm();
        try {
            const r = await fetch(url, {signal: ctl.signal}).catch(() => {
                throw coded('MPH-N01', ctl.signal.aborted ? `${file}: no answer from the download host in ${STALL_MS / 1000} s`
                    : `${file} is not bundled and could not be downloaded (offline, or the download host is blocked)`);
            });
            if (!r.ok) throw coded('MPH-N01', `${file} could not be downloaded: HTTP ${r.status}`);
            const reader = r.body.getReader();
            for (;;) {
                const {done, value} = await reader.read().catch(e => {
                    // a cut after the headers is a bare TypeError; same "try again" case as a stall
                    throw coded('MPH-N02', ctl.signal.aborted
                        ? `${file} download stalled at ${got} of ${entry.size} bytes (nothing for ${STALL_MS / 1000} s)`
                        : `${file} download broke off at ${got} of ${entry.size} bytes (${e})`);
                });
                if (done) break;
                arm();
                if (got + value.byteLength > entry.size) {
                    reader.cancel().catch(() => {});
                    throw coded('MPH-N02', `${file} is larger than the ${entry.size} bytes the manifest lists - refused`);
                }
                out.set(value, got);
                got += value.byteLength;
                if (Date.now() - shown >= NOTE_EVERY_MS) {
                    shown = Date.now();
                    onNote?.(`mephisto-download ${file} ${got} ${entry.size}`);
                }
            }
        } finally {
            clearTimeout(timer);
        }
    }
    if (got !== entry.size) throw coded('MPH-N02', `${file} download stopped at ${got} of ${entry.size} bytes`);
    onNote?.(`mephisto-download ${file} ${got} ${entry.size}`);   // the throttle can swallow 100%
    return out.buffer;
}

// A net replaced by a newer file or tag is never asked for again, yet its ~98 MB stayed cached for ever.
// Careful on purpose, a wrong delete costs a full download: only a release URL of ours, only a file the
// manifest does not name, and only when the manifest has files of the same release and type at that tag
// or a newer one (so nothing goes on an empty manifest, or after a step back to an older version).
async function dropReplaced(cache) {
    const current = new Set(), newest = {};
    const kindOf = (tag, file) => {
        const t = /^([a-z]+)-v(\d+)$/.exec(tag), ext = /\.(nnue|onnx)$/.exec(file);
        return t && ext && {kind: `${t[1]} ${ext[1]}`, n: +t[2]};
    };
    for (const [file, {tag}] of Object.entries((await manifest)?.files || {})) {
        current.add(releaseUrl(tag, file));
        const k = kindOf(tag, file);
        if (k) newest[k.kind] = Math.max(newest[k.kind] ?? 0, k.n);
    }
    for (const {url} of await cache.keys()) {
        const [tag, file] = url.split('/').slice(-2);
        if (current.has(url) || releaseUrl(tag, file) !== url) continue;
        const k = kindOf(tag, file);
        if (k && newest[k.kind] >= k.n) await cache.delete(url);
    }
}

// ONE FETCH PER FILE AT A TIME (two first-use loads pulled 184 MB for a 92 MB net). A joiner hears
// the progress too. All of them get the SAME buffer (a copy per engine was 98.5 MB each): it is
// READ-ONLY, so a consumer may copy out of it but never write to it or transfer it.
const inflight = new Map();   // `${dir}/${file}` -> {promise, notes: Set of onNote}
export function fetchModel(dir, file, onNote) {
    const key = `${dir}/${file}`;
    let run = inflight.get(key);
    if (!run) {
        const notes = new Set();
        const fanOut = (m) => { for (const f of notes) { try { f(m); } catch (e) { /* one listener's fault */ } } };
        run = {notes, promise: fetchModelOnce(dir, file, fanOut).finally(() => inflight.delete(key))};
        inflight.set(key, run);
    }
    if (onNote) run.notes.add(onNote);
    return run.promise;
}

async function fetchModelOnce(dir, file, onNote) {
    const whole = await bundled(`${dir}/${file}`);
    if (whole) return whole;
    // the >100MB split git forces
    const parts = [];
    for (let i = 0; ; i++) {
        const part = await bundled(`${dir}/${file}.part${i}`);
        if (!part) break;
        parts.push(part);
    }
    if (parts.length) {
        const buf = new Uint8Array(parts.reduce((total, p) => total + p.byteLength, 0));
        let offset = 0;
        for (const p of parts) { buf.set(new Uint8Array(p), offset); offset += p.byteLength; }
        return buf.buffer;
    }
    const entry = await assetEntry(file);
    const url = entry && releaseUrl(entry.tag, file);
    if (!url) throw coded('MPH-N04', `${file} is not in this build and not in its engine manifest`);
    const cache = await caches.open(MODEL_CACHE).catch(() => null);
    let stale = false;
    try {
        const hit = cache && await cache.match(url);
        const buf = hit && await hit.arrayBuffer();
        if (buf && await matches(buf, entry)) return buf;
        stale = !!hit;   // corrupt, or not the file the manifest names
    } catch (e) { stale = true; }   // an unreadable entry (damaged blob) would fail every later load
    if (stale) await cache.delete(url).catch(() => {});
    onNote?.(`downloading ${file}`);
    // over GitHub's 2 GB asset limit: <name>.partN (none is today)
    const urls = entry.parts ? Array.from({length: entry.parts}, (_, i) => `${url}.part${i}`) : [url];
    const buf = await download(urls, entry, file, onNote);
    if (!await matches(buf, entry)) {
        throw coded('MPH-N03', `${file} failed its SHA-256 check against the engine manifest - not used, not kept`);
    }
    // before the put, so a nearly full disk has room for the new file
    if (cache) await dropReplaced(cache).catch(() => {});
    let kept = false;
    try { if (cache) { await cache.put(url, new Response(buf)); kept = true; } } catch (e) { /* storage full: still usable now */ }
    onNote?.(`${file} downloaded (${(buf.byteLength / 1e6).toFixed(1)} MB), ${kept ? 'kept for next time' : 'not cached (storage unavailable or full)'}`);
    return buf;
}
