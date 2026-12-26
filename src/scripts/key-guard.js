// Typing in the floating panel never reaches the page, capture phase included. Loaded at document_start,
// so these are the first window capture listeners; the root's own stop runs in the bubble phase, after
// the page's capture listeners. The decision lives in content-script.js (self.MephistoPanelTextGuard).
// textInput has no constructor, so it is stopped without a hand-back; that does not cancel the insertion.
// The flag tells the worker that this page was loaded under the extension that runs now (claimPage).
self.MephistoKeyGuard = true;
(() => {
    for (const type of ['keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'textInput', 'paste', 'cut', 'copy',
                        'compositionstart', 'compositionupdate', 'compositionend']) {
        window.addEventListener(type, (e) => { self.MephistoPanelTextGuard?.(e); }, true);
    }
})();
