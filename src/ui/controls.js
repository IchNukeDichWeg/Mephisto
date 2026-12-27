// The tooltip and the slider's fill: one copy for the options pages, the in-page panel and the toolbar popup.
// Both listen on the root, so rows drawn later need no wiring. Their look is in base.css.
(() => {
    const wired = new WeakMap();   // root -> its tip
    let hideShown = () => {};      // hides the tip that is up, whichever root it is in
    let escWired = false;

    // `root` holds the `.tooltipped[data-tooltip]` elements, `host` gets the tip. The text is read when the tip
    // shows, so a language change needs nothing. A second call only puts a lost tip back.
    function wireTooltips(root, host) {
        const old = wired.get(root);
        if (old) { if (!old.isConnected) host.appendChild(old); return; }
        const tip = document.createElement('div');
        tip.className = 'mp-tip';
        tip.setAttribute('role', 'tooltip');
        host.appendChild(tip);
        wired.set(root, tip);

        const hide = () => tip.classList.remove('on');
        const show = (el) => {
            const text = el.getAttribute('data-tooltip');
            if (!text) return hide();
            tip.textContent = el.dataset.key ? `${text} (${el.dataset.key})` : text;   // the hotkey, where one is bound
            // The toolbar popup zooms its page. A rect is in screen px, but a zoomed tip scales its own left, top
            // and text once more: undone here, its px are the screen's.
            tip.style.zoom = '';
            const z = tip.currentCSSZoom || 1;
            if (z !== 1) tip.style.zoom = String(1 / z);
            const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
            const above = r.top - 6 - h, below = r.bottom + 6, last = innerHeight - 4 - h;
            // under the element, or over it where the markup asks for that, or where there is no room below
            const over = above >= 4 && (el.dataset.position === 'top' || below > last);
            tip.style.top = `${over ? above : Math.max(4, Math.min(below, last))}px`;
            tip.style.left = `${Math.max(4, Math.min(r.left, innerWidth - 4 - w))}px`;
            tip.classList.add('on');
            hideShown = hide;
        };

        let hovered = null;
        root.addEventListener('mouseover', (e) => {
            const el = e.target.closest?.('.tooltipped') ?? null;
            if (el === hovered) return;   // between two children of one element
            hovered = el;
            if (el) show(el); else hide();
        });
        root.addEventListener('mouseout', (e) => {
            if (e.relatedTarget && root.contains(e.relatedTarget)) return;   // the mouseover to come knows
            hovered = null;
            hide();
        });
        // Keyboard users get the tips too (WCAG 1.4.13): a control's own, else its row's. Only focus that a key
        // moved, and not by :focus-visible, which Chrome matches on a select clicked with the mouse.
        let byKey = false;
        root.addEventListener('pointerdown', () => { byKey = false; }, true);
        root.addEventListener('keydown', () => { byKey = true; }, true);
        root.addEventListener('focusin', (e) => {
            const el = byKey && (e.target.closest('.tooltipped') || e.target.closest('.set-row, .qs-row')?.querySelector('.tooltipped'));
            if (el) show(el);
        });
        root.addEventListener('focusout', () => { if (hovered) show(hovered); else hide(); });
        // Escape puts a tip away without moving the pointer or the focus. On the document: a hovered tip leaves the
        // focus in the site's page. Once a frame, not cancelled: the page keeps its Escape.
        if (!escWired) {
            escWired = true;
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideShown(); }, true);
        }
    }

    // The part of a slider left of its thumb, which CSS cannot work out from the value
    function paintRange(r) {
        const min = +r.min || 0, span = (+r.max || 100) - min || 1;
        r.style.setProperty('--fill', `${(r.value - min) / span * 100}%`);
    }

    self.MephistoControls = {wireTooltips, paintRange};
})();
