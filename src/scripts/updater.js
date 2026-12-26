// Self-update from this project's own GitHub releases. Chrome never updates an unpacked extension, so
// the folder the user picks (showDirectoryPicker, handle kept in IndexedDB) is rewritten in place:
// that keeps the extension id (derived from the folder path), and with it every native-host manifest.
//
// STRICT OPT-IN, and the gate is OURS: install() refuses while the setting or the host grant is
// missing. Measured (Chrome 151, 06.08.2026): an extension page reads any cross-origin URL with no
// grant, so the grant only records intent and covers a build that enforces CORS.
//
// ONLY THE UPDATE ARCHIVE (~7 MB) IS APPLIED. The full one (~12 MB, passes the size cap) is refused on
// its contents: it carries lib/engine.
const MephistoUpdater = (function () {
    const REPO = 'IchNukeDichWeg/Mephisto';
    // The release-download path of ONE repository, and the redirect host (an opaque signed path).
    // <all_urls> already covers both, so Chrome refuses to remove them: the SETTING is the switch.
    const ORIGINS = [
        `https://github.com/${REPO}/releases/download/*`,
        'https://release-assets.githubusercontent.com/*',
    ];
    const DB = 'mephisto-updater', STORE = 'h', KEY = 'root';
    const MAX_ZIP = 64 * 1024 * 1024; // the update archive is ~7 MB
    // Every visible failure carries an MPH-U.. code (registry in i18n.js); `detail` is for the console.
    const fail = (code, vars, detail) => MephistoI18n.fail(code, vars, detail);
    // the progress lines land in Settings' status line, in the panel's language
    const t = (k, d, v) => MephistoI18n.t(k, d, v);
    const parseJson = (bytes) => JSON.parse(new TextDecoder().decode(bytes));

    // The picked folder's handle: IndexedDB clones it; chrome.storage would turn it into `{}`.
    function idb() {
        return new Promise((res, rej) => {
            const r = indexedDB.open(DB, 1);
            r.onupgradeneeded = () => r.result.createObjectStore(STORE);
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
        });
    }
    async function idbDo(mode, fn) {
        const db = await idb();
        try {
            return await new Promise((res, rej) => {
                const r = fn(db.transaction(STORE, mode).objectStore(STORE));
                r.onsuccess = () => res(r.result);
                r.onerror = () => rej(r.error);
            });
        } finally {
            db.close();
        }
    }
    const handleGet = () => idbDo('readonly', s => s.get(KEY));
    const handlePut = (v) => idbDo('readwrite', s => s.put(v, KEY));

    // request/remove need a user gesture: the caller wires them straight to the toggle
    const hasPermission = () => chrome.permissions.contains({origins: ORIGINS});
    const requestPermission = () => chrome.permissions.request({origins: ORIGINS});
    const dropPermission = () => chrome.permissions.remove({origins: ORIGINS});

    // THE SETTING, not the permission (a capability Chrome may refuse to revoke): off means off
    // whatever Chrome kept. In chrome.storage.local so the worker can answer isReady().
    const enabled = () => chrome.storage.local.get('auto_update').then(v => v.auto_update === true);
    const setEnabled = (on) => chrome.storage.local.set({auto_update: on === true});

    async function isReady() {   // a one-click update can be offered
        if (!(await enabled())) return false;
        if (!(await hasPermission())) return false;
        return !!(await handleGet());
    }

    // Verified to be THIS extension before it is ever written to: a mis-picked directory has no undo.
    // The name comes from the RUNNING manifest.
    async function verifyFolder(handle) {
        let manifest;
        try {
            manifest = JSON.parse(await (await handle.getFileHandle('manifest.json')).getFile()
                .then(f => f.text()));
        } catch (e) {
            throw fail('MPH-U01', null, e && e.message);
        }
        const running = chrome.runtime.getManifest(), want = running.name;
        if (manifest.name !== want) {
            throw fail('MPH-U02', null, `holds "${manifest.name || 'something else'}", not ${want}`);
        }
        // The name does not say WHICH COPY (every zip extracts to its own Mephisto-<v>/). The loaded
        // folder holds the running version, or the newer one an update of ours wrote and Chrome has not
        // reloaded yet. A different key is another copy (U19), not another version (U17).
        if (running.key && manifest.key !== running.key) throw fail('MPH-U19', null, 'its manifest key is not the running one');
        if (manifest.version !== running.version) {
            const rec = await chrome.storage.local.get('mephisto_installed_version')
                .then(v => v && v.mephisto_installed_version, () => null);
            if (!(rec && manifest.version === rec && isNewer(rec, running.version))) {
                const vars = {folder: manifest.version || '?', running: running.version};
                throw fail('MPH-U17', vars, `holds v${manifest.version}, the running extension is v${running.version}`);
            }
        }
        await servedHere(handle);
        return manifest;
    }

    // Nor which copy of that version: only the LOADED folder serves a file just written into it at
    // getURL (an unpacked extension reads from disk per request). Removed again either way.
    async function servedHere(handle) {
        const name = `mephisto-folder-probe-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.txt`;
        const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
        try {
            await writeFile(handle, name, new TextEncoder().encode(nonce));
        } catch (e) {
            await removeEntry(handle, name);
            throw fail('MPH-U05', null, `could not write the folder check: ${(e && (e.message || e.name)) || e}`);
        }
        let back = null;
        try {
            const res = await fetch(chrome.runtime.getURL(name), {cache: 'no-store'});
            if (res.ok) back = await res.text();
        } catch { /* not served: another folder */ }
        await removeEntry(handle, name);
        if (back !== nonce) throw fail('MPH-U19', null, 'a file written into it is not served by the running extension');
    }

    async function pickFolder() {
        const handle = await showDirectoryPicker({id: 'mephisto-root', mode: 'readwrite'});
        const manifest = await verifyFolder(handle); // throws BEFORE anything is remembered
        await handlePut(handle);
        return {name: handle.name, version: manifest.version};
    }

    // The write grant does not always survive a restart: re-checked on every use, re-requested (with
    // the user's gesture, so before the download) when asked.
    async function folder({prompt = false} = {}) {
        const handle = await handleGet();
        if (!handle) return null;
        const opts = {mode: 'readwrite'};
        let state = await handle.queryPermission(opts);
        if (state !== 'granted' && prompt) state = await handle.requestPermission(opts);
        return state === 'granted' ? handle : null;
    }

    // The worker's updateCheck: one version compare, one 12h cache (GitHub allows 60 requests/hour/IP).
    function check({force = false} = {}) {
        return new Promise((res, rej) => {
            chrome.runtime.sendMessage({updateCheck: {force}}, (r) => {
                if (chrome.runtime.lastError) return rej(fail('MPH-U06', null, chrome.runtime.lastError.message));
                if (!r || r.error) return rej(fail('MPH-U06', null, r?.error || 'no answer from the extension'));
                res(r);
            });
        });
    }

    // `git archive --format=zip -9` writes methods 0 and 8 and no zip64; anything else is refused.
    function readZip(buf) {
        const dv = new DataView(buf);
        // the end record trails a comment of up to 65535 bytes: scan back for its signature
        let eocd = -1;
        for (let i = buf.byteLength - 22; i >= 0 && i > buf.byteLength - 22 - 65536; i--) {
            if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
        }
        if (eocd < 0) throw fail('MPH-U10', null, 'not a zip file (no end-of-central-directory record)');
        const count = dv.getUint16(eocd + 10, true);
        const cdOff = dv.getUint32(eocd + 16, true);
        if (count === 0xffff || cdOff === 0xffffffff) throw fail('MPH-U10', null, 'zip64 archives are not supported');
        const dec = new TextDecoder();
        const entries = [];
        let p = cdOff;
        for (let i = 0; i < count; i++) {
            if (dv.getUint32(p, true) !== 0x02014b50) throw fail('MPH-U10', null, 'corrupt zip central directory');
            const nameLen = dv.getUint16(p + 28, true);
            entries.push({
                method: dv.getUint16(p + 10, true),
                csize: dv.getUint32(p + 20, true),
                usize: dv.getUint32(p + 24, true),
                lho: dv.getUint32(p + 42, true),
                name: dec.decode(new Uint8Array(buf, p + 46, nameLen)),
            });
            p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
        }
        return entries;
    }

    async function extract(buf, e) {
        const dv = new DataView(buf);
        if (dv.getUint32(e.lho, true) !== 0x04034b50) throw fail('MPH-U10', null, `corrupt local header for ${e.name}`);
        // the LOCAL header's own lengths: its extra field routinely differs from the central one
        const start = e.lho + 30 + dv.getUint16(e.lho + 26, true) + dv.getUint16(e.lho + 28, true);
        const raw = new Uint8Array(buf, start, e.csize);
        if (e.method === 0) return raw;
        if (e.method !== 8) throw fail('MPH-U10', null, `${e.name}: unsupported compression method ${e.method}`);
        const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        const out = new Uint8Array(await new Response(stream).arrayBuffer());
        if (out.byteLength !== e.usize) throw fail('MPH-U10', null, `${e.name}: inflated to the wrong size`);
        return out;
    }

    // Everything is parsed, inflated and checked BEFORE a byte is written: a half-applied update will
    // not load.
    async function readUpdateArchive(buf, version) {
        const prefix = `Mephisto-${version}/`;
        const out = [];
        for (const e of readZip(buf)) {
            if (e.name.endsWith('/')) continue; // directory record; directories are created on demand
            if (!e.name.startsWith(prefix)) throw fail('MPH-U11', null, `unexpected path in the archive: ${e.name}`);
            const path = e.name.slice(prefix.length);
            // untrusted input even from our own release page: refuse the whole archive
            if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) {
                throw fail('MPH-U11', null, `unsafe path in the archive: ${e.name}`);
            }
            out.push({path, bytes: await extract(buf, e)});
        }
        const have = new Set(out.map(f => f.path));
        if (!have.has('manifest.json')) throw fail('MPH-U11', null, 'the archive is missing manifest.json');
        if ([...have].some(p => p.startsWith('lib/engine/'))) {   // the full archive
            throw fail('MPH-U09', null, 'the archive holds lib/engine/, so it is the full one');
        }
        let manifest;
        try {
            manifest = parseJson(out.find(f => f.path === 'manifest.json').bytes);
        } catch {
            throw fail('MPH-U10', null, 'manifest.json in the archive is not valid JSON');
        }
        if (manifest.version !== version) {
            throw fail('MPH-U11', null, `the archive says v${manifest.version} but the release says v${version}`);
        }
        // every script Chrome loads by the manifest: without one of them the extension does not load, or not on a site
        for (const need of [manifest.background?.service_worker, ...(manifest.content_scripts || []).flatMap(c => c.js || [])].filter(Boolean)) {
            if (!have.has(need)) throw fail('MPH-U11', null, `the archive is missing ${need}`);
        }
        return out;
    }

    // THE ENGINE GLUE: the update zip has no lib/engine or lib/ort, so it is safe only over the glue
    // its code was built against. engine-glue.txt (a hash, in both zips) must match; an install from
    // before the file has nothing to compare.
    const GLUE = 'src/offscreen/engine-glue.txt';
    const glueId = (b) => b ? new TextDecoder().decode(b).trim() : '';
    function checkGlue(installedBytes, files) {
        if (!installedBytes) return;
        const want = glueId(installedBytes);
        const got = glueId(files.find(x => x.path === GLUE)?.bytes);
        if (got !== want) throw fail('MPH-U16', null, `the installed engine glue is ${want}, the update was built for ${got || 'none'}`);
    }
    // ...and ON DISK, not only named: updates stamp the id over old glue. Every file GLUE_FILES lists
    // must exist in the folder (probed by handle).
    const GLUE_FILES = 'src/offscreen/engine-glue-files.txt';
    async function checkGlueFiles(dir, files) {
        const f = files.find(x => x.path === GLUE_FILES);
        if (!f) return;
        for (const p of new TextDecoder().decode(f.bytes).split('\n').map(s => s.trim()).filter(Boolean)) {
            const there = await parentAt(dir, p, false).then(([d, name]) => d.getFileHandle(name)).then(() => true, () => false);
            if (!there) throw fail('MPH-U16', null, `the installed folder has no ${p}, which this release's engines need`);
        }
    }

    // No true atomicity (the folder path IS the id), but every step is recoverable: 1. stage a complete
    // copy, 2. back up every file about to be replaced, 3. put in place. Died in 3: Roll Back restores,
    // or Finish completes from staging. Dot-directories, which Chrome ignores.
    const STAGING = '.mephisto-staging';
    const BACKUP = '.mephisto-backup';
    // Written LAST: only it makes a staging "complete" (a cut-short one put a new manifest over old src/).
    const STAGED_MARKER = '.mephisto-staged.json';

    async function dirAt(root, path, create) {
        let d = root;
        for (const part of path.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, {create});
        return d;
    }
    // [the directory holding relPath, its file name]
    async function parentAt(root, relPath, create) {
        const parts = relPath.split('/'), name = parts.pop();
        return [await dirAt(root, parts.join('/'), create), name];
    }
    async function readFileAt(root, relPath) {
        try {
            const [d, name] = await parentAt(root, relPath, false);
            const f = await (await d.getFileHandle(name)).getFile();
            return new Uint8Array(await f.arrayBuffer());
        } catch {
            return null; // absent is a normal answer here, not a failure
        }
    }
    async function removeFileAt(root, relPath) {
        try {
            const [d, name] = await parentAt(root, relPath, false);
            await d.removeEntry(name);
        } catch { /* already gone */ }
    }
    async function removeEntry(root, name) {
        try { await root.removeEntry(name, {recursive: true}); } catch { /* not there */ }
    }

    // DOES THE FOLDER STILL HOLD WHAT A BACKUP OR STAGING WAS MADE FOR? After a full zip extracted by
    // hand they would put old code over new glue. Each is offered only while the folder holds one of
    // its two versions and the same glue id. Older records without `to`/`from`: the glue check only
    // (plus, for a staging, "not older than installed").
    async function installedVersion(dir) {
        try { return parseJson(await readFileAt(dir, 'manifest.json')).version || null; } catch { return null; }
    }
    const vparts = (v) => String(v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
    function isNewer(a, b) {
        const [x, y] = [vparts(a), vparts(b)];
        for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
        return false;
    }
    async function glueMoved(dir, thenId) {
        const now = glueId(await readFileAt(dir, GLUE));
        return now && thenId && now !== thenId ? `the engine glue on disk is now ${now}, not ${thenId}` : null;
    }
    async function backupStale(dir, backup, m) {
        const now = await installedVersion(dir);
        if (now && m.to && now !== m.to && now !== m.version) return `the folder now holds v${now}, not v${m.to}`;
        return glueMoved(dir, glueId(await readFileAt(backup, `${m.version}/${GLUE}`)));
    }
    async function stagingStale(dir, staging, raw) {
        let mk;
        try { mk = parseJson(raw); } catch { return 'the staging marker is not readable'; }
        if (!Array.isArray(mk?.paths)) return 'the staging marker is not readable';   // e.g. 'null'
        const now = await installedVersion(dir);
        if (now && (mk.from ? now !== mk.from && now !== mk.version : isNewer(now, mk.version))) {
            return `the folder now holds v${now}; the staged update was v${mk.version}`;
        }
        return glueMoved(dir, glueId(await readFileAt(staging, GLUE)));
    }

    // One generation, deliberately. `to` is the version being installed over it.
    async function backupCurrent(dir, version, paths, onStatus, to) {
        await removeEntry(dir, BACKUP);
        await dir.getDirectoryHandle(BACKUP, {create: true});
        return extendBackup(dir, {version, to, saved: [], added: [], at: new Date().toISOString()}, paths, to, onStatus);
    }
    // A cut-off update's kept backup, extended to another release's files: a path it does not list was
    // not written since, so the folder still holds the old copy (or none).
    async function extendBackup(dir, m, paths, to, onStatus = () => {}) {
        const backup = await dir.getDirectoryHandle(BACKUP);
        const gen = await backup.getDirectoryHandle(m.version, {create: true});
        const saved = [...m.saved], added = [...(m.added || [])], known = new Set([...saved, ...added]);
        let n = 0;
        for (const p of paths) {
            if (known.has(p)) continue;
            const bytes = await readFileAt(dir, p);
            if (bytes) { await writeFile(gen, p, bytes); saved.push(p); }
            else added.push(p); // a file this update introduces: rolling back has to DELETE it
            if (++n % 40 === 0) onStatus(t('set.upd_backing_up_n', 'Backing up… {n}/{total}', {n, total: paths.length}));
        }
        await writeFile(backup, 'manifest.json', new TextEncoder().encode(
            JSON.stringify({...m, to, saved, added}, null, 2)));
        return {saved: saved.length, added: added.length};
    }

    // Whether Settings offers the button. `locked`: a folder is chosen, but its grant ended with the browser, so
    // nothing in it can be read before a click asks for it again. The button stays then (rollback() asks): a bad
    // update is often noticed after a restart, and Roll Back was gone.
    async function rollbackInfo() {
        const dir = await folder();
        if (!dir) return (await handleGet()) ? {locked: true} : null;
        try {
            const backup = await dir.getDirectoryHandle(BACKUP);
            const raw = await readFileAt(backup, 'manifest.json');
            if (!raw) return null;
            const m = parseJson(raw);
            if (await backupStale(dir, backup, m)) return null;
            return {version: m.version, files: (m.saved || []).length, at: m.at};
        } catch {
            return null;
        }
    }

    // Every file is read back BEFORE the first is written: a half-restore is worse than a failed one.
    async function rollback(onStatus = () => {}) {
        const dir = await folder({prompt: true});
        if (!dir) throw fail('MPH-U05');
        // the probe, not verifyFolder(): a part-updated folder can fail its version check
        await servedHere(dir);
        const backup = await dir.getDirectoryHandle(BACKUP).catch(() => null);
        if (!backup) throw fail('MPH-U12');
        const raw = await readFileAt(backup, 'manifest.json');
        if (!raw) throw fail('MPH-U13', null, 'the backup is missing its manifest');
        let m = null;   // unreadable is incomplete, with a code
        try { m = parseJson(raw); } catch { /* below */ }
        if (typeof m?.version !== 'string') throw fail('MPH-U13', null, 'the backup manifest is not readable');
        const gen = await backup.getDirectoryHandle(m.version).catch(() => null);
        if (!gen) throw fail('MPH-U13', null, `the backup of v${m.version} is missing`);
        const stale = await backupStale(dir, backup, m);
        if (stale) throw fail('MPH-U12', null, stale);

        onStatus(t('set.upd_reading_backup', 'Reading the backup of v{version}…', {version: m.version}));
        const restore = [];
        for (const p of (m.saved || [])) {
            const bytes = await readFileAt(gen, p);
            if (!bytes) throw fail('MPH-U13', null, `the backup is missing ${p} - refusing to half-restore`);
            restore.push({path: p, bytes});
        }
        let n = 0;
        for (const f of restore) {
            await writeFile(dir, f.path, f.bytes).catch(e => { throw stoppedPartWay(e, n); });
            if (++n % 40 === 0 || n === restore.length) onStatus(t('set.upd_restoring', 'Restoring… {n}/{total}', {n, total: restore.length}));
        }
        // files the update ADDED go too, or two builds mix
        for (const p of (m.added || [])) await removeFileAt(dir, p);
        // its staging is no longer an update to finish (Install would put it straight back)
        await removeEntry(dir, STAGING);
        await removeEntry(dir, BACKUP);
        return {version: m.version, files: restore.length, removed: (m.added || []).length};
    }

    // A marked staging left behind: offer to finish it from disk.
    async function pendingInstall() {
        const dir = await handleGet();
        if (!dir) return null;
        try {
            const staging = await dir.getDirectoryHandle(STAGING);
            const raw = await readFileAt(staging, STAGED_MARKER);   // incomplete staging is not finishable
            if (!raw || await stagingStale(dir, staging, raw)) return null;
            return {version: parseJson(raw).version};
        } catch {
            return null;
        }
    }

    // Finish an interrupted put-in-place from the staged (already verified) bytes, all read first.
    async function finishStaged(onStatus = () => {}) {
        const dir = await folder({prompt: true});
        if (!dir) throw fail('MPH-U05');
        await servedHere(dir);   // the Finish button writes too
        const staging = await dir.getDirectoryHandle(STAGING).catch(() => null);
        if (!staging) throw fail('MPH-U14');
        const raw = await readFileAt(staging, STAGED_MARKER);
        if (!raw) throw fail('MPH-U15', null, 'no staging marker');
        // a staging the folder moved past is old code: dropped (checked before unpacking the marker)
        const stale = await stagingStale(dir, staging, raw);
        if (stale) { await removeEntry(dir, STAGING); throw fail('MPH-U14', null, stale); }
        const {version, paths, from: wentOver} = parseJson(raw);

        onStatus(t('set.upd_reading_staged', 'Reading the staged v{version}…', {version}));
        const files = [];
        for (const p of paths) {
            const bytes = await readFileAt(staging, p);
            // unfinishable: dropped, or every Install came back here instead of downloading
            if (!bytes) { await removeEntry(dir, STAGING); throw fail('MPH-U15', null, `the staged update is missing ${p}`); }
            files.push({path: p, bytes});
        }
        // Never overwrite the interrupted install's good backup with a half-updated folder, but only a
        // backup of the version this update went over (the marker's `from`) counts as that one.
        const prev = await readBackupManifest(dir);
        const ours = prev && typeof prev.version === 'string' && Array.isArray(prev.saved)
            && (!wentOver || prev.version === wentOver)
            && !(await backupStale(dir, await dir.getDirectoryHandle(BACKUP), prev));
        let from;
        if (ours) {
            // A backup lacking some paths was an extendBackup cut off (those files are still old);
            // one whose `to` names an older target is retargeted, or Roll Back would vanish.
            const known = new Set([...prev.saved, ...(prev.added || [])]);
            if (wentOver && (prev.to !== version || paths.some(p => !known.has(p)))) await extendBackup(dir, prev, paths, version);
            from = prev.version;
        } else {
            const installed = await verifyFolder(dir);
            await backupCurrent(dir, installed.version, paths, onStatus, version);
            from = installed.version;
        }
        await putInPlace(dir, files, onStatus);
        await removeEntry(dir, STAGING);
        return {installed: version, from, files: files.length, backedUp: paths.length, added: 0, headline: ''};
    }

    // manifest.json goes in last: a new one naming a file not yet on disk stops Chrome loading the
    // extension, and the page that finishes an interrupted update lives inside it.
    function manifestLast(files) {
        return [...files].sort((a, b) => (a.path === 'manifest.json') - (b.path === 'manifest.json'));
    }
    async function putInPlace(dir, files, onStatus) {
        let n = 0;
        for (const f of manifestLast(files)) {
            await writeFile(dir, f.path, f.bytes).catch(e => { throw stoppedPartWay(e, n); });
            if (++n % 40 === 0 || n === files.length) onStatus(t('set.upd_installing', 'Installing… {n}/{total}', {n, total: files.length}));
        }
    }
    async function readBackupManifest(dir) {   // null when none or unreadable
        try { return parseJson(await readFileAt(dir, `${BACKUP}/manifest.json`)); } catch { return null; }
    }

    // A write failing after the first file went in leaves two builds mixed: MPH-U18, marked `partial`.
    function stoppedPartWay(e, written) {
        if (!written || (e && e.partial)) return e;
        const err = fail('MPH-U18', null, (e && (e.message || e.name)) || String(e));
        err.partial = true;
        return err;
    }
    async function writeFile(root, relPath, bytes) {
        const [dir, name] = await parentAt(root, relPath, true);
        const w = await (await dir.getFileHandle(name, {create: true})).createWritable();
        await w.write(bytes);
        await w.close();
    }

    // What this release changes: 4 to 86 of some 390 files, counted over 30 releases, and each one in the list is
    // written three times (staged, backed up, put in place). manifest.json and the glue id stay in it, changed or not: they
    // say what a staging and a backup were made for (stagingStale, backupStale).
    async function changedFiles(dir, files) {
        const out = [];
        for (const f of files) {
            const now = f.path === 'manifest.json' || f.path === GLUE ? null : await readFileAt(dir, f.path);
            if (!now || now.length !== f.bytes.length || now.some((b, i) => b !== f.bytes[i])) out.push(f);
        }
        return out;
    }

    // An INSTALLED manifest "key" pins the id; the published archive has none, so carry it across.
    function carryKey(archiveManifestBytes, installed) {
        const m = parseJson(archiveManifestBytes);
        if (!installed.key || m.key) return null;
        return new TextEncoder().encode(JSON.stringify({key: installed.key, ...m}, null, 2) + '\n');
    }

    // A download that hears nothing for this long is aborted, as in offscreen/model-fetch.js: a half-open
    // connection never settles, and this one holds the update lock. Restarted by the answer and by
    // every chunk, so a slow download is never cut.
    const STALL_MS = 30000;
    async function download(url) {
        const ctl = new AbortController();
        const lost = (e) => fail('MPH-U06', null, ctl.signal.aborted
            ? `the update download heard nothing for ${STALL_MS / 1000} s` : `the update download broke off: ${e?.message || e}`);
        const tooBig = () => fail('MPH-U09', null, 'far too big to be the update archive');
        let timer;
        const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), STALL_MS); };
        arm();
        try {
            const res = await fetch(url, {credentials: 'omit', signal: ctl.signal}).catch(e => { throw lost(e); });
            arm();
            if (!res.ok) throw fail('MPH-U08', {status: res.status});
            if (+res.headers.get('content-length') > MAX_ZIP) throw tooBig();
            const chunks = [], reader = res.body.getReader();
            for (let got = 0;;) {
                const {done, value} = await reader.read().catch(e => { throw lost(e); });
                if (done) break;
                arm();
                if ((got += value.byteLength) > MAX_ZIP) throw tooBig();
                chunks.push(value);
            }
            return await new Blob(chunks).arrayBuffer();
        } finally {
            clearTimeout(timer);
            ctl.abort();   // a refused answer's body is not downloaded to the end; after a full read it does nothing
        }
    }

    // The bytes are the ones the release lists: GitHub's API names the size and the SHA-256 of each asset. An asset
    // from before it did has no digest, and passes.
    async function checkDownload(buf, {size, digest}) {
        if (size > 0 && buf.byteLength !== size) throw fail('MPH-U10', null, `${buf.byteLength} bytes, the release lists ${size}`);
        if (!digest) return console.warn('Mephisto updater: this release lists no digest, so the download is not checked against one');
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
        const got = 'sha256:' + [...hash].map(b => b.toString(16).padStart(2, '0')).join('');
        if (got !== digest) throw fail('MPH-U10', null, `the download is ${got}, the release lists ${digest}`);
    }

    async function install(onStatus = () => {}) {
        if (!(await enabled())) throw fail('MPH-U03');
        if (!(await hasPermission())) throw fail('MPH-U04');
        const dir = await folder({prompt: true});
        if (!dir) throw fail('MPH-U05');
        await servedHere(dir);   // a stored handle on another copy is neither finished nor cleaned
        // AN INTERRUPTED UPDATE IS FINISHED, NEVER STARTED OVER (its mixed folder would replace the
        // good backup), unless the folder has moved past it.
        const staged = await dir.getDirectoryHandle(STAGING).catch(() => null);
        const marker = staged && await readFileAt(staged, STAGED_MARKER);
        if (marker && !(await stagingStale(dir, staged, marker))) return finishStaged(onStatus);
        if (marker) await removeEntry(dir, STAGING);
        const installed = await verifyFolder(dir); // re-checked every run, not only when it was picked

        onStatus(t('set.upd_checking_newer', 'Checking for a newer release…'));
        const rel = await check({force: true});
        if (!rel.latest) throw fail('MPH-U06', null, 'the release lookup answered without a version');
        if (!rel.newer) return {already: true, version: rel.latest};
        // `newer` is against the RUNNING build: an update written but not reloaded only needs loading
        if (!isNewer(rel.latest, installed.version)) return {already: true, version: installed.version, reload: true};
        if (!rel.asset) throw fail('MPH-U07', null, `release v${rel.latest} has no update archive`);

        onStatus(t('set.upd_downloading', 'Downloading v{version}…', {version: rel.latest}));
        const buf = await download(rel.asset);
        await checkDownload(buf, rel);

        onStatus(t('set.upd_reading_archive', 'Reading the archive…'));
        const files = await readUpdateArchive(buf, rel.latest);
        checkGlue(await readFileAt(dir, GLUE), files);
        await checkGlueFiles(dir, files);
        const mf = files.find(f => f.path === 'manifest.json');
        const keyed = carryKey(mf.bytes, installed);
        if (keyed) mf.bytes = keyed;
        const changed = await changedFiles(dir, files);

        // 1. STAGE.
        onStatus(t('set.upd_staging_files', 'Staging {files} files…', {files: changed.length}));
        await removeEntry(dir, STAGING);
        const staging = await dir.getDirectoryHandle(STAGING, {create: true});
        let n = 0;
        for (const f of changed) {
            await writeFile(staging, f.path, f.bytes);
            if (++n % 40 === 0 || n === changed.length) onStatus(t('set.upd_staging', 'Staging… {n}/{total}', {n, total: changed.length}));
        }
        await writeFile(staging, STAGED_MARKER, new TextEncoder().encode(
            JSON.stringify({version: rel.latest, from: installed.version, paths: changed.map(f => f.path)})));

        // 2. BACK UP. A valid backup of the version the folder still names is KEPT (whichever update
        // made it) and extended: after a cut-off run the folder may be half written.
        onStatus(t('set.upd_backing_up', 'Backing up v{version}…', {version: installed.version}));
        const prev = await readBackupManifest(dir);
        const keep = prev && prev.version === installed.version && Array.isArray(prev.saved)
            && !(await backupStale(dir, await dir.getDirectoryHandle(BACKUP), prev));
        const bk = keep
            ? await extendBackup(dir, prev, changed.map(f => f.path), rel.latest)
            : await backupCurrent(dir, installed.version, changed.map(f => f.path), onStatus, rel.latest);

        // 3. PUT IN PLACE, from memory (same bytes as staging, half the I/O).
        await putInPlace(dir, changed, onStatus);
        await removeEntry(dir, STAGING);
        return {installed: rel.latest, from: installed.version, files: changed.length,
                backedUp: bk.saved, added: bk.added, headline: rel.headline || ''};
    }

    // ONE WRITER AT A TIME, across every page of the extension. The buttons guard one page only, and a
    // second page (another options tab, or the panel's "click to install" re-running General) could
    // stage or back up under the first run: a second backupCurrent() replaced the good backup with
    // files the first run had already rewritten. A run that finds the lock held changes nothing.
    // install() calls finishStaged() itself, so only these entry points take the lock.
    const exclusive = (fn) => (...args) => !globalThis.navigator?.locks ? fn(...args)
        : globalThis.navigator.locks.request('mephisto-updater', {ifAvailable: true}, (lock) => {
            if (!lock) throw fail('MPH-U20');
            return fn(...args);
        });

    return {
        hasPermission, requestPermission, dropPermission,
        enabled, setEnabled, isReady,
        // `folder` is null when the write grant lapsed; `savedFolder` says whether one was ever chosen
        pickFolder, folder, savedFolder: handleGet, verifyFolder,
        check, install: exclusive(install), isNewer,
        rollback: exclusive(rollback), rollbackInfo, pendingInstall, finishStaged: exclusive(finishStaged),
        // for the test suite
        _readZip: readZip, _readUpdateArchive: readUpdateArchive,
        _carryKey: carryKey, _checkGlue: checkGlue, _GLUE: GLUE, _vparts: vparts,
        _STAGING: STAGING, _BACKUP: BACKUP, _STAGED_MARKER: STAGED_MARKER,
    };
})();
