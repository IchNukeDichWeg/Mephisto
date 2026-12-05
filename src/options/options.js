import { require } from "./framework/require.js";

// Theme: one class on <html>. Applied before anything renders, re-applied when the Appearance select
// changes (window.mephistoApplyTheme) and, under System, when the OS preference changes.
function applyTheme() {
    document.documentElement.classList.toggle('dark', MephistoConfig.themeIsDark());
}
applyTheme();
MephistoConfig.ready.then(applyTheme); // re-apply once chrome.storage (source of truth) is loaded
try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme); } catch (e) { /* no matchMedia */ }
window.mephistoApplyTheme = applyTheme;

// UI language, same shape as the theme. Each page re-applies it on render (SettingsPage.onInit);
// this covers the shell (sidebar, title) and a live change.
async function applyLanguage(lang) {
    await MephistoI18n.use(lang || JSON.parse(MephistoConfig.get('language') || '"en"'));
    MephistoI18n.apply(document);
    document.documentElement.lang = MephistoI18n.lang;
    // Materialize copies data-tooltip when a tooltip is created, so rebuild them to show the new text.
    // Same 250 ms as SettingsPage.decorateTooltips: the Appearance page fires this while filling its
    // form, and Materialize's default 1000 ms would undo that page's shorter delay.
    M.Tooltip.init(document.querySelectorAll('.tooltipped'), {enterDelay: 250});
}
window.mephistoApplyLanguage = applyLanguage;

document.addEventListener('DOMContentLoaded', function () {
    applyTheme();
    // About, Getting Started and Disclaimers have no SettingsPage.onInit to load the language
    MephistoConfig.ready.then(() => applyLanguage()).catch(() => { /* English stays */ });
    let activeScrollspies;

    M.Sidenav.init(document.querySelectorAll('.sidenav'), {});

    const contentElem = document.querySelector('#content .container');
    const titleElem = document.getElementById('title');
    const headElem = document.getElementById('header');
    const stylesheetsElem = document.querySelector('head');

    function onClick(e) {
        // A modifier click opens a new tab: routing this one too would run Analysis's hashchange
        // teardown and free the engines of the game kept beside it. `> 0`, not `!== 0`: a synthetic
        // click has no button.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button > 0) return;
        const pagePath = e.target.hash.substring(1);
        // A click on the page already loading or shown does nothing: the hash does not change, so no
        // leave hook (Analysis's teardown) would run before a second onInit on fresh markup.
        // loadingPath is never cleared, so it names the page on screen once loaded. The forced
        // re-init below calls injectPage directly.
        if (pagePath === loadingPath) return;
        injectPage(pagePath);
        if (e.target.id === 'logo-container') {
            e.target.parentElement.classList.remove('active');
            document.getElementById('about').parentElement.classList.add('active');
        }
    }

    function updateActiveTab(elem) {
        location.hash = elem.hash;
        document.querySelectorAll('#nav-mobile li').forEach(li => {
            if (!li.classList.contains('open')) li.classList.remove('active');
        });
        while (elem.id !== 'nav-mobile') {
            if (elem.tagName === 'LI') {
                elem.classList.add('active');
            } else if (elem.classList.contains('collapsible') && !elem.children[0].classList.contains('open')) {
                elem.M_Collapsible.close();
                elem.M_Collapsible.open();
            }
            elem = elem.parentElement;
        }
    }

    // Every nav entry carries its page path as its id, so a hash with no nav entry (an old bookmark,
    // a typo) is an unknown page and falls back to this one instead of leaving a blank page.
    const DEFAULT_PAGE = 'settings/general';

    // A load is superseded, not queued: two overlapping loads would both initialise the newer markup
    // (every listener twice) or run the slower page's init on the faster page's DOM. Only the newest
    // load touches the page after an await, and the page's own onInit gets the same test.
    let navGen = 0;
    let loadingPath = null;   // the page the newest load is for: the hashchange router below skips it

    async function injectPage(pagePath) {
        const navEntry = document.getElementById(pagePath);
        if (!navEntry) {
            if (pagePath === DEFAULT_PAGE) return;   // the default itself is gone: nothing to fall back to
            // replaced, not pushed: Back onto a dead hash that pushed the default would loop forever
            history.replaceState(null, '', '#' + DEFAULT_PAGE);
            return injectPage(DEFAULT_PAGE);
        }
        const gen = ++navGen, isCurrent = () => gen === navGen;
        loadingPath = pagePath;
        updateActiveTab(navEntry);
        const componentPath = `pages/${pagePath}/${pagePath.substring(pagePath.lastIndexOf('/') + 1)}`;

        const pageBody = await require(componentPath, 'html');
        if (!isCurrent()) return;
        contentElem.innerHTML = pageBody.innerHTML;
        activeScrollspies?.forEach(scrollspy => scrollspy.destroy());
        activeScrollspies = M.ScrollSpy.init(document.querySelectorAll('.scrollspy'), {});
        headElem.scrollIntoView(true);

        // a page's css is injected once, then disabled while another page shows
        for (const s of document.getElementsByClassName('page-stylesheet')) s.disabled = true;
        const pageStylesheet = document.getElementById(`${componentPath}-stylesheet`);
        if (pageStylesheet) {
            pageStylesheet.disabled = false;
        } else {
            const pageStyle = await require(componentPath, 'css');
            if (!isCurrent()) return;
            stylesheetsElem.appendChild(pageStyle);
        }

        const pageModule = await require(componentPath);
        if (!isCurrent()) return;
        pageModule.page?.onInit(isCurrent);

        // the title is the nav entry's own label, so a live language change re-translates it too
        const titleKey = navEntry.dataset?.i18n;
        titleElem.innerText = titleKey ? MephistoI18n.t(titleKey, pageModule.title) : pageModule.title;
        if (titleKey) titleElem.dataset.i18n = titleKey; else if (titleElem.dataset) delete titleElem.dataset.i18n;

        paintRanges();
        setTimeout(paintRanges, 150); // some range values are set just after onInit
    }

    // --fill (0-100%) is how far the dark-mode slider CSS paints the track
    function paintRange(r) {
        const min = +r.min || 0, max = +r.max || 100;
        r.style.setProperty('--fill', ((r.value - min) / (max - min) * 100) + '%');
    }
    function paintRanges() {
        document.querySelectorAll('input[type=range]').forEach(paintRange);
    }
    // Capture phase: FormElement.setValue dispatches a non-bubbling 'input', which a bubble-phase
    // listener on document never sees, so a value set from code would leave the old fill.
    document.addEventListener('input', e => {
        if (e.target.matches?.('input[type=range]')) paintRange(e.target);
    }, true);

    document.querySelectorAll('#nav-mobile a.menu-item').forEach(a => a.addEventListener('click', onClick));

    // Back and Forward route too: every visit is a history entry. The hash a load sets for itself,
    // and the one a nav click's link sets after its handler, name the page already loading.
    window.addEventListener('hashchange', () => {
        const pagePath = location.hash.substring(1) || DEFAULT_PAGE;
        if (pagePath !== loadingPath) injectPage(pagePath);
    });

    injectPage(location.hash.substring(1) || DEFAULT_PAGE);

    // The panel's "click to install" with this page already open: openOptionsPage only brings the tab
    // to the front, so the tab that becomes visible (now or within 3 s) goes to Settings > General,
    // which takes the update flag.
    chrome.storage.onChanged.addListener((ch, area) => {
        if (area !== 'local' || !(ch.mephisto_autostart_update?.newValue || ch.mephisto_focus_updates?.newValue)) return;
        const go = () => injectPage(DEFAULT_PAGE);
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