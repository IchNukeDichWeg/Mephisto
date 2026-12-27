// Hotkeys: what each action does in the panel, the key shown beside each quick setting, the shortcut
// sheet and the custom toggles. The content script owns the keydown listener and calls do_hotkey.
// Split out of popup.js, which calls this factory with its `popup` object and takes the exports.
self.MephistoParts.hotkeys = function (popup) {

const {i18n, send_engine_uci, panel_body, manual_play, copy_to_button, current_pgn, review_game,
    copy_diagnostics, set_idle_reason, pv_walk_back, pv_walk_forward, on_computer_play_page, run_bot_trick,
    toggle_compact, move_owners_off, panel_reload} = popup;

// Hotkeys: the content script owns the keydown listener and calls do_hotkey. Toggles flip the
// quick-settings checkbox and fire its change event, reusing all its wiring.
const HOTKEY_TOGGLES = { // setting, and its hotkey action -> its checkbox in quick settings
    autoplay: 'qs_autoplay', premove: 'qs_premove', help_mode: 'qs_help', humanize: 'qs_humanize',
    clock_mode: 'qs_clock', mirror_mode: 'qs_mirror', manual_mode: 'qs_manual',
    eval_bar: 'qs_evalbar', eval_history: 'qs_evalhist', live_stats: 'qs_livestats',
    tablebase: 'qs_tablebase', puzzle_mode: 'qs_puzzle',
    explorer: 'qs_explorer', book_play: 'qs_book',
};
// "Alt+a" -> "Alt+A", " " -> "Space" in the panel's language (for the little "(A)" hint on each toggle)
function hotkey_pretty(k) {
    return MephistoConfig.hotkeyPretty(k, (key, d) => i18n(key, d));
}
// One style for every shortcut hint: quick-settings rows and the title bar's two buttons. The colour
// is set per place (popup.css .qs-hk, the bar's own below), not by opacity: opacity:0.5 on the
// label colour left the hints at 2.3:1 to 3.8:1, under the 4.5:1 small text needs. No margin either:
// an inline one beats the .qs-hk margin-left:auto that puts the row hints in one column at the right edge.
const HOTKEY_HINT_CSS = 'font-size:0.82em';

// A row hint that pushes its label onto a second line is hidden: Russian "Режим подсказки (H)" wrapped
// and made its row taller than its neighbours. The label is what the row is for, and the key is still
// on the shortcut sheet. A label that wraps without the hint keeps it, the hint is not the cause.
function fit_hotkey_hint(label) {
    const hk = label.querySelector('.qs-hk');
    const text = [...label.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
    if (!hk || !text || !label.getClientRects().length) return; // a closed tab: no layout to measure yet
    const range = document.createRange();
    range.selectNodeContents(text);
    const lines = () => new Set([...range.getClientRects()].map(r => Math.round(r.top))).size;
    hk.hidden = false;
    if (lines() > 1) { hk.hidden = true; if (lines() > 1) hk.hidden = false; }
}
// Rows in a closed tab or the folded More have no size when the hints are made; the observer fits
// each one when it first gets a size.
let hotkey_hint_fit_obs = null;

// Shows the bound key on each toggle label, e.g. "Autoplay (A)", from the live bindings.
function annotate_hotkey_labels() {
    const keys = MephistoConfig.hotkeys();
    // the hint span inside `host`, made on first use
    const hint_in = (host, cls) => {
        let s = host.querySelector(`.${cls}`);
        if (!s) {
            s = document.createElement('span');
            s.className = cls;
            s.style.cssText = HOTKEY_HINT_CSS;
            host.appendChild(s);
        }
        return s;
    };
    for (const action in HOTKEY_TOGGLES) {
        const input = popup.PANEL_ROOT.getElementById(HOTKEY_TOGGLES[action]);
        const label = input?.closest('.qs-row')?.querySelector('.qs-label');
        if (!label) continue;
        if (!keys[action]) { label.querySelector('.qs-hk')?.remove(); continue; }
        // updated, not skipped if present: a rebound key must not advertise the old one
        hint_in(label, 'qs-hk').textContent = `(${hotkey_pretty(keys[action])})`;
        fit_hotkey_hint(label);
        if (typeof ResizeObserver === 'function')
            (hotkey_hint_fit_obs ||= new ResizeObserver(es => es.forEach(e => fit_hotkey_hint(e.target)))).observe(label);
    }
    // the title bar's two buttons: the content script's markup, in the same shadow root
    for (const [action, cls] of [['compact', 'mephisto-overlay-compact'],
                                 ['minimize', 'mephisto-overlay-min']]) {
        const el = popup.PANEL_ROOT.querySelector?.(`.${cls}`);
        if (!el) continue;
        if (!keys[action]) {
            el.querySelector('.mephisto-bar-hk')?.remove();
            if (el.dataset.baseTitle !== undefined) el.title = el.dataset.baseTitle;
            continue;
        }
        const key = hotkey_pretty(keys[action]);
        const hk = hint_in(el, 'mephisto-bar-hk');
        // fixed: the two glyphs differ in size, so 0.82em gave 10.7px and 14.8px
        hk.style.fontSize = '10.5px';
        hk.style.marginLeft = '3px';
        // dimmer than the bar's #ddd, still 5.8:1 on its #2d2d2d (the bar is dark in both themes)
        hk.style.color = '#a8a8a8';
        hk.textContent = `(${key})`;
        // from the original title each time, or rebinds grow "(V) (V) (V)"
        if (el.dataset.baseTitle === undefined) el.dataset.baseTitle = el.title || '';
        el.title = el.dataset.baseTitle ? `${el.dataset.baseTitle} (${key})` : key;
    }
}

// The panic key: panel, eval bar and arrows gone in one call (removeOverlay suspends the search first),
// no setting changed. In the toolbar bubble the search stops and the bubble closes.
function panic() {
    try { send_engine_uci('stop'); } catch (e) { /* the engine is not up; nothing to stop */ }
    if (self.MephistoContent?.closePanel) {
        self.MephistoContent.closePanel();
    } else {
        try { self.MephistoPanel?.suspend?.(); } catch (e) { /* not booted */ }
        window.close();
    }
    return true;
}

// The shortcut cheat sheet, read when it opens (a rebound key must not be advertised). A cleared
// binding shows "-"; macros follow the actions. Pure: bindings + macros in, [label, key] rows out.
function shortcut_sheet_rows(keys, macros, labels) {
    const rows = [];
    for (const action in labels) rows.push([labels[action], hotkey_pretty(keys[action]) || '-']);
    // an action someone added to the defaults without a label still shows, under its id
    for (const action in keys) if (!(action in labels)) rows.push([action, hotkey_pretty(keys[action]) || '-']);
    for (const m of macros) {
        if (!m.steps.length) continue;
        rows.push([`${i18n('panel.shortcuts_macro', 'Macro')}: ${m.steps.map(s => labels[s] || s).join(' > ')}`,
                   hotkey_pretty(m.key) || '-']);
    }
    return rows;
}

let shortcut_sheet_esc = null; // the Esc listener while the sheet is open; removed with it
// While the sheet covers the panel, the controls under it are inert (Tab and Space reached them
// unseen) and focus sits on the sheet; closing gives both back.
let shortcut_sheet_inert = [];
let shortcut_sheet_prev = null;

function close_shortcut_sheet() {
    popup.PANEL_ROOT.getElementById?.('mp-shortcuts')?.remove();
    if (shortcut_sheet_esc) document.removeEventListener('keydown', shortcut_sheet_esc, true);
    shortcut_sheet_esc = null;
    for (const e of shortcut_sheet_inert) e.inert = false;
    shortcut_sheet_inert = [];
    const prev = shortcut_sheet_prev;
    shortcut_sheet_prev = null;
    if (prev?.isConnected) prev.focus?.({preventScroll: true});
}

function toggle_shortcut_sheet() {
    if (popup.PANEL_ROOT.getElementById?.('mp-shortcuts')) { close_shortcut_sheet(); return true; }
    const host = panel_body();
    if (!host) return false;
    const keys = MephistoConfig.hotkeys();
    const el = (tag, css, text = '') => {
        const e = document.createElement(tag);
        e.style.cssText = css;
        e.textContent = text;
        return e;
    };
    // Inline, every colour a theme variable with its light value as fallback (:root matches nothing in
    // a shadow root). Fixed inside the transformed panel box pins it to that box. z 1000: over the
    // arrow layers (50/51), under the tooltips.
    const sheet = el('div', 'position:fixed;inset:0;z-index:1000;overflow:auto;box-sizing:border-box;' +
        'padding:10px 14px;background:var(--mp-bg,#fff);color:var(--mp-text,#14171a);' +
        'font:12px/18px Roboto,sans-serif;text-align:left;white-space:normal;cursor:default');
    sheet.id = 'mp-shortcuts';
    const title = el('div', 'font-weight:bold;font-size:14px;line-height:22px;margin-bottom:4px',
        i18n('panel.shortcuts_title', 'Keyboard shortcuts'));
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', title.textContent);
    sheet.tabIndex = -1;
    const grid = el('div', 'display:grid;grid-template-columns:1fr 1fr;gap:0 18px');
    // translated per action; a custom toggle is listed under the setting it flips
    const labels = Object.fromEntries(Object.entries(MephistoConfig.HOTKEY_LABELS).map(([a, l]) => [a, i18n('hk.' + a, l)]));
    MephistoConfig.hotkeyCustom().forEach((c, i) => {
        if (c.setting) labels[MephistoConfig.HOTKEY_CUSTOM[i]] = i18n('panel.shortcuts_custom', 'Toggle {name}', {name: custom_hotkey_name(c)});
    });
    for (const [label, key] of shortcut_sheet_rows(keys, MephistoConfig.hotkeyMacros(), labels)) {
        const row = el('div', 'display:flex;gap:8px;border-bottom:1px solid var(--mp-hair,#f0f1f2)');
        row.append(el('span', 'flex:1 1 auto;min-width:0', label),
                   el('span', 'flex:none;font:11px/18px ui-monospace,Menlo,monospace;color:var(--mp-dim,#4a5058)', key));
        grid.appendChild(row);
    }
    const hint = el('div', 'margin-top:6px;color:var(--mp-dim,#4a5058)',
        i18n('panel.shortcuts_hint', '{key} or Esc closes this list. Rebind keys and build macros under Settings - Hotkeys.',
            // unbound (only reachable from a macro): a click closes it too
            {key: hotkey_pretty(keys.shortcuts) || i18n('panel.shortcuts_click', 'A click')}));
    sheet.append(title, grid, hint);
    sheet.addEventListener('click', close_shortcut_sheet);
    // the panel's own focus, else the page's (the key is usually pressed on the board)
    shortcut_sheet_prev = popup.PANEL_ROOT.activeElement || document.activeElement || null;
    shortcut_sheet_inert = [...host.children].filter(c => !c.inert);
    for (const c of shortcut_sheet_inert) c.inert = true;
    host.appendChild(sheet);
    sheet.focus?.({preventScroll: true});
    // Esc is no binding, so the sheet listens itself while open; a panel torn down under it (panic, a
    // reload) leaves the listener, which then removes only itself. Not close_shortcut_sheet(): when the
    // first key afterwards is the shortcuts key, a new sheet opens earlier in the same keypress, and that
    // call removed the new sheet and its listener while this stale one stayed for good.
    const esc = (e) => {
        if (!sheet.isConnected) {
            document.removeEventListener('keydown', esc, true);
            if (shortcut_sheet_esc === esc) shortcut_sheet_esc = null;
            return;
        }
        if (e.key !== 'Escape') return;
        e.preventDefault(); e.stopPropagation();
        close_shortcut_sheet();
    };
    shortcut_sheet_esc = esc;
    document.addEventListener('keydown', esc, true);
    return true;
}

// true if handled: only then does the content script swallow the key (Space with Manual Mode off).
function do_hotkey(action) {
    if (action === 'panic') return panic();
    if (action === 'shortcuts') return toggle_shortcut_sheet();
    if (action === 'manual_play') return manual_play();
    if (action === 'copy_fen') { copy_to_button('copyfen', popup.last_eval.fen); return true; }
    if (action === 'copy_pgn') { copy_to_button('copypgn', current_pgn()); return true; }
    if (action === 'review_game') return review_game();
    if (action === 'copy_diagnostics') {
        // the reason line is the confirmation: there is no button to flash a tick on
        copy_diagnostics((err) => set_idle_reason(err || i18n('panel.diagnostics_copied',
            'Diagnostics copied to the clipboard.')));
        return true;
    }
    if (action === 'redetect') { popup.PANEL_ROOT.getElementById('recheck')?.click(); return true; }
    // walk the engine's line; unbound by default, so the sites keep their arrow keys
    if (action === 'pv_back' || action === 'pv_forward') {
        return action === 'pv_back' ? pv_walk_back() : pv_walk_forward();
    }
    // false wherever the row is not showing, so the key stays the site's
    if (action === 'bot_trick') {
        if (!on_computer_play_page() || String(popup.config.bot_tricks) !== 'true') return false;
        run_bot_trick('mate');
        return true;
    }
    // the title bar: minimize is the content script's overlay chrome, so it is asked
    if (action === 'compact') { toggle_compact(); return true; }
    if (action === 'minimize') {
        try { return !!self.MephistoContent?.toggleMinimize?.(); }
        catch (e) { return false; }   // toolbar-popup mode has no overlay to minimize
    }
    if (MephistoConfig.HOTKEY_CUSTOM.includes(action)) return custom_hotkey(MephistoConfig.HOTKEY_CUSTOM.indexOf(action));
    const box = HOTKEY_TOGGLES[action] && popup.PANEL_ROOT.getElementById(HOTKEY_TOGGLES[action]);
    if (!box) return false;
    box.checked = !box.checked;
    box.dispatchEvent(new Event('change'));
    return true;
}

// Custom toggles (Settings > Hotkeys): flip the setting through its quick-settings checkbox if it has
// one, else in storage; an open panel adopts LIVE_CONFIG_KEYS and humanize_* itself, the rest reopen
// the panel. Unassigned: false, the key stays the site's.
function custom_hotkey_live(setting) {
    return popup.LIVE_CONFIG_KEYS.includes(setting) || setting.startsWith('humanize_');
}
// A custom toggle's setting name in the panel's language now: the label stored with it is in the
// language it was picked in. A slot with no key (picked before keys were stored) shows that label.
function custom_hotkey_name(c) {
    return c.key ? i18n(c.key, c.label) : c.label;
}
function custom_hotkey(i) {
    const c = MephistoConfig.hotkeyCustom()[i];
    if (!c || !c.setting) return false;
    const box = HOTKEY_TOGGLES[c.setting] && popup.PANEL_ROOT.getElementById(HOTKEY_TOGGLES[c.setting]);
    let on;
    if (box) {
        box.checked = !box.checked;
        box.dispatchEvent(new Event('change'));
        on = box.checked;
    } else {
        let cur = c.def;
        try { const v = JSON.parse(MephistoConfig.get(c.setting)); if (typeof v === 'boolean') cur = v; } catch (e) { /* unset */ }
        on = !cur;
        MephistoConfig.set(c.setting, JSON.stringify(on));
        // Hand & Brain lands here: the other move owners go off through their toggles (move_owners_off)
        for (const o of move_owners_off(c.setting, on, popup.config)) {
            const ob = popup.PANEL_ROOT.getElementById(HOTKEY_TOGGLES[o] || '');
            if (ob) { ob.checked = false; ob.dispatchEvent(new Event('change')); }
            else MephistoConfig.set(o, JSON.stringify(false));
        }
    }
    const state = on ? i18n('ui.on', 'On') : i18n('ui.off', 'Off');
    if (box || custom_hotkey_live(c.setting)) {
        set_idle_reason(i18n('panel.msg.custom_hotkey', '{name}: {state}', {name: custom_hotkey_name(c), state}));
    } else {
        set_idle_reason(i18n('panel.msg.custom_hotkey_reload', '{name}: {state} - reopening the panel to apply it', {name: custom_hotkey_name(c), state}));
        // long enough to read the line and for the write to land
        setTimeout(() => { if (popup.PANEL_BOOTED) panel_reload(); }, 600);
    }
    console.log(`Mephisto: custom hotkey ${i + 1} -> ${c.setting} ${on}`);
    return true;
}

return {HOTKEY_TOGGLES, annotate_hotkey_labels, do_hotkey};
};
