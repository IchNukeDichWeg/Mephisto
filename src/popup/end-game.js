// Auto Resign and Auto Draw: the score must stay past its line for three of our turns before the panel
// asks the page to resign or offer a draw, once per game per action. Split out of popup.js, which calls
// this with its `popup` object (the panel state it reads, live) and takes what it returns.
self.MephistoParts.endGame = function (popup) {

const {hold_idle_reason, i18n, line_cp_ours, tablebase_category_for_us, game_fullmove, send_to_active_tab} = popup;

// AUTO RESIGN / DRAW: off until asked for, each with a threshold the score must stay past for three of
// OUR turns (one deep line is not a verdict). The panel decides, the content script presses the button.
// Once per game per action: a declined draw is not re-offered every move.
const END_GAME_STREAK = 3;            // consecutive turns of ours past the line
const AUTO_DRAW_MIN_FULLMOVE = 20;    // nobody offers a draw on move six; that is just rude
let resign_refused = false;   // the page would not resign: play the game out, do not try again (a draw may still be offered)
let resign_streak = 0, draw_streak = 0, end_game_sent = '';
// The position the streaks last counted and its verdict: one turn can be searched several times, and
// one bad position searched three times resigned (measured: end_game_action(-950) x3 -> null, null, 'resign').
let end_game_key = '', end_game_last = null;

// A new game: no streaks, nothing sent, and a refusal no longer stands.
function reset_end_game() {
    resign_streak = draw_streak = 0;
    end_game_sent = '';
    end_game_key = '';
    end_game_last = null;
    resign_refused = false;
}

function auto_resign_cp() {
    const n = parseInt(popup.config.auto_resign_cp);
    return Number.isFinite(n) ? Math.max(100, Math.min(3000, n)) : 900;
}

// Level enough for a draw offer: within a fifth of a pawn either way.
const AUTO_DRAW_CP = 20;
function auto_draw_cp() { return AUTO_DRAW_CP; }

// A proved result outranks a search: at seven men a fortress the search scores -900 is a DRAW. The proof
// is a veto, never a trigger (the three-turn streak means no single reading ends a game).
// `proved` is the category from our side (tablebase_category_for_us), or null off the tablebase.
const TB_NOT_LOST = new Set(['win', 'cursed-win', 'draw', 'blessed-loss']);

// Score, move number and proof in, an action or null out, streaks updated. Pure in config and its
// arguments, so the half that ends a game can be run, not reasoned about.
function end_game_action(cp, fullmove, proved) {
    if (!Number.isFinite(cp)) {                 // no score: no evidence, and the count starts again
        resign_streak = draw_streak = 0;
        return null;
    }
    // a mate score is a very negative number, already past any threshold
    if (popup.config.auto_resign && !resign_refused && cp <= -auto_resign_cp() && !TB_NOT_LOST.has(proved)) resign_streak++;
    else resign_streak = 0;
    if (popup.config.auto_draw && Math.abs(cp) <= auto_draw_cp() && fullmove >= AUTO_DRAW_MIN_FULLMOVE
        && proved !== 'win') draw_streak++;
    else draw_streak = 0;
    if (resign_streak >= END_GAME_STREAK) return 'resign';
    if (draw_streak >= END_GAME_STREAK) return 'draw';
    return null;
}

function resign_gave_up(reason) {
    resign_refused = true;
    end_game_sent = ''; end_game_key = ''; end_game_last = null;
    hold_idle_reason(reason === 'no-effect'
        ? i18n('panel.msg.resign_no_effect', 'Auto Resign pressed resign, but the game did not end (a confirm step may still be open), so the game goes on.')
        : i18n('panel.msg.resign_failed', 'Auto Resign could not find the resign button here, so the game goes on.'));
}

// Sends the click once; returns the action so the caller does not play a move into a resigned game.
function maybe_end_game() {
    if (!popup.config.auto_resign && !popup.config.auto_draw) return null;
    if (popup.config.help_mode || popup.config.manual_mode || popup.config.puzzle_mode) return null;
    const line = (popup.last_eval.lines || []).find(l => l && l.move);
    const cp = line ? line_cp_ours(line) : null;
    const proved = (popup.tablebase_data && popup.tablebase_data.fen === popup.last_eval.fen)
        ? tablebase_category_for_us(popup.tablebase_data.category, popup.tablebase_data.fen) : null;
    const key = `${popup.last_eval.fen}|${String(popup.last_pos.moves || '').trim().split(/\s+/).filter(Boolean).length}`;
    if (key === end_game_key) return end_game_last;   // the same turn, searched again: counted already
    end_game_key = key;
    const action = end_game_last = end_game_action(Number.isFinite(cp) ? cp : NaN, game_fullmove(), proved);
    if (!action) return null;
    if (action !== end_game_sent) {
        end_game_sent = action;
        console.log(`Mephisto: ${action === 'resign' ? 'resigning' : 'offering a draw'} -- the score has been past`
                    + ` the line for ${END_GAME_STREAK} of our moves`);
        send_to_active_tab({gameAction: action});
    }
    return action;
}

return {reset_end_game, resign_gave_up, maybe_end_game};
};
