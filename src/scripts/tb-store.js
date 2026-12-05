// The local Syzygy folder as a File System Access handle in IndexedDB; tables are read lazily from
// disk. Chrome may downgrade the handle to 'prompt' per session, and re-granting needs a gesture in a
// window, so the settings page owns it and lookups fall back online meanwhile.
'use strict';

(() => {

const DB_NAME = 'mephisto-tablebases';
const STORE = 'dir';
const KEY = 'active';

function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

function idb(mode, fn) {
    return openDb().then(db => new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const out = fn(tx.objectStore(STORE));
        // A failed commit (disk full) fires only abort; without onabort the buttons hung forever.
        const fail = () => { db.close(); reject(tx.error || new Error('transaction aborted')); };
        tx.oncomplete = () => { db.close(); resolve(out.result); };
        tx.onerror = fail;
        tx.onabort = fail;
    }));
}

async function saveHandle(handle) {
    await idb('readwrite', s => s.put(handle, KEY));
}

async function getHandle() {
    try { return (await idb('readonly', s => s.get(KEY))) || null; } catch { return null; }
}

async function remove() {
    await idb('readwrite', s => s.delete(KEY));
}

// 'granted' | 'prompt' | 'missing' without a gesture. Without queryPermission (a worker) a real read
// probes it. 'denied' reads as 'prompt', since callers treat anything but 'prompt' as usable.
async function permission() {
    const handle = await getHandle();
    if (!handle) return 'missing';
    try {
        if (handle.queryPermission) return (await handle.queryPermission({mode: 'read'})) === 'granted' ? 'granted' : 'prompt';
        await handle.keys().next();
        return 'granted';
    } catch (e) {
        return e && e.name === 'NotAllowedError' ? 'prompt' : 'missing';
    }
}

// {tables, men: {3: n, ...}, names: Set of filenames} -- counts .rtbw like the host's tbinfo
async function inventory() {
    const handle = await getHandle();
    if (!handle) return null;
    const men = {}, names = new Set();
    let tables = 0;
    for await (const entry of handle.values()) {
        if (entry.kind !== 'file') continue;
        names.add(entry.name);
        // Real table names only: macOS '._KQvK.rtbw' twins on exFAT/SMB would double the count.
        if (/^K[KQRBNP]*vK[KQRBNP]*\.rtbw$/.test(entry.name)) {
            const n = entry.name.slice(0, -5).replace('v', '').length;
            men[n] = (men[n] || 0) + 1;
            tables++;
        }
    }
    return {tables, men, names};
}

async function readTable(filename) {
    const handle = await getHandle();
    if (!handle) throw new Error('no tablebase folder chosen');
    const file = await (await handle.getFileHandle(filename)).getFile();
    return file.arrayBuffer();
}

self.MephistoTbStore = {saveHandle, getHandle, remove, permission, inventory, readTable};

})();
