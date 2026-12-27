import { FormElement } from "./FormElement.js";

// stored raw, not as JSON, so an import's JSON check would refuse a file carrying one
const RAW_KEYS = ['ui_mode', 'mephisto_installed_version'];
// This machine's, not settings: never exported, and an import neither writes nor clears them (a
// credential, self-rebuilding records, an OS-account path, speed flags, the migration marker).
const MACHINE_KEYS = ['__cfg_migrated', 'lichess_token', 'calibrate_pending', 'calibrated', 'engine_advised', 'session_totals', 'player_book_cache', 'tb_path', ...RAW_KEYS];

let named = 0;   // for the ids nameControls gives

export class SettingsPage {
    constructor() {
        if (this.constructor === SettingsPage) {
            throw new Error("Can't instantiate abstract class!");
        }
        this.formElements = [];
    }

    init() {
        throw new Error("init() must be implemented!");
    }

    // `visit`: ends when options.js opens another page. A load it ended while it waited wires nothing, and
    // what outlives the page's markup (a listener on the document, an observer) goes with it.
    async onInit(visit = new AbortController().signal) {
        this.visit = visit;
        this.formElements = [];   // require.js caches the page object: one instance per visit
        this.handDrawn = [];      // see changedRows

        // reading before the cache is ready gave stale values, which the next change wrote back
        await MephistoConfig.ready;
        await window.mephistoApplyLanguage?.();
        if (visit.aborted) return;

        // asked first, like Import of an empty file: one misclick beside Export wiped every setting,
        // hotkey, macro and the Humanize mix, with no undo
        document.getElementById('reset_btn')?.addEventListener('click', async () => {
            if (!confirm([this.longJobWarning(), MephistoI18n.t('set.restore_confirm',
                'Put every setting on this page back to its default? This cannot be undone. Use Export Settings first to keep a copy.')]
                .filter(Boolean).join('\n\n'))) return;
            // an unread store refuses the removals, and the reload after them would hide that
            if (MephistoConfig.unread && !await MephistoConfig.init()) return alert(MephistoI18n.errText('MPH-S05'));
            this.onResetConfigValues();
        });

        const importFile = document.getElementById('import_file');
        document.getElementById('export_btn')?.addEventListener('click', () => this.onExportConfigValues());
        document.getElementById('import_btn')?.addEventListener('click', () => importFile?.click());
        importFile?.addEventListener('change', async () => {
            if (importFile.files[0]) await this.onImportConfigValues(importFile.files[0]);
            importFile.value = ''; // re-selecting the SAME file must fire 'change' again
        });

        this.init();
        this.wireSteppers();
        this.nameControls();
        MephistoI18n.apply(document); // markup init() built
        this.decorateTooltips();
        this.wireAdvanced();
        this.wireFilter();
        this.pullConfigValues();
    }

    // An info icon (options.css draws it) on every tooltipped label, after translation, which writes the label.
    // A settings label flows as text, so a wrapped label ends in its icon; whitespace before the icon (a
    // legacy row's, or before a separate .set-tip) would let it wrap alone onto a line of its own, so it
    // goes (the CSS margin is the gap).
    decorateTooltips() {
        for (const el of document.querySelectorAll('.tooltipped[data-tooltip]')) {
            let icon = el.querySelector('.info-tooltip');      // legacy rows already have one
            if (!icon) {
                icon = document.createElement('i');
                icon.className = 'info-tooltip';
                icon.setAttribute('aria-hidden', 'true');
                el.appendChild(icon);
            }
            if (!el.closest('.set-lbl')) continue;
            const glued = el.classList.contains('set-tip') ? el : icon;
            for (let t = glued.previousSibling; t && t.nodeType === 3; t = glued.previousSibling) {
                if (t.textContent.trim()) { t.textContent = t.textContent.trimEnd(); break; }
                t.remove();
            }
        }
    }

    // [-] value [+]: one step of the input's OWN `step` (data-step is the direction), inside its limits. Fires
    // 'input' (FormElement saves on it) and 'change'. A listener that has to come first (a stepper resting on
    // Off) is set in init(). Uses no `this`: Game Review calls it with null.
    wireSteppers() {
        for (const btn of document.querySelectorAll('.set-step-btn')) {
            btn.addEventListener('click', () => {
                const input = btn.parentElement.querySelector('input[type=number]');
                if (!input) return;
                let val = (+input.value || 0) + Math.sign(btn.dataset.step) * (+input.step || 1);
                if (input.min !== '') val = Math.max(+input.min, val);
                if (input.max !== '') val = Math.min(+input.max, val);
                if (val === +input.value) return;
                input.value = val;
                input.dispatchEvent(new Event('input', {bubbles: true}));
                input.dispatchEvent(new Event('change', {bubbles: true}));
            });
        }
    }

    // EACH CONTROL IS NAMED BY ITS ROW, for screen readers and voice control: the row's text has no tie to it,
    // so a number box was "edit, 0" and a switch only "On" or "Off". By id, so the name follows the language.
    // Uses no `this`: Game Review calls it with null.
    nameControls() {
        const name = (controls, ...labels) => {
            for (const c of controls) {
                if (c.title || c.hasAttribute('aria-label')) continue;   // two controls in one row: each has its own
                c.setAttribute('aria-labelledby', labels.map(l => (l.id ||= `set_name_${++named}`)).join(' '));
            }
        };
        for (const row of document.querySelectorAll('.set-row')) {
            const label = row.querySelector('.set-lbl span');
            if (label) name(row.querySelectorAll('.set-ctl input, .set-ctl select, .set-ctl textarea'), label);
        }
        // the Humanize table: the row's category, then the column's heading
        for (const table of document.querySelectorAll('.set-mix')) {
            const heads = table.querySelectorAll('th');
            for (const tr of table.querySelectorAll('tr')) [...tr.children].forEach((cell, i) => name(cell.querySelectorAll('input'), tr.children[0], heads[i]));
        }
        // as in the panel: no Tab stop, the arrow keys do the same in the box between them
        for (const b of document.querySelectorAll('.set-step-btn')) {
            const up = b.dataset.step > 0;
            b.dataset.i18nAria = up ? 'panel.aria.increase' : 'panel.aria.decrease';
            b.setAttribute('aria-label', up ? MephistoI18n.t('panel.aria.increase', 'Increase') : MephistoI18n.t('panel.aria.decrease', 'Decrease'));
            b.tabIndex = -1;
        }
    }

    // ADVANCED, PER SECTION: .set-adv holding .set-adv-btn and .set-adv-body. Closed by default, state
    // remembered in localStorage; a block whose rows are all hidden marks itself empty. The search box
    // opens a matching block without touching that state. Uses no `this`: Game Review calls it with null.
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
            const refreshEmpty = () => {
                const any = [...body.querySelectorAll('.set-row, .an-f')]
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

    // Names of things the user supplied (a token, a folder): Restore Defaults keeps them, and they get no Reset.
    get supplied() { return []; }

    // THE ROWS THAT DIFFER FROM THEIR DEFAULTS, each with what puts it back (null: nothing here does). A row
    // of one select over several settings puts all of them back. `handDrawn` holds a function per control that
    // is no FormElement, answering [{el, reset}] for what it changed. A FormElement's `inert()` says that its
    // value does nothing now (the number kept behind a stepper on Off): not a change.
    changedRows(ROWS) {
        const rows = new Map();
        const add = (el, reset) => {
            const row = el?.closest(ROWS);
            if (row) rows.set(row, reset ? [...(rows.get(row) || []), reset] : rows.get(row) || null);
        };
        for (const f of this.formElements) {
            const stored = f.missing || f.inert?.() ? null : MephistoConfig.get(f.name);
            let value = f.default;
            if (stored) try { value = JSON.parse(stored); } catch { /* unreadable shows the default */ }
            if (JSON.stringify(value) !== JSON.stringify(f.default)) add(f.elem, this.supplied.includes(f.name) ? null : () => this.resetToDefault(f));
        }
        for (const changed of this.handDrawn) for (const {el, reset} of changed()) add(el, reset);
        return rows;
    }

    // A default that follows the engine is not stored: it would be the wrong one after the next change of engine.
    resetToDefault(f) {
        if (!f.followsEngine) return f.setValue(f.default);
        MephistoConfig.remove(f.name);
        this.pullConfigValues([f]);
    }

    // A SEARCH BOX OVER THE ROWS. A row matches on its name AND its help; a section whose heading
    // matches keeps all its rows. Sections with no surviving row fold away, and so do their entries in
    // the side contents (#toc); a search with no hit at all says so (#settings_filter_none).
    wireFilter() {
        const box = document.getElementById('settings_filter');
        if (!box) return;
        // one setting each; .set-mix is the Humanize table, a row as a whole
        const ROWS = '.set-row, .set-key, .set-mix';
        let mo = null;
        // "Changed only": the rows that differ from their defaults, with a Reset each. A row put back stays in
        // view until the switch goes off, so the page does not move under the pointer.
        const only = document.getElementById('settings_changed');
        const kept = new Set(), resetButtons = new Map();
        const keyOf = r => r.dataset.keep || r;   // a row its page draws again (a hotkey) goes by name
        const isOnly = () => only?.getAttribute('aria-pressed') === 'true';
        const seen = r => !r.classList.contains('filter-hidden') && offered(r);
        const offered = r => !r.closest?.('.hidden') && r.style?.display !== 'none';   // another setting hides it: it does nothing now
        const markChanged = () => {
            if (!only) return;
            const rows = this.changedRows(ROWS);
            only.textContent = MephistoI18n.t('set.changed_only', 'Changed only ({n})', {n: [...rows.keys()].filter(offered).length});
            if (!isOnly()) { rows.clear(); kept.clear(); }
            // a button that stays keeps its element, and so the keyboard focus on it
            for (const [row, b] of resetButtons) if (!rows.get(row)) { b.remove(); resetButtons.delete(row); }
            for (const [row, resets] of rows) {
                kept.add(keyOf(row));
                if (!resets) continue;
                let b = resetButtons.get(row);
                if (!b) {
                    b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'set-btn set-reset';
                    b.addEventListener('click', () => {   // the click then bubbles to `changed` below
                        const all = [...resetButtons].filter(([r]) => seen(r)).map(([, x]) => x), next = all[all.indexOf(b) + 1] || only;
                        b._resets.forEach(f => f());
                        next.focus({preventScroll: true});
                    });
                    resetButtons.set(row, b);
                    (row.querySelector('.set-mix-reset') || row).appendChild(b);
                }
                b.textContent = MephistoI18n.t('set.reset_one', 'Reset');   // each time: the language can change
                b._resets = resets;
            }
        };
        const apply = () => {
            const q = box.value.trim().toLowerCase(), changedOnly = isOnly(), active = !!q || changedOnly;
            document.getElementById('form_container')?.classList.toggle('filtering', active);   // every section, not only the open one
            const headHit = new Set();
            if (q) for (const sec of document.querySelectorAll('.set-sec')) {
                const h = sec.querySelector('.set-h');
                if (h && h.textContent.toLowerCase().includes(q)) headHit.add(sec);
            }
            // EVERY row on the page: not every row sits inside a .set-sec
            for (const row of document.querySelectorAll(ROWS)) {
                const hay = row.textContent.toLowerCase();
                row.classList.toggle('filter-hidden', (!!q && !hay.includes(q) && !headHit.has(row.closest('.set-sec')))
                    || (changedOnly && !kept.has(keyOf(row))));
            }
            // A block another setting keeps hidden (Appearance's custom arrow colours, shown only under
            // Palette = Custom) answers through that setting's row and a hint: its own rows cannot be seen,
            // and "threat" found nothing on a page that has a Threat colour.
            for (const block of document.querySelectorAll('[data-filter-via]')) {
                const hit = !!q && !changedOnly && block.classList.contains('hidden')
                    && [...block.querySelectorAll(ROWS)].some(r => !r.classList.contains('filter-hidden'));
                if (hit) document.getElementById(block.getAttribute('data-filter-via'))?.classList.toggle('filter-hidden', false);
                const hint = document.getElementById(block.getAttribute('data-filter-hint'));
                if (hint) hint.hidden = !hit;
            }
            // a match only counts where it can be seen, or a hidden row holds its section open bare
            for (const adv of document.querySelectorAll('.set-adv')) {
                const hit = active && [...adv.querySelectorAll(ROWS)].some(seen);
                adv.classList.toggle('set-adv-match', hit);
                adv.classList.toggle('filter-hidden', active && !hit);
                adv._render?.();
            }
            // one that never held rows is left alone
            for (const sec of document.querySelectorAll('.set-sec')) {
                const rows = [...sec.querySelectorAll(ROWS)];
                if (rows.length) sec.classList.toggle('filter-hidden', active && !rows.some(seen));
            }
            // a miss left the box over a blank page, and the contents linked to the folded sections
            const none = document.getElementById('settings_filter_none');
            if (none && only) none.textContent = q || !changedOnly ? MephistoI18n.t('set.filter_none', 'No setting on this page matches this search.')
                : MephistoI18n.t('set.changed_none', 'Every setting shown on this page is at its default.');
            if (none) none.hidden = !active || [...document.querySelectorAll(ROWS)].some(r => seen(r) && !r.closest?.('.filter-hidden'));
            for (const a of document.getElementById('toc')?.querySelectorAll?.('a[href^="#"]') || []) {
                const id = a.getAttribute('href').slice(1);
                const secs = [...document.querySelectorAll('.set-sec')].filter(s => (s.getAttribute?.('data-tab') || s.getAttribute?.('id')) === id);
                (a.closest('li') || a).classList.toggle('filter-hidden', secs.length > 0 && secs.every(s => s.classList.contains('filter-hidden')));
            }
            mo?.takeRecords(); // the folds just written are this filter's own, not the page's
        };
        box.addEventListener('input', apply);
        const changed = () => { markChanged(); if (isOnly()) apply(); };
        only?.addEventListener('click', (e) => {
            e.stopPropagation();
            only.setAttribute('aria-pressed', String(!isOnly()));
            markChanged();
            apply();
        });
        // whatever a person does to a control ends in one of these, after its own handlers ran
        for (const type of ['input', 'change', 'click', 'keyup']) if (only) document.getElementById('form_container')?.addEventListener(type, (e) => { if (e.target !== box) changed(); });
        this.refreshChanged = changed;
        // The folds are a snapshot: a row the page later un-hides re-runs the filter while it is in use.
        if (typeof MutationObserver === 'function') {
            mo = new MutationObserver((records) => {
                if (!box.value.trim() && !isOnly()) return;
                if (records.some(r => r.target.matches?.(ROWS) || r.target.querySelector?.(ROWS))) apply();
            });
            mo.observe(document.getElementById('content') || document.body,
                {subtree: true, attributes: true, attributeFilter: ['class', 'style']});
            this.visit.addEventListener('abort', () => mo.disconnect());
        }
    }

    // `keep`: registered names that are things the user supplied, not settings to reset
    clearConfigValues(keep = []) {
        for (const {name} of this.formElements) {
            if (!keep.includes(name)) MephistoConfig.remove(name);
        }
    }

    pullConfigValues(elements = this.formElements) {
        // A READ: persisting setValue's events would save a select's fallback over a stored value
        // that has no <option>.
        this.populating = true;
        try {
            for (const formElement of elements) {
                // a stored value that is not JSON shows the default
                let value = formElement.default;
                const stored = MephistoConfig.get(formElement.name);
                if (stored) try { value = JSON.parse(stored); } catch { /* keep the default */ }
                formElement.setValue(value);
            }
        } finally {
            this.populating = false;
        }
        this.refreshChanged?.();
    }

    // The ONE place a form value becomes the stored JSON string (invalid JSON throws in the panel at
    // boot). getValue() returns a STRING for input/range/select, so the coercion happens here.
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
            // a number field mid-edit passes through '' (the default): saving it pushed a target
            // accuracy of 0 (= off). Leaving the field saves the default then.
            if (formElement.elem?.type === 'number' && formElement.elem.value === '' && document.activeElement === formElement.elem) return;
            const value = this.serializeValue(formElement);
            const save = () => MephistoConfig.set(formElement.name, value);
            // after a failed read this one change waits for the next read; the page is rebuilt with the rest
            if (MephistoConfig.unread) MephistoConfig.init().then(save); else save();
        });
        this.formElements.push(formElement);
        return formElement;
    }

    // A job this page runs that a reload would cut short, as one sentence for a confirm(); '' when none.
    // Restore Defaults and Import both reload the page.
    longJobWarning() {
        return '';
    }

    onResetConfigValues() {
        this.clearConfigValues();
        this.pullConfigValues();
    }

    // Export EVERY setting, not just this page's: plenty was never on a form. The stored JSON strings
    // round-trip byte-for-byte through import.
    async onExportConfigValues() {
        let all;
        // a file holding {} looked like a backup, and importing it put everything back to its default
        try { all = await chrome.storage.local.get(null); } catch (e) { alert(MephistoI18n.errText('MPH-S05')); return; }
        // every setting is a JSON string; the worker's bookkeeping is not, and import refuses it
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
        // A wrong file must not half-apply: a file with no JSON STRING is not ours; non-string values
        // (older exports' bookkeeping) are skipped.
        const entries = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? Object.entries(obj) : null;
        const strings = entries && entries.filter(([, v]) => typeof v === 'string');
        if (!entries || (entries.length && !strings.length)) {
            alert(MephistoI18n.errText('MPH-S02'));
            return;
        }
        obj = Object.fromEntries(strings);
        for (const k of MACHINE_KEYS) delete obj[k];
        const broken = Object.entries(obj).find(([, v]) => { try { JSON.parse(v); return false; } catch (e) { return true; } });
        if (broken) {
            alert(MephistoI18n.errText('MPH-S03', {key: broken[0]}));
            return;
        }
        // an all-default profile's export: asked first rather than done on a stray {}
        if (!Object.keys(obj).some(k => !k.startsWith('__')) && !confirm(MephistoI18n.t('set.import_empty',
            'This file holds no settings. Importing it puts every setting back to its default. Continue?'))) return;
        const busy = this.longJobWarning();
        if (busy && !confirm(busy + '\n\n' + MephistoI18n.t('set.import_anyway', 'Import the settings file anyway?'))) return;
        // IMPORT RESTORES, IT DOES NOT MERGE: a default is not stored, so unnamed settings go back to default.
        // Unread, there is no telling which those are, and the store takes no write.
        let have = null;
        try {
            if (!MephistoConfig.unread || await MephistoConfig.init()) have = await chrome.storage.local.get(null);
        } catch (e) { /* unreadable: said below */ }
        if (!have) { alert(MephistoI18n.errText('MPH-S05')); return; }
        const went = async (writes) => !(await Promise.all(writes)).includes(false);
        // through MephistoConfig: its sync cache updates now, not on an onChanged pullConfigValues races.
        // The removals come second: a full disk refuses the values but not those, and what the file does
        // not name was gone with nothing imported.
        // the reload below would show the old values under an "Imported" message
        if (!await went(Object.entries(obj).map(([k, v]) => MephistoConfig.set(k, v)))
            || !await went(Object.entries(have).filter(([k, v]) => typeof v === 'string' && !(k in obj) && !MACHINE_KEYS.includes(k))
                .map(([k]) => MephistoConfig.remove(k)))) { alert(MephistoI18n.errText('MPH-S04')); return; }
        this.pullConfigValues();
        alert(MephistoI18n.t('set.imported_n', 'Imported {n} settings. Open panels pick them up on their next move; reload the game tab to apply an engine change now.',
            {n: Object.keys(obj).filter(k => !k.startsWith('__')).length}));
        // the hand-drawn parts (Humanize mix, hotkeys) only read storage when the page is built
        this.leaving = true;    // asked above: the page's beforeunload guard must not ask again
        if (typeof location !== 'undefined') location.reload();
    }
}
