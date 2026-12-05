// Drop a PGN anywhere in `zone` (Analysis and Game Review share this). `highlightEl` lights up while a
// file is dragged over; a drag without files (a text selection, an image) falls through untouched.
export function wirePgnDrop(zone, highlightEl, onText) {
    if (!zone) return;
    const hasFile = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    zone.addEventListener('dragover', (e) => {
        if (!hasFile(e)) return;
        e.preventDefault();
        highlightEl?.classList.add('drop-ready');
    });
    zone.addEventListener('dragleave', () => highlightEl?.classList.remove('drop-ready'));
    zone.addEventListener('drop', async (e) => {
        if (!hasFile(e)) return;
        e.preventDefault();
        highlightEl?.classList.remove('drop-ready');
        // only a PGN-looking file: a polyglot .bin would replace the game with mojibake (still swallowed)
        const file = [...e.dataTransfer.files].find(x => /\.(pgn|txt)$/i.test(x.name) || x.type.startsWith('text/'));
        if (!file) return;
        let text;
        try { text = await file.text(); } catch (err) {
            console.warn('PGN drop: could not read', file.name, err);
            return;
        }
        onText(text);
    });
}
