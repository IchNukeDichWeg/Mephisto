export class FormElement {
    constructor(name, description, type, defaultValue) {
        this.name = name;
        this.desc = description;
        this.type = type;
        this.default = defaultValue;
        this.valueType = typeof defaultValue;
        this.elem = document.getElementById(`${name}_${type}`);
        // A setting with no control must cost only itself. When one row's markup is missing (a
        // hand-applied port that dropped it, a stale cached page, an id typo) every method used to
        // dereference null and the throw stopped registration, so NO field was populated or saveable:
        // "a fresh install shows no defaults", pointing nowhere near the row at fault. Now it is
        // loud in the console and inert everywhere else.
        if (!this.elem) console.warn(`Mephisto: settings control ${name}_${type} is missing from this page`);
        // min/max only stop the stepper arrows, so a typed Elo of 4190 or 1005 premove plies was
        // saved as typed (Search Depth above 60 and a Search Time of 0 reached the engine). Reads go
        // through clampNumber; leaving the field writes the corrected value back so the page shows
        // what was stored.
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
        if (this.type === 'input' || this.type === 'range') this.elem.addEventListener('input', fn);
        else if (this.type === 'checkbox' || this.type === 'select') this.elem.addEventListener('change', fn);
    }

    getValue() {
        if (this.missing) return this.default;
        if (this.type === 'input' || this.type === 'range') {
            return this.elem.type === 'number' ? this.clampNumber(this.elem.value) : this.elem.value;
        }
        if (this.type === 'checkbox') return this.elem.checked;
        if (this.type === 'select') return this.elem.value;
    }

    setValue(val) {
        if (this.missing) return;
        if (this.type === 'input' || this.type === 'range') {
            this.elem.value = val;
            this.elem.dispatchEvent(new Event('input'));
        } else if (this.type === 'checkbox') {
            this.elem.checked = val;
            this.elem.dispatchEvent(new Event('change'));
        } else if (this.type === 'select') {
            // A stored value whose <option> no longer exists (an engine dropped since it was saved,
            // the migration popup.js handles) used to throw here, inside pullConfigValues' forEach:
            // every later field kept its markup default and the page rendered half-initialized. Fall
            // back to this element's own default. Scanning options also beats the old querySelector,
            // which interpolated `val` into the selector, so a stored quote threw SyntaxError.
            const pick = (v) => [...this.elem.options].find(o => o.value === String(v));
            const opt = pick(val) || pick(this.default);
            if (!opt) return; // no default option either -- keep the markup's own rather than throw
            this.elem.value = opt.value;
            // Materialize replaces a select with a wrapper holding the text input the user sees; a
            // select it skipped (or has not initialised yet) has none. Write ONLY that wrapper's
            // input: `parentElement.querySelector('input')` took the first input beside ANY select,
            // and on the Analysis page wrote "Time per move" into the time slider, which a range
            // input sanitises to its midpoint -- a fresh profile showed "31s" over a search running
            // with no limit (found by the pre-release UI check).
            const wrap = this.elem.parentElement;
            const shown = wrap?.classList.contains('select-wrapper') ? wrap.querySelector('input.select-dropdown') : null;
            if (shown) shown.value = opt.innerText;
            this.elem.dispatchEvent(new Event('change'));
        }
    }
}
