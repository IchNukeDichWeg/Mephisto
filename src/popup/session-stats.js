// Session Stats: today's games, moves, think time and accuracy, kept in the settings store with the local
// day so a reload does not reset them. Split out of popup.js, which calls this with its `popup` object
// (the panel state it reads, live) and takes what it returns.
self.MephistoParts.sessionStats = function (popup) {

const {our_side, live_stats, fmt_num, i18n} = popup;

// SESSION STATS: games, moves and real think time, to check the pacing settings against. Kept in
// chrome.storage.local with its local DAY so a reload does not reset it; a new day starts a new count.
const SESSION_KEY = 'session_totals';
// Every tab's panel counts into the same totals: each write re-reads the store first, and open games
// are a list keyed by game. Simplification: the re-read is not a lock, so two writes within the cache's
// propagation delay (milliseconds) can lose one; a real merge needs a counter per tab.
const SESSION_OPEN_MAX = 16;   // games in progress remembered by id; older ones are folded (still counted)

// The local day: toISOString() is UTC and would roll over at 01:00 or 02:00 here.
function session_day() {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function session_fresh() {
    return {day: session_day(), games: 0, moves: 0, think_ms: 0, acc: [], open: []};
}

// The game a move belongs to: its page plus its start position (on lichess every game is its own page
// and panel). lichess appends /white or /black to the same game's URL, so that is dropped.
function session_game_id() {
    let page = '';
    try { page = location.host + location.pathname.replace(/\/(white|black)\/?$/, ''); } catch (e) { /* no page */ }
    return `${page}|${popup.eval_history_game || ''}`;
}

function session_fold(g) {
    if (!g) return;
    session.games++;
    if (Number.isFinite(g.acc)) session.acc.push(g.acc);
}

let session = session_fresh();
let session_my_game = null;   // the game THIS panel last moved in: the one a ply-count drop ends

// Called once the config store is loaded: a read before that would start a second count for the day.
function session_restore() {
    try {
        const rec = JSON.parse(MephistoConfig.get(SESSION_KEY) || 'null');
        if (rec?.day === session_day() && Array.isArray(rec.acc)) {
            // `cur` is the one-slot shape written before the list (the game in progress, or null)
            const open = Array.isArray(rec.open) ? rec.open : (rec.cur ? [rec.cur] : []);
            session = {day: rec.day, games: rec.games | 0, moves: rec.moves | 0,
                       think_ms: rec.think_ms | 0, acc: rec.acc.filter(Number.isFinite),
                       open: open.filter(g => g && typeof g.id === 'string')
                                 .map(g => ({id: g.id, acc: Number.isFinite(g.acc) ? g.acc : null}))};
        }
    } catch (e) { /* unreadable totals are simply today's first move */ }
}

// Every counted event writes through here, so a panel open across midnight starts the new day.
function session_save() {
    if (session.day !== session_day()) session = session_fresh();
    try { MephistoConfig.set(SESSION_KEY, JSON.stringify(session)); } catch (e) { /* not worth a throw */ }
}

// `think_ms`: the pacing modes' explicit delay, else the configured think: what the move waited.
function session_note_move(think_ms) {
    if (!Number.isFinite(think_ms)) return;
    session_restore();   // what the other tabs have counted since (see SESSION_KEY)
    if (session.day !== session_day()) session = session_fresh();
    session.moves++;
    session.think_ms += Math.max(0, think_ms);
    // newest game last; past the cap the oldest are folded (still counted)
    const id = session_game_id();
    const was = session.open.find(g => g.id === id);
    const acc = session_live_accuracy();
    session.open = session.open.filter(g => g.id !== id);
    session.open.push({id, acc: Number.isFinite(acc) ? acc : (was?.acc ?? null)});
    while (session.open.length > SESSION_OPEN_MAX) session_fold(session.open.shift());
    session_my_game = id;
    session_save();
}

// A game ended (the ply count dropped back to the start): its accuracy is folded in once here. `side`
// is the side we played in THAT game: by now our_side() describes the new one (a rematch, a Grind hop).
function session_note_game(history, gameKey, side = our_side()) {
    session_restore();
    if (session.day !== session_day()) session = session_fresh();
    // Only a game that was open ends: stepping back through a finished game is a run of such drops,
    // and each counted the game again.
    const mine = session_game_id();
    if (!session.open.some(g => g.id === session_my_game || g.id === mine)) return;
    session.games++;
    try {
        const acc = live_stats(history, gameKey)[side]?.accuracy;
        if (Number.isFinite(acc)) session.acc.push(acc);
    } catch (e) { /* an ungradeable game still counts as a game */ }
    // only this panel's game (another tab's is still being played); the page id covers a reload mid-game
    session.open = session.open.filter(g => g.id !== session_my_game && g.id !== mine);
    session_save();
}

// The live game is averaged in too (not stored), or a session on one long game showed no accuracy;
// session_note_game folds it for real when it ends.
function session_live_accuracy() {
    try {
        // no "already folded" check: every normal game shares a start FEN; the history is cleared at the fold
        const acc = live_stats(popup.eval_history)[our_side()]?.accuracy;
        return Number.isFinite(acc) ? acc : null;
    } catch (e) { return null; }
}

function session_stats_label() {
    if (!popup.config.session_stats) return '';
    session_restore();   // the line shows every tab's moves, not only this one's
    // the restore only takes a record from today: a panel open across midnight kept yesterday's totals
    // on show until its first move of the new day
    if (session.day !== session_day()) session = session_fresh();
    if (!session.moves) return '';
    const avg = fmt_num(session.think_ms / session.moves / 1000, 1);
    // open games count, read live on this page and as last stored elsewhere; with none open, live alone
    const here = session_game_id();
    const live = session_live_accuracy();
    const openAcc = session.open.map(g => (g.id === here && live != null) ? live : g.acc);
    if (!session.open.length) openAcc.push(live);
    const all = session.acc.concat(openAcc.filter(Number.isFinite));
    const games = session.games + session.open.length;
    const acc = all.length ? Math.round(all.reduce((a, b) => a + b, 0) / all.length) : null;
    // two strings, not joined fragments: a language may want a different order
    return i18n('panel.msg.session', 'Session: games {games} · moves {moves} · {avg}s avg',
                {games, moves: session.moves, avg})
        + (acc != null ? i18n('panel.msg.session_acc', ' · {n}% accuracy', {n: acc}) : '');
}

return {session_restore, session_note_move, session_note_game, session_stats_label};
};
