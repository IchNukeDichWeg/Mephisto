// The panel's opening book: ONE Polyglot .bin, stored raw in the EXTENSION's IndexedDB (the site's
// would duplicate it per site and be a fingerprint). Raw because a .bin is sorted by key: a lookup reads a few
// slices of it and parses nothing. The panel asks the worker per position.
// Requires idb-kv.js, /lib/polyglot-random.js and /src/options/util/polyglot.js first.
(function () {
    // One book, {name, bytes, entries, blob}: loading another replaces it. A Blob stays on disk: a book can hold
    // 200 MB, and the worker kept all of it in memory. Versions up to 3.1.353 have `buffer`, the bytes themselves, in
    // its place: probe() reads that too, info() rewrites it, and forOlderVersion() is the way back.
    const KEY = 'active';
    const PLAYER = 'player';    // the last Player Book the worker built, {key, at, book, used}
    const idb = idbStore('mephisto-books', 'books');

    // A .bin is 16-byte entries sorted by key; junk would read as "out of book" forever. The sort
    // check samples pairs rather than scanning 200MB.
    function validate(buffer) {
        if (!buffer || !buffer.byteLength) return 'the file is empty';
        if (buffer.byteLength % 16 !== 0) return 'not a Polyglot book (length is not 16-byte entries)';
        const view = new DataView(buffer);
        const count = buffer.byteLength / 16;
        const step = Math.max(1, Math.floor(count / 512));
        let prev = view.getBigUint64(0);
        for (let i = step; i < count; i += step) {
            const k = view.getBigUint64(i * 16);
            if (k < prev) return 'not a Polyglot book (entries are not sorted by key)';
            prev = k;
        }
        return null;
    }

    async function save(name, buffer) {
        const bad = validate(buffer);
        if (bad) {
            // The user sees the registry's MPH-B01 line; set by hand so this file needs no MephistoI18n.
            const err = new Error(bad);
            err.code = 'MPH-B01';
            throw err;
        }
        const meta = {name, bytes: buffer.byteLength, entries: buffer.byteLength / 16};
        await idb('readwrite', s => s.put({...meta, blob: new Blob([buffer])}, KEY));
        return meta;
    }

    async function info() {
        const rec = await idb('readonly', s => s.get(KEY));
        if (!rec) return null;
        const {name, bytes, entries, buffer} = rec;
        if (buffer) await save(name, buffer).catch(() => {});   // rewritten in today's form, once
        return {name, bytes, entries};
    }

    // Before a Roll Back: a version up to 3.1.353 would name the book in Settings and never play from it.
    async function forOlderVersion() {
        const {blob, ...meta} = await idb('readonly', s => s.get(KEY)) || {};
        if (!blob) return;
        const buffer = await blob.arrayBuffer();
        await idb('readwrite', s => s.put({...meta, buffer}, KEY));
    }

    function remove() { return idb('readwrite', s => s.delete(KEY)); }

    // The Blob is a handle on the stored bytes, kept for the worker's lifetime. After a FAILED read it is not: the
    // per-move asks keep the worker alive, so one transient error would end book play for the session.
    let cached;         // Promise<Blob|null>
    async function probe(fen) {
        const mine = cached ||= idb('readonly', s => s.get(KEY)).then(rec => rec ? rec.blob || new Blob([rec.buffer]) : null);
        try {
            const book = await mine;
            return book && self.MephistoPolyglot.bufferLookup(await windowFor(book, self.MephistoPolyglot.polyglotKey(fen)), fen);
        } catch (e) {
            if (cached === mine) cached = undefined;
            throw e;
        }
    }
    // The slice that holds every entry of `key`: halved by one key a step until it is small enough to read whole.
    const WINDOW = 4096;   // entries, 64 KB. A position has at most 218 moves, so its entries never outgrow half of it
    async function windowFor(book, key) {
        let lo = 0, hi = book.size / 16;
        while (hi - lo > WINDOW) {
            const mid = (lo + hi) >> 1;
            const k = new DataView(await book.slice(mid * 16, mid * 16 + 8).arrayBuffer()).getBigUint64(0);
            if (k < key) lo = mid + 1;
            else if (k > key) hi = mid;
            else { lo = Math.max(lo, mid - WINDOW / 2); hi = Math.min(hi, mid + WINDOW / 2); }
        }
        return book.slice(lo * 16, hi * 16).arrayBuffer();
    }
    function dropCache() { cached = undefined; }

    function playerBook() { return idb('readonly', s => s.get(PLAYER)); }
    function keepPlayerBook(rec) { return idb('readwrite', s => s.put(rec, PLAYER)); }

    self.MephistoBooks = {playerBook, keepPlayerBook, save, info, forOlderVersion, remove, probe, dropCache, validate};
})();
