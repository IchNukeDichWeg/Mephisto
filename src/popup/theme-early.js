// Runs from the top of the toolbar popup's <body>, before its first paint: popup.js applies the theme
// only after the tab query and the storage read, and even a toggle at its boot came after a paint (rig,
// popup page in a tab: 2 light frames on 2 of 3 dark opens, 1 with the boot toggle, 0 with this). It
// reads the extension-origin mirror of the theme key, as the options page does; apply_theme corrects
// a stale one. In-page the worker strips this tag (buildPanelAssets) and themeIsDark runs in initPanel.
try {
    const t = JSON.parse(localStorage.getItem('theme') || 'null');
    if (t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.body.classList.add('mephisto-dark');
    }
} catch (e) { /* no mirror yet: apply_theme sets it */ }
