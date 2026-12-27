// Game Review: the parts with no DOM, so node can run every rule (PGN, eval bookkeeping, accuracy,
// the fair-play indicators). Plain script assigning to `self`, like chess.js.
(function (root) {
'use strict';

// ---- PGN: what chess.com and lichess export. Variations are SKIPPED: a review is of the game played.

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

// Games split on a tag block that FOLLOWS movetext: a blank line inside a game is legal.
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
    games.push(cur.join('\n'));
    return games.filter(g => g.trim());
}

// Strip variations; a `)` at depth 0 is malformed and dropped.
function stripVariations(movetext) {
    let out = '', depth = 0;
    for (const ch of movetext) {
        if (ch === '(') { depth++; continue; }
        if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
        if (!depth) out += ch;
    }
    return out;
}

// One game -> a LIST: tagless games pasted back to back have no tag line to split on, so a move after
// a result token starts the next game instead of merging two into one never played.
function parseGame(text) {
    const firstMove = text.search(/^\s*(?!\[)\S/m);
    const tagBlock = firstMove < 0 ? text : text.slice(0, firstMove);
    const tags = parseTags(tagBlock);
    let movetext = firstMove < 0 ? '' : text.slice(firstMove);

    // comments out BEFORE variations, braces and `;` in one pass: a `(` in a comment is text
    const comments = [];
    movetext = movetext.replace(/\{([^}]*)\}|;[^\n]*/g, (m, body) => {
        if (body === undefined) return ' ';                // rest-of-line comment: dropped
        comments.push(body);
        return ` ${comments.length - 1} `;
    });
    movetext = stripVariations(movetext);
    movetext = movetext.replace(/\$\d+/g, ' ');            // NAGs
    // "1… e5", "½-½" and dashed results, as books and web pages write them, normalised to ASCII
    movetext = movetext.replace(/\u2026/g, '...')
        .replace(/(^|\s)(1[\u2010-\u2015]0|0[\u2010-\u2015]1|\u00bd[-\u2010-\u2015]\u00bd)(?=\s|$)/g,
                 (_, pre, r) => pre + (r[0] === '1' ? '1-0' : r[0] === '0' ? '0-1' : '1/2-1/2'));
    movetext = movetext.replace(/\d+\s*\.(\s*\.\.)?/g, ' ');  // move numbers, incl. black's "12..." and "12. ..."

    const games = [];
    let moves = [];
    let movetextResult = null;
    for (const tok of movetext.split(/\s+/)) {
        if (!tok) continue;
        const cm = /^(\d+)$/.exec(tok);
        if (cm) {
            // a comment belongs to the move before it; one before the first move is dropped
            if (moves.length) applyComment(moves[moves.length - 1], comments[+cm[1]]);
            continue;
        }
        if (/^\d+$/.test(tok)) continue;                   // a move number written without its dot
        if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(tok)) { movetextResult = tok; continue; }
        if (/^\.+$/.test(tok) || /^e\.?p\.?$/i.test(tok)) continue;   // stray dots, an "e.p." suffix
        // an annotation glyph as its own token is not a move; "--" (a null move) is kept
        if (/^(?!-+$)[?!+\-=/±∓⩱⩲∞□]+$/.test(tok)) continue;
        const san = tok.replace(/[?!]+$/, '').replace(/^0-0-0/, 'O-O-O').replace(/^0-0/, 'O-O');
        if (movetextResult && moves.length) {              // the game ended: this move opens the next
            games.push({moves, result: movetextResult});
            moves = []; movetextResult = null;
        }
        moves.push({san, clk: null, eval: null, comment: ''});
    }
    games.push({moves, result: movetextResult});
    return games.map((g, i) => i ? {tags: {}, startFen: null, result: g.result || '*', moves: g.moves} : {
        tags,
        startFen: tags.FEN || null,
        result: tags.Result || g.result || '*',
        moves: g.moves,
    });
}

function applyComment(move, body) {
    // [%clk] is the clock LEFT after the move; [%emt] is the time SPENT on it
    const clk = /\[%clk\s+([0-9:.]+)]/.exec(body);
    if (clk) move.clk = clockToSeconds(clk[1]);
    const emt = /\[%emt\s+([0-9:.]+)]/.exec(body);
    if (emt) move.emt = clockToSeconds(emt[1]);
    const ev = /\[%eval\s+(#?-?[\d.]+)]/.exec(body);
    if (ev) move.eval = ev[1];
    const depth = /\[%depth\s+(\d+)]/.exec(body);   // ours (game-grades.js game_log_comment); lichess writes none
    if (depth) move.evalDepth = +depth[1];
    const text = body.replace(/\[%[^\]]*]/g, '').trim();
    if (text) move.comment = (move.comment ? move.comment + ' ' : '') + text;
}

function parsePgn(text) {
    return splitGames(text).flatMap(parseGame).filter(g => g.moves.length);
}

// parsePgn(text)[0] without reading the games after it (5,000 games: 1.7 s a parse, of a file dropped for one)
function firstGame(text) {
    for (const one of splitGames(text)) {
        const game = parseGame(one).find(g => g.moves.length);
        if (game) return game;
    }
}

// PGN YYYY.MM.DD (with `??` for unknown parts) -> DD.MM.YYYY, with whatever is known
function formatDate(pgnDate) {
    const m = /^(\d{4}|\?{4})[.\-](\d{2}|\?{2})[.\-](\d{2}|\?{2})/.exec(String(pgnDate || '').trim());
    if (!m) return String(pgnDate || '');
    const [, y, mo, d] = m;
    const known = (x) => !/\?/.test(x);
    if (known(d) && known(mo) && known(y)) return `${d}.${mo}.${y}`;
    if (known(mo) && known(y)) return `${mo}.${y}`;
    return known(y) ? y : '';
}

// ---- game phases: lichess's Divider (scalachess Divider.scala), read straight off the FEN.
//   midgame = first position with majorsAndMinors <= 10 OR backrankSparse OR mixedness > 150
//   endgame = first position with majorsAndMinors <= 6 (only once a midgame exists)
const PHASE_MIXEDNESS_THRESHOLD = 150;
const PHASE_MIDGAME_PIECES = 10;
const PHASE_ENDGAME_PIECES = 6;

// score(y, white, black) from Divider.scala, one entry per case of its match: `white,black` are the
// region's piece counts, y its rank index 1..7; every other mix scores 0
const PHASE_REGION_SCORE = {
    '0,1': (y) => 1 + y,
    '0,2': (y) => y < 6 ? 2 + (6 - y) : 0,
    '0,3': (y) => y < 7 ? 3 + (7 - y) : 0,
    '0,4': (y) => y < 7 ? 3 + (7 - y) : 0,
    '1,0': (y) => 1 + (8 - y),
    '1,1': (y) => 5 + Math.abs(4 - y),
    '1,2': (y) => 4 + (7 - y),
    '1,3': (y) => 5 + (7 - y),
    '2,0': (y) => y > 2 ? 2 + (y - 2) : 0,
    '2,1': (y) => 4 + (y - 1),
    '2,2': () => 7,
    '3,0': (y) => y > 1 ? 3 + (y - 1) : 0,
    '3,1': (y) => 5 + (y - 1),
    '4,0': (y) => y > 1 ? 3 + (y - 1) : 0,
};
function phaseRegionScore(y, white, black) { return PHASE_REGION_SCORE[`${white},${black}`]?.(y) ?? 0; }

// the placement alone: crazyhouse adds its pocket and marks promoted pieces ("Q~")
const placementOf = (fen) => String(fen || '').split(' ')[0].replace(/\[.*$|~/g, '');

function fenGrid(fen) {
    const grid = Array.from({length: 8}, () => new Array(8).fill(null));
    const rows = placementOf(fen).split('/');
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
    // every letter but kings and pawns
    const majorsMinors = (placementOf(fen).match(/[a-jl-oq-z]/gi) || []).length;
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

// {mid, end} as position indices, either possibly null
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

function phaseOf(ply, phases) {
    if (phases.end != null && ply >= phases.end) return 'endgame';
    if (phases.mid != null && ply >= phases.mid) return 'middlegame';
    return 'opening';
}

// ---- eval bookkeeping. Scores are WHITE-POSITIVE cp unless said otherwise. The classifier lives
// in classify-core.js, shared with the panel.
const {winPercent, moveAccuracy, classify, lossScale, sacrificesMaterial, threatsOf, onlyLegalMove, CLASS_ORDER, isMateScore, MATE_CP, clamp} = root.MephistoClassify;

// a UCI score -> white-positive cp; `turn` is whose move it was
function toWhiteCp(score, mate, turn) {
    const stm = mate != null ? (mate > 0 ? 1 : -1) * (MATE_CP - Math.abs(mate)) : score;
    return turn === 'w' ? stm : -stm;
}

// ---- per-game statistics
function mean(xs) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; }

function median(xs) {
    if (!xs.length) return 0;
    const s = xs.slice().sort((a, b) => a - b);
    const i = s.length >> 1;
    return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
}

// Sample standard deviation, or the population one when `population` is set (lila's game accuracy).
function stdev(xs, population = false) {
    if (xs.length < 2) return 0;
    const m = mean(xs);
    return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - (population ? 0 : 1)));
}

// GAME ACCURACY IS LICHESS'S (lila gameAccuracy): volatility-weighted mean and harmonic mean, averaged.
// lila's details: win% from cp CEILED at +-1000; a TRAILING window of clamp(floor(moves/10), 2, 8)
// positions of white's win%; the POPULATION stdev clamped to 0.5..12. The old centred window read
// 2.54 points above lichess on 32 games (64 scores, max gap 8.4); this one reads mean |gap| 0.25,
// max 0.5 (24.11.2026). Not chess.com's number: rv_ee_run gives that one exactly.
const LILA_CP_CEILING = 1000;
function lilaWin(cp) { return winPercent(clamp(cp, -LILA_CP_CEILING, LILA_CP_CEILING)); }
// {m, acc, weight} per scored move of `color`, for game and per-phase accuracy
function accuracyParts(moves, color) {
    const n = moves.length;
    const has = (m) => Number.isFinite(m.evalBefore) && Number.isFinite(m.evalAfter);
    const whiteOf = (m, mover) => m.color === 'w' ? mover : 100 - mover;
    const winOf = (m, cp, win) => Number.isFinite(cp) ? whiteOf(m, lilaWin(cp))
        : win == null ? NaN : whiteOf(m, win);
    const wins = moves.map(m => winOf(m, m.evalBefore, m.winBefore));
    const last = moves[n - 1];
    wins.push(last ? winOf(last, last.evalAfter, last.winAfter) : NaN);
    const ws = clamp(Math.floor(n / 10), 2, 8);
    const parts = [];
    moves.forEach((m, i) => {
        if (m.color !== color) return;
        const acc = has(m) ? moveAccuracy(lilaWin(m.evalBefore), lilaWin(m.evalAfter)) : m.acc;
        if (acc == null) return;
        // analysed positions only: one without a score made the stdev, and the game accuracy, NaN
        const start = i < ws - 2 ? 0 : i - ws + 2;
        const win = wins.slice(start, start + ws).filter(Number.isFinite);
        parts.push({m, acc, weight: clamp(stdev(win, true), 0.5, 12)});
    });
    return parts;
}

function accuracyOf(parts) {
    if (!parts.length) return null;
    const total = parts.reduce((a, p) => a + p.weight, 0);
    const weighted = parts.reduce((a, p) => a + p.acc * p.weight, 0) / (total || 1);
    const harmonic = parts.length / parts.reduce((a, p) => a + 1 / Math.max(p.acc, 1), 0);
    const out = (weighted + harmonic) / 2;
    return Number.isFinite(out) ? clamp(out, 0, 100) : null;
}

function accuracyFor(moves, color) { return accuracyOf(accuracyParts(moves, color)); }

// Accuracy per phase: each move keeps the weight its window had in the whole game, else every phase
// starts calm. A move belongs to the phase it was played from; no scored move -> null.
function phaseAccuracy(moves, color, phases) {
    const parts = accuracyParts(moves, color);
    const out = {};
    for (const ph of ['opening', 'middlegame', 'endgame']) {
        const mine = parts.filter(p => phaseOf(p.m.ply, phases || {}) === ph);
        out[ph] = {acc: accuracyOf(mine), n: mine.length};
    }
    return out;
}

// The measurements an "engine-assisted?" question rests on: counts and rates, nothing decides. Book
// and forced moves are left out of the match numbers, and small samples get no number.
function indicators(moves, color, multipv, phases, tags) {
    const mine = moves.filter(m => m.color === color);
    // every move the engine had an opinion on: a move outside its top N is not its first choice
    // `sparse`: a review from the PGN's evaluations searched its bad moves only, so no match rate stands on it
    const rated = mine.filter(m => m.best != null && !m.sparse);
    // where being right is a CHOICE: no book, forced, recapture, repetition, or decided (90/10)
    // position. Left in, a Berlin draw by repetition read High.
    const real = rated.filter(m => !m.isBook && !m.onlyMove && !m.isRecapture && !m.isRepeat
                                   && !(m.winBefore >= 90 || m.winBefore <= 10));
    const sharp = real.filter(m => m.complexity != null && m.complexity >= 100);
    const timed = mine.filter(m => Number.isFinite(m.seconds));
    const gapped = timed.filter(m => m.complexityWin != null && !m.sparse);
    const secs = timed.map(m => m.seconds);
    const fastCut = secs.length ? Math.max(1, median(secs) / 3) : 0;
    // the cut comes from every timed move, but only real choices count: a premoved opening is fast
    // and the engine's choice by construction
    const fast = real.filter(m => Number.isFinite(m.seconds) && m.seconds <= fastCut);
    const maia = mine.filter(m => m.maiaRank != null);
    const cpls = mine.filter(m => m.cpLoss != null).map(m => m.cpLoss);
    const accs = mine.filter(m => m.acc != null).map(m => m.acc);
    const rate = (list, pred) => list.length ? list.filter(pred).length / list.length : null;
    const isTop = (m) => m.rank === 1;

    let streak = 0, run = 0;
    for (const m of real) { run = isTop(m) ? run + 1 : 0; if (run > streak) streak = run; }

    // the middlegame is where the question lives: the opening is memory, the endgame technique
    const byPhase = {};
    if (phases) {
        for (const key of ['opening', 'middlegame', 'endgame']) {
            const set = real.filter(m => phaseOf(m.ply, phases) === key);
            byPhase[key] = {n: set.length, top1: rate(set, isTop)};
        }
    }

    const eloTag = color === 'w' ? tags?.WhiteElo : tags?.BlackElo;
    const elo = /^\d{3,4}$/.test(String(eloTag || '').trim()) ? +eloTag : null;

    return {
        moves: mine.length,
        rated: rated.length,   // of those, the ones the engine searched: every match rate is over these
        acpl: cpls.length ? Math.round(mean(cpls)) : null,
        // the median too: one blunder moves the mean a long way
        mcpl: cpls.length ? Math.round(median(cpls)) : null,
        elo,
        top1: rate(rated, isTop),
        // top 3 needs at least three lines asked for
        top3: (rated.length && multipv >= 3) ? rate(rated, m => m.rank != null && m.rank <= 3) : null,
        realN: real.length,
        realTop1: rate(real, isTop),
        sharpN: sharp.length,
        sharpTop1: rate(sharp, isTop),
        streak,
        byPhase,
        // an engine is uniform; a low spread over a long game is its own kind of odd
        accMean: accs.length ? mean(accs) : null,
        accStdev: accs.length > 6 ? stdev(accs) : null,
        secMean: secs.length ? mean(secs) : null,
        secMedian: secs.length ? median(secs) : null,
        // coefficient of variation, comparable between bullet and classical
        secCv: secs.length > 2 && mean(secs) > 0 ? stdev(secs) / mean(secs) : null,
        fastN: fast.length,
        fastTop1: rate(fast, isTop),
        // over the win% gap, not cp: one mate score made the cp gap ~99,500 and decided the sign
        timeVsComplexity: correlation(gapped.map(m => m.complexityWin), gapped.map(m => m.seconds)),
        maiaN: maia.length,
        maiaTop1: rate(maia, m => m.maiaRank === 1),
        maiaTop3: rate(maia, m => m.maiaRank <= 3),
        engineNotHuman: maia.length && !maia.some(m => m.sparse)
            ? maia.filter(m => m.rank === 1 && m.maiaRank > 3 && !m.isBook && !m.onlyMove).length
            : null,
    };
}

// Pearson's r, or null under 6 points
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

// The four levels, named once: the page prints its key from this list.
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

function band(value, strong, high, notable) {
    if (value == null) return 'normal';
    if (value >= strong) return 'strong';
    if (value >= high) return 'high';
    if (value >= notable) return 'notable';
    return 'normal';
}

// Evidence lines: what was measured and what it is worth. Deliberately NOT a score.
const MIN_MOVES = 12;
function evidence(ind) {
    const out = [];
    const pct = (x) => (x * 100).toFixed(0) + '%';
    const add = (key, level, text, note) => out.push({key, level, text, note});
    // every banded line needs the estimate's sample: its own floors (4-8) let an 8-11 move side read
    // Strong. acpl has no band and stays.
    const enough = ind.moves >= MIN_MOVES;
    // ...and every match rate needs it of the moves the engine searched
    const rated = ind.rated ?? ind.moves, matched = enough && rated >= MIN_MOVES;

    if (ind.realTop1 != null && ind.realN >= 8 && matched) {
        add('real', band(ind.realTop1, 0.9, 0.8, 0.65),
            `Played the engine's first choice on ${pct(ind.realTop1)} of ${ind.realN} moves that were a real choice.`,
            'Book moves, forced moves and recaptures are excluded, which is what makes this different '
            + 'from the raw match rate. Strong club players land around 45-60% here; grandmasters 60-70%.');
    }
    if (ind.top1 != null && matched) {
        add('top1', band(ind.top1, 0.92, 0.85, 0.75),
            `Raw match rate ${pct(ind.top1)} over all ${rated} moves`
            + (ind.top3 != null ? `, and ${pct(ind.top3)} in the engine's top three.` : '.'),
            'Shown for completeness. It counts openings and forced sequences, so it flatters everyone '
            + 'and flatters short games most.');
    }
    if (ind.sharpTop1 != null && ind.sharpN >= 4 && matched) {
        add('sharp', band(ind.sharpTop1, 0.85, 0.7, 0.55),
            `Found the engine's move in ${pct(ind.sharpTop1)} of ${ind.sharpN} positions where it was at least a pawn better than the second-best.`,
            'This is the number that separates a strong player from a strong engine: these are the '
            + 'positions where a human is expected to slip.');
    }
    if (ind.streak >= 6 && matched) {
        add('streak', band(ind.streak, 18, 12, 8),
            `A run of ${ind.streak} consecutive engine-first-choice moves, out of book and out of forced lines.`,
            'Long unbroken runs happen in one-sided or forcing positions. They are still the shape '
            + 'assistance leaves.');
    }
    for (const key of ['middlegame', 'endgame']) {
        const p = ind.byPhase?.[key];
        if (!matched || !p || p.n < 8 || p.top1 == null) continue;
        add(`phase-${key}`, band(p.top1, 0.88, 0.78, 0.65),
            `${key === 'middlegame' ? 'Middlegame' : 'Endgame'} match rate ${pct(p.top1)} over ${p.n} moves.`,
            key === 'middlegame'
                ? 'The middlegame is where this question lives: the opening is memory and the endgame is technique.'
                : 'Endgames are technique and tablebase-like knowledge, so a high rate here is much weaker evidence.');
    }
    if (ind.accStdev != null && enough) {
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
        // negative or near zero is the suspicious direction
        add('effort', band(0.5 - ind.timeVsComplexity / 2, 0.72, 0.62, 0.55),
            // rounded first, then `|| 0`: an r in (-0.005, 0) printed "-0.00"
            `Correlation between how hard a position was and how long it got: ${(Math.round(ind.timeVsComplexity * 100) / 100 || 0).toFixed(2)}.`,
            'A human thinks longer when the position is sharper, which shows up as a positive number. '
            + 'Around zero means the clock was spent without reference to the board.');
    }
    if (ind.fastTop1 != null && ind.fastN >= 4 && matched) {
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

// One overall estimate per player: a WEIGHTED VOTE over the evidence, not a probability. Lines that
// are hard to fake (sharp positions, diverging from the human model) weigh several times a raw match.
const ESTIMATE_WEIGHT = {
    real: 3, sharp: 3, divergent: 3, 'phase-middlegame': 2, maia: 2, streak: 1.5,
    uniform: 1, effort: 1, time: 1, fast: 1, top1: 0.5, 'phase-endgame': 0.5, acpl: 0,
};
const LEVEL_SCORE = {normal: 0, notable: 1, high: 2, strong: 3};

function estimate(evidenceLines, ind) {
    if (!ind || ind.moves < MIN_MOVES) {
        return {level: 'normal', confidence: 'none', score: 0,
                text: `Only ${ind ? ind.moves : 0} move${ind && ind.moves === 1 ? '' : 's'}. That is too few for any of this to mean anything.`};
    }
    if (ind.rated < MIN_MOVES) {   // scores from the PGN: "nothing stands out" would rest on no match rate at all
        return {level: 'normal', confidence: 'none', score: 0,
                text: `The engine searched only ${ind.rated} of these moves. That is too few for any of this to mean anything.`};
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
    // how much it is worth, separate from what it says
    const depth = (ind.moves >= 30 ? 1 : 0) + (ind.secCv != null ? 1 : 0)
        + (ind.maiaN >= 8 ? 1 : 0) + (ind.sharpN >= 6 ? 1 : 0);
    const confidence = depth >= 3 ? 'reasonable' : depth >= 2 ? 'limited' : 'weak';
    const TEXT = {
        normal: 'Nothing here stands out from ordinary play.',
        notable: 'A few numbers sit above the usual range. That describes a lot of good games.',
        high: 'Several numbers sit well above the usual range at once, which is less easily explained.',
        strong: 'Most of the numbers that are hard to reach by playing well are at their top band together.',
    };
    // names only what is actually missing
    const missing = [];
    if (ind.moves < 30) missing.push('more moves');
    if (ind.secCv == null) missing.push('the clock times');
    if (!(ind.maiaN >= 8)) missing.push('the human model');
    if (!(ind.sharpN >= 6)) missing.push('more sharp positions');
    const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} or ${missing[missing.length - 1]}` : missing[0];
    const why = confidence === 'reasonable'
        ? 'On the fullest picture this page can build from one game, which is still one game.'
        : `${confidence === 'weak' ? 'On very little.' : 'On a partial picture.'} ${list[0].toUpperCase()}${list.slice(1)} would sharpen it.`;
    return {level, score, confidence, text: `${TEXT[level]} ${why}`};
}

// ---- annotated PGN: a NAG per graded move, [%eval] and [%clk] in the comment (lichess's format).
// Only the marked ends of the scale get a glyph; Miss is `?`, not the one-move collapse `??`.
// Tricky is $5, "!?" (speculative), chess.com's own annotation for it.
const NAG_FOR_CLASS = {brilliant: 3, great: 1, inaccuracy: 6, mistake: 2, miss: 2, blunder: 4, tricky: 5};

// white-positive cp -> `[%eval]` operand; mate-in-0 has no operand anyone writes (null)
function pgnEval(cp) {
    if (!Number.isFinite(cp)) return null;
    if (isMateScore(cp)) {
        const n = MATE_CP - Math.abs(cp);
        return n > 0 ? (cp > 0 ? '#' : '#-') + n : null;
    }
    return (cp / 100).toFixed(2);
}

// ---- the evaluations a PGN already carries (our panel, our own export, a game analysed on lichess).
// Each is of the position AFTER its move and White-relative, as pgnEval writes it.
function evalToCp(text) {
    const m = /^(#?)(-?)(\d+(?:\.\d+)?)$/.exec(String(text ?? ''));
    if (!m || (m[1] && !+m[3])) return null;   // "#0" does not say who mated
    const v = m[1] ? MATE_CP - +m[3] : Math.round(+m[3] * 100);
    return m[2] ? -v : v;
}

// The live grading's own limits (game-grades.js CLASSIFY_MIN_DEPTH, CLASSIFY_DEPTH_SLACK): under depth 10 a number
// is noise, and two that lie more than 4 plies apart charge the mover for the engine changing its mind.
const EVAL_MIN_DEPTH = 10, EVAL_DEPTH_SLACK = 4;
// With fewer than this a review from them is a patchwork of two engines: the game gets the normal search.
const EVAL_SHARE = 0.9;
// one {cp, depth} (null = none usable) per move, or null when too few moves carry one
function carriedEvals(moves) {
    const out = moves.map(m => {
        const cp = m.evalDepth != null && m.evalDepth < EVAL_MIN_DEPTH ? null : evalToCp(m.eval);
        return cp == null ? null : {cp, depth: m.evalDepth || null};
    });
    return out.length && out.filter(Boolean).length >= EVAL_SHARE * out.length ? out : null;
}

// Which positions still need the engine once the moves are graded from carried evaluations: both ends of a
// move whose grade is a claim (it was bad, it was brilliant) and of one judged by two unlike depths.
const RECHECK_CLASSES = ['inaccuracy', 'mistake', 'miss', 'blunder', 'tricky', 'brilliant'];
function recheckPlies(moves, positions) {
    const out = new Set();
    for (const m of moves) {
        const a = positions[m.ply], b = positions[m.ply + 1];
        const unlike = a.carried && b.carried && a.depth && b.depth && Math.abs(a.depth - b.depth) > EVAL_DEPTH_SLACK
            && !(isMateScore(a.lines[0].cp) || isMateScore(b.lines[0].cp));
        if (m.isBook || !(unlike || RECHECK_CLASSES.includes(m.klass))) continue;
        if (a.carried) out.add(m.ply);
        if (b.carried) out.add(m.ply + 1);
    }
    return [...out].sort((x, y) => x - y);
}

function pgnClock(sec) {
    // rounded BEFORE the split: 59.96 s must not write "0:00:60.0"
    const t = Math.round(sec * 10) / 10;
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = (t % 60).toFixed(1);
    return `${h}:${String(m).padStart(2, '0')}:${s.padStart(4, '0')}`;
}

// Variants that only Fairy-Stockfish plays: a mainline build reads the pocket or check-counter FEN as standard chess.
const FAIRY_ONLY = ['crazyhouse', '3check', 'kingofthehill', 'antichess', 'atomic', 'horde', 'racingkings'];
// A PGN's [Variant] tag, in lower case -> the rules chess.js knows them by
const PGN_VARIANTS = {
    'standard': 'chess', 'chess960': 'fischerandom', 'fischerandom': 'fischerandom',
    'fischerrandom': 'fischerandom', 'crazyhouse': 'crazyhouse', 'three-check': '3check',
    'threecheck': '3check', 'three check': '3check', 'king of the hill': 'kingofthehill',
    'kingofthehill': 'kingofthehill', 'antichess': 'antichess', 'giveaway': 'antichess',
    'atomic': 'atomic', 'horde': 'horde', 'racing kings': 'racingkings', 'racingkings': 'racingkings',
    // the panel's own Copy PGN writes its config ids; lichess's custom-start games are standard
    'chess': 'chess', '3check': '3check', 'from position': 'chess',
    'trap door': 'trapdoor', 'trapdoor': 'trapdoor', 'trap door chess': 'trapdoor',
};

// how every PGN and move list numbers its moves (here for the pages, which read it from this file)
const {ply_move: plyMove} = self.MephistoParts.chess;

function pgnTag(k, v) {
    return `[${k} "${String(v ?? '').replace(/[\\"]/g, c => '\\' + c)}"]`;
}

// {tags, result, startFen, moves: [{san, klass, cp (white-positive, after), clk, commentary}]} -> PGN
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
        if (Number.isFinite(m.clk)) bits.push(`[%clk ${pgnClock(m.clk)}]`);
        const say = String(m.commentary || '').replace(/[{]/g, '(').replace(/[}]/g, ')').replace(/\s+/g, ' ').trim();
        // word by word so the wrap can break inside the comment; [%eval]/[%clk] stay whole
        if (say) bits.push(...say.split(' '));
        needNum = !!bits.length;          // after a comment, black's move carries its number again
        if (bits.length) out.push('{', ...bits, '}');
    }
    out.push(result);
    // under 80 columns (PGN 8.2.3); a '%' word never opens a line, which would make it an escape line
    const lines = [];
    let line = '';
    for (const tok of out) {
        if (line && line.length + 1 + tok.length > 79 && tok[0] !== '%') { lines.push(line); line = tok; }
        else line = line ? `${line} ${tok}` : tok;
    }
    if (line) lines.push(line);
    return `${tagText}\n\n${lines.join('\n')}\n`;
}

// ---- lichess, as the REQUESTS that leave the machine (lichess-org/api):
//   POST /api/import                anonymous, field `pgn`, answers {id, url}. 100/hour.
//   POST /api/study/{id}/import-pgn token with `study:write`; `pgn`, `name` (1-100 chars).
// The anonymous import never carries the token.
const LICHESS = 'https://lichess.org';

// a study URL or its bare 8-character id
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

// Only a lichess.org address is ever opened: the link comes from a network answer.
function lichessResultUrl(kind, body, studyId) {
    if (kind === 'study') {
        const ch = body?.chapters?.[0]?.id;
        return /^[A-Za-z0-9]{8}$/.test(studyId || '')
            ? `${LICHESS}/study/${studyId}` + (/^[A-Za-z0-9]{8}$/.test(ch || '') ? `/${ch}` : '') : null;
    }
    const url = String(body?.url || '');
    return url.startsWith(LICHESS + '/') ? url : null;
}

// A failed answer -> the i18n registry code of the sentence to show. 401 = bad token, 403 = no scope,
// 404 = not your study or none (indistinguishable from outside).
const STUDY_FAILURE = {401: 'MPH-R06', 403: 'MPH-R07', 404: 'MPH-R08'};
function lichessFailure(status, kind, body) {
    if (status === 429) return {code: 'MPH-R05'};
    if (kind === 'study' && STUDY_FAILURE[status]) return {code: STUDY_FAILURE[status]};
    const said = body && (body.error || body.message);
    return {code: 'MPH-R09', vars: {detail: `${status}${said ? ': ' + (typeof said === 'string' ? said : JSON.stringify(said)) : ''}`}};
}

// ---- UCI line reading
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
    // a bound score is a partial aspiration result: read as a score, the graph jumps
    out.bound = /\b(lowerbound|upperbound)\b/.test(line);
    // `wdl W D L` permille, side-to-move relative
    const wdl = /\bwdl (\d+) (\d+) (\d+)/.exec(line);
    if (wdl) out.wdl = [+wdl[1], +wdl[2], +wdl[3]];
    // `maiaprob N` in ten-thousandths: the human model's own probability for THIS move
    const prob = /\bmaiaprob (\d+)/.exec(line);
    if (prob) out.prob = +prob[1] / 10000;
    if (out.depth == null || (!cp && !mate) || !out.pv.length) return null;
    return out;
}

// ---- crazyhouse promoted pieces. Fairy and lichess write "Q~"; this chess.js would read the "~" as
// placement, so the pages track promoted SQUARES. Without the mark Fairy pockets a captured promoted
// queen as a queen (Fairy-Stockfish 14.0.1: [Nnp] with it, [Nqn] without).
// The pocket as a ninth field ("RNBQKBNR/Nn", also empty) -> the bracket form. chess.js accepts nine
// fields and drops the pocket without a word.
const bracketPocket = (fen) => fen.replace(/^((?:[^/\s]+\/){7}[^/\s[]+)\/([a-zA-Z]*)(?=\s|$)/, '$1[$2]');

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

// WHAT chess.js DOES NOT KEEP, for both pages: crazyhouse's pockets and promoted squares, three-check's checks
// left. A state is {holdings: {w, b} (piece letters), promoted: 'a8,b1', checksLeft: {w, b}}; a node of the
// Analysis tree is one too.
// A FEN with all of it lifted out, so chess.js can read it, and the state it named. Three-check counts come in
// both spellings Fairy reads: "3+3" after the en-passant square = checks still NEEDED (X-FEN), "+0+0" at the
// end = checks GIVEN (lichess).
function liftVariantState(fen, variant) {
    const lifted = liftPromoted(variant === 'crazyhouse' ? bracketPocket(fen) : fen);
    const held = /\[([a-zA-Z]*)\]/.exec(lifted.fen)?.[1] || '';
    const state = {holdings: {w: held.replace(/[a-z]/g, '').toLowerCase(), b: held.replace(/[A-Z]/g, '')},
                   promoted: lifted.promoted.join(','), checksLeft: {w: 3, b: 3}};
    fen = lifted.fen.replace(/\[[a-zA-Z]*\]/, '');
    if (variant === '3check') {
        const needed = /^(\S+ \S+ \S+ \S+) ([0-3])\+([0-3])(?=\s|$)/.exec(fen), given = /\s\+([0-3])\+([0-3])\s*$/.exec(fen);
        if (needed) {
            state.checksLeft = {w: +needed[2], b: +needed[3]};
            fen = fen.replace(` ${needed[2]}+${needed[3]}`, '');
        } else if (given) {
            state.checksLeft = {w: 3 - given[1], b: 3 - given[2]};
            fen = fen.slice(0, given.index);
        }
    }
    return {fen, state};
}

// The part of a state that a move changes: crazyhouse's pockets and promoted squares, or three-check's counts
function nextVariantState(state, mv, variant) {
    if (variant === '3check') {
        const left = {w: 3, b: 3, ...state.checksLeft};
        if (/[+#]$/.test(mv.san || '')) left[mv.color] = Math.max(0, left[mv.color] - 1);
        return {checksLeft: left};
    }
    if (variant !== 'crazyhouse') return {};
    const holdings = {w: '', b: '', ...state.holdings};
    let squares = (state.promoted || '').split(',').filter(Boolean);
    if (mv.san?.includes('@')) {   // a drop spends one piece
        const type = mv.san[1] === '@' ? mv.san[0].toLowerCase() : 'p';
        holdings[mv.color] = holdings[mv.color].replace(type, '');
    } else {
        if (mv.captured) {
            // en passant: the pawn is not on `to`. The flag is a letter, or a bit where a caller has numbers.
            const at = mv.flags?.includes?.('e') || (mv.flags & 8) ? mv.to[0] + (mv.color === 'w' ? '5' : '4') : mv.to;
            holdings[mv.color] += squares.includes(at) ? 'p' : mv.captured;   // a promoted piece goes back as a pawn
            squares = squares.filter(s => s !== at);
        }
        // the mark travels with its piece, and a promotion makes one
        if (squares.includes(mv.from)) squares = [...squares.filter(s => s !== mv.from), mv.to];
        if (mv.promotion) squares.push(mv.to);
    }
    return {holdings, promoted: squares.join(',')};
}

// The position AS THE ENGINE MUST SEE IT: pockets in brackets after the placement, checks left as "W+B" after the
// en-passant square (both verified on the shipped Fairy-Stockfish 14.0.1).
function variantFen(fen, state, variant) {
    const parts = fen.split(' ');
    if (variant === 'crazyhouse') {
        // without the "~" marks Fairy pockets a captured promoted queen as a queen
        const {w = '', b = ''} = state.holdings || {};
        parts[0] = `${markPromoted(parts[0], (state.promoted || '').split(',').filter(Boolean))}[${w.toUpperCase()}${b}]`;
    } else if (variant === '3check') {
        // no leading "+": Fairy then shifts the move counters onto the check field (start = mate in 6)
        const {w = 3, b = 3} = state.checksLeft || {};
        parts.splice(4, 0, `${w}+${b}`);
    }
    return parts.join(' ');
}

// THE SCORE IN A LINE, on both pages (PGN's [%eval] convention): signed pawns to two places (an equal score has no
// sign, as in the panel), a mate as "#3" /
// "#-3". toWhiteCp keeps a mate's distance in the cp; chess.com's reports give it apart, 0 on the mating move.
function scoreText(cp, mate) {
    if (mate != null) return (mate >= 0 ? '#' : '#-') + Math.abs(mate);
    if (isMateScore(cp)) return (cp > 0 ? '#' : '#-') + (MATE_CP - Math.abs(cp));
    return (cp > 0 ? '+' : '') + (cp / 100).toFixed(2);
}
// The number on the eval bar: one decimal, no plus, and -0.05..0 is "0.0", not "-0.0"
function evalLabel(cp) {
    const v = Math.round(cp / 10) / 10;
    return (v === 0 ? 0 : v).toFixed(1);
}

// A book position's key: the en-passant square ONLY when a pawn of the side to move stands beside it
// (the polyglotKey rule), so a key agrees whatever move led there and whoever wrote the FEN.
function keyOf(fen) {
    const [placement = '', turn = '', castling = '', ep = '-'] = String(fen).trim().split(/\s+/);
    let keep = '-';
    if (/^[a-h][36]$/.test(ep)) {
        const rows = placement.split('/');                 // rows[0] is rank 8
        const at = (f, r) => {
            let i = 0;
            for (const ch of rows[8 - r] || '') {
                if (ch >= '1' && ch <= '8') { i += +ch; continue; }
                if (i === f) return ch;
                i++;
            }
            return '';
        };
        const f = ep.charCodeAt(0) - 97, r = turn === 'w' ? +ep[1] - 1 : +ep[1] + 1, pawn = turn === 'w' ? 'P' : 'p';
        if (at(f - 1, r) === pawn || at(f + 1, r) === pawn) keep = ep;
    }
    return [placement, turn, castling, keep].join(' ');
}

// The opening comes from a bundled table, not the Lichess explorer (401 at its proxy): 3,810
// lichess-org/chess-openings lines (CC0), keyed on the position, so transpositions are named right.
// keyOf(fen) -> name; a table that did not load is asked for again.
let openings = null;
async function openingBook() {
    if (openings) return openings;
    try {
        const r = await fetch(chrome.runtime.getURL('src/options/pages/review/openings.json'));
        if (r.ok) openings = new Map(Object.entries(await r.json()).map(([k, name]) => [keyOf(k), name]));
    } catch (e) { /* no names this time */ }
    return openings || new Map();
}

// The first move after the last named position (lookupOpening's `plies`), or null.
function bookExit(moves, book) {
    if (!book || !book.name || !(book.plies > 0)) return null;
    return moves.find(m => m.ply === book.plies) || null;
}

// ---- key moments. Swings in WHITE's win%, as the graph draws them.
function whiteSwings(moves) {
    return moves.filter(m => m.winBefore != null && m.winAfter != null).map(m => {
        const wBefore = m.color === 'w' ? m.winBefore : 100 - m.winBefore;
        const wAfter = m.color === 'w' ? m.winAfter : 100 - m.winAfter;
        return {m, ply: m.ply, wBefore, wAfter, swing: Math.abs(wBefore - wAfter),
                crossed: (wBefore - 50) * (wAfter - 50) < 0};
    });
}

// The turning point: the biggest swing across 50%, else the biggest; under 15 points, none.
const TURN_MIN = 15;
function turningPoint(swings) {
    const big = swings.filter(x => x.swing >= TURN_MIN);
    const crossers = big.filter(x => x.crossed);
    return (crossers.length ? crossers : big).slice().sort((a, b) => b.swing - a.swing)[0] || null;
}

// The n biggest swings in game order, the turning point always among them. KEY_MIN = the Mistake floor.
const KEY_MIN = 10;
function keyMoments(moves, n = 5) {
    const swings = whiteSwings(moves);
    const turn = turningPoint(swings);
    const top = swings.filter(x => x.swing >= KEY_MIN).sort((a, b) => b.swing - a.swing).slice(0, n);
    if (turn && !top.includes(turn)) top.splice(Math.max(0, top.length - (top.length >= n ? 1 : 0)), 1, turn);
    return top.sort((a, b) => a.ply - b.ply).map(x => ({...x, turning: x === turn}));
}

// The plies the previous / next mistake buttons stop at: Inaccuracy or worse, one side or both.
const STOP_CLASSES = ['inaccuracy', 'mistake', 'blunder', 'miss'];
function mistakeStops(moves, side, findable = false) {
    return moves.filter(m => STOP_CLASSES.includes(m.klass) && (!side || m.color === side)
                             && (!findable || m.reach?.kind === 'slip')).map(m => m.ply);
}

// The position to jump to from `cursor`, dir +1/-1: a stop at ply p is shown at p + 1. null if none.
function stepToStop(stops, cursor, dir) {
    const at = stops.map(p => p + 1);
    if (dir > 0) return at.find(x => x > cursor) ?? null;
    return at.filter(x => x < cursor).pop() ?? null;
}

// Whose game it is: the fetched username against the player tags, case-insensitive. null = both.
function reviewSide(tags, user) {
    const u = String(user || '').trim().toLowerCase();
    if (!u || !tags) return null;
    if (String(tags.White || '').toLowerCase() === u) return 'w';
    if (String(tags.Black || '').toLowerCase() === u) return 'b';
    return null;
}

// the mover's PGN rating for the grade scale (RATING_SCALED), or null
function moverRating(tags, color) {
    const r = Number(tags?.[color === 'w' ? 'WhiteElo' : 'BlackElo']);
    return r > 0 ? r : null;
}

// the win% the opponent's previous move gave away (0 if none), for Miss; found by ply
function prevLoss(moves, ply) {
    const p = moves.find(x => x.ply === ply - 1);
    return p && p.winBefore != null && p.winAfter != null ? Math.max(0, p.winBefore - p.winAfter) : 0;
}

// WAS THE BETTER MOVE IN THE PLAYER'S REACH? Read off the strength sweep, which asked the human model for its
// first choice at every rating. 'slip': at the player's own rating it picks a good move; 'hard': it does not, up
// to 600 points higher. Those are nearly all: of 100 mistakes by 1000-2000 players 41 were slips and 46 beyond,
// so the few in between get no word (null), as does a rating the model has no band for.
const REACH_STEP = 600, GOOD_WITHIN = 5;   // win% behind the engine's first move that still is a good move
function reachOf({top, lines, color, rating, bands, played = null}) {
    if (!top || !rating || !lines?.[0]?.pv?.length) return null;
    const sign = color === 'w' ? 1 : -1, first = winPercent(lines[0].cp * sign);
    const listed = lines.filter(l => l.pv?.length), close = listed.filter(l => first - winPercent(l.cp * sign) <= GOOD_WITHIN);
    const good = close.map(l => l.pv[0]).filter(u => u !== played);   // graded a mistake from the position after it
    const near = (r) => { const b = bands.reduce((a, x) => (Math.abs(x - r) < Math.abs(a - r) ? x : a)); return Math.abs(b - r) <= 100 ? b : null; };
    const at = near(rating), up = at == null ? null : near(at + REACH_STEP);
    if (at == null || !top[at]) return null;
    if (good.includes(top[at].uci)) return {kind: 'slip', at, move: top[at].uci};
    // every listed line is good: a move past the list may be too, so "finds none" would be a guess
    if (close.length === listed.length) return null;
    if (up == null || bands.some(b => b > at && b <= up && good.includes(top[b]?.uci))) return null;
    return {kind: 'hard', at, up};
}

// the tag on each Mistake, Miss and Blunder the strength sweep can speak about
function markReach({strength, moves, positions, game}) {
    for (const r of strength?.moves || []) {
        const m = moves[r.ply];
        if (m && RETRY_CLASSES.includes(m.klass)) m.reach = reachOf({top: r.top, lines: positions[m.ply].lines, color: m.color, played: m.uci,
            rating: moverRating(game.tags, m.color), bands: strength.bands});
    }
}

// A PLAYER'S MISTAKES AND BLUNDERS NEXT TO THOSE OF LICHESS PLAYERS WITH THE SAME RATING, over a batch. `games`: one
// {moves: that player's, elo, base and inc in seconds, phases} per game; `hz`: humanize-core.js,
// whose tables hold what 39,027 lichess games gave by rating, time control, clock left and phase.
// PROFILE_PHASE puts those tables on this page's scale: over 384 sides of 192 rated games nobody had picked (rated
// 1500 to 2100, depth 12, December 2026) the count was 1.00, 1.37 and 0.83 times the tables' in the three phases, and
// within 0.05 of that on either half of the players. Unscaled, 2 of the 16 players were called worse than usual in the middlegame.
// Errors come in runs, so their count spreads wider than a Poisson one: PROFILE_SPREAD fits the 95% band of the error
// rate measured per player (+-133% over 1 game, 42% over 10, 21% over 40). On top of that noise a gap has to pass
// PROFILE_MARGIN, as the search depth and the rating pool (chess.com, lichess) shift the count too.
const PROFILE_PHASE = {opening: 1, middlegame: 1.37, endgame: 0.83};
const PROFILE_SPREAD = 1.7, PROFILE_MARGIN = {all: 0.15, part: 0.3}, PROFILE_MIN = 5, LOW_CLOCK = 0.1;
const PROFILE_ROWS = ['all', 'opening', 'middlegame', 'endgame', 'lowclock'];
function errorProfile(games, hz) {
    const sum = Object.fromEntries(PROFILE_ROWS.map(k => [k, {key: k, n: 0, errors: 0, expected: 0}]));
    for (const g of games) {
        const tc = hz.hz_tc_class(g.base, g.inc);
        let clock = g.base;   // before this player's next move; null: the PGN does not say
        for (const m of g.moves) {
            const left = clock != null ? clock / g.base : null;
            clock = m.clk ?? null;
            if (m.winBefore == null || m.winAfter == null) continue;
            const phase = phaseOf(m.ply, g.phases || {});
            const mult = Object.fromEntries(['inaccuracy', 'mistake', 'blunder'].map(c => [c, hz.hz_tc_mult(c, tc, left, phase[0], g.elo)]));
            const share = hz.hz_match_shares(g.elo, mult), hit = hz.hz_drop_class(m.winBefore - m.winAfter) >= 3 ? 1 : 0;
            for (const k of ['all', phase, ...(left != null && left < LOW_CLOCK ? ['lowclock'] : [])]) {
                sum[k].n++; sum[k].errors += hit; sum[k].expected += (share[3] + share[4]) * PROFILE_PHASE[phase];
            }
        }
    }
    return PROFILE_ROWS.map(k => sum[k]).filter(r => r.expected >= PROFILE_MIN).map(r => {
        const ratio = r.errors / r.expected, noise = 1.96 * Math.sqrt(PROFILE_SPREAD / r.expected);
        const limit = noise + (r.key === 'all' ? PROFILE_MARGIN.all : PROFILE_MARGIN.part);
        return {...r, ratio, noise, verdict: ratio > 1 + limit ? 'more' : ratio < 1 - limit ? 'fewer' : 'same'};
    });
}

// Only such a move can be Brilliant, so only for it is the sacrifice looked for (that replays an exchange)
function mayBeBrilliant(winBefore, winAfter, rating) {
    const lost = Math.max(0, winBefore - winAfter) * lossScale(rating);
    return winBefore - lost >= 50 && winBefore < 90 && lost < 2;
}

// RETRY: grade an attempt from the position before a mistake on the game's own scale. An attempt that
// is one of the stored lines is graded off it, anything else off `afterCp`. null = not gradable.
const RETRY_CLASSES = ['mistake', 'blunder', 'miss'];
function gradeAttempt({lines, color, uci, afterCp = null, sacrifice = false, isRecapture = false, rating = null, prevLost}) {
    if (!lines || !lines.length || lines[0].cp == null) return null;
    const sign = color === 'w' ? 1 : -1;
    const idx = lines.findIndex(l => l.pv?.[0] === uci);
    const cp = idx >= 0 ? lines[idx].cp : afterCp;
    if (!Number.isFinite(cp)) return null;
    const winBefore = winPercent(lines[0].cp * sign), winAfter = winPercent(cp * sign);
    const secondWin = lines.length > 1 ? winPercent(lines[1].cp * sign) : null;
    const rank = idx >= 0 ? idx + 1 : null;
    const klass = classify({winBefore, winAfter, rank, onlyMove: false, isBook: false, secondWin,
                            sacrifice, isRecapture, rating, prevLost});
    return {klass, rank, cp, winBefore, winAfter, lost: Math.max(0, winBefore - winAfter), best: lines[0].pv?.[0] || null};
}

// What the page and the tests call; the parse and statistics steps stay internal.
root.MephistoReviewCore = {
    parsePgn, firstGame, clockToSeconds, formatDate, gamePhases, phaseOf, LEVELS,
    toWhiteCp, isMateScore, winPercent, moveAccuracy, classify, lossScale, sacrificesMaterial, threatsOf, onlyLegalMove, CLASS_ORDER, MATE_CP,
    accuracyFor, phaseAccuracy, indicators, evidence, estimate, parseInfo, clamp,
    whiteSwings, turningPoint, keyMoments, mistakeStops, stepToStop, reviewSide, bookExit, STOP_CLASSES, reachOf, markReach, errorProfile,
    RETRY_CLASSES, gradeAttempt, mayBeBrilliant, moverRating, prevLoss,
    evalToCp, carriedEvals, recheckPlies,
    FAIRY_ONLY, PGN_VARIANTS, NAG_FOR_CLASS, annotatedPgn, plyMove, pgnTag, lichessStudyId, lichessRequest, lichessResultUrl, lichessFailure,
    keyOf, openingBook, scoreText, evalLabel,
    splitGames, liftVariantState, nextVariantState, variantFen,
};

})(typeof self !== 'undefined' ? self : globalThis);
