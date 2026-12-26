// Bot Tricks, the panel half: the row on chess.com's Play Computer page, the game list (the library in
// src/scripts/bot-games.js plus a pasted PGN), the pick and the request to the page. Split out of
// popup.js, which calls this with its `popup` object (the panel state it reads, live) and takes what
// it returns.
self.MephistoParts.botTricks = function (popup) {

const {i18n, pgn_san_tokens, IS_CONTENT_SCRIPT, resolve_click_tab, set_idle_reason, our_side} = popup;

// Bot-game tricks, panel half; the library is src/scripts/bot-games.js (shared with the settings page).
const BOT_GAMES = (typeof self !== 'undefined' && self.MephistoBotGames) || [];

function bot_result(winner) {
    return winner === 'white' ? '1-0' : winner === 'black' ? '0-1' : '\u00bd-\u00bd';
}

// A pasted game, replayed from the start: every move must be legal. Returns the reason on failure
// ("nothing happened" is the failure people report).
function bot_pgn_line(pgn) {
    const text = String(pgn || '').trim();
    if (!text) return {error: i18n('panel.bot.pgn_empty', 'Paste a game into Settings first.')};
    const moves = pgn_san_tokens(text);
    if (!moves.length) return {error: i18n('panel.bot.pgn_unreadable', 'No moves found in that PGN.')};
    const check = new Chess();
    // chess.js's canonical SAN for the page's game.move() ("e8=Q", "Qhe1")
    const played = [];
    for (const san of moves) {
        let m = null;
        try { m = check.move(san); } catch (e) { /* illegal: refused below */ }
        if (!m) return {error: i18n('panel.bot.pgn_illegal', 'Illegal move in that PGN: {m}.', {m: san})};
        played.push(m.san);
    }
    // A game that does not end itself (resignation, agreement) is played out and ended with a draw claim,
    // as the built-in classical game is; the bot never gets a turn.
    const mated = check.isCheckmate();
    const ends = check.isGameOver();
    return {id: 'pgn', name: i18n('panel.bot.pgn_name', 'Your pasted game'),
            // a draw belongs to neither colour, so it plays from either side
            winner: mated ? (check.turn() === 'w' ? 'black' : 'white') : null,
            endWith: ends ? null : 'draw', moves: played};
}

let bot_custom = null;   // {text, line}: the pasted game as last read
function bot_game_choices() {
    const out = BOT_GAMES.slice();
    // the poll asks every second, and replaying a pasted game of 80 plies takes 2.4 ms: kept while the text is the same
    const text = popup.config.bot_trick_pgn;
    if (bot_custom?.text !== text) bot_custom = {text, line: bot_pgn_line(text)};
    if (!bot_custom.line.error) out.push(bot_custom.line);
    return out;
}

// Auto picks a line that WINS FOR US (a wrong-colour answer from the page retries with its colour).
function bot_pick(id, side) {
    const all = bot_game_choices();
    if (id && id !== 'auto') return all.find(g => g.id === id) || null;
    // a drawn line wins nothing, so Auto skips it (an explicit pick still plays it)
    const fits = all.filter(g => g.winner === side);
    const pool = fits.length ? fits : all;
    // random among the fits, so a run of bots doesn't leave the same four-move mate in every archive
    return pool[Math.floor(Math.random() * pool.length)] || null;
}

// The toolbar popup's location is its extension page: read the bound tab's address instead (refreshed by
// sync_bot_row). The worker's page check stays the trust boundary.
let bot_tab_url = '';
function on_computer_play_page() {
    try {
        const at = IS_CONTENT_SCRIPT ? location : new URL(bot_tab_url);
        return /(^|\.)chess\.com$/.test(at.hostname)
            && /^\/play\/computer(\/|$)/.test(at.pathname);
    } catch (e) { return false; }
}

// The longest labels are clipped in the narrow select: the tooltip carries the whole one.
function bot_select_title(sel) {
    sel.title = sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : '';
}

// Fill the dropdown and show or hide the row; rebuilds only when the list or selection changed
// (rebuild_bot_row clears the signature on a language switch: the labels are written in code).
let bot_row_signature = null;
function sync_bot_row() {
    const row = popup.PANEL_ROOT.getElementById('qs_bot_row');
    if (!row) return;
    if (!IS_CONTENT_SCRIPT && popup.MY_TAB_ID) {
        try {
            chrome.tabs.get(popup.MY_TAB_ID, (t) => {
                void chrome.runtime.lastError;              // tab closed: no address, no row
                const url = t?.url || '';
                if (url !== bot_tab_url) { bot_tab_url = url; sync_bot_row(); }
            });
        } catch (e) { /* no tabs API here: the row stays hidden */ }
    }
    const show = on_computer_play_page() && String(popup.config.bot_tricks) === 'true';
    row.hidden = !show;
    if (!show) return;
    const sel = popup.PANEL_ROOT.getElementById('qs_bot_game');
    if (!sel) return;
    const games = bot_game_choices();
    const want = popup.config.bot_trick_game || 'auto';
    const sig = want + '|' + games.length + '|' + popup.config.bot_trick_pgn;
    if (sig === bot_row_signature) return;
    bot_row_signature = sig;
    sel.innerHTML = '';
    // an empty list means the library script was never injected (updated without a reload): say so
    sel.appendChild(new Option(games.length
        ? i18n('panel.bot.auto', 'Auto (fits your colour)')
        : i18n('panel.bot.no_library', 'No games loaded - reload the extension'), 'auto'));
    for (const g of games) {
        // the move count says how long it takes; the result, because a drawn line doesn't win
        const n = Math.ceil(g.moves.length / 2);
        const name = self.MephistoBotGameLabel ? self.MephistoBotGameLabel(g, i18n) : g.name;
        sel.appendChild(new Option(i18n('panel.bot.opt', '{name} - {n} moves ({res})', {name, n, res: bot_result(g.winner)}), g.id));
    }
    sel.value = games.some(g => g.id === want) ? want : 'auto';
    bot_select_title(sel);
    const play = popup.PANEL_ROOT.getElementById('qs_bot_play');
    if (play) play.disabled = !games.length;   // Draw needs no game
}

// Rebuild the dropdown even when nothing in it changed: a language switch rewrites its labels.
function rebuild_bot_row() {
    bot_row_signature = null;
    bot_custom = null;   // the pasted game's name is translated too
    sync_bot_row();
}

// One press. `retried` = the colour the page reported, for one re-pick of a mismatched Auto pick.
function run_bot_trick(what, retried) {
    const row = popup.PANEL_ROOT.getElementById('qs_bot_row');
    const btn = popup.PANEL_ROOT.getElementById(what === 'draw' ? 'qs_bot_draw' : 'qs_bot_play');
    const send = (req) => {
        if (btn) btn.disabled = true;
        resolve_click_tab().then(tabId => chrome.runtime.sendMessage({botExploit: req, tabId}, (r) => {
            if (btn) btn.disabled = false;
            if (!chrome.runtime.lastError && r && !r.ok && r.why === 'wrong-colour' && r.side && !retried
                && (popup.config.bot_trick_game || 'auto') === 'auto') {
                run_bot_trick(what, r.side);
                return;
            }
            set_idle_reason(bot_trick_message(what, r));
        }));
    };
    if (what === 'draw') { send({what: 'draw'}); return; }

    const game = bot_pick(popup.config.bot_trick_game || 'auto', retried || our_side());
    if (!game) {
        // only a chosen PGN that stopped parsing gets here: say which
        const custom = bot_pgn_line(popup.config.bot_trick_pgn);
        set_idle_reason(custom.error || i18n('panel.bot.no_game', 'No game to play - choose one first.'));
        return;
    }
    if (row) row.dataset.playing = game.id;
    send({what: 'mate', moves: game.moves, winner: game.winner, endWith: game.endWith || null,
          delay: Math.max(0, Math.min(5000, Number.isFinite(Number(popup.config.bot_trick_delay)) ? Number(popup.config.bot_trick_delay) : 500))});
}

// Every failure is named; the default covers chess.com changing the board object, with the raw reason.
function bot_trick_message(what, r) {
    if (chrome.runtime.lastError || !r) return i18n('panel.bot.gone', 'Could not reach the page.');
    if (r.ok) {
        if (r.did === 'draw') return i18n('panel.bot.drawn', 'The bot accepted a draw it was never offered.');
        return r.seconds > 3
            ? i18n('panel.bot.playing_long', 'Playing {n} moves - about {s}s.', {n: Math.ceil(r.moves / 2), s: r.seconds})
            : i18n('panel.bot.playing', 'Playing {n} moves.', {n: Math.ceil(r.moves / 2)});
    }
    switch (r.why) {
        case 'not-computer-page':
            return i18n('panel.bot.wrong_page', 'Bot tricks only work on the Play Computer page.');
        case 'not-enabled':
            return i18n('panel.bot.off', 'Turn Bot Tricks on in Settings first.');
        case 'no-board':
            return i18n('panel.bot.no_board', 'No bot game on this page yet - start one.');
        case 'not-move-1':
            return i18n('panel.bot.not_start', 'Only from the starting position - start a new bot game.');
        case 'wrong-colour':
            // two whole sentences: colour words slotted into a template read badly in inflecting languages
            return r.side === 'white'
                ? i18n('panel.bot.wrong_colour_white', 'That game is a win for Black, and you are playing White.')
                : i18n('panel.bot.wrong_colour_black', 'That game is a win for White, and you are playing Black.');
        case 'no-side':
            return i18n('panel.bot.no_side', 'Could not tell which colour you are playing.');
        default:
            return i18n('panel.bot.refused', 'The page refused it ({why}) - chess.com may have closed this.',
                {why: String(r.why || '?')});
    }
}

return {on_computer_play_page, bot_select_title, sync_bot_row, rebuild_bot_row, run_bot_trick};
};
