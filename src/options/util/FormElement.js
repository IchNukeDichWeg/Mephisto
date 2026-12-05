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
        // a setting with no control costs only itself: loud in the console, inert everywhere else
        if (!this.elem) console.warn(`Mephisto: settings control ${name}_${type} is missing from this page`);
        // min/max do not stop typing: leaving the field writes the clamped value back
        if (this.elem?.type === 'number') {
            this.elem.addEventListener('change', () => {
                const v = this.clampNumber(this.elem.value);
                if (v !== this.elem.value) { this.elem.value = v; this.elem.dispatchEvent(new Event('input')); }
            });
        }
    }

    // clamped to min/max (whole when the step is); an empty or unreadable entry is the default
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
            // a stored value with no <option> falls back to the default; scanned, not a selector, so a
            // stored quote cannot throw
            const optionFor = (v) => [...this.elem.options].find(o => o.value === String(v));
            const opt = optionFor(val) || optionFor(this.default);
            if (!opt) return; // no default option either: keep the markup's own
            this.elem.value = opt.value;
            // Materialize's text input over the select: ONLY the wrapper's (on Analysis the first input
            // beside it was the time slider)
            const wrap = this.elem.parentElement;
            const shown = wrap?.classList.contains('select-wrapper') ? wrap.querySelector('input.select-dropdown') : null;
            if (shown) shown.value = opt.innerText;
            this.elem.dispatchEvent(new Event('change'));
        }
    }
}
