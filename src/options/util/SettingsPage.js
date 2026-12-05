import { FormElement } from "./FormElement.js";

// Stored raw, not as JSON, so an import's JSON check would refuse a file carrying one; the installed
// version would also suppress the update offer on another machine.
const RAW_KEYS = ['ui_mode', 'mephisto_installed_version'];
// This machine's, not settings: never exported, and an import neither writes nor clears them. A
// credential (the export gets pasted into issues), records that rebuild themselves (session totals,
// the cached player book of up to 400KB), a folder path that names the OS account, the one-time
// calibration and engine-advice flags that measure this machine's speed, and the config-store
// migration marker (carried over, it would suppress the migration on a fresh install).
const MACHINE_KEYS = ['__cfg_migrated', 'lichess_token', 'calibrate_pending', 'calibrated', 'engine_advised', 'session_totals', 'player_book_cache', 'tb_path', ...RAW_KEYS];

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
    // it waited must not wire anything (the markup is the newer load's), so every listener is added
    // after the awaits.
    async onInit(isCurrent = () => true) {
        // require.js caches the page object, so this runs on the same instance per visit: the old
        // controls must not stay registered with their listeners.
        this.formElements = [];

        // chrome.storage.local is the source of truth (the panel writes only there). Reading before
        // the cache is ready gave stale values, which the next change then wrote back.
        await MephistoConfig.ready;
        // Translate before init(): Materialize snapshots select options and tooltip text when it
        // initialises them.
        await window.mephistoApplyLanguage?.();
        if (!isCurrent()) return;

        // Every lookup is guarded: Analysis has no reset button, Appearance no export/import.
        this.resetButton = document.getElementById('reset_btn');
        this.resetButton?.addEventListener('click', () => this.onResetConfigValues());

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

    // One info icon on every tooltipped label, so a description has something visible to hover, and a
    // 250 ms delay instead of Materialize's full second. Runs after init() and translation, so the icon
    // is never translated away and the tooltip text Materialize snapshots is the final one.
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

    // ADVANCED, PER SECTION: <div class="set-adv" data-adv="<section id>"> holding a
    // <button class="set-adv-btn"> and a <div class="set-adv-body"> of ordinary rows. Closed by default;
    // each block's state is remembered in localStorage, guarded, so a profile that refuses storage just
    // starts closed. A block whose rows are all hidden marks itself empty. The search box opens a block
    // holding a match (wireFilter) without touching the remembered state. Uses no `this`: Game Review
    // calls it with this = null.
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

    // A SEARCH BOX OVER THE ROWS, for any page carrying <input id="settings_filter">. A row matches on
    // its label AND its tooltip ("engine strength" finds the Elo cap); a section whose heading matches
    // keeps all its rows ("hotkey"). Sections with no surviving row fold away; an empty box restores all.
    wireFilter() {
        const box = document.getElementById('settings_filter');
        if (!box) return;
        this._filterWired = true;
        // The words a person reads: an icon font's ligature renders as a glyph, so its text is left
        // out (or "info" would match every tooltipped label).
        const words = (el) => [...el.childNodes].map(n => n.nodeType === 3 ? n.nodeValue
            : (n.nodeType === 1 && !n.classList.contains('material-icons')) ? words(n) : '').join('');
        // a hotkey binding (general.js's .set-key) is a row too
        const ROWS = '.set-row, .set-key';
        let mo = null;
        const apply = () => {
            const q = box.value.trim().toLowerCase();
            const headHit = new Set();
            if (q) for (const sec of document.querySelectorAll('.set-sec')) {
                const h = sec.querySelector('.set-h');
                if (h && words(h).toLowerCase().includes(q)) headHit.add(sec);
            }
            // EVERY row on the page, not rows inside sections: not every row sits inside a .set-sec
            for (const row of document.querySelectorAll(ROWS)) {
                const hay = (words(row) + ' ' +
                    [...row.querySelectorAll('[data-tooltip]')].map(el => el.getAttribute('data-tooltip')).join(' '))
                    .toLowerCase();
                row.classList.toggle('filter-hidden', !!q && !hay.includes(q) && !headHit.has(row.closest('.set-sec')));
            }
            // A match only counts where it can be seen: a row the page hides (class `hidden` on it or a
            // parent) must not hold its section open as a bare heading. The observer below re-runs
            // this when the page un-hides it.
            const seen = r => !r.classList.contains('filter-hidden') && !r.closest?.('.hidden') && r.style?.display !== 'none';
            // an Advanced block opens while it holds a match and folds away while it holds none;
            // emptying the box hands it back to the state the person left it in
            for (const adv of document.querySelectorAll('.set-adv')) {
                const hit = !!q && [...adv.querySelectorAll(ROWS)].some(seen);
                adv.classList.toggle('set-adv-match', hit);
                adv.classList.toggle('filter-hidden', !!q && !hit);
                adv._render?.();
            }
            // a section folds when none of ITS rows survived; one that never held rows is left alone
            for (const sec of document.querySelectorAll('.set-sec')) {
                const rows = [...sec.querySelectorAll(ROWS)];
                if (rows.length) sec.classList.toggle('filter-hidden', !!q && !rows.some(seen));
            }
            mo?.takeRecords(); // the folds just written are this filter's own, not the page's
        };
        box.addEventListener('input', apply);
        // The folds are a snapshot: when the page later un-hides a row (Grind Delay under After the
        // Game = New game), a class or style change on a row, or on anything holding one, re-runs the
        // filter while it is in use. The observer outlives a route change (#content keeps its node),
        // so a box that left the page disconnects it.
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
    // General's onResetConfigValues)
    clearConfigValues(keep = []) {
        for (const {name} of this.formElements) {
            if (!keep.includes(name)) MephistoConfig.remove(name);
        }
    }

    pullConfigValues() {
        // Populating the form is a READ. setValue dispatches change/input so the page's own listeners
        // stay in step, but persisting them would save a select's fallback over a stored value that
        // has no <option>. A genuine edit happens after this returns.
        this.populating = true;
        try {
            for (const formElement of this.formElements) {
                // A stored value that is not JSON (written by something else) shows the default, and
                // the fields after it still load.
                let value = formElement.default;
                const stored = MephistoConfig.get(formElement.name);
                if (stored) try { value = JSON.parse(stored); } catch { /* keep the default */ }
                formElement.setValue(value);
            }
        } finally {
            this.populating = false;
        }
    }

    // The ONE place a form value becomes the JSON string the extension stores: anything that is not
    // valid JSON throws in the panel's JSON.parse at boot. getValue() returns a STRING for
    // input/range/select whatever the default's type, so the coercion happens here.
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
            if (this.populating) return;
            // A number field being typed into passes through '' (Backspace over "90" before "85"),
            // which reads as the default: saving it mid-edit pushed a target accuracy of 0 (= off).
            // Leaving the field fires FormElement's 'change', which saves the default then.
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

    // Export EVERY setting, not just this page's form elements: plenty of the config (panel geometry,
    // per-site state) was never on a form. Values are the JSON strings the store already holds, so
    // they round-trip byte-for-byte through import.
    async onExportConfigValues() {
        let all;
        try { all = await chrome.storage.local.get(null); } catch (e) { all = {}; }
        // Every setting is a JSON string. The worker's bookkeeping beside them is not (timings as an
        // array, the last update check as an object, flags), and our own import refuses such a file.
        for (const [k, v] of Object.entries(all)) if (typeof v !== 'string') delete all[k];
        for (const k of MACHINE_KEYS) delete all[k];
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
        // A wrong file must not half-apply. Every setting is a JSON STRING, so a file with none of them
        // is not ours; non-string values (older exports carried the worker's bookkeeping) are skipped.
        const entries = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? Object.entries(obj) : null;
        const strings = entries && entries.filter(([, v]) => typeof v === 'string');
        if (!entries || (entries.length && !strings.length)) {
            alert(MephistoI18n.errText('MPH-S02'));
            return;
        }
        obj = Object.fromEntries(strings);
        // older files still carry some machine keys: skipped, so the backup works
        for (const k of MACHINE_KEYS) delete obj[k];
        // every value has to BE JSON, or the panel's JSON.parse throws on it at boot
        const broken = Object.entries(obj).find(([, v]) => { try { JSON.parse(v); return false; } catch (e) { return true; } });
        if (broken) {
            alert(MephistoI18n.errText('MPH-S03', {key: broken[0]}));
            return;
        }
        // A file with no settings is the export of an all-default profile: importing it puts every
        // setting back to its default, so that is asked first rather than done on a stray {}.
        if (!Object.keys(obj).some(k => !k.startsWith('__')) && !confirm(MephistoI18n.t('set.import_empty',
            'This file holds no settings. Importing it puts every setting back to its default. Continue?'))) return;
        // IMPORT RESTORES, IT DOES NOT MERGE. A setting at its default is not stored, so it is not in
        // the file: settings the file does not name go back to their defaults. Machine keys stay put.
        let have = {};
        try { have = await chrome.storage.local.get(null); } catch (e) { /* nothing to clear */ }
        for (const [k, v] of Object.entries(have)) {
            if (typeof v === 'string' && !(k in obj) && !MACHINE_KEYS.includes(k)) MephistoConfig.remove(k);
        }
        // Through MephistoConfig, not chrome.storage: it updates the sync cache now, rather than on the
        // async onChanged that pullConfigValues would otherwise race.
        for (const [k, v] of Object.entries(obj)) MephistoConfig.set(k, v);
        this.pullConfigValues();
        alert(MephistoI18n.t('set.imported_n', 'Imported {n} settings. Open panels pick them up on their next move; reload the game tab to apply an engine change now.',
            // the __ keys are config-store migration markers: carried over, but not settings to count
            {n: Object.keys(obj).filter(k => !k.startsWith('__')).length}));
        // the parts of this page drawn by hand (Humanize mix, thresholds, hotkeys) only read storage
        // when the page is built
        if (typeof location !== 'undefined') location.reload();
    }
}
