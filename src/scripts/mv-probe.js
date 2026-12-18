// Direct Moves MAIN-world probe (lichess, chess.com), registered by the worker only while Direct Moves is on.
// It plays a move the content script asks for without clicking the board:
//   * lichess: the move frame on the game's own socket ({t:'move', d:{u}}), the frame the page sends itself.
//     The socket is caught on its next send (lichess pings every few seconds), so a socket opened before this
//     script ran is caught too. Confirmed by the server's echo of the move (measured ~20-30 ms, 45/45).
//   * chess.com: the board's own game.move({..., userGenerated: true}), confirmed by the board's FEN changing.
// It answers with ok:false when it cannot play (no socket yet, no board API): the content script clicks instead.
// Both are visible to the page (a wrapped WebSocket send; a call into their game object), hence off by default.
(() => {
    // Random per-load channel, no window flag, no branded event names (as in the other probes).
    const SID = 'm' + Math.random().toString(36).slice(2, 10);
    const RDV = 'm9';
    const emit = (type, obj) => {
        try { document.dispatchEvent(new CustomEvent(type, {detail: JSON.stringify(obj)})); }
        catch (e) { /* a page that broke CustomEvent is not worth fighting */ }
    };
    const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
    const answer = (id, ok, why, ms) => emit(SID + 'd', {id, ok, why, ms});

    // --- lichess: the game socket -------------------------------------------------------------------
    const PLAY = /\/play\//;
    let sock = null;
    const waiting = new Map();   // id -> {from, at}: sent, echo not seen yet
    const ECHO_FORGET_MS = 5000; // the content script has long given up by then
    function onFrame(e) {
        if (typeof e.data !== 'string' || e.data.charCodeAt(0) !== 123) return;   // '{': pings are not JSON
        let m;
        try { m = JSON.parse(e.data); } catch (err) { return; }
        if (!m || m.t !== 'move' || !m.d || typeof m.d.uci !== 'string') return;
        // matched on the FROM square: the echo writes castling king-takes-rook (e1h1) and drops the promotion
        // piece (b7b8), and the opponent's move can never start on the square our piece just left
        const from = m.d.uci.slice(0, 2), now = Date.now();
        for (const [id, w] of waiting) {
            if (w.from === from) { waiting.delete(id); answer(id, true, null, now - w.at); }
            else if (now - w.at > ECHO_FORGET_MS) waiting.delete(id);
        }
    }
    function adopt(ws) {
        if (ws === sock || !PLAY.test(String(ws.url || ''))) return;
        sock = ws;
        ws.addEventListener('message', onFrame);
    }
    const origSend = WebSocket.prototype.send;
    if (/(^|\.)lichess\.org$/.test(location.hostname)) {
        WebSocket.prototype.send = function (data) {
            try { adopt(this); } catch (e) { /* never break the page's own send */ }
            return origSend.call(this, data);
        };
    }
    // A frame carries no ply, so a DIFFERENT move sent while one waits for its echo could land on the position
    // after it (the server applies it wherever it is legal). Refused: the content script then plays nothing.
    const PENDING_MS = 5000;
    function lichessMove(id, u) {
        if (!sock || sock.readyState !== 1) return answer(id, false, 'no-socket');
        const now = Date.now();
        for (const w of waiting.values()) {
            if (now - w.at < PENDING_MS && w.u !== u) return answer(id, false, 'pending');
        }
        waiting.set(id, {from: u.slice(0, 2), u, at: now});
        try { origSend.call(sock, JSON.stringify({t: 'move', d: {u}})); }
        catch (e) { waiting.delete(id); answer(id, false, 'send-threw'); }
    }

    // --- chess.com: the board's game object -----------------------------------------------------------
    function chesscomMove(id, u) {
        const g = document.querySelector('wc-chess-board')?.game;
        if (!g || typeof g.move !== 'function' || typeof g.getFEN !== 'function') return answer(id, false, 'no-api');
        const before = g.getFEN(), at = Date.now();
        try {
            g.move({from: u.slice(0, 2), to: u.slice(2, 4), ...(u[4] ? {promotion: u[4]} : {}),
                    animate: false, userGenerated: true});
        } catch (e) { return answer(id, false, 'move-threw'); }
        // the board takes the move synchronously; a refused move leaves the FEN as it was
        answer(id, g.getFEN() !== before, g.getFEN() !== before ? null : 'refused', Date.now() - at);
    }

    document.addEventListener(SID + 'm', (e) => {
        let r;
        try { r = JSON.parse(e.detail); } catch (err) { return; }
        if (!r || typeof r.id !== 'number' || !UCI_RE.test(r.u || '')) return;
        if (/(^|\.)lichess\.org$/.test(location.hostname)) lichessMove(r.id, r.u);
        else chesscomMove(r.id, r.u);
    });

    // Announce repeatedly: at document_start the content script does not exist yet.
    const announce = () => emit(RDV, {s: SID, t: 'mv'});
    announce();
    document.addEventListener('DOMContentLoaded', announce);
    window.addEventListener('load', announce);
    let tries = 0;
    const beat = setInterval(() => (++tries > 40 ? clearInterval(beat) : announce()), 500);
})();
