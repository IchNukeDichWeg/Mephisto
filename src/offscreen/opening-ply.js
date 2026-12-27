// How far into a game a position is, for the net that did not learn openings. Its own file, so that the Analysis page
// can name the net that answered without loading onnxruntime.

// Maia-2 never trained before ply 10 (maia2/main.py first_n_moves: 10) and opens 1.Nf3/Nc3/Na3/Nh3,
// so those plies go to Maia-3 at the same two ratings.
const MAIA2_FIRST_PLY = 10;
function plyOfFen(fen) {
    const [, stm, , , , full] = String(fen).split(' ');
    const n = Math.max(1, parseInt(full, 10) || 1);
    return 2 * (n - 1) + (stm === 'b' ? 1 : 0);
}
// A '0 1' counter is often made up (a screen read, a set-up board, a piece string without counters),
// which read every such middlegame as ply 0 or 1. One ply changes at most two of the 32 start squares
// (castling lands on squares already emptied), so a counter below ceil(changed / 2) is provably false;
// then the changed squares themselves stand in for the ply, which is what development gives (one piece
// off its home square per ply: 6 and 9 for a real ply 6 and 9, 17 for a typical QGD middlegame).
// A real counter is never below the floor and is kept as it is.
const START_ROWS = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR'.split('/');
const expandRow = (r) => String(r || '').replace(/\d/g, (d) => '.'.repeat(Number(d)));
function changedStartSquares(fen) {
    const rows = String(fen).split(' ')[0].split('/');
    if (rows.length !== 8) return 0;
    let changed = 0;
    for (const r of [0, 1, 6, 7]) {
        const have = expandRow(rows[r]), want = expandRow(START_ROWS[r]);
        for (let f = 0; f < 8; f++) if (have[f] !== want[f]) changed++;
    }
    return changed;
}
function openingPly(fen) {
    const counted = plyOfFen(fen), changed = changedStartSquares(fen);
    return counted >= Math.ceil(changed / 2) ? counted : changed;
}

export {MAIA2_FIRST_PLY, openingPly};
