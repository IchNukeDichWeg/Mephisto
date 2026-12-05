// input and range controls hold their value in .value and report edits with 'input'
const isTextField = (type) => type === 'input' || type === 'range';

export class FormElement {
    constructor(name, description, type, defaultValue) {
        this.name = name;
        this.desc = description;
        this.type = type;
        this.default = defaultValue;
        this.valueType = typeof defaultValue;
        this.elem = document.getElementById(`${name}_${type}`);
        // A setting with no control (a stale cached page, an id typo) must cost only itself: loud in
        // the console and inert everywhere else, so one missing row cannot stop the whole page.
        if (!this.elem) console.warn(`Mephisto: settings control ${name}_${type} is missing from this page`);
        // min/max only stop the stepper arrows, not typing. Reads go through clampNumber; leaving the
        // field writes the corrected value back so the page shows what was stored.
        if (this.elem?.type === 'number') {
            this.elem.addEventListener('change', () => {
                const v = this.clampNumber(this.elem.value);
                if (v !== this.elem.value) { this.elem.value = v; this.elem.dispatchEvent(new Event('input')); }
            });
        }
    }

    // A typed number brought inside the field's own min/max (and to a whole number when its step
    // is whole); an empty or unreadable entry is the default.
    clampNumber(raw) {
        const n = Number(raw);
        if (raw === '' || raw == null || !Number.isFinite(n)) return String(this.default);
        const lo = this.elem.min !== '' ? Number(this.elem.min) : -Infinity;
        const hi = this.elem.max !== '' ? Number(this.elem.max) : Infinity;
        const whole = !String(this.elem.step || '1').includes('.');
        return String(Math.max(lo, Math.min(hi, whole ? Math.round(n) : n)));
    }

    get missing() { return !this.elem; }

    registerChangeListener(fn) {
        if (this.missing) return;
        if (isTextField(this.type)) this.elem.addEventListener('input', fn);
        else if (this.type === 'checkbox' || this.type === 'select') this.elem.addEventListener('change', fn);
    }

    getValue() {
        if (this.missing) return this.default;
        if (isTextField(this.type)) {
            return this.elem.type === 'number' ? this.clampNumber(this.elem.value) : this.elem.value;
        }
        if (this.type === 'checkbox') return this.elem.checked;
        if (this.type === 'select') return this.elem.value;
    }

    setValue(val) {
        if (this.missing) return;
        if (isTextField(this.type)) {
            this.elem.value = val;
            this.elem.dispatchEvent(new Event('input'));
        } else if (this.type === 'checkbox') {
            this.elem.checked = val;
            this.elem.dispatchEvent(new Event('change'));
        } else if (this.type === 'select') {
            // A stored value whose <option> no longer exists (an engine dropped since it was saved)
            // falls back to this element's default. Options are scanned rather than looked up with a
            // selector, so a stored quote cannot throw a SyntaxError.
            const optionFor = (v) => [...this.elem.options].find(o => o.value === String(v));
            const opt = optionFor(val) || optionFor(this.default);
            if (!opt) return; // no default option either: keep the markup's own
            this.elem.value = opt.value;
            // Materialize draws its own text input over a select it initialised. Write ONLY that
            // wrapper's input: any first input beside the select was, on Analysis, the time slider,
            // which sanitised "Time per move" to its midpoint.
            const wrap = this.elem.parentElement;
            const shown = wrap?.classList.contains('select-wrapper') ? wrap.querySelector('input.select-dropdown') : null;
            if (shown) shown.value = opt.innerText;
            this.elem.dispatchEvent(new Event('change'));
        }
    }
}
