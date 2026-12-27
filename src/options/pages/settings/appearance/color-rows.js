import { buildRows } from "../../../util/rows.js";

const HEX6 = /^#[0-9a-fA-F]{6}$/;

// trimmed; 3 or 6 hex digits, '#' optional, become #rrggbb; anything else is returned as typed
function fullHex(raw) {
    const s = String(raw).trim(), m = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(s);
    if (!m) return s;
    return '#' + (m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1]);
}

// One row per arrow family of MephistoConfig.ARROW_COLORS: a swatch, and the hex field that IS the setting
// (empty = the shipped colour).
export function buildColorRows(block) {
    block.innerHTML = Object.entries(MephistoConfig.ARROW_COLORS).map(([key, shipped]) => {
        const family = key.replace('arrow_color_', ''), name = `set.arrow_color_${family}`, help = `set.tip.arrow_color_${family}`;
        return `
        <div class="set-row">
            <div class="set-lbl" data-i18n-help="${help}"><span data-i18n="${name}">${MephistoI18n.t(name, family)}</span></div>
            <div class="set-ctl"><span class="set-color">
                <input id="${key}_picker" type="color" class="set-color-swatch" value="${shipped}">
                <input id="${key}_input" type="text" class="set-color-hex" placeholder="${shipped}" maxlength="7" spellcheck="false" autocomplete="off">
            </span></div>
        </div>`;
    }).join('');
    buildRows(block);
    MephistoI18n.apply(block);
}

// The swatch and the hex field show one colour; what the arrows cannot use is flagged.
export function wireColorRow(key, field) {
    const picker = document.getElementById(key + '_picker');
    const text = document.getElementById(key + '_input');
    // the panel reads only #rrggbb (popup.js HEX_COLOR_RE) and draws the shipped colour for
    // anything else, so a value it cannot use is flagged rather than silently ignored
    const mark = (bad) => {
        text.setAttribute('aria-invalid', String(bad));
        text.title = bad ? MephistoI18n.t('set.arrow_color_bad', 'Not a colour the arrows can use. Type # and six hex digits, such as #1e90ff, or leave it empty for the shipped colour.') : '';
    };
    const sync = () => {
        const ok = HEX6.test(text.value);
        picker.value = ok ? text.value : MephistoConfig.ARROW_COLORS[key];
        // flagged once the field is left, so a colour half typed is not called wrong mid-word
        if (ok || text.value === '') mark(false);
        else if (document.activeElement !== text) mark(true);
    };
    sync();
    field.registerChangeListener(sync);
    // '#f00' is CSS shorthand the panel does not read: written out, it is the colour that was meant
    text.addEventListener('change', () => {
        const v = fullHex(text.value);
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
