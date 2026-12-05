// Self-update from this project's own GitHub releases.
//
// STRICT OPT-IN, and the gate is OURS. Nothing here runs until the Updates section is switched on,
// which is also when the extension asks Chrome for the two release hosts (no prompt shows: <all_urls>
// already covers them, audit 3.1.333 SMALLSCRIPTS-3). install() refuses outright
// while that grant is missing, and the buttons stay disabled -- that check is the enforcement.
//
// MEASURED, because the obvious assumption is wrong: in Chrome 151 an extension PAGE can fetch and
// read any cross-origin URL with no host permission at all. A control fetch of example.com and a
// full 5,884,500-byte read of a real release asset both succeeded from the options page with
// nothing granted (headless Chrome 151.0.7922.72, macOS, 2026-08-06). So the permission is not what
// makes the download possible. It is kept anyway, for two reasons that are worth the four lines:
// it records that the extension may reach the release hosts (<all_urls> in host_permissions, which
// chrome://extensions lists; a required grant, so the toggle cannot revoke it), and it keeps working
// on any build that DOES enforce CORS here. What it is not is a substitute for the hasPermission()
// check below.
//
// WHY THIS IS NEEDED AT ALL. Chrome never auto-updates an unpacked extension -- `update_url` is
// ignored for anything loaded through Developer mode. The only route left is to rewrite the
// extension's own folder on disk and call chrome.runtime.reload(). Nothing can hand an extension a
// writable filesystem path except the user, through showDirectoryPicker(), so the folder is picked
// once and the handle kept in IndexedDB.
//
// THE EXTENSION ID SURVIVES, which is the point. An unpacked extension's id comes from the absolute
// path of its folder (or from manifest "key" where one is set) -- never from its contents. Writing
// in place keeps the id, so every native-messaging manifest naming it keeps working. Re-installing
// from a fresh zip into a new folder is what breaks that, and is what this exists to avoid.
//
// ONLY THE UPDATE ARCHIVE IS EVER APPLIED. mephisto-<v>-update.zip is about seven megabytes. The full
// one is refused: it carries lib/engine, which an update must not touch. Since the slim split it is
// ~12 MB, so it passes the size checks and is caught on its contents (audit 3.1.330 SYSB-4); the
// Content-Length check is only a cap on whatever else might be attached under the update's name.
const MephistoUpdater = (function () {
    const REPO = 'IchNukeDichWeg/Mephisto';
    // Deliberately narrow: the release-download path of ONE repository, not github.com. The second
    // host is where every asset download is redirected to, and its path is an opaque signed blob, so
    // that one cannot be narrowed at all. There is no optional_host_permissions entry for them any
    // more: host_permissions holds <all_urls>, which already covers both, and Chrome dropped the
    // optional ones as redundant with a warning on every load. Measured in Chrome 152 with and without
    // the entry, identical: contains and request answer true at once, remove is refused ("You cannot
    // remove required permissions"). That refusal is why the SETTING is the switch below, not this.
    const ORIGINS = [
        `https://github.com/${REPO}/releases/download/*`,
        'https://release-assets.githubusercontent.com/*',
    ];
    const DB = 'mephisto-updater', STORE = 'h', KEY = 'root';
    const MAX_ZIP = 64 * 1024 * 1024; // the update archive is ~7 MB
    // Every failure the user can see carries an MPH-U.. code (the registry is in i18n/i18n.js, which
    // the worker and the options page both load). What the user is shown is the translated message;
    // the file name or status that explains it rides along as `detail`, for the console only.
    const fail = (code, vars, detail) => MephistoI18n.fail(code, vars, detail);
    const parseJson = (bytes) => JSON.parse(new TextDecoder().decode(bytes));

    // --- the picked folder, remembered ----------------------------------------------------------
    // A FileSystemDirectoryHandle is structured-cloneable, so IndexedDB can hold it across restarts.
    // chrome.storage cannot: it JSON-serializes, which turns a handle into `{}`.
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
    const handleDel = () => idbDo('readwrite', s => s.delete(KEY));

    // --- permission -----------------------------------------------------------------------------
    // Both calls need a user gesture, which is why the caller wires them straight to the toggle
    // rather than doing anything clever first.
    const hasPermission = () => chrome.permissions.contains({origins: ORIGINS});
    const requestPermission = () => chrome.permissions.request({origins: ORIGINS});
    const dropPermission = () => chrome.permissions.remove({origins: ORIGINS});

    // --- the on/off setting -----------------------------------------------------------------------
    // The Chrome permission is a CAPABILITY, not the setting. Treating it as the setting meant the
    // switch could not be turned off: chrome.permissions.remove answers false whenever Chrome
    // decides not to revoke -- granting a path-scoped pattern can widen it to the whole origin, and
    // the narrower pattern then does not match anything removable -- so hasPermission() stayed true
    // and the checkbox sprang straight back on. The user's intent has to be recorded separately and
    // has to win. Off means off whatever Chrome kept.
    //
    // chrome.storage.local, not localStorage: the service worker reads it to answer isReady().
    const enabled = () => chrome.storage.local.get('auto_update').then(v => v.auto_update === true);
    const setEnabled = (on) => chrome.storage.local.set({auto_update: on === true});

    // Everything that has to be true before a one-click update can be offered.
    async function isReady() {
        if (!(await enabled())) return false;
        if (!(await hasPermission())) return false;
        return !!(await handleGet());
    }

    // --- the folder -----------------------------------------------------------------------------
    // Verified to be THIS extension before it is ever written to. A mis-picked directory would
    // otherwise get a few hundred files sprayed into it, and there is no undo for that. The name
    // comes from the RUNNING manifest, so the check cannot drift from whatever this build calls
    // itself -- the fork and the local tree share it by construction.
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
        // THE NAME SAYS MEPHISTO, NOT WHICH COPY (audit 3.1.331 UPDATER-1). Every release zip extracts to
        // its own Mephisto-<v>/, so a picker reopened in Downloads offered an older copy that passed the
        // name check: it was updated, the real folder was reloaded unchanged, and the panel stopped
        // offering the release because mephisto_installed_version already named it. The loaded folder
        // holds the running version, or the one an update of ours wrote and Chrome has not reloaded yet
        // (recorded, and newer than what runs: an older record is from before an update by hand). A
        // key, where the running manifest has one, pins the id and must be the same.
        // A different key is another copy, not another version: U19 says that; U17 would name the same
        // version twice when the versions match (audit 3.1.333 LOCALEEN-14).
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

    // ...AND NOT WHICH COPY OF THAT VERSION EITHER (audit 3.1.332 UPDATER-1). Two extractions of one
    // release, or the stale copy the 3.1.331 bug had already updated next to a hand-installed real
    // folder, carry the same name, version and key. Install then wrote that copy, the record named the
    // new version, and every later press answered "already in the folder" and reloaded the unchanged
    // real one. Only the folder Chrome loaded serves its files at chrome-extension://<id>/, read from
    // disk per request for an unpacked extension, so a file written into the picked folder comes back
    // under getURL only when that IS the loaded folder. Not a dot-name, and removed again either way.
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
        } catch (e) { /* not served: another folder */ }
        await removeEntry(handle, name);
        if (back !== nonce) throw fail('MPH-U19', null, 'a file written into it is not served by the running extension');
    }

    async function pickFolder() {
        const handle = await showDirectoryPicker({id: 'mephisto-root', mode: 'readwrite'});
        const manifest = await verifyFolder(handle); // throws BEFORE anything is remembered
        await handlePut(handle);
        return {name: handle.name, version: manifest.version};
    }

    // A handle survives a browser restart; its write grant does not always come back with it. So the
    // grant is re-checked on every use and re-requested when asked for -- and that request needs a
    // user gesture, which is why install() does it before the download rather than after.
    async function folder({prompt = false} = {}) {
        const handle = await handleGet();
        if (!handle) return null;
        const opts = {mode: 'readwrite'};
        let state = await handle.queryPermission(opts);
        if (state !== 'granted' && prompt) state = await handle.requestPermission(opts);
        return state === 'granted' ? handle : null;
    }

    // --- release lookup -------------------------------------------------------------------------
    // Goes through the service worker's updateCheck rather than fetching here: that one already
    // owns the version compare and a 12h cache, and the unauthenticated GitHub API allows 60
    // requests/hour/IP. One implementation, one cache.
    function check({force = false} = {}) {
        return new Promise((res, rej) => {
            chrome.runtime.sendMessage({updateCheck: {force}}, (r) => {
                if (chrome.runtime.lastError) return rej(fail('MPH-U06', null, chrome.runtime.lastError.message));
                if (!r || r.error) return rej(fail('MPH-U06', null, r?.error || 'no answer from the extension'));
                res(r);
            });
        });
    }

    // --- zip ------------------------------------------------------------------------------------
    // `git archive --format=zip -9` writes exactly two storage methods -- 0 (stored, for whatever
    // did not compress) and 8 (deflate) -- and no zip64 records, because the update archive is about
    // seven megabytes with a few hundred entries. Anything else is refused rather than guessed at.
    function readZip(buf) {
        const dv = new DataView(buf);
        // The end-of-central-directory record is found by scanning BACK for its signature: it ends
        // with a variable-length comment, so it sits at no fixed offset. The comment is capped at
        // 65535 bytes, which bounds the scan.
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
        // The data offset has to come from the LOCAL header's own name/extra lengths. They are
        // routinely not the central directory's -- writers put different extra fields in each -- and
        // reusing the central values silently reads from the wrong offset.
        const start = e.lho + 30 + dv.getUint16(e.lho + 26, true) + dv.getUint16(e.lho + 28, true);
        const raw = new Uint8Array(buf, start, e.csize);
        if (e.method === 0) return raw;
        if (e.method !== 8) throw fail('MPH-U10', null, `${e.name}: unsupported compression method ${e.method}`);
        const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        const out = new Uint8Array(await new Response(stream).arrayBuffer());
        if (out.byteLength !== e.usize) throw fail('MPH-U10', null, `${e.name}: inflated to the wrong size`);
        return out;
    }

    // Everything is parsed, inflated and checked BEFORE a single byte is written. A half-applied
    // update is an extension that will not load, and the recovery for that is the full download --
    // so a bad archive has to fail while the folder is still untouched.
    async function readUpdateArchive(buf, version) {
        const prefix = `Mephisto-${version}/`;
        const out = [];
        for (const e of readZip(buf)) {
            if (e.name.endsWith('/')) continue; // directory record; directories are created on demand
            if (!e.name.startsWith(prefix)) throw fail('MPH-U11', null, `unexpected path in the archive: ${e.name}`);
            const path = e.name.slice(prefix.length);
            // An archive is untrusted input even from our own release page. getDirectoryHandle('..')
            // does reject on its own, but a backslash or a leading slash is not covered by that, and
            // the right answer to any of them is to refuse the whole archive rather than skip a file.
            if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) {
                throw fail('MPH-U11', null, `unsafe path in the archive: ${e.name}`);
            }
            out.push({path, bytes: await extract(buf, e)});
        }
        const have = new Set(out.map(f => f.path));
        for (const need of ['manifest.json', 'src/popup/popup.js', 'src/scripts/content-script.js', 'lib/chess.js']) {
            if (!have.has(need)) throw fail('MPH-U11', null, `the archive is missing ${need}`);
        }
        // The full archive (the slim one, ~12 MB, passes both size checks) would write lib/engine.
        // Refuse it by the one directory that tells the two apart.
        if ([...have].some(p => p.startsWith('lib/engine/'))) {
            throw fail('MPH-U09', null, 'the archive holds lib/engine/, so it is the full one');
        }
        let manifest;
        try {
            manifest = parseJson(out.find(f => f.path === 'manifest.json').bytes);
        } catch (e) {
            throw fail('MPH-U10', null, 'manifest.json in the archive is not valid JSON');
        }
        if (manifest.version !== version) {
            throw fail('MPH-U11', null, `the archive says v${manifest.version} but the release says v${version}`);
        }
        return out;
    }

    // THE ENGINE GLUE AN UPDATE NEEDS (audit 3.1.329 NATIVE-3). The update zip leaves lib/engine and
    // lib/ort out, so it is only safe over an install that already has the glue its code was built
    // against. The release script checked that only against the PREVIOUS release, so an install that
    // skipped a glue-changing release got new code on old glue, which fails like missing glue
    // (MPH-N04). engine-glue.txt names the glue (a hash the release script recomputes from the tree)
    // and ships in both zips, so a mismatch is refused here, before anything is staged, however many
    // releases apart the two are. An install from before the file has nothing to compare: let through,
    // as every update was before.
    const GLUE = 'src/offscreen/engine-glue.txt';
    const glueId = (b) => b ? new TextDecoder().decode(b).trim() : '';
    function checkGlue(installedBytes, files) {
        if (!installedBytes) return;
        const want = glueId(installedBytes);
        const got = glueId(files.find(x => x.path === GLUE)?.bytes);
        if (got !== want) throw fail('MPH-U16', null, `the installed engine glue is ${want}, the update was built for ${got || 'none'}`);
    }
    // THE GLUE HAS TO BE ON DISK, NOT ONLY NAMED THERE (audit 3.1.330 NATIVEB-2). engine-glue.txt is
    // written by the same update zip that cannot carry the glue, so an install that started from a
    // full zip older than a glue change and has only updated in place since had the new id stamped
    // over its old glue, and the id check above waved every later update through. The archive also
    // lists the glue files (GLUE_FILES, held equal to the tree by the release script), and each one
    // must exist in the folder, id or no id. Probed by handle, not read. An archive from before the
    // list has nothing to probe.
    const GLUE_FILES = 'src/offscreen/engine-glue-files.txt';
    async function checkGlueFiles(dir, files) {
        const f = files.find(x => x.path === GLUE_FILES);
        if (!f) return;
        for (const p of new TextDecoder().decode(f.bytes).split('\n').map(s => s.trim()).filter(Boolean)) {
            const there = await parentAt(dir, p, false).then(([d, name]) => d.getFileHandle(name)).then(() => true, () => false);
            if (!there) throw fail('MPH-U16', null, `the installed folder has no ${p}, which this release's engines need`);
        }
    }

    // --- staged, recoverable install --------------------------------------------------------------
    // TRUE ATOMICITY IS NOT AVAILABLE, and it is worth being plain about why: the extension id comes
    // from its folder path, so the folder cannot be swapped out from under itself the way a normal
    // installer would. What IS available is making every step recoverable:
    //
    //   1. every file is written to .mephisto-staging first, so a complete copy of the new version
    //      exists on disk before anything is overwritten
    //   2. every file about to be replaced is copied to .mephisto-backup/<version>, with a manifest
    //   3. only then are the files put in place
    //
    // Die during 3 and the backup is complete, so Roll back restores the old version; the staged
    // copy is also intact, so finishing needs no second download. Dot-directories, which Chrome
    // ignores when it loads an unpacked extension.
    const STAGING = '.mephisto-staging';
    const BACKUP = '.mephisto-backup';
    // WRITTEN LAST, AFTER EVERY STAGED FILE. It is what makes the staging folder mean "a complete copy
    // of the new version": the archive is in git-archive order (lib/, then manifest.json, then res/,
    // then src/), so a staging cut short after the manifest still looked finishable, and "finish" put
    // a new manifest and lib over the OLD src/ -- or named a file that was not there, which Chrome
    // refuses to load at all. No marker, no finish: download it again.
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
        } catch (e) {
            return null; // absent is a normal answer here, not a failure
        }
    }
    async function removeFileAt(root, relPath) {
        try {
            const [d, name] = await parentAt(root, relPath, false);
            await d.removeEntry(name);
        } catch (e) { /* already gone */ }
    }
    async function removeEntry(root, name) {
        try { await root.removeEntry(name, {recursive: true}); } catch (e) { /* not there */ }
    }

    // DOES THE FOLDER STILL HOLD WHAT A BACKUP OR A STAGING WAS MADE FOR? (audit 3.1.330 SYSB-1) Both
    // only ever touch the code; lib/engine and lib/ort stay as they are. MPH-U16 sends users to extract
    // the full zip by hand, which leaves .mephisto-backup and .mephisto-staging behind, and a later
    // Roll Back or Finish then wrote old code over the new engine glue (the U16 mismatch run the other
    // way) and put an old engine-glue.txt back, so every later update was refused. So each one is
    // offered only while the folder holds one of its two versions (the old manifest stays until the
    // very last write, so an interrupted put-in-place still counts) and the same glue id as its files.
    // A backup or marker from before `to`/`from` were recorded has the glue check only, plus, for a
    // staging, "not older than what is installed".
    async function installedVersion(dir) {
        try { return parseJson(await readFileAt(dir, 'manifest.json')).version || null; } catch (e) { return null; }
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
        try { mk = parseJson(raw); } catch (e) { return 'the staging marker is not readable'; }
        // valid JSON that is not a marker ('null', a list with no paths) read `mk.from` off null or
        // could never be finished: unreadable too (audit 3.1.330 follow-up L29)
        if (!Array.isArray(mk?.paths)) return 'the staging marker is not readable';
        const now = await installedVersion(dir);
        if (now && (mk.from ? now !== mk.from && now !== mk.version : isNewer(now, mk.version))) {
            return `the folder now holds v${now}; the staged update was v${mk.version}`;
        }
        return glueMoved(dir, glueId(await readFileAt(staging, GLUE)));
    }

    // One generation, deliberately. Two would double the disk for a case nobody has ever wanted:
    // what you want back is the version that was working ten minutes ago, not four versions ago.
    // `to` is the version being installed over it (SYSB-1 above).
    async function backupCurrent(dir, version, paths, onStatus, to) {
        await removeEntry(dir, BACKUP);
        const backup = await dir.getDirectoryHandle(BACKUP, {create: true});
        const gen = await backup.getDirectoryHandle(version, {create: true});
        const saved = [], added = [];
        let n = 0;
        for (const p of paths) {
            const bytes = await readFileAt(dir, p);
            if (bytes) { await writeFile(gen, p, bytes); saved.push(p); }
            else added.push(p); // a file this update introduces: rolling back has to DELETE it
            if (++n % 40 === 0) onStatus(`Backing up… ${n}/${paths.length}`);
        }
        await writeFile(backup, 'manifest.json', new TextEncoder().encode(
            JSON.stringify({version, to, saved, added, at: new Date().toISOString()}, null, 2)));
        return {saved: saved.length, added: added.length};
    }
    // The kept backup of an update that was cut off, made to cover another release's files (audit
    // 3.1.331 UPDATER-3). A path the backup does not list was not in any update that wrote here since
    // it was taken, so the folder still holds the old version's copy (or none) and is safe to add.
    async function extendBackup(dir, m, paths, to) {
        const backup = await dir.getDirectoryHandle(BACKUP);
        const gen = await backup.getDirectoryHandle(m.version, {create: true});
        const saved = [...m.saved], added = [...(m.added || [])], known = new Set([...saved, ...added]);
        for (const p of paths) {
            if (known.has(p)) continue;
            const bytes = await readFileAt(dir, p);
            if (bytes) { await writeFile(gen, p, bytes); saved.push(p); }
            else added.push(p);
        }
        await writeFile(backup, 'manifest.json', new TextEncoder().encode(
            JSON.stringify({...m, to, saved, added}, null, 2)));
        return {saved: saved.length, added: added.length};
    }

    // What Settings needs to decide whether to offer the button at all.
    async function rollbackInfo() {
        const dir = await handleGet();
        if (!dir) return null;
        try {
            const backup = await dir.getDirectoryHandle(BACKUP);
            const raw = await readFileAt(backup, 'manifest.json');
            if (!raw) return null;
            const m = parseJson(raw);
            if (await backupStale(dir, backup, m)) return null;   // SYSB-1: not for what is installed now
            return {version: m.version, files: (m.saved || []).length, at: m.at};
        } catch (e) {
            return null;
        }
    }

    // Every file is read back and checked BEFORE the first one is written, for the same reason the
    // archive is: a half-restore is worse than a failed one, and it is the state nobody can recover
    // from by hand.
    async function rollback(onStatus = () => {}) {
        const dir = await folder({prompt: true});
        if (!dir) throw fail('MPH-U05');
        // Roll Back writes too: into a copy Chrome does not run it restored that copy, reported
        // success and recorded the old version against the unchanged running one. The probe only, not
        // verifyFolder(): a folder an update stopped part-way in can fail its version check and still
        // be the one to roll back (audit 3.1.335 UPDATER-1).
        await servedHere(dir);
        const backup = await dir.getDirectoryHandle(BACKUP).catch(() => null);
        if (!backup) throw fail('MPH-U12');
        const raw = await readFileAt(backup, 'manifest.json');
        if (!raw) throw fail('MPH-U13', null, 'the backup is missing its manifest');
        // A manifest cut off mid-write threw a bare SyntaxError here, and one that parsed to null a
        // TypeError: neither carried a code. Unreadable is incomplete, and nothing is touched
        // (audit 3.1.330 follow-up L47, the rollback twin of L29).
        let m = null;
        try { m = parseJson(raw); } catch (e) { /* below */ }
        if (typeof m?.version !== 'string') throw fail('MPH-U13', null, 'the backup manifest is not readable');
        const gen = await backup.getDirectoryHandle(m.version).catch(() => null);
        if (!gen) throw fail('MPH-U13', null, `the backup of v${m.version} is missing`);
        const stale = await backupStale(dir, backup, m);   // SYSB-1: nothing here applies any more
        if (stale) throw fail('MPH-U12', null, stale);

        onStatus(`Reading the backup of v${m.version}…`);
        const restore = [];
        for (const p of (m.saved || [])) {
            const bytes = await readFileAt(gen, p);
            if (!bytes) throw fail('MPH-U13', null, `the backup is missing ${p} - refusing to half-restore`);
            restore.push({path: p, bytes});
        }
        let n = 0;
        for (const f of restore) {
            await writeFile(dir, f.path, f.bytes).catch(e => { throw stoppedPartWay(e, n); });
            if (++n % 40 === 0 || n === restore.length) onStatus(`Restoring… ${n}/${restore.length}`);
        }
        // Files the update ADDED have no earlier version. Leaving them behind would mix two builds,
        // which is the failure mode that made a deleted declaration invisible once before.
        for (const p of (m.added || [])) await removeFileAt(dir, p);
        // A staging left by the interrupted update being rolled back is not an update to finish any
        // more: kept, Settings went on calling it interrupted and the next Install put it straight
        // back, the build just rolled back, without looking for a newer release (audit 3.1.331 UPDATER-2).
        await removeEntry(dir, STAGING);
        await removeEntry(dir, BACKUP);
        return {version: m.version, files: restore.length, removed: (m.added || []).length};
    }

    // A staging directory left behind means the move step did not finish. Say so, and offer to
    // finish it from disk rather than making someone download the archive again.
    async function pendingInstall() {
        const dir = await handleGet();
        if (!dir) return null;
        try {
            const staging = await dir.getDirectoryHandle(STAGING);
            const raw = await readFileAt(staging, STAGED_MARKER);   // incomplete staging is not finishable
            if (!raw || await stagingStale(dir, staging, raw)) return null;   // SYSB-1
            return {version: parseJson(raw).version};
        } catch (e) {
            return null;
        }
    }

    // Finish an install whose move step was interrupted. The bytes are already on disk and already
    // verified -- they went through readUpdateArchive before they were staged -- so this is a copy,
    // not a second download. Read entirely into memory first, same as everywhere else: a partial
    // finish would be a third state nobody can reason about.
    async function finishStaged(onStatus = () => {}) {
        const dir = await folder({prompt: true});
        if (!dir) throw fail('MPH-U05');
        await servedHere(dir);   // the Finish button writes too (audit 3.1.332 UPDATER-1)
        const staging = await dir.getDirectoryHandle(STAGING).catch(() => null);
        if (!staging) throw fail('MPH-U14');
        const raw = await readFileAt(staging, STAGED_MARKER);
        if (!raw) throw fail('MPH-U15', null, 'no staging marker');
        // SYSB-1: a staging the folder has moved past is not an interrupted update any more, it is
        // old code. Dropped, so the next Install starts clean. Checked BEFORE the marker is unpacked:
        // a corrupt marker threw an uncoded SyntaxError here, and stagingStale already answers it
        // (audit 3.1.330 follow-up L29).
        const stale = await stagingStale(dir, staging, raw);
        if (stale) { await removeEntry(dir, STAGING); throw fail('MPH-U14', null, stale); }
        const {version, paths} = JSON.parse(new TextDecoder().decode(raw));

        onStatus(`Reading the staged v${version}…`);
        const files = [];
        for (const p of paths) {
            const bytes = await readFileAt(staging, p);
            // A marked staging that lost a file (deleted, quarantined, a sync placeholder) can never
            // be finished, and while its marker stands every Install came back here and repeated
            // this error, so "download it again" never downloaded (audit 3.1.330 SYSB-2). Drop it
            // first: the next Install then really downloads.
            if (!bytes) { await removeEntry(dir, STAGING); throw fail('MPH-U15', null, `the staged update is missing ${p}`); }
            files.push({path: p, bytes});
        }
        // An interrupted install already took a backup. Only take one if it did not get that far,
        // and never overwrite a good backup with a half-updated folder -- that would destroy the
        // only copy of the version being restored to.
        // ...BUT ONLY A BACKUP OF THE VERSION THIS UPDATE WENT OVER (audit 3.1.337 UPDATER-1). A good
        // install keeps its backup, so v0 -> v1 left {version v0, to v1}, and that passes backupStale
        // on a v1 folder. An install of v2 cut off before its own backup replaced it came back here,
        // kept the v0 one and wrote v2 over v1 with no copy of v1: "over vundefined", no Roll Back,
        // and a second cut-off offered v0 over a v1/v2 mix. Same test install() uses: the marker's
        // `from`. A marker from before `from` existed keeps the old any-valid-backup rule.
        const wentOver = parseJson(raw).from;
        let prev = null;
        try { prev = parseJson(await readFileAt(dir, `${BACKUP}/manifest.json`)); } catch (e) { /* none */ }
        const ours = prev && typeof prev.version === 'string' && Array.isArray(prev.saved)
            && (!wentOver || prev.version === wentOver)
            && !(await backupStale(dir, await dir.getDirectoryHandle(BACKUP), prev));
        let from;
        if (ours) {
            // install() writes nothing before its backup covers every path, so a backup of `from`
            // that lacks some was an extendBackup cut off before its manifest: those files are
            // still the old version's and are added now.
            // ...and one whose `to` names an older target gets this one: kept as it was, backupStale
            // read it as stale once the folder held this version and Roll Back disappeared.
            const known = new Set([...prev.saved, ...(prev.added || [])]);
            if (wentOver && (prev.to !== version || paths.some(p => !known.has(p)))) await extendBackup(dir, prev, paths, version);
            from = prev.version;
        } else {
            const installed = await verifyFolder(dir);
            await backupCurrent(dir, installed.version, paths, onStatus, version);
            from = installed.version;
        }
        let n = 0;
        for (const f of manifestLast(files)) {
            await writeFile(dir, f.path, f.bytes).catch(e => { throw stoppedPartWay(e, n); });
            if (++n % 40 === 0 || n === files.length) onStatus(`Installing… ${n}/${files.length}`);
        }
        await removeEntry(dir, STAGING);
        // `from` is the backup's version, read before the writes: asked afterwards, a backup whose
        // `to` is not the version just written already counts as stale.
        return {installed: version, from, files: files.length, backedUp: paths.length, added: 0, headline: ''};
    }

    // manifest.json goes in last: a new one naming a file not yet on disk stops Chrome loading the
    // extension, and the page that finishes an interrupted update lives inside it.
    function manifestLast(files) {
        return [...files].sort((a, b) => (a.path === 'manifest.json') - (b.path === 'manifest.json'));
    }

    // --- writing --------------------------------------------------------------------------------
    // A WRITE THAT FAILS PART-WAY THROUGH PUTTING FILES IN PLACE (audit 3.1.331 UPDATER-6) leaves the
    // folder holding parts of two builds, which the extension loads at its next start. Settings said
    // "nothing was changed" for every uncoded error, the browser's write failures included. Once a
    // file has gone in it is MPH-U18, marked `partial`; before the first one the folder is as it was.
    function stoppedPartWay(e, written) {
        if (!written || (e && e.partial)) return e;
        const err = fail('MPH-U18', null, (e && (e.message || e.name)) || String(e));
        err.partial = true;
        return err;
    }
    async function writeFile(root, relPath, bytes) {
        const parts = relPath.split('/');
        const name = parts.pop();
        let dir = root;
        for (const part of parts) dir = await dir.getDirectoryHandle(part, {create: true});
        const w = await (await dir.getFileHandle(name, {create: true})).createWritable();
        await w.write(bytes);
        await w.close();
    }

    // A "key" in the INSTALLED manifest pins the extension id. The published archive carries none --
    // the fork ships without one -- so applying it verbatim would drop the key and change the id,
    // taking every native-messaging registration with it. Carry the installed one across.
    function carryKey(archiveManifestBytes, installed) {
        const m = parseJson(archiveManifestBytes);
        if (!installed.key || m.key) return null;
        return new TextEncoder().encode(JSON.stringify({key: installed.key, ...m}, null, 2) + '\n');
    }

    // --- the whole thing ------------------------------------------------------------------------
    async function install(onStatus = () => {}) {
        if (!(await enabled())) throw fail('MPH-U03');
        if (!(await hasPermission())) throw fail('MPH-U04');
        const dir = await folder({prompt: true});
        if (!dir) throw fail('MPH-U05');
        // A stored handle on another copy is neither finished nor cleaned (audit 3.1.332 UPDATER-1).
        await servedHere(dir);
        // AN INTERRUPTED UPDATE IS FINISHED, NEVER STARTED OVER. If the last run died while putting
        // files in place, this folder is a mix of two versions and its manifest may already be the
        // new one. Starting again from here read that manifest as "installed", deleted the good
        // backup and replaced it with a backup of the mixed folder, so Roll back restored a broken
        // build. A fully staged update is completed from its staging copy instead, which keeps the
        // existing backup.
        // ...unless the folder has moved past it (SYSB-1): then it is old code, dropped, and this is a
        // normal install.
        const staged = await dir.getDirectoryHandle(STAGING).catch(() => null);
        const marker = staged && await readFileAt(staged, STAGED_MARKER);
        if (marker && !(await stagingStale(dir, staged, marker))) return finishStaged(onStatus);
        if (marker) await removeEntry(dir, STAGING);
        const installed = await verifyFolder(dir); // re-checked every run, not only when it was picked

        onStatus('Checking for a newer release…');
        const rel = await check({force: true});
        if (!rel.latest) throw fail('MPH-U06', null, 'the release lookup answered without a version');
        if (!rel.newer) return {already: true, version: rel.latest};
        // `newer` is against the RUNNING build. An update of ours written but not yet reloaded (the
        // page closed inside the reload delay, a second profile on the same folder) was applied again
        // over itself, and its backup of the old version was replaced by one of the new: Roll Back
        // offered a no-op. The folder already has it; it only needs loading (audit 3.1.331 UPDATER-4).
        if (!isNewer(rel.latest, installed.version)) return {already: true, version: installed.version, reload: true};
        if (!rel.asset) throw fail('MPH-U07', null, `release v${rel.latest} has no update archive`);

        onStatus(`Downloading v${rel.latest}…`);
        const res = await fetch(rel.asset, {credentials: 'omit'});
        if (!res.ok) throw fail('MPH-U08', {status: res.status});
        // Checked before buffering, so an oversized asset costs one header rather than its download.
        if (+res.headers.get('content-length') > MAX_ZIP) throw fail('MPH-U09', null, 'far too big to be the update archive');
        const buf = await res.arrayBuffer();
        if (buf.byteLength > MAX_ZIP) throw fail('MPH-U09', null, 'far too big to be the update archive');

        onStatus('Reading the archive…');
        const files = await readUpdateArchive(buf, rel.latest);
        checkGlue(await readFileAt(dir, GLUE), files);
        await checkGlueFiles(dir, files);
        const mf = files.find(f => f.path === 'manifest.json');
        const keyed = carryKey(mf.bytes, installed);
        if (keyed) mf.bytes = keyed;

        // 1. STAGE. A complete copy of the new version lands on disk before anything is overwritten.
        onStatus(`Staging ${files.length} files…`);
        await removeEntry(dir, STAGING);
        const staging = await dir.getDirectoryHandle(STAGING, {create: true});
        let n = 0;
        for (const f of files) {
            await writeFile(staging, f.path, f.bytes);
            if (++n % 40 === 0 || n === files.length) onStatus(`Staging… ${n}/${files.length}`);
        }
        await writeFile(staging, STAGED_MARKER, new TextEncoder().encode(
            JSON.stringify({version: rel.latest, from: installed.version, paths: files.map(f => f.path)})));

        // 2. BACK UP what is about to be replaced, so this is undoable.
        // ONCE PER UPDATE (SYSB-2). That re-download follows a run of this same update that was cut
        // off: its backup is the good copy of the old version, while the folder may already be half
        // written by it. Backing that up again would replace the only copy Roll Back has.
        onStatus(`Backing up v${installed.version}…`);
        // ...WHATEVER RELEASE IT WAS FOR (audit 3.1.331 UPDATER-3). Reused only when it was also for
        // the same release, so a newer release out before the re-download backed up the half-written
        // folder as the old version and Roll Back restored a mix. A backup of the version the folder
        // still names is kept whichever update made it, and extended by the files this one adds.
        let prev = null;
        try { prev = parseJson(await readFileAt(dir, `${BACKUP}/manifest.json`)); } catch (e) { /* none */ }
        const keep = prev && prev.version === installed.version && Array.isArray(prev.saved)
            && !(await backupStale(dir, await dir.getDirectoryHandle(BACKUP), prev));
        const bk = keep
            ? await extendBackup(dir, prev, files.map(f => f.path), rel.latest)
            : await backupCurrent(dir, installed.version, files.map(f => f.path), onStatus, rel.latest);

        // 3. PUT IN PLACE. Written from memory rather than re-read from staging -- same bytes, half
        // the I/O. Staging still earns its keep: it is the on-disk proof that the whole version
        // arrived, and it is what finishes the job if this loop is interrupted.
        n = 0;
        for (const f of manifestLast(files)) {
            await writeFile(dir, f.path, f.bytes).catch(e => { throw stoppedPartWay(e, n); });
            if (++n % 40 === 0 || n === files.length) onStatus(`Installing… ${n}/${files.length}`);
        }
        await removeEntry(dir, STAGING);
        return {installed: rel.latest, from: installed.version, files: files.length,
                backedUp: bk.saved, added: bk.added, headline: rel.headline || ''};
    }

    return {
        REPO, ORIGINS,
        hasPermission, requestPermission, dropPermission,
        enabled, setEnabled, isReady,
        // `folder` answers null when the write grant has lapsed (it does across restarts);
        // `savedFolder` answers whether one was ever chosen, which is a different question and the
        // one the settings page needs to decide what to tell you.
        pickFolder, folder, savedFolder: handleGet, forgetFolder: handleDel, verifyFolder,
        check, install,
        rollback, rollbackInfo, pendingInstall, finishStaged,
        // exported for the test suite, which drives them against a real archive and a stub directory
        _readZip: readZip, _extract: extract, _readUpdateArchive: readUpdateArchive,
        _writeFile: writeFile, _carryKey: carryKey, _checkGlue: checkGlue, _GLUE: GLUE, _GLUE_FILES: GLUE_FILES,
        _readFileAt: readFileAt, _removeFileAt: removeFileAt, _backupCurrent: backupCurrent,
        _STAGING: STAGING, _BACKUP: BACKUP, _STAGED_MARKER: STAGED_MARKER,
    };
})();

// The options page loads this as a plain script; the test suite loads the same file into a vm.
if (typeof module !== 'undefined' && module.exports) module.exports = MephistoUpdater;
