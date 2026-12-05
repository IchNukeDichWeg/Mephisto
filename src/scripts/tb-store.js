// Where the local Syzygy tablebases LIVE: a File System Access directory handle in the
// extension's IndexedDB. The user picks their tablebase folder ONCE (Settings -> Local
// Tablebases); the handle -- not a copy of the gigabytes -- persists, and the worker reads
// table files lazily, straight from disk. Nothing is duplicated into the extension.
//
// Permission: Chrome may downgrade a stored handle to 'prompt' in a new browser session.
// queryPermission is readable anywhere, but REQUESTING needs a user gesture in a window, so
// the settings page owns re-granting; the worker just answers "not usable right now" and the
// lookup falls back online until the user clicks once.
//
// Classic script (importScripts'd by the worker, <script>-tagged by the options shell).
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
        // A failed commit (disk full, I/O error) fires only abort, never error: without onabort
        // Choose folder and Forget would hang forever with the row stale and the connection open.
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

// 'granted' | 'prompt' | 'missing' -- what the worker can do RIGHT NOW without a gesture.
// queryPermission is not guaranteed on handles in a service worker; probing an actual read is
// the fallback signal (NotAllowedError == 'prompt').
async function permission() {
    const handle = await getHandle();
    if (!handle) return 'missing';
    try {
        // queryPermission also answers 'denied' (a refused Re-allow). Every caller reads anything
        // but 'prompt' as usable, so 'denied' is reported as 'prompt': not usable without a gesture,
        // with Choose folder still offered beside Re-allow.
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
        // Only real table names: a folder copied from a Mac onto exFAT/FAT/SMB holds a '._KQvK.rtbw'
        // AppleDouble twin per file, which would double the count and, read as 5-7 men, invent 6- and
        // 7-man tables and the too-large warning. Same rule as the host's tbinfo.
        if (/^K[KQRBNP]*vK[KQRBNP]*\.rtbw$/.test(entry.name)) {
            const n = entry.name.slice(0, -5).replace('v', '').length;
            men[n] = (men[n] || 0) + 1;
            tables++;
        }
    }
    return {tables, men, names};
}

// One table file as an ArrayBuffer, read from disk on demand. Throws if absent/unreadable.
async function readTable(filename) {
    const handle = await getHandle();
    if (!handle) throw new Error('no tablebase folder chosen');
    const file = await (await handle.getFileHandle(filename)).getFile();
    return file.arrayBuffer();
}

self.MephistoTbStore = {saveHandle, getHandle, remove, permission, inventory, readTable};

})();
