// Game Review: the parts with no DOM in them.
//
// Split out from review.js so every rule in here can be run under node -- PGN parsing, the eval
// bookkeeping, the accuracy maths and the cheat indicators are all pure functions of their input,
// and those are exactly the parts where a quiet mistake would be invisible on screen. review.js
// owns the page; this file owns the arithmetic. Loaded as a plain script (it assigns to `self`),
// the same way panel-board.js and chess.js are, so node can `eval` it with a `self` of its own.
(function (root) {
'use strict';

// ---- PGN --------------------------------------------------------------------------------------
// Not a general PGN library: what chess.com and lichess export, which is a tag pair block, SAN with
// move numbers, `{...}` comments (chess.com puts the clock in one as `[%clk 0:02:31.4]`), NAGs, and
// recursive variations in parentheses. Variations are SKIPPED rather than parsed -- a review is of
// the game that was played. `lib/chess.js` here has no PGN loader (it was stripped for the panel),
// so the review reads its own PGN. Other PGN readers exist for other features: popup.js pgn_san_tokens
// (full tokenizer, '%' escape lines) and background-script.js splitPgnGames (archive PGNs for Opponent Prep).

// One `[Tag "value"]` per line, quotes escaped with a backslash.
function parseTags(block) {
    const tags = {};
    const re = /\[\s*(\w+)\s*"((?:[^"\\]|\\.)*)"\s*\]/g;
    let m;
    while ((m = re.exec(block))) tags[m[1]] = m[2].replace(/\\(.)/g, '$1');
    return tags;
}

// "0:02:31.4" / "2:31" / "31.4" -> seconds. chess.com writes h:mm:ss.d, lichess h:mm:ss (no fraction).
function clockToSeconds(text) {
    if (!text) return null;
    const parts = String(text).trim().split(':').map(Number);
    if (parts.some(n => !Number.isFinite(n))) return null;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
}

// Split a multi-game PGN into per-game text. A blank line inside a game is legal (between the tag
// block and the moves), so games are split on a tag block that FOLLOWS movetext, not on blank lines.
function splitGames(text) {
    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    const games = [];
    let cur = [], sawMoves = false;
    for (const line of lines) {
        const isTag = /^\s*\[\s*\w+\s+"/.test(line);
        if (isTag && sawMoves) {
            games.push(cur.join('\n'));
            cur = []; sawMoves = false;
        }
        if (!isTag && line.trim()) sawMoves = true;
        cur.push(line);
    }
    if (cur.join('').trim()) games.push(cur.join('\n'));
    return games.filter(g => g.trim());
}

// Strip variations, keeping the mainline. Parentheses nest; a `)` at depth 0 is a malformed file
// rather than something to guess about, so it is simply dropped.
function stripVariations(movetext) {
    let out = '', depth = 0;
    for (const ch of movetext) {
        if (ch === '(') { depth++; continue; }
        if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
        if (!depth) out += ch;
    }
    return out;
}

// One game: {tags, startFen, moves: [{san, clk, comment}], result}. Returns a LIST: tagless games
// pasted one after another have no tag line for splitGames to cut on, so a move after a result token
// starts the next game here. Without that two games became one that was never played, with every
// move legal and nothing said (audit 3.1.331 REVIEWCORE-3).
function parseGame(text) {
    const firstMove = text.search(/^\s*(?!\[)\S/m);
    const tagBlock = firstMove < 0 ? text : text.slice(0, firstMove);
    const tags = parseTags(tagBlock);
    let movetext = firstMove < 0 ? '' : text.slice(firstMove);

    // comments are pulled out BEFORE variations are stripped: a `(` inside a comment is text.
    // Brace and `;` rest-of-line comments go in ONE left-to-right pass, whichever opens first: with
    // the `;` ones removed after the variations, a `(` in one opened a variation that never closed
    // and a `{` in one swallowed the moves up to the next `}`, both cutting the game short without
    // a word (audit 3.1.331 REVIEWCORE-2).
    const comments = [];
    movetext = movetext.replace(/\{([^}]*)\}|;[^\n]*/g, (m, body) => {
        if (body === undefined) return ' ';                // rest-of-line comment: dropped
        comments.push(body);
        return ` ${comments.length - 1} `;
    });
    movetext = stripVariations(movetext);
    movetext = movetext.replace(/\$\d+/g, ' ');            // NAGs
    // Books, web pages and ChessBase text write black's move number with the typographic ellipsis
    // ("1… e5", "12…Nf6") and a draw as "½-½". Neither matched the ASCII rules below, so the token was
    // pushed as a SAN and the whole game rejected as illegal (audit 3.1.332 REVIEWCORE-1). Done after
    // the comments are pulled out, so their text keeps its own spelling.
    // The same sources write a result with an en or em dash ("1\u20130", "\u00bd\u2013\u00bd"), which was read as a
    // move and rejected the game the same way (audit 3.1.333 REVIEWCORE-4).
    movetext = movetext.replace(/\u2026/g, '...')
        .replace(/(^|\s)(1[\u2010-\u2015]0|0[\u2010-\u2015]1|\u00bd[-\u2010-\u2015]\u00bd)(?=\s|$)/g,
                 (_, pre, r) => pre + (r[0] === '1' ? '1-0' : r[0] === '0' ? '0-1' : '1/2-1/2'));
    movetext = movetext.replace(/\d+\s*\.(\s*\.\.)?/g, ' ');  // move numbers, incl. black's "12..." and "12. ..."

    const games = [];
    let moves = [];
    let movetextResult = null;   // a game with no tag block still ends in "1-0": that is its result
    for (const tok of movetext.split(/\s+/)) {
        if (!tok) continue;
        const cm = /^(\d+)$/.exec(tok);
        if (cm) {                                          // a comment belongs to the move BEFORE it
            const body = comments[+cm[1]];
            if (moves.length) applyComment(moves[moves.length - 1], body);
            continue; // a comment before the first move is the game's, not a move's -- dropped

        }
        if (/^\d+$/.test(tok)) continue;                   // a move number written without its dot
        if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(tok)) { movetextResult = tok; continue; }
        if (/^\.+$/.test(tok) || /^e\.?p\.?$/i.test(tok)) continue;   // stray dots, an "e.p." suffix
        // An annotation glyph written as its own token ("e4 !", "Nf3 +-", "?!", "=", "±", "∞"):
        // pushed as a move, "!" became the SAN "" and "+-" stayed "+-", and the whole game was
        // rejected as an illegal move (audit 3.1.330 REVIEWB-7). A token of dashes only ("--", a
        // null move) is left alone: skipping it would hand every later move to the other side.
        if (/^(?!-+$)[?!+\-=/±∓⩱⩲∞□]+$/.test(tok)) continue;
        // castling written with zeros is the FIDE spelling and common in hand-typed PGNs
        const san = tok.replace(/[?!]+$/, '').replace(/^0-0-0/, 'O-O-O').replace(/^0-0/, 'O-O');
        if (movetextResult && moves.length) {              // the game ended: this move opens the next
            games.push({moves, result: movetextResult});
            moves = []; movetextResult = null;
        }
        moves.push({san, clk: null, eval: null, comment: ''});
    }
    games.push({moves, result: movetextResult});
    // the tag block belongs to the first game; the ones after it had none of their own
    return games.map((g, i) => i ? {tags: {}, startFen: null, result: g.result || '*', moves: g.moves} : {
        tags,
        // Chess960 and set-up positions: SetUp/FEN is the game's real start
        startFen: tags.FEN || null,
        result: tags.Result || g.result || '*',
        moves: g.moves,
    });
}

function applyComment(move, body) {
    // [%clk] is the clock LEFT after the move; [%emt] is the time SPENT on it. Reading emt as clk
    // made the think-time pass subtract one move's spend from the previous one's.
    const clk = /\[%clk\s+([0-9:.]+)]/.exec(body);
    if (clk) move.clk = clockToSeconds(clk[1]);
    const emt = /\[%emt\s+([0-9:.]+)]/.exec(body);
    if (emt) move.emt = clockToSeconds(emt[1]);
    const ev = /\[%eval\s+(#?-?[\d.]+)]/.exec(body);
    if (ev) move.eval = ev[1];
    const text = body.replace(/\[%[^\]]*]/g, '').trim();
    if (text) move.comment = (move.comment ? move.comment + ' ' : '') + text;
}

function parsePgn(text) {
    return splitGames(text).flatMap(parseGame).filter(g => g.moves.length);
}

// PGN dates are YYYY.MM.DD (and use `??` for the parts nobody recorded). Shown as DD.MM.YYYY, with
// whatever is actually known: a date of "2026.??.??" is a year, not a broken string.
function formatDate(pgnDate) {
    const m = /^(\d{4}|\?{4})[.\-](\d{2}|\?{2})[.\-](\d{2}|\?{2})/.exec(String(pgnDate || '').trim());
    if (!m) return String(pgnDate || '');
    const [, y, mo, d] = m;
    const known = (x) => !/\?/.test(x);
    if (known(d) && known(mo) && known(y)) return `${d}.${mo}.${y}`;
    if (known(mo) && known(y)) return `${mo}.${y}`;
    return known(y) ? y : '';
}

// ---- game phases (lichess's Divider, ported) -----------------------------------------------------
// The same boundaries the panel's eval-history graph uses, so opening/middlegame/endgame land where
// a lichess user expects. Ported from scalachess Divider.scala; the panel has its own copy that
// walks chess.js, this one reads the FEN placement directly so the core stays dependency-free.
//
//   midgame = first position with  majorsAndMinors <= 10  OR  backrankSparse  OR  mixedness > 150
//   endgame = first position with  majorsAndMinors <= 6   (only looked for once a midgame exists)
//   a midgame marker that does not precede the endgame one is dropped
const PHASE_MIXEDNESS_THRESHOLD = 150;
const PHASE_MIDGAME_PIECES = 10;
const PHASE_ENDGAME_PIECES = 6;

// score(y, white, black) verbatim from Divider.scala. y is the region's rank index, 1..7.
function phaseRegionScore(y, white, black) {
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

// grid[file][rank] -> 'w' | 'b' | null, straight off the FEN's placement field
function fenGrid(fen) {
    const grid = Array.from({length: 8}, () => new Array(8).fill(null));
    const rows = String(fen || '').split(' ')[0].split('/');
    for (let r = 0; r < 8 && r < rows.length; r++) {
        let f = 0;
        for (const ch of rows[r]) {
            if (ch >= '1' && ch <= '8') { f += ch.charCodeAt(0) - 48; continue; }
            if (f < 8) grid[f][7 - r] = (ch === ch.toUpperCase()) ? 'w' : 'b';
            f++;
        }
    }
    return grid;
}

function phaseMetrics(fen) {
    const grid = fenGrid(fen);
    const rows = String(fen || '').split(' ')[0];
    let majorsMinors = 0;
    for (const ch of rows) {
        const l = ch.toLowerCase();
        if (l >= 'a' && l <= 'z' && l !== 'k' && l !== 'p') majorsMinors++;
    }
    let whiteFirstRank = 0, blackLastRank = 0;
    for (let f = 0; f < 8; f++) {
        if (grid[f][0] === 'w') whiteFirstRank++;
        if (grid[f][7] === 'b') blackLastRank++;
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
            mixedness += phaseRegionScore(ry + 1, w, b);
        }
    }
    return {majorsMinors, backrankSparse: whiteFirstRank < 4 || blackLastRank < 4, mixedness};
}

// {mid, end} as ply indices into the position list, either possibly null.
function gamePhases(fens) {
    const out = {mid: null, end: null};
    for (let i = 0; i < fens.length; i++) {
        const {majorsMinors, backrankSparse, mixedness} = phaseMetrics(fens[i]);
        if (out.mid === null && (majorsMinors <= PHASE_MIDGAME_PIECES || backrankSparse
                || mixedness > PHASE_MIXEDNESS_THRESHOLD)) {
            out.mid = i;
        }
        if (out.mid !== null && out.end === null && majorsMinors <= PHASE_ENDGAME_PIECES) out.end = i;
    }
    if (out.mid !== null && out.end !== null && !(out.mid < out.end)) out.mid = null;
    return out;
}

// which phase a ply sits in
function phaseOf(ply, phases) {
    if (phases.end != null && ply >= phases.end) return 'endgame';
    if (phases.mid != null && ply >= phases.mid) return 'middlegame';
    return 'opening';
}

// ---- eval bookkeeping --------------------------------------------------------------------------
// Every score below is WHITE-POSITIVE centipawns unless it says otherwise. UCI reports from the side
// to move, which is the single easiest thing in this whole file to get backwards, so it is converted
// once, here, and never again.

// The classifier itself lives in src/scripts/classify-core.js, which the panel loads too: the
// published scheme has ONE implementation, or the strip and the report grade the same move
// differently the first time either is tuned. This file keeps the review's arithmetic around it.
const {winPercent, classify, lossScale, sacrificesMaterial, onlyLegalMove, CLASS_ORDER, isMateScore, MATE_CP, clamp,
       BLUNDER, MISTAKE, INACCURACY, GOOD, PIECE_VAL} = root.MephistoClassify;


// A UCI line's score -> white-positive centipawns. `turn` is whose move it was in that position.
function toWhiteCp(score, mate, turn) {
    const stm = (mate != null && mate !== undefined)
        ? (mate > 0 ? MATE_CP - Math.abs(mate) : -(MATE_CP - Math.abs(mate)))
        : score;
    return turn === 'w' ? stm : -stm;
}


// Lichess's move accuracy (lila, AccuracyPercent.scala). The panel has the same function; both are the
// published formula rather than a house rule, and test_popup_logic.js pins the two copies together.
// The +1 is lila's own "uncertainty bonus" for imperfect analysis: without it every non-perfect move
// scored a point under lichess and under the Settings page's readout (audit 3.1.331 REVIEWCORE-5).
function moveAccuracy(before, after) {
    const drop = Math.max(0, before - after);
    if (drop <= 0) return 100;
    const acc = 103.1668 * Math.exp(-0.04354 * drop) - 3.1669 + 1;
    return clamp(acc, 0, 100);
}


// The bands, in win% LOST, matching the published chess.com scheme (user call 2026-08-15):
// Best <0.1 (or the engine's own move), Excellent <2, Good <5, Inaccuracy <10, Mistake <20, Blunder 20+
// (classify-core.js holds them and the calibration behind Best). They are deliberately
// tighter than the old 10/20/30 house bands -- an "inaccuracy" that costs a tenth of the game is
// not an inaccuracy -- and the review's own tests were rewritten in the same commit.
// ---- per-game statistics ----------------------------------------------------------------------
function mean(xs) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; }

function median(xs) {
    if (!xs.length) return 0;
    const s = xs.slice().sort((a, b) => a - b);
    const i = s.length >> 1;
    return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
}

function stdev(xs) {
    if (xs.length < 2) return 0;
    const m = mean(xs);
    return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1));
}

// GAME ACCURACY IS LICHESS'S, number for number (lila AccuracyPercent.gameAccuracy). Each move's
// accuracy is weighted by how much was at stake around it (a volatility window), so a dead-drawn
// shuffle cannot inflate the number, then averaged with the harmonic mean, which stops one 100% streak
// from hiding a blunder. Three details are lila's and all three matter:
//   - win% from the cp CEILED at +-1000 (a mate counts as the ceiling). The grades and the graph keep
//     the wider +-2000 window (classify-core winPercent); only this number uses lila's;
//   - a TRAILING window of ws = clamp(floor(moves / 10), 2, 8) positions over WHITE's win%, the first
//     ws - 2 moves reusing the first window, and move i taking window i;
//   - the POPULATION standard deviation, clamped to 0.5..12.
// The old centred, uncapped, sample-stdev window read 2.54 points above lichess on lichess's own evals
// (32 analysed games, 64 player scores: mean |gap| 2.65, max 8.4); this one reads mean |gap| 0.25,
// max 0.5 on the same games (24.11.2026). The remaining gap is lila's eval rounding.
// A move without evals (a hand-built or partial table) falls back to its winBefore / acc.
//
// THIS IS NOT CHESS.COM'S NUMBER, AND IT IS NOT SUPPOSED TO BE. Measured 2026-09-12 against the real
// Game Review service, the gap was per-position disagreement between two engines (slope 1.0, a shift
// of -1.6 that left mean |gap| at 2.9), so no correction term fits it. Anyone who wants their number
// can have the exact one: the local chess.com classifier (rv_ee_run) overwrites report.accuracy.
const LILA_CP_CEILING = 1000;
function lilaWin(cp) { return winPercent(clamp(cp, -LILA_CP_CEILING, LILA_CP_CEILING)); }
function popStdev(xs) {
    if (xs.length < 2) return 0;
    const m = mean(xs);
    return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / xs.length);
}
// Each of `color`'s scored moves as {m, acc, weight}: the move accuracy and its volatility weight,
// which game accuracy and the per-phase numbers both average.
function accuracyParts(moves, color) {
    const n = moves.length;
    const has = (m) => Number.isFinite(m.evalBefore) && Number.isFinite(m.evalAfter);
    // white's win% of every position, 0..n: before each move, and after the last one
    const whiteOf = (m, mover) => m.color === 'w' ? mover : 100 - mover;
    const wins = moves.map(m => Number.isFinite(m.evalBefore) ? whiteOf(m, lilaWin(m.evalBefore))
        : m.winBefore == null ? NaN : whiteOf(m, m.winBefore));
    const last = moves[n - 1];
    wins.push(!last ? NaN : Number.isFinite(last.evalAfter) ? whiteOf(last, lilaWin(last.evalAfter))
        : last.winAfter == null ? NaN : whiteOf(last, last.winAfter));
    const ws = clamp(Math.floor(n / 10), 2, 8);
    const parts = [];
    moves.forEach((m, i) => {
        if (m.color !== color) return;
        const acc = has(m) ? moveAccuracy(lilaWin(m.evalBefore), lilaWin(m.evalAfter)) : m.acc;
        if (acc == null) return;
        // Only analysed positions in the window: one with no score made stdev NaN, which then
        // spread through the weighted sum and rendered the whole game's accuracy as "NaN%".
        const start = i < ws - 2 ? 0 : i - ws + 2;
        const win = wins.slice(start, start + ws).filter(Number.isFinite);
        parts.push({m, acc, weight: clamp(popStdev(win), 0.5, 12)});
    });
    return parts;
}

// lila's two halves: the volatility-weighted mean and the harmonic mean, averaged.
function accuracyOf(parts) {
    if (!parts.length) return null;
    const total = parts.reduce((a, p) => a + p.weight, 0);
    const weighted = parts.reduce((a, p) => a + p.acc * p.weight, 0) / (total || 1);
    const harmonic = parts.length / parts.reduce((a, p) => a + 1 / Math.max(p.acc, 1), 0);
    const out = (weighted + harmonic) / 2;
    return Number.isFinite(out) ? clamp(out, 0, 100) : null;
}

function accuracyFor(moves, color) { return accuracyOf(accuracyParts(moves, color)); }

// ACCURACY PER PHASE: the same formula over the moves played IN that phase, each keeping the weight
// its window had in the whole game (a phase's own window would start every phase as calm). The split
// is the one the eval graph draws (gamePhases, lichess's Divider): middlegame from the first position
// with at most 10 majors and minors, a back rank down to three pieces, or mixed pieces; endgame from
// at most 6. A move belongs to the phase of the position it was played from. A phase this player made
// no scored move in is null; a short phase is still shown, with its move count beside it.
function phaseAccuracy(moves, color, phases) {
    const parts = accuracyParts(moves, color);
    const out = {};
    for (const ph of ['opening', 'middlegame', 'endgame']) {
        const mine = parts.filter(p => phaseOf(p.m.ply, phases || {}) === ph);
        out[ph] = {acc: accuracyOf(mine), n: mine.length};
    }
    return out;
}

// The measurements the "is this engine-assisted?" question actually rests on. Every field is a
// COUNT or a RATE that anyone can re-derive from the move table; nothing here decides anything.
//
// Two rules the whole section obeys. First, book moves and forced moves are excluded from the
// engine-match numbers wherever it matters: memorising an opening and finding the only legal recapture
// are not evidence of anything, and leaving them in is what makes a naive match rate useless. Second,
// nothing is reported from a sample too small to mean anything -- an 8-move game does not get a
// verdict-shaped number attached to it.
function indicators(moves, color, multipv, phases, tags) {
    const mine = moves.filter(m => m.color === color);
    // The denominator is every move the engine had an opinion about -- NOT only the moves that
    // made its list. A move outside the top N is emphatically not the engine's first choice, and
    // dropping those was reporting 100% for a player who had just been told they hung a queen.
    const rated = mine.filter(m => m.best != null);
    // The moves where being right is a CHOICE: out of book, more than one legal move, not a
    // recapture that any club player finds, not a repetition shuffle, and not played in a decided
    // position (90/10 either way), where most moves win or lose alike and the engine's pick is
    // easy. With those two left in, a Berlin draw by repetition read High and an odds game pooled
    // read Strong. This is the population that carries the signal.
    const real = rated.filter(m => !m.isBook && !m.onlyMove && !m.isRecapture && !m.isRepeat
                                   && !(m.winBefore >= 90 || m.winBefore <= 10));
    const sharp = real.filter(m => m.complexity != null && m.complexity >= 100); // >=1 pawn between
                                                                                // best and second
    const timed = mine.filter(m => Number.isFinite(m.seconds));
    const secs = timed.map(m => m.seconds);
    const fastCut = secs.length ? Math.max(1, median(secs) / 3) : 0;
    // The cut comes from every timed move, but only the moves that were a real choice are counted
    // under it: a premoved opening is fast AND the engine's choice by construction, and counting
    // it put "90% of the quickest moves" at Strong in an otherwise ordinary game (audit 3.1.331
    // REVIEWCORE-1).
    const fast = real.filter(m => Number.isFinite(m.seconds) && m.seconds <= fastCut);
    const maia = mine.filter(m => m.maiaRank != null);
    const cpls = mine.filter(m => m.cpLoss != null).map(m => m.cpLoss);
    const accs = mine.filter(m => m.acc != null).map(m => m.acc);
    const rate = (list, pred) => list.length ? list.filter(pred).length / list.length : null;
    const isTop = (m) => m.rank === 1;

    // Longest unbroken run of engine-first-choice moves, over the moves that were a real choice.
    let streak = 0, run = 0;
    for (const m of real) { run = isTop(m) ? run + 1 : 0; if (run > streak) streak = run; }

    // Per phase. The middlegame is where the question lives: the opening is memory and the endgame
    // is technique, and both inflate a match rate on their own.
    const byPhase = {};
    if (phases) {
        for (const key of ['opening', 'middlegame', 'endgame']) {
            const set = real.filter(m => phaseOf(m.ply, phases) === key);
            byPhase[key] = {n: set.length, top1: rate(set, isTop)};
        }
    }

    // Elo the tags claim, so accuracy can be read against something rather than in a vacuum.
    const eloTag = color === 'w' ? tags?.WhiteElo : tags?.BlackElo;
    const elo = /^\d{3,4}$/.test(String(eloTag || '').trim()) ? +eloTag : null;

    return {
        moves: mine.length,
        acpl: cpls.length ? Math.round(mean(cpls)) : null,
        // Median as well: one blunder in an otherwise perfect game moves the mean a long way, and
        // which of the two is the more honest summary depends on the game.
        mcpl: cpls.length ? Math.round(median(cpls)) : null,
        elo,
        top1: rate(rated, isTop),
        // Only meaningful once the engine was asked for at least three lines: with fewer, a move
        // that is not the first choice has no rank at all and "in the top 3" cannot be answered.
        top3: (rated.length && multipv >= 3) ? rate(rated, m => m.rank != null && m.rank <= 3) : null,
        // The same rate over the moves that were actually a choice. This is the headline number.
        realN: real.length,
        realTop1: rate(real, isTop),
        // Where it is HARD to be right: the engine's move was at least a pawn better than its
        // second choice, so finding it is a real result rather than an obvious recapture.
        sharpN: sharp.length,
        sharpTop1: rate(sharp, isTop),
        streak,
        byPhase,
        // Consistency. A strong human is streaky -- brilliant, then human. An engine is uniform, so
        // a LOW spread of per-move accuracy across a long game is its own kind of odd.
        accMean: accs.length ? mean(accs) : null,
        accStdev: accs.length > 6 ? stdev(accs) : null,
        // Time. A human's think time varies with the position; a relayed engine move often does not.
        secMean: secs.length ? mean(secs) : null,
        secMedian: secs.length ? median(secs) : null,
        // Coefficient of variation: stdev over mean, so it can be compared between a bullet game and
        // a classical one. Low means every move took about the same time.
        secCv: secs.length > 2 && mean(secs) > 0 ? stdev(secs) / mean(secs) : null,
        fastN: fast.length,
        fastTop1: rate(fast.filter(m => m.rank != null || m.best != null), isTop),
        // Did the hard moves get more time than the easy ones? Humans slow down for complexity;
        // a relayed move takes as long as it takes to read it off another screen. Over the win%
        // gap, not the cp one: a single mate score in the lines made the cp gap ~99,500 and that one
        // move's think time decided the sign (audit 3.1.330 REVIEWB-5).
        timeVsComplexity: correlation(
            timed.filter(m => m.complexityWin != null).map(m => m.complexityWin),
            timed.filter(m => m.complexityWin != null).map(m => m.seconds)),
        // The human model, when one was run: where the played move sat in Maia's OWN ranking.
        maiaN: maia.length,
        maiaTop1: rate(maia, m => m.maiaRank === 1),
        maiaTop3: rate(maia, m => m.maiaRank <= 3),
        // The combination that is actually interesting: the engine loves it, the human model did
        // not see it coming.
        engineNotHuman: maia.length
            ? maia.filter(m => m.rank === 1 && m.maiaRank > 3 && !m.isBook && !m.onlyMove).length
            : null,
    };
}

// Pearson's r. Used for one question only -- did longer thinks go to harder positions -- and
// returns null rather than a number when there is not enough to say.
function correlation(xs, ys) {
    const n = Math.min(xs.length, ys.length);
    if (n < 6) return null;
    const mx = mean(xs.slice(0, n)), my = mean(ys.slice(0, n));
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) {
        const dx = xs[i] - mx, dy = ys[i] - my;
        sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
    }
    const d = Math.sqrt(sxx * syy);
    return d > 0 ? sxy / d : null;
}

// The four levels, in order. Named here once because the page prints a key from this list and the
// evidence lines below assign from it -- a key that disagrees with the labels is worse than no key.
const LEVELS = [
    {key: 'normal', label: 'Normal',
     what: 'Within what ordinary play produces. Most lines in most games sit here.'},
    {key: 'notable', label: 'Notable',
     what: 'Higher than usual, and routinely reached by strong players, short games and forced sequences.'},
    {key: 'high', label: 'High',
     what: 'Unusual for a human at any strength over this many moves. Worth a second look, not a conclusion.'},
    {key: 'strong', label: 'Strong',
     what: 'What engine assistance looks like. It is also what a memorised line, a blitz scramble or a tiny sample looks like.'},
];

// A threshold ladder: the first band the value clears, walking down from the strongest.
function band(value, strong, high, notable) {
    if (value == null) return 'normal';
    if (value >= strong) return 'strong';
    if (value >= high) return 'high';
    if (value >= notable) return 'notable';
    return 'normal';
}

// Turn the indicators into short evidence lines. Deliberately NOT a score: a number between 0 and
// 100 reads as a probability and this cannot produce one. Each line says what was measured and what
// it is worth, and the caller shows them under a heading that says so too.
// Below this many of a side's moves no evidence line is worth a band, and estimate() says so.
const MIN_MOVES = 12;
function evidence(ind, opts) {
    const out = [];
    const pct = (x) => (x * 100).toFixed(0) + '%';
    const add = (key, level, text, note) => out.push({key, level, text, note});
    // Every banded line needs the same sample as estimate(): top1, uniform and time had no floor
    // (audit 3.1.333 REVIEWCORE-5), and real, sharp, streak, phase, effort, fast, maia and divergent
    // count subsets of the side's moves whose own floors (4-8) an 8-11 move side still clears, so
    // they read Strong under "too few to mean anything" (audit 3.1.335 REVIEWCORE-1). acpl has no
    // band and stays.
    const enough = ind.moves >= MIN_MOVES;

    if (ind.realTop1 != null && ind.realN >= 8 && enough) {
        add('real', band(ind.realTop1, 0.9, 0.8, 0.65),
            `Played the engine's first choice on ${pct(ind.realTop1)} of ${ind.realN} moves that were a real choice.`,
            'Book moves, forced moves and recaptures are excluded, which is what makes this different '
            + 'from the raw match rate. Strong club players land around 45-60% here; grandmasters 60-70%.');
    }
    if (ind.top1 != null && enough) {
        add('top1', band(ind.top1, 0.92, 0.85, 0.75),
            `Raw match rate ${pct(ind.top1)} over all ${ind.moves} moves`
            + (ind.top3 != null ? `, and ${pct(ind.top3)} in the engine's top three.` : '.'),
            'Shown for completeness. It counts openings and forced sequences, so it flatters everyone '
            + 'and flatters short games most.');
    }
    if (ind.sharpTop1 != null && ind.sharpN >= 4 && enough) {
        add('sharp', band(ind.sharpTop1, 0.85, 0.7, 0.55),
            `Found the engine's move in ${pct(ind.sharpTop1)} of ${ind.sharpN} positions where it was at least a pawn better than the second-best.`,
            'This is the number that separates a strong player from a strong engine: these are the '
            + 'positions where a human is expected to slip.');
    }
    if (ind.streak >= 6 && enough) {
        add('streak', band(ind.streak, 18, 12, 8),
            `A run of ${ind.streak} consecutive engine-first-choice moves, out of book and out of forced lines.`,
            'Long unbroken runs happen in one-sided or forcing positions. They are still the shape '
            + 'assistance leaves.');
    }
    for (const key of ['middlegame', 'endgame']) {
        const p = ind.byPhase?.[key];
        if (!enough || !p || p.n < 8 || p.top1 == null) continue;
        add(`phase-${key}`, band(p.top1, 0.88, 0.78, 0.65),
            `${key === 'middlegame' ? 'Middlegame' : 'Endgame'} match rate ${pct(p.top1)} over ${p.n} moves.`,
            key === 'middlegame'
                ? 'The middlegame is where this question lives: the opening is memory and the endgame is technique.'
                : 'Endgames are technique and tablebase-like knowledge, so a high rate here is much weaker evidence.');
    }
    if (ind.accStdev != null && enough) {
        // INVERTED: uniformity is the odd thing here, so the band is built from its complement.
        add('uniform', band(1 - Math.min(1, ind.accStdev / 30), 0.9, 0.82, 0.72),
            `Per-move accuracy varies by ±${ind.accStdev.toFixed(1)} points around ${ind.accMean.toFixed(0)}%.`,
            'Humans are streaky: brilliant, then ordinary, then careless. A very even game is what a '
            + 'machine looks like, and also what a short, quiet game looks like.');
    }
    if (ind.secCv != null && enough) {
        add('time', band(1 - Math.min(1, ind.secCv / 1.2), 0.75, 0.62, 0.5),
            `Think time varied by ${(ind.secCv * 100).toFixed(0)}% of its own average (median ${ind.secMedian.toFixed(1)}s per move).`,
            'Humans spend very different amounts of time on easy and hard moves. A flat profile is '
            + 'what a relayed move looks like; it is also what a pre-move scramble and a bullet game look like.');
    }
    if (ind.timeVsComplexity != null && enough) {
        // Negative or near-zero is the suspicious direction: no extra time for the hard positions.
        add('effort', band(0.5 - ind.timeVsComplexity / 2, 0.72, 0.62, 0.55),
            `Correlation between how hard a position was and how long it got: ${ind.timeVsComplexity.toFixed(2)}.`,
            'A human thinks longer when the position is sharper, which shows up as a positive number. '
            + 'Around zero means the clock was spent without reference to the board.');
    }
    if (ind.fastTop1 != null && ind.fastN >= 4 && enough) {
        add('fast', band(ind.fastTop1, 0.9, 0.8, 0.65),
            `Of the ${ind.fastN} quickest moves, ${pct(ind.fastTop1)} were the engine's first choice.`,
            'Fast and right together is normal in forced positions and unusual outside them.');
    }
    if (ind.maiaTop1 != null && ind.maiaN >= 8 && enough) {
        add('maia', band(1 - ind.maiaTop1, 0.85, 0.75, 0.6),
            `The human model expected ${pct(ind.maiaTop1)} of these moves as its first choice, ${pct(ind.maiaTop3)} within its top three.`,
            'Maia predicts what a human of the chosen rating plays, not what is best. A game the '
            + 'engine recognises and the human model does not is the interesting combination.');
    }
    if (ind.engineNotHuman != null && ind.maiaN >= 8 && enough) {
        add('divergent', band(ind.engineNotHuman / Math.max(1, ind.maiaN), 0.35, 0.25, 0.15),
            `${ind.engineNotHuman} move${ind.engineNotHuman === 1 ? '' : 's'} the engine ranked first and the human model did not rank in its top three.`,
            'The clearest single shape in this whole section: an engine move a player of this rating '
            + 'was not expected to find. Small counts mean very little.');
    }
    if (ind.acpl != null) {
        add('acpl', 'normal',
            `Average centipawn loss ${ind.acpl} (median ${ind.mcpl})`
            + (ind.elo ? `, at a stated rating of ${ind.elo}.` : '.'),
            'Shown for context. It falls with the length of the game and rises with sharp positions, '
            + 'so it compares badly between games.');
    }
    return out;
}

// One overall estimate per player, because "here are eleven numbers, you decide" is not actually
// more honest than a summary -- it just moves the summarising to someone with less information.
//
// It is a WEIGHTED VOTE over the evidence lines, not a probability, and it says so wherever it is
// shown. The weights are the difference between a line that is hard to fake and one that is easy:
// finding the engine's move in sharp positions and diverging from the human model are worth several
// times a raw match rate, which a short game inflates on its own.
const ESTIMATE_WEIGHT = {
    real: 3, sharp: 3, divergent: 3, 'phase-middlegame': 2, maia: 2, streak: 1.5,
    uniform: 1, effort: 1, time: 1, fast: 1, top1: 0.5, 'phase-endgame': 0.5, acpl: 0,
};
const LEVEL_SCORE = {normal: 0, notable: 1, high: 2, strong: 3};

function estimate(evidenceLines, ind) {
    // Too little to say anything at all. A ten-move game has no opinion worth having.
    if (!ind || ind.moves < MIN_MOVES) {
        return {level: 'normal', confidence: 'none', score: 0,
                text: `Only ${ind ? ind.moves : 0} move${ind && ind.moves === 1 ? '' : 's'}. That is too few for any of this to mean anything.`};
    }
    let got = 0, max = 0;
    for (const e of evidenceLines) {
        const w = ESTIMATE_WEIGHT[e.key] ?? 1;
        if (!w) continue;
        got += w * LEVEL_SCORE[e.level];
        max += w * 3;
    }
    const score = max > 0 ? got / max : 0;
    const level = score >= 0.55 ? 'strong' : score >= 0.35 ? 'high' : score >= 0.18 ? 'notable' : 'normal';
    // How much the estimate is worth, which is a different question from what it says. Both are
    // shown: a "strong" reading over 14 moves with no clock is not the same finding as one over 60
    // moves with times and a human model.
    const depth = (ind.moves >= 30 ? 1 : 0) + (ind.secCv != null ? 1 : 0)
        + (ind.maiaN >= 8 ? 1 : 0) + (ind.sharpN >= 6 ? 1 : 0);
    const confidence = depth >= 3 ? 'reasonable' : depth >= 2 ? 'limited' : 'weak';
    const TEXT = {
        normal: 'Nothing here stands out from ordinary play.',
        notable: 'A few numbers sit above the usual range. That describes a lot of good games.',
        high: 'Several numbers sit well above the usual range at once, which is less easily explained.',
        strong: 'Most of the numbers that are hard to reach by playing well are at their top band together.',
    };
    // Names only what is actually missing: the fixed sentences said "no clock times" for a game
    // that had them (audit 3.1.333 REVIEWCORE-2).
    const missing = [];
    if (ind.moves < 30) missing.push('more moves');
    if (ind.secCv == null) missing.push('the clock times');
    if (!(ind.maiaN >= 8)) missing.push('the human model');
    if (!(ind.sharpN >= 6)) missing.push('more sharp positions');
    const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} or ${missing[missing.length - 1]}` : missing[0];
    const why = confidence === 'reasonable'
        ? 'On the fullest picture this page can build from one game -- which is still one game.'
        : `${confidence === 'weak' ? 'On very little.' : 'On a partial picture.'} ${list[0].toUpperCase()}${list.slice(1)} would sharpen it.`;
    return {level, score, confidence, text: `${TEXT[level]} ${why}`};
}

// ---- annotated PGN ------------------------------------------------------------------------------
// The review written back INTO the game, in the notation every chess site already reads: a NAG per
// move for its grade, `[%eval]` in the comment for the score (lichess's own export format, which
// chess.com and ChessBase read too), and the coach sentence when there is one.
//
// NAG MAPPING. PGN's standard glyphs are move-quality marks, and only the marked end of our scale
// has one. Best/Excellent/Good/Book/Forced are the unremarkable middle and get NO glyph -- an `!`
// on every engine move would drown the ones that earned it, and lichess marks nothing there either.
//   brilliant  -> $3 !!      great     -> $1 !
//   inaccuracy -> $6 ?!      mistake   -> $2 ?      miss -> $2 ?      blunder -> $4 ??
// Miss is `?`: it is a WON position let go (see classify), which is a mistake in size or worse, but
// it is not the one-move collapse `??` means. $5 !? ("interesting") is deliberately unused: nothing
// we measure says "speculative", and a glyph we cannot justify is noise in someone else's file.
const NAG_FOR_CLASS = {brilliant: 3, great: 1, inaccuracy: 6, mistake: 2, miss: 2, blunder: 4};

// White-positive cp -> the `[%eval]` operand: pawns to two decimals, or `#N` / `#-N` for a mate.
// Mate-in-0 (the mated position itself) has no operand anyone writes, so it returns null.
function pgnEval(cp) {
    if (cp == null || !Number.isFinite(cp)) return null;
    if (isMateScore(cp)) {
        const n = MATE_CP - Math.abs(cp);
        return n > 0 ? (cp > 0 ? '#' : '#-') + n : null;
    }
    return (cp / 100).toFixed(2);
}

function pgnClock(sec) {
    // Rounded to the tenth BEFORE it is split: rounding only the seconds wrote 59.96 s as
    // "0:00:60.0", which is not h:mm:ss (audit 3.1.331 REVIEWCORE-4).
    const t = Math.round(sec * 10) / 10;
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = (t % 60).toFixed(1);
    return `${h}:${String(m).padStart(2, '0')}:${s.padStart(4, '0')}`;
}

// Move number and colour of ply `i` (0-based) of a game that starts at `fen`. Numbering comes from
// the start FEN: a set-up position can start on move 30, with black to move. The export, the review's
// move list and labels, and the analysis page's PGN all number through this one function.
function plyMove(fen, i) {
    const f = String(fen || '').split(' ');
    const k = i + (f[1] === 'b' ? 1 : 0);          // plies since white's move of the first number
    return {num: (parseInt(f[5], 10) || 1) + Math.floor(k / 2), white: k % 2 === 0};
}

// A PGN tag pair. `"` and `\` inside a value are escaped, or the tag ends early on a quote.
function pgnTag(k, v) {
    return `[${k} "${String(v ?? '').replace(/[\\"]/g, c => '\\' + c)}"]`;
}

// {tags, result, startFen, moves: [{san, klass, cp (white-positive, AFTER the move), clk, commentary}]}
// -> one PGN game. Comment text cannot hold `}` (it ends the comment), so braces become parentheses.
function annotatedPgn(game) {
    const tags = {...(game.tags || {})};
    const result = game.result || tags.Result || '*';
    tags.Result = result;
    const tagText = Object.entries(tags).map(([k, v]) => pgnTag(k, v)).join('\n');
    const fen = game.startFen || tags.FEN || '';
    const out = [];
    let needNum = true;
    for (const [i, m] of (game.moves || []).entries()) {
        const {num, white} = plyMove(fen, i);
        if (white) out.push(`${num}.`);
        else if (needNum) out.push(`${num}...`);
        out.push(m.san);
        const nag = NAG_FOR_CLASS[m.klass];
        if (nag) out.push('$' + nag);
        const bits = [];
        const ev = pgnEval(m.cp);
        if (ev) bits.push(`[%eval ${ev}]`);
        if (m.clk != null && Number.isFinite(m.clk)) bits.push(`[%clk ${pgnClock(m.clk)}]`);
        const say = String(m.commentary || '').replace(/[{]/g, '(').replace(/[}]/g, ')').replace(/\s+/g, ' ').trim();
        // The sentence goes in word by word so the wrap below can break inside the comment, which
        // PGN allows; as one token a coach sentence made lines of 150 columns (audit 3.1.335
        // REVIEWCORE-2). [%eval] and [%clk] stay whole: readers match them as one bracket.
        if (say) bits.push(...say.split(' '));
        needNum = !!bits.length;          // after a comment, black's move carries its own number again
        if (bits.length) out.push('{', ...bits, '}');
    }
    out.push(result);
    // Lines under 80 columns (79 at most), the export format's limit (PGN standard 8.2.3); a token is
    // never split. It wrote lines of exactly 80 (audit 3.1.333 REVIEWCORE-7). A comment word starting
    // with '%' never opens a line: a '%' in column 1 makes the whole line an escape line that readers
    // skip (PGN standard 6), so that one line may run long instead.
    const lines = [];
    let line = '';
    for (const tok of out) {
        if (line && line.length + 1 + tok.length > 79 && tok[0] !== '%') { lines.push(line); line = tok; }
        else line = line ? `${line} ${tok}` : tok;
    }
    if (line) lines.push(line);
    return `${tagText}\n\n${lines.join('\n')}\n`;
}

// ---- lichess ------------------------------------------------------------------------------------
// The two ways into lichess, as the REQUESTS they are, so the page and the test agree on exactly what
// leaves the machine (lichess API spec, lichess-org/api):
//   POST /api/import                       anonymous; form field `pgn`; answers {id, url}. 100/hour.
//   POST /api/study/{id}/import-pgn        needs a token with `study:write`; fields `pgn`, `name`
//                                          (1-100 chars); answers {chapters: [{id, name}], error}.
// The anonymous import carries NO token even when one is set: it does not need one, and a request
// that does not carry the token cannot leak it.
const LICHESS = 'https://lichess.org';

// A study URL (lichess.org/study/AbCd1234 or .../AbCd1234/chapterId) or the bare 8-character id.
function lichessStudyId(text) {
    const s = String(text || '').trim();
    const m = /lichess\.org\/study\/([A-Za-z0-9]{8})(?:[/?#]|$)/.exec(s) || /^([A-Za-z0-9]{8})$/.exec(s);
    return m ? m[1] : null;
}

function lichessRequest(kind, pgn, opts = {}) {
    const body = new URLSearchParams({pgn});
    if (kind === 'import') {
        return {url: `${LICHESS}/api/import`,
                init: {method: 'POST', headers: {Accept: 'application/json'}, body}};
    }
    if (kind === 'study') {
        if (opts.name) body.set('name', String(opts.name).slice(0, 100));
        return {url: `${LICHESS}/api/study/${opts.studyId}/import-pgn`,
                init: {method: 'POST', body,
                       headers: {Accept: 'application/json', Authorization: `Bearer ${opts.token}`}}};
    }
    throw new Error('unknown lichess request ' + kind);
}

// Where to send the user after a success. Only a lichess.org address is ever opened: the link comes
// out of a network answer, and a tab this page opens should not be steerable by one.
function lichessResultUrl(kind, body, studyId) {
    if (kind === 'study') {
        const ch = body?.chapters?.[0]?.id;
        return /^[A-Za-z0-9]{8}$/.test(studyId || '')
            ? `${LICHESS}/study/${studyId}` + (/^[A-Za-z0-9]{8}$/.test(ch || '') ? `/${ch}` : '') : null;
    }
    const url = String(body?.url || '');
    return url.startsWith(LICHESS + '/') ? url : null;
}

// A failed answer -> the registry code (src/i18n/i18n.js) of the sentence that tells the user what to
// change, which the page translates. lichess answers a token that lacks the scope with 403, an
// unknown/expired token with 401, and a study that is not yours (or does not exist) with 404 -- the
// last two read the same from outside, so the text for 404 names both.
function lichessFailure(status, kind, body) {
    if (status === 429) return {code: 'MPH-R05'};
    if (kind === 'study') {
        if (status === 401) return {code: 'MPH-R06'};
        if (status === 403) return {code: 'MPH-R07'};
        if (status === 404) return {code: 'MPH-R08'};
    }
    const said = body && (body.error || body.message);
    return {code: 'MPH-R09', vars: {detail: `${status}${said ? ': ' + (typeof said === 'string' ? said : JSON.stringify(said)) : ''}`}};
}

// ---- UCI line reading ---------------------------------------------------------------------------
// `info depth 20 seldepth 27 multipv 1 score cp 34 nodes ... pv e2e4 e7e5`
function parseInfo(line) {
    if (!/^info /.test(line)) return null;
    const out = {};
    const num = (k) => { const m = new RegExp(`\\b${k} (-?\\d+)`).exec(line); return m ? +m[1] : null; };
    out.depth = num('depth');
    out.multipv = num('multipv') ?? 1;
    out.nodes = num('nodes');
    out.nps = num('nps');
    const cp = /\bscore cp (-?\d+)/.exec(line);
    const mate = /\bscore mate (-?\d+)/.exec(line);
    if (cp) out.score = +cp[1];
    if (mate) out.mate = +mate[1];
    const pv = /\bpv (.+)$/.exec(line);
    out.pv = pv ? pv[1].trim().split(/\s+/) : [];
    // A `lowerbound`/`upperbound` score is a partial result of an aspiration re-search: the real
    // score is only known to be beyond it. Reading one as a score makes an eval graph jump.
    out.bound = /\b(lowerbound|upperbound)\b/.test(line);
    // `wdl W D L` in permille, side-to-move relative, when UCI_ShowWDL is on. Kept raw here; the
    // caller decides whose side it is looking from.
    const wdl = /\bwdl (\d+) (\d+) (\d+)/.exec(line);
    if (wdl) out.wdl = [+wdl[1], +wdl[2], +wdl[3]];
    // `maiaprob N` in ten-thousandths: how likely a human of the chosen rating is to play THIS move.
    // Only the human models emit it -- a search engine has no such number -- and it is the real
    // output of the net rather than something derived from the move's rank.
    const prob = /\bmaiaprob (\d+)/.exec(line);
    if (prob) out.prob = +prob[1] / 10000;
    if (out.depth == null || (!cp && !mate) || !out.pv.length) return null;
    return out;
}

// ---- crazyhouse promoted pieces ---------------------------------------------------------------
// Fairy-Stockfish (and lichess) write a promoted piece with a "~" after its letter (Q~). This
// chess.js reads the "~" as a placement character and shifts the rest of the rank, and keeps no
// promoted flag of its own, so the pages track promoted SQUARES themselves: liftPromoted takes the
// marks off a loaded FEN (pockets in brackets may follow the placement), markPromoted writes them
// back onto the placement the engine is sent. Without the mark Fairy takes a promoted queen for a
// real one and pockets it as a queen when captured, not the pawn it was (measured on
// Fairy-Stockfish 14.0.1: [Nnp] with the mark, [Nqn] without). Analysis and Game Review both call
// these, so the two pages cannot drift apart again (audit 3.1.330 REVIEWB-1).
function liftPromoted(fen) {
    const placement = /^\S+/.exec(fen)?.[0] || '';
    if (!placement.includes('~')) return {promoted: [], fen};
    const promoted = [];
    placement.replace(/\[[a-zA-Z]*\]$/, '').split('/').forEach((row, r) => {
        let file = 0;
        for (const ch of row) {
            if (/\d/.test(ch)) file += +ch;
            else if (ch === '~') promoted.push('abcdefgh'[file - 1] + (8 - r));
            else file++;
        }
    });
    return {promoted, fen: fen.replace(placement, placement.replace(/~/g, ''))};
}
function markPromoted(placement, squares) {
    if (!squares || !squares.length) return placement;
    return placement.split('/').map((row, r) => {
        let file = 0, out = '';
        for (const ch of row) {
            if (/\d/.test(ch)) { file += +ch; out += ch; continue; }
            out += ch + (squares.includes('abcdefgh'[file] + (8 - r)) ? '~' : '');
            file++;
        }
        return out;
    }).join('/');
}

// THE MOVE THAT LEFT THEORY: the first move after the last position the opening table names
// (lookupOpening's `plies`, a position index, so the move played from it is moves[plies]). null when
// no position was named or the game ended in book.
function bookExit(moves, book) {
    if (!book || !book.name || !(book.plies > 0)) return null;
    return moves.find(m => m.ply === book.plies) || null;
}

// ---- key moments and mistake stops -------------------------------------------------------------
// Every graded move's swing in WHITE's win% (what the eval graph draws), so "crossed 50" means what
// it says on the graph and a swing is the same size whichever side moved.
function whiteSwings(moves) {
    return moves.filter(m => m.winBefore != null && m.winAfter != null).map(m => {
        const wBefore = m.color === 'w' ? m.winBefore : 100 - m.winBefore;
        const wAfter = m.color === 'w' ? m.winAfter : 100 - m.winAfter;
        return {m, ply: m.ply, wBefore, wAfter, swing: Math.abs(wBefore - wAfter),
                crossed: (wBefore - 50) * (wAfter - 50) < 0};
    });
}

// THE MOMENT THE GAME TURNED: the biggest swing that moved the advantage across 50%, because "it
// was equal and then it was lost" is what "turned" means; when nothing crossed, the biggest swing
// stands in. Below a 15-point swing a quiet game has no turning point.
const TURN_MIN = 15;
function turningPoint(swings) {
    const big = swings.filter(x => x.swing >= TURN_MIN);
    const crossers = big.filter(x => x.crossed);
    return (crossers.length ? crossers : big).slice().sort((a, b) => b.swing - a.swing)[0] || null;
}

// THE KEY MOMENTS: the n biggest swings, either player, in game order, the turning point always
// among them and flagged. KEY_MIN = 10 is the Mistake band's floor: a smaller swing did not change
// what the game was about.
const KEY_MIN = 10;
function keyMoments(moves, n = 5) {
    const swings = whiteSwings(moves);
    const turn = turningPoint(swings);
    const top = swings.filter(x => x.swing >= KEY_MIN).sort((a, b) => b.swing - a.swing).slice(0, n);
    if (turn && !top.includes(turn)) top.splice(Math.max(0, top.length - (top.length >= n ? 1 : 0)), 1, turn);
    return top.sort((a, b) => a.ply - b.ply).map(x => ({...x, turning: x === turn}));
}

// The moves the previous / next buttons stop at: an Inaccuracy or worse (a Miss counts), by one side
// when the page knows whose game this is, else both.
const STOP_CLASSES = ['inaccuracy', 'mistake', 'blunder', 'miss'];
function mistakeStops(moves, side) {
    return moves.filter(m => STOP_CLASSES.includes(m.klass) && (!side || m.color === side)).map(m => m.ply);
}

// The board position to jump to from `cursor` (a position index: the move shown is ply cursor - 1),
// dir +1 or -1. A stop is shown AFTER its move, where its badge is, so stop ply p lives at p + 1.
// null when there is none that way.
function stepToStop(stops, cursor, dir) {
    const at = stops.map(p => p + 1);
    if (dir > 0) return at.find(x => x > cursor) ?? null;
    return at.filter(x => x < cursor).pop() ?? null;
}

// Whose game this is, when the page knows: the username games were fetched for, matched against the
// PGN's player tags (case-insensitive, as both sites treat names). null = both sides.
function reviewSide(tags, user) {
    const u = String(user || '').trim().toLowerCase();
    if (!u || !tags) return null;
    if (String(tags.White || '').toLowerCase() === u) return 'w';
    if (String(tags.Black || '').toLowerCase() === u) return 'b';
    return null;
}

// RETRY A MISTAKE: the moves worth replaying, and how an attempt from the position before one is
// graded. Same classifier and the same win% curve as the game's own moves, so an attempt and the
// move it replaces are judged on one scale. `lines` are the stored lines of the position before the
// move (white-relative cp); an attempt that is one of them is graded off its own line, anything else
// off `afterCp`, the eval of the position after it (a short search the page runs, or the game's own
// next position when the attempt IS the game move). null = not gradable.
// The rating the grades scale by: the PGN's WhiteElo/BlackElo for the side that moved
// (classify-core.js, RATING_SCALED), null when absent.
function moverRating(tags, color) {
    const r = Number(tags?.[color === 'w' ? 'WhiteElo' : 'BlackElo']);
    return r > 0 ? r : null;
}

// The win% the opponent's previous move gave away (0 when there is none or it was not graded), for Miss
// (classify-core.js, MISS_ON_OPPONENT_ERROR). Moves are found by ply, so a game from a FEN works too.
function prevLoss(moves, ply) {
    const p = moves.find(x => x.ply === ply - 1);
    return p && p.winBefore != null && p.winAfter != null ? Math.max(0, p.winBefore - p.winAfter) : 0;
}

const RETRY_CLASSES = ['mistake', 'blunder', 'miss'];
function gradeAttempt({lines, color, uci, afterCp = null, sacrifice = false, isRecapture = false, rating = null, prevLost}) {
    if (!lines || !lines.length || lines[0].cp == null) return null;
    const sign = color === 'w' ? 1 : -1;
    const idx = lines.findIndex(l => l.pv?.[0] === uci);
    const cp = idx >= 0 ? lines[idx].cp : afterCp;
    if (cp == null || !Number.isFinite(cp)) return null;
    const winBefore = winPercent(lines[0].cp * sign), winAfter = winPercent(cp * sign);
    const secondWin = lines.length > 1 ? winPercent(lines[1].cp * sign) : null;
    const rank = idx >= 0 ? idx + 1 : null;
    const klass = classify({winBefore, winAfter, rank, onlyMove: false, isBook: false, secondWin,
                            sacrifice, isRecapture, rating, prevLost});
    return {klass, rank, cp, winBefore, winAfter, lost: Math.max(0, winBefore - winAfter), best: lines[0].pv?.[0] || null};
}

// What the page and the test ladder actually call. parseGame/splitGames/parseTags/stripVariations
// and the three statistics helpers stay internal: they are steps of the functions below, and an
// export with no caller is surface that has to keep working for nobody.
root.MephistoReviewCore = {
    parsePgn, clockToSeconds, formatDate, gamePhases, phaseOf, LEVELS,
    toWhiteCp, isMateScore, winPercent, moveAccuracy, classify, lossScale, sacrificesMaterial, onlyLegalMove, CLASS_ORDER, MATE_CP,
    accuracyFor, phaseAccuracy, indicators, evidence, estimate, parseInfo, clamp,
    whiteSwings, turningPoint, keyMoments, mistakeStops, stepToStop, reviewSide, bookExit, STOP_CLASSES,
    RETRY_CLASSES, gradeAttempt, moverRating, prevLoss,
    NAG_FOR_CLASS, annotatedPgn, plyMove, lichessStudyId, lichessRequest, lichessResultUrl, lichessFailure,
    liftPromoted, markPromoted,
};

})(typeof self !== 'undefined' ? self : globalThis);
