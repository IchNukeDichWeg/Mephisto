// A small engine of its own in the offscreen document, beside the panel's main one: loaded with the first
// question, asked one question at a time, freed on dispose. `client_id()` is `<tab>:<name>`, read at each load:
// the worker sends the engine's words back to the tab that number names.
self.MephistoParts.offscreenClient = function (client_id) {

const LOAD_SILENCE_MS = 60000;   // without a word, not in total: a net can be a 92 MB download
// A failed load is not tried again for this long. The panel asks with every engine frame, and an offline or
// blocked download fails in milliseconds.
const RETRY_MS = 30000;
const SILENT = 'the engine stopped answering';

let id = null;
let loading = null;       // the load of this client's engine; null when there is none
let failed_at = 0;
let end_wait = null;      // ends the wait in flight: a disposed engine never answers it

function post(message) {
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: id, ...message}); }
    catch (e) { /* the extension was reloaded under this page */ }
}

// Until `last(message)` is true. Throws on an error of the engine, after `ms` without an answer and on dispose.
function wait(last, ms) {
    return new Promise((resolve, reject) => {
        const end = (settle, value) => {
            clearTimeout(timer);
            end_wait = null;
            chrome.runtime.onMessage.removeListener(hear);
            settle(value);
        };
        const arm = () => setTimeout(() => end(reject, new Error(SILENT)), ms);
        const hear = (m) => {
            if (!m || !m.fromOffscreen || m.clientId !== id) return;
            if (m.kind === 'error') end(reject, new Error(m.error));
            else if (last(m)) end(resolve);
            else if (/mephisto-download/.test(m.line || '')) { clearTimeout(timer); timer = arm(); }
        };
        let timer = arm();
        end_wait = () => end(reject, new Error('disposed'));
        chrome.runtime.onMessage.addListener(hear);
    });
}

// `init` names the engine; `options` are the UCI lines it gets once. An engine that is up is not loaded again.
function load(init, options = []) {
    if (loading) return loading;
    if (Date.now() - failed_at < RETRY_MS) return Promise.reject(Object.assign(new Error('engine load failed, retrying later'), {failed_at}));
    id = client_id();
    const mine = loading = (async () => {
        const made = await chrome.runtime.sendMessage({ensureOffscreen: true});
        if (loading !== mine) throw new Error('disposed');   // or it loads a net for no panel
        if (made?.error) throw new Error(made.error);
        const ready = wait(m => m.kind === 'ready', LOAD_SILENCE_MS);
        post({cmd: 'init', ...init});
        await ready;
        for (const line of options) post({cmd: 'uci', line});
    })();
    mine.catch(() => { if (loading === mine) { loading = null; failed_at = Date.now(); } });
    return mine;
}

// One question to a loaded engine; `on_line` gets what it says up to its bestmove. An engine that failed or
// fell silent is freed, and the next question loads it again.
async function ask(lines, on_line, ms) {
    const answered = wait(m => { if (m.kind === 'line') on_line(m.line); return /^bestmove\b/.test(m.line || ''); }, ms);
    for (const line of lines) post({cmd: 'uci', line});
    try { await answered; }
    catch (e) {
        if (e.message !== 'disposed') {
            dispose();
            if (e.message !== SILENT) failed_at = Date.now();
        }
        throw e;
    }
}

function dispose() {
    failed_at = 0;   // also when ask() freed the engine already: the next panel does not wait for this one's crash
    if (!id) return;
    end_wait?.();
    post({cmd: 'dispose'});
    id = loading = null;
}

return {load, ask, dispose};
};
