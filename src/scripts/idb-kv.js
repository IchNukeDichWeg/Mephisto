// ONE INDEXEDDB OBJECT STORE AS A FUNCTION, for the small stores (books, tablebase folder, update folder, Expert
// Mode's engine, kept reviews): `store(mode, fn)` gives `fn` the object store and answers with the result of the
// request it returns. Opened per call and closed after it: no open connection holds up a "clear site data".
// Loaded before all of them, on the options page and in the service worker.
function idbStore(dbName, storeName, options) {
    return async (mode, fn) => {
        const db = await new Promise((resolve, reject) => {
            const rq = indexedDB.open(dbName, 1);
            rq.onupgradeneeded = () => rq.result.createObjectStore(storeName, options);
            rq.onsuccess = () => resolve(rq.result);
            rq.onerror = () => reject(rq.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(storeName, mode), rq = fn(tx.objectStore(storeName));
                // Settled by the TRANSACTION, not the request: a put can succeed and its commit still abort (a full
                // disk), which fires only abort. Without onabort the buttons waiting for it hung forever.
                tx.oncomplete = () => resolve(rq?.result);
                tx.onerror = tx.onabort = () => reject(tx.error || rq?.error || new Error('transaction aborted'));
            });
        } finally {
            db.close();
        }
    };
}
