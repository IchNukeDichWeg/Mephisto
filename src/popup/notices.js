// The panel's notices (update, calibration, engine advice): one shared slot, shown one at a time.
// Split out of popup.js, which calls this with its `popup` object (the panel state it reads, live)
// and takes what it returns.
self.MephistoParts.notices = function (popup) {

// The notices have no href, so Enter and Space click them, as for the other role=button controls.
function notice_key(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.currentTarget.click();
}

// ONE NOTICE AT A TIME. The three share one absolute slot, so two shown together painted one over the
// other as a garbled two-layer box: a fresh install on a slow machine gets the engine advice and the
// calibration offer a few frames apart. A later notice waits for the slot (its flag is already spent,
// so it is shown once the slot frees in this panel, not on a later one). #notice-close hides the shown
// notice without applying it; before it, an unwanted offer stayed over the readout all session.
const NOTICE_IDS = ['update-notice', 'calibrate-notice', 'engine-notice'];
let notice_queue = [];
function shown_notice(except) {
    return NOTICE_IDS.map((id) => popup.PANEL_ROOT.getElementById(id)).find((n) => n && n !== except && !n.hidden) || null;
}
function show_notice(el) {
    if (shown_notice(el)) {
        if (!notice_queue.includes(el)) notice_queue.push(el);
        return;
    }
    el.hidden = false;
    sync_notice_close();
}
function hide_notice(el) {
    el.hidden = true;
    notice_queue = notice_queue.filter((n) => n !== el);
    const next = notice_queue.shift();
    if (next) show_notice(next);
    else sync_notice_close();
}
function sync_notice_close() {
    const btn = popup.PANEL_ROOT.getElementById('notice-close');
    if (!btn) return;
    btn.hidden = !shown_notice(null);
    btn.onclick = (e) => {
        e.preventDefault();
        const el = shown_notice(null);
        if (el) hide_notice(el);
    };
}

return {notice_key, show_notice, hide_notice};
};
