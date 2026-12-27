// THE SEARCH BOX AND "CHANGED ONLY" OVER THE ROWS OF A PAGE. A row matches on its name AND its help; a section
// whose heading matches keeps all its rows. What has no surviving row folds away, its entry in the contents
// (#toc) too.

// one setting each; .set-mix is the Humanize table, a row as a whole
const ROWS = '.set-row, .set-key, .set-mix';
const all = (selector, root = document) => [...root.querySelectorAll(selector)];
const fold = (el, on) => el?.classList.toggle('filter-hidden', on);
const folded = (el) => el.classList.contains('filter-hidden');
const offered = (row) => !row.closest?.('.hidden') && row.style?.display !== 'none';   // another setting hides it: it does nothing now
const seen = (row) => !folded(row) && offered(row);
const keyOf = (row) => row.dataset.keep || row;   // a row its page draws again (a hotkey) goes by name

// Settings of the panel that stand on no page: a search for one says where it is.
const PANEL_ONLY = [['panel.eval_bar', 'Eval Bar', 'play'], ['panel.eval_history', 'Eval History', 'play'],
    ['panel.variant', 'Variant', 'engine'], ['panel.maia_opp', 'Opponent\'s rating', 'engine'],
    ['set.tb_show', 'Tablebase Display', 'engine'], ['panel.opacity', 'Panel Opacity', 'engine'], ['panel.dock', 'Dock', 'engine']];

function foldRows({q, only, kept}) {
    const headHit = new Set(q ? all('.set-sec').filter(s => s.querySelector('.set-h')?.textContent.toLowerCase().includes(q)) : []);
    // EVERY row on the page: not every row sits inside a .set-sec
    for (const row of all(ROWS)) {
        const hit = !q || row.textContent.toLowerCase().includes(q) || headHit.has(row.closest('.set-sec'));
        fold(row, !hit || (only && !kept.has(keyOf(row))));
    }
    // A block another setting keeps hidden (Appearance's custom arrow colours, shown only under Palette =
    // Custom) answers through that setting's row and a hint: its own rows cannot be seen, and "threat" found
    // nothing on a page that has a Threat colour.
    for (const block of all('[data-filter-via]')) {
        const hit = !!q && !only && block.classList.contains('hidden') && all(ROWS, block).some(r => !folded(r));
        if (hit) fold(document.getElementById(block.getAttribute('data-filter-via')), false);
        const hint = document.getElementById(block.getAttribute('data-filter-hint'));
        if (hint) hint.hidden = !hit;
    }
}

function foldBlocks({q, only}) {
    const active = !!q || only;
    // a match only counts where it can be seen, or a hidden row holds its section open bare
    for (const adv of all('.set-adv')) {
        const hit = active && all(ROWS, adv).some(seen);
        adv.classList.toggle('set-adv-match', hit);
        fold(adv, active && !hit);
        adv._render?.();
    }
    const sections = all('.set-sec');
    for (const sec of sections) {
        const rows = all(ROWS, sec);
        if (rows.length) fold(sec, active && !rows.some(seen));   // one that never held rows is left alone
    }
    // a miss left the box over a blank page, and the contents linked to the folded sections
    for (const a of document.getElementById('toc')?.querySelectorAll?.('a[href^="#"]') || []) {
        const id = a.getAttribute('href').slice(1);
        const own = sections.filter(s => (s.getAttribute?.('data-tab') || s.getAttribute?.('id')) === id);
        fold(a.closest('li') || a, own.length > 0 && own.every(folded));
    }
}

function sayWhatIsFound({q, only}, hasSwitch) {
    const none = document.getElementById('settings_filter_none');
    if (!none) return;
    const {t} = MephistoI18n;
    const active = !!q || only, away = q.length > 2 ? PANEL_ONLY.find(([key, english]) => t(key, english).toLowerCase().includes(q)) : null;
    if (away) none.textContent = t('set.filter_in_panel', '{name} is in the panel, under {tab}.',
        {name: t(away[0], away[1]), tab: away[2] === 'play' ? t('panel.tab_play', 'Play') : t('panel.tab_engine', 'Engine')});
    else if (hasSwitch) none.textContent = q || !only ? t('set.filter_none', 'No setting on this page matches this search.')
        : t('set.changed_none', 'Every setting shown on this page is at its default.');
    none.hidden = !active || (!away && all(ROWS).some(r => seen(r) && !r.closest?.('.filter-hidden')));
}

export function wireFilter(page) {
    const box = document.getElementById('settings_filter'), onlySwitch = document.getElementById('settings_changed');
    if (!box) return;
    // q: what is typed. only: the changed rows, each with a Reset. kept: the rows shown for that; one put back
    // stays until the switch goes off, so the page does not move under the pointer.
    const state = {q: '', only: false, kept: new Set()};
    const resetButtons = new Map();
    let mo = null;

    const markChanged = () => {
        if (!onlySwitch) return;
        const rows = page.changedRows(ROWS);
        onlySwitch.textContent = MephistoI18n.t('set.changed_only', 'Changed only ({n})', {n: [...rows.keys()].filter(offered).length});
        if (!state.only) { rows.clear(); state.kept.clear(); }
        // a button that stays keeps its element, and so the keyboard focus on it
        for (const [row, b] of resetButtons) if (!rows.get(row)) { b.remove(); resetButtons.delete(row); }
        for (const [row, resets] of rows) {
            state.kept.add(keyOf(row));
            if (!resets) continue;
            const b = resetButtons.get(row) || resetButton(row);
            b.textContent = MephistoI18n.t('set.reset_one', 'Reset');   // each time: the language can change
            b._resets = resets;
        }
    };
    const resetButton = (row) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'set-btn set-reset';
        b.addEventListener('click', () => {   // the click then bubbles to `changed` below
            const shown = [...resetButtons].filter(([r]) => seen(r)).map(([, x]) => x), next = shown[shown.indexOf(b) + 1] || onlySwitch;
            b._resets.forEach(f => f());
            next.focus({preventScroll: true});
        });
        resetButtons.set(row, b);
        // beside the control: the help and the "Needs ..." line under it each take a whole line
        const under = [...row.children].find(e => e.matches('.set-help, .set-needs'));
        (row.querySelector('.set-mix-reset') || row).insertBefore(b, under || null);
        return b;
    };
    const apply = () => {
        state.q = box.value.trim().toLowerCase();
        document.getElementById('form_container')?.classList.toggle('filtering', !!state.q || state.only);   // every section, not only the open one
        foldRows(state);
        foldBlocks(state);
        sayWhatIsFound(state, !!onlySwitch);
        mo?.takeRecords(); // the folds just written are this filter's own, not the page's
    };
    const changed = () => { markChanged(); if (state.only) apply(); };
    const showOnly = (on) => {
        state.only = on;
        onlySwitch?.setAttribute('aria-pressed', String(on));
        markChanged();
        apply();
    };

    box.addEventListener('input', apply);
    onlySwitch?.addEventListener('click', (e) => {
        e.stopPropagation();
        showOnly(!state.only);
    });
    // whatever a person does to a control ends in one of these, after its own handlers ran
    for (const type of ['input', 'change', 'click', 'keyup']) if (onlySwitch) document.getElementById('form_container')?.addEventListener(type, (e) => { if (e.target !== box) changed(); });
    page.refreshChanged = changed;
    page.showEveryRow = () => { box.value = ''; showOnly(false); };
    // The folds are a snapshot: a row the page later un-hides re-runs the filter while it is in use.
    if (typeof MutationObserver === 'function') {
        mo = new MutationObserver((records) => {
            if (!box.value.trim() && !state.only) return;
            if (records.some(r => r.target.matches?.(ROWS) || r.target.querySelector?.(ROWS))) apply();
        });
        mo.observe(document.getElementById('content') || document.body,
            {subtree: true, attributes: true, attributeFilter: ['class', 'style']});
        page.visit.addEventListener('abort', () => mo.disconnect());
    }
}
