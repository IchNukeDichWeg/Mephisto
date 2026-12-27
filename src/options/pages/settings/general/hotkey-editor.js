// The hotkey editor of the General page: one key per action, the macros and the custom toggles.
const {t} = MephistoI18n;

// Hotkeys (config.hotkeys; defaults and labels in config-store.js) and macros (config.hotkey_macros).
// Clicking a key captures the next keydown: Esc or Tab cancels, Backspace/Delete clears.
function initHotkeys(page) {
    const container = document.getElementById('hotkey_rows');
    const resetBtn = document.getElementById('hotkey_reset_btn');
    if (!container || !resetBtn) return; // stale cached page html
    const LABELS = Object.fromEntries(Object.entries(MephistoConfig.HOTKEY_LABELS)
        .map(([a, l]) => [a, t('hk.' + a, l)]));
    const ORDER = ['manual_play', 'manual_mode', 'autoplay', 'premove', 'explorer', 'book_play',
        // only actions the panel can perform: one with no LABELS entry renders as "undefined"
        'help_mode', 'humanize', 'clock_mode', 'mirror_mode', 'eval_bar', 'eval_history', 'live_stats', 'tablebase', 'puzzle_mode',
        'copy_fen', 'copy_pgn', 'review_game', 'copy_diagnostics', 'redetect', 'compact', 'minimize', 'bot_trick', 'panic',
        'pv_back', 'pv_forward', 'shortcuts', ...MephistoConfig.HOTKEY_CUSTOM];
    const pretty = (k) => !k ? ' - ' : MephistoConfig.hotkeyPretty(k, (key, d) => t(key, d), ' + ');
    const save = (obj) => MephistoConfig.set('hotkeys', JSON.stringify(obj));
    let bindings = MephistoConfig.hotkeys();
    // the action being rebound, or 'macro:<index>' (hotkeyOwner's format)
    let capturing = null;

    // Macros: one key, a sequence of actions picked from ORDER only, so a macro cannot hold a macro
    const macroBox = document.getElementById('hotkey_macros');
    const macroAdd = document.getElementById('hotkey_macro_add_btn');
    const macroMsg = document.getElementById('hotkey_macro_msg');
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
        const text = lbl?.textContent.replace(/\s+/g, ' ').trim();
        if (text) return text;
        return String(fe.desc || fe.name).replace(/:\s*$/, '');
    };
    // The i18n key of that name, stored beside it: the panel's shortcut sheet and toggle line say the
    // name in the CURRENT language, where the stored label stayed in the one it was picked in.
    // '' when the row's name is not one translated string (the panel then shows the label).
    const rowKey = (fe, name) => {
        if (fe.elem?.hidden && fe.elem.title) return fe.elem.dataset?.i18nTitle || '';
        const keyed = fe.elem?.closest?.('.set-row')?.querySelector('.set-lbl')?.querySelectorAll('[data-i18n]') || [];
        if (keyed.length !== 1) return '';
        return keyed[0].textContent.replace(/\s+/g, ' ').trim() === name ? keyed[0].dataset.i18n || '' : '';
    };
    const choices = () => page.formElements.filter(fe => fe.type === 'checkbox' && fe.elem)
        .map(fe => { const label = rowName(fe); return {setting: fe.name, label, key: rowKey(fe, label), def: fe.default === true}; })
        .sort((a, b) => a.label.localeCompare(b.label));
    const customPicker = (i, all) => {
        const sel = document.createElement('select');
        sel.className = 'set-custom-pick';
        sel.add(new Option(t('set.custom_pick', 'Choose a setting…'), '', false, !customs[i].setting));
        for (const c of all) sel.add(new Option(c.label, c.setting, false, c.setting === customs[i].setting));
        // a slot picked before keys were stored gets its key once, so its name follows the language too
        const now = customs[i].setting && !customs[i].key && all.find(x => x.setting === customs[i].setting);
        if (now?.key) { customs[i] = now; saveCustoms(); }
        sel.addEventListener('change', () => {
            const c = all.find(x => x.setting === sel.value);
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
        const all = choices();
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
            if (ci >= 0) { row.classList.add('set-custom'); row.appendChild(customPicker(ci, all)); }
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
    }, {capture: true, signal: page.visit});   // left on, a capture still open rebound the next key pressed on any page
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
    page.handDrawn.push(() => [
        ...[...container.children].filter((row, i) => bindings[ORDER[i]] !== MephistoConfig.canonHotkey(MephistoConfig.HOTKEY_DEFAULTS[ORDER[i]])
            || customs[MephistoConfig.HOTKEY_CUSTOM.indexOf(ORDER[i])]?.setting),
        ...(macroBox?.children || [])].map(el => ({el, reset: null})));
    // called by pullConfigValues, which draws the editor the first time too: every setting is registered
    // by then. After an Import, a stale editor state would be saved back over it.
    page.refreshHotkeys = () => {
        bindings = MephistoConfig.hotkeys();
        macros = MephistoConfig.hotkeyMacros();
        customs = MephistoConfig.hotkeyCustom();
        capturing = null;
        render();
    };
}

export {initHotkeys};
