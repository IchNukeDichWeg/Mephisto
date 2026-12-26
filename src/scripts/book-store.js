// The panel's opening book: ONE Polyglot .bin, stored raw in the EXTENSION's IndexedDB (the site's
// would duplicate it per site and be a fingerprint). Raw because a .bin is sorted by key: a lookup reads a few
// slices of it and parses nothing. The panel asks the worker per position.
// Requires idb-kv.js, /lib/polyglot-random.js and /src/options/util/polyglot.js first.
(function () {
    // One book: loading another replaces it. Its bytes are a Blob, which stays on disk: a book can hold 200 MB, and
    // the worker kept all of it in memory. Its name and size stand apart, so Settings shows them without the bytes.
    // A book saved by an older version is one record under KEY, {name, bytes, entries, buffer}:
    // probe() reads that too, and info() rewrites it.
    const KEY = 'active', META = 'meta';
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
        await idb('readwrite', s => { s.put(new Blob([buffer]), KEY); return s.put(meta, META); });
        return meta;
    }

    async function info() {
        const meta = await idb('readonly', s => s.get(META));
        if (meta) return meta;
        const old = await idb('readonly', s => s.get(KEY));
        if (!old) return null;
        const {name, bytes, entries, buffer} = old;
        return save(name, buffer).catch(() => ({name, bytes, entries}));   // rewritten in today's form, once
    }

    function remove() { return idb('readwrite', s => { s.delete(KEY); return s.delete(META); }); }

    // The Blob is a handle on the stored bytes, kept for the worker's lifetime. After a FAILED read it is not: the
    // per-move asks keep the worker alive, so one transient error would end book play for the session.
    let cached;         // Promise<Blob|null>
    async function probe(fen) {
        const mine = cached ||= idb('readonly', s => s.get(KEY)).then(rec => rec?.buffer ? new Blob([rec.buffer]) : rec || null);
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

    self.MephistoBooks = {playerBook, keepPlayerBook, save, info, remove, probe, dropCache, validate};
})();
