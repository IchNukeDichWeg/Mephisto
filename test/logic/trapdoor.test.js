// Logic checks: Trap Door Chess (its rules, the page reader, the panel, the Analysis page, its native host).
// Run alone with: node test/logic/trapdoor.test.js
const {fs, vm, ROOT, ok, chessWorld, eq, declSrc, declsOf, panelSource, contentSource, reviewSource, analysisSource, generalSource, settings} = require('./harness');
const {fakeWorld} = require('../fake-world'), {python} = require('../python');
const crypto = require('crypto'), {execFile} = require('child_process');
const DIR = ROOT + '/src/options/pages/analysis/', an = analysisSource();
const decls = (...names) => declsOf(an, names) + '\n';

(async () => {
    // the class as every page gets it: chess.js hands `trapdoor` over to it
    const page = chessWorld({}, ['lib/trapdoor.js']);
    const Chess = vm.runInContext('Chess', page), T = function (fen) { return new Chess('trapdoor', fen); };
    const state = (c) => {
        const f = c.fallen();
        const st = f ? (f === 'both' ? 'Kings exploded' : c.kingTaken() ? 'King captured' : 'King exploded') : c.isCheckmate() ? 'Checkmate' : c.isStalemate() ? 'Stalemate'
            : c.isThreefoldRepetition() ? 'Threefold repetition' : +c.fen().split(' ')[4] >= 100 ? '50-move rule' : null;
        const legal = c.moves({verbose: true}).map(m => [m.lan, m.san]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
        return [c.fen(), legal, c.inCheck(), c.countdown, st, c.isInsufficientMaterial(), c.isThreefoldRepetition()];
    };
    // ---- the rules, against games a separate implementation in Python played. Every position has a checksum over
    // its FEN, all its legal moves in both notations, check, countdown, result, bare kings and repetition ----
    {
        const {games} = JSON.parse(fs.readFileSync(ROOT + '/test/fixtures/trapdoor-games.json', 'utf8'));
        let positions = 0, dropped = 0, onSpot = 0; const bad = [], ends = new Set(), lines = [];
        games.forEach((g, k) => {
            const c = new T(g.fen), moves = g.moves ? g.moves.split(' ') : [];
            for (let i = 0; i * 6 < g.sums.length; i++) {
                const s = state(c); positions++; dropped += c.dropped ? 1 : 0; ends.add(s[4]);
                if (crypto.createHash('sha1').update(JSON.stringify(s)).digest('hex').slice(0, 6) !== g.sums.slice(i * 6, i * 6 + 6)) { bad.push([k, i, s[0]]); break; }
                if (c.dropped) for (const p of c.board().flat()) if (p && p.color !== c.turn()) {
                    const by = c._pseudo().filter(m => m.flags.includes('c') && 'abcdefgh'[m.to & 7] + ((m.to >> 3) + 1) === p.square);
                    const from = [...new Set(by.map(m => 'abcdefgh'[m.from & 7] + ((m.from >> 3) + 1)))].sort(), got = c.attackers(p.square, c.turn()).sort();
                    onSpot += by.some(m => m.inPlace) ? 1 : 0; if (String(from) !== String(got)) lines.push([s[0], p.square, got, from]);
                }
                if (i < moves.length) c.move({from: moves[i].slice(0, 2), to: moves[i].slice(2, 4), promotion: moves[i][4]});
            }
        });
        ok(`Trap Door rules: ${positions} positions of ${games.length} recorded games agree`, positions > 1500 && !bad.length, bad.slice(0, 3));
        ok(`...after the drop the attackers of a piece are the men that can take it, a pawn promoting on the spot too (${onSpot} times)`, onSpot > 20 && !lines.length, [onSpot, lines.slice(0, 3)]);
        ok('...and they cover the board after the drop, fallen kings and a taken one', dropped > 300 && ends.has('King exploded') && ends.has('Kings exploded') && ends.has('King captured'), [dropped, [...ends]]);
    }
    // ---- the rules named one by one, so that a failure says which ----
    {
        const at = (fen, ...mv) => { const c = new T(fen); mv.forEach(m => c.move(m)); return c; };
        const c = at('4r3/4k3/8/8/8/8/3K4/R7 b - - 4 12', 'Kd7');
        ok('Black\'s move 12 drops the ring and what stands on it', c.dropped && !c.get('a1') && !c.get('e8') && c.get('d7')?.type === 'k' && !c.fallen(), c.fen());
        ok('...White\'s move 12 does not', !at('8/3k4/8/8/8/8/3K4/R7 w - - 4 12', 'Kd3').dropped);
        ok('a king on the ring falls and loses, both kings on it draw',
           at('8/3k4/8/8/8/8/8/3K4 b - - 0 12', 'Kd6').fallen() === 'w' && at('8/4k3/8/8/8/8/3K4/8 b - - 0 12', 'Ke8').fallen() === 'b'
           && at('8/4k3/8/8/8/8/8/3K4 b - - 0 12', 'Ke8').fallen() === 'both');
        const over = at('8/3k4/8/8/8/8/8/3K4 b - - 0 12', 'Kd6');
        ok('...and the game is over: no move, no mate, no check', !over.moves().length && !over.isCheckmate() && !over.isStalemate() && !over.inCheck());
        const p = new T('8/2P1k3/3P4/8/8/3K4/8/8 w - - 0 13');
        ok('after the drop a pawn promotes on the seventh rank, and no piece moves in the turn that promotes one already there',
           p.moves({square: 'd6', verbose: true}).filter(m => m.to === 'd7').map(m => m.promotion).sort().join('') === 'bnqr'
           && p.moves({square: 'c7', verbose: true}).every(m => m.promotion && page.TrapDoorChess.inPlace(m.lan)) && p.moves().includes('Kc4+'), p.moves());
        const spot = '8/2P5/4k3/8/8/3K4/8/8 w - - 7 13', sp = new T(spot), on = (fen, sq) => new T(fen).moves({square: sq, verbose: true});
        eq('one already there promotes on the spot and the new piece moves on in the same turn', [at(spot, 'c7b5n').fen(), at(spot, 'c7=N,Nb5').fen(), at(spot, {from: 'c7', to: 'b5', promotion: 'n'}).history()],
           ['8/8/4k3/1N6/8/3K4/8/8 b - - 1 13', '8/8/4k3/1N6/8/3K4/8/8 b - - 1 13', ['c7=N,Nb5']]);
        ok('...it is a choice: the king can move instead, and the pawn promotes on a later turn', at(spot, 'Ke3', 'Kd5', 'c7=R,Rc2').get('c2')?.type === 'r');
        const with_ = (fen) => [...new Set(on(fen, 'c7').map(m => m.promotion))].sort().join('');
        eq('...only into a piece that has a legal move of its own: two of the four help against this check, none against that one', [with_('8/2P5/8/8/1k6/8/1K4r1/8 w - - 0 13'), with_('8/2P5/8/8/1k6/8/3K2r1/8 w - - 0 13')], ['qr', '']);
        const took = at('8/2P5/3k4/8/8/3K4/8/8 w - - 0 13', 'c7d6q');
        ok('...the new piece may take the king, which ends the game', took.fallen() === 'b' && took.kingTaken() && took.history()[0] === 'c7=Q,Qxd6#' && took.isGameOver() && !took.isDraw(), [took.fen(), took.history()]);
        ok('...and a king on the falling ring was not taken', !at('8/3k4/8/8/8/8/8/3K4 b - - 0 12', 'Kd6').kingTaken());
        // chess.com lists the two parts one by one
        const first = sp.move('c7=Q'), half = [first.half, sp.halfTurn, sp.fen(), sp.turn(), sp.history().length], other = ['Kd4', 'c7b5n', 'c7c5r'].map(m => { try { sp.move(m); return 'played'; } catch (e) { return 'refused'; } }).join(' ');
        sp.move('Qc5'); eq('...the page\'s two entries are one move; between them the position is the old one and nothing else may move', [half, other, sp.halfTurn, sp.fen(), sp.history()], [[true, true, spot, 'w', 0], 'refused refused refused', false, '8/8/4k3/2Q5/8/3K4/8/8 b - - 1 13', ['c7=Q,Qc5']]);
        ok('...undone as one', (sp.undo(), sp.fen() === spot && !sp.halfTurn));
        ok('...and the same text from the sixth rank is a whole move', !at('8/8/3P2k1/8/8/3K4/8/8 w - - 0 13', 'd7=Q').halfTurn);
        eq('...told apart by the squares', ['c7c5q', 'c2c5n', 'c6c7q', 'c7c8q', 'c7c5', 'c3c2q', 'c2c1q', 'c7c7q', ''].map(u => page.TrapDoorChess.inPlace(u)), [true, true, false, false, false, false, false, true, false]);
        ok('...before it, on the eighth', new T('8/3P1k2/8/8/8/3K4/8/8 w - - 0 5').moves({square: 'd7', verbose: true}).every(m => m.to === 'd8' && m.promotion));
        ok('no piece can go to the fallen ring', new T('8/3k4/8/8/3Q4/3K4/8/8 w - - 0 13').moves({verbose: true}).every(m => /[b-g][2-7]/.test(m.to)));
        const illegal = (fen) => { try { new T(fen); return false; } catch (e) { return true; } };
        ok('a FEN with a piece on the fallen ring, or without a king, is refused',
           illegal('8/3k4/8/8/8/3K4/8/R7 w - - 0 13') && illegal('8/8/8/8/8/3K4/8/8 w - - 0 5'));
    }

    // ---- chess.js's other methods, which the panel uses: undo, history, attackers, put, remove, setTurn. The oracle
    // is chess.js itself, on random games before the drop, where the two rule sets agree on all of them ----
    {
        let seed = 7; const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
        const SQ = [...'abcdefgh'].flatMap(f => [...'12345678'].map(r => f + r)), bad = []; let checked = 0;
        for (let k = 0; k < 30 && !bad.length; k++) {
            const t = new T(), c = new Chess('chess'), fens = [t.fen()];
            for (let i = 0; i < 22; i++) {
                const ms = c.moves({verbose: true}); if (!ms.length) break;
                const m = ms[rnd(ms.length)]; t.move(m.lan); c.move(m.san); fens.push(t.fen());
                const sq = SQ[rnd(64)], by = 'wb'[rnd(2)];
                const mine = [t.attackers(sq, by).sort(), t.isAttacked(sq, by), t._isKingAttacked(by), t.history()], theirs = [c.attackers(sq, by).sort(), c.isAttacked(sq, by), c._isKingAttacked(by), c.history()];
                checked++; if (JSON.stringify(mine) !== JSON.stringify(theirs)) { bad.push([t.fen(), sq, by, mine, theirs]); break; }
            }
            for (let i = fens.length - 1; i > 0; i--) { t.undo(); if (t.fen() !== fens[i - 1]) { bad.push(['undo', i, t.fen(), fens[i - 1]]); break; } }
        }
        ok(`undo, history, attackers and king attacks are chess.js's in ${checked} positions before the drop`, checked > 400 && !bad.length, bad[0]);
        {
            const line = (sans) => { const c = new T(); return sans.split(' ').map(m => c.move(m).san).join(' '); }, no = (sans) => { try { line(sans); return false; } catch (e) { return true; } };
            eq('a move may name more of its origin than it needs, as in chess.js', [line('e2-e4 e7e5 Ng1f3 Nbc6 Bf1-c4 Ngf6 O-O'), line('e4 e5 Nc3 Bb4 Nge2'), line('e4 e6 Nc3 Bb4 Ng1e2')], ['e4 e5 Nf3 Nc6 Bc4 Nf6 O-O', 'e4 e5 Nc3 Bb4 Nge2', 'e4 e6 Nc3 Bb4 Nge2']);
            eq('...but not a wrong origin, two possible pieces, a promotion without its piece, or nonsense', [no('Nb1f3'), no('d4 d5 Nf3 Nf6 Nd2'), no('b4 a5 bxa5 b6 a6 b5 a7 b4 axb8'), no('e5'), no('Zz9'), no('e4 d5 Nf3 e6 d5')], [true, true, true, true, true, true]);
        }
        const t = new T(); ok('undo before the first move does nothing, and a missing start is the standard one', t.undo() === null && new T(null).startFen() === new T('').fen() && t.variant() === 'trapdoor');
        const rep = new T(); for (const m of 'Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 Ng8'.split(' ')) rep.move(m); const thrice = rep.isThreefoldRepetition(); rep.undo(); rep.undo(); rep.move('Ng1');
        ok('a move taken back is no repetition', thrice && !rep.isThreefoldRepetition() && (rep.move('Ng8'), rep.isThreefoldRepetition()));
        t.clear(); const put = [t.put({type: 'k', color: 'w'}, 'd3'), t.put({type: 'k', color: 'w'}, 'e3'), t.put({type: 'k', color: 'b'}, 'd6'), t.put({type: 'x', color: 'b'}, 'd5'), t.put({type: 'r', color: 'b'}, 'a3')];
        eq('a position can be set up piece by piece, with one king a side', [put, t.fen().split(' ')[0], t.remove('a3')?.type, t.get('a3') ?? null, t.isDraw()], [[true, false, true, false, true], '8/8/3k4/8/8/r2K4/8/8', 'r', null, false]);
        const r = new T('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 5'); r.remove('h1'); r.remove('a8'); r.put({type: 'n', color: 'w'}, 'a1'); ok('a piece taken off or replaced takes its castling right along', r.fen().split(' ')[2] === 'k', r.fen());
        t.setTurn('b'); ok('...and the side to move', t.turn() === 'b' && t.moves({verbose: true}).every(m => m.color === 'b'));
        ok('after the drop no piece can be put on the ring', new T('8/3k4/8/8/8/3K4/8/8 w - - 0 13').put({type: 'r', color: 'w'}, 'a1') === false);
        const fell = new T('8/3k4/8/8/8/8/8/3K4 b - - 0 12'); fell.move('d7d6'); ok('a fallen king ends the game, won or drawn', fell.isGameOver() && !fell.isDraw() && (fell.undo(), !fell.isGameOver()));
    }

    // ---- the page: chess.com's variants board (markup measured 22.12.2026), made up here ----
    const csrc = contentSource(), psrc = panelSource();
    const pageWorld = fakeWorld(csrc), panelWorld = fakeWorld(psrc);
    {
        const READ = ['theBoardPieces', 'onBoard8', 'squareName', 'CC_VARIANTS_COLORS', 'FOURPC_FILES', 'ccVariantSlug', 'onAnalysisBoard', 'isTrapDoor', 'isChesscomVariants', 'is4PC', 'isGeometricVariantsBoard', 'detectChesscomVariant', 'variantsGeometry', 'variantsBoard', 'variantsPlacement', 'variantsPliesShown', 'variantsReplayMemo', 'variantsReplay',
            'TRAPDOOR_LIST_WAIT_MS', 'trapDoorMismatch', 'trapDoorShownFen', 'trapDoorHalfTurn', 'trapDoorMoveNr', 'trapDoorShownMoves', 'trapDoorSameSideAgain', 'trapDoorBegun', 'ourTrapDoorHalfTurn', 'scrapePosition', 'scrapeClean', 'scrapeStandard', 'scrapeVariant', 'scrape960Start', 'scrapePositionFen', 'getMoveRecords', 'labelGeometry', 'variantsSide', 'getChesscomVariantsOrientation', 'variantsMen', 'variantsSideFromList', 'variantsSideByHeight'];
        const mk = (at = '/variants/trap-door/game/1') => {
            const w = {sans: [], fen: new T().fen(), black: false, labels: false, at: null, nr: '', slide: 0, S: 90};
            const node = (attrs, text = '') => ({textContent: text, getAttribute: n => attrs[n] ?? null, hasAttribute: n => n in attrs, getBoundingClientRect: () => ({left: 0, top: 0, width: 8 * w.S, height: 8 * w.S})});
            const men = () => { const out = []; w.fen.split(' ')[0].split('/').forEach((rank, y) => { let x = 0; for (const ch of rank) { if (/\d/.test(ch)) { x += +ch; continue; }
                const [X, Y] = w.black ? [7 - x, 7 - y] : [x, y]; x++;
                out.push(node({'data-piece': ch.toUpperCase(), 'data-color': ch < 'a' ? '5' : '6', style: `transform: translate(${X * w.S + w.slide}px, ${Y * w.S}px)`})); } });
                out.push(node({'data-piece': 'x', 'data-color': '7', 'data-dead': '', style: 'transform: translate(0px, 0px)'}), node({'data-piece': 'N', 'data-color': '5', style: `transform: translate(${-2 * w.S}px, 0px)`})); return out; };
            const coords = {parentElement: null, querySelectorAll: () => !w.labels ? [] : [...'12345678'].flatMap((_, i) => [node({x: '0.02', y: String(i + .2)}, String(w.black ? i + 1 : 8 - i)), node({x: String(i + .85), y: '7.95'}, 'abcdefgh'[w.black ? 7 - i : i])])};
            const one = {'.TheBoard-squares': node({}), 'svg[class*="Coordinates"]': coords, '.moves-moves-list': {}, get '.moves-atMoveOfTotal'() { return w.at == null ? null : {textContent: `${w.at}/${w.sans.length}`}; }, get '.moves-curr-nr'() { return {textContent: w.nr}; }, get '.next-to-move-item'() { return w.next ? {textContent: ` ${w.next} `} : null; }};
            w.st = {site: 'chesscom', location: {pathname: at}, config: {variant: 'trapdoor'}, Chess, Date: {now: () => w.now ?? 0}, hasSanText: c => !!c.textContent.trim(), getBoard: () => one['.TheBoard-squares'], getSelectedMoveRecord: () => null,
                document: {querySelector: q => one[q] ?? null, querySelectorAll: q => /moves-table-cell/.test(q) ? w.sans.map(s => ({textContent: s})) : men()}};
            Object.assign(w, pageWorld.world(READ, w.st)); return w;
        };
        const run = (w, sans, more = {}) => { const c = new T(); sans.forEach(m => c.move(m)); Object.assign(w, {sans, fen: c.fen()}, more); return w; };
        // White's king has crossed: by height alone this board reads upside down
        const CROSSED = 'a3 e6 d4 Bxa3 bxa3 f5 Kd2 Ke7 e3 Nc6 Kc3 b6 Kc4 Kd6 e4 Nxd4 exf5 Ke5 Qg4 Nxf5 Qf3 Ba6+ Kb3 Kd4 Qxf5 g5 Kb4 exf5 Kb5 f4 g3 fxg3 fxg3 Ke3 c4 Kd3 c5 bxc5 Kxc5 Ke2 Kc4 d6 Kd5 c6+ Kxc6 Kd2 Kxd6'.split(' ');
        const w = mk();
        ok('the address names the variant, and the page', w.detectChesscomVariant() === 'trapdoor' && w.isTrapDoor() && !mk('/variants/crazyhouse/game/1').isTrapDoor() && !mk('/variants/trap-doors').isTrapDoor());
        run(w, ['e4', 'e5', 'Nf3']);
        eq('a game is its moves', w.scrapePosition(), '***ccvar***e4*****e5*****Nf3*****');
        const side = () => w.getChesscomVariantsOrientation();
        eq('which side is at the bottom, without labels', [side(), (w.black = true, side()), (w.black = false, side())], ['white', 'black', 'white']);
        run(w, CROSSED); const wide = run(mk(), CROSSED);
        const heightAlone = [false, true].map(b => { wide.black = b; return wide.variantsSideByHeight(); });
        eq('...with the kings and pieces across, where their heights say the opposite', [[side(), (w.black = true, side())], (w.black = false, side())], [['white', 'black'], 'white']);
        w.slide = 60; ok('...and mid-slide it keeps the last answer', side() === 'white'); w.slide = 0;
        {
            // a list that does not replay (here a shuffled start): the side is known from the start, then the pieces say it
            const o = run(mk(), []), men = (fen) => { o.fen = fen; }, seen = [], see = () => seen.push(o.getChesscomVariantsOrientation());
            see(); o.sans = ['Zz9']; men('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w'); see();
            o.slide = 30; o.black = true; see(); o.slide = 0; see();                                        // a flip read half-way
            o.black = false; men('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b'); see();             // a flip and a move between two readings
            men('8/8/3K4/6p1/8/6P1/3k4/8 b'); see();                                                       // both kings across
            eq('...a list that does not replay: turned by most of the pieces, never from a board in motion', seen, ['white', 'white', 'white', 'black', 'white', 'white']);
        }
        w.labels = true; w.black = true; ok('the labels decide where the page shows them', side() === 'black'); w.labels = false; w.black = false;
        const g = w.variantsGeometry(), gb = (w.black = true, w.variantsGeometry()); w.black = false;
        eq('squares without labels', [g.fileAt[0] + g.rankAt[0], g.fileAt[7] + g.rankAt[7], g.size, gb.fileAt[0] + gb.rankAt[0]], ['a8', 'h1', 90, 'h1']);

        // the analysis board: the viewed move, a sideline, a start of your own
        const a = run(mk('/variants/trap-door/analysis'), ['e4', 'e5', 'Nf3', 'Nc6'], {at: 4});
        const back = new T(); back.move('e4');
        eq('the analysis board reads up to the shown move', [a.scrapePosition(), (Object.assign(a, {at: 1, fen: back.fen()}), a.scrapePosition())], ['***ccvar***e4*****e5*****Nf3*****Nc6*****', '***ccvar***e4*****']);
        const alt = new T('r3k2r/pppq1ppp/8/8/8/8/PPPQ1PPP/R3K1NR w KQkq - 0 11'); alt.move('Ne2');
        Object.assign(a, {sans: ['e4', 'e5', '(1...', 'd5', ')'], at: 3, fen: alt.fen(), nr: '11.W', now: 1000});
        const first = a.scrapePosition(); a.now = 1500;
        eq('a sideline is read off the pieces, once it stands: side, castling and the move number that decides the drop',
           [first, a.scrapePosition(), (a.nr = '11.B', a.scrapePosition())], ['no', '***ccgeo***r3k2r/pppq1ppp/8/8/8/8/PPPQNPPP/R3K2R b KQkq - 0 11', '***ccgeo***r3k2r/pppq1ppp/8/8/8/8/PPPQNPPP/R3K2R w KQkq - 0 12']);
        {
            // a promotion on the spot, half-way: the list ends in `c7=Q`, the queen stands on c7 and White is still to move
            const RUSH = 'd3 c6 e4 f6 c3 c5 e5 Kf7 d4 Qb6 exf6 Kg6 Kd2 c4 f3 a6 fxg7 Kf5 f4 Qb3 Ke3 Kf6 axb3 Kf7'.split(' ');
            const live = run(mk(), RUSH), before = live.scrapePosition(), lead = live.fen; live.sans = [...RUSH, 'g7=Q+']; live.fen = lead.replace('/1p1ppkP1/', '/1p1ppkQ1/');
            eq('half a turn reads as the position before it, in a game', [live.scrapePosition() === before, live.trapDoorHalfTurn(), live.scrapePosition().endsWith('axb3*****Kf7*****')], [true, {from: 'g7', promotion: 'q'}, true]);
            const done = new T(); [...RUSH, 'g7=Q', 'Qf6'].forEach(m => done.move(m)); Object.assign(live, {sans: [...RUSH, 'g7=Q+', 'Qf6+'], fen: done.fen()});
            ok('...and the whole turn as both entries', live.scrapePosition() === before + 'g7=Q+*****Qf6+*****' && !live.trapDoorHalfTurn(), live.scrapePosition());
            // on the analysis board from a start of your own the list does not replay: the page's readouts say it
            const own = Object.assign(mk('/variants/trap-door/analysis'), {labels: true}), look = (fen, sans, nr, next) => { Object.assign(own, {fen, sans, nr, next, at: sans.length, now: (own.now ?? 0) + 1000}); own.scrapePosition(); own.now += 500; return [own.scrapePosition(), !!own.trapDoorHalfTurn()]; };
            eq('...also from a start of your own, for both sides', [look('8/2P5/8/4k3/8/3K4/8/8 w', ['Ke5'], '12.B', "White's move"), look('8/2Q5/8/4k3/8/3K4/8/8 w', ['Ke5', 'c7=Q+'], '13.W', "White's move"), look('8/8/8/4k3/8/3K4/2q5/8 b', ['Kd3', 'c2=Q+'], '14.B', "Black's move")],
               [['***ccgeo***8/2P5/8/4k3/8/3K4/8/8 w - - 0 13', false], ['***ccgeo***8/2P5/8/4k3/8/3K4/8/8 w - - 0 13', true], ['***ccgeo***8/8/8/4k3/8/3K4/2p5/8 b - - 0 14', true]]);
            eq('...where an ordinary promotion with the same text is a whole move', look('8/2Q5/8/4k3/8/3K4/8/8 b', ['Ke5', 'c7=Q+'], '13.W', "Black's move"), ['***ccgeo***8/2Q5/8/4k3/8/3K4/8/8 b - - 0 13', false]);
        }
        {
            const own = Object.assign(mk('/variants/trap-door/analysis'), {labels: true, fen: '8/2Q5/8/4k3/8/3K4/8/8 w', sans: ['Ke5', '(13.', 'c7=Q+', ')'], at: 3, nr: '13.W', next: "White's move", now: 1000});
            own.scrapePosition(); own.now = 2000; own.sans = ['Ke5', 'c7=Q+', '(13.', 'c7=Q+', ')']; own.scrapePosition(); own.now = 3000;
            ok('half a turn in a sideline gives no position, not a wrong side to move', own.scrapePosition() === 'no', own.scrapePosition());
            Object.assign(own, {sans: ['Ke5', 'c7=Q+', 'Qc5'], at: 2}); const ours = [own.ourTrapDoorHalfTurn('white'), own.ourTrapDoorHalfTurn('black')]; own.at = 1;
            eq('...the half turn to finish is the shown one, and only our own', [...ours, own.ourTrapDoorHalfTurn('white')], [{from: 'c7', promotion: 'q'}, null, null]);
        }
        a.black = true; ok('...also turned around, although its list does not replay', a.scrapePosition() === '***ccgeo***r3k2r/pppq1ppp/8/8/8/8/PPPQNPPP/R3K2R w KQkq - 0 12', a.scrapePosition());
        a.nr = ''; ok('...without the page\'s move number there is no position', a.scrapePosition() === 'no'); a.nr = '11.B'; a.slide = 40; ok('...nor while a piece slides', a.scrapePosition() === 'no');
        ok('the height rule really fails on the crossed board (the control)', heightAlone[0] !== 'white' || heightAlone[1] !== 'black', heightAlone);
    }
    // ---- Autoplay's clicks for a promotion on the spot, on a made-up board that answers as chess.com's was measured
    // on 23.12.2026: two clicks open the picker, and the new piece is then selected already ----
    {
        const play = async (fen, move, o = {}) => {
            const from = (o.begun ?? move).slice(0, 2), acts = [], g = new T(fen), p = {half: o.half ? {from, promotion: o.half} : null, sel: false, picker: false, clicks: o.selected ? 1 : 0};
            const done = (to) => { if (!p.half) return; g.move({from, to, promotion: p.half.promotion}); p.half = null; };
            const cells = () => Array.from({length: g.history().length * 2 + (p.half ? 1 : 0)}, () => ({}));
            const square = (r) => r.sq ?? r, st = {config: {variant: 'trapdoor', move_time: 200}, site: 'chesscom', Chess, TrapDoorChess: page.TrapDoorChess, trapDoorBegun: o.begun ?? null, ourTrapDoorHalfTurn: () => p.half && !o.theirs ? {...p.half} : null, UCI_RE: /^[a-h][1-8][a-h][1-8][qrbnk]?$/, DROP_RE: /@/, DRAG_MIN_MS: 1, moveGen: 1, pendingForPush: null, lastAimed: null, Math, Date, console: {warn() {}},
                refuseUnplayable: () => false, clickableBoardBounds: () => ({x: 0, y: 0, width: 720}), getOrientation: () => 'white', squareRect: (b, side, sq) => ({sq}), is4PC: () => false, heldBackNow: () => null, plannedThinkMs: () => 0, plannedMoveMs: () => 200, fittsScale: () => 1, isPuzzlePage: () => false,
                thinkWait: async () => false, armThinkDrift: () => () => {}, warmClicker: async () => {}, chesscomViewingHistory: () => false, directMoveWanted: () => false, cursorPathFor: () => 0, promiseTimeout: () => new Promise(r => setImmediate(r)), isTrapDoor: () => true, isChesscomVariants: () => true,
                getMoveRecords: cells, trapDoorHalfTurn: () => p.half && {...p.half}, getPromotionSelection: () => p.picker || undefined, variantsSelected: () => p.sel, variantsPieceOn: (sq) => !!g.get(sq),
                simulateClickSquare: async (r) => { const s = square(r); acts.push(s); if (acts.length === o.stop) st.moveGen = 2; if (s === from && !p.half) { if (++p.clicks % 2 === 0 && !o.stuck) p.picker = true; } else if (s === from) p.sel = !p.sel; else if (p.half && p.sel && !g.get(s) && !(o.lost && o.lost-- > 0)) done(s); },
                simulatePromotionClicks: async (piece) => { if (!p.picker) return; acts.push('=' + piece); if (acts.length === o.stop) st.moveGen = 2; Object.assign(p, {picker: false, half: {from, promotion: piece}, sel: !o.letGo}); },
                simulateDragSquares: async (a, b) => { acts.push(`${square(a)}>${square(b)}`); done(square(b)); }};
            const {simulateMoveVerified} = pageWorld.world(['simulateMove', 'simulateMoveVerified'], st);
            const clock = Date.now, t0 = clock(); st.Date = {now: () => st.t = (st.t ?? t0) + 40};
            await simulateMoveVerified(move, null, true, 0, 1, null, 1); o.saw = st.trapDoorBegun; return [acts.join(' '), g.history().join(), st.log.filter(l => /noteMissedMove|repushAsResume/.test(l)).length];
        };
        const S = '8/2P5/4k3/8/8/3K4/8/8 w - - 0 13';
        eq('a promotion on the spot: the pawn twice, the picker, then only the target, as the queen is selected already', await play(S, 'c7c5q'), ['c7 c7 =q c5', 'c7=Q,Qc5', 0]);
        eq('...a capture and the king are dragged', [await play('8/2P5/4k3/8/2r5/3K4/8/8 w - - 0 13', 'c7c4q'), await play('8/2P5/3k4/8/8/3K4/8/8 w - - 0 13', 'c7d6q')], [['c7 c7 =q c7>c4', 'c7=Q,Qxc4+', 0], ['c7 c7 =q c7>d6', 'c7=Q,Qxd6#', 0]]);
        eq('...a pawn that was selected already is clicked once', await play(S, 'c7c5q', {selected: true}), ['c7 =q c5', 'c7=Q,Qc5', 0]);
        eq('...a new piece that is not selected is clicked first', await play(S, 'c7c5q', {letGo: true}), ['c7 c7 =q c7 c5', 'c7=Q,Qc5', 0]);
        eq('...half a turn is not taken for a move: the retry plays the second half alone', await play(S, 'c7c5q', {lost: 1}), ['c7 c7 =q c5 c5', 'c7=Q,Qc5', 1]);
        eq('...so does a move sent again later', await play(S, 'c7c5q', {half: 'q'}), ['c7 c5', 'c7=Q,Qc5', 0]);
        eq('...with another piece on the board already, nothing is clicked', await play(S, 'c7c5q', {half: 'n'}), ['', '', 0]);
        const seen = {lost: 9}; await play(S, 'c7c5q', seen); eq('...the move that began it is kept for that', seen.saw, 'c7c5q');
        eq('...an answer that changed half-way: the turn goes where it was begun for', [await play(S, 'd3d2', {half: 'q', begun: 'c7c5q'}), await play(S, 'c7b5n', {half: 'q', begun: 'c7c5q'}), await play(S, 'd3d2', {half: 'n', begun: 'c7c5q'})], [['c7 c5', 'c7=Q,Qc5', 0], ['c7 c5', 'c7=Q,Qc5', 0], ['', '', 0]]);
        eq('...and the other side\'s half turn does not hold back a queued move', (await play(S, 'd3d2', {half: 'q', theirs: true}))[0].startsWith('d3 d2'), true);
        eq('...a newer move session stops it between any two clicks', [await play(S, 'c7c5q', {stop: 1}), await play(S, 'c7c5q', {stop: 2}), await play(S, 'c7c5q', {stop: 3}), await play(S, 'c7c5q', {stop: 4, letGo: true}), await play('8/2P5/3k4/8/8/3K4/8/8 w - - 0 13', 'c7d6q', {stop: 3})].map(x => x[0]), ['c7', 'c7 c7', 'c7 c7 =q', 'c7 c7 =q c7', 'c7 c7 =q']);
        eq('...a picker that never opens is a missed move', await play(S, 'c7c5q', {stuck: true}), ['c7 c7 c7 c7', '', 3]);
    }
    // ---- the panel: variant and engine follow the page together, beside the 4-player lane's own switch ----
    {
        const NAMES = ['on_settled_change', 'wire_engine_menu', 'wire_variant_menu', 'needs_fairy_engine', 'engine_plays_variant', 'variant_prev_engine', 'stored_engine', 'engine_to_return_to', 'remember_variant_engine', 'apply_detected_variant', 'maybe_autodetect_variant', 'stored_flag', 'set_stored_flag', 'own_variant_pick',
            'switch_variant', 'settle_engine_variant', 'sync_trapdoor_to_page', 'trapdoor_choice', 'trapdoor_off', 'autodetected_urls', 'SETTLE_KEY_MS', 'ONE_PASS_ENGINES', 'is_one_pass', 'FOURPC_ENGINES', 'DEFAULT_ENGINE', 'FAIRY_ENGINES', 'TRAPDOOR_ENGINES'];
        const popupSrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), code = NAMES.map(n => declSrc(popupSrc, n)).join('\n'), lane = fs.readFileSync(ROOT + '/src/popup/four-player.js', 'utf8');
        const PAGES = {home: ['/home', null], c960: ['/game/live/3', 'fischerandom'], std: ['/game/live/1', 'chess'], zh: ['/variants/crazyhouse/game/1', 'crazyhouse'], zh2: ['/variants/crazyhouse/game/2', 'crazyhouse'], td: ['/variants/trap-door/game/2', 'trapdoor'], td2: ['/variants/trap-door/analysis', 'trapdoor'], four: ['/variants/4-player-chess/game/4', null]};
        // One tab: the panel's real switching code and the real 4-player lane, on a made-up clock. The in-page
        // panel keeps its module state over a rebuild; the toolbar popup is a new page each time.
        const tab = (inPage, engine = 'sf-native', shared = null) => {
            const store = shared || {engine: JSON.stringify(engine), variant: engine === 'trapdoor-native' ? '"trapdoor"' : '"chess"'}, w = {store, reloads: 0, setup: null}; let now = 0, n = 0, jobs = [], c = null, page = null, session = {};
            const later = (f, ms) => { jobs.push({at: now + (ms || 0), n: ++n, f}); return n; }, tick = () => new Promise(r => setImmediate(r));
            const run = async (ms) => { const until = now + ms; await tick(); for (;;) { jobs.sort((a, b) => a.at - b.at || a.n - b.n); if (!jobs.length || jobs[0].at > until) break; const j = jobs.shift(); now = j.at; j.f(); await tick(); } now = until; };
            const open = () => {
                const menus = {}, menu = id => menus[id] ??= {value: '', on: {}, addEventListener(k, f) { (this.on[k] ??= []).push(f); }, dispatchEvent(e) { (this.on[e.type] || []).forEach(f => f(e)); }};
                const me = {console: {log() {}, warn(...a) { throw new Error(a.join(' ')); }}, Event: class { constructor(type) { this.type = type; } }, IS_CONTENT_SCRIPT: inPage, setTimeout: (f, ms) => later(() => { if (inPage || c === me) f(); }, ms), clearTimeout: id => { jobs = jobs.filter(j => j.n !== id); }, menu,
                    sessionStorage: {getItem: k => session[k] ?? null, setItem: (k, v) => { session[k] = v; }, removeItem: k => { delete session[k]; }}, MephistoConfig: {__proto__: settings, get unread() { return !!w.unread; }, get: k => (w.unread ? null : store[k] ?? null), set: (k, v) => { if (!w.unread) store[k] = v; }, applyEngineBudgetRule: () => 'time'},
                    save_setting: (k, v) => { store[k] = JSON.stringify(v); }, show_selected_name() {}, stop_current_engine() {}, apply_search_mode_ui() {}, abandon_search() {}, search_same_position() {}, preferred_fairy_engine: async () => 'fairy-stockfish-14-nnue',
                    request_detect_variant: cb => { const p = page; later(() => cb(p.variant, p.href, !!p.variant), 5); }, reload: () => { w.reloads++; if (inPage) boot(me); else open(); }};
                me.self = me; vm.createContext(me);
                vm.runInContext(`let config = {}, PANEL_BOOTED = false, variant_switch_pending = false, variant_switch_to = '', variant_switch_timer = 0, setup_fen = null; const PANEL_ROOT = {getElementById: menu}; self.MephistoParts = {chess: self};\n${code}\n${lane}
                    const {sync_fourpc_engine_to_page, fourpc_remember_engine} = self.MephistoParts.fourPlayer(new Proxy({}, {get: (t, k) => ({config, PANEL_ROOT, IS_CONTENT_SCRIPT, stored_engine, engine_to_return_to})[k] ?? (() => {})}));
                    function panel_reload() { PANEL_BOOTED = false; reload(); }
                    self.boot = () => { PANEL_BOOTED = true; variant_switch_pending = false; config = {engine: JSON.parse(MephistoConfig.get('engine')) || 'stockfish-19-nnue', variant: JSON.parse(MephistoConfig.get('variant')) || 'chess'}; if (!MephistoConfig.unread) settle_engine_variant(); for (const m of [menu('qs_engine'), menu('qs_variant')]) m.on = {}; wire_engine_menu(); wire_variant_menu(); if (!MephistoConfig.unread) maybe_autodetect_variant(); };
                    self.poll = (four, td, setup) => { if (!PANEL_BOOTED) return; setup_fen = setup; sync_fourpc_engine_to_page(four); sync_trapdoor_to_page(td, four); };
                    self.state = () => config.engine + ' ' + config.variant;`, me);
                c = me; boot(me);
            };
            const boot = (me) => { const turn = me.turn = {}; later(() => { if (c !== me || me.turn !== turn) return; me.boot(); const loop = () => { if (c !== me || me.turn !== turn) return; me.poll(page.four, page.td, w.setup); later(loop, 1000); }; later(loop, 40); }, 60); };
            const at = (name) => { const [path, variant] = PAGES[name]; page = {href: 'https://www.chess.com' + path, variant, four: name === 'four', td: name.startsWith('td')}; };
            w.go = async (name, ms = 6000) => { at(name); if (!c) open(); await run(ms); return c.state(); };              // the same document goes there
            w.load = async (name) => { at(name); session = inPage ? {} : session; c = null; open(); await run(6000); return c.state(); };   // a page load, or the popup opened there
            w.pick = async (id, value) => { c.menu(id).value = value; c.menu(id).dispatchEvent({type: 'change'}); await run(6000); return c.state(); };
            w.rebuild = async () => { c.reload(); await run(6000); return c.state(); };
            return w;
        };
        const SF = 'sf-native chess', TD = 'trapdoor-native trapdoor', ZH = 'fairy-stockfish-14-nnue crazyhouse', FOUR = 'tetrarch-native chess';
        const trip = async (inPage, how, names) => { const w = tab(inPage), out = []; for (const x of names) out.push(await w[how](x)); return out; };
        for (const inPage of [true, false]) {
            const L = inPage ? 'in the page' : 'in the toolbar popup';
            eq(`${L}: a Trap Door page brings its engine, leaving gives yours back, and the next visit does it again`, await trip(inPage, 'go', ['std', 'td', 'td2', 'home', 'td', 'std']), [SF, TD, TD, SF, TD, SF]);
            eq(`${L}: ...by way of another variant too`, await trip(inPage, 'go', ['zh', 'td', 'home', 'td', 'zh2']), [ZH, TD, SF, TD, ZH]);
            eq(`${L}: ...and by way of 4-player chess, both ways round`, await trip(inPage, 'go', ['td', 'four', 'home', 'four', 'td', 'four', 'td', 'home']), [TD, FOUR, SF, FOUR, TD, FOUR, TD, SF]);
            eq(`${L}: ...with a page load, or the popup opened anew, each time`, await trip(inPage, 'load', ['std', 'td', 'home', 'td', 'zh', 'std']), [SF, TD, SF, TD, ZH, SF]);
            eq(`${L}: ...and on the way back from 4-player chess`, [await trip(inPage, 'load', ['std', 'four', 'std']), await trip(inPage, 'load', ['four', 'td', 'four', 'home'])], [[SF, FOUR, SF], [FOUR, TD, FOUR, SF]]);
            const own = tab(inPage); await own.go('four');
            eq(`${L}: an engine you pick on a 4-player page stays until you leave them, also when the panel is rebuilt`, [await own.pick('qs_engine', 'stockfish-18-nnue'), await own.rebuild(), await own.go('home'), await own.go('four'), await own.go('home')], ['stockfish-18-nnue chess', 'stockfish-18-nnue chess', 'stockfish-18-nnue chess', FOUR, 'stockfish-18-nnue chess']);
            const w = tab(inPage); await w.go('td');
            eq(`${L}: an engine you pick on the page stays, until you leave the Trap Door pages`, [await w.pick('qs_engine', 'sf-native'), await w.go('td2'), await w.go('home'), await w.go('td')], [SF, SF, SF, TD]);
            eq(`${L}: ...and so does a variant`, [await w.pick('qs_variant', 'chess'), await w.go('td2'), await w.pick('qs_variant', 'trapdoor'), await w.go('home')], [SF, SF, TD, SF]);
        }
        eq('the toolbar popup opened on a variant page after a 4-player one', [await trip(false, 'load', ['std', 'four', 'td']), await trip(false, 'load', ['std', 'four', 'zh'])], [[SF, FOUR, TD], [SF, FOUR, ZH]]);
        for (const inPage of [true, false]) {
            const w = tab(inPage), each = []; await w.go('td'); for (const x of ['four', 'home', 'td', 'home']) { const was = w.reloads; await w.go(x); each.push(w.reloads - was); }
            eq(`${inPage ? 'in the page' : 'in the toolbar popup'}: one reload a switch, also between Trap Door and 4-player chess`, each, [1, 1, 1, 1]);
        }
        const two = tab(true); await two.go('td'); Object.assign(two.store, {engine: '"sf-native"', variant: '"chess"', variant_prev_engine: '""'});
        ok('another tab gave the engine back: this one, still on its Trap Door page, takes it again when it is rebuilt', await two.rebuild() === TD, two.store);
        {
            const a = tab(true), b = tab(true, '', a.store); await b.go('std'); await a.go('td'); await b.load('std');   // the other tab's panel opens anew and gives the engine back
            eq('two tabs: the engine that the other one gave back is not replaced by a fallback', [await a.go('home'), a.store.engine], [SF, '"sf-native"']);
            const c = tab(true), d = tab(true, '', c.store); await c.go('td'); await d.go('td2'); eq('...nor when both leave', [await c.go('home'), await d.go('home')], [SF, SF]);
            const e = tab(true), f = tab(true, '', e.store); await e.go('td'); await f.load('std'); eq('...nor by way of 4-player chess', [await e.go('four'), await e.go('home')], [FOUR, SF]);
            const g = tab(true), h = tab(true, '', g.store); await h.go('std'); await g.go('four'); await h.go('zh', 400); await h.go('std', 400);
            eq('...a tab that was open all along leaves alone what the 4-player one goes back to', await g.go('home'), SF);
            await g.go('four'); await h.load('std');
            eq('...a normal game opened beside a 4-player one gets your engine, and the 4-player tab takes its own again when rebuilt', [h.store.engine, await g.rebuild(), await h.load('std'), await g.go('home')], ['"sf-native"', FOUR, SF, SF]);
        }
        // the toolbar popup of an older version kept the engine and your own pick in one value: the real settings store reads it
        const updated = async (engine, follow, name) => {
            const store = {__cfg_migrated: '1', __theme: '1', engine: JSON.stringify(engine), variant: '"chess"', fourpc_follow: follow};
            const c = vm.createContext({console, location: {protocol: 'chrome-extension:'}, localStorage: {getItem: () => null, setItem() {}, removeItem() {}}, navigator: {},
                chrome: {storage: {local: {get: async () => ({...store}), set: async (o) => { Object.assign(store, o); }, remove: async (k) => { delete store[k]; }}, onChanged: {addListener() {}}}}});
            c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c); await c.MephistoConfig.ready;
            return tab(false, '', store).load(name);
        };
        eq('an update between a 4-player page and a normal game: the toolbar popup still gives your engine back', await updated('tetrarch-native', '{"prev":"sf-native","off":false}', 'std'), SF);
        eq('...and leaves the engine you picked on the 4-player page alone', [await updated('sf-native', '{"prev":null,"off":true}', 'four'), await updated('sf-native', '{"prev":"stockfish-18-nnue","off":false}', 'four')], [SF, SF]);
        eq('...nothing remembered is followed as before', await updated('sf-native', '{"prev":null,"off":false}', 'four'), FOUR);
        const kept = tab(false), values = []; for (const x of ['four', 'home', 'four']) { await kept.go(x); values.push(kept.store.fourpc_follow); } await kept.pick('qs_engine', 'sf-native'); await kept.go('four'); values.push(kept.store.fourpc_follow);
        eq('what the toolbar popup keeps of a 4-player page is JSON, like every setting: Import refuses a file with anything else', values, ['"switched"', '""', '"switched"', '"off"']);
        const shut = tab(false); await shut.go('td'); await shut.pick('qs_engine', 'sf-native');
        eq('the toolbar popup, closed and opened again on the page, keeps your pick; the next visit is followed', [await shut.load('td'), await shut.load('home'), await shut.load('td')], [SF, SF, TD]);
        const quick = tab(true); await quick.go('td', 300); eq('a pick made while the switch is still waiting wins', [await quick.pick('qs_engine', 'stockfish-18-nnue'), await quick.go('home')], ['stockfish-18-nnue chess', 'stockfish-18-nnue chess']);
        const back = tab(true); await back.go('td'); await back.go('home', 1200); eq('...also on the way out', await back.pick('qs_variant', 'chess'), SF);
        const blind = tab(true); await blind.go('home'); blind.unread = true; const was = blind.reloads; await blind.go('td'); ok('settings that cannot be read start no reload loop', blind.reloads === was, blind.reloads - was);
        const hand = tab(true, 'trapdoor-native'); ok('the engine picked by hand elsewhere, with nothing remembered, falls back to a standard one', /^stockfish-\S+ chess$/.test(await hand.go('home')), hand.store);
        const own = tab(true); await own.go('td'); own.setup = 'a position'; ok('a position of your own keeps it', await own.go('home') === TD);
        const calm = tab(true); await calm.go('td'); const before = calm.reloads; await calm.go('td'); ok('no reload while nothing changes', calm.reloads === before, [before, calm.reloads]);
        const plays = panelWorld.world(['FAIRY_ENGINES', 'TRAPDOOR_ENGINES', 'ONE_PASS_ENGINES', 'is_one_pass', 'needs_fairy_engine', 'engine_plays_variant'], {}).engine_plays_variant;
        eq('which engine plays what', [['trapdoor-native', 'trapdoor'], ['trapdoor-native', 'chess'], ['fairy-native', 'trapdoor'], ['fairy-native', 'atomic'], ['sf-native', 'atomic'], ['sf-native', 'fischerandom'], ['fairy-native', 'fischerandom'], ['maia3', 'fischerandom'], ['elite-leela', 'fischerandom'], ['maia3', 'chess']].map(([e, v]) => !!plays(e, v)), [true, false, false, true, false, true, true, false, false, true]);
        // settle_engine_variant is in the boot here as in the panel: a net and Chess960 never stay together
        const maia = tab(true, 'maia3'), seen960 = [await maia.load('std')], at0 = maia.reloads;
        seen960.push(await maia.load('c960'));
        eq('a Chess960 game with a net that knows standard chess only goes to Fairy, with one reload', [seen960, maia.reloads - at0], [['maia3 chess', 'fairy-stockfish-14-nnue fischerandom'], 1]);
        eq('...the net is back for a standard game, by way of Crazyhouse and Trap Door too', [await maia.load('zh'), await maia.load('c960'), await maia.load('td'), await maia.load('c960'), await maia.load('std')],
           [ZH, 'fairy-stockfish-14-nnue fischerandom', TD, 'fairy-stockfish-14-nnue fischerandom', 'maia3 chess']);
        eq('...an engine that plays Chess960 keeps it, and takes it back from Fairy', await trip(true, 'load', ['c960', 'zh', 'c960', 'std']), ['sf-native fischerandom', ZH, 'sf-native fischerandom', SF]);
        await maia.load('c960'); eq('...and a net picked by hand on a Chess960 page stays', await maia.pick('qs_engine', 'maia3'), 'maia3 chess');
    }
    {
        const cls = new Set(), line = {hidden: true, textContent: ''}, st = {config: {variant: 'trapdoor'}, Chess, i18n: (k, d, v) => d.replace(/\{(\w+)\}/g, (_, n) => v[n]), trap_ring_fen: '',
            PANEL_ROOT: {getElementById: id => id === 'board' ? {classList: {toggle: (c, on) => on ? cls.add(c) : cls.delete(c)}} : id === 'trap-line' ? line : null}};
        const {paint_trap_ring} = panelWorld.world(['paint_trap_ring'], st), shown = (fen, v = 'trapdoor') => { st.config.variant = v; paint_trap_ring(fen); return [[...cls].join(' '), line.hidden, line.textContent]; };
        const START = new T().fen();
        eq('the panel tints the ring with the moves left, darkens it after the drop and shows neither in other variants',
           [shown(START), shown('8/3k4/8/8/8/3K4/8/8 w - - 0 13'), shown(START, 'chess'), shown('junk')],
           [['trap-ring', false, "The outer ring drops after Black's move 12. Moves left: White 12, Black 12."], ['trap-ring trap-gone', false, 'The outer ring has dropped.'], ['', true, ''], ['', true, '']]);
        const {variant_result} = panelWorld.world(['variant_result', 'variant_result_now'], {Chess, chess_memoized: (k, f) => f()});
        const after = (fen, m) => { const c = new T(fen); c.move(m); return variant_result(c.fen(), 'trapdoor'); };
        eq('a fallen king is the result', [after('8/3k4/8/8/8/8/8/3K4 b - - 0 12', 'Kd6'), after('8/4k3/8/8/8/8/3K4/8 b - - 0 12', 'Ke8'), after('8/4k3/8/8/8/8/8/3K4 b - - 0 12', 'Ke8'), variant_result(START, 'trapdoor')],
           [{winner: 'b', reason: 'king_fell'}, {winner: 'w', reason: 'king_fell'}, {winner: null, reason: 'both_kings_fell'}, null]);
        eq('...and so is a king taken by a pawn that promoted on the spot', [after('8/2P5/3k4/8/8/3K4/8/8 w - - 0 13', 'c7d6q'), after('8/8/8/8/8/3k4/2p5/1K6 b - - 0 12', 'Kd4'), after('8/8/8/4k3/8/3K4/2p5/8 b - - 0 13', 'c2d3q')], [{winner: 'w', reason: 'king_captured'}, {winner: 'b', reason: 'king_fell'}, {winner: 'b', reason: 'king_captured'}]);
        // the panel's reader, and what goes to the engine: TrapDoorEngine 1.0 refuses such a move among the moves
        const TrapDoorChess = page.TrapDoorChess, rd = {config: {variant: 'trapdoor'}, Chess, TrapDoorChess, turn: 'w', fen_cache: new Map(), our_side: () => 'white'};
        const {parse_position_from_response, since_last_promotion, premove_is_safe} = panelWorld.world(['parse_position_from_response', 'since_last_promotion', 'premove_is_safe'], rd);
        const RUSH = 'd3 c6 e4 f6 c3 c5 e5 Kf7 d4 Qb6 exf6 Kg6 Kd2 c4 f3 a6 fxg7 Kf5 f4 Qb3 Ke3 Kf6 axb3 Kf7'.split(' '), text = (...more) => '***ccvar***' + [...RUSH, ...more].map(m => m + '*****').join('');
        const whole = parse_position_from_response(text('g7=Q+', 'Qf6+', 'Kxf6', 'Kd2')), plainGame = parse_position_from_response(text());
        eq('the panel reads the two entries as one move', [whole.fen, whole.moves.split(' ').slice(24)], ['8/1p1pp3/5k2/8/2pP1P2/1PP5/1P1K2P1/8 b - - 1 14', ['g7f6q', 'f7f6', 'e3d2']]);
        eq('...and gives the engine the position after it, a game without one as it was', [since_last_promotion(whole), since_last_promotion(plainGame)],
           [{startFen: '8/1p1ppk2/5Q2/8/2pP1P2/1PP1K3/1P4P1/8 b - - 1 13', moves: 'f7f6 e3d2'}, {}]);
        eq('...after the last one, when there are two', since_last_promotion({startFen: '8/2P2P2/4k3/8/8/3K4/8/8 w - - 0 13', moves: 'c7b5n e6d5 f7f3r d5e5 d3e3'}), {startFen: '8/8/8/1N1k4/8/3K1R2/8/8 b - - 1 14', moves: 'd5e5 d3e3'});
        // the only answer to a forced move, so any other reply here would be safe to queue
        rd.our_side = () => 'white'; const FORCED = '8/1PK1N3/6n1/4k3/3Q4/1Pn1B3/5B2/8 b - - 2 29';
        eq('...never as a premove', [premove_is_safe(FORCED, 'e5e6', 'b7c6q'), premove_is_safe(FORCED, 'e5e6', 'd4b4')], [false, true]);
        {
            const sent = [], st = {config: {variant: 'trapdoor'}, Chess, TrapDoorChess, wasm_engine_loading: false, is_remote: () => true, start_remote_search: j => sent.push(j)}, {start_position_search} = panelWorld.world(['start_position_search', 'since_last_promotion'], st);
            start_position_search({...whole, our_turn: true, extra: 1}); st.config.variant = 'chess'; const std = {fen: 'F', startFen: 'S', moves: 'c7c5q', our_turn: true}; start_position_search(std);
            eq('...and the search is really sent that way', [sent[0].startFen.split(' ')[0], sent[0].moves, sent[0].fen === whole.fen, sent[0].extra, sent[1] === std], ['8/1p1ppk2/5Q2/8/2pP1P2/1PP1K3/1P4P1/8', 'f7f6 e3d2', true, 1, true]);
        }
    }
    {
        // the Settings page's Engine menu: the engine sets the variant with it
        const gj = generalSource();
        const at = gj.indexOf("const {ENGINES} = MephistoConfig, eng"), rule = gj.slice(at, gj.indexOf("sync_playstyle_row();", at));
        const pick = (engine, had, populating = false, was = 'maia3') => { const set = {}, page = {populating, engineWas: was}; new Function('engine_select', 'stored_variant', 'MephistoConfig', 'hideRow', rule).call(page, {getValue: () => engine}, () => had, {__proto__: settings, set: (k, v) => { set[k] = JSON.parse(v); }}, () => {}); return Object.assign(set, {was: page.engineWas}); };
        eq('Settings: the engine brings its variant and takes it along', [pick('trapdoor-native', 'chess'), pick('sf-native', 'trapdoor'), pick('fairy-native', 'trapdoor'), pick('fairy-native', 'atomic'), pick('sf-native', 'atomic'), pick('sf-native', 'fischerandom'), pick('trapdoor-native', 'trapdoor'), pick('sf-native', 'trapdoor', true)].map(x => x.variant ?? null),
           ['trapdoor', 'chess', 'chess', null, 'chess', null, null, null]);
        const prev = (...a) => pick(...a).variant_prev_engine;
        eq('...and the engine it replaces is remembered for the panel to give back', [prev('trapdoor-native', 'chess'), prev('trapdoor-native', 'chess', true), prev('trapdoor-native', 'atomic', false, 'fairy-native'), prev('sf-native', 'trapdoor', false, 'trapdoor-native'), pick('maia3', 'chess', true, undefined).was], ['maia3', undefined, undefined, '', 'maia3']);
        for (const f of ['/src/popup/popup.html', '/src/options/pages/settings/general/general.html']) ok(`${f.split('/').pop()} offers the engine`, fs.readFileSync(ROOT + f, 'utf8').includes('value="trapdoor-native"'));
    }
    eq('every made-up page and panel names real functions', [pageWorld.typos(), panelWorld.typos()], [[], []]);

    // ---- the Analysis page ----
    const conf = {}, els = {}, log = [];
    const $ = (id) => (els[id] ??= {id, value: '', textContent: '', dataset: {}, cls: new Set(), classList: {toggle(k, on) { on ? els[id].cls.add(k) : els[id].cls.delete(k); }}});
    const world = (names, extra = {}) => {
        const c = vm.createContext({console, Promise, Math, String, Number, Set, Error, Chess, $, cfg: (k) => conf[k] ?? {an_time: 30}[k], setCfg: (k, v) => { conf[k] = v; }, MephistoConfig: {get: (k) => (k in conf ? JSON.stringify(conf[k]) : null)},
            CFG: {an_engine: 'stockfish-18-nnue', an_engine2: '', an_depth: 20}, AN_DEPTH_MAX: 99, AN_INFINITE: 999,
            MephistoI18n: {t: (k, d, vars) => d.replace(/\{(\w+)\}/g, (_, n) => vars[n])},
            ENGINES: [{id: 'stockfish-18-nnue', label: 'Stockfish 18', kind: 'wasm'}, {id: 'fairy-stockfish-14-nnue', label: 'Fairy', kind: 'wasm'}, {id: 'sf18-native', label: 'SF native', kind: 'native'},
                      {id: 'trapdoor-native', label: 'Trap Door engine', kind: 'native', only: 'trapdoor'}], ...extra});
        c.self = c; c.window = c;
        vm.runInContext(decls('tr', 'AN_VARIANTS', 'FAIRY_ONLY', 'FAIRY_ENGINE', 'TRAPDOOR_ENGINE', 'anVariant', 'variantName', 'engineLabel', 'setPick', 'newChess', ...names), c);
        return c;
    };
    {
        const c = world(['refuseFairyOnly']);
        const pick = (variant, id, fb) => { Object.assign(conf, {an_variant: variant, an_engine: id}); const said = vm.runInContext(`refuseFairyOnly('an_engine', ${JSON.stringify(fb)})`, c); return [conf.an_engine, !!said]; };
        eq('Trap Door takes its own engine only, and that engine nothing else', [
            pick('trapdoor', 'stockfish-18-nnue', 'fairy-stockfish-14-nnue'), pick('trapdoor', 'trapdoor-native', 'fairy-stockfish-14-nnue'),
            pick('chess', 'trapdoor-native', 'fairy-stockfish-14-nnue'), pick('crazyhouse', 'trapdoor-native', 'fairy-stockfish-14-nnue'),
            pick('chess', 'stockfish-18-nnue', 'fairy-stockfish-14-nnue')],
            [['trapdoor-native', true], ['trapdoor-native', false], ['stockfish-18-nnue', true], ['fairy-stockfish-14-nnue', true], ['stockfish-18-nnue', false]]);
        const v = world(['refuseFairyOnly', 'variantTag', 'onVariantChange'], {syncBandRow() {}, reloadColumns() {}, human: null, swapNote: () => '', status() {}, loadFromInput() {}, SHORT_NAMES: {}});
        const go = (variant) => { conf.an_variant = variant; vm.runInContext('onVariantChange(true)', v); return [conf.an_engine, conf.an_engine2]; };
        Object.assign(conf, {an_engine: 'sf18-native', an_engine2: 'stockfish-18-nnue'});
        eq('switching to Trap Door brings its engine and drops a second engine that cannot play it; leaving undoes it',
           [go('trapdoor'), go('chess')], [['trapdoor-native', ''], ['stockfish-18-nnue', '']]);
        conf.an_engine = 'trapdoor-native'; eq('...leaving for a Fairy-only variant ends on Fairy-Stockfish', go('crazyhouse')[0], 'fairy-stockfish-14-nnue');
        Object.assign(conf, {an_engine: 'sf18-native', an_engine2: 'stockfish-18-nnue'}); eq('...a change between other variants keeps both engines', go('chess'), ['sf18-native', 'stockfish-18-nnue']);
    }
    {
        const c = world(['HILL', 'variantEnd', 'MATCH_VARIANTS', 'MATCH_MAX_PLIES', 'matchRefusal', 'matchOutcome', 'moveText', 'matchPgn', 'renderRing', 'legalTargets', 'panelPromotes'].filter(n => new RegExp(`(const|let|function) ${n}\\b`).test(an)),
                        {engineOptsFor: null, uciOfMove: (m) => m.lan, positions: [{fen: '8/2P1k3/3P4/8/8/3K4/8/8 w - - 0 13'}], cursor: 0, MATCH_REASONS: {}});
        const R = (x) => vm.runInContext(x, c);
        conf.an_variant = 'trapdoor';
        const outcome = (fen, m) => { c.t = new T(fen); c.t.move(m); return R('matchOutcome(t, 0)'); };
        eq('a match ends when a king falls',
           [outcome('8/3k4/8/8/8/8/8/3K4 b - - 0 12', 'Kd6'), outcome('8/4k3/8/8/8/8/3K4/8 b - - 0 12', 'Ke8'), outcome('8/4k3/8/8/8/8/8/3K4 b - - 0 12', 'Ke8'), outcome('8/2P5/3k4/8/8/3K4/8/8 w - - 0 13', 'c7d6q')],
           [{result: '0-1', reason: 'the king fell'}, {result: '1-0', reason: 'the king fell'}, {result: '1/2-1/2', reason: 'both kings fell'}, {result: '1-0', reason: 'the king was captured'}]);
        const refuse = (v, a, b) => !!R(`matchRefusal(${JSON.stringify(a)}, ${JSON.stringify(b)}, ${JSON.stringify(v)}, ENGINES)`);
        eq('a Trap Door match needs its engine on both sides, and no other match takes it',
           [refuse('trapdoor', 'trapdoor-native', 'trapdoor-native'), refuse('trapdoor', 'trapdoor-native', 'stockfish-18-nnue'), refuse('chess', 'trapdoor-native', 'stockfish-18-nnue'), refuse('chess', 'stockfish-18-nnue', 'stockfish-18-nnue')],
           [false, true, true, false]);
        eq('the promotion picker opens on the seventh rank after the drop', [R(`panelPromotes('d6', 'd7')`), R(`panelPromotes('d3', 'd4')`)], ['w', null]);
        const ring = (v, fen) => { conf.an_variant = v; R(`renderRing(${JSON.stringify(fen)})`); return [els.an_ring.cls.has('hidden'), els.an_ring.cls.has('an-ring-gone'), els.an_trap.textContent]; };
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        eq('the ring is tinted with a countdown, dark once it is gone, and hidden in other variants',
           [ring('trapdoor', START), ring('trapdoor', '8/3k4/8/8/8/3K4/8/8 b - - 0 12'), ring('trapdoor', '8/3k4/8/8/8/3K4/8/8 w - - 0 13'), ring('chess', START)],
           [[false, false, "The outer ring drops after Black's move 12. Moves left: White 12, Black 12."], [false, false, "The outer ring drops after Black's move 12. Moves left: White 0, Black 1."],
            [false, true, 'The outer ring has dropped.'], [true, false, '']]);
    }
    // ---- playing against the engine ----
    {
        const said = [], played = []; let ask = null, stopped = 0;
        const c = world(['MATCH_VARIANTS', 'MATCH_MAX_PLIES', 'matchOutcome', 'setPlaying', 'playedOutcome', 'engineToMove', 'PLAY_DEFAULT_S', 'engineReplies', 'engineFor', 'NATIVE_960_WASM', 'legalHere'], {
            playing: '', flipped: false, columns: {engine: {}}, buildBoard() {}, retuneEngines() {}, bandRun: 0, prefetchTimer: null, clearTimeout() {}, status: (t) => said.push(t), matchReasonText: (o) => o.reason, engineFen: (p) => p.fen,
            playUci: (u) => played.push(u), positions: [], cursor: 0, gameOverAt: () => null});
        const R = (x) => vm.runInContext(x, c), settle = () => new Promise(r => setTimeout(r, 5));
        const line = (...sans) => { const g = new T(); const out = [{fen: g.fen(), turn: 'w', children: []}]; sans.forEach(s => { g.move(s); out[out.length - 1].children.push(1); out.push({fen: g.fen(), turn: g.turn(), san: s, children: []}); }); c.positions = out; c.cursor = out.length - 1; return out[out.length - 1]; };
        const engine = {opts: {}, analyse: (fen, turn) => new Promise((res, rej) => { ask = {fen, turn, res, rej}; }), stopSearch: () => { stopped++; ask.res({lines: [{pv: ['e1e2']}]}); }};
        Object.assign(conf, {an_variant: 'trapdoor', an_engine: 'trapdoor-native', an_limit_kind: 'time', an_time: 999, an_depth: 12});
        R(`setPlaying('b')`);
        ok('playing Black turns the board and hides the page\'s hints', c.flipped === true && els['an-board'].cls.has('an-playing'));
        c.e = engine; c.pos = line();
        ok('the engine moves on its own turn only', R('engineToMove(pos)') === true);
        c.pos = line('e4'); ok('...and says when it is yours', R('engineToMove(pos)') === false && said.pop() === 'Your move.');
        const first = line('e4', 'e5'); first.children.push(1); c.pos = first;
        ok('...and does not answer a second time when you step back', R('engineToMove(pos)') === false && /your own moves/.test(said.pop()));
        c.pos = line('e4', 'e5'); R('engineReplies(e, pos)');
        ok('an endless budget means two seconds a move here', engine.opts.limitKind === 'time' && engine.opts.limitValue === 2000, engine.opts);
        const pace = () => { R('engineReplies(e, pos)'); return engine.opts.limitValue; };
        delete conf.an_time; const unset = pace(); conf.an_time = 30;
        eq('...and so does one that was never set; 30 s that were set are 30 s', [unset, pace()], [2000, 30000]);
        ask.res({lines: [{pv: ['e1e5']}, {pv: ['e1e2']}]}); await settle();
        eq('the first legal line is played', played.splice(0), ['e1e2']);
        conf.an_limit_kind = 'depth'; R('engineReplies(e, pos)'); ok('a depth budget is kept', engine.opts.limitKind === 'depth' && engine.opts.limitValue === 12, engine.opts);
        c.cursor = 0; ask.res({lines: [{pv: ['e1e2']}]}); await settle();
        eq('an answer for a position you have left is not played', played.splice(0), []);
        c.cursor = 2; R('engineReplies(e, pos)'); await R('columns.engine.live.stop()'); await settle();
        ok('...nor one of a stopped search', stopped === 1 && !played.length, [stopped, played]);
        R('engineReplies(e, pos)'); ask.res({lines: []}); await settle();
        ok('an engine without a move says so', /gave no move/.test(said.pop()));
        R('engineReplies(e, pos)'); ask.rej(new Error('host gone')); await settle(); ok('...and a failed one says why', said.pop() === 'host gone');
        c.pos = line('Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8');
        ok('a repetition in the game on the board ends it', R('engineToMove(pos)') === false && /1\/2-1\/2/.test(said.pop()), said);
    }
    {
        const did = [];
        const c = world(['setMeta', 'analyseNow'], {playing: 'b', pageGen: 0, match: null, largeGame: () => false, cursor: 0, positions: [{fen: 'x', turn: 'b'}], stopSearch: async () => { did.push('stop'); },
            engineToMove: () => c.turn, columns: {engine: {}, engine2: {}}, ensureColumn: async () => ({startInfinite: () => did.push('analysis')}), engineReplies: () => did.push('reply'), status() {}});
        c.turn = false; await vm.runInContext('analyseNow(0)', c);
        c.turn = true; await vm.runInContext('analyseNow(0)', c);
        eq('while you play the page searches for the engine\'s own move only', did.filter((x, i) => x !== 'stop' || i === 0), ['stop', 'reply']);
    }
    {
        const said = [];
        const c = world(['MATCH_VARIANTS', 'MATCH_MAX_PLIES', 'matchOutcome', 'mkNode', 'relinkLine', 'playUci', 'playMove', 'playedOutcome'], {Core: {nextVariantState: () => ({})}, match: null, uciOfMove: (m) => m.lan, rookSquares: () => null,
            legalTargets: () => [], renderMoves() {}, renderPockets() {}, armDrop() {}, go: (i) => { c.cursor = i; said.push(i); }, gameOverAt: () => null});
        const R = (x) => vm.runInContext(x, c);
        conf.an_variant = 'trapdoor';
        R(`var nodeSeq = 0, treeNode = null, positions = [], cursor = 0, playing = 'b'; { const g = newChess(); treeNode = mkNode(g.fen(), g.turn(), null, null, null); relinkLine(); }`);
        const tried = R(`[!!playMove('e2', 'e4'), !!playUci('e2e4'), positions.length]`);
        ok('nobody moves the engine\'s pieces for it', JSON.stringify([...tried]) === '[false,false,1]', [...tried]);
        ok('...it moves them itself, and then you move yours', R(`playUci('e2e4', true); !!playMove('e7', 'e5')`) === true && R('positions.length') === 3, R('positions.length'));
        R(`playing = ''`); ok('...and without a game on, both sides are free', R(`!!playMove('g1', 'f3')`) === true);
        // the other variants: the same position three times, by all it consists of; 50 moves
        conf.an_variant = 'crazyhouse';
        const at = (fen, w) => ({fen, holdings: {w, b: ''}, promoted: '', checksLeft: {w: 3, b: 3}});
        const end = (...p) => { c.positions = p; const e = R('playedOutcome(positions[positions.length - 1])'); return e && e.reason; };
        const A = (n) => `4k3/8/8/8/8/8/8/4K3 w - - ${n} 9`, B = (n) => `4k3/8/8/8/8/8/8/5K2 b - - ${n} 9`;
        const thrice = end(at(A(1), ''), at(B(2), ''), at(A(3), ''), at(B(4), ''), at(A(5), '')), pocket = end(at(A(1), ''), at(B(2), ''), at(A(3), 'p'), at(B(4), 'p'), at(A(5), 'p'));
        const zh = end(at(A(100), ''));
        conf.an_variant = 'atomic';
        eq('a repetition and 50 moves end a game in the other variants too, another pocket is another position, and Crazyhouse has no 50 moves',
           [thrice, pocket, zh, end(at(A(99), '')), end(at(A(100), ''))], ['threefold repetition', null, null, null, '50-move rule']);
    }
    {
        const css = fs.readFileSync(DIR + 'analysis.css', 'utf8'), hidden = /\.an-playing [^{]*\{ display: none/.exec(css)?.[0] || '';
        ok('nothing with a hint in it shows while you play, the tablebase included', ['.an-cols', '.an-bands', '.an-book', '.an-wdl', '.mp-arrows', '#an_tb', '#an_cmp_out'].every(s => hidden.includes('.an-playing ' + s)), hidden);
    }
    ok('Review does not offer an engine that plays one variant only', (reviewSource().match(/!e\.only/g) || []).length === 2);

    // ---- the installer's engine copy: its own part of the script, in a folder of its own ----
    {
        const os = require('os'), path = require('path'), sh = fs.readFileSync(ROOT + '/native-host/install-native.sh', 'utf8');
        const part = sh.slice(sh.indexOf('TRAP_RUN="$RUNTIME_DIR'), sh.indexOf('if [ -n "$TRAP_ON" ]; then'));
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'trap-')), rt = path.join(d, 'my runtime'), f = (n) => path.join(d, n);
        fs.mkdirSync(path.join(rt, 'engines'), {recursive: true});
        fs.writeFileSync(f('eng'), 'ENGINE', {mode: 0o755}); fs.writeFileSync(f('n1'), 'one'); fs.writeFileSync(f('n2'), 'two');
        const read = (p) => { try { return fs.readFileSync(path.join(rt, p), 'utf8').trim(); } catch (e) { return null; } };
        const go = (bin, net) => new Promise(res => execFile('/bin/bash', ['-c', `set -euo pipefail\nRUNTIME_DIR="$1"; TRAP_BIN="$2"; TRAP_NET="$3"\n${part}\necho "on=$TRAP_ON"`, 'x', rt, bin, net], {encoding: 'utf8'},
            (e, out, err) => res([e ? 'failed: ' + err : out.trim(), read('engines/trapdoor-native.bin'), read('engines/trapdoor-native.nnue')])));
        const alone = await go('', f('n1')), first = await go(f('eng'), f('n1')), swap = await go('', f('n2')), none = await go('', f('gone'));
        const self = await go(path.join(rt, 'engines/trapdoor-native.bin'), path.join(rt, 'engines/trapdoor-native.nnue'));
        fs.rmSync(d, {recursive: true, force: true});
        ok('installer: a network without an engine is refused the first time', /needs --trapdoor[\s\S]*on=$/.test(alone[0]) && alone[1] === null, alone);
        eq('...with one both are copied, and later the network alone is swapped', [first, swap], [['on=1', 'ENGINE', 'one'], ['on=1', 'ENGINE', 'two']]);
        ok('...a missing file keeps the old network, and says so', /keeps its network[\s\S]*on=1$/.test(none[0]) && none[2] === 'two', none);
        eq('...and the copy itself as the source is not deleted', self, ['on=1', 'ENGINE', 'two']);
    }

    // ---- the native host, over a stand-in engine ----
    const run = `d = tempfile.mkdtemp(); eng = os.path.join(d, 'eng')
open(eng, 'w').write('#!' + sys.executable + '''
import sys, threading
stop = threading.Event(); pos = ''; wide = 1; log = open(__file__ + '.log', 'a')
def say(s): print(s, flush=True)
def go(ms):
    say('info string noise'); say('info string the best pv so far, score pending'); say('info depth 1 score pv'); say('info depth one score cp 1 pv a2a3'); say('info depth 1 score cp 30 nodes 9 pv e2e4 e7e5')
    stop.wait(ms / 1000); stop.clear()
    say('info depth 2 multipv 1 score mate 3 nodes 20 nps 5 pv d2d4')
    for k in range(2, wide + 1): say(f'info depth 2 multipv {k} score cp {-10 * k} nodes 20 nps 5 pv a2a{k + 1} a7a6')
    say('info string score cp 9 pv a2a3'); say('bestmove d2d4')
for line in sys.stdin:
    c = line.split(); print(line.strip(), file=log, flush=True)
    if c[0] == 'uci':
        say('option name Threads type spin default 1 min 1 max 8'); say('option name EvalFile type string default <empty>'); say('option name Hash type spin default 1 min 1 max 8')
        say('option name UCI_Variant type combo default VARIANT var VARIANT'); LINES and say('option name MultiPV type spin default 1 min 1 max 5'); say('uciok')
    elif c[0] == 'setoption' and c[2] == 'MultiPV': wide = int(c[-1])
    elif c[0] == 'setoption' and c[-1] == '7': sys.exit(4)
    elif c[0] == 'setoption' and c[2] == 'EvalFile' and 'missing' in line: say('info string error EvalFile cannot open')
    elif c[0] == 'isready': say('readyok')
    elif c[0] == 'position':
        pos = line
        if 'bad' in line: say('info string error bad FEN')
    elif c[0] == 'stop': stop.set()
    elif c[0] == 'go':
        if 'mated' in pos: say('bestmove 0000')
        elif 'spot' in pos: say('info depth 3 score cp 40 pv c7c7qc7c5 e6e5 c5b4 e2e2ne2f4'); say('bestmove c7c7qc7c5 ponder e6e5')
        elif 'crash' in pos: sys.stderr.write('out of memory'); sys.stderr.flush(); sys.exit(3)
        else: stop.clear(); threading.Thread(target=go, args=(int(c[2]),)).start()
'''.replace('VARIANT', sys.argv[2]).replace('LINES', sys.argv[4]))
os.chmod(eng, 0o755)
shutil.copy(sys.argv[1], os.path.join(d, 'trapdoor-host.py')); shutil.copy(os.path.join(os.path.dirname(sys.argv[1]), 'host_common.py'), d); open(os.path.join(d, 'trapdoor-path'), 'w').write(eng + '\\n')
if sys.argv[3]: open(os.path.join(d, 'trapdoor-net'), 'w').write(sys.argv[3] + '\\n')
p = subprocess.Popen([sys.executable, os.path.join(d, 'trapdoor-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
def tx(**m): b = json.dumps(m).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
def answer(i, until=lambda m: 'info' not in m):
    while True:
        h = p.stdout.read(4)
        if len(h) < 4: return None
        m = json.loads(p.stdout.read(struct.unpack('<I', h)[0]))
        if m['id'] == i and until(m): return m
out = {}
tx(id=1, cmd='ping'); out['ping'] = answer(1); out['started'] = os.path.exists(eng + '.log')
tx(id=2, cmd='configure', options={'Threads': 2, 'MultiPV': 3}); out['configure'] = answer(2)
if out['configure'].get('ok'):
    tx(id=3, cmd='analyse', fen='x w - - 0 1', time=50); out['info'] = answer(3, lambda m: 'info' in m); out['white'] = answer(3)
    tx(id=4, cmd='analyse', fen='x b - - 0 1', time=50, depth=7); out['black'] = answer(4)
    tx(id=5, cmd='analyse', fen='bad w - - 0 1', time=50); out['bad'] = answer(5)
    tx(id=11, cmd='analyse', fen='x w - - 0 1', moves='e2e4 e7e5 g1f3', time=50, nodes=900, multipv=3); out['game'] = answer(11)
    tx(id=6, cmd='analyse', fen='x w - - 0 1', time=3600000); answer(6, lambda m: 'info' in m); t = time.time()
    tx(id=7, cmd='analyse', fen='x w - - 0 1', time=50); out['old'] = answer(6); out['new'] = answer(7); out['wait'] = time.time() - t
    tx(id=13, cmd='configure', options={'Hash': 7}); out['fatal'] = answer(13)
    tx(id=14, cmd='configure', options={'Threads': 2}); out['healed'] = answer(14)
    tx(id=8, cmd='analyse', fen='mated w - - 0 1', time=50); out['mated'] = answer(8)
    tx(id=9, cmd='analyse', fen='crash w - - 0 1', time=50); out['crash'] = answer(9)
    tx(id=10, cmd='analyse', fen='x w - - 0 1', time=50); out['again'] = answer(10)
    tx(id=12, cmd='analyse', fen='spot w - - 0 13', time=50); out['spot'] = answer(12)
    # the line count travels with the search, and two tabs ask for different ones
    for i, n in ((20, 3), (21, 3), (22, 1), (23, 20), (24, None)):
        tx(id=i, cmd='analyse', fen='x b - - 0 1', time=1, **({'multipv': n} if n else {})); out[f'w{i}'] = answer(i)
p.stdin.close(); out['exit'] = p.wait(10)
out['log'] = open(eng + '.log').read().split('\\n'); shutil.rmtree(d, ignore_errors=True)
print(json.dumps(out))`;
    const host = (variant, net, lines = 'False') => python('Trap Door host', run, [ROOT + '/native-host/trapdoor-host.py', variant, net, lines]);
    const [h, multi, plain, noNet] = await Promise.all([host('trapdoor', ''), host('trapdoor', '', 'True'), host('chess', ''), host('trapdoor', '/missing.nnue')]);
    if (!(h && multi && plain && noNet)) return;
    ok('the host answers a ping without starting the engine', h.ping?.ok === true && h.ping.protocol >= 3 && h.started === false, h.failed || h.ping);
    ok('the engine gets the variant and only the options it declares', h.configure?.ok === true && h.log.includes('setoption name UCI_Variant value trapdoor')
       && h.log.includes('setoption name Threads value 2') && !h.log.some(l => /MultiPV/.test(l)), h.log);
    ok('lines arrive while it searches, and the last one ends the answer', h.info?.info.score === 30 && h.info.info.pv.join() === 'e2e4,e7e5' && h.white?.done === true && h.white.lines.length === 1 && h.white.lines[0].mate === 3, [h.info, h.white]);
    ok('scores are White\'s, and a depth limit is passed on', h.black?.lines?.[0].mate === -3 && h.log.includes('go movetime 50 depth 7'), h.black);
    ok('the panel\'s game goes on as its start and moves, scored from White\'s side after them, with its node limit',
       h.log.includes('position fen x w - - 0 1 moves e2e4 e7e5 g1f3') && h.game?.lines?.[0].mate === -3 && h.log.includes('go movetime 50 nodes 900'), h.game);
    eq('...and the answer names the move to play, in the panel\'s fields', [h.game?.bestmove, h.game?.threat, h.game?.lines?.[0].move, h.game?.lines?.[0].rawScore, h.info?.info.move], ['d2d4', '(none)', 'd2d4', 'mate 3', 'e2e4']);
    eq('a promotion on the spot, which the engine writes in two parts, reaches the pages as one move', [h.spot?.bestmove, h.spot?.threat, h.spot?.lines?.[0].pv], ['c7c5q', 'e6e5', ['c7c5q', 'e6e5', 'c5b4', 'e2f4n']]);
    ok('...none in a finished game', h.mated?.bestmove === '(none)' && h.mated?.threat === '(none)', h.mated);
    ok('a setting that ends the engine is not sent to the next one', !!h.fatal?.error && h.healed?.ok === true, [h.fatal, h.healed]);
    ok('a refused position is an error, not a search of the one before', /bad FEN/.test(h.bad?.error || '') && h.log[h.log.indexOf('position fen bad w - - 0 1') + 2]?.startsWith('position'), h.bad);
    ok('a newer request stops an endless search at once', h.old?.superseded === true && h.new?.done === true && !h.new.superseded && h.wait < 5, [h.old, h.wait]);
    ok('a finished game has no line', h.mated?.done === true && h.mated.lines.length === 0, h.mated);
    ok('an engine that dies is reported with its own words, and the next request starts it again with its options',
       /out of memory/.test(h.crash?.error || '') && h.again?.done === true && h.log.filter(l => l === 'setoption name Threads value 2').length === 3, [h.crash, h.again]);
    ok('an engine without MultiPV gives its one line whatever is asked', h.w23?.done === true && h.w23.lines.length === 1, h.w23);
    eq('each search brings its own line count, held to the engine\'s own maximum', [20, 21, 22, 23, 24].map(i => multi['w' + i]?.lines?.length), [3, 3, 1, 5, 5]);
    eq('...every line numbered, in order, scored from White\'s side', multi.w20?.lines?.map(l => [l.multipv, l.move, l.mate ?? l.score]), [[1, 'd2d4', -3], [2, 'a2a3', 20], [3, 'a2a4', 30]]);
    eq('...and the engine hears only a change (it was started three times)', multi.log.filter(l => /MultiPV/.test(l)).map(l => l.split(' ').pop()), ['3', '3', '3', '1', '5']);
    ok('the host ends with its port', h.exit === 0, h.exit);
    ok('an engine that does not know the variant is refused', /does not list trapdoor/.test(plain.configure?.error || ''), plain.configure || plain.failed);
    ok('...and so is one whose network does not load', /EvalFile cannot open/.test(noNet.configure?.error || ''), noNet.configure || noNet.failed);
})().catch(e => { fails++; console.log('FAIL trapdoor shard threw: ' + (e && e.stack || e)); });
