function applyTheme() {
    document.documentElement.classList.toggle('dark', MephistoConfig.themeIsDark());
}
applyTheme();
MephistoConfig.ready.then(applyTheme);
try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme); } catch (e) { /* no matchMedia */ }
window.mephistoApplyTheme = applyTheme;

// each page re-applies the language on render; this covers the shell and a live change
async function applyLanguage(lang) {
    await MephistoI18n.use(lang || JSON.parse(MephistoConfig.get('language') || '"en"'));
    MephistoI18n.apply(document);
    document.documentElement.lang = MephistoI18n.lang;
    syncTabTitle();
}
window.mephistoApplyLanguage = applyLanguage;

// ONE NOTICE over every page, up until it is dismissed: a coded message about the settings store. In a
// long page the row just changed is on screen, not the top, so the CSS keeps it in view.
let noticeCode = null;
function showNotice(code) {
    noticeCode = code;
    const el = document.getElementById('options_notice');
    if (!el) return;
    el.hidden = !code;
    if (code) el.querySelector('span').textContent = MephistoI18n.errText(code);
}
MephistoConfig.onUnsaved = showNotice;

// The tab and history name the page in the UI language: the static <title> was an English "Mephisto
// Options" on every page. Read from #title, which injectPage and a language change both fill.
// textContent, not innerText: the header's CSS case must not reach the tab.
function syncTabTitle() {
    const name = document.getElementById('title')?.textContent?.trim();
    document.title = name ? `Mephisto: ${name}` : 'Mephisto';
}

// A select's chosen label that ends in an ellipsis shows in full on hover ("Stockfish 18 (online -
// chess-api.com, position leaves your machine)" lost its privacy half at every width, de/ru Panel Style
// at 820px). Read at hover time: Materialize, FormElement.setValue, bindViewSelect and a language change
// all rewrite the input's value, and a label that fits keeps no stray tooltip.
function titleClippedSelect(e) {
    const shown = e.target?.closest?.('.select-wrapper input.select-dropdown');
    if (!shown) return;
    if (shown.scrollWidth > shown.clientWidth) shown.title = shown.value;
    else shown.removeAttribute('title');
}
document.addEventListener('mouseover', titleClippedSelect);

// Materialize's ScrollSpy lights the first section still crossing 200 px below the viewport top. The last
// sections are shorter than the viewport and the page cannot scroll them that high, so at the bottom an
// earlier one kept the light: Updates never lit, and a nav click on Diagnostics lit Hotkeys (1440 px).
// At the bottom of a scrolling page the nav lights the section a nav click went to, else the last one;
// off the bottom it hands back to ScrollSpy's own pick.
let tocPinned = null;     // the section a nav click went to, until the user scrolls by hand
let tocOverride = false;  // the light shown is ours, not ScrollSpy's
function fixTocAtBottom() {
    const secs = [...document.querySelectorAll('.scrollspy')].filter(s => s.offsetHeight > 0);
    if (!secs.length) return;
    const root = document.scrollingElement || document.documentElement;
    const atBottom = root.scrollHeight > window.innerHeight + 2 && root.scrollTop + window.innerHeight >= root.scrollHeight - 2;
    let id;
    // a pin from an earlier click whose section has left the screen (a scrollbar drag drops no pin) yields
    const pinned = secs.find(s => s.id === tocPinned && s.getBoundingClientRect().bottom > 0);
    if (atBottom) id = pinned ? pinned.id : secs[secs.length - 1].id;
    else if (tocOverride) id = M.ScrollSpy._visibleElements?.[0]?.attr?.('id');
    else return;
    tocOverride = atBottom;
    for (const s of secs) document.querySelector(`.table-of-contents a[href="#${s.id}"]`)?.classList.toggle('active', s.id === id);
}

document.addEventListener('DOMContentLoaded', function () {
    applyTheme();
    MephistoConfig.ready.then(() => applyLanguage()).then(() => showNotice(noticeCode)).catch(() => { /* English stays */ });
    document.getElementById('options_notice')?.querySelector('button').addEventListener('click', () => showNotice(null));
    let activeScrollspies;

    const contentElem = document.querySelector('#content .container');
    const titleElem = document.getElementById('title');
    const headElem = document.getElementById('header');

    function onClick(e) {
        // a modifier click opens a new tab: routing it too would free Analysis's engines here.
        // `> 0`: a synthetic click has no button.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button > 0) return;
        const pagePath = e.target.hash.substring(1);
        // the page already loading or shown: no hash change, so no leave hook would run first
        if (pagePath === loadingPath) return;
        openPage(pagePath);
    }

    // The entries carry data-page and no id: with an id equal to the hash the browser jumped to the entry,
    // and focused it, on every page change.
    const navEntries = [...document.querySelectorAll('#nav-mobile a.menu-item')];

    // a hash with no nav entry falls back to this one, not a blank page
    const DEFAULT_PAGE = 'settings/general';

    // One visit to one page. The next load ends it: a load still under way stops at its next await, so two
    // never build on one DOM, and the page left frees what it started (its onInit gets the signal).
    let visit = new AbortController();
    // never rebuilt or left from code: that threw the review on screen away (KEEP_OPTIONS_PAGES in
    // background-script.js names them too)
    const KEEP_PAGES = ['review', 'analysis'];
    let loadingPath = null;   // the page the newest load is for: the hashchange router below skips it

    async function injectPage(pagePath) {
        const navEntry = navEntries.find(a => a.dataset.page === pagePath);
        if (!navEntry) {
            if (pagePath === DEFAULT_PAGE) return;   // the default itself is gone: nothing to fall back to
            history.replaceState(null, '', '#' + DEFAULT_PAGE);
            return injectPage(DEFAULT_PAGE);
        }
        visit.abort();
        const {signal} = visit = new AbortController();
        loadingPath = pagePath;
        location.hash = navEntry.hash;
        for (const a of navEntries) a.removeAttribute('aria-current');
        navEntry.setAttribute('aria-current', 'page');
        const componentPath = `pages/${pagePath}/${pagePath.substring(pagePath.lastIndexOf('/') + 1)}`;

        const response = await fetch(`${componentPath}.html`);
        if (!response.ok) throw new Error(`${componentPath}.html answered ${response.status}`);   // not a page to show
        const markup = await response.text();
        if (signal.aborted) return;
        contentElem.innerHTML = markup;
        // Materialize would keep the page left alive: in its list of dressed selects, and in the scroll
        // listener that only the first ScrollSpy, destroyed last, takes away
        M.Dropdown._dropdowns.length = 0;
        activeScrollspies?.reverse().forEach(scrollspy => scrollspy.destroy());
        activeScrollspies = M.ScrollSpy.init(document.querySelectorAll('.scrollspy'), {});
        headElem.scrollIntoView(true);
        tocPinned = null; tocOverride = false;

        for (const sheet of document.getElementsByClassName('page-stylesheet')) sheet.disabled = true;
        const id = `${componentPath}-stylesheet`, stylesheet = document.getElementById(id);
        if (stylesheet) stylesheet.disabled = false;
        else document.head.append(Object.assign(document.createElement('link'),
            {id, rel: 'stylesheet', href: `${componentPath}.css`, className: 'page-stylesheet'}));

        const {default: page} = await import(`./${componentPath}.js`);   // {title, page}
        await MephistoConfig.ready;
        // asked once more before the page is built on defaults; it still opens when that fails too
        const unread = MephistoConfig.unread && !await MephistoConfig.init();
        if (signal.aborted) return;
        if (unread) {
            showNotice('MPH-S05');
            // built again with the real values, but not over a review or an analysis on screen: there the
            // notice asks for the reload
            if (!KEEP_PAGES.includes(pagePath)) MephistoConfig.recovered.then(() => {
                if (signal.aborted) return;
                applyTheme();
                openPage(pagePath);
            });
        } else if (noticeCode === 'MPH-S05') showNotice(null);
        page.page?.onInit(signal);

        titleElem.dataset.i18n = navEntry.dataset.i18n;
        titleElem.innerText = MephistoI18n.t(titleElem.dataset.i18n, page.title);
        syncTabTitle();

        paintRanges();
        setTimeout(paintRanges, 150); // some range values are set just after onInit
    }

    // Every load goes through here: a file that did not load (an update swapped the folder under an open tab)
    // left a page without working controls and the reason only in the console.
    function openPage(pagePath) {
        const load = injectPage(pagePath), {signal} = visit;   // this load's own: it ran to its first await
        load.catch((e) => {
            console.error('Mephisto: the page did not load:', e);
            if (signal.aborted) return;
            loadingPath = null;   // so a click on its nav entry tries again
            const p = document.createElement('p');
            p.setAttribute('role', 'alert');
            p.style.color = 'var(--mp-bad)';
            p.dataset.i18n = 'nav.load_failed';
            p.textContent = MephistoI18n.t('nav.load_failed',
                'This page did not load. Reload the tab; if that does not help, reload Mephisto in chrome://extensions.');
            contentElem.replaceChildren(p);
        });
    }

    const {wireTooltips, paintRange} = MephistoControls;
    wireTooltips(document, document.body);
    function paintRanges() {
        document.querySelectorAll('input[type=range]').forEach(paintRange);
    }
    // capture phase: FormElement.setValue dispatches a non-bubbling 'input'
    document.addEventListener('input', e => {
        if (e.target.matches?.('input[type=range]')) paintRange(e.target);
    }, true);

    navEntries.forEach(a => a.addEventListener('click', onClick));

    // a click on a switch's name flips it: its label is only the switch. One on the info icon only asks for help.
    document.addEventListener('click', (e) => {
        if (e.target.closest('a, button, .set-tip, .info-tooltip')) return;
        e.target.closest('.set-row > .set-lbl')?.parentElement.querySelector(':scope > .set-ctl > .set-cb')?.click();
    });

    // a frame later, so ScrollSpy's own scroll listener (re-added on every page load) has run first
    let tocFrame = 0;
    const queueTocFix = () => { if (!tocFrame) tocFrame = requestAnimationFrame(() => { tocFrame = 0; fixTocAtBottom(); }); };
    window.addEventListener('scroll', queueTocFix);
    // ScrollSpy takes resize through a 200 ms throttle, so its last pass can land after that frame and
    // light Hotkeys again with no scroll to follow: check once more after 250 ms without a resize
    let tocResizeT = 0;
    window.addEventListener('resize', () => { queueTocFix(); clearTimeout(tocResizeT); tocResizeT = setTimeout(queueTocFix, 250); });
    document.addEventListener('click', e => {
        const a = e.target.closest?.('.table-of-contents a[href^="#"]');
        if (a) { tocPinned = a.hash.substring(1); queueTocFix(); }
    });
    for (const t of ['wheel', 'touchstart', 'keydown']) document.addEventListener(t, () => { tocPinned = null; }, {passive: true});

    window.addEventListener('hashchange', () => {
        const pagePath = location.hash.substring(1) || DEFAULT_PAGE;
        if (pagePath !== loadingPath) openPage(pagePath);
    });

    openPage(location.hash.substring(1) || DEFAULT_PAGE);

    // the panel's "click to install" with this page open: the tab that becomes visible (now or within
    // 3 s) goes to Settings > General, which takes the update flag. Not from KEEP_PAGES; the worker opens
    // Settings in another tab instead.
    chrome.storage.onChanged.addListener((ch, area) => {
        if (area !== 'local' || !(ch.mephisto_autostart_update?.newValue || ch.mephisto_focus_updates?.newValue)) return;
        if (KEEP_PAGES.includes(loadingPath)) return;
        const go = () => openPage(DEFAULT_PAGE);
        if (document.visibilityState === 'visible') return go();
        const seen = () => {
            if (document.visibilityState !== 'visible') return;
            document.removeEventListener('visibilitychange', seen);
            go();
        };
        document.addEventListener('visibilitychange', seen);
        setTimeout(() => document.removeEventListener('visibilitychange', seen), 3000);
    });
});