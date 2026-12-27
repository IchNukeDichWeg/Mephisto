// Auto-Next: the button that ends a finished puzzle, on chess.com, lichess Training and ChessBase. A page script: it
// shares one scope with content-script.js, which asks after every reading and when you come back to the tab.

// --- Auto-advance chess.com puzzles ---------------------------------------------------------------
// When a puzzle ends (solved or failed), the control row under the board gains one PRIMARY button,
// Next Puzzle; mid-puzzle it holds a secondary Hint. Opt-in, and only with Puzzle Mode and Autoplay
// on. Only the two verified pages: Rush, Streak and Battle advance themselves, and lessons and the
// daily puzzle have their own end UI.
const PUZZLE_NEXT_PATHS = ['/puzzles/rated', '/puzzles/learning'];
const PUZZLE_NEXT_SEL = '.primary-control-buttons-component';
// chess.com's primary button: since 12.2026 its classes carry a build hash (cc-button-primary_08ae8e4), so
// the plain class matched nothing and Auto-Next never found Next Puzzle. Both forms, the hash never spelled.
const CC_PRIMARY = ['.cc-button-primary', '[class*="cc-button-primary_"]'];
// so you still see whether you got it right; fixed (an old saved Auto-Next Delay is ignored)
const PUZZLE_NEXT_DELAY_MS = 300;

function puzzleNextDelayMs() { return PUZZLE_NEXT_DELAY_MS; }
// The button is re-created per puzzle, so remembering the ELEMENT stops a double click (which skips a puzzle).
let puzzleNextClicked = null;
let puzzleNextTimer = null;
// ...but a click that was lost (a CDP click expired in a covered window resolves quietly) left that same
// button latched for good: the run sat on a solved puzzle. Still there this long after our click, it is
// pressed again. 6 s: well past a slow next-puzzle load, which removes or disables the button first.
// At most PUZZLE_NEXT_REPRESSES times per button: ChessBase keeps the same button, so a click that DID
// take before a load slower than that would skip a position on every press.
const PUZZLE_NEXT_REARM_MS = 6000;
const PUZZLE_NEXT_REPRESSES = 2;
let puzzleNextClickedAt = 0;
let puzzleNextRepressed = 0;
const puzzleNextLatched = (b) => b === puzzleNextClicked
    && (Date.now() - puzzleNextClickedAt < PUZZLE_NEXT_REARM_MS || puzzleNextRepressed >= PUZZLE_NEXT_REPRESSES);

// Lichess Training: the feedback box turns `.after` with "Continue training" (classes, not labels).
// Storm, Racer and Streak advance on their own. A wrong move turns it `.fail` and waits for a retry
// the panel never makes, so "View the solution" ends it.
const LICHESS_TRAINING_RE = /^\/training(\/[\w-]+)?$/;
const shown = (el) => !!el && !el.disabled && !!(el.offsetWidth || el.offsetHeight);

function lichessTrainingButton() {
    if (site !== 'lichess' || !LICHESS_TRAINING_RE.test(location.pathname.replace(/\/+$/, ''))) return null;
    const next = document.querySelector('.puzzle__feedback.after button.continue');
    if (shown(next)) return next;
    const giveUp = [...document.querySelectorAll('.puzzle__feedback.fail .view_solution button')].pop();
    return shown(giveUp) ? giveUp : null;
}

// ChessBase Tactics, Solve only (Sprint plays on): the status box `#tpiPosmsg` turns `.PosFinished`;
// "Next Position" is the ribbon button with the site's command id 2 (1 Flip, 3 Take Back, 4 Make Move).
const CHESSBASE_SOLVE_RE = /^\/[a-z]{2}\/solve$/i;

function chessbaseSolveButton() {
    if (site !== 'chessbase' || !CHESSBASE_SOLVE_RE.test(location.pathname.replace(/\/+$/, ''))) return null;
    if (!document.querySelector('#tpiPosmsg.PosFinished')) return null;
    const next = document.querySelector('.ribbonBtnTextR[id="2"]');
    return shown(next) ? next : null;
}

function puzzleNextButton() {
    if (site === 'lichess') return lichessTrainingButton();
    if (site === 'chessbase') return chessbaseSolveButton();
    if (site !== 'chesscom') return null;
    const path = location.pathname.replace(/\/+$/, '');   // a trailing slash is the same page
    if (!PUZZLE_NEXT_PATHS.includes(path)) return null;
    const btn = document.querySelector(PUZZLE_NEXT_SEL)?.querySelector(CC_PRIMARY.map(c => 'button' + c).join(', '));
    return shown(btn) ? btn : null;
}

function maybeAdvancePuzzle() {
    const autoNextOn = () => panelRunning() && config?.puzzle_auto_next && config.puzzle_mode && config.autoplay;
    if (!autoNextOn()) return;
    if (heldWhileAway()) return;   // nothing latched: advanceOnReturn looks again
    const btn = puzzleNextButton();
    if (!btn) {
        // a new puzzle is live: re-arm. ChessBase keeps the SAME button, so there the end state going
        // away is the re-arm; elsewhere the button's removal is.
        if (puzzleNextClicked && (!document.contains(puzzleNextClicked) || site === 'chessbase')) puzzleNextClicked = null;
        return;
    }
    if (puzzleNextLatched(btn) || puzzleNextTimer) return;
    puzzleNextTimer = setTimeout(() => {
        puzzleNextTimer = null;
            // re-read everything: the page, or you, may have moved on
        const now = puzzleNextButton();
        if (!now || puzzleNextLatched(now)) return;
        if (!autoNextOn()) return;
        if (heldWhileAway()) return;   // tabbed away during the wait
        const again = now === puzzleNextClicked;
        puzzleNextRepressed = again ? puzzleNextRepressed + 1 : 0;
        puzzleNextClicked = now;
        puzzleNextClickedAt = Date.now();
        bgLogAlways(again ? 'puzzle: the Next click did not take -- pressing it again' : 'puzzle: advancing to the next one',
                    {label: now.getAttribute('aria-label') || ''});
        // a still page sends no push to look again: this does
        setTimeout(() => { try { maybeAdvancePuzzle(); } catch (e) { /* never break the page */ } }, PUZZLE_NEXT_REARM_MS + 100);
            // A TRUSTED click through the move path (`click()` is isTrusted false with no pointer
            // events). No untrusted fallback: on failure the button is re-armed for the next push.
        Promise.resolve(simulateClickSquare(now.getBoundingClientRect(), 0.6, 220)).catch(() => {
            if (puzzleNextClicked === now) puzzleNextClicked = null;
        });
    }, puzzleNextDelayMs());
}
