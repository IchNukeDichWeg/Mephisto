// ChessBase Tactics (tactics.chessbase.com) MAIN-world probe. The board is a canvas, so the position is
// read from the page model window.V35s.gameKernel (getCurPos().toFEN(), addOnCurPosChangedListener) and
// handed to the content script over DOM CustomEvents, like tt-probe.js, by a function the worker runs in the page: <sid>q
// is answered synchronously on <sid>s with {fen, geo}; <sid>u is pushed on every position change. Puzzles start from
// arbitrary positions, so the FEN is shipped whole.
function cbProbe(sid) {
    const isFen = (s) => typeof s === 'string' &&
        /^([1-8pnbrqkPNBRQK]+\/){7}[1-8pnbrqkPNBRQK]+\s+[wb]\s/.test(s);

    function curFen() {
        try {
            const fen = window.V35s?.gameKernel?.getCurPos?.().toFEN();
            return isFen(fen) ? fen : null;
        } catch (e) { return null; }
    }

    // Board rectangle from boardWin, in canvas units scaled to page pixels.
    function curGeometry() {
        try {
            const gk = window.V35s?.gameKernel;
            const bw = gk?.boardWin, cv = gk?.boardArea?.cbcanvas?.canvas;
            if (!bw || !cv?.getBoundingClientRect) return null;
            const r = cv.getBoundingClientRect();
            if (!(r.width > 0) || !(cv.width > 0) || !(bw.nSqPix > 0)) return null;
            const scale = r.width / cv.width;
            // x0/y0 is the OUTER corner; the squares start nMarginW (20 px) further in.
            const margin = Number(bw.nMarginW) || 0;
            return {
                x: r.left + (bw.x0 + margin) * scale,
                y: r.top + (bw.y0 + margin) * scale,
                size: bw.nSqPix * 8 * scale,
                flipped: !!bw.blackIsBottom,
                // the board ignores click-click input: a move must be dragged
                dragOnly: !!bw.singleClickDisabled,
            };
        } catch (e) { return null; }
    }

    const send = (name, fen) =>
        document.dispatchEvent(new CustomEvent(name, {
            detail: JSON.stringify(fen == null ? null : {fen, geo: curGeometry()})}));

    // (Re)subscribe when the game object changes identity (it is reused across puzzles today).
    let subGame = null;
    function ensureSubscribed() {
        try {
            const g = window.V35s?.gameKernel?.game;
            if (!g || g === subGame || typeof g.addOnCurPosChangedListener !== 'function') return;
            subGame = g;
            g.addOnCurPosChangedListener(() => {
                const fen = curFen();
                if (fen) send(sid + 'u', fen);
            });
        } catch (e) { /* model not ready / no listener API -- query + fallback poll still cover it */ }
    }

    document.addEventListener(sid + 'q', () => {
        ensureSubscribed();
        send(sid + 's', curFen());
    });

    // The app boots async: poll until the model exists, then push the first position and subscribe.
    let tries = 0;
    const boot = setInterval(() => {
        const fen = curFen();
        if (fen) { ensureSubscribed(); send(sid + 'u', fen); clearInterval(boot); }
        if (++tries > 60) clearInterval(boot); // ~30s ceiling, then rely on queries
    }, 500);
}
