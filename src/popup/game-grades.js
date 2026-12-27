// Game grades: the eval of every ply played so far, the phases of the game, the class of each move (graded by
// classify-core.js as the Game Review does) and the Live Stats counted from them. Split out of popup.js, which
// calls this factory with its `popup` object and takes the exports.
self.MephistoParts.gameGrades = function (popup) {

const {accuracy_from_drop, replay_holds, our_side, game_replay} = popup;

// One white-share value per ply, indexed so re-analysis overwrites its own slot.
let eval_history = [];
let eval_history_game = null; // the startFen this history belongs to; a new game resets it
let eval_history_side = null; // the side we played while it was recorded, for the session fold

// The history as the rest of the panel reads it: the evals so far, their start position and our side in that game
function graded_game() { return {evals: eval_history, start: eval_history_game, side: eval_history_side}; }
// A new game. The facts go too: left behind, they graded the new game.
function reset_game_grades() { eval_history = []; eval_seen = []; ply_facts = []; last_logged_class = []; }
// A tablebase answer that came after the last engine frame: record_eval_history would never copy it.
function grade_with_tablebase(fen, category) {
    const facts = ply_facts.findLast(p => p?.fen === fen);
    if (facts) facts.tb = category;
}

// Game phases, ported from scalachess Divider.scala so the dividers land where lichess puts them:
//   midgame = first position where  majorsAndMinors <= 10  OR  backrankSparse  OR  mixedness > 150
//   endgame = first position where  majorsAndMinors <= 6   (only once a midgame exists)
//   the midgame marker is dropped if it does not precede the endgame one
// `mixedness` sums over the 49 overlapping 2x2 regions (bitboard 0x0303 is 2x2, not 3x3).
const PHASE_MIXEDNESS_THRESHOLD = 150;
const PHASE_MIDGAME_PIECES = 10;
const PHASE_ENDGAME_PIECES = 6;

// score(y, white, black) verbatim from Divider.scala. y is the region's rank index, 1..7.
function phase_region_score(y, white, black) {
    switch (white) {
        case 0: switch (black) {
            case 1: return 1 + y;
            case 2: return y < 6 ? 2 + (6 - y) : 0;
            case 3: return y < 7 ? 3 + (7 - y) : 0;
            case 4: return y < 7 ? 3 + (7 - y) : 0;
            default: return 0;
        }
        case 1: switch (black) {
            case 0: return 1 + (8 - y);
            case 1: return 5 + Math.abs(4 - y);
            case 2: return 4 + (7 - y);
            case 3: return 5 + (7 - y);
            default: return 0;
        }
        case 2: switch (black) {
            case 0: return y > 2 ? 2 + (y - 2) : 0;
            case 1: return 4 + (y - 1);
            case 2: return 7;
            default: return 0;
        }
        case 3: switch (black) {
            case 0: return y > 1 ? 3 + (y - 1) : 0;
            case 1: return 5 + (y - 1);
            default: return 0;
        }
        case 4: return black === 0 ? (y > 1 ? 3 + (y - 1) : 0) : 0;
        default: return 0;
    }
}

const SQ_FILES = 'abcdefgh';

// one snapshot's three inputs, read off a chess.js position
function phase_metrics(c) {
    let majorsMinors = 0, whiteFirstRank = 0, blackLastRank = 0;
    const grid = []; // [file][rank] -> 'w' | 'b' | null, so the region scan is cheap
    for (let f = 0; f < 8; f++) {
        grid[f] = [];
        for (let r = 0; r < 8; r++) {
            const p = c.get(SQ_FILES[f] + (r + 1));
            grid[f][r] = p ? p.color : null;
            if (!p) continue;
            if (p.type !== 'k' && p.type !== 'p') majorsMinors++;
            if (r === 0 && p.color === 'w') whiteFirstRank++;
            if (r === 7 && p.color === 'b') blackLastRank++;
        }
    }
    let mixedness = 0;
    for (let ry = 0; ry <= 6; ry++) {
        for (let rx = 0; rx <= 6; rx++) {
            let w = 0, b = 0;
            for (let dx = 0; dx < 2; dx++) {
                for (let dy = 0; dy < 2; dy++) {
                    const col = grid[rx + dx][ry + dy];
                    if (col === 'w') w++; else if (col === 'b') b++;
                }
            }
            mixedness += phase_region_score(ry + 1, w, b);
        }
    }
    return {majorsMinors, backrankSparse: whiteFirstRank < 4 || blackLastRank < 4, mixedness};
}

let phase_cache = {key: null, value: {mid: null, end: null}};
let kept_phases = null;   // {key, c, list, next, mid, end}: only the added moves are replayed and measured

// {mid, end} as ply indices into the eval history, either possibly null.
function game_phases(startFen, movesStr) {
    const key = `${startFen}|${movesStr}`;
    if (phase_cache.key === key) return phase_cache.value;
    let out;
    try {
        const moves = (movesStr || '').trim().split(/\s+/).filter(Boolean);
        const game = `${popup.config.variant}|${startFen}`;
        const r = replay_holds(kept_phases, game, moves) ? kept_phases
            : {key: game, c: new Chess(popup.config.variant, startFen || undefined), list: [], next: 0, mid: null, end: null};
        kept_phases = null;   // a move chess.js refuses throws below: a half-measured replay is not kept
        for (let i = r.next; i <= moves.length; i++) {
            const m = moves[i - 1];   // none before the first position
            if (m) r.c.moveUci(m);
            const {majorsMinors, backrankSparse, mixedness} = phase_metrics(r.c);
            if (r.mid === null
                && (majorsMinors <= PHASE_MIDGAME_PIECES || backrankSparse
                    || mixedness > PHASE_MIXEDNESS_THRESHOLD)) {
                r.mid = i;
            }
            if (r.mid !== null && r.end === null && majorsMinors <= PHASE_ENDGAME_PIECES) r.end = i;
        }
        kept_phases = Object.assign(r, {list: moves, next: moves.length + 1});
        out = {mid: r.mid, end: r.end};   // a copy: the next line's verdict is for this length of the game only
        if (out.mid !== null && out.end !== null && !(out.mid < out.end)) out.mid = null;
    } catch (e) {
        return {mid: null, end: null}; // variant fen chess.js can't replay
    }
    phase_cache = {key, value: out};
    return out;
}

function record_eval_history(frac) {
    // Recorded whatever is switched on: the graph, Live Stats, session accuracy, the classifier's features and
    // the target accuracy all read this array, and Review Game sends it along at the end of any game.
    if (typeof frac !== 'number') return;
    // premove_tracker holds the current startFen + move list (on_new_pos always sets it)
    const startFen = popup.premove_tracker.startFen || '';
    if (eval_history_game !== startFen) { eval_history_game = startFen; eval_history = []; eval_seen = []; ply_facts = []; }
    const moves = popup.premove_tracker.moves || '';
    const ply = moves ? moves.trim().split(/\s+/).filter(Boolean).length : 0;
    if (ply > 512) return;
    // Gaps are filled with a copy so the graph stays a curve; eval_seen marks real measurements, as
    // grading against a filler charged a queen win as a blunder.
    while (eval_history.length < ply) {
        eval_seen[eval_history.length] = false;
        eval_history.push(eval_history[eval_history.length - 1] ?? 0.5);
    }
    eval_history[ply] = frac;
    eval_seen[ply] = true;
    eval_history_side = our_side();
    if (eval_history.length > ply + 1) eval_history.length = ply + 1; // a takeback truncates
    if (eval_seen.length > ply + 1) eval_seen.length = ply + 1;
    // what the engine saw here, which makes the move leaving this position classifiable
    if (popup.last_eval.fen && Array.isArray(popup.last_eval.lines)) {
        const lines = popup.last_eval.lines
            .filter(l => l && l.move && (typeof l.score === 'number' || typeof l.mate === 'number'))
            .map(l => ({move: l.move,
                        score: typeof l.score === 'number' ? l.score : (l.mate > 0 ? 100000 : -100000),
                        mate: typeof l.mate === 'number' ? l.mate : undefined}));
        // Keep the fullest snapshot: pv 1 lands alone each depth, and one line looks forced (a whole
        // game graded "Forced").
        const prev = ply_facts[ply];
        const fresh = !prev || prev.fen !== popup.last_eval.fen;
        const fuller = fresh || lines.length >= prev.lines.length;
        const depth = Number(popup.last_eval.lines?.[0]?.depth) || 0;
        // The first frame past the floor, kept: both positions of a pair get a reading at the same
        // shallow depth, so the engine changing its mind later is not charged to the mover.
        const ref = (!fresh && prev.ref) ? prev.ref
                  : (depth >= CLASSIFY_MIN_DEPTH ? {frac, depth} : null);
        // the tablebase verdict, which makes a proved conversion gradeable
        const tb = (popup.tablebase_data && popup.tablebase_data.fen === popup.last_eval.fen) ? popup.tablebase_data.category : null;
        if (lines.length && fuller) ply_facts[ply] = {fen: popup.last_eval.fen, turn: popup.turn, lines, depth, ref, tb};
    }
    if (ply_facts.length > ply + 1) ply_facts.length = ply + 1;
}

// Every move graded by classify-core.js, the Game Review's classifier, from eval_history, ply_facts and
// a board replay (forced? material given up?). Book is always false: the opening table is not loaded.
let eval_seen = [];      // per ply: was this position actually evaluated, or is it filler?
let ply_facts = [];      // per ply: the position and the engine's lines AS PLAYED FROM
let last_logged_class = [];   // so the trace prints a verdict once, not once per frame
// 10 plies is the floor for a grade (the opponent alert waits for 14); 4 plies of slack lets a live game
// grade while refusing pairs where the engine changed its mind.
const CLASSIFY_MIN_DEPTH = 10, CLASSIFY_DEPTH_SLACK = 4;
let move_classes = [];   // per ply: the class of the move played there
let move_class_key = '';

// The classifier (about 11KB) is injected by the worker the first time something needs it.
let classifier_asked = false;
function classifier_wanted() {
    return !!(popup.config.live_stats || popup.config.live_classify || popup.config.class_on_board || popup.config.opp_alert
              || popup.config.refute || popup.config.game_log);
}
function ensure_classifier() {
    if (self.MephistoClassify || classifier_asked || !classifier_wanted()) return;
    classifier_asked = true;
    try {
        chrome.runtime.sendMessage({needClassifier: true}, (res) => {
            if (!res || !res.ok) classifier_asked = false;   // worker asleep or refused: retry later
        });
    } catch (e) { classifier_asked = false; }
}

// The tablebase verdicts as a scale. A child position is scored for the side to move there (the
// opponent), so it is negated to read it from the mover's side.
const TB_RESULT_VALUE = {win: 2, 'cursed-win': 1, draw: 0, 'blessed-loss': -1, loss: -2};
// Verdicts a proved result may overrule (`miss` too: classify() returns it first for a winning
// position, which a tablebase win nearly always is).
const TB_OVERRIDABLE = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);

function tb_held_the_result(before, after) {
    if (!(before in TB_RESULT_VALUE) || !(after in TB_RESULT_VALUE)) return false;
    return -TB_RESULT_VALUE[after] >= TB_RESULT_VALUE[before];
}

function classify_history() {
    const C = self.MephistoClassify;
    if (!C) { ensure_classifier(); return []; }
    const startFen = popup.premove_tracker.startFen || '';
    const moves = (popup.premove_tracker.moves || '').trim().split(/\s+/).filter(Boolean);
    // The key counts what arrives on later frames and changes a grade: references, tablebase
    // verdicts (a probe takes up to 4 s) and mate flags.
    const key = `${startFen}|${moves.join(' ')}|${ply_facts.length}|${ply_facts.filter(f => f && f.ref).length}`
        + `|${ply_facts.map(f => (f?.tb || '') + (typeof f?.lines?.[0]?.mate === 'number' ? '#' : '')).join(',')}`;
    if (key === move_class_key) return move_classes;
    move_class_key = key;
    move_classes = [];
    try {
        const {fens, plies} = game_replay(startFen, moves);
        // A ply's facts count only for the position they were taken in (placement + side to move):
        // a previous game's readings graded 1.d4 from 1.e4's numbers.
        const factsAt = (ply) => {
            const f = ply_facts[ply];
            return f && fens[ply] && String(f.fen).split(' ', 2).join(' ') === fens[ply].split(' ', 2).join(' ') ? f : null;
        };
        const mated = (facts) => typeof facts.lines[0]?.mate === 'number';
        for (let i = 0; i < moves.length; i++) {
            move_classes[i] = null;
            const before = factsAt(i), after = factsAt(i + 1);
            if (!before?.ref || !after?.ref) continue;
            // Two evals are comparable only at comparable depth, or the mover is charged for the engine changing its
            // mind (its own top move came back a blunder, 70.5 -> 29.5): ungraded beats wrongly graded. A forced mate
            // is the same fact at any depth (a mate in one reaches depth 245 at once, and 2.g4?? next to Qh4# went
            // ungraded).
            if (Math.abs(before.ref.depth - after.ref.depth) > CLASSIFY_DEPTH_SLACK && !mated(before) && !mated(after)) continue;
            const uci = moves[i], at_ply = plies[i], fen = fens[i];
            // Forced is a fact about the board: the panel's line array often holds one line
            // mid-iteration (a whole game graded Forced). chess.js lists no drops, so not in Crazyhouse.
            const onlyMove = at_ply.onlyMove ??= popup.config.variant !== 'crazyhouse' && new Chess(popup.config.variant, fen).moves().length === 1;
            const white = at_ply.mv.color === 'w';   // not i % 2, a set-up position can start with Black
            // win% is stored white-relative; inputs are from the mover's side
            const winOf = ({ref}) => (white ? ref.frac : 1 - ref.frac) * 100;
            const winBefore = winOf(before), winAfter = winOf(after);
            const rank = before.lines.findIndex(l => l.move === uci) + 1 || null;
            const secondWin = before.lines.length > 1 ? C.winPercent(before.lines[1].score * (white ? 1 : -1)) : null;
            // the sacrifice replay is expensive: only where it could matter
            const sacrifice = (!onlyMove && winAfter >= 50 && winBefore < 90 && Math.max(0, winBefore - winAfter) < 2)
                ? (at_ply.sacrifice ??= C.sacrificesMaterial(Chess, popup.config.variant || 'chess', fen, uci)) : false;
            const prev = plies[i - 1]?.mv, best = before.lines[0]?.move;
            let klass = C.classify({winBefore, winAfter, rank, onlyMove, isBook: false, secondWin, sacrifice,
                isRecapture: !!(prev?.captured && prev.to === uci.slice(2, 4) && at_ply.taken),
                // Tricky (classify-core.js, TRICKY): no human model here, so threats alone
                threats: () => best ? {played: C.threatsOf(Chess, popup.config.variant || 'chess', fen, uci),
                                       best: C.threatsOf(Chess, popup.config.variant || 'chess', fen, best)} : null});
            // the FEN's own move number: list parity is wrong from a Black or mid-game start
            const name = `${fen.split(' ')[5]}${white ? '.' : '...'} ${uci}`;
            // A move that holds the tablebase result is no mistake however the engine's number moved
            // (Rxg5+, the tablebase's first choice, graded a blunder). It only removes a negative
            // verdict.
            if (TB_OVERRIDABLE.has(klass) && tb_held_the_result(before.tb, after.tb)) {
                console.log(`Classify: ${name} was ${klass} by the engine's number, but the tablebase says the result `
                    + `held (${before.tb} -> ${after.tb}) -- grading it best`);
                klass = 'best';
            }
            move_classes[i] = klass;
            // one line per verdict, with the numbers behind it
            if (klass && klass !== last_logged_class[i]) {
                last_logged_class[i] = klass;
                console.log(`Classify: ${name} = ${klass} (win% ${winBefore.toFixed(1)} -> ${winAfter.toFixed(1)}`
                    + `${rank ? `, rank ${rank}` : ''}${onlyMove ? ', forced' : ''}${sacrifice ? ', sacrifice' : ''})`);
            }
        }
    } catch (e) {
        // a variant chess.js cannot replay: no classes this game
    }
    return move_classes;
}

// Label from a win% drop: chess.com's 20/10/5 bands, as the Game Review uses (they must agree).
function win_drop_label(drop) {
    if (drop >= 20) return 'blunder';
    if (drop >= 10) return 'mistake';
    if (drop >= 5) return 'inaccuracy';
    return null;
}

// `startFen` says who made ply 0 (Black in a set-up position or puzzle with Black to move). `seen` is
// eval_seen: a move is graded only when both its plies were measured, not filled (a panel opened at
// ply 30 read 16 phantom moves at 100%). null grades every pair.
function live_stats(history, startFen = eval_history_game, seen = eval_seen) {
    const firstBlack = String(startFen || '').split(' ')[1] === 'b';
    // counts carries the full scheme (brilliant .. blunder), the Game Review's words; the four coarse
    // keys stay for older readers
    const empty = () => ({moves: 0, accuracy: null, best: 0, inaccuracy: 0, mistake: 0, blunder: 0,
                          counts: {}});
    const out = {white: empty(), black: empty(), plies: 0};
    if (!Array.isArray(history) || history.length < 2) return out;
    const classes = classify_history();
    const acc = {white: [], black: []};
    for (let i = 0; i + 1 < history.length; i++) {
        const before = history[i], after = history[i + 1];
        if (typeof before !== 'number' || typeof after !== 'number') continue;
        if (seen && (seen[i] === false || seen[i + 1] === false)) continue;
        // ply i is played BY the side to move at ply i: white on even plies, unless Black moved first
        const side = ((i % 2 === 0) !== firstBlack) ? 'white' : 'black';
    // a drop is measured in the mover's own favour
        const drop = (side === 'white' ? 1 : -1) * (before - after) * 100;
        const s = out[side];
        s.moves++;
        acc[side].push(accuracy_from_drop(drop));
        const label = win_drop_label(drop);
        if (label) s[label]++; else s.best++;
        // the classifier's verdict, when it could form one
        const klass = classes[i];
        if (klass) s.counts[klass] = (s.counts[klass] || 0) + 1;
        out.plies = i + 1;
    }
    // Rounded, but 100 only for a mean of 100: accuracy_from_drop already scores a 0.22-point drop as
    // 100, so a game with one small slip (a mean of 99.5 to 99.99) read "100%" like a flawless one.
    for (const side of ['white', 'black']) {
        const a = acc[side];
        const mean = a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
        out[side].accuracy = mean === null ? null : mean >= 100 ? 100 : Math.min(99, Math.round(mean));
    }
    // The tab's strip names and colours these counts, but a toolbar popup loads the classifier into
    // its own page only, never the tab's content world: the strip there had no class list or colours,
    // left misses unnamed and called a side whose only error was a miss "clean". So they travel along.
    const C = globalThis.MephistoClassify;   // self's: classify-core.js sets it there
    if (C) { out.notable = C.CLASS_NOTABLE; out.colors = C.CLASS_COLOR; }
    return out;
}

// One ply's `{[%eval ...] [%depth ...]}`, or '' when the ply was never evaluated (eval_seen decides:
// record_eval_history fills gaps with a copy so the graph stays a curve).
function game_log_comment(ply) {
    if (!eval_seen[ply]) return '';
    const f = ply_facts[ply];
    const line = f?.lines?.[0];
    if (!line) return '';
        // ALREADY WHITE-RELATIVE (the info parsers normalise once): a flip made 1.e4 read -0.30
    const white = (typeof line.mate === 'number' && !Number.isNaN(line.mate))
        ? `#${line.mate}`
        : (typeof line.score === 'number' ? (line.score / 100).toFixed(2) : null);
    if (white == null) return '';
    const depth = f.depth ? ` [%depth ${f.depth}]` : '';
    return `{[%eval ${white}]${depth}}`;
}

return {game_log_comment, live_stats, win_drop_label, graded_game, reset_game_grades, grade_with_tablebase,
    PHASE_MIXEDNESS_THRESHOLD, PHASE_MIDGAME_PIECES, PHASE_ENDGAME_PIECES, phase_metrics, game_phases,
    record_eval_history, ensure_classifier, classify_history};
};
