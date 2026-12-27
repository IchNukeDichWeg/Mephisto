// Logic checks: what a review run does with a game (Game Review), the page's own functions run on real games.
// Run alone with: node test/logic/review-run.test.js
const {vm, ok, eq, chessWorld, declsOf, reviewSource, source} = require('./harness');
const rv = reviewSource();

// A world with chess.js, the classifier and review-core.js, `state` as the page's settings and stand-ins, and
// the page's own `names` declared in it. ENGINE lines come from the check.
const CORE = ['src/scripts/classify-core.js', 'src/options/pages/review/review-core.js'];
function reviewWorld(names, state = {}) {
    const {cfg = {}, vars = '', ...rest} = state;
    const c = chessWorld({console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, URL, ...rest}, CORE);
    c.store = cfg;
    vm.runInContext(`var Core = self.MephistoReviewCore; function cfg(k) { return store[k]; } function setCfg(k, v) { store[k] = v; }\n${vars}\n`
        + declsOf(rv, ['tr', ...names]), c);
    return c;
}
const REPLAY = ['RV_FAIRY_ONLY', 'variantLabel', 'buildPositions', 'tryMove', 'fillThinkTime', 'incrementFromTimeControl'];
const GRADE = ['LOSS_CAP', 'scoreFinished', 'gradeMoves', 'assemble', 'countClasses'];

// ---- the PGN's own evaluations stand in for the search of a normal review, not for chess.com's classifier
(async () => {
    const run = async (forClassifier) => {
        const c = reviewWorld([...REPLAY, ...GRADE, 'createRunProgress', 'searchPositions', 'humanPass', 'planSweep', 'runReview'], {
            cfg: {rv_pgn_evals: true}, vars: 'var cancel = false;', note() {}, strengthKind: () => null, strengthPass: async () => null,
            lookupOpening: async () => ({name: null, plies: 0})});
        c.asked = 0;
        c.engine = {analyse: async () => { c.asked++; return {lines: [{cp: 20, mate: null, pv: ['a2a3']}], depth: 10}; }};
        const game = c.MephistoReviewCore.parsePgn('1. e4 { [%eval 0.2] } e5 { [%eval 0.2] } 2. Nf3 { [%eval 0.2] } Nc6 { [%eval 0.2] } *')[0];
        c.game = game; c.classifier = forClassifier;
        const built = await vm.runInContext('runReview(game, {opts: {variant: "chess", multipv: 2}, engines: [engine], forClassifier: classifier}, () => {})', c);
        return {asked: c.asked, lines: built.positions.map(p => p.lines[0].pv.length)};
    };
    eq('carried evaluations: a normal review searches only what the PGN does not answer', (await run(false)).asked, 1);
    eq('carried evaluations: the classifier\'s run searches every position, so each one has a line', await run(true), {asked: 5, lines: [1, 1, 1, 1, 1]});
})();

// ---- a chess.com report exports the PGN with the clocks it came with, as an engine report does
{
    const c = reviewWorld(['CCR_CLASS', 'ccrLines', ...REPLAY, 'gameText', 'buildCcrReport', 'countClasses', 'reportPgn'], {vars: 'var report = null;'});
    c.pgn = '1. e4 {[%clk 0:02:59]} e5 {[%clk 0:02:58]} 2. Nf3 {[%clk 0:02:50]} *';
    vm.runInContext('report = buildCcrReport({moves: [{classification: 1, cp: 30}, {classification: 1, cp: 25}, {classification: 1, cp: 28}]}, Core.parsePgn(pgn)[0])', c);
    eq('a chess.com report: Copy PGN keeps the clocks', vm.runInContext('reportPgn()', c).match(/%clk [\d:]+/g), ['%clk 0:02:59', '%clk 0:02:58', '%clk 0:02:50']);
}

// ---- chess.com's files: a row shows the file its budget needs, whatever answers late or is still coming
(async () => {
    const page = (disabled = []) => { const els = {}; return (id) => (els[id] = els[id] || {id, textContent: '', disabled: disabled.includes(id), hidden: false, addEventListener(e, f) { this[e] = f; },
        classList: {toggle(k, on) { if (k === 'hidden') els[id].hidden = on; }}}); };
    const reads = [], stored = {}, loads = {}, store = {rv_ee_tier: 'fast'};
    const c = reviewWorld(['underway', 'wireAsset', 'awayStatus', 'statusLine', 'sfSay', 'sfNiceName', 'sfSize', 'mb', 'downloading', 'wireSfRow'], {
        vars: 'var report = null;', cfg: store, $: page(), SF16_BUILD: 'sf16', eeTier: (t) => ({build: t === 'card' ? 'sf18' : 'sf16'}), eeEngineLabel: () => 'our engine',
        MephistoI18n: {errMsg: (e) => e.message, t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))},
        sfCached: (build) => new Promise(res => reads.push({build, res: (v = stored[build] || null) => res(v)})), sfForget: async (build) => { delete stored[build]; },
        sfDownload: (say, build) => new Promise((yes, no) => { loads[build] = {say, yes: () => { stored[build] = {bytes: 7654605}; yes(); }, no}; })});
    const answer = async () => { while (reads.length) { reads.shift().res(); await tick(); } };
    const tick = () => new Promise(r => setTimeout(r, 0));
    const row = () => { const get = c.$('rv_sf_get'); return [get.textContent, get.hidden ? 'hidden' : get.disabled ? 'off' : 'on', c.$('rv_sf_status').textContent.slice(0, 40)]; };
    // two quick changes of the budget: the larger file's answer comes last
    const sf = vm.runInContext('wireSfRow()', c);
    store.rv_ee_tier = 'card'; sf();
    reads[1].res(null); await tick(); reads[0].res({bytes: 72351744}); await tick(); reads.length = 0;
    eq('files: a late answer about another file leaves the row alone', row(), ['Download Stockfish 18 Lite (7.3 MB)', 'on', 'Optional. Without it the classifier is f']);
    // a download, a look at another budget and back, and the page opened again meanwhile
    c.$('rv_sf_get').click(); await tick();
    loads.sf18.say(1048576, 7654605);
    eq('files: a download shows its progress and its button is off', row(), ['Download Stockfish 18 Lite (7.3 MB)', 'off', 'Downloading\u2026 1.0 MB of 7.3 MB']);
    store.rv_ee_tier = 'fast'; sf(); await answer(); loads.sf18.say(2097152, 7654605);
    eq('files: another budget has its own button and line meanwhile', row(), ['Download Stockfish 16.1 (69 MB)', 'on', 'Stockfish 16.1 is required for this budg']);
    store.rv_ee_tier = 'card'; c.$ = page(); vm.runInContext('wireSfRow()', c); await answer();
    eq('files: a page opened meanwhile offers no second download and calls nothing optional', row(), ['Download Stockfish 18 Lite (7.3 MB)', 'off', '']);
    loads.sf18.say(3145728, 7654605); eq('files: ...and hears the progress', row()[2], 'Downloading\u2026 3.0 MB of 7.3 MB');
    loads.sf18.yes(); await tick(); await answer();
    eq('files: ...and the end', [row()[1], row()[2], c.$('rv_sf_forget').hidden], ['hidden', 'chess.com\u2019s Stockfish 18 Lite ready (7.3', false]);
    c.$('rv_sf_forget').click(); await tick(); await answer();
    eq('files: Remove brings the download back', [row()[1], c.$('rv_sf_forget').hidden], ['on', true]);
    // an engine too old for this version was removed: the row says so once, and a run's own line stays after that
    Object.assign(c, {eeVersion: async () => '1.130.70', eeSwept: () => '1.124.57', eeCached: async () => null, eeDownload: null, eeForget: null, runButtons() {}, eeHave: null, eeInstalled: null});
    vm.runInContext(declsOf(rv, ['eeSay', 'wireEeRow']), c);
    const ee = vm.runInContext('wireEeRow()', c); await ee();
    const first = c.$('rv_ee_status').textContent; vm.runInContext("eeSay('Download the engine first.')", c); await ee();
    eq('files: a removed old classifier is named once', [first, c.$('rv_ee_status').textContent, c.eeHave],
        ['chess.com\u2019s classifier now needs v1.130.70 or newer, so v1.124.57 was removed. Download it again.', 'Download the engine first.', false]);
    c.$('rv_sf_get').click(); await tick(); loads.sf18.no(new Error('sf.wasm: HTTP 403')); await tick(); await answer();
    eq('files: a failed download says why and can be tried again', [row()[1], c.$('rv_sf_status').textContent], ['on', 'Could not download it: sf.wasm: HTTP 403']);
    c.$('rv_sf_get').click(); await tick(); c.$ = () => null; loads.sf18.no(new Error('sf.wasm: HTTP 403')); await tick(); await answer();
    c.$ = page(); vm.runInContext('wireSfRow()', c); await tick(); await answer();
    eq('files: ...also when it fails while the page is away', c.$('rv_sf_status').textContent, 'Could not download it: sf.wasm: HTTP 403');
})();

// ---- every kind of run begins and ends the same way: the buttons, Practise, Fit's lines, the Stop note
(async () => {
    const BUTTONS = ['rv_run', 'rv_run_all', 'rv_ee_run', 'rv_stop'];
    const run = async (name, eeHave) => {
        // the page as review.html ships it: Stop and the classifier's button off
        const page = () => { const els = {}; return (id) => (els[id] = els[id] || {disabled: id === 'rv_stop' || id === 'rv_ee_run', hidden: false, value: 'x', textContent: '', scrollIntoView() {},
            classList: {add(k) { els[id].hidden = true; }, remove() { els[id].hidden = false; }, toggle(k, on) { els[id].hidden = on; }}}); };
        let fail, stopped = 0;
        const wait = () => new Promise((_, no) => { fail = no; });
        const c = reviewWorld(['offerExport', 'reviewMode', 'runButtons', 'beginRun', 'endRun', 'onRun', 'PER_KIND_KEY', 'storedFor', 'picked4pcText', 'run4pcReview', 'runEeReview', 'restoreReport',
            'awayStatus', 'statusLine', 'eeSay', 'stoppingNote', 'stoppedNote', 'settleStopNote', 'note'], {
            cfg: {rv_limit_kind: 'time', rv_limit_time: 1000}, vars: `var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, is4pcGame = false,
                retry = {ply: 3}, shown = [], boxText = '', games = [{}], eeHave = ${eeHave}, fourpcReport = null, fourpcText = '', board4pc = null;`,
            $: page(), practice: {stop() { stopped++; }}, endRetry() { c.retry = null; }, showPly(n) { c.shown.push(n); c.retry = null; }, startRig: wait, Mephisto4PC: {runReview: wait, disconnect() {}}, eeCached: wait,
            selectedGame: () => ({}), progress() {}, disposeRig() {}, eeSync() {}, renderReport() {}, renderBatch() {}});
        const off = () => BUTTONS.filter(id => c.$(id).disabled);
        const done = vm.runInContext(`${name}()`, c).catch(() => {});
        await null;
        const retry = [c.retry, c.shown];
        const live = off(), fit = [c.$('rv_fit_pick').hidden, c.$('rv_fit_status').hidden];
        c.$ = page();   // another options page and back
        vm.runInContext('restoreReport()', c);
        const back = off();
        vm.runInContext('cancel = true; note(stoppingNote())', c);
        fail(new Error('stopped'));
        await done;
        return {live, back, retry, end: off(), fit, stopped, said: c.$('rv_pgn_status').textContent, running: vm.runInContext('running', c)};
    };
    for (const name of ['onRun', 'run4pcReview', 'runEeReview']) {
        const r = await run(name, true);
        eq(`${name}: while it runs only Stop is on, also on a page opened again`, [r.live, r.back], [['rv_run', 'rv_run_all', 'rv_ee_run'], ['rv_run', 'rv_run_all', 'rv_ee_run']]);
        eq(`${name}: at its end only Stop is off, and the line says Stopped`, [r.end, r.said, r.running], [['rv_stop'], 'Stopped.', false]);
        eq(`${name}: Practise stops, and Fit's lines about the old report go`, [r.stopped, r.fit], [1, [true, true]]);
    }
    // an open Retry has an engine of its own: it ends with the run's start, and only where the old report stays is its board put back
    eq('a run ends an open Retry', [(await run('onRun', true)).retry, (await run('runEeReview', true)).retry], [[null, []], [null, [4]]]);
    const busy = reviewWorld(['onRun'], {vars: 'var running = false, ccrInFlight = true, retry = {ply: 3}, games = [{}];', note() {}, endRetry() { busy.retry = null; }});
    vm.runInContext('onRun()', busy);
    eq('...but not a run that is refused while chess.com\'s answer is on its way', busy.retry, {ply: 3});
    eq('a run that ends does not switch on the classifier\'s button while its engine is not downloaded', (await run('onRun', false)).end, ['rv_ee_run', 'rv_stop']);
})().catch(e => ok('begin and end of a run: ' + e.stack, false));

// ---- after the review of one game the setup folds away; "Change game", a new game and a batch open it
{
    const page = () => { const els = {}; return (id) => (els[id] ||= {id, set: new Set(id === 'rv_change' ? ['hidden'] : []), value: '', textContent: '', scrollIntoView() { c.scrolled = id; }, focus() { c.focused = id; }, classList: {toggle(k, on) { els[id].set[on ? 'add' : 'delete'](k); }}}); };
    const c = reviewWorld(['folded', 'foldSetup', 'changeGame', 'showReport', 'loadPgnText', 'restoreReport', 'awayStatus'], {vars: 'var report = null, batchReports = null, running = false, boxText = "x", boxPick = "0", fourpcReport = null, board4pc = null;',
        $: page(), scrolled: null, focused: null, parsePgnBox() {}, renderReport() {}, renderBatch() {}, runButtons() {}, note() {}});
    const look = () => [...['rv-game', 'rv-analysis'].map(id => c.$(id).set.has('rv-fold')), !c.$('rv_change').set.has('hidden')];
    const end = (report, batch = null) => { c.report = report; c.batchReports = batch; vm.runInContext('showReport()', c); return look(); };
    const FOLDED = [true, true, true], OPEN = [false, false, false];
    eq('fold: one game folds the setup, a batch or a chess.com review does not', [end({}), end({}, [1, 2]), end({ccr: true})], [FOLDED, OPEN, OPEN]);
    const seen = (said, ...run) => { c.$('rv_pgn_status').textContent = said; end(...run); return c.scrolled; };
    eq('the end of a run scrolls to its own line when it said something, else to the report', [seen('Classified by', {}), seen('', {}), seen('2 games read.', {}, [1, 2])],
        ['rv_pgn_status', 'rv-report', 'rv-report']);
    end({});
    vm.runInContext('changeGame()', c);
    eq('fold: "Change game" opens it and goes to the PGN box', [look(), c.focused], [OPEN, 'rv_pgn']);
    end({}); vm.runInContext('loadPgnText("1. e4 *")', c);
    eq('fold: a game dropped on the page opens it', look(), OPEN);
    end({}); c.$ = page(); vm.runInContext('restoreReport()', c);
    eq('fold: a page opened again is folded as it was left', look(), FOLDED);
    c.$ = () => null; vm.runInContext('foldSetup(false)', c); c.report = {}; vm.runInContext('showReport()', c); c.$ = page(); vm.runInContext('restoreReport()', c);
    eq('fold: ...also when the run ended while another options page was open', look(), FOLDED);
}

// ---- the classifier's report on chess.com's own Stockfish shows the seconds per move, as every other report does;
// a model the classifier could not use is named on the line that stays when the setup folds
(async () => {
    const c = reviewWorld([...REPLAY, ...GRADE, 'askClassifier', 'runEeReview'], {
        cfg: {rv_book: false}, vars: `var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, retry = null, eeInstalled = '1',
            EE_MULTIPV = 2, EE_DEPTH = 10, SF16_BUILD = 'sf16', games = Core.parsePgn('[TimeControl "180+2"]\\n\\n1. e4 {[%clk 0:03:00]} e5 {[%clk 0:03:00]} 2. Nf3 {[%clk 0:02:50]} *');`,
        unused: false, notes: [], $: () => null, showReport() {}, beginRun() {}, endRun() {}, note(t, bad) { if (bad) c.said = t; else c.notes.push(t); }, progress() {}, renderReport() {}, renderBatch() {}, showPly() {}, keepGame: async () => {}, addCoachProse: async () => {},
        eeCached: async () => ({}), sfCached: async () => ({}), charmCached: async () => null, eeTier: () => ({build: 'sf18', depth: 10}), eeElo: () => 1500, sfNiceName: (b) => b,
        sfSearch: async (sf, positions) => { for (const p of positions) p.lines = [{cp: 10, mate: null, pv: ['a2a3']}]; }, eeCommands: () => [], eeRun: async () => ({charmUnused: c.unused}), applyEeVerdict() {}, gameText: () => ''});
    vm.runInContext('selectedGame = () => games[0]', c);
    await vm.runInContext('runEeReview(() => {})', c);
    eq('a report on chess.com\'s Stockfish has the think times', vm.runInContext('report && report.moves.map(m => m.seconds)', c), [null, null, 12]);
    eq('...and ends without an error', c.said, undefined);
    const last = [c.notes.at(-1)];
    c.unused = true;
    await vm.runInContext('runEeReview(() => {})', c);
    last.push(c.notes.at(-1));
    eq('the run\'s own line says that Tricky was not graded, only when it was not', last.map(t => [/^Classified by/.test(t), /Tricky was not graded: v1 /.test(t)]), [[true, false], [true, true]]);
})().catch(e => ok('a report on chess.com\'s Stockfish: ' + e.stack, false));

// ---- two 4-player games in the box: the picked one is reviewed, alone and as it was pasted
(async () => {
    const PGN4 = (red, line) => `[Variant "Teams"]\n[Red "${red}"]\n\n${line}`, A = PGN4('A', '1. h2-h3 .. g13-g12 .. b7-c7 .. m8-l8'), B = PGN4('B', '1. g2-g3 .. h13-h12 .. b8-c8 .. m7-l7');
    const sent = [], els = {rv_pgn: {value: A + '\n\n' + B + '\n'}, rv_game_select: {value: '1'}};
    const c = reviewWorld(['selectedGame', 'picked4pcText', 'run4pcReview', 'reviewMode', 'runButtons', 'PER_KIND_KEY', 'storedFor'], {
        cfg: {rv_variant: '4pc', rv_limit_time: 500}, vars: `var running = false, cancel = false, eeHave = false, is4pcGame = true, boxPick = '0', fourpcReport = null, fourpcPly = 0, fourpcText = '', games = [];`,
        $: (id) => els[id] || null, Mephisto4PC: {runReview: async (t) => { sent.push(t.trim()); return {frames: [{}]}; }, disconnect() {}},
        beginRun() {}, endRun() {}, note() {}, progress() {}, render4pc() {}});
    vm.runInContext('games = Core.parsePgn($("rv_pgn").value)', c);
    await vm.runInContext('run4pcReview()', c);
    eq('4-player: the picked game is sent, not the whole box', sent, [B]);
    eq('4-player: ...and the box keeps both for a page opened again', c.fourpcText, (A + '\n\n' + B));
    const cls = () => { const s = {hidden: false}; return {toggle(k, v) { s[k] = v; }, contains: k => s[k]}; };
    els.rv_run = {classList: cls()}; els.rv_run_all = {classList: cls()};
    const hidden = () => { vm.runInContext('runButtons()', c); return els.rv_run_all.classList.contains('hidden'); };
    const four = hidden(); c.is4pcGame = false; c.store.rv_variant = 'chess';
    eq('4-player: no Analyse all, which chess still has', [four, hidden()], [true, false]);
})().catch(e => ok('4-player games in one box: ' + e.stack, false));

// ---- every chip, cell and link of a move shows it, from its container's one listener
{
    const on = {}, seen = [];
    const c = reviewWorld(['wirePlyLinks'], {$: (id) => ({addEventListener: (ev, f) => { on[id] = f; }}), showPly: (n) => seen.push(['show', n]), startRetry: (n) => seen.push(['retry', n]),
        document: {querySelector: (q) => ({scrollIntoView: () => seen.push(['scroll', q])})}});
    vm.runInContext('wirePlyLinks()', c);
    const click = (id, tagName, cls) => { seen.length = 0; const at = {tagName, dataset: {ply: '6'}, classList: {contains: (k) => k === cls}};
        on[id]({target: {closest: () => (tagName ? at : null)}, preventDefault: () => seen.push(['stay'])}); return [...seen]; };
    eq('a move link in Strength or Human likeness shows the move and scrolls up to the board', [click('rv-strength', 'A'), click('rv-human', 'A')],
        Array(2).fill([['show', 7], ['stay'], ['scroll', '.rv-main']]));
    eq('a key moment and a move cell show the move and do not scroll', [click('rv_turning', 'BUTTON', 'rv-key'), click('rv_moves', 'DIV', 'rv-mcell')], [[['show', 7]], [['show', 7]]]);
    eq('the retry arrow of a key moment starts Retry there, and a click beside them does nothing', [click('rv_turning', 'BUTTON', 'rv-key-retry'), click('rv_moves')], [[['retry', 6]], []]);
}

// ---- the strength section in the page's language, its long lists behind closed folds
{
    const de = JSON.parse(source('src/i18n/locales/de.json')), els = {};
    const c = reviewWorld(['CLOSEST', 'strengthForSide', 'strengthEstimateOver', 'strengthCard', 'strengthEvidence', 'renderCompareControl', 'renderStrength', 'renderStrengthCompare'], {vars: 'var report = null;',
        $: (id) => (els[id] ||= {id, value: '', innerHTML: '', textContent: '', addEventListener() {}, classList: {toggle() {}}}), esc: String, playerName: () => 'Anna', phaseLabel: (k) => de['rv.phase.' + k],
        humanLabel: (k) => k, moveLabel: (r) => 'Zug ' + r.ply, uciToSan: (fen, u) => u,
        MephistoI18n: {t: (k, d, v) => String(de[k]).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m))}});
    const rec = Array.from({length: 8}, (_, i) => ({ply: 2 * i, color: 'w', san: 'x', uci: 'a', prob: {1000: 0.1, 2000: 0.4}, rank: {1000: 2, 2000: 1}, top: {1000: {uci: 'b', prob: 0.5}, 2000: {uci: i ? 'a' : 'c', prob: 0.4}}}));
    vm.runInContext('make = (rec) => { report = {positions: rec.flatMap(() => [{}, {}]), strength: {kind: "Maia", asked: "Leela", bands: [1000, 2000], moves: rec, w: strengthForSide(rec, "w", [1000, 2000], {mid: 5, end: 99}), b: null}}; };', c);
    c.make(rec); els.rv_cmp_a = c.$('rv_cmp_a'); els.rv_cmp_a.value = '1000'; c.$('rv_cmp_b').value = '2000';
    vm.runInContext('renderStrength()', c);
    const text = (id) => c.$(id).innerHTML.replace(/<[^>]*>/g, '|').replace(/[\s|]*\|[\s|]*/g, '|');
    eq('strength: a player\'s card', text('rv_strength_cards'), '|Anna|2000|Wertungen, die diese Partie nicht unterscheidet|2000|Züge, auf denen sie beruht|8|1000 bis 2000, höher passt besser|Eröffnung|2000|Mittelspiel|2000|Nächste Wertungen|'
        + 'Gleicher Zug|1. 2000|8/8 &middot; 100%|2. 1000|0/8 &middot; 0%|Unter den ersten 2|1. 2000|8/8 &middot; 100%|2. 1000|8/8 &middot; 100%|Unter den ersten 3|1. 2000|8/8 &middot; 100%|2. 1000|8/8 &middot; 100%|');
    ok('strength: the evidence, the note and the comparison', /^\|Anna: warum 2000 und nicht 1000\|Zug 0\|2000: 40%\|1000: 10%\|2000 würde c spielen\|/.test(text('rv_strength_evidence')) && /^Leela hat keine .* Maia\. Die Wertung, /.test(c.$('rv_strength_note').textContent)
        && /^\|Zwei Wertungen vergleichen\|/.test(text('rv_strength_compare')) && /^\|Stellung\|1000 spielt\|2000 spielt\|/.test(text('rv_cmp_out')), [text('rv_strength_evidence'), c.$('rv_strength_note').textContent, text('rv_strength_compare'), text('rv_cmp_out')]);
    const folds = c.$('rv_strength_cards').innerHTML + c.$('rv_strength_compare').innerHTML;
    eq('strength: two folds, both closed', [folds.split('<details class="set-details">').length - 1, /<details[^>]*open/.test(folds)], [2, false]);
}

// ---- Compare two ratings: only rows with a difference, and the line for none is not the line for no data
{
    const out = {}, c = reviewWorld(['renderStrengthCompare'], {vars: 'var report = null;', $: () => out, esc: String, moveLabel: (r) => 'move ' + r.ply, uciToSan: (fen, u) => u});
    const row = (ply, a, b) => ({ply, prob: {}, top: {1000: a && {uci: a[0], prob: a[1]}, 2000: b && {uci: b[0], prob: b[1]}}});
    const look = (moves) => { c.report = {strength: {moves}, positions: moves.map(() => ({fen: ''}))}; c.renderStrengthCompare(1000, 2000);
        return out.innerHTML.match(/move \d/g) || out.innerHTML.replace(/<[^>]*>/g, ''); };
    const same = (ply) => row(ply, ['e2e4', .5], ['e2e4', .5]);
    eq('Compare two ratings: the different move first, then the same move at another chance, no row for an identical pair',
        look([same(0), row(1, ['e2e4', .9], ['e2e4', .4]), row(2, ['e2e4', .3], ['d2d4', .3])]), ['move 2', 'move 1']);
    eq('...identical everywhere reads as the same way', look([same(0), same(1)]), 'These two ratings played this game the same way.');
    eq('...and no top move for one rating as no data', look([row(0, ['e2e4', .5], null)]), 'There is no data for one of these ratings.');
}

// ---- the graph over a position without a score
{
    const c = reviewWorld(['graphCps', 'cardData'], {vars: 'var report = null, CLASS_LABEL = {};', playerLine: (c) => c});
    c.report = {game: {}, positions: [{}, {lines: [{cp: 800}]}, {lines: []}, {lines: [{cp: 0}]}, {lines: [{cp: -50}]}]};
    eq('the graph keeps the last score where one is missing, and starts at 0', vm.runInContext('graphCps()', c), [0, 800, 800, 0, -50]);
    eq('...and the share card draws the same curve', vm.runInContext('cardData().evals', c), [0, 800, 800, 0, -50]);
}

// ---- the phases of a crazyhouse game: the pocket and the "~" of a promoted piece are not on the board
{
    const {gamePhases} = reviewWorld([]).MephistoReviewCore;
    const plain = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'r1bq1rk1/ppp2ppp/8/8/8/8/PPP2PPP/RQ2K2R w - - 0 20', '4k3/8/8/8/8/8/8/RQ2K3 w - - 0 40'];
    const house = [plain[0].replace(' w', '[] w'), plain[1].replace('RQ2K2R', 'RQ~2K2R[Nnbb]'), plain[2].replace('RQ2K3', 'RQ~2K3[QRBNqrbnQR]')];
    eq('a crazyhouse game has the phases of its board, whatever the pockets hold', gamePhases(house), gamePhases(plain));
    eq('...and this one does reach an endgame', gamePhases(plain).end, 2);
    // three pieces on the back rank make it a middlegame; read as a piece, the mark made them four
    const rank = (r) => gamePhases([plain[0], `rnbqkbnr/pppppppp/8/8/8/2NBBN2/PPPPPPPP/${r} w - - 0 20`]).mid;
    eq('...nor does the mark count as a piece on its rank', [rank('RQ4K1'), rank('RQ~4K1')], [1, 1]);
}

// ---- the opening of a game that transposed: the same name and the same book moves Analysis finds
(async () => {
    const table = source('src/options/pages/review/openings.json');
    const c = reviewWorld([...REPLAY, 'lookupOpening'], {chrome: {runtime: {getURL: (p) => p}}, fetch: async () => ({ok: true, json: async () => JSON.parse(table)})});
    const opening = async (moves) => { const o = await vm.runInContext(`lookupOpening(buildPositions(Core.parsePgn(${JSON.stringify(moves + ' *')})[0]).positions)`, c); return `${o.name.split(':')[0]}, ${o.plies}`; };
    for (const [moves, want] of [['1. c4 e6 2. d4 d5', "D30 Queen's Gambit Declined, 4"], ['1. c4 d5 2. d4', "D06 Queen's Gambit, 3"],
        ['1. d4 e6 2. c4 Nf6 3. Nc3 d5', "D35 Queen's Gambit Declined, 6"], ['1. d4 d5 2. e4 e6', 'C00 French Defense, 4'], ['1. e4 e5 2. Nf3 Nc6 3. Bb5', 'C60 Ruy Lopez, 5']])
        eq(`the opening of ${moves}`, await opening(moves), want);
})().catch(e => ok('the opening of a transposed game: ' + e.stack, false));

// ---- lichess does not answer: the line says so, and a game sent into the silence is not called unsent
(async () => {
    const said = [], late = Object.assign(new Error('signal timed out'), {name: 'TimeoutError'});
    const c = reviewWorld(['askSite', 'fetchLichess', 'fetchChesscom', 'sendToLichess'], {AbortSignal, console: {warn() {}}, $: () => null, confirm: () => true,
        reportPgn: () => '1. e4 *', playerName: () => 'x', openTab() {}, shareNote: (t) => said.push(t), vars: 'var report = {};', URLSearchParams, MephistoI18n: {errText: (k) => k, t: (k, text, v = {}) => text.replace(/\{(\w+)\}/g, (m, n) => v[n] ?? m)}});
    const fetchWith = async (name) => { try { return await c[name]('someone'); } catch (e) { return e.message; } };
    let init = null;
    c.fetch = async (url, i) => { init = i; throw new TypeError('Failed to fetch'); };
    eq('offline: both sites are named, not "Failed to fetch"', [await fetchWith('fetchLichess'), await fetchWith('fetchChesscom')],
        ['lichess', 'chess.com'].map(s => s + ' did not answer. Check your connection and try again.'));
    await c.sendToLichess('import');
    c.fetch = async (url, i) => { init = i; throw late; };
    await c.sendToLichess('import');
    eq('a send that could not leave, and one without an answer', said.filter(t => !/^Sending/.test(t)), ['MPH-R10',
        'lichess did not answer within a minute. The game may still have arrived: look on lichess before you send it again.']);
    ok('...and the send has a time limit', init.signal instanceof AbortSignal);
    c.fetch = async (url, i) => { init = i; return {ok: true, status: 200, text: async () => ' 1. e4 * '}; };
    eq('an answered fetch gives the games, with the header lichess wants', [await fetchWith('fetchLichess'), init.headers.Accept], ['1. e4 *', 'application/x-chess-pgn']);
})().catch(e => ok('lichess without an answer: ' + e.stack, false));

// ---- an answer of chess.com's classifier that is one entry short: the last move keeps our grade and gets no words
{
    const c = reviewWorld(['countClasses', 'eachVerdict', 'applyEeVerdict', 'applyEeProse'], {vars: 'var eeInstalled = "1";' + declsOf(source('src/options/pages/review/ee-host.js'), ['EE_CLASS'])});
    const entry = (name, words) => ({classificationName: name, playedMove: {speech: {personal: words}}});
    c.answer = {positions: [entry('', ''), entry('blunder', 'words about move 1')]};
    const report = () => ({moves: [{color: 'w', klass: 'good'}, {color: 'b', klass: 'best'}]});
    c.a = report(); c.b = report();
    vm.runInContext('applyEeVerdict(a, answer); applyEeProse(b, answer)', c);
    eq('classifier: a move it left out keeps our grade', c.a.moves.map(m => [m.klass, m.commentary]), [['blunder', 'words about move 1'], ['best', undefined]]);
    eq('coach: ...and gets no words about another move', [c.b.moves.map(m => [m.commentary, m.classAlt]), c.b.prose.got], [[['words about move 1', 'blunder'], [undefined, undefined]], 1]);
}

// ---- Analyse all: what stays of the games before the last, and one line about the kept ones at the end
(async () => {
    const batch = async (names, {store = {}, stopAt = 0} = {}) => {
        const said = [], kept = [];
        const c = reviewWorld(['myNames', 'keepGame', 'showKept', 'batchRow', 'noteRunEnd', 'onRun', 'stoppedNote', 'offerExport'], {
            cfg: {rv_keep: true, rv_me: 'me', ...store}, vars: `var running = false, cancel = false, ccrInFlight = false, report = null, batchReports = null, is4pcGame = false, games = [];`,
            $: () => null, note() {}, progress() {}, beginRun() {}, endRun() {}, endRetry() {}, renderReport() {}, renderBatch() {}, gameText: () => 'pgn', addCoachProse: async () => {}, startRig: async () => ({opts: {}}), disposeRig() {},
            MephistoReviewStore: {mySide: (t, [me]) => (t.White === me ? 'w' : null), keep: async (r) => { if (store.full) throw new Error('disk full'); kept.push(r.positions.length); }},
            practice: {refresh: (t) => said.push(t), failed: (e) => said.push(e.message)},
            runReview: async (g) => { if (c.games.indexOf(g) + 1 === stopAt) { c.cancel = true; throw new Error('stopped'); }
                return {game: {tags: g.tags, result: '*', comment: 'long'}, moves: [1], accuracy: {}, book: {}, phases: {}, positions: [1, 2], opts: {}, strength: {}}; }});
        c.games = names.map(n => ({tags: {White: n, Black: 'x'}}));
        await vm.runInContext('onRun(true)', c);
        return {said, kept, rows: c.batchReports.map(r => Object.keys(r).filter(k => ['positions', 'strength', 'pgnText'].includes(k))), last: c.batchReports.at(-1) === c.report};
    };
    const all = await batch(['me', 'me', 'me']);
    eq('batch: only the last report keeps its positions, and every game was kept with them', [all.rows, all.last, all.kept], [[[], [], ['positions', 'strength', 'pgnText']], true, [2, 2, 2]]);
    eq('batch: the kept games are read once, at the end', all.said, ['']);
    eq('batch: one unknown side is named, several are counted', [(await batch(['me', 'you'])).said, (await batch(['she', 'you', 'me'])).said],
        [['Not kept: your usernames do not tell which side of you - x was yours. '], ['2 games not kept: your usernames do not tell which side was yours. ']]);
    eq('batch: a full disk is said, and stays said', (await batch(['me', 'me'], {store: {full: true}})).said, ['disk full']);
    eq('batch: a Stop in the last game still leaves a whole report, and the kept games are read', await batch(['me', 'me', 'me'], {stopAt: 3}).then(r => [r.rows.length, r.rows[1], r.said]), [2, ['positions', 'strength', 'pgnText'], ['']]);
    eq('batch: with keeping off nothing is read', (await batch(['me', 'me'], {store: {rv_keep: false}})).said, []);
})().catch(e => ok('Analyse all and the kept games: ' + e.stack, false));
