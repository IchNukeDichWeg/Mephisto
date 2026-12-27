// Mephisto UI translation: a plain script, so the options page, the service worker and the panel share
// ONE language list and lookup. NOT chrome.i18n, which follows the browser's locale with no runtime
// override. One flat JSON per language in locales/, English the fallback for every key.
(function (root) {
'use strict';

// `name` is each language IN THAT LANGUAGE
const LANGUAGES = [
    {code: 'en', name: 'English'},
    {code: 'de', name: 'Deutsch'},
    {code: 'es', name: 'Español'},
    {code: 'fr', name: 'Français'},
    {code: 'pt', name: 'Português'},
    {code: 'it', name: 'Italiano'},
    {code: 'nl', name: 'Nederlands'},
    {code: 'pl', name: 'Polski'},
    {code: 'tr', name: 'Türkçe'},
    {code: 'ru', name: 'Русский'},
    {code: 'zh', name: '中文'},
    {code: 'hi', name: 'हिन्दी'},
    {code: 'ja', name: '日本語'},
    {code: 'ko', name: '한국어'},
];
const DEFAULT_LANG = 'en';
const LANG_CODES = LANGUAGES.map(l => l.code);

// The first of the browser's preferred languages (`navigator.languages`) that ships: 'de-CH' -> 'de'.
// zh-TW gets the one Chinese that ships, which its reader follows more easily than English.
function pickLanguage(langs) {
    for (const l of langs || []) {
        const code = String(l).toLowerCase().split(/[-_]/)[0];
        if (LANG_CODES.includes(code)) return code;
    }
    return DEFAULT_LANG;
}

let strings = {};          // the active locale
let fallback = {};         // English, always
let current = DEFAULT_LANG;

// {name} placeholders, so a translator is not stuck with English word order
function format(text, vars) {
    if (!vars) return text;
    return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

function t(key, dflt, vars) {
    return format(strings[key] ?? fallback[key] ?? dflt ?? key, vars);
}

// A live decimal written the way the locale's own text writes it (de.json '0,5 s', fr '1,6x'), so a
// '65.1%' never sits under a heading whose tooltip says '0,5'. Keyed on the UI language, not Intl,
// which follows the browser's locale. Chess evals (+0.44) keep the point: they are notation, written
// so on German and French chess sites too.
const DECIMAL_COMMA = new Set(['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'ru', 'tr']);
function num(x, digits = 0) {
    const s = Number(x).toFixed(digits);
    return DECIMAL_COMMA.has(current) ? s.replace('.', ',') : s;
}

// A count of positions, games or nodes per second, grouped the Swiss way wherever one is shown: 3456789 is 3'456'789.
// Never the bare toLocaleString, which follows the browser's locale.
function count(n) {
    return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'");
}

// a byte count with the UI language's unit (ru МБ, fr Mo)
function bytes(b) {
    return b >= 1e9 ? t('unit.gb', '{n} GB', {n: num(b / 1e9, 2)})
         : b >= 1e6 ? t('unit.mb', '{n} MB', {n: num(b / 1e6, 1)})
         : t('unit.kb', '{n} KB', {n: Math.max(1, Math.round(b / 1e3))});
}

// apply()'s lookup: null when NEITHER table holds the key, so the markup keeps its English (t() would
// write the raw key over every label)
function lookup(key) {
    return strings[key] ?? fallback[key] ?? null;
}

function setStrings(lang, obj) {
    current = LANG_CODES.includes(lang) ? lang : DEFAULT_LANG;
    strings = obj || {};
    if (current === DEFAULT_LANG) fallback = strings;
}

function setFallback(obj) { fallback = obj || {}; }

// Extension-origin contexts only: web_accessible_resources is deliberately empty (a reachable extension
// URL is a detectable extension), so the panel asks the worker.
async function fetchLocale(lang) {
    if (!LANG_CODES.includes(lang)) return null; // also the path-traversal guard: `lang` is a setting
    const url = (root.chrome?.runtime?.getURL)
        ? chrome.runtime.getURL(`src/i18n/locales/${lang}.json`)
        : `locales/${lang}.json`;
    const res = await fetch(url);
    return res.ok ? res.json() : null;
}

// The parsed tables, kept so that each file is read once per context. A failed read is not kept.
const tables = new Map();   // lang -> Promise of its table, or of null
function localeTable(lang) {
    if (!tables.has(lang)) {
        tables.set(lang, fetchLocale(lang).catch(() => null).then((table) => {
            if (!table) tables.delete(lang);
            return table;
        }));
    }
    return tables.get(lang);
}

// The last language asked for wins, however long each file takes; an earlier call ends with it.
let newest = null;
function use(lang) {
    const run = (async () => {
        const [en, obj] = await Promise.all([localeTable(DEFAULT_LANG), localeTable(lang)]);
        if (newest !== run) return newest;
        // nothing loaded (an update swapped the files mid-fetch): keep what is active
        if (!obj && !en) return strings;
        setFallback(en || obj);
        setStrings(obj ? lang : DEFAULT_LANG, obj || en);
        return strings;
    })();
    return newest = run;
}

// data-i18n replaces the FIRST TEXT NODE, not textContent, which would delete an icon or a live value
// beside it; -ph, -tip, -title, -aria (aria-label, the name of an icon-only control) set attributes; -html the innerHTML.
function apply(scope) {
    const el = scope || root.document;
    if (!el || !el.querySelectorAll) return;
    for (const node of el.querySelectorAll('[data-i18n]')) {
        const text = lookup(node.dataset.i18n);
        if (text == null) continue;
        const first = [...node.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
        if (first) first.textContent = text;
        else if (!node.firstElementChild) node.textContent = text;
    }
    for (const [sel, key, attr] of [['data-i18n-ph', 'i18nPh', 'placeholder'], ['data-i18n-tip', 'i18nTip', 'data-tooltip'], ['data-i18n-title', 'i18nTitle', 'title'], ['data-i18n-aria', 'i18nAria', 'aria-label']]) {
        for (const node of el.querySelectorAll(`[${sel}]`)) {
            const text = lookup(node.dataset[key]);
            if (text != null) node.setAttribute(attr, text);
        }
    }
    // a paragraph with <b> and <a> woven through is one string; it comes only from our bundled locales
    for (const node of el.querySelectorAll('[data-i18n-html]')) {
        const text = lookup(node.dataset.i18nHtml);
        if (text != null) node.innerHTML = text;
    }
}

// ERROR CODES for failures the USER started, shown in front of the message ("MPH-U02: ..."). STABLE,
// AND NEVER REUSED: a retired code leaves a gap, so old reports keep their meaning. Letter = area: U
// update, P puzzles, S settings import, B book, T tablebase, E engines, N model download, R review,
// V screen reading. Codes crossing a channel as plain text take no {placeholders}.
// Windows has no native-host installer script, so the setup text depends on the OS.
const ON_WINDOWS = (() => {
    try { const n = root.navigator; return /^win/i.test(n?.userAgentData?.platform || n?.platform || ''); }
    catch { return false; }
})();

const ERRORS = Object.freeze(Object.fromEntries([
    ['MPH-U01', 'err.U01', 'That folder has no manifest.json. Pick the folder you loaded in chrome://extensions (Load unpacked).'],
    ['MPH-U02', 'err.U02', 'That isn\'t Mephisto\'s folder. Pick the folder you loaded in chrome://extensions (Load unpacked).'],
    ['MPH-U03', 'err.U03', 'Automatic updates are switched off. Turn them on in Settings first.'],
    ['MPH-U04', 'err.U04', 'Chrome is no longer holding the download permission. Switch automatic updates off and on again to ask for it.'],
    ['MPH-U05', 'err.U05', 'Mephisto\'s folder is not set, or Chrome no longer lets it write there. Press Choose Extension Folder and allow access.'],
    ['MPH-U06', 'err.U06', 'Could not reach GitHub. Check your internet connection and try again.'],
    ['MPH-U07', 'err.U07', 'This release has no update archive. Download the full zip from the Releases page instead.'],
    ['MPH-U08', 'err.U08', 'The download failed (HTTP {status}). Try again in a minute.'],
    ['MPH-U09', 'err.U09', 'That download is the full archive, not the small update one. Download the full zip by hand instead.'],
    ['MPH-U10', 'err.U10', 'The downloaded update is damaged. Try again; if it keeps failing, install the full zip.'],
    ['MPH-U11', 'err.U11', 'The downloaded archive does not match the release it was published as. Try again later, or install the full zip.'],
    ['MPH-U12', 'err.U12', 'There is nothing to roll back to.'],
    ['MPH-U13', 'err.U13', 'The backup is incomplete, so nothing was restored.'],
    ['MPH-U14', 'err.U14', 'There is no interrupted update to finish.'],
    ['MPH-U15', 'err.U15', 'The staged update is incomplete. Press Install Update to download it again.'],
    ['MPH-U16', 'err.U16', 'This release was built for different engine files than this install has, and an update cannot bring them. Download the full zip from the Releases page and install it by hand.'],
    ['MPH-U18', 'err.U18', 'Writing the extension folder stopped part-way, so it now holds parts of two versions. Press Finish Interrupted Update or Roll Back below, whichever is shown, to bring it back to one.'],
    ['MPH-U19', 'err.U19', 'That folder holds a copy of Mephisto, but not the one Chrome is running. Pick the folder chrome://extensions shows for Mephisto.'],

    ['MPH-P01', 'err.P01', 'That is the compressed file. Decompress it first (unzstd lichess_db_puzzle.csv.zst), then pick the .csv.'],
    ['MPH-P02', 'err.P02', 'The puzzle import failed. What was already imported is kept; run it again to continue.'],
    ['MPH-P03', 'err.P03', 'No puzzles were recognised in that file. Pick lichess_db_puzzle.csv or a Chess.com puzzle CSV.'],
    ['MPH-P04', 'err.P04', 'Could not read the puzzle database. Reload this page; if it keeps happening, press Remove and import again.'],

    ['MPH-S01', 'err.S01', 'That file is not valid JSON. Pick a file made with Export Settings.'],
    ['MPH-S02', 'err.S02', 'That does not look like a Mephisto settings file. Pick a file made with Export Settings.'],
    ['MPH-S03', 'err.S03', 'The value of "{key}" is not valid, so nothing was imported. Export the settings again from a working install.'],
    ['MPH-S04', 'err.S04', 'The settings could not be saved, usually because the disk is full. Free some space and make the change again, or the old value comes back.'],
    ['MPH-S05', 'err.S05', 'Your saved settings could not be read, so you may be seeing defaults, and changes are not saved. Nothing that was stored has changed. Reload the page to try again.'],

    ['MPH-B01', 'err.B01', 'That is not a usable Polyglot book. Pick a .bin file in the Polyglot format.'],

    ['MPH-T01', 'err.T01', 'That folder holds no Syzygy tablebase files (.rtbw). Pick the folder that contains them.'],
    ['MPH-T02', 'err.T02', 'Access to the tablebase folder has lapsed. Press Re-allow.'],
    ['MPH-T03', 'err.T03', 'Writing to that folder was not allowed. Press Download tables again and allow it.'],
    ['MPH-T04', 'err.T04', 'Downloading needs permission to reach tablebase.lichess.ovh. Press Download tables again and allow it.'],
    ['MPH-T05', 'err.T05', 'Could not read the file list from the tablebase server. Check your internet connection and try again.'],
    ['MPH-T06', 'err.T06', 'Out of space in that folder, so the download stopped. Free some room or choose a smaller set.'],
    ['MPH-T07', 'err.T07', 'The tablebase folder cannot be used ({detail}). Choose the folder again.'],
    ['MPH-T08', 'err.T08', 'The tablebase server has not answered for some time, so the download ended early. Check your internet connection and press Download tables again: the tables already there are kept.'],

    ['MPH-E01', ON_WINDOWS ? 'err.E01_win' : 'err.E01', ON_WINDOWS
        ? 'The native engine host is not installed or not running. Set it up once with the README\'s Windows steps, then reload this page.'
        : 'The native engine host is not installed or not running. Run the native-host installer once (see the README), then reload this page.'],
    ['MPH-E02', 'panel.msg.remote_unreachable', 'Remote Engine: nothing is answering on localhost:9090. Start remote-engine.py, or pick another engine.'],
    ['MPH-E03', 'err.E03', 'Something other than remote-engine.py is answering on localhost:9090. Stop it, or start remote-engine.py there.'],
    ['MPH-E04', 'panel.msg.engine_keeps_crashing', 'Engine keeps crashing - pick a different engine in Settings.'],
    ['MPH-E05', 'panel.msg.engine_error', 'Engine error - {detail}'],
    ['MPH-E06', 'err.E06', 'The online engine could not answer. Check your internet connection, or pick another engine in Settings.'],
    ['MPH-E07', 'panel.tetrarch_setup', 'Tetrarch is not installed yet - see the README section "Four-player chess" for macOS, Linux and Windows setup'],
    ['MPH-E08', 'err.E08', 'The native Fairy-Stockfish cannot analyse {variant}: its host has no board for that variant. Pick the built-in Fairy-Stockfish in Settings for it.'],
    ['MPH-E09', 'err.E09', '{program} did not answer within {seconds} seconds, so the request was dropped. Check its window for errors, or restart it.'],
    ['MPH-E10', 'err.E10', 'Chrome would not let Mephisto click in this tab ({detail}), so the move was not played. Another extension\'s frame on the page or a browser policy usually causes this. Play the move yourself, or try with other extensions switched off.'],

    ['MPH-N01', 'err.N01', 'Could not download a model file this build does not include. Check your internet connection and try again.'],
    ['MPH-N02', 'err.N02', 'The model download was cut short or came out the wrong size. Try again.'],
    ['MPH-N03', 'err.N03', 'The downloaded model failed its integrity check and was discarded. Try again; if it keeps failing, report the code (a git checkout carries every model and needs no download).'],
    ['MPH-N04', 'err.N04', 'This build does not include that model and cannot fetch it. Update Mephisto, or use a git checkout, which carries every model.'],

    ['MPH-R01', 'err.R01', 'The chess.com review needs a chess.com tab. Open chess.com in this browser and log in, then try again.'],
    ['MPH-R02', 'err.R02', 'chess.com rejected the request (1008). Sign in to chess.com in this browser, then try again.'],
    ['MPH-R03', 'err.R03', 'Could not get an answer from chess.com. Try again; if it repeats, use Copy error & open ticket.'],
    ['MPH-R04', 'err.R04', 'Could not run in the chess.com tab. Reload that tab and try again.'],
    ['MPH-R05', 'err.R05', 'lichess is rate-limiting this. Wait a minute and try again.'],
    ['MPH-R06', 'err.R06', 'lichess did not accept the token. Make a new one in Settings > Beyond the engine > Lichess API token, with the study:write scope ticked.'],
    ['MPH-R07', 'err.R07', 'The token has no study:write scope. Make a new token with study:write ("Create, update, delete studies and broadcasts") ticked and paste it in Settings > Beyond the engine.'],
    ['MPH-R08', 'err.R08', 'lichess found no study with that id that this token can write to. Check the URL, and that the study is yours or you are a contributor.'],
    ['MPH-R09', 'err.R09', 'lichess refused the game ({detail}). Check the PGN and try again later.'],
    ['MPH-R10', 'err.R10', 'Could not reach lichess. Check your internet connection and try again.'],
    ['MPH-R11', 'err.R11', 'Paste the URL of one of your lichess studies first (lichess.org/study/...).'],
    ['MPH-R12', 'err.R12', 'Adding to a study needs a Lichess API token with the study:write scope. Make one at lichess.org/account/oauth/token/create and paste it in Settings > Beyond the engine > Lichess API token.'],
    ['MPH-R13', 'err.R13', 'Could not check chess.com for the engine update ({detail}). Try again later.'],

    ['MPH-V01', 'err.V01', 'No board found on the screen. Drag a box around the board.'],
    ['MPH-V02', 'panel.fen.capture_failed', 'Capture failed ({detail})'],
    ['MPH-V03', 'panel.fen.follow_failed', 'Stopped following (the capture failed)'],
    ['MPH-V04', 'err.V04', 'Reading the board failed ({detail}). Drag a box around the board.'],
].map(([code, key, en]) => [code, Object.freeze({code, key, en})])));

const ERROR_CODE_RE = /\bMPH-[A-Z]\d{2}\b/;

// an unknown code is returned bare, so a typo shows up rather than nothing
function errText(code, vars) {
    const e = ERRORS[code];
    return e ? `${code}: ${t(e.key, e.en, vars)}` : String(code);
}

// A throwable carrying its code; `detail` (a file name, an HTTP status) is for the log only.
function fail(code, vars, detail) {
    const e = ERRORS[code];
    const err = new Error(e ? `${code}: ${format(e.en, vars)}` + (detail ? ` [${detail}]` : '') : String(code));
    err.code = code;
    err.vars = vars || null;
    err.detail = detail || '';
    return err;
}

// a failure of unknown origin: the coded line when it carries a registered code, else its message
function errMsg(e) {
    if (e?.code && ERRORS[e.code]) return errText(e.code, e.vars || undefined);
    const raw = String(e?.message || e || '');
    const m = ERROR_CODE_RE.exec(raw);
    if (m && ERRORS[m[0]]) return errText(m[0]);
    return raw;
}

// the setup step for this OS, as a phrase to follow a dash ("... - <step>")
function nativeSetup() {
    return ON_WINDOWS ? t('native.setup_win', 'set it up once with the README\'s Windows steps')
        : t('native.setup', 'run the native-host installer once (see the README)');
}
function nativeUpdate() {
    return ON_WINDOWS ? t('native.update_win', 'update it with the README\'s Windows steps')
        : t('native.update', 're-run the native-host installer');
}

// A node count for a search readout: 950 nodes, 91k, 1.2M, 245M, 1.0B, at most three digits before
// the unit so the width stays steady (raw thousands read "1234568k" after a long search). The unit
// words are per locale (Mio./Mrd. in German) and so is the decimal mark.
const NODE_UNITS = [[1e9, 'ui.nodes_b', '{n}B nodes'], [1e6, 'ui.nodes_m', '{n}M nodes'], [1e3, 'ui.nodes_k', '{n}k nodes']];
function nodes(count) {
    const n = Math.max(0, Math.round(Number(count) || 0));
    // 0.9995 of a unit already prints as 1.0 of it, so 999,960 is 1.0M, never 1000k
    const unit = NODE_UNITS.find(([size]) => n >= size * 0.9995);
    if (!unit) return t('ui.nodes', '{n} nodes', {n});
    const x = n / unit[0];
    return t(unit[1], unit[2], {n: num(x, x < 9.95 ? 1 : 0)});
}

// An Analysis Limit in the words of its unit: plies, milliseconds or nodes; null is No Limit.
function searchLimit(mode, value) {
    if (value == null) return t('set.no_limit', 'No Limit');
    if (mode === 'depth') return t('set.limit_depth_at', 'Depth {n}', {n: value});
    return mode === 'time' ? `${value / 1000}s` : nodes(value);
}

root.MephistoI18n = {
    LANGUAGES, LANG_CODES, DEFAULT_LANG, pickLanguage,
    t, apply, use, setStrings, setFallback, fetchLocale, localeTable, format, num, count, bytes,
    ERRORS, errText, errMsg, fail, nativeSetup, nativeUpdate, nodes, searchLimit,
    get lang() { return current; },
};

})(typeof self !== 'undefined' ? self : this);
