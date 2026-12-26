import { define } from "../../../framework/require.js";
import { SettingsPage } from "../../../util/SettingsPage.js";

class AppearanceSettings extends SettingsPage {
    init() {
        const langSelect = document.getElementById('language_select');
        if (langSelect && !langSelect.options.length) {
            for (const {code, name} of MephistoI18n.LANGUAGES) {
                langSelect.add(new Option(name, code));
            }
        }
        M.FormSelect.init(document.querySelectorAll('select'), {});
        M.Range.init(document.querySelectorAll('input[type=range]'), {});
        this.registerFormElement('pieces', 'Pieces:', 'select', 'wikipedia.svg');
        this.registerFormElement('board', 'Board:', 'select', 'brown');
        this.registerFormElement('coordinates', 'Coordinates:', 'checkbox', false);
        const theme = this.registerFormElement('theme', 'Theme:', 'select', 'system');
        theme.registerChangeListener(() => window.mephistoApplyTheme?.());
        // Materialize copied the option text at init, so the selects with translated options are rebuilt
        const lang = this.registerFormElement('language', 'Language:', 'select', MephistoI18n.DEFAULT_LANG);
        lang.registerChangeListener(() => {
            if (this.populating) return;   // the stored language, which the page is already in
            Promise.resolve(window.mephistoApplyLanguage?.(lang.getValue()))
                .then(() => {
                    M.FormSelect.init(document.querySelectorAll('#theme_select, #arrow_palette_select'), {});
                    this.nameControls();
                    this.refreshChanged?.();   // "Changed only (3)" and the Reset buttons are written by script
                })
                .catch(() => { /* the old language stays */ });
        });
        // the hex field is the SETTING (empty = shipped default); the colour picker mirrors it
        const HEX6 = /^#[0-9a-fA-F]{6}$/;
        // trimmed; 3 or 6 hex digits, '#' optional, become #rrggbb; anything else is returned as typed
        const full_hex = (raw) => {
            const s = String(raw).trim(), m = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(s);
            if (!m) return s;
            return '#' + (m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1]);
        };
        const ARROW_COLORS = [
            ['arrow_color_line1', '#0a5bd3'], ['arrow_color_line2', '#0f9d58'],
            ['arrow_color_line3', '#e0a400'], ['arrow_color_line4', '#e8710a'],
            ['arrow_color_line5', '#9333ea'], ['arrow_color_forced_ours', '#d81b8c'],
            ['arrow_color_forced_theirs', '#00a693'], ['arrow_color_pv_walk', '#8f8f8f'],
            ['arrow_color_threat', '#bf0000'], ['arrow_color_book', '#14b8a6'],
            ['arrow_color_human_reply', '#a8657f'], ['arrow_color_safety_net', '#4c9f70'],
            ['arrow_color_tb', '#f59e0b'], ['arrow_color_refute', '#d1495b'],
            ['arrow_color_human_error', '#a0522d'],
        ];
        // the pickers show only under Custom but stay stored; the panel applies the palette
        const palette = this.registerFormElement('arrow_palette', 'Arrow Palette:', 'select', 'default');
        const sync_palette = () => {
            document.getElementById('arrow_custom_block')?.classList.toggle('hidden', palette.getValue() !== 'custom');
        };
        palette.registerChangeListener(sync_palette);
        sync_palette();
        const opacity = this.registerFormElement('arrow_opacity', 'Arrow Opacity:', 'range', 75);
        opacity.registerChangeListener(() => {
            const out = opacity.elem?.closest?.('.set-row')?.querySelector('.set-val');
            if (out) out.innerText = opacity.getValue();
        });
        for (const [key, shippedColor] of ARROW_COLORS) {
            const field = this.registerFormElement(key, key + ':', 'input', '');
            const picker = document.getElementById(key + '_picker');
            const text = document.getElementById(key + '_input');
            if (!picker || !text || field.missing) continue;
            // the panel reads only #rrggbb (popup.js HEX_COLOR_RE) and draws the shipped colour for
            // anything else, so a value it cannot use is flagged rather than silently ignored
            const mark = (bad) => {
                text.setAttribute('aria-invalid', String(bad));
                text.title = bad ? MephistoI18n.t('set.arrow_color_bad', 'Not a colour the arrows can use. Type # and six hex digits, such as #1e90ff, or leave it empty for the shipped colour.') : '';
            };
            const sync = () => {
                const ok = HEX6.test(text.value);
                picker.value = ok ? text.value : shippedColor;
                // flagged once the field is left, so a colour half typed is not called wrong mid-word
                if (ok || text.value === '') mark(false);
                else if (document.activeElement !== text) mark(true);
            };
            sync();
            field.registerChangeListener(sync);
            // '#f00' is CSS shorthand the panel does not read: written out, it is the colour that was meant
            text.addEventListener('change', () => {
                const v = full_hex(text.value);
                if (v !== text.value) {
                    text.value = v;
                    text.dispatchEvent(new Event('input', {bubbles: true}));
                }
                mark(v !== '' && !HEX6.test(v));
            });
            picker.addEventListener('input', () => {
                text.value = picker.value;
                text.dispatchEvent(new Event('input', {bubbles: true}));
            });
        }
    }

    // Restore Defaults keeps the language: the default is English, so a German page reset to undo one
    // colour came back in English, with the Language row to find again in a language the user may not read.
    get supplied() { return ['language']; }

    onResetConfigValues() {
        this.clearConfigValues(this.supplied);
        this.pullConfigValues();
    }
}

define({
    title: 'Appearance',
    page: new AppearanceSettings()
});