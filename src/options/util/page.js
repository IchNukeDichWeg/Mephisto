// Small helpers the options pages share.
const $ = (id) => document.getElementById(id);

// say(text, bad) for the status line of this id. Looked up by id each time: a job can outlive the markup it began on.
function statusLine(id) {
    return (text, bad) => {
        const el = document.getElementById(id);
        if (el) { el.textContent = text || ''; el.style.color = bad ? 'var(--mp-bad)' : ''; }
    };
}

export {$, statusLine};
