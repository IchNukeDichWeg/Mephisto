// Logic checks: Game Review and classify-core.js.
// Run alone with: node test/logic/review.test.js
const {fs, vm, ROOT, eq, suiteSource, declSrc, clickWiring, panelSource} = require('./harness');
// onRun's slices: keeping the game is review-store.test.js's business
const KEEP = '\nasync function keepGame() {}\nvar practice = {stop() {}};\n';

// ---- Game Review move classification, executed against the real core -------------------------
// The published chess.com scheme (user call 2026-08-15): Brilliant, Great, Book, Best, Excellent,
// Good, Inaccuracy, Mistake, Miss, Blunder. Bands are win% LOST: <2 excellent, <5 good, <10
// inaccuracy, <20 mistake, 20+ blunder. Brilliant/Great/Miss are specifiers on top.
{
    const rctx = {console: {log() {}}};
    rctx.self = rctx;
    vm.createContext(rctx);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), rctx);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), rctx);
    vm.runInContext('const {classify, sacrificesMaterial, winPercent, CLASS_ORDER} = self.MephistoClassify;'
                    + '\nconst MATE_CP = 100000;\n', rctx);
    const K = (o) => vm.runInContext(`classify(${JSON.stringify(o)})`, rctx);

    const cases = [
        ['a book move is Book before anything else', {winBefore: 50, winAfter: 45, isBook: true, rank: 3}, 'book'],
        ['one legal move is Forced, never praised or blamed', {winBefore: 60, winAfter: 20, onlyMove: true, rank: 1}, 'forced'],
        ['the engine move is Best', {winBefore: 55, winAfter: 55, rank: 1}, 'best'],
        ['under 2 points lost is Excellent', {winBefore: 55, winAfter: 53.5, rank: 3}, 'excellent'],
        ['a move that loses under 0.1 is Best whatever its rank (calibrated on chess.com\'s classifier)',
            {winBefore: 55, winAfter: 54.95, rank: 2}, 'best'],
        ['...and one that loses 0.1 or more is Excellent', {winBefore: 55, winAfter: 54.9, rank: 2}, 'excellent'],
        ['2 to 5 is Good', {winBefore: 55, winAfter: 51, rank: 4}, 'good'],
        ['5 to 10 is an Inaccuracy', {winBefore: 55, winAfter: 48, rank: 5}, 'inaccuracy'],
        ['10 to 20 is a Mistake', {winBefore: 55, winAfter: 40, rank: 6}, 'mistake'],
        ['20 or more is a Blunder', {winBefore: 55, winAfter: 25, rank: 9}, 'blunder'],
        // specifiers
        ['a sound sacrifice from a level position is Brilliant',
            {winBefore: 60, winAfter: 59, rank: 1, sacrifice: true}, 'brilliant'],
        ['...but not when the position was already won',
            {winBefore: 95, winAfter: 94, rank: 1, sacrifice: true}, 'best'],
        ['...and not when it throws the game away',
            {winBefore: 60, winAfter: 30, rank: 8, sacrifice: true}, 'blunder'],
        ['the only move that holds is Great',
            {winBefore: 60, winAfter: 60, rank: 1, secondWin: 45}, 'great'],
        ['...a best move with a close second is just Best',
            {winBefore: 60, winAfter: 60, rank: 1, secondWin: 58}, 'best'],
        ['...a recapture is never Great, however bad not taking back would be',
            {winBefore: 50, winAfter: 50, rank: 1, secondWin: 10, isRecapture: true}, 'best'],
        ['...nor a move in a won position (a mate on the board counts as 100)',
            {winBefore: 100, winAfter: 100, rank: 1, secondWin: 60}, 'best'],
        ['...nor one in a lost position',
            {winBefore: 5, winAfter: 5, rank: 1, secondWin: 0}, 'best'],
        ['dropping a winning position is a Miss, not a Mistake',
            {winBefore: 85, winAfter: 50, rank: 7}, 'miss'],
        ['...and a small slip in a winning position is still an Inaccuracy',
            {winBefore: 85, winAfter: 78, rank: 4}, 'inaccuracy'],
        ['...and throwing a won game into a lost one is a Blunder, not a Miss',
            {winBefore: 95, winAfter: 5, rank: 7}, 'blunder'],
        // RATING_SCALED: the loss is scaled by sqrt(rating / 1500), as chess.com's classifier grades by rating
        ['RATING: an 800 player\'s 6-point slip is Good (x0.73), not an Inaccuracy',
            {winBefore: 55, winAfter: 49, rank: 5, rating: 800}, 'good'],
        ['RATING: ...the same slip at 1500 stays an Inaccuracy', {winBefore: 55, winAfter: 49, rank: 5, rating: 1500}, 'inaccuracy'],
        ['RATING: ...and with no rating it is graded as before', {winBefore: 55, winAfter: 49, rank: 5}, 'inaccuracy'],
        ['RATING: a 3000 player\'s 4-point loss is an Inaccuracy (x1.41)', {winBefore: 55, winAfter: 51, rank: 4, rating: 3000}, 'inaccuracy'],
        ['RATING: a move that gains is not rescaled', {winBefore: 55, winAfter: 60, rank: 1, secondWin: 58, rating: 800}, 'best'],
        // MISS_ON_OPPONENT_ERROR: with the opponent's last loss known, a Miss is a chance they gave, not taken
        ['MISS: the opponent gave 10 away and this gives 8 back: a Miss', {winBefore: 70, winAfter: 62, rank: 4, prevLost: 10}, 'miss'],
        ['MISS: ...the same 8 with no opponent error is an Inaccuracy', {winBefore: 70, winAfter: 62, rank: 4, prevLost: 0}, 'inaccuracy'],
        ['MISS: ...and falling under 30% after their error is a Blunder', {winBefore: 55, winAfter: 25, rank: 9, prevLost: 10}, 'blunder'],
        ['MISS: a winning position dropped with no opponent error is graded by its loss', {winBefore: 85, winAfter: 50, rank: 7, prevLost: 0}, 'blunder'],
    ];
    for (const [name, input, want] of cases) {
        const got = K(input);
        if (got === want) console.log('ok   classify: ' + name);
        else { fails++; console.log(`FAIL classify: ${name} (got ${got}, want ${want})`); }
    }

    // the sacrifice test itself, run on real positions
    const sac = (fen, uci) => vm.runInContext(
        `sacrificesMaterial(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(uci)})`, rctx);
    const sacCases = [
        // a queen walking onto a defended square, taken for nothing: material offered
        // Qxd7+ takes a pawn and the king takes the queen back: a pawn for a queen, offered
        ['a queen taken by the king for a pawn is a sacrifice', '4k3/3p4/8/8/8/8/8/3QK3 w - - 0 1', 'd1d7', true],
        // an ordinary developing move gives up nothing
        ['a quiet developing move is not a sacrifice', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'g1f3', false],
        // an even trade is not a sacrifice: we take a knight, they take our knight back
        ['an even trade is not a sacrifice', '4k3/8/4n3/8/8/4N3/8/4K3 w - - 0 1', 'e3d5', false],
        // en passant takes a pawn that never stood on d6; retaken by c7 it is pawn for pawn (F14)
        ['an en-passant pawn trade is not a sacrifice', '4k3/2p5/8/3pP3/8/8/8/4K3 w - d6 0 1', 'e5d6', false],
        ['junk input never claims brilliance', 'not a fen', 'e2e4', false],
    ];
    for (const [name, fen, uci, want] of sacCases) {
        const got = sac(fen, uci);
        if (got === want) console.log('ok   sacrifice: ' + name);
        else { fails++; console.log(`FAIL sacrifice: ${name} (got ${got}, want ${want})`); }
    }

    // the order the report lists them in must hold every class the classifier can return
    const order = vm.runInContext('JSON.stringify(CLASS_ORDER)', rctx);
    const produced = new Set(cases.map(c => c[2]));
    const missing = [...produced].filter(k => !JSON.parse(order).includes(k));
    if (!missing.length && JSON.parse(order).length === 12)
        console.log('ok   classify: every class the classifier returns is in CLASS_ORDER');
    else { fails++; console.log('FAIL CLASS_ORDER is missing ' + missing.join(', ') + ' (' + order + ')'); }
}

// ---- Forced means ONE LEGAL MOVE, not one engine line ------------------------------------------
// assemble() used to set onlyMove from before.lines.length === 1, so at Lines (rv_multipv) = 1 every
// non-book move was Forced (measured 2026-09-23, Immortal Game at depth 10: book 8 / forced 37, no
// other class). Runs the REAL assemble() from review.js against the real review-core + chess.js.
{
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    let asmSrc = '', fairySrc = '';
    try { asmSrc = declSrc(rj, 'LOSS_CAP') + '\n' + declSrc(rj, 'assemble'); fairySrc = declSrc(rj, 'RV_FAIRY_ONLY'); } catch (e) { /* reported just below */ }
    const actx = {console: {log() {}}};
    actx.self = actx;
    vm.createContext(actx);
    if (!asmSrc || !fairySrc) { fails++; console.log('FAIL could not slice assemble'); }
    else {
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), actx);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), actx);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), actx);
        vm.runInContext('const Core = self.MephistoReviewCore; function cfg() { return null; }\n'
            + 'function countClasses() { return {}; }\n'
            + fairySrc + '\n' + asmSrc, actx);
        // one move from `fen`, scored cp (white-positive) before and after, with `multipv` lines asked
        const run = (fen, uci, cp, multipv, variant) => vm.runInContext(`(() => {
            const b = new Chess(${JSON.stringify(variant || 'chess')}, ${JSON.stringify(fen)});
            const turn = b.turn();
            const mv = b.move({from: '${uci.slice(0, 2)}', to: '${uci.slice(2, 4)}'});
            const line = {cp: ${cp}, mate: null, pv: ['${uci}']};
            const positions = [{fen: ${JSON.stringify(fen)}, turn, lines: [line], depth: 10},
                               {fen: b.fen(), turn: b.turn(), lines: [{cp: ${cp}, mate: null, pv: []}], depth: 10}];
            const moves = [{san: mv.san, uci: '${uci}', color: turn, ply: 0}];
            assemble({tags: {}}, positions, moves, {plies: 0},
                     {variant: ${JSON.stringify(variant || 'chess')}, multipv: ${multipv}});
            return moves[0].klass;
        })()`, actx);
        // the PGN's ratings reach the classifier: an 800 and a 3000 grade the same -18 cp slip differently
        const runTagged = (tags, cpBefore, cpAfter) => vm.runInContext(`(() => {
            const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
            const b = new Chess('chess', fen); b.move({from: 'a2', to: 'a3'});
            const positions = [{fen, turn: 'w', lines: [{cp: ${cpBefore}, mate: null, pv: ['e2e4']}, {cp: ${cpBefore - 5}, mate: null, pv: ['d2d4']}], depth: 10},
                               {fen: b.fen(), turn: 'b', lines: [{cp: ${cpAfter}, mate: null, pv: []}], depth: 10}];
            const moves = [{san: 'a3', uci: 'a2a3', color: 'w', ply: 0}];
            assemble({tags: ${JSON.stringify(tags)}}, positions, moves, {plies: 0}, {variant: 'chess', multipv: 2});
            return moves[0].klass;
        })()`, actx);
        // -30 cp is 5.5 win% lost (an Inaccuracy), -58 cp is 8.1; x0.73 at 800, x1.41 at 3000
        const got = [runTagged({WhiteElo: '800'}, 30, -30), runTagged({}, 30, -30),
                     runTagged({WhiteElo: '3000', BlackElo: '800'}, 30, -58), runTagged({}, 30, -58)].join('/');
        if (got === 'good/inaccuracy/mistake/inaccuracy') console.log('ok   assemble: RATING: the mover\'s PGN rating scales the grade, and only the mover\'s');
        else { fails++; console.log(`FAIL assemble: RATING: the mover's PGN rating scales the grade (got ${got})`); }
        {   // Game Review hands the classifier the opponent's last loss, found by ply
            const pl = vm.runInContext(`[Core.prevLoss([{ply: 4, winBefore: 60, winAfter: 48}, {ply: 5, winBefore: 52, winAfter: 51}], 5),
                Core.prevLoss([{ply: 4, winBefore: 60, winAfter: 48}], 4), Core.prevLoss([{ply: 4, winBefore: null, winAfter: 40}], 5)]`, actx);
            if (JSON.stringify(pl) === '[12,0,0]' && /prevLost: Core\.prevLoss\(moves, m\.ply\)/.test(rj) && /prevLost: Core\.prevLoss\(report\.moves, ply\)/.test(rj))
                console.log('ok   assemble: MISS: the opponent\'s last loss reaches the classifier in the review and in Retry');
            else { fails++; console.log(`FAIL assemble: MISS: the opponent's last loss reaches the classifier (got ${JSON.stringify(pl)})`); }
        }
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        const ONE = 'k7/8/8/8/8/8/1q6/K7 w - - 0 1';   // Ka1 in check from an undefended Qb2: Kxb2 only
        const legal = vm.runInContext(`new Chess('chess', ${JSON.stringify(ONE)}).moves().length`, actx);
        const cases = [
            ['the fixture really has one legal move', legal, 1],
            ['20 legal moves at MultiPV 1 is NOT forced', run(START, 'e2e4', 30, 1), 'best'],
            ['one legal move at MultiPV 1 IS forced', run(ONE, 'a1b2', 0, 1), 'forced'],
            ['one legal move at MultiPV 3 IS forced', run(ONE, 'a1b2', 0, 3), 'forced'],
            // chess.js cannot count Fairy moves, so one line at MultiPV 1 proves nothing there
            ['a Fairy variant at MultiPV 1 is not called forced from its line count',
                run(START, 'e2e4', 30, 1, 'atomic'), 'best'],
        ];
        for (const [name, got, want] of cases) {
            if (got === want) console.log('ok   forced: ' + name);
            else { fails++; console.log(`FAIL forced: ${name} (got ${got}, want ${want})`); }
        }
        // Black's moves: 1. f3 e5 2. g4 Qh4#, the lines White-relative as every engine answers them. Every
        // game above has White to move, where a lost sign does not show; for Black it makes a good move a blunder.
        const L = (cp, uci) => ({cp, mate: null, pv: [uci]});
        actx.foolLines = [[L(20, 'e2e4'), L(15, 'd2d4')], [L(-60, 'e7e5'), L(-20, 'd7d5'), L(-10, 'g8f6')],
                          [L(-45, 'g1h3'), L(-90, 'd2d3')], [L(-99999, 'd8h4'), L(-150, 'd7d5')], []];
        const fool = vm.runInContext(`(() => {
            const b = new Chess('chess'), at = (i) => ({fen: b.fen(), turn: b.turn(), lines: foolLines[i], depth: 10});
            const positions = [at(0)], moves = [];
            ['f2f3', 'e7e5', 'g2g4', 'd8h4'].forEach((uci, i) => {
                moves.push({uci, color: b.turn(), ply: i, san: b.move({from: uci.slice(0, 2), to: uci.slice(2, 4)}).san});
                positions.push(at(i + 1));
            });
            positions[4].over = 'mate';
            return assemble({tags: {}}, positions, moves, {plies: 0}, {variant: 'chess', multipv: 3});
        })()`, actx);
        const [, e5, g4, qh4] = fool.moves;
        eq('assemble: BLACK: evals, loss and engine rank of 1...e5 are Black\'s own', [e5.evalBefore, e5.evalAfter, e5.cpLoss, e5.rank], [60, 45, 15, 1]);
        eq('assemble: BLACK: ...its win % is over 50, and the second choice lies between level and the best',
            [e5.winBefore > 50, e5.secondWin > 50, e5.secondWin < e5.winBefore], [true, true, true]);
        eq('assemble: BLACK: the mating move is graded a good one, White\'s 2. g4 before it is the blunder', [qh4.klass, qh4.evalAfter, g4.klass], ['best', 100000, 'blunder']);
        eq('assemble: BLACK: the last point of the graph is won for Black', fool.positions[4].lines[0].cp, -100000);
    }
}

// ---- the verdict badges and the numbered engine arrows ---------------------------------------
// The badge is the thing a review is read by, so every class the classifier can return must have
// one -- a class with no badge draws nothing on the board and looks like a missing verdict.
{
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const core = fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8');
    const cc = fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8');   // CLASS_ORDER lives here now
    const order = JSON.parse((/const CLASS_ORDER = (\[[^\]]+\])/.exec(cc) || [])[1]
        .replace(/'/g, '"').replace(/,\s*\]/, ']'));
    const badgeBlock = declSrc(rj, 'CLASS_BADGE');
    const missing = order.filter(k => !new RegExp(`\\b${k}\\s*:`).test(badgeBlock));
    if (!missing.length) console.log(`ok   every one of the ${order.length} classes has a board badge`);
    else { fails++; console.log('FAIL classes with no badge: ' + missing.join(', ')); }

    const labelBlock = ['CLASS_LABEL', 'UNGRADED', 'shownClass', 'shownLabel', 'FIT_ORDER', 'fitHumanize'].map(n => declSrc(rj, n)).join('\n');
    const noLabel = order.filter(k => !new RegExp(`\\b${k}\\s*:`).test(labelBlock));
    if (!noLabel.length) console.log('ok   ...and a label to go with it');
    else { fails++; console.log('FAIL classes with no label: ' + noLabel.join(', ')); }

    // the badge geometry, executed: it must produce a circle and stay inside the board box
    const bctx = vm.createContext({Math});
    vm.runInContext(['CLASS_BADGE', 'classBadge', 'classIcon', 'arrow'].map(n => declSrc(rj, n)).join('\n'), bctx);
    const svg = vm.runInContext("classBadge('brilliant', 4.3, 3.7, 0.26)", bctx);
    const okSvg = /<circle cx="4.3" cy="3.7" r="0.26"/.test(svg) && /#1aada6/.test(svg) && /!!/.test(svg);
    if (okSvg) console.log('ok   a badge draws its circle, its colour and its glyph at board coordinates');
    else { fails++; console.log('FAIL badge svg: ' + String(svg).slice(0, 120)); }
    const none = vm.runInContext("classBadge('nosuchclass', 1, 1, 0.2)", bctx);
    if (none === '') console.log('ok   an unknown class draws nothing rather than a blank circle');
    else { fails++; console.log('FAIL unknown class drew: ' + none); }

    // the rank tag: the engine's #1 must be numbered on its own arrow
    const rank = /function rankTag\(spec\b/.test(rj) && /html \+= specs\.filter\(s => s\.rank\)\.map/.test(rj);
    if (rank) console.log('ok   engine lines carry their rank number on the arrow');
    else { fails++; console.log('FAIL the rank tag is not drawn'); }
}

// ---- the review can be run at the depths the other review uses ---------------------------------------
{
    console.log('\nreview depth ladder:');
    const rh = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // THE PRESET (P5 settings review): Quick / Standard / Deep as the main budget control. It used to be
    // chess.com's ladder 18/22/24/26, which the default depth 16 matched none of, so every fresh page
    // read Custom. Deep was 22 (chess.com's Standard depth) and is 18: 22 did not finish a 44-move game
    // in 400 s on WASM with two engines, 18 took 70 s (25.11.2026).
    const opts = [...rh.slice(rh.indexOf('id="rv_depth_preset"'), rh.indexOf('</select>', rh.indexOf('id="rv_depth_preset"')))
                    .matchAll(/<option value="(\d*)"/g)].map(m => m[1]);
    eq('the presets are Quick 12, Standard 16, Deep 18, then Custom', opts, ['12', '16', '18', '']);
    const ej0 = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const dd = /const DEPTH_DEFAULT = (\d+);/.exec(ej0)?.[1];
    ok('the default depth is a preset, so a fresh page names it instead of reading Custom', opts.includes(dd) && dd !== '', dd);
    ok('picking a preset switches the budget to depth', /\$\('rv_limit_kind'\)\.value = 'depth';/.test(rj));
    ok('...and fills the box, which stays the source of truth', /\$\('rv_limit_num'\)\.value = v;/.test(rj));
    // the real syncDepthPreset over a fake select: a preset depth, another depth, a time
    const fnp = (name) => declSrc(rj, name) + '\n';
    const sel = {value: '', options: opts.map(value => ({value, hidden: value === ''}))};
    const els = {rv_depth_preset: sel, rv_limit_kind: {value: 'depth'}, rv_limit_num: {value: '16'}};
    const pc = vm.createContext({String, parseInt, document: {getElementById: (id) => els[id]}});
    vm.runInContext(fnp('syncDepthPreset'), pc);
    const look = () => { vm.runInContext('syncDepthPreset()', pc); return [sel.value, sel.options[3].hidden]; };
    const fresh = look();
    els.rv_limit_num.value = '24'; const typed = look();
    els.rv_limit_kind.value = 'time'; els.rv_limit_num.value = '16'; const time = look();
    ok('a fresh depth 16 reads Standard with Custom unlisted; depth 24 and any time read Custom, listed',
       JSON.stringify([fresh, typed, time]) === JSON.stringify([['16', true], ['', false], ['', false]]), [fresh, typed, time]);
    ok('the preset stays on screen in Time mode, where it reads Custom', !/sel\.style\.display/.test(fnp('syncDepthPreset')));
    // and the budget must still reach the engine as a real depth limit
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    ok('a depth budget is sent as `go depth N`', /if \(limitKind === 'depth'\) return `go depth \$\{limitValue\}`;/.test(ej));
}
// ==== END AGENT HOTKEY CHECKS ====

// ==== AGENT REVIEW CHECKS (coach grade shown, NAG export, lichess study export, share card) ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // the WHOLE core, against the real chess.js: annotatedPgn writes, parsePgn (the extension's only
    // PGN reader -- lib/chess.js has none) reads it back, chess.js replays every move
    const c = {console: {log() {}}, URLSearchParams};   // the page has it; a bare vm context does not
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const Core = c.MephistoReviewCore, Chess = c.Chess, MATE = Core.MATE_CP;

    // a real opening with captures and both castles, graded with every one of the eleven classes
    const sans = ['e4', 'd5', 'exd5', 'Qxd5', 'Nc3', 'Qa5', 'd4', 'Nf6', 'Nf3', 'Bf5', 'Bc4', 'e6', 'O-O',
                  'Nbd7', 'Bd2', 'O-O-O', 'Qe2', 'Bxc2'];
    const klasses = ['book', 'book', 'best', 'excellent', 'good', 'inaccuracy', 'great', 'forced', 'mistake',
                     'miss', 'brilliant', 'blunder', 'best', 'good', 'excellent', 'best', 'mistake', 'blunder'];
    const cps = [30, 25, 40, -10, 20, 90, 95, 100, 60, 220, MATE - 3, -(MATE - 2), 0, 12, 7, -5, 80, -300];
    const chess = new Chess('chess');
    for (const s of sans) if (!chess.move(s)) throw new Error('bad fixture move ' + s);
    const moves = sans.map((san, i) => ({san, klass: klasses[i], cp: cps[i], clk: 180 - i * 2.5,
        commentary: i === 9 ? 'A {braced} note}' : i === 3 ? 'Takes back.' : ''}));
    const tags = {Event: 'Rated "blitz" \\ game', White: 'Alice', Black: 'Bob', Result: '0-1', Date: '2026.09.01'};
    const pgn = Core.annotatedPgn({tags, result: '0-1', moves});
    const back = Core.parsePgn(pgn);
    ok('annotated PGN: parsePgn reads exactly one game back', back.length === 1, back.length);
    const g = back[0] || {moves: [], tags: {}};
    ok('annotated PGN: every move survives, in order', JSON.stringify(g.moves.map(m => m.san)) === JSON.stringify(sans),
       g.moves.map(m => m.san));
    const replay = new Chess('chess');
    ok('annotated PGN: chess.js replays every move read back as legal', g.moves.every(m => !!replay.move(m.san)));
    ok('annotated PGN: tags round-trip, quote and backslash escaped',
       g.tags.Event === tags.Event && g.tags.White === 'Alice' && g.result === '0-1', g.tags.Event);
    const wantEval = cps.map(cp => Core.isMateScore(cp) ? (cp > 0 ? '#3' : '#-2') : (cp / 100).toFixed(2));
    ok('annotated PGN: [%eval] in lichess format on every move (pawns, #N, #-N)',
       JSON.stringify(g.moves.map(m => m.eval)) === JSON.stringify(wantEval), g.moves.map(m => m.eval));
    ok('annotated PGN: [%clk] round-trips', g.moves.every((m, i) => Math.abs(m.clk - moves[i].clk) < 0.05),
       g.moves.map(m => m.clk));
    // whitespace-insensitive: since 3.1.335 REVIEWCORE-2 the line wrap may break inside a comment
    ok('annotated PGN: coach sentence kept, a brace in it cannot end the comment early',
       g.moves[9].comment.replace(/\s+/g, ' ') === 'A (braced) note)' && g.moves[3].comment === 'Takes back.' && g.moves[0].comment === '',
       [g.moves[9].comment, g.moves[3].comment]);
    // the glyphs, read straight off the movetext: SAN followed by its NAG
    const body = pgn.slice(pgn.indexOf('\n\n') + 2);
    const nagOf = (i) => { const m = new RegExp(`\\b${sans[i].replace(/[+]/g, '\\+')} (\\$\\d+)`).exec(body.split(/\{[^}]*\}/).join(' ')); return m ? m[1] : null; };
    const WANT = {brilliant: '$3', great: '$1', inaccuracy: '$6', mistake: '$2', miss: '$2', blunder: '$4'};
    ok('annotated PGN: NAG per class ($3 !!, $1 !, $6 ?!, $2 ?, $4 ??; none on best/excellent/good/book/forced)',
       klasses.every((k, i) => nagOf(i) === (WANT[k] || null)), klasses.map((k, i) => k + ':' + nagOf(i)));
    // strict grammar: every movetext token is a number, a SAN chess.js accepts, a NAG, a comment or the result
    const toks = body.replace(/\{[^}]*\}/g, ' {} ').trim().split(/\s+/);
    const g2 = new Chess('chess');
    const bad = toks.filter(t => !(/^\d+\.(\.\.)?$/.test(t) || /^\$\d+$/.test(t) || t === '{}' || t === '0-1'
                                   || g2.move(t)));
    ok('annotated PGN: movetext is only numbers, legal SAN, NAGs, comments and the result', !bad.length, bad);
    ok('annotated PGN: braces balance and every line is under 80 columns (PGN 8.2.3)',
       (pgn.match(/\{/g) || []).length === (pgn.match(/\}/g) || []).length && pgn.split('\n').every(l => l.length <= 79));
    ok('annotated PGN: black\'s move after a comment carries its own "N..." number', /\}\s+1\.\.\.\s+d5\s/.test(body) && /\}\s+2\.\.\.\s+Qxd5\s/.test(body), body.slice(0, 120));
    // a set-up position with black to move numbers from the FEN
    const fen = 'r3k3/8/8/8/8/8/8/4K2R b Kq - 0 30';
    const p2 = Core.annotatedPgn({tags: {SetUp: '1', FEN: fen}, startFen: fen, result: '*',
                                  moves: [{san: 'O-O-O', klass: 'best'}, {san: 'O-O', klass: 'good'}]});
    const r2 = Core.parsePgn(p2)[0];
    const c2 = new Chess('chess', fen);
    ok('annotated PGN: a FEN start with black to move opens "30... O-O-O" and replays',
       /\n30\.\.\. O-O-O 31\. O-O \*/.test(p2) && r2 && r2.moves.every(m => !!c2.move(m.san)), p2);
    ok('annotated PGN: mate-in-0 writes no eval rather than "#0"',
       !/%eval #-?0\b/.test(Core.annotatedPgn({tags: {}, moves: [{san: 'e4', klass: 'best', cp: MATE}]})));

    // the lichess requests, exactly as sent
    const imp = Core.lichessRequest('import', 'PGN', {token: 'lip_secret'});
    const impHeaders = JSON.stringify(imp.init.headers);
    ok('lichess: the anonymous import goes to /api/import and never carries the token',
       imp.url === 'https://lichess.org/api/import' && imp.init.method === 'POST' && !/Authorization|lip_secret/.test(impHeaders)
       && imp.init.body.get('pgn') === 'PGN' && !imp.init.body.has('token'), impHeaders);
    const st = Core.lichessRequest('study', 'PGN', {studyId: 'AbCd1234', token: 'lip_x', name: 'N'.repeat(140)});
    ok('lichess: the study import goes to /api/study/{id}/import-pgn with the Bearer token and a <=100-char name',
       st.url === 'https://lichess.org/api/study/AbCd1234/import-pgn' && st.init.headers.Authorization === 'Bearer lip_x'
       && st.init.body.get('pgn') === 'PGN' && st.init.body.get('name').length === 100, st.url);
    const ids = ['https://lichess.org/study/AbCd1234', 'lichess.org/study/AbCd1234/XyZw9876', 'AbCd1234',
                 'https://lichess.org/study/AbCd1234?x=1', 'https://evil.example/study/AbCd1234', 'https://lichess.org/study/short', ''];
    ok('lichess: a study URL or bare id gives the id; another host or a short id gives nothing',
       JSON.stringify(ids.map(Core.lichessStudyId)) === JSON.stringify(['AbCd1234', 'AbCd1234', 'AbCd1234', 'AbCd1234', null, null, null]),
       ids.map(Core.lichessStudyId));
    ok('lichess: only a lichess.org link from the answer is ever opened',
       Core.lichessResultUrl('import', {url: 'https://lichess.org/AbCdEfGh'}) === 'https://lichess.org/AbCdEfGh'
       && Core.lichessResultUrl('import', {url: 'https://evil.example/x'}) === null
       && Core.lichessResultUrl('import', {url: 'https://lichess.org.evil.example/x'}) === null
       && Core.lichessResultUrl('study', {chapters: [{id: 'Ch4pter1'}]}, 'AbCd1234') === 'https://lichess.org/study/AbCd1234/Ch4pter1');
    // the contract moved from an English sentence to a registry code the page translates; the sentences
    // themselves are pinned by their registry entries below
    const li = (st, kind, body) => Core.lichessFailure(st, kind, body);
    const liReg = vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8') + ';self.MephistoI18n.ERRORS', vm.createContext({self: {}}));
    ok('lichess: a 403 on the study path is the missing study:write scope, a 401 the token, a 429 the rate limit, anything else carries the status',
       li(403, 'study').code === 'MPH-R07' && /study:write/.test(liReg['MPH-R07'].en) && li(401, 'study').code === 'MPH-R06' && /token/.test(liReg['MPH-R06'].en)
       && li(429, 'import').code === 'MPH-R05' && li(404, 'study').code === 'MPH-R08' && li(403, 'import').code === 'MPH-R09'
       && li(500, 'import', {error: 'boom'}).vars.detail === '500: boom' && li(502, 'import').vars.detail === '502');

    // both grades: the real moveCell / coachGrade, run with and without Explain the moves
    const mctx = vm.createContext({Math});
    vm.runInContext(['tr', 'esc', 'evalLabel'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['CLASS_LABEL', 'classLabel', 'UNGRADED', 'shownClass', 'shownLabel'].map(n => declSrc(rj, n)).join('\n') + '\n'
                    + ['CLASS_BADGE', 'classBadge', 'classIcon', 'arrow'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['LOSS_CAP', 'lossNum', 'coachGrade', 'moveCell'].map(n => declSrc(rj, n)).join('\n') + '\n'
                    + '\nvar report = null;', mctx);
    const cell = (prose, m) => { mctx.__p = prose; mctx.__m = m; return vm.runInContext('report = {prose: __p}; moveCell(__m)', mctx); };
    const alt = {ply: 4, color: 'w', san: 'Nc3', klass: 'mistake', classAlt: 'inaccuracy', cpLoss: 80};
    const withP = cell({got: 3, of: 3, disagreed: 1}, alt);
    ok('both grades: a move the coach graded differently is marked, ours stays the class',
       /rv-c-mistake rv-alt/.test(withP) && /title="Mistake - chess.com&#39;s coach: Inaccuracy - lost 80 centipawns, -80 from White&#39;s view"/.test(withP), withP.slice(0, 160));
    ok('both grades: no marker when Explain the moves did not run, or failed',
       !/rv-alt/.test(cell(null, alt)) && !/rv-alt/.test(cell({error: 'x'}, alt)));
    ok('both grades: no marker when the two grades agree',
       !/rv-alt/.test(cell({got: 1}, {...alt, classAlt: 'mistake'})));
    ok('both grades: the move detail shows the coach grade beside ours',
       /const alt = coachGrade\(played\)/.test(rj) && /tr\('rv\.coach_grade', 'chess\.com\\'s coach:'\)\)\} <span class="rv-klass">\$\{esc\(classLabel\(alt\)\)\}/.test(rj));

    // the share card, drawn on a recording context in both themes
    const W = 1200, H = 630;
    const recorder = () => {
        const calls = [];
        let size = 10;
        const r = {calls, textAlign: 'left', globalAlpha: 1, fillStyle: '', textBaseline: '',
            set font(f) { this._f = f; size = +(/(\d+)px/.exec(f) || [0, 10])[1]; }, get font() { return this._f; },
            // generous glyph width, so a pass here holds for real fonts too
            measureText: (s) => ({width: String(s).length * size * 0.62}),
            fillRect(x, y, w, h) { calls.push({op: 'rect', x, y, w, h, fill: this.fillStyle}); },
            fillText(s, x, y) { calls.push({op: 'text', s, x, y, size, align: this.textAlign, fill: this.fillStyle, w: String(s).length * size * 0.62}); },
            beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, arc() {}, fill() {}, stroke() {},
        };
        return r;
    };
    const sctx = vm.createContext({Math, String});
    vm.runInContext(['drawShareCard'].map(n => declSrc(rj, n)).join('\n') + '\n', sctx);
    const order = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced', 'inaccuracy', 'mistake', 'miss', 'blunder'];
    const all = Object.fromEntries(order.map((k, i) => [k, i + 1]));
    const data = {white: 'GM Maximilian Very-Long-Surname-For-Testing (2850)', black: 'Bob (1500)', result: '1/2-1/2',
                  opening: 'Sicilian Defense: Najdorf Variation, English Attack, Anti-English with a very long tail name',
                  date: '01.09.2026', event: '', acc: {w: 87.34, b: null}, counts: {w: all, b: {best: 3}},
                  order, labels: Object.fromEntries(order.map(k => [k, k[0].toUpperCase() + k.slice(1)])),
                  evals: [0, 30, -50, 400, MATE - 2, -200]};
    for (const [theme, pal] of [['light', {bg: '#ffffff', text: '#14171a', dim: '#4a5057', mute: '#8b9198', hair: '#eceef0', line: '#dcdfe3', cls: {}}],
                                ['dark', {bg: '#16171b', text: '#e8eaec', dim: '#b7bbc0', mute: '#6b7079', hair: '#26282d', line: '#34353d', cls: {}}]]) {
        const rec = recorder();
        sctx.__c = rec; sctx.__d = data; sctx.__p = pal;
        vm.runInContext('drawShareCard(__c, __d, __p)', sctx);
        const texts = rec.calls.filter(x => x.op === 'text');
        const first = rec.calls[0];
        ok(`share card (${theme}): painted on the page's own background`,
           first && first.op === 'rect' && first.w === W && first.h === H && first.fill === pal.bg);
        const outside = texts.filter(t => {
            const left = t.align === 'center' ? t.x - t.w / 2 : t.align === 'right' ? t.x - t.w : t.x;
            return left < 0 || left + t.w > W || t.y - t.size < 0 || t.y > H;
        });
        ok(`share card (${theme}): every string lands inside the 1200x630 card`, !outside.length, outside.map(t => t.s));
        const overlap = texts.filter(t => t.align === 'left' && t.x < 600 && t.x + t.w > 560 && t.y > 100 && t.y < 300);   // below the full-width top line
        ok(`share card (${theme}): a long name or opening is cut with an ellipsis, not run into the other column`,
           !overlap.length && texts.some(t => /Maximilian.*…$/.test(t.s)) && texts.some(t => /^Sicilian.*…$/.test(t.s)),
           overlap.map(t => t.s));
        const s = texts.map(t => t.s);
        ok(`share card (${theme}): players, result, both accuracies, counts and opening are on it`,
           s.includes('Bob (1500)') && s.includes('½-½') && s.includes('87.3%') && s.includes('n/a')
           && order.every(k => s.includes(data.labels[k])) && s.includes('11') && s.includes('3'), s);
        ok(`share card (${theme}): no text is drawn in the background colour, nothing under 18px`,
           texts.every(t => t.fill !== pal.bg && t.size >= 18));
    }

    // every string the share row uses exists in all 14 locales
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const block = html.slice(html.indexOf('id="rv_share"'), html.indexOf('id="rv_share_status"'));
    const keys = [...block.matchAll(/data-i18n(?:-tip|-ph)?="([^"]+)"/g)].map(m => m[1]);
    const locDir = ROOT + '/src/i18n/locales/';
    const missing = [];
    for (const f of fs.readdirSync(locDir).filter(f => f.endsWith('.json'))) {
        const d = JSON.parse(fs.readFileSync(locDir + f, 'utf8'));
        for (const k of keys) if (!d[k]) missing.push(f + ':' + k);
        if (!/study:write/.test(d['set.tip.lichess_token'] || '')) missing.push(f + ':set.tip.lichess_token scope advice');
    }
    ok(`share row: all ${keys.length} strings translated in all 14 locales, token tip names study:write`,
       keys.length >= 9 && fs.readdirSync(locDir).filter(f => f.endsWith('.json')).length === 14 && !missing.length, missing);
}
// ==== END AGENT REVIEW CHECKS ====
{
    // Game accuracy: the volatility window is over WHITE's win%, not the mover's. Plies 0-19 are a
    // steady +3 (white 78%) where white plays perfectly; plies 20-39 swing 90/10 from white's view
    // every ply (so each MOVER sits at a steady 90) and white plays at 40. Lichess weights the
    // swinging half heavily; the old mover-relative window saw the steady half as volatile (78/22)
    // and the swinging half as calm, and scored 72.9. Weighted toward the 40s it lands under the
    // harmonic mean (57.1): 52.9 measured.
    console.log('\ngame accuracy volatility window:');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const moves = [];
    for (let i = 0; i < 40; i++) {
        const color = i % 2 ? 'b' : 'w';
        const white = i < 20 ? 78 : (i % 2 ? 10 : 90);
        moves.push({ply: i, color, winBefore: color === 'w' ? white : 100 - white,
                    acc: color === 'w' ? (i < 20 ? 100 : 40) : 90});
    }
    const acc = c.MephistoReviewCore.accuracyFor(moves, 'w');
    const okW = acc > 45 && acc < 57;
    if (!okW) fails++;
    console.log(`${okW ? 'ok  ' : 'FAIL'} accuracy weights the white-view swings, not the mover-view flips (got ${acc && acc.toFixed(1)})`);
    // an unanalysed move (winBefore undefined) still drops out of the window instead of NaN-ing it
    moves[25].winBefore = undefined;
    const acc2 = c.MephistoReviewCore.accuracyFor(moves, 'w');
    if (!Number.isFinite(acc2)) fails++;
    console.log(`${Number.isFinite(acc2) ? 'ok  ' : 'FAIL'} ...and an unanalysed position in the window is skipped, not NaN`);
}

{
    // Stop during the chess.com-classifier run with their Stockfish: a cancelled sfSearch resolves
    // normally, so the run must check `cancel` itself before assemble / eeRun, or the half-searched
    // game is classified and shown as a complete report. Pinned from the source (DOM + sandbox).
    console.log('\nchess.com classifier run honours Stop:');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const s0 = rj.indexOf('await sfSearch(sf, positions'), s1 = rj.indexOf('built = assemble(', s0);
    const okS = s0 > 0 && s1 > s0 && /if \(cancel\) throw new Error\('stopped'\);/.test(rj.slice(s0, s1))
        && /eeSay\(cancel \? stoppedNote\(\)/.test(rj.slice(s1));
    if (!okS) fails++;
    console.log(`${okS ? 'ok  ' : 'FAIL'} a cancelled search throws before assemble, and the catch reports "Stopped."`);
}

{
    // A review page revisited mid-run: the router re-injects review.html (rv_stop disabled, rv_run
    // enabled) while the module keeps running, so onInit has to reflect the live run or it cannot
    // be stopped. Pinned from the source (onInit needs the whole page).
    console.log('\nreview page revisited mid-run:');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const init = ['ReviewPage', 'restoreReport'].map(n => declSrc(rj, n)).join('\n');
    const okR = /\n {8}restoreReport\(\);\n {8}restoreStatusLines\(eeRow\.ready, charmRow\.ready\);\n/.test(init) && /if \(running\) \{\s*\$\('rv_run'\)\.disabled = true;\s*if \(\$\('rv_run_all'\)\) \$\('rv_run_all'\)\.disabled = true;\s*\$\('rv_stop'\)\.disabled = false;/.test(init);
    if (!okR) fails++;
    console.log(`${okR ? 'ok  ' : 'FAIL'} onInit re-enables Stop and disables Analyse while a run is live`);
}

{
    // A chess.com online review (ccr) has no cp losses. buildCcrReport wrote cpLoss 0 on every move,
    // so Fit Humanize read the player as 100% best; and a route change re-drew the report through
    // renderReport, which re-enabled Export/Fit and emptied the PGN box. The REAL buildCcrReport,
    // fitHumanize and renderReport run here with the DOM stubbed.
    console.log('\nchess.com online review report:');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const els = {};
    c.els = els;
    vm.runInContext('const Core = self.MephistoReviewCore; const MephistoConfig = {get: () => null};'
        + 'let report = null; const calls = [];'
        + 'const $ = (id) => els[id] || (els[id] = {disabled: false, classList: {add() {}, remove() {}}, scrollIntoView() {}});'
        + 'const document = {querySelector: () => null};'
        + 'for (const f of ["renderHeader", "renderCards", "renderGraph", "renderTurning", "renderTimeCards", "renderMoves",'
        + ' "renderIndicators", "renderHumanReport", "renderStrength", "ensureBoard", "showPly"]) this[f] = () => calls.push(f);\n'
        + ['FIT_ORDER', 'fitHumanize'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['renderReport'].map(n => declSrc(rj, n)).join('\n') + '\n'
        + ['CCR_CLASS', 'renderCcrReview', 'ccrLines', 'tryMove', 'buildCcrReport'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['renderCcrReport'].map(n => declSrc(rj, n)).join('\n') + '\n'
        + ['countClasses'].map(n => declSrc(rj, n)).join('\n') + '\n', c);
    const pgn = '[White "A"]\n[Black "B"]\n\n1. e4 e5 2. Nf3 Nc6 *';
    const review = {moves: [{classification: 1, cp: 30}, {classification: 1, cp: 25}, {classification: 1, cp: 30}, {classification: 1, cp: 20}]};
    c.review = review; c.pgn = pgn;
    const r = vm.runInContext('report = buildCcrReport(review, pgn); report', c);
    const okA = r && r.moves.length === 4 && r.moves.every(m => m.cpLoss == null) && r.pgnText === pgn
        && vm.runInContext('fitHumanize(report.moves, "w")', c) === null;
    if (!okA) fails++;
    console.log(`${okA ? 'ok  ' : 'FAIL'} a ccr report carries no fake cp losses (Fit finds nothing to fit) and keeps its PGN`);
    vm.runInContext('renderReport()', c);
    const drawn = vm.runInContext('calls.slice()', c);
    const okB = els.rv_fit.disabled === true && els.rv_export.disabled === true
        && !drawn.includes('renderIndicators') && drawn.includes('renderMoves');
    if (!okB) fails++;
    console.log(`${okB ? 'ok  ' : 'FAIL'} re-rendering a ccr report keeps it a ccr report: Export and Fit stay disabled`);
    // and an engine report with real cp losses still gets Fit
    vm.runInContext('report = {moves: [{color: "w", cpLoss: 12}], opts: {}}; renderReport();', c);
    const okC = els.rv_fit.disabled === false && els.rv_export.disabled === false;
    if (!okC) fails++;
    console.log(`${okC ? 'ok  ' : 'FAIL'} ...while an engine report with cp losses still enables Fit and Export`);
}

{
    // Review PV list mate sign. WASM lines carry `mate` side-to-move relative, native-host lines
    // white-relative (python-chess .white()); both carry a white-relative cp with the distance in it.
    // The list flipped `mate` by turn, so a native "Black mates in 3" printed #3. Black to move and
    // mating in 3, through each engine's REAL line mapper, must print #-3 in the list.
    console.log('\nreview PV list mate sign:');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const t0 = ej.indexOf('    toLine(l, turn) {'), t1 = ej.indexOf('\n    }\n', t0);
    vm.runInContext('const Core = self.MephistoReviewCore;\n'
        + declSrc(rj, 'scoreText')
        + 'function ' + ej.slice(t0, t1).trim() + '\n}', c);
    const wasmCp = vm.runInContext('Core.toWhiteCp(undefined, 3, "b")', c);             // UCI: score mate 3
    const nativeCp = vm.runInContext('toLine({mate: -3, pv: []}, "b").cp', c);           // host: .white() -> -3
    const lineCall = /rv-score">\$\{esc\(scoreText\(l\.cp\)\)\}/.test(rj);
    const got = [vm.runInContext(`scoreText(${wasmCp})`, c), vm.runInContext(`scoreText(${nativeCp})`, c)];
    const okM = t0 > 0 && lineCall && got[0] === '#-3' && got[1] === '#-3';
    if (!okM) fails++;
    console.log(`${okM ? 'ok  ' : 'FAIL'} a Black mate-in-3 prints #-3 from both WASM and native lines (got ${got}, list reads cp: ${lineCall})`);
}

{
    // [%emt] is time SPENT on a move, [%clk] the clock LEFT. Both were read into `clk`, so an emt
    // game's think times came out as differences of spends (5s, 3s, 12s -> null, null, 0). The REAL
    // parser, buildPositions and fillThinkTime run here.
    console.log('\nPGN [%emt] vs [%clk]:');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    vm.runInContext('const Core = self.MephistoReviewCore; const RV_FAIRY_ONLY = [];\n'
        + ['buildPositions', 'tryMove', 'fillThinkTime'].map(n => declSrc(rj, n)).join('\n'), c);
    const secs = (pgn) => vm.runInContext(`(() => { const {moves} = buildPositions(Core.parsePgn(${JSON.stringify(pgn)})[0]);
        fillThinkTime(moves, 0); return moves.map(m => [m.clk, m.seconds]); })()`, c);
    const emt = secs('1. e4 {[%emt 0:00:05]} e5 {[%emt 0:00:03]} 2. Nf3 {[%emt 0:00:12]} *');
    const clk = secs('1. e4 {[%clk 0:03:00]} e5 {[%clk 0:03:00]} 2. Nf3 {[%clk 0:02:50]} *');
    eq('[%emt] is the think time itself, never a clock', emt, [[null, 5], [null, 3], [null, 12]]);
    eq('[%clk] keeps its meaning: the clock left, differenced per side', clk, [[180, null], [180, null], [170, 10]]);
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // three-check: Fairy wants "W+B" checks-left after the en-passant square; "+W+B" there shifted the move counters (start = mate in 6)
    for (const f of ['/src/options/pages/review/review.js', '/src/options/pages/analysis/analysis.js']) {
        const s = fs.readFileSync(ROOT + f, 'utf8');
        const c = vm.createContext({}); vm.runInContext(declSrc(s, 'threeCheckCounts') + '\n', c);
        const t = (fen) => JSON.stringify(vm.runInContext(`threeCheckCounts(${JSON.stringify(fen)})`, c));
        const S = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -';
        ok(`${f.split('/').pop()}: three-check counters read as checks LEFT from both spellings, and stripped for chess.js`,
           t(S + ' 2+3 0 1') === JSON.stringify({left: {w: 2, b: 3}, fen: S + ' 0 1'}) && t(S + ' 0 1 +1+0') === JSON.stringify({left: {w: 2, b: 3}, fen: S + ' 0 1'})
           && t(S + ' 0 1') === JSON.stringify({left: {w: 3, b: 3}, fen: S + ' 0 1'}), [t(S + ' 2+3 0 1'), t(S + ' 0 1 +1+0')]);
        ok(`${f.split('/').pop()}: the engine FEN carries the counter without a leading plus`, /parts\.splice\(4, 0, `\$\{c?h?e?c?k?s?\.?w\}\+\$\{c?h?e?c?k?s?\.?b\}`\)/.test(s) && !/parts\.splice\(4, 0, `\+/.test(s));
    } }
// ---- OPT-3: Game Review keeps the chosen engine across a page open ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const body = declSrc(src, 'updateEngineOptions');
    const run = (nativeAvailable, stored) => {
        const writes = [];
        const ENGINES = [{id: 'sf19', label: 'a', kind: 'wasm'}, {id: 'sf18', label: 'b', kind: 'wasm'}, {id: 'nat', label: 'c', kind: 'native'}];
        const sel = {value: '', innerHTML: '', get options() {
            return ENGINES.map(e => ({value: e.id, disabled: e.kind === 'native' && nativeAvailable && !nativeAvailable[e.id]})); }};
        vm.runInNewContext(declSrc(src, 'tr') + '\n' + body + '; updateEngineOptions();', {ENGINES, nativeAvailable, esc: s => s, tr: (k, d) => d, $: () => sel,
            cfg: () => stored, setCfg: (k, v) => writes.push(v)});
        return {value: sel.value, writes};
    };
    let r = run(null, 'sf18');
    ok('an empty select takes the stored engine and writes nothing', r.value === 'sf18' && r.writes.length === 0, r);
    r = run({nat: false}, 'nat');
    ok('a stored native engine whose host is gone falls back, and only that writes', r.value === 'sf19' && r.writes.join() === 'sf19', r);
}
// ---- OPT-4: Fit Humanize turns off what would ignore it ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('the fit switches Play-like matching off, and says so',
       /setCfg\('humanize_match', false\);\s*fitSay\(tr\('rv\.fit_done', 'Fitted from \{n\} moves - Play-like matching off', \{n: fit\.n\}\)\);/.test(src));
    ok('SIMP-MODEL: ...and clears a target accuracy, so the settings page\'s Error Model reads Custom mix',
       /setCfg\('humanize_target_acc', 0\);\s*setCfg\('humanize_match', false\);/.test(src));
}
// ---- OPT-8: the classifier search times out on silence, not on a slow position ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    ok('every engine line re-arms the timer', /if \(m\.type === 'line'\) \{[\s\S]{0,300}?bump\(\);\s*if \(onLine\) onLine\(String\(m\.line\)\);/.test(src));
}
// ---- OPT-9: Stop in a batch keeps the finished games ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('a Stop inside a game ends the loop when a game is finished, and says how far it got',
       /catch \(e\) \{[\s\S]{0,200}?if \(cancel && done\.length\) break;[\s\S]{0,1200}?throw e;/.test(src)
       && /else if \(done\.length < n\) note\(tr\('rv\.end_stopped_after', 'Stopped after/.test(src));
}
// ---- OPT-11: chess.com import is newest first ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fetchSrc = declSrc(src, 'fetchChesscom');
    const fn = vm.runInNewContext('(' + fetchSrc + ')', {AbortSignal,
        fetch: async (u) => ({ok: true, json: async () => /archives$/.test(u) ? {archives: ['m9', 'm10']}
            : u === 'm10' ? {games: [{pgn: 'new1'}, {pgn: 'new2'}]}
            : {games: Array.from({length: 45}, (_, i) => ({pgn: 'old' + i}))}})});
    fn('someone').then(s => {
        const list = s.split('\n\n');
        ok('this month leads, newest first, then last month from its end, capped at 40',
           list.length === 40 && list[0] === 'new2' && list[1] === 'new1' && list[2] === 'old44', list.slice(0, 3));
    }).catch(e => ok('fetchChesscom ran', false, String(e)));
    // a month that fails is not an empty month
    (async () => {
        const run = async (answers) => {
            const signals = [], missing = [];
            const f = vm.runInNewContext('(' + fetchSrc + ')', {AbortSignal, tr: (k, d) => d, fetch: async (u, o) => {
                signals.push(!!(o && o.signal));
                const a = /archives$/.test(u) ? {archives: ['https://x/games/2026/11', 'https://x/games/2026/12']} : answers[u.slice(-7)];
                if (a instanceof Error) throw a;
                return typeof a === 'number' ? {ok: false, status: a} : {ok: true, json: async () => a};
            }});
            try { return {pgn: await f('someone', missing), missing, signals}; } catch (e) { return {err: e.message, signals}; }
        };
        const nov = {games: [{pgn: 'nov'}]}, dec = {games: [{pgn: 'dec'}]}, none = {games: []};
        let r = await run({'2026/12': 429, '2026/11': nov});
        ok('IMPORT-MONTH: this month refused, last month listed: the missing month is named', r.pgn === 'nov' && r.missing.join() === '12.2026', r);
        r = await run({'2026/12': dec, '2026/11': new Error('offline')});
        ok('IMPORT-MONTH: ...and so is an older month that failed', r.pgn === 'dec' && r.missing.join() === '11.2026', r);
        r = await run({'2026/12': 429, '2026/11': 429});
        ok('IMPORT-MONTH: both months refused says so, not that there are no games', /rate-limiting/.test(r.err), r);
        r = await run({'2026/12': new Error('timed out'), '2026/11': none});
        ok('IMPORT-MONTH: a month without an answer beside an empty one is said too', /did not answer/.test(r.err), r);
        r = await run({'2026/12': none, '2026/11': none});
        ok('IMPORT-MONTH: two months that are really empty still read as no games', /^No games with a PGN/.test(r.err), r);
        r = await run({'2026/12': dec, '2026/11': nov});
        ok('IMPORT-MONTH: nothing failed: nothing is named, and every request has a time limit',
           r.pgn === 'dec\n\nnov' && r.missing.length === 0 && r.signals.length === 3 && r.signals.every(Boolean), r);
    })().catch(e => { fails++; console.log('FAIL IMPORT-MONTH threw: ' + (e && e.stack || e)); });
}
// ---- OPT-12: a new run hides every section of the old report ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('all five sections', /\['rv-report', 'rv-indicators', 'rv-human', 'rv-strength', 'rv-batch'\]\) \$\(id\)\?\.classList\.add\('hidden'\)/.test(src));
}
// ---- OPT-13: the Game type dropdown follows a 4-player switch ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const body = declSrc(src, 'detectVariantFrom') + '\n';
    const run = (variant, tag) => {
        let store = variant, syncs = 0;
        const ctx = {cfg: () => store, setCfg: (k, v) => { store = v; }, syncGameTypeUi: () => { syncs++; },
            RV_PGN_VARIANTS: {}, RV_PGN4_VARIANTS: {'4pc': true}, looks960: () => false};
        vm.runInNewContext('var is4pcGame = false;' + body + '; this.out = detectVariantFrom(game);',
            Object.assign(ctx, {game: {tags: tag ? {Variant: tag} : {}}}));
        return {store, syncs};
    };
    let r = run('chess', '4pc');
    ok('a PGN4 sets the type and re-syncs the page', r.store === '4pc' && r.syncs === 1, r);
    r = run('4pc', '');
    ok('a normal PGN after one does too', r.store === 'chess' && r.syncs === 1, r);
    r = run('4pc', '4pc');
    ok('no switch, no re-sync', r.store === '4pc' && r.syncs === 0, r);
}
// ---- OPT-14: a PGN with bare move numbers parses ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console: {log() {}}, URLSearchParams};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const parse = (t) => c.MephistoReviewCore.parsePgn(t)[0];
    let g = parse('1 e4 e5 2 Nf3 Nc6 *');
    ok('bare numbers are skipped and every move survives', g.moves.map(m => m.san).join(' ') === 'e4 e5 Nf3 Nc6', g.moves);
    g = parse('1. e4 {first} e5 2 Nf3 {third} Nc6 1-0');
    ok('a real comment still lands on the move before it, past a bare number',
       g.moves[0].comment === 'first' && g.moves[1].comment === '' && g.moves[2].comment === 'third' && g.result === '1-0', g.moves);
}
// ---- OPT-16: returning to Game Review keeps the batch and the run's rating ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('the rating is stamped on the report and read back from it',
       /opts\.humanLevel = level;/.test(src) && /humanLevel: opts\.humanLevel,/.test(src) && /const band = report\.humanLevel \?\? /.test(src));
    ok('re-entry redraws the batch table', /parsePgnBox\(\); \}\s*renderReport\(\);\s*renderBatch\(\);\s*\}/.test(src));
}
// ---- audit 3.1.328 REVIEW-1: the HTML export leaves hidden sections out ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const a = rv.indexOf("wrap.innerHTML = `<div class=\"row\">"), b = rv.indexOf('// the board\'s pieces are extension URLs', a);
    const block = rv.slice(a, b);
    ok('the export removes hidden blocks from the clone instead of un-hiding them',
       /querySelectorAll\('\.hidden'\)\.forEach\(el => el\.remove\(\)\)/.test(block) && !/classList\.remove\('hidden'\)/.test(block));
}
// ---- audit 3.1.328 REVIEW-4: a batch skips a game that will not replay and keeps the rest ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const onRunSrc = declSrc(rv, 'tr') + '\n' + declSrc(rv, 'onRun') + '\n' + declSrc(rv, 'addCoachProse') + '\n' + declSrc(rv, 'noteRunEnd') + KEEP;
    const el = () => ({disabled: false, value: '', classList: {add() {}, remove() {}}, scrollIntoView() {}});
    const run = (bad) => {
        const c = vm.createContext({notes: [], rendered: 0, String, Error, console,
            $: () => el(), note: (t, err) => c.notes.push([t, !!err]), progress() {}, startRig: async () => ({}), disposeRig() {}, settleStopNote() {},
            cfg: k => (k === 'rv_variant' ? 'chess' : false), gameText: g => g.id, eeCached: async () => null,
            renderReport: () => { c.rendered++; }, renderBatch() {}, selectedGame: () => null,
            runReview: async (g) => { if (bad.includes(g.id)) throw Object.assign(new Error('Move 3. Nf6 is not legal'), {replayFailed: true}); return {id: g.id}; }});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, is4pcGame = false, batchReports = null, report = null; var games = [{id: 1}, {id: 2}, {id: 3}];\n' + onRunSrc, c);
        return vm.runInContext('onRun(true)', c).then(() => c);
    };
    Promise.all([run([2]), run([1, 2, 3])]).then(([one, all]) => {
        ok('a batch with one unplayable game keeps the other two and names the skipped one',
           one.batchReports?.length === 2 && one.rendered === 1 && one.notes.some(([t, e]) => e && /Skipped 1 of 3: game 2 \(Move 3/.test(t)), [one.batchReports, one.notes]);
        ok('a batch where nothing replays says so, naming the games', all.rendered === 0 && all.notes.some(([t, e]) => e && /No game could be reviewed: game 1/.test(t)), all.notes);
    });
}
// ---- audit 3.1.328 REVIEW-5: an unclaimed repetition mid-game is not a terminal draw ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    vm.runInContext('const Core = self.MephistoReviewCore; const RV_FAIRY_ONLY = [];\n'
        + ['buildPositions', 'tryMove', 'fillThinkTime'].map(n => declSrc(rj, n)).join('\n'), c);
    const overs = (pgn) => vm.runInContext(`buildPositions(Core.parsePgn(${JSON.stringify(pgn)})[0]).positions.map(p => p.over)`, c);
    // threefold after 4...Ng8 (start position a third time), then the game goes on
    const on = overs('1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8 5. e4 *');
    ok('a threefold the game played past is not terminal', on.every(o => o === null), on);
    const end = overs('1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8 1/2-1/2');
    ok('a threefold that ends the game is still a draw', end[end.length - 1] === 'draw' && end.slice(0, -1).every(o => o === null), end);
    const mate = overs('1. f3 e5 2. g4 Qh4# 0-1');
    ok('a mate at the end is untouched', mate[mate.length - 1] === 'mate', mate);
}
// ---- audit 3.1.328 REVIEW-6: a 4-player run hides and drops the previous two-player report ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const onRunSrc = declSrc(rv, 'tr') + '\n' + declSrc(rv, 'onRun') + '\n' + declSrc(rv, 'addCoachProse') + '\n' + declSrc(rv, 'noteRunEnd') + KEEP;
    const hidden = new Set();
    const c = vm.createContext({String, $: (id) => ({classList: {add: (k) => hidden.add(id)}}), cfg: () => 'chess', note() {}, ran4: 0});
    vm.runInContext('var running = false, cancel = false, ccrInFlight = false, is4pcGame = true, batchReports = [1], report = {old: 1}; var games = [{}];\n'
        + 'function run4pcReview() { ran4++; }\n' + onRunSrc, c);
    vm.runInContext('onRun()', c);
    ok('the old report sections are hidden and the report dropped before the 4-player lane runs',
       c.ran4 === 1 && ['rv-report', 'rv-indicators', 'rv-human', 'rv-strength', 'rv-batch'].every(id => hidden.has(id))
       && vm.runInContext('report === null && batchReports === null', c), [...hidden]);
}
// ---- audit 3.1.328 REVIEW-7: typing a fractional budget is not rewritten mid-entry ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const syncSrc = declSrc(rv, 'syncLimitUi');
    const els = {rv_limit_kind: {value: 'time'}, rv_limit_num: {value: ''}, rv_limit_value: {value: ''}};
    const saved = {};
    const c = vm.createContext({$: id => els[id], isFinite, parseFloat, Math, String, storedFor: () => 1000, DEPTH_DEFAULT: 20, TIME_DEFAULT_MS_UI: 1000,
        setCfg: (k, v) => { saved[k] = v; }, PER_KIND_KEY: {time: 'rv_limit_time', depth: 'rv_limit_depth'}, updateEngineOptions() {}});
    vm.runInContext(syncSrc, c);
    const type = (v) => { els.rv_limit_num.value = v; c.syncLimitUi(true, true); return els.rv_limit_num.value; };
    ok('typing 0 leaves the box at 0 (not 0.1) and stores the clamped 100 ms', type('0') === '0' && saved.rv_limit_value === 100, [els.rv_limit_num.value, saved.rv_limit_value]);
    ok('typing 1.5 stores 1500 ms with the box untouched', type('1.5') === '1.5' && saved.rv_limit_value === 1500, saved.rv_limit_value);
    saved.rv_limit_value = 'kept';
    ok('an unparseable partial stores nothing', type('') === '' && saved.rv_limit_value === 'kept');
    els.rv_limit_num.value = '0'; c.syncLimitUi(true);
    ok('change still clamps and writes back', els.rv_limit_num.value === '0.1' && saved.rv_limit_value === 100, els.rv_limit_num.value);
}
// ---- audit 3.1.328 REVIEW-8: Fit Humanize counts the engine's own move as top ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fitSrc = declSrc(rv, 'fitHumanize');
    const c = vm.createContext({MephistoConfig: {get: () => undefined}, Number, Math, parseFloat,
        FIT_ORDER: ['second', 'third', 'fourth', 'inaccuracy', 'mistake', 'blunder']});
    vm.runInContext(fitSrc, c);
    const moves = [{color: 'w', cpLoss: 6, rank: 1}, {color: 'w', cpLoss: 0, rank: 1}, {color: 'w', cpLoss: 12, rank: 2}, {color: 'w', cpLoss: 3, rank: null}];
    const r = c.fitHumanize(moves, 'w');
    ok('a rank-1 move with a few cp of drift is top, a rank-2 move still lands in second', r.pct.top === 50 && r.pct.second === 50, r.pct);
}
// ---- audit 3.1.328 REVIEW-9: a failed or stopped engine pass keeps its own status line ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // runReview from the engine pass's end to its own
    const whole = declSrc(rv, 'runReview'), block = whole.slice(whole.indexOf('    let engineFailed = false;'), whole.lastIndexOf('}'));
    let rejectHuman;
    const c = vm.createContext({notes: [], tr: (k, d) => d, total: 0, beside: false, sweepMax: 0, cancel: false, moves: [{uci: 'e2e4'}, {uci: 'e7e5'}], positions: [{fen: 'a', turn: 'w'}, {fen: 'b', turn: 'b'}],
        note: (t) => c.notes.push(t), Promise, Error,
        rig: {human: {analyse: () => new Promise((_, rej) => { rejectHuman = rej; })}},
        enginePass: Promise.reject(new Error('the engine stopped answering after 180s'))});
    c.enginePass.catch(() => {});
    vm.runInContext('result = (async () => {\n' + block + '\n})();', c);
    c.result.then(() => ok('engine failure rethrows', false), (e) => {
        rejectHuman(new Error('engine disposed'));   // what disposeRig does in onRun's finally
        setTimeout(() => ok('the human pass catch says nothing after the engine pass failed',
            /180s/.test(e.message) && c.notes.length === 0, c.notes), 0);
    });
}
// ---- audit 3.1.328 REVIEW-10: a fairy variant shows Fairy-Stockfish without saving it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const body = declSrc(rv, 'rvModeSync');
    const m = /const esel = \$\('rv_engine'\);[\s\S]*?\n    \}\n/.exec(body);
    ok('rvModeSync never writes rv_engine', /const fourPc = variant === '4pc';/.test(body) && !/setCfg\('rv_engine'/.test(body), body.length);
    if (m) {
        const sel = {value: 'stockfish-native'};
        let variant = 'crazyhouse';
        const run = () => vm.runInContext(m[0], vm.createContext({$: () => sel, RV_FAIRY_ONLY: ['crazyhouse'], RV_FAIRY_ENGINE: 'fairy-stockfish-14', rvChessVariant: () => variant, cfg: () => 'stockfish-native', String}));
        run(); const onFairy = sel.value;
        variant = 'chess'; run();
        ok('the select shows Fairy for crazyhouse and the stored engine again for chess', onFairy === 'fairy-stockfish-14' && sel.value === 'stockfish-native', [onFairy, sel.value]);
    } else ok('the shown-engine block is present', false);
}
// ---- audit 3.1.328 REVIEW-11: the exported Eval column is White's view on both sides' rows ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const exportSrc = ['LOSS_CAP', 'lossNum', 'exportMoveTable'].map(n => declSrc(rv, n)).join('\n') + '\n';
    const c = vm.createContext({esc: s => String(s), moveLabel: m => m.san, CLASS_LABEL: {}, scoreText: cp => (cp >= 0 ? '+' : '') + (cp / 100).toFixed(2),
        uciToSan: () => '', Core: {phaseOf: () => ''}, String,
        // three positions: the Eval column reads the one after each move (REVIEW2-VIS-2)
        report: {phases: {}, positions: [{lines: [{cp: 200}]}, {lines: [{cp: 200}]}, {lines: [{cp: 200}]}],
                 moves: [{ply: 0, san: 'e4', color: 'w', evalBefore: 200}, {ply: 1, san: 'e5', color: 'b', evalBefore: -200}]}});
    const ungradedSrc = ['tr', 'classLabel', 'UNGRADED', 'shownClass', 'shownLabel'].map(n => declSrc(rv, n)).join('\n');
    vm.runInContext(ungradedSrc + '\n' + exportSrc, c);
    const html = String(vm.runInContext('exportMoveTable()', c));
    ok('White +2 reads +2.00 on both rows', (html.match(/\+2\.00/g) || []).length === 2 && !/-2\.00/.test(html), html.slice(0, 300));
    // REVIEW-UNGRADED: a move with no grade reads "Not graded" in the neutral class, never Good
    ok('REVIEW-UNGRADED: an ungraded move is exported as Not graded, not Good',
       (html.match(/class="rv-c-ungraded"><b>Not graded<\/b>/g) || []).length === 2 && !/rv-c-good/.test(html), html.slice(0, 300));
    ok('REVIEW-UNGRADED: the move list and the detail line use the same fallback, and the CSS has the class in both themes',
       !/klass \|\| 'good'/.test(rv) && (rv.match(/shownClass\((m|played)\)/g) || []).length >= 3
       && /\.rv-c-ungraded\s+\{ --rv-c:/.test(fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8'))
       && /html\.dark \.rv-c-ungraded/.test(fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8')));
}
// ---- audit 3.1.328 REVIEW-12: Review's key and resize handlers stand down on other pages ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const onKeySrc = declSrc(rv, 'boardOnScreen') + '\n' + declSrc(rv, 'onKey') + '\n';
    let present = false, stepped = 0, prevented = 0;
    const c = vm.createContext({report: {positions: [1, 2, 3]}, cursor: 1, innerHeight: 800, showPly: () => { stepped++; },
        $: () => (present ? {getBoundingClientRect: () => ({top: 100, bottom: 500})} : null)});
    vm.runInContext(onKeySrc, c);
    const key = (k) => c.onKey({key: k, target: {matches: () => false}, preventDefault: () => { prevented++; }});
    key('Home'); key('End');
    ok('on another page Home/End are left to that page', stepped === 0 && prevented === 0, [stepped, prevented]);
    present = true; key('Home');
    ok('on the Review page Home still steps the board', stepped === 1 && prevented === 1);
    ok('the resize redraw checks the graph is on the page', /if \(report && \$\('rv_graph'\)\) \{ renderGraph\(\); setGraphCursor\(\); \}/.test(rv));
}
// ---- audit 3.1.328 REVIEW-13: a chess.com online review clears an earlier batch ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const a = rv.indexOf('const built = buildCcrReport(review, pgn);'), b = rv.indexOf('renderCcrReport($(\'rv_ccr_strength\').value);', a);
    ok('the online path drops batchReports and re-renders the batch section before drawing',
       /batchReports = null;\s*report = built;\s*renderBatch\(\);/.test(rv.slice(a, b)), rv.slice(a, b));
}
// ---- audit 3.1.328 REVIEW-14: the classifier fallback names the engine that searched ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const en = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const ee = /const EE_ENGINE = '([^']+)';/.exec(rv)?.[1];
    const label = new RegExp(`\\{id: '${ee}', label: '([^']+)'`).exec(en)?.[1];
    ok('no hard-coded engine name left in the classifier strings, and EE_ENGINE has a label to read',
       !/'[^']*\(Stockfish 18 Small\)'|fed our Stockfish 18 Small/.test(rv) && /our engine \(\{engine\}\), v\{v\}\.', \{engine: eeEngineLabel\(\)/.test(rv) && !!label, [ee, label]);
}
// ---- audit 3.1.328 REVIEW-16: a lichess "From Position" game is reviewable ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const pgnVarSrc = declSrc(rv, 'RV_PGN_VARIANTS');
    const map = vm.runInNewContext(pgnVarSrc.replace('const RV_PGN_VARIANTS =', '(') .replace(/};$/, '})'));
    ok('"From Position" maps to standard chess', map['from position'] === 'chess', map['from position']);
}
// ---- audit 3.1.329 REVIEW-2: a batch skips only a game that will not replay; an engine failure ends it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const el = () => ({disabled: false, value: '', classList: {add() {}, remove() {}, toggle() {}}, scrollIntoView() {}});
    const els = {};
    const mk = (extra, withRunReview = false) => {
        const c = vm.createContext({console, Promise, setTimeout, Error, String, Object, Math,
            $: (id) => (els[id] = els[id] || el()), cfg: (k) => ({rv_explain: false, rv_variant: 'chess', rv_book: false}[k]),
            note: (t, err) => { c.notes.push([t, !!err]); }, progress() {}, renderReport() {}, renderBatch() {}, disposeRig() {}, settleStopNote() {}, gameText: () => '',
            run4pcReview() {}, selectedGame: () => c.games[0], notes: [], ...extra});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, is4pcGame = false;\n'
            + fn('tr') + fn('onRun') + fn('addCoachProse') + fn('noteRunEnd') + KEEP + (withRunReview ? '\n' + fn('runReview') : ''), c);
        return c;
    };
    (async () => {
        // the batch loop: game 2's engine fails; game 3 must never be asked
        const asked = [];
        const c = mk({games: [{n: 1}, {n: 2}, {n: 3}], startRig: async () => ({}),
            runReview: async (g) => { asked.push(g.n); if (g.n === 2) throw new Error('the native host did not answer this position'); return {n: g.n}; }});
        await c.onRun(true);
        ok('REVIEW-2: an engine failure ends the batch: the next game is not started', asked.join() === '1,2', asked);
        ok('...the finished game is kept as the report and the note names the failure',
           c.report && c.report.n === 1 && c.notes.some(([t, e]) => e && /engine failed in game 2 \(the native host did not answer/.test(t)), [c.report, c.notes]);
        // a replay failure is still skipped and the batch goes on
        asked.length = 0;
        const c2 = mk({games: [{n: 1}, {n: 2}, {n: 3}], startRig: async () => ({}),
            runReview: async (g) => { asked.push(g.n); if (g.n === 2) throw Object.assign(new Error('Invalid move: Nf9'), {replayFailed: true}); return {n: g.n}; }});
        await c2.onRun(true);
        ok('REVIEW-2: a game that will not replay is still skipped, and the batch goes on', asked.join() === '1,2,3' && c2.report.n === 3
           && c2.notes.some(([t]) => /Skipped 1 of 3: game 2 \(Invalid move: Nf9\)/.test(t)), [asked, c2.notes]);
        // the real runReview marks a replay failure, and only that
        const c3 = mk({buildPositions: () => { throw new Error('Invalid move: Nf9'); }}, true);
        let e3 = null; try { await c3.runReview({tags: {}}, {opts: {}}, () => {}); } catch (e) { e3 = e; }
        ok('REVIEW-2: runReview tags a replay failure as one', e3 && e3.replayFailed === true && /Nf9/.test(e3.message), e3 && e3.message);
        // the pool: one worker fails, the other takes no further position
        const calls = {a: 0, b: 0};
        const ea = {analyse: async () => { calls.a++; throw new Error('engine disposed'); }};
        const eb = {analyse: async () => { calls.b++; await new Promise(r => setTimeout(r, 5)); return {lines: [], depth: 1}; }};
        const positions = Array.from({length: 6}, () => ({fen: 'x', turn: 'w'}));
        const c4 = mk({buildPositions: () => ({positions, moves: []}), fillThinkTime() {}, incrementFromTimeControl: () => 0, strengthKind: () => null}, true);
        let e4 = null; try { await c4.runReview({tags: {}}, {opts: {}, engines: [ea, eb]}, () => {}); } catch (e) { e4 = e; }
        await new Promise(r => setTimeout(r, 60));
        ok('REVIEW-2: after one worker fails the other takes no further position', e4 && !e4.replayFailed && calls.a === 1 && calls.b === 1, [calls, e4 && e4.message]);
    })();
}
// ---- audit 3.1.329 REVIEW-3: a new run drops the old report, so Export and a revisit cannot show it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const onRunSrc = declSrc(rj, 'tr') + '\n' + declSrc(rj, 'onRun') + '\n' + declSrc(rj, 'addCoachProse') + '\n' + declSrc(rj, 'noteRunEnd') + KEEP + '\n';
    const run = (batch, runReview) => {
        const els = {};
        const c = vm.createContext({console, Promise, Error, String, notes: [], seenDuringRun: null,
            $: (id) => (els[id] = els[id] || {disabled: false, value: 'B', classList: {add() {}, remove() {}}, scrollIntoView() {}}),
            cfg: (k) => (k === 'rv_variant' ? 'chess' : false), note: (t, e) => c.notes.push([t, !!e]),
            progress() {}, renderReport() {}, renderBatch() {}, disposeRig() {}, settleStopNote() {}, gameText: () => 'B', run4pcReview() {}, startRig: async () => ({}),
            selectedGame: () => ({id: 'B'}), runReview: async (g) => { c.seenDuringRun = {report: vm.runInContext('report', c), exp: els.rv_export.disabled}; return runReview(g); }});
        els.rv_export = {disabled: false, classList: {add() {}, remove() {}}};   // game A's report is on screen: Export is live
        els.rv_fit = {disabled: false, classList: {add() {}, remove() {}}};
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, is4pcGame = false, report = {game: "A", pgnText: "A"}, batchReports = [{game: "A"}];\n'
            + 'var games = [{id: 1}, {id: 2}];\n' + onRunSrc, c);
        return vm.runInContext(`onRun(${batch})`, c).then(() => ({c, els}));
    };
    Promise.all([
        run(false, async () => { throw new Error('Move 3. Nf6 is not legal'); }),
        run(true, async () => { throw Object.assign(new Error('Move 3. Nf6 is not legal'), {replayFailed: true}); }),
    ]).then(([single, batch]) => {
        ok('REVIEW-3: during the run game A is gone and Export and Fit are off',
           single.c.seenDuringRun.report === null && single.c.seenDuringRun.exp === true && single.els.rv_fit.disabled === true, single.c.seenDuringRun);
        ok('REVIEW-3: a failed single run leaves no report and Export off',
           vm.runInContext('report', single.c) === null && single.els.rv_export.disabled === true, [vm.runInContext('report', single.c), single.els.rv_export.disabled]);
        ok('REVIEW-3: a batch where every game was skipped leaves no report for a revisit to bring back',
           vm.runInContext('report === null && batchReports === null', batch.c) && batch.els.rv_export.disabled === true);
    });
}
// ---- audit 3.1.329 REVIEW-4: page load with a fairy Game type shows Fairy-Stockfish, without saving it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fnOf = (name) => declSrc(rj, name) + '\n';
    // a select that behaves like the real one: a value it has no option for leaves it on ''
    const sel = {opts: [], _v: '', listeners: 0, innerHTML: '', classList: {toggle() {}}, addEventListener() { sel.listeners++; },
        get options() { return sel.opts; }, get value() { return sel._v; }, set value(v) { sel._v = sel.opts.some(o => o.value === v) ? v : ''; }};
    Object.defineProperty(sel, 'innerHTML', {set(h) { sel.opts = [...h.matchAll(/<option value="([^"]+)"( disabled)?/g)].map(m => ({value: m[1], disabled: !!m[2]})); sel._v = sel.opts[0]?.value || ''; }, get() { return ''; }});
    const store = {rv_variant: 'variant', rv_variant_which: 'crazyhouse', rv_mode: 'own', rv_engine: 'sf19-native'};
    const writes = [];
    const c = vm.createContext({console, String, Object,
        ENGINES: [{id: 'sf19-native', label: 'Stockfish 19 (native)', kind: 'native'}, {id: 'fairy-stockfish-14-nnue', label: 'Fairy-Stockfish 14 (WASM)', kind: 'wasm'}],
        nativeAvailable: null, esc: (s) => s, cfg: (k) => store[k], setCfg: (k, v) => { writes.push(k); store[k] = v; },
        $: (id) => (id === 'rv_engine' ? sel : null), document: {querySelectorAll: () => []},
        RV_FAIRY_ONLY: ['crazyhouse', '3check'], RV_FAIRY_ENGINE: 'fairy-stockfish-14-nnue', syncLimitUi() {}, syncBudgetFor4pc() {}, nativeHostAvailable: async () => true});
    vm.runInContext(fnOf('rvChessVariant') + fnOf('updateEngineOptions')
        + declSrc(rj, 'rvModeSync') + '\nrvModeSync();\n' + declSrc(rj, 'wireEngineSelect') + '\nwireEngineSelect();\n', c);
    ok('REVIEW-4: with crazyhouse saved, a fresh page shows Fairy-Stockfish in Review with', sel.value === 'fairy-stockfish-14-nnue', sel.value);
    ok('...and the stored engine is not overwritten', store.rv_engine === 'sf19-native' && !writes.includes('rv_engine'), [store.rv_engine, writes]);
    vm.runInContext("nativeAvailable = {'sf19-native': true}; updateEngineOptions();", c);   // the host probe lands
    ok('...the re-render after the host probe keeps it', sel.value === 'fairy-stockfish-14-nnue' && !writes.includes('rv_engine'), [sel.value, writes]);
    store.rv_variant = 'chess'; vm.runInContext('rvModeSync()', c);
    ok('...and back on Chess the stored engine shows again', sel.value === 'sf19-native', sel.value);
}
// ---- X1-4: a four-player run turns Export and Fit off with the old report, as the two-player lane does ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const onRunSrc = declSrc(rj, 'tr') + '\n' + declSrc(rj, 'onRun') + '\n' + declSrc(rj, 'addCoachProse') + '\n' + declSrc(rj, 'noteRunEnd') + KEEP + '\n';
    const els = {};
    const c = vm.createContext({console, Promise, Error, String, seen: null,
        $: (id) => (els[id] = els[id] || {disabled: false, value: '', classList: {add() {}, remove() {}}}),
        cfg: (k) => (k === 'rv_variant' ? '4pc' : false), note() {},
        run4pcReview: () => { c.seen = {report: vm.runInContext('report', c), exp: els.rv_export.disabled, fit: els.rv_fit.disabled}; }});
    els.rv_export = {disabled: false, classList: {add() {}, remove() {}}};   // a two-player report is on screen: Export is live
    els.rv_fit = {disabled: false, classList: {add() {}, remove() {}}};
    vm.runInContext('var running = false, cancel = false, ccrInFlight = false, is4pcGame = true, report = {game: "A"}, batchReports = null;\n'
        + 'var games = [{id: 1}];\n' + onRunSrc, c);
    vm.runInContext('onRun()', c).then(() => {
        ok('X1-4: a four-player run starts with no report and Export and Fit off (a click there did nothing)',
           c.seen && c.seen.report === null && c.seen.exp === true && c.seen.fit === true, c.seen);
    });
}
// ---- audit 3.1.330 REVIEWB-1: Game Review's crazyhouse engine FEN marks promoted pieces (Q~), and a Q~ start FEN loads ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    let res = null;
    try {
        vm.runInContext("const Core = self.MephistoReviewCore; const RV_FAIRY_ONLY = ['crazyhouse'];\n"
            + ['threeCheckCounts', 'buildPositions', 'tryMove'].map(n => declSrc(rj, n)).join('\n'), c);
        const efens = (pgn) => vm.runInContext(`buildPositions(Core.parsePgn(${JSON.stringify(pgn)})[0], 'crazyhouse').positions.map(p => p.efen)`, c);
        // b7xa8=Q: Fairy-Stockfish 14.0.1 itself answers "Q~6k/8/8/8/8/8/8/K7[R] b - - 0 1" for this line
        const promo = efens('[Variant "Crazyhouse"]\n[SetUp "1"]\n[FEN "r6k/1P6/8/8/8/8/8/K7[] w - - 0 1"]\n\n1. bxa8=Q Kh7 2. Qb7 *');
        const fen = 'r1bqkbnr/pppp1ppp/2n1p3/3Q~4/8/8/PPPP1PPP/RNB1KBNR[Nn] b KQkq - 0 1';
        const loaded = efens(`[Variant "Crazyhouse"]\n[SetUp "1"]\n[FEN "${fen}"]\n\n1... exd5 2. N@c3 *`);
        res = {promo, loaded};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('REVIEWB-1: after b7xa8=Q the review sends the engine Fairy\'s own FEN, the promoted queen marked, and the mark follows the queen',
       JSON.stringify(res?.promo) === JSON.stringify(['r6k/1P6/8/8/8/8/8/K7[] w - - 0 1', 'Q~6k/8/8/8/8/8/8/K7[R] b - - 0 1',
           'Q~7/7k/8/8/8/8/8/K7[R] w - - 1 2', '8/1Q~5k/8/8/8/8/8/K7[R] b - - 2 2']), res);
    ok('...a start FEN with Q~ replays from the right board, keeps the mark, and capturing that queen pockets a pawn',
       JSON.stringify(res?.loaded) === JSON.stringify(['r1bqkbnr/pppp1ppp/2n1p3/3Q~4/8/8/PPPP1PPP/RNB1KBNR[Nn] b KQkq - 0 1',
           'r1bqkbnr/pppp1ppp/2n5/3p4/8/8/PPPP1PPP/RNB1KBNR[Nnp] w KQkq - 0 2', 'r1bqkbnr/pppp1ppp/2n5/3p4/8/2N5/PPPP1PPP/RNB1KBNR[np] b KQkq - 1 2']), res);
    ok('...Analysis and Review share one copy of the mark logic (Core.liftPromoted / Core.markPromoted)',
       /Core\.liftPromoted\(/.test(rj) && /Core\.markPromoted\(/.test(rj)
       && /Core\.liftPromoted\(/.test(fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8'))
       && /Core\.markPromoted\(/.test(fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8')));
}
// ---- audit 3.1.330 REVIEWB-2: a promotion stakes the pawn it was, so a defended promotion is not a queen sacrifice ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    const sac = (fen, uci) => vm.runInContext(`self.MephistoClassify.sacrificesMaterial(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(uci)})`, c);
    // 1.b8=Q Rxb8 2.Rxb8: White gives a pawn and wins a rook
    const defended = sac('2r4k/1P6/8/8/8/8/8/1R4K1 w - - 0 1', 'b7b8q');
    // the same promotion with nothing to recapture really does give the pawn away
    const loose = sac('2r4k/1P6/8/8/8/8/8/6K1 w - - 0 1', 'b7b8q');
    ok('REVIEWB-2: a promotion the opponent takes and the mover retakes is not a sacrifice (a pawn for a rook)', defended === false, defended);
    ok('...an undefended promotion taken for free still counts as material offered', loose === true, loose);
}
// ---- audit 3.1.330 REVIEWB-3: a variant review does not use the standard-chess opening table ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    // the REAL runReview, with an engine that answers at once and a table that names every game
    const run = async (variant) => {
        const c = vm.createContext({console, Promise, Error, Object, Math, String,
            cfg: (k) => ({rv_book: true}[k]), note() {}, cancel: false,
            buildPositions: () => ({positions: [{fen: 'a', turn: 'w'}, {fen: 'b', turn: 'b'}], moves: []}),
            fillThinkTime() {}, incrementFromTimeControl: () => 0,
            lookupOpening: async () => ({name: 'Zukertort Opening', plies: 1}),
            assemble: (g, p, m, book) => ({book}), strengthPass: async () => null, strengthKind: () => null});
        vm.runInContext(fn('tr') + fn('runReview'), c);
        const e = {analyse: async () => ({lines: [], depth: 1})};
        try { return (await c.runReview({tags: {}}, {opts: {variant}, engine: e}, () => {})).book; }
        catch (err) { return {err: String(err.message || err)}; }
    };
    const res = {chess: await run('chess'), unset: await run(undefined)};
    for (const v of ['crazyhouse', '3check', 'kingofthehill', 'atomic', 'fischerandom']) res[v] = await run(v);
    ok('REVIEWB-3: a standard game still gets its opening named and its book moves',
       res.chess?.name === 'Zukertort Opening' && res.unset?.name === 'Zukertort Opening', res);
    ok('...crazyhouse, three-check, king of the hill, atomic and Chess960 get no chess opening and no Book moves',
       ['crazyhouse', '3check', 'kingofthehill', 'atomic', 'fischerandom'].every(v => res[v]?.name === null && res[v]?.plies === 0), res);
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    ok('...and the "Name the opening" row stands down for every game type but Chess',
       /<div class="set-row set-toggle" data-for="own local" data-chess-only>\s*<div class="set-lbl">\s*<span data-i18n="rv\.opening_book"/.test(html));
})();
// ---- audit 3.1.330 REVIEWB-4: no sacrifice (so no Brilliant) is claimed under antichess or atomic rules ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    // 1.e3 b5: Black offers the b-pawn to the f1 bishop, which is ordinary antichess play
    const sac = (v) => vm.runInContext(`self.MephistoClassify.sacrificesMaterial(Chess, ${JSON.stringify(v)},
        'rnbqkbnr/pppppppp/8/8/8/4P3/PPPP1PPP/RNBQKBNR b KQkq - 0 1', 'b7b5')`, c);
    const got = {chess: sac('chess'), antichess: sac('antichess'), atomic: sac('atomic')};
    ok('REVIEWB-4: a pawn left en prise is material offered in chess, but antichess and atomic make no sacrifice claim',
       got.chess === true && got.antichess === false && got.atomic === false, got);
}
// ---- audit 3.1.330 REVIEWB-5: one mate score in the lines does not decide the time-vs-difficulty correlation ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const c = {console: {log() {}}};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    let res = null;
    try {
        vm.runInContext('const Core = self.MephistoReviewCore; function cfg() { return null; } function countClasses() { return {}; }\n'
            + declSrc(rj, 'RV_FAIRY_ONLY') + '\n'
            + declSrc(rj, 'LOSS_CAP') + '\n' + declSrc(rj, 'assemble'), c);
        // 29 moves where the think time grows with the gap between the engine's two lines (a human
        // slowing down for the hard ones), then one fast move in a position whose first line is a mate
        res = vm.runInContext(`(() => {
            const S = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
            const positions = [], moves = [];
            for (let i = 0; i < 30; i++) {
                const top = i < 29 ? 10 * i : 99990, second = i < 29 ? 0 : 300;
                positions.push({fen: S, turn: 'w', depth: 12, lines: [{cp: top, pv: ['e2e4']}, {cp: second, pv: ['d2d4']}]});
                moves.push({san: 'e4', uci: 'e2e4', color: 'w', ply: i, seconds: i < 29 ? 2 + i / 2 : 2});
            }
            positions.push({fen: S, turn: 'w', depth: 12, lines: [{cp: 0, pv: ['e2e4']}]});
            const built = assemble({tags: {}}, positions, moves, {plies: 0}, {variant: 'chess', multipv: 2});
            return {r: built.indicators.w.timeVsComplexity, mateGap: moves[29].complexityWin, cpGap: moves[29].complexity};
        })()`, c);
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('REVIEWB-5: a game that took longer on harder positions reads as positive although one mating position was played fast',
       res && res.r > 0.5, res);
    ok('...the mating position counts as a bounded win% gap, while the cp gap (used for the sharp-move count) is kept',
       res && res.mateGap > 0 && res.mateGap <= 100 && res.cpGap === 99690, res);
}
// ---- audit 3.1.330 REVIEWB-6: "Explain the moves" asks chess.com's coach about standard chess games only ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const el = () => ({disabled: false, value: '', classList: {add() {}, remove() {}, toggle() {}}, scrollIntoView() {}});
    // the REAL onRun, one game, Explain on and the explanation engine downloaded
    const run = async (variant, assets = {}) => {
        const els = {}, asked = [];
        const c = vm.createContext({console, Promise, setTimeout, Error, String, Object, Math,
            $: (id) => (els[id] = els[id] || el()), cfg: (k) => ({rv_explain: true, rv_variant: 'chess'}[k]),
            note() {}, progress() {}, renderReport() {}, renderBatch() {}, disposeRig() {}, settleStopNote() {}, gameText: () => '', run4pcReview() {},
            games: [{tags: {}}], selectedGame: () => ({tags: {}}),
            startRig: async () => ({opts: {variant}}),
            runReview: async () => ({positions: [], moves: [], opts: {variant}}),
            eeCached: async () => assets, eeCommands: () => [], eeElo: () => 1500,
            eeRun: async () => { asked.push(variant); return {}; }, applyEeProse: (b) => { b.prose = {ok: true}; }});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, is4pcGame = false;\n'
            + fn('tr') + fn('onRun') + fn('addCoachProse') + fn('noteRunEnd') + KEEP, c);
        await c.onRun();
        const report = vm.runInContext('report', c);
        return {asked: asked.length, prose: report ? report.prose || null : 'no report'};
    };
    const res = {};
    for (const v of ['chess', 'fischerandom', 'crazyhouse', 'atomic']) res[v] = await run(v);
    ok('REVIEWB-6: a standard game still gets chess.com\'s commentary', res.chess.asked === 1 && res.chess.prose?.ok === true, res);
    ok('...a Chess960, crazyhouse or atomic game is never handed to the standard-chess coach',
       ['fischerandom', 'crazyhouse', 'atomic'].every(v => res[v].asked === 0 && res[v].prose === null), res);
    const nodl = await run('chess', null);
    ok('...an engine that is not downloaded asks nothing and says so in the report', nodl.asked === 0 && /not downloaded/.test(nodl.prose?.error || ''), nodl);
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const row = /<div class="set-row"([^>]*)>\s*<div class="set-lbl">\s*<span[^>]*\s+data-tooltip="Adds chess\.com's coach commentary/.exec(html);
    ok('...and its settings row stands down for other game types and shows only in the own-engine review, the one run that reads it (3.1.333 REVIEW-14)',
       !!row && /data-chess-only/.test(row[1]) && /data-for="own"/.test(row[1]), row && row[1]);
})();
// ---- audit 3.1.330 REVIEWB-7: an annotation glyph standing alone in the movetext is not read as a move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const sans = (pgn) => c.MephistoReviewCore.parsePgn(pgn)[0].moves.map(m => m.san);
    const a = sans('1. e4 ! e5 2. Nf3 +- Nc6 *');
    const b = sans('1. e4 ?! e5 !! 2. Nf3 = Nc6 ± 3. Bb5 +/- a6 ∓ 4. Ba4 -+ Nf6 ∞ *');
    ok('REVIEWB-7: "1. e4 ! e5 2. Nf3 +- Nc6" reads as the four moves it is', JSON.stringify(a) === JSON.stringify(['e4', 'e5', 'Nf3', 'Nc6']), a);
    ok('...and so do ?!, !!, =, ±, +/-, ∓, -+ and ∞ written apart from their move',
       JSON.stringify(b) === JSON.stringify(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6']), b);
    const d = sans('1. e4! e5?! 2. Qh5 Nc6 3. Bc4 Nf6?? 4. Qxf7# 1-0');
    ok('...glyphs attached to a move are still stripped, and check/mate signs on a move stay',
       JSON.stringify(d) === JSON.stringify(['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#']), d);
}
// ---- audit 3.1.330 REVIEWA-1: a 4-player review can be started (Analyse, Stop and Budget stay on screen) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    // The real rvModeSync over the real page: every .rv-mode block and [data-for] row of review.html
    // becomes an element spanning its source range; an id is on screen when neither it nor any
    // enclosing block is hidden.
    const mkEl = (tag, at, end) => {
        const cls = new Set(((tag.match(/class="([^"]*)"/) || [])[1] || '').split(/\s+/).filter(Boolean));
        return {at, end, tag, classList: {toggle(c, on) { on ? cls.add(c) : cls.delete(c); }, add(c) { cls.add(c); },
                                          remove(c) { cls.delete(c); }, contains: (c) => cls.has(c)},
                dataset: {mode: (tag.match(/data-mode="([^"]*)"/) || [])[1], for: (tag.match(/data-for="([^"]*)"/) || [])[1]},
                hasAttribute: (a) => new RegExp('\\s' + a + '[\\s=>]').test(tag), options: [], value: ''};
    };
    const closeOf = (at) => {   // matching </div> of the <div at `at`
        const re = /<div\b|<\/div>/g; re.lastIndex = at + 4; let depth = 1, m;
        while ((m = re.exec(html))) { depth += m[0] === '</div>' ? -1 : 1; if (!depth) return m.index; }
        return html.length;
    };
    const blocks = [...html.matchAll(/<div\b[^>]*>/g)].filter(m => /class="[^"]*\brv-mode\b|data-for=/.test(m[0]))
        .map(m => mkEl(m[0], m.index, closeOf(m.index)));
    const byId = {};
    const $ = (id) => {
        if (byId[id]) return byId[id];
        const m = new RegExp(`<[a-z]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(html);
        return m ? (byId[id] = mkEl(m[0], m.index, m.index)) : null;
    };
    const shown = (id) => { const e = $(id); return !!e && !e.classList.contains('hidden')
        && blocks.every(b => !(b.at <= e.at && e.at < b.end) || !b.classList.contains('hidden')); };
    const store = {rv_variant: '4pc', rv_mode: 'own', rv_engine: 'sf19'};
    const c = vm.createContext({String, cfg: (k) => store[k], setCfg: (k, v) => { store[k] = v; }, $,
        document: {querySelectorAll: (q) => q === '.rv-mode' ? blocks.filter(b => b.dataset.mode) : blocks.filter(b => b.dataset.for)},
        RV_FAIRY_ONLY: [], RV_FAIRY_ENGINE: 'fairy', rvChessVariant: () => 'chess', syncBudgetFor4pc() {}});
    vm.runInContext(declSrc(rj, 'rvModeSync') + '\nrvModeSync();\n', c);
    ok('REVIEWA-1: 4-player shows the Analyse and Stop buttons', shown('rv_run') && shown('rv_stop'), [shown('rv_run'), shown('rv_stop')]);
    ok('REVIEWA-1: ...and the Budget row run4pcReview reads its movetime from', shown('rv_limit_kind') && shown('rv_limit_num'));
    ok('REVIEWA-1: ...but not the two-player settings (engine, CPU use, human model)',
       !shown('rv_engine') && !shown('rv_cpu') && !shown('rv_human') && !shown('rv_multipv'));
    ok('REVIEWA-1: the note names the button that is there', /press\s+Analyse game\./.test(html) && !/and press\s+Review\./.test(html));
    store.rv_variant = 'chess'; vm.runInContext('rvModeSync()', c);
    ok('REVIEWA-1: back on Chess the two-player rows are back', shown('rv_run') && shown('rv_engine') && shown('rv_cpu') && shown('rv_limit_kind'));
}
// ---- audit 3.1.330 REVIEWA-2: the chess.com classifier run has a Stop button on screen ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    // The real rvModeSync over the real page: every .rv-mode block and [data-for] row of review.html
    // becomes an element spanning its source range; an id is on screen when neither it nor any
    // enclosing block is hidden.
    const mkEl = (tag, at, end) => {
        const cls = new Set(((tag.match(/class="([^"]*)"/) || [])[1] || '').split(/\s+/).filter(Boolean));
        return {at, end, tag, classList: {toggle(c, on) { on ? cls.add(c) : cls.delete(c); }, add(c) { cls.add(c); },
                                          remove(c) { cls.delete(c); }, contains: (c) => cls.has(c)},
                dataset: {mode: (tag.match(/data-mode="([^"]*)"/) || [])[1], for: (tag.match(/data-for="([^"]*)"/) || [])[1]},
                hasAttribute: (a) => new RegExp('\\s' + a + '[\\s=>]').test(tag), options: [], value: ''};
    };
    const closeOf = (at) => {   // matching </div> of the <div at `at`
        const re = /<div\b|<\/div>/g; re.lastIndex = at + 4; let depth = 1, m;
        while ((m = re.exec(html))) { depth += m[0] === '</div>' ? -1 : 1; if (!depth) return m.index; }
        return html.length;
    };
    const blocks = [...html.matchAll(/<div\b[^>]*>/g)].filter(m => /class="[^"]*\brv-mode\b|data-for=/.test(m[0]))
        .map(m => mkEl(m[0], m.index, closeOf(m.index)));
    const byId = {};
    const $ = (id) => {
        if (byId[id]) return byId[id];
        const m = new RegExp(`<[a-z]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(html);
        return m ? (byId[id] = mkEl(m[0], m.index, m.index)) : null;
    };
    const shown = (id) => { const e = $(id); return !!e && !e.classList.contains('hidden')
        && blocks.every(b => !(b.at <= e.at && e.at < b.end) || !b.classList.contains('hidden')); };
    const store = {rv_variant: 'chess', rv_mode: 'local', rv_engine: 'sf19'};
    const c = vm.createContext({String, cfg: (k) => store[k], setCfg: (k, v) => { store[k] = v; }, $,
        document: {querySelectorAll: (q) => q === '.rv-mode' ? blocks.filter(b => b.dataset.mode) : blocks.filter(b => b.dataset.for)},
        RV_FAIRY_ONLY: [], RV_FAIRY_ENGINE: 'fairy', rvChessVariant: () => 'chess', syncBudgetFor4pc() {}});
    vm.runInContext(declSrc(rj, 'rvModeSync') + '\nrvModeSync();\n', c);
    ok('REVIEWA-2: Review with the classifier shows Stop beside its own run button', shown('rv_stop') && shown('rv_ee_run'), [shown('rv_stop'), shown('rv_ee_run')]);
    ok('REVIEWA-2: ...but not Analyse game, which starts a different review', !shown('rv_run'));
    ok('REVIEWA-2: ...and Export and Fit, which the classifier report enables, are reachable', shown('rv_export') && shown('rv_fit'));
    store.rv_mode = 'own'; vm.runInContext('rvModeSync()', c);
    ok('REVIEWA-2: Mephisto\'s engine still shows Analyse and Stop, and no classifier button', shown('rv_run') && shown('rv_stop') && !shown('rv_ee_run'));
    store.rv_mode = 'online'; vm.runInContext('rvModeSync()', c);
    ok('REVIEWA-2: chess.com\'s own review (no Stop of its own) shows neither', !shown('rv_run') && !shown('rv_stop') && shown('rv_ccr_run'));
    store.rv_variant = '4pc'; vm.runInContext('rvModeSync()', c);
    ok('REVIEWA-2: 4-player keeps Analyse and Stop', shown('rv_run') && shown('rv_stop'));
}
// ---- audit 3.1.330 REVIEWA-4: a pool engine that fails to start is disposed (no lease ping left behind) ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const startRigSrc = declSrc(rj, 'tr') + '\n' + declSrc(rj, 'startRig') + '\n';
    // failAt: the engine indexes whose start fails. The pool is made first and started all at once,
    // so the index is taken when the engine is made, not when it starts.
    const run = async (failAt) => {
        const made = [];
        const store = {rv_limit_kind: 'time', rv_limit_value: 500, rv_multipv: 1, rv_threads: 2, rv_hash: 16,
                       rv_engine: 'stockfish-18-nnue', rv_workers: 3, rv_human: ''};
        const c = vm.createContext({Math, String, cfg: (k) => store[k], rvChessVariant: () => 'chess', RV_FAIRY_ONLY: [],
            RV_FAIRY_ENGINE: 'fairy', ENGINES: [], note() {}, takesRating: () => false, ratingFor() {},
            makeEngine: (id, opts, cid) => {
                const n = made.length;
                const e = {cid, disposed: false, dispose() { e.disposed = true; },
                           start: async () => { if (failAt.includes(n)) throw new Error('net did not load'); }};
                made.push(e); return e;
            }});
        vm.runInContext('var activeEngine = null, activeEngines = [];' + startRigSrc, c);
        let rig = null, err = null;
        try { rig = await c.startRig(); } catch (e) { err = e; }
        return {made, rig, err};
    };
    let r = await run([1]);
    ok('REVIEWA-4: engine 2 of 2 failing to start is disposed, and the run goes on with engine 1',
       r.rig && r.rig.engines.length === 1 && r.made[1].disposed && !r.made[0].disposed, r.made.map(e => e.disposed));
    r = await run([0]);
    ok('REVIEWA-4: engine 1 failing is disposed, and the run goes on with engine 2 (the pool starts at once)',
       r.rig && r.rig.engines.length === 1 && r.rig.engines[0] === r.made[1] && r.made[0].disposed && !r.made[1].disposed,
       r.made.map(e => e.disposed));
    r = await run([0, 1]);
    ok('REVIEWA-4: every engine failing disposes them all before the first error is thrown',
       r.err && /net did not load/.test(r.err.message) && r.made.length === 2 && r.made.every(e => e.disposed), [String(r.err), r.made.map(e => e.disposed)]);
})().catch(e => { fails++; console.log('FAIL REVIEWA-4 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 REVIEWA-5: Stop during the strength estimate says so, the report does not read as finished ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    // the real strengthPass, Stop pressed on the third move of the sweep
    const moves = Array.from({length: 8}, (_, i) => ({uci: 'e2e4', ply: i, color: i % 2 ? 'b' : 'w'}));
    const positions = moves.map(() => ({fen: 'x', turn: 'w'}));
    let asked = 0;
    const human = {send() {}, analyse: async () => { if (++asked === 3) vm.runInContext('cancel = true', sc); return {lines: [{pv: ['e2e4'], prob: 0.5}]}; }};
    const sc = vm.createContext({Math, Number, String, cfg: (k) => (k === 'rv_human' ? 'maia3' : k === 'rv_strength' ? true : 1500),
        takesRating: () => true, ratingSteps: () => [1100, 1500, 1900], ratingFor: () => 1500, MAIA_BANDS: [],
        STRENGTH_MULTIPV: 64, strengthBands: () => [1100, 1500, 1900], strengthUsable: (m) => !!m.uci, Core: {gamePhases: () => []}, strengthForSide: () => null, makeEngine() { throw new Error('no'); }});
    vm.runInContext('var cancel = false;' + fn('STRENGTH_MIN_MOVES') + fn('strengthKind') + fn('tr') + fn('strengthPass') + fn('strengthSweep'), sc);
    const prog = {plan() {}, tick() {}};
    const res = await sc.strengthPass(positions, moves, prog, {opts: {variant: 'chess'}, human});
    ok('REVIEWA-5: a Stop inside the strength sweep is marked as a stop, not "no estimate"', res === null && prog.stopped === true, [res, prog.stopped]);
    const prog2 = {plan() {}, tick() {}};
    vm.runInContext('cancel = false', sc); asked = -100;
    await sc.strengthPass(positions, moves, prog2, {opts: {variant: 'chess'}, human});
    ok('REVIEWA-5: ...and a sweep that ran to the end is not', !prog2.stopped && asked > -100 + 20, asked);
    ok('REVIEWA-5: runReview carries the stop onto the built report',
       /built\.strength = await strengthPass\(positions, moves, sprog, lent\(\), early\);[\s\S]{0,300}?if \(sprog\.stopped\) built\.strengthStopped = true;/.test(rj));
    // the real onRun: single game and the last game of a batch end with a note that says so
    const onRunSrc = declSrc(rj, 'tr') + '\n' + declSrc(rj, 'onRun') + '\n' + declSrc(rj, 'addCoachProse') + '\n' + declSrc(rj, 'noteRunEnd') + KEEP + '\n';
    const run = (batch) => {
        const els = {};
        const c = vm.createContext({console, Promise, Error, String, notes: [],
            $: (id) => (els[id] = els[id] || {disabled: false, value: 'B', classList: {add() {}, remove() {}}, scrollIntoView() {}}),
            cfg: (k) => (k === 'rv_variant' ? 'chess' : false), note: (t, e) => c.notes.push(t),
            progress() {}, renderReport() {}, renderBatch() {}, disposeRig() {}, settleStopNote() {}, gameText: () => 'B', run4pcReview() {}, startRig: async () => ({}),
            selectedGame: () => ({id: 'B'}),
            runReview: async (g) => { if (g.id === 2 || !batch) { vm.runInContext('cancel = true', c); return {strengthStopped: true}; } return {}; }});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, is4pcGame = false, report = null, batchReports = null;\n'
            + 'var games = [{id: 1}, {id: 2}];\n' + onRunSrc, c);
        return vm.runInContext(`onRun(${batch})`, c).then(() => c.notes.filter(Boolean));
    };
    const single = await run(false), batch = await run(true);
    ok('REVIEWA-5: a single game stopped in its strength pass says the estimate did not finish',
       single.some(t => /strength estimate did not finish/.test(t)), single);
    ok('REVIEWA-5: ...and so does the last game of a batch', batch.some(t => /strength estimate did not finish/.test(t)), batch);
})().catch(e => { fails++; console.log('FAIL REVIEWA-5 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 REVIEWA-6: a run that ends on another options page keeps its note for the revisit ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    // the real onRun, note and renderReport; once the first game starts another options page is on screen ($ finds nothing),
    // then the real revisit block of init() on a re-injected Review page
    const run = async (batch, runReview) => {
        let dom = {};   // the run starts on the Review page...
        const c = vm.createContext({console, Promise, Error, String, $: (id) => (dom ? (dom[id] = dom[id] || {value: '', textContent: '', disabled: false,
                classList: {add() {}, remove() {}, toggle(k, on) { if (k === 'rv-bad') this.bad = on; }}, scrollIntoView() {}}) : null),
            document: {querySelector: () => null},
            cfg: (k) => (k === 'rv_variant' ? 'chess' : false), progress() {}, renderBatch() {}, disposeRig() {}, settleStopNote() {},
            gameText: (g) => 'pgn' + g.id, run4pcReview() {}, startRig: async () => ({}), selectedGame: () => ({id: 1}), eeCached: async () => null,
            renderCcrReport() {}, runReview: (g) => { dom = null; return runReview(g); }, parsePgnBox: () => c.note(`${batch ? 3 : 1} games read.`)});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, is4pcGame = false, report = null, batchReports = null;\n'
            + 'var games = [{id: 1}, {id: 2}, {id: 3}], lastNote = null, fourpcReport = null, board4pc = null, boxText = "", boxPick = "0";\n' + fn('note')
            + fn('renderReport') + fn('tr') + fn('onRun') + fn('addCoachProse') + fn('noteRunEnd') + KEEP, c);
        let threw = null;
        try { await vm.runInContext(`onRun(${batch})`, c); } catch (e) { threw = e; }
        dom = {};   // back on the Review page (drawing the report itself is not under test here)
        vm.runInContext('renderReport = function () {};', c);
        vm.runInContext(declSrc(rj, 'restoreReport') + '\nrestoreReport();\n', c);
        const status = dom.rv_pgn_status?.textContent || '', bad = !!dom.rv_pgn_status?.classList.bad;
        dom = {};   // and once more
        vm.runInContext(declSrc(rj, 'restoreReport') + '\nrestoreReport();\n', c);
        return {status, bad, threw, again: dom.rv_pgn_status?.textContent || ''};
    };
    let r = await run(true, async (g) => { if (g.id === 2) throw new Error('the engine stopped answering after 180s'); return {moves: []}; });
    ok('REVIEWA-6: a batch whose engine failed while away says so on the revisit, not "3 games read."',
       /The engine failed in game 2 \(the engine stopped answering after 180s\) - stopped after 1 of 3 games/.test(r.status) && r.bad && !r.threw, r);
    ok('REVIEWA-6: ...once: the next revisit shows the parse note again', r.again === '3 games read.', r.again);
    r = await run(false, async () => { throw new Error('the native host did not answer this position'); });
    ok('REVIEWA-6: a single run that failed outright while away shows its error on the revisit',
       /did not answer this position/.test(r.status) && r.bad, r);
    r = await run(false, async () => ({moves: []}));
    ok('REVIEWA-6: a run that simply finished shows the parse note as before', r.status === '1 games read.' && !r.bad, r);
})().catch(e => { fails++; console.log('FAIL REVIEWA-6 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 REVIEWA-7: the depth preset shows the stored rung on page open and after Time -> Depth ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    // the real syncDepthPreset, syncLimitUi and Budget kind handler over a stored depth of 24 and time of 2 s
    const handlers = {};
    const els = {rv_limit_kind: {value: 'time'}, rv_limit_num: {value: ''}, rv_limit_value: {value: ''},
        rv_depth_preset: {value: '', style: {}, options: ['', '18', '22', '24', '26'].map(value => ({value}))}};
    for (const e of Object.values(els)) e.addEventListener = (ev, f) => { (handlers[ev] = handlers[ev] || []).push(f); };
    const store = {rv_limit_kind: 'time', rv_limit_depth: 24, rv_limit_time: 2000};
    const c = vm.createContext({Math, String, isFinite, parseFloat, parseInt, $: (id) => els[id], document: {getElementById: (id) => els[id]},
        cfg: (k) => store[k], setCfg: (k, v) => { store[k] = v; }, updateEngineOptions() {}, DEPTH_DEFAULT: 20, TIME_DEFAULT_MS_UI: 500,
        PER_KIND_KEY: {depth: 'rv_limit_depth', time: 'rv_limit_time'}, storedFor: (k) => store[k === 'depth' ? 'rv_limit_depth' : 'rv_limit_time']});
    vm.runInContext(fn('syncDepthPreset') + fn('syncLimitUi'), c);
    const bud = declSrc(rj, 'wireBudget');
    const h = bud.indexOf("    $('rv_limit_kind').addEventListener('change', () => {"), he = bud.indexOf('\n    });\n', h) + 8;
    vm.runInContext(bud.slice(h, he), c);
    els.rv_limit_kind.value = 'depth';
    handlers.change[0]();
    ok('REVIEWA-7: switching Time to Depth shows the stored depth 24 as its rung, not Custom',
       els.rv_limit_num.value === '24' && els.rv_depth_preset.value === '24', [els.rv_limit_num.value, els.rv_depth_preset.value]);
    // page open: the preset is synced after syncLimitUi has filled the box, not before
    const init = rj.slice(rj.indexOf('class ReviewPage {'));
    const fill = init.indexOf("        wireEngineSelect();\n        syncLimitUi();\n");
    const presetCalls = [...init.matchAll(/^ {8}syncDepthPreset\(\);$/gm)].map(m => m.index);
    ok('REVIEWA-7: on page open the preset is synced only after the box is filled',
       fill > 0 && presetCalls.length >= 1 && presetCalls.every(i => i > fill), [fill, presetCalls]);
}
// ---- audit 3.1.330 REVIEWA-8: a non-chess Game type shows Mephisto's engine without saving it over the user's mode ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    // The real rvModeSync over the real page: every .rv-mode block and [data-for] row of review.html
    // becomes an element spanning its source range; an id is on screen when neither it nor any
    // enclosing block is hidden.
    const mkEl = (tag, at, end) => {
        const cls = new Set(((tag.match(/class="([^"]*)"/) || [])[1] || '').split(/\s+/).filter(Boolean));
        return {at, end, tag, get value() { return this._v || ''; }, set value(v) { this._v = v; }, classList: {toggle(c, on) { on ? cls.add(c) : cls.delete(c); }, add(c) { cls.add(c); },
                                          remove(c) { cls.delete(c); }, contains: (c) => cls.has(c)},
                dataset: {mode: (tag.match(/data-mode="([^"]*)"/) || [])[1], for: (tag.match(/data-for="([^"]*)"/) || [])[1]},
                hasAttribute: (a) => new RegExp('\\s' + a + '[\\s=>]').test(tag), options: [...(tag.startsWith('<select') ? html.slice(at).split('</select>')[0].matchAll(/<option value="([^"]*)"/g) : [])].map(m => ({value: m[1], disabled: false}))};
    };
    const closeOf = (at) => {   // matching </div> of the <div at `at`
        const re = /<div\b|<\/div>/g; re.lastIndex = at + 4; let depth = 1, m;
        while ((m = re.exec(html))) { depth += m[0] === '</div>' ? -1 : 1; if (!depth) return m.index; }
        return html.length;
    };
    const blocks = [...html.matchAll(/<div\b[^>]*>/g)].filter(m => /class="[^"]*\brv-mode\b|data-for=/.test(m[0]))
        .map(m => mkEl(m[0], m.index, closeOf(m.index)));
    const byId = {};
    const $ = (id) => {
        if (byId[id]) return byId[id];
        const m = new RegExp(`<[a-z]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(html);
        return m ? (byId[id] = mkEl(m[0], m.index, m.index)) : null;
    };
    const shown = (id) => { const e = $(id); return !!e && !e.classList.contains('hidden')
        && blocks.every(b => !(b.at <= e.at && e.at < b.end) || !b.classList.contains('hidden')); };
    const store = {rv_variant: 'chess960', rv_mode: 'local', rv_engine: 'sf19'};
    const c = vm.createContext({String, cfg: (k) => store[k], setCfg: (k, v) => { store[k] = v; }, $,
        document: {querySelectorAll: (q) => q === '.rv-mode' ? blocks.filter(b => b.dataset.mode) : blocks.filter(b => b.dataset.for)},
        RV_FAIRY_ONLY: [], RV_FAIRY_ENGINE: 'fairy', rvChessVariant: () => 'chess', syncBudgetFor4pc() {}});
    vm.runInContext(declSrc(rj, 'rvModeSync') + '\nrvModeSync();\n', c);
    ok('REVIEWA-8: a Chess960 game shows Mephisto\'s engine (the classifier is chess-only)',
       $('rv_mode').value === 'own' && shown('rv_run') && !shown('rv_ee_run'), [$('rv_mode').value, shown('rv_run'), shown('rv_ee_run')]);
    ok('REVIEWA-8: ...without overwriting the saved choice', store.rv_mode === 'local', store.rv_mode);
    store.rv_variant = 'chess'; vm.runInContext('rvModeSync()', c);
    ok('REVIEWA-8: back on Chess the classifier the user chose is on screen again',
       $('rv_mode').value === 'local' && shown('rv_ee_run') && !shown('rv_run'), [$('rv_mode').value, shown('rv_ee_run')]);
}
// ---- audit 3.1.330 REVIEWA-9: coming back to Game Review after a 4-player run shows it again ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    let dom = {};
    const el = (id) => (dom[id] = dom[id] || {id, value: '', textContent: '', disabled: false, classList: {add() {}, remove() {}, toggle() {}}, scrollIntoView() {}});
    const store = {rv_variant: '4pc', rv_limit_kind: 'time', rv_limit_value: 500};
    const c = vm.createContext({console, Promise, Error, String, Math, $: el, cfg: (k) => store[k], note() {}, progress() {}, settleStopNote() {},
        self: {Mephisto4PC: {runReview: async () => ({frames: [{}, {}, {}]}), disconnect() {}}},
        drawn: [], render4pc: () => { c.drawn.push({box: dom.rv_pgn?.value, board: vm.runInContext('typeof board4pc === "undefined" ? null : board4pc', c)}); },
        parsePgnBox() {}, renderReport() {}, renderBatch() {}});
    vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, lastNote = null;\n'
        + 'var fourpcReport = null, fourpcPly = 0, fourpcText = "", board4pc = null, boxText = "", boxPick = "0";\n' + fn('tr') + fn('run4pcReview'), c);
    // the real 4-player run, then the board it drew with is left behind on the old page
    el('rv_pgn').value = '[Variant "Teams"]\n1. h2-h3 .. ';
    await c.run4pcReview();
    vm.runInContext('board4pc = {stale: true};', c);
    // another options page, then back: a fresh Review DOM and the real revisit block
    dom = {}; c.drawn.length = 0;
    vm.runInContext(declSrc(rj, 'restoreReport') + '\nrestoreReport();\n', c);
    ok('REVIEWA-9: the 4-player report is drawn again on the revisit, with its PGN4 back in the box',
       c.drawn.length === 1 && /Variant "Teams"/.test(c.drawn[0].box || ''), c.drawn);
    ok('REVIEWA-9: ...on a new board, not the one bound to the replaced page', c.drawn[0] && c.drawn[0].board === null, c.drawn[0]);
    store.rv_variant = 'chess'; dom = {}; c.drawn.length = 0;
    vm.runInContext(declSrc(rj, 'restoreReport') + '\nrestoreReport();\n', c);
    ok('REVIEWA-9: not when the Game type has moved on to Chess', c.drawn.length === 0);
})().catch(e => { fails++; console.log('FAIL REVIEWA-9 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 follow-up L25: in 4-player the Budget row shows the time the review really searches ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    // a stored Depth 24 budget and a Time budget of 2 s, with the real Budget-row functions
    const opts = [{value: 'depth', disabled: false}, {value: 'time', disabled: false}];
    const els = {rv_limit_kind: {value: 'depth', options: opts}, rv_limit_num: {value: '24'}, rv_limit_value: {value: ''},
        rv_depth_preset: {value: '24', style: {}, options: ['', '18', '22', '24', '26'].map(value => ({value}))}};
    const store = {rv_limit_kind: 'depth', rv_limit_value: 24, rv_limit_depth: 24, rv_limit_time: 2000};
    const c = vm.createContext({Math, String, isFinite, parseFloat, parseInt, $: (id) => els[id], document: {getElementById: (id) => els[id]},
        cfg: (k) => store[k], setCfg: (k, v) => { store[k] = v; }, updateEngineOptions() {}, DEPTH_DEFAULT: 20, TIME_DEFAULT_MS_UI: 500,
        PER_KIND_KEY: {depth: 'rv_limit_depth', time: 'rv_limit_time'}, storedFor: (k) => store[k === 'depth' ? 'rv_limit_depth' : 'rv_limit_time']});
    const helper = rj.indexOf('let budgetKindBefore4pc');
    vm.runInContext(fn('syncDepthPreset') + fn('syncLimitUi')
        + (helper < 0 ? '' : fn('budgetKindBefore4pc') + fn('syncBudgetFor4pc')), c);
    ok('L25: 4-player puts the Budget row on Time, the time it searches (2 s), with Depth greyed out',
       helper > 0 && (vm.runInContext('syncBudgetFor4pc(true)', c), els.rv_limit_kind.value === 'time' && store.rv_limit_kind === 'time'
                      && els.rv_limit_num.value === '2' && store.rv_limit_value === 2000 && opts[0].disabled === true),
       [els.rv_limit_kind.value, els.rv_limit_num.value, store.rv_limit_value, opts[0].disabled]);
    // the movetime run4pcReview sends, read from its own line, for a Depth budget and a Time one
    const r4 = fn('run4pcReview');
    const m0 = r4.indexOf('const movetime = '), stmt = r4.slice(m0, r4.indexOf(';\n', m0) + 1);
    const mt = (kind, value) => { store.rv_limit_kind = kind; store.rv_limit_value = value;
                                  return vm.runInContext(`(() => { ${stmt} return movetime; })()`, c); };
    ok('L25: a Depth budget that reaches the 4-player run searches the Time budget, not a hidden 1 s',
       mt('depth', 24) === 2000 && mt('time', 3000) === 3000, [mt('depth', 24), mt('time', 3000)]);
    store.rv_limit_kind = 'time'; store.rv_limit_value = 2000;
    if (helper > 0) vm.runInContext('syncBudgetFor4pc(false)', c);
    ok('L25: ...and back on two-player chess the Depth 24 budget it replaced returns',
       els.rv_limit_kind.value === 'depth' && store.rv_limit_kind === 'depth' && els.rv_limit_num.value === '24'
       && store.rv_limit_value === 24 && opts[0].disabled === false && els.rv_depth_preset.value === '24',
       [els.rv_limit_kind.value, els.rv_limit_num.value, store.rv_limit_value, opts[0].disabled, els.rv_depth_preset.value]);
    // a Time picked by hand (no 4-player switch behind it) is left alone
    els.rv_limit_kind.value = 'time'; store.rv_limit_kind = 'time';
    if (helper > 0) vm.runInContext('syncBudgetFor4pc(false)', c);
    ok('L25: ...and a Time budget chosen by hand is not turned into Depth', els.rv_limit_kind.value === 'time' && store.rv_limit_kind === 'time');
}
// ---- audit 3.1.330 follow-up L45: the classifier's and chess.com's status lines survive another options page ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const has = rj.includes('const awayStatus = {};') && /\nfunction restoreStatusLines\(/.test(rj);
    if (!has) return ok('L45: Review keeps the status lines of a run that ended on another options page', false);
    const fn = (name) => declSrc(rj, name) + '\n';
    const el = (hidden) => { const s = new Set(hidden ? ['hidden'] : []);
        return {value: '', textContent: '', disabled: false, scrollIntoView() {}, addEventListener(ev, f) { this.click = f; },
                classList: {add: (k) => s.add(k), remove: (k) => s.delete(k), toggle: (k, on) => (on ? s.add(k) : s.delete(k)), contains: (k) => s.has(k)}}; };
    // the Review page as review.html ships it: the raw pane, its buttons and the ticket start hidden
    const fresh = () => Object.fromEntries(['rv_ee_run', 'rv_run', 'rv_stop', 'rv_ee_status', 'rv_ccr_run', 'rv_game_select', 'rv_ccr_status',
        'rv_ccr_strength', 'rv_pgn', 'rv-report', 'rv_export', 'rv_fit', 'rv_ccr_out', 'rv_ccr_copy', 'rv_ccr_save', 'rv_ccr_ticket']
        .map(id => [id, el(/^rv_ccr_(out|copy|save|ticket)$/.test(id))]));
    let dom = fresh();
    const c = vm.createContext({console: {warn() {}}, JSON, Math, String, Promise, $: (id) => (dom && dom[id]) || null,
        renderBatch() {}, progress() {}, renderReport() {}, games: [{tags: {}}], gameText: () => '1. e4 *', selectedGame: () => ({tags: {}}),
        eeCached: async () => ({}), eeSync() {}, charmSync() {}, eeRow: {sync() {}}, charmRow: {sync() {}}, eeTier: () => ({movetime: 1000, build: 'x', label: 'Card'}), sfCached: async () => ({}),
        buildPositions: () => ({positions: [], moves: []}), sfSearch: async () => { dom = null; }, EE_MULTIPV: 2, EE_DEPTH: 10,
        cfg: () => false, lookupOpening: async () => ({}), assemble: () => ({}), sfNiceName: () => 'SF', SF16_BUILD: 'y',
        eeRun: async () => ({}), eeCommands: () => [], eeElo: () => null, applyEeVerdict() {}, charmCached: async () => null, eeEngineLabel: () => '', eeInstalled: 1, disposeRig() {}, settleStopNote() {},
        ccrConsent: async () => true, buildCcrGame: () => ({}), MephistoI18n: {errText: (k) => k, t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))}, CCR_TIER_SENT: 'Standard',
        chrome: {runtime: {sendMessage: async () => { dom = null; return {frames: ['AAA', 'BBB'], closeCode: 1000}; }}}});
    vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, ccrJson = "", ccrLastError = "", ccrLastDetail = "";\n'
        + ['tr', 'awayStatus', 'statusLine', 'ccrPaneAway', 'ccrPane'].map(n => declSrc(rj, n)).join('\n') + '\n\n'
        + declSrc(rj, 'eeSay') + '\n'
        + clickWiring(rj, 'rv_ee_run')
        + clickWiring(rj, 'rv_ccr_run'), c);
    const ee = dom.rv_ee_run.click, ccr = dom.rv_ccr_run.click;
    await ee();                      // the classifier finishes on another options page
    dom = fresh(); await ccr();      // back, then chess.com answers on another options page
    // the revisit: a fresh Review page, this visit's eeSync writes its idle line, then the real replay
    dom = fresh();
    vm.runInContext('eeRow.ready = Promise.resolve().then(() => eeSay("Engine ready (v1, kept on this machine)."));\n'
        + declSrc(rj, 'restoreStatusLines') + '\nrestoreStatusLines(eeRow.ready, charmRow.ready);\n', c);
    await new Promise(r => setTimeout(r, 0));
    ok('L45: the classifier\'s "Classified by" line is back on the revisit, over this visit\'s "Engine ready"',
       /^Classified by/.test(dom.rv_ee_status.textContent), dom.rv_ee_status.textContent);
    ok('L45: chess.com\'s answer line is back on the revisit', /protobuf frames back: 2 \(closed/.test(dom.rv_ccr_status.textContent),
       dom.rv_ccr_status.textContent);
    ok('L45: ...with the raw pane it points at, its Copy and Save, and no error ticket',
       !dom.rv_ccr_out.classList.contains('hidden') && /AAA/.test(dom.rv_ccr_out.textContent)
       && !dom.rv_ccr_copy.classList.contains('hidden') && !dom.rv_ccr_save.classList.contains('hidden')
       && dom.rv_ccr_ticket.classList.contains('hidden'));
    // shown once: the next revisit has nothing to replay
    dom = fresh();
    vm.runInContext(declSrc(rj, 'restoreStatusLines') + '\nrestoreStatusLines(eeRow.ready, charmRow.ready);\n', c);
    await new Promise(r => setTimeout(r, 0));
    ok('L45: ...once: the next revisit does not replay them', !dom.rv_ccr_status.textContent && !dom.rv_ee_status.textContent,
       [dom.rv_ccr_status.textContent, dom.rv_ee_status.textContent]);
})().catch(e => { fails++; console.log('FAIL L45 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 follow-up L54: a chess.com review still out keeps a revisited page's button off until it ends ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // the revisit's status-line replay
    const el = (id) => ({id, value: '', textContent: id === 'rv_ccr_run' ? 'Ask chess.com' : '', disabled: false, scrollIntoView() {},
        addEventListener(ev, f) { this.click = f; }, classList: {add() {}, remove() {}, toggle() {}, contains: () => false}});
    const fresh = () => { const d = {}; return new Proxy(d, {get: (o, k) => (o[k] = o[k] || el(k))}); };
    let dom = fresh(), answer;
    const c = vm.createContext({console: {warn() {}}, JSON, Math, String, Promise, $: (id) => dom[id],
        games: [{}], gameText: () => '1. e4 *', ccrConsent: async () => true, buildCcrGame: () => ({}), renderBatch() {},
        MephistoI18n: {errText: (k) => k, t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))}, eeRow: {ready: Promise.resolve()}, charmRow: {ready: Promise.resolve()}, CCR_TIER_SENT: 'Standard',
        chrome: {runtime: {sendMessage: () => new Promise(r => { answer = r; })}}});
    vm.runInContext('var running = false, report = null, batchReports = null, ccrJson = "", ccrLastError = "", ccrLastDetail = "";\n'
        + (rj.includes('let ccrInFlight') ? 'let ccrInFlight = false;\n' : '')
        + ['tr', 'awayStatus', 'statusLine', 'ccrPaneAway', 'ccrPane'].map(n => declSrc(rj, n)).join('\n') + '\n\n'
        + clickWiring(rj, 'rv_ccr_run'), c);
    const done = dom.rv_ccr_run.click();
    await new Promise(r => setTimeout(r, 0));
    // another options page, then back to Review while chess.com has not answered
    dom = fresh();
    vm.runInContext(declSrc(rj, 'restoreStatusLines') + '\nrestoreStatusLines(eeRow.ready, charmRow.ready);\n', c);
    ok('L54: a Review page revisited while a chess.com review is out shows its button disabled',
       dom.rv_ccr_run.disabled === true, dom.rv_ccr_run.disabled);
    answer({frames: ['AAA'], closeCode: 1000});
    await done;
    ok('L54: ...and enabled again, with its label, when the answer lands',
       dom.rv_ccr_run.disabled === false && dom.rv_ccr_run.textContent === 'Ask chess.com', [dom.rv_ccr_run.disabled, dom.rv_ccr_run.textContent]);
    // the next revisit has no review out
    dom = fresh();
    vm.runInContext(declSrc(rj, 'restoreStatusLines') + '\nrestoreStatusLines(eeRow.ready, charmRow.ready);\n', c);
    ok('L54: ...and a later revisit leaves it enabled', dom.rv_ccr_run.disabled === false);
})().catch(e => { fails++; console.log('FAIL L54 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 follow-up L52: Game Review's 4-player note points at the README, names no installer, and is translated ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const m = /<div id="rv_4pc_note"([^>]*)>([\s\S]*?)<\/div>/.exec(html) || [];
    const dir = ROOT + '/src/i18n/locales', locs = Object.fromEntries(fs.readdirSync(dir).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))]));
    ok('L52: the 4-player note names no installer script (they differ by OS and build) and points at the README section',
       m[2] && !/install[\w-]*\.(sh|ps1)/.test(m[2]) && /README section "Four-player chess"/.test(m[2].replace(/\s+/g, ' ')), m[2] && m[2].replace(/\s+/g, ' ').slice(0, 200));
    ok('L52: ...it is translated (data-i18n="rv.note_4pc"), and the English matches the page', /data-i18n="rv\.note_4pc"/.test(m[1] || '') && locs.en['rv.note_4pc'] === (m[2] || '').replace(/\s+/g, ' ').trim());
    const bad = Object.entries(locs).filter(([k, l]) => !/Four-player chess/.test(l['rv.note_4pc'] || '') || /install[\w-]*\.(sh|ps1)/.test(l['rv.note_4pc']) || (k !== 'en' && l['rv.note_4pc'] === locs.en['rv.note_4pc'])).map(([k]) => k);
    ok('L52: ...in all 14 locales, each naming the README section and no script', bad.length === 0, bad);
}
// ---- audit 3.1.331 REVIEW-1: every game of a list is reviewed under its own rules, not game 1's ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const el = () => ({disabled: false, value: '', classList: {add() {}, remove() {}, toggle() {}}, scrollIntoView() {}});
    // the REAL game-type code (detectVariantFrom, rvChessVariant, looks960, the PGN maps) and the REAL
    // onRun; startRig stands in with the variant the real one resolves (its own line is pinned below)
    const run = async (tags, batch, dropdown = 'chess') => {
        const store = {rv_variant: dropdown, rv_variant_which: 'crazyhouse'};
        const seen = [], starts = [], disposed = [];
        const els = {};
        const c = vm.createContext({console, Promise, setTimeout, Error, String, Object, Math, JSON,
            $: (id) => (els[id] = els[id] || el()), cfg: (k) => store[k], setCfg: (k, v) => { store[k] = v; },
            note() {}, progress() {}, renderReport() {}, renderBatch() {}, gameText: () => '', run4pcReview() {},
            disposeRig: (r) => { if (r) disposed.push(r.opts.variant); }, settleStopNote() {},
            eeCached: async () => null,
            runReview: async (g, rig) => { seen.push(rig.opts.variant); return {positions: [], moves: [], opts: rig.opts}; }});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, games = [];\n'
            + ['RV_FAIRY_ONLY', 'RV_FAIRY_ENGINE', 'RV_PGN_VARIANTS', 'RV_PGN4_VARIANTS', 'is4pcGame', 'rvChessVariant', 'reportVariant', 'syncGameTypeUi', 'looks960', 'variantLabel', 'detectVariantFrom', 'markGameRules'].map(n => declSrc(rj, n)).join('\n') + '\n'
            + fn('selectedGame') + fn('tr') + fn('onRun') + fn('addCoachProse') + fn('noteRunEnd') + KEEP
            + 'var startRig = async (o, rules) => { starts.push(rules || null); return {opts: {variant: o ? "chess" : (rules || rvChessVariant())}}; };', c);
        c.starts = starts;
        c.games = tags.map(t => ({tags: t ? {Variant: t} : {}, moves: []}));
        vm.runInContext('games = this.games; markGameRules(games); detectVariantFrom(games[0]);', c);
        await c.onRun(batch);
        return {seen, starts, disposed, store, c};
    };
    let r = await run(['Crazyhouse', '', ''], true);
    ok('REVIEW-1: a batch whose game 1 is crazyhouse reviews the untagged games as standard chess',
       r.seen.join() === 'crazyhouse,chess,chess', r.seen);
    ok('REVIEW-1: ...on engines started for those rules, the crazyhouse ones disposed first',
       r.starts.join() === 'crazyhouse,chess' && r.disposed[0] === 'crazyhouse', [r.starts, r.disposed]);
    r = await run(['Chess960', '', 'Crazyhouse'], true);
    ok('REVIEW-1: a Chess960 game 1 no longer puts the standard games under 960 rules, and a later tagged game keeps its own',
       r.seen.join() === 'fischerandom,chess,crazyhouse', r.seen);
    r = await run(['', ''], true, 'variant');
    ok('REVIEW-1: a list where no game names its rules still follows the dropdown', r.seen.join() === 'crazyhouse,crazyhouse', r.seen);
    r = await run(['Standard', 'Atomic'], true);
    ok('REVIEW-1: lichess-style tags decide game by game', r.seen.join() === 'chess,atomic', r.seen);
    // one game picked from the list: the pick re-runs the detection, an untagged pick among tagged ones is standard
    r = await run(['Crazyhouse', ''], false);
    ok('REVIEW-1: single mode, game 1 (crazyhouse) picked: reviewed as crazyhouse', r.seen.join() === 'crazyhouse', r.seen);
    vm.runInContext('detectVariantFrom(games[1])', r.c);
    ok('REVIEW-1: picking the untagged game 2 sets the Game type back to Chess', r.store.rv_variant === 'chess', r.store);
    // REVIEW-GAMETYPE: after a Chess960 game, an untagged game from the standard start (every chess.com standard game) is Chess again
    r = await run([''], false, 'chess960');
    ok('REVIEW-GAMETYPE: an untagged standard game under a Chess960 Game type switches back to Chess', r.seen.join() === 'chess' && r.store.rv_variant === 'chess', [r.seen, r.store.rv_variant]);
    r = await run([''], false, 'variant');
    ok('REVIEW-GAMETYPE: ...while an untagged game under a Fairy variant keeps that variant', r.seen.join() === 'crazyhouse', r.seen);
    ok('REVIEW-1: ...and the list wires that pick to the detection', /const said = detectVariantFrom\(selectedGame\(\)\);[\s\S]{0,300}\$\('rv_game_select'\)\?\.addEventListener\('change', \(\) => \{ boxPick = \$\('rv_game_select'\)\.value; clearTimeout\(pickTimer\); syncPick\(false\); \}\);/.test(rj));
    ok('REVIEW-1: the real startRig takes a game\'s own rules ahead of the dropdown', /const variant = override \? 'chess' : \(rules \|\| rvChessVariant\(\)\);/.test(rj));
    ok('REVIEW-1: parsePgnBox marks every game\'s rules', /games = text\.trim\(\) \? Core\.parsePgn\(text\) : \[\];\s*markGameRules\(games\);/.test(rj));
})().catch(e => { fails++; console.log('FAIL REVIEW-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 REVIEW-2: Stop pressed while the last positions are searched is a Stop, not a finished report ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // the REAL runReview + buildPositions + assemble, two WASM-like engines: a search takes 30 ms and
    // reaches depth 16, stopSearch() answers the one in flight at once at depth 2 (WasmEngine.stopSearch)
    const run = async (stopAt) => {
        const c = vm.createContext({console: {log() {}}, setTimeout, clearTimeout, Promise}); c.self = c;
        for (const f of ['/lib/chess.js', '/src/scripts/classify-core.js', '/src/options/pages/review/review-core.js'])
            vm.runInContext(fs.readFileSync(ROOT + f, 'utf8'), c);
        vm.runInContext(`const Core = self.MephistoReviewCore; const CFG_DEFAULTS = {rv_book: false}; const store = {};
            const MephistoConfig = {get: k => store[k]}; function cfg(k){ return CFG_DEFAULTS[k]; } function setCfg(){}
            let report = null, running = false, cancel = false; const ENGINES = [];
            function note(){} async function lookupOpening(){ return {name: null, plies: 0}; } async function strengthPass(){ return null; } function strengthKind(){ return null; }
            ` + ['RV_FAIRY_ONLY', 'RV_FAIRY_ENGINE', 'RV_PGN_VARIANTS', 'RV_PGN4_VARIANTS', 'is4pcGame', 'rvChessVariant', 'reportVariant', 'syncGameTypeUi'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['tr', 'threeCheckCounts', 'buildPositions', 'tryMove', 'fillThinkTime', 'incrementFromTimeControl', 'runReview'].map(n => declSrc(rj, n)).join('\n') + '\n'
            + ['LOSS_CAP', 'assemble', 'countClasses'].map(n => declSrc(rj, n)).join('\n') + '\n' + `
            class Fake { analyse(){ return new Promise(res => { const r = (d) => { clearTimeout(t); this.cur = null;
                    res({lines: [{cp: d === 16 ? 30 : -250, mate: null, pv: ['e2e4'], depth: d}], depth: d}); };
                const t = setTimeout(() => r(16), 30); this.cur = r; }); }
                stopSearch(){ this.cur && this.cur(2); } }
            self.go = async (stopAt) => {
                const engines = [new Fake(), new Fake()];
                const rig = {opts: {variant: 'chess', multipv: 1}, engines, engine: engines[0], human: null};
                const game = {moves: ['e4','e5','Nf3','Nc6','Bb5','a6','Ba4','Nf6'].map(san => ({san})), tags: {}};
                let fired = false;
                try {
                    const built = await runReview(game, rig, (frac, what) => {
                        if (stopAt && !fired && what === stopAt) { fired = true;
                            setTimeout(() => { cancel = true; engines.forEach(e => e.stopSearch()); }, 5); }
                    });
                    return {threw: null, depths: built.positions.map(p => p.depth)};
                } catch (e) { return {threw: e.message}; }
            };`, c);
        return c.go(stopAt);
    };
    let r = await run('position 8 of 9');
    ok('REVIEW-2: Stop with the last positions in flight throws "stopped", no report built from depth-2 lines', r.threw === 'stopped', r);
    r = await run(null);
    ok('REVIEW-2: ...a run nobody stopped still finishes at full depth', r.threw === null && r.depths.every(d => d === 16), r);
})().catch(e => { fails++; console.log('FAIL REVIEW-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 REVIEW-3: a 4-player review that ends on another options page releases the host and leaves no TypeError behind ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // the REAL note, run4pcReview and render4pc; the page goes away while the host searches
    const c = vm.createContext({console: {log() {}}, setTimeout}); c.self = c;
    vm.runInContext(`
        let dom = true; const els = {};
        const mk = () => ({disabled: false, textContent: '', value: '', innerHTML: '', classList: {add(){}, remove(){}, toggle(){}},
                           scrollIntoView(){}, querySelectorAll(){ return []; }});
        const $ = (id) => dom ? (els[id] ||= mk()) : null;
        let running = false, cancel = false, report = null, disconnects = 0;
        const store = {rv_limit_kind: 'time', rv_limit_value: 1000};
        function cfg(k){ return store[k]; } function storedFor(){ return 1000; } function progress(){} const esc = s => String(s);
        self.Mephisto4PC = {
            runReview: async () => { dom = false;
                return {frames: [{fen4: 'x', turn: 'r'}, {fen4: 'y', turn: 'b'}], tags: {}, teamNames: ['RY', 'BG'], counts: [{}, {}],
                        accuracy: [90, 80], moves: [{ply: 0, seatName: 'Red', token: 'e2-e4', klass: 'best', teamCpAfter: 10}],
                        evals: [{}, {}], seatName: {r: 'Red', b: 'Blue'}}; },
            disconnect(){ disconnects++; } };
        ` + ['tr', 'lastNote', 'stoppingNote', 'stoppedNote', 'settleStopNote', 'note'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['fourpcReport', 'fourpcText', 'run4pcReview', 'board4pc', 'render4pc', 'watch4pcBoardSize', 'show4pcPly'].map(n => declSrc(rj, n)).join('\n') + '\n' + `
        $('rv_pgn').value = '[Variant "Teams"] 1. e2-e4';
        self.st = () => ({lastNote, disconnects, running, kept: !!fourpcReport});`, c);
    let threw = null;
    try { await c.run4pcReview(); } catch (e) { threw = e.message; }
    const s = c.st();
    ok('REVIEW-3: the run resolves instead of throwing from its finally', threw === null, threw);
    ok('REVIEW-3: ...the Tetrarch host is disconnected', s.disconnects === 1, s);
    ok('REVIEW-3: ...no TypeError is stored to be shown red on the revisit, and the report is kept for it',
       s.lastNote === null && s.kept && !s.running, s);
})().catch(e => { fails++; console.log('FAIL REVIEW-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 REVIEW-4: a stopped 4-player run B does not leave game A's report under "Replaying..." or bring A back on a revisit ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // the REAL note, run4pcReview and render4pc: run A succeeds, run B is stopped
    const c = vm.createContext({console: {log() {}}, setTimeout}); c.self = c;
    vm.runInContext(`
        const els = {}, hidden = new Set();
        const mk = (id) => ({disabled: false, textContent: '', value: '', innerHTML: '', scrollIntoView(){}, querySelectorAll(){ return []; },
            classList: {add(k){ if (k === 'hidden') hidden.add(id); }, remove(k){ if (k === 'hidden') hidden.delete(id); }, toggle(){}}});
        const $ = (id) => (els[id] ||= mk(id));
        let running = false, cancel = false, report = null, call = 0;
        const store = {rv_limit_kind: 'time', rv_limit_value: 1000};
        function cfg(k){ return store[k]; } function storedFor(){ return 1000; } function progress(){} const esc = s => String(s);
        self.Mephisto4PC = {
            runReview: async () => { if (++call === 2) { cancel = true; throw new Error('stopped'); }
                return {frames: [{fen4: 'x', turn: 'r'}, {fen4: 'y', turn: 'b'}], tags: {Red: 'GameA-red'}, teamNames: ['RY', 'BG'],
                        counts: [{}, {}], accuracy: [90, 80], moves: [{ply: 0, seatName: 'Red', token: 'e2-e4', klass: 'best', teamCpAfter: 10}],
                        evals: [{}, {}], seatName: {r: 'Red', b: 'Blue'}}; },
            scoreText: (cp) => cp == null ? null : String(cp),   // render4pc prints through it (REVIEW4PC-1)
            disconnect(){} };
        ` + ['tr', 'lastNote', 'stoppingNote', 'stoppedNote', 'settleStopNote', 'note'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['CLASS_LABEL', 'classLabel', 'fourpcReport', 'fourpcText', 'run4pcReview', 'board4pc', 'render4pc', 'watch4pcBoardSize', 'show4pcPly'].map(n => declSrc(rj, n)).join('\n') + '\n' + `
        self.st = () => ({head: $('rv4_head').textContent, hidden: hidden.has('rv-4pc'), status: $('rv_pgn_status').textContent,
                          report: !!fourpcReport, text: fourpcText});
        self.paste = (t) => { $('rv_pgn').value = t; };`, c);
    c.paste('GAME A pgn4');
    await c.run4pcReview();
    let s = c.st();
    ok('REVIEW-4: game A reviews and shows as before', /GameA-red/.test(s.head) && !s.hidden && s.report && s.text === 'GAME A pgn4', s);
    c.paste('GAME B pgn4');
    await c.run4pcReview();
    s = c.st();
    ok('REVIEW-4: Stop on game B hides the 4-player section instead of leaving A under "Replaying..."', s.hidden && s.status === 'Stopped.', s);
    ok('REVIEW-4: ...and keeps neither A\'s report nor its PGN4 for the revisit to restore over B', !s.report && s.text === '', s);
})().catch(e => { fails++; console.log('FAIL REVIEW-4 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 REVIEWCORE-1: the fast-and-right line counts only moves that were a real choice ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const Core = c.MephistoReviewCore;
    // 40 white moves: 10 premoved book moves at 0.4 s (9 of them the engine's first choice), then 30
    // real choices at 5-25 s with 40% first choice and a few of them quick
    const game = (bookSecs) => {
        const moves = [];
        for (let k = 0; k < 40; k++) {
            const book = k < 10, top = book ? k !== 3 : (k % 5 < 2);
            moves.push({color: 'w', ply: 2 * k, best: 'x', rank: top ? 1 : 2, isBook: book, onlyMove: false, isRecapture: false,
                        seconds: book ? bookSecs : (k >= 30 && k < 35 ? 1 : 5 + ((k * 7) % 21)), acc: top ? 100 : 80, cpLoss: top ? 0 : 30});
            moves.push({color: 'b', ply: 2 * k + 1});
        }
        return Core.indicators(moves, 'w', 3, {mid: 20, end: null}, {});
    };
    const pre = game(0.4), slow = game(6);
    ok('REVIEWCORE-1: premoved book moves are not counted among the quickest moves', pre.fastN === 5 && pre.fastTop1 === 0.4, [pre.fastN, pre.fastTop1]);
    ok('REVIEWCORE-1: ...so the fast line does not read Strong off the opening', !Core.evidence(pre, {}).some(e => e.key === 'fast' && e.level !== 'normal'),
       Core.evidence(pre, {}).filter(e => e.key === 'fast'));
    ok('REVIEWCORE-1: ...and the same game with the opening at normal speed counts the same quick real moves', slow.fastN === 5 && slow.fastTop1 === 0.4, [slow.fastN, slow.fastTop1]);
}
// ---- audit 3.1.331 REVIEWCORE-2: a ';' comment holding '(' or '{' does not cut the game short ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const one = (t) => c.MephistoReviewCore.parsePgn(t)[0];
    const sans = (t) => one(t).moves.map(m => m.san).join(' ');
    ok('REVIEWCORE-2: a "(" inside a ";" comment is comment text, not a variation that swallows the game',
       sans('[Event "x"]\n[Result "*"]\n\n1. e4 e5 ; best by test (Fischer\n2. Nf3 Nc6 3. Bb5 a6 *') === 'e4 e5 Nf3 Nc6 Bb5 a6',
       sans('[Event "x"]\n[Result "*"]\n\n1. e4 e5 ; best by test (Fischer\n2. Nf3 Nc6 3. Bb5 a6 *'));
    const g = one('[Event "x"]\n\n1. e4 e5 ; a {brace\n2. Nf3 {[%clk 0:01:00]} Nc6 3. Bb5 a6 *');
    ok('REVIEWCORE-2: ...and a "{" inside one does not eat the moves and clocks up to the next "}"',
       g.moves.map(m => m.san).join(' ') === 'e4 e5 Nf3 Nc6 Bb5 a6' && g.moves[2].clk === 60, g.moves.map(m => [m.san, m.clk]));
    const b = one('1. e4 {a ; b} e5 (1... c5 ; x\n) 2. Nf3 *');
    ok('REVIEWCORE-2: ...a ";" inside a brace comment is still brace text, and variations still drop',
       b.moves.map(m => m.san).join(' ') === 'e4 e5 Nf3' && b.moves[0].comment === 'a ; b', b.moves.map(m => [m.san, m.comment]));
}
// ---- audit 3.1.331 REVIEWCORE-3: tagless games pasted together are read as separate games ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const read = (t) => c.MephistoReviewCore.parsePgn(t).map(g => [g.result, g.moves.map(m => m.san).join(' ')]);
    const two = read('1. e4 e5 2. Nf3 Nc6 1-0\n\n1. d4 d5 2. c4 e6 0-1\n');
    ok('REVIEWCORE-3: two tagless games separated by a blank line are two games, each with its own result',
       JSON.stringify(two) === JSON.stringify([['1-0', 'e4 e5 Nf3 Nc6'], ['0-1', 'd4 d5 c4 e6']]), two);
    const tagged = c.MephistoReviewCore.parsePgn('[White "a"]\n[Result "1/2-1/2"]\n\n1. e4 e5 1/2-1/2\n1. d4 d5 *');
    ok('REVIEWCORE-3: ...after a tagged game the tags stay with the first game only',
       tagged.length === 2 && tagged[0].tags.White === 'a' && tagged[0].result === '1/2-1/2' && !tagged[1].tags.White && tagged[1].result === '*',
       tagged.map(g => [g.tags, g.result]));
    const tail = c.MephistoReviewCore.parsePgn('1. e4 {[%clk 0:01:00]} e5 1-0 {White wins}');
    ok('REVIEWCORE-3: ...one game with a comment after its result is still one game',
       tail.length === 1 && tail[0].moves.length === 2 && tail[0].result === '1-0', tail.map(g => g.moves.length));
}
// ---- audit 3.1.331 REVIEWCORE-4: an exported clock never has a "60.0" seconds field ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const clk = (sec) => (/\[%clk ([^\]]+)\]/.exec(c.MephistoReviewCore.annotatedPgn({moves: [{san: 'e4', clk: sec}]})) || [])[1];
    const got = [59.96, 119.95, 3599.97, 9.99, 151.4].map(clk);
    ok('REVIEWCORE-4: a clock that rounds up to the minute carries into it (59.96 s -> 0:01:00.0, 3599.97 s -> 1:00:00.0)',
       JSON.stringify(got) === JSON.stringify(['0:01:00.0', '0:02:00.0', '1:00:00.0', '0:00:10.0', '0:02:31.4']), got);
    const back = c.MephistoReviewCore.parsePgn(c.MephistoReviewCore.annotatedPgn({moves: [{san: 'e4', clk: 59.96}, {san: 'e5', clk: 119.95}]}))[0];
    ok('REVIEWCORE-4: ...and reads back as the rounded clock', back.moves[0].clk === 60 && back.moves[1].clk === 120, back.moves.map(m => m.clk));
}
// ---- audit 3.1.331 REVIEW4PC-1: a 4-player review scores Tetrarch's `mate N` lines and the mated end position ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL review-4pc.js and classifier, over a fake host port that answers the way
    // tetrarch-host.py does: a mate line carries `mate` and no `score`, a mated seat gets 0000
    const run = async (pgn4, analyse) => {
        const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
        c.self = c;
        c.chrome = {runtime: {connect() {
            const L = [];
            return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
                postMessage(m) { setTimeout(() => {
                    const r = m.cmd === 'pgn4' ? pgn4 : m.cmd === 'configure' ? {ok: true} : analyse[m.fen4];
                    L.forEach(f => f({...r, id: m.id}));
                }, 0); }};
        }}};
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        return {r: await c.Mephisto4PC.runReview('x', {movetime: 50}), M: c.Mephisto4PC, MATE: c.MephistoClassify.MATE_CP};
    };
    const nc = [false, false, false, false];
    const fr = (i, turn, move, check) => ({ply: i, fen4: 'f' + i, turn, alive: [true, true, true, true], move, token: move, check: check || nc});
    try {
        // Teams: Red blunders into a mate-in-1, Blue/Green mate Red. Mate lines as the host relays them.
        const teams = {variant: 'Teams', mode: '1', setup: 'classic', tags: {}, terminations: [],
            frames: [fr(0, 'R', null), fr(1, 'B', 'r2'), fr(2, 'Y', 'b1'), fr(3, 'G', 'y1'), fr(4, 'R', 'g1', [true, false, false, false])]};
        const ta = {f0: {bestmove: 'r1', lines: [{move: 'r1', score: 50}, {move: 'r2', score: 40}]},
                    f1: {bestmove: 'b1', lines: [{move: 'b1', mate: 1, rawScore: 'mate 1'}]},
                    f2: {bestmove: 'y1', lines: [{move: 'y1', mate: -1, rawScore: 'mate -1'}]},
                    f3: {bestmove: 'g1', lines: [{move: 'g1', mate: 0, rawScore: 'mate 0'}]},
                    f4: {bestmove: '0000', lines: [{move: '0000', pv: ['0000']}]}};
        const {r, M, MATE} = await run(teams, ta);
        ok('REVIEW4PC-1: every Teams position has an eval, the mate-scored ones and the mated end position included',
           r.evals.every(e => typeof e.teamCp === 'number'), r.evals.map(e => e.teamCp));
        ok('REVIEW4PC-1: ...a mate for Blue/Green reads as a mate against Red/Yellow, and Green about to mate (`mate 0`) as one too',
           r.evals[1].teamCp === -(MATE - 1) && r.evals[2].teamCp === -(MATE - 1) && r.evals[3].teamCp === -MATE && r.evals[4].teamCp === -MATE,
           r.evals.map(e => e.teamCp));
        ok('REVIEW4PC-1: every move is graded, and walking into a mate-in-1 is a blunder',
           r.moves.length === 4 && r.moves.every(m => m.klass) && r.moves[0].klass === 'blunder' && r.moves[3].klass === 'best',
           r.moves.map(m => m.klass));
        ok('REVIEW4PC-1: ...so Red/Yellow\'s accuracy counts the blunder', r.accuracy[0] != null && r.accuracy[0] < 60 && r.counts[0].blunder === 1,
           [r.accuracy, r.counts]);
        ok('REVIEW4PC-1: the mated position names no best move (not "0000")', r.evals[4].best === null && r.evals[4].lines.length === 0, r.evals[4]);
        ok('REVIEW4PC-1: a mate score prints as one (#N / #-N), a plain one in pawns',
           M.scoreText && M.scoreText(-(MATE - 1)) === '#-1' && M.scoreText(MATE - 2) === '#2' && M.scoreText(-MATE) === '#-0'
           && M.scoreText(-130) === '-1.30' && M.scoreText(null) === null, M.scoreText && [-(MATE - 1), MATE - 2, -130].map(M.scoreText));
        // FFA grades within one search: a missed mate-in-2 is now priced against the move played
        const ffa = {variant: 'FFA', mode: '0', setup: 'classic', tags: {}, terminations: [], frames: [fr(0, 'R', null), fr(1, 'B', 'r2')]};
        const fa = {f0: {bestmove: 'r1', lines: [{move: 'r1', mate: 2}, {move: 'r2', score: 0}]}, f1: {bestmove: 'b1', lines: [{move: 'b1', score: 10}]}};
        const f = (await run(ffa, fa)).r;
        ok('REVIEW4PC-1: FFA: a move that lets a forced mate go is graded (a miss), not left blank', f.moves[0].klass === 'miss', f.moves[0]);
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-1: threw ' + e.message); }
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('REVIEW4PC-1: the 4-player move list and eval line print through scoreText, not cp/100',
       /scoreText\(m\.teamCpAfter\)/.test(rv) && /scoreText\(ev\.teamCp\)/.test(rv) && !/teamCpAfter \/ 100|ev\.teamCp \/ 100/.test(rv));
})();
// ---- audit 3.1.331 REVIEW4PC-2: FFA, a seat taken out with no `#`/`S` token (chess.com) does not get the next seat's move ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL review-4pc.js over a fake host, with frames shaped like Tetrarch's pgn4.replay of a
    // chess.com export: Yellow mates Green, no terminator, so frame 3 still says Green to move and
    // the move out of it is Red's (Green is dead in frame 4)
    const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
    c.self = c;
    const T = [true, true, true, true], nc = [false, false, false, false];
    const fr = (i, turn, move, alive, check) => ({ply: i, fen4: 'f' + i, turn, alive: alive || T, move, token: move, check: check || nc});
    const game = {variant: 'FFA', mode: '0', setup: 'classic', tags: {}, terminations: [{ply: 3, seat: 'G', reason: 'checkmate', implied: true}],
        frames: [fr(0, 'R', null), fr(1, 'B', 'r1'), fr(2, 'Y', 'b1'), fr(3, 'G', 'y1', T, [false, false, false, true]),
                 fr(4, 'B', 'r2', [true, true, true, false]), fr(5, 'Y', 'b2', [true, true, true, false])]};
    const best = {f0: 'r1', f1: 'b1', f2: 'y1', f3: 'r2', f4: 'b2', f5: 'y3'};
    c.chrome = {runtime: {connect() {
        const L = [];
        return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
            postMessage(m) { setTimeout(() => {
                const r = m.cmd === 'pgn4' ? game : m.cmd === 'configure' ? {ok: true}
                    : {bestmove: best[m.fen4], lines: [{move: best[m.fen4], score: 20}]};
                L.forEach(f => f({...r, id: m.id}));
            }, 0); }};
    }}};
    try {
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        const r = await c.Mephisto4PC.runReview('x', {movetime: 50});
        ok('REVIEW4PC-2: the move after an implied elimination is credited to the seat that played it (Red), not the dead one (Green)',
           r.moves[3].seat === 'R' && r.moves[3].seatName === 'Red' && r.moves[3].group === 0, r.moves.map(m => m.seat));
        ok('REVIEW4PC-2: ...so the engine-move tally is Red 2 of 2, Green 0 of 0',
           r.matched[0].of === 2 && r.matched[0].hit === 2 && r.matched[3].of === 0, r.matched);
        ok('REVIEW4PC-2: ...and that position\'s eval names Red as the side it is for',
           r.evals[3].mover === 'R' && r.evals[2].mover === 'Y' && r.evals[5].mover === 'Y', r.evals.map(e => e.mover));
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-2: threw ' + e.message); }
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const body = declSrc(rv, 'show4pcPly');
    ok('REVIEW4PC-2: the 4-player eval line names the mover the review resolved, not the frame\'s stuck seat',
       /const side = ev\.mover \|\| f\.turn;/.test(body) && !/seatName\[f\.turn\]/.test(body));
})();
// ---- audit 3.1.331 REVIEW4PC-3: the 4-player review tells Tetrarch the game's setup, so it searches on that setup's net ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL review-4pc.js over a fake host; the pgn4 reply carries `setup` as tetrarch-host.py sends it
    const configured = async (setup) => {
        const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
        c.self = c;
        const sent = [];
        const nc = [false, false, false, false], T = [true, true, true, true];
        const game = {variant: 'Teams', mode: '1', setup, tags: {}, terminations: [],
            frames: [{ply: 0, fen4: 'f0', turn: 'R', alive: T, move: null, check: nc}, {ply: 1, fen4: 'f1', turn: 'B', alive: T, move: 'r1', token: 'r1', check: nc}]};
        c.chrome = {runtime: {connect() {
            const L = [];
            return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
                postMessage(m) { sent.push(m); setTimeout(() => {
                    const r = m.cmd === 'pgn4' ? game : m.cmd === 'configure' ? {ok: true} : {bestmove: 'x', lines: [{move: 'x', score: 10}]};
                    L.forEach(f => f({...r, id: m.id}));
                }, 0); }};
        }}};
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        await c.Mephisto4PC.runReview('x', {movetime: 50});
        const cf = sent.filter(m => m.cmd === 'configure');
        return {n: cf.length, opts: cf[0] && cf[0].options, firstAnalyse: sent.findIndex(m => m.cmd === 'analyse'), at: sent.indexOf(cf[0])};
    };
    try {
        const m = await configured('modern');
        ok('REVIEW4PC-3: a modern-setup game configures Setup modern, with Mode, before the first search',
           m.n === 1 && m.opts.Setup === 'modern' && m.opts.Mode === 'teams' && m.opts.MultiPV === 1 && m.at < m.firstAnalyse, m);
        const cl = await configured('classic');
        ok('REVIEW4PC-3: ...a classic one configures Setup classic', cl.opts.Setup === 'classic', cl);
        const none = await configured(undefined);
        ok('REVIEW4PC-3: ...an old host that sends no setup gets no Setup option (the engine keeps its own)', none.n === 1 && !('Setup' in none.opts), none);
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-3: threw ' + e.message); }
})();
// ---- audit 3.1.331 EEHOST-1: an engine update keeps the installed engine readable until the new one is stored ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // ee-host.js with an in-memory IndexedDB and a fetch that serves `JS of <ver>` / the version's bytes
    const load = (fetchImpl) => {
        const store = new Map(), later = (f) => setTimeout(f, 0);
        // eeIdb settles on tx.oncomplete (audit 3.1.335 EEHOST-1), so the fake transaction commits after the request
        const indexedDB = {open() { const rq = {}; later(() => { rq.result = {close() {}, transaction() { const tx = {objectStore() {
            const op = (fn) => { const r = {}; later(() => { try { r.result = fn(); r.onsuccess && r.onsuccess(); later(() => tx.oncomplete && tx.oncomplete()); } catch (e) { r.error = e; tx.error = e; r.onerror && r.onerror(); tx.onerror && tx.onerror(); } }); return r; };
            return {get: k => op(() => store.get(k)), put: (v, k) => op(() => { store.set(k, v); }), delete: k => op(() => { store.delete(k); })};
        }}; return tx; }}; rq.onsuccess(); }); return rq; }};
        const c = vm.createContext({indexedDB, fetch: fetchImpl, Blob, setTimeout, Promise, Number, Math, String, Error, TextEncoder});
        c.self = c;
        const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeVersion, eeUpdate, eeCached, eeDownload, eeForget})', c);
        store.set('js:1.130.70', 'JS of 1.130.70'); store.set('wasm:1.130.70', new TextEncoder().encode('1.130.70').buffer);
        store.set('installed-version', '1.130.70');
        return {ee, store};
    };
    const body = (ver) => { let sent = false; return {ok: true, headers: {get: () => String(ver.length)},
        body: {getReader: () => ({read: async () => sent ? {done: true} : (sent = true, {done: false, value: new TextEncoder().encode('\0asm' + ver)})})}}; };
    const verOf = (url) => url.match(/explanation-engine\/([\d.]+)\//)[1];
    const dec = (b) => b ? new TextDecoder().decode(b) : null;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    // 1) the update's wasm download fails after 40 ms; Classify is pressed during it, and a Download too
    {
        let n = 0;
        const {ee, store} = load(async (url) => {
            const v = verOf(url);
            if (url.endsWith('.js')) return {ok: true, text: async () => `JS of ${v}`};
            const call = ++n;
            await wait(call === 1 ? 40 : 80);
            if (call === 1) throw new TypeError('Failed to fetch');
            return body(v);
        });
        await ee.eeVersion();
        const upd = ee.eeUpdate('1.131.0', () => {}).then(() => 'updated', e => 'failed: ' + e.message);
        await wait(10);
        const mid = await ee.eeCached();
        ok('EEHOST-1: Classify during an update still finds the installed engine (not "Download the engine first")',
           !!mid && mid.js === 'JS of 1.130.70', mid && mid.js);
        const get = ee.eeDownload(() => {});
        const res = await upd;
        await get;
        ok('EEHOST-1: ...the failed update reports its error', res === 'failed: Failed to fetch', res);
        ok('EEHOST-1: a Download pressed mid-update stores the INSTALLED build under its own keys, never the newer bytes',
           store.get('js:1.130.70') === 'JS of 1.130.70' && dec(store.get('wasm:1.130.70')) === '\0asm1.130.70' && !store.has('js:1.131.0'),
           [store.get('js:1.130.70'), dec(store.get('wasm:1.130.70')), [...store.keys()]]);
        ok('EEHOST-1: ...and the installed version still reads 1.130.70', await ee.eeVersion() === '1.130.70' && store.get('installed-version') === '1.130.70');
    }
    // 2) a successful update: old engine readable during the download, the new one installed after, old blobs dropped
    {
        const {ee, store} = load(async (url) => {
            const v = verOf(url);
            if (url.endsWith('.js')) return {ok: true, text: async () => `JS of ${v}`};
            await wait(30);
            return body(v);
        });
        await ee.eeVersion();
        const upd = ee.eeUpdate('1.131.0', () => {});
        await wait(10);
        const mid = await ee.eeCached();
        await upd;
        const after = await ee.eeCached();
        ok('EEHOST-1: during a successful update the old engine is served; after it, the new one under its own keys',
           mid && mid.js === 'JS of 1.130.70' && after && after.js === 'JS of 1.131.0' && dec(after.wasm) === '\0asm1.131.0',
           [mid && mid.js, after && after.js]);
        ok('EEHOST-1: ...the version is stamped and the old blobs are gone',
           store.get('installed-version') === '1.131.0' && !store.has('js:1.130.70') && !store.has('wasm:1.130.70'), [...store.keys()]);
    }
    // audit 3.1.347 GAP-02: a login or proxy page answers 200 too; stored as the engine it replaced the working one
    for (const [what, js, wasm] of [['the .js is a web page', '\n<!doctype html><title>Just a moment...</title>', '\0asm1'], ['the .js is empty', ' ', '\0asm1'],
                                    ['the .wasm is a web page', 'JS', '<!doctype html>'], ['the .wasm is empty', 'JS', '']]) {
        const {ee, store} = load(async (url) => url.endsWith('.js') ? {ok: true, text: async () => js}
            : {ok: true, headers: {get: () => null}, body: new Response(wasm).body || new Blob([]).stream()});
        await ee.eeVersion();
        const res = await ee.eeUpdate('1.131.0', () => {}).then(() => 'updated', e => e.message);
        ok(`GAP-02 (3.1.347): an update is refused when ${what}, and the installed engine stays`, /not the engine file/.test(res) && await ee.eeVersion() === '1.130.70'
           && [...store.keys()].sort().join() === 'installed-version,js:1.130.70,wasm:1.130.70' && store.get('js:1.130.70') === 'JS of 1.130.70', [res, [...store.keys()]]);
    }
    ok('EEHOST-1: Remove engine is disabled while the update downloads, and re-enabled after',
       /if \(forget\) forget\.disabled = true;\s*await eeUpdate\(target,/.test(rsrc)
       && /finally \{ btn\.disabled = false; if \(forget\) forget\.disabled = false; \}/.test(rsrc));
})();
// ---- audit 3.1.331 EEHOST-2: Check for update says it could not reach chess.com instead of "newest build" ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const check = async (answer) => {
        let calls = 0;
        const c = vm.createContext({Promise, Number, Math, String, Error, Object, RegExp, setTimeout, console, navigator: {platform: 'MacIntel'},
            fetch: async (url, opt) => { calls++; return answer(url.match(/explanation-engine\/([\d.]+)\//)[1], opt); }});
        c.self = c;
        vm.runInContext(isrc, c); c.MephistoI18n.setFallback(en);
        const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeCheckUpdate})', c);
        try { return {v: await ee.eeCheckUpdate('1.124.57'), calls}; }
        catch (e) { return {err: c.MephistoI18n.errMsg(e), calls}; }
    };
    const r03 = 'MPH-R03: ' + en['err.R03'];
    const off = await check(async () => { throw new TypeError('Failed to fetch'); });
    ok('EEHOST-2: offline, the check fails with its own code and the reason, not a newest-build claim (3.1.333 EEHOST-1)', /^MPH-R13: Could not check chess\.com for the engine update \(HEAD [^)]*Failed to fetch\)/.test(off.err || ''), off);
    const wall = await check(async () => ({ok: false, status: 403}));
    ok('EEHOST-2: a 403 on the probes is the same code and names the status (3.1.333 EEHOST-1)', /^MPH-R13: .*\(HTTP 403\)/.test(wall.err || '') && wall.calls === 1, wall);
    const none = await check(async () => ({ok: false, status: 404}));
    ok('EEHOST-2: 404 on every probe still means "nothing newer" (the installed version comes back)', none.v === '1.124.57' && none.calls === 6, none);
    const newer = await check(async (v) => ({ok: v === '1.125.0', status: v === '1.125.0' ? 200 : 404}));
    ok('EEHOST-2: ...and a live 1.125.0 among 404s is found', newer.v === '1.125.0', newer);
    ok('EEHOST-2: the update status line shows the coded, translated error', /eeSay\(tr\('rv\.ee_update_failed', 'Could not update: \{e\}', \{e: MephistoI18n\.errMsg\(e\)\}\), true\);/.test(rsrc));
})();
// ---- audit 3.1.331 CLASSIFYCORE-1: a double push that can be taken en passant is material offered ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    const sac = (fen, uci) => vm.runInContext(`self.MephistoClassify.sacrificesMaterial(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(uci)})`, c);
    // 1.c4 bxc3 e.p. with nothing able to retake on c3: the pawn is simply given
    const loose = sac('4k3/8/8/8/1p6/8/2P5/4K3 w - - 0 1', 'c2c4');
    // the same push with d2 covering c3: 1.c4 bxc3 2.dxc3 is a pawn trade
    const covered = sac('4k3/8/8/8/1p6/8/2PP4/4K3 w - - 0 1', 'c2c4');
    // a single push onto a pawn-attacked square, which was already seen
    const single = sac('4k3/8/8/1p6/8/2P5/8/4K3 w - - 0 1', 'c3c4');
    ok('CLASSIFYCORE-1: a double push the opponent takes en passant for free is material offered', loose === true, loose);
    ok('...the exchange continues on the en passant square, so a retake there makes it a pawn trade', covered === false, covered);
    ok('...a single push onto an attacked square still counts as before', single === true, single);
}
// ---- audit 3.1.331 CLASSIFYCORE-2: a recapture that queens inside the exchange counts its promotion ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    const sac = (fen, uci) => vm.runInContext(`self.MephistoClassify.sacrificesMaterial(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(uci)})`, c);
    // 1.Qc8+ Rxc8 2.bxc8=Q+: a queen for a rook and a new queen, White comes out a rook ahead
    const deflect = sac('3r2k1/1P6/8/8/8/8/2Q5/6K1 w - - 0 1', 'c2c8');
    // 1.Rb8+ Nxb8 2.axb8=Q: the same with a rook and a knight
    const rook = sac('7k/P2n4/8/8/8/8/8/1R5K w - - 0 1', 'b1b8');
    // without the a7 pawn the rook really is given for the knight
    const plain = sac('7k/3n4/8/8/8/8/8/1R5K w - - 0 1', 'b1b8');
    ok('CLASSIFYCORE-2: a deflection the mover wins back by queening on the recapture is not a sacrifice', deflect === false, deflect);
    ok('...the same with Rb8+ Nxb8 axb8=Q', rook === false, rook);
    ok('...a rook given for a knight with no promotion behind it still counts as offered', plain === true, plain);
}
// ---- audit 3.1.332 REVIEW-1: a game picked from the list during a run gets its Game type when the run ends ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const c = {console: {log() {}}, URLSearchParams};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    // the page wiring from just after the comment above the pick listener through the listener itself
    const a = src.indexOf("$('rv_pgn').addEventListener('input', parsePgnBox);");
    const b = src.indexOf("$('rv_file_btn').addEventListener(", a);
    const wiring = src.slice(a + "$('rv_pgn').addEventListener('input', parsePgnBox);".length, b);
    ok('the pick wiring is found', a > 0 && b > a && /rv_game_select/.test(wiring));
    const store = {}, status = {textContent: ''}, timers = [];
    let change = null;
    Object.assign(c, {MephistoConfig: {get: k => store[k], set: (k, v) => { store[k] = v; }},
        CFG_DEFAULTS: {rv_variant: 'chess', rv_variant_which: 'crazyhouse'}, Core: c.MephistoReviewCore, selIdx: 0,
        setTimeout: (f, ms, ...args) => { timers.push(() => f(...args)); return timers.length; }, clearTimeout: () => {},
        $: id => id === 'rv_game_select' ? {value: String(c.selIdx), addEventListener: (ev, f) => { change = f; }}
            : id === 'rv_pgn_status' ? status : null,
        note: t => { status.textContent = t || ''; }});
    vm.runInContext('var games = [], running = false;'
        + 'function selectedGame() { return games[+$("rv_game_select").value] || games[0]; }'
        + ['tr', 'cfg', 'setCfg', 'RV_FAIRY_ONLY', 'RV_FAIRY_ENGINE', 'RV_PGN_VARIANTS', 'RV_PGN4_VARIANTS', 'is4pcGame', 'rvChessVariant', 'reportVariant', 'syncGameTypeUi', 'looks960', 'variantLabel', 'detectVariantFrom', 'markGameRules'].map(n => declSrc(src, n)).join('\n') + '\n'
        + ';(function () {' + wiring + '})();', c);
    const drain = () => { while (timers.length) timers.shift()(); };
    const scenario = (pgn) => {
        for (const k in store) delete store[k];
        timers.length = 0;
        vm.runInContext('games = Core.parsePgn(pgn); markGameRules(games); selIdx = 0; detectVariantFrom(selectedGame()); running = true;',
            Object.assign(c, {pgn}));
        const during = c.rvChessVariant();
        c.selIdx = 1; change();                       // picked while game 1 is being analysed
        timers.shift()?.();                           // a tick while the run still holds the page
        const still = c.rvChessVariant();
        status.textContent = 'Stopped.';              // the run's own outcome line
        vm.runInContext('running = false;', c);
        drain();
        return {during, still, after: c.rvChessVariant(), status: status.textContent};
    };
    let r = scenario('[Variant "Crazyhouse"]\n\n1. e4 e5 *\n\n[Event "b"]\n\n1. e4 e5 2. Nf3 Nc6 *\n');
    ok('crazyhouse then a standard pick mid-run: the next single run is chess',
       r.during === 'crazyhouse' && r.still === 'crazyhouse' && r.after === 'chess', r);
    ok('...and the change joins the run outcome line', r.status === 'Stopped. Game type set to Chess from the PGN.', r.status);
    r = scenario('[Event "a"]\n\n1. e4 e5 *\n\n[Variant "Crazyhouse"]\n\n1. e4 d5 *\n');
    ok('standard then a crazyhouse pick mid-run: the next single run is crazyhouse', r.during === 'chess' && r.after === 'crazyhouse', r);
    // an idle pick still syncs at once with the list sentence
    c.selIdx = 0; change();
    ok('an idle pick syncs at once', c.rvChessVariant() === 'chess' && status.textContent === '2 games read. Game type set to Chess from the PGN.', status.textContent);
}
// ---- audit 3.1.332 REVIEW-2: a Maia-1 band engine whose start fails is disposed by the strength pass ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const strengthSrc = ['tr', 'STRENGTH_MULTIPV', 'strengthModel', 'humanJudgedBy', 'strengthBands', 'strengthUsable', 'STRENGTH_MIN_MOVES', 'strengthKind', 'strengthPass', 'strengthSweep'].map(n => declSrc(src, n)).join('\n');
    ok('the strength pass is found', /function strengthPass\(/.test(strengthSrc));
    const made = [];
    const c = {console, cancel: false, MAIA_BANDS: [1100, 1200, 1300], takesRating: k => k === 'maia3',
        ratingSteps: () => [1500], ratingFor: () => 1500, cfg: k => ({rv_human: 'maia', rv_strength: true})[k],
        Core: {gamePhases: () => ({}), phaseOf: () => 'opening'},
        makeEngine: (kind, opts, id) => {
            const e = {id, disposed: 0, async start() { throw new Error('Maia net failed to load'); },
                dispose() { this.disposed++; }, send() {}, async analyse() { return {lines: []}; }};
            made.push(e);
            return e;
        }};
    vm.runInNewContext(strengthSrc + ';this.strengthPass = strengthPass;', c);
    (async () => {
        const moves = Array.from({length: 10}, (_, i) => ({ply: i, color: i % 2 ? 'b' : 'w', san: 'x', uci: 'e2e4', isBook: false, onlyMove: false}));
        const positions = Array.from({length: 11}, () => ({fen: 'f', turn: 'w'}));
        const r = await c.strengthPass(positions, moves, {plan() {}, tick() {}}, {opts: {variant: 'chess'}, human: null});
        ok('a failed band start still costs only the estimate', r === null, r);
        ok('...and the band engine it made is disposed', made.length === 1 && made[0].disposed === 1,
           made.map(e => [e.id, e.disposed]));
        // A net with a dial is set to each band, both players' ratings, before that band's moves are asked: without
        // it every band is the same model and "plays like" compares it with itself.
        const dial = {}, seen = [];
        const human = {send(line) { const m = /^setoption name (\w+) value (\d+)$/.exec(line); if (m) dial[m[1]] = +m[2]; },
            analyse: async () => { seen.push(`${dial.SelfElo}/${dial.OppoElo}/${dial.MultiPV}`); return {lines: [{pv: ['e2e4'], prob: 0.5}]}; }};
        c.ratingSteps = () => [1100, 1500, 1900]; c.strengthForSide = () => null;
        await c.strengthPass(positions, moves, {plan() {}, tick() {}}, {opts: {variant: 'chess', humanKind: 'maia3', humanLevel: 1700, strength: true}, human});
        ok('SWEEP-DIAL: each band asks all ten moves at its own rating for both players, with every legal move listed',
           seen.join() === [1100, 1500, 1900].flatMap(b => Array(10).fill(`${b}/${b}/64`)).join(), seen);
        ok('SWEEP-DIAL: ...and the engine goes back at the rating and width of the human pass',
           dial.SelfElo === 1700 && dial.OppoElo === 1700 && dial.MultiPV === 5, dial);
    })().catch(e => { fails++; console.log('FAIL REVIEW-2 check threw: ' + e); });
}
// audit 3.1.332 REVIEWCORE-1: black's move number written with the Unicode ellipsis ("1… e5",
// "12…Nf6", "1. … e5") was pushed as a SAN and the whole game rejected; "½-½" was read as a move
{
    const rc = {console};
    rc.self = rc;
    vm.createContext(rc);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), rc);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), rc);
    const P = (t) => rc.MephistoReviewCore.parsePgn(t)[0];
    const sans = (t) => P(t).moves.map(m => m.san);
    eq('332 REVIEWCORE-1: "1… e5" is a move number, not a move', sans('1. e4 {Best by test} 1… e5 2. Nf3 *'), ['e4', 'e5', 'Nf3']);
    eq('332 REVIEWCORE-1: "3…a6" with no space reads as a6', sans('1. e4 e5 2. Nf3 Nc6 3. Bb5 3…a6 *'), ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6']);
    eq('332 REVIEWCORE-1: "1. … e5" (spaced ellipsis) reads as e5', sans('1. e4 1. … e5 *'), ['e4', 'e5']);
    const g = P('1. e4 {a … in a comment} e5 ½-½');
    eq('332 REVIEWCORE-1: "½-½" is the result, not a move', [g.moves.map(m => m.san), g.result], [['e4', 'e5'], '1/2-1/2']);
    eq('332 REVIEWCORE-1: comment text keeps its ellipsis', g.moves[0].comment, 'a … in a comment');
}
// ---- audit 3.1.332 REVIEW4PC-1: a Teams game ending on a terminator token (R/T/#/S) leaves that last frame unscored, not 0.00 ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL review-4pc.js over a fake host; the terminator frame is shaped like Tetrarch's pgn4.replay
    // (move null, the leaving seat dead, turn on the next seat) and the host refuses to search it
    const run = async (game) => {
        const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
        c.self = c;
        c.chrome = {runtime: {connect() {
            const L = [];
            return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
                postMessage(m) { setTimeout(() => {
                    const r = m.cmd === 'pgn4' ? game : m.cmd === 'configure' ? {ok: true}
                        : m.fen4 === 'end' ? {error: 'Tetrarch: search failed: ValueError: Teams ends when a seat is mated, so no seat is dead during search'}
                        : m.fen4 === 'mated' ? {bestmove: '0000', lines: [{move: '0000', pv: ['0000']}]}
                        : {bestmove: 'x1', lines: [{move: 'x1', score: -225}]};
                    L.forEach(f => f({...r, id: m.id}));
                }, 0); }};
        }}};
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        const r = await c.Mephisto4PC.runReview('x', {movetime: 50});
        r.MATE = c.MephistoClassify.MATE_CP;
        return r;
    };
    const T = [true, true, true, true], nc = [false, false, false, false];
    const fr = (i, turn, move) => ({ply: i, fen4: 'f' + i, turn, alive: T, move, token: move, check: nc});
    const end = (tok) => ({ply: 5, fen4: 'end', turn: 'B', alive: [false, true, true, true], move: null, token: tok, check: nc});
    const game = (tok) => ({variant: 'Teams', mode: '1', setup: 'classic', tags: {}, terminations: [],
        frames: [fr(0, 'R', null), fr(1, 'B', 'r1'), fr(2, 'Y', 'b1'), fr(3, 'G', 'y1'), fr(4, 'R', 'g1'), end(tok)]});
    try {
        for (const tok of ['R', '#']) {
            const r = await run(game(tok));
            ok(`REVIEW4PC-1 (3.1.332): a Teams game ending '${tok}' leaves the terminator frame unscored, not a 0.00 draw`,
               r.evals[5].teamCp === null && r.evals[4].teamCp === -225 && r.moves.length === 4, r.evals.map(e => e.teamCp));
        }
        // the mated end position WITHOUT a terminator (chess.com) is still filled from the check flags
        const g = game('R'); g.frames.pop(); g.frames[4].fen4 = 'mated'; g.frames[4].check = [true, false, false, false];
        const r = await run(g);
        ok('REVIEW4PC-1 (3.1.332): ...a mated end frame with no terminator still reads as mated (#-0)',
           r.evals[4].teamCp === -r.MATE, r.evals.map(e => e.teamCp));
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-1 (3.1.332): threw ' + e.message); }
})();
// ---- audit 3.1.332 REVIEW4PC-2: the position before an explicit R/T/#/S token names the seat that leaves as the one to move ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL review-4pc.js over a fake host; the terminator frame is shaped like Tetrarch's pgn4.replay
    // (move null, the leaving seat dead, turn on the next seat)
    const run = async (game) => {
        const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
        c.self = c;
        c.chrome = {runtime: {connect() {
            const L = [];
            return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
                postMessage(m) { setTimeout(() => {
                    const r = m.cmd === 'pgn4' ? game : m.cmd === 'configure' ? {ok: true}
                        : m.fen4 === 'end' ? {error: 'Tetrarch: search failed: ValueError: no seat is dead during search'}
                        : {bestmove: 'x1', lines: [{move: 'x1', score: 20}]};
                    L.forEach(f => f({...r, id: m.id}));
                }, 0); }};
        }}};
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        return c.Mephisto4PC.runReview('x', {movetime: 50});
    };
    const T = [true, true, true, true], nc = [false, false, false, false];
    const fr = (i, turn, move, alive) => ({ply: i, fen4: 'f' + i, turn, alive: alive || T, move, token: move, check: nc});
    try {
        for (const variant of ['Teams', 'FFA']) {
            // Red resigns on its own turn: frame 4 is Red to move, frame 5 the 'R' token with Red out
            const game = {variant, mode: variant === 'FFA' ? '0' : '1', setup: 'classic', tags: {}, terminations: [],
                frames: [fr(0, 'R', null), fr(1, 'B', 'r1'), fr(2, 'Y', 'b1'), fr(3, 'G', 'y1'), fr(4, 'R', 'g1'),
                         {ply: 5, fen4: 'end', turn: 'B', alive: [false, true, true, true], move: null, token: 'R', check: nc}]};
            const r = await run(game);
            ok(`REVIEW4PC-2 (3.1.332): ${variant}: the position before Red's resignation names Red to move, not Blue`,
               r.evals[4].mover === 'R' && r.evals[3].mover === 'G', r.evals.map(e => e.mover));
        }
        // the implied elimination (no token, the 3.1.331 case) still skips the dead seat
        const ffa = {variant: 'FFA', mode: '0', setup: 'classic', tags: {}, terminations: [],
            frames: [fr(0, 'R', null), fr(1, 'B', 'r1'), fr(2, 'Y', 'b1'), fr(3, 'G', 'y1'), fr(4, 'B', 'r2', [true, true, true, false])]};
        const r = await run(ffa);
        ok('REVIEW4PC-2 (3.1.332): ...an implied elimination (no token) still credits the next live seat',
           r.evals[3].mover === 'R' && r.moves[3].seat === 'R', [r.evals.map(e => e.mover), r.moves.map(m => m.seat)]);
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-2 (3.1.332): threw ' + e.message); }
})();
// ---- audit 3.1.332 EEHOST-1: Check for update stops after a bounded number of probes when every HEAD answers 200 ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const check = async (answer) => {
        let calls = 0;
        const c = vm.createContext({Promise, Number, Math, String, Error, Object, RegExp, setTimeout, console, navigator: {platform: 'MacIntel'},
            fetch: async (url, opt) => {
                // harness guard: the old loop never ends on its own
                if (++calls > 5000) throw new Error('harness: unbounded');
                return answer(url.match(/explanation-engine\/([\d.]+)\//)[1], opt);
            }});
        c.self = c;
        vm.runInContext(isrc, c); c.MephistoI18n.setFallback(en);
        const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeCheckUpdate})', c);
        try { return {v: await ee.eeCheckUpdate('1.124.57'), calls}; }
        catch (e) { return {err: c.MephistoI18n.errMsg(e), raw: String(e && e.message), calls}; }
    };
    const r03 = 'MPH-R03: ' + en['err.R03'];
    const all = await check(async () => ({ok: true, status: 200}));
    ok('EEHOST-1: a 200 on every probe ends in MPH-R13 naming the proxy suspicion', /^MPH-R13: .*probes answered; a proxy may be in the way/.test(all.err || ''), all);
    ok('EEHOST-1: ...after a bounded number of HEADs, not the harness guard', all.calls <= 200 && !/harness/.test(all.raw || ''), all);
    const redir = await check(async () => ({ok: true, status: 200, redirected: true}));
    ok('EEHOST-1: a followed redirect to a 200 page is the same error', /^MPH-R13: .*probes answered/.test(redir.err || '') && redir.calls <= 200, redir);
    // a real long patch run inside a new minor is still found under the cap
    const long = await check(async (v) => {
        const [, m, p] = v.split('.').map(Number);
        const live = (m === 124 && p <= 57) || (m === 125 && p <= 80);
        return {ok: live, status: live ? 200 : 404};
    });
    ok('EEHOST-1: a live 1.125.80 among 404s is still found', long.v === '1.125.80', long);
    const real = await check(async (v) => ({ok: v === '1.125.0', status: v === '1.125.0' ? 200 : 404}));
    ok('EEHOST-1: the measured CDN still takes ten HEADs', real.v === '1.125.0' && real.calls === 10, real);
})();
// ---- audit 3.1.332 CLASSIFYCORE-1: a pushed pawn taken free on its own square stays offered when en passant is also on ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    const sac = (fen, uci) => vm.runInContext(`self.MephistoClassify.sacrificesMaterial(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(uci)})`, c);
    // 1.c4: bxc3 e.p. is met by bxc3, but Nxc4 takes the pawn for nothing
    const knight = sac('4k3/8/1n6/8/1p6/8/1PP5/4K3 w - - 0 1', 'c2c4');
    // the black mirror: 1...d5 with exd6 e.p. retaken by cxd6, but Nxd5 is free
    const mirror = sac('4k3/2pp4/8/4P3/8/4N3/8/4K3 b - - 0 1', 'd7d5');
    // c4 covered by d3: Nxc4 dxc4 loses the knight, and the ep line is a pawn trade
    const covered = sac('4k3/8/1n6/8/1p6/3P4/1PP5/4K3 w - - 0 1', 'c2c4');
    // the position is not changed by valuing two exchanges
    const fen = '4k3/8/1n6/8/1p6/8/1PP5/4K3 w - - 0 1';
    ok('CLASSIFYCORE-1 (3.1.332): a double push a knight takes free on its square is offered even with en passant on', knight === true, knight);
    ok('...the same for Black: ...d5 with Nxd5 free beside exd6 e.p.', mirror === true, mirror);
    ok('...with the push square covered and the ep capture retaken it is still no sacrifice', covered === false, covered);
    ok('...the 3.1.331 en passant cases still hold', sac('4k3/8/8/8/1p6/8/2P5/4K3 w - - 0 1', 'c2c4') === true
        && sac('4k3/8/8/8/1p6/8/2PP4/4K3 w - - 0 1', 'c2c4') === false);
    ok('...a repeat call answers the same', sac(fen, 'c2c4') === knight);
}
// ---- audit 3.1.333 REVIEWCORE-1: the batch streak does not run across game boundaries ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('REVIEWCORE-1 (3.1.333): the batch keeps each game\'s moves apart and takes the longest per-game streak',
       rsrc.includes('p.perGame.push(mine)') && /ind\.streak = Math\.max\(0, \.\.\.p\.perGame\.map/.test(rsrc));
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoReviewCore;
    const mv = (n) => Array.from({length: n}, () => ({best: 'e2e4', rank: 1}));
    ok('REVIEWCORE-1 (3.1.333): two runs of 4 are 4 per game, 8 only when pooled (the bug the batch had)',
       K.indicators(mv(4).map((m, i) => ({...m, ply: i, color: 'w'})), 'w', 1, null, {}).streak === 4
       && K.indicators(mv(8).map((m, i) => ({...m, ply: i, color: 'w'})), 'w', 1, null, {}).streak === 8); }
// ---- audit 3.1.333 REVIEWCORE-2: the confidence sentence names only what is missing ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoReviewCore;
    const a = K.estimate([], {moves: 40, secCv: 0.5, maiaN: 0, sharpN: 0}).text;
    ok('REVIEWCORE-2 (3.1.333): a long timed game without Maia does not say "no clock times" or ask for more moves',
       !/clock/.test(a) && !/more moves/.test(a) && /human model/.test(a) && /sharp/.test(a), a);
    const b = K.estimate([], {moves: 14, secCv: null, maiaN: 0, sharpN: 0}).text;
    ok('REVIEWCORE-2 (3.1.333): a short untimed game names all four gaps',
       /^.*On very little\. More moves, the clock times, the human model or more sharp positions would sharpen it\.$/.test(b), b);
    const r = K.estimate([], {moves: 60, secCv: 0.5, maiaN: 20, sharpN: 10}).text;
    ok('REVIEWCORE-2 (3.1.333): a full picture keeps its sentence', /fullest picture/.test(r), r); }
// ---- audit 3.1.333 REVIEWCORE-4: results written with an en dash are results, not moves ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoReviewCore;
    const rd = (t) => { const g = K.parsePgn(t)[0]; return g && [g.result, g.moves.length]; };
    const got = ['1. e4 e5 2. Nf3 Nc6 1–0', '1. e4 e5 2. Nf3 Nc6 0—1', '1. e4 e5 2. Nf3 Nc6 ½–½', '1. e4 e5 2. Nf3 Nc6 ½-½'].map(rd);
    ok('REVIEWCORE-4 (3.1.333): 1–0, 0—1, ½–½ and ½-½ end a 4-move game with the right result',
       JSON.stringify(got) === JSON.stringify([['1-0', 4], ['0-1', 4], ['1/2-1/2', 4], ['1/2-1/2', 4]]), got); }
// ---- audit 3.1.333 REVIEWCORE-3: the win% window that differs from lila is said, not hidden ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cc = fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8');
    ok('REVIEWCORE-3 (3.1.333): classify-core says its +-2000 window and mate=100 differ from lila\'s +-1000',
       /lila ceils the cp at \+-1000/.test(cc) && cc.includes('clamp(cp, -2000, 2000)'));
    // since P5 game accuracy IS lila's number (REVIEW-ACC); only the move grades keep the wider ceiling
    ok('REVIEWCORE-3 (3.1.333): the README says accuracy is Lichess\'s and only move quality has the wider ceiling',
       fs.readFileSync(ROOT + '/README.md', 'utf8').includes("**Accuracy** on Lichess's formula: the same evals give Lichess's number, within its rounding. **Move quality** uses Lichess's win% curve with a wider ceiling")); }
// ---- audit 3.1.333 REVIEWCORE-5: top1, uniform and time need the same sample as the estimate ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoReviewCore;
    const ind = (moves) => ({moves, top1: 1, top3: 1, accStdev: 0, accMean: 99, secCv: 0.01, secMedian: 1, secMean: 1});
    const keys = (n) => K.evidence(ind(n), {}).map(e => e.key);
    ok('REVIEWCORE-5 (3.1.333): an 8-move side gets no top1, uniform or time line', !keys(8).some(k => ['top1', 'uniform', 'time'].includes(k)), keys(8));
    ok('REVIEWCORE-5 (3.1.333): ...a 12-move side gets all three', ['top1', 'uniform', 'time'].every(k => keys(12).includes(k)), keys(12)); }
// ---- audit 3.1.333 REVIEWCORE-6: "Only 1 move." ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoReviewCore;
    const t = K.estimate([], {moves: 1}).text;
    ok('REVIEWCORE-6 (3.1.333): a one-move side reads "Only 1 move.", two read "Only 2 moves."',
       t.startsWith('Only 1 move. ') && K.estimate([], {moves: 2}).text.startsWith('Only 2 moves. '), t); }
// ---- audit 3.1.333 REVIEW4PC-1: FFA, the position before a '#'/'S' token names the next live seat (the engine searched for it) ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL review-4pc.js over a fake host; the terminator frame is shaped like Tetrarch's pgn4.replay
    // (move null, the leaving seat dead, turn on the next seat)
    const run = async (game) => {
        const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
        c.self = c;
        c.chrome = {runtime: {connect() {
            const L = [];
            return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
                postMessage(m) { setTimeout(() => {
                    const r = m.cmd === 'pgn4' ? game : m.cmd === 'configure' ? {ok: true}
                        : m.fen4 === 'end' ? {error: 'Tetrarch: search failed: ValueError: no seat is dead during search'}
                        : {bestmove: 'x1', lines: [{move: 'x1', score: 20}]};
                    L.forEach(f => f({...r, id: m.id}));
                }, 0); }};
        }}};
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        return c.Mephisto4PC.runReview('x', {movetime: 50});
    };
    const T = [true, true, true, true], nc = [false, false, false, false];
    const fr = (i, turn, move, alive) => ({ply: i, fen4: 'f' + i, turn, alive: alive || T, move, token: move, check: nc});
    try {
        for (const [variant, tok, want] of [['FFA', '#', 'B'], ['FFA', 'S', 'B'], ['Teams', '#', 'R'], ['FFA', 'R', 'R']]) {
            const game = {variant, mode: variant === 'FFA' ? '0' : '1', setup: 'classic', tags: {}, terminations: [],
                frames: [fr(0, 'R', null), fr(1, 'B', 'r1'), fr(2, 'Y', 'b1'), fr(3, 'G', 'y1'), fr(4, 'R', 'g1'),
                         {ply: 5, fen4: 'end', turn: 'B', alive: [false, true, true, true], move: null, token: tok, check: nc}]};
            const r = await run(game);
            ok(`REVIEW4PC-1 (3.1.333): ${variant} '${tok}' on Red: the position before it is ${want}'s search`,
               r.evals[4].mover === want, r.evals.map(e => e.mover));
        }
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-1 (3.1.333): threw ' + e.message); }
})();
// ---- audit 3.1.333 REVIEW-2: the human pass advances the progress bar its moves are counted in ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const a = rsrc.indexOf('const humanPass = (async'), b = rsrc.indexOf('\n    })();', a);
    ok('REVIEW-2 (3.1.333): the human pass ticks once per move, as the total assumes', a > 0 && /tick\(tr\('rv\.p_human', 'human model, move/.test(rsrc.slice(a, b))); }
// ---- audit 3.1.333 REVIEW-8: "Stopping after this position…" never outlives the run ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const finals = rsrc.split('} finally {').length - 1, settled = (rsrc.match(/settleStopNote\(\);/g) || []).length;
    ok('REVIEW-8 (3.1.333): all three review runs settle the Stop note in their finally', settled === 3, {finals, settled});
    const fn = (name) => declSrc(rsrc, name) + '\n';
    const el = {textContent: 'Stopping after this position\u2026', classList: {toggle() {}}};
    const c = vm.createContext({$: () => el, report: null, lastNote: null});
    vm.runInContext(fn('tr') + fn('stoppingNote') + fn('stoppedNote') + fn('note') + fn('settleStopNote'), c);
    c.settleStopNote();
    ok('REVIEW-8 (3.1.333): ...which turns the pending note into "Stopped."', el.textContent === 'Stopped.', el.textContent);
    el.textContent = 'Classified'; c.settleStopNote();
    ok('REVIEW-8 (3.1.333): ...and leaves any other line alone', el.textContent === 'Classified', el.textContent); }
// ---- audit 3.1.333 REVIEW-9: the threads/hash warning follows every change of them ----
// The -/+ steppers are gone (P5: one CPU use select writes threads and memory), so the warning is
// refreshed by the select's own sync, on page open and on every level picked.
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const w = rsrc.slice(rsrc.indexOf('function wireCpuUse() {'), rsrc.indexOf('\n}\n', rsrc.indexOf('function wireCpuUse() {')));
    ok('REVIEW-9 (3.1.333): the warning is refreshed from the stored threads and memory on open and on every change',
       /refreshLimitWarnings\(\$\('rv_limits_warn'\), cfg\('rv_threads'\), cfg\('rv_hash'\)\)/.test(w)
       && /setCfg\(k, v\);\n\s*sync\(\);/.test(w) && /\n    sync\(\);$/.test(w)); }
// ---- audit 3.1.333 REVIEW-10: every verdict review.css colours has an arrow and export colour ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    const kinds = [...css.matchAll(/^\.rv-c-(\w+)\s*\{ --rv-c: (#[0-9a-f]{6})/gm)].map(m => [m[1], m[2]]);
    const cc = declSrc(rsrc, 'CLASS_COLOUR');
    const missing = kinds.filter(([k, c]) => !cc.includes(k + ": '" + c + "'")).map(([k]) => k);
    // twelve verdicts plus the neutral "Not graded" (REVIEW-UNGRADED)
    ok('REVIEW-10 (3.1.333): CLASS_COLOUR has every review.css verdict colour', kinds.length === 13 && !missing.length, missing);
    const dark = declSrc(rsrc, 'EXPORT_RESET');
    const darkMissing = kinds.map(([k]) => k).filter(k => !dark.includes('.rv-c-' + k + ' {'));
    ok('REVIEW-10 (3.1.333): ...and the exported dark block covers them all', !darkMissing.length, darkMissing); }
// ---- audit 3.1.333 REVIEW-11/12/13: move count, think-time label, the rating a borrowed Maia gets back ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('REVIEW-11 (3.1.333): the "1 game read" note counts full moves, not plies', rsrc.includes("tr('rv.one_game_read', '1 game read - {n} moves.', {n: Math.ceil(games[0].moves.length / 2)})"));
    ok('REVIEW-12 (3.1.333): seconds spent on a move are not called "on the clock"', !rsrc.includes('s on the clock') && rsrc.includes("'{s}s spent'"));
    ok('REVIEW-13 (3.1.333): strengthPass hands Maia back at the run\'s own rating', /const back = rig\?\.opts\?\.humanLevel \?\? ratingFor/.test(rsrc)); }
// ---- audit 3.1.333 REVIEW-14: Explain the moves shows only where it does something ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const h = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const i = h.indexOf('id="rv_explain"'), row = h.lastIndexOf('<div class="set-row', i);
    ok('REVIEW-14 (3.1.333): the rv_explain row is own-engine only', /data-for="own"[ >]/.test(h.slice(row, i)), h.slice(row, row + 80)); }
// ---- audit 3.1.333 REVIEW-16: variant messages use the dropdown's names ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rsrc, name) + '\n';
    const c = vm.createContext({String, $: () => ({options: [{value: 'kingofthehill', textContent: 'King of the Hill'}, {value: '3check', textContent: 'Three-check'}]})});
    vm.runInContext(fn('variantLabel'), c);
    ok('REVIEW-16 (3.1.333): a chess.js id prints as its dropdown label', c.variantLabel('kingofthehill') === 'King of the Hill' && c.variantLabel('fischerandom') === 'Chess960' && c.variantLabel('xyz') === 'xyz', [c.variantLabel('kingofthehill'), c.variantLabel('fischerandom')]);
    ok('REVIEW-16 (3.1.333): no "switched to 4-player" note when it already was', /if \(current === '4pc'\) return '';\s*setCfg\('rv_variant', '4pc'\)/.test(rsrc)); }
// ---- audit 3.1.335 EEHOST-1: the engine cache settles on the transaction commit, so an aborted write is not "stored" ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    // An IndexedDB that behaves like the spec on the point at issue: the request's success fires first,
    // the write lands only when the transaction commits, and a commit can still abort (disk full while
    // Chromium writes the big value out as a blob file). `abortKey` names the put whose commit aborts.
    const load = (abortKey) => {
        const store = new Map(), later = (f) => setTimeout(f, 0);
        let closed = 0;
        const db = {close() { closed++; }, transaction() {
            const tx = {};
            const op = (apply, key) => { const r = {}; later(() => {
                try { r.result = apply.peek(); } catch (e) { r.error = e; r.onerror && r.onerror(); tx.error = e; tx.onerror && tx.onerror(); return; }
                r.onsuccess && r.onsuccess();
                later(() => {
                    if (key !== undefined && key === abortKey) { tx.error = {name: 'QuotaExceededError', message: 'commit aborted'}; tx.onabort && tx.onabort(); }
                    else { apply.commit(); tx.oncomplete && tx.oncomplete(); }
                });
            }); return r; };
            tx.objectStore = () => ({
                get: k => op({peek: () => store.get(k), commit() {}}),
                put: (v, k) => op({peek: () => undefined, commit: () => store.set(k, v)}, k),
                delete: k => op({peek: () => undefined, commit: () => store.delete(k)}, k),
            });
            return tx;
        }};
        const indexedDB = {open() { const rq = {}; later(() => { rq.result = db; rq.onsuccess(); }); return rq; }};
        const c = vm.createContext({indexedDB, fetch: async (url) => {
            const v = url.match(/explanation-engine\/([\d.]+)\//)[1];
            if (url.endsWith('.js')) return {ok: true, text: async () => `JS of ${v}`};
            let sent = false;
            return {ok: true, headers: {get: () => String(v.length)},
                body: {getReader: () => ({read: async () => sent ? {done: true} : (sent = true, {done: false, value: new TextEncoder().encode('\0asm' + v)})})}};
        }, Blob, setTimeout, Promise, Number, Math, String, Error, TextEncoder});
        c.self = c;
        const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeVersion, eeUpdate, eeCached, eeDownload})', c);
        store.set('js:1.130.70', 'JS of 1.130.70'); store.set('wasm:1.130.70', new TextEncoder().encode('1.130.70').buffer);
        store.set('installed-version', '1.130.70');
        return {ee, store, closed: () => closed};
    };
    try {
        // 1) the new wasm's put succeeds as a request, then its commit aborts
        {
            const {ee, store} = load('wasm:1.131.0');
            await ee.eeVersion();
            const res = await ee.eeUpdate('1.131.0', () => {}).then(() => 'updated', e => 'failed: ' + (e && (e.name || e.message)));
            ok('EEHOST-1 (3.1.335): an update whose wasm commit aborts reports a failure, not success', res === 'failed: QuotaExceededError', res);
            ok('EEHOST-1 (3.1.335): ...the installed version stays 1.130.70 and its engine is kept',
               store.get('installed-version') === '1.130.70' && store.get('js:1.130.70') === 'JS of 1.130.70' && store.has('wasm:1.130.70'),
               [...store.keys()]);
            const cached = await ee.eeCached();
            ok('EEHOST-1 (3.1.335): ...and Classify still finds the old engine', !!cached && cached.js === 'JS of 1.130.70', cached && cached.js);
        }
        // 2) a plain Download whose commit aborts rejects instead of saying "stored"
        {
            const {ee, store} = load('wasm:1.130.70');
            store.delete('wasm:1.130.70');
            const res = await ee.eeDownload(() => {}).then(() => 'stored', e => 'failed: ' + (e && (e.name || e.message)));
            ok('EEHOST-1 (3.1.335): a Download whose commit aborts rejects', res === 'failed: QuotaExceededError', res);
        }
        // 3) the normal path still works: reads resolve with their value, writes land, connections close
        {
            const {ee, store, closed} = load(null);
            await ee.eeVersion();
            await ee.eeUpdate('1.131.0', () => {});
            const after = await ee.eeCached();
            ok('EEHOST-1 (3.1.335): a committed update installs the new engine and drops the old one',
               store.get('installed-version') === '1.131.0' && after && after.js === 'JS of 1.131.0' && !store.has('js:1.130.70'),
               [...store.keys()]);
            ok('EEHOST-1 (3.1.335): ...each transaction closes its connection', closed() >= 7, closed());
        }
    } catch (e) { fails++; console.log('FAIL EEHOST-1 (3.1.335): threw ' + (e && e.message)); }
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const etaSrc = ['tr', 'eta', 'etaText', 'progress'].map(n => declSrc(rj, n)).join('\n') + '\n';
    const now = {t: 1e9};
    const els = {rv_progress_text: {textContent: ''}, rv_progress_bar: {style: {}}};
    const ctx = vm.createContext({Date: {now: () => now.t}, Math, String, $: (id) => els[id] || null});
    vm.runInContext(etaSrc.replace('const eta', 'var eta'), ctx);
    const P = (f, t) => { vm.runInContext(`progress(${f}, ${JSON.stringify(t)})`, ctx); return els.rv_progress_text.textContent; };
    // run A: stopped at 8% after 20 s; the catch resets with progress(0, '')
    P(0, 'starting the engine');
    now.t += 20000; P(0.08, 'move 3');
    P(0, '');
    now.t += 600000;   // 10 minutes idle
    // run B: same 20 s to 5%
    P(0, 'starting the engine');
    now.t += 20000;
    const at5 = P(0.05, 'move 2');
    ok('REVIEW1-1 (3.1.335): a run after one stopped at 8% times from its own start (~6:20 left at 5% after 20 s)',
       / ~6:20 left$/.test(at5), at5);
    now.t += 180000;
    const at50 = P(0.5, 'move 20');
    ok('REVIEW1-1 (3.1.335): the same run at 50% after 200 s reads ~3:20, not the old run\'s clock',
       / ~3:20 left$/.test(at50), at50);
    // a 4-player run that stops ends the clock the same way onRun's and the classifier's catches do
    const r4 = declSrc(rj, 'run4pcReview');
    const r4catch = r4.slice(r4.indexOf('} catch (e) {'), r4.indexOf('} finally {'));
    ok('REVIEW1-1 (3.1.335): run4pcReview\'s catch ends the progress line (and its clock)', /progress\(0, ''\)/.test(r4catch));
})();
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    // the run started Maia 1 at 1500; the dropdown was moved to Maia 3 while it ran
    const moves = Array.from({length: 8}, (_, i) => ({uci: 'e2e4', ply: i, color: i % 2 ? 'b' : 'w'}));
    const positions = moves.map(() => ({fen: 'x', turn: 'w'}));
    const toHuman = [], made = [];
    const human = {send(c) { toHuman.push(c); }, analyse: async () => ({lines: [{pv: ['e2e4'], prob: 0.5}]})};
    const sc = vm.createContext({Math, Number, String, cfg: (k) => (k === 'rv_human' ? 'maia3' : k === 'rv_strength' ? true : 1500),
        takesRating: (k) => k === 'maia3' || k === 'maia2', ratingSteps: () => [1100, 1500, 1900], ratingFor: () => 1500,
        MAIA_BANDS: ['1100', '1500', '1900'], STRENGTH_MULTIPV: 64,
        strengthBands: (k) => (k === 'maia3' ? [1100, 1500, 1900] : ['1100', '1500', '1900']),
        strengthUsable: (m) => !!m.uci, Core: {gamePhases: () => []}, strengthForSide: () => ({best: 1}), strengthModel: (k) => k,
        makeEngine(kind, o) { made.push([kind, o.maiaLevel]); return {start: async () => {}, send() {}, dispose() {}, analyse: async () => ({lines: [{pv: ['e2e4'], prob: 0.5}]})}; }});
    vm.runInContext('var cancel = false;' + fn('STRENGTH_MIN_MOVES') + fn('strengthKind') + fn('tr') + fn('strengthPass') + fn('strengthSweep'), sc);
    const rig = {opts: {variant: 'chess', humanKind: 'maia', humanLevel: '1500'}, human};
    ok('REVIEW1-2 (3.1.335): strengthKind is the model the run started, not the dial now', sc.strengthKind(rig) === 'maia', sc.strengthKind(rig));
    const res = await sc.strengthPass(positions, moves, {plan() {}, tick() {}}, rig);
    ok('REVIEW1-2 (3.1.335): the sweep never sends a Maia 3 rating to the borrowed Maia 1',
       !toHuman.some(c => /SelfElo|OppoElo/.test(c)), toHuman);
    ok('REVIEW1-2 (3.1.335): ...it sweeps Maia 1 bands and labels the estimate Maia 1',
       res && res.asked === 'maia' && made.length === 3 && made.every(([k]) => k === 'maia'), [res && res.asked, made]);
    ok('REVIEW1-2 (3.1.335): a rig without a recorded model still reads the dial',
       sc.strengthKind({opts: {variant: 'chess'}}) === 'maia3');
    // startRig records the model next to its rating, and the report stores it from there
    ok('REVIEW1-2 (3.1.335): startRig records opts.humanKind',
       /const humanKind = \(override \|\| variant !== 'chess'\) \? '' : cfg\('rv_human'\);\s*opts\.humanKind = humanKind;/.test(rj));
    const asm = fn('assemble');
    ok('REVIEW1-2 (3.1.335): assemble stores the run\'s model, not the live dial',
       /humanKind: opts\.humanKind \?\? cfg\('rv_human'\)/.test(asm) && !/humanKind: cfg\('rv_human'\)/.test(asm));
})().catch(e => { fails++; console.log('FAIL REVIEW1-2 threw: ' + (e && e.stack || e)); });
{
    // chess.com sends mate 0 on the mating move, and an integer 0 has no sign: buildCcrReport has to
    // sign it by the side that just moved, or a Black checkmate reads as White winning outright.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const libChess = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT + '/lib/chess.js' : ROOT + '/../tree/lib/chess.js';
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(libChess, 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    vm.runInContext('const Core = self.MephistoReviewCore;\n'
        + ['CCR_CLASS', 'renderCcrReview'].map(n => declSrc(rj, n)).join('\n') + '\n' + '\n' + ['ccrLines', 'tryMove', 'buildCcrReport', 'EE_DEPTH', 'EE_MULTIPV', 'EE_THREADS', 'EE_ENGINE', 'eeEngineLabel', 'eeElo', 'applyEeVerdict', 'applyEeProse', 'renderCcrReport'].map(n => declSrc(rj, n)).join('\n') + '\n'
        + ['countClasses'].map(n => declSrc(rj, n)).join('\n') + '\n', c);
    const lastCp = (pgn, moves) => {
        c.pgn = pgn; c.review = {moves};
        const r = vm.runInContext('buildCcrReport(review, pgn)', c);
        return r?.positions?.[r.positions.length - 1]?.lines?.[0]?.cp;
    };
    const MATE = c.self.MephistoReviewCore.MATE_CP;
    const black = lastCp('[Result "0-1"]\n\n1. f3 e5 2. g4 Qh4# 0-1',
        [{classification: 1, cp: -20}, {classification: 1, cp: 30}, {classification: 1, mateIn: -1}, {classification: 1, mateIn: 0}]);
    ok('REVIEW2-1 (3.1.335): a Black checkmate (mate 0 on Qh4#) is scored as Black winning', black === -MATE, black);
    const white = lastCp('[Result "1-0"]\n\n1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0',
        [{classification: 1, cp: 30}, {classification: 1, cp: 30}, {classification: 1, cp: 20}, {classification: 1, cp: 30},
         {classification: 1, cp: 40}, {classification: 1, mateIn: 1}, {classification: 1, mateIn: 0}]);
    ok('REVIEW2-1 (3.1.335): a White checkmate (mate 0 on Qxf7#) still scores White winning', white === MATE, white);
    const mid = vm.runInContext('[ccrLines({mateIn: 2}, "w")[0].cp, ccrLines({mateIn: -3}, "b")[0].cp]', c);
    ok('REVIEW2-1 (3.1.335): a non-zero mate keeps chess.com\'s own sign', mid[0] === MATE - 2 && mid[1] === -(MATE - 3), mid);
}
{
    // Analyse with no game parsed: onRun bails before it drops the report, so a Retry on that report
    // must stay alive. Ending it first left a dead Retry panel whose Back button threw on retry.ply.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rv, name) + '\n';
    const handlers = rv.split('\n').filter(l => /\$\('rv_run(_all)?'\)\??\.addEventListener\('click'/.test(l)).join('\n');
    const mk = (games, is4pc) => {
        const els = {};
        const c = vm.createContext({String, console, notes: [], ran4: 0, rebuilt: 0, disposed: 0,
            cfg: () => 'chess', note: (t) => { c.notes.push(t); }, ensureBoard: () => { c.rebuilt++; }, run4pcReview: () => { c.ran4++; },
            $: (id) => (els[id] = els[id] || {id, disabled: false, value: '', classList: {add() {}, remove() {}}, on: {},
                addEventListener(ev, f) { this.on[ev] = f; }})});
        c.els = els;
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, batchReports = null;\n'
            + `var games = ${JSON.stringify(games)}, is4pcGame = ${is4pc}, report = {old: 1};\n`
            + 'var retry = {ply: 5}, retryJudge = {stop() { disposed++; }};\n'
            + 'function showPly(n) { return n; }\n'
            + fn('tr') + fn('endRetry') + '\n' + fn('onRun') + fn('addCoachProse') + fn('noteRunEnd') + KEEP + '\n' + handlers, c);
        return c;
    };
    ok('REVIEW2-2 (3.1.335): both Analyse handlers were found', (handlers.match(/addEventListener/g) || []).length === 2, handlers);
    for (const id of ['rv_run', 'rv_run_all']) {
        const c = mk([], false);
        c.els[id].on.click();
        const back = (() => { try { vm.runInContext('showPly(retry.ply + 1)', c); return 'ok'; } catch (e) { return String(e); } })();
        ok(`REVIEW2-2 (3.1.335): ${id} with no game keeps the Retry and its report, and Back still works`,
           c.notes.includes('Paste a PGN first.') && vm.runInContext('retry !== null && report !== null', c) && c.disposed === 0 && back === 'ok',
           [c.notes, vm.runInContext('retry', c), c.disposed, back]);
        const d = mk([{}], true);
        d.els[id].on.click();
        ok(`REVIEW2-2 (3.1.335): ${id} that starts a run still ends the Retry first`,
           vm.runInContext('retry === null && report === null', d) && d.disposed === 1 && d.ran4 === 1 && d.rebuilt === 0,
           [vm.runInContext('retry', d), d.disposed, d.ran4]);
    }
}
{
    // Flip during Retry: the board turns, so the player strips have to swap with it.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rv, name) + '\n';
    const a = rv.indexOf("$('rv_flip').addEventListener('click', () => {"), b = rv.indexOf('\n    });', a) + 8;
    const handler = rv.slice(a, b);
    const els = {};
    const c = vm.createContext({console, String, retried: 0, plied: 0,
        $: (id) => (els[id] = els[id] || {id, className: '', innerHTML: '', on: {}, addEventListener(ev, f) { this.on[ev] = f; }})});
    vm.runInContext('let orient = "white"; const board = {orientation(o) { if (o) orient = o; return orient; }};\n'
        + 'var flipped = false, cursor = 3, retry = {ply: 4}, report = {game: {tags: {White: "Alice", Black: "Bob"}}};\n'
        + 'const esc = (s) => String(s);\n'
        + 'function renderRetry() { retried++; }\nfunction showPly() { plied++; renderPlayers(); }\n'
        + fn('playerElo') + fn('renderPlayers') + '\nrenderPlayers();\n' + handler, c);
    const before = els.rv_player_top.innerHTML.includes('Bob');
    els.rv_flip.on.click();
    const top = els.rv_player_top.innerHTML, bottom = els.rv_player_bottom.innerHTML;
    ok('REVIEW2-3 (3.1.335): flipping during Retry puts White\'s strip on top and Black\'s at the bottom',
       before && c.retried === 1 && c.plied === 0 && top.includes('Alice') && bottom.includes('Bob') && /rv-p-white/.test(els.rv_player_top.className),
       [c.retried, c.plied, top, bottom]);
}
{
    // The Fit Humanize button is translated by data-i18n. Its result used to replace that label and a
    // timer put an English literal back; since SHOT-REVIEW-18 the label is never touched and the result
    // is a translated status line.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const nl = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/nl.json', 'utf8'));
    const run = (fit) => {
        const els = {};
        const c = vm.createContext({String, Object, console,
            MephistoI18n: {t: (k, d, v) => String(k in nl ? nl[k] : d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))},
            fitHumanize: () => fit, MephistoConfig: {set() {}}, setCfg() {}, report: null,
            $: (id) => (els[id] = els[id] || {id, textContent: id === 'rv_fit' ? nl['rv.fit_humanize'] : '', on: {},
                classList: {toggle() {}, add() {}}, addEventListener(ev, f) { this.on[ev] = f; }})});
        vm.runInContext(['tr', 'awayStatus', 'statusLine'].map(n => declSrc(rv, n)).join('\n') + '\nreport = {moves: [], game: {tags: {}}};\n' + declSrc(rv, 'wireFit') + '\nwireFit();\n', c);
        els.rv_fit.on.click();
        els.rv_fit_w.on.click();
        return [els.rv_fit_status.textContent, els.rv_fit.textContent];
    };
    const want = nl['rv.fit_humanize'];
    try {
        const none = run(null), done = run({n: 12, pct: {best: 50}});
        ok('REVIEW2-4 (3.1.335): "No gradeable moves" is a translated status line and the button keeps its label',
           none[0] === nl['rv.fit_none'] && none[1] === want, none);
        ok('REVIEW2-4 (3.1.335): a fit\'s result is a translated status line and the button keeps its label',
           /12/.test(done[0]) && done[0] !== 'Fitted from 12 moves - Play-like matching off' && done[1] === want, done);
    } catch (e) { fails++; console.log('FAIL REVIEW2-4 threw: ' + (e && e.message || e)); }
}
{
    // The export clones the board at ply 0 with the engine arrows; rankTag puts the rank digit in a
    // <text> inside the arrows SVG, so the export stylesheet must not hide that text.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const css = vm.runInNewContext(declSrc(rv, 'EXPORT_RESET') + '\nEXPORT_RESET');
    const hiders = [];
    for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/display\s*:\s*none/.test(m[2])) continue;
        for (const sel of m[1].split(',').map(x => x.trim())) if (/\.rv-arrows\b/.test(sel) && /(^|\s)(text|\*)$/.test(sel)) hiders.push(sel);
    }
    ok('REVIEW2-5 (3.1.335): the export stylesheet does not hide the text inside the arrows SVG', hiders.length === 0, hiders);
    const rankTagSrc = declSrc(rv, 'squareXY') + '\n' + declSrc(rv, 'rankTag') + '\n';
    const tag = vm.runInNewContext(rankTagSrc + '\nrankTag({uci: "e2e4", rank: 1, color: "#3fa45b", opacity: 1})',
        {flipped: false, Math});
    ok('REVIEW2-5 (3.1.335): the rank disc still carries its digit as SVG text', /<circle[^>]*\/><text[^>]*>1<\/text>/.test(tag), tag);
}
// ---- audit 3.1.335 REVIEW4PC-1: an FFA move list scores each move in its mover's own terms, not the next seat's ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL review-4pc.js and classifier over a fake host port, answering as tetrarch-host.py does
    const run = async (pgn4, analyse) => {
        const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
        c.self = c;
        c.chrome = {runtime: {connect() {
            const L = [];
            return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
                postMessage(m) { setTimeout(() => {
                    const r = m.cmd === 'pgn4' ? pgn4 : m.cmd === 'configure' ? {ok: true} : analyse[m.fen4];
                    L.forEach(f => f({...r, id: m.id}));
                }, 0); }};
        }}};
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        return c.Mephisto4PC.runReview('x', {movetime: 50});
    };
    const nc = [false, false, false, false];
    const fr = (i, turn, move) => ({ply: i, fen4: 'f' + i, turn, alive: [true, true, true, true], move, token: move, check: nc});
    try {
        // FFA: Red plays the engine's move r1 (its own line +0.20); Blue then reads +8.00 for Blue.
        // Blue plays b2, not among the engine's lines; Yellow reads -3.00 for Yellow. Yellow plays y1.
        const ffa = {variant: 'FFA', mode: '0', setup: 'classic', tags: {}, terminations: [],
            frames: [fr(0, 'R', null), fr(1, 'B', 'r1'), fr(2, 'Y', 'b2'), fr(3, 'G', 'y1')]};
        const fa = {f0: {bestmove: 'r1', lines: [{move: 'r1', score: 20}]},
                    f1: {bestmove: 'b1', lines: [{move: 'b1', score: 800}]},
                    f2: {bestmove: 'y1', lines: [{move: 'y1', score: -300}]},
                    f3: {bestmove: 'g1', lines: [{move: 'g1', score: 50}]}};
        const r = await run(ffa, fa);
        const rows = r.moves.map(m => [m.seatName, m.move, m.teamCpAfter]);
        ok('REVIEW4PC-1 (3.1.335): FFA: Red\'s row shows Red\'s own score for its move (+20), not Blue\'s +800',
           r.moves[0].seatName === 'Red' && r.moves[0].teamCpAfter === 20, rows);
        ok('REVIEW4PC-1 (3.1.335): ...a move the engine did not price shows no score instead of the next seat\'s -300',
           r.moves[1].seatName === 'Blue' && r.moves[1].teamCpAfter === null, rows);
        ok('REVIEW4PC-1 (3.1.335): ...and Yellow\'s row is Yellow\'s line (-300), not Green\'s +50',
           r.moves[2].seatName === 'Yellow' && r.moves[2].teamCpAfter === -300, rows);
        ok('REVIEW4PC-1 (3.1.335): ...the eval line still carries each position\'s own search',
           r.evals[1].teamCp === 800 && r.evals[1].mover === 'B', r.evals[1]);
        // Teams unchanged: the row is the eval after the move, in Red/Yellow's terms
        const teams = {...ffa, variant: 'Teams', mode: '1'};
        const t = await run(teams, fa);
        ok('REVIEW4PC-1 (3.1.335): Teams rows keep the Red/Yellow-terms eval after the move',
           t.moves.map(m => m.teamCpAfter).join() === [-800, -300, -50].join(), t.moves.map(m => m.teamCpAfter));
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-1 (3.1.335): threw ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.335 REVIEWCORE-1: no banded evidence line under an estimate that says the sample is too small ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoReviewCore;
    // every sub-sample at its own floor, so only the side's move count decides
    const ind = (moves) => ({moves, realTop1: 1, realN: 8, top1: 1, top3: 1, sharpTop1: 1, sharpN: 4, streak: 18,
        byPhase: {middlegame: {n: 8, top1: 1}, endgame: {n: 8, top1: 1}}, accStdev: 0, accMean: 99,
        secCv: 0.01, secMedian: 1, timeVsComplexity: -1, fastTop1: 1, fastN: 4, maiaTop1: 0, maiaTop3: 0,
        maiaN: 8, engineNotHuman: 8, acpl: 5, mcpl: 0});
    const banded = ['real', 'top1', 'sharp', 'streak', 'phase-middlegame', 'phase-endgame', 'uniform', 'time', 'effort', 'fast', 'maia', 'divergent'];
    const keys = (n) => K.evidence(ind(n), {}).map(e => e.key);
    ok('REVIEWCORE-1 (3.1.335): an 11-move side gets only the acpl line, no banded one', JSON.stringify(keys(11)) === '["acpl"]', keys(11));
    ok('REVIEWCORE-1 (3.1.335): ...and its estimate says the sample is too small', K.estimate(K.evidence(ind(11), {}), ind(11)).confidence === 'none');
    ok('REVIEWCORE-1 (3.1.335): a 12-move side gets every banded line', banded.every(k => keys(12).includes(k)), keys(12));
    // the auditor's case through the real indicators(): 11 out-of-book first choices, a pawn gap each
    const moves = [];
    for (let k = 0; k < 11; k++) {
        moves.push({color: 'w', ply: 2 * k, best: 'x', rank: 1, isBook: false, onlyMove: false, isRecapture: false,
                    winBefore: 55, complexity: 150, acc: 100, cpLoss: 0});
        moves.push({color: 'b', ply: 2 * k + 1});
    }
    const real = K.indicators(moves, 'w', 3, {mid: 0, end: null}, {});
    const ev = K.evidence(real, {});
    ok('REVIEWCORE-1 (3.1.335): 11 engine first choices print no Strong or Notable flag', real.moves === 11 && !ev.some(e => e.level !== 'normal'),
       ev.map(e => e.key + ':' + e.level)); }
// ---- audit 3.1.335 REVIEWCORE-2: a coach sentence wraps inside its comment, every line stays under 80 columns ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console, URLSearchParams}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoReviewCore;
    const say = 'This is a fairly long sentence from the coach that explains why the knight belongs on f5 and not on d4 at all.';
    const pgn = K.annotatedPgn({tags: {}, result: '*', moves: [
        {san: 'e4', klass: 'best', cp: 30, clk: 60, commentary: say},
        {san: 'e5', klass: 'best', cp: 25, clk: 59, commentary: 'Takes back.'}]});
    const lines = pgn.split('\n');
    ok('REVIEWCORE-2 (3.1.335): a 115-character coach sentence with eval and clock keeps every line at 79 columns or fewer',
       lines.every(l => l.length <= 79), Math.max(...lines.map(l => l.length)));
    const g = K.parsePgn(pgn)[0] || {moves: []};
    ok('REVIEWCORE-2 (3.1.335): ...and reads back as the same sentence, eval and clock on the same move',
       g.moves.length === 2 && g.moves[0].comment.replace(/\s+/g, ' ') === say && g.moves[0].eval === '0.30'
       && Math.abs(g.moves[0].clk - 60) < 0.05 && g.moves[1].comment === 'Takes back.', g.moves);
    ok('REVIEWCORE-2 (3.1.335): [%eval] and [%clk] are never broken across a line', /\[%eval 0\.30\]/.test(pgn) && /\[%clk 0:01:00\.0\]/.test(pgn), pgn);
    ok('REVIEWCORE-2 (3.1.335): a short comment still prints on one line as before', pgn.includes('{ [%eval 0.25] [%clk 0:00:59.0] Takes back. }'), pgn);
    // a word starting with '%' at column 1 would make its line a PGN escape line, dropped by readers
    const pct = K.annotatedPgn({tags: {}, moves: [{san: 'e4', commentary: 'x'.repeat(70) + ' %' + 'y'.repeat(20) + ' tail'}]});
    ok('REVIEWCORE-2 (3.1.335): no line starts with %', !pct.split('\n').some(l => l.startsWith('%')), pct); }
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const js = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // The Explain row is own-mode only and the download row is local-mode only, so the tooltip
    // must send the user to the mode select, not to a row that is hidden whenever it is read.
    const row = html.slice(html.lastIndexOf('<div class="set-row"', html.indexOf('id="rv_explain"')), html.indexOf('id="rv_explain"'));
    const tip = (row.match(/data-tooltip="([^"]*)"/) || [])[1] || '';
    const flat = tip.replace(/\s+/g, ' ');
    ok('REVIEWHTML-1 (3.1.335): Explain row is own-mode only', /data-for="own"/.test(row), row.slice(0, 80));
    ok('REVIEWHTML-1 (3.1.335): Explain tooltip found', /Explain the moves/.test(row) && tip.length > 0);
    ok('REVIEWHTML-1 (3.1.335): Explain tooltip no longer points at a row below', !/row below/i.test(flat), flat);
    ok('REVIEWHTML-1 (3.1.335): Explain tooltip names the Review with select', /Review with/.test(flat), flat);
    // The download button really lives only in the local-mode block.
    const getAt = html.indexOf('id="rv_ee_get"');
    const block = html.lastIndexOf('<div class="rv-mode', getAt);
    ok('REVIEWHTML-1 (3.1.335): download row sits in the local-mode block', /data-mode="local"/.test(html.slice(block, block + 60)));
    const err = (js.match(/built\.prose = \{error: tr\('rv\.ee_not_downloaded', '([^']*)'\)\}/) || [])[1] || '';
    ok('REVIEWHTML-1 (3.1.335): not-downloaded error names the Review with select', /Review with/.test(err), err);
})();
// ---- REVIEW1-1 (3.1.337): leaving 4-player chess still honours the pasted game's own Variant tag ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const el = () => ({disabled: false, value: '', classList: {add() {}, remove() {}, toggle() {}}, scrollIntoView() {}});
    // the REAL game-type code (detectVariantFrom, rvChessVariant, looks960, the PGN maps) and the REAL
    // onRun; startRig stands in with the variant the real one resolves for a single game
    const run = async (tag, startFen, dropdown) => {
        const store = {rv_variant: dropdown, rv_variant_which: 'crazyhouse'};
        const seen = [], els = {};
        let syncs = 0;
        const c = vm.createContext({console, Promise, setTimeout, Error, String, Object, Math, JSON,
            $: (id) => (els[id] = els[id] || el()), cfg: (k) => store[k], setCfg: (k, v) => { store[k] = v; },
            note() {}, progress() {}, renderReport() {}, renderBatch() {}, gameText: () => '', run4pcReview() { seen.push('4pc'); },
            disposeRig() {}, settleStopNote() {}, eeCached: async () => null,
            runReview: async (g, rig) => { seen.push(rig.opts.variant); return {positions: [], moves: [], opts: rig.opts}; }});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, games = [];\n'
            + ['RV_FAIRY_ONLY', 'RV_FAIRY_ENGINE', 'RV_PGN_VARIANTS', 'RV_PGN4_VARIANTS', 'is4pcGame', 'rvChessVariant', 'reportVariant', 'syncGameTypeUi', 'looks960', 'variantLabel', 'detectVariantFrom', 'markGameRules'].map(n => declSrc(rj, n)).join('\n') + '\n'
            + fn('selectedGame') + fn('tr') + fn('onRun') + fn('addCoachProse') + fn('noteRunEnd') + KEEP
            + 'var startRig = async (o, rules) => ({opts: {variant: o ? "chess" : (rules || rvChessVariant())}});', c);
        c.syncGameTypeUi = () => { syncs++; };
        vm.runInContext('syncGameTypeUi = this.syncGameTypeUi;', c);
        c.games = [{tags: tag ? {Variant: tag} : {}, moves: [], startFen}];
        const said = vm.runInContext('games = this.games; markGameRules(games); selIdx = 0; detectVariantFrom(selectedGame());', c);
        await c.onRun(false);
        return {seen, store, said, syncs};
    };
    let r = await run('Three-check', undefined, '4pc');
    ok('REVIEW1-1 (3.1.337): a three-check paste right after a 4-player review is reviewed as three-check',
       r.seen.join() === '3check' && r.store.rv_variant === 'variant' && r.store.rv_variant_which === '3check', [r.seen, r.store]);
    ok('REVIEW1-1 (3.1.337): ...and the note names the type it set', /Game type set to/.test(r.said), r.said);
    r = await run('Crazyhouse', undefined, '4pc');
    ok('REVIEW1-1 (3.1.337): a crazyhouse paste after 4-player chess keeps its drops', r.seen.join() === 'crazyhouse', r.seen);
    r = await run('', 'nrbkqbrn/pppppppp/8/8/8/8/PPPPPPPP/NRBKQBRN w KQkq - 0 1', '4pc');
    ok('REVIEW1-1 (3.1.337): an untagged 960 start after 4-player chess is reviewed as Chess960',
       r.seen.join() === 'fischerandom' && r.store.rv_variant === 'chess960', [r.seen, r.store]);
    r = await run('', undefined, '4pc');
    ok('REVIEW1-1 (3.1.337): a plain standard paste still switches back with the same note',
       r.seen.join() === 'chess' && r.store.rv_variant === 'chess' && /switched Game type back from 4-player chess/.test(r.said) && r.syncs >= 1,
       [r.seen, r.store, r.said, r.syncs]);
    r = await run('Bughouse', undefined, '4pc');
    ok('REVIEW1-1 (3.1.337): an unsupported tag after 4-player chess still leaves the 4-player lane and says why',
       r.store.rv_variant === 'chess' && /cannot review/.test(r.said), [r.store, r.said]);
})();
// ---- REVIEW1-2 (3.1.337): the strength sweep stops at the first engine failure and never borrows a failed human engine ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const moves = Array.from({length: 8}, (_, i) => ({uci: 'e2e4', ply: i, color: i % 2 ? 'b' : 'w'}));
    const positions = moves.map(() => ({fen: 'x', turn: 'w'}));
    // the REAL strengthPass; every analyse rejects at once, standing in for a silence timeout
    const sweep = async (kind) => {
        let asked = 0;
        const made = [];
        const dead = {send() {}, analyse: async () => { asked++; throw new Error('engine did not answer in time'); }};
        const sc = vm.createContext({Math, Number, String, cfg: (k) => (k === 'rv_human' ? kind : k === 'rv_strength' ? true : 1500),
            takesRating: (k) => k === 'maia3', ratingSteps: () => [1100, 1500, 1900], ratingFor: () => 1500,
            MAIA_BANDS: ['1100', '1500', '1900'], STRENGTH_MULTIPV: 64,
            strengthBands: (k) => (k === 'maia3' ? [1100, 1500, 1900] : ['1100', '1500', '1900']),
            strengthUsable: (m) => !!m.uci, Core: {gamePhases: () => []}, strengthForSide: () => ({best: 1}), strengthModel: (k) => k,
            makeEngine() { const e = {disposed: false, start: async () => {}, send() {}, dispose() { e.disposed = true; },
                analyse: async () => { asked++; throw new Error('engine did not answer in time'); }}; made.push(e); return e; }});
        vm.runInContext('var cancel = false;' + fn('STRENGTH_MIN_MOVES') + fn('strengthKind') + fn('tr') + fn('strengthPass') + fn('strengthSweep'), sc);
        const res = await sc.strengthPass(positions, moves, {plan() {}, tick() {}},
            {opts: {variant: 'chess', humanKind: kind, humanLevel: 1500}, human: kind === 'maia3' ? dead : null});
        return {res, asked, made};
    };
    let r = await sweep('maia3');
    ok('REVIEW1-2 (3.1.337): a borrowed Maia 3 that stops answering ends the sweep at the first failure (was bands x moves calls)',
       r.res === null && r.asked === 1, r.asked);
    r = await sweep('maia');
    ok('REVIEW1-2 (3.1.337): a Maia 1 band engine that fails ends the sweep too, and is disposed',
       r.res === null && r.asked === 1 && r.made.length === 1 && r.made[0].disposed, [r.asked, r.made.map(e => e.disposed)]);
    // the REAL runReview: a human pass that failed must not hand its engine to the sweep
    const run = async (humanOk) => {
        let swept = 'not called';
        const c = vm.createContext({console, Promise, Error, Object, Math, String,
            cfg: () => false, note() {}, cancel: false,
            buildPositions: () => ({positions: [{fen: 'a', turn: 'w'}, {fen: 'b', turn: 'b'}],
                                    moves: [{uci: 'e2e4'}, {uci: 'e7e5'}]}),
            fillThinkTime() {}, incrementFromTimeControl: () => 0,
            lookupOpening: async () => ({name: null, plies: 0}), strengthBands: () => [1100],
            assemble: () => ({}), strengthKind: () => 'maia3',
            strengthPass: async (p, m, prog, rig) => { swept = rig.human; return null; }});
        vm.runInContext(fn('STRENGTH_MIN_MOVES') + fn('tr') + fn('runReview'), c);
        const human = {analyse: async () => { if (!humanOk) throw new Error('engine did not answer in time'); return {lines: []}; }};
        const e = {analyse: async () => ({lines: [], depth: 1})};
        await c.runReview({tags: {}}, {opts: {variant: 'chess'}, engine: e, human}, () => {});
        return {swept, human};
    };
    let h = await run(false);
    ok('REVIEW1-2 (3.1.337): after a failed human pass the sweep gets no engine to borrow', h.swept === null, h.swept === h.human ? 'the failed engine' : h.swept);
    h = await run(true);
    ok('REVIEW1-2 (3.1.337): ...while a human pass that worked still lends its engine', h.swept === h.human, h.swept);
})().catch(e => { fails++; console.log('FAIL REVIEW1-2 (3.1.337) threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 REVIEW2-1: a one-field [FEN] makes buildCcrGame return an error, never throw ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    // snap has no lib/: fall back to the tree's chess.js (the bug is in review.js, not the lib)
    const libChess = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT + '/lib/chess.js' : ROOT + '/../tree/lib/chess.js';
    const c = {console, crypto: globalThis.crypto};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(libChess, 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    vm.runInContext('const Core = self.MephistoReviewCore; const CCR_TIER = {Standard: 2}; const CCR_TIER_SENT = "Standard";\n' + fn('tr') + fn('tryMove') + fn('buildCcrGame'), c);
    const call = (pgn) => { c.pgn = pgn; try { return vm.runInContext('buildCcrGame(pgn)', c); } catch (e) { return {thrown: String(e)}; } };
    const bad = call('[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR"]\n\n1... e5 *');
    ok('REVIEW2-1 (3.1.337): a board-only [FEN] gives an error the handler can show, not a TypeError',
       bad && !bad.thrown && typeof bad.error === 'string' && bad.error.length > 0, bad);
    const good = call('[White "A"]\n[Black "B"]\n\n1. e4 e5 2. Nf3 Nc6 *');
    ok('REVIEW2-1 (3.1.337): a normal game still builds its four moves', good && !good.error && !good.thrown && good.moves.length === 4,
       good && (good.error || good.thrown || good.moves.length));
    const fen = call('[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1... e5 *');
    // the request carries moves and no start position, so theirs would review these moves from the normal one
    ok('CCR-FEN: a game with its own start position is refused with a reason, not sent as bare moves', fen && !fen.thrown && !fen.moves && /own start position/.test(fen.error), fen);
    const ending = call('[SetUp "1"]\n[FEN "4k3/4p3/8/8/8/8/4P3/4K3 w - - 0 1"]\n\n1. e4 e5 *');
    ok('CCR-FEN: ...an ending whose moves would also replay from the normal start too', ending && !ending.moves && /own start position/.test(ending.error), ending);
    const noCastle = call('[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1"]\n\n1. e4 *');
    ok('CCR-FEN: ...and the normal pieces without the castling rights', noCastle && !noCastle.moves && !!noCastle.error, noCastle);
    const written = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 3 7']
        .map(f => call(`[SetUp "1"]\n[FEN "${f}"]\n\n1. e4 e5 *`));
    ok('CCR-FEN: the normal start written out as a [FEN] still builds, whatever its move counters', written.every(g => g && g.moves && g.moves.length === 2), written);
    // the REAL askChesscomReview on such a game: nothing leaves, and the line never says that it did
    (async () => {
        const els = {}, said = [], sent = [];
        Object.assign(c, {$: (id) => (els[id] = els[id] || {value: '0', textContent: 'Ask chess.com', disabled: false, classList: {toggle() {}, remove() {}}, scrollIntoView() {}}),
            games: [{}], gameText: () => '[SetUp "1"]\n[FEN "4k3/4p3/8/8/8/8/4P3/4K3 w - - 0 1"]\n\n1. e4 e5 *', running: false, ccrConsent: async () => true,
            statusLine: (id, t, bad) => said.push([t, !!bad]), ccrPane() {}, chrome: {runtime: {sendMessage: async (m) => { sent.push(m); return {error: 'x'}; }}},
            MephistoI18n: {errText: (k) => k, t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))}});
        vm.runInContext('var ccrInFlight = false, ccrLastError = "", ccrLastDetail = "", ccrJson = "";\n' + fn('askChesscomReview'), c);
        await c.askChesscomReview();
        ok('CCR-FEN: pressing Ask sends nothing, says only why, and gives the button back',
           sent.length === 0 && said.length === 1 && said[0][1] && /own start position/.test(said[0][0]) && !els.rv_ccr_run.disabled && els.rv_ccr_run.textContent === 'Ask chess.com', [sent.length, said]);
        c.gameText = () => '1. e4 e5 *';
        await c.askChesscomReview();
        ok('CCR-FEN: ...and a normal game is still sent', sent.length === 1 && sent[0].chesscomAnalyze.game.moves.length === 2, sent.length);
    })().catch(e => { fails++; console.log('FAIL CCR-FEN threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.337 REVIEW2-2: a Review page revisited mid-run shows the box and pick the run started from ----
(async () => {
  try {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const libChess = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT + '/lib/chess.js' : ROOT + '/../tree/lib/chess.js';
    const mk = () => ({value: '', disabled: false, innerHTML: '', textContent: '', scrollIntoView() {},
        classList: {add() {}, remove() {}, toggle() {}, contains: () => false}, addEventListener(ev, f) { this.click = f; }});
    const page = (pgn, pick) => {
        const c = {console, crypto: globalThis.crypto};
        c.self = c;
        vm.createContext(c);
        vm.runInContext(fs.readFileSync(libChess, 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
        c.els = {};
        c.pending = () => new Promise(() => {});   // a run still going when the user leaves the page
        vm.runInContext('const Core = self.MephistoReviewCore;'
            + 'let games = [], running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, is4pcGame = false,'
            + ' lastNote = null, board4pc = null, fourpcReport = null, fourpcText = "";'
            + 'const mk = ' + mk.toString().replace(/^\(\) => /, '() => ') + ';'
            + 'const $ = (id) => els[id] || (els[id] = mk());'
            + 'const esc = (s) => String(s); function markGameRules() {} let detectVariantFrom = () => ""; function note() {}'
            + 'const cfg = () => false; function progress() {} const startRig = pending; function disposeRig() {} function settleStopNote() {}'
            + 'function renderReport() {} function renderBatch() {} function render4pc() {} function run4pcReview() {}'
            + 'function eeSay() {} const eeCached = async () => ({}); function eeSync() {} function charmSync() {} const eeRow = {sync: () => eeSync()}, charmRow = {sync: () => charmSync()}; const eeTier = () => ({movetime: 1000, build: "x", label: "Card"});'
            + 'const sfCached = pending;\n'
            + fn('tr') + fn('boxText') + fn('parsePgnBox') + fn('syncRunAll') + fn('selectedGame')
            + ['runInputText', 'onRun'].map(n => declSrc(rj, n)).join('\n') + KEEP
            + fn('restoreReport') + 'function revisit() { restoreReport(); }\n'
            + clickWiring(rj, 'rv_ee_run'), c);
        vm.runInContext('$("rv_pgn")', c).value = pgn;
        vm.runInContext('parsePgnBox()', c);
        vm.runInContext('$("rv_game_select")', c).value = pick;
        vm.runInContext('$("rv_ee_run"); $("rv_run"); $("rv_stop")', c);
        return c;
    };
    const g = (w, b) => `[White "${w}"]\n[Black "${b}"]\n\n1. e4 e5 *\n\n`;
    const three = g('A', 'B') + g('C', 'D') + g('E', 'F');
    const turns = async () => { for (let i = 0; i < 20; i++) await null; };

    // Analyse game on game 3 of a list of three, then away and back while the engine still runs
    let c = page(three, '2');
    vm.runInContext('onRun()', c);
    await turns();
    const live = vm.runInContext('running', c);
    c.els = {};   // the router re-injects review.html: an empty box and an empty game list
    vm.runInContext('revisit()', c);
    const seen = vm.runInContext('[$("rv_pgn").value, games.length, $("rv_game_select").value, (selectedGame() || {tags: {}}).tags.White]', c);
    ok('REVIEW2-2 (3.1.337): a revisit mid-run puts the list the run started from back in the PGN box',
       live === true && seen[0] === three && seen[1] === 3, [live, seen[0].length, seen[1]]);
    ok('REVIEW2-2 (3.1.337): ...with the game the run is analysing still picked', seen[2] === '2' && seen[3] === 'E', seen.slice(2));
    ok('REVIEW2-2 (3.1.337): ...and Stop still live', c.els.rv_stop.disabled === false && c.els.rv_run.disabled === true);

    // chess.com's classifier on game 2 of a new pair, with the previous report (another game) still held
    const two = g('G', 'H') + g('I', 'J');
    c = page(two, '1');
    vm.runInContext('report = {pgnText: ' + JSON.stringify(g('Old', 'Game')) + '}', c);
    c.els.rv_ee_run.click();
    await turns();
    const live2 = vm.runInContext('running', c);
    c.els = {};
    vm.runInContext('revisit()', c);
    const seen2 = vm.runInContext('[$("rv_pgn").value, games.length, (selectedGame() || {tags: {}}).tags.White]', c);
    ok('REVIEW2-2 (3.1.337): a classifier run revisited mid-run shows its own game, not the previous report\'s',
       live2 === true && seen2[0] === two && seen2[1] === 2 && seen2[2] === 'I', [live2, seen2]);

    // BUG-07 (3.1.347): with nothing running the box comes back as it was left. It used to come back empty with
    // no report, and with one game of the list after a single run.
    const picked = '[$("rv_pgn").value, games.length, $("rv_game_select").value, (selectedGame() || {tags: {}}).tags.White]';
    const visit = (held) => {
        const p = page(three, '0');
        vm.runInContext('$("rv_game_select").value = boxPick = "1"', p);   // the change listener's own line
        if (held) vm.runInContext(held, p);
        p.els = {};
        vm.runInContext('revisit()', p);
        return vm.runInContext(picked, p);
    };
    const kept = JSON.stringify([three, 3, '1', 'C']);
    let v = visit('');
    ok('BUG-07 (3.1.347): a list not yet analysed is still in the box after another page, with its pick', JSON.stringify(v) === kept, v);
    v = visit('report = {pgnText: ' + JSON.stringify(g('C', 'D')) + '}');
    ok('BUG-07 (3.1.347): ...and after a single run of one of its games', JSON.stringify(v) === kept, v);
    v = visit('report = {pgnText: ' + JSON.stringify(g('E', 'F')) + '}; batchReports = [report, report, report]');
    ok('BUG-07 (3.1.347): ...and after a batch run', JSON.stringify(v) === kept, v);
    c = page('', '0');
    vm.runInContext('report = {pgnText: ' + JSON.stringify(g('Only', 'One')) + '}', c);
    c.els = {};
    vm.runInContext('revisit()', c);
    v = vm.runInContext(picked, c);
    ok('BUG-07 (3.1.347): an emptied box still gets the report\'s own game', v[1] === 1 && v[3] === 'Only', v);
    // a pick made during a run is synced when the run ends, by then perhaps on another page
    const away = vm.runInNewContext(`const $ = () => null; let games = ['A', 'B', 'C'], boxPick = '2'; ${fn('selectedGame')} selectedGame()`);
    ok('BUG-07 (3.1.347): off the page the picked game is the one left behind, not the first', away === 'C', away);
    let detected = 0;
    c = page(three, '0');
    c.count = () => { detected++; };
    vm.runInContext('detectVariantFrom = () => { count(); return ""; }', c);
    c.els = {};
    vm.runInContext('revisit()', c);
    ok('BUG-07 (3.1.347): putting the box back does not set the Game type again', detected === 0 && c.els.rv_pgn.value === three, detected);
  } catch (e) { fails++; console.log('FAIL REVIEW2-2 (3.1.337): the block threw  (got ' + JSON.stringify(String(e)) + ')'); }
})();
// ---- audit 3.1.337 REVIEW2-3: the exported report's "Generated" date is the local day, not UTC's ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // the export's own statements from the start of its template to the end of the Generated expression
    const a = rj.indexOf('<p class="rv-status" lang="en">Generated ${'), b = rj.indexOf('\n by the Mephisto Chess Extension', a);
    const expr = a > 0 && b > a ? rj.slice(a + '<p class="rv-status" lang="en">Generated ${'.length, b - 1) : 'null';
    // the expression is sliced alone, so it may only lean on a top-level helper, sliced beside it
    const helper = declSrc(rj, 'localPgnDate') + '\n';
    const c = vm.createContext({String,
        Core: {formatDate: (s) => { const m = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(s); return m ? `${m[3]}.${m[2]}.${m[1]}` : 'bad:' + s; }},
        esc: (s) => String(s)});
    const at = (y, mo, d, iso) => {
        // 00:30 local on the given day, already the previous day in UTC (Zurich, UTC+1)
        c.Date = class { getFullYear() { return y; } getMonth() { return mo; } getDate() { return d; } toISOString() { return iso; } };
        try { return vm.runInContext(helper + '\n(' + expr + ')', c); } catch (e) { return 'threw: ' + e; }
    };
    const got = at(2026, 11, 5, '2026-12-04T23:30:00.000Z');
    ok('REVIEW2-3 (3.1.337): an export at 00:30 on 05.12 says 05.12.2026, not the UTC 04.12', got === '05.12.2026', got);
    const pad = at(2026, 2, 7, '2026-03-06T23:30:00.000Z');
    ok('REVIEW2-3 (3.1.337): a one-digit month and day are zero-padded for formatDate', pad === '07.03.2026', pad);
}
{
    // REVIEWHTML-1: the Budget tooltip promised a depth review is reproducible at every CPU use level,
    // but a native engine's newGame is a no-op, so its hash carries over between positions. The claim
    // must be limited to the WASM engines in the HTML fallback and in every locale.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const at = html.indexOf('data-i18n-tip="rv.tip.budget"');
    const m = at >= 0 && /data-tooltip="([^"]*)"/.exec(html.slice(at, at + 3000));
    const tip = m ? m[1].replace(/\s+/g, ' ') : '';
    ok('REVIEWHTML-1 (3.1.337): Budget HTML tooltip found', !!tip);
    ok('REVIEWHTML-1 (3.1.337): Budget HTML tooltip limits reproducibility to WASM and names the native exception',
       /WASM/.test(tip) && /native engines can still vary/.test(tip), tip.slice(0, 200));
    // The native-engines word each locale already uses in rv.tip.cpu.
    const NATIVE = {en: 'native', de: 'native', es: 'nativos', fr: 'natifs', hi: 'नेटिव', it: 'nativi', ja: 'ネイティブ',
                    ko: '네이티브', nl: 'native', pl: 'natywn', pt: 'nativos', ru: 'нативн', tr: 'yerel', zh: '本地'};
    const dir = ROOT + '/src/i18n/locales/';
    const langs = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();
    ok('REVIEWHTML-1 (3.1.337): 14 locales', langs.length === 14, langs);
    for (const l of langs) {
        const v = JSON.parse(fs.readFileSync(dir + l + '.json', 'utf8'))['rv.tip.budget'] || '';
        ok(`REVIEWHTML-1 (3.1.337): ${l} rv.tip.budget limits reproducibility to WASM and names native engines`,
           v.includes('WASM') && v.includes(NATIVE[l]), v.slice(0, 160));
    }
}
{
    // REVIEWHTML-2: the classifier tooltip said OUR engine searches every tier, and the Search budget
    // tooltip called the card tier exact unconditionally. rv_ee_run searches with chess.com's own
    // Stockfish when cached, refuses the four SF16.1 tiers without it, and only falls back to our
    // engine on the post-game card. Check the tooltips against that and against EE_TIERS.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const tipBefore = (label) => {
        const at = html.indexOf(label + ' <i class="material-icons info-tooltip"');   // aria-hidden since VIS-A11Y-8
        const open = at >= 0 ? html.lastIndexOf('data-tooltip="', at) : -1;
        return open >= 0 ? html.slice(open + 14, html.indexOf('"', open + 14)).replace(/\s+/g, ' ') : '';
    };
    const budget = tipBefore('Search budget');
    const clf = tipBefore('chess.com classifier (local)');
    ok('REVIEWHTML-2 (3.1.337): both tooltips found', !!budget && !!clf);
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const tiersSrc = /const EE_TIERS = \{[\s\S]*?\n\};/.exec(src)[0];
    const T = vm.runInContext(tiersSrc.replace('const EE_TIERS =', '(') .replace(/;\s*$/, ')'),
                              vm.createContext({SF_BUILD: 'sf18', SF16_BUILD: 'sf16'}));
    const sf16Tiers = Object.values(T).filter(t => t.build === 'sf16').map(t => t.label);
    ok('REVIEWHTML-2 (3.1.337): EE_TIERS still has the four SF16.1 tiers and one SF18 card tier',
       sf16Tiers.length === 4 && T.card.build === 'sf18', sf16Tiers);
    ok('REVIEWHTML-2 (3.1.337): classifier tooltip no longer says our engine searches every tier',
       !/Our engine does the\s*searching/.test(clf), clf.slice(0, 220));
    ok('REVIEWHTML-2 (3.1.337): classifier tooltip says the Game Review tiers need chess.com\'s Stockfish 16.1',
       /Stockfish 16\.1/.test(clf) && /Stockfish 19/.test(clf), clf);
    ok('REVIEWHTML-2 (3.1.337): Search budget tooltip ties "exact" to their Stockfish 18 Lite and needs 16.1 for the rest',
       /Stockfish 18 Lite/.test(budget) && /Stockfish 16\.1/.test(budget) && !/card exactly --/.test(budget), budget);
}
// ---- audit 3.1.337 EEHOST-1: a remembered engine version below the EE_VERSION floor loses to it, and blobs below the floor are swept ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src0 = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const anchor = /const EE_VERSION = '[\d.]+';/;
    ok('EEHOST-1 (3.1.337): ee-host.js still declares the EE_VERSION floor', anchor.test(src0));
    // ee-host.js as a later release would ship it (floor raised to `floor`), over an in-memory IndexedDB
    const load = (floor, seed) => {
        const src = src0.replace(anchor, `const EE_VERSION = '${floor}';`);
        const store = new Map(Object.entries(seed)), later = (f) => setTimeout(f, 0);
        const indexedDB = {open() { const rq = {}; later(() => { rq.result = {close() {}, transaction() { const tx = {objectStore() {
            const op = (fn) => { const r = {}; later(() => { try { r.result = fn(); r.onsuccess && r.onsuccess(); later(() => tx.oncomplete && tx.oncomplete()); } catch (e) { r.error = e; tx.error = e; r.onerror && r.onerror(); tx.onerror && tx.onerror(); } }); return r; };
            return {get: k => op(() => store.get(k)), put: (v, k) => op(() => { store.set(k, v); }), delete: k => op(() => { store.delete(k); }),
                    getAllKeys: () => op(() => [...store.keys()])};
        }}; return tx; }}; rq.onsuccess(); }); return rq; }};
        const c = vm.createContext({indexedDB, fetch: async () => { throw new Error('no network in this test'); }, Blob, setTimeout, Promise, Number, Math, String, Error, TextEncoder});
        c.self = c;
        const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeVersion, eeCached})', c);
        return {ee, store};
    };
    const pair = (v) => ({[`js:${v}`]: `JS of ${v}`, [`wasm:${v}`]: new TextEncoder().encode(v).buffer});
    try {
        // 1) Update once installed 1.125.0; a later release raises the floor to 1.126.3
        {
            const {ee, store} = load('1.126.3', {'installed-version': '1.125.0', ...pair('1.125.0')});
            const v = await ee.eeVersion();
            ok('EEHOST-1 (3.1.337): a remembered 1.125.0 under a 1.126.3 floor reads as the floor, not the stale build', v === '1.126.3', v);
            const cached = await ee.eeCached();
            ok('EEHOST-1 (3.1.337): ...Classify is not served the older classifier', cached === null, cached && cached.js);
            ok('EEHOST-1 (3.1.337): ...and the stale 1.125.0 blobs are dropped from IndexedDB',
               !store.has('js:1.125.0') && !store.has('wasm:1.125.0'), [...store.keys()]);
        }
        // 2) never updated: the old floor's blobs (no installed-version) are orphaned by the bump
        {
            const {ee, store} = load('1.126.3', {...pair('1.124.57'), 'sfjs:stockfish-16.1-single': 'sf', 'sfwasm:stockfish-16.1-single': 'sfw'});
            const v = await ee.eeVersion();
            ok('EEHOST-1 (3.1.337): with nothing remembered the version is the new floor', v === '1.126.3', v);
            ok('EEHOST-1 (3.1.337): ...the old floor\'s 28.7 MB is swept, the Stockfish builds are left alone',
               !store.has('js:1.124.57') && !store.has('wasm:1.124.57') && store.get('sfjs:stockfish-16.1-single') === 'sf' && store.get('sfwasm:stockfish-16.1-single') === 'sfw',
               [...store.keys()]);
        }
        // 3) a remembered version at or above the floor still wins, and its blobs stay
        {
            const {ee, store} = load('1.126.3', {'installed-version': '1.127.2', ...pair('1.127.2'), ...pair('1.124.57')});
            const v = await ee.eeVersion();
            const cached = await ee.eeCached();
            ok('EEHOST-1 (3.1.337): a remembered 1.127.2 above the floor is still the installed build, and its engine is served',
               v === '1.127.2' && cached && cached.js === 'JS of 1.127.2', [v, cached && cached.js]);
            ok('EEHOST-1 (3.1.337): ...only the blobs below the floor go', store.has('js:1.127.2') && store.has('wasm:1.127.2') && !store.has('js:1.124.57'), [...store.keys()]);
        }
        {
            const {ee, store} = load('1.126.3', {'installed-version': '1.126.3', ...pair('1.126.3')});
            const v = await ee.eeVersion();
            ok('EEHOST-1 (3.1.337): a remembered version equal to the floor is kept with its engine',
               v === '1.126.3' && store.has('js:1.126.3') && store.has('wasm:1.126.3'), [v, [...store.keys()]]);
        }
        // 4) field-by-field, not string order: '1.126.10' is above a 1.126.3 floor
        {
            const {ee, store} = load('1.126.3', {'installed-version': '1.126.10', ...pair('1.126.10')});
            const v = await ee.eeVersion();
            ok('EEHOST-1 (3.1.337): 1.126.10 counts as newer than a 1.126.3 floor', v === '1.126.10' && store.has('js:1.126.10'), v);
        }
    } catch (e) { fails++; console.log('FAIL EEHOST-1 (3.1.337): threw ' + (e && e.message)); }
})();
// ---- audit 3.1.337 REVIEW4PC-1: FFA, the LAST frame names the seat the engine searched for, not a seat it took out on load ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL review-4pc.js over a fake host. Frames shaped like Tetrarch's pgn4.replay of a chess.com
    // FFA export that ends on Yellow mating Red, with no `#` token: the last frame still says Red to move
    // and Red alive (replay only applies an implied elimination when it reads the NEXT token), while the
    // engine resolves Red out on `position fen4` and searches for Blue.
    const fen4 = (turn, alive, pieces) => {
        const rows = [];
        for (let rank = 14; rank >= 1; rank--) {
            const cells = []; let e = 0;
            for (const file of 'abcdefghijklmn') {
                const p = pieces[file + rank];
                if (!p) { e++; continue; }
                if (e) { cells.push(String(e)); e = 0; }
                cells.push(p);
            }
            if (e) cells.push(String(e));
            rows.push(cells.join(','));
        }
        return `${turn}-${alive.map(a => a ? 0 : 1).join(',')}-0,0,0,0-0,0,0,0-0,0,0,0-0-` + rows.join('/');
    };
    const A3 = [true, true, true, false], nc = [false, false, false, false];
    const board = {h1: 'rK', a7: 'bK', g14: 'yK', h14: 'yQ', n8: 'dgK', i2: 'bQ'};
    const fr = (i, turn, move, check, fenOverride) => ({ply: i, fen4: fenOverride || ('f' + i), turn, alive: A3, move, token: move,
                                                       check: check || nc});
    const run = async (bestLast) => {
        const last = fen4('R', A3, board);
        const game = {variant: 'FFA', mode: '0', setup: 'classic', tags: {}, terminations: [],
            frames: [fr(0, 'R', null), fr(1, 'B', 'r1'), fr(2, 'Y', 'b1'), fr(3, 'R', 'y1'),
                     fr(4, 'B', 'r2'), fr(5, 'Y', 'b2'), fr(6, 'R', 'y2', [true, false, false, false], last)]};
        const best = {f0: 'r1', f1: 'b1', f2: 'y1', f3: 'r2', f4: 'b2', f5: 'y2'};
        best[last] = bestLast;
        const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
        c.self = c;
        c.chrome = {runtime: {connect() {
            const L = [];
            return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
                postMessage(m) { setTimeout(() => {
                    const b = best[m.fen4];
                    const r = m.cmd === 'pgn4' ? game : m.cmd === 'configure' ? {ok: true}
                        : b ? {bestmove: b, lines: [{move: b, mate: 1}]} : {};
                    L.forEach(f => f({...r, id: m.id}));
                }, 0); }};
        }}};
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        return c.Mephisto4PC.runReview('x', {movetime: 50});
    };
    try {
        let r = await run('i2i5');
        ok('REVIEW4PC-1 (3.1.337): the last FFA frame\'s eval is for the seat the engine searched (Blue), not the mated Red',
           r.evals[6].mover === 'B', r.evals.map(e => e.mover));
        ok('REVIEW4PC-1 (3.1.337): ...and every earlier frame keeps its own mover',
           ['R', 'B', 'Y', 'R', 'B', 'Y'].every((s, i) => r.evals[i].mover === s), r.evals.map(e => e.mover));
        r = await run('h1h2');
        ok('REVIEW4PC-1 (3.1.337): a last frame whose seat still moves (the engine plays Red\'s king) stays Red\'s',
           r.evals[6].mover === 'R', r.evals[6].mover);
        r = await run(null);
        ok('REVIEW4PC-1 (3.1.337): no best move from the engine falls back to the frame\'s turn',
           r.evals[6].mover === 'R', r.evals[6].mover);
        r = await run('n8n7');
        ok('REVIEW4PC-1 (3.1.337): a dead seat\'s piece on the from-square never names a mover',
           r.evals[6].mover === 'R', r.evals[6].mover);
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-1 (3.1.337): threw ' + e.message); }
    // the from-square reader, sliced out of the real file, on Tetrarch's classic start (RULES.md 3.4,
    // newlines dropped as pgn4.replay's frames drop them): kings rK h1, bK a8, yK g14, gK n7
    try {
        const src = fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8');
        const at = src.indexOf('function seatOfMove(');
        ok('REVIEW4PC-1 (3.1.337): review-4pc.js has the from-square reader', at >= 0);
        if (at >= 0) {
            const c = vm.createContext({});
            vm.runInContext("const SEATS = ['R', 'B', 'Y', 'G'];\n" + declSrc(src, 'cellAt') + '\n' + declSrc(src, 'seatOfMove'), c);
            const START = 'R-0,0,0,0-1,1,1,1-1,1,1,1-0,0,0,0-0-3,yR,yN,yB,yK,yQ,yB,yN,yR,3/3,yP,yP,yP,yP,yP,yP,yP,yP,3/14/' +
                'bR,bP,10,gP,gR/bN,bP,10,gP,gN/bB,bP,10,gP,gB/bK,bP,10,gP,gQ/bQ,bP,10,gP,gK/bB,bP,10,gP,gB/' +
                'bN,bP,10,gP,gN/bR,bP,10,gP,gR/14/3,rP,rP,rP,rP,rP,rP,rP,rP,3/3,rR,rN,rB,rQ,rK,rB,rN,rR,3';
            const got = ['h1h2', 'a8a9', 'g14g13', 'n7m7', 'b10c10', 'm4l4', 'k13k11', 'e2e4', 'h7h8', 'a1a2', 'z1z2', ''].map(mv => c.seatOfMove(START, mv));
            ok('REVIEW4PC-1 (3.1.337): ...reads each seat\'s piece off a real FEN4, and null for an empty, corner or bad square',
               JSON.stringify(got) === JSON.stringify(['R', 'B', 'Y', 'G', 'B', 'G', 'Y', 'R', null, null, null, null]), got);
        }
    } catch (e) { fails++; console.log('FAIL REVIEW4PC-1 (3.1.337): reader threw ' + e.message); }
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const js = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    let indSrc = '';
    try { indSrc = declSrc(js, 'renderIndicators'); } catch (e) { /* reported just below */ }
    ok('CSS-7 (3.1.337): renderIndicators is found', indSrc !== '');
    if (!indSrc) return;
    const out = {};
    const mk = (evid) => {
        const ctx = { report: { indicators: { w: {}, b: {} } }, esc: (s) => String(s), playerName: (c) => c,
            $: (id) => (out[id] = out[id] || { innerHTML: '' }),
            Core: { LEVELS: [{ key: 'low', label: 'L', what: 'w' }], evidence: () => evid, estimate: () => ({ level: 'low', text: 't' }) } };
        vm.createContext(ctx); vm.runInContext(indSrc + '\nrenderIndicators();', ctx);
        return out.rv_indicators.innerHTML;
    };
    // top-level children of the first .rv-ind-col as {tag, cls}
    const kids = (html) => {
        const col = html.indexOf('<div class="rv-ind-col">'); let i = html.indexOf('>', col) + 1, depth = 0; const res = [];
        const re = /<(\/?)(\w+)([^>]*)>/g; re.lastIndex = i; let m;
        while ((m = re.exec(html))) {
            if (m[1]) { if (depth === 0) break; depth--; continue; }
            if (depth === 0) res.push({ tag: m[2], cls: ((m[3].match(/class="([^"]*)"/) || [])[1] || '').split(/\s+/).filter(Boolean) });
            depth++;
        }
        return res;
    };
    // the .rv-ev rules from the real stylesheet, with a matcher for the structural forms they use
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const none = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => /border-top:\s*(none|0)\b/.test(m[2]))
        .flatMap(m => m[1].split(',').map(s => s.trim())).filter(s => /\.rv-ev(?![\w-])[^ ]*$/.test(s));
    const hasCls = (k, c) => k.cls.includes(c);
    const matches = (sel, list, i) => {
        const k = list[i]; if (!hasCls(k, 'rv-ev')) return false;
        let m;
        if ((m = sel.match(/^\.([\w-]+)\s*\+\s*\.rv-ev$/))) return i > 0 && hasCls(list[i - 1], m[1]);
        if ((m = sel.match(/^\.([\w-]+)\s*~\s*\.rv-ev$/))) return list.slice(0, i).some(x => hasCls(x, m[1]));
        if (sel === '.rv-ev:first-of-type') return list.findIndex(x => x.tag === k.tag) === i;
        if (sel === '.rv-ev:first-child') return i === 0;
        if ((m = sel.match(/^\.rv-ev:nth-child\((\d+)\)$/))) return i === +m[1] - 1;
        if ((m = sel.match(/^\.rv-ind-col\s*>\s*\.rv-ev:nth-child\((\d+)\)$/))) return i === +m[1] - 1;
        return false;
    };
    for (const [label, evid] of [['with evidence', [{ level: 'low', text: 'a', note: 'n' }, { level: 'low', text: 'b', note: 'n' }]], ['with no data', []]]) {
        const list = kids(mk(evid));
        const evs = list.map((k, i) => i).filter(i => hasCls(list[i], 'rv-ev'));
        ok(`CSS-7 (3.1.337): the column is h4, estimate box, then evidence rows (${label})`, list[0] && list[0].tag === 'h4' && hasCls(list[1], 'rv-est') && evs[0] === 2, list);
        if (!evs.length) continue;
        const first = none.some(s => matches(s, list, evs[0]));
        const later = evs.slice(1).some(i => none.some(s => matches(s, list, i)));
        ok(`CSS-7 (3.1.337): the first evidence row under the estimate drops its top rule, later rows keep theirs (${label})`, first && !later, { none, first, later });
    }
})();

// G3: classify-core.js, the pure half: the win% curve, the rating scale and every branch of classify()
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    const K = c.MephistoClassify;
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    ok('G3: winPercent is 50 at 0, 100/0 for a mate either way, and symmetric around 50',
       K.winPercent(0) === 50 && K.winPercent(K.MATE_CP) === 100 && K.winPercent(-K.MATE_CP) === 0
       && near(K.winPercent(300) + K.winPercent(-300), 100), [K.winPercent(300), K.winPercent(-300)]);
    ok('G3: winPercent clamps the cp at +-2000, so 3000 reads like 2000 (and is not a mate)',
       K.winPercent(3000) === K.winPercent(2000) && K.winPercent(3000) < 100 && K.winPercent(-5000) === K.winPercent(-2000));
    ok('G3: isMateScore starts strictly above MATE_CP - 1000',
       !K.isMateScore(K.MATE_CP - 1000) && K.isMateScore(K.MATE_CP - 999) && K.isMateScore(-(K.MATE_CP - 999)) && !K.isMateScore(0));
    ok('G3: lossScale is 1 with no rating, a zero rating or 1500, and sqrt(r/1500) inside 400..3200',
       K.lossScale(undefined) === 1 && K.lossScale(0) === 1 && K.lossScale(-50) === 1 && K.lossScale(1500) === 1
       && near(K.lossScale(800), Math.sqrt(800 / 1500)) && near(K.lossScale(100), Math.sqrt(400 / 1500))
       && near(K.lossScale(9000), Math.sqrt(3200 / 1500)));
    ok('G3: clamp holds both ends and passes the middle', K.clamp(-5, 0, 10) === 0 && K.clamp(15, 0, 10) === 10 && K.clamp(7, 0, 10) === 7);
    const cl = (o) => K.classify(Object.assign({winBefore: 50, winAfter: 50, rank: 2}, o));
    ok('G3: classify: book wins over forced, and forced over everything else',
       cl({isBook: true, onlyMove: true, winAfter: 0}) === 'book' && cl({onlyMove: true, winAfter: 0}) === 'forced');
    ok('G3: classify: a sacrifice that keeps the move near best in an open position is brilliant',
       cl({sacrifice: true, winBefore: 60, winAfter: 59}) === 'brilliant');
    ok('G3: classify: no brilliancy in a position already won (90+) or after one that drops under 50',
       cl({sacrifice: true, winBefore: 92, winAfter: 91}) !== 'brilliant' && cl({sacrifice: true, winBefore: 51, winAfter: 49.5}) !== 'brilliant');
    ok('G3: classify: the only move that holds (second line 10+ worse) is great, never on a recapture',
       cl({rank: 1, winBefore: 60, winAfter: 60, secondWin: 45}) === 'great'
       && cl({rank: 1, winBefore: 60, winAfter: 60, secondWin: 45, isRecapture: true}) === 'best'
       && cl({rank: 1, winBefore: 95, winAfter: 95, secondWin: 40}) === 'best');
    ok('G3: classify: with prevLost, a 7+ loss after an opponent 7+ error is a miss while 30%+ is held',
       cl({prevLost: 8, winBefore: 70, winAfter: 40}) === 'miss' && cl({prevLost: 8, winBefore: 70, winAfter: 20}) === 'blunder'
       && cl({prevLost: 6, winBefore: 70, winAfter: 40}) === 'blunder');
    ok('G3: classify: without prevLost the old miss rule (75+ dropped into 40..55) applies',
       cl({winBefore: 80, winAfter: 50}) === 'miss' && cl({winBefore: 80, winAfter: 30}) === 'blunder');
    ok('G3: classify: loss bands 20 / 10 / 5 are blunder / mistake / inaccuracy',
       cl({winBefore: 50, winAfter: 30}) === 'blunder' && cl({winBefore: 50, winAfter: 40}) === 'mistake'
       && cl({winBefore: 50, winAfter: 45}) === 'inaccuracy' && cl({winBefore: 50, winAfter: 45.01}) !== 'inaccuracy');
    ok('G3: classify: rank 1 or a loss under 0.1 is best, under 2 excellent, else good',
       cl({rank: 1, winAfter: 48}) === 'best' && cl({winAfter: 49.95}) === 'best' && cl({winAfter: 49}) === 'excellent'
       && cl({winAfter: 47}) === 'good');
    ok('G3: classify: a weaker rating scales the loss down (12 at 800 is an inaccuracy, at 1500 a mistake)',
       cl({winAfter: 38, rating: 800}) === 'inaccuracy' && cl({winAfter: 38, rating: 1500}) === 'mistake' && cl({winAfter: 38}) === 'mistake');
    const sac = (variant, fen, uci) => vm.runInContext(`self.MephistoClassify.sacrificesMaterial(Chess, ${JSON.stringify(variant)}, ${JSON.stringify(fen)}, ${JSON.stringify(uci)})`, c);
    const qFen = '4k3/8/8/3p4/8/3Q4/8/4K3 w - - 0 1';
    ok('G3: sacrificesMaterial: a queen put en prise to a pawn is offered, a quiet move and a free pawn are not',
       sac('chess', qFen, 'd3e4') === true && sac('chess', qFen, 'd3d2') === false && sac('chess', qFen, 'd3d5') === false);
    ok('G3: sacrificesMaterial: antichess, atomic, an illegal move and junk never claim a sacrifice',
       sac('antichess', qFen, 'd3e4') === false && sac('atomic', qFen, 'd3e4') === false
       && sac('chess', qFen, 'a1a8') === false && sac('chess', 'not a fen', 'e2e4') === false);
    const only = (fen, lines, mpv, withChess) => vm.runInContext(`self.MephistoClassify.onlyLegalMove(${withChess ? 'Chess' : 'null'}, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(lines)}, ${mpv})`, c);
    ok('G3: onlyLegalMove counts on the board when chess.js is there, and the lines only at MultiPV 2+ without it',
       only('k7/8/1K6/8/8/8/8/1R6 b - - 0 1', [1, 2], 1, true) === true
       && only('4k3/8/8/8/8/8/8/4K3 w - - 0 1', [1], 1, true) === false
       && only('x', [1], 3, false) === true && only('x', [1], 1, false) === false && only('x', null, 3, false) === false);
    ok('G3: every class in CLASS_ORDER has a label, glyph and colour, and CLASS_NOTABLE is a subset',
       K.CLASS_ORDER.length === 12 && K.CLASS_ORDER.every(k => K.CLASS_LABEL[k] && K.CLASS_GLYPH[k] && /^#[0-9a-f]{6}$/.test(K.CLASS_COLOR[k]))
       && K.CLASS_NOTABLE.every(k => K.CLASS_ORDER.includes(k)));
}

// G4: Game Review core (review-core.js), every exported helper on real inputs. Pins current behaviour
// before the g4 cleanup so a refactor that changes an answer shows up here.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console: {log() {}}, URLSearchParams});
    c.self = c;
    for (const f of ['/lib/chess.js', '/src/scripts/classify-core.js', '/src/options/pages/review/review-core.js'])
        vm.runInContext(fs.readFileSync(ROOT + f, 'utf8'), c);
    const R = c.MephistoReviewCore;
    const J = (x) => JSON.stringify(x);

    const pgn = '[Event "A \\"quoted\\" event"]\n[White "Alice"]\n[Black "Bob"]\n[Result "1-0"]\n\n'
        + '1. e4 {[%clk 0:02:31.4] [%eval 0.25] nice} e5 $1 (1... c5 2. Nf3) 2. Nf3 {[%emt 0:00:03]} Nc6 3. Bc4 ! Bc5 4. 0-0 Nf6 1-0';
    const g = R.parsePgn(pgn);
    ok('G4: parsePgn reads escaped tag quotes, the result and every mainline move', g.length === 1
        && g[0].tags.Event === 'A "quoted" event' && g[0].result === '1-0'
        && g[0].moves.map(m => m.san).join(' ') === 'e4 e5 Nf3 Nc6 Bc4 Bc5 O-O Nf6', g);
    ok('G4: parsePgn takes [%clk], [%eval] and the comment text off the move they follow',
        J(g[0].moves[0]) === J({san: 'e4', clk: 151.4, eval: '0.25', comment: 'nice'}), g[0].moves[0]);
    ok('G4: parsePgn reads [%emt] as the time spent, leaving clk empty', g[0].moves[2].emt === 3 && g[0].moves[2].clk === null, g[0].moves[2]);
    const tagless = R.parsePgn('1. e4 e5 1-0 1. d4 d5 0-1');
    ok('G4: tagless games pasted back to back split on the result token',
        J(tagless.map(x => [x.result, x.moves.map(m => m.san)])) === J([['1-0', ['e4', 'e5']], ['0-1', ['d4', 'd5']]]), tagless);
    const typo = R.parsePgn('1. e4 1… e5 2. Nf3 ½–½');
    ok('G4: a typographic ellipsis and an en-dash draw read as ASCII', typo.length === 1 && typo[0].result === '1/2-1/2'
        && typo[0].moves.map(m => m.san).join(' ') === 'e4 e5 Nf3', typo);
    const two = R.parsePgn('[White "a"]\n\n1. e4 *\n\n[White "b"]\n\n1. d4 *');
    ok('G4: a tag block after movetext starts the next game', J(two.map(x => [x.tags.White, x.moves[0].san])) === J([['a', 'e4'], ['b', 'd4']]), two);
    ok('G4: a FEN tag is the start position', R.parsePgn('[FEN "8/8/8/8/8/8/8/K6k w - - 0 1"]\n\n1. Kb1 *')[0].startFen === '8/8/8/8/8/8/8/K6k w - - 0 1');
    ok('G4: text with no moves parses to nothing', R.parsePgn('[White "a"]').length === 0 && R.parsePgn('').length === 0);

    eq('G4: clockToSeconds reads h:mm:ss.d, m:ss and s, and refuses junk',
        [R.clockToSeconds('0:02:31.4'), R.clockToSeconds('2:31'), R.clockToSeconds('31.4'), R.clockToSeconds(''), R.clockToSeconds('a:1'), R.clockToSeconds(null)],
        [151.4, 151, 31.4, null, null, null]);
    eq('G4: formatDate shows DD.MM.YYYY with whatever is known',
        [R.formatDate('2026.03.05'), R.formatDate('2026.??.??'), R.formatDate('2026.03.??'), R.formatDate('????.??.??'), R.formatDate('garbage'), R.formatDate(null), R.formatDate('2026-03-05')],
        ['05.03.2026', '2026', '03.2026', '', 'garbage', '', '05.03.2026']);
    eq('G4: plyMove numbers from the start FEN, Black-first starts and an X-FEN check counter included',
        [R.plyMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 0), R.plyMove('8/8/8/8/8/8/8/K6k b - - 0 30', 0),
         R.plyMove('8/8/8/8/8/8/8/K6k b - - 0 30', 1), R.plyMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 3+3 0 7', 2), R.plyMove('', 5)],
        [{num: 1, white: true}, {num: 30, white: false}, {num: 31, white: true}, {num: 8, white: true}, {num: 3, white: false}]);

    const ann = R.annotatedPgn({tags: {White: 'A "x"', Black: 'B\\y'}, result: '1-0', startFen: null, moves: [
        {san: 'e4', klass: 'best', cp: 30, clk: 59.96}, {san: 'e5', klass: 'blunder', cp: 99997, commentary: 'oops {bad}'},
        {san: 'Qh5', klass: 'brilliant', cp: -99998}, {san: 'Ke7', klass: 'inaccuracy', cp: NaN}]});
    eq('G4: annotatedPgn escapes tags, maps NAGs, writes [%eval] mates and rounds the clock before splitting it', ann,
        '[White "A \\"x\\""]\n[Black "B\\\\y"]\n[Result "1-0"]\n\n1. e4 { [%eval 0.30] [%clk 0:01:00.0] } 1... e5 $4 { [%eval #3] oops (bad) } 2.\nQh5 $3 { [%eval #-2] } 2... Ke7 $6 1-0\n');
    ok('G4: annotatedPgn keeps every line under 80 columns', ann.split('\n').every(l => l.length < 80));

    eq('G4: lichessStudyId takes a study URL or the bare 8-character id, nothing else',
        [R.lichessStudyId('https://lichess.org/study/AbCd1234/xyz'), R.lichessStudyId('AbCd1234'), R.lichessStudyId('AbCd123'), R.lichessStudyId('lichess.org/study/AbCd12345'), R.lichessStudyId(null)],
        ['AbCd1234', 'AbCd1234', null, null, null]);
    const rq = R.lichessRequest('study', 'PGN', {studyId: 'AbCd1234', token: 'tok', name: 'x'.repeat(120)});
    ok('G4: the study request carries the token and a name cut to 100 characters',
        rq.url === 'https://lichess.org/api/study/AbCd1234/import-pgn' && rq.init.headers.Authorization === 'Bearer tok'
        && rq.init.body.get('name').length === 100 && rq.init.body.get('pgn') === 'PGN', rq.url);
    const ri = R.lichessRequest('import', 'P G');
    ok('G4: the anonymous import carries no Authorization header', ri.url === 'https://lichess.org/api/import'
        && !('Authorization' in ri.init.headers) && ri.init.body.toString() === 'pgn=P+G', ri.init.headers);
    let threw = '';
    try { R.lichessRequest('x', ''); } catch (e) { threw = e.message; }
    ok('G4: an unknown lichess request kind throws', threw === 'unknown lichess request x', threw);
    eq('G4: lichessResultUrl opens only lichess.org addresses',
        [R.lichessResultUrl('study', {chapters: [{id: 'Zz112233'}]}, 'AbCd1234'), R.lichessResultUrl('study', {chapters: [{id: 'bad'}]}, 'AbCd1234'),
         R.lichessResultUrl('study', {}, 'bad'), R.lichessResultUrl('import', {url: 'https://lichess.org/abc'}), R.lichessResultUrl('import', {url: 'https://evil.org/abc'}), R.lichessResultUrl('import', null)],
        ['https://lichess.org/study/AbCd1234/Zz112233', 'https://lichess.org/study/AbCd1234', null, 'https://lichess.org/abc', null, null]);
    eq('G4: lichessFailure maps each status to its message code',
        [R.lichessFailure(429, 'import'), R.lichessFailure(401, 'study'), R.lichessFailure(403, 'study'), R.lichessFailure(404, 'study'),
         R.lichessFailure(401, 'import', {error: 'no'}), R.lichessFailure(500, 'study', {message: {a: 1}}), R.lichessFailure(500, 'import', null)],
        [{code: 'MPH-R05'}, {code: 'MPH-R06'}, {code: 'MPH-R07'}, {code: 'MPH-R08'}, {code: 'MPH-R09', vars: {detail: '401: no'}},
         {code: 'MPH-R09', vars: {detail: '500: {"a":1}'}}, {code: 'MPH-R09', vars: {detail: '500'}}]);

    eq('G4: parseInfo reads depth, multipv, score, bound, wdl and maiaprob, and refuses partial lines',
        [R.parseInfo('info depth 20 seldepth 27 multipv 2 score cp -34 nodes 100 nps 50 pv e2e4 e7e5'),
         R.parseInfo('info depth 5 score mate -3 lowerbound wdl 10 20 970 pv a1a2'), R.parseInfo('info depth 5 score cp 3 maiaprob 2500 pv a1a2'),
         R.parseInfo('info depth 5 pv a1a2'), R.parseInfo('bestmove e2e4'), R.parseInfo('info depth 5 score cp 3')],
        [{depth: 20, multipv: 2, nodes: 100, nps: 50, score: -34, pv: ['e2e4', 'e7e5'], bound: false},
         {depth: 5, multipv: 1, nodes: null, nps: null, mate: -3, pv: ['a1a2'], bound: true, wdl: [10, 20, 970]},
         {depth: 5, multipv: 1, nodes: null, nps: null, score: 3, pv: ['a1a2'], bound: false, prob: 0.25}, null, null, null]);
    eq('G4: liftPromoted / markPromoted move the crazyhouse "~" marks off and back onto the placement',
        [R.liftPromoted('rnbqkbnr/pppp1ppp/8/8/8/8/PPPPQ~PPP/RNB1KBNR[Pp] w KQkq - 0 1'), R.liftPromoted('8/8/8/8/8/8/8/8 w - - 0 1'),
         R.markPromoted('rnbqkbnr/pppp1ppp/8/8/8/8/PPPPQPPP/RNB1KBNR', ['e2']), R.markPromoted('8/8', []), R.markPromoted('8/8', null)],
        [{promoted: ['e2'], fen: 'rnbqkbnr/pppp1ppp/8/8/8/8/PPPPQPPP/RNB1KBNR[Pp] w KQkq - 0 1'}, {promoted: [], fen: '8/8/8/8/8/8/8/8 w - - 0 1'},
         'rnbqkbnr/pppp1ppp/8/8/8/8/PPPPQ~PPP/RNB1KBNR', '8/8', '8/8']);
    eq('G4: toWhiteCp flips Black\'s score and encodes a mate by its distance',
        [R.toWhiteCp(30, null, 'w'), R.toWhiteCp(30, null, 'b'), R.toWhiteCp(null, 3, 'b'), R.toWhiteCp(null, -2, 'w')], [30, -30, -99997, -99998]);
    eq('G4: moveAccuracy is 100 for no loss and falls with the win% lost',
        [R.moveAccuracy(50, 50), R.moveAccuracy(50, 60), +R.moveAccuracy(60, 50).toFixed(4), +R.moveAccuracy(90, 10).toFixed(4)], [100, 100, 64.5826, 1.0012]);

    const mv = (ply, color, wb, wa, klass) => ({ply, color, winBefore: wb, winAfter: wa, klass});
    const ms = [mv(0, 'w', 50, 52, 'best'), mv(1, 'b', 48, 30, 'blunder'), mv(2, 'w', 70, 71, 'best'), mv(3, 'b', 29, 20, 'mistake'), mv(4, 'w', 80, 40, 'blunder'), mv(5, 'b', 60, 61, 'best')];
    eq('G4: whiteSwings turns every move into White\'s win% and flags a 50% crossing',
        R.whiteSwings(ms).map(s => [s.ply, s.wBefore, s.wAfter, s.swing, s.crossed]),
        [[0, 50, 52, 2, false], [1, 52, 70, 18, false], [2, 70, 71, 1, false], [3, 71, 80, 9, false], [4, 80, 40, 40, true], [5, 40, 39, 1, false]]);
    eq('G4: keyMoments keeps the biggest swings in game order with the turning point flagged',
        [R.turningPoint(R.whiteSwings(ms)).ply, R.keyMoments(ms, 2).map(k => [k.ply, k.turning]), R.keyMoments(ms, 1).map(k => [k.ply, k.turning])],
        [4, [[1, false], [4, true]], [[4, true]]]);
    eq('G4: a quiet game has no turning point and no key moment', [R.turningPoint(R.whiteSwings([mv(0, 'w', 50, 45)])), R.keyMoments([mv(0, 'w', 50, 45)])], [null, []]);
    // IDEA-08: was the better move in the player's reach? Bands as the sweep has them; +5/+4.9 pawns are both good moves, +1 is not
    {
        const bands = ['1100', '1300', '1500', '1700', '1900', '2100'].map(Number), all = (o) => Object.fromEntries(bands.map(b => [b, {uci: o[b] || 'a2a3', prob: 0.4}]));
        const lines = [{cp: 100, pv: ['e2e4']}, {cp: 80, pv: ['d2d4']}, {cp: -100, pv: ['a2a3']}];
        const at = (o, x = {}) => R.reachOf({top: all(o), lines, color: 'w', rating: 1480, bands, ...x});
        eq('IDEA-08: a good move at the own rating is a slip, the second line counts when it is as good', [at({1500: 'e2e4'}), at({1500: 'd2d4'})],
            [{kind: 'slip', at: 1500, move: 'e2e4'}, {kind: 'slip', at: 1500, move: 'd2d4'}]);
        eq('IDEA-08: none up to 600 points higher is hard, also when only a lower rating finds it', [at({}), at({1300: 'e2e4'})], [{kind: 'hard', at: 1500, up: 2100}, {kind: 'hard', at: 1500, up: 2100}]);
        eq('IDEA-08: found in between: no word, and none without a rating, a sweep, a scored line or a band near enough',
            [at({1900: 'e2e4'}), at({}, {rating: null}), at({}, {top: null}), at({}, {lines: [{cp: 10, pv: []}]}), at({1100: 'e2e4'}, {rating: 800}), at({}, {rating: 1900})], [null, null, null, null, null, null]);
        eq('IDEA-08: a strong player still gets the slip, which needs no higher band', at({1900: 'e2e4'}, {rating: 1900}).kind, 'slip');
        eq('IDEA-08: the move that was played is never the good one, and with every listed line good a move past the list may be too',
            [at({1500: 'e2e4'}, {played: 'e2e4'}).kind, at({}, {lines: lines.slice(0, 2)}), at({1500: 'd2d4'}, {lines: lines.slice(0, 2)}).kind], ['hard', null, 'slip']);
        eq('IDEA-08: Maia 1 has no 2100: the tag names the 2200 it asked', at({}, {bands: [1500, 1900, 2200], top: Object.fromEntries([1500, 1900, 2200].map(b => [b, {uci: 'a2a3'}]))}), {kind: 'hard', at: 1500, up: 2200});
        eq('IDEA-08: Black: the scores count from the mover\'s side', at({1500: 'a2a3'}, {color: 'b', lines: lines.map(l => ({...l, cp: -l.cp}))}).kind, 'hard');
        const mv = (ply, klass) => ({ply, klass, color: ply % 2 ? 'b' : 'w'}), moves = [mv(0, 'blunder'), mv(1, 'mistake'), mv(2, 'inaccuracy'), mv(3, 'miss'), mv(4, 'best')];
        R.markReach({moves, positions: moves.map(() => ({lines})), game: {tags: {WhiteElo: '1500'}},
            strength: {bands, moves: moves.map(m => ({ply: m.ply, top: all({1500: m.ply === 0 ? 'e2e4' : ''})}))}});
        eq('IDEA-08: only the big mistakes of a rated player are tagged', moves.map(m => m.reach?.kind ?? null), ['slip', null, null, null, null]);
        eq('IDEA-08: Findable only leaves the slips', [R.mistakeStops(moves), R.mistakeStops(moves, null, true)], [[0, 1, 2, 3], [0]]);
        R.markReach({moves, strength: null});
    }
    eq('G4: mistakeStops and stepToStop walk Inaccuracy-or-worse moves, shown after the move',
        [R.mistakeStops(ms), R.mistakeStops(ms, 'b'), R.stepToStop([1, 3, 4], 0, 1), R.stepToStop([1, 3, 4], 4, 1), R.stepToStop([1, 3, 4], 4, -1), R.stepToStop([1, 3, 4], 2, -1), R.stepToStop([1, 3, 4], 5, 1)],
        [[1, 3, 4], [1, 3], 2, 5, 2, null, null]);
    eq('G4: reviewSide matches the username case-insensitively, else null',
        [R.reviewSide({White: 'Alice', Black: 'Bob'}, ' alice '), R.reviewSide({White: 'Alice', Black: 'Bob'}, 'BOB'), R.reviewSide({White: 'Alice'}, 'carl'), R.reviewSide(null, 'x'), R.reviewSide({White: 'x'}, '')],
        ['w', 'b', null, null, null]);
    eq('G4: moverRating reads the mover\'s Elo tag, null when absent or not positive',
        [R.moverRating({WhiteElo: '1500', BlackElo: '?'}, 'w'), R.moverRating({WhiteElo: '1500', BlackElo: '?'}, 'b'), R.moverRating(null, 'w'), R.moverRating({BlackElo: '0'}, 'b')],
        [1500, null, null, null]);
    eq('G4: bookExit is the move played from the last named position',
        [R.bookExit([{ply: 0}, {ply: 1}, {ply: 2}], {name: 'X', plies: 2}), R.bookExit([{ply: 0}], {name: 'X', plies: 2}), R.bookExit([{ply: 0}], {name: null, plies: 2}), R.bookExit([{ply: 0}], {name: 'X', plies: 0})],
        [{ply: 2}, null, null, null]);
    const ga = R.gradeAttempt({lines: [{cp: 50, pv: ['e2e4']}, {cp: 20, pv: ['d2d4']}], color: 'w', uci: 'd2d4', prevLost: 0});
    const gb = R.gradeAttempt({lines: [{cp: 50, pv: ['e2e4']}, {cp: 20, pv: ['d2d4']}], color: 'b', uci: 'a7a6', afterCp: 400, prevLost: 0});
    ok('G4: gradeAttempt grades a stored line off its own score and rank', ga.klass === 'good' && ga.rank === 2 && ga.cp === 20 && ga.best === 'e2e4', ga);
    ok('G4: ...a move outside the lines off afterCp, from the mover\'s side', gb.klass === 'blunder' && gb.rank === null && gb.cp === 400 && gb.winBefore < 50, gb);
    ok('G4: ...and nothing it cannot score', R.gradeAttempt({lines: [{cp: 50, pv: ['e2e4']}], color: 'w', uci: 'a2a3', prevLost: 0}) === null
        && R.gradeAttempt({lines: [], color: 'w', uci: 'a2a3'}) === null);
    eq('G4: gamePhases drops a middlegame marker that does not precede the endgame; phaseOf reads the markers',
        [R.gamePhases(['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', '4k3/8/8/8/8/8/8/4K2R w - - 0 40']),
         R.phaseOf(5, {mid: 3, end: 10}), R.phaseOf(2, {mid: 3, end: 10}), R.phaseOf(10, {mid: 3, end: 10}), R.phaseOf(10, {})],
        [{mid: null, end: 1}, 'middlegame', 'opening', 'endgame', 'opening']);

    // indicators / evidence / estimate over a hand-built game
    const game = Array.from({length: 40}, (_, i) => ({ply: i, color: i % 2 ? 'b' : 'w', best: 'x', rank: i % 4 === 0 ? 2 : 1,
        winBefore: 50, winAfter: i % 4 === 0 ? 45 : 50, evalBefore: 0, evalAfter: i % 4 === 0 ? -20 : 0, cpLoss: i % 4 === 0 ? 20 : 0,
        acc: i % 4 === 0 ? 80 : 100, complexity: 120, complexityWin: 5 + i, seconds: 2 + (i % 5)}));
    const ind = R.indicators(game, 'w', 3, {mid: 10, end: 30}, {WhiteElo: '1850'});
    ok('G4: indicators counts the side\'s moves, ACPL, the match rates and the longest engine streak',
        ind.moves === 20 && ind.acpl === 10 && ind.mcpl === 10 && ind.elo === 1850 && ind.top1 === 0.5 && ind.top3 === 1
        && ind.realN === 20 && ind.sharpN === 20 && ind.streak === 1 && ind.byPhase.middlegame.n === 10, ind);
    ok('G4: ...top3 needs three engine lines, the Elo tag needs 3-4 digits', R.indicators(game, 'w', 2, null, {WhiteElo: '99'}).top3 === null
        && R.indicators(game, 'w', 2, null, {WhiteElo: '99'}).elo === null);
    const ev = R.evidence(ind, {});
    eq('G4: evidence emits one banded line per measured key it has a sample for, acpl last and unbanded',
        ev.map(e => [e.key, e.level]), [['real', 'normal'], ['top1', 'normal'], ['sharp', 'normal'], ['phase-middlegame', 'normal'],
                                        ['uniform', 'normal'], ['time', 'high'], ['effort', 'normal'], ['acpl', 'normal']]);
    const est = R.estimate(ev, ind);
    eq('G4: estimate weighs the lines into one level with its confidence and names only the missing inputs',
        [est.level, +est.score.toFixed(4), est.confidence, est.text],
        ['normal', 0.058, 'limited', 'Nothing here stands out from ordinary play. On a partial picture. More moves or the human model would sharpen it.']);
    const few = R.estimate([], {moves: 1});
    ok('G4: estimate says nothing for a tiny sample', few.level === 'normal' && few.confidence === 'none' && few.text.startsWith('Only 1 move.'), few);
    ok('G4: evidence stays silent on every banded line under 12 moves', J(R.evidence({...ind, moves: 11}, {}).map(e => e.key)) === J(['acpl']));
    const pa = R.phaseAccuracy(game, 'w', {mid: 10, end: 30});
    ok('G4: phaseAccuracy splits the side\'s moves by phase with a count each',
        pa.opening.n === 5 && pa.middlegame.n === 10 && pa.endgame.n === 5 && pa.opening.acc > 0 && pa.opening.acc <= 100, pa);
    ok('G4: accuracyFor is null with no scored moves and stays within 0-100', R.accuracyFor([], 'w') === null
        && R.accuracyFor(game, 'b') > 0 && R.accuracyFor(game, 'b') <= 100, R.accuracyFor(game, 'b'));
}

// G4: ee-host.js pure helpers and the update probe, run against a fake CDN.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const c = vm.createContext({console});
    c.self = c;
    const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '')
        + '\n({eeNewer, eeScore, eeCommands, eeTier, sfUrl, eeBase, EE_CLASS, EE_TIERS, kJs, kWasm, kSfJs, kSfWasm, pack, eeCheckUpdate})', c);
    eq('G4: eeNewer compares versions field by field, not as strings',
        [ee.eeNewer('1.124.57', '1.124.100'), ee.eeNewer('1.124.100', '1.124.57'), ee.eeNewer('1.2.3', '1.2.3'), ee.eeNewer('1.2', '1.2.0'), ee.eeNewer('1.2.3', '2.0.0'), ee.eeNewer('1.2.3', '1.3')],
        [true, false, false, false, true, true]);
    eq('G4: eeScore rounds and clamps to the classifier\'s 30000 ceiling', [ee.eeScore(12.6), ee.eeScore(99997), ee.eeScore(-99997), ee.eeScore(NaN), ee.eeScore(null), ee.eeScore(30000.4)],
        [13, 30000, -30000, null, null, 30000]);
    eq('G4: eeCommands writes the header, two variations per position, the pushes and the final position',
        ee.eeCommands({positions: [{fen: 'F0', lines: [{cp: 31.4, pv: ['e2e4', 'e7e5']}, {cp: 99990, pv: ['d2d4']}, {cp: 5, pv: ['c2c4']}], depth: 12},
                                   {fen: 'F1', lines: [{cp: null, pv: ['e7e5']}, {cp: 3, pv: []}, null]}, {fen: 'F2', lines: [{cp: -7, pv: ['g1f3']}]}],
                       moves: [{uci: 'e2e4'}, {uci: 'e7e5'}], whiteElo: 1234.6, blackElo: 0, result: '', userColor: ''}),
        ['uci', 'isready', 'setoption name UserColor value white', 'setoption name Result value *', 'setoption name WhiteElo value 1235',
         'setoption name BlackElo value 1500', 'setoption name ClassificationV3 value true', 'setoption name AllowTrickyClassification value true', 'setoption name ScoreWhiteToMove value true',
         'setoption name SerializeLikeCEAC value true', 'setoption name UCI_Variant value chess', 'setoption name UCI_Chess960 value false', 'position fen F0',
         'variation e2e4 e7e5 cp 31 depth 12', 'variation d2d4 cp 30000 depth 12', 'push e2e4', 'push e7e5', 'variation g1f3 cp -7 depth 10', 'fetch analysis', 'quit']);
    ok('G4: eeTier falls back to the post-game card tier', ee.eeTier('deep').depth === 24 && ee.eeTier('nope') === ee.EE_TIERS.card && ee.eeTier(undefined).label === 'Post-game review');
    eq('G4: sfUrl keeps bare builds in the Stockfish folder and reads a slashed id from the assets root; cache keys are scoped',
        [ee.sfUrl('stockfish-16.1-single'), ee.sfUrl('Torch/torch-4'), ee.eeBase('1.2.3'), ee.kJs('1'), ee.kWasm('2'), ee.kSfJs('b'), ee.kSfWasm('b'), ee.kJs()],
        ['https://www.chess.com/r2/assets-chess-engine/Stockfish/stockfish-16.1-single', 'https://www.chess.com/r2/assets-chess-engine/Torch/torch-4',
         'https://www.chess.com/r2/assets-chess-engine/explanation-engine/1.2.3/default/', 'js:1', 'wasm:2', 'sfjs:b', 'sfwasm:b', 'js:1.130.70']);
    ok('G4: pack counts the script characters plus the wasm bytes', ee.pack('abc', new ArrayBuffer(5)).bytes === 8);
    ok('G4: EE_CLASS maps their thirteen names, greatFind to great', Object.keys(ee.EE_CLASS).length === 13 && ee.EE_CLASS.greatFind === 'great');
    const live = new Set(['1.124.58', '1.125.0', '1.125.1']);
    let probes = [];
    c.fetch = async (url) => { const v = url.match(/explanation-engine\/([\d.]+)\//)[1]; probes.push(v); return {ok: live.has(v), status: live.has(v) ? 200 : 404}; };
    const found = await ee.eeCheckUpdate('1.124.57');
    ok('G4: eeCheckUpdate walks the patches, then each live newer minor, and returns the newest build',
        found === '1.125.1' && probes.join(' ') === '1.124.58 1.124.59 1.124.60 1.124.61 1.125.0 1.125.1 1.125.2 1.125.3 1.125.4 1.126.0 1.127.0 1.128.0', [found, probes]);
    probes = []; live.clear();
    const none = await ee.eeCheckUpdate('1.124.57');
    ok('G4: ...with nothing newer it keeps the installed version after three misses each way',
        none === '1.124.57' && probes.join(' ') === '1.124.58 1.124.59 1.124.60 1.125.0 1.126.0 1.127.0', [none, probes]);
    ok('G4: ...and a version it cannot read comes back unchanged without a probe', await ee.eeCheckUpdate('garbage') === 'garbage');
})();

// G4: review.js pure helpers, sliced by function name and run with the real core.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fnSrc = (name) => '\n' + declSrc(rj, name) + '\n';
    const constSrc = (name) => declSrc(rj, name) + '\n';
    const r = vm.createContext({console, crypto: {randomUUID: () => 'U'}, Date});
    r.self = r;
    for (const f of ['/lib/chess.js', '/src/scripts/classify-core.js', '/src/options/pages/review/review-core.js'])
        vm.runInContext(fs.readFileSync(ROOT + f, 'utf8'), r);
    vm.runInContext('const Core = self.MephistoReviewCore;\nvar CFG = {}; var SYNCS = 0; var syncGameTypeUi = () => { SYNCS++; }; var is4pcGame = false; var eeInstalled = "9.9.9";\n'
        + 'function cfg(k) { return CFG[k]; } function setCfg(k, v) { CFG[k] = v; } function $() { return null; } function takesRating(k) { return k === "maia3"; }\n'
        + "const EE_CLASS = {greatFind: 'great', best: 'best', blunder: 'blunder', mistake: 'mistake'};\n"
        + ['RV_FAIRY_ONLY', 'RV_PGN_VARIANTS', 'RV_PGN4_VARIANTS', 'CCR_CLASS', 'CCR_TIER', 'CCR_TIER_SENT', 'esc'].map(constSrc).join('\n')
        + ['looks960', 'threeCheckCounts', 'fillThinkTime', 'incrementFromTimeControl', 'markGameRules', 'variantLabel', 'buildPositions', 'tryMove', 'detectVariantFrom',
           'evalLabel', 'scoreText', 'maiaBuckets', 'cpuLevelOf', 'localPgnDate', 'ccrLines', 'eeElo', 'countClasses', 'strengthEstimateOver', 'strengthForSide',
           'renderCcrReview', 'strengthUsable', 'strengthKind', 'strengthModel', 'humanJudgedBy', 'buildCcrReport', 'buildCcrGame', 'applyEeVerdict', 'applyEeProse'].map(fnSrc).join('\n'), r);
    const E = (s) => vm.runInContext(s, r);
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const S960 = 'bbqnnrkr/pppppppp/8/8/8/8/PPPPPPPP/BBQNNRKR w KQkq - 0 1';

    eq('G4: looks960 accepts only a full non-standard home rank with castling rights',
        E(`[looks960(${JSON.stringify(START)}), looks960(${JSON.stringify(S960)}), looks960('bbqnnrkr/pppppppp/8/8/8/8/PPPPPPPP/BBQNNRKR w - - 0 1'),
            looks960('bbqnnrkr/pppppppp/8/8/8/8/PPPPPPPP/BBNQNRKR w KQ - 0 1'), looks960(null), looks960('bbqnnrkr/ppppppp1/8/8/8/8/PPPPPPPP/BBQNNRKR w KQ - 0 1')]`),
        [false, true, false, true, false, false]);
    eq('G4: threeCheckCounts reads the X-FEN checks-left and the lichess checks-given counters',
        E(`[threeCheckCounts('${START.replace(' 0 1', '')} 3+2 0 1'), threeCheckCounts('${START} +1+0'), threeCheckCounts('8/8 w - - 0 1')]`),
        [{left: {w: 3, b: 2}, fen: START}, {left: {w: 2, b: 3}, fen: START}, {left: {w: 3, b: 3}, fen: '8/8 w - - 0 1'}]);
    eq('G4: fillThinkTime subtracts clocks per side, adds the increment, prefers [%emt] and skips a side\'s first move',
        E(`(() => { const ms = [{color:'w', clk: 60}, {color:'b', clk: 60}, {color:'w', clk: 55}, {color:'b', clk: 61, emt: 2}, {color:'w', clk: null}, {color:'b', clk: 50}, {color:'w', clk: 50}];
            fillThinkTime(ms, 2); return ms.map(m => m.seconds); })()`), [null, null, 7, 2, null, 13, 7]);
    eq('G4: incrementFromTimeControl reads the +N of base+increment, 0 otherwise',
        E(`[incrementFromTimeControl('180+2'), incrementFromTimeControl('600'), incrementFromTimeControl(''), incrementFromTimeControl(null), incrementFromTimeControl('-'), incrementFromTimeControl('1/86400')]`),
        [2, 0, 0, 0, 0, 0]);
    eq('G4: markGameRules gives each game its own rules, untagged games standard only beside tagged ones',
        E(`(() => { const a = [{tags: {Variant: 'Crazyhouse'}}, {tags: {}}, {tags: {Variant: 'Weird'}}, {tags: {}, startFen: ${JSON.stringify(S960)}}]; markGameRules(a);
            const b = [{tags: {}}, {tags: {}}]; markGameRules(b); return [a.map(g => g.rules), b.map(g => g.rules)]; })()`),
        [['crazyhouse', 'chess', null, 'fischerandom'], [null, null]]);

    const bp = E(`(() => { const {positions, moves} = buildPositions({moves: ['e4','d5','exd5','Qxd5','Nc3','Qd8','Nb1','Qd5','Nc3'].map(san => ({san}))});
        return [positions.length, moves.map(m => [m.uci, m.isRecapture, m.isRepeat, m.captured]), positions[1].efen, positions[9].over]; })()`);
    eq('G4: buildPositions flags recaptures and repetitions and leaves efen unset for standard chess', bp,
        [10, [['e2e4', false, false, null], ['d7d5', false, false, null], ['e4d5', false, false, 'p'], ['d8d5', true, false, 'p'], ['b1c3', false, false, null],
              ['d5d8', false, false, null], ['c3b1', false, false, null], ['d8d5', false, true, null], ['b1c3', false, true, null]], null, null]);
    eq('G4: buildPositions names the illegal move, its ply and the rules',
        E(`(() => { try { buildPositions({moves: [{san: 'e4'}, {san: 'e4'}]}); } catch (e) { return e.message; } })()`),
        'Move 1... e4 is not legal in this position (ply 2) under standard chess. Check the Game type at the top of Analysis.');
    eq('G4: buildPositions marks a mate as terminal and clears a draw that the game played past',
        [E(`buildPositions({moves: ['f3','e5','g4','Qh4#'].map(san => ({san}))}).positions.map(p => p.over)`),
         E(`buildPositions({moves: ['Nf3','Nf6','Ng1','Ng8','Nf3','Nf6','Ng1','Ng8','e4'].map(san => ({san}))}).positions.map(p => p.over)`)],
        [[null, null, null, null, 'mate'], [null, null, null, null, null, null, null, null, null, null]]);
    eq('G4: buildPositions counts three-check checks left into the efen, from either start counter',
        [E(`buildPositions({moves: ['e4','e5','Bc4','Nc6','Bxf7+','Kxf7','Qh5+','g6'].map(san => ({san}))}, '3check').positions.map(p => p.efen.split(' ')[4])`),
         E(`buildPositions({startFen: '${START} +1+0', moves: [{san: 'e4'}]}, '3check').positions.map(p => p.efen.split(' ')[4])`)],
        [['3+3', '3+3', '3+3', '3+3', '3+3', '2+3', '2+3', '1+3', '1+3'], ['2+3', '2+3']]);
    eq('G4: buildPositions keeps crazyhouse pockets: captures fill them, drops spend them',
        E(`buildPositions({moves: ['e4','d5','exd5','Qxd5','Nc3','Qd8','P@e4','e5'].map(san => ({san}))}, 'crazyhouse').positions.map(p => p.efen.split(' ')[0].replace(/.*\\//, ''))`),
        ['RNBQKBNR[]', 'RNBQKBNR[]', 'RNBQKBNR[]', 'RNBQKBNR[P]', 'RNBQKBNR[Pp]', 'R1BQKBNR[Pp]', 'R1BQKBNR[Pp]', 'R1BQKBNR[p]', 'R1BQKBNR[p]']);
    eq('G4: buildPositions marks a promoted piece and pockets a pawn when it is captured',
        [E(`buildPositions({startFen: 'k7/1P6/8/8/8/8/8/K7[Qq] w - - 0 1', moves: [{san: 'b8=Q+'}, {san: 'Kxb8'}]}, 'crazyhouse').positions.map(p => p.efen)`),
         E(`buildPositions({startFen: 'k7/8/8/8/8/8/8/KQ~6[] w - - 0 1', moves: [{san: 'Qb7+'}, {san: 'Kxb7'}]}, 'crazyhouse').positions.map(p => p.efen)`)],
        [['k7/1P6/8/8/8/8/8/K7[Qq] w - - 0 1', 'kQ~6/8/8/8/8/8/8/K7[Qq] b - - 0 1', '1k6/8/8/8/8/8/8/K7[Qqp] w - - 0 2'],
         ['k7/8/8/8/8/8/8/KQ~6[] w - - 0 1', 'k7/1Q~6/8/8/8/8/8/K7[] b - - 1 1', '8/1k6/8/8/8/8/8/K7[p] w - - 0 2']]);

    const dv = (cfg0, game) => E(`(() => { CFG = ${JSON.stringify(cfg0)}; SYNCS = 0; const s = detectVariantFrom(${JSON.stringify(game)}); return [s, CFG, is4pcGame, SYNCS]; })()`);
    eq('G4: detectVariantFrom switches into and out of 4-player from the Variant tag',
        [dv({rv_variant: 'chess'}, {tags: {Variant: 'Teams'}}), dv({rv_variant: '4pc'}, {tags: {Variant: 'FFA'}}), dv({rv_variant: '4pc'}, {tags: {}})],
        [[' Four-player game - switched Game type to 4-player chess.', {rv_variant: '4pc'}, true, 1], ['', {rv_variant: '4pc'}, true, 0],
         [' Standard PGN - switched Game type back from 4-player chess.', {rv_variant: 'chess'}, false, 1]]);
    eq('G4: detectVariantFrom leaving 4-player still applies the new game\'s own Variant tag',
        dv({rv_variant: '4pc'}, {tags: {Variant: 'Crazyhouse'}}),
        [' Game type set to crazyhouse from the PGN.', {rv_variant: 'variant', rv_variant_which: 'crazyhouse'}, false, 2]);
    eq('G4: detectVariantFrom sets Chess960 from the tag or a 960 start, and back to Chess for a standard start',
        [dv({rv_variant: 'chess'}, {tags: {Variant: 'Chess960'}}), dv({rv_variant: 'chess960'}, {tags: {}}), dv({rv_variant: 'chess960'}, {tags: {}, startFen: S960}),
         dv({rv_variant: 'chess'}, {tags: {}, startFen: S960})],
        [[' Game type set to Chess960 from the PGN.', {rv_variant: 'chess960'}, false, 1], [' Game type set to Chess from the PGN.', {rv_variant: 'chess'}, false, 1],
         ['', {rv_variant: 'chess960'}, false, 0], [' Game type set to Chess960 from the PGN.', {rv_variant: 'chess960'}, false, 1]]);
    eq('G4: detectVariantFrom reminds about non-chess rules in force, and refuses an unknown Variant',
        [dv({rv_variant: 'variant', rv_variant_which: 'atomic'}, {tags: {}}), dv({rv_variant: 'variant', rv_variant_which: 'atomic'}, {tags: {Variant: 'Atomic'}}),
         dv({rv_variant: 'variant', rv_variant_which: 'atomic'}, {tags: {}, rules: 'chess'}), dv({rv_variant: 'chess'}, {tags: {Variant: 'Weird'}}),
         dv({rv_variant: 'chess'}, {tags: {Variant: 'From Position'}}), dv({rv_variant: 'chess'}, null)],
        [[' Reviewing under the atomic rules set above.', {rv_variant: 'variant', rv_variant_which: 'atomic'}, false, 0],
         ['', {rv_variant: 'variant', rv_variant_which: 'atomic'}, false, 0],
         [' Game type set to Chess from the PGN.', {rv_variant: 'chess', rv_variant_which: 'atomic'}, false, 1],
         [' The PGN says Variant "Weird", which this page cannot review.', {rv_variant: 'chess'}, false, 0],
         ['', {rv_variant: 'chess'}, false, 0], ['', {rv_variant: 'chess'}, false, 0]]);

    eq('G4: evalLabel never prints -0.0; scoreText prints +/- pawns and mates by distance or by the mate field',
        E(`[evalLabel(0), evalLabel(-4), evalLabel(-5), evalLabel(-6), evalLabel(149), evalLabel(-151), scoreText(0), scoreText(-34), scoreText(99997), scoreText(-99998), scoreText(5, 0), scoreText(5, -2), scoreText(5, 3)]`),
        ['0.0', '0.0', '0.0', '-0.1', '1.5', '-1.5', '+0.00', '-0.34', '#3', '#-2', '#0', '#-2', '#3']);
    eq('G4: esc escapes the five HTML characters and prints null as empty', E(`esc('<a href="x">&\\'</a>') + '|' + esc(null) + '|' + esc(0)`),
        '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;||0');
    eq('G4: maiaBuckets counts 1st, 2nd-3rd, 4th-5th and further', E(`maiaBuckets([{maiaRank: 1}, {maiaRank: 2}, {maiaRank: 3}, {maiaRank: 4}, {maiaRank: 5}, {maiaRank: 6}, {maiaRank: 99}])`), [1, 2, 2, 2]);
    eq('G4: cpuLevelOf reads the level back from the stored values (strings included), Custom otherwise',
        E(`[cpuLevelOf(k => ({rv_workers: 1, rv_threads: 1, rv_hash: 64})[k], {low: {rv_workers: 1, rv_threads: 1, rv_hash: 64}, normal: {rv_workers: 4, rv_threads: 4, rv_hash: 256}}),
            cpuLevelOf(k => ({rv_workers: '4', rv_threads: '4', rv_hash: '256'})[k], {low: {rv_workers: 1, rv_threads: 1, rv_hash: 64}, normal: {rv_workers: 4, rv_threads: 4, rv_hash: 256}}),
            cpuLevelOf(k => 2, {low: {rv_workers: 1}})]`), ['low', 'normal', '']);
    eq('G4: localPgnDate writes the local day as YYYY.MM.DD', E(`[localPgnDate(new Date(2026, 0, 5, 0, 30)), localPgnDate(new Date(2026, 11, 31, 23, 59))]`), ['2026.01.05', '2026.12.31']);
    eq('G4: ccrLines signs mate 0 by the mover and encodes other mates by distance',
        E(`[ccrLines(null), ccrLines({mateIn: 0}, 'b'), ccrLines({mateIn: 0}, 'w'), ccrLines({mateIn: 3}), ccrLines({mateIn: -2}), ccrLines({cp: 40}), ccrLines({cp: null}), ccrLines({})]`),
        [[], [{cp: -100000, mate: 0, pv: []}], [{cp: 100000, mate: 0, pv: []}], [{cp: 99997, mate: 3, pv: []}], [{cp: -99998, mate: -2, pv: []}], [{cp: 40, mate: null, pv: []}], [], []]);
    eq('G4: eeElo reads the side\'s rating, 1500 when absent or not positive',
        E(`[eeElo({WhiteElo: '1800'}, 'w'), eeElo({BlackElo: '?'}, 'b'), eeElo(null, 'w'), eeElo({WhiteElo: '-5'}, 'w')]`), [1800, 1500, 1500, 1500]);
    eq('G4: countClasses zero-fills every class and counts one side\'s graded moves',
        E(`countClasses([{color: 'w', klass: 'best'}, {color: 'w', klass: 'best'}, {color: 'b', klass: 'blunder'}, {color: 'w', klass: null}], 'w')`),
        {brilliant: 0, great: 0, best: 2, excellent: 0, good: 0, book: 0, forced: 0, tricky: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0});
    eq('G4: strengthUsable skips book and forced moves; strengthModel falls back to Maia 1 without a rating dial',
        E(`[strengthUsable({uci: 'e2e4'}), strengthUsable({uci: 'e2e4', isBook: true}), strengthUsable({uci: 'e2e4', onlyMove: true}), strengthUsable({}), strengthModel('maia3'), strengthModel('leela')]`),
        ['e2e4', false, false, null, 'maia3', 'maia']);
    const st = E(`(() => { const rec = [1,2,3,4].map(i => ({ply: i*2, color: 'w', san: 'x', uci: 'u'+i, prob: {1000: 0.1, 1500: i % 2 ? 0.5 : 0.2, 2000: 0.3},
            top: {1000: {uci: 'a', prob: 0.4}, 1500: {uci: 'u'+i, prob: 0.5}, 2000: {uci: 'b', prob: 0.6}}, rank: {1000: 3, 1500: 1, 2000: i === 1 ? 2 : null}}));
        const o = strengthEstimateOver(rec, [1000, 1500, 2000]); const s = strengthForSide(rec, 'w', [1000, 1500, 2000], {mid: 4, end: 7});
        return {o: [o.best, o.low, o.high, o.n, o.bestMatch, o.curve.map(c => [c.band, +c.ll.toFixed(3), c.hit, c.hit2, c.hit3]), o.top3.map(c => c.band), o.top3in3.map(c => c.band)],
                s: [s.winner, s.rival, s.evidence.map(e => [e.ply, +e.contrib.toFixed(4)]), s.phases], none: strengthForSide(rec, 'b', [1000], {}), empty: strengthEstimateOver([], [1])}; })()`);
    eq('G4: strengthEstimateOver picks the least surprised band, its support interval and the match rankings',
        st.o, [1500, 1500, 2000, 4, 1500, [[1000, -9.21, 0, 0, 4], [1500, -4.605, 4, 4, 4], [2000, -4.816, 0, 1, 1]], [1500, 2000, 1000], [1500, 1000, 2000]]);
    eq('G4: strengthForSide names the rival band and the moves that separated them, and needs three moves a side',
        [st.s, st.none, st.empty], [[1500, 2000, [[2, 0.5108], [6, 0.5108]], {opening: null, middlegame: null, endgame: null}], null, null]);
    eq('G4: renderCcrReview lays out the opening, accuracy, summary and one line per move',
        E(`renderCcrReview({opening: {name: 'Italian', eco: 'C50'}, accuracy: {white: '91.25', black: 80}, ratings: {white: 1500, black: null}, summaryLine: 'Sum',
            moves: [{classification: 4, commentary: 'good'}, {classification: 12, from: 'e7', to: 'e5'}, {classification: 9}]}, '1. e4 e5 2. Qh5')`),
        'Italian (C50)\nAccuracy   White 91.3   Black 80.0\nSum\n\n1. e4     best      good\n1... e5   #12\n2. Qh5    blunder');
    eq('G4: buildCcrReport maps their classes, keeps no cp loss and puts each score on the position after the move',
        E(`(() => { const rep = buildCcrReport({moves: [{classification: 1}, {classification: 9, commentary: 'ugh', cp: 300}, {classification: 99, mateIn: 1}], accuracy: {white: '88.5', black: 70}, opening: {name: 'KP'}}, '1. e4 e5 2. Qh5');
            return [rep.moves.map(m => [m.uci, m.klass, m.commentary, m.cpLoss]), rep.positions.map(p => p.lines), rep.counts.w.book, rep.counts.b.blunder, rep.counts.w.good, rep.accuracy, rep.indicators.b, rep.book, rep.game.result, rep.ccr]; })()`),
        [[['e2e4', 'book', '', null], ['e7e5', 'blunder', 'ugh', null], ['d1h5', 'good', '', null]], [[], [], [{cp: 300, mate: null, pv: []}], [{cp: 99999, mate: 1, pv: []}]],
         1, 1, 1, {w: 88.5, b: 70}, {moves: 1, acpl: null, top1: null, secMedian: null}, {plies: 0, name: 'KP'}, '*', true]);
    ok('G4: buildCcrReport returns null for text with no game', E(`buildCcrReport({moves: []}, 'no pgn')`) === null);
    eq('CCR-START: the start position carries no score; move 1\'s score lands on the position after move 1',
        E(`(() => { const rep = buildCcrReport({moves: [{classification: 1, cp: 150}, {classification: 1, cp: 40}]}, '1. e4 e5');
            return rep.positions.map(p => p.lines.map(l => l.cp)); })()`), [[], [150], [40]]);
    eq('G4: buildCcrGame encodes squares 1-64, clocks in ms, castles as their rook pair and the PGN metadata',
        E(`(() => { const g = buildCcrGame('[White "W"]\\n[Black "B"]\\n[WhiteElo "1500"]\\n[Result "0-1"]\\n[TimeControl "180+2"]\\n[Link "https://www.chess.com/game/live/12345"]\\n\\n1. e4 {[%clk 0:02:59.5]} e5 2. Nf3 Nc6 3. Bc4 Nf6 4. O-O d5 5. exd5 Nxd5 6. d4 exd4 7. Re1+ Be7 8. Nxd4 O-O 0-1');
            return [g.moves.slice(0, 2), g.moves[6], g.moves[15], g.white, g.black, g.tcMs, g.gameId, g.winner, g.tier, g.strength, g.coach, g.reqUuid]; })()`),
        [[{from: 13, to: 29, clockMs: 179500}, {from: 53, to: 37, clockMs: 0}], {from: 5, to: 7, clockMs: 0, castle: {rookFrom: 8, rookTo: 6}},
         {from: 61, to: 63, clockMs: 0, castle: {rookFrom: 64, rookTo: 62}}, {elo: 1500, name: 'W'}, {elo: 0, name: 'B'}, 180000, 12345, 2, 2, 10, 'Botez_coach', 'U']);
    eq('G4: buildCcrGame reports a bad FEN, an illegal move and an empty box as errors, and encodes an underpromotion',
        [E(`buildCcrGame('[FEN "8/8/8/8/8/8/8/8"]\\n\\n1. e4')`), E(`buildCcrGame('1. e4 e4')`), E(`buildCcrGame('')`), E(`buildCcrGame('1. h4 g5 2. hxg5 h6 3. gxh6 a6 4. h7 a5 5. hxg8=N').moves.pop()`)],
        [{error: 'could not read the start position ([FEN] tag) - is it a full FEN?'}, {error: 'could not replay "e4" - is this legal, standard chess?'},
         {error: 'no game in that text'}, {from: 56, to: 63, clockMs: 0, promo: 1}]);
    eq('G4: applyEeVerdict replaces classes, per-move accuracy, counts, CAPS and the book name with theirs',
        E(`(() => { const b = {moves: [{klass: 'good', color: 'w'}, {klass: 'good', color: 'b'}, {klass: 'best', color: 'w'}], book: {name: 'x', plies: 2}};
            applyEeVerdict(b, {positions: [{}, {classificationName: 'greatFind', caps2: 90, playedMove: {speech: {impersonal: 'imp'}}}, {classificationName: 'zzz'}],
                CAPS: {white: {all: 91}}, book: {name: 'Ruy'}, gameSummary: 'S', whiteElo: 1, blackElo: 2, reportCard: {white: {effectiveElo: 1700}}});
            return [b.moves, b.book, b.accuracy, b.counts.w.great, b.counts.w.good, b.ee]; })()`),
        [[{klass: 'great', color: 'w', acc: 90, commentary: 'imp'}, {klass: 'good', color: 'b'}, {klass: 'good', color: 'w'}], {name: 'Ruy', plies: 2}, {w: 91, b: null}, 1, 1,
         {version: '9.9.9', summary: 'S', elo: {w: 1, b: 2}, effectiveElo: {w: 1700, b: null}}]);
    eq('G4: applyEeProse takes only their sentences and counts where their grade differs',
        E(`(() => { const b = {moves: [{klass: 'good', color: 'w'}, {klass: 'blunder', color: 'b'}, {klass: null, color: 'w'}]};
            applyEeProse(b, {positions: [{}, {classificationName: 'best', playedMove: {speech: {personal: 'p', impersonal: 'i'}}}, {classificationName: 'blunder', playedMove: {speech: {}}}, {classificationName: 'mistake'}]}); return b; })()`),
        {moves: [{klass: 'good', color: 'w', commentary: 'p', classAlt: 'best'}, {klass: 'blunder', color: 'b'}, {klass: null, color: 'w'}],
         prose: {version: '9.9.9', summary: '', got: 1, disagreed: 1, of: 3}});
}
// ---- G6: engines.js, the pure parts of the drivers ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const warned = [];
    const c = vm.createContext({console: {log() {}, warn: (m) => warned.push(m)}, navigator: {hardwareConcurrency: 8}, chrome: {runtime: {}}});
    c.self = c; c.window = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
    const E = c.MephistoEngines, Core = c.MephistoReviewCore;
    const steps2 = E.ratingSteps('maia2'), steps3 = E.ratingSteps('maia3');
    ok('G6: engines: Maia-2 offers its eleven buckets 1000-2000, Maia-3 (and anything else) 600-2600 in 100s',
       steps2.length === 11 && steps2[0] === '1000' && steps2[10] === '2000' && steps3.length === 21 && steps3[0] === '600' && steps3[20] === '2600'
       && JSON.stringify(E.ratingSteps('maia')) === JSON.stringify(steps3));
    ok('G6: engines: ratingFor rounds to 100, clamps to the net\'s range, and puts junk in the middle',
       JSON.stringify([E.ratingFor('maia2', 2600), E.ratingFor('maia2', 640), E.ratingFor('maia3', 1449), E.ratingFor('maia3', 1450),
                       E.ratingFor('maia3', 'x'), E.ratingFor('maia2', NaN), E.ratingFor('maia3', '1720')])
       === JSON.stringify(['2000', '1000', '1400', '1500', '1600', '1500', '1700']));
    ok('G6: engines: humanLabel names the four nets and passes anything else through',
       E.humanLabel('maia') === 'Maia 1' && E.humanLabel('maia2') === 'Maia 2' && E.humanLabel('elite-leela') === 'Elite Leela'
       && E.humanLabel('x') === 'x' && E.humanLabel(undefined) === '' && E.takesRating('maia3') && !E.takesRating('maia'));
    const re = [1, 2, 4, 8, 12, 18, 64, 'x'].map(n => { const r = E.reviewEngines(n); return `${r.normal}/${r.high}`; });
    ok('G6: engines: reviewEngines: Normal is a quarter of the cores within 2-4, High half the cores (3 from 4 up) within Normal-8',
       JSON.stringify(re) === JSON.stringify(['2/2', '2/2', '2/3', '2/4', '3/6', '4/8', '4/8', '2/3']), re);
    const W = (opts, name = 'stockfish-18-nnue') => new E.WasmEngine(name, opts, 'g6');
    const d = W({limitKind: 'depth', limitValue: 18}), t = W({limitKind: 'time', limitValue: 500}), t2 = W({limitKind: 'time', limitValue: 2000});
    const inf = W({limitKind: 'time', limitValue: E.LIMIT_INFINITE}), maia = W({limitKind: 'depth', limitValue: 18}, 'maia3');
    ok('G6: engines: WasmEngine.goCommand: depth, movetime, infinite at the sentinel, bare go for a one-pass net',
       d.goCommand() === 'go depth 18' && t.goCommand() === 'go movetime 500' && inf.goCommand() === 'go infinite' && maia.goCommand() === 'go');
    ok('G6: engines: WasmEngine.searchTimeout: 180 s for depth, 20x the movetime with a 30 s floor, none for infinite',
       d.searchTimeout() === 180000 && t.searchTimeout() === 30000 && t2.searchTimeout() === 40000 && inf.searchTimeout() === Infinity);
    ok('G6: engines: the client id is the slot name plus the page tag, "review" by default; one-pass nets are recognised by name',
       /^g6@[a-z0-9]+$/.test(d.clientId) && /^review@/.test(new E.WasmEngine('x', {}).clientId)
       && ['maia', 'maia2', 'maia3', 'elite-leela'].every(n => W({}, n).isMaia()) && !d.isMaia());
    const acc = {slots: new Map(), depth: 0, nodes: 0};
    const took = [d.absorb(acc, 'info depth 10 seldepth 12 multipv 1 score cp 30 nodes 1000 pv e2e4 e7e5'),
                  d.absorb(acc, 'info depth 9 multipv 1 score cp 99 nodes 50 pv d2d4'),
                  d.absorb(acc, 'info depth 11 multipv 1 score cp 40 lowerbound nodes 2000 pv e2e4'),
                  d.absorb(acc, 'info depth 10 multipv 2 score mate -3 nodes 1500 pv g1f3'),
                  d.absorb(acc, 'bestmove e2e4')];
    ok('G6: engines: absorb keeps the deepest line per slot, skips bound lines and non-info lines, tracks max depth and nodes',
       JSON.stringify(took) === '[true,true,false,true,false]' && acc.slots.get(1).depth === 10 && acc.depth === 10 && acc.nodes === 1500, [took, acc.depth, acc.nodes]);
    const res = d.toResult(acc.slots, 'b', acc.depth, acc.nodes);
    ok('G6: engines: toResult orders by multipv and stores white-relative cp, mate, pv and depth',
       res.lines.length === 2 && res.lines[0].cp === -30 && res.lines[0].mate === null && res.lines[0].pv.join() === 'e2e4,e7e5'
       && res.lines[1].mate === -3 && res.lines[1].cp === Core.toWhiteCp(undefined, -3, 'b') && res.depth === 10 && res.nodes === 1500, res.lines);
    const acc2 = {slots: new Map(), depth: 0, nodes: 0};   // the second line is heard first, then both deepen
    for (const l of ['depth 10 multipv 2 score cp 5 pv d2d4', 'depth 10 multipv 1 score cp 30 pv e2e4', 'depth 11 multipv 1 score cp 41 pv c2c4', 'depth 11 multipv 2 score cp 9 pv e2e4'])
        d.absorb(acc2, 'info ' + l);
    ok('G6: engines: a deeper line replaces the slot\'s older one, and the lines come out best first whatever order they were heard in',
       JSON.stringify(d.toResult(acc2.slots, 'w', 11, 0).lines.map(l => [l.pv[0], l.cp, l.depth])) === '[["c2c4",41,11],["e2e4",9,11]]', d.toResult(acc2.slots, 'w', 11, 0).lines);
    const N = new E.NativeEngine('sf-native', {});
    const l1 = N.toLine({mate: 3, pv: ['e2e4'], depth: 5}, 'w'), l2 = N.toLine({mate: -2, pv: ['a2a3']}, 'w'),
          l3 = N.toLine({score: 25, wdl: [100, 200, 700], pv: ['d2d4'], depth: 9}, 'b'), l4 = N.toLine({pv: []}, 'w');
    ok('G6: engines: NativeEngine.toLine: mate scores at MATE_CP minus the distance, wdl folded to side to move, missing fields default',
       l1.cp === Core.MATE_CP - 3 && l2.cp === -(Core.MATE_CP - 2) && l2.depth === 0 && l3.cp === 25 && l3.wdl.join() === '700,200,100'
       && l4.cp === 0 && l4.wdl === null && l4.mate === null && N.toLine({wdl: [1, 2, 3]}, 'w').wdl.join() === '1,2,3');
    // the request of one position: a dropped depth sends every position to the ten-minute cap
    c.setTimeout = () => 0;   // the request's backstop, not wanted here
    const wire = (opts) => {
        const e = new E.NativeEngine('sf-native', opts), sent = [];
        e.port = {postMessage: (m) => sent.push(m), disconnect() {}};
        e.analyse('8/8/8/8/8/8/8/K6k w - - 0 1', 'w').catch(() => {});
        e.dispose();
        return sent.map(m => [m.cmd, m.depth ?? null, m.time]);
    };
    ok('G6: engines: a native search at a depth budget is asked for that depth, with the ten minutes only as a cap; a time budget sends its time',
       JSON.stringify([wire({limitKind: 'depth', limitValue: 14}), wire({limitKind: 'time', limitValue: 700})])
       === JSON.stringify([[['analyse', 14, E.NATIVE_DEPTH_CAP_MS]], [['analyse', null, 700]]]), wire({limitKind: 'depth', limitValue: 14}));
    const fb = E.makeEngine('no-such-engine', {}), nat = E.makeEngine('sf-native', {}), hum = E.makeEngine('maia2', {});
    ok('G6: engines: makeEngine: an unknown id falls back to Stockfish 19 Small (with a warning), a native id is a NativeEngine, a human net a WasmEngine',
       fb instanceof E.WasmEngine && fb.name === 'stockfish-19-small-nnue' && warned.length === 1 && nat instanceof E.NativeEngine
       && hum instanceof E.WasmEngine && hum.name === 'maia2', [fb.name, warned]);
}
// ---- REVIEW-ACC: game accuracy matches lichess on lichess's own evals (lila's window, ceiling, stdev) ----
// Three analysed lichess games, evals as lichess served them (one per position after each move, a mate as #n),
// with lichess's own accuracy. The old centred window read 8.4 points high on xBWsawNP; lila's reads within 0.5.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console}; c.self = c; vm.createContext(c);
    for (const f of ['/lib/chess.js', '/src/scripts/classify-core.js', '/src/options/pages/review/review-core.js']) vm.runInContext(fs.readFileSync(ROOT + f, 'utf8'), c);
    const C = c.MephistoReviewCore, MATE = 100000;
    const GAMES = [
        {id: "ZlkPN7gH", li: [71, 90], ev: "18 32 20 30 27 27 21 38 21 29 13 47 8 50 53 56 43 63 20 24 23 25 0 1 0 0 0 0 0 0 -4 0 0 142 47 244 171 167 172 159 156 139 -14 -1 0 1 0 11 -1 0 0 -1 -4 22 #-1 #0"},
        {id: "AfOSXTLe", li: [87, 81], ev: "18 31 24 24 33 32 32 40 -13 -6 -50 -31 -72 -37 -118 -85 -116 -34 -88 -9 -31 0 0 -8 -132 -115 -142 17 15 15 15 27 10 14 4 8 6 39 -652 -661 -685 -630 -629 -634 -637 -637 -638 -648 -639 -641 -681 -696 -881 -819 -814 -801 -792 -747 -720 -700 -679 -685 -694 -679 -732 -697 -728 -720 -791 -781 -888 -871 -853 -611 -745 -708 -768 -736 -716 -549 -540 -533 -520 -506 -586 -569 -576 -553 -563 -533 -553 -479 -451 -535 -531 -496 -503 -491 -501 -470 -497 -491 -453 0 0 736 695 969"},
        {id: "xBWsawNP", li: [39, 74], ev: "15 27 0 0 -2 9 -1 21 -23 17 0 -14 -3 -2 -5 429 399 580 570 548 541 614 607 583 607 587 568 568 -856 -845"},
    ];
    const got = [];
    for (const g of GAMES) {
        const cp = g.ev.split(' ').map(x => x[0] === '#' ? (+x.slice(1) > 0 ? MATE - Math.abs(+x.slice(1)) : -(MATE - Math.abs(+x.slice(1)))) : +x);
        const all = [15, ...cp], moves = [];   // lila starts every game from Cp.initial = 15
        for (let i = 0; i < cp.length; i++) {
            const color = i % 2 ? 'b' : 'w', s = color === 'w' ? 1 : -1;
            const m = {ply: i, color, evalBefore: all[i] * s, evalAfter: all[i + 1] * s};
            m.winBefore = C.winPercent(m.evalBefore); m.winAfter = C.winPercent(m.evalAfter); m.acc = C.moveAccuracy(m.winBefore, m.winAfter);
            moves.push(m);
        }
        for (const [k, col] of [[0, 'w'], [1, 'b']]) got.push([g.id, col, +C.accuracyFor(moves, col).toFixed(2), g.li[k]]);
    }
    ok('REVIEW-ACC: all six player accuracies land within 0.6 of lichess (lichess rounds to a whole number)',
       got.every(([, , ours, li]) => Math.abs(ours - li) <= 0.6), got);
}
// ---- REVIEW-FAIRPLAY: repetition shuffles and decided positions are not counted as real choices ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const c = vm.createContext({console}); c.self = c;
    for (const f of ['/lib/chess.js', '/src/scripts/classify-core.js', '/src/options/pages/review/review-core.js']) vm.runInContext(fs.readFileSync(ROOT + f, 'utf8'), c);
    vm.runInContext('const Core = self.MephistoReviewCore; const RV_FAIRY_ONLY = [];\n'
        + ['buildPositions', 'tryMove', 'fillThinkTime'].map(n => declSrc(rj, n)).join('\n'), c);
    // knights out and back twice: the second trip's four moves return to positions already seen
    const rep = vm.runInContext(`buildPositions(Core.parsePgn('1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8 *')[0]).moves.map(m => m.isRepeat)`, c);
    ok('REVIEW-FAIRPLAY: a move back to a position already on the board is flagged, the first trip is not',
       JSON.stringify(rep) === JSON.stringify([false, false, false, true, true, true, true, true]), rep);
    // 20 real white choices, half the engine's first; then 10 repetition moves and 10 moves at 95%, all first choice
    const moves = [];
    for (let k = 0; k < 40; k++) {
        moves.push({color: 'w', ply: 2 * k, best: 'x', rank: (k < 20 ? k % 2 === 0 : true) ? 1 : 2, winBefore: k >= 30 ? 95 : 55,
                    isRepeat: k >= 20 && k < 30, isBook: false, onlyMove: false, isRecapture: false, acc: 90, cpLoss: 10});
        moves.push({color: 'b', ply: 2 * k + 1});
    }
    const ind = c.MephistoReviewCore.indicators(moves, 'w', 3, null, {});
    ok('REVIEW-FAIRPLAY: the match rate over real choices leaves out the shuffles and the decided moves',
       ind.realN === 20 && ind.realTop1 === 0.5 && ind.streak === 1, [ind.realN, ind.realTop1, ind.streak]);
}
// ---- REVIEW-HUMANNAME: the human card and the strength note name the model that actually ran ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(['MAIA_RATING_KINDS', 'takesRating', 'HUMAN_LABELS', 'humanLabel', 'reviewEngines', 'REVIEW_NORMAL'].map(n => declSrc(ej, n)).join('\n')
        + '\n' + ['strengthModel', 'humanJudgedBy'].map(n => declSrc(rj, n)).join('\n'), c);
    const say = (k, b) => vm.runInContext(`humanJudgedBy(${JSON.stringify(k)}, ${JSON.stringify(b)})`, c);
    ok('REVIEW-HUMANNAME: Maia 3 and Maia 1 are named with their rating, Elite Leela without one',
       say('maia3', '1700').startsWith('Judged against Maia 3 at 1700.') && say('maia', '1500').startsWith('Judged against Maia 1 at 1500.')
       && say('elite-leela', '1500').startsWith('Judged against Elite Leela. ') && /human games it learned from\.$/.test(say('elite-leela', '1500')),
       [say('maia3', '1700'), say('elite-leela', '1500')]);
    ok('REVIEW-HUMANNAME: a strength sweep for a model without a dial is reported as Maia 1, the one that ran',
       vm.runInContext(`[strengthModel('elite-leela'), strengthModel('maia'), strengthModel('maia3'), strengthModel('maia2')].join()`, c) === 'maia,maia,maia3,maia2'
       && /return \{kind: strengthModel\(kind\), asked: kind,/.test(rj) && /has no rating dial, so this estimate uses/.test(rj));
}
// ---- REVIEW-PROGRESS: the bar never goes back when the strength sweep starts ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    // the REAL runReview + strengthKind: 9 positions, 8 moves, a human model, a 3-band sweep over the 6 moves left after forced ones
    const fracs = [];
    const c = vm.createContext({console, Promise, Error, Object, Math, String, cancel: false, note() {},
        cfg: (k) => ({rv_human: 'maia3', rv_strength: true, rv_book: false}[k]),
        buildPositions: () => ({positions: Array.from({length: 9}, (_, i) => ({fen: i < 2 ? 'forced' : 'x', turn: 'w'})), moves: Array.from({length: 8}, (_, i) => ({uci: 'a', ply: i}))}),
        fillThinkTime() {}, incrementFromTimeControl: () => 0, lookupOpening: async () => ({name: null, plies: 0}),
        assemble: () => ({}), strengthBands: () => [1100, 1500, 1900],
        // the first two moves are forced: the one legal move the estimate counts as strengthPass will
        Chess: class { constructor(v, fen) { this.fen = fen; } moves() { return this.fen === 'forced' ? ['a'] : ['a', 'b']; } },
        strengthPass: async (p, m, prog) => { prog.plan(3 * 6); for (let k = 0; k < 18; k++) prog.tick('sweep'); return null; }});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    c.Core = {onlyLegalMove: c.MephistoClassify.onlyLegalMove};
    vm.runInContext(fn('STRENGTH_MIN_MOVES') + fn('strengthKind') + fn('tr') + fn('runReview'), c);
    const e = {analyse: async () => ({lines: [], depth: 1})};
    const h = {analyse: async () => ({lines: []})};
    await c.runReview({tags: {}}, {opts: {variant: 'chess'}, engines: [e], human: h}, (f) => fracs.push(f));
    const back = fracs.findIndex((f, i) => i > 0 && f < fracs[i - 1] - 1e-9);
    ok('REVIEW-PROGRESS: engine, human model and sweep climb to 100% without a step back', back < 0 && Math.abs(fracs[fracs.length - 1] - 1) < 1e-9,
       fracs.map(f => +f.toFixed(3)));
})().catch(e => { fails++; console.log('FAIL REVIEW-PROGRESS threw: ' + (e && e.stack || e)); });
// ---- REVIEW-WORKERS: the review never starts more engines than the Threads setting ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const startRigSrc = declSrc(rj, 'tr') + '\n' + declSrc(rj, 'startRig') + '\n';
    const rig = async (store, override) => {
        const made = [];
        const c = vm.createContext({Math, String, cfg: (k) => store[k], note() {}, ENGINES: [], RV_FAIRY_ONLY: [], RV_FAIRY_ENGINE: 'f',
            rvChessVariant: () => 'chess', variantLabel: String, takesRating: () => false, ratingFor: String,
            makeEngine: (id, o) => { made.push(o.threads); return {start: async () => {}, dispose() {}}; }});
        vm.runInContext('var activeEngine = null, activeEngines = [];' + startRigSrc, c);
        await c.startRig(override);
        return made;
    };
    const base = {rv_limit_kind: 'depth', rv_limit_value: 10, rv_multipv: 3, rv_hash: 64, rv_human: ''};
    const two = await rig({...base, rv_workers: 4, rv_threads: 2});
    const eight = await rig({...base, rv_workers: 4, rv_threads: 8});
    const ee = await rig({...base, rv_workers: 4, rv_threads: 2}, {depth: 10, multipv: 2, threads: 1, engineId: 'x'});
    ok('REVIEW-WORKERS: 4 workers on 2 threads start 2 engines of 1 thread; on 8 threads 4 of 2; the classifier lane is capped the same',
       JSON.stringify([two, eight, ee]) === JSON.stringify([[1, 1], [2, 2, 2, 2], [1, 1]]), [two, eight, ee]);
})().catch(e => { fails++; console.log('FAIL REVIEW-WORKERS threw: ' + (e && e.stack || e)); });
// ---- REVIEW-COSMETIC: the eval label never reads -0.0, and an unknown chess.com user is named ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const c = vm.createContext({Math, Promise, Error, String, AbortSignal});
    vm.runInContext(fn('evalLabel') + fn('fetchChesscom'), c);
    const labels = [-4, -5, 0, 4, 37, -37, -250].map(x => c.evalLabel(x));
    ok('REVIEW-COSMETIC: -4, -5 and 0 read 0.0, other scores keep their sign', JSON.stringify(labels) === JSON.stringify(['0.0', '0.0', '0.0', '0.0', '0.4', '-0.4', '-2.5']), labels);
    c.fetch = async () => ({ok: false, status: 404});
    let msg = ''; try { await c.fetchChesscom('no_such_user_x'); } catch (e) { msg = e.message; }
    ok('REVIEW-COSMETIC: a chess.com 404 says there is no such player', msg === 'No chess.com player called "no_such_user_x".', msg);
})().catch(e => { fails++; console.log('FAIL REVIEW-COSMETIC threw: ' + (e && e.stack || e)); });
// ---- REVIEW-LINES: Lines has a floor of 2, because Great is measured against the second line ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const startRigSrc = declSrc(rj, 'tr') + '\n' + declSrc(rj, 'startRig') + '\n';
    const pv = async (store, override) => {
        let got = null;
        const c = vm.createContext({Math, String, cfg: (k) => store[k], note() {}, ENGINES: [], RV_FAIRY_ONLY: [], RV_FAIRY_ENGINE: 'f',
            rvChessVariant: () => 'chess', variantLabel: String, takesRating: () => false, ratingFor: String,
            makeEngine: (id, o) => { got = o.multipv; return {start: async () => {}, dispose() {}}; }});
        vm.runInContext('var activeEngine = null, activeEngines = [];' + startRigSrc, c);
        await c.startRig(override);
        return got;
    };
    const base = {rv_limit_kind: 'depth', rv_limit_value: 10, rv_hash: 64, rv_human: '', rv_workers: 1, rv_threads: 1};
    const got = [await pv({...base, rv_multipv: 1}), await pv({...base, rv_multipv: 5}), await pv({...base, rv_multipv: ''})];
    ok('REVIEW-LINES: a stored Lines of 1 searches 2 lines, 5 stays 5, an empty value searches 2', JSON.stringify(got) === '[2,5,2]', got);
    ok('REVIEW-LINES: the box cannot go under 2, and a stored 1 is raised before the box is filled',
       /id="rv_multipv" type="number" min="2" max="10"/.test(html)
       && /if \(\+cfg\('rv_multipv'\) < 2\) setCfg\('rv_multipv', 2\);\n\s*bindNumber\('rv_multipv', 'rv_multipv'\);/.test(rj));
})().catch(e => { fails++; console.log('FAIL REVIEW-LINES threw: ' + (e && e.stack || e)); });
// ---- REVIEW-ADV: a fresh page shows mode, preset, coach and Run; the rest sits in Advanced ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const a0 = html.indexOf('<div class="set-adv-body" id="review_adv" hidden>'), a1 = html.indexOf('<div class="rv-mode" data-mode="own local">');
    const inAdv = (id) => { const i = html.indexOf(`id="${id}"`); return i > a0 && i < a1; };
    const adv = ['rv_variant_row', 'rv_engine', 'rv_limit_kind', 'rv_multipv', 'rv_cpu', 'rv_human', 'rv_human_report', 'rv_strength', 'rv_book'];
    const main = ['rv_mode', 'rv_depth_preset', 'rv_explain', 'rv_run'];
    ok('REVIEW-ADV: engine, budget, lines, CPU use, human model, its report, strength, book and game type sit in Advanced',
       a0 > 0 && adv.every(inAdv), adv.filter(id => !inAdv(id)));
    ok('REVIEW-ADV: mode, preset, coach and Run stay on the page', main.every(id => html.includes(`id="${id}"`) && !inAdv(id)), main.filter(inAdv));
    ok('REVIEW-ADV: the block is the Settings pages\' own, wired by their code', /<div class="set-adv" data-adv="review">/.test(html)
       && /import \{SettingsPage\} from "\.\.\/\.\.\/util\/SettingsPage\.js";/.test(rj) && /SettingsPage\.prototype\.wireAdvanced\.call\(null\);/.test(rj));
    // the real rvModeSync moves the Game type row: Advanced on Chess, on the page for any other type
    const mk = (id) => ({id, kids: [], parentElement: null, classList: {toggle() {}, add() {}}, firstChild: null,
        insertBefore(el) { if (el.parentElement) el.parentElement.kids = el.parentElement.kids.filter(k => k !== el); this.kids.unshift(el); el.parentElement = this; }});
    const els = {rv_variant_row: mk('row'), review_adv: mk('adv'), rv_variant_slot: mk('slot')};
    els.review_adv.insertBefore(els.rv_variant_row);
    const store = {rv_variant: 'chess960', rv_mode: 'own', rv_engine: 'x'};
    const c = vm.createContext({String, cfg: (k) => store[k], setCfg() {}, $: (id) => els[id] || null, document: {querySelectorAll: () => []},
        RV_FAIRY_ONLY: [], RV_FAIRY_ENGINE: 'f', rvChessVariant: () => 'chess', syncBudgetFor4pc() {}});
    vm.runInContext(declSrc(rj, 'rvModeSync') + '\nrvModeSync();\n', c);
    const on960 = els.rv_variant_row.parentElement.id;
    store.rv_variant = 'chess'; vm.runInContext('rvModeSync()', c);
    ok('REVIEW-ADV: Chess960 puts the Game type row on the page, back on Chess it returns to Advanced',
       on960 === 'slot' && els.rv_variant_row.parentElement.id === 'adv', [on960, els.rv_variant_row.parentElement.id]);
}
// ---- REVIEW-CCRTIER: the online review always asks for Standard; the tier select that did nothing is gone ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const tierSrc = ['CCR_TIER', 'CCR_TIER_SENT'].map(n => declSrc(rj, n)).join('\n');
    const sent = vm.runInContext(tierSrc + '\nCCR_TIER[CCR_TIER_SENT]', vm.createContext({}));
    ok('REVIEW-CCRTIER: the request carries Standard, ordinal 2', sent === 2 && /tier: CCR_TIER\[CCR_TIER_SENT\],/.test(rj), sent);
    ok('REVIEW-CCRTIER: no tier select on the page and none read', !/rv_ccr_strength/.test(html) && !/rv_ccr_strength/.test(rj));
}
// ---- REVIEW-RUNALL: a batch is a button press, never a stored toggle ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const cls = (on) => { const s = new Set(on ? ['hidden'] : []); return {toggle: (k, v) => (v ? s.add(k) : s.delete(k)), contains: (k) => s.has(k)}; };
    const els = {rv_run_all: {classList: cls(true)}, rv_run: {classList: cls(false)}};
    const c = vm.createContext({$: (id) => els[id]});
    vm.runInContext('var games = [];' + fn('syncRunAll'), c);
    const look = (n, runHidden) => { vm.runInContext(`games = new Array(${n}).fill({})`, c); els.rv_run.classList.toggle('hidden', runHidden);
                                     vm.runInContext('syncRunAll()', c); return els.rv_run_all.classList.contains('hidden'); };
    const got = [look(1, false), look(3, false), look(3, true)];
    ok('REVIEW-RUNALL: Analyse all games shows for 3 games beside a shown Analyse game, not for 1, not where Analyse game is hidden',
       JSON.stringify(got) === '[true,false,true]', got);
    ok('REVIEW-RUNALL: Analyse game runs one game (the click event is not the flag), the new button runs all',
       /\$\('rv_run'\)\.addEventListener\('click', \(\) => \{ if \(games\.length\) endRetry\(false\); onRun\(\); \}\);/.test(rj) && /\$\('rv_run_all'\)\?\.addEventListener\('click', \(\) => \{ if \(games\.length\) endRetry\(false\); onRun\(true\); \}\);/.test(rj)
       && /const batch = all === true && games\.length > 1;/.test(rj));
    ok('REVIEW-RUNALL: the stored rv_batch toggle is gone from the page, the defaults and the run',
       !/id="rv_batch"/.test(html) && !/rv_batch:/.test(ej) && !/cfg\('rv_batch'\)/.test(rj) && /id="rv_run_all" class="set-btn hidden"/.test(html));
}
// ---- REVIEW-CPU: one CPU use control writes engines, threads and memory together ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const store = {}, handlers = [];
    const opts = ['low', 'normal', 'high', ''].map(value => ({value, hidden: value === ''}));
    const sel = {value: '', options: opts, addEventListener: (ev, f) => handlers.push(f)};
    let warned = null;
    const reviewEnginesSrc = declSrc(ej, 'reviewEngines') + '\n';
    const c = vm.createContext({Object, Math, navigator: {hardwareConcurrency: 10}, $: (id) => id === 'rv_cpu' ? sel : {},
        cfg: (k) => k in store ? store[k] : {rv_workers: 2, rv_threads: 2, rv_hash: 256}[k], setCfg: (k, v) => { store[k] = v; },
        tr: (k, d, v) => d.replace('{n}', v.n), refreshLimitWarnings: (el, t, h) => { warned = [t, h]; }});
    vm.runInContext(reviewEnginesSrc + fn('cpuLevels') + fn('cpuLevelOf') + fn('wireCpuUse'), c);
    vm.runInContext('wireCpuUse()', c);
    const fresh = [sel.value, opts[3].hidden];
    sel.value = 'high'; handlers[0]();
    const high = [store.rv_workers, store.rv_threads, store.rv_hash, sel.value];
    sel.value = 'low'; handlers[0]();
    const low = [store.rv_workers, store.rv_threads, store.rv_hash, sel.value];
    ok('REVIEW-CPU: the fresh defaults read Normal with Custom unlisted', JSON.stringify(fresh) === '["normal",true]', fresh);
    ok('REVIEW-CPU: High on 10 cores writes 5 engines of one thread each, Low writes 1 engine and 64 MB',
       JSON.stringify([high, low]) === JSON.stringify([[5, 5, 256, 'high'], [1, 1, 64, 'low']]), [high, low]);
    ok('REVIEW-CPU: the Normal and High labels name this machine\'s engine counts',
       opts[1].textContent === 'Normal - 2 engines' && opts[2].textContent === 'High - 5 engines', [opts[1].textContent, opts[2].textContent]);
    store.rv_threads = 8; vm.runInContext('wireCpuUse()', c);
    ok('REVIEW-CPU: a hand-set value from an older version reads Custom, listed, and is checked against the machine',
       sel.value === '' && opts[3].hidden === false && warned[0] === 8, [sel.value, opts[3].hidden, warned]);
    const two = vm.runInContext('cpuLevels(2)', c), four = vm.runInContext('cpuLevels(4)', c);
    ok('REVIEW-CPU: High leaves a core free and never goes under Normal (2 cores: 2, 4 cores: 3)',
       two.high.rv_workers === 2 && four.high.rv_workers === 3, [two.high, four.high]);
    // Normal = a quarter of the cores (2..4), High = half (3 from 4 cores, at most 8): measured on 18 cores
    const counts = [2, 4, 8, 12, 16, 18, 64].map(n => { const r = vm.runInContext(`reviewEngines(${n})`, c); return [n, r.normal, r.high]; });
    ok('REVIEW-CPU: Normal and High scale with the cores (2..4 and up to 8)',
       JSON.stringify(counts) === JSON.stringify([[2, 2, 2], [4, 2, 3], [8, 2, 4], [12, 3, 6], [16, 4, 8], [18, 4, 8], [64, 4, 8]]), counts);
    ok('REVIEW-CPU: the stored defaults are the Normal level',
       /rv_threads: REVIEW_NORMAL,\n\s*rv_workers: REVIEW_NORMAL,\n\s*rv_hash: 256,/.test(ej) && /const REVIEW_NORMAL = reviewEngines\(/.test(ej)
       && /normal: \{rv_workers: normal, rv_threads: normal, rv_hash: 256\}/.test(rj));
    ok('REVIEW-CPU: the pool cap is High\'s ceiling of 8', /const wantWorkers = Math\.max\(1, Math\.min\(8, override/.test(rj));
    ok('REVIEW-CPU: the three boxes are gone from the page', !/id="rv_(workers|threads|hash)"/.test(html) && /id="rv_cpu"/.test(html));
}
// ---- REVIEW-KEYS: key moments, the turning point and the mistake stops ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const C = c.MephistoReviewCore;
    // white's win% after each ply; mover-relative winBefore/winAfter built from it
    const W = [50, 52, 50, 51, 30, 32, 60, 58, 57, 87, 84, 40, 41, 43, 42, 90, 88, 89, 20, 22, 80];
    const klass = {3: 'mistake', 5: 'great', 8: 'blunder', 10: 'blunder', 14: 'inaccuracy', 17: 'blunder', 19: 'miss'};
    const moves = [];
    for (let i = 0; i < W.length - 1; i++) {
        const color = i % 2 ? 'b' : 'w';
        const mv = (w) => color === 'w' ? w : 100 - w;
        moves.push({ply: i, color, san: 'x' + i, winBefore: mv(W[i]), winAfter: mv(W[i + 1]), klass: klass[i] || 'best'});
    }
    const keys = C.keyMoments(moves, 5);
    ok('REVIEW-KEYS: the five biggest swings, either side, in game order',
       JSON.stringify(keys.map(k => k.ply)) === JSON.stringify([8, 10, 14, 17, 19]), keys.map(k => [k.ply, Math.round(k.swing)]));
    const turn = keys.find(k => k.turning);
    ok('REVIEW-KEYS: the turning point is the biggest swing ACROSS 50%, flagged once', turn && turn.ply === 17 && keys.filter(k => k.turning).length === 1, turn && turn.ply);
    // a crosser smaller than five bigger non-crossers is still listed (it replaces the smallest)
    const mk = (ply, wB, wA) => { const color = ply % 2 ? 'b' : 'w'; return {ply, color, winBefore: color === 'w' ? wB : 100 - wB, winAfter: color === 'w' ? wA : 100 - wA}; };
    const k2 = C.keyMoments([mk(0, 60, 99), mk(1, 99, 60), mk(2, 60, 98), mk(3, 98, 61), mk(4, 61, 97), mk(5, 97, 62), mk(6, 62, 63), mk(7, 52, 34)], 5);
    ok('REVIEW-KEYS: a turning point outside the top five still makes the list', k2.length === 5 && k2.some(k => k.ply === 7 && k.turning) && !k2.some(k => k.ply === 5), k2.map(k => [k.ply, k.turning]));
    ok('REVIEW-KEYS: a quiet game has no key moments', C.keyMoments(moves.map(m => ({...m, winAfter: m.winBefore + 3})), 5).length === 0);
    const all = C.mistakeStops(moves, null), white = C.mistakeStops(moves, 'w'), black = C.mistakeStops(moves, 'b');
    ok('REVIEW-KEYS: the stops are Inaccuracy or worse (Miss included), Great is not; one side when the game is theirs',
       JSON.stringify([all, white, black]) === JSON.stringify([[3, 8, 10, 14, 17, 19], [8, 10, 14], [3, 17, 19]]), [all, white, black]);
    // positions: stop ply p is shown at p + 1
    const steps = [C.stepToStop(all, 0, 1), C.stepToStop(all, 4, 1), C.stepToStop(all, 9, -1), C.stepToStop(all, 4, -1), C.stepToStop(all, 20, 1), C.stepToStop(all, 4, -1 * 1) && C.stepToStop(all, 3, -1)];
    ok('REVIEW-KEYS: next / previous step from the board position, null past the ends',
       JSON.stringify(steps) === JSON.stringify([4, 9, 4, null, null, null]), steps);
    const tags = {White: 'Hikaru', Black: 'LiamPutnam2008'};
    ok('REVIEW-KEYS: the reviewed side is the fetched username matched case-insensitively, else both',
       JSON.stringify([C.reviewSide(tags, 'hikaru'), C.reviewSide(tags, ' liamputnam2008 '), C.reviewSide(tags, 'someone'), C.reviewSide(tags, '')]) === JSON.stringify(['w', 'b', null, null]));
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('REVIEW-KEYS: the two buttons sit in the board nav and Shift+arrows reach them',
       /class="rv-nav">[\s\S]*id="rv_prev_mistake"[\s\S]*id="rv_next_mistake"[\s\S]*id="rv_flip"/.test(html)
       && /e\.key === 'ArrowLeft' && e\.shiftKey\) \{ stepMistake\(-1\)/.test(rj) && /syncMistakeNav\(\);/.test(rj));
}
// ---- REVIEW-PHASEACC: accuracy per phase on the report cards ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const C = c.MephistoReviewCore;
    // 30 plies: white perfect in the opening (plies 0-9), loses 60cp a move in the middlegame (10-19),
    // perfect again in the endgame; black perfect throughout
    const moves = [];
    let ev = 0;
    for (let i = 0; i < 30; i++) {
        const color = i % 2 ? 'b' : 'w';
        const loss = color === 'w' && i >= 10 && i < 20 ? 60 : 0;
        const before = ev, after = ev - (color === 'w' ? loss : 0);
        moves.push({ply: i, color, evalBefore: color === 'w' ? before : -before, evalAfter: color === 'w' ? after : -after});
        ev = after;
    }
    const phases = {mid: 10, end: 20};
    const w = C.phaseAccuracy(moves, 'w', phases), b = C.phaseAccuracy(moves, 'b', phases);
    ok('REVIEW-PHASEACC: a perfect phase reads 100, the phase with the losses reads lower, five moves each',
       w.opening.acc === 100 && w.endgame.acc === 100 && w.middlegame.acc < 90 && w.middlegame.acc > 40
       && w.opening.n === 5 && w.middlegame.n === 5 && w.endgame.n === 5, w);
    ok('REVIEW-PHASEACC: the other player is unaffected', b.opening.acc === 100 && b.middlegame.acc === 100 && b.endgame.acc === 100, b);
    const noEnd = C.phaseAccuracy(moves, 'w', {mid: 10, end: null});
    ok('REVIEW-PHASEACC: no endgame divider means no endgame moves (null, not 0)', noEnd.endgame.acc === null && noEnd.endgame.n === 0 && noEnd.middlegame.n === 10, noEnd);
    // the split is the move's FROM position: ply 10, played from the first middlegame position, is middlegame
    ok('REVIEW-PHASEACC: a move belongs to the phase of the position it was played from', C.phaseOf(9, phases) === 'opening' && C.phaseOf(10, phases) === 'middlegame');
    // game accuracy is unchanged by the refactor: the parts of all three phases make up the game
    const whole = C.accuracyFor(moves, 'w');
    ok('REVIEW-PHASEACC: game accuracy is the same formula over all the parts', Number.isFinite(whole) && whole < 100 && whole > w.middlegame.acc, [whole, w.middlegame.acc]);
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('REVIEW-PHASEACC: the cards draw it from the report\'s own phases', /Core\.phaseAccuracy\(report\.moves, color, report\.phases\)/.test(rj));
}
// ---- REVIEW-BOOKEXIT: the header names the move that left theory ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const C = c.MephistoReviewCore;
    const moves = ['e4', 'd5', 'exd5', 'Qxd5', 'Nf3'].map((san, ply) => ({ply, san}));
    const got = [C.bookExit(moves, {name: 'B01 Scandinavian Defense', plies: 4})?.san, C.bookExit(moves, {name: null, plies: 0}),
                 C.bookExit(moves, {name: 'B01 Scandinavian Defense', plies: 5}), C.bookExit(moves, null)];
    ok('REVIEW-BOOKEXIT: the move played from the last named position; none without a name or when the game ended in book',
       JSON.stringify(got) === JSON.stringify(['Nf3', null, null, null]), got);
    // the ECO code the header shows is the first word of the bundled table's names (lichess-org/chess-openings)
    const book = JSON.parse(fs.readFileSync(ROOT + '/src/options/pages/review/openings.json', 'utf8'));
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('REVIEW-BOOKEXIT: the bundled table carries the ECO code in front of every name', Object.values(book).every(v => /^[A-E]\d\d /.test(v)));
    ok('REVIEW-BOOKEXIT: the header and the move detail both name it',
       /tr\('rv\.left_theory', ', left theory with \{move\}', \{move: moveLabel\(exit\)\}\)/.test(rj) && /played === Core\.bookExit\(report\.moves, report\.book\)/.test(rj));
}
// ---- REVIEW-CLOCK: the per-move clock strip under the eval graph ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (name) => declSrc(rj, name) + '\n';
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const host = {hidden: null, innerHTML: '', classList: {toggle: (k, v) => { host.hidden = v; }}, getBoundingClientRect: () => ({width: 400, height: 56}),
                  querySelector: () => null};
    c.host = host;
    vm.runInContext('const Core = self.MephistoReviewCore; let report = null; const $ = (id) => id === "rv_clock" ? host : null;'
        + 'const esc = (s) => String(s); const shownClass = (m) => m.klass || "ungraded"; const moveLabel = (m) => m.san;'
        + fn('tr')
        + fn('incrementFromTimeControl') + fn('fillThinkTime') + fn('clockMoves') + fn('renderClock') + fn('fmtThink') + fn('buildClockSvg'), c);
    // 3+2 blitz: 1.e4 (180) e5 (180) 2.Nf3 (175: 7s used with the 2s back) Nc6 (181: 1s used) 3.Bc4 blunder (150: 27s)
    const moves = [['e4', 180, 'book'], ['e5', 180, 'book'], ['Nf3', 175, 'best'], ['Nc6', 181, 'best'], ['Bc4', 150, 'blunder']]
        .map(([san, clk, klass], ply) => ({san, clk, klass, ply, color: ply % 2 ? 'b' : 'w'}));
    c.moves = moves;
    vm.runInContext('fillThinkTime(moves, incrementFromTimeControl("180+2"))', c);
    ok('REVIEW-CLOCK: time used = previous clock - this clock + the TimeControl increment; a side\'s first move has none',
       JSON.stringify(moves.map(m => m.seconds)) === JSON.stringify([null, null, 7, 1, 27]), moves.map(m => m.seconds));
    c.report = {moves, positions: new Array(6).fill({})};
    vm.runInContext('report = this.report; renderClock()', c);
    const svg = host.innerHTML;
    const rects = [...svg.matchAll(/<rect x="[\d.]+" y="([\d.]+)" width="[\d.]+" height="([\d.]+)" rx="1" ([^>]*)>/g)];
    ok('REVIEW-CLOCK: one bar per timed move; White\'s rise from the middle line, Black\'s hang from it',
       host.hidden === false && rects.length === 3 && +rects[0][1] + +rects[0][2] === 28 && +rects[1][1] === 28, rects.map(r => [r[1], r[2]]));
    ok('REVIEW-CLOCK: the longest think fills its half (square-root scale) and an Inaccuracy or worse wears its class colour',
       Math.abs(+rects[2][2] - 25) < 0.01 && /class="rv-c-blunder"/.test(rects[2][3]) && !/rv-c-/.test(rects[0][3]) && /27s</.test(svg), rects.map(r => r[3]));
    c.report = {moves: moves.map(m => ({...m, seconds: null})), positions: new Array(6).fill({})};
    vm.runInContext('report = this.report; renderClock()', c);
    ok('REVIEW-CLOCK: no clocks in the PGN, no strip', host.hidden === true && host.innerHTML === '');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    ok('REVIEW-CLOCK: the strip sits between the graph and the key moments, hidden until drawn, and shares the graph cursor',
       /id="rv_graph"><\/div>[\s\S]*id="rv_clock" class="rv-clock hidden"[\s\S]*id="rv_turning"/.test(html)
       && /\['rv_graph_cursor', 'rv_clock_cursor'\]/.test(rj) && /renderClock\(\);\n\}/.test(rj));
}
// ---- RV-NARROW: Game Review's Game and Run rows drop their control under the label when it does not fit ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    // measured in the rig at 800px: the fixed 440px block and the Run buttons ran 50-80px past their rows
    ok('RV-NARROW: the 440px Game block may shrink',
       /#rv-game \.set-ctl\.rv-wide, #rv-game \.set-ctl\.rv-btns \{ flex: 0 1 440px; min-width: 0; \}/.test(css));
    ok('RV-NARROW: those rows and every button row wrap, and a button block may shrink',
       /#rv-game \.set-row, \.set-row:has\(> \.set-ctl\.rv-btns\) \{ flex-wrap: wrap; row-gap: 6px; \}/.test(css)
       && /\.set-row > \.set-ctl\.rv-btns \{ flex-shrink: 1; min-width: 0; \}/.test(css));
}
// ---- RV-RESIZE: the review board redraws when its column narrows, and the narrow grid lets it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    // measured in the rig: drawn at 1500px, the board stayed 644px wide at 1000px, over the section menu
    ok('RV-RESIZE: in the narrow layout the board column has no content minimum',
       /\.rv-boardrow \{ grid-template-columns: 26px minmax\(0, 1fr\); \}/.test(css));
    try {
        let cb = null, observed = null, width = 600;
        const calls = [];
        const wrap = {getBoundingClientRect: () => ({width})};
        const c = vm.createContext({Math,
            document: {querySelector: s => s === '.rv-board-wrap' ? wrap : null},
            ResizeObserver: class { constructor(f) { cb = f; } observe(el) { observed = el; } },
            board: {resize: () => calls.push('resize')}, report: {positions: ['p0', 'p1'], moves: ['m0']}, cursor: 1, retry: null,
            renderRetry: () => calls.push('retry'), drawArrows: (pos, played) => calls.push(`arrows ${pos} ${played}`)});
        vm.runInContext(declSrc(rj, 'watchBoardSize') + '\n' + declSrc(rj, 'redrawBoard'), c);
        vm.runInContext('watchBoardSize(); watchBoardSize();', c);
        width = 601; cb();
        const small = calls.length;
        width = 450; cb();
        ok('RV-RESIZE: one observer per wrapper; a 1px change does nothing; a narrower column redraws the board and the arrows',
           observed === wrap && small === 0 && calls.join('|') === 'resize|arrows p1 m0', calls);
        c.retry = {}; calls.length = 0; width = 700; cb();
        ok('RV-RESIZE: ...in Retry the retry view redraws its own arrows', calls.join('|') === 'resize|retry', calls);
    } catch (e) { fails++; console.log('FAIL RV-RESIZE threw: ' + (e && e.message || e)); }
    ok('RV-RESIZE: ensureBoard starts the watch', /function ensureBoard\(playable = false\) \{\s*const host = \$\('rv_board'\);\s*if \(!host\) return;\s*watchBoardSize\(\);/.test(rj));
}
// ---- RV-CELL-FIT: a move cell's loss number stays inside the 127 px cell of the wide layout ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    const rule = (sel) => { const i = css.indexOf(sel + ' {'); return i < 0 ? '' : css.slice(i, css.indexOf('}', i)); };
    const cell = rule('.rv-mcell'), san = rule('.rv-mcell .rv-san'), loss = rule('.rv-mcell .rv-loss');
    const px = (b, prop) => (b.match(new RegExp(`\\n\\s*${prop}:\\s*([^;]+);`)) || [])[1] || '';
    const pad = parseFloat(px(cell, 'padding').split(/\s+/)[1] ?? px(cell, 'padding'));
    const gap = parseFloat(px(cell, 'gap').split(/\s+/).pop());
    const sanMin = parseFloat((san.match(/min-width:\s*([\d.]+)px/) || [])[1]);
    // the measured worst common pair on the page: a 15 px icon, "Qxe8+" (45 px bold) and "+1000" (36 px at 11.5 px)
    const need = 2 * pad + 15 + 2 * gap + Math.max(sanMin, 45) + 36;
    ok('RV-CELL-FIT: icon, a five-letter move and "+1000" fit the 127 px cell (was 136)', need <= 127, need);
    ok('...a longer pair wraps its number to a second line instead of overlapping the next cell',
       /flex-wrap:\s*wrap/.test(cell) && /white-space:\s*nowrap/.test(loss) && /flex:\s*none/.test(san) && /white-space:\s*nowrap/.test(san), [cell, san, loss]);
}
// ---- VIS-FORMATS-12 (3.1.343): one stopwatch format for durations, hours included ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // "~95m 12s left" had no hours and the axis wrote decimal minutes as "1.5m" (the metre's symbol)
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const now = {t: 1e9};
    const ctx = vm.createContext({Date: {now: () => now.t}, Math, String});
    vm.runInContext(['tr', 'eta', 'etaText'].map(n => declSrc(rj, n)).join('\n').replace('const eta', 'var eta'), ctx);
    const at = (frac, secs) => { vm.runInContext('eta.t0 = 0; eta.last = 1; etaText(0.001)', ctx); now.t += secs * 1000; return vm.runInContext(`etaText(${frac})`, ctx); };
    const long = at(0.1, 634.7), short = at(0.5, 42), mid = at(0.5, 380);
    ok('VIS-FORMATS-12: a review ETA past an hour reads h:mm:ss (~1:35:12), under one m:ss (~0:42, ~6:20)',
       long === ' · ~1:35:12 left' && short === ' · ~0:42 left' && mid === ' · ~6:20 left', [long, short, mid]);
    const svg = declSrc(rj, 'buildClockSvg');
    // since SHOT-REVIEW (lane 6) the axis goes through fmtThink, m:ss min, so it agrees with "Longest think"
    ok('VIS-FORMATS-12: the think-time axis writes minutes as "min", not "m"', /fmtThink\(top\)/.test(svg) && / min`/.test(declSrc(rj, 'fmtThink')) && !/\+ 'm'/.test(svg));
})();
// ---- COLOR-SCHEME (export): options.css states light on :root, so the exported file's dark block states dark ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const css = vm.runInNewContext(declSrc(rv, 'EXPORT_RESET') + '\nEXPORT_RESET');
    const i = css.indexOf('@media (prefers-color-scheme: dark)'), root = i < 0 ? '' : css.slice(css.indexOf(':root {', i), css.indexOf('}', css.indexOf(':root {', i)));
    ok('COLOR-SCHEME: an exported report opened in a dark system paints its scrollbars and controls dark', /color-scheme: dark;/.test(root), root);
}
// ---- audit 3.1.343 OFFSCREEN-RARE-3: a WASM engine that crashes after its start fails fast, not after its silence timeout ----
// the host forwards an abort / out-of-memory as {kind:'error'} and keeps the dead instance; no waiter read that
// frame, so Review sat out 180 s and then blamed silence, and the Analysis column froze on its last depth
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sent = [];
    // timers that never fire: a wait that is only bounded by its timeout stays pending, it does not hang the shard
    const c = vm.createContext({console: {log() {}, warn() {}}, navigator: {hardwareConcurrency: 8},
        setTimeout: () => ({}), clearTimeout() {}, setInterval: () => ({}), clearInterval() {},
        chrome: {runtime: {sendMessage: (m) => { sent.push(m); }, onMessage: {addListener() {}, removeListener() {}}}}});
    c.self = c; c.window = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
    const E = c.MephistoEngines;
    const tick = () => new Promise(r => setImmediate(r));
    const settle = (p) => { const s = {state: 'pending'}; p.then(v => { s.state = 'resolved'; s.v = v; }, e => { s.state = 'rejected'; s.e = String(e.message || e); }); return s; };
    const eng = (id) => new E.WasmEngine('stockfish-18-nnue', {limitKind: 'depth', limitValue: 18, multipv: 1}, id);
    const frame = (e, f) => e.onMessage({fromOffscreen: true, clientId: e.clientId, ...f});
    const FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';

    // a non-crash error frame (a failed load, a stray stderr line) is not a dead instance
    const calm = eng('crash-a');
    const a0 = settle(calm.analyse(FEN, 'b'));
    frame(calm, {kind: 'error', error: 'no such engine: x'});
    await tick();
    ok('OFFSCREEN-RARE-3: an error frame that is not a crash leaves the engine and its search alone', !calm.crashed && a0.state === 'pending', [calm.crashed, a0.state]);

    const e = eng('crash-b');
    const a1 = settle(e.analyse(FEN, 'b'));
    frame(e, {kind: 'line', line: 'info depth 9 multipv 1 score cp 20 nodes 1000 pv e7e5'});
    frame(e, {kind: 'error', error: 'RuntimeError: Aborted(OOM)'});
    await tick();
    ok('OFFSCREEN-RARE-3: a running analyse rejects on the crash frame, naming the crash, not silence',
       a1.state === 'rejected' && /crash/i.test(a1.e) && /Aborted\(OOM\)/.test(a1.e) && !/stopped answering/.test(a1.e), a1);
    const a2 = settle(e.analyse(FEN, 'b')), r2 = settle(e.isready());
    await tick();
    ok('OFFSCREEN-RARE-3: ...and a later analyse or isready on the dead engine rejects at once', a2.state === 'rejected' && r2.state === 'rejected', [a2.state, r2.state]);

    const f = eng('crash-c'), errs = [];
    const live = f.startInfinite(FEN, 'b', () => {}, {onError: (err) => errs.push(String(err.message || err))});
    frame(f, {kind: 'error', error: 'RuntimeError: unreachable'});
    const st = settle(live.stop());
    await tick();
    ok('OFFSCREEN-RARE-3: an infinite search hears the crash through onError, and its stop() does not wait for a bestmove',
       errs.length === 1 && /crash/i.test(errs[0]) && st.state === 'resolved', [errs, st.state]);
    const errs2 = [];
    f.startInfinite(FEN, 'b', () => {}, {onError: (err) => errs2.push(1)});
    await tick();
    ok('OFFSCREEN-RARE-3: ...and a search started on the dead engine says so too', errs2.length === 1, errs2);

    // the Analysis page rebuilds a crashed engine instead of reusing it on every later move
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const disposed = [];
    const ac = vm.createContext({cfg: (k) => k, startEngine: async (id, cid) => ({id, cid}),
                                 engine: {crashed: 'RuntimeError', dispose() { disposed.push('dead'); }}});
    const src = (n) => { try { return declSrc(aj, n); } catch (err) { return ''; } };   // a missing helper is a FAIL below, not a crash
    vm.runInContext('var engine = this.engine;\n' + src('dropCrashed') + '\n' + src('buildEngine') + '\nthis.build = buildEngine;', ac);
    const built = await ac.build();
    ok('OFFSCREEN-RARE-3: Analysis disposes a crashed engine and starts a fresh one', disposed.length === 1 && built.cid === 'analysis', [disposed, built]);
})();
// ---- audit 3.1.343 OFFSCREEN-RARE-5: a slow native host start is no verdict, and one probe per host serves every select ----
// the probe answered false after 1.2 s, Analysis started one host process per engine per select, and Review kept
// the timeout as "host not installed" for the tab and replaced the saved engine with a fallback
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ports = [], timers = [];
    const port = (name) => { const p = {name, msg: [], disc: [], onMessage: {addListener: (f) => p.msg.push(f)},
        onDisconnect: {addListener: (f) => p.disc.push(f)}, postMessage() {}, disconnect() {}}; ports.push(p); return p; };
    const c = vm.createContext({console: {log() {}, warn() {}}, navigator: {hardwareConcurrency: 8},
        setTimeout: (f, ms) => { timers.push({f, ms}); return timers.length; }, clearTimeout() {},
        chrome: {runtime: {connect: ({name}) => port(name), sendMessage() {}, onMessage: {addListener() {}}}}});
    c.self = c; c.window = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
    const E = c.MephistoEngines;
    const tick = () => new Promise(r => setImmediate(r));
    const four = [1, 2, 3, 4].map(() => E.nativeHostAvailable('sf-native'));
    ok('OFFSCREEN-RARE-5: four selects asking about one host at once start ONE probe', ports.length === 1, ports.length);
    const budget = timers[timers.length - 1]?.ms;
    timers.splice(0).forEach(t => t.f());     // the budget runs out with no frame
    const got = await Promise.all(four);
    ok('OFFSCREEN-RARE-5: ...a probe that ran out of time answers null (no verdict), not false, and waits longer than 1.2 s',
       got.every(v => v === null) && budget > 1200, [got, budget]);
    const again = E.nativeHostAvailable('sf-native');
    ok('OFFSCREEN-RARE-5: ...and the next ask after it settled probes again', ports.length >= 2 && ports[ports.length - 1].name === 'sf-native' && ports[ports.length - 2] !== ports[ports.length - 1], ports.length);
    ports[ports.length - 1].msg[0]({fatal: 'Stockfish native host unavailable'});
    const fatal = await again;
    const live = E.nativeHostAvailable('fairy-native');
    ports[ports.length - 1].msg[0]({id: -1, pong: true});
    ok('OFFSCREEN-RARE-5: a {fatal} frame is a real "not installed", an answer a real "installed"', fatal === false && (await live) === true, [fatal]);
    await tick();

    // Review: only a host that answered false is greyed out, and a stored native engine survives a slow probe
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const sel = {value: '', innerHTML: '', get options() { return [...this.innerHTML.matchAll(/<option value="([^"]+)"( disabled)?>/g)].map(m => ({value: m[1], disabled: !!m[2]})); }};
    const store = {rv_engine: 'sf-native'}, writes = [];
    const rc = vm.createContext({ENGINES: vm.runInContext('ENGINES', c), $: (id) => id === 'rv_engine' ? sel : null,
        cfg: (k) => store[k], setCfg: (k, v) => { writes.push([k, v]); store[k] = v; }});
    vm.runInContext('var nativeAvailable = null;\n' + declSrc(rj, 'tr') + '\n' + declSrc(rj, 'esc') + '\n' + declSrc(rj, 'updateEngineOptions'), rc);   // tr: the (not installed) label
    vm.runInContext("nativeAvailable = {'sf-native': null, 'fairy-native': null, 'rodent-native': null}; updateEngineOptions();", rc);
    const slow = [sel.options.filter(o => o.disabled).length, sel.value, writes.length];
    sel.value = '';
    vm.runInContext("nativeAvailable = {'sf-native': false, 'fairy-native': true, 'rodent-native': true}; updateEngineOptions();", rc);
    const gone = [sel.options.filter(o => o.disabled).map(o => o.value), writes.length];
    ok('OFFSCREEN-RARE-5: Review greys nothing out and keeps the saved native engine while a host has not answered',
       JSON.stringify(slow) === '[0,"sf-native",0]', slow);
    ok('OFFSCREEN-RARE-5: ...and still greys out a host that answered "not installed"', JSON.stringify(gone) === '[["sf-native"],1]', gone);
    const probeSrc = declSrc(rj, 'probeNativeHosts'), initSrc = rj.slice(rj.indexOf('class ReviewPage {'));
    ok('OFFSCREEN-RARE-5: ...and Review asks again on its next visit while any host has no verdict',
       /typeof nativeAvailable\[id\] !== 'boolean'/.test(probeSrc) && /\n {8}probeNativeHosts\(\);\n/.test(initSrc), probeSrc.slice(0, 200));

    // Analysis: a select option is marked "(not installed)" only on a false
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const answers = {'sf-native': null, 'fairy-native': false, 'rodent-native': true};
    const opts = [];
    const asel = {set innerHTML(h) { opts.length = 0; for (const m of h.matchAll(/<option value="([^"]*)">([^<]*)</g)) opts.push({value: m[1], text: m[2], disabled: false}); }, get options() { return opts; }};
    const ac = vm.createContext({ENGINES: vm.runInContext('ENGINES', c), nativeHostAvailable: async (id) => answers[id]});
    vm.runInContext(declSrc(aj, 'tr') + '\n' + declSrc(aj, 'fillEngineSelect'), ac);   // tr: the (not installed) label
    ac.fillEngineSelect(asel);
    await tick();
    const dis = opts.filter(o => o.disabled).map(o => o.value);
    ok('OFFSCREEN-RARE-5: Analysis marks only the host that answered false as not installed', JSON.stringify(dis) === '["fairy-native"]', dis);
})();
// ---- TRICKY-SHOW: Tricky is a first-class class: tables, badge, colours both themes, PGN NAG, graph mark, hover text ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console: {log() {}}, URLSearchParams};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoClassify, Core = c.MephistoReviewCore;
    ok('TRICKY-SHOW: the shared tables carry tricky: after Forced, before Inaccuracy; "!?" in #7a66f4; notable',
       K.CLASS_ORDER.indexOf('tricky') === K.CLASS_ORDER.indexOf('forced') + 1 && K.CLASS_ORDER.indexOf('tricky') + 1 === K.CLASS_ORDER.indexOf('inaccuracy')
       && K.CLASS_GLYPH.tricky === '!?' && K.CLASS_COLOR.tricky === '#7a66f4' && K.CLASS_NOTABLE.includes('tricky'), [K.CLASS_ORDER, K.CLASS_GLYPH.tricky]);
    const pgn = Core.annotatedPgn({tags: {White: 'A', Black: 'B'}, result: '*',
        moves: [{san: 'e4', klass: 'best'}, {san: 'e5', klass: 'tricky'}, {san: 'Qh5', klass: 'inaccuracy'}]});
    ok('TRICKY-SHOW: the annotated PGN marks a Tricky move $5 ("!?"), the others as before', /1\. e4 e5 \$5 2\. Qh5 \$6/.test(pgn), pgn);
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const bctx = vm.createContext({Math});
    vm.runInContext(['CLASS_BADGE', 'classBadge', 'classIcon'].map(n => declSrc(rj, n)).join('\n'), bctx);
    const svg = vm.runInContext("classIcon('tricky')", bctx);
    ok('TRICKY-SHOW: the move-list and board badge is a #7a66f4 circle with a white "!?"', /fill="#7a66f4"/.test(svg) && />!\?<\/text>/.test(svg) && /fill="#fff"/.test(svg), svg);
    const lc = vm.createContext({tr: (k, d) => `[${k}] ${d}`});
    const lab = vm.runInContext(['CLASS_COLOUR', 'CLASS_LABEL', 'CLASS_TIP'].map(n => declSrc(rj, n)).join('\n') + '\n({col: CLASS_COLOUR.tricky, label: CLASS_LABEL.tricky, tip: CLASS_TIP.tricky()})', lc);
    ok('TRICKY-SHOW: label "Tricky", export colour #6a55e8, hover text from the locale key rv.tip.class_tricky',
       lab.label === 'Tricky' && lab.col === '#6a55e8' && /^\[rv\.tip\.class_tricky\] Tricky: a Good move or an Inaccuracy/.test(lab.tip), lab);
    ok('TRICKY-SHOW: the counts table puts that hover text on the Tricky row', /class="rv-kv rv-c-\$\{k\}"\$\{CLASS_TIP\[k\] \? ` title="\$\{esc\(CLASS_TIP\[k\]\(\)\)\}"` : ''\}/.test(declSrc(rj, 'renderCards')));
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    // contrast measured: #6a55e8 on white 5.2:1, #9a8af7 on the dark page (#16171b) 6.3:1; #7a66f4 is 4.2/4.3
    ok('TRICKY-SHOW: review.css colours Tricky in light (#6a55e8) and dark (#9a8af7), and so does the export',
       /^\.rv-c-tricky\s*\{ --rv-c: #6a55e8; --rv-t: #6a55e8; \}/m.test(css) && /^html\.dark \.rv-c-tricky\s*\{ --rv-c: #9a8af7; --rv-t: #9a8af7; \}/m.test(css)
       && /\.rv-c-tricky \{ --rv-c: #9a8af7; --rv-t: #9a8af7; \}/.test(rj));
    const g = vm.createContext({Core, esc: (s) => String(s), moveLabel: (m) => m.san, tr: (k, d) => d, phaseLabel: (k) => k, classLabel: (k) => ({tricky: 'Tricky', blunder: 'Blunder', best: 'Best'})[k], CLASS_LABEL: {tricky: 'Tricky', blunder: 'Blunder', best: 'Best'},
        CLASS_COLOUR: {tricky: '#6a55e8', blunder: '#b03030', best: '#2f7d41'}, document: {getElementById: () => null}, $: () => null,
        report: {positions: [{lines: [{cp: 0}]}, {lines: [{cp: 30}]}, {lines: [{cp: 20}]}, {lines: [{cp: -400}]}],
                 moves: [{ply: 0, san: 'e4', klass: 'best'}, {ply: 1, san: 'f5', klass: 'tricky'}, {ply: 2, san: 'Qh5', klass: 'blunder'}], phases: {}}});
    let marks = '';
    try { marks = vm.runInContext(declSrc(rj, 'buildGraphSvg') + '\nbuildGraphSvg(false, {w: 300, h: 100})', g); } catch (e) { marks = 'threw ' + e.message; }
    ok('TRICKY-SHOW: the eval graph marks a Tricky move in its colour beside the errors, never a Best move',
       /<title>f5 Tricky<\/title>/.test(marks) && /fill="#6a55e8"/.test(marks) && /<title>Qh5 Blunder<\/title>/.test(marks) && !/e4 Best/.test(marks), marks.slice(0, 300));
}
// ---- TRICKY-EE: chess.com's Tricky class is asked for and kept, from their local classifier and their server review ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const c = vm.createContext({console});
    c.self = c;
    const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeCommands, EE_CLASS})', c);
    const cmd = ee.eeCommands({positions: [{fen: 'F0', lines: []}], moves: []});
    // the engine's default is off; with it on and no Charm model it changed no grade (ee-host.js)
    ok('TRICKY-EE: eeCommands turns AllowTrickyClassification on, after ClassificationV3 and before the game',
       cmd.includes('setoption name AllowTrickyClassification value true')
       && cmd.indexOf('setoption name AllowTrickyClassification value true') > cmd.indexOf('setoption name ClassificationV3 value true')
       && cmd.indexOf('setoption name AllowTrickyClassification value true') < cmd.indexOf('position fen F0'), cmd);
    ok('TRICKY-EE: their classificationName `tricky` is our class, not the unknown-name fallback', ee.EE_CLASS.tricky === 'tricky', ee.EE_CLASS.tricky);
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const cc = vm.createContext({});
    const CCR = vm.runInContext(declSrc(rj, 'CCR_CLASS') + '\nCCR_CLASS', cc);
    ok('TRICKY-EE: the server review\'s enum 20 (TRICKY) reads tricky; 1-11 unchanged',
       CCR[20] === 'tricky' && CCR[7] === 'inaccuracy' && CCR[11] === 'forced' && Object.keys(CCR).length === 12, CCR);
}
// ---- TRICKY-OWN: Mephisto's own Tricky rule (classify-core.js): threats on the board, the band, the exclusions, the switch ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cc = fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8');
    const load = (src) => { const c = {}; c.self = c; vm.createContext(c); vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c); vm.runInContext(src, c); return c; };
    const off = load(cc), on = load(cc.replace('const TRICKY = false;', 'const TRICKY = true;'));
    const K = on.MephistoClassify, Chess = on.Chess;
    const th = (fen, uci) => K.threatsOf(Chess, 'chess', fen, uci);
    ok('TRICKY-OWN: a safe knight check that also hits a rook is a fork', th('r3k3/8/8/1N6/8/8/8/4K3 w - - 0 1', 'b5c7').threat.includes('fork'), th('r3k3/8/8/1N6/8/8/8/4K3 w - - 0 1', 'b5c7'));
    ok('TRICKY-OWN: ...not when the forking knight hangs to a bishop', !th('rb2k3/8/8/1N6/8/8/8/4K3 w - - 0 1', 'b5c7').threat.includes('fork'), th('rb2k3/8/8/1N6/8/8/8/4K3 w - - 0 1', 'b5c7'));
    ok('TRICKY-OWN: a king step beside two pawns is no fork, nor is a bishop hitting two loose pawns',
       th('7k/8/7p/4K1p1/6pp/8/8/8 w - - 0 1', 'e5f5').threat.length === 0 && th('7k/8/p3p3/8/8/8/8/K4B2 w - - 0 1', 'f1c4').threat.length === 0,
       [th('7k/8/7p/4K1p1/6pp/8/8/8 w - - 0 1', 'e5f5'), th('7k/8/p3p3/8/8/8/8/K4B2 w - - 0 1', 'f1c4')]);
    ok('TRICKY-OWN: a Chess960 castle (king-takes-rook UCI) is read off the square the king lands on, not thrown away',
       th('7k/6pp/8/8/8/8/8/4K2R w K - 0 1', 'e1h1').threat.includes('mate') && th('7k/6pp/8/8/8/8/8/4K2R w K - 0 1', 'e1g1').threat.includes('mate'),
       th('7k/6pp/8/8/8/8/8/4K2R w K - 0 1', 'e1h1'));
    ok('TRICKY-OWN: 3.Qh5 against an open f7 threatens mate', th('rnbqk1nr/pppp1ppp/8/2b1p3/2B5/4P3/PPPP1PPP/RNBQK1NR w KQkq - 2 3', 'd1h5').threat.includes('mate'));
    ok('TRICKY-OWN: a quiet developing move threatens nothing; a knight going home is a retreat',
       th('rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R w KQkq - 0 1', 'b1c3').threat.length === 0
       && th('rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R w KQkq - 0 1', 'f3g1').retreat === true);
    ok('TRICKY-OWN: a queen left where a pawn takes it is a sacrifice; junk input claims nothing',
       th('4k3/8/8/3p4/8/8/8/4K2Q w - - 0 1', 'h1e4').threat.includes('sacrifice') && JSON.stringify(th('not a fen', 'e2e4')) === '{"threat":[],"retreat":false}');
    let asked = 0;
    const T = (played, best = []) => () => { asked++; return {played: {threat: played, retreat: false}, best: {threat: best, retreat: false}}; };
    const g = (lost, extra = {}, C = K) => C.classify({winBefore: 50, winAfter: 50 - lost, rank: 2, onlyMove: false, isBook: false, secondWin: 40, sacrifice: false, isRecapture: false, ...extra});
    eq('TRICKY-OWN: switched on, a Good or Inaccuracy threat the engine move lacks is Tricky; Excellent and Mistake never are',
       [g(3, {threats: T(['sacrifice'])}), g(7, {threats: T(['fork'])}), g(1, {threats: T(['mate'])}), g(12, {threats: T(['mate'])})],
       ['tricky', 'tricky', 'excellent', 'mistake']);
    eq('TRICKY-OWN: ...not when the engine move is the same kind of threat, a retreat, a recapture, the human model\'s first choice, or there is no engine move',
       [g(3, {threats: T(['fork'], ['fork'])}), g(3, {threats: () => ({played: {threat: ['fork'], retreat: true}, best: {threat: []}})}),
        g(3, {threats: T(['sacrifice']), isRecapture: true}), g(3, {threats: T(['sacrifice']), humanRank: 1}), g(3, {threats: T(['sacrifice']), humanRank: 4}),
        g(3, {threats: () => null}), g(3, {threats: T([])}), g(3, {threats: T(['fork', 'mate'], ['fork'])})],
       ['good', 'good', 'good', 'good', 'tricky', 'good', 'good', 'tricky']);
    asked = 0;
    g(0.05, {threats: T(['fork'])}); g(1, {threats: T(['fork'])}); g(25, {threats: T(['fork'])});
    ok('TRICKY-OWN: the board replay is asked for only on a Good or Inaccuracy grade', asked === 0, asked);
    asked = 0;
    const offGrades = [g(3, {threats: T(['sacrifice'])}, off.MephistoClassify), g(7, {threats: T(['fork'])}, off.MephistoClassify)];
    ok('TRICKY-OWN: shipped OFF (rejected: 4.7% precision held out against chess.com\'s 28 Tricky), and off it costs no replay',
       off.MephistoClassify.TRICKY === false && offGrades.join() === 'good,inaccuracy' && asked === 0, [offGrades, asked]);
    ok('TRICKY-OWN: the switch carries its measurement (labels, split, held-out precision and recall)',
       /\/\/ OFF: REJECTED against chess\.com's own labels \(21\.12\.2026\)[\s\S]*?28 of 176,216 plies Tricky over 2,460 lichess games[\s\S]*?two halves by id hash[\s\S]*?held-out half \(precision 4\.7%, recall 29%\)[\s\S]*?\nconst TRICKY = false;/.test(cc));
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const pj = panelSource();
    ok('TRICKY-OWN: the Review feeds the played and the engine move\'s threats and the human model\'s rank',
       /threats: \(\) => \(m\.best \? \{played: Core\.threatsOf\(Chess, opts\.variant, before\.fen, m\.uci\),\s*best: Core\.threatsOf\(Chess, opts\.variant, before\.fen, m\.best\)\} : null\),\s*humanRank: m\.maiaRank,/.test(declSrc(rj, 'assemble')));
    ok('TRICKY-OWN: the panel feeds them too, from its own first line of the same position',
       /const best = facts && facts\.fen === fen \? facts\.lines\[0\]\?\.move : null;\s*return best \? \{played: C\.threatsOf\(Chess, config\.variant \|\| 'chess', fen, uci\),\s*best: C\.threatsOf\(Chess, config\.variant \|\| 'chess', fen, best\)\} : null;/.test(declSrc(pj, 'classify_history')));
}
// ---- CHARM: chess.com's human-move model, opt-in like their engines, loaded ahead of the game for Tricky ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const store = new Map(), later = (f) => setTimeout(f, 0), fetched = [], listeners = [], posted = [];
    const indexedDB = {open() { const rq = {}; later(() => { rq.result = {close() {}, transaction() { const tx = {objectStore() {
        const op = (fn) => { const r = {}; later(() => { r.result = fn(); r.onsuccess && r.onsuccess(); later(() => tx.oncomplete && tx.oncomplete()); }); return r; };
        return {get: k => op(() => store.get(k)), put: (v, k) => op(() => { store.set(k, v); }), delete: k => op(() => { store.delete(k); })};
    }}; return tx; }}; rq.onsuccess(); }); return rq; }};
    let serve = null, engineSays = [];
    const fetchImpl = async (...a) => { fetched.push(a); return serve(); };
    // a sandbox that boots, takes the lines, and answers `fetch analysis` with what engineSays lists, then the verdict
    const win = {addEventListener: (t, f) => listeners.push(f), removeEventListener: (t, f) => listeners.splice(listeners.indexOf(f), 1)};
    const document = {createElement() {
        const frame = {style: {}, remove() {}};
        const emit = (data) => later(() => listeners.slice().forEach(f => f({source: frame.contentWindow, data})));
        frame.contentWindow = {postMessage(m) { posted.push(m);
            if (m.cmd === 'boot') emit({type: 'booted'});
            if (m.cmd === 'send' && m.line === 'fetch analysis') { engineSays.forEach(line => emit({type: 'line', line})); emit({type: 'line', line: 'json {"whiteElo":1500,"positions":[]}'}); } }};
        return frame; }, body: {appendChild(f) { later(() => f.onload()); }}};
    const c = vm.createContext({indexedDB, fetch: fetchImpl, Blob, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Number, Math, String, Error, Uint8Array, JSON, TextDecoder,
        document, window: win, chrome: {runtime: {getURL: (p) => 'chrome-extension://x/' + p}}});
    c.self = c;
    const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeCommands, eeRun, charmCached, charmDownload, charmForget, CHARM_URL, CHARM_KEY})', c);
    const bytes = new Uint8Array([106, 115, 111, 110, 7, 8, 9]);
    const body = (chunks) => { let i = 0; return {ok: true, status: 200, headers: {get: () => null},
        body: {getReader: () => ({read: async () => i < chunks.length ? {done: false, value: chunks[i++]} : {done: true}})}}; };
    try {
        ok('CHARM: the model is the file chess.com\'s page loads, under the key engine 1.130.70 asks for',
           ee.CHARM_URL === 'https://www.chess.com/r2/assets-chess-engine/models/topaz_jackdaw.bin.q8mix' && ee.CHARM_KEY === 'm-topaz-jackdaw');
        ok('CHARM: nothing is cached before it is asked for', await ee.charmCached() === null && fetched.length === 0);
        // a refusal is reported with its status and stores nothing
        serve = async () => ({ok: false, status: 403, headers: {get: () => null}});
        const refused = await ee.charmDownload(() => {}).then(() => 'stored', e => e.message);
        ok('CHARM: a refused download says so with its HTTP status and caches nothing', refused === 'topaz_jackdaw.bin.q8mix: HTTP 403' && store.size === 0, refused);
        // a 200 that is not the model (a challenge page) or a stream cut short of its length is not stored
        serve = async () => body([new Uint8Array([60, 33, 68, 79, 67])]);
        const html = await ee.charmDownload(() => {}).then(() => 'stored', e => e.message);
        serve = async () => { const r = body([bytes.slice(0, 5)]); r.headers = {get: () => '7'}; return r; };
        const cut = await ee.charmDownload(() => {}).then(() => 'stored', e => e.message);
        ok('CHARM: a page that is not the model, or a cut download, is refused and nothing is cached',
           html === 'topaz_jackdaw.bin.q8mix: not a Charm model' && cut === html && store.size === 0, {html, cut});
        fetched.length = 1;
        serve = async () => body([bytes.slice(0, 3), bytes.slice(3)]);
        const seen = [];
        const got = await ee.charmDownload((n) => seen.push(n));
        ok('CHARM: fetched with the browser\'s own request (the URL alone, no headers or options added)',
           fetched.length === 2 && fetched.every(a => a.length === 1 && a[0] === ee.CHARM_URL), fetched);
        ok('CHARM: progress counts the bytes as they arrive, and the model is stored under charm:m-topaz-jackdaw',
           JSON.stringify(seen) === '[3,7]' && got.bytes === 7 && store.has('charm:m-topaz-jackdaw') && [...store.keys()].length === 1, {seen, keys: [...store.keys()]});
        const cached = await ee.charmCached();
        ok('CHARM: ...and read back with its size', cached && cached.bytes === 7 && new Uint8Array(cached.model)[4] === 7, cached && cached.bytes);
        // the commands: the model ahead of the game, HandleCharmInferences beside AllowTricky; none of it without a model
        const pos = [{fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', lines: [{pv: ['e2e4'], cp: 20}]}, {lines: []}];
        const base = {positions: pos, moves: [{uci: 'e2e4'}], whiteElo: 1500, blackElo: 1500, result: '*', userColor: 'white'};
        const plain = ee.eeCommands(base), withM = ee.eeCommands({...base, charm: cached.model});
        const at = withM.indexOf('setoption name AllowTrickyClassification value true');
        ok('CHARM: with a model the first command is the worker\'s CEE_LoadCharmModel call with its bytes and key',
           typeof withM[0] === 'object' && withM[0].call === 'CEE_LoadCharmModel' && withM[0].args[1] === 'm-topaz-jackdaw'
           && withM[0].args[0] instanceof c.Uint8Array && withM[0].args[0].length === 7 && withM[0].args[0][4] === 7, withM[0]);
        ok('CHARM: ...and HandleCharmInferences is switched on right after AllowTrickyClassification (without it 0 Tricky, measured)',
           withM[at + 1] === 'setoption name HandleCharmInferences value true', withM.slice(at, at + 2));
        ok('CHARM: ...every other command is the plain run\'s, in order', JSON.stringify(withM.slice(1).filter(l => !/HandleCharm/.test(l))) === JSON.stringify(plain));
        ok('CHARM: without a model the commands are unchanged (no API call, no HandleCharmInferences)',
           plain.every(l => typeof l === 'string') && !plain.some(l => /HandleCharm/.test(l)));
        // eeRun: the model sent to a build that wants another one, or refused, is flagged on the verdict
        engineSays = [];
        const v1 = await ee.eeRun({js: '', wasm: new ArrayBuffer(1)}, withM);
        ok('CHARM: the model object goes to the sandbox as a command like the UCI lines', posted.some(m => m.cmd === 'send' && m.line && m.line.call === 'CEE_LoadCharmModel'));
        ok('CHARM: a run where the model was used carries no flag', v1.charmUnused === undefined, v1);
        engineSays = ['{"call":"CEE_LoadCharmModel_done","key":"m-topaz-jackdaw","success":true}',
                      'info string CEEWarning HandleCharmInferences is on but Charm model m-spiffy-emu is not loaded'];
        const v2 = await ee.eeRun({js: '', wasm: new ArrayBuffer(1)}, withM);
        // the sandbox's own text for the glue's answer object (JSON.stringify, key order as the glue builds it)
        engineSays = [JSON.stringify({call: 'CEE_LoadCharmModel_done', key: 'm-topaz-jackdaw', success: false})];
        const v3 = await ee.eeRun({js: '', wasm: new ArrayBuffer(1)}, withM);
        engineSays = [JSON.stringify({error: "Unknown API call: 'call' should contain a valid API call name"})];
        const v4 = await ee.eeRun({js: '', wasm: new ArrayBuffer(1)}, withM);
        ok('CHARM: an older engine asking for another model (1.124.57: m-spiffy-emu), a refused load, or a glue without the call flags charmUnused',
           v2.charmUnused === true && v3.charmUnused === true && v4.charmUnused === true, [v2, v3, v4]);
        // Remove model drops only the model; Remove engine never drops the model
        store.set('js:1.130.70', 'JS'); store.set('wasm:1.130.70', new ArrayBuffer(1));
        await ee.charmForget();
        ok('CHARM: Remove model deletes the model and nothing else', !store.has('charm:m-topaz-jackdaw') && store.has('js:1.130.70') && await ee.charmCached() === null, [...store.keys()]);
    } catch (e) { fails++; console.log('FAIL CHARM: threw ' + (e && e.stack || e)); }
    // the page: an opt-in row with translated text, and the run passes the cached model
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const rh = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    ok('CHARM: the Review page has Download model and Remove model buttons, translated, the remove one hidden until there is a model',
       /<button id="rv_charm_get" class="set-btn" type="button" data-i18n="rv.charm_get">Download model \(11\.4 MB\)<\/button>/.test(rh)
       && /<button id="rv_charm_forget" class="set-btn hidden" type="button" data-i18n="rv.charm_forget">/.test(rh)
       && /data-i18n="rv\.charm" data-i18n-tip="rv\.tip\.charm"/.test(rh) && /<div id="rv_charm_status" class="rv-status"><\/div>/.test(rh));
    ok('CHARM: the classify run reads the cached model and hands it to eeCommands; an unused model is reported',
       /const charm = await charmCached\(\);\s*const verdict = await eeRun\(assets, eeCommands\(\{[\s\S]*?charm: charm\?\.model \|\| null,\s*\}\), \{isCancelled: \(\) => cancel\}\);/.test(rj)
       && /if \(verdict\.charmUnused\) charmSay\(tr\('rv\.charm_unused'[^\n]*\n\s*else if \(charm\) charmSync\(\);/.test(rj));
    ok('CHARM: a model warning or failed download said while the page was away comes back on the revisit',
       /const charmReady = charmSync\(\);/.test(rj) && /return \{sync: charmSync, ready: charmReady\};/.test(rj)
       && /const charmSaid = awayStatus\.rv_charm_status;\s*if \(charmSaid\?\.bad\) charmReady\.finally\(\(\) => statusLine\('rv_charm_status', charmSaid\.text, true\)\);/.test(rj));
    const keys = ['rv.charm', 'rv.tip.charm', 'rv.charm_get', 'rv.charm_forget', 'rv.charm_ready', 'rv.charm_optional', 'rv.charm_downloading', 'rv.charm_failed', 'rv.charm_removed', 'rv.charm_unused'];
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => [f, JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))]);
    const en = Object.fromEntries(locs)['en.json'];
    const ph = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
    const bad = locs.flatMap(([f, l]) => keys.filter(k => !l[k] || ph(l[k]) !== ph(en[k])).map(k => f + ':' + k));
    ok('CHARM: all 10 strings in all 14 locales, each keeping its {placeholders}', locs.length === 14 && bad.length === 0, bad);
    const fallbacks = [...rj.matchAll(/tr\('(rv\.charm_\w+)', '((?:[^'\\]|\\.)*)'/g)].map(m => [m[1], m[2].replace(/\\u2019/g, '’').replace(/\\u2026/g, '…')]);
    ok('CHARM: the page\'s English fallbacks are en.json\'s text', fallbacks.length >= 7 && fallbacks.every(([k, t]) => en[k] === t), fallbacks.filter(([k, t]) => en[k] !== t));
})();

// TRICKY FLOOR (17.12.2026): Tricky needs chess.com's Charm model. 1.130.70 asks for the model chess.com still
// serves and grades Tricky; 1.124.57 asks for m-spiffy-emu and grades none (builds in between unchecked).
{
    const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const floor = (src.match(/^const EE_VERSION = '([\d.]+)';/m) || [])[1];
    const [ma, mi, pa] = String(floor).split('.').map(Number);
    eq('TRICKY-FLOOR: the classifier floor is at least 1.130.70, the first build that loads the Charm model',
       [floor, ma > 1 || (ma === 1 && (mi > 130 || (mi === 130 && pa >= 70)))], [floor, true]);
}

// EE-SWEPT (17.12.2026): a build swept by a raised floor is named once, so the bare Download button has a reason.
(async () => {
    const src0 = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
    const load = (seed) => {
        const store = seed, later = (f) => setTimeout(f, 0);
        const indexedDB = {open() { const rq = {}; later(() => { rq.result = {close() {}, transaction() { const tx = {objectStore() {
            const op = (fn) => { const r = {}; later(() => { try { r.result = fn(); r.onsuccess && r.onsuccess(); later(() => tx.oncomplete && tx.oncomplete()); } catch (e) { r.error = e; tx.error = e; r.onerror && r.onerror(); tx.onerror && tx.onerror(); } }); return r; };
            return {get: k => op(() => store.get(k)), put: (v, k) => op(() => { store.set(k, v); }), delete: k => op(() => { store.delete(k); }),
                    getAllKeys: () => op(() => [...store.keys()])};
        }}; return tx; }}; rq.onsuccess(); }); return rq; }};
        const c = vm.createContext({indexedDB, fetch: async () => { throw new Error('no network'); }, Blob, setTimeout, Promise, Number, Math, String, Error, TextEncoder});
        c.self = c;
        return vm.runInContext(src0.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeVersion, eeSwept, EE_VERSION})', c);
    };
    const store = new Map([['installed-version', '1.124.57'], ['js:1.124.57', 'JS'], ['wasm:1.124.57', new ArrayBuffer(1)]]);
    const ee = load(store);
    const v = await ee.eeVersion();
    eq('EE-SWEPT: a build below the floor is swept and named, and its stamp goes with it',
       [v, ee.eeSwept(), store.has('installed-version'), store.has('js:1.124.57')], [ee.EE_VERSION, '1.124.57', false, false]);
    const again = load(store);
    await again.eeVersion();
    eq('EE-SWEPT: ...the next visit has nothing to say', again.eeSwept(), '');
    const mixed = load(new Map([['installed-version', '1.124.57'], ['js:1.124.57', 'JS'], ['js:1.124.90', 'JS'], ['wasm:1.124.90', new ArrayBuffer(1)]]));
    await mixed.eeVersion();
    eq('EE-SWEPT: the stamp names the build the user had, not a stray blob', mixed.eeSwept(), '1.124.57');
    const nostamp = load(new Map([['js:1.124.57', 'JS'], ['js:1.124.90', 'JS'], ['js:1.124.60', 'JS']]));
    await nostamp.eeVersion();
    eq('EE-SWEPT: ...without a stamp the newest swept blob is named', nostamp.eeSwept(), '1.124.90');
    const fresh = load(new Map());
    await fresh.eeVersion();
    eq('EE-SWEPT: a first install names nothing', fresh.eeSwept(), '');
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    eq('EE-SWEPT: with no engine cached the Review page says why (rv.ee_swept), once per visit so Remove keeps its own line',
       /else if \(eeSwept\(\) && !eeSweptSaid && \(eeSweptSaid = true\)\) eeSay\(tr\('rv\.ee_swept'/.test(rv), true);
})();
// ---- audit 3.1.343 VIS-FORMATS-17: the time-vs-complexity correlation never prints "-0.00" ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const K = c.MephistoReviewCore;
    const ind = (r) => ({moves: 12, realTop1: 1, realN: 8, top1: 1, top3: 1, sharpTop1: 1, sharpN: 4, streak: 18,
        byPhase: {middlegame: {n: 8, top1: 1}, endgame: {n: 8, top1: 1}}, accStdev: 0, accMean: 99,
        secCv: 0.5, secMedian: 1, timeVsComplexity: r, fastTop1: 1, fastN: 4, maiaTop1: 0, maiaTop3: 0,
        maiaN: 8, engineNotHuman: 8, acpl: 5, mcpl: 0});
    const num = (r) => (/got: (\S+)\.$/.exec((K.evidence(ind(r), {}).find(e => e.key === 'effort') || {}).text || '') || [])[1];
    const got = [-0.003, -0.0049, 0.002, -0.006, 0.456, -0.5].map(num);
    ok('VIS-FORMATS-17: an r just under zero prints 0.00, other values keep their sign and two decimals',
       JSON.stringify(got) === JSON.stringify(['0.00', '0.00', '0.00', '-0.01', '0.46', '-0.50']), got); }
// ---- audit 3.1.343 SHOT-REVIEW-9 / VIS-CSS-6: every move-class label reads at 4.5:1 or more in both themes ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const text = (re) => [...css.matchAll(re)].map(m => [m[1], m[2]]);
    const light = text(/^\.rv-c-(\w+)\s*\{[^}]*--rv-t: (#[0-9a-f]{6})/gm), dark = text(/^html\.dark \.rv-c-(\w+)\s*\{[^}]*--rv-t: (#[0-9a-f]{6})/gm);
    // the cards and chips sit on --mp-raised: #f7f8f9 light, #1c1e22 dark
    const lowL = light.filter(([, c]) => ratio(c, '#f7f8f9') < 4.5), lowD = dark.filter(([, c]) => ratio(c, '#1c1e22') < 4.5);
    ok('SHOT-REVIEW-9: all 13 light move-class text colours (Tricky included) are 4.5:1 or more on the light cards', light.length === 13 && !lowL.length, lowL.length ? lowL : light.length);
    ok('SHOT-REVIEW-9: ...and all 13 dark ones on the dark cards', dark.length === 13 && !lowD.length, lowD.length ? lowD : dark.length);
    const rules = ['.rv-kv b', '.rv-key b', '.rv-key-retry', '.rv-detail .rv-klass', '.rv-line .rv-score', '.rv-table td b'];
    const bad = rules.filter(sel => { const i = css.indexOf(sel + ' {'); return i < 0 || !/color: var\(--rv-t\b/.test(css.slice(i, css.indexOf('}', i))); });
    ok('SHOT-REVIEW-9: ...the text rules read --rv-t, not the fill --rv-c', !bad.length, bad);
    const fl = (sel) => (new RegExp(sel.replace(/\./g, '\\.') + '\\s*\\{ color: (#[0-9a-f]{6})').exec(css) || [])[1] || '#ffffff';
    const flags = [[fl('.rv-ev-notable'), '#f7f8f9'], [fl('.rv-ev-high'), '#f7f8f9'], [fl('html.dark .rv-ev-strong'), '#1c1e22'],
                   [fl('html.dark .rv-status.rv-bad'), '#16171b']].map(([c, bg]) => +ratio(c, bg).toFixed(2));
    ok('SHOT-REVIEW-9: ...the fair-play flags and the dark error line are 4.5:1 or more too', flags.every(r => r >= 4.5), flags);
    const exp = declSrc(rsrc, 'EXPORT_RESET');
    const expMissing = dark.map(([k]) => k).filter(k => !new RegExp(`\\.rv-c-${k} \\{[^}]*--rv-t: #`).test(exp));
    ok('SHOT-REVIEW-9: ...and the exported dark block sets the text shade for every class', dark.length === 13 && !expMissing.length, expMissing); }
// ---- audit 3.1.343 SHOT-REVIEW-5: each report grid collapses before its track minimums outgrow the column ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    // the base rule's track minimums plus its column gaps, against the width the narrow rule takes over at
    const need = (sel) => { const i = css.indexOf('\n' + sel + ' {'); const body = css.slice(i, css.indexOf('}', i));
        const cols = (/grid-template-columns:\s*([^;]+);/.exec(body) || [])[1] || '';
        // the tracks split at top-level spaces (a cap like minmax(300px, var(--x)) nests parentheses)
        const tracks = []; let depth = 0, cur = '';
        for (const ch of cols.trim() + ' ') { if (ch === ' ' && !depth) { if (cur) tracks.push(cur); cur = ''; continue; }
            depth += ch === '(' ? 1 : ch === ')' ? -1 : 0; cur += ch; }
        const mins = tracks.map(t => parseFloat(t.replace(/^minmax\(/, '')) || 0);
        const gap = +((/\bgap:\s*(?:\d+px\s+)?(\d+)px;/.exec(body) || [])[1] || 0);
        return mins.reduce((a, b) => a + b, 0) + gap * (mins.length - 1); };
    const at = (sel) => { const m = new RegExp('@container \\(max-width: (\\d+)px\\) \\{[^@]*?' + sel.replace(/\./g, '\\.') + ' \\{ grid-template-columns').exec(css); return m ? +m[1] : 0; };
    const got = ['.rv-summary', '.rv-boardrow', '.rv-strength-row'].map(sel => [sel, need(sel), at(sel)]);
    ok('SHOT-REVIEW-5: the summary, board row and strength row switch on their column (a container query) at or above what their tracks need',
       got.every(([, n, a]) => n > 500 && a >= n) && got[1][1] === 644, got);
    ok('SHOT-REVIEW-5: ...the report and strength sections are the containers', /#rv-report, #rv-strength \{ container-type: inline-size; \}/.test(css)); }
// ---- audit 3.1.343 SHOT-REVIEW-1: the board stops at the window's height; the export file sizes it to the board ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const i = css.indexOf('\n.rv-boardrow {'), row = css.slice(i, css.indexOf('}', i));
    const cols = (/grid-template-columns:\s*([^;]+);/.exec(row) || [])[1] || '';
    const cap = (/--rv-board-cap:\s*calc\(100vh - (\d+)px\)/.exec(row) || [])[1];
    // two 20px player strips, two 6px row gaps, the nav row's 10px margin and 30px buttons
    ok('SHOT-REVIEW-1: the board track is capped by the window height, with room for the strips and the nav row (92px)',
       /^34px minmax\(300px, var\(--rv-board-cap\)\) minmax\(290px, 1fr\)$/.test(cols.trim()) && +cap >= 92, [cols, cap]);
    ok('SHOT-REVIEW-1: ...the export lifts the cap to the board it carries', /\.rv-boardrow \{ --rv-board-cap: max-content; \}/.test(declSrc(rsrc, 'EXPORT_RESET'))); }
// ---- audit 3.1.343 SHOT-REVIEW-10: the player-colour dots and the title badge read in both themes ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    const opt = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return +((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)).toFixed(2); };
    const rule = (src, sel) => { const i = src.indexOf('\n' + sel + ' {'); return i < 0 ? '' : src.slice(i, src.indexOf('}', i)); };
    const colour = (src, sel) => (/(?:^|[;{\s])color:\s*(#[0-9a-f]{6})/.exec(rule(src, sel)) || [])[1] || '#ffffff';
    const theme = (block, name) => (new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`).exec(block) || [])[1];
    const lightRoot = rule(opt, ':root'), darkRoot = rule(opt, 'html.dark');
    const tL = colour(css, '.rv-player .rv-p-title'), tD = colour(css, 'html.dark .rv-player .rv-p-title');
    ok('SHOT-REVIEW-10: the title badge is 4.5:1 or more on the light page and the dark one',
       ratio(tL, theme(lightRoot, 'mp-bg')) >= 4.5 && ratio(tD, theme(darkRoot, 'mp-bg')) >= 4.5, [tL, tD]);
    const ring = (/border:\s*1px solid var\(--([\w-]+)\)/.exec(rule(css, '.rv-player .rv-p-dot')) || [])[1];
    const rings = [ratio(theme(lightRoot, ring) || '#ffffff', theme(lightRoot, 'mp-bg')), ratio(theme(darkRoot, ring) || '#16171b', theme(darkRoot, 'mp-bg'))];
    ok('SHOT-REVIEW-10: ...the dots\' ring is 3:1 or more on both pages (the white and black fills are not)', rings.every(r => r >= 3), [ring, rings]);
    ok('SHOT-REVIEW-10: ...and the exported dark block keeps the gold', /\.rv-player \.rv-p-title \{ color: #c9a227; \}/.test(declSrc(rsrc, 'EXPORT_RESET'))); }
// ---- audit 3.1.343 SHOT-REVIEW-16: the board nav row wraps instead of squeezing its labels ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    const rule = (sel) => { const i = css.indexOf('\n' + sel + ' {'); return i < 0 ? '' : css.slice(i, css.indexOf('}', i)); };
    // measured in the rig: Russian at an 820px window, "Перевернуть" ran past its border, "‹ Ошибка" left its 30px height
    ok('SHOT-REVIEW-16: .rv-nav wraps and its button labels stay on one line',
       /flex-wrap:\s*wrap/.test(rule('.rv-nav')) && /white-space:\s*nowrap/.test(rule('.rv-nav .set-btn')), [rule('.rv-nav'), rule('.rv-nav .set-btn')]); }
// ---- audit 3.1.343 SHOT-REVIEW-12: an engine line cut by its ellipsis shows the whole line as its tooltip ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const c = vm.createContext({pvToSan: (fen, pv) => pv.map(u => u === 'q' ? 'Qxf7+' : u === 'x' ? '"<x>"' : u)});
        vm.runInContext(declSrc(rsrc, 'esc') + '\n' + declSrc(rsrc, 'pvSpan'), c);
        const pv = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Ng5', 'd5', 'exd5', 'Nxd5', 'Nxf7', 'q'];
        const got = c.pvSpan('fen', pv);
        ok('SHOT-REVIEW-12: the line span carries all twelve moves as its title as well as its text',
           got === `<span class="rv-pv" title="${pv.join(' ').replace('q', 'Qxf7+')}">${pv.join(' ').replace('q', 'Qxf7+')}</span>`, got);
        ok('SHOT-REVIEW-12: ...a quote or bracket in the text cannot break out of the title',
           c.pvSpan('fen', ['x']) === '<span class="rv-pv" title="&quot;&lt;x&gt;&quot;">&quot;&lt;x&gt;&quot;</span>', c.pvSpan('fen', ['x']));
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-12 threw: ' + (e && e.message || e)); }
    const spans = [...rsrc.matchAll(/class="rv-pv"[^>]*>/g)].map(m => m[0]);
    ok('SHOT-REVIEW-12: ...the move view and the Retry view both draw their lines with it, and no rv-pv span lacks a title',
       (rsrc.match(/\$\{pvSpan\((?:pos\.fen, l\.pv|fen, l\.pv, variant)\)\}/g) || []).length === 2 && /lineHtml\(retry\.fen, l\)/.test(rsrc) && spans.every(s => /title=/.test(s)), spans); }
// ---- audit 3.1.343 VIS-CSS-22 / SHOT-REVIEW-6: a three-digit move number fits its column ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = (sel) => { const i = css.indexOf('\n' + sel + ' {'); return i < 0 ? '' : css.slice(i, css.indexOf('}', i)); };
    const track = parseFloat((/grid-template-columns:\s*([\d.]+)px/.exec(rule('.rv-mrow')) || [])[1]);
    const pad = (/padding:\s*([^;]+);/.exec(rule('.rv-mnum')) || [])[1] || '';
    const parts = pad.trim().split(/\s+/).map(parseFloat), side = parts.length === 1 ? 2 * parts[0] : parts.length === 4 ? parts[1] + parts[3] : 2 * parts[1];
    // measured in the rig: "100" in the 12px tabular digits is 23px wide; the cell clips with an ellipsis
    ok('VIS-CSS-22: the number column leaves room for "100"', track - side >= 23, {track, pad}); }
// ---- audit 3.1.343 VIS-CSS-20: Game Review's toggles line up like the Settings ones, dot and word at the left ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const opt = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const tgl = (src) => [...src.matchAll(/([^{}]*label\.set-tgl[^{}]*)\{([^}]*)\}/g)].filter(m => /justify-content/.test(m[2])).map(m => m[1].trim());
    ok('VIS-CSS-20: no Game Review rule re-aligns a toggle label that Settings leaves at the left', tgl(css).length === 0 && tgl(opt).length === 0, [tgl(css), tgl(opt)]); }
// ---- audit 3.1.343 SHOT-REVIEW-19: above 1100px every plain Analysis control shares the "Review with" width ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const media = (q) => { const i = css.indexOf(`@media (${q}) {`); return i < 0 ? '' : css.slice(i, css.indexOf('\n}', i)); };
    const mode = +((/#rv-analysis \.set-ctl:has\(> #rv_mode\) \{ flex-basis: (\d+)px; \}/.exec(media('min-width: 761px')) || [])[1]);
    const rest = +((/#rv-analysis \.set-ctl:not\(\.rv-oneline\):not\(\.rv-budget\):not\(:has\(> \.set-btn\)\):not\(:has\(> \.set-ta\)\) \{ flex-basis: (\d+)px; \}/.exec(media('min-width: 1101px')) || [])[1]);
    // measured in the rig at 1440: "Review with" started at x 883, Preset and Explain at 939
    ok('SHOT-REVIEW-19: the plain Analysis controls take the "Review with" width above 1100px', mode >= 290 && rest === mode, [mode, rest]);
    ok('SHOT-REVIEW-19: ...and #rv_mode has no fixed width of its own that would outgrow its cell', !/#rv_mode\s*\{[^}]*width/.test(css)); }
// ---- audit 3.1.343 SHOT-REVIEW-3 / VIS-I18N-3: Game Review's controls, consent dialog and report follow the UI language ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const LANGS = ['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'zh'];
    const locs = Object.fromEntries(LANGS.map(l => [l, JSON.parse(fs.readFileSync(`${ROOT}/src/i18n/locales/${l}.json`, 'utf8'))]));
    const unesc = (s) => s.replace(/\\u([0-9a-f]{4})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\n/g, '\n').replace(/\\'/g, "'");
    // every literal tr('key', 'English') the page calls: present in all 14 locales, its English the same as en.json
    const calls = [...rsrc.matchAll(/\btr\('([\w.]+)', '((?:[^'\\]|\\.)*)'/g)].map(m => [m[1], unesc(m[2])]);
    const dyn = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced', 'inaccuracy', 'mistake', 'miss', 'blunder', 'ungraded']
        .map(k => 'rv.class.' + k).concat(['opening', 'middlegame', 'endgame'].map(k => 'rv.phase.' + k));
    const missing = [...new Set(calls.map(c => c[0]).concat(dyn))].flatMap(k => LANGS.filter(l => typeof locs[l][k] !== 'string').map(l => `${l}:${k}`));
    ok('SHOT-REVIEW-3: every key review.js translates exists in all 14 locales', calls.length > 70 && !missing.length, missing.slice(0, 10));
    const drift = calls.filter(([k, d]) => locs.en[k] !== undefined && locs.en[k] !== d).map(c => c[0]);
    ok('SHOT-REVIEW-3: ...and each English fallback in review.js matches en.json', !drift.length, drift);
    const htmlKeys = [...html.matchAll(/data-i18n(?:-tip|-ph|-title)?="([^"]+)"/g)].map(m => m[1]);
    const hMissing = [...new Set(htmlKeys)].flatMap(k => LANGS.filter(l => typeof locs[l][k] !== 'string').map(l => `${l}:${k}`));
    ok('SHOT-REVIEW-3: every data-i18n key in review.html exists in all 14 locales', !hMissing.length, hMissing.slice(0, 10));
    // no visible English left without a key: row labels, options, worded buttons, the consent dialog, the nav titles
    const bareLabels = [...html.matchAll(/<span class="tooltipped"[^>]*>\s*([^<]+)/g)].map(m => m[1].trim());
    ok('VIS-I18N-3: no row label is a bare English tooltipped span', !bareLabels.length, bareLabels);
    // the site names are proper nouns; Normal/High are written by wireCpuUse; Maia bands are numbers
    const bareOpts = [...html.matchAll(/<option value="([^"]*)"(?![^>]*data-i18n)[^>]*>([^<]*)</g)]
        .filter(m => !['chesscom', 'lichess', 'normal', 'high'].includes(m[1])).map(m => m[2]);
    ok('VIS-I18N-3: every option outside the site names and the CPU levels has a key', !bareOpts.length, bareOpts);
    // rv_ee_update, rv_sf_get and rv_ccr_accept are written by review.js (version, build, countdown)
    const bareBtns = [...html.matchAll(/<button id="(\w+)"(?![^>]*data-i18n=)[^>]*>([^<]*)<\/button>/g)]
        .filter(m => /[A-Za-z]/.test(m[2].replace(/&\w+;/g, '')) && !['rv_ee_update', 'rv_sf_get', 'rv_ccr_accept'].includes(m[1])).map(m => m[1]);
    ok('VIS-I18N-3: every worded button has a key, apart from the three review.js labels', !bareBtns.length, bareBtns);
    ok('VIS-I18N-3: the consent dialog, the username box, the eval bar, the nav arrows and the 4-player header are keyed',
       /<h4 [^>]*data-i18n="rv\.consent_h">/.test(html) && /<p [^>]*data-i18n="rv\.consent_body">/.test(html) && /data-i18n-ph="rv\.user_ph"/.test(html)
       && /data-i18n-title="rv\.evaluation"/.test(html) && ['start', 'prev', 'next', 'end'].every(k => html.includes(`data-i18n-title="rv.nav_${k}"`))
       && /<h3 data-i18n="rv\.4pc_h"/.test(html));
    // run the real code under a German lookup: the consent countdown and the grade names follow the language
    const de = locs.de;
    const deT = (k, d, v) => String(k in de ? de[k] : d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m));
    try {
        const timers = [];
        const el = () => ({disabled: false, textContent: '', onclick: null, classList: {add() {}, remove() {}}, showModal() {}, close() {}, focus() {}});
        const dom = {rv_ccr_consent: el(), rv_ccr_accept: el(), rv_ccr_decline: el()};
        const c = vm.createContext({MephistoI18n: {t: deT}, String, $: (id) => dom[id], cfg: () => false, setCfg() {},
            setInterval: (f) => { timers.push(f); return 1; }, clearInterval() {}, Promise});
        vm.runInContext(['tr', 'CLASS_LABEL', 'classLabel', 'UNGRADED', 'shownClass', 'shownLabel', 'phaseLabel', 'ccrConsent'].map(n => declSrc(rsrc, n)).join('\n'), c);
        vm.runInContext('ccrConsent()', c);
        const first = dom.rv_ccr_accept.textContent;
        for (let i = 0; i < 10; i++) timers[0]();
        ok('VIS-I18N-3: the consent countdown runs in the UI language', first === 'Verstanden (10)' && dom.rv_ccr_accept.textContent === 'Verstanden',
           [first, dom.rv_ccr_accept.textContent]);
        const got = vm.runInContext('[shownLabel("blunder"), shownLabel(UNGRADED), classLabel("inaccuracy"), phaseLabel("middlegame")]', c);
        ok('SHOT-REVIEW-3: the grade and phase names on the page are the German ones',
           JSON.stringify(got) === JSON.stringify(['Grober Fehler', 'Nicht bewertet', 'Ungenauigkeit', 'Mittelspiel']), got);
        ok('SHOT-REVIEW-3: ...while the share card keeps its English table', vm.runInContext('CLASS_LABEL.blunder', c) === 'Blunder'
           && /labels: CLASS_LABEL,/.test(rsrc));
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-3 threw: ' + (e && e.message || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-11: the table of contents lists only the sections on screen, the 4-player one included ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rsrc = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const toc = html.slice(html.indexOf('<ul id="toc"'), html.indexOf('</ul>', html.indexOf('<ul id="toc"')));
    const links = [...toc.matchAll(/<li( class="hidden")?><a href="#([\w-]+)"/g)].map(m => [m[2], !!m[1]]);
    const spies = [...html.matchAll(/<section id="([\w-]+)" class="([^"]*)"/g)].filter(m => /\bscrollspy\b/.test(m[2])).map(m => [m[1], /\bhidden\b/.test(m[2])]);
    ok('SHOT-REVIEW-11: every scrollspy section has a ToC entry and back, the 4-player review included',
       spies.some(s => s[0] === 'rv-4pc') && JSON.stringify(spies.map(s => s[0]).sort()) === JSON.stringify(links.map(l => l[0]).sort()), [spies, links]);
    ok('SHOT-REVIEW-11: ...and each entry starts hidden exactly when its section does',
       links.every(([id, h]) => spies.find(s => s[0] === id)?.[1] === h), links);
    // the real syncToc/watchToc on a stub DOM: entries follow their sections through every class change
    try {
        const mkCls = (on) => { const s = new Set(on ? ['hidden'] : []); return {toggle: (k, v) => (v ? s.add(k) : s.delete(k)), add: (k) => s.add(k), remove: (k) => s.delete(k), contains: (k) => s.has(k)}; };
        const ids = links.map(l => l[0]);
        const secs = Object.fromEntries(ids.map(id => [id, {id, classList: mkCls(id !== 'rv-game' && id !== 'rv-analysis')}]));
        const anchors = ids.map(id => ({getAttribute: () => '#' + id, parentElement: {classList: mkCls(false)}}));
        let observer = null; const watched = [];
        const c = vm.createContext({document: {querySelectorAll: () => anchors, getElementById: (id) => secs[id] || null},
            MutationObserver: class { constructor(f) { observer = f; } observe(el, o) { watched.push([el.id, o.attributeFilter.join()]); } }});
        vm.runInContext(declSrc(rsrc, 'syncToc') + '\n' + declSrc(rsrc, 'watchToc') + '\nwatchToc();', c);
        const shown = () => anchors.filter(a => !a.parentElement.classList.contains('hidden')).map(a => a.getAttribute().slice(1));
        ok('SHOT-REVIEW-11: before a run only Game and Analysis are listed', shown().join() === 'rv-game,rv-analysis', shown());
        ok('SHOT-REVIEW-11: ...and every listed section is watched for its class', watched.length === ids.length && watched.every(w => w[1] === 'class'), watched);
        secs['rv-report'].classList.remove('hidden'); secs['rv-indicators'].classList.remove('hidden'); observer();
        ok('SHOT-REVIEW-11: a plain review adds Report and Fair-play, not Across games or Strength',
           shown().join() === 'rv-game,rv-analysis,rv-report,rv-indicators', shown());
        secs['rv-report'].classList.add('hidden'); secs['rv-indicators'].classList.add('hidden'); secs['rv-4pc'].classList.remove('hidden'); observer();
        ok('SHOT-REVIEW-11: a 4-player run lists its own section instead', shown().join() === 'rv-game,rv-analysis,rv-4pc', shown());
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-11 threw: ' + (e && e.message || e)); }
    ok('SHOT-REVIEW-11: the page wires it on open', /M\.Tooltip\.init\([^\n]*\n\s*watchToc\(\);/.test(rsrc));
}
// ---- audit 3.1.343 REVIEW1-RARE-2: a fairy game decided on the board grades its deciding move from the PGN result ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const c = {console: {log() {}}}; c.self = c; vm.createContext(c);
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
        vm.runInContext('const Core = self.MephistoReviewCore; function cfg() { return null; }\nfunction countClasses() { return {}; }\n'
            + declSrc(rj, 'RV_FAIRY_ONLY') + '\n' + declSrc(rj, 'LOSS_CAP') + '\n' + declSrc(rj, 'assemble'), c);
        // White's last move ends the game; Fairy-Stockfish gave the final position no line (parseInfo drops a pv-less one)
        const run = (variant, result, lastLines) => vm.runInContext(`(() => {
            const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
            const positions = [{fen, turn: 'w', lines: [{cp: 250, mate: null, pv: ['g1f3']}, {cp: 200, mate: null, pv: ['b1c3']}], depth: 10},
                               {fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2', turn: 'b', lines: ${JSON.stringify(lastLines)}, depth: 0}];
            const moves = [{san: 'Nf3', uci: 'g1f3', color: 'w', ply: 0}];
            const r = assemble({tags: {Result: ${JSON.stringify(result)}}, result: ${JSON.stringify(result)}}, positions, moves, {plies: 0}, {variant: ${JSON.stringify(variant)}, multipv: 2});
            return {klass: moves[0].klass || null, acc: moves[0].acc ?? null, cp: positions[1].lines[0]?.cp ?? null, accW: r.accuracy.w};
        })()`, c);
        const MATE = vm.runInContext('Core.MATE_CP', c);
        const won = run('3check', '1-0', []);
        ok('REVIEW1-RARE-2: a three-check win by the last move grades that move and scores the end as mate',
           !!won.klass && won.acc > 99 && won.cp === MATE && won.accW > 99, won);
        const lost = run('crazyhouse', '0-1', []), drawn = run('atomic', '1/2-1/2', []);
        ok('REVIEW1-RARE-2: ...a 0-1 end scores mate for Black, a 1/2-1/2 end 0', lost.cp === -MATE && drawn.cp === 0 && !!lost.klass && !!drawn.klass, [lost, drawn]);
        const open = run('kingofthehill', '*', []), chess = run('chess', '1-0', []);
        ok('REVIEW1-RARE-2: an unfinished fairy game and a standard game make no claim from the result',
           open.klass === null && open.cp === null && chess.klass === null && chess.cp === null, [open, chess]);
        const searched = run('horde', '1-0', [{cp: 40, mate: null, pv: ['b8c6']}]);
        ok('REVIEW1-RARE-2: an end the engine did score keeps its own score', searched.cp === 40, searched);
    } catch (e) { fails++; console.log('FAIL REVIEW1-RARE-2 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-15: the review page's visible text uses one dash style, never a typewriter '--' or an em dash ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const bad = [];
    for (const f of ['review.js', 'review-core.js']) {
        fs.readFileSync(ROOT + '/src/options/pages/review/' + f, 'utf8').split('\n').forEach((l, i) => {
            const code = l.replace(/^\s*(\/\/|\*|\/\*).*$/, '').replace(/\s\/\/\s.*$/, '');   // comments may keep their '--'
            if (/[\w)] -- \w/.test(code) || /—/.test(code)) bad.push(`${f}:${i + 1}`);
        });
    }
    ok('REVIEW1-VIS-15: no visible review string writes " -- " or an em dash', bad.length === 0, bad);
}
// ---- audit 3.1.343 REVIEW1-RARE-3: the bar plans only the strength sweep that can run, and a dead human pass leaves the total ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // the REAL runReview and strengthKind; a 15-ply game, Maia 3's 21 bands, strength on
    const run = async ({bookPlies = 0, humanDiesAt = null, cfgStrength = true, runStrength = true, forced = 0} = {}) => {
        const store = {rv_book: true, rv_human: 'maia3', rv_strength: cfgStrength};
        const c = vm.createContext({console: {log() {}}, Promise, Error, Object, Math, String, Array});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        // the first `forced` positions have one legal move: strengthUsable drops those moves
        c.Core = {onlyLegalMove: c.MephistoClassify.onlyLegalMove};
        c.Chess = class { constructor(v, fen) { this.fen = fen; } moves() { return +this.fen.slice(1) < forced ? ['a'] : ['a', 'b']; } };
        vm.runInContext('var cancel = false;\n' + ['tr', 'STRENGTH_MIN_MOVES', 'strengthKind', 'runReview'].map(n => declSrc(rj, n)).join('\n'), c);
        let atSweep = null;
        Object.assign(c, {cfg: (k) => store[k], note() {}, fillThinkTime() {}, incrementFromTimeControl: () => 0,
            buildPositions: () => ({positions: Array.from({length: 16}, (_, i) => ({fen: 'f' + i, turn: i % 2 ? 'b' : 'w'})),
                                    moves: Array.from({length: 15}, (_, i) => ({uci: 'e2e4', ply: i, color: i % 2 ? 'b' : 'w'}))}),
            lookupOpening: async () => ({name: 'x', plies: bookPlies}), strengthBands: () => Array.from({length: 21}, (_, i) => 600 + 100 * i),
            assemble: () => ({}), strengthPass: async () => { atSweep = last; return null; }});
        let human = 0, last = 0;
        const rig = {opts: {variant: 'chess', humanKind: 'maia3', strength: runStrength},
            engines: [{analyse: async () => ({lines: [], depth: 1})}],
            human: {analyse: async () => { if (++human === humanDiesAt) throw new Error('net failed'); return {lines: []}; }}};
        await c.runReview({tags: {}}, rig, (f) => { last = f; });
        return atSweep;
    };
    try {
        const book = await run({bookPlies: 10});
        ok('REVIEW1-RARE-3: a sweep too short to run (5 moves past the book) is not in the total: the passes fill the bar',
           Math.abs(book - 1) < 1e-9, book);
        const full = await run();
        ok('REVIEW1-RARE-3: ...a sweep that can run is still planned in full (31 of 31 + 21 x 15)', Math.abs(full - 31 / 346) < 1e-9, full);
        const off = await run({cfgStrength: true, runStrength: false});
        ok('REVIEW1-RARE-3: the run reads its own strength switch, not the setting as it is now', Math.abs(off - 1) < 1e-9, off);
        const dead = await run({bookPlies: 10, humanDiesAt: 4});
        ok('REVIEW1-RARE-3: a human pass that dies takes its unanswered moves out of the total', Math.abs(dead - 1) < 1e-9, dead);
        const forced = await run({forced: 10});
        ok('REVIEW1-RARE-3: a sweep that forced moves leave too short (15 past the book, 10 forced) is not in the total either',
           Math.abs(forced - 1) < 1e-9, forced);
        const fewForced = await run({forced: 2});
        ok('REVIEW1-RARE-3: ...and a forced move is left out of a planned sweep (31 of 31 + 21 x 13)', Math.abs(fewForced - 31 / 304) < 1e-9, fewForced);
    } catch (e) { fails++; console.log('FAIL REVIEW1-RARE-3 threw: ' + (e && e.stack || e)); }
    ok('REVIEW1-RARE-3: startRig snapshots the strength switch', /opts\.strength = !!cfg\('rv_strength'\);/.test(rj));
})();
// ---- audit 3.1.343 REVIEW1-VIS-5: the 4-player header names an eliminated seat, not its letter ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const c = vm.createContext({console: {log() {}}}); c.self = c;
        vm.runInContext(`
            const els = {};
            const $ = (id) => (els[id] ||= {textContent: '', innerHTML: '', classList: {add(){}, remove(){}}, querySelectorAll(){ return []; }});
            const esc = s => String(s); function show4pcPly(){}
            self.Mephisto4PC = {scoreText: (cp) => cp == null ? null : String(cp)};
            ` + ['tr', 'fourpcReport', 'render4pc'].map(n => declSrc(rj, n)).join('\n') + `
            fourpcReport = {variant: 'FFA', frames: [{}, {}, {}], tags: {}, groupNames: [], counts: [], accuracy: [], moves: [],
                            terminations: [{seat: 'G', reason: 'checkmate'}, {seat: 'R', reason: 'resign'}, {seat: '?', reason: 'timeout'}],
                            seatName: {R: 'Red', B: 'Blue', Y: 'Yellow', G: 'Green'}};
            render4pc();
            self.head = $('rv4_head').textContent;`, c);
        ok('REVIEW1-VIS-5: terminations read "Green checkmate, Red resign"; an unknown seat keeps its own text',
           /Green checkmate, Red resign, \? timeout$/.test(c.head), c.head);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-5 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-15 + REVIEW1-VIS-4: 4-player cards in the report's readable shades, labels not keys, a board that fits, signed scores ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const c = vm.createContext({console: {log() {}}}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        vm.runInContext(`
            const els = {};
            const $ = (id) => (els[id] ||= {textContent: '', innerHTML: '', classList: {add(){}, remove(){}}, querySelectorAll(){ return []; }});
            const esc = s => String(s); function show4pcPly(){}
            ` + ['tr', 'CLASS_LABEL', 'classLabel', 'fourpcReport', 'render4pc'].map(n => declSrc(rj, n)).join('\n') + `
            fourpcReport = {variant: 'Teams', frames: [{}, {}], tags: {}, teamNames: ['Red & Yellow', 'Blue & Green'],
                            counts: [{blunder: 2, inaccuracy: 1}, {}], accuracy: [80, 90], seatName: {},
                            moves: [{ply: 0, seatName: 'Red', token: 'h2-h3', klass: 'inaccuracy', teamCpAfter: 35}]};
            render4pc();
            self.teams = $('rv4_teams').innerHTML; self.moves = $('rv4_moves').innerHTML;`, c);
        ok('SHOT-REVIEW-15: the team card counts read "Blunder 2" in the report\'s rv-c text shade, no inline chess.com colour',
           /<span class="rv4-count rv-c-blunder">Blunder 2<\/span> · <span class="rv4-count rv-c-inaccuracy">Inaccuracy 1<\/span>/.test(c.teams)
           && !/style="color:/.test(c.teams), c.teams);
        ok('SHOT-REVIEW-15: the move badge shows the class label, and the score its sign',
           />Inaccuracy<\/span>/.test(c.moves) && /rv4-cp">\+0\.35</.test(c.moves), c.moves);
        const M = c.Mephisto4PC;
        ok('SHOT-REVIEW-15: scoreText signs pawns as the two-player report does', M.scoreText(35) === '+0.35' && M.scoreText(0) === '+0.00' && M.scoreText(-130) === '-1.30', [35, 0, -130].map(M.scoreText));
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-15 threw: ' + (e && e.stack || e)); }
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    ok('SHOT-REVIEW-15: the board shrinks with its column (max 448px) and the counts take the --rv-t shade',
       /\.rv4-boardwrap \{[^}]*flex: 0 1 448px;[^}]*min-width: 0;/.test(css) && /\.rv4-board \{[^}]*width: 100%;[^}]*max-width: 448px;[^}]*aspect-ratio: 1;/.test(css)
       && !/\.rv4-board \{[^}]*height: 448px/.test(css) && /\.rv4-team \.rv4-count \{[^}]*color: var\(--rv-t\)/.test(css));
}
// ---- audit 3.1.343 SHOT-REVIEW-15 follow-up: the 4-player board redraws when its column changes width ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        // the REAL watch4pcBoardSize and show4pcPly over a fake host and ResizeObserver
        const c = vm.createContext({console: {log() {}}}); c.self = c;
        vm.runInContext(`
            let width = 448, connected = true, resized = 0, observers = [];
            const host = {get isConnected() { return connected; }, getBoundingClientRect: () => ({width})};
            const els = {rv4_board: host};
            const $ = (id) => (els[id] ||= {textContent: '', innerHTML: '', classList: {add(){}, remove(){}}, querySelectorAll: () => []});
            class ResizeObserver { constructor(cb) { this.cb = cb; observers.push(this); } observe() {} }
            const tr = (k, d) => d; const esc = s => String(s);
            self.MephistoBoard4PC = function () { return {position() {}, resize() { resized++; }}; };
            self.Mephisto4PC = {scoreText: () => null};
            ` + ['fourpcReport', 'board4pc', 'watch4pcBoardSize', 'show4pcPly'].map(n => declSrc(rj, n)).join('\n') + `
            fourpcReport = {frames: [{fen4: 'x', turn: 'r'}, {fen4: 'y', turn: 'b'}], evals: [{}, {}], seatName: {r: 'Red', b: 'Blue'}, moves: []};
            show4pcPly(0); show4pcPly(1);
            const fire = (w) => { width = w; observers.forEach(o => o.cb()); return resized; };
            self.res = [observers.length, fire(448), fire(420), fire(421), fire(448)];
            connected = false; self.res.push(fire(300));`, c);
        ok('SHOT-REVIEW-15: one observer per board host; a width change redraws the 4-player board, a 1px jitter and a detached host do not',
           JSON.stringify(c.res) === JSON.stringify([1, 0, 1, 1, 2, 2]), c.res);
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-15 resize threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-CSS-25: the 4-player move badge takes the 2-player report's rv-c palette, not chess.com's fills ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const c = vm.createContext({console: {log() {}}}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        vm.runInContext(`
            const els = {};
            const $ = (id) => (els[id] ||= {textContent: '', innerHTML: '', classList: {add(){}, remove(){}}, querySelectorAll(){ return []; }});
            const esc = s => String(s); function show4pcPly(){}
            ` + ['tr', 'CLASS_LABEL', 'classLabel', 'fourpcReport', 'render4pc'].map(n => declSrc(rj, n)).join('\n') + `
            fourpcReport = {variant: 'Teams', frames: [{}, {}, {}], tags: {}, teamNames: ['Red & Yellow', 'Blue & Green'],
                            counts: [{}, {}], accuracy: [80, 90], seatName: {},
                            moves: [{ply: 0, seatName: 'Red', token: 'h2-h3', klass: 'blunder', teamCpAfter: -300},
                                    {ply: 1, seatName: 'Blue', token: 'b7-c7', klass: 'best', teamCpAfter: -300}]};
            render4pc();
            self.moves = $('rv4_moves').innerHTML;`, c);
        const fills = Object.values(c.MephistoClassify.CLASS_COLOR);
        ok('VIS-CSS-25: the 4-player badges carry the rv-c class of their verdict and no inline chess.com fill',
           /<span class="rv4-klass rv-c-blunder">Blunder<\/span>/.test(c.moves) && /<span class="rv4-klass rv-c-best">Best<\/span>/.test(c.moves)
           && !/style=/.test(c.moves) && !fills.some(f => c.moves.includes(f)), c.moves);
    } catch (e) { fails++; console.log('FAIL VIS-CSS-25 threw: ' + (e && e.stack || e)); }
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    const rule = (/\.rv4-klass \{[^}]*\}/.exec(css) || [''])[0];
    ok('VIS-CSS-25: the badge is outlined in --rv-c with --rv-t text (4.5:1 in both themes)',
       /border: 1px solid var\(--rv-c\)/.test(rule) && /color: var\(--rv-t\)/.test(rule) && !/#12210a/.test(rule), rule);
}
// ---- audit 3.1.343 REVIEW1-VIS-6: 4-player accuracy always one decimal, and the best move in the move list's PGN4 notation ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // Tetrarch's classic start (rK h1, rQ g1, rN j1)
    const START = 'R-0,0,0,0-1,1,1,1-1,1,1,1-0,0,0,0-0-3,yR,yN,yB,yK,yQ,yB,yN,yR,3/3,yP,yP,yP,yP,yP,yP,yP,yP,3/14/' +
        'bR,bP,10,gP,gR/bN,bP,10,gP,gN/bB,bP,10,gP,gB/bK,bP,10,gP,gQ/bQ,bP,10,gP,gK/bB,bP,10,gP,gB/' +
        'bN,bP,10,gP,gN/bR,bP,10,gP,gR/14/3,rP,rP,rP,rP,rP,rP,rP,rP,3/3,rR,rN,rB,rQ,rK,rB,rN,rR,3';
    try {
        const c = vm.createContext({console: {log() {}}}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        const M = c.Mephisto4PC;
        const got = [['j1i3'], ['h2h4'], ['b4c4'], ['g1g5'], ['h2h3r'], ['h7h12'], ['a1a2'], ['zz'], [null]].map(([mv]) => M.moveToken(START, mv));
        ok('REVIEW1-VIS-6: moveToken writes the engine move as PGN4 long algebraic (piece, -/x, =promotion), raw when the square is empty',
           JSON.stringify(got) === JSON.stringify(['Nj1-i3', 'h2-h4', 'b4-c4', 'Qg1-g5', 'h2-h3=R', 'h7h12', 'a1a2', 'zz', null]), got);
        ok('REVIEW1-VIS-6: a piece on the target square makes it a capture, a dead piece too',
           M.moveToken(START, 'h1h2') === 'Kh1xh2' && M.moveToken(START.replace('bR,bP,10,gP,gR/bN', 'bR,bP,10,gP,dR/bN'), 'm11n11') === 'm11xn11',
           [M.moveToken(START, 'h1h2'), M.moveToken(START.replace('bR,bP,10,gP,gR/bN', 'bR,bP,10,gP,dR/bN'), 'm11n11')]);
        vm.runInContext(`
            const els = {};
            const $ = (id) => (els[id] ||= {textContent: '', innerHTML: '', classList: {add(){}, remove(){}}, querySelectorAll(){ return []; }});
            const esc = s => String(s);
            self.MephistoBoard4PC = function () { return {position() {}, resize() {}}; };
            ` + ['tr', 'CLASS_LABEL', 'classLabel', 'fourpcReport', 'board4pc', 'watch4pcBoardSize', 'show4pcPly', 'render4pc'].map(n => declSrc(rj, n)).join('\n') + `
            fourpcReport = {variant: 'Teams', frames: [{fen4: ${JSON.stringify(START)}, turn: 'R'}, {fen4: ${JSON.stringify(START)}, turn: 'B'}],
                            evals: [{teamCp: 20, best: 'j1i3', mover: 'R'}, {}], tags: {}, teamNames: ['Red & Yellow', 'Blue & Green'],
                            counts: [{}, {}], accuracy: [90, 87.3], seatName: {R: 'Red', B: 'Blue'}, moves: []};
            render4pc(); show4pcPly(0);
            self.teams = $('rv4_teams').innerHTML; self.line = $('rv4_evalline').textContent;`, c);
        ok('REVIEW1-VIS-6: both team cards print accuracy to one decimal ("90.0%" beside "87.3%")',
           /rv4-acc">90\.0%</.test(c.teams) && /rv4-acc">87\.3%</.test(c.teams), c.teams);
        ok('REVIEW1-VIS-6: the eval line names the best move as the move list writes it', /best Nj1-i3$/.test(c.line), c.line);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-6 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-A11Y-11 + REVIEW1-RARE-5: the chess.com caution is a modal dialog, and its Run button is off while it counts down ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    ok('VIS-A11Y-11: the caution is a <dialog> named by its heading and paragraph',
       /<dialog id="rv_ccr_consent" [^>]*aria-labelledby="rv_ccr_consent_h"[^>]*aria-describedby="rv_ccr_consent_p"/.test(html)
       && /<h4 id="rv_ccr_consent_h"/.test(html) && /<p id="rv_ccr_consent_p"/.test(html) && !/class="ccr-modal hidden"/.test(html));
    try {
        // the real gate over a fake dialog: showModal, focus on Cancel, Esc declines
        const timers = [], log = [];
        const el = (id) => ({id, disabled: false, textContent: '', onclick: null, open: false,
            showModal() { this.open = true; log.push('modal'); }, close() { this.open = false; log.push('close'); }, focus() { log.push('focus:' + id); }});
        const dom = {rv_ccr_consent: el('rv_ccr_consent'), rv_ccr_accept: el('rv_ccr_accept'), rv_ccr_decline: el('rv_ccr_decline')};
        const c = vm.createContext({String, Promise, $: (id) => dom[id], cfg: () => false, setCfg() {},
            setInterval: (f) => { timers.push(f); return timers.length; }, clearInterval() {}});
        vm.runInContext(['tr', 'ccrConsent'].map(n => declSrc(rj, n)).join('\n'), c);
        const p = vm.runInContext('ccrConsent()', c);
        ok('VIS-A11Y-11: the gate opens modal (inert page, Tab trapped) with focus on Cancel',
           dom.rv_ccr_consent.open && log.join() === 'modal,focus:rv_ccr_decline' && dom.rv_ccr_accept.disabled, log);
        const esc = {prevented: false, preventDefault() { this.prevented = true; }};
        dom.rv_ccr_consent.oncancel(esc);
        ok('VIS-A11Y-11: Esc declines and closes the dialog', (await p) === false && !dom.rv_ccr_consent.open && esc.prevented
           && dom.rv_ccr_consent.oncancel === null && dom.rv_ccr_accept.onclick === null);
    } catch (e) { fails++; console.log('FAIL VIS-A11Y-11 gate threw: ' + (e && e.stack || e)); }
    try {
        // the real Run handler: the button is already off when the gate opens, and back on after a decline
        const el = (id) => ({id, value: '', textContent: '', disabled: false, scrollIntoView() {}, focused: false, focus() { this.focused = true; },
            addEventListener(ev, f) { this.click = f; }, classList: {add() {}, remove() {}, toggle() {}, contains: () => false}});
        const d = {}; const dom = new Proxy(d, {get: (o, k) => (o[k] = o[k] || el(k))});
        let offAtGate = null;
        const c = vm.createContext({console: {warn() {}}, JSON, Math, String, Promise, $: (id) => dom[id],
            games: [{}], gameText: () => '1. e4 *', ccrConsent: async () => { offAtGate = dom.rv_ccr_run.disabled; return false; },
            buildCcrGame: () => ({}), renderBatch() {}, CCR_TIER_SENT: 'Standard',
            MephistoI18n: {errText: (k) => k, t: (k, dd, v) => String(dd).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))},
            chrome: {runtime: {sendMessage: async () => ({})}}});
        vm.runInContext('var running = false, report = null, batchReports = null, ccrJson = "", ccrLastError = "", ccrLastDetail = "";\nlet ccrInFlight = false;\n'
            + ['tr', 'awayStatus', 'statusLine', 'ccrPaneAway', 'ccrPane'].map(n => declSrc(rj, n)).join('\n') + '\n\n'
            + clickWiring(rj, 'rv_ccr_run'), c);
        await dom.rv_ccr_run.click();
        ok('REVIEW1-RARE-5: the Run button is off before the gate opens, so a second press cannot start a second countdown',
           offAtGate === true, offAtGate);
        ok('REVIEW1-RARE-5: ...and on again, with focus back, after a decline',
           dom.rv_ccr_run.disabled === false && dom.rv_ccr_run.focused && /Cancelled/.test(dom.rv_ccr_status.textContent),
           [dom.rv_ccr_run.disabled, dom.rv_ccr_run.focused, dom.rv_ccr_status.textContent]);
    } catch (e) { fails++; console.log('FAIL REVIEW1-RARE-5 handler threw: ' + (e && e.stack || e)); }
    try {
        // onKey: an arrow pressed inside the open dialog does not step the board behind it
        const c = vm.createContext({});
        vm.runInContext('let report = {positions: [1, 2, 3]}, retry = null, cursor = 1, steps = [];\n'
            + 'const $ = () => ({}); const showPly = (n) => steps.push(n); const stepMistake = () => steps.push("m");\n'
            + declSrc(rj, 'onKey'), c);
        const key = (inDialog) => ({key: 'ArrowRight', target: {matches: () => false, closest: (q) => (inDialog && q === 'dialog[open]' ? {} : null)}, preventDefault() {}});
        vm.runInContext('onKey', c)(key(true));
        const inside = vm.runInContext('steps.length', c);
        vm.runInContext('onKey', c)(key(false));
        ok('REVIEW1-RARE-5: an arrow key inside the open caution leaves the board alone; outside it still steps',
           inside === 0 && vm.runInContext('steps.length', c) === 1, [inside, vm.runInContext('steps.length', c)]);
    } catch (e) { fails++; console.log('FAIL REVIEW1-RARE-5 onKey threw: ' + (e && e.stack || e)); }
})().catch(e => { fails++; console.log('FAIL VIS-A11Y-11 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.343 REVIEW1-VIS-12: a long run's ETA reads in hours, and drops the seconds past ten minutes ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const now = {t: 1e9};
        const ctx = vm.createContext({Date: {now: () => now.t}, Math, String});
        vm.runInContext(['tr', 'eta', 'etaText'].map(n => declSrc(rj, n)).join('\n').replace('const eta', 'var eta'), ctx);
        // at 50% the time left equals the time spent
        const left = (spent) => { vm.runInContext('eta.t0 = 0; eta.last = 1;', ctx); vm.runInContext('etaText(0.5)', ctx); now.t += spent * 1000; return vm.runInContext('etaText(0.5)', ctx); };
        const got = [45, 380, 1265, 3590, 11225, 3600 * 26].map(left);
        // merged with VIS-FORMATS-12: the stopwatch form stays (as the tablebase download writes it), the words are translated
        ok('REVIEW1-VIS-12: a long run reads in hours as a stopwatch (~3:07:05), never "~187m 05s"',
           JSON.stringify(got) === JSON.stringify([' · ~0:45 left', ' · ~6:20 left', ' · ~21:05 left', ' · ~59:50 left', ' · ~3:07:05 left', ' · ~26:00:00 left']), got);
        const locs = Object.fromEntries(['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'zh']
            .map(l => [l, JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'))]));
        const bad = [];
        for (const [l, d] of Object.entries(locs))
            if (!d['rv.eta_left'] || !d['rv.eta_left'].includes('{t}') || (l !== 'en' && d['rv.eta_left'] === locs.en['rv.eta_left'])) bad.push(l);
        ok('REVIEW1-VIS-12: "~{t} left" is translated in all 14 locales and keeps its placeholder', !bad.length, bad);
        const de = vm.createContext({Date: {now: () => now.t}, Math, String});
        vm.runInContext(declSrc(rj, 'eta').replace('const eta', 'var eta') + '\n' + declSrc(rj, 'etaText')
            + '\nfunction tr(k, d, v) { return ' + JSON.stringify(locs.de['rv.eta_left']) + '.replace("{t}", v.t); }', de);
        vm.runInContext('eta.t0 = 0; eta.last = 1; etaText(0.5)', de); now.t += 380 * 1000;
        ok('REVIEW1-VIS-12: ...and a German panel reads it in German', vm.runInContext('etaText(0.5)', de) === ' · noch ca. 6:20', vm.runInContext('etaText(0.5)', de));
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-12 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-14: the eval bar writes a mate as the lines do, and every minus is the same glyph ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const el = () => ({textContent: '', style: {}, classList: {toggle() {}, remove() {}}, closest: () => null});
        const dom = {rv_evalfill: el(), rv_evallabel: el()};
        const MATE_CP = 100000;
        const ctx = vm.createContext({Math, String, flipped: false, $: (id) => dom[id], Core: {MATE_CP, isMateScore: (cp) => Math.abs(cp) >= MATE_CP - 1000,
            clamp: (v, a, b) => Math.max(a, Math.min(b, v))}});
        vm.runInContext(['evalLabel', 'scoreText', 'renderEvalBar'].map(n => declSrc(rj, n)).join('\n'), ctx);
        const bar = (cp) => { vm.runInContext(`renderEvalBar({lines: [{cp: ${cp}}]})`, ctx); return dom.rv_evallabel.textContent; };
        const lines = (cp) => vm.runInContext(`scoreText(${cp})`, ctx);
        const got = [MATE_CP - 3, -(MATE_CP - 3), -MATE_CP].map(cp => [bar(cp), lines(cp)]);
        ok('REVIEW1-VIS-14: a mate reads #3 / #-3 on the bar exactly as in the lines', JSON.stringify(got) === JSON.stringify([['#3', '#3'], ['#-3', '#-3'], ['#-0', '#-0']]), got);
        ok('REVIEW1-VIS-14: a plain eval on the bar keeps its ASCII minus', bar(-120) === '-1.2', bar(-120));
        const mctx = vm.createContext({Math});
        vm.runInContext(['tr', 'esc', 'evalLabel'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['CLASS_LABEL', 'classLabel', 'UNGRADED', 'shownClass', 'shownLabel'].map(n => declSrc(rj, n)).join('\n') + '\n'
                        + ['CLASS_BADGE', 'classBadge', 'classIcon', 'arrow'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['LOSS_CAP', 'lossNum', 'coachGrade', 'moveCell'].map(n => declSrc(rj, n)).join('\n') + '\nvar report = {prose: null};', mctx);
        const cell = vm.runInContext('moveCell({ply: 3, color: "w", san: "Qh5", klass: "blunder", cpLoss: 120})', mctx);
        ok('REVIEW1-VIS-14: a move\'s loss uses the ASCII hyphen, not U+2212', /<span class="rv-loss">-120<\/span>/.test(cell) && !/−/.test(cell), cell);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-14 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-1: the graph is measured after the clock strip and Key moments take their room ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        // a fixed 400px column: the graph gets what the visible clock strip (56+8) and chip row (40+8) leave
        const el = (id) => { const cls = new Set(['hidden']); return {id, innerHTML: '', isConnected: true,
            classList: {add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => (on ? cls.add(c) : cls.delete(c))},
            querySelector: () => ({addEventListener() {}}), getBoundingClientRect: () => ({width: 600, height: 0})}; };
        const dom = new Proxy({}, {get: (o, k) => (o[k] = o[k] || el(k))});
        const shown = (id) => !dom[id].classList.contains('hidden');
        dom.rv_graph.getBoundingClientRect = () => ({width: 600, height: 400 - (shown('rv_clock') ? 64 : 0) - (shown('rv_turning') ? 48 : 0)});
        const measured = [];
        const ctx = vm.createContext({Number, $: (id) => dom[id], addEventListener() {}, document: {querySelector: () => null}});
        vm.runInContext('var report = {moves: [{seconds: 3}, {seconds: 5}], positions: [{}, {}, {}], book: {}};\n'
            + 'function renderTurning() { $("rv_turning").classList.remove("hidden"); }\n'
            + 'function buildGraphSvg(live, box) { __measured.push(box.h); return "<svg></svg>"; }\nfunction buildClockSvg() { return "<svg></svg>"; }\n'
            + ['renderHeader', 'renderCards', 'renderTimeCards', 'renderMoves', 'renderIndicators', 'renderHumanReport', 'renderStrength', 'ensureBoard', 'showPly', 'paintPly', 'setGraphCursor']
                .map(n => `function ${n}() {}`).join('\n') + '\n'
            + ['renderReport', 'renderGraph', 'clockMoves', 'renderClock'].map(n => declSrc(rj, n)).join('\n'), Object.assign(ctx, {__measured: measured}));
        vm.runInContext('renderReport()', ctx);
        const final = dom.rv_graph.getBoundingClientRect().height;
        ok('REVIEW1-VIS-1: the first report sizes the graph to the room left once the clock strip and Key moments show',
           measured.length === 1 && measured[0] === final && final === 288, [measured, final]);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-1 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-FORMATS-3: the header skips an unknown date, reads the time control as players say it, and drops Elo "?" ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const dom = {rv_header: {innerHTML: ''}, rv_player_top: {innerHTML: ''}, rv_player_bottom: {innerHTML: ''}};
        const c = {console, String, Number, $: (id) => dom[id]};
        c.self = c; vm.createContext(c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
        vm.runInContext('const Core = self.MephistoReviewCore; var report = null, board = null; const ENGINES = [{id: "sf", label: "Stockfish"}];\n'
            + ['tr', 'esc', 'playerName', 'playerElo', 'playerLine', 'formatTimeControl', 'renderHeader', 'renderPlayers'].map(n => declSrc(rj, n)).join('\n'), c);
        const head = (tags) => { c.__t = tags; vm.runInContext('report = {game: {tags: __t, result: "1-0"}, book: {}, moves: [], opts: {limitKind: "depth", limitValue: 12, multipv: 3}, engineId: "sf"}; renderHeader(); renderPlayers();', c);
            return dom.rv_header.innerHTML; };
        const meta = (tags) => /<div class="rv-meta">([^<]*)<\/div>/.exec(head(tags))[1];
        ok('VIS-FORMATS-3: Date "????.??.??" leaves no empty slot between two dots',
           meta({Event: 'Casual', Date: '????.??.??', TimeControl: '600+5'}) === 'Casual · 10+5 · Stockfish, depth 12, 3 lines', meta({Event: 'Casual', Date: '????.??.??', TimeControl: '600+5'}));
        const tc = ['180+2', '600', '15+0', '90+1', '1/86400', '1/259200', '-', '?', '40/7200:3600'].map(x => vm.runInContext(`formatTimeControl(${JSON.stringify(x)})`, c));
        ok('VIS-FORMATS-3: TimeControl reads minutes+increment, daily as days per move, and nothing for "-" or "?"',
           JSON.stringify(tc) === JSON.stringify(['3+2', '10+0', '0.25+0', '1.5+1', '1 day per move', '3 days per move', '', '', '40/7200:3600']), tc);
        const vs = head({White: 'Anonymous', Black: 'lichess AI', WhiteElo: '?', BlackElo: '1500'});
        ok('VIS-FORMATS-3: an Elo of "?" is left out of the names line and the player strip, a real one stays',
           /Anonymous &ndash; lichess AI \(1500\)/.test(vs) && !/rv-p-elo/.test(dom.rv_player_bottom.innerHTML) && /rv-p-elo">1500</.test(dom.rv_player_top.innerHTML),
           [vs.slice(0, 80), dom.rv_player_bottom.innerHTML]);
    } catch (e) { fails++; console.log('FAIL VIS-FORMATS-3 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-23: minutes read "min" on the clock card, the clock strip and the English ETA ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const ctx = vm.createContext({Math, String, Number, Infinity});
        vm.runInContext('var report = {positions: new Array(5).fill({}), moves: [{ply: 0, color: "w", seconds: 4, san: "e4"}, {ply: 1, color: "b", seconds: 90, san: "e5"}]};\n'
            + 'const esc = (s) => String(s); const shownClass = () => "best"; const moveLabel = (m) => m.san; const Core = {STOP_CLASSES: []};\n'
            + ['tr', 'fmtThink', 'TIME_BUCKETS', 'buildClockSvg'].map(n => declSrc(rj, n)).join('\n'), ctx);
        const labels = vm.runInContext('TIME_BUCKETS.map(b => b[1])', ctx);
        ok('SHOT-REVIEW-23: the clock card\'s minute buckets read "min", never the metre\'s "m"',
           labels.slice(-2).join() === '1–2 min,>2 min' && labels.every(l => !/\dm$/.test(l)), labels);
        const top = /text-anchor="end"[^>]*>([^<]*)</.exec(vm.runInContext('buildClockSvg({w: 400, h: 56})', ctx))[1];
        // REVIEW1-VIS-13 replaced the decimal minute: 1:30 min, as "Longest think" beside it now reads
        ok('SHOT-REVIEW-23: the clock strip labels a 90 s think in minutes (1:30 min)', top === '1:30 min', top);
        const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
        // the ETA is a stopwatch (VIS-FORMATS-12, ~6:20 left), so it carries no minute symbol to get wrong
        ok('SHOT-REVIEW-23: the English ETA writes no "m" for minutes (a stopwatch: ~{t} left)', en['rv.eta_left'] === '~{t} left', en['rv.eta_left']);
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-23 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-10: the header's time budget reads in seconds, as the Budget box edits it, and "lines" ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const dom = {rv_header: {innerHTML: ''}};
        const c = vm.createContext({String, Number, $: (id) => dom[id], Core: {formatDate: () => ''}, ENGINES: [{id: 'sf', label: 'Stockfish'}]});
        vm.runInContext('var report = null;\n' + ['tr', 'esc', 'playerName', 'playerElo', 'playerLine', 'formatTimeControl', 'renderHeader'].map(n => declSrc(rj, n)).join('\n'), c);
        const meta = (opts) => { c.__o = opts; vm.runInContext('report = {game: {tags: {TimeControl: "1/259200"}, result: "*"}, book: {}, moves: [], opts: __o, engineId: "sf"}; renderHeader();', c);
            return /<div class="rv-meta">([^<]*)<\/div>/.exec(dom.rv_header.innerHTML)[1]; };
        const got = [meta({limitKind: 'time', limitValue: 1500, multipv: 2}), meta({limitKind: 'time', limitValue: 100, multipv: 3}), meta({limitKind: 'depth', limitValue: 18, multipv: 2})];
        ok('REVIEW1-VIS-10: 1500 ms reads 1.5 s/move, 100 ms 0.1 s/move, a depth stays a depth, and the lines are plural',
           JSON.stringify(got) === JSON.stringify(['3 days per move · Stockfish, 1.5 s/move, 2 lines', '3 days per move · Stockfish, 0.1 s/move, 3 lines', '3 days per move · Stockfish, depth 18, 2 lines']), got);
        const locs = ['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'zh'].map(l => [l, JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'))]);
        const bad = locs.filter(([, d]) => /ms|мс|毫秒|\(/.test(d['rv.hdr_ms'] + d['rv.hdr_lines']) || !d['rv.hdr_ms'].includes('{n}')).map(([l]) => l);
        ok('REVIEW1-VIS-10: no locale still says ms or "(s)" in the budget and lines', !bad.length, bad);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-10 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-20 + REVIEW1-VIS-11: "1 move", "1 line", and no blank centipawn-loss row ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const dom = {rv_cards: {innerHTML: ''}, rv_header: {innerHTML: ''}};
        const c = vm.createContext({String, Number, Object, $: (id) => dom[id], ENGINES: [{id: 'sf', label: 'Stockfish'}],
            Core: {formatDate: () => '', CLASS_ORDER: ['best'], phaseAccuracy: () => ({opening: {acc: null, n: 0}, middlegame: {acc: null, n: 0}, endgame: {acc: null, n: 0}})}});
        vm.runInContext('var report = null; const classIcon = () => ""; const classLabel = (k) => k; const phaseLabel = (k) => k; const CLASS_TIP = {};\n'
            + ['tr', 'esc', 'playerName', 'playerElo', 'playerLine', 'formatTimeControl', 'renderHeader', 'renderCards'].map(n => declSrc(rj, n)).join('\n'), c);
        const cards = (w, b) => { c.__i = {w, b}; vm.runInContext('report = {game: {tags: {White: "A", Black: "B"}, result: "1-0"}, accuracy: {w: 90, b: null}, indicators: __i, counts: {w: {best: 1}, b: {}}, moves: [], phases: {}}; renderCards();', c);
            return dom.rv_cards.innerHTML; };
        const html = cards({moves: 1, acpl: 12, top1: null, secMedian: null}, {moves: 0, acpl: null, top1: null, secMedian: null});
        ok('SHOT-REVIEW-20: one graded move reads "accuracy over 1 move", never "1 moves"',
           /accuracy over 1 move</.test(html) && !/1 moves/.test(html), html.replace(/\s+/g, ' ').slice(0, 300));
        ok('SHOT-REVIEW-20: a side with no centipawn loss (a chess.com Game Review) shows no blank "Avg. centipawn loss" row, a real one stays',
           (html.match(/Avg\. centipawn loss/g) || []).length === 1 && /Avg\. centipawn loss<\/span><span>12</.test(html), html.replace(/\s+/g, ' '));
        c.__o = {limitKind: 'depth', limitValue: 12, multipv: 1};
        vm.runInContext('report = {game: {tags: {}, result: "*"}, book: {}, moves: [], opts: __o, engineId: "sf"}; renderHeader();', c);
        ok('SHOT-REVIEW-20: a single-line review header reads "1 line"', /Stockfish, depth 12, 1 line</.test(dom.rv_header.innerHTML), dom.rv_header.innerHTML);
        const batch = declSrc(rj, 'renderBatch');
        ok('REVIEW1-VIS-11: the batch card pluralizes its move count and hides a null centipawn loss',
           /\$\{p\.ind\.moves\} move\$\{p\.ind\.moves === 1 \? '' : 's'\}/.test(batch) && !/p\.ind\.acpl \?\? ' - '/.test(batch));
        const locs = ['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'zh'].map(l => [l, JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'))]);
        const miss = locs.filter(([l, d]) => !d['rv.card_accuracy_one'] || !d['rv.hdr_line_one'] || (l !== 'en' && (d['rv.card_accuracy_one'] === 'accuracy over 1 move' || d['rv.hdr_line_one'] === '1 line'))).map(([l]) => l);
        ok('SHOT-REVIEW-20: every locale has its own singular for the accuracy line and the header', !miss.length, miss);
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-20 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-9: the Retry line is one language, not German buttons around English prose ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
        const els = {rv_move_detail: {innerHTML: ''}, rv_lines: {innerHTML: ''}};
        const c = vm.createContext({String, Math, $: (id) => els[id] || null,
            MephistoI18n: {t: (k, d, v) => String(de[k] ?? d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m))}});
        vm.runInContext('const UNGRADED = "ungraded"; const shownLabel = (k) => k; const scoreText = String; const pvSpan = () => "";'
            + 'const uciToSan = () => "Sf3"; const drawArrows = () => {}; const renderEvalBar = () => {}; const moveLabel = (m) => m.san; const showPly = () => {};'
            + 'var report = null, retry = null;\n' + ['tr', 'esc', 'attemptBits', 'lineHtml', 'renderRetry'].map(n => declSrc(rj, n)).join('\n'), c);
        const line = (m, attempt) => {
            c.__r = {ply: 0, fen: 'x', m, attempt};
            vm.runInContext('report = {opts: {multipv: 1}, positions: [{lines: [{cp: 0, pv: ["e2e4"]}]}]}; retry = __r; renderRetry();', c);
            return els.rv_move_detail.innerHTML;
        };
        const m = {color: 'b', san: 'Dxe4', uci: 'd8e4', winAfter: 20};
        const shots = [line(m, null), line(m, {san: 'Sf6', uci: 'g8f6', pending: true}), line(m, {san: 'Sf6', uci: 'g8f6', pending: false, grade: null}),
                       line(m, {san: 'Sf6', uci: 'g8f6', grade: {klass: 'best', winAfter: 61.6, rank: 1}}),
                       line(m, {san: 'Sf6', uci: 'g8f6', grade: {klass: 'good', winAfter: 40, rank: 2, best: 'g1f3'}}),
                       line({...m, uci: 'g8f6'}, {san: 'Sf6', uci: 'g8f6', grade: {klass: 'good', winAfter: 40, rank: 2, best: 'g1f3'}})];
        const english = shots.filter(h => /Find a better|Play it on|engine is checking|gave no score|win chance|from the game|game move left|first choice|engine played|White|Black/.test(h));
        ok('REVIEW1-VIS-9: in German every state of the Retry line is German, buttons and prose alike', !english.length, english);
        ok('REVIEW1-VIS-9: the prompt keeps the bold game move in the translator\'s word order, for the right side',
           /besseren Zug als <b>Dxe4<\/b> für Schwarz/.test(shots[0]), shots[0]);
        ok('REVIEW1-VIS-9: a graded attempt names the win chance and the engine\'s move in German',
           /Gewinnchance Schwarz 62%/.test(shots[3]) && /erste Wahl der Engine/.test(shots[3]) && /Partiezug ließ 20%/.test(shots[4])
           && /die Engine spielte Sf3/.test(shots[4]) && /der Zug aus der Partie/.test(shots[5]), shots.slice(3));
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-9 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-RARE-1: leaving Review mid-Retry neither throws nor keeps the Retry engine alive ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const els = {};
        const c = vm.createContext({String, Math, $: (id) => els[id] || null, location: {hash: '#analysis'}});
        vm.runInContext('const practice = {stop() {}}; let disposed = 0, rebuilt = 0; const retryJudge = {stop() { disposed++; }}; const ensureBoard = () => { rebuilt++; }; const tr = (k, d) => d; const esc = String;'
            + 'const UNGRADED = "ungraded"; const shownLabel = (k) => k; const scoreText = String; const pvSpan = () => ""; const moveLabel = (m) => m.san;'
            + 'const uciToSan = () => ""; const drawArrows = () => {}; const renderEvalBar = () => {}; const showPly = () => {};\n'
            + ['retry', 'endRetry', 'attemptBits', 'lineHtml', 'renderRetry', 'leaveRetryOnRoute'].map(n => declSrc(rj, n)).join('\n')
            + '\nconst arm = () => { retry = {ply: 0, fen: "x", m: {color: "w", san: "e4", uci: "e2e4"}, attempt: {san: "d4", uci: "d2d4", pending: false, grade: {klass: "good", winAfter: 50, rank: 2}}};'
            + ' report = {opts: {multipv: 1}, positions: [{lines: []}]}; };\nvar report = null;', c);
        let threw = null;
        try { vm.runInContext('arm(); renderRetry();', c); } catch (e) { threw = String(e); }
        ok('REVIEW1-RARE-1: a Retry search answering on another options page does not throw on the missing #rv_lines', !threw, threw);
        ok('REVIEW1-RARE-1: ...and it ends Retry and disposes its engine, without rebuilding a board that is not there',
           vm.runInContext('retry === null && disposed === 1 && rebuilt === 0', c), vm.runInContext('[!!retry, disposed, rebuilt]', c));
        vm.runInContext('arm(); disposed = 0; location.hash = "#review"; leaveRetryOnRoute();', c);
        const stay = vm.runInContext('[!!retry, disposed]', c);
        vm.runInContext('location.hash = "#settings/general"; leaveRetryOnRoute();', c);
        const left = vm.runInContext('[!!retry, disposed]', c);
        ok('REVIEW1-RARE-1: a route change away from Review ends an idle Retry and frees its engine; staying on Review keeps it',
           JSON.stringify(stay) === '[true,0]' && JSON.stringify(left) === '[false,1]', {stay, left});
        ok('REVIEW1-RARE-1: onInit binds the route listener once per injection, like pagehide',
           /removeEventListener\('hashchange', leaveRetryOnRoute\);\s*window\.addEventListener\('hashchange', leaveRetryOnRoute\)/.test(rj));
    } catch (e) { fails++; console.log('FAIL REVIEW1-RARE-1 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-13: one think time, one spelling on the clock strip and the time cards ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const els = {rv_time_wrap: {classList: {toggle() {}}}, rv_time_cards: {innerHTML: ''}};
        const secs = [90, 4, 5, 6, 7, 8, 3, 2];
        const ctx = vm.createContext({Math, String, Number, Infinity, $: (id) => els[id] || null});
        vm.runInContext('var report = {positions: new Array(10).fill({}), game: {tags: {}}, moves: ' + JSON.stringify(secs.map((s, i) => ({ply: i, color: i % 2 ? 'b' : 'w', seconds: s, san: 'e4'}))) + '};\n'
            + 'const esc = (s) => String(s); const shownClass = () => "best"; const moveLabel = (m) => m.san; const Core = {STOP_CLASSES: []}; const playerName = (c) => c;\n'
            + ['tr', 'fmtThink', 'TIME_BUCKETS', 'buildClockSvg', 'renderTimeCards'].map(n => declSrc(rj, n)).join('\n'), ctx);
        const strip = /text-anchor="end"[^>]*>([^<]*)</.exec(vm.runInContext('buildClockSvg({w: 400, h: 56})', ctx))[1];
        vm.runInContext('renderTimeCards()', ctx);
        const longest = (/Longest think<\/span><span>([^<]*)</.exec(els.rv_time_cards.innerHTML) || [])[1];
        ok('REVIEW1-VIS-13: a 90 s think reads the same on the clock strip and in "Longest think"', strip === longest && longest === '1:30 min', {strip, longest});
        const f = vm.runInContext('[fmtThink(59.4), fmtThink(59.6), fmtThink(125), fmtThink(2.34, 1), fmtThink(3600)]', ctx);
        ok('REVIEW1-VIS-13: under a minute stays seconds, a minute or more is m:ss with no 1:60',
           JSON.stringify(f) === JSON.stringify(['59s', '1:00 min', '2:05 min', '2.3s', '60:00 min']), f);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-13 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-13: the eval graph's phase labels neither overprint each other nor run off the right edge ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const c = vm.createContext({Math, String});
        vm.runInContext('var report = null; const esc = String; const Core = {clamp: (v, a, b) => Math.max(a, Math.min(b, v))};'
            + 'const phaseLabel = (k) => ({middlegame: "Middlegame", endgame: "Endgame"})[k]; const moveLabel = () => ""; const classLabel = () => ""; const CLASS_COLOUR = {};\n'
            + ['phaseLabelCtx', 'svgTextWidth', 'buildGraphSvg'].map(n => declSrc(rj, n)).join('\n'), c);
        const labels = (mid, end) => {
            c.__ph = {mid, end};
            const svg = vm.runInContext('report = {positions: Array.from({length: 81}, () => ({lines: [{cp: 0}]})), moves: [], phases: __ph}; buildGraphSvg(true, {w: 480, h: 210})', c);
            return [...svg.matchAll(/<text x="([\d.]+)"[^>]*>([^<]*)</g)].map(m => ({x: +m[1], label: m[2], right: +m[1] + vm.runInContext(`svgTextWidth(${JSON.stringify(m[2])}, 11)`, c)}));
        };
        const close = labels(60, 68), edge = labels(30, 78), apart = labels(20, 50);
        ok('SHOT-REVIEW-13: dividers 8 plies apart on a 480 px graph keep one label, not two printed over each other',
           close.length === 1 && close[0].label === 'Endgame', close);
        ok('SHOT-REVIEW-13: an endgame two plies from the end keeps its whole label inside the graph', edge.length === 2 && edge.every(l => l.right <= 480 && l.x >= 0), edge);
        ok('SHOT-REVIEW-13: phases far apart keep both labels, each just right of its divider',
           apart.length === 2 && apart[0].x === 20 / 80 * 480 + 6 && apart[1].x === 50 / 80 * 480 + 6, apart);
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-13 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-7: phase labels stay readable over the advantage fill of a decided game ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const c = vm.createContext({Math, String});
        vm.runInContext('const esc = String; const Core = {clamp: (v, a, b) => Math.max(a, Math.min(b, v))};'
            + 'const phaseLabel = (k) => k; const moveLabel = () => ""; const classLabel = () => ""; const CLASS_COLOUR = {};\n'
            + 'var report = {positions: Array.from({length: 81}, () => ({lines: [{cp: 2500}]})), moves: [], phases: {mid: 20, end: 50}};\n'
            + ['phaseLabelCtx', 'svgTextWidth', 'buildGraphSvg'].map(n => declSrc(rj, n)).join('\n'), c);
        const texts = (live) => [...vm.runInContext(`buildGraphSvg(${live}, {w: 480, h: 210})`, c).matchAll(/<text [^>]*>/g)].map(m => m[0]);
        const halo = (t, bg) => t.includes(`stroke="${bg}"`) && /paint-order="stroke"/.test(t) && /stroke-width="[2-4]"/.test(t);
        const live = texts(true), png = texts(false);
        ok('REVIEW1-VIS-7: each phase label has a halo in the page colour, painted under the glyphs (live and PNG export)',
           live.length === 2 && live.every(t => halo(t, 'var(--mp-bg)')) && png.length === 2 && png.every(t => halo(t, '#ffffff')), {live, png});
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-7 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-17: a strength-curve bar's tooltip reads as a chance per move, not a raw log-likelihood ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
        const mk = () => ({innerHTML: '', value: '', dataset: {}, classList: {toggle() {}}, addEventListener() {}});
        const els = Object.fromEntries(['rv-strength', 'rv_strength_note', 'rv_strength_cards', 'rv_strength_evidence', 'rv_strength_compare', 'rv_cmp_a', 'rv_cmp_b'].map(id => [id, mk()]));
        const c = vm.createContext({String, Math, $: (id) => els[id] || null, __lang: null,
            MephistoI18n: {t: (k, d, v) => String((c.__lang && c.__lang[k]) ?? d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m))}});
        // ll summed over n = 10 decisions: exp(ll / n) is the per-move chance the tooltip names
        const side = {best: 1500, low: 1500, high: 1500, n: 10, phases: {}, evidence: [], winner: 1500, rival: 1000,
            curve: [{band: 1000, ll: 10 * Math.log(0.2)}, {band: 1500, ll: 10 * Math.log(0.35)}, {band: 2000, ll: 10 * Math.log(0.05)}]};
        vm.runInContext('const humanLabel = String; const playerName = String; const phaseLabel = String; const uciToSan = () => ""; const moveLabel = () => "";'
            + 'const renderStrengthCompare = () => {}; const showPly = () => {};\n'
            + 'var report = {positions: [], strength: {kind: "maia3", bands: [1000, 1500, 2000], moves: [], w: ' + JSON.stringify(side) + ', b: null}};\n'
            + ['tr', 'esc', 'renderStrength'].map(n => declSrc(rj, n)).join('\n'), c);
        const titles = () => { vm.runInContext('renderStrength()', c); return [...els.rv_strength_cards.innerHTML.matchAll(/class="rv-str-bar" title="([^"]*)"/g)].map(m => m[1]); };
        const en = titles();
        ok('REVIEW1-VIS-17: each bar names its rating and the average chance a played move got there, no negative log number',
           JSON.stringify(en) === JSON.stringify(['At 1000, a move played got 20% on average', 'At 1500, a move played got 35% on average', 'At 2000, a move played got 5.0% on average']), en);
        c.__lang = de;
        const ger = titles();
        ok('REVIEW1-VIS-17: the tooltip is translated', ger.length === 3 && ger[1] === 'Bei 1500 bekam ein gespielter Zug im Schnitt 35%', ger);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-17 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-3: a rare move in the strength evidence shows two different chances, not "0%" and "0%" ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const mk = () => ({innerHTML: '', value: '', dataset: {}, classList: {toggle() {}}, addEventListener() {}});
        const els = Object.fromEntries(['rv-strength', 'rv_strength_note', 'rv_strength_cards', 'rv_strength_evidence', 'rv_strength_compare', 'rv_cmp_a', 'rv_cmp_b'].map(id => [id, mk()]));
        const c = vm.createContext({String, Math, Number, $: (id) => els[id] || null});
        const ev = [[0.004, 0.002], [0.4, 0.3], [0.035, 0.03], [0.0000005, 0.00000001]].map(([pWin, pRival], i) => ({ply: i, san: 'e4', uci: 'e2e4', pWin, pRival, top: null}));
        const side = {best: 1500, low: 1500, high: 1500, n: 10, phases: {}, evidence: ev, winner: 1500, rival: 1000, curve: [{band: 1000, ll: -20}, {band: 1500, ll: -10}]};
        vm.runInContext('const humanLabel = String; const playerName = String; const phaseLabel = String; const uciToSan = () => ""; const moveLabel = (m) => m.san;'
            + 'const renderStrengthCompare = () => {}; const showPly = () => {};\n'
            + 'var report = {positions: [], strength: {kind: "maia3", bands: [1000, 1500], moves: [], w: ' + JSON.stringify(side) + ', b: null}};\n'
            + ['tr', 'esc', 'renderStrength'].map(n => declSrc(rj, n)).join('\n'), c);
        vm.runInContext('renderStrength()', c);
        const rows = [...els.rv_strength_evidence.innerHTML.matchAll(/<li>.*?<\/li>/gs)].map(m => [...m[0].matchAll(/class="rv-str-pct[^"]*">([^<]*)</g)].map(x => x[1]));
        ok('REVIEW1-VIS-3: chances under 10% keep two significant digits, so 0.4% vs 0.2% no longer both read 0%',
           JSON.stringify(rows) === JSON.stringify([['1500: 0.4%', '1000: 0.2%'], ['1500: 40%', '1000: 30%'], ['1500: 3.5%', '1000: 3%'], ['1500: &lt;0.01%', '1000: &lt;0.01%']]), rows);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-3 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-18: the two "Compare two ratings" selects have accessible names, translated ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
        const mk = () => ({innerHTML: '', value: '', dataset: {}, classList: {toggle() {}}, addEventListener() {}});
        const els = Object.fromEntries(['rv-strength', 'rv_strength_note', 'rv_strength_cards', 'rv_strength_evidence', 'rv_strength_compare', 'rv_cmp_a', 'rv_cmp_b'].map(id => [id, mk()]));
        const c = vm.createContext({String, Math, Number, $: (id) => els[id] || null, __lang: null,
            MephistoI18n: {t: (k, d, v) => String((c.__lang && c.__lang[k]) ?? d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m))}});
        const side = {best: 1500, low: 1500, high: 1500, n: 10, phases: {}, evidence: [], winner: 1500, rival: 1000, curve: [{band: 1000, ll: -20}, {band: 1500, ll: -10}]};
        vm.runInContext('const humanLabel = String; const playerName = String; const phaseLabel = String; const uciToSan = () => ""; const moveLabel = () => "";'
            + 'const renderStrengthCompare = () => {}; const showPly = () => {};\n'
            + 'var report = {positions: [], strength: {kind: "maia3", bands: [1000, 1500], moves: [], w: ' + JSON.stringify(side) + ', b: null}};\n'
            + ['tr', 'esc', 'renderStrength'].map(n => declSrc(rj, n)).join('\n'), c);
        const names = () => { vm.runInContext('renderStrength()', c); const h = els.rv_strength_compare.innerHTML;
            return ['rv_cmp_a', 'rv_cmp_b'].map(id => (new RegExp(`<select id="${id}"[^>]*aria-label="([^"]+)"`).exec(h) || [])[1] || null); };
        const en = names(); c.__lang = de; const ger = names();
        ok('REVIEW1-VIS-18: both compare selects carry an aria-label, in English and in German',
           JSON.stringify(en) === '["First rating","Second rating"]' && JSON.stringify(ger) === '["Erste Wertung","Zweite Wertung"]', {en, ger});
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-18 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-8 / REVIEW1-VIS-2: the human-likeness bar is visible on the light theme and fits its row ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    try {
        const el = {innerHTML: ''};
        const c = vm.createContext({String, Math, $: (id) => (id === 'rv_human_chart' ? el : null)});
        const moves = [1, 1, 1, 2, 4, 99].map((r, i) => ({color: 'w', maiaRank: r, ply: i}));
        vm.runInContext('const esc = String; const playerName = String;\n'
            + 'var report = {moves: ' + JSON.stringify(moves) + '};\n'
            + ['tr', 'maiaBuckets', 'humanBucketLabels', 'renderHumanChart'].map(n => declSrc(rj, n)).join('\n'), c);
        vm.runInContext('renderHumanChart()', c);
        const segs = [...el.innerHTML.matchAll(/<div class="rv-hseg ([^"]*)" style="([^"]*)"/g)].map(m => [m[1], m[2]]);
        const swatches = [...el.innerHTML.matchAll(/<i ([^>]*)><\/i>/g)].map(m => m[1]);
        ok('SHOT-REVIEW-8: segments and legend swatches take a themed class, never an inline colour',
           JSON.stringify(segs.map(s => s[0])) === '["rv-h0","rv-h1","rv-h2","rv-h3"]' && !/background/.test(el.innerHTML)
           && JSON.stringify(swatches) === '["class=\\"rv-h0\\"","class=\\"rv-h1\\"","class=\\"rv-h2\\"","class=\\"rv-h3\\""]', {segs, swatches});
        ok('REVIEW1-VIS-2: segments grow by their count from a zero basis, so the 2px gaps no longer push the bar past its row',
           JSON.stringify(segs.map(s => s[1])) === '["flex: 3 1 0","flex: 1 1 0","flex: 1 1 0","flex: 1 1 0"]', segs);
        const lum = (h) => { const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(x => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
        const light = [0, 1, 2, 3].map(i => (new RegExp(`^\\.rv-h${i} \\{ background: (#[0-9a-f]{6}); \\}`, 'm').exec(css) || [])[1]);
        const dark = [0, 1, 2, 3].map(i => (new RegExp(`^html\\.dark \\.rv-h${i} \\{ background: (#[0-9a-f]{6}); \\}`, 'm').exec(css) || [])[1]);
        ok('SHOT-REVIEW-8: every step clears 3:1 on its own theme surface (#ffffff light, #16171b dark)',
           light.every(h => h && ratio(h, '#ffffff') >= 3) && dark.every(h => h && ratio(h, '#16171b') >= 3), {light, dark});
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-8 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW1-VIS-16: the human-likeness cards and the chart beside them name the buckets the same way, translated ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
        const mk = () => ({innerHTML: '', textContent: '', onclick: null, classList: {toggle() {}}});
        const els = Object.fromEntries(['rv-human', 'rv_human_cards', 'rv_human_chart', 'rv_human_note'].map(id => [id, mk()]));
        const c = vm.createContext({String, Math, $: (id) => els[id] || null, __lang: null,
            MephistoI18n: {t: (k, d, v) => String((c.__lang && c.__lang[k]) ?? d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m))}});
        const moves = [1, 2, 4, 99].map((r, i) => ({color: 'w', maiaRank: r, rank: 2, ply: i}));
        vm.runInContext('const esc = String; const playerName = String; const moveLabel = () => ""; const showPly = () => {};'
            + 'const cfg = () => true; const takesRating = () => false; const ratingFor = () => 0; const humanJudgedBy = () => "";\n'
            + 'var report = {humanLevel: 1500, moves: ' + JSON.stringify(moves) + '};\n'
            + ['tr', 'maiaBuckets', 'humanBucketLabels', 'renderHumanChart', 'renderHumanReport'].map(n => declSrc(rj, n)).join('\n'), c);
        const names = () => { vm.runInContext('renderHumanReport()', c);
            return {cards: [...els.rv_human_cards.innerHTML.matchAll(/<div class="rv-kv"><span>([^<]*)<\/span>/g)].map(m => m[1]),
                    legend: [...els.rv_human_chart.innerHTML.matchAll(/<\/i>([^<]*)<\/span>/g)].map(m => m[1])}; };
        const en = names(); c.__lang = de; const ger = names();
        ok('REVIEW1-VIS-16: the cards use the legend\'s four names, in English and in German',
           en.cards.length === 4 && JSON.stringify(en.cards) === JSON.stringify(en.legend) && en.cards[0] === 'Its first choice'
           && JSON.stringify(ger.cards) === JSON.stringify(ger.legend) && ger.cards[0] === 'Seine erste Wahl', {en, ger});
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-16 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-15: PGN placeholders "?" and "-" show neither as a rating nor as a title ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const dom = {rv_player_top: {innerHTML: ''}, rv_player_bottom: {innerHTML: ''}};
        const c = vm.createContext({String, $: (id) => dom[id]});
        vm.runInContext('var report = null, board = null;\n' + ['esc', 'playerName', 'playerElo', 'playerLine', 'renderPlayers'].map(n => declSrc(rj, n)).join('\n'), c);
        c.__t = {White: 'Smith', WhiteElo: '-', WhiteTitle: '?', Black: 'Anonymous', BlackElo: '?', BlackTitle: '-'};
        vm.runInContext('report = {game: {tags: __t}}; renderPlayers();', c);
        const lines = vm.runInContext('[playerLine("w"), playerLine("b")]', c);
        const strips = dom.rv_player_bottom.innerHTML + dom.rv_player_top.innerHTML;
        ok('REVIEW2-VIS-15: the strip and the names line drop a "?" or "-" rating and title',
           JSON.stringify(lines) === '["Smith","Anonymous"]' && !/rv-p-elo|rv-p-title/.test(strips), {lines, strips});
        c.__t = {White: 'Carlsen', WhiteElo: '2839', WhiteTitle: 'GM', Black: 'B'};
        vm.runInContext('report = {game: {tags: __t}}; renderPlayers();', c);
        ok('REVIEW2-VIS-15: a real title and rating still show', vm.runInContext('playerLine("w")', c) === 'GM Carlsen (2839)'
           && /rv-p-title">GM<.*rv-p-elo">2839</.test(dom.rv_player_bottom.innerHTML), dom.rv_player_bottom.innerHTML);
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-15 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-17: stepping through moves scrolls only the move list, never the page ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        // a 200px list (1px border) at y 900, below the fold; each cell 25px tall, laid out by the list's scrollTop
        let pageScrolled = 0;
        const list = {scrollTop: 0, clientTop: 1, clientHeight: 200, getBoundingClientRect: () => ({top: 900, bottom: 902 + 200})};
        const cells = Array.from({length: 40}, (_, i) => {
            const cl = new Set();
            return {ply: i, classList: {add: (x) => cl.add(x), remove: (x) => cl.delete(x), has: (x) => cl.has(x)},
                closest: (q) => (q === '.rv-moves' ? list : null), scrollIntoView: () => { pageScrolled++; },
                getBoundingClientRect: () => ({top: 901 + i * 25 - list.scrollTop, bottom: 901 + (i + 1) * 25 - list.scrollTop})};
        });
        const document = {querySelectorAll: () => cells.filter(x => x.classList.has('rv-sel')),
            querySelector: (q) => cells[+/data-ply="(-?\d+)"/.exec(q)[1]] || null};
        const c = vm.createContext({document, Math});
        vm.runInContext('const endRetry = () => {}; const renderPlayers = () => {}; const drawArrows = () => {}; const renderEvalBar = () => {};'
            + 'const renderDetail = () => {}; const setGraphCursor = () => {}; const syncMistakeNav = () => {}; var board = null, cursor = 0;'
            + 'const Core = {clamp: (v, a, b) => Math.max(a, Math.min(b, v))};\n'
            + 'var report = {positions: new Array(41).fill({fen: ""}), moves: new Array(40).fill({})};\n'
            + ['showPly', 'paintPly', 'scrollMoveIntoList'].map(n => declSrc(rj, n)).join('\n'), c);
        vm.runInContext('showPly(3)', c);
        const still = list.scrollTop;
        vm.runInContext('showPly(20)', c);   // cell 19: 475..500 inside the list, 200 visible -> scroll by 300
        const down = list.scrollTop;
        vm.runInContext('showPly(5)', c);    // cell 4: back above the view -> scroll up to 100
        const up = list.scrollTop;
        ok('SHOT-REVIEW-17: the list scrolls just enough to show the selected move, and the page never scrolls',
           pageScrolled === 0 && still === 0 && down === 300 && up === 100, {pageScrolled, still, down, up});
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-17 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-2 / REVIEW2-VIS-1: the eval bar turns with the board on Flip ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    try {
        const classes = () => { const s = new Set(); return {s, toggle: (c, on) => (on ? s.add(c) : s.delete(c)), remove: (c) => s.delete(c)}; };
        const bar = {classList: classes()};
        const el = () => ({textContent: '', style: {}, classList: classes(), closest: (q) => (q === '.rv-bar' ? bar : null)});
        const dom = {rv_evalfill: el(), rv_evallabel: el()};
        const ctx = vm.createContext({Math, String, flipped: false, $: (id) => dom[id], Core: {MATE_CP: 100000, isMateScore: () => false,
            clamp: (v, a, b) => Math.max(a, Math.min(b, v))}});
        vm.runInContext(['evalLabel', 'scoreText', 'renderEvalBar'].map(n => declSrc(rj, n)).join('\n'), ctx);
        const run = (flip, cp) => { ctx.flipped = flip; vm.runInContext(`renderEvalBar({lines: [{cp: ${cp}}]})`, ctx);
            return [bar.classList.s.has('rv-bar-flip'), dom.rv_evallabel.classList.s.has('rv-num-top'), dom.rv_evalfill.style.height]; };
        const got = [run(false, 200), run(true, 200), run(true, -200), run(false, -200)];
        ok('SHOT-REVIEW-2: Flip marks the bar flipped and unflip clears it; fill height and the leading-side class stay White-relative',
           got[0][0] === false && got[1][0] === true && got[2][0] === true && got[3][0] === false
           && got[0][2] === got[1][2] && got[0][1] === false && got[2][1] === true, got);
        const rule = (sel) => (new RegExp(sel.replace(/[.]/g, '\\.') + '\\s*\\{([^}]*)\\}').exec(css) || [])[1] || '';
        ok('SHOT-REVIEW-2: a flipped bar anchors White\'s fill at the top and swaps both number positions',
           /top:\s*0/.test(rule('.rv-bar.rv-bar-flip .rv-bar-fill')) && /bottom:\s*auto/.test(rule('.rv-bar.rv-bar-flip .rv-bar-fill'))
           && /top:\s*4px/.test(rule('.rv-bar.rv-bar-flip .rv-bar-num')) && /bottom:\s*4px/.test(rule('.rv-bar.rv-bar-flip .rv-bar-num.rv-num-top')),
           [rule('.rv-bar.rv-bar-flip .rv-bar-fill'), rule('.rv-bar.rv-bar-flip .rv-bar-num'), rule('.rv-bar.rv-bar-flip .rv-bar-num.rv-num-top')]);
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-2 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-22: a move's bare loss number says in its tooltip what it is and whose view ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const mctx = vm.createContext({Math});
        vm.runInContext(['tr', 'esc', 'evalLabel'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['CLASS_LABEL', 'classLabel', 'UNGRADED', 'shownClass', 'shownLabel'].map(n => declSrc(rj, n)).join('\n') + '\n'
                        + ['CLASS_BADGE', 'classBadge', 'classIcon', 'arrow'].map(n => declSrc(rj, n)).join('\n') + '\n' + ['LOSS_CAP', 'lossNum', 'coachGrade', 'moveCell'].map(n => declSrc(rj, n)).join('\n') + '\nvar report = {prose: null};', mctx);
        const title = (m) => /title="([^"]*)"/.exec(vm.runInContext(`moveCell(${JSON.stringify(m)})`, mctx))[1];
        const b = title({ply: 4, color: 'b', san: 'Nd4', klass: 'blunder', cpLoss: 246});
        const w = title({ply: 3, color: 'w', san: 'Qh5', klass: 'mistake', cpLoss: 120});
        const none = title({ply: 0, color: 'w', san: 'e4', klass: 'best', cpLoss: 0});
        ok('SHOT-REVIEW-22: the loss tooltip names centipawns and White\'s view, with the cell\'s own signed number',
           /lost 246 centipawns, \+246 from White&#39;s view/.test(b)
           && /lost 120 centipawns, -120 from White/.test(w) && !/centipawns/.test(none), {b, w, none});
        const locs = Object.fromEntries(['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'zh']
            .map(l => [l, JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'))]));
        const bad = Object.entries(locs).filter(([l, d]) => !d['rv.loss_tip'] || !d['rv.loss_tip'].includes('{n}') || !d['rv.loss_tip'].includes('{s}')
            || (l !== 'en' && d['rv.loss_tip'] === locs.en['rv.loss_tip'])).map(([l]) => l);
        ok('SHOT-REVIEW-22: the loss tooltip is translated in all 14 locales and keeps {n} and {s}', !bad.length, bad);
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-22 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-5: an engine line's rank digit never sits under the played move's class badge ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const svg = {innerHTML: '', style: {}, parentElement: {getBoundingClientRect: () => ({left: 0, top: 0})}};
        const ctx = vm.createContext({Math, flipped: false, report: {opts: {multipv: 1}}, $: (id) => (id === 'rv_arrows' ? svg : null)});
        vm.runInContext(['squareXY', 'rankTag', 'CLASS_COLOUR', 'ENGINE_ARROW', 'CLASS_BADGE', 'classBadge', 'arrow', 'drawArrows']
            .map(n => declSrc(rj, n)).join('\n'), ctx);
        // every move into every square, played and the engine's #1, on both board sides
        const files = 'abcdefgh', sqs = [];
        for (const f of files) for (let r = 1; r <= 8; r++) sqs.push(f + r);
        const bad = [];
        for (const flip of [false, true]) {
            ctx.flipped = flip;
            for (const from of sqs) for (const to of sqs) {
                if (from === to) continue;
                const uci = from + to;
                vm.runInContext(`drawArrows({lines: [{pv: ['${uci}']}]}, {uci: '${uci}', klass: 'best'})`, ctx);
                const disc = /<circle cx="([-\d.e]+)" cy="([-\d.e]+)" r="0\.135"/.exec(svg.innerHTML);
                const badge = /<g class="rv-badge"><circle cx="([-\d.e]+)" cy="([-\d.e]+)" r="([\d.]+)"/.exec(svg.innerHTML);
                if (!disc || !badge) { bad.push(uci + ' missing'); continue; }
                const d = Math.hypot(disc[1] - badge[1], disc[2] - badge[2]);
                if (d < +badge[3] + 0.135) bad.push(`${flip ? 'flipped ' : ''}${uci} ${d.toFixed(3)}`);
            }
        }
        ok('REVIEW2-VIS-5: no rank disc overlaps the class badge for any move, either board side (Rd1 from h1 hid its "1")',
           !bad.length, bad.slice(0, 6));
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-5 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-6: the engine rank digits stay opaque and at least 10 px on a small board ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const svg = {innerHTML: '', style: {}, parentElement: {getBoundingClientRect: () => ({left: 0, top: 0})}};
        let boardPx = 336;   // a 1200 px window's board, measured in the rig
        const inner = {get clientWidth() { return boardPx; }, get clientHeight() { return boardPx; }, getBoundingClientRect: () => ({left: 0, top: 0})};
        const ctx = vm.createContext({Math, flipped: false, report: {opts: {multipv: 5}},
            $: (id) => (id === 'rv_arrows' ? svg : id === 'rv_board' ? {querySelector: () => inner} : null)});
        vm.runInContext(['RANK_MIN_PX', 'squareXY', 'rankTag', 'CLASS_COLOUR', 'ENGINE_ARROW', 'CLASS_BADGE', 'classBadge', 'arrow', 'drawArrows']
            .filter(n => n !== 'RANK_MIN_PX' || /const RANK_MIN_PX\b/.test(rj)).map(n => declSrc(rj, n)).join('\n'), ctx);
        const tags = () => {
            vm.runInContext(`drawArrows({lines: ['e2e4', 'd2d4', 'g1f3', 'c2c4', 'b1c3'].map(u => ({pv: [u]}))}, null)`, ctx);
            return [...svg.innerHTML.matchAll(/<g([^>]*)><circle[^>]*r="0\.135"[^>]*\/><text[^>]*font-size="([\d.e-]+)"[^>]*>(\d)<\/text><\/g>/g)]
                .map(m => ({rank: m[3], faded: /opacity="(?!1")/.test(m[1]), px: +(m[2] * boardPx / 8).toFixed(2)}));
        };
        const small = tags();
        ok('REVIEW2-VIS-6: every rank tag on a 336 px board is unfaded and its digit at least 10 px (was 7 px, #3 on at 0.55)',
           small.length === 5 && small.every(t => !t.faded && t.px >= 10), small);
        boardPx = 800;
        const big = tags();
        ok('REVIEW2-VIS-6: ...and a large board keeps the 0.17-square digit', big.length === 5 && big.every(t => t.px === 17), big);
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-6 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-3: the Review page's status, progress and share lines are translated, not English literals ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        // a status writer handed a quoted or template literal that starts with a letter is English the user sees as is
        const lit = /\b(note|shareNote|eeSay|sfSay|say|tick|(?:onProgress|progress)(?:\?\.)?\([^,()]+,)\s*\(?\s*([`'"])[A-Za-z]/g;
        const r4 = fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8');
        const left = [rj, r4].flatMap(src => [...src.matchAll(lit)].map(m => src.slice(m.index, m.index + 60)));
        const btn = [...rj.matchAll(/textContent = '[A-Za-z][^']*'/g)].map(m => m[0]);
        ok('REVIEW2-VIS-3: no status, progress or share line is an English literal', !left.length, left.slice(0, 6));
        ok('REVIEW2-VIS-3: ...and no button label is swapped for one ("Building…" on the translated Export)', !btn.length, btn);
        // run for real under German: startRig's switch note and the export button's busy label
        const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
        const c = vm.createContext({console}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        c.MephistoI18n.setFallback(de);
        vm.runInContext(declSrc(rj, 'tr'), c);
        const said = vm.runInContext(`tr('rv.engine_fairy', 'x', {variant: 'Atomic'}) + ' | ' + tr('rv.building', 'x') + ' | ' + tr('rv.p_position', 'x', {i: 3, n: 40})`, c);
        ok('REVIEW2-VIS-3: under German the run note, the busy label and the progress line read German',
           /Fairy-Stockfish.*Atomic/.test(said) && /Wird erstellt/.test(said) && /Stellung 3 von 40/.test(said), said);
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-3 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-14: a loss at the 1000cp cap is not printed as an exact 1000, a missed mate says so ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const dom = {rv_move_detail: {innerHTML: ''}, rv_lines: {innerHTML: ''}};
        const ctx = vm.createContext({Math, String, $: (id) => dom[id],
            Core: {MATE_CP: 100000, isMateScore: (cp) => Math.abs(cp) > 90000, bookExit: () => null},
            report: {book: {}, positions: [{fen: ''}], opts: {multipv: 1}, prose: null},
            uciToSan: () => 'Nf3', moveLabel: (m) => m.san, canRetry: () => false, startRetry() {}, pvSpan: () => ''});
        vm.runInContext(['tr', 'esc', 'CLASS_LABEL', 'classLabel', 'UNGRADED', 'shownClass', 'shownLabel', 'CLASS_BADGE', 'classBadge', 'classIcon',
            'coachGrade', 'LOSS_CAP', 'lossNum', 'moveCell', 'renderDetail'].filter(n => n !== 'LOSS_CAP' && n !== 'lossNum' || new RegExp(`const ${n}\\b`).test(rj))
            .map(n => declSrc(rj, n)).join('\n'), ctx);
        const detail = (m) => { vm.runInContext(`renderDetail({lines: []}, ${JSON.stringify(m)})`, ctx); return dom.rv_move_detail.innerHTML.replace(/<[^>]*>/g, ''); };
        const mate = detail({ply: 0, color: 'w', san: 'Qd1', klass: 'miss', cpLoss: 1000, evalBefore: 99998, evalAfter: 250});
        const drop = detail({ply: 0, color: 'b', san: 'Nf6', klass: 'blunder', cpLoss: 1000, evalBefore: 300, evalAfter: -1400});
        const small = detail({ply: 0, color: 'b', san: 'Nf6', klass: 'mistake', cpLoss: 180, evalBefore: 30, evalAfter: -150});
        ok('REVIEW2-VIS-14: a move that let a forced mate go says so, not "gave up 1000cp"', /let a forced mate go/.test(mate) && !/1000/.test(mate), mate);
        ok('REVIEW2-VIS-14: ...a capped 10-pawn drop reads "≥1000cp", and an ordinary loss keeps its exact number',
           /gave up ≥1000cp/.test(drop) && /gave up 180cp/.test(small), [drop, small]);
        const tip = /title="([^"]*)"/.exec(vm.runInContext(`moveCell(${JSON.stringify({ply: 3, color: 'w', san: 'Qd1', klass: 'miss', cpLoss: 1000})})`, ctx))[1];
        ok('REVIEW2-VIS-14: ...the move list tooltip says "≥1000" too', /lost ≥1000 centipawns/.test(tip), tip);
        ok('REVIEW2-VIS-14: ...and so does the exported move table', /<td class="n">\$\{m\.cpLoss == null \? '' : esc\(lossNum\(m\)\)\}<\/td>/.test(declSrc(rj, 'exportMoveTable')));
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-14 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-3 follow-up: the "explanation engine is not downloaded" commentary note is translated ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        // renderHeader prints prose.error as is under "No commentary:", so a literal there stays English in every locale
        const left = [...rj.matchAll(/prose = \{error: ([`'"])[A-Za-z]/g)].map(m => rj.slice(m.index, m.index + 70));
        ok('REVIEW2-VIS-3: no commentary error is an English literal', !left.length, left);
        const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
        const c = vm.createContext({console}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        c.MephistoI18n.setFallback(de);
        vm.runInContext(declSrc(rj, 'tr'), c);
        const said = vm.runInContext(`tr('rv.no_commentary', 'x', {error: tr('rv.ee_not_downloaded', 'x')})`, c);
        ok('REVIEW2-VIS-3: ...and under German the missing-engine note reads German', /^Kein Kommentar: die Erklär-Engine ist nicht heruntergeladen/.test(said), said);
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-3 follow-up threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-REVIEW-14: the exported report's dark palette and its graph/clock scale ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const oc = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    try {
        const tokens = (css) => Object.fromEntries([...css.matchAll(/(--mp-[\w-]+):\s*(#[0-9a-f]{3,8})/gi)].map(m => [m[1], m[2].toLowerCase()]));
        const page = tokens(/html\.dark\s*\{([^}]*)\}/.exec(oc)[1]);
        const reset = vm.runInContext(declSrc(rj, 'EXPORT_RESET') + '; EXPORT_RESET', vm.createContext({}));
        const file = tokens(/prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(reset)[1]);
        const off = Object.keys(page).filter(k => file[k] !== page[k]).map(k => `${k} ${file[k]} vs ${page[k]}`);
        ok('SHOT-REVIEW-14: every dark token of the exported file matches options.css html.dark (--mp-mute was the 3.6:1 #6b7079)',
           Object.keys(page).length >= 10 && !off.length, off);
        // the file's graph and clock: redrawn on a fixed canvas and laid out at the column's width with
        // the viewBox's height, so they scale evenly; the page's own pixel box under preserveAspectRatio="none" stretched them
        const ex = declSrc(rj, 'exportDocument');
        ok('SHOT-REVIEW-14: the export redraws the graph and clock on its own canvas',
           /buildGraphSvg\(true, EXPORT_GRAPH\)/.test(ex) && /buildClockSvg\(EXPORT_CLOCK\)/.test(ex));
        ok('SHOT-REVIEW-14: ...and lays them out in flow with an automatic height',
           /#rv_graph svg, \.rv-clock svg \{ position: static; height: auto; \}/.test(reset) && /\.rv-clock \{[^}]*height: auto/.test(reset));
        const ctx = vm.createContext({Math, report: {positions: [{lines: [{cp: 0}]}, {lines: [{cp: 50}]}], moves: [], phases: {}},
            Core: {clamp: (v, a, b) => Math.min(b, Math.max(a, v))}, CLASS_COLOUR: {}, esc: String, moveLabel: String, classLabel: String,
            phaseLabel: String, svgTextWidth: () => 40});
        vm.runInContext(declSrc(rj, 'EXPORT_GRAPH') + '\n' + declSrc(rj, 'buildGraphSvg'), ctx);
        const vb = /viewBox="([^"]*)"/.exec(vm.runInContext('buildGraphSvg(true, EXPORT_GRAPH)', ctx))[1];
        ok('SHOT-REVIEW-14: ...whose viewBox is the fixed canvas, not the page panel\'s box', vb === '0 0 800 220', vb);
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-14 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-2: the exported move table's Eval is the position after the move ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        // 1. e4 (+0.30 after it), 1... f6 (+0.80 after it): the eval bar and [%eval] give the position after each move
        const ctx = vm.createContext({String, esc: String, moveLabel: (m) => m.san, shownClass: (m) => m.klass, shownLabel: String,
            scoreText: (cp) => (cp / 100).toFixed(2), lossNum: (m) => m.cpLoss, uciToSan: () => '', Core: {phaseOf: () => 'opening'},
            report: {phases: {}, positions: [{fen: 'a', lines: [{cp: 20}]}, {fen: 'b', lines: [{cp: 30}]}, {fen: 'c', lines: [{cp: 80}]}],
                     moves: [{ply: 0, san: 'e4', klass: 'best', cpLoss: 0}, {ply: 1, san: 'f6', klass: 'mistake', cpLoss: 50}]}});
        vm.runInContext(declSrc(rj, 'exportMoveTable'), ctx);
        const evals = [...vm.runInContext('exportMoveTable()', ctx).matchAll(/<tr>\s*<td>[^<]*<\/td>\s*<td[^>]*><b>[^<]*<\/b><\/td>\s*<td class="n">([^<]*)<\/td>/g)].map(m => m[1]);
        ok('REVIEW2-VIS-2: the exported Eval of each move is the position after it (0.30, 0.80), not before (0.20, 0.30)',
           evals.join(' ') === '0.30 0.80', evals);
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-2 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-FORMATS-15: the exported move table names the units of Lost and Time ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    try {
        const ctx = vm.createContext({String, esc: String, moveLabel: (m) => m.san, shownClass: (m) => m.klass, shownLabel: String,
            scoreText: (cp) => (cp / 100).toFixed(2), lossNum: (m) => String(m.cpLoss), uciToSan: () => '', Core: {phaseOf: () => 'opening'},
            report: {phases: {}, positions: [{fen: 'a', lines: [{cp: 20}]}, {fen: 'b', lines: [{cp: -70}]}],
                     moves: [{ply: 0, san: 'f3', klass: 'mistake', cpLoss: 87, seconds: 12.3}]}});
        vm.runInContext(declSrc(rj, 'exportMoveTable'), ctx);
        const heads = [...vm.runInContext('exportMoveTable()', ctx).matchAll(/<th>([^<]*)<\/th>/g)].map(m => m[1]);
        ok('VIS-FORMATS-15: the bare 87 and 12.3 sit under "Lost (cp)" and "Time (s)"',
           heads[3] === 'Lost (cp)' && heads[5] === 'Time (s)', heads);
    } catch (e) { fails++; console.log('FAIL VIS-FORMATS-15 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-9 + REVIEW2-RARE-5: the HTML export copies the start position in one step ----
// It painted ply 0 through showPly (which ends Retry), then awaited the stylesheets and images before
// cloning and painting back: a Retry attempt was lost, an arrow key moved another position into the file,
// and Analyse game (report = null) or a classifier run (a new report) during the awaits threw or mixed two reviews.
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const exportSrc = ['exportHtml', 'exportDocument'].filter(n => new RegExp(`^async function ${n}\\(`, 'm').test(rj))
        .map(n => declSrc(rj, n)).join('\n');
    const make = () => {
        const c = vm.createContext({Promise, String, Map, console});
        vm.runInContext(`var report = {id: 'A', pgnText: ''}, cursor = 7, retry = null, boardAt = 7, saved = [], cssHook = null, imgHook = null;
            function paintPly(p) { cursor = p; boardAt = p; }
            function paintRetry() { cursor = retry.ply; boardAt = 'retry'; }
            function showPly(p) { retry = null; paintPly(p); }
            const $ = (id) => (id === 'rv-report' ? {outerHTML: '<div data-game="' + report.id + '" data-board="' + boardAt + '"></div>'}
                             : id === 'rv-indicators' ? {outerHTML: ''} : null);
            const document = {documentElement: {lang: 'en'}, createElement: () => { let h = ''; return {set innerHTML(v) { h = v; }, get innerHTML() { return h; },
                querySelector: () => null, querySelectorAll: (q) => (q === 'img[src]' ? [{src: 'p.svg'}] : [])}; }};
            const EXPORT_CSS = ['a.css'], EXPORT_RESET = '', EXPORT_GRAPH = {}, EXPORT_CLOCK = {};
            const buildGraphSvg = () => '', buildClockSvg = () => '', clockMoves = () => [];
            const inlineText = async () => { if (cssHook) { const h = cssHook; cssHook = null; h(); } return ''; };
            const inlineImage = async () => { if (imgHook) { const h = imgHook; imgHook = null; h(); } return 'data:x'; };
            const playerName = (col) => report.id + col, exportMoveTable = () => '', esc = String, tr = (k, d) => d;
            const Core = {formatDate: String}, localPgnDate = () => '01.01.2027', fileStem = () => 'f';
            const saveBlob = (b, name) => saved.push(b.html);
            function Blob(parts) { this.html = parts.join(''); }
            ${exportSrc}`, c);
        return c;
    };
    const btn = {disabled: false, textContent: 'Export report'};
    (async () => {
        try {
            const a = make();
            a.cssHook = () => a.showPly(5);   // ArrowRight while the button reads "Building..."
            await a.exportHtml(btn);
            ok('REVIEW2-RARE-5: an arrow key during the export leaves the file on the start position',
               a.saved.length === 1 && /data-board="0"/.test(a.saved[0]), a.saved);

            const b = make();
            vm.runInContext('retry = {ply: 3}; cursor = 3; boardAt = "retry";', b);
            await b.exportHtml(btn);
            ok('REVIEW2-VIS-9: exporting during a Retry keeps the attempt and puts its board back',
               b.retry && b.boardAt === 'retry' && b.cursor === 3 && /data-board="0"/.test(b.saved[0] || ''), [b.retry, b.boardAt, b.saved]);

            const c = make();
            c.imgHook = () => { c.report = null; };   // Analyse game clears the report
            let threw = null;
            try { await c.exportHtml(btn); } catch (e) { threw = String(e); }
            ok('REVIEW2-RARE-5: Analyse game during the export saves nothing and throws nothing', !threw && !c.saved.length, [threw, c.saved]);

            const d = make();
            d.imgHook = () => { d.report = {id: 'B', pgnText: ''}; };   // a classifier run lands its report
            await d.exportHtml(btn);
            ok('REVIEW2-RARE-5: a report swapped during the export is built again, never mixed with the old copy',
               d.saved.length === 1 && /data-game="B"/.test(d.saved[0]) && /Bw vs Bb/.test(d.saved[0]), d.saved);
            ok('REVIEW2-RARE-5: ...and the button comes back', !btn.disabled && btn.textContent === 'Export report', btn);
        } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-9/RARE-5 threw: ' + (e && e.stack || e)); }
    })();
}
// ---- audit 3.1.343 REVIEW2-VIS-18: the exported file carries the page's language, its English lines say so ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = ['exportDocument', 'exportHtml'].find(n => new RegExp(`^async function ${n}\\(`, 'm').test(rj));
    (async () => {
        try {
            const c = vm.createContext({Promise, String, Map});
            vm.runInContext(`var report = {id: 'A', pgnText: '', phases: {}, positions: [{fen: 'a'}, {fen: 'b', lines: [{cp: 30}]}],
                    moves: [{ply: 0, san: 'e4', klass: 'best', cpLoss: 0}]}, cursor = 0, retry = null, saved = [];
                function paintPly() {} function paintRetry() {} function showPly() {}
                const $ = (id) => (id === 'rv-report' ? {outerHTML: '<h3>Bericht</h3>'} : id === 'rv-indicators' ? {outerHTML: ''} : null);
                const document = {documentElement: {lang: 'de'}, createElement: () => { let h = ''; return {set innerHTML(v) { h = v; }, get innerHTML() { return h; },
                    querySelector: () => null, querySelectorAll: () => []}; }};
                const EXPORT_CSS = [], EXPORT_RESET = '', EXPORT_GRAPH = {}, EXPORT_CLOCK = {};
                const buildGraphSvg = () => '', buildClockSvg = () => '', clockMoves = () => [];
                const inlineText = async () => '', inlineImage = async () => 'data:x';
                const playerName = (col) => col, esc = String, tr = (k, d) => d, moveLabel = (m) => m.san, shownClass = (m) => m.klass,
                    shownLabel = () => 'Bester', scoreText = (cp) => String(cp), lossNum = (m) => String(m.cpLoss), uciToSan = () => '';
                const Core = {formatDate: String, phaseOf: () => 'opening'}, localPgnDate = () => '01.01.2027', fileStem = () => 'f';
                const saveBlob = (b) => saved.push(b.html);
                function Blob(parts) { this.html = parts.join(''); }
                ${declSrc(rj, fn)}
                ${declSrc(rj, 'exportMoveTable')}`, c);
            const html = fn === 'exportDocument' ? await c.exportDocument() : (await c.exportHtml(null), c.saved[0]);
            ok('REVIEW2-VIS-18: a German export declares <html lang="de">, not "en"', /<html lang="de">/.test(html), html.slice(0, 80));
            ok('REVIEW2-VIS-18: ...and its English title, table heading, column names, phases and footer are marked lang="en"',
               /<title lang="en">Game review/.test(html) && /<h3 class="set-h" lang="en">Every move/.test(html) && /<thead lang="en">/.test(html)
               && /<td lang="en">opening<\/td>/.test(html) && /<p class="rv-status" lang="en">Generated/.test(html)
               && /<b>Bester<\/b>/.test(html), html);
        } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-18 threw: ' + (e && e.stack || e)); }
    })();
}
// ---- audit 3.1.343 REVIEW2-VIS-16 / REVIEW2-RARE-14: download names keep non-Latin player names ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const c = vm.createContext({});
        vm.runInContext(`var report = null;\n${declSrc(rj, 'fileStem')}`, c);
        const stem = (White, Black) => { c.report = {game: {tags: {White, Black}}}; return vm.runInContext('fileStem()', c); };
        ok('REVIEW2-VIS-16: Cyrillic names stay in the file name', stem('Иванов', 'Петров') === 'review-Иванов-vs-Петров', stem('Иванов', 'Петров'));
        ok('REVIEW2-RARE-14: ...so two such games get different names',
           stem('Карякин', 'Непомнящий') !== stem('Иванов', 'Петров'), stem('Карякин', 'Непомнящий'));
        ok('REVIEW2-VIS-16: CJK and Devanagari (with its vowel signs) survive whole',
           stem('丁立人', 'विश्वनाथन') === 'review-丁立人-vs-विश्वनाथन', stem('丁立人', 'विश्वनाथन'));
        ok('REVIEW2-VIS-16: ASCII names keep their old stem, punctuation and spaces still fold to _',
           stem('Carlsen, Magnus', 'José/Duda') === 'review-Carlsen_Magnus-vs-José_Duda' && stem('', '') === 'review-white-vs-black',
           stem('Carlsen, Magnus', 'José/Duda'));
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-16 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-I18N-14 / VIS-FORMATS-2 / REVIEW2-VIS-4: the game picker shows DD.MM.YYYY dates ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const c = {console};
        c.self = c;
        vm.createContext(c);
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
        vm.runInContext(`const Core = self.MephistoReviewCore; let games = [], boxText = '', boxPick = '0';
            const els = {};
            const $ = (id) => els[id] || (els[id] = {value: '', innerHTML: '', classList: {add() {}, remove() {}, toggle() {}, contains: () => false}});
            const esc = (s) => String(s); function markGameRules() {} function note() {} function syncRunAll() {}
            const tr = (k, d) => d; const detectVariantFrom = () => ''; const selectedGame = () => games[0];
            ${declSrc(rj, 'parsePgnBox')}`, c);
        const g = (w, b, d) => `[White "${w}"]\n[Black "${b}"]\n[Date "${d}"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n\n`;
        vm.runInContext('$("rv_pgn")', c).value = g('alice', 'bob', '2026.12.17') + g('carol', 'dave', '????.??.??') + g('eve', 'fay', '2026.03.??');
        vm.runInContext('parsePgnBox()', c);
        const opts = [...vm.runInContext('$("rv_game_select").innerHTML', c).matchAll(/<option value="\d">([^<]*)<\/option>/g)].map(m => m[1]);
        ok('VIS-I18N-14: a picker entry shows the date as DD.MM.YYYY, not the PGN YYYY.MM.DD', opts[0] === '1. alice - bob  1-0  17.12.2026', opts);
        ok('REVIEW2-VIS-4: an unknown date leaves no ????.??.?? (and no trailing gap)', opts[1] === '2. carol - dave  1-0', opts);
        ok('VIS-FORMATS-2: a partly known date shows only its known part', opts[2] === '3. eve - fay  1-0  03.2026', opts);
    } catch (e) { fails++; console.log('FAIL VIS-I18N-14 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-RARE-6: a fetch that lands after the user left Review is dropped quietly ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const c = vm.createContext({});
        vm.runInContext(`let games = ['kept'], report = null, lastNote = null, boxText = '', boxPick = '0';
            const Core = {parsePgn: () => [], formatDate: String};
            const $ = () => null;   // another options page is up: no review element exists
            const esc = String, tr = (k, d) => d, detectVariantFrom = () => '', selectedGame = () => games[0];
            function markGameRules() {} function syncRunAll() {}
            ${declSrc(rj, 'note')}
            ${declSrc(rj, 'parsePgnBox')}
            ${declSrc(rj, 'loadPgnText')}
            // the rv_fetch_btn handler's body after its await
            function fetched(text) { try { loadPgnText(text); } catch (e) { note(String(e.message || e), true); } }`, c);
        vm.runInContext('fetched("[White \\"a\\"]\\n\\n1. e4 e5 *")', c);
        ok('REVIEW2-RARE-6: no TypeError is kept to be shown in red on the next visit',
           vm.runInContext('lastNote', c) === null, vm.runInContext('lastNote', c));
        ok('REVIEW2-RARE-6: ...and the module\'s games are not wiped by parsing the missing box',
           vm.runInContext('games.length === 1 && games[0] === "kept"', c), vm.runInContext('games', c));
    } catch (e) { fails++; console.log('FAIL REVIEW2-RARE-6 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-RARE-3: Stop during the coach / classifier step stops it ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        // 1. the real eeRun: a sandbox that never answers, Stop pressed 50 ms in
        const src = fs.readFileSync(ROOT + '/src/options/pages/review/ee-host.js', 'utf8');
        const listeners = new Set();
        let removed = 0;
        const c = vm.createContext({Promise, Error, String, Object, setTimeout, clearTimeout, setInterval, clearInterval, console,
            chrome: {runtime: {getURL: (p) => p}},
            document: {createElement: () => ({style: {}, contentWindow: {postMessage() {}}, remove() { removed++; }}), body: {appendChild() {}}},
            window: {addEventListener: (t, f) => listeners.add(f), removeEventListener: (t, f) => listeners.delete(f)}});
        c.self = c;
        const ee = vm.runInContext(src.replace(/^export \{[^}]*\};?\s*$/m, '') + '\n({eeRun})', c);
        let stop = false;
        setTimeout(() => { stop = true; }, 50);
        const t0 = Date.now();
        const got = await ee.eeRun({wasm: new ArrayBuffer(1)}, [], {timeoutMs: 30000, isCancelled: () => stop})
            .then(() => 'resolved', (e) => String(e.message));
        const ms = Date.now() - t0;
        // 'stopped' is the proof (the timeout rejects with another message); ms only has to be far under the 30 s
        // timeout: the rest of this file runs synchronously first, which took the 200 ms poll to ~1050 ms in the suite
        ok('REVIEW2-RARE-3: Stop ends a coach/classifier run at once, not after its timeout', got === 'stopped' && ms < 10000, {got, ms});
        ok('REVIEW2-RARE-3: ...and takes the sandbox frame and its listener down', removed === 1 && listeners.size === 0, {removed, listeners: listeners.size});

        // 2. the real onRun: Stop while the coach is asked keeps the analysis and says the commentary stopped
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const fn = (name) => declSrc(rj, name) + '\n';
        const el = () => ({disabled: false, value: '', textContent: '', classList: {add() {}, remove() {}, toggle() {}}, scrollIntoView() {}});
        const els = {};
        const r = vm.createContext({console, Promise, setTimeout, Error, String, Object, Math,
            $: (id) => (els[id] = els[id] || el()), cfg: (k) => ({rv_explain: true, rv_variant: 'chess'}[k]),
            progress() {}, renderReport() {}, renderBatch() {}, disposeRig() {}, gameText: () => '', run4pcReview() {},
            games: [{tags: {}}], selectedGame: () => ({tags: {}}),
            startRig: async () => ({opts: {variant: 'chess'}}),
            runReview: async () => ({positions: [], moves: [], opts: {variant: 'chess'}}),
            eeCached: async () => ({}), eeCommands: () => [], eeElo: () => 1500, applyEeProse: (b) => { b.prose = {ok: true}; }});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, is4pcGame = false, lastNote = null;\n'
            + 'var eeRun = (a, cmds, o) => { cancel = true; note(stoppingNote()); '   // Stop pressed while the coach runs
            + 'return (o && o.isCancelled && o.isCancelled()) ? Promise.reject(new Error("stopped")) : Promise.resolve({}); };\n'
            + fn('tr') + fn('stoppingNote') + fn('stoppedNote') + fn('settleStopNote') + fn('note') + fn('onRun') + fn('addCoachProse') + fn('noteRunEnd') + KEEP, r);
        await r.onRun();
        const rep = vm.runInContext('report', r);
        ok('REVIEW2-RARE-3: a Stop during the coach keeps the finished analysis without the commentary, and says so',
           rep && rep.prose && rep.prose.error === 'Stopped.' && els.rv_pgn_status.textContent === 'Stopped.',
           {prose: rep && rep.prose, status: els.rv_pgn_status.textContent});

        // 3. the classifier button: a verdict that lands after Stop is not rendered beside "Stopped."
        const dom = {};
        let rendered = 0;
        const e = vm.createContext({console: {warn() {}}, JSON, Math, String, Promise, Error, $: (id) => (dom[id] = dom[id] || Object.assign(el(), {addEventListener(ev, f) { this.click = f; }})),
            renderBatch() {}, progress() {}, renderReport() { rendered++; }, games: [{tags: {}}], gameText: () => '1. e4 *', selectedGame: () => ({tags: {}}),
            eeCached: async () => ({}), charmCached: async () => null, eeSync() {}, charmSync() {}, eeRow: {sync() {}}, charmRow: {sync() {}}, eeTier: () => ({movetime: 1000, build: 'x', label: 'Card'}), sfCached: async () => ({}),
            buildPositions: () => ({positions: [], moves: []}), sfSearch: async () => {}, EE_MULTIPV: 2, EE_DEPTH: 10,
            cfg: () => false, lookupOpening: async () => ({}), assemble: () => ({}), sfNiceName: () => 'SF', SF16_BUILD: 'y',
            eeCommands: () => [], eeElo: () => null, applyEeVerdict() {}, eeEngineLabel: () => '', eeInstalled: 1, disposeRig() {}});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, lastNote = null;\n'
            + 'var eeRun = async () => { cancel = true; return {}; };\n'   // Stop lands as the verdict comes back
            + ['tr', 'awayStatus', 'statusLine', 'stoppingNote', 'stoppedNote', 'settleStopNote', 'note'].map(n => declSrc(rj, n)).join('\n') + '\n\n'
            + declSrc(rj, 'eeSay') + '\n'
            + clickWiring(rj, 'rv_ee_run'), e);
        await dom.rv_ee_run.click();
        ok('REVIEW2-RARE-3: the classifier run stopped by Stop renders no report and says Stopped, not "Classified by"',
           rendered === 0 && vm.runInContext('report', e) === null && dom.rv_ee_status.textContent === 'Stopped.',
           {rendered, status: dom.rv_ee_status.textContent});
    } catch (e) { fails++; console.log('FAIL REVIEW2-RARE-3 threw: ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.343 REVIEW2-VIS-12: the time budget names its unit and the arrow keys step like the buttons ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const els = {rv_limit_kind: {value: 'time'}, rv_limit_num: {value: ''}, rv_limit_value: {value: ''}, rv_limit_unit: {hidden: true}};
    const c = vm.createContext({$: id => els[id], isFinite, parseFloat, Math, String, storedFor: (k) => k === 'time' ? 1000 : 16,
        DEPTH_DEFAULT: 20, TIME_DEFAULT_MS_UI: 1000, setCfg() {}, PER_KIND_KEY: {time: 'rv_limit_time', depth: 'rv_limit_depth'}, updateEngineOptions() {}});
    vm.runInContext(declSrc(rv, 'syncLimitUi'), c);
    c.syncLimitUi();
    const n = els.rv_limit_num;
    // what Chrome's stepUp() lands on for the focused box: the next multiple of step counted from min
    const stepUp = (v) => { const base = +n.min, st = +n.step; return Math.round((Math.floor((v - base) / st + 1e-9) + 1) * st * 1e6) / 1e6 + base; };
    ok('REVIEW2-VIS-12: Arrow-Up from the default 1 s gives 1.5, the same as the + button', +n.value === 1 && stepUp(1) === 1 + +n.step, {min: n.min, step: n.step, up: stepUp(1)});
    ok('REVIEW2-VIS-12: the time box shows its seconds unit', els.rv_limit_unit.hidden === false);
    els.rv_limit_kind.value = 'depth'; c.syncLimitUi();
    ok('REVIEW2-VIS-12: ...and a depth hides it', els.rv_limit_unit.hidden === true);
}
// ---- audit 3.1.343 REVIEW2-RARE-9: a gone native host is replaced even while a fairy Game type shows Fairy-Stockfish ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fnOf = (name) => declSrc(rj, name) + '\n';
    // like the real select: assigning a value picks a matching option even when it is disabled
    const sel = {opts: [], _v: '', classList: {toggle() {}}, addEventListener() {},
        get options() { return sel.opts; }, get value() { return sel._v; }, set value(v) { sel._v = sel.opts.some(o => o.value === v) ? v : ''; }};
    Object.defineProperty(sel, 'innerHTML', {set(h) { sel.opts = [...h.matchAll(/<option value="([^"]+)"( disabled)?/g)].map(m => ({value: m[1], disabled: !!m[2]})); sel._v = sel.opts[0]?.value || ''; }, get() { return ''; }});
    const store = {rv_variant: 'variant', rv_variant_which: 'crazyhouse', rv_mode: 'own', rv_engine: 'sf19-native'};
    const c = vm.createContext({console, String, Object,
        ENGINES: [{id: 'sf19-native', label: 'Stockfish 19 (native)', kind: 'native'}, {id: 'sf18', label: 'Stockfish 18 (WASM)', kind: 'wasm'},
                  {id: 'fairy-stockfish-14-nnue', label: 'Fairy-Stockfish 14 (WASM)', kind: 'wasm'}],
        nativeAvailable: null, esc: (s) => s, tr: (k, d) => d, cfg: (k) => store[k], setCfg: (k, v) => { store[k] = v; },
        $: (id) => (id === 'rv_engine' ? sel : null), document: {querySelectorAll: () => []},
        RV_FAIRY_ONLY: ['crazyhouse', '3check'], RV_FAIRY_ENGINE: 'fairy-stockfish-14-nnue', syncLimitUi() {}, syncBudgetFor4pc() {}});
    vm.runInContext(fnOf('rvChessVariant') + fnOf('updateEngineOptions') + declSrc(rj, 'rvModeSync') + '\nrvModeSync();\n' + declSrc(rj, 'wireEngineSelect') + '\nwireEngineSelect();\n', c);
    vm.runInContext("nativeAvailable = {'sf19-native': false}; updateEngineOptions();", c);   // the probe finds the host gone
    ok('REVIEW2-RARE-9: the probe replaces a stored engine whose host is gone while crazyhouse shows Fairy-Stockfish',
       store.rv_engine === 'sf18' && sel.value === 'fairy-stockfish-14-nnue', [store.rv_engine, sel.value]);
    store.rv_variant = 'chess'; vm.runInContext('rvModeSync()', c);
    ok('REVIEW2-RARE-9: ...and back on Chess the select shows a usable engine, not the greyed-out one', sel.value === 'sf18', sel.value);
}
// ---- audit 3.1.343 REVIEW2-RARE-7: two quick tier changes cannot leave the Stockfish row naming the old build ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const el = () => ({textContent: '', hidden: false, classList: {toggle(c, on) { this.on = on; }}});
        const dom = {rv_sf_get: el(), rv_sf_forget: el()};
        const reads = [];
        const store = {rv_ee_tier: 'fast'};
        const c = vm.createContext({console, Promise, String, $: (id) => dom[id], cfg: (k) => store[k], SF16_BUILD: 'sf16',
            eeTier: (t) => ({build: t === 'card' ? 'sf18' : 'sf16'}), mb: (b) => String(b), eeEngineLabel: () => 'x',
            tr: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? v[n] : m)),
            sfCached: (build) => new Promise(res => reads.push({build, res})), said: []});
        vm.runInContext('const sfSay = (t) => said.push(t);\n'
            + ['sfBuildNow', 'sfNiceName', 'sfSize', 'sfSyncSeq', 'sfSync'].map(n => declSrc(rj, n)).join('\n') + '\nglobalThis.sfSync = sfSync;', c);
        const slow = c.sfSync();                    // Game Review tier: SF 16.1, cached, slow to read
        store.rv_ee_tier = 'card';
        const fast = c.sfSync();                    // the card tier: SF 18 Lite, not cached
        reads[1].res(null); await fast;
        reads[0].res({bytes: 72351744}); await slow;
        ok('REVIEW2-RARE-7: the stale SF 16.1 answer landing last leaves the row on SF 18 Lite with its Download button',
           /Stockfish 18 Lite/.test(dom.rv_sf_get.textContent) && dom.rv_sf_get.classList.on === false && !/ready/.test(c.said[c.said.length - 1]),
           {get: dom.rv_sf_get.textContent, hidden: dom.rv_sf_get.classList.on, said: c.said});
    } catch (e) { fails++; console.log('FAIL REVIEW2-RARE-7 threw: ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.343 REVIEW2-RARE-2: a second classifier click during the engine read starts no second run ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const handlerSrc = clickWiring(rj, 'rv_ee_run');
        const el = () => ({disabled: false, value: '', textContent: '', classList: {add() {}, remove() {}, toggle() {}}, scrollIntoView() {}});
        const dom = {};
        let reads = 0, searches = 0, assets = {bytes: 1};
        const pending = [], release = () => pending.splice(0).forEach(res => res(assets));   // every read in flight
        const e = vm.createContext({console: {warn() {}}, JSON, Math, String, Promise, Error,
            away: false, $: (id) => e.away ? null : (dom[id] = dom[id] || Object.assign(el(), {addEventListener(ev, f) { this.click = f; }})),
            progress() {}, renderReport() {}, renderBatch() {}, games: [{tags: {}}], gameText: () => '', selectedGame: () => ({tags: {}}),
            eeCached: () => { reads++; return new Promise(res => pending.push(res)); },
            eeSync() {}, charmSync() {}, eeRow: {sync() {}}, charmRow: {sync() {}}, eeTier: () => ({movetime: 1000, build: 'sf16', label: 'Card'}), SF16_BUILD: 'sf16',
            sfCached: async () => { searches++; return null; }, cfg: () => false, eeInstalled: 1, disposeRig() {}});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, lastNote = null, runInputText = "", runInputPick = "0";\n'
            + ['tr', 'awayStatus', 'statusLine', 'stoppingNote', 'stoppedNote', 'settleStopNote', 'note'].map(n => declSrc(rj, n)).join('\n') + '\n\n'
            + declSrc(rj, 'eeSay') + '\n' + handlerSrc, e);
        const first = dom.rv_ee_run.click();
        const second = dom.rv_ee_run.click();       // the double-click's second click, while the wasm is still being read
        const blockedRun = vm.runInContext('running', e) === true && dom.rv_run.disabled === true;
        release(); await first; await second;
        ok('REVIEW2-RARE-2: a double-click on Run starts one classifier run, and Analyse game is blocked during the read',
           reads === 1 && searches === 1 && blockedRun, {reads, searches, blockedRun});
        assets = null;
        const none = dom.rv_ee_run.click(); release(); await none;
        ok('REVIEW2-RARE-2: ...and with no engine downloaded the claim is given back',
           vm.runInContext('running', e) === false && dom.rv_run.disabled === false, {running: vm.runInContext('running', e), run: dom.rv_run.disabled});
        // audit 3.1.347 BUG-22: the page is left during that read; it threw and `running` stayed true until a reload
        for (const [what, have] of [['the run goes on without the page', {bytes: 1}], ['with no engine it gives the claim back', null]]) {
            assets = have; searches = 0; e.away = false; dom.rv_pgn = Object.assign(el(), {value: '1. e4 e5'});
            const left = dom.rv_ee_run.click(); e.away = true; release();
            const threw = await left.then(() => null, x => x.message);
            ok(`BUG-22 (3.1.347): Game Review left during the engine read: ${what}`, threw === null && vm.runInContext('running', e) === false
               && searches === (have ? 1 : 0) && vm.runInContext('runInputText', e) === '1. e4 e5', [threw, vm.runInContext('running', e), searches, vm.runInContext('runInputText', e)]);
            // ...and opened again before it ends: restoreReport (the real rule) turned these three off or on for the run
            e.away = false; for (const id of ['rv_run', 'rv_run_all', 'rv_stop']) e.$(id).disabled = id !== 'rv_stop';
            const again = dom.rv_ee_run.click(); release(); await again;
            ok(`BUG-22 (3.1.347): ...and on a page opened again (${have ? 'run' : 'no engine'}) Analyse game, Analyse all and Run are back, Stop is off`,
               !dom.rv_run.disabled && !dom.rv_run_all.disabled && !dom.rv_ee_run.disabled && dom.rv_stop.disabled === true, ['rv_run', 'rv_run_all', 'rv_ee_run', 'rv_stop'].map(id => dom[id].disabled));
        }
    } catch (err) { fails++; console.log('FAIL REVIEW2-RARE-2 threw: ' + (err && err.stack || err)); }
})();
// ---- audit 3.1.343 REVIEW2-RARE-4: an engine run and a chess.com review never overwrite each other's report ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const el = () => ({disabled: false, value: '', textContent: '', focus() {}, classList: {add() {}, remove() {}, toggle() {}}, scrollIntoView() {}});
        const dom = {};
        let sent = 0, consents = 0, starts = 0, reads = 0;
        const said = [];
        const prior = {tag: 'the engine report on screen'};
        const e = vm.createContext({console: {warn() {}}, JSON, Math, String, Promise, Error,
            $: (id) => (dom[id] = dom[id] || Object.assign(el(), {addEventListener(ev, f) { this.click = f; }})),
            statusLine: (id, t, bad) => said.push({id, t, bad}),
            games: [{tags: {}}], gameText: () => '1. e4 e5', selectedGame: () => ({tags: {}}), cfg: () => false,
            ccrConsent: async () => { consents++; return true; }, buildCcrGame: () => ({}), ccrPane() {},
            chrome: {runtime: {sendMessage: async () => { sent++; return {error: 'x'}; }}}, MephistoI18n: {errText: (c) => c, t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))},
            startRig: async () => { starts++; return null; }, eeCached: async () => { reads++; return null; }, eeSync() {}, charmSync() {}, eeRow: {sync() {}}, charmRow: {sync() {}}, progress() {}});
        vm.runInContext('var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, lastNote = null,'
            + ' runInputText = "", runInputPick = "0", is4pcGame = false, ccrLastError = "", ccrLastDetail = "", CCR_TIER_SENT = "t";\n'
            + ['tr', 'awayStatus', 'stoppingNote', 'stoppedNote', 'settleStopNote', 'note', 'onRun'].map(n => declSrc(rj, n)).join('\n') + '\n\n'
            + declSrc(rj, 'eeSay') + '\n'
            + clickWiring(rj, 'rv_ccr_run') + '\n'
            + clickWiring(rj, 'rv_ee_run'), e);
        e.report = prior;
        vm.runInContext('running = true; report = globalThis.report;', e);
        await dom.rv_ccr_run.click();
        ok('REVIEW2-RARE-4: Ask chess.com during an engine run sends nothing and says why',
           sent === 0 && consents === 0 && said.some(s => s.id === 'rv_ccr_status' && /analysis is running/.test(s.t)), {sent, consents, said});
        vm.runInContext('running = false; ccrInFlight = true;', e);
        said.length = 0;
        await vm.runInContext('onRun()', e);
        await dom.rv_ee_run.click();
        ok('REVIEW2-RARE-4: ...and Analyse game or the classifier while a chess.com review is out starts nothing and keeps its board',
           starts === 0 && reads === 0 && vm.runInContext('report', e) === prior && vm.runInContext('running', e) === false
           && /still on its way/.test(dom.rv_pgn_status.textContent) && said.some(s => s.id === 'rv_ee_status' && /still on its way/.test(s.t)),
           {starts, reads, kept: vm.runInContext('report', e) === prior, note: dom.rv_pgn_status.textContent, said});
    } catch (err) { fails++; console.log('FAIL REVIEW2-RARE-4 threw: ' + (err && err.stack || err)); }
})();
// ---- audit 3.1.343 SHOT-REVIEW-18: Fit Humanize asks with two named buttons, not a typed 1 or 2 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
        const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
        const els = {}, fits = [], prompted = [];
        const c = vm.createContext({String, Object, console,
            MephistoI18n: {t: (k, d, v) => String(k in de ? de[k] : d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))},
            prompt: (q) => { prompted.push(q); return '2'; }, fitHumanize: (m, col) => { fits.push(col); return {n: 9, pct: {best: 40}}; },
            MephistoConfig: {set() {}}, setCfg() {}, lastNote: null,
            $: (id) => (els[id] = els[id] || {id, textContent: '', hidden: true, on: {},
                classList: {toggle(k, on) { if (k === 'hidden') els[id].hidden = !!on; }, add(k) { if (k === 'hidden') els[id].hidden = true; }},
                addEventListener(ev, f) { this.on[ev] = f; }})});
        vm.runInContext(['tr', 'awayStatus', 'statusLine'].map(n => declSrc(rv, n)).join('\n') + '\nvar report = {moves: [1], game: {tags: {White: "Anna", Black: "Ben"}}};\n'
            + declSrc(rv, 'wireFit') + '\nwireFit();\n', c);
        els.rv_fit.textContent = 'Humanize an Spieler anpassen';
        els.rv_fit.on.click();
        const opened = {shown: !els.rv_fit_pick.hidden, w: els.rv_fit_w.textContent, b: els.rv_fit_b.textContent};
        els.rv_fit_b.on.click();
        ok('SHOT-REVIEW-18: Fit opens two buttons named after the players, with no native prompt',
           prompted.length === 0 && opened.shown && opened.w === 'Anna (Weiß)' && opened.b === 'Ben (Schwarz)'
           && /id="rv_fit_pick" class="set-row hidden"/.test(html), {prompted, opened});
        ok('SHOT-REVIEW-18: ...the Black button fits Black, closes the row and reports in a status line under it, not in the button',
           fits.join() === 'b' && els.rv_fit_pick.hidden && /9/.test(els.rv_fit_status.textContent) && !els.rv_fit_status.hidden
           && els.rv_fit.textContent === 'Humanize an Spieler anpassen' && /id="rv_fit_status" class="rv-status hidden"/.test(html),
           {fits, status: els.rv_fit_status.textContent, btn: els.rv_fit.textContent});
        els.rv_fit.on.click();
        vm.runInContext('report = {moves: [2], game: {tags: {}}};', c);   // a new run's report lands while the row is open
        els.rv_fit_w.on.click();
        els.rv_fit.on.click(); els.rv_fit_cancel.on.click();
        ok('SHOT-REVIEW-18: ...a pick after the report changed fits nothing, and Cancel closes the row',
           fits.length === 1 && els.rv_fit_pick.hidden, {fits, hidden: els.rv_fit_pick.hidden});
    } catch (e) { fails++; console.log('FAIL SHOT-REVIEW-18 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 REVIEW2-VIS-11: browser shortcuts and page scrolling keys are not taken by the board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        let rect = {top: 100, bottom: 500};
        const c = vm.createContext({innerHeight: 800, $: () => ({getBoundingClientRect: () => rect})});
        vm.runInContext('let report = {positions: [1, 2, 3, 4]}, retry = null, cursor = 1, steps = [];\n'
            + 'const showPly = (n) => steps.push(n); const stepMistake = (d) => steps.push("m" + d);\n'
            + declSrc(rj, 'boardOnScreen') + '\n' + declSrc(rj, 'onKey'), c);
        const press = (key, mods = {}) => {
            let prevented = false;
            vm.runInContext('steps.length = 0', c);
            vm.runInContext('onKey', c)({key, ...mods, target: {matches: () => false, closest: () => null}, preventDefault() { prevented = true; }});
            return {steps: vm.runInContext('steps.join()', c), prevented};
        };
        const mod = ['altKey', 'metaKey', 'ctrlKey'].map(m => [m, press('ArrowLeft', {[m]: true}), press('ArrowRight', {[m]: true})]);
        ok('REVIEW2-VIS-11: Alt, Cmd or Ctrl with an arrow is left to the browser (Back/Forward), the board does not step',
           mod.every(([, l, r]) => !l.steps && !l.prevented && !r.steps && !r.prevented), mod);
        const plain = [press('ArrowLeft'), press('ArrowRight', {shiftKey: true}), press('Home'), press('End')];
        ok('REVIEW2-VIS-11: ...plain and Shift arrows still step, and Home/End step while the board is on screen',
           plain.map(p => p.steps).join('|') === '0|m1|0|3' && plain.every(p => p.prevented), plain);
        rect = {top: 1400, bottom: 1800};   // scrolled up to the settings: the board is below the fold
        const off = [press('Home'), press('End')];
        ok('REVIEW2-VIS-11: ...with the board off screen Home/End scroll the page instead',
           off.every(p => !p.steps && !p.prevented), off);
    } catch (e) { fails++; console.log('FAIL REVIEW2-VIS-11 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-A11Y-13: a focused toggle checkbox does not mute the board keys ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
        const c = vm.createContext({innerHeight: 800, $: () => ({getBoundingClientRect: () => ({top: 100, bottom: 500})})});
        vm.runInContext('let report = {positions: [1, 2, 3, 4]}, retry = null, cursor = 1, steps = [];\n'
            + 'const showPly = (n) => steps.push(n); const stepMistake = (d) => steps.push("m" + d);\n'
            + declSrc(rj, 'boardOnScreen') + '\n' + declSrc(rj, 'onKey'), c);
        // enough of Element.matches for the selector lists onKey uses: "tag" and "tag:not([type=x])"
        const el = (tag, type) => ({closest: () => null, matches: (sel) => sel.split(',').some((s) => {
            const m = s.trim().match(/^(\w+)((?::not\(\[type=\w+\]\))*)$/);
            if (!m || m[1] !== tag) return false;
            return [...m[2].matchAll(/\[type=(\w+)\]/g)].every(([, t]) => t !== type);
        })});
        const press = (target) => {
            let prevented = false;
            vm.runInContext('steps.length = 0', c);
            vm.runInContext('onKey', c)({key: 'ArrowRight', target, preventDefault() { prevented = true; }});
            return {steps: vm.runInContext('steps.join()', c), prevented};
        };
        const cb = press(el('input', 'checkbox'));
        ok('VIS-A11Y-13: ArrowRight with a toggle checkbox focused still steps the board', cb.steps === '2' && cb.prevented, cb);
        const typed = [el('input', 'text'), el('input', 'number'), el('textarea'), el('select')].map(press);
        ok('VIS-A11Y-13: ...text, number, textarea and select keep their arrow keys', typed.every(p => !p.steps && !p.prevented), typed);
    } catch (e) { fails++; console.log('FAIL VIS-A11Y-13 threw: ' + (e && e.stack || e)); }
}
