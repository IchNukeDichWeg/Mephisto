// The clocks on the page: both players' remaining time, the increment and the base time, sent with every position
// for Clock Mode; a missing or unparsable clock yields null. A page script: it shares one scope with
// content-script.js.

function parseClockText(txt) {
    // "1:23:45(.6)" / "2:41" / "0:45.3" / "45.3" -> seconds
    const m = (txt || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:[.,]\d+)?)$|^(\d+(?:[.,]\d+)?)$/);
    if (!m) return null;
    if (m[4] != null) return parseFloat(m[4].replace(',', '.'));
    const h = m[1] ? parseInt(m[1]) : 0;
    return h * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3].replace(',', '.'));
}

// live games use `.clock-component`; Play Bots reuses `.move-time` as the running clock
const CLOCK_CLASSES = ['clock-component', 'move-time-content', 'move-time-time'];
// chess.com put a build hash on its button classes on 18.12.2026 (see CC_PRIMARY). Were the clock's next,
// Clock Mode, Mirror Time and the flag guard would all stop without a word, so a hashed clock class counts
// too. Only after every exact one failed, and only when the element's whole text is a clock ("2:41", "9.5";
// a bare "10" may be anything) and no other one in that player's box says something else.
function chesscomHashedClock(container) {
    const box = document.querySelector(container);
    if (!box) return null;
    for (const cls of CLOCK_CLASSES) {
        const texts = new Set([...box.querySelectorAll(`[class*="${cls}"]`)].map(el => (el.textContent || '').trim())
            .filter(t => /[:.,]/.test(t) && parseClockText(t) != null));
        if (texts.size) return texts.size === 1 ? [...texts][0] : null;
    }
    return null;
}

function timeControlText() {
    return document.querySelector(site === 'lichess' ? '.game__meta .setup'
        : '.time-control-component, .game-time-control')?.textContent || '';
}

// Copy Diagnostics: a timed game whose clocks cannot be read (a renamed class) looks like an untimed one
// everywhere else, so the page's time control text is named beside it.
function clockStatus() {
    try {
        const c = scrapeClocks();
        return c ? `clocks=${c.mine ?? '?'}/${c.theirs ?? '?'}`
            : `clocks=none (time control text: ${tcBaseSeconds(timeControlText()) != null ? 'yes' : 'no'})`;
    } catch (e) { return 'clocks=threw'; }
}

// the clock beside the board, as text; the exact classes of every box come before any hashed one
function sideClock(side) {
    const text = (sel) => document.querySelector(sel)?.textContent;
    if (site === 'lichess') return text(`.rclock-${side} .time`);
    if (isChesscomVariants()) return text(`.playerbox-${side} .clock-component`) || chesscomHashedClock(`.playerbox-${side}`);
    if (site !== 'chesscom') return null;
    const clockIn = (sel) => {
        const box = document.querySelector(sel);
        return box && CLOCK_CLASSES.map(cls => box.querySelector('.' + cls)).find(Boolean)?.textContent;
    };
    const one = `.board-layout-${side}`, other = `#board-layout-player-${side}`;
    return clockIn(one) || clockIn(other) || text(`.clock-${side}`) || chesscomHashedClock(one) || chesscomHashedClock(other);
}

function scrapeClocks() {
    if (site === 'taketaketake') { // exact server clocks (ms) from the probe, no DOM parsing
        const st = probeQuery();
        if (!st || st.whiteClockMs == null || st.blackClockMs == null) return null;
        const black = (st.myColor === 'black');
        return {
            mine: (black ? st.blackClockMs : st.whiteClockMs) / 1000,
            theirs: (black ? st.whiteClockMs : st.blackClockMs) / 1000,
            increment: st.increment,
        };
    }
    let mineTxt = sideClock('bottom'), theirsTxt = sideClock('top');
    if (boardFlippedFromSide()) [mineTxt, theirsTxt] = [theirsTxt, mineTxt];
    const mine = parseClockText(mineTxt), theirs = parseClockText(theirsTxt);
    if (mine == null && theirs == null) return null;
    const tcText = isChesscomVariants() ? '' : timeControlText();
    // the increment: lichess "3+2" / "½+0 • Rated", chess.com "3 | 2" (a pipe)
    const inc = tcText.match(/[\d½¼¾]+\s*[+|]\s*(\d+)/);   // ¾+N is a real lichess time control
    return {mine, theirs, increment: inc ? parseInt(inc[1]) : null, base: tcBaseSeconds(tcText)};
}

// The base time in seconds, or null: lichess "5+3", "½+0", "1½+1"; chess.com "3 | 2", "10 min",
// "30 sec". Humanize's clock tables key on the clock left as a share of it.
function tcBaseSeconds(text) {
    const t = String(text || '');
    const sec = t.match(/(\d+)\s*sec/i);
    if (sec) return parseInt(sec[1]);
    // a decimal minute count too: lichess writes a 90 s base as "1.5"
    const m = t.match(/(\d+(?:\.\d+)?)?([½¼¾]?)\s*(?:[+|]|min\b)/);
    if (!m || (!m[1] && !m[2])) return null;
    const v = (m[1] ? parseFloat(m[1]) : 0) + ({'½': 0.5, '¼': 0.25, '¾': 0.75}[m[2]] || 0);
    return v > 0 ? Math.round(v * 60) : null;
}
