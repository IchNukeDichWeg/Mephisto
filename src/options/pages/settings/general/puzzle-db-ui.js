// The puzzle database of the General page: loading the CSV files and removing what they left.
const {t, count: groupDigits} = MephistoI18n;

// the import outlives a re-init on new markup, so its state lives at module scope (loaded once per tab)
const puzzleImport = {running: false, line: ''};

// Puzzle database import. HERE because a File cannot survive chrome.runtime.sendMessage, and this
// page writes the same IndexedDB the service worker reads.
function initPuzzleDb() {
    const btn = document.getElementById('puzzle_db_btn');
    const file = document.getElementById('puzzle_db_file');
    const status = document.getElementById('puzzle_db_status');
    if (!btn || !file || !status) return; // stale cached page html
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

export {initPuzzleDb, puzzleImport};
