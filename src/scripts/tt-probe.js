// TakeTakeTake MAIN-world probe. The board is a WebGPU <canvas> with nothing in the DOM; the game lives
// in the React tree as two XState actors:
//   - the BOARD actor (gameTree + parentRef, on every surface): the optimistic move tree, which gains our
//     own move ~10ms after the click, ~500ms before the server acknowledges it;
//   - the GAME MACHINE: context.game (fen, moves, ms clocks, viewer) on bot games only.
// Bridged to the isolated content script like cb-probe.js: <sid>q answered synchronously on <sid>s,
// <sid>u pushed on the board actor's subscription (the canvas repaints without any DOM mutation).
(() => {
    // No window flag and no mephisto-* event names: the channel id is random per load, and the only
    // fixed string is the rendezvous that hands it over.
    const SID = 'm' + Math.random().toString(36).slice(2, 10);
    const TT_Q = SID + 'q', TT_S = SID + 's', TT_U = SID + 'u';
    const RDV = 'm9';
    let acked = false;

    const serverGame = (actor) => {
        try {
            return typeof actor?._snapshot?.context?.game?.state?.fen === 'string' ? actor : null;
        } catch (e) { return null; }
    };
    const boardActor = (actor) => {
        try {
            const c = actor?._snapshot?.context;
            return (c?.gameTree && c.parentRef) ? actor : null;
        } catch (e) { return null; }
    };

    // One bounded BFS from the fiber root (~0.9ms, <700 nodes): the component around the canvas varies
    // by surface. On bot games the machine is also the board actor's parentRef.
    function findActors() {
        const cv = document.querySelector('canvas');
        const fk = cv && Object.keys(cv).find(k => k.startsWith('__reactFiber$'));
        if (!fk) return {machine: null, board: null};
        let root = cv[fk];
        while (root.return) root = root.return; // HostRoot -- covers the whole app, not just the canvas
        const q = [root], seen = new Set();
        let machine = null, board = null, n = 0;
        while (q.length && n < 8000 && !board) {
            const f = q.shift();
            if (!f || seen.has(f)) continue;
            seen.add(f);
            n++;
            const consider = (v) => {
                if (!v || typeof v !== 'object') return;
                if (!machine && serverGame(v)) machine = v;
                if (!board && boardActor(v)) {
                    board = v;
                    if (!machine) { const pr = v._snapshot.context.parentRef; if (serverGame(pr)) machine = pr; }
                }
            };
            const pr = f.memoizedProps;
            if (pr && typeof pr === 'object') for (const k of Object.keys(pr)) consider(pr[k]);
            let h = f.memoizedState, hi = 0;                    // actors stored in hooks, not props
            while (h && typeof h === 'object' && hi < 12) { consider(h.memoizedState); h = h.next; hi++; }
            if (f.child) q.push(f.child);
            if (f.sibling) q.push(f.sibling);
        }
        return {machine, board};
    }

    // optimistic mainline of the board actor's render tree (root -> childIds[0] -> leaf)
    function treeMoves(board) {
        try {
            const gt = board?._snapshot.context.gameTree;
            if (!gt?.positions || !gt.rootId) return null;
            const pos = gt.positions;
            const get = (id) => (pos instanceof Map) ? pos.get(id) : pos[id];
            const moves = [];
            let node = get(gt.rootId), guard = 0;
            while (node?.childIds?.length && guard++ < 600) {
                node = get(node.childIds[0]);
                if (!node?.san) break;
                moves.push({san: node.san, uci: node.uci});
            }
            return moves;
        } catch (e) { return null; }
    }

    const STANDARD_START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

    // Online games are lichess-backed: no `.game`, clocks on parent.clock, moves only in the gameTree.
    function buildPayload(machine, board) {
        try {
            const bc = board?._snapshot.context;
            const g = machine?._snapshot.context.game;   // bot only; undefined online
            const st = g?.state;
            const parent = bc?.parentRef?._snapshot?.context;

            const optimistic = treeMoves(board);
            const serverMoves = g ? (g.moves || []).map(m => ({san: m.san, uci: m.uci})) : null;
            const moves = (optimistic && (!serverMoves || optimistic.length >= serverMoves.length))
                ? optimistic : serverMoves;
            if (!moves) return null; // no game on this page (e.g. the lobby or the replay viewer)

            // Online games are replayed from the standard start; non-standard starts are not handled.
            const fen = typeof st?.fen === 'string' ? st.fen : STANDARD_START;

            const myColor = g?.viewer?.color || bc?.playerColor || parent?.color || null;

            const clk = parent?.clock;
            const clockMs = (side) => (st?.[side + 'ClockMs'] != null) ? st[side + 'ClockMs']
                : (typeof clk?.[side]?.remainingMs === 'number') ? clk[side].remainingMs : null;
            // increment is bot-only; online, Clock Mode's increment term falls to 0
            const mmc = machine?._snapshot.context.matchmakingConfig;
            const increment = mmc ? (parseInt(mmc.increment) || 0) : null;

            return {
                fen, moves,
                activeColor: st?.activeColor || null,
                myColor,
                canMove: !!g?.viewer?.canMove,
                whiteClockMs: clockMs('white'), blackClockMs: clockMs('black'), increment,
                variant: bc?.variant || g?.variant || 'standard',
            };
        } catch (e) {
            return null;
        }
    }

    const send = (name, payload) =>
        document.dispatchEvent(new CustomEvent(name, {detail: JSON.stringify(payload)}));

    // Subscribe to the board actor: it fires ~13ms after our click, the machine only ~500ms later on
    // the server ack. Clock ticks churn snapshots, so only a changed move list pushes, and the tree is
    // walked for the actors only then: until then the ones found last answer.
    let subActor = null, subscription = null, lastKey = '', found = {};
    const keyOf = (p) => p ? `${p.moves.length}|${p.moves[p.moves.length - 1]?.uci || ''}` : 'null';

    function ensureSubscribed(machine, board) {
        const target = board || machine;
        if (!target || target === subActor) return;
        try { subscription?.unsubscribe(); } catch (e) { /* old actor already dead */ }
        subActor = target;
        subscription = null;
        try {
            subscription = target.subscribe(() => {
                if (keyOf(buildPayload(found.machine, found.board)) === lastKey) return;
                found = findActors(); // either may remount independently
                const p = buildPayload(found.machine, found.board), key = keyOf(p);
                if (key === lastKey) return;
                lastKey = key;
                send(TT_U, p);
            });
        } catch (e) { /* no subscribe support -- queries + fallback poll still work */ }
    }

    document.addEventListener(TT_Q, () => {
        acked = true;
        found = findActors();
        ensureSubscribed(found.machine, found.board);
        send(TT_S, buildPayload(found.machine, found.board));
    });

    // Announce the channel id until the content script queries on it (either injection order).
    const announce = () => document.dispatchEvent(new CustomEvent(RDV, {detail: JSON.stringify({t: 'tt', s: SID})}));
    announce();
    const annInt = setInterval(() => acked ? clearInterval(annInt) : announce(), 100);
    setTimeout(() => clearInterval(annInt), 5000);
})();
