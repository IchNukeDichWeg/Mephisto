import { SettingsPage } from "../../../util/SettingsPage.js";
import { buildColorRows, wireColorRow } from "./color-rows.js";
import { paintPreview } from "./board-preview.js";

class AppearanceSettings extends SettingsPage {
    init() {
        const langSelect = document.getElementById('language_select');
        if (langSelect && !langSelect.options.length) {
            for (const {code, name} of MephistoI18n.LANGUAGES) {
                langSelect.add(new Option(name, code));
            }
        }
        const pieces = this.registerFormElement('pieces', 'Pieces:', 'select', 'wikipedia.svg');
        const board = this.registerFormElement('board', 'Board:', 'select', 'brown');
        const coordinates = this.registerFormElement('coordinates', 'Coordinates:', 'checkbox', false);
        const theme = this.registerFormElement('theme', 'Theme:', 'select', 'system');
        theme.registerChangeListener(() => window.mephistoApplyTheme?.());
        const lang = this.registerFormElement('language', 'Language:', 'select', MephistoI18n.DEFAULT_LANG);
        lang.registerChangeListener(() => {
            if (this.populating) return;   // the stored language, which the page is already in
            Promise.resolve(window.mephistoApplyLanguage?.(lang.getValue()))
                .then(() => this.refreshChanged?.())   // "Changed only (3)" and the Reset buttons are written by script
                .catch(() => { /* the old language stays */ });
        });
        // the colour rows show only under Custom but stay stored; the panel applies the palette
        const block = document.getElementById('arrow_custom_block');
        buildColorRows(block);
        const palette = this.registerFormElement('arrow_palette', 'Arrow Palette:', 'select', 'default');
        const sync_palette = () => block.classList.toggle('hidden', palette.getValue() !== 'custom');
        palette.registerChangeListener(sync_palette);
        sync_palette();
        const opacity = this.registerFormElement('arrow_opacity', 'Arrow Opacity:', 'range', 75);
        opacity.registerChangeListener(() => {
            const out = opacity.elem?.closest?.('.set-row')?.querySelector('.set-val');
            if (out) out.innerText = opacity.getValue();
        });
        const colors = {};
        for (const key of Object.keys(MephistoConfig.ARROW_COLORS)) {
            colors[key] = this.registerFormElement(key, key + ':', 'input', '');
            wireColorRow(key, colors[key]);
        }
        const color = (key) => {
            const own = {colorblind: MephistoConfig.ARROW_COLORBLIND[key], custom: colors[key].getValue()}[palette.getValue()];
            return /^#[0-9a-f]{6}$/i.test(own) ? own : MephistoConfig.ARROW_COLORS[key];
        };
        const paint = () => paintPreview(document.getElementById('look_preview'), {pieces: pieces.getValue(), board: board.getValue(),
            coordinates: coordinates.getValue(), opacity: opacity.getValue(), color});
        for (const f of [pieces, board, coordinates, palette, opacity, ...Object.values(colors)]) f.registerChangeListener(paint);
        paint();
    }

    // Restore Defaults keeps the language: the default is English, so a German page reset to undo one
    // colour came back in English, with the Language row to find again in a language the user may not read.
    get supplied() { return ['language']; }

    onResetConfigValues() {
        this.clearConfigValues(this.supplied);
        this.pullConfigValues();
    }
}

export default {
    title: 'Appearance',
    page: new AppearanceSettings()
};
