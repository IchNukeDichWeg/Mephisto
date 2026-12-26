import {define} from "../../../framework/require.js";
import {SettingsPage} from "../../../util/SettingsPage.js";
import {refreshLimitWarnings} from "../../../util/limits.js";

// What a move losing `lossCp` from an equal position is worth, with lila's WinPercent.scala (PR #11148)
// and AccuracyPercent.scala: 110cp = 10% win-drop, 230cp = 20%, 377cp = 30%, where the defaults sit.
function moveQuality(lossCp) {
    const winPct = (cp) => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
    const drop = 50 - winPct(-lossCp); // our win% after a move that loses this much, from equal
    const acc = Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * drop) - 3.1669 + 1));
    return {acc, drop};
}

// the Accuracy column's "88% acc · 12% drop": a translated template, so word order, the % position (tr "%88")
// and the abbreviations follow the language
function qualityText(acc, drop) {
    return MephistoI18n.t('set.hz_readout', '{acc}% acc · {drop}% drop', {acc: Math.round(acc), drop: Math.round(drop)});
}

// the seven mix categories and the threshold that defines each (the top move gives up nothing), then
// each one's default share and threshold
const HUMANIZE_BANDS = [
    ['humanize_top', null, 50],
    ['humanize_second', 'humanize_cp_second', 40, 40],
    ['humanize_third', 'humanize_cp_third', 4, 75],
    ['humanize_fourth', 'humanize_cp_fourth', 0, 110],
    ['humanize_inaccuracy', 'humanize_cp_inaccuracy', 0, 230],
    ['humanize_mistake', 'humanize_cp_mistake', 5, 377],
    ['humanize_blunder', 'humanize_cp_blunder', 1, 600],
];

function storedNumber(key, fallback) {
    try { const v = JSON.parse(MephistoConfig.get(key)); return (v != null && isFinite(+v)) ? +v : fallback; }
    catch (e) { return fallback; }
}

// run `fn` now and whenever one of `elems` changes
function follow(elems, fn) { for (const e of elems) e.registerChangeListener(fn); fn(); }
const $ = (id) => document.getElementById(id);
const hideRow = (id, hide) => $(id)?.classList.toggle('hidden', hide);
// Materialize's own text input over a select set by code (as in FormElement.setValue)
function showInSelect(sel) {
    const wrap = sel.parentElement;
    const shown = wrap?.classList.contains('select-wrapper') ? wrap.querySelector('input.select-dropdown') : null;
    if (shown) shown.value = sel.selectedOptions[0]?.innerText || '';
}
const showRow = (id, on) => { if ($(id)) $(id).style.display = on ? '' : 'none'; };

// A visible count, grouped like the panel's NPS readout (popup.js group_digits): 3456789 -> "3'456'789".
// Never the bare toLocaleString: it follows the browser locale, 3,456,789 on an en-US browser.
function groupDigits(n) {
    return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'");
}

function statusLine(id) {
    return (text, bad) => {
        const el = document.getElementById(id);
        if (el) { el.textContent = text || ''; el.style.color = bad ? 'var(--mp-bad)' : ''; }
    };
}

// The Bot Tricks game list (bot-games.js). The pasted-PGN entry is always offered: the panel checks it.
function fill_bot_games() {
    const sel = document.getElementById('bot_trick_game_select');
    if (!sel || sel.options.length) return;
    const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; sel.appendChild(o); };
    const t = (k, d, v) => (self.MephistoI18n ? MephistoI18n.t(k, d, v) : d);
    add('auto', t('panel.bot.auto', 'Auto (fits your colour)'));
    for (const g of (self.MephistoBotGames || [])) {
        const res = g.winner === 'white' ? '1-0' : g.winner === 'black' ? '0-1' : '\u00bd-\u00bd';
        const name = self.MephistoBotGameLabel ? self.MephistoBotGameLabel(g, t) : g.name;
        add(g.id, t('panel.bot.opt', '{name} - {n} moves ({res})', {name, n: Math.ceil(g.moves.length / 2), res}));
    }
    add('pgn', t('panel.bot.pgn_name', 'Your pasted game'));
}

// Materialize copies an option's `disabled` into its list item but not `hidden`, so the retired Maia-2
// entry (kept so a stored choice still shows its name) was offered in the dropdown. tabindex -1 also
// keeps the arrow keys off it: Materialize only makes items without a tabindex focusable.
function hide_hidden_options(instances) {
    for (const inst of [].concat(instances || [])) {
        for (const {el, optionEl} of Object.values(inst?._valueDict || {})) {
            if (!el?.hidden || !optionEl) continue;
            optionEl.style.display = 'none';
            optionEl.setAttribute('tabindex', '-1');
        }
    }
}

// The long jobs outlive a re-init on new markup, so their state lives at module scope (loaded once per tab).
const tbDownload = {run: null, folder: undefined};   // folder: what sync() last saw, undefined before it ran

// Panel Detail presets over computer_evaluation, material_balance, square_heatmap, move_reason
const PANEL_DETAIL = {
    minimal: [true, false, false, false],
    standard: [true, true, false, false],
    full: [true, true, true, true],
};
const panel_detail_of = (vals) => Object.keys(PANEL_DETAIL).find(k => PANEL_DETAIL[k].every((v, i) => v === vals[i])) || 'custom';
const puzzleImport = {running: false, line: ''};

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

// the variant has no row here (the panel sets it): read for Playstyle, reset when Fairy-only
const stored_variant = () => { try { return JSON.parse(MephistoConfig.get('variant')) || 'chess'; } catch (e) { return 'chess'; } };

// ---- the Analysis Limit slider: one slider in plies, seconds or nodes; position 61 is No Limit. KEEP IN
// STEP WITH popup.js's analysis_limit_value (the ladder compares both on every position and mode).
const ANALYSIS_LIMIT_MAX = 61;
const analysis_limit_value = (mode, pos) => {
    // only a missing or non-numeric value is No Limit; a stored 0 clamps to 1 like the thumb
    const n = pos == null || pos === '' ? NaN : Number(pos);
    const p = Math.max(1, Math.min(ANALYSIS_LIMIT_MAX, Math.round(Number.isNaN(n) ? ANALYSIS_LIMIT_MAX : n)));
    if (p >= ANALYSIS_LIMIT_MAX) return null;                   // infinite
    if (mode === 'depth') return p;
    if (mode === 'nodes') return Math.round(1e6 * Math.pow(1000, (p - 1) / 59));
    return p * 1000;
};
// nodes as 1.0M / 47M / 1.0B (MephistoI18n.nodes, the analysis readouts' format): two digits
// on a log slider, and a steady width
const analysis_limit_label = (mode, pos) => {
    const v = analysis_limit_value(mode, pos);
    if (v == null) return MephistoI18n.t('set.no_limit', 'No Limit');
    if (mode === 'depth') return MephistoI18n.t('set.limit_depth_at', 'Depth {n}', {n: v});
    if (mode === 'time') return `${v / 1000}s`;
    return MephistoI18n.nodes(v);
};
// The readout's slot is as wide as the widest label of every mode in the active language, so the
// slider's edge stays still while dragged and across modes. The CSS 92px fits "1.0B nodes" but not
// ru "Без ограничения" or pt "Profundidade 60" (~117px): the track jumped at those stops.
let analysis_limit_fitted = null;   // the language the readout was fitted in; initAnalysisLimit clears it per visit
const fit_analysis_limit = (out) => {
    if (analysis_limit_fitted === MephistoI18n.lang) return;
    // a laid-out copy, so the font and its fallbacks (Cyrillic, CJK, Devanagari) are the readout's own.
    // In <body> because the row may sit in a collapsed Advanced block, where nothing has a width.
    const probe = out.cloneNode(false);
    // One label per line: the box is as wide as the longest, and the page is laid out once, not 183 times.
    probe.style.cssText = 'position: absolute; visibility: hidden; min-width: 0; white-space: pre';
    probe.textContent = ['depth', 'time', 'nodes'].flatMap(mode =>
        Array.from({length: ANALYSIS_LIMIT_MAX}, (_, i) => analysis_limit_label(mode, i + 1))).join('\n');
    document.body.appendChild(probe);
    const w = probe.getBoundingClientRect().width;
    probe.remove();
    if (w > 0) { out.style.minWidth = `${Math.ceil(w)}px`; analysis_limit_fitted = MephistoI18n.lang; }   // else the CSS floor stays
};

// The profile's storage line. usageDetails is Chrome-only: without it the IndexedDB parenthesis is dropped
function show_storage_use() {
    const storEl = document.getElementById('storage_row');
    if (storEl && navigator.storage?.estimate) {
        navigator.storage.estimate().then(est => {
            // the shared byte format (decimal SI, the language's mark and unit words), spaces non-breaking:
            // ja wrapped "619 | KB" across lines
            const fmt = (b) => MephistoI18n.bytes(b).replace(/ /g, '\u00a0');
            const idb = est.usageDetails?.indexedDB;
            storEl.textContent = MephistoI18n.t('set.storage',
                'Storage: {used} used{idb} of {quota} available to this browser profile.', {
                    used: fmt(est.usage || 0),
                    idb: idb > 1e6 ? ` (${MephistoI18n.t('set.storage_idb', '{size} of it in IndexedDB: puzzles, opening book, Game Review engines', {size: fmt(idb)})})` : '',
                    quota: fmt(est.quota || 0),
                });
        }).catch(() => {});
    }
}

// a range row shows its value beside the slider
function bind_range_readouts(ranges) {
    for (const range of ranges) {
        range.registerChangeListener(() => {
            // `.set-val`, not `.value`: M.Range injects its own <span class="value"> in the thumb
            const out = range.elem.closest?.('.set-row')?.querySelector('.set-val');
            if (out) out.innerText = range.getValue();
        });
    }
}

// ---- the Local Tablebases download ----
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
    const t = (k, d, v) => MephistoI18n.t(k, d, v);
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

class GeneralSettings extends SettingsPage {
    init() {
        fill_bot_games();   // before Materialize snapshots the options
        hide_hidden_options(M.FormSelect.init(document.querySelectorAll('select'), {}));
        M.Range.init(document.querySelectorAll('input[type=range]'), {});
        const engine_select = this.registerFormElement('engine', 'Engine:', 'select', 'stockfish-19-nnue');
        this.registerFormElement('fourpc_mode', 'Four-player Mode:', 'select', 'auto');
        this.registerFormElement('elo', 'Elo:', 'input', 0);
        this.registerFormElement('rodent_personality', 'Rodent Personality:', 'select', '---');
        this.registerFormElement('move_notation', 'Move Notation:', 'select', 'san');
        const arrow_labels = this.registerFormElement('arrow_labels', 'Evals on Arrows:', 'checkbox', false);
        this.registerFormElement('arrow_eval_side', 'Arrow Evals From:', 'select', 'white');
        const user_arrow_evals = this.registerFormElement('user_arrow_evals', 'Evals on Your Arrows:', 'checkbox', false);
        this.bindZeroOff(this.registerFormElement('user_arrow_replies', 'Replies on Your Arrows:', 'input', 0));
        follow([arrow_labels, user_arrow_evals], () => {
            hideRow('arrow_eval_side_row', !arrow_labels.getValue() && !user_arrow_evals.getValue());
            hideRow('user_arrow_replies_row', !user_arrow_evals.getValue());
        });
        this.bindPairSelect('arrow_label_view', this.registerFormElement('arrow_rank', 'Number Arrows:', 'checkbox', true), arrow_labels,
            {none: [false, false], rank: [true, false], eval: [false, true], both: [true, true]});
        this.bindZeroOff(this.registerFormElement('forced_lines', 'Forced Lines Ahead:', 'input', 0));
        this.bindOffStepper(this.registerFormElement('pv_walk', 'PV Arrows:', 'checkbox', false),
                            this.registerFormElement('pv_walk_limit', 'PV Arrows Length:', 'input', 5), 'pv_walk_view');
        this.registerFormElement('premove_plies', 'Premove Plies:', 'input', 2);
        this.registerFormElement('live_stats', 'Live Stats:', 'checkbox', false);
        const live_classify = this.registerFormElement('live_classify', 'Move Classification:', 'checkbox', false);
        const material_balance = this.registerFormElement('material_balance', 'Material Balance:', 'checkbox', false);
        const square_heatmap = this.registerFormElement('square_heatmap', 'Square Control Heatmap:', 'checkbox', false);
        this.bindPairSelect('class_where_view', live_classify,
            this.registerFormElement('class_on_board', 'Classification On The Board:', 'checkbox', false),
            {off: [false, false], panel: [true, false], board: [false, true], both: [true, true]});
        this.registerFormElement('streamer_alert', 'Opponent Streaming Notice:', 'checkbox', false);
        const search_mode_select = this.registerFormElement('search_mode', 'Search Budget:', 'select', 'time');
        // the engine chose Depth there, not the user
        search_mode_select.inert = () => MephistoConfig.DEPTH_ONLY_ENGINES.includes(document.getElementById('engine_select')?.value);
        this.initAnalysisLimit();
        this.registerFormElement('compute_time', 'Search Time (ms):', 'input', 300);
        this.registerFormElement('compute_depth', 'Search Depth:', 'input', 16);
        // only the stepper the budget names is shown; the other keeps its value
        const sync_budget_rows = () => {
            const depth = search_mode_select.getValue() === 'depth';
            showRow('compute_time_step', !depth);
            showRow('compute_depth_step', depth);
        };
        follow([search_mode_select], sync_budget_rows);
        const multipv_range = this.registerFormElement('multiple_lines', 'Multiple Lines:', 'range', 1);
        const threads_range = this.registerFormElement('threads', 'Threads:', 'range', MephistoConfig.defaultThreads());
        const memory_range = this.registerFormElement('memory', 'Memory:', 'range', 512);
        const limitsWarn = () => refreshLimitWarnings(document.getElementById('set_limits_warn'),
            threads_range.getValue(), memory_range.getValue());
        threads_range.registerChangeListener(limitsWarn);
        memory_range.registerChangeListener(limitsWarn);
        setTimeout(limitsWarn, 300);   // once the stored values have been pulled into the form
        show_storage_use();
        const computer_evaluation = this.registerFormElement('computer_evaluation', 'Show Computer Evaluation:', 'checkbox', true);
        const threat_analysis = this.registerFormElement('threat_analysis', 'Show Threat Analysis', 'checkbox', false);
        // Playing with a Net: Off / Quiet / Live over the switch and its mode (kept while off)
        const safety_net = this.registerFormElement('safety_net', 'Playing with a Net:', 'checkbox', false);
        const safety_net_mode = this.registerFormElement('safety_net_mode', 'Net Mode:', 'select', 'quiet');
        safety_net_mode.inert = () => !safety_net.getValue();
        this.registerFormElement('safety_net_drop', 'Net Tolerance (win% drop):', 'input', 10);
        this.bindViewSelect('safety_net_view', [safety_net, safety_net_mode],
            () => (!safety_net.getValue() ? 'off' : safety_net_mode.getValue() === 'live' ? 'live' : 'quiet'),
            (v) => {
                if (v !== 'off' && safety_net_mode.getValue() !== v) safety_net_mode.setValue(v);
                if (safety_net.getValue() !== (v !== 'off')) safety_net.setValue(v !== 'off');
            },
            (v) => document.getElementById('safety_net_drop_row')?.classList.toggle('hidden', v === 'off'));

        // `bot_trick_pgn` is a <textarea>: FormElement's 'input' type only needs .value and 'input'
        const bot_tricks = this.registerFormElement('bot_tricks', 'Bot Tricks (Play Computer):', 'checkbox', false);
        this.registerFormElement('bot_trick_game', 'Bot Game:', 'select', 'auto');
        this.registerFormElement('bot_trick_delay', 'Bot Move Delay (ms):', 'input', 500);
        this.registerFormElement('bot_trick_pgn', 'Your Own Game (PGN):', 'input', '');
        follow([bot_tricks], () => ['bot_trick_game_row', 'bot_trick_delay_row', 'bot_trick_pgn_row']
            .forEach(id => showRow(id, bot_tricks.getValue())));

        const threat_human = this.registerFormElement('threat_human', 'Human Reply (Maia):', 'checkbox', false);
        this.registerFormElement('threat_human_elo', 'Human Reply Rating:', 'input', 1500);
        // the rating shows while Human Reply, Playing with a Net or Second Opinion (hooked in below) asks Maia
        let second_opinion = null;
        const sync_human_reply_row = () => showRow('threat_human_elo_row',
            threat_human.getValue() || safety_net.getValue() || second_opinion?.getValue());
        follow([threat_human, safety_net], sync_human_reply_row);
        // the human reply only runs with the threat search, so a reply without it reads Off
        this.bindPairSelect('threat_view', threat_analysis, threat_human,
            {off: [false, false], arrow: [true, false], human: [true, true]});
        const simon_says_mode = this.registerFormElement('simon_says_mode', '"Hand and Brain" Mode:', 'checkbox', false);
        const autoplay = this.registerFormElement('autoplay', 'Autoplay:', 'checkbox', false);
        // Two switches, not one select: merged as "After the Game" on 24.11.2026, Grind Mode read as removed.
        // Both act only while Autoplay plays (grindTick/rematchTick) but show without it, to be found.
        const grind_mode = this.registerFormElement('grind_mode', 'Grind Mode:', 'checkbox', false);
        this.registerFormElement('grind_delay', 'Grind Delay (s):', 'input', 5);
        this.registerFormElement('grind_max_games', 'Stop After (games):', 'input', 0);
        this.registerFormElement('grind_max_day', 'Games a Day:', 'input', 0);
        this.registerFormElement('grind_idle_min', 'Stop When Away (min):', 'input', 0);
        this.registerFormElement('accept_rematch', 'Accept Rematch:', 'checkbox', false);
        follow([grind_mode], () => ['grind_delay_row', 'grind_max_games_row', 'grind_max_day_row', 'grind_idle_min_row'].forEach(id => hideRow(id, !grind_mode.getValue())));
        this.registerFormElement('premove', 'Premove:', 'checkbox', false);
        this.registerFormElement('ponder', 'Pondering:', 'checkbox', false);
        this.registerFormElement('tablebase', 'Endgame Tablebase:', 'checkbox', false);
        this.registerFormElement('mirror_ratio', 'Mirror Ratio (%):', 'input', 90);
        this.registerFormElement('refute', 'Refute Your Mistakes:', 'checkbox', false);
        second_opinion = this.registerFormElement('second_opinion', 'Second Opinion:', 'checkbox', false);
        follow([second_opinion], sync_human_reply_row);
        this.registerFormElement('human_error', 'Suggest a Human Error:', 'checkbox', false);
        this.registerFormElement('opp_prep', 'Opponent Prep:', 'checkbox', false);
        const player_book = this.registerFormElement('player_book', 'Player Book:', 'checkbox', false);
        this.registerFormElement('player_book_user', 'Player Book Account:', 'input', '');
        this.registerFormElement('player_book_wins', 'Winning Games Only:', 'checkbox', true);
        follow([player_book], () => ['player_book_user_row', 'player_book_wins_row'].forEach(id => hideRow(id, !player_book.getValue())));
        this.registerFormElement('game_log', 'Evals In Copied PGN:', 'checkbox', false);
        this.registerFormElement('session_stats', 'Session Stats:', 'checkbox', false);
        this.bindOffStepper(this.registerFormElement('auto_resign', 'Auto Resign:', 'checkbox', false),
                            this.registerFormElement('auto_resign_cp', 'Resign Below (cp):', 'input', 900), 'auto_resign_view');
        this.registerFormElement('auto_draw', 'Auto Draw Offer:', 'checkbox', false);
        this.registerFormElement('human_times', 'Human Move Times:', 'checkbox', false);
        this.registerFormElement('complexity_clock', 'Complexity Clock:', 'checkbox', false);
        this.bindOffStepper(this.registerFormElement('time_trouble', 'Time Trouble Mode:', 'checkbox', false),
                            this.registerFormElement('time_trouble_at', 'Time Trouble Below (s):', 'input', 30), 'time_trouble_view');
        this.registerFormElement('tb_path', 'Local Tablebase Folder:', 'input', '');
        const move_reason = this.registerFormElement('move_reason', 'Explain Moves:', 'checkbox', false);
        const detail = [computer_evaluation, material_balance, square_heatmap, move_reason];
        this.bindViewSelect('panel_detail_view', detail,
            () => panel_detail_of(detail.map(e => e.getValue())),
            (v) => { if (PANEL_DETAIL[v]) detail.forEach((e, i) => { if (e.getValue() !== PANEL_DETAIL[v][i]) e.setValue(PANEL_DETAIL[v][i]); }); });
        this.registerFormElement('hide_opponent', 'Hide Opponent Name:', 'checkbox', false);
        const explorer = this.registerFormElement('explorer', 'Opening Explorer:', 'checkbox', false);
        const book_play = this.registerFormElement('book_play', 'Play Book Moves:', 'checkbox', false);
        this.registerFormElement('explorer_db', 'Opening Database:', 'select', 'masters');
        this.bindPairSelect('opening_book_view', explorer, book_play,
            {off: [false, false], show: [true, false], both: [true, true], play: [false, true]});
        follow([explorer, book_play], () => hideRow('explorer_db_row', !explorer.getValue() && !book_play.getValue()));
        this.registerFormElement('playstyle', 'Playstyle:', 'select', 'balanced');
        this.registerFormElement('lichess_token', 'Lichess API token:', 'input', '');
        this.registerFormElement('background_play', 'Background Play:', 'checkbox', false);
        const help_mode = this.registerFormElement('help_mode', 'Help Mode:', 'checkbox', false);
        this.registerFormElement('humanize', 'Humanize:', 'checkbox', false);
        const humanize_target = this.registerFormElement('humanize_target_acc', 'Target Accuracy:', 'input', 0);
        // THE one rating (Maia, Humanize, the clock tables); the panel's "Play like" slider is the same key
        this.registerFormElement('maia3_elo', 'Play Like Rating:', 'input', 1500);
        // on by default: the guards can only take a planned mistake away
        this.registerFormElement('humanize_guards', 'Humanize Guards:', 'checkbox', true);
        this.registerFormElement('humanize_tc_scale', 'Scale Errors to the Clock:', 'checkbox', false);
        this.registerFormElement('humanize_maia', 'Human-Like Mistakes:', 'checkbox', true);
        const humanize_match = this.registerFormElement('humanize_match', 'Err Like Your Rating:', 'checkbox', true);
        this.bindHumanizeModel(humanize_match, humanize_target);
        this.registerFormElement('humanize_think_tc', 'Think Like Your Time Control:', 'checkbox', false);
        const clock_mode = this.registerFormElement('clock_mode', 'Clock Mode:', 'checkbox', false);
        const mirror_mode = this.registerFormElement('mirror_mode', 'Mirror Time:', 'checkbox', false);
        follow([mirror_mode], () => hideRow('mirror_ratio_row', !mirror_mode.getValue()));
        // Mirror wins when both are on (clock_aware()), so the two switches hold three states
        this.bindViewSelect('clock_pacing_view', [clock_mode, mirror_mode],
            () => (mirror_mode.getValue() ? 'mirror' : clock_mode.getValue() ? 'budget' : 'off'),
            (v) => { clock_mode.setValue(v === 'budget'); mirror_mode.setValue(v === 'mirror'); });
        const manual_mode = this.registerFormElement('manual_mode', 'Manual Mode:', 'checkbox', false);
        // Picking turns exactly one on; a stored mix shows the one that wins in the panel (Hand & Brain,
        // Help, Manual, then Autoplay).
        this.bindViewSelect('moves_view', [autoplay, help_mode, manual_mode, simon_says_mode],
            () => (simon_says_mode.getValue() ? 'hand_brain' : help_mode.getValue() ? 'help'
                : manual_mode.getValue() ? 'manual' : autoplay.getValue() ? 'autoplay' : 'off'),
            (v) => {
                autoplay.setValue(v === 'autoplay'); help_mode.setValue(v === 'help');
                manual_mode.setValue(v === 'manual'); simon_says_mode.setValue(v === 'hand_brain');
            },
            (v) => document.getElementById('premove_row')?.classList.toggle('hidden', v !== 'autoplay'));
        this.registerFormElement('opp_alert', 'Opponent Mistake Alert:', 'checkbox', false);
        this.registerFormElement('verbose_log', 'Verbose Logging:', 'checkbox', false);
        this.initClassifyChips();
        this.initOwnBook();
        this.initTablebaseFolder();
        this.initSteppers();
        this.initHumanizeMix();
        this.initHumanizeThresholds();
        this.initUiMode();
        this.initHotkeys();
        this.initPuzzleDb();
        this.initUpdater();
        this.initCopyDiagnostics();
        const puzzle_mode = this.registerFormElement('puzzle_mode', 'Puzzle Mode:', 'checkbox', false);
        // the debugger is inert without the page read (puzzleNetWanted), so debugger-only reads Off
        const puzzle_capture = this.registerFormElement('puzzle_capture', 'Read Solutions From The Page:', 'checkbox', false);
        const puzzle_capture_cdp = this.registerFormElement('puzzle_capture_cdp', 'Use The Debugger To Catch Solutions:', 'checkbox', false);
        this.bindPairSelect('puzzle_source_view', puzzle_capture, puzzle_capture_cdp,
            {off: [false, false], page: [true, false], cdp: [true, true]});
        this.registerFormElement('puzzle_auto_next', 'Auto-Next Puzzle:', 'checkbox', false);
        follow([puzzle_mode], () => hideRow('puzzle_auto_next_row', !puzzle_mode.getValue()));
        this.registerFormElement('python_autoplay_backend', 'Python Autoplay Backend:', 'checkbox', false);
        this.registerFormElement('think_time', 'Simulated Think Time (ms):', 'input', 0);
        this.registerFormElement('move_time', 'Simulated Move Time (ms):', 'input', 400);
        this.registerFormElement('drag_moves', 'Drag Pieces:', 'checkbox', false);
        this.registerFormElement('direct_moves', 'Direct Moves:', 'checkbox', false);
        bind_range_readouts([multipv_range, threads_range, memory_range]);
        this.initEngineRules(engine_select, search_mode_select, sync_budget_rows);
    }

    // the Analysis Limit rows: the mode, the slider and its readout
    initAnalysisLimit() {
        analysis_limit_fitted = null;   // a visit builds a new readout, which the fit has not seen
        const analysis_limit_mode_select = this.registerFormElement('analysis_limit_mode', 'Analysis Limit:', 'select', 'time');
        const analysis_limit_range = this.registerFormElement('analysis_limit', 'Limit Amount:', 'range', 61);
        const sync_analysis_limit = () => {
            const out = document.getElementById('analysis_limit_range')?.closest('.set-row')?.querySelector('.set-val');
            if (!out) return;
            fit_analysis_limit(out);
            out.innerText = analysis_limit_label(analysis_limit_mode_select.getValue(), analysis_limit_range.getValue());
        };
        document.getElementById('analysis_limit_range')?.addEventListener('input', sync_analysis_limit);
        follow([analysis_limit_mode_select, analysis_limit_range], sync_analysis_limit);
    }

    // Error Model in humanize_pick's order: a target over 0, then the rating, else the custom mix.
    // Target starts at 90: targets of 85 to 95 landed within about a point in the simulation.
    bindHumanizeModel(humanize_match, humanize_target) {
        let last_target = 90;
        this.bindViewSelect('humanize_model_view', [humanize_match, humanize_target],
            () => (Number(humanize_target.getValue()) > 0 ? 'target' : humanize_match.getValue() ? 'rating' : 'custom'),
            (v) => {
                const t = Number(humanize_target.getValue());
                if (t > 0) last_target = t;
                humanize_target.setValue(String(v === 'target' ? last_target : 0));
                humanize_match.setValue(v !== 'custom');
            },
            (v) => {
                document.getElementById('humanize_target_row')?.classList.toggle('hidden', v !== 'target');
                document.getElementById('humanize_custom_block')?.classList.toggle('hidden', v !== 'custom');
            });
    }

    // What the engine choice decides on this page: the budget kind stockfish.online forces, the Elo,
    // Rodent and four-player rows, a Fairy-only variant reset, and the Playstyle row.
    initEngineRules(engine_select, search_mode_select, sync_budget_rows) {
        // Playstyle needs scored lines chess.js can replay. FULL mirror of playstyle_applies() in popup.js.
        const NO_STYLE = ['cloud-chessapi', 'cloud-stockfish-online', 'remote', 'tetrarch-native', 'trapdoor-native'];
        const sync_playstyle_row = () => {
            const applies = !NO_STYLE.includes(engine_select.getValue())
                && ['chess', 'fischerandom'].includes(stored_variant());
            // `hidden`, NOT `filter-hidden`, which the search box re-toggles per keystroke
            document.getElementById('playstyle_select')?.closest('.set-row')
                ?.classList.toggle('hidden', !applies);
        };
        const on_variant = (ch, area) => { if (area === 'local' && ch.variant) sync_playstyle_row(); };
        chrome.storage.onChanged.addListener(on_variant);
        this.visit.addEventListener('abort', () => chrome.storage.onChanged.removeListener(on_variant));
        sync_playstyle_row();
        engine_select.registerChangeListener(() => {
            // stockfish.online takes only a depth: the budget (and its select) moves to Depth and back
            const budget = MephistoConfig.applyEngineBudgetRule(engine_select.getValue());
            if (search_mode_select.getValue() !== budget) {
                search_mode_select.setValue(budget);
                sync_budget_rows();
            }
            // Keep in step with NO_ELO_ENGINES and ONE_PASS_ENGINES in popup.js (the ladder checks).
            const ONE_PASS = ['maia', 'maia2', 'maia3', 'elite-leela'];
            const NO_ELO = [...ONE_PASS, 'tetrarch-native', 'trapdoor-native', 'cloud-chessapi', 'cloud-stockfish-online'];
            hideRow('elo_section', NO_ELO.includes(engine_select.getValue()));
            // keep in step with RODENT_ENGINES in popup.js (the ladder pins it)
            const RODENT = ['rodent-native'];
            hideRow('rodent_personality_section', !RODENT.includes(engine_select.getValue()));
            hideRow('fourpc_mode_section', engine_select.getValue() !== 'tetrarch-native');
            // only Fairy-only variants reset (every Stockfish plays Chess960), never while populating
            // Trap Door Chess and its engine go together
            const eng = engine_select.getValue(), had = stored_variant();
            const variant = eng === 'trapdoor-native' ? 'trapdoor'
                : had === 'trapdoor' || !(['fairy-stockfish-14-nnue', 'fairy-native'].includes(eng) || ['chess', 'fischerandom'].includes(had)) ? 'chess' : had;
            if (!this.populating && variant !== had) MephistoConfig.set('variant', JSON.stringify(variant));
            // as the panel's Engine menu: the engine that a variant's own one replaces is given back when you leave it
            if (!this.populating && eng !== this.engineWas) {
                const own = ['trapdoor-native', 'fairy-stockfish-14-nnue', 'fairy-native', 'tetrarch-native'];
                if (eng === 'trapdoor-native' && !own.includes(this.engineWas)) MephistoConfig.set('variant_prev_engine', JSON.stringify(this.engineWas || ''));
                else if (!own.includes(eng)) MephistoConfig.set('variant_prev_engine', JSON.stringify(''));
            }
            this.engineWas = eng;
            // LAST: the block above can reset the variant, which the Playstyle row depends on
            sync_playstyle_row();
        })
    }

    // The panel's own Polyglot book. Always SAY what is loaded: a silent row reads as a failed load.
    initOwnBook() {
        const say = statusLine('own_book_status');
        const sync = async () => {
            let info = null;
            try { info = await self.MephistoBooks.info(); } catch (e) { /* no store yet */ }
            $('own_book_remove')?.classList.toggle('hidden', !info);
            // names the control on THIS page (Opening Book, under its two play modes): "Book Moves" is a
            // hidden checkbox here. The count follows the panel's language, not the browser's locale.
            say(info
                ? MephistoI18n.t('set.own_book_loaded', '{name}: {count} book moves ({size}). Opening Book plays from this book under "Show + play" and "Play silently".',
                    {name: info.name, count: groupDigits(info.entries), size: MephistoI18n.bytes(info.bytes).replace(/ /g, '\u00a0')})
                : MephistoI18n.t('set.own_book_none', 'No book loaded: Opening Book plays from the online database.'));
        };
        $('own_book_load')?.addEventListener('click', () => $('own_book_file')?.click());
        $('own_book_file')?.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            try {
                say(MephistoI18n.t('set.own_book_reading', 'Reading {name}…', {name: file.name}));
                const buffer = await file.arrayBuffer();
                await self.MephistoBooks.save(file.name, buffer);
                try { chrome.runtime.sendMessage({bookChanged: true}); } catch (e2) { /* SW asleep: it re-reads on wake */ }
                await sync();
            } catch (err) {
                console.warn('Mephisto book import:', err);
                say(err && err.code ? MephistoI18n.errMsg(err) : MephistoI18n.t('set.own_book_refused', 'Refused: {why}', {why: err.message || err}), true);
            }
        });
        $('own_book_remove')?.addEventListener('click', async () => {
            try {
                await self.MephistoBooks.remove();
                try { chrome.runtime.sendMessage({bookChanged: true}); } catch (e2) { /* */ }
            } catch (err) { /* removing a missing book is fine */ }
            await sync();
        });
        sync();
    }

    // which verdicts get drawn: a stored JSON list (all by default), shown while classification is on
    initClassifyChips() {
        const host = $('live_classify_which');
        const row = $('live_classify_which_row');
        const toggle = $('live_classify_checkbox');
        const onBoard = $('class_on_board_checkbox');
        if (!host || !row) return;
        const ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced', 'tricky',
                       'inaccuracy', 'mistake', 'miss', 'blunder'];
        const COLOR = {brilliant: '#26c2a3', great: '#5c8bb0', best: '#96bc4b', excellent: '#96bc4b',
                       good: '#96af8b', book: '#a88865', forced: '#8b8987', inaccuracy: '#f7c631',
                       mistake: '#e58f2a', miss: '#ff7769', blunder: '#fa412d', tricky: '#7a66f4'};
        // the one class nobody knows yet says what it means
        const TIP = {tricky: MephistoI18n.t('rv.tip.class_tricky', 'Tricky: a Good move or an Inaccuracy that sets the opponent a hard problem, a sacrifice or a threat (a fork, a mate threat) most players at that rating would not play.')};
        let shown = ORDER.slice();
        try {
            const raw = JSON.parse(MephistoConfig.get('live_classify_which'));
            if (Array.isArray(raw)) shown = raw;
        } catch (e) { /* all verdicts */ }
        const LABEL = {brilliant: 'Brilliant', great: 'Great', best: 'Best', excellent: 'Excellent', good: 'Good', book: 'Book',
                       forced: 'Forced', tricky: 'Tricky', inaccuracy: 'Inaccuracy', mistake: 'Mistake', miss: 'Miss', blunder: 'Blunder'};
        // the chip names the verdict, not its stored key ("inaccuracy" in every language); aria-pressed
        // carries on/off for a screen reader, which the border and dot brightness do not
        const paint = () => {
            host.innerHTML = ORDER.map(k =>
                `<button type="button" class="set-chip${shown.includes(k) ? ' on' : ''}" data-k="${k}" aria-pressed="${shown.includes(k)}"${TIP[k] ? ` title="${TIP[k].replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)}"` : ''}>`
                + `<i style="background:${COLOR[k]}"></i>${MephistoI18n.t(`set.verdict.${k}`, LABEL[k])}</button>`).join('');
        };
        host.addEventListener('click', (e) => {
            const btn = e.target.closest('.set-chip');
            if (!btn) return;
            const k = btn.dataset.k;
            shown = shown.includes(k) ? shown.filter(x => x !== k) : [...shown, k];
            MephistoConfig.set('live_classify_which', JSON.stringify(shown));
            // paint() replaces the focused chip: without this a Space toggle drops focus to <body>
            const had = host.contains(document.activeElement);
            paint();
            if (had) host.querySelector(`[data-k="${k}"]`)?.focus();
        });
        this.handDrawn.push(() => shown.length === ORDER.length ? [] : [{el: host, reset: () => {
            shown = ORDER.slice();
            MephistoConfig.set('live_classify_which', JSON.stringify(shown));
            paint();
        }}]);
        const syncRow = () => { row.style.display = (toggle?.checked || onBoard?.checked) ? '' : 'none'; };
        toggle?.addEventListener('change', syncRow);
        onBoard?.addEventListener('change', syncRow);
        paint();
        syncRow();
        setTimeout(syncRow, 300);   // after the stored value has been pulled into the form
    }

    // Local Tablebases: the picked folder's handle (tb-store.js) feeds the in-browser decoder. The row
    // always SAYS its state; Chrome may drop read permission between sessions (Re-allow).
    initTablebaseFolder() {
        const say = statusLine('tb_path_status');
        const notifyWorker = () => { try { chrome.runtime.sendMessage({tbChanged: true}); } catch (e) { /* SW asleep */ } };
        // the in-browser prober stops at 5 men (TB_JS_MAX_MEN)
        const bigNote = (men) => Object.keys(men || {}).some(n => +n > 5)
            ? ' ' + MephistoI18n.t('set.tb_big_online', '6- and 7-man tables are too large to read in the browser: those positions use the native host path below, or the online lookup.')
            : '';
        // every line here follows the panel's language; the counts are grouped as every other count on
        // this page (groupDigits, 1'234): Intl grouped them 1,234 / 1.234 / 1 234 by language
        const t = (k, d, v) => MephistoI18n.t(k, d, v);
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
                const err = res?.error || '';
                if (/re-allowing/.test(err)) { say(MephistoI18n.errText('MPH-T02'), true); return; }
                if (/holds no Syzygy/.test(err)) { say(MephistoI18n.errText('MPH-T01'), true); return; }
                // the worker words these two in English; the fix itself comes from the same i18n helpers
                if (/no native engine host/.test(err)) { say(t('set.tb_no_host', 'No native engine host is installed: {fix}.', {fix: MephistoI18n.nativeSetup()}), true); return; }
                if (/predates tablebase/.test(err)) { say(t('set.tb_old_host', 'The installed native host is too old to read tablebases: {fix}.', {fix: MephistoI18n.nativeUpdate()}), true); return; }
                if (/native (engine )?host/.test(err)) { say(err, true); return; }
                if (err === 'no folder chosen') { say(t('set.tb_none', 'No folder chosen: Tablebase uses the online lookup.')); return; }
                if (!res || res.error) { say(MephistoI18n.errText('MPH-T07', {detail: res?.error || 'no answer'}), true); return; }
                if (!res.tables) { say(MephistoI18n.errText('MPH-T01'), true); return; }
                say(tablesLine(res.tables, res.men, res.route === 'browser') + (res.route === 'browser' ? bigNote(res.men) : ''));
            });
        });
        $('tb_download')?.addEventListener('click', () => downloadTablebases(say, notifyWorker));
        if (tbDownload.run?.started) tbBtn(tbDownload.run.stop ? t('set.tb_download', 'Download tables') : t('set.tb_stop', 'Stop'), !!tbDownload.run.stop);

        sync();
    }

    // ONE SELECT OVER TWO SWITCHES; `values` maps each option to the [a, b] pair it stands for. A pair
    // with no option of its own shows the first option with the same `a` (an inert `b` reads Off).
    bindPairSelect(viewId, a, b, values) {
        const keys = Object.keys(values);
        b.inert = () => !keys.some(k => values[k][0] === a.getValue() && values[k][1] === b.getValue());
        this.bindViewSelect(viewId, [a, b],
            () => keys.find(k => values[k][0] === a.getValue() && values[k][1] === b.getValue())
                ?? keys.find(k => values[k][0] === a.getValue()),
            (v) => {
                const pair = values[v];
                if (!pair) return;
                if (a.getValue() !== pair[0]) a.setValue(pair[0]);
                if (b.getValue() !== pair[1]) b.setValue(pair[1]);
            });
    }

    // ONE SELECT OVER STORED KEYS, view only: the keys stay in the row as hidden inputs, so nothing
    // migrates. `read()` names the option the keys stand for (undefined keeps the shown one),
    // `write(v)` stores option v through the keys' FormElements, `onShow(v)` shows its rows.
    bindViewSelect(viewId, elems, read, write, onShow) {
        const sel = document.getElementById(viewId);
        if (!sel || elems.some(e => !e || e.missing)) return;
        const show = () => {
            // an emptied number field mid-edit reads as its default (Error Model target 0): wait for the commit
            if (elems.some(e => e.elem?.type === 'number' && e.elem.value === '' && document.activeElement === e.elem)) return;
            const want = read() ?? sel.value;
            if (sel.value !== want) {
                sel.value = want;
                showInSelect(sel);
            }
            onShow?.(want);
        };
        sel.addEventListener('change', () => { write(sel.value); show(); });
        for (const e of elems) e.registerChangeListener(show);
        show();
    }

    // "0 = OFF" STEPPERS: a switch whose only setting is a number shows as ONE stepper. The switch stays
    // the source of truth and the number keeps the last on value, both hidden. A typed value applies
    // once in range and is clamped on leaving (typing 15 does not snap to 5); "+" from Off restores it.
    bindOffStepper(toggle, number, viewId) {
        const view = document.getElementById(viewId);
        if (!view || toggle.missing || number.missing) return;
        number.inert = () => !toggle.getValue();
        const unit = view.closest('.set-ctl')?.querySelector('.set-unit');
        const lo = Number(number.elem.min) || 1;
        const hi = number.elem.max !== '' ? Number(number.elem.max) : Infinity;
        const show = () => {
            const on = toggle.getValue();
            if (document.activeElement !== view) view.value = on ? number.getValue() : 0;
            if (unit) unit.textContent = on ? (unit.dataset.unit || '') : MephistoI18n.t('ui.off', 'Off');
        };
        const apply = (commit) => {
            const raw = view.value, n = Math.round(Number(raw));
            if (raw === '' || !Number.isFinite(n)) { if (commit) show(); return; }
            if (n <= 0) {
                if (toggle.getValue()) toggle.setValue(false);
            } else if ((n >= lo && n <= hi) || commit) {
                const v = String(Math.max(lo, Math.min(hi, n)));
                if (v !== number.getValue()) number.setValue(v);
                if (!toggle.getValue()) toggle.setValue(true);
            }
            if (commit) { view.value = toggle.getValue() ? number.getValue() : 0; show(); }
        };
        view.addEventListener('input', () => apply(false));
        view.addEventListener('change', () => apply(true));
        // runs before initSteppers' own click handler, which then adds one step to this
        view.parentElement?.querySelector('.set-step-btn[data-step="1"]')?.addEventListener('click', () => {
            if (!toggle.getValue()) view.value = Number(number.getValue()) - (Number(view.step) || 1);
        });
        follow([toggle, number], show);
    }

    // A plain stepper whose 0 means off (Forced Lines Ahead, Replies on Your Arrows) says "Off" beside
    // it at 0, like the bindOffStepper rows next to it, instead of a bare 0.
    bindZeroOff(number) {
        const unit = number.elem?.closest('.set-ctl')?.querySelector('.set-unit');
        if (number.missing || !unit) return;
        follow([number], () => {
            unit.textContent = Number(number.getValue()) === 0 ? MephistoI18n.t('ui.off', 'Off') : (unit.dataset.unit || '');
        });
    }

    // [-] value [+]: steps by the input's OWN `step` (data-step is only the direction), clamped. Fires
    // 'input' (FormElement saves on it) and 'change' (the humanize mix rows).
    initSteppers() {
        for (const btn of document.querySelectorAll('.set-step-btn')) {
            btn.addEventListener('click', () => {
                const input = btn.parentElement.querySelector('input[type=number]');
                if (!input) return;
                const step = +input.step || 1;
                let val = (+input.value || 0) + Math.sign(+btn.dataset.step || 0) * step;
                if (input.min !== '') val = Math.max(+input.min, val);
                if (input.max !== '') val = Math.min(+input.max, val);
                input.value = val;
                input.dispatchEvent(new Event('input', {bubbles: true}));
                input.dispatchEvent(new Event('change', {bubbles: true}));
            });
        }
    }

    // Hotkeys (config.hotkeys; defaults and labels in config-store.js) and macros (config.hotkey_macros).
    // Clicking a key captures the next keydown: Esc or Tab cancels, Backspace/Delete clears.
    initHotkeys() {
        const container = document.getElementById('hotkey_rows');
        const resetBtn = document.getElementById('hotkey_reset_btn');
        if (!container || !resetBtn) return; // stale cached page html
        const LABELS = Object.fromEntries(Object.entries(MephistoConfig.HOTKEY_LABELS)
            .map(([a, l]) => [a, MephistoI18n.t('hk.' + a, l)]));
        const ORDER = ['manual_play', 'manual_mode', 'autoplay', 'premove', 'explorer', 'book_play',
            // only actions the panel can perform: one with no LABELS entry renders as "undefined"
            'help_mode', 'humanize', 'clock_mode', 'mirror_mode', 'eval_bar', 'eval_history', 'live_stats', 'tablebase', 'puzzle_mode',
            'copy_fen', 'copy_pgn', 'review_game', 'copy_diagnostics', 'redetect', 'compact', 'minimize', 'bot_trick', 'panic',
            'pv_back', 'pv_forward', 'shortcuts', ...MephistoConfig.HOTKEY_CUSTOM];
        const pretty = (k) => !k ? ' - ' : MephistoConfig.hotkeyPretty(k, (key, d) => MephistoI18n.t(key, d), ' + ');
        const save = (obj) => MephistoConfig.set('hotkeys', JSON.stringify(obj));
        let bindings = MephistoConfig.hotkeys();
        // the action being rebound, or 'macro:<index>' (hotkeyOwner's format)
        let capturing = null;

        // Macros: one key, a sequence of actions picked from ORDER only, so a macro cannot hold a macro
        const macroBox = document.getElementById('hotkey_macros');
        const macroAdd = document.getElementById('hotkey_macro_add_btn');
        const macroMsg = document.getElementById('hotkey_macro_msg');
        const t = (k, d, v) => MephistoI18n.t(k, d, v);
        const MAX_STEPS = MephistoConfig.HOTKEY_MACRO_MAX_STEPS;
        let macros = MephistoConfig.hotkeyMacros();
        const saveMacros = () => MephistoConfig.set('hotkey_macros', JSON.stringify(macros));
        const say = (text) => { if (macroMsg) macroMsg.textContent = text; };
        const ownerName = (o) => o.startsWith('macro:')
            ? t('set.macro_n', 'Macro {n}', {n: Number(o.slice(6)) + 1}) : (LABELS[o] || o);
        // `id` (data-hk) names the button across rebuilds, so render() can put focus back on it
        const smallBtn = (text, onClick, id) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.dataset.hk = id;
            b.textContent = text;
            b.addEventListener('click', onClick);
            return b;
        };
        const renderMacros = () => {
            if (!macroBox) return;
            macroBox.innerHTML = '';
            macros.forEach((m, i) => {
                const row = document.createElement('div');
                row.className = 'set-key set-macro';
                const label = document.createElement('span');
                label.textContent = t('set.macro_n', 'Macro {n}', {n: i + 1});
                const cap = `macro:${i}`;
                const keyBtn = smallBtn(capturing === cap ? t('set.hk_press', 'press a key…') : pretty(m.key),
                    () => toggleCapture(cap), `m:${i}`);
                keyBtn.className = (capturing === cap) ? 'capturing' : '';
                const steps = document.createElement('span');
                steps.className = 'set-macro-steps';
                m.steps.forEach((step, j) => {
                    const sel = document.createElement('select');
                    sel.className = 'browser-default'; // Materialize would hide a select it did not init
                    sel.dataset.hk = `p:${i}:${j}`;
                    sel.add(new Option(t('set.macro_pick_step', 'Choose an action…'), '', false, !step));
                    for (const a of ORDER) sel.add(new Option(LABELS[a] || a, a, false, a === step));
                    sel.addEventListener('change', () => { m.steps[j] = sel.value; saveMacros(); });
                    steps.appendChild(sel);
                    if (m.steps.length > 1) {
                        // focus goes to the step that moved up, else the one before
                        const x = smallBtn('×', () => { m.steps.splice(j, 1); saveMacros();
                            render([`x:${i}:${j}`, `x:${i}:${j - 1}`, `p:${i}:${Math.max(0, j - 1)}`]); }, `x:${i}:${j}`);
                        x.title = t('set.macro_remove_step', 'Remove this step');
                        steps.appendChild(x);
                    }
                });
                if (m.steps.length < MAX_STEPS) {
                    // focus goes to the new step's select: picking its action is the next thing to do
                    steps.appendChild(smallBtn(t('set.macro_add_step', '+ Step'),
                        () => { m.steps.push(''); saveMacros(); render([`p:${i}:${m.steps.length - 1}`]); }, `s:${i}`));
                }
                const del = smallBtn(t('set.macro_remove', 'Remove'), () => {
                    macros.splice(i, 1); saveMacros(); capturing = null; say('');
                    render([`m:${i}`, `m:${i - 1}`, 'add']);
                }, `r:${i}`);
                row.append(label, keyBtn, steps, del);
                macroBox.appendChild(row);
            });
        };
        // a new macro starts with no key and one UNCHOSEN step: inert until both are picked
        macroAdd?.addEventListener('click', () => {
            macros.push({key: '', steps: ['']});
            saveMacros();
            capturing = `macro:${macros.length - 1}`; // straight to choosing its key
            say(captureHint());
            render([`m:${macros.length - 1}`]);
        });

        // Custom toggles: each HOTKEY_CUSTOM row also picks the checkbox setting its key flips
        let customs = MephistoConfig.hotkeyCustom();
        const saveCustoms = () => MephistoConfig.set('hotkey_custom', JSON.stringify(customs));
        const rowName = (fe) => {
            // a switch held under a combined control (bindPairSelect) names itself by its hidden input
            if (fe.elem?.hidden && fe.elem.title) return fe.elem.title;
            const lbl = fe.elem?.closest?.('.set-row')?.querySelector('.set-lbl');
            if (lbl) {
                const c = lbl.cloneNode(true);
                c.querySelectorAll('.material-icons').forEach(i => i.remove());
                const text = c.textContent.replace(/\s+/g, ' ').trim();
                if (text) return text;
            }
            return String(fe.desc || fe.name).replace(/:\s*$/, '');
        };
        // The i18n key of that name, stored beside it: the panel's shortcut sheet and toggle line say the
        // name in the CURRENT language, where the stored label stayed in the one it was picked in.
        // '' when the row's name is not one translated string (the panel then shows the label).
        const rowKey = (fe) => {
            if (fe.elem?.hidden && fe.elem.title) return fe.elem.dataset?.i18nTitle || '';
            const keyed = fe.elem?.closest?.('.set-row')?.querySelector('.set-lbl')?.querySelectorAll('[data-i18n]') || [];
            if (keyed.length !== 1) return '';
            const c = keyed[0].cloneNode(true);
            c.querySelectorAll('.material-icons').forEach(i => i.remove());
            return c.textContent.replace(/\s+/g, ' ').trim() === rowName(fe) ? keyed[0].dataset.i18n || '' : '';
        };
        const choices = () => this.formElements.filter(fe => fe.type === 'checkbox' && fe.elem)
            .map(fe => ({setting: fe.name, label: rowName(fe), key: rowKey(fe), def: fe.default === true}))
            .sort((a, b) => a.label.localeCompare(b.label));
        const customPicker = (i) => {
            const sel = document.createElement('select');
            sel.className = 'browser-default set-custom-pick';
            sel.add(new Option(t('set.custom_pick', 'Choose a setting…'), '', false, !customs[i].setting));
            const all = choices();
            for (const c of all) sel.add(new Option(c.label, c.setting, false, c.setting === customs[i].setting));
            // a slot picked before keys were stored gets its key once, so its name follows the language too
            const now = customs[i].setting && !customs[i].key && all.find(x => x.setting === customs[i].setting);
            if (now?.key) { customs[i] = now; saveCustoms(); }
            sel.addEventListener('change', () => {
                const c = choices().find(x => x.setting === sel.value);
                customs[i] = c || {setting: '', label: '', key: '', def: false};
                saveCustoms();
            });
            return sel;
        };

        // the role=status line below the macros says a capture started: the button's new text alone
        // is not announced
        const captureHint = () => t('set.hk_capture_hint', 'Press the new key. Esc or Tab cancels, Backspace clears.');
        const toggleCapture = (id) => {
            capturing = (capturing === id) ? null : id;
            say(capturing ? captureHint() : '');
            render();
        };
        const findHk = (id) => id === 'add' ? macroAdd
            : container.querySelector(`[data-hk="${id}"]`) || macroBox?.querySelector(`[data-hk="${id}"]`);
        // A rebuild destroys the focused button, and focus then falls to <body>: the ring vanishes and a
        // screen reader loses its place after every rebind. `want` lists where focus goes, first found
        // wins; by default the rebuilt copy of the focused button. Only while focus was in the editor.
        const render = (want) => {
            const had = document.activeElement;
            const inside = !!had && (had === macroAdd || container.contains(had) || !!macroBox?.contains(had));
            want = want || [had?.dataset?.hk];
            container.innerHTML = '';
            for (const action of ORDER) {
                const row = document.createElement('div');
                row.className = 'set-key';
                row.dataset.keep = 'hotkey:' + action;
                const label = document.createElement('span');
                label.textContent = LABELS[action];
                const btn = smallBtn((capturing === action) ? t('set.hk_press', 'press a key…') : pretty(bindings[action]),
                    () => toggleCapture(action), `a:${action}`);
                btn.className = (capturing === action) ? 'capturing' : '';
                row.append(label, btn);
                const ci = MephistoConfig.HOTKEY_CUSTOM.indexOf(action);
                if (ci >= 0) { row.classList.add('set-custom'); row.appendChild(customPicker(ci)); }
                container.appendChild(row);
            }
            renderMacros();
            const next = inside && want.map(id => id && findHk(id)).find(Boolean);
            if (next) next.focus();
        };
        document.addEventListener('keydown', (e) => {
            if (!capturing) return;
            // Tab ends the capture and still moves focus (not prevented): bound, it swallowed Tab on every
            // chess page, and a keyboard user could not leave a capture (Add macro starts one at once)
            // the same for a key typed into the search box: it is text, not the binding
            if (e.key === 'Tab' || e.target?.matches?.('input, textarea')) { capturing = null; say(''); return render(); }
            e.preventDefault(); e.stopPropagation();
            // a held Enter repeats into the capture it just opened: only a fresh press binds
            if (e.repeat) return;
            const mi = capturing.startsWith('macro:') ? Number(capturing.slice(6)) : -1;
            if (e.key === 'Escape') { capturing = null; say(''); return render(); }
            if (e.key === 'Backspace' || e.key === 'Delete') {
                if (mi >= 0) { macros[mi].key = ''; saveMacros(); } else { bindings[capturing] = ''; save(bindings); }
                capturing = null; say(''); return render();
            }
            // wait for the real key; AltGraph too, or no AltGr symbol (@ # | [ ] { } \ ~ €) could be bound
            if (['Control', 'Alt', 'AltGraph', 'Shift', 'Meta', 'Fn', 'Hyper', 'Super', 'Symbol', 'OS'].includes(e.key)) return;
            // A dead key (^ ´ on a German layout) reports 'Dead', an IME keystroke 'Process': stored, one
            // binding would fire for EVERY dead key or every composed letter on the game page. Refused.
            if (e.isComposing || ['Dead', 'Process', 'Unidentified'].includes(e.key)) {
                say(t('set.hk_unbindable', 'That key cannot be a hotkey: it is an accent or input-method key. Pick another key, or Esc to cancel.'));
                return;
            }
            const k = MephistoConfig.hotkeyString(e);
            // a key with another owner is REFUSED: the listener acts on the first owner it finds
            const owner = MephistoConfig.hotkeyOwner(k, mi);
            if (owner && owner !== capturing) {
                say(t('set.macro_key_clash', '{key} is already used by “{owner}” - pick another key, or Esc to cancel.',
                    {key: pretty(k), owner: ownerName(owner)}));
                return;
            }
            if (mi >= 0) { macros[mi].key = k; saveMacros(); } else { bindings[capturing] = k; save(bindings); }
            capturing = null;
            say('');
            render();
        }, {capture: true, signal: this.visit});   // left on, a capture still open rebound the next key pressed on any page
        // Reset restores the ACTION keys only. A macro keeps its steps but loses a key a restored default
        // claims, and the page says so: keeping both would leave the macro silently dead.
        resetBtn.addEventListener('click', () => {
            MephistoConfig.remove('hotkeys');
            capturing = null;
            // the DEFAULTS, not hotkeys(), which leaves an action unbound while a macro holds its key
            const taken = new Set(Object.values(MephistoConfig.HOTKEY_DEFAULTS).map(k => MephistoConfig.canonHotkey(k)));
            let cleared = 0;
            for (const m of macros) if (m.key && taken.has(m.key)) { m.key = ''; cleared++; }
            if (cleared) saveMacros();
            bindings = MephistoConfig.hotkeys();
            say(cleared ? t('set.macro_reset_cleared',
                'Hotkeys reset. {n} macro key(s) matched a restored default and were cleared - the macros are kept.',
                {n: cleared}) : '');
            render();
        });
        // no Reset per key: a default another key took meanwhile would clash (Reset Hotkeys to Defaults sorts that out)
        this.handDrawn.push(() => [
            ...[...container.children].filter((row, i) => bindings[ORDER[i]] !== MephistoConfig.canonHotkey(MephistoConfig.HOTKEY_DEFAULTS[ORDER[i]])
                || customs[MephistoConfig.HOTKEY_CUSTOM.indexOf(ORDER[i])]?.setting),
            ...(macroBox?.children || [])].map(el => ({el, reset: null})));
        // called by pullConfigValues: a stale editor state would be saved back over an Import
        this.refreshHotkeys = () => {
            bindings = MephistoConfig.hotkeys();
            macros = MephistoConfig.hotkeyMacros();
            customs = MephistoConfig.hotkeyCustom();
            capturing = null;
            render();
        };
        // later: settings registered after initHotkeys() belong in the custom pickers too
        queueMicrotask(() => { render(); this.refreshChanged?.(); });
    }

    pullConfigValues() {
        super.pullConfigValues();
        this.refreshHotkeys?.();
    }

    // the token and the folder are not defaults: Import keeps both too
    get supplied() { return ['lichess_token', 'tb_path']; }

    // Restore Defaults also clears what the page draws by hand, then reloads to redraw it all
    onResetConfigValues() {
        this.clearConfigValues(this.supplied);
        for (const k of ['humanize_top', 'humanize_second', 'humanize_third', 'humanize_fourth', 'humanize_inaccuracy',
            'humanize_mistake', 'humanize_blunder', 'humanize_cp_second', 'humanize_cp_third', 'humanize_cp_fourth',
            'humanize_cp_inaccuracy', 'humanize_cp_mistake', 'humanize_cp_blunder',
            'live_classify_which', 'hotkeys', 'hotkey_macros', 'hotkey_custom',
            'variant', 'variant_prev_engine',            // picked in the panel; the default engine plays few variants
            MephistoConfig.BUDGET_MEMO_KEY]) MephistoConfig.remove(k);   // the memo, or the old Budget comes back
        this.leaving = true;    // the Restore Defaults question already named a running job
        chrome.storage.local.remove('ui_mode', () => location.reload());
    }

    // A reload kills a running import or download, and importCsv commits in batches: the rows written
    // so far stayed and the status line then read as a complete database.
    longJobWarning() {
        return [puzzleImport.running && MephistoI18n.t('set.busy_puzzle_import',
                    'A puzzle import is still running. It stops if you go on, and only the positions read so far are kept.'),
                tbDownload.run?.started && !tbDownload.run.stop && MephistoI18n.t('set.busy_tb_download',
                    'A tablebase download is still running. It stops if you go on, and the file in progress is lost.')]
            .filter(Boolean).join(' ');
    }

    // Panel Style: a raw key, not JSON: the service worker reads it to flip chrome.action.setPopup
    initUiMode() {
        const sel = document.getElementById('ui_mode_select');
        if (!sel) return; // stale cached page html
        chrome.storage.local.get('ui_mode', ({ui_mode}) => {
            sel.value = ui_mode || 'floating';
            try { M.FormSelect.init(sel); } catch (e) { /* a browser-default select needs nothing */ }
            this.refreshChanged?.();
        });
        sel.addEventListener('change', () => chrome.storage.local.set({ui_mode: sel.value}));
        this.handDrawn.push(() => sel.value === 'floating' ? [] : [{el: sel, reset: () => {
            sel.value = 'floating';
            showInSelect(sel);
            sel.dispatchEvent(new Event('change'));
        }}]);
    }

    // Humanize move mix: seven number fields, NOT FormElements. No auto-rescaling: the Total shows what
    // is off ("90 (-10)"); the popup normalizes by the sum when picking.
    initHumanizeMix() {
        const rows = HUMANIZE_BANDS.map(([key, , dflt]) => ({key, dflt, num: document.getElementById(`${key}_mixnum`)}));
        const total = document.getElementById('humanize_mix_total');
        if (!rows.every(r => r.num) || !total) return; // stale cached page html
        const updateTotal = () => {
            const sum = rows.reduce((a, r) => a + (+r.num.value || 0), 0);
            const diff = sum - 100;
            total.textContent = (diff === 0) ? '100 ✓' : `${sum} (${diff > 0 ? '+' : ''}${diff})`;
            total.classList.toggle('ok', diff === 0);
            total.classList.toggle('off', diff !== 0);
        };

        const set = (row, val, persist = true) => {
            val = Math.min(100, Math.max(0, Math.round(+val) || 0));
            row.num.value = val;
            if (persist) MephistoConfig.set(row.key, val);
            updateTotal();
            this.updateHumanizeSummary();
        };

        rows.forEach(r => {
            set(r, storedNumber(r.key, r.dflt), false); // opening the page writes nothing
            r.num.addEventListener('change', () => set(r, r.num.value));
        });
        this.handDrawn.push(() => rows.filter(r => +r.num.value !== r.dflt).map(r => ({el: r.num, reset: () => set(r, r.dflt)})));
    }

    // The whole mix's accuracy, weighted by share and normalized by the ACTUAL sum, not 100: the popup
    // picks proportionally, so this is what an off-100 mix will really play.
    updateHumanizeSummary() {
        const cell = document.getElementById('humanize_mix_summary');
        if (!cell) return; // stale cached page html
        const num = (id) => +document.getElementById(id)?.value || 0;
        let share = 0, acc = 0, drop = 0;
        for (const [mixKey, cpKey] of HUMANIZE_BANDS) {
            const s = num(`${mixKey}_mixnum`);
            if (s <= 0) continue; // a category never played contributes nothing, not a zero
            const q = moveQuality(cpKey ? num(`${cpKey}_num`) : 0);
            share += s;
            acc += s * q.acc;
            drop += s * q.drop;
        }
        cell.textContent = share > 0
            ? qualityText(acc / share, drop / share)
            : ' - ';
    }

    // per-category centipawn thresholds, each with a live moveQuality() readout
    initHumanizeThresholds() {
        const rows = HUMANIZE_BANDS.slice(1).map(([, key, , dflt]) => ({
            key, dflt,
            num: document.getElementById(`${key}_num`),
            readout: document.getElementById(`${key}_readout`),
        }));
        if (!rows.every(r => r.num && r.readout)) return; // stale cached page html

        const readoutText = (loss) => {
            const {acc, drop} = moveQuality(loss);
            return qualityText(acc, drop);
        };
        const set = (row, val, persist = true) => {
            // whole centipawns: a 5cp snap showed the 377 default as 375, a boundary nobody could type
            val = Math.min(800, Math.max(0, Math.round(+val) || 0));
            row.num.value = val;
            row.readout.textContent = readoutText(val);
            if (persist) MephistoConfig.set(row.key, val);
            this.updateHumanizeSummary();
        };
        rows.forEach(r => {
            set(r, storedNumber(r.key, r.dflt), false);
            r.num.addEventListener('change', () => set(r, r.num.value));
        });
        this.handDrawn.push(() => rows.filter(r => +r.num.value !== r.dflt).map(r => ({el: r.num, reset: () => set(r, r.dflt)})));
        // the top move gives up nothing, but reads in the same "acc · drop" form as the rows under it
        const top = document.getElementById('humanize_top_readout');
        if (top) top.textContent = readoutText(0);
        // the mix populates first, so its summary saw empty cp fields
        this.updateHumanizeSummary();
    }

    initCopyDiagnostics() {
        const btn = document.getElementById('copy_diag_btn');
        const status = document.getElementById('copy_diag_status');
        if (!btn || !status) return; // stale cached page html
        const t = (k, d, v) => MephistoI18n.t(k, d, v);
        btn.addEventListener('click', () => {
            status.textContent = t('set.diag_collecting', 'Collecting…');
            chrome.runtime.sendMessage({diagnostics: {site: 'settings page'}}, async (res) => {
                if (chrome.runtime.lastError || !res || res.error) {
                    // the reason stays the technical text: it is what a bug report needs
                    status.textContent = t('set.diag_failed', 'Could not collect diagnostics: {why}',
                        {why: chrome.runtime.lastError?.message || res?.error || 'no answer'});
                    return;
                }
                try {
                    await navigator.clipboard.writeText(res.report);
                    status.textContent = t('set.diag_copied', 'Copied - {n} lines. Paste it into your report.',
                        {n: groupDigits(res.report.split('\n').length)});
                } catch (e) {
                    status.textContent = t('set.diag_clipboard', 'Collected, but the clipboard refused: {why}', {why: e.message || e});
                }
            });
        });
    }

    // Self-update. The setting is what the user chose; the permission is only a capability.
    initUpdater() {
        const [cb, checkBtn, folderBtn, installBtn, rollbackBtn, resumeBtn, status] = ['auto_update_checkbox',
            'update_check_btn', 'update_folder_btn', 'update_install_btn', 'update_rollback_btn', 'update_resume_btn',
            'update_status'].map($);
        if (!cb || !checkBtn || !folderBtn || !installBtn || !status) return; // stale cached page html

        const say = (line) => { status.textContent = line; };
        const t = (k, d, v) => MephistoI18n.t(k, d, v);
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
                + (changed && !e.partial ? ' ' + MephistoI18n.t('err.nothing_changed', 'Nothing was changed.') : '');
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
            if (back && rollbackBtn) rollbackBtn.textContent = t('set.roll_back_to', 'Roll Back to v{version}', {version: back.version});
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
            const kept = res.backedUp ? ' ' + t('set.upd_kept', 'You can roll back to v{version} from this page if it misbehaves.', {version: res.from}) : '';
            say(t('set.upd_installed', 'Installed v{version} over v{from} - {files} files.', {version: res.installed, from: res.from, files: res.files})
                + kept + ' ' + reloading());
            return true;
        }, t('set.upd_install_failed', 'Update failed, and nothing was changed'));
        installBtn.addEventListener('click', runInstall);

        rollbackBtn?.addEventListener('click', () => act(async () => {
            const res = await MephistoUpdater.rollback(say);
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
                document.getElementById('updates')?.scrollIntoView({block: 'center'});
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

    // Puzzle database import. HERE because a File cannot survive chrome.runtime.sendMessage, and this
    // page writes the same IndexedDB the service worker reads.
    initPuzzleDb() {
        const btn = document.getElementById('puzzle_db_btn');
        const file = document.getElementById('puzzle_db_file');
        const status = document.getElementById('puzzle_db_status');
        if (!btn || !file || !status) return; // stale cached page html
        const t = (k, d, v) => MephistoI18n.t(k, d, v);
        // counts grouped as the panel's NPS readout (VIS-FORMATS-4); minutes with the language's decimal mark
        const n = (x, d = 0) => d ? MephistoI18n.num(x, d) : groupDigits(x);
        // by id, so a running import reaches the page on screen after a re-init
        const say = (line) => {
            puzzleImport.line = line;
            const el = document.getElementById('puzzle_db_status');
            if (el) el.textContent = line;
        };
        // ALL the Remove buttons: importCsv commits in batches, so a Remove mid-import keeps only the tail
        const busy = (on) => ['puzzle_db_btn', 'puzzle_db_clear_btn', 'puzzle_db_clear_li_btn', 'puzzle_db_clear_cc_btn']
            .map(id => document.getElementById(id)).filter(Boolean).forEach(b => { b.disabled = on; });
        const idle = async () => {
            try {
                const c = await PuzzleDB.count();
                const parts = [];
                if (c.li) parts.push(`${n(c.li)} Lichess`);
                if (c.cc) parts.push(`${n(c.cc)} Chess.com`);
                status.textContent = parts.length
                    ? t('set.pz_loaded', '{counts} puzzle positions loaded. Puzzle Mode plays the known solution.', {counts: parts.join(' · ')})
                    : t('set.pz_none', 'No puzzle database loaded - Puzzle Mode uses the engine.');
            } catch (e) {
                console.warn('Mephisto puzzle database:', e);
                status.textContent = MephistoI18n.errText('MPH-P04');
            }
        };
        if (puzzleImport.running) { busy(true); status.textContent = puzzleImport.line; } else idle();
        btn.addEventListener('click', () => file.click());
        const wireClear = (id, site, label) => {
            document.getElementById(id)?.addEventListener('click', async () => {
                // Remove sits next to Load, and undoing a misclick means the CSV file and up to half an
                // hour of import: ask first. Nothing stored, or a store that cannot be counted (the
                // MPH-P04 line, where Remove is the way out), removes without asking.
                let have = 0;
                try { const c = await PuzzleDB.count(site); have = site ? c : c.total; } catch (e) { /* unreadable */ }
                if (have && !confirm(site
                    ? t('set.pz_remove_confirm', 'Remove {count} {site} puzzle positions? Loading them again needs the CSV file and can take up to half an hour.', {count: n(have), site: label})
                    : t('set.pz_remove_all_confirm', 'Remove all {count} puzzle positions? Loading them again needs the CSV files and can take up to half an hour.', {count: n(have)}))) return;
                status.textContent = site ? t('set.pz_removing', 'Removing {site}…', {site: label}) : t('set.pz_removing_all', 'Removing all…');
                try { await PuzzleDB.clear(site); } catch (e) { /* reported by idle() */ }
                idle();
            });
        };
        wireClear('puzzle_db_clear_btn');
        wireClear('puzzle_db_clear_li_btn', 'li', 'Lichess');
        wireClear('puzzle_db_clear_cc_btn', 'cc', 'Chess.com');
        file.addEventListener('change', async () => {
            const f = file.files[0];
            file.value = ''; // re-picking the SAME file must fire 'change' again
            if (!f) return;
            // the published file is .zst, and DecompressionStream does gzip and deflate only
            if (/\.zst$/i.test(f.name)) {
                status.textContent = MephistoI18n.errText('MPH-P01');
                return;
            }
            puzzleImport.running = true;
            busy(true);
            say(t('set.pz_reading', 'Reading… (this takes roughly half an hour for the Lichess file; leave this page open)'));
            try {
                const t0 = Date.now();
                // SAN -> UCI for the chess.com rows, here: the service worker has no chess.js
                const sanToUci = (fen, sans) => {
                    try {
                        const g = new Chess('chess', fen);
                        const out = [];
                        for (const san of sans) {
                            const mv = g.move(san);
                            if (!mv) return null;
                            out.push(mv.from + mv.to + (mv.promotion || ''));
                        }
                        return out;
                    } catch (e) {
                        return null; // skip the row
                    }
                };
                // Percentage and ETA by BYTES read of f.size: the job runs about half an hour, and the
                // row count alone could not tell 5% from 95%.
                const res = await PuzzleDB.importCsv(f, ({rows, kept, bytes, size}) => {
                    const secs = (Date.now() - t0) / 1000;
                    const frac = size > 0 ? Math.min(1, (bytes || 0) / size) : 0;
                    const eta = frac > 0 ? n(Math.ceil(secs * (1 - frac) / frac / 60)) : '?';
                    say(t('set.pz_importing', 'Importing… {pct}% · {kept} positions from {rows} puzzles · {rate} puzzles/s · {mins} min, about {eta} min left',
                        {pct: n(Math.floor(frac * 100)), kept: n(kept), rows: n(rows), rate: n(secs > 0 ? rows / secs : 0),
                         mins: n(secs / 60, 1), eta}));
                }, {sanToUci});
                if (!res.kept) {
                    say(MephistoI18n.errText('MPH-P03'));
                    return;
                }
                // COUNT, not `kept`: two puzzles can share a position, the key
                const stored = await PuzzleDB.count(res.site);
                const which = res.site === 'cc' ? 'Chess.com' : 'Lichess';
                say(t('set.pz_done', 'Done - {stored} {site} puzzle positions loaded from {rows} puzzles. Puzzle Mode will play the known solution.',
                    {stored: n(stored), site: which, rows: n(res.rows)}));
            } catch (e) {
                console.warn('Mephisto puzzle import:', e);
                say(MephistoI18n.errText('MPH-P02'));
            } finally {
                puzzleImport.running = false;
                busy(false);
            }
        });
    }
}

const generalPage = new GeneralSettings();
// Closing or reloading the tab mid-job asks too; Restore Defaults and Import asked already (`leaving`).
globalThis.addEventListener?.('beforeunload', (e) => {
    if (generalPage.leaving || !generalPage.longJobWarning()) return;
    e.preventDefault();
    e.returnValue = '';     // older Chrome shows the prompt only with returnValue set
});

define({
    title: 'General Settings',
    page: generalPage
});
