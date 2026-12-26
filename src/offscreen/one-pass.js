// The UCI side of the nets that answer with ONE forward pass and no search (Maia 1, 2 and 3, Elite Leela):
// the options, the queue of questions, the replayed moves and the printed lines. The net's own file supplies
// `predict`, from a position to the probability of every legal move and one score.

const flipRank = (sq) => sq[0] + (9 - +sq[1]);   // a1 <-> a8
// The move as the net sees it: the nets know only White to move, so Black's board is turned over.
export const mirrorUci = (uci) => flipRank(uci.slice(0, 2)) + flipRank(uci.slice(2, 4)) + (uci[4] || '');

// [[uci, probability], ...], best first: a softmax over the legal moves. `slot` gives a move's place among
// the net's logits, undefined when it has none. `zeros`: how many more logits count, each as a 0 (Maia-2).
export function rankMoves(legal, logits, slot, zeros = 0) {
    const known = legal.map(uci => [uci, logits[slot(uci)]]).filter(([, logit]) => logit !== undefined);
    if (!known.length) return [[legal[0], 1]];   // still a move, or the client waits for good
    const top = known.reduce((max, [, logit]) => Math.max(max, logit), zeros ? 0 : -Infinity);
    const weights = known.map(([, logit]) => Math.exp(logit - top));
    const sum = weights.reduce((a, b) => a + b, zeros * Math.exp(-top));
    return known.map(([uci], i) => [uci, weights[i] / sum]).sort((a, b) => b[1] - a[1]);
}

// centipawns for the side to move, from its expected score 0..1
export function winToCp(win) {
    return Math.round(-Math.log10(1 / Math.min(0.9999, Math.max(0.0001, win)) - 1) * 400);
}

// `name` marks the net's errors, `elos` is [yours, the opponent's]. `eachPly(chess)` is called for the first
// position and after every move; predict gets the results as `plies`, with the chess.js `board`, its `legal`
// moves, whether Black is to move and both ratings, and returns {moves, cp} like rankMoves and winToCp.
export function onePassEngine({name, listen, elos = [], predict, eachPly = () => {}, release}) {
    const options = {MultiPV: 1, SelfElo: elos[0] || 1500, OppoElo: elos[1] || 1500};
    let position = [], over = false;

    async function answer([fen, moves], {MultiPV, SelfElo, OppoElo, probs}) {
        const board = new self.Chess('chess', fen);
        const plies = [eachPly(board)];
        for (const uci of (moves || '').split(/\s+/).filter(Boolean)) {
            board.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
            plies.push(eachPly(board));
        }
        const legal = board.moves({verbose: true}).map(m => m.from + m.to + (m.promotion || ''));
        if (!legal.length) return listen('bestmove (none)');
        const {moves: ranked, cp} = await predict({board, plies, legal, black: board.turn() === 'b', selfElo: SelfElo, oppoElo: OppoElo});
        if (probs) listen('info string maiaprobs ' + ranked.map(([uci, prob]) => `${uci} ${Math.round(prob * 10000)}`).join(' '));
        // Best first (multipv 1 resets the panel's lines), and `maiaprob` (ten-thousandths) before `pv`,
        // which parseInfo reads to the end.
        else ranked.slice(0, MultiPV).forEach(([uci, prob], i) =>
            listen(`info depth 1 multipv ${i + 1} score cp ${cp} maiaprob ${Math.round(prob * 10000)} pv ${uci}`));
        listen(`bestmove ${ranked[0][0]}`);
    }

    // Answers in the order asked: the panel pairs them with its questions by order alone, and Maia-2's
    // opening net can still be loading when the next position is asked about.
    let served = Promise.resolve();
    return {
        uci(line) {
            line = line.trim();
            if (line === 'uci') { listen(`id name ${name}`); listen('uciok'); }
            else if (line === 'isready') listen('readyok');
            else if (line.startsWith('setoption')) {
                const [, option, value] = /name (MultiPV|SelfElo|OppoElo) value (\d+)/.exec(line) || [];
                if (Number(value)) options[option] = Number(value);
            } else if (line.startsWith('position')) {
                const m = /^position (?:fen (.+?)|startpos)(?: moves (.*))?$/.exec(line);
                if (m) position = [m[1], m[2]];
            } else if (line.startsWith('go')) {
                // `go probs <elo>`: how likely each move is for a player of that rating, all in one line
                const probs = Number(/^go probs (\d+)/.exec(line)?.[1]);
                const asked = [position, probs ? {probs, SelfElo: probs, OppoElo: probs} : {...options}];
                // A failed pass still owes a `bestmove`, or the panel sits on "calculating" for good (the
                // watchdog stands down because `isready` is answered here).
                served = served.then(() => over || answer(...asked)).catch(e => {
                    listen(`info string ${name} error ${e}`);
                    listen('bestmove (none)');
                });
            }
            // ucinewgame, stop, quit: nothing to do, one pass has no search state
        },
        terminate() { over = true; release(); },
    };
}
