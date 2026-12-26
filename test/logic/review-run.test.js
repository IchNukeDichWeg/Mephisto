// Logic checks: what a review run does with a game (Game Review), the page's own functions run on real games.
// Run alone with: node test/logic/review-run.test.js
const {vm, ok, eq, chessWorld, declsOf, reviewSource} = require('./harness');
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
const REPLAY = ['RV_FAIRY_ONLY', 'variantLabel', 'threeCheckCounts', 'buildPositions', 'tryMove', 'fillThinkTime', 'incrementFromTimeControl'];
const GRADE = ['LOSS_CAP', 'assemble', 'countClasses'];

// ---- the PGN's own evaluations stand in for the search of a normal review, not for chess.com's classifier
(async () => {
    const run = async (forClassifier) => {
        const c = reviewWorld([...REPLAY, ...GRADE, 'runReview'], {
            cfg: {rv_pgn_evals: true}, vars: 'var cancel = false;', note() {}, strengthKind: () => null, strengthPass: async () => null,
            lookupOpening: async () => ({name: null, plies: 0})});
        c.asked = 0;
        c.engine = {analyse: async () => { c.asked++; return {lines: [{cp: 20, mate: null, pv: ['a2a3']}], depth: 10}; }};
        const game = c.MephistoReviewCore.parsePgn('1. e4 { [%eval 0.2] } e5 { [%eval 0.2] } 2. Nf3 { [%eval 0.2] } Nc6 { [%eval 0.2] } *')[0];
        c.game = game; c.classifier = forClassifier;
        const built = await vm.runInContext('runReview(game, {opts: {variant: "chess", multipv: 2}, engine, engines: [engine], forClassifier: classifier}, () => {})', c);
        return {asked: c.asked, lines: built.positions.map(p => p.lines[0].pv.length)};
    };
    eq('carried evaluations: a normal review searches only what the PGN does not answer', (await run(false)).asked, 1);
    eq('carried evaluations: the classifier\'s run searches every position, so each one has a line', await run(true), {asked: 5, lines: [1, 1, 1, 1, 1]});
})();

// ---- a chess.com report exports the PGN with the clocks it came with, as an engine report does
{
    const c = reviewWorld(['CCR_CLASS', 'ccrLines', 'tryMove', 'buildCcrReport', 'countClasses', 'reportPgn'], {vars: 'var report = null;'});
    c.pgn = '1. e4 {[%clk 0:02:59]} e5 {[%clk 0:02:58]} 2. Nf3 {[%clk 0:02:50]} *';
    vm.runInContext('report = buildCcrReport({moves: [{classification: 1, cp: 30}, {classification: 1, cp: 25}, {classification: 1, cp: 28}]}, pgn)', c);
    eq('a chess.com report: Copy PGN keeps the clocks', vm.runInContext('reportPgn()', c).match(/%clk [\d:]+/g), ['%clk 0:02:59', '%clk 0:02:58', '%clk 0:02:50']);
}
