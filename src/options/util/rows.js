// THE PARTS EVERY SETTINGS ROW HAS ALIKE, built from one line of markup each, before the page is first painted:
//   <input class="set-cb">                  a switch: the label that draws it
//   <span class="set-step"><input></span>   a number: its [-] and [+]
//   <div class="set-lbl" data-i18n-help>    a name: an (i) button, and the help text under the row;
//                                           with data-more, a link to its long text in docs/settings.md
const DOCS = 'https://github.com/IchNukeDichWeg/Mephisto/blob/master/docs/settings.md#';
let made = 0;   // for the ids

export function buildRows(root) {
    const make = (tag, props, ...kids) => {
        const el = Object.assign(document.createElement(tag), props);
        for (const kid of kids) el.appendChild(kid);
        return el;
    };
    const text = (tag, className, key, english) => {
        const el = make(tag, {className, textContent: english});
        el.dataset.i18n = key;
        return el;
    };
    for (const box of root.querySelectorAll('.set-ctl > .set-cb')) {
        const label = make('label', {className: 'set-tgl', htmlFor: box.id}, text('span', 'set-on', 'ui.on', 'On'), text('span', 'set-off', 'ui.off', 'Off'));
        box.parentElement.appendChild(label);
    }
    for (const step of root.querySelectorAll('.set-step')) {
        const button = (by, sign) => {
            const b = make('button', {type: 'button', className: 'set-step-btn', textContent: sign});
            b.setAttribute('data-step', by);
            return b;
        };
        step.prepend(button('-1', '\u2212'));
        step.appendChild(button('1', '+'));
    }
    // The help stands in the row, open or not: the search reads it there, and a change of language finds it.
    for (const head of root.querySelectorAll('[data-i18n-help]')) {
        const id = `set_help_${++made}`, name = head.querySelector('span');
        const note = make('div', {id, className: 'set-note set-help', hidden: true}, text('span', '', head.dataset.i18nHelp, ''));
        if ('more' in head.dataset) {
            const link = text('a', 'set-more', 'set.more', 'More');
            note.append(' ', Object.assign(link, {href: DOCS + head.dataset.i18nHelp.replace('set.tip.', ''), target: '_blank', rel: 'noopener'}));
        }
        const button = make('button', {type: 'button', id: id + '_btn', className: 'set-help-btn'}, make('i', {className: 'info-tooltip'}));
        button.dataset.i18nAria = 'set.help';
        button.setAttribute('aria-label', 'Help');
        button.setAttribute('aria-labelledby', `${button.id} ${name.id ||= id + '_name'}`);   // "Help Threads"
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-controls', id);
        button.addEventListener('click', () => {
            note.hidden = !note.hidden;
            button.setAttribute('aria-expanded', String(!note.hidden));
        });
        head.appendChild(button);
        (head.closest('.set-row') || head.closest('table').querySelector('caption')).appendChild(note);
    }
}
