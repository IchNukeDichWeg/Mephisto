// Local Tablebases on the General page: the folder, its state line and the download of the tables.
import {$, statusLine} from "../../../util/page.js";

const {t, count: groupDigits} = MephistoI18n;

// The download outlives a re-init on new markup, so its state lives at module scope (loaded once per tab).
const tbDownload = {run: null, folder: undefined};   // folder: what sync() last saw, undefined before it ran

// DOWNLOAD THE TABLES into the picked folder. The server's index gives each file's exact SIZE,
// so "already there" means complete. 3-4-5 is 0.9 GB, six-man 149 GB; DTZ alone answers nothing
// (every probe reads WDL first), so "DTZ only" is the second half of a WDL download.
const TB_BASE = 'https://tablebase.lichess.ovh/tables/standard';
const TB_DIRS = {
    '345': {wdl: '3-4-5-wdl', dtz: '3-4-5-dtz'},
    '6': {wdl: '6-wdl', dtz: '6-dtz'},
};
const tbChosenDirs = () => {
    const men = $('tb_download_men')?.value || '345';
    const kind = $('tb_download_kind')?.value || 'both';
    const mens = men === 'both' ? ['345', '6'] : [men];
    const kinds = kind === 'both' ? ['wdl', 'dtz'] : [kind];
    return mens.flatMap(m => kinds.map(k => TB_DIRS[m][k]));
};
// Four at a time is polite to the host. Each worker holds its whole file in memory and a six-man
// file is up to ~2 GB (3-4-5 ~30 MB): four of those kill the tab, so two with a `6-*` dir.
const tbParallel = (dirs) => dirs.some(d => d.startsWith('6-')) ? 2 : 4;
// Skipped (complete) files leave the total, or a nearly-done resume reads "300/900 MB, ETA 41m"
// with 40 MB left. No rate yet with bytes left: no ETA.
const tbEta = (bytes, skippedBytes, totalBytes, elapsed) => {
    const mb = bytes / 1e6;
    const totalMb = Math.max(0, totalBytes - skippedBytes) / 1e6;
    const rate = elapsed > 0 ? mb / elapsed : 0;
    const left = Math.max(0, totalMb - mb);
    return {mb, totalMb, rate, eta: rate > 0 ? left / rate : (left > 0 ? null : 0)};
};
// Floored: rounded, 289 of 290 files read "100%" while the last (often the largest) still loads.
const tbPct = (finished, total) => total > 0 ? Math.floor(finished * 100 / total) : 0;
// the counts in the download's lines, grouped as everywhere on this page; `d` decimals for the rate
const fmtNum = (x, d = 0) => d ? MephistoI18n.num(x, d) : groupDigits(x);
// a stopwatch, m:ss and h:mm:ss from an hour, as review.js etaText writes it: "497m12s" for a
// six-man set (149 GB, hours) was hard to read and spelled minutes with the metre's symbol
const clockTime = (secs) => {
    const s = Math.max(0, Math.floor(secs)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
// `KRBvKR.rtbw   07-Dec-2013 02:14   739600`
const tbParseIndex = (html) => [...html.matchAll(/href="(K[^"]+\.(?:rtbw|rtbz))"[^<]*<\/a>\s+\S+\s+\S+\s+(\d+)/g)]
    .map(m => ({name: m[1], size: +m[2]}));

// The pauses, in seconds, after a try the network or the server spoiled: ten minutes in all, as long as a
// router takes to come back at night. As many tries for one file, and as many pauses with no table in
// between, end it.
const TB_WAITS = [5, 15, 30, 60, 60, 60, 120, 120, 120];
const TB_STALL_MS = 30000;   // nothing heard for this long is a lost connection, as in updater.js
const tbSleep = (ms, stop) => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); stop.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    stop.addEventListener('abort', done);
});
// fetch(url), then take(res, heard): cut by the run's stop signal and by TB_STALL_MS of silence (a half-open
// connection never settles by itself). take() calls heard() for every piece, so a slow download is not cut.
async function tbGet(url, stop, take) {
    const ctl = new AbortController(), cut = () => ctl.abort();
    let timer;
    const heard = () => { clearTimeout(timer); timer = setTimeout(cut, TB_STALL_MS); };
    if (stop.aborted) cut();
    stop.addEventListener('abort', cut);
    heard();
    try {
        const res = await fetch(url, {signal: ctl.signal});
        heard();
        return await take(res, heard);
    } finally {
        clearTimeout(timer);
        stop.removeEventListener('abort', cut);
        ctl.abort();   // an answer not read to the end (an error page, a wrong size) stops here
    }
}

// the Download button's text and state, looked up by id each time, so a re-init mid-run still shows and stops it
const tbBtn = (text, disabled) => {
    const b = $('tb_download');
    if (!b) return;
    if (text !== undefined) b.textContent = text;
    if (disabled !== undefined) b.disabled = disabled;
};
// The Download button's run, start to finish; a press while one runs is its Stop. ONE RUN AT A TIME,
// each with its OWN stop flag: a shared one let Stop-then-Download revive the old workers. The run is
// claimed before the first await (no double start).
async function downloadTablebases(say, notifyWorker) {
    const live = tbDownload.run;
    if (live) {
        // still in the permission checks below: the second half of a double-click, not a Stop
        if (live.started && !live.stop) {
            live.stop = true;
            live.abort.abort();
            tbBtn(t('set.tb_download', 'Download tables'), true);
        }
        return;
    }
    const run = tbDownload.run = {stop: false, started: false, abort: new AbortController(), report: null};
    const askHost = () => {
        try { return chrome.permissions.request({origins: ['https://tablebase.lichess.ovh/*']}).catch(() => false); }
        catch (e) { return Promise.resolve(false); }
    };
    // ASKED BEFORE THE FIRST AWAIT: chrome.permissions.request needs the click's activation (~5 s),
    // which the folder's write prompt below outlasts for anyone who reads it (MPH-T04 though all allowed).
    // The price: a user who then refuses the folder's write prompt (MPH-T03) has already been asked
    // for the host. With no folder known (sync() saw none) it is not asked: that run ends on "Choose
    // a folder first", and a folder chosen elsewhere since (a stale flag) is asked for late, as before.
    const hostAsk = tbDownload.folder === false ? null : askHost();
    try {   // FINALLY: an escape must not leave the run claimed and the button on "Stop"
        const dirs = tbChosenDirs();
        const handle = await self.MephistoTbStore.getHandle().catch(() => null);
        if (!handle) { say(t('set.tb_choose_first', 'Choose a folder first: that is where the tables go.'), true); return; }
        let perm = 'denied';
        try { perm = await handle.requestPermission({mode: 'readwrite'}); } catch (e) { /* */ }
        if (perm !== 'granted') { say(MephistoI18n.errText('MPH-T03'), true); return; }
        const host = await (hostAsk || askHost());
        if (!host) { say(MephistoI18n.errText('MPH-T04'), true); return; }
        run.started = true;
        tbBtn(t('set.tb_stop', 'Stop'));
        say(t('set.tb_reading_list', 'Reading the file list…'));
        const wanted = [];
        for (const dir of dirs) {
            let html = '';
            try { html = await tbGet(`${TB_BASE}/${dir}/`, run.abort.signal, r => r.ok ? r.text() : ''); } catch (e) { /* */ }
            if (run.stop) break;
            const files = tbParseIndex(html);
            if (!files.length) { console.warn('Mephisto tablebase: no file list for', dir); say(MephistoI18n.errText('MPH-T05'), true); return; }
            for (const f of files) wanted.push({...f, dir});
        }
        // the whole set's real size, an upper bound (complete files are skipped later)
        const wantGb = wanted.reduce((a, f) => a + f.size, 0) / 1e9;
        // said before the hours of download: only a native host reads a six-man set (TB_JS_MAX_MEN)
        const bigNote = dirs.some(d => d.startsWith('6-'))
            ? t('set.tb_big_online', '6- and 7-man tables are too large to read in the browser: those positions use the native host path below, or the online lookup.') + '\n\n'
            : '';
        if (!run.stop && wantGb > 10 && !confirm(bigNote + t('set.tb_confirm_big', '{dirs}: {files} files, about {gb} GB in all (files already complete are skipped). Continue?',
                                                   {dirs: dirs.join(', '), files: fmtNum(wanted.length), gb: fmtNum(wantGb)}))) {
            say(t('set.tb_cancelled', 'Cancelled: the set is about {gb} GB in all.', {gb: fmtNum(wantGb)}));
            return;
        }

        // ALREADY THERE means the right size too: a half file answers wrongly, worse than missing
        let done = 0, skipped = 0, bytes = 0, failed = 0, skippedBytes = 0;
        let broke = '';   // the code of what ended the run early
        let pauses = 0, pauseUntil = 0;   // pauses since the last table that came in; shared by the workers
        const t0 = Date.now();
        const total = wanted.length;
        const totalBytes = wanted.reduce((a, f) => a + f.size, 0);
        const report = () => {
            const elapsed = (Date.now() - t0) / 1000;
            const {mb, totalMb, rate, eta} = tbEta(bytes, skippedBytes, totalBytes, elapsed);
            const pct = tbPct(done + skipped, total);
            say(t('set.tb_progress', '{pct}%  {files}/{total} files  {mb}/{totalMb} MB  {rate} MB/s  elapsed {elapsed}  ETA {eta}',
                {pct, files: fmtNum(done + skipped), total: fmtNum(total), mb: fmtNum(mb), totalMb: fmtNum(totalMb), rate: fmtNum(rate, 1),
                 elapsed: clockTime(elapsed), eta: eta === null ? '--' : clockTime(eta)})
                + (failed ? '  ' + t('set.tb_progress_failed', '({n} failed)', {n: fmtNum(failed)}) : '')
                + (Date.now() < pauseUntil ? '  ' + t('set.tb_waiting', 'No answer from the server, next try in {n} s', {n: Math.ceil((pauseUntil - Date.now()) / 1000)}) : ''));
        };
        const queue = wanted.slice();
        // The network or the server spoiled this try, not the file: back to the end of the queue, and every
        // worker waits. Without the wait one short drop used up the whole queue in milliseconds.
        const again = (f, after = 0) => {
            const now = Date.now();
            if (now >= pauseUntil) {   // workers cut by one drop share its pause
                if (pauses >= TB_WAITS.length) {
                    broke = 'MPH-T08';
                    failed += queue.length + 1;
                    queue.length = 0;
                    return;
                }
                pauseUntil = now + 1000 * TB_WAITS[pauses++];
            }
            pauseUntil = Math.max(pauseUntil, now + 1000 * Math.min(after, 600));
            f.tries = (f.tries || 0) + 1;
            if (broke || f.tries > TB_WAITS.length) failed++;
            else queue.push(f);
        };
        // The folder refused a write: no other try helps. A full disk or withdrawn access ends the run, for
        // every other worker too, instead of failing each file that is left.
        const refused = (e) => {
            failed++;
            const code = {QuotaExceededError: 'MPH-T06', NotAllowedError: 'MPH-T03'}[e?.name];
            if (!code) return;
            broke = code;
            run.stop = true;
            run.abort.abort();
            say(MephistoI18n.errText(code), true);
        };
        const worker = async () => {
            while (!run.stop) {
                if (queue.length && Date.now() < pauseUntil) {
                    report();
                    await tbSleep(Math.min(1000, pauseUntil - Date.now()), run.abort.signal);
                    continue;
                }
                const f = queue.shift();
                if (!f) return;
                try {
                    const existing = await handle.getFileHandle(f.name).then(h => h.getFile()).catch(() => null);
                    if (existing && existing.size === f.size) { skipped++; skippedBytes += f.size; report(); continue; }
                } catch (e) { /* not there -- fetch it */ }
                let buf = null, status = 0, after = 0;
                try {
                    await tbGet(`${TB_BASE}/${f.dir}/${f.name}`, run.abort.signal, async (res, heard) => {
                        status = res.status;
                        if (!res.ok) { after = Number(res.headers.get('retry-after')) || 0; return; }
                        const table = new Uint8Array(f.size), reader = res.body.getReader();
                        let got = 0;
                        for (let part; !(part = await reader.read()).done; got += part.value.byteLength) {
                            heard();
                            if (got + part.value.byteLength > f.size) return;
                            table.set(part.value, got);
                        }
                        if (got === f.size) buf = table;
                    });
                } catch (e) {
                    if (run.stop) return;                                   // cut by Stop: not a failed file
                    if (e?.name === 'RangeError') failed++;                 // no memory for a table this large
                    else again(f);
                    continue;
                }
                if (!buf) {
                    if (run.stop) return;
                    // 429, 408 and 5xx pass; any other error answer is the file's own
                    if (status === 429 || status === 408 || status >= 500) again(f, after);
                    // A whole answer of another size (a login page, a cut table) must not get a table's name.
                    // Asked for three times at most: a six-man table is up to 2 GB.
                    else if (status === 200 && (f.wrong = (f.wrong || 0) + 1) < 3) again(f);
                    else failed++;
                    continue;
                }
                let tmp;
                try {
                    // written as `.part` and renamed once complete, so a half file never looks like a table
                    tmp = await handle.getFileHandle(`${f.name}.part`, {create: true});
                    const w = await tmp.createWritable();
                    await w.write(buf);
                    await w.close();
                } catch (e) { refused(e); continue; }
                try {
                    if (tmp.move) await tmp.move(f.name);
                    else {
                        const dest = await handle.getFileHandle(f.name, {create: true});
                        const dw = await dest.createWritable();
                        await dw.write(buf);
                        await dw.close();
                        await handle.removeEntry(`${f.name}.part`).catch(() => {});
                    }
                } catch (e) { refused(e); continue; }
                done++;
                pauses = 0;
                bytes += buf.byteLength;
                report();
            }
        };
        run.report = report;
        report();
        await Promise.all(Array.from({length: tbParallel(dirs)}, worker));
        const stopped = run.stop;
        run.report = null;
        tbBtn(t('set.tb_download', 'Download tables'));
        const tally = {done: fmtNum(done), mb: fmtNum(bytes / 1e6), skipped: fmtNum(skipped), failed: fmtNum(failed)};
        say(`${broke ? MephistoI18n.errText(broke) : stopped ? t('set.tb_stopped', 'Stopped.') : t('set.tb_done', 'Done.')} `
            + (failed ? t('set.tb_summary_failed', '{done} downloaded ({mb} MB), {skipped} already there, {failed} failed. Press Check to verify.', tally)
                      : t('set.tb_summary', '{done} downloaded ({mb} MB), {skipped} already there. Press Check to verify.', tally)),
            failed > 0);
        notifyWorker();
    } catch (e) {
        // nobody awaits the click, so an escape left "Reading the file list…" standing for good
        console.warn('Mephisto tablebase: the download stopped', e);
        run.stop = true;
        run.abort.abort();
        run.report = null;
        say(MephistoI18n.errText('MPH-T07', {detail: String(e?.message || e)}), true);
    } finally {
        tbDownload.run = null;      // only now: this run's workers have all returned
        tbBtn(t('set.tb_download', 'Download tables'), false);
    }
}

// Local Tablebases: the picked folder's handle (tb-store.js) feeds the in-browser decoder. The row
// always SAYS its state; Chrome may drop read permission between sessions (Re-allow).
function initTablebaseFolder() {
    const say = statusLine('tb_path_status');
    const notifyWorker = () => { try { chrome.runtime.sendMessage({tbChanged: true}); } catch (e) { /* SW asleep */ } };
    // the in-browser prober stops at 5 men (TB_JS_MAX_MEN)
    const bigNote = (men) => Object.keys(men || {}).some(n => +n > 5)
        ? ' ' + t('set.tb_big_online', '6- and 7-man tables are too large to read in the browser: those positions use the native host path below, or the online lookup.')
        : '';
    // every line here follows the panel's language; the counts are grouped as every other count on
    // this page (groupDigits, 1'234): Intl grouped them 1,234 / 1.234 / 1 234 by language
    const menList = (men) => Object.keys(men).sort().map(n => t('set.tb_men_count', '{n}-man: {count}', {n, count: groupDigits(men[n])})).join(', ');
    const tablesLine = (count, men, browser) => browser
        ? t('set.tb_tables_browser', '{count} tables ({men}). Tablebase answers from this folder first, in the browser.', {count: groupDigits(count), men: menList(men)})
        : t('set.tb_tables_native', '{count} tables ({men}). Tablebase answers from this folder first, through the native host.', {count: groupDigits(count), men: menList(men)});
    const sync = async () => {
        const perm = await self.MephistoTbStore.permission();
        tbDownload.folder = perm !== 'missing';     // read by the download click, which may not await first
        $('tb_forget')?.classList.toggle('hidden', perm === 'missing');
        $('tb_allow')?.classList.toggle('hidden', perm !== 'prompt');
        if (perm === 'missing') {
            let hostPath = ''; try { hostPath = String(JSON.parse(MephistoConfig.get('tb_path')) || '').trim(); } catch (e) { /* unset */ }
            say(hostPath ? t('set.tb_none_host', 'No folder chosen: Tablebase reads the Host Path through the native host, then the online lookup. Press Check to test it.')
                         : t('set.tb_none', 'No folder chosen: Tablebase uses the online lookup.'));
        } else if (perm === 'prompt') {
            say(MephistoI18n.errText('MPH-T02'), true);
        } else {
            // a running download owns the line: its .part files would count as 0 tables (MPH-T01)
            if (tbDownload.run?.report) { tbDownload.run.report(); return; }
            const inv = await self.MephistoTbStore.inventory().catch(() => null);
            if (!inv || !inv.tables) { say(MephistoI18n.errText('MPH-T01'), true); return; }
            say(tablesLine(inv.tables, inv.men, true) + bigNote(inv.men));
        }
    };
    const changed = async () => { notifyWorker(); await sync(); };
    $('tb_choose')?.addEventListener('click', async () => {
        let handle = null;
        try { handle = await window.showDirectoryPicker({mode: 'read'}); } catch (e) { /* cancelled */ }
        if (!handle) return;
        // a full disk refuses it, and the click seemed to do nothing
        try { await self.MephistoTbStore.saveHandle(handle); } catch (e) {
            say(MephistoI18n.errText('MPH-T07', {detail: String(e?.message || e)}), true);
            return;
        }
        await changed();
    });
    $('tb_allow')?.addEventListener('click', async () => {
        const handle = await self.MephistoTbStore.getHandle();
        try { await handle?.requestPermission({mode: 'read'}); } catch (e) { /* denied */ }
        await changed();
    });
    $('tb_forget')?.addEventListener('click', async () => {
        await self.MephistoTbStore.remove().catch(() => {});
        await changed();
    });
    $('tb_check')?.addEventListener('click', () => {
        say(t('set.tb_checking', 'Checking…'));
        chrome.runtime.sendMessage({tbInfo: true}, (res) => {
            const code = res?.code;   // from the worker's tbInfoForSettings
            if (code === 'no_folder') { say(t('set.tb_none', 'No folder chosen: Tablebase uses the online lookup.')); return; }
            if (code === 'no_host') { say(t('set.tb_no_host', 'No native engine host is installed: {fix}.', {fix: MephistoI18n.nativeSetup()}), true); return; }
            if (code === 'old_host') { say(t('set.tb_old_host', 'The installed native host is too old to read tablebases: {fix}.', {fix: MephistoI18n.nativeUpdate()}), true); return; }
            if (code) { say(MephistoI18n.errText(code), true); return; }
            if (!res || res.error) { say(MephistoI18n.errText('MPH-T07', {detail: res?.error || 'no answer'}), true); return; }
            if (!res.tables) { say(MephistoI18n.errText('MPH-T01'), true); return; }
            say(tablesLine(res.tables, res.men, res.route === 'browser') + (res.route === 'browser' ? bigNote(res.men) : ''));
        });
    });
    $('tb_download')?.addEventListener('click', () => downloadTablebases(say, notifyWorker));
    if (tbDownload.run?.started) tbBtn(tbDownload.run.stop ? t('set.tb_download', 'Download tables') : t('set.tb_stop', 'Stop'), !!tbDownload.run.stop);

    sync();
}

export {initTablebaseFolder, tbDownload};
