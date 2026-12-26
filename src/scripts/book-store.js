// The panel's opening book: ONE Polyglot .bin, stored raw in the EXTENSION's IndexedDB (the site's
// would duplicate it per site and be a fingerprint). Raw because a .bin is sorted by key, so
// bufferLookup answers in O(log n) off the bytes with no parse. The panel asks the worker per position.
// Requires /lib/polyglot-random.js and /src/options/util/polyglot.js first.
(function () {
    const DB_NAME = 'mephisto-books';
    const STORE = 'books';
    const KEY = 'active';       // one book: loading another replaces it
    const PLAYER = 'player';    // the last Player Book the worker built, {key, at, book, used}

    function openDb() {
        return new Promise((resolve, reject) => {
            const rq = indexedDB.open(DB_NAME, 1);
            rq.onupgradeneeded = () => rq.result.createObjectStore(STORE);
            rq.onsuccess = () => resolve(rq.result);
            rq.onerror = () => reject(rq.error);
        });
    }

    function idb(mode, fn) {
        return openDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, mode);
            const rq = fn(tx.objectStore(STORE));
            // Settled by the TRANSACTION: a put can succeed and its commit still abort (disk full),
            // which fires only abort.
            const fail = () => { reject(tx.error || rq.error || new Error('transaction aborted')); db.close(); };
            tx.oncomplete = () => { resolve(rq.result); db.close(); };
            tx.onerror = fail;
            tx.onabort = fail;
        }));
    }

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
        await idb('readwrite', s => s.put({...meta, buffer}, KEY));
        return meta;
    }

    function info() {
        return idb('readonly', s => s.get(KEY)).then(rec =>
            rec ? {name: rec.name, bytes: rec.bytes, entries: rec.entries} : null);
    }

    function remove() { return idb('readwrite', s => s.delete(KEY)); }

    // The buffer is cached for the worker's lifetime. A FAILED read is not: the per-move asks keep
    // the worker alive, so one transient error would end book play for the session.
    let cached;         // Promise<ArrayBuffer|null>
    function probe(fen) {
        if (!cached) {
            const p = idb('readonly', s => s.get(KEY)).then(rec => rec ? rec.buffer : null)
                .catch(e => { if (cached === p) cached = undefined; throw e; });
            cached = p;
        }
        return cached.then(buffer => buffer ? self.MephistoPolyglot.bufferLookup(buffer, fen) : null);
    }
    function dropCache() { cached = undefined; }

    function playerBook() { return idb('readonly', s => s.get(PLAYER)); }
    function keepPlayerBook(rec) { return idb('readwrite', s => s.put(rec, PLAYER)); }

    self.MephistoBooks = {playerBook, keepPlayerBook, save, info, remove, probe, dropCache, validate};
})();
