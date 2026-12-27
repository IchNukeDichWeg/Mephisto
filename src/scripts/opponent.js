// The opponent on the page: their name and rating off the player box, the notice that they are streaming, and the blur
// over their name. A page script: it shares one scope with content-script.js.

// Blur the opponent's name and avatar on the PAGE (opt-in; the one feature that adds a <style> to the
// page). These selectors are guesses about the site's markup that nothing else corroborates, so
// applyHideOpponent counts its matches for the diagnostics. Only the TOP box, the opponent's (oppBox
// swaps it on a flipped board).
const HIDE_OPP_SELECTORS = [
    // chess.com -- the top player box across its layouts: name, tagline name, avatar
    '#board-layout-player-top .user-username-component', '#board-layout-player-top .cc-user-username-component',
    '#board-layout-player-top [data-test-element="user-tagline-username"]', '#board-layout-player-top .user-tagline-username',
    '#board-layout-player-top .player-avatar', '#board-layout-player-top .user-avatar-component',
    '.player-top .user-username-component', '.player-top .cc-user-username-component',
    '.player-top .player-avatar', '.player-top .user-avatar-component',
    '.board-layout-top .cc-user-username-component', '.board-layout-top .user-avatar-component',
    '#board-layout-top .user-username-component',
    // lichess -- the top player row beside the board
    '.ruser-top a', '.ruser-top .name',
].join(', ');

// Is the opponent streaming? Their name off the top player box; the lookup is a worker-side call.
const OPP_NAME_SELECTORS = [
    // chess.com: the top player box, across the layouts it ships; HIDE_OPP_SELECTORS blurs each of them
    '.player-top .user-username-component', '#board-layout-top .user-username-component', '.board-layout-top .cc-user-username-component',
    '#board-layout-player-top .user-username-component',
    // lichess: the top player row beside the board
    '.ruser-top .user-link name', '.ruser-top .user-link', '.ruser-top .name',
];
const oppBox = (sel) => boardFlippedFromSide() ? sel.replace(/-top\b/g, '-bottom') : sel;
function opponentUsername() {
    for (const sel of OPP_NAME_SELECTORS) {
        const el = document.querySelector(oppBox(sel));
        const raw = (el?.textContent || '').trim();
        // "GM Hikaru (3210)" -> "Hikaru"
        const name = raw.replace(/\s*\(\d+\)\s*$/, '').replace(/^(GM|IM|FM|WGM|WIM|WFM|CM|NM|WCM|WNM|LM|BOT)\s+/i, '').trim();
        if (/^[\w.-]{2,30}$/.test(name)) return name;
    }
    return null;
}
// The opponent's rating, for Maia-2's "use opponent's rating", read only while that engine is selected.
// lichess markup checked on lichess TV; chess.com unverified (the panel's number box is the fallback).
const OPP_RATING_SELECTORS = [
    '.ruser-top rating',
    '#board-layout-player-top [data-cy="user-tagline-rating"]', '.board-layout-top [data-cy="user-tagline-rating"]',
    '#board-layout-player-top .user-tagline-rating', '.player-top .user-tagline-rating',
];
function opponentRating() {
    for (const sel of OPP_RATING_SELECTORS) {
        const m = /(\d{3,4})/.exec(document.querySelector(oppBox(sel))?.textContent || '');
        if (m && +m[1] >= 100 && +m[1] <= 3500) return +m[1];
    }
    return null;
}
let streamerAsked = null;   // one lookup per opponent, not per scrape
// A failed lookup un-latches but waits before asking again, so a rate limit is not prolonged.
// Same two minutes as the panel's LOOKUP_RETRY_MS.
const STREAMER_RETRY_MS = 2 * 60 * 1000;
let streamerFailed = null;  // {name, at}: the last lookup that failed
function maybeCheckStreamer() {
    if (!config.streamer_alert) return;
    const name = opponentUsername();
    if (!name || name === streamerAsked) return;
    if (streamerFailed?.name === name && Date.now() - streamerFailed.at < STREAMER_RETRY_MS) return;
    streamerAsked = name;
    const unlatch = () => {
        if (streamerAsked === name) streamerAsked = null;
        streamerFailed = {name, at: Date.now()};
    };
    try {
        chrome.runtime.sendMessage({streamerLookup: {site, username: name}}, (res) => {
            void chrome.runtime.lastError;
            if (!res || res.error) { unlatch(); return; }
            if (streamerFailed?.name === name) streamerFailed = null;
            if (!res.live) return;
            bgLog('opponent is streaming');   // no name: the trace ring goes into public bug reports
            sendToPanel({streamerNotice: true, username: name, channel: res.channel || null});
        });
    } catch (e) { unlatch(); /* worker asleep; the next push asks again */ }
}

let hideOppMatched = null;   // last match count, for the diagnostics; null = never applied

let hideOppStyle = null;      // by reference: an id on a node in the page is a name the page can look up
// A finished or reloaded lichess game has no .ruser-top row, only the meta panel that lists both
// players by colour, so the opponent's colour row is added there.
function hideOppSelector() {
    let sel = oppBox(HIDE_OPP_SELECTORS);
    if (site === 'lichess') {
        const me = playerColor() || getOrientation();   // no clocks on a finished game: the board's own side
        if (me === 'white' || me === 'black')
            sel += `, .game__meta__players .player.${me === 'white' ? 'black' : 'white'} .user-link`;
    }
    return sel;
}
function applyHideOpponent(on) {
    if (!on) { hideOppStyle?.remove(); hideOppStyle = null; hideOppMatched = null; return; }
    const sel = hideOppSelector();
    if (!hideOppStyle?.isConnected) {
        const st = document.createElement('style');
        hideOppStyle = st;
        (document.head || document.documentElement).appendChild(st);
    }
    // blur rather than hide: the layout stays intact, so the page looks normal
    const css = `${sel} { filter: blur(6px) !important; }`;
    if (hideOppStyle.textContent !== css) hideOppStyle.textContent = css;
    // A stylesheet matching nothing looks like one that works, so count and say so once. Re-counted on
    // every config push and new position: these boxes render after the board.
    let n = 0;
    try { n = document.querySelectorAll(sel).length; } catch (e) { n = -1; }
    if (n !== hideOppMatched) {
        hideOppMatched = n;
        bgLog('hide opponent', {matched: n, site});
        if (n === 0) {
            console.warn('Mephisto: Hide Opponent Name matched nothing on this page - the site has ' +
                         'most likely renamed the classes it used to use.');
        }
    }
}
