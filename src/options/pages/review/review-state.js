// Game Review's settings with their defaults, its sample game and its state. A classic script, so these are globals
// that every file of the page reads and writes, and they outlive a route change, which the page's DOM does not.
const REVIEW_NORMAL = reviewEngines(navigator.hardwareConcurrency).normal;

const CFG_DEFAULTS = {
    rv_engine: 'stockfish-18-nnue',
    rv_limit_kind: 'depth',
    // one number per kind, so a switch never reads 16 plies as 16 ms
    rv_limit_depth: 16,      // plies
    rv_limit_time: 500,      // ms
    rv_multipv: 3,
    // these three ARE the CPU use control's Normal level (cpuLevels in review.js), so a fresh page
    // names a level instead of reading Custom; the threads are split one per engine
    rv_threads: REVIEW_NORMAL,
    rv_workers: REVIEW_NORMAL,
    rv_hash: 256,
    rv_human: '',
    rv_maia_band: '1500',
    rv_maia3_elo: 1500,
    rv_book: true,
    rv_pgn_evals: false,     // take the PGN's own evaluations, and search only what they leave open
    rv_human_report: false,
    rv_strength: false,      // the maximum-likelihood rating estimate; a pass per rating band
    rv_explain: false,       // chess.com's coach prose over OUR review -- their words, our numbers
    rv_keep: true,           // keep the player's own reviewed games on this computer, to practise their mistakes
    rv_me: '',               // the player's names on the sites: whose moves those are

    rv_mode: 'own',          // which of the three reviews the page shows: own | local | online
    rv_ee_tier: 'card',      // chess.com classifier search budget: card | fast | standard | deep | max
    rv_variant: 'chess',     // the game type: chess | chess960 | variant | 4pc
    rv_variant_which: 'crazyhouse',   // which Fairy variant, when rv_variant is 'variant'
};

// A famous short game: it finishes in seconds even on the small net. No %clk, so the clock-based
// parts of the report stay empty for it.
const SAMPLE_PGN = `[Event "Immortal Game"]
[Site "London"]
[Date "1851.06.21"]
[White "Anderssen"]
[Black "Kieseritzky"]
[Result "1-0"]

1. e4 e5 2. f4 exf4 3. Bc4 Qh4+ 4. Kf1 b5 5. Bxb5 Nf6 6. Nf3 Qh6 7. d3 Nh5
8. Nh4 Qg5 9. Nf5 c6 10. g4 Nf6 11. Rg1 cxb5 12. h4 Qg6 13. h5 Qg5 14. Qf3 Ng8
15. Bxf4 Qf6 16. Nc3 Bc5 17. Nd5 Qxb2 18. Bd6 Bxg1 19. e5 Qxa1+ 20. Ke2 Na6
21. Nxg7+ Kd8 22. Qf6+ Nxf6 23. Be7# 1-0`;

// The state itself
let games = [];         // every game in the pasted PGN
let report = null;      // the finished review, or null
let running = false;
let cancel = false;
let board = null;
let cursor = 0;         // which ply the board is showing (0 = start position)
let flipped = false;
let nativeAvailable = null; // engine id -> true / false / null (no answer in time, asked again on the next visit)
let batchReports = null;    // every game's report, when a batch was run
// The engines searching, so closing the tab can shut them down: the worker frees only a PANEL's
// engine on tab close, and Stop must reach every worker of the pool, not just engines[0].
let activeEngines = [];
