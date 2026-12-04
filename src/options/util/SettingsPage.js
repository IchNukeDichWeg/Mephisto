import { FormElement } from "./FormElement.js";

const RAW_KEYS = ['ui_mode', 'mephisto_installed_version'];

export class SettingsPage {
    resetButton;
    formElements;

    constructor() {
        if (this.constructor === SettingsPage) {
            throw new Error("Can't instantiate abstract class!");
        }
        this.formElements = [];
    }

    init() {
        throw new Error("init() must be implemented!");
    }

    // `isCurrent`: options.js's test that this is still the newest page load. A load superseded while
    // it waited below must not wire anything: the markup in #content is the newer load's, which wires
    // its own (audit 3.1.331 OPTIONSFRAMEWORK-1). So every listener is added after the awaits.
    async onInit(isCurrent = () => true) {
        // require.js caches the page object, so this runs on the same instance per visit. Kept, the
        // old controls stayed registered and their listeners fired too: N returns to Analysis meant
        // N times its four engine reloads on every open.
        this.formElements = [];

        // chrome.storage.local is the source of truth (the panel writes only there). Wait for the
        // cache before touching the forms -- reading early gave stale values, and any later change
        // then pushed those stale values back, silently reverting settings made in the panel.
        await MephistoConfig.ready;
        // Translate before init(): Materialize snapshots select options and tooltip text when it
        // initialises them, so a page translated afterwards would show half the old language.
        await window.mephistoApplyLanguage?.();
        if (!isCurrent()) return;

        // Guarded, like every other lookup in this class: a page that has no reset button (the
        // Analysis page is one -- there is nothing on it to reset) would otherwise throw HERE and
        // take the whole page down before a single control was registered. Same failure shape as
        // the missing-control bug in FormElement, and the same answer.
        this.resetButton = document.getElementById('reset_btn');
        this.resetButton?.addEventListener('click', () => this.onResetConfigValues());

        // Export/import live on the General page only (they're global, not per-page), so guard: the
        // Appearance page shares this class and has no such buttons.
        const exportBtn = document.getElementById('export_btn');
        const importBtn = document.getElementById('import_btn');
        const importFile = document.getElementById('import_file');
        exportBtn?.addEventListener('click', () => this.onExportConfigValues());
        importBtn?.addEventListener('click', () => importFile?.click());
        importFile?.addEventListener('change', async () => {
            if (importFile.files[0]) await this.onImportConfigValues(importFile.files[0]);
            importFile.value = ''; // re-selecting the SAME file must fire 'change' again
        });

        this.init();
        MephistoI18n.apply(document); // the page's own markup, which only exists after init()
        this.decorateTooltips();
        this.wireAdvanced();
        this.wireFilter();
        this.pullConfigValues();
    }

    // A DESCRIPTION NOBODY CAN FIND IS NOT A DESCRIPTION. v3.1.249 gave every setting a tooltip and
    // they were invisible in practice (user report): most rows had no marker to hover, only a
    // handful of legacy rows carried the info icon, the Appearance page never called M.Tooltip.init
    // at all, and Materialize waited a full second before showing anything. So: one info icon on
    // every tooltipped label, initialised HERE for whatever page this is, at a delay that feels
    // like a hover rather than a wait. Runs after init() and after translation, so the icon is
    // never re-translated away and the tooltip text Materialize snapshots is the final one.
    decorateTooltips() {
        for (const el of document.querySelectorAll('.tooltipped[data-tooltip]')) {
            if (el.querySelector('.info-tooltip')) continue;      // legacy rows already have one
            const icon = document.createElement('i');
            icon.className = 'material-icons info-tooltip';
            icon.textContent = 'info';
            el.appendChild(icon);
        }
        M.Tooltip.init(document.querySelectorAll('.tooltipped'), {enterDelay: 250});
    }

    // ADVANCED, PER SECTION. The rows a person sets once or never sit at the end of their section
    // inside <div class="set-adv" data-adv="<section id>">: a <button class="set-adv-btn"> and a
    // <div class="set-adv-body"> holding ordinary rows, ids and bindings unchanged. Closed by default,
    // and each section's open/closed state is remembered in this page's localStorage. That is a
    // convenience, so every read and write is guarded: a profile that refuses storage just starts
    // closed. A block whose rows are all hidden by their parent toggle hides itself, so an empty
    // "Advanced" never sits under a section. The search box opens a block that holds a match (see
    // wireFilter) without touching the remembered state.
    wireAdvanced() {
        for (const adv of document.querySelectorAll('.set-adv')) {
            const btn = adv.querySelector(':scope > .set-adv-btn');
            const body = adv.querySelector(':scope > .set-adv-body');
            if (!btn || !body) continue;
            const key = 'mephisto.set_adv.' + (adv.dataset.adv || adv.closest('.set-sec')?.id || 'page');
            let open = false;
            try { open = localStorage.getItem(key) === '1'; } catch (e) { /* closed is the default */ }
            const render = () => {
                const shown = open || adv.classList.contains('set-adv-match');
                btn.setAttribute('aria-expanded', String(shown));
                body.hidden = !shown;
            };
            // a row hidden by its parent (class `hidden` or an inline display:none) does not count
            const refreshEmpty = () => {
                const any = [...body.querySelectorAll('.set-row')]
                    .some(r => !r.classList.contains('hidden') && r.style.display !== 'none');
                adv.classList.toggle('set-adv-empty', !any);
            };
            btn.addEventListener('click', () => {
                open = btn.getAttribute('aria-expanded') !== 'true';
                adv.classList.remove('set-adv-match');
                try { localStorage.setItem(key, open ? '1' : '0'); } catch (e) { /* this visit only */ }
                render();
            });
            new MutationObserver(refreshEmpty).observe(body, {subtree: true, attributes: true, attributeFilter: ['class', 'style']});
            adv._render = render;
            render();
            refreshEmpty();
        }
    }

    // A SEARCH BOX OVER THE ROWS. Over a hundred controls on General alone: typing "premove" should get
    // you there faster than scrolling does. Matching is over everything a person can see about a row
    // -- its label AND its tooltip -- so "engine strength" finds the Elo cap even though neither word
    // is in its label. A section whose heading matches keeps all of its rows ("hotkey" finds the
    // Hotkeys section, whose rows never say the word). Sections with no surviving row fold away,
    // headings included; emptying the box puts everything back. Lives here because every page built
    // on this class gets it by carrying one <input id="settings_filter"> and nothing else.
    wireFilter() {
        const box = document.getElementById('settings_filter');
        if (!box) return;
        this._filterWired = true;
        // The words a person reads: an icon font's ligature renders as a glyph, so its text is left
        // out. Kept, the "info" on every tooltipped label made "info" match 56 rows on General alone.
        const words = (el) => [...el.childNodes].map(n => n.nodeType === 3 ? n.nodeValue
            : (n.nodeType === 1 && !n.classList.contains('material-icons')) ? words(n) : '').join('');
        // A hotkey binding is a row too: general.js builds each one as a .set-key, and a filter
        // that skipped them folded the Hotkeys section away on "flip" or "copy fen".
        const ROWS = '.set-row, .set-key';
        let mo = null;
        const apply = () => {
            const q = box.value.trim().toLowerCase();
            const headHit = new Set();
            if (q) for (const sec of document.querySelectorAll('.set-sec')) {
                const h = sec.querySelector('.set-h');
                if (h && words(h).toLowerCase().includes(q)) headHit.add(sec);
            }
            // EVERY row on the page, not rows-inside-sections: the two builds' markup does not
            // agree on which rows sit inside a .set-sec, and a row the loop never visits is a row
            // the filter can never hide (measured on the fork: fourteen of them stayed visible).
            for (const row of document.querySelectorAll(ROWS)) {
                const hay = (words(row) + ' ' +
                    [...row.querySelectorAll('[data-tooltip]')].map(el => el.getAttribute('data-tooltip')).join(' '))
                    .toLowerCase();
                row.classList.toggle('filter-hidden', !!q && !hay.includes(q) && !headHit.has(row.closest('.set-sec')));
            }
            // A match only counts where it can be seen. A row hidden by the page itself (class `hidden`
            // on it or on a parent, like Appearance's custom arrow colours under Palette = Default)
            // kept its section open as a bare heading. The row's own match stays, and the observer
            // below re-runs this when the page un-hides it, so its Advanced block and section unfold.
            const seen = r => !r.classList.contains('filter-hidden') && !r.closest?.('.hidden') && r.style?.display !== 'none';
            // an Advanced block opens while it holds a match and folds away while it holds none;
            // emptying the box hands it back to the state the person left it in
            for (const adv of document.querySelectorAll('.set-adv')) {
                const hit = !!q && [...adv.querySelectorAll(ROWS)].some(seen);
                adv.classList.toggle('set-adv-match', hit);
                adv.classList.toggle('filter-hidden', !!q && !hit);
                adv._render?.();
            }
            // a section folds when none of ITS rows survived; one that never held rows (About and
            // its kin) is not the filter's business
            for (const sec of document.querySelectorAll('.set-sec')) {
                const rows = [...sec.querySelectorAll(ROWS)];
                if (rows.length) sec.classList.toggle('filter-hidden', !!q && !rows.some(seen));
            }
            mo?.takeRecords(); // the folds just written are this filter's own, not the page's
        };
        box.addEventListener('input', apply);
        // The fold state above is a snapshot. When the page later shows a row it had hidden (After the
        // Game = New game un-hides Grind Delay inside the Autoplay Advanced block), the block or
        // section that folded around it stayed display:none until the query was edited. So a class
        // or style change on a row, or on anything holding one, re-runs the filter while it is in use.
        // A dropdown or tooltip animating holds no row and is ignored. The observer outlives a route
        // change (#content keeps its node), so a box that left the page disconnects it.
        if (typeof MutationObserver === 'function') {
            mo = new MutationObserver((records) => {
                if (box.isConnected === false) { mo.disconnect(); return; }
                if (!box.value.trim()) return;
                if (records.some(r => r.target.matches?.(ROWS) || r.target.querySelector?.(ROWS))) apply();
            });
            mo.observe(document.getElementById('content') || document.body,
                {subtree: true, attributes: true, attributeFilter: ['class', 'style']});
        }
    }

    // `keep`: registered names that are not settings to reset but things the user supplied (see
    // General's onResetConfigValues).
    clearConfigValues(keep = []) {
        this.formElements.forEach(formElement => {
            if (!keep.includes(formElement.name)) MephistoConfig.remove(formElement.name);
        });
    }

    pullConfigValues() {
        // Populating the form is a READ. setValue dispatches change/input so the page's own listeners
        // (section visibility and so on) stay in step, but those same events reach the persist
        // listener below -- so merely OPENING this page wrote every field back. That is harmless when
        // the value round-trips, and destructive when it does not: a stored value with no <option>
        // renders as the fallback, and the fallback was then saved over the real setting. Suppress
        // persistence for the duration; a genuine edit happens after this returns.
        this.populating = true;
        try {
            this.formElements.forEach(formElement => {
                const stored = MephistoConfig.get(formElement.name);
                formElement.setValue(stored ? JSON.parse(stored) : formElement.default);
            });
        } finally {
            this.populating = false;
        }
    }

    // The ONE place a form value becomes the JSON string the rest of the extension stores. Both call
    // sites used to hand-build it -- `"${value}"` for strings, the raw value otherwise -- which is
    // not JSON in two ordinary cases: a number field left empty (or typed into badly) stores the
    // empty string, and a string containing a double quote stores broken JSON. Either one throws in
    // the panel's JSON.parse at boot, and the field it belongs to is not the only casualty.
    // getValue() returns a STRING for input/range/select regardless of what the default's type says,
    // so the coercion has to happen here rather than being assumed upstream.
    serializeValue(formElement) {
        const raw = formElement.getValue();
        if (formElement.valueType === 'number') {
            const n = Number(raw);
            return JSON.stringify((raw === '' || !Number.isFinite(n)) ? formElement.default : n);
        }
        if (formElement.valueType === 'string') return JSON.stringify(String(raw));
        return JSON.stringify(raw); // boolean (checkbox) -- already the right type
    }

    registerFormElement(name, description, type, defaultValue) {
        const formElement = new FormElement(name, description, type, defaultValue);
        formElement.registerChangeListener(() => {
            if (this.populating) return; // a form being filled from storage must not write back
            // A number field being typed into passes through '' (Backspace over "90" before "85", or
            // a partial like "9e" that the browser reports as ''), which reads as the default. Saving
            // that pushed a target accuracy of 0 (= off) to the panel mid-edit. Leaving the field
            // fires FormElement's 'change', which writes the default back and saves it then.
            if (formElement.elem?.type === 'number' && formElement.elem.value === '' && document.activeElement === formElement.elem) return;
            MephistoConfig.set(formElement.name, this.serializeValue(formElement));
        });
        this.formElements.push(formElement);
        return formElement;
    }

    onResetConfigValues() {
        this.clearConfigValues();
        this.pullConfigValues();
    }

    // Export EVERY setting, not just this page's form elements: the point is that a reinstall or a
    // second machine restores the whole config, and plenty of it (panel geometry, per-site state)
    // was never on a form. Values are the JSON strings the store already holds, so it round-trips
    // byte-for-byte through import.
    async onExportConfigValues() {
        let all;
        try { all = await chrome.storage.local.get(null); } catch (e) { all = {}; }
        // internal marker: exporting it would suppress the one-time localStorage migration on a
        // fresh install that imports this
        delete all.__cfg_migrated;
        // EVERY SETTING IN THIS STORE IS A JSON STRING. The service worker also keeps bookkeeping
        // beside them that is not: startup timings as an array, the last update check as an object,
        // a couple of boolean flags. Exporting those produced a file that our own import then
        // refused as "not a Mephisto settings file" -- so the round trip was broken on every
        // install whose worker had ever run, which is all of them. They are not settings either:
        // none of them should follow anyone to another machine.
        for (const [k, v] of Object.entries(all)) if (typeof v !== 'string') delete all[k];
        // A CREDENTIAL never goes in the file. This export exists to be moved between machines and
        // pasted into issues, and a lichess token in one is a token in someone else's hands. The
        // field is one paste to refill on the other machine.
        delete all.lichess_token;
        // ...and neither does anything that is a RECORD rather than a setting. The session totals are
        // this machine's day, and the cached player book is a username and somebody's whole opening
        // repertoire -- up to 400KB of it. Both are JSON strings, so the filter above keeps them; both
        // rebuild themselves on the other machine, and neither belongs in a file pasted into an issue.
        delete all.session_totals;
        delete all.player_book_cache;
        // A folder path names the OS account, and this file gets pasted into issues. It also means
        // nothing on another machine.
        delete all.tb_path;
        // The one-time calibration offer and engine advice measure THIS machine's speed. Carried over,
        // a fast desktop's spent flags cancelled both on a slow laptop, the case they exist for.
        // Raw 'true'/'false' strings, so the filter above keeps them.
        delete all.calibrate_pending;
        delete all.calibrated;
        delete all.engine_advised;
        // These two are stored raw, not as JSON, so a file carrying one was refused by its own import
        // (MPH-S03). The installed version would also suppress the update offer on another machine.
        for (const k of RAW_KEYS) delete all[k];
        const url = URL.createObjectURL(new Blob([JSON.stringify(all, null, 2)], {type: 'application/json'}));
        const a = document.createElement('a');
        a.href = url;
        a.download = 'mephisto-settings.json';
        a.click();
        URL.revokeObjectURL(url);
    }

    async onImportConfigValues(file) {
        let obj;
        try {
            obj = JSON.parse(await file.text());
        } catch (e) {
            alert(MephistoI18n.errText('MPH-S01'));
            return;
        }
        // A hand-edited or wrong file shouldn't half-apply and leave the config in a mixed state.
        // The store holds JSON STRINGS for every setting, so a file with none of them isn't ours.
        // Exports made before the export dropped the worker's non-string bookkeeping (17.07 to
        // 15.08.2026) still carry it: an array, an object, flags. Our own file, so those values are
        // skipped the way the export now skips them, instead of refusing the whole backup.
        const entries = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? Object.entries(obj) : null;
        const strings = entries && entries.filter(([, v]) => typeof v === 'string');
        if (!entries || (entries.length && !strings.length)) {
            alert(MephistoI18n.errText('MPH-S02'));
            return;
        }
        obj = Object.fromEntries(strings);
        // Files written before these left the export still carry them: skipped, so the backup works.
        for (const k of RAW_KEYS) delete obj[k];
        // The same things the export leaves out are this machine's, not settings: a credential, its own
        // records, its tablebase folder, its one-time calibration and engine-advice flags. Import
        // neither writes nor clears them. Older files still carry some (tb_path in exports from 25.08
        // to 02.11.2026, the session totals and player book before 12.09.2026, the flags until
        // 3.1.337), and writing them replaced this machine's folder with the other machine's path.
        const KEEP = ['__cfg_migrated', 'lichess_token', 'calibrate_pending', 'calibrated', 'engine_advised', 'session_totals', 'player_book_cache', 'tb_path', ...RAW_KEYS];
        for (const k of KEEP) delete obj[k];
        // ...and every one of those strings has to BE JSON, or the panel's JSON.parse throws on it at
        // boot and takes more than that one setting down with it.
        const broken = Object.entries(obj).find(([, v]) => { try { JSON.parse(v); return false; } catch (e) { return true; } });
        if (broken) {
            alert(MephistoI18n.errText('MPH-S03', {key: broken[0]}));
            return;
        }
        // IMPORT RESTORES, IT DOES NOT MERGE. A setting at its default is not stored, so it is not in
        // the file -- and merging left whatever this machine had in its place (Help Mode or Autoplay
        // stayed on after importing a file from a setup where they were off). Settings the file does
        // not name go back to their defaults. KEEP (above) stays put.
        let have = {};
        try { have = await chrome.storage.local.get(null); } catch (e) { /* nothing to clear */ }
        for (const [k, v] of Object.entries(have)) {
            if (typeof v === 'string' && !(k in obj) && !KEEP.includes(k)) MephistoConfig.remove(k);
        }
        // Set through MephistoConfig, not chrome.storage directly: it updates the SYNC cache now,
        // rather than waiting on the async onChanged that pullConfigValues would otherwise race.
        for (const [k, v] of Object.entries(obj)) MephistoConfig.set(k, v);
        this.pullConfigValues();
        alert(MephistoI18n.t('set.imported_n', 'Imported {n} settings. Open panels pick them up on their next move; reload the game tab to apply an engine change now.',
            // the __ keys are config-store migration markers: carried over, but not settings to count
            {n: Object.keys(obj).filter(k => !k.startsWith('__')).length}));   // audit 3.1.333 OPTIONSPAGES-7
        // the parts of this page drawn by hand (Humanize mix, thresholds, hotkeys) only read storage
        // when the page is built, and showed their old values until a manual reload
        if (typeof location !== 'undefined') location.reload();
    }
}
