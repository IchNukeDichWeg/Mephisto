// The move list on the page: its entries, which one is on show, their moves as text, and whether the game is over.
// A page script: it shares one scope with content-script.js.

// Has this chess.com game ENDED? Positive evidence only: a wrong "ended" in a live game holds every
// Autoplay click, a wrong "live" only costs history review. The game-over modal, or a result in the
// move list's text. Unmeasured markup: with neither sign a finished page stays "live".
const RESULT_IN_TEXT = /(^|\s)(1-0|0-1|1\/2-1\/2|½-½)(\s|$)/;
function chesscomGameOver() {
    if (document.querySelector('[class*="game-over-modal"]')) return true;
    return RESULT_IN_TEXT.test(knownMoveContainer()?.textContent || '');
}

// Has the game on this chess.com page ended? On the variants boards the modal and the move list say nothing
// (the modal sits hidden in the page from the start). Their panel draws its replay controls and the final
// standings only once the game is no longer live (read in chess.com's own code, 22.12.2026), whatever ended it:
// a resignation, the clock, a draw, a mate.
function ccGameEnded() {
    if (!isChesscomVariants()) return chesscomGameOver();
    return /\/game\/\d+/.test(location.pathname)
        && !!document.querySelector('[class*="moves-controls-row"], [class*="gameover-standings"]');
}

// `moves`: the caller's own getMoveRecords() result, when it has one
function scrapePositionFen(moves = getMoveRecords()) {
    let res = '';
    // The selected move only truncates history review; at the live position lichess often marks none.
    const reviewTo = (toLatest) => (config.simon_says_mode || toLatest) ? null : getSelectedMoveRecord();
    if (isChesscomVariants()) {
        // every ply's SAN; Fairy-Stockfish rebuilds the position from UCI_Variant + these
        for (const cell of moves) {
            res += cell.textContent.trim() + '*****';
        }
        return res;
    }
    if (site === 'chesscom') {
        // A live game reads to the latest move, or Autoplay clicked onto the history board. History
        // review (Autoplay off, an analysis page, a finished game) follows the viewed move.
        const last = reviewTo(!!config.autoplay && CC_GAME_PATH.test(location.pathname) && !chesscomGameOver());
        for (const moveWrapper of moves) {
            const move = moveWrapper.lastElementChild;
            // skip a childless placeholder: a TypeError would fail the WHOLE scrape, and a gap
            // only makes the popup's SAN replay throw (safe), unlike a silently truncated prefix
            if (!move) continue;
            const icon = move.lastElementChild?.classList.contains('icon-font-chess') ? move.lastElementChild : null;
            res += (icon ? figurineSan(icon.getAttribute('data-figurine'), move.innerText) : move.innerText) + '*****';
            if (move === last) break;
        }
    } else if (site === 'lichess') {
        // The live game list always reads to the latest move: lichess's obfuscated selected-move
        // class varies, and misreading it stopped one move short. The analysis/puzzle tree
        // (.tview2) honours the selected move for history review.
        const last = reviewTo(!!getLichessMovesApp());
        for (const move of moves) {
            // a sideline's first move carries its number inside the node ("1...c5"); the SAN is the <san>
            const san = move.querySelector?.('san');
            res += (san ? san.textContent : move.innerText.replace(/\n.*/, '')) + '*****';
            if (move === last) break;
        }
    }
    return res;
}

// chess.com's figurine notation draws the piece as an icon: the letter goes in front ("Ne5"), except on
// a promotion, where the icon is the piece promoted to ("e8=Q").
function figurineSan(figurine, text) {
    const t = String(text || '');
    return t.includes('=') ? t.replace('=', '=' + (figurine || '')) : (figurine || '') + t;
}

// The live-game move list is an `<app>` holding <z7yx> moves: under `.col1-moves` in real-time games,
// directly under `<i5d>` in correspondence games; in the wide layout, the move box's list.
function getLichessMovesApp() {
    return document.querySelector('.col1-moves app') || document.querySelector('i5d app') || lichessMoveBoxList();
}

// lichess renames the wide layout's tags now and then (rm6 > l4x > kwdb, then r7lv > dv2x > aux8 by
// 07.12.2026) but not the box's back/forward buttons (button.fbt[data-ply]): the list is the box's child
// that holds no buttons. Without it the first 5 plies had no list (the structural fallback wants 6), so a
// played move read as not registered and the scrape lost the side to move: 15 s games flagged after 1.e4.
function lichessMoveBoxList() {
    const bar = document.querySelector('.round__app button.fbt[data-ply]')?.parentElement;
    const box = bar?.parentElement;
    if (!box?.parentElement?.classList.contains('round__app')) return null;
    const lists = Array.from(box.children).filter(c => c !== bar && !c.querySelector('button'));
    // at move 0 the list is there but empty; any other move-less child is not a list, and claiming it
    // would switch off the structural fallback (getMoveRecords asks it only when no list is known)
    return lists.find(c => Array.from(c.children).some(hasSanText))
        || (lists.length === 1 && !lists[0].children.length ? lists[0] : null);
}

function getSelectedMoveRecord() {
    if (site === 'chesscom') {
        return document.querySelector('.node .selected') // vs player + computer (new)
            || document.querySelector('.move-node-highlighted .move-text-component') // vs player + computer (old)
            || document.querySelector('.move-node.selected .move-text'); // analysis
    }
    if (site === 'lichess') {
        return getLichessMovesApp()?.querySelector('.a1t') // live game (real-time + correspondence)
            || document.querySelector('kwdb.a1t') // live game (older lichess DOM)
            || document.querySelector('.tview2 move.active') // analysis / puzzle / finished game
            || document.querySelector('move.active');
    }
}

// A real SAN has a destination square or is castling (a drop like P@e4 too). Not move numbers, the
// result line, placeholders, or lichess's `<move class="empty">` for White's skipped half-move.
function hasSanText(el) {
    // the <san> child where lichess has one: the node also holds a number, a glyph or an eval
    const t = (el.querySelector?.('san') || el).textContent.trim();
    return /[a-h][1-8]/.test(t) || /^O-O(-O)?[+#]?$/.test(t);
}

// The analysis tree is a tree: `.tview2 move` in document order mixes in sidelines. Every node carries
// its path `p` (two characters per ply), so the line to the ACTIVE node is the nodes whose path
// prefixes its own. [] at the root (no active move) on /analysis, a study or a broadcast; null when
// there is no tree, and on a finished game or a puzzle page, which mark no node at the end of the line.
function lichessTreePath() {
    const tree = document.querySelector('.tview2');
    if (!tree) return null;
    const nodes = Array.from(tree.querySelectorAll('move[p]')).filter(hasSanText);
    if (!nodes.length) return null;
    const active = tree.querySelector('move.active[p]');
    if (!active) return /^\/(analysis|study|broadcast)(\/|$)/.test(location.pathname) ? [] : null;
    const byPath = new Map(nodes.map(m => [m.getAttribute('p'), m]));
    const path = active.getAttribute('p'), out = [];
    for (let i = 2; i <= path.length; i += 2) {
        const m = byPath.get(path.slice(0, i));
        if (!m) return null;   // a collapsed or unrendered ancestor: not a path we can replay
        out.push(m);
    }
    return out;
}

function getMoveRecords() {
    let moves;
    if (site === 'taketaketake') return probeQuery()?.moves || []; // move-count verification reads .length
    if (isChesscomVariants()) {
        // one cell per ply; real moves only (no placeholders or result markers)
        return Array.from(document.querySelectorAll('.moves-table-cell.moves-move')).filter(hasSanText);
    }
    if (site === 'chesscom') {  // wc-chess-board
        // vs player + computer (new), the same (old), analysis
        for (const sel of ['.node', '.move-text-component', '.move-text']) {
            moves = document.querySelectorAll(sel);
            if (moves.length) break;
        }
    } else if (site === 'lichess') { // cg-board
        const liveMoves = getLichessMovesApp(); // live game (real-time + correspondence)
        if (liveMoves) {
            // real moves only: drops move numbers and the game-result line
            moves = Array.from(liveMoves.children).filter(hasSanText);
        } else {
            moves = document.querySelectorAll('kwdb'); // live game (older lichess DOM)
            if (moves.length === 0) {
                // filtered too: a black-to-move analysis board has an empty placeholder move
                moves = lichessTreePath() || Array.from(document.querySelectorAll('.tview2 move')).filter(hasSanText);
            }
        }
    }
    // Every known selector came up empty: read the moves off the re-anchored container, but ONLY when
    // the move list itself is missing. An empty list is normal (move 0, a puzzle), and scanning then
    // adopted lichess's engine PV as if it had been played.
    if (!moves?.length && !knownMoveContainer() && (site === 'lichess' || site === 'chesscom')) {
        const recovered = recoverMoveContainer();
        if (recovered) moves = sanChildren(recovered);
    }
    return moves;
}

// --- Auto-recover from a site DOM change ------------------------------------------------------
// Sites re-obfuscate move-list tags (lichess went kwdb -> z7yx), and a live game then silently fell
// to the piece scrape, losing castling, en passant and repetition. Last resort only: the element
// with the most SAN-looking leaf children.
const SAN_TEXT = /^(?:[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|O-O(?:-O)?)[+#]?$/;
const RECOVER_MIN_MOVES = 6; // a real game's list -- not a stray "e4" in prose or a 2-move puzzle
// Containers that hold ENGINE OUTPUT rather than played moves. Excluded from the structural scan.
const ENGINE_LINE_SEL = '.pv, .ceval, .analyse__ceval, .engine, [class*="pv-"]';
let recoveredMoves = null;   // cached container the scan found
let lastRecoverScan = 0;     // throttle: don't rescan the whole DOM on every poll

function sanChildren(el) {
    return el ? Array.from(el.children).filter(c => SAN_TEXT.test(c.textContent.trim())) : [];
}

function recoverMoveContainer() {
    // chess.com puzzle pages have no move list by design: skip the full-DOM walk there
    if (site === 'chesscom' && isPuzzlePage()) return null;
    // still good? keep it -- this is the common path once we've re-anchored
    if (recoveredMoves?.isConnected && sanChildren(recoveredMoves).length >= RECOVER_MIN_MOVES) {
        return recoveredMoves;
    }
    const now = Date.now();
    if (now - lastRecoverScan < 2000) return null; // a page with genuinely no move list (puzzles)
    lastRecoverScan = now;
    const counts = new Map();
    for (const el of document.querySelectorAll('body *')) {
        if (el.children.length) continue; // the SAN sits on a leaf
        const t = el.textContent.trim();
        if (!t || t.length > 8 || !SAN_TEXT.test(t)) continue;
        // an engine's proposed line is SAN too (lichess: div.pv / span.pv-san under .ceval)
        if (el.closest(ENGINE_LINE_SEL)) continue;
        const p = el.parentElement;
        if (p) counts.set(p, (counts.get(p) || 0) + 1);
    }
    let best = null, most = 0;
    for (const [el, n] of counts) if (n > most) { best = el; most = n; }
    if (most < RECOVER_MIN_MOVES) return (recoveredMoves = null);
    if (best !== recoveredMoves) {
        console.warn(`Mephisto: move-list selectors matched nothing - re-anchored on <${best.tagName.toLowerCase()}>`
            + ` holding ${most} moves. The site's DOM has probably changed.`);
    }
    return (recoveredMoves = best);
}

// the site's own selectors, with no structural fallback (getMoveContainer adds it)
function knownMoveContainer() {
    if (site === 'taketaketake') return getBoard(); // unused on this site (scrapePositionTT bypasses the DOM paths)
    if (isChesscomVariants()) return document.querySelector('.moves-moves-list');
    if (site === 'chesscom') return document.querySelector('wc-simple-move-list');
    if (site === 'lichess') {
        return getLichessMovesApp() // live game (real-time + correspondence)
            || document.querySelector('l4x') // live game (older lichess DOM)
            || document.querySelector('.tview2'); // analysis / puzzle / training
    }
    return undefined;
}

function getMoveContainer() {
    // try the structural re-anchor before a live game falls through to the puzzle path
    const known = knownMoveContainer();
    if (known) return known;
    if (site === 'lichess' || site === 'chesscom') return recoverMoveContainer();
    return undefined;
}
