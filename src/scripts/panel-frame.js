// The panel's window on the page: the closed root everything of ours lives in, opening and closing, the title bar,
// docking, dragging, resizing, the small badge while it is minimized, and the box drawn for a screen read. A page
// script: it shares one scope with content-script.js.

// the panel's own Opacity / Dock rows, stored per site (see saveOverlayBox)
function setPanelStyle(st) {
    if (Number.isFinite(st.opacity)) panelOpacity = Math.max(40, Math.min(100, st.opacity));
    const wasDock = panelDock;
    if (['free', 'left', 'right'].includes(st.dock)) panelDock = st.dock;
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    // Right to Free kept the dock's `right: 0`, so the "free" panel went on following the right
    // edge on every window resize (until a drag, or a reload, which restores it by its left).
    if (wrap && panelDock === 'free' && wasDock !== 'free') {
        wrap.style.left = `${Math.round(wrap.getBoundingClientRect().left)}px`;
        wrap.style.right = 'auto';
    }
    applyPanelStyle();
    if (wrap) saveOverlayBox(wrap);
}

const PANEL_OVERLAY_ID = 'mephisto-overlay';
const RESTORE_BADGE_ID = 'mephisto-restore-badge';
const POPUP_W = 568;       // the popup page's fixed layout width (popup.css html,body)
const POPUP_H = 520;       // its height until the content is in: popup.css #left-col's floor
const OVERLAY_SCALE = 0.8; // default render scale for fresh installs; resizing the panel persists a width
const LANG_WAIT_MS = 1000; // cap on the wait for the locale table after the assets; it lands first (rig: German from the first frame, 3 of 3 opens)

// Anti-detection: every injected node lives in one CLOSED shadow root under one attribute-less host
// div, so a page cannot query, pierce or enumerate it. Lazily created once per tab.
let overlayHost = null;
let overlayRoot = null;

// Everything drawn on the board sits one level below the panel's 2147483646, or, appended later, it
// painted over a panel docked beside the board. Only the screen-select veil stays above. A site
// popover over the board (a promotion picker, a game-over modal) hides them instead: hideUnderSitePopovers.
const BOARD_OVERLAY_Z = 2147483645;

function getOverlayRoot() {
    if (overlayRoot && overlayHost && overlayHost.isConnected) return overlayRoot;
    overlayHost = document.createElement('div'); // no id / class / attributes to grep for
    // the host must not establish a containing block, so board overlays resolve against the document
    document.body.appendChild(overlayHost);
    overlayRoot = overlayHost.attachShadow({mode: 'closed'});
    // Typing in the panel stays in the panel: composed key and text events leave the closed root
    // retargeted to the host, where a site handler saw a plain div and acted (stepped lichess's board,
    // logged every character). Stopped here in the bubble phase; key-guard.js does the capture phase.
    // Keys: only while a TEXT entry has focus (a focused checkbox must not swallow the site's keys or
    // our Panic). Text events: any editable, since a checkbox or select fires `input` too.
    const root = overlayRoot;
    for (const type of ['keydown', 'keyup', 'keypress']) root.addEventListener(type, (e) => {
        if (isTextEntry(root.activeElement)) e.stopPropagation();
    });
    for (const type of ['beforeinput', 'input', 'textInput', 'paste', 'cut', 'copy',
                        'compositionstart', 'compositionupdate', 'compositionend']) root.addEventListener(type, (e) => {
        const f = root.activeElement;
        if (f && (f.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName))) e.stopPropagation();
    });
    // A toggle, button or slider clicked with the mouse kept focus, so a later Space (let through as a
    // page scroll while Manual Mode is off) flipped it: Autoplay turned off mid-game. Focus that came
    // from a pointer is dropped; a keyboard user's matches :focus-visible and stays. A select is only
    // let go on `change`: blurring it on its opening click would shut the picker.
    const dropPointerFocus = (e) => {
        const f = root.activeElement;
        if (!f || isTextEntry(f) || (f.tagName === 'SELECT' && e.type === 'click')) return;
        if (f.matches?.(':focus-visible')) return;
        f.blur?.();
    };
    root.addEventListener('click', dropPointerFocus);
    root.addEventListener('change', dropPointerFocus);
    return overlayRoot;
}

// The host div and its closed root leave the page, except while a screen-select veil is up: its own
// tear-down clears dragVeil.
function dropOverlayRoot() {
    if (dragVeil) return;
    overlayHost?.remove();
    overlayHost = overlayRoot = null;
}

// Does a key pressed here type text? A checkbox or select keeps focus after a click but takes no
// text, so the hotkeys must keep working there. A missing `type` is text.
function isTextEntry(el) {
    if (!el) return false;
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT' && /^(text|search|url|email|password|number|tel)$/i.test(el.type || 'text');
}

// look up one of our overlay nodes inside the shadow root (replaces document.getElementById)
function overlayEl(id) {
    return overlayRoot ? overlayRoot.querySelector(`#${id}`) : null;
}

// The capture-phase half of the root's stop, called from key-guard.js. A trusted event from the host
// while a panel text field has focus is stopped before the page sees it, and a non-composed copy goes
// to that field; the original keeps its default action. Untrusted events are left alone, or a page
// could drive the panel through this hand-back.
const PANEL_EVENT_FIELDS = ['view', 'detail', 'which', 'key', 'code', 'location', 'repeat', 'isComposing',
    'ctrlKey', 'shiftKey', 'altKey', 'metaKey', 'keyCode', 'charCode', 'data', 'inputType', 'dataTransfer',
    'clipboardData'];
self.MephistoPanelTextGuard = (e) => {
    if (!e.isTrusted || !overlayHost || e.target !== overlayHost) return;
    const f = overlayRoot?.activeElement;
    if (!isTextEntry(f)) return;
    e.stopImmediatePropagation();
    const init = {bubbles: e.bubbles, cancelable: e.cancelable, composed: false};
    for (const k of PANEL_EVENT_FIELDS) if (k in e) init[k] = e[k];
    let copy;
    try { copy = new e.constructor(e.type, init); } catch (_) { return; }
    f.dispatchEvent(copy);
    if (copy.defaultPrevented) e.preventDefault();
};

// Opacity and the dock edge are per site, in the same record as the geometry.
let panelOpacity = 100;     // percent; 100 = as it always was
let panelDock = 'free';     // free | left | right
// The width the user chose. A window too short or too narrow for it shows less (resizePanelBox), and it
// comes back with the room; read off the panel, the cut width was what the next drag stored.
let panelWantW = 0;
// the window listeners one open of the panel registers; removeOverlay drops them, or each reopen
// pinned a dead panel in memory
let overlayListeners = null;
// Which open of the panel is current: bumped on every close and compared after every await, so a
// click during the asset wait cannot build a second panel.
let overlayOpenGen = 0;
function saveOverlayBox(wrap) {
    const r = wrap.getBoundingClientRect();
    saveSiteValue('box', {left: Math.round(r.left), top: Math.round(r.top), width: Math.round(panelWantW),
                          opacity: panelOpacity, dock: panelDock});
}

// Apply both to the panel now: on load, on a change, and on a window resize (a docked panel follows it).
function applyPanelStyle() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    if (!wrap) return;
    // Minimized is opacity 0: written here on any resize, it came back as an unclickable ghost.
    if (!overlayEl(RESTORE_BADGE_ID)) wrap.style.opacity = String(Math.max(40, Math.min(100, panelOpacity)) / 100);
    // a smaller window keeps the panel and its grip in sight too
    const frame = wrap.querySelector('.mephisto-panel-box');
    if (frame) keepPanelInView(wrap, frame);
    if (panelDock === 'free') return;
    // `right: 0`, not left = innerWidth - width: innerWidth counts a classic scrollbar, which then
    // covered the resize grip on Windows.
    if (panelDock === 'right') { wrap.style.left = 'auto'; wrap.style.right = '0px'; return; }
    wrap.style.right = 'auto';
    wrap.style.left = '0px';
}

// `box` is plain stored data (JSON), so nothing below can throw
function readOverlayBox() {
    const box = siteValues?.box;
    if (!box || !(box.width > 0)) return null;
    // validated here: junk in storage must not draw an invisible panel with no way back
    panelOpacity = (typeof box.opacity === 'number' && box.opacity >= 40 && box.opacity <= 100)
        ? box.opacity : 100;
    panelDock = ['free', 'left', 'right'].includes(box.dock) ? box.dock : 'free';
    // a non-numeric left/top would put the fixed box below the fold: refuse the geometry only
    if (!Number.isFinite(box.left) || !Number.isFinite(box.top)) return null;
    // The spot goes back into the viewport (saved on a bigger screen / window since resized). The width
    // stays as it was chosen: resizePanelBox cuts what is shown, and a cut one here was stored by the next drag.
    const width = Math.max(box.width, 340);
    const left = Math.min(Math.max(box.left, 0), window.innerWidth - 60);
    const top = Math.min(Math.max(box.top, 0), window.innerHeight - 40);
    return {left, top, width};
}

// Drag a box around the board when auto-detection misses. The capture is in device pixels, so the
// CSS-pixel rect is scaled by devicePixelRatio.
let dragVeil = null;   // in the closed root with the other overlays, and with no name
let endDragSelect = null;   // takes the veil down, while it is up
function startDragSelect() {
    if (dragVeil) return;
    const veil = document.createElement('div');
    dragVeil = veil;
    veil.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;pointer-events:auto;' +
        'background:rgba(0,0,0,0.25)';
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;border:2px solid #14b8a6;background:rgba(20,184,166,0.15);display:none';
    const hint = document.createElement('div');
    hint.textContent = uiText('panel.drag_hint', 'Drag a box around the board  ·  Esc to cancel');
    hint.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);' +
        'background:#1b1c22;color:#fff;padding:6px 12px;border-radius:6px;font:14px sans-serif';
    veil.appendChild(box); veil.appendChild(hint);
    getOverlayRoot().appendChild(veil);

    let sx = 0, sy = 0, dragging = false;
    const done = () => {
        veil.remove(); dragVeil = null; endDragSelect = null; document.removeEventListener('keydown', onKey, true);
        // removeOverlay leaves the host to this tear-down while the veil is up; none of our ids left = unused
        if (overlayRoot && !overlayRoot.querySelector('[id]')) { overlayHost?.remove(); overlayHost = null; overlayRoot = null; }
    };
    endDragSelect = done;
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); done(); } }
    document.addEventListener('keydown', onKey, true);
    veil.addEventListener('mousedown', (e) => {
        dragging = true; sx = e.clientX; sy = e.clientY;
        box.style.cssText += ';display:block';
        box.style.left = sx + 'px'; box.style.top = sy + 'px';
        box.style.width = box.style.height = '0px';
        e.preventDefault();
    });
    veil.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        box.style.left = Math.min(sx, e.clientX) + 'px';
        box.style.top = Math.min(sy, e.clientY) + 'px';
        box.style.width = Math.abs(e.clientX - sx) + 'px';
        box.style.height = Math.abs(e.clientY - sy) + 'px';
    });
    veil.addEventListener('mouseup', (e) => {
        if (!dragging) return;
        dragging = false;
        const r = window.devicePixelRatio || 1; // captureVisibleTab returns device pixels
        const crop = {
            x: Math.min(sx, e.clientX) * r, y: Math.min(sy, e.clientY) * r,
            w: Math.abs(e.clientX - sx) * r, h: Math.abs(e.clientY - sy) * r,
        };
        // A click (under 5 px of travel) cancels, as before. A real drag too small for a board keeps
        // the veil and its hint up for another try: closing on it said nothing about why.
        if ((crop.w < 40 * r || crop.h < 40 * r) && Math.max(crop.w, crop.h) >= 5 * r) {
            box.style.display = 'none';
            return;
        }
        done();
        if (crop.w < 40 * r || crop.h < 40 * r) return; // a stray click, not a selection
        // Back to the panel to recognise with detection skipped. Only the floating panel shares this
        // realm; the toolbar popup closes on the click that starts the drag. A panel closed before leaves
        // MephistoPanel here, unbooted: its read would run and be dropped.
        if (self.MephistoPanel?.isBooted?.() && self.MephistoPanel.snapWithCrop) self.MephistoPanel.snapWithCrop(crop);
        else console.warn('Mephisto: drag-select needs the floating panel (the toolbar popup closes when you click the page)');
    });
}

function removeOverlay() {
    // Suspend (stops the search, disposes the engine) BEFORE tearing the panel DOM down.
    try { self.MephistoPanel?.suspend?.(); } catch (e) { /* not yet booted */ }
    overlayOpenGen++;            // an open still waiting on its assets is cancelled by this close
    overlayListeners?.abort();
    overlayListeners = null;
    overlayEl(PANEL_OVERLAY_ID)?.remove();
    overlayEl(RESTORE_BADGE_ID)?.remove();
    clearPageDraws();
}

// Page unload: stop any running search so a native host is not kept busy through the unload.
window.addEventListener('pagehide', () => {
    try { self.MephistoPanel?.suspend?.(); } catch (e) { /* */ }
});
// A page restored from the back/forward cache comes back with that suspended panel on screen: rebuild it.
window.addEventListener('pageshow', (e) => {
    if (!e.persisted || !overlayEl(PANEL_OVERLAY_ID)) return;
    removeOverlay();
    toggleOverlay();
});

// The height the panel's content asks for: the left column's (popup.css gives it a floor), or in Compact that of the
// quick settings beside it, whose scrolling part takes the room there is and asks for none.
function panelContentH(frame) {
    const left = frame.querySelector('#left-col'), right = frame.querySelector('#quick-settings');
    if (!left || !right) return POPUP_H;
    const rightH = [...right.children].reduce((h, el) => h + (el.classList.contains('qs-panels') ? 0 : el.offsetHeight), 0);
    return Math.ceil(Math.max(left.offsetHeight, rightH));
}

// The height the box gets, at the scale the user chose: its content's, up to the window's, past which popup.css lets
// it scroll. The column's floor is never cut: in a window too low for that much resizePanelBox draws it smaller. A box up to PANEL_SLACK taller than its content stays: a reason or a fifth line comes and goes with
// every move, and the buttons at the foot must not go up and down under the cursor with it.
const PANEL_SLACK = 48;
function panelTargetH(frame) {
    const ceiling = Math.floor(Math.max(POPUP_H, (window.innerHeight - 60) / (panelWantW / POPUP_W || 1)));
    const content = panelContentH(frame), h = Math.min(content, ceiling), now = parseFloat(frame.style.height) || 0;
    return now > h && now - content <= PANEL_SLACK && now <= ceiling ? now : h;
}

function resizePanelBox() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    const frame = wrap?.querySelector('.mephisto-panel-box');
    if (!wrap || !frame) return;
    let scale = wrap.offsetWidth / POPUP_W; // the live scale: the user may have resized the panel
    const h = panelTargetH(frame);
    // The height follows the width, so a width saved in a taller window (or a window made shorter)
    // stood taller than the window: a 681 px panel was 799 px in a 700 px window, its last rows and
    // the only resize grip below the fold. The width is cut to where the box fits, the grip's rule
    // (340 the floor, 95% of the width the cap), and goes back to panelWantW with the room. Not
    // during a drag, grip resize or minimize, as keepPanelInView.
    if (frame.style.pointerEvents !== 'none') {
        const w = Math.min(panelWantW, Math.max(Math.floor((panelViewH() - 24) / h * POPUP_W), 340),
            Math.round(window.innerWidth * 0.95));
        if (wrap.offsetWidth !== w) {
            scale = w / POPUP_W;
            wrap.style.width = `${w}px`;
            frame.style.transform = `scale(${scale})`;
        }
    }
    frame.style.height = `${h}px`;
    wrap.style.height = `${Math.round(24 + h * scale)}px`;
    keepPanelInView(wrap, frame);
}

// The visible size: innerWidth and innerHeight count a classic scrollbar, which would cover the grip.
function panelViewW() {
    return Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
}
function panelViewH() {
    return Math.min(window.innerHeight, document.documentElement.clientHeight || window.innerHeight);
}

// The bottom, where the resize grip is, stays inside the window: a box saved lower or in a taller
// window, or grown by its content, reopened with its grip out of reach (rig: grip at y 980 of 950).
// Here, not in readOverlayBox: only now is the content's height known. It moves the
// box up and keeps its size. It saves nothing itself, but the next drag, resize or Opacity/Dock change
// stores the spot it moved to. A box taller than the window goes to the top. The right edge the same
// way, a wider box stopping at 0: a panel dragged to x 1200 sat wholly outside a window snapped to
// 1024 px, the engine and autoplay running out of sight. One anchored by `right: 0` follows that edge
// by itself. Not during a drag, a grip resize, a minimize or a click-through: the frame's
// pointer-events are 'none' then, and each of those runs it again when it ends.
function keepPanelInView(wrap, frame) {
    if (frame.style.pointerEvents === 'none') return;
    const r = wrap.getBoundingClientRect(), vh = panelViewH(), vw = panelViewW();
    if (r.bottom > vh && r.top > 0) wrap.style.top = `${Math.max(0, Math.round(vh - r.height))}px`;
    if (r.right > vw && r.left > 0 && wrap.style.right !== '0px') wrap.style.left = `${Math.max(0, Math.round(vw - r.width))}px`;
}

// Re-size when the content changes its height: the observer fires for that only, and once at the start. The box's own
// height changes none of what it watches.
function watchPanelContent(frame) {
    const obs = new ResizeObserver(() => resizePanelBox());
    for (const el of frame.querySelectorAll('#left-col, #quick-settings > :not(.qs-panels)')) obs.observe(el);
}

// Undo a minimize: one copy for the restore badge and the hotkey, so neither leaves pointer-events off.
function restoreOverlay(wrap, badge) {
    const frame = wrap.querySelector('.mephisto-panel-box');
    // a badge restored from the keyboard hands its focus back to the control that minimized the panel
    const hadFocus = !!badge?.matches?.(':focus');
    wrap.style.pointerEvents = 'auto';
    if (frame) frame.style.pointerEvents = 'auto';
    wrap.inert = false;
    if (badge) badge.remove();
    self.MephistoPanel?.setMinimized?.(false);
    resizePanelBox();    // the window may have changed size meanwhile
    applyPanelStyle();   // the Opacity setting, not a hard 100%
    if (hadFocus) wrap.querySelector('.mephisto-overlay-min')?.focus();
}

// The title-bar controls and the restore badge are not <button>s, so Tab skipped them and a keyboard
// user could close, minimize or restore the panel only by hotkey. This gives each a button role, a tab
// stop and Enter/Space; the key stays ours (Space would scroll the site, and sites bind keys).
function keyboardPressable(el) {
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        el.click();
    });
}

// Hotkey entry point: minimize or restore. Returns whether it acted, so the key is only swallowed then.
function toggleMinimizeOverlay() {
    const wrap = overlayEl(PANEL_OVERLAY_ID);
    if (!wrap) return false;
    const badge = overlayEl(RESTORE_BADGE_ID);
    if (badge) { restoreOverlay(wrap, badge); return true; }
    minimizeOverlay(wrap);
    return true;
}

// The restore badge's corner. Not top-right: that is the sites' account menu, and on lichess the badge
// sat on the Preferences button (a click restored the panel and never opened the menu). Bottom-right
// is free on lichess and chess.com (rig, 08.12.2026); bottom-left if the board reaches it, since a badge
// on a square would take the autoplay click that minimizing exists to let through.
const RESTORE_BADGE_SIZE = 38, RESTORE_BADGE_INSET = 12;
function restoreBadgeSpot() {
    const s = RESTORE_BADGE_SIZE, m = RESTORE_BADGE_INSET, W = window.innerWidth, H = window.innerHeight;
    let bb = null;
    try { bb = clickableBoardBounds(); } catch (e) { /* no board: any corner */ }
    const clear = (x, y) => !bb || !(x < bb.right && x + s > bb.left && y < bb.bottom && y + s > bb.top);
    if (clear(W - s - m, H - s - m)) return `right: ${m}px; bottom: ${m}px;`;
    if (clear(m, H - s - m)) return `left: ${m}px; bottom: ${m}px;`;
    return 'top: 4px; right: 4px;';
}

// A UI string in the panel's language (popup.js loads the table before the panel is built). Before the
// first open on a page the table is not loaded yet, so the opening placeholder says it in English.
function uiText(key, dflt, vars) {
    // the fallback fills {name} too: a raw "{why}" would hide the reason a start failed
    const own = () => dflt.replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
    try { return self.MephistoI18n?.t(key, dflt, vars) ?? own(); } catch (e) { return own(); }
}

// The badge says autoplay is running only when it is: the old fixed text claimed it with Autoplay off.
function badgeLabel() {
    return config?.autoplay
        ? uiText('panel.badge.restore_autoplay', 'Restore Mephisto (autoplay is still running)')
        : uiText('panel.badge.restore', 'Restore Mephisto');
}

// The title bar's buttons are glyphs, so each carries its text as the tooltip and the accessible name.
// No autoplay claim on Minimize: Autoplay may be off. Run again by popup.js's apply_language, so a
// language switch reaches the bar; baseTitle is the text annotate_hotkey_labels appends the key to.
const BAR_LABELS = [
    ['mephisto-overlay-compact', 'panel.bar.compact', 'Compact / expanded: collapse to just the move and score'],
    ['mephisto-overlay-min', 'panel.bar.minimize', 'Minimize (the panel keeps running)'],
    ['mephisto-overlay-close', 'panel.bar.close', 'Close'],
];
function labelPanelBar(scope = overlayEl(PANEL_OVERLAY_ID)) {
    for (const [cls, key, dflt] of BAR_LABELS) {
        const el = scope?.querySelector(`.${cls}`);
        if (!el) continue;
        const text = uiText(key, dflt);
        el.setAttribute('aria-label', text);
        el.dataset.baseTitle = text;
        el.title = text;
    }
    // the grip sits beside the bar, in the panel box: only the whole-box scope reaches it
    const grip = scope?.querySelector('.mephisto-overlay-grip');
    if (grip) grip.title = uiText('panel.grip.resize', 'Resize');
}

// The look of the frame (title bar, grip, badge) is in popup.css; here stand only place, size and scale.
// The horse of the icon as one path: a picture file would need an address that tells the page our id.
const HORSE_SVG = '<svg class="mephisto-horse" viewBox="0 0 286 310" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="' +
    'M97 18L122 48C188 54 238 106 256 175C267 218 270 255 270 294H80C80 264 92 246 110 230C130 211 139 198 137 178' +
    'C118 189 101 192 89 198L82 219C71 224 59 223 49 215C36 219 22 208 18 189C22 176 39 160 45 148C53 126 57 104 70 88L67 40L90 62Z' +
    'M76 124C82 110 96 106 106 113C102 125 88 129 76 124Z"/></svg>';
const barIcon = (path) => '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
    `stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;

function setPanelDark(dark) {
    for (const id of [PANEL_OVERLAY_ID, RESTORE_BADGE_ID]) overlayEl(id)?.classList.toggle('mephisto-dark', dark);
}

// Minimize = hide the panel without tearing it down, so the engine and autoplay keep running.
// pointer-events:none makes it click-through, so it cannot eat an autoplay click on a square.
// inert takes it off the keyboard too: opacity 0 alone left a keyboard-focused toggle focused under
// the minimize hotkey, for a later Space or arrow to change unseen, and Shift+Tab from the page
// walked into the hidden controls (rig, lichess analysis: focus stayed on Autoplay).
function minimizeOverlay(wrap) {
    const frame = wrap.querySelector('.mephisto-panel-box');
    wrap.style.opacity = '0';
    wrap.style.pointerEvents = 'none';
    // on the frame too: the drag's mouseup leaves an inline pointer-events:auto on it
    if (frame) frame.style.pointerEvents = 'none';
    wrap.inert = true;
    const f = overlayRoot?.activeElement;
    if (f && wrap.contains(f)) f.blur();
    self.MephistoPanel?.setMinimized?.(true);
    if (overlayEl(RESTORE_BADGE_ID)) return;
    // a button, so Tab reaches it and Enter or Space restores; a div was mouse-only
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.id = RESTORE_BADGE_ID;
    // read on hover and focus too: Autoplay can be switched by its hotkey while minimized
    const label = () => { const text = badgeLabel(); badge.title = text; badge.setAttribute('aria-label', text); };
    label();
    badge.innerHTML = HORSE_SVG;
    badge.style.cssText = `position: fixed; ${restoreBadgeSpot()} z-index: 2147483646; ` +
        `width: ${RESTORE_BADGE_SIZE}px; height: ${RESTORE_BADGE_SIZE}px;`;
    badge.addEventListener('pointerenter', label);
    badge.addEventListener('focus', label);
    badge.addEventListener('click', () => restoreOverlay(wrap, badge));
    keyboardPressable(badge);
    // minimized from the keyboard: focus would stay on a control that is now invisible and click-through
    const hadFocus = !!wrap.matches?.(':focus-within');
    getOverlayRoot().appendChild(badge);
    setPanelDark(MephistoConfig.themeIsDark());
    if (hadFocus) badge.focus();
}

// Tell the worker whether this tab has the panel open (see panelTabs there). Best-effort.
function notePanelState(state) {
    try { chrome.runtime.sendMessage({panelState: state}, () => void chrome.runtime.lastError); } catch (e) { /* worker asleep */ }
}

// Fresh installs open below the site's top bar, not on it: at top 4 px the title bar covered lichess's
// sign-in, Preferences and account menu (header#top, 0-60 px; rig, 17.12.2026). chess.com has no top
// bar on desktop, so it keeps 4 px. Only a short bar across most of the top counts: a tall or narrow
// <header> (an article's) is not the site's menu row.
function defaultPanelTop() {
    let top = 4;
    try {
        for (const h of document.querySelectorAll('header, [role=banner]')) {
            const r = h.getBoundingClientRect();
            if (r.top <= 4 && r.bottom > top && r.height <= 120 && r.width >= window.innerWidth / 2) {
                top = Math.round(r.bottom) + 4;
            }
        }
    } catch (e) { /* the corner it always had */ }
    return top;
}

// A failed open leaves the placeholder up so the failure is seen, now with a close button. Without
// one only the toolbar icon or a reload took down a box sitting on the site's account menu: the
// hotkeys stay dead until the panel boots. Its look is inline: the panel's styles have not arrived.
function placeholderFailed(placeholder, text) {
    placeholder.textContent = text;
    placeholder.style.paddingRight = '34px';   // the text clears the button
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'mephisto-overlay-close';
    x.textContent = '✕';
    const label = uiText('panel.bar.close', 'Close');
    x.title = label;
    x.setAttribute('aria-label', label);
    x.style.cssText = 'position: absolute; top: 6px; right: 6px; width: 24px; height: 24px; padding: 0; ' +
        'margin: 0; border: 0; background: none; color: inherit; font-family: inherit; font-size: 14px; ' +
        'line-height: 1; cursor: pointer; appearance: none;';
    x.addEventListener('click', () => closePanel());
    placeholder.appendChild(x);
}

// The bar leaves the status about 250 px at the default width (~45 characters at 11 px), so a long one
// ("X is not a variant this engine has - the analysis below is standard chess", the self-test line, a
// German or Russian status) lost the half that explains it to the ellipsis. Its full text rides along
// as the tooltip. Observed, not set by the writers: popup.js paints the line from several places.
function mirrorStatusTitle(el) {
    const sync = () => { el.title = el.textContent.trim(); };
    sync();
    new MutationObserver(sync).observe(el, {childList: true, characterData: true, subtree: true});
}

// The panel width a grip drag asks for. `g` is the drag's start: {fromX, fromY, startW, top, right},
// `right` the right edge to keep, or null to keep the left one.
// A grip on the window's right edge could only shrink the panel: in a maximized window the mouse
// cannot go further right. Such a panel grows by the grip's vertical travel instead (the bottom edge
// follows the mouse, the left edge moves out), which works in both directions.
// The height follows the width (aspect-locked), so the width is also capped where the bottom reaches
// the window's: uncapped, a 940px panel stood 1095px tall in a 950px window, its grip out of reach.
// 340 still wins in a window too short for even that. A panel already past the bottom keeps its start
// width as the cap (only shrinking), or the first wiggle snapped it.
function gripResizeW(g, x, y, frameH) {
    const fitW = Math.max(Math.floor((panelViewH() - g.top - 24) / frameH * POPUP_W), g.startW);
    const drag = g.right === null ? x - g.fromX : Math.round((y - g.fromY) * POPUP_W / frameH);
    return Math.min(Math.max(Math.min(g.startW + drag, fitW), 340), Math.round(window.innerWidth * 0.95));
}

// A press that may start a title-bar drag or a grip resize: the main button, no Ctrl. On macOS a
// right-click or Ctrl+click opens the context menu on mousedown and the menu takes the mouseup, so
// the window mouseup that ends the drag never came and the panel followed a mouse with no button
// held, its content unclickable, until the next click anywhere.
function panelPress(e) {
    return e.button === 0 && !e.ctrlKey;
}

// The panel's title bar: the brand, a slot for the status line and health dot (movePanelStatusIntoBar), and the
// compact, minimise and close buttons. Titles and aria-labels: labelPanelBar.
function buildPanelBar() {
    const bar = document.createElement('div');
    bar.className = 'mephisto-bar';
    bar.innerHTML = `${HORSE_SVG}<b>Mephisto</b><span class="mephisto-bar-slot"></span>` +
        `<button type="button" class="mephisto-overlay-compact">${barIcon('M4 10l4-4 4 4')}</button>` +
        `<button type="button" class="mephisto-overlay-min">${barIcon('M3.5 8h9')}</button>` +
        `<button type="button" class="mephisto-overlay-close">${barIcon('M4 4l8 8M12 4l-8 8')}</button>`;
    labelPanelBar(bar);
    return bar;
}

// Status line and engine-health dot are MOVED into the title bar (popup.js still finds them by id
// through the shadow root).
function movePanelStatusIntoBar(bar, panelBody) {
    const barSlot = bar.querySelector('.mephisto-bar-slot');
    const barStatus = panelBody.querySelector('#game-detection');
    const barHealth = panelBody.querySelector('#engine-health');
    if (barStatus) {
        barSlot.appendChild(barStatus);
        mirrorStatusTitle(barStatus);
    }
    if (barHealth) barSlot.appendChild(barHealth);
}

// The resize grip: rescales the whole panel (aspect-locked: the layout is fixed, the SCALE changes)
function makeResizeGrip() {
    const grip = document.createElement('div');
    grip.className = 'mephisto-overlay-grip';
    grip.title = uiText('panel.grip.resize', 'Resize');
    return grip;
}

// The panel's scripts are put into this page when a panel first opens here, and stay. Two opens in a row share one
// ask: a second popup.js would replace a live panel. Null until then, never a page element of that name.
self.MephistoPanel = null;
let panelLoad = null;
function loadPanelScripts() {
    if (self.MephistoPanel) return Promise.resolve();
    panelLoad ??= chrome.runtime.sendMessage({needPanel: true}).then(r => {
        if (!self.MephistoPanel) throw new Error(r?.error || 'the panel did not load');
    }).finally(() => { panelLoad = null; });
    return panelLoad;
}

// The panel's markup and CSS from the worker, once its scripts, its language and its settings are in too. null when
// they did not come (the placeholder says why) or the panel was closed meanwhile. `paint` colours the placeholder.
async function loadPanelAssets(placeholder, paint) {
    const assetsAsked = Date.now();
    const myOpen = ++overlayOpenGen;
    const slow = setTimeout(() => {
        placeholder.textContent = uiText('panel.boot.slow', 'Mephisto - waiting for the extension’s ' +
            'background worker. It can be slow to start after a browser restart.');
    }, 2500);

    // The saved language's table rides beside the assets, so the panel paints translated (see below).
    let langReady = null;
    const preload = () => { langReady = self.MephistoPanel.preloadLanguage(); self.MephistoPanel.preloadPieces(); };
    let assets;
    try {
        await MephistoConfig.ready;   // an unreadable store leaves the defaults
        paint();
        // only the chosen board theme's texture is inlined (784 KB of the old payload was the other two)
        let boardTheme = null;
        try { boardTheme = JSON.parse(MephistoConfig.get('board')) || null; } catch (e) { /* unset */ }
        [assets] = await Promise.race([
            Promise.all([chrome.runtime.sendMessage({getPanelAssets: {board: boardTheme, askedAt: assetsAsked}}),
                loadPanelScripts().then(preload)]),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after 20s')), 20000)),
        ]);
    } catch (e) {
        clearTimeout(slow);
        bgLogAlways('panel assets failed', {ms: Date.now() - assetsAsked, why: String(e && e.message || e)});
        placeholderFailed(placeholder, uiText('panel.boot.failed_start', 'Mephisto could not start: {why}. ' +
            'Reload this page, or reload the extension on chrome://extensions.', {why: e && e.message || e}));
        return null;   // the placeholder stays, so the failure is visible
    }
    clearTimeout(slow);
    bgLogAlways('panel assets', {ms: Date.now() - assetsAsked});
    // Built before the table landed, a German panel painted in English and switched a moment later, on
    // every open. Capped, so a slow locale costs a flash, never a panel.
    await Promise.race([langReady, new Promise(r => setTimeout(r, LANG_WAIT_MS))]);
    await loadSiteValues();
    // dismissed or reopened while the worker was answering
    if (myOpen !== overlayOpenGen || !placeholder.isConnected) {
        bgLogAlways('panel open cancelled while waiting for assets', {ms: Date.now() - assetsAsked});
        return null;
    }
    if (!assets || assets.error || !assets.html) {
        bgLogAlways('panel assets unavailable', {error: assets && assets.error});
        placeholderFailed(placeholder, assets?.error
            ? uiText('panel.boot.failed_load_why', 'Mephisto could not load its panel: {why}. Try reloading this page.',
                {why: assets.error})
            : uiText('panel.boot.failed_load', 'Mephisto could not load its panel. Try reloading this page.'));
        return null;
    }
    return assets;
}

// A left press on `handle` starts what onPress(e) returns, {move(e), end()} or null for none. The window is listened
// to from the press to the release only, and not after `signal` (the panel is gone).
function pressDrag(handle, frame, signal, onPress) {
    let held = null;
    signal.addEventListener('abort', () => held?.abort());
    handle.addEventListener('mousedown', e => {
        const drag = panelPress(e) && onPress(e);
        if (!drag) return;
        e.preventDefault();
        held?.abort();   // the last release never came
        held = new AbortController();
        frame.style.pointerEvents = 'none';   // the panel must not eat mousemove mid-drag
        window.addEventListener('mousemove', drag.move, {signal: held.signal});
        window.addEventListener('mouseup', () => {
            held.abort();
            // the minimize hotkey works with the button held: a minimized panel stays click-through
            if (!overlayEl(RESTORE_BADGE_ID)) frame.style.pointerEvents = 'auto';
            drag.end();
        }, {signal: held.signal});
    });
}

// The corner grip: resizes, and stores the size as a drag stores the spot
function startPanelResize(e, wrap, frame) {
    e.stopPropagation();
    const rect = wrap.getBoundingClientRect();
    // a panel on the right edge (Dock Right, the fresh-install spot, or dragged there) keeps that
    // edge and grows to the left, see gripResizeW
    const from = {fromX: e.clientX, fromY: e.clientY, startW: rect.width, top: rect.top,
                  right: panelDock === 'right' || rect.right >= panelViewW() - 1 ? rect.right : null};
    // positioned by left and top from here: a right-anchored panel's left follows its width below
    wrap.style.left = `${rect.left}px`;
    wrap.style.top = `${rect.top}px`;
    wrap.style.right = 'auto';
    return {
        move(e) {
            const frameH = parseFloat(frame.style.height) || POPUP_H;   // the frame's own height: it follows the content
            const w = panelWantW = gripResizeW(from, e.clientX, e.clientY, frameH), scale = w / POPUP_W;
            wrap.style.width = `${w}px`;
            wrap.style.height = `${Math.round(24 + frameH * scale)}px`;
            frame.style.transform = `scale(${scale})`;
            if (from.right !== null) wrap.style.left = `${Math.round(from.right - w)}px`;
        },
        end() {
            // re-dock (no-op for `free`) before persisting the box: the resize placed it by its left edge,
            // and a right-docked one goes back to `right: 0`
            applyPanelStyle();
            saveOverlayBox(wrap);
        },
    };
}

// The title bar: moves the panel
function startPanelDrag(e, wrap) {
    // A press anywhere on a bar button (its glyph and its shortcut hint are child spans) is that
    // button's: a drag from it moved the panel under the cursor, the mouseup landed on the same
    // button, and its click then toggled Compact or minimized the panel too.
    if (e.target.closest('.mephisto-overlay-compact, .mephisto-overlay-min, .mephisto-overlay-close')) return null;
    const {clientX: fromX, clientY: fromY} = e, start = wrap.getBoundingClientRect();
    let moved = false;
    return {
        move(e) {
            // a click is not a drag: a few pixels of hand tremor on a press must not move the panel
            if (!moved && Math.abs(e.clientX - fromX) < 4 && Math.abs(e.clientY - fromY) < 4) return;
            moved = true;
            // Inside the window: Chrome keeps sending mousemove past its edge while the button is held. A
            // panel dropped out there (close button included) stayed out of sight until a reopen, and one
            // past the bottom had its grip out of reach. The same rule as a window resize: a wider one at 0.
            const {width, height} = wrap.getBoundingClientRect();
            const inside = (at, room) => `${Math.min(Math.max(0, at), Math.max(0, room))}px`;
            wrap.style.left = inside(start.left + e.clientX - fromX, panelViewW() - width);
            wrap.style.top = inside(start.top + e.clientY - fromY, panelViewH() - height);
            wrap.style.right = 'auto';
        },
        end() {
            // a click on the bar is not a drag: it would store a right-docked panel as undocked
            if (!moved) return;
            // dragging a docked panel undocks it, unless it still touches its edge: moved only up or down,
            // a right-docked panel keeps its right edge as a left-docked one keeps left 0
            const r = wrap.getBoundingClientRect();
            if (panelDock === 'left' ? r.left === 0 : panelDock === 'right' && Math.abs(r.right - panelViewW()) <= 1) {
                applyPanelStyle();   // anchored by right: 0 again, so it follows the next window resize
            } else if (panelDock !== 'free') {
                panelDock = 'free';
                // the Dock select reads its value only on open; tell it
                self.MephistoPanel?.panelStyleChanged?.();
            }
            saveOverlayBox(wrap);
        },
    };
}

async function toggleOverlay() {
    if (overlayEl(PANEL_OVERLAY_ID)) return closePanel();
    notePanelState('open');
    // The panel's markup and CSS arrive as BYTES: a chrome-extension:// URL would hand the page our id
    // and land in its Resource Timing.
    const overlayRoot = getOverlayRoot();

    // Something on screen before anything is awaited: a slow-waking worker meant ten seconds of nothing.
    const placeholder = document.createElement('div');
    placeholder.id = PANEL_OVERLAY_ID;
    // Inline: the styles come with the panel. The first open in a page has the system's theme here, as the settings are
    // not read yet, and loadPanelAssets paints again in the chosen one.
    const paint = () => Object.assign(placeholder.style, MephistoConfig.themeIsDark()
        ? {background: '#1c1e22', color: '#e8eaec'} : {background: '#f7f8f9', color: '#14171a'});
    placeholder.style.cssText = `position: fixed; top: ${defaultPanelTop()}px; right: 0; z-index: 2147483646; ` +
        'width: 220px; padding: 12px 14px; border-radius: 8px; ' +
        'font: 13px/18px -apple-system, "Roboto", system-ui, sans-serif; ' +
        'box-shadow: 0 6px 24px rgba(0,0,0,.3);';
    paint();
    placeholder.textContent = uiText('panel.boot.starting', 'Mephisto - starting…');
    overlayRoot.appendChild(placeholder);
    const assets = await loadPanelAssets(placeholder, paint);
    if (!assets) return;
    placeholder.remove();   // replaced by the real panel below
    // popup.js applies Compact only after its own config await, past the first resizePanelBox below. Sized in full
    // first, a compact panel parked low was pushed up ~300 px by keepPanelInView and stayed there once it shrank
    // (and the next drag saved that spot). Read here, it starts right.
    let compact = false;
    try { compact = !!JSON.parse(MephistoConfig.get('compact')); } catch (e) { /* unreadable reads as off */ }
    // saved geometry wins (drag/resize persists it); fresh installs get the scaled default at top-right,
    // under the site's top bar
    const saved = readOverlayBox();
    const startW = panelWantW = saved ? saved.width : Math.round(POPUP_W * OVERLAY_SCALE);
    const scale = startW / POPUP_W;
    const wrap = document.createElement('div');
    wrap.id = PANEL_OVERLAY_ID;
    wrap.style.cssText = 'position: fixed; z-index: 2147483646; ' +
        (saved ? `top: ${saved.top}px; left: ${saved.left}px; ` : `top: ${defaultPanelTop()}px; right: 0; `) +
        `width: ${startW}px; height: ${Math.round(24 + POPUP_H * scale)}px;`;
    wrap.className = `mephisto-frame${MephistoConfig.themeIsDark() ? ' mephisto-dark' : ''}`;

    const bar = buildPanelBar();

    // The panel itself, as a plain div in the closed root, not an iframe: a browsing context shows in
    // window.length, which a closed shadow root does not hide.
    const frame = document.createElement('div');
    frame.className = 'mephisto-panel-box';
    frame.style.cssText = `width: ${POPUP_W}px; height: ${POPUP_H}px; transform: scale(${scale}); transform-origin: top left;`;
    const panelBody = document.createElement('div');
    panelBody.id = 'mephisto-panel-body'; // stands in for popup.html's <body> (CSS is rehomed onto it)
    panelBody.classList.toggle('mephisto-compact', compact);
    panelBody.innerHTML = assets.html;
    frame.appendChild(panelBody);

    movePanelStatusIntoBar(bar, panelBody);
    if (!overlayRoot.querySelector('style[data-mp]')) {
        const style = document.createElement('style'); // scoped to the shadow root; never touches the page
        style.setAttribute('data-mp', '');
        style.textContent = assets.css;
        overlayRoot.appendChild(style);
    }

    const grip = makeResizeGrip();

    wrap.append(bar, frame, grip);
    overlayRoot.appendChild(wrap);
    bar.querySelector('.mephisto-overlay-close').addEventListener('click', () => self.MephistoContent.closePanel());
    bar.querySelector('.mephisto-overlay-min').addEventListener('click', () => minimizeOverlay(wrap));
    // popup.js owns the compact setting and calls back into MephistoContent.setPanelCompact
    bar.querySelector('.mephisto-overlay-compact')
        .addEventListener('click', () => self.MephistoPanel?.toggleCompact?.());
    for (const el of bar.querySelectorAll('.mephisto-overlay-compact, .mephisto-overlay-min, .mephisto-overlay-close')) keyboardPressable(el);
    // Boot the panel: popup.js runs in THIS isolated world, so a direct call (a module import would
    // need web_accessible_resources and leak the id via Resource Timing).
    try {
        self.MephistoPanel.initPanel(overlayRoot, assets.tabId);
        // the markup is in place: from then on the box follows its content
        resizePanelBox();
        watchPanelContent(frame);
    } catch (e) {
        console.warn('Mephisto: panel failed to start', e);
    }

    // every window listener of the panel goes under one signal, aborted by removeOverlay
    overlayListeners?.abort();
    overlayListeners = new AbortController();
    const {signal} = overlayListeners;
    pressDrag(grip, frame, signal, (e) => startPanelResize(e, wrap, frame));
    pressDrag(bar, frame, signal, (e) => startPanelDrag(e, wrap));
    applyPanelStyle();
    // the size first, then the spot: a narrower or shorter window can need both
    window.addEventListener('resize', () => { resizePanelBox(); applyPanelStyle(); }, {signal});
}
