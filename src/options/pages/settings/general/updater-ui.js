// The updates block of the General page: updater.js does the work, this file asks and says how it went.
import {$} from "../../../util/page.js";
import {openSection} from "../../../util/contents.js";

const {t} = MephistoI18n;

// Only the updater buttons that can do something. Choose Folder also returns after a failed write,
// where picking it again is the likely fix.
function updater_buttons(s) {
    const live = !!s.on && !!s.granted;
    return {
        check: live,
        folder: live && (!s.dir || !!s.forceFolder),
        install: live && !!s.dir && !!s.newer && !!s.asset && !s.pending,
        rollback: live && !!s.back,
        resume: live && !!s.pending,
    };
}

// Self-update. The setting is what the user chose; the permission is only a capability.
function initUpdater() {
    const [cb, checkBtn, folderBtn, installBtn, rollbackBtn, resumeBtn, status] = ['auto_update_checkbox',
        'update_check_btn', 'update_folder_btn', 'update_install_btn', 'update_rollback_btn', 'update_resume_btn',
        'update_status'].map($);
    if (!cb || !checkBtn || !folderBtn || !installBtn || !status) return; // stale cached page html

    const say = (line) => { status.textContent = line; };
    // the lines name buttons by their translated label: a German reader was told to press
    // "Install Update" next to a button reading "Update installieren"
    const btn = {
        folder: () => t('set.choose_extension_folder', 'Choose Extension Folder'),
        install: () => t('set.install_update', 'Install Update'),
        resume: () => t('set.finish_update', 'Finish Interrupted Update'),
    };
    const reloading = () => t('set.upd_reloading', 'Reloading the extension; reload your game tabs.');
    // `changed` adds "Nothing was changed.", never after a write that stopped part-way (MPH-U18)
    const oops = (e, fallback, changed) => {
        console.warn('Mephisto updater:', e);
        if (!(e && e.code)) return `${fallback}: ${e?.message || e}`;
        return MephistoI18n.errMsg(e)
            + (changed && !e.partial ? ' ' + t('err.nothing_changed', 'Nothing was changed.') : '');
    };
    // a partial write leaves Finish or Roll Back on offer, so redraw before the line
    const failed = async (line) => { st.forceFolder = true; await render().catch(() => {}); say(line); };
    const buttons = [checkBtn, folderBtn, installBtn, rollbackBtn, resumeBtn].filter(Boolean);
    const current = chrome.runtime.getManifest().version;
    let latest = null; // last release seen, so Install can name it
    const st = {on: false, granted: false, dir: null, back: null, pending: null, forceFolder: false};
    const layout = () => {
        const want = updater_buttons({...st, newer: latest?.newer, asset: latest?.asset});
        for (const [b, k] of [[checkBtn, 'check'], [folderBtn, 'folder'], [installBtn, 'install'],
            [rollbackBtn, 'rollback'], [resumeBtn, 'resume']]) b?.classList.toggle('hidden', !want[k]);
    };

    // Each render or Check bumps `gen`; a run that resumes after a newer one started stops. Unchecking
    // the box during the first GitHub check (up to 5 s) otherwise let that check's late "Up to date"
    // overwrite the "Off" line under an unchecked box.
    let gen = 0;
    const render = async () => {
        const my = ++gen;
        const on = await MephistoUpdater.enabled();
        const granted = on && await MephistoUpdater.hasPermission();
        if (my !== gen) return;
        cb.checked = on;
        buttons.forEach(b => b.disabled = !granted);
        Object.assign(st, {on, granted, dir: null, back: null, pending: null});
        if (!on) { layout(); return say(t('set.upd_off', 'Off - Mephisto downloads nothing and asks GitHub for nothing extra.')); }
        if (!granted) {
            layout();
            return say(t('set.upd_no_permission',
                'On, but Chrome is no longer holding the download permission - switch this off and on again to ask for it.'));
        }
        const dir = await MephistoUpdater.savedFolder();
        if (my !== gen) return;
        st.dir = dir;
        if (!dir) {
            layout();
            return say(t('set.upd_need_folder', 'On - you have v{version}. Press {button} to finish setting this up.',
                {version: current, button: btn.folder()}));
        }
        say(t('set.upd_on', 'On - you have v{version}, and updates go into "{folder}".', {version: current, folder: dir.name}));
        const [back, pending] = await Promise.all([
            MephistoUpdater.rollbackInfo().catch(() => null),
            MephistoUpdater.pendingInstall().catch(() => null),
        ]);
        if (my !== gen) return;
        Object.assign(st, {back, pending});
        if (back?.version && rollbackBtn) rollbackBtn.textContent = t('set.roll_back_to', 'Roll Back to v{version}', {version: back.version});
        layout();
        if (pending) {
            return say(t('set.upd_interrupted', 'An update to v{version} was interrupted before it finished. Press {button} - the files are already downloaded.',
                {version: pending.version, button: btn.resume()}));
        }
        const rel = await MephistoUpdater.check().catch(() => null);
        if (my === gen) report(rel, dir);
    };

    // `lead` goes in front of the line: the folder confirmation, which a plain say() before this
    // was replaced in the same tick and never painted
    const report = (rel, dir, lead) => {
        const out = (line) => say(lead ? lead + ' ' + line : line);
        st.dir = dir || null;
        if (rel && rel.latest) latest = rel;
        layout();
        if (!rel || !rel.latest) return out(t('set.upd_unreachable', 'On - you have v{version}. Could not reach GitHub just now.', {version: current}));
        if (!rel.newer) return out(t('set.upd_current', 'Up to date - v{version} is the newest release.', {version: current}));
        if (!dir) {
            return out(t('set.upd_available_folder', 'Update available - v{version}. Press {folder}, then {install}.',
                {version: rel.latest, folder: btn.folder(), install: btn.install()}));
        }
        if (!rel.asset) {
            return out(t('set.upd_no_archive', 'Update available - v{version}, but that release has no update archive. Download the full zip.',
                {version: rel.latest}));
        }
        out(t('set.upd_available', 'Update available - v{version} ({size}). Press {button}.',
            {version: rel.latest, size: MephistoI18n.bytes(rel.size).replace(/ /g, '\u00a0'), button: btn.install()}));
    };

    cb.addEventListener('change', async () => {
        let denied = false;
        if (cb.checked) {
            const granted = await MephistoUpdater.requestPermission().catch(() => false);
            await MephistoUpdater.setEnabled(granted);
            denied = !granted;
        } else {
            // intent FIRST: chrome.permissions.remove can answer false and keep the permission
            await MephistoUpdater.setEnabled(false);
            await MephistoUpdater.dropPermission().catch(() => {});
        }
        await render();
        if (denied) say(t('set.upd_denied', 'Chrome did not grant the download permission, so this stays off.'));
    });

    checkBtn.addEventListener('click', async () => {
        const my = ++gen;
        say(t('set.upd_checking', 'Checking…'));
        buttons.forEach(b => b.disabled = true);
        const rel = await MephistoUpdater.check({force: true}).catch(() => null);
        const dir = await MephistoUpdater.savedFolder();
        if (my !== gen) return;   // the newer render owns the line and the buttons
        report(rel, dir);
        buttons.forEach(b => b.disabled = false);
    });

    folderBtn.addEventListener('click', async () => {
        try {
            const picked = await MephistoUpdater.pickFolder();
            st.forceFolder = false;
            const set = t('set.upd_folder_set', 'Folder set - "{folder}", holding v{version}.', {folder: picked.name, version: picked.version});
            say(set);
            const my = ++gen;
            const rel = latest || await MephistoUpdater.check().catch(() => null);
            if (my === gen) report(rel, {name: picked.name}, set);
        } catch (e) {
            if (e?.name !== 'AbortError') say(oops(e, t('set.upd_folder_failed', 'Could not use that folder'), false));
        }
    });

    // one updater action with the buttons off; an action answering true reloads the extension, and
    // leaves the buttons disabled: this page is about to go away.
    // Two runs at once share the staging folder and the backup, so one can delete or back up the other's
    // half-written files: `running` stops a second run in this page (autostart and an Install click land
    // in the same few ms), and the lock stops one in another options tab. The lock is held until the
    // reload takes the page away, or another tab could start in the 1.5 s before it.
    let running = false;
    const act = async (fn, fallback) => {
        if (running) return;
        running = true;
        buttons.forEach(b => b.disabled = true);
        const run = async (lock) => {
            if (!lock) return say(t('set.upd_busy', 'Another Mephisto tab is already updating. Wait for it to finish.'));
            try {
                if (await fn()) {
                    setTimeout(() => chrome.runtime.reload(), 1500);
                    return new Promise(() => {});
                }
            } catch (e) {
                await failed(oops(e, fallback, true));
            }
        };
        await (navigator.locks ? navigator.locks.request('mephisto-update-run', {ifAvailable: true}, run) : run(true));
        running = false;
        buttons.forEach(b => b.disabled = false);
    };
    // What was done to the folder, for the panel. The files are already written, so a failed write here
    // (a full disk) must not read as "nothing was changed" and skip the reload.
    const noteDone = (notes) => chrome.storage.local.set(notes)
        .catch(e => console.warn('Mephisto updater: the note about the new version was not saved:', e));
    const runInstall = () => act(async () => {
        const res = await MephistoUpdater.install(say);
        if (res.already && res.reload) {
            say(t('set.update_in_folder', 'v{version} is already in the extension folder, but Chrome has not loaded it yet. Reloading the extension; reload your game tabs.', {version: res.version}));
            return true;
        } else if (res.already) {
            say(t('set.upd_current', 'Up to date - v{version} is the newest release.', {version: res.version}));
            return false;
        }
        // the panel shows what changed once, then clears the note
        await noteDone({mephisto_whats_new: {
            version: res.installed, headline: res.headline || '', at: Date.now(),
        }});
        // a durable record of what is on disk: getManifest() reports the OLD version until reload
        await noteDone({mephisto_installed_version: res.installed});
        say(t('set.upd_installed', 'Installed v{version} over v{from} - {files} files.', {version: res.installed, from: res.from, files: res.files})
            + ' ' + t('set.upd_kept', 'You can roll back to v{version} from this page if it misbehaves.', {version: res.from}) + ' ' + reloading());
        return true;
    }, t('set.upd_install_failed', 'Update failed, and nothing was changed'));
    installBtn.addEventListener('click', runInstall);

    rollbackBtn?.addEventListener('click', () => act(async () => {
        const res = await MephistoUpdater.rollback(say);
        await self.MephistoBooks.forOlderVersion().catch(e => console.warn('Mephisto updater: the opening book has to be loaded again:', e));
        // or the panel would never offer the release rolled back from again
        await noteDone({mephisto_installed_version: res.version});
        say((res.removed
            ? t('set.upd_rolled_back_removed', 'Rolled back to v{version} - {files} files restored, {removed} removed.', {version: res.version, files: res.files, removed: res.removed})
            : t('set.upd_rolled_back', 'Rolled back to v{version} - {files} files restored.', {version: res.version, files: res.files}))
            + ' ' + reloading());
        return true;
    }, t('set.upd_rollback_failed', 'Roll back failed, and nothing was changed')));

    resumeBtn?.addEventListener('click', () => act(async () => {
        const res = await MephistoUpdater.finishStaged(say);
        await noteDone({mephisto_whats_new: {version: res.installed, headline: res.headline || '', at: Date.now()},
                        mephisto_installed_version: res.installed});
        say(t('set.upd_finished', 'Finished the update to v{version} - {files} files.', {version: res.installed, files: res.files}) + ' ' + reloading());
        return true;
    }, t('set.upd_finish_failed', 'Could not finish the update, and nothing was changed')));

    // The panel's "click to install" flag holds the click's time. It is cleared BEFORE anything runs,
    // under a lock (no second install from a reload or another tab), and honoured only right after.
    const AUTOSTART_MS = 60000;   // a generous bound on opening this page, not a measurement
    const autostart = async () => {
        const take = async () => {
            const flags = await chrome.storage.local.get(['mephisto_autostart_update', 'mephisto_focus_updates']);
            await chrome.storage.local.remove(Object.keys(flags));
            return flags;
        };
        const got = await (navigator.locks ? navigator.locks.request('mephisto-update-flags', take) : take());
        if (got.mephisto_focus_updates || got.mephisto_autostart_update) {
            openSection('updates');
        }
        if (!got.mephisto_autostart_update) return;
        const at = got.mephisto_autostart_update;
        if (typeof at !== 'number' || !(Date.now() - at <= AUTOSTART_MS)) return;
        if (!(await MephistoUpdater.isReady())) return;
        // the folder grant lapses across a browser restart, and asking again needs a click
        if (await MephistoUpdater.folder()) runInstall();
        else say(t('set.upd_one_click', 'One click needed: the browser wants the folder confirmed. Press {button}.', {button: btn.install()}));
    };

    render().then(autostart);
}

export {initUpdater};
