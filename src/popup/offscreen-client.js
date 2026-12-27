// The engines of the offscreen document (offscreen.js has the protocol). An engine lives as long as its port: the
// page closes it with disconnect(), the browser with the page.

// Opens one, when the worker says that the document stands (ensureOffscreen). `hear` gets what it says.
self.MephistoParts.openEngine = function (name, init, hear) {
    const port = chrome.runtime.connect({name: `mephisto-engine:${name}`});
    port.onMessage.addListener(hear);
    port.postMessage({init});
    return port;
};

// A small engine of its own beside the panel's main one: loaded with the first question, asked one question at a
// time, freed on dispose and after `idle_ms` without a question. `name()` is read at each load.
self.MephistoParts.offscreenClient = function (name, idle_ms = 5 * 60000) {

const LOAD_SILENCE_MS = 60000;   // without a word, not in total: a net can be a 92 MB download
// A failed load is not tried again for this long. The panel asks with every engine frame, and an offline or
// blocked download fails in milliseconds.
const RETRY_MS = 30000;
const SILENT = 'the engine stopped answering';

let port = null;
let loading = null;       // the load of this client's engine; null when there is none
let failed_at = 0;
let waiting = null;       // the wait in flight: {hear, end}
let idle_timer = null;

function rest_later() {
    clearTimeout(idle_timer);
    idle_timer = setTimeout(() => { if (waiting) rest_later(); else free(); }, idle_ms);
}

function hear(m) {
    if (waiting) waiting.hear(m);
    else if (m.kind === 'error') free();   // it died between two questions
}

// Sends `lines` and waits until `last(message)` is true. Throws on an error of the engine, after `ms` without an
// answer, on dispose and on a dead port.
function wait(last, ms, lines = []) {
    return new Promise((resolve, reject) => {
        const end = (settle, value) => {
            clearTimeout(timer);
            waiting = null;
            settle(value);
        };
        const arm = () => setTimeout(() => end(reject, new Error(SILENT)), ms);
        let timer = arm();
        waiting = {
            end: (why) => end(reject, new Error(why)),
            hear: (m) => {
                if (m.kind === 'error') end(reject, new Error(m.error));
                else if (last(m)) end(resolve);
                else if (/mephisto-download/.test(m.line || '')) { clearTimeout(timer); timer = arm(); }
            },
        };
        for (const line of lines) port?.postMessage({uci: line});
    });
}

// Before each question. `init` names the engine; `options` are the UCI lines it gets once. An engine that is up is
// not loaded again.
function load(init, options = []) {
    rest_later();
    if (loading) return loading;
    if (Date.now() - failed_at < RETRY_MS) return Promise.reject(Object.assign(new Error('engine load failed, retrying later'), {failed_at}));
    const mine = loading = (async () => {
        const made = await chrome.runtime.sendMessage({ensureOffscreen: true});
        if (loading !== mine) throw new Error('disposed');   // or it loads a net for no panel
        if (made?.error) throw new Error(made.error);
        port = self.MephistoParts.openEngine(name(), init, hear);
        // the engine document died: without this every later question would go to the dead port
        port.onDisconnect.addListener(() => hear({kind: 'error', error: 'the engine document is gone'}));
        await wait(m => m.kind === 'ready', LOAD_SILENCE_MS);
        for (const line of options) port.postMessage({uci: line});
    })();
    mine.catch(() => { if (loading === mine) { free(); failed_at = Date.now(); } });
    return mine;
}

// One question to a loaded engine; `on_line` gets what it says up to its bestmove. An engine that failed or
// fell silent is freed, and the next question loads it again.
async function ask(lines, on_line, ms) {
    try { await wait(m => { if (m.kind === 'line') on_line(m.line); return /^bestmove\b/.test(m.line || ''); }, ms, lines); }
    catch (e) {
        if (e.message !== 'disposed') {
            dispose();
            if (e.message !== SILENT) failed_at = Date.now();
        }
        throw e;
    }
}

function free() {
    clearTimeout(idle_timer);
    port?.disconnect();
    port = loading = null;
}

function dispose() {
    failed_at = 0;   // also when ask() freed the engine already: the next panel does not wait for this one's crash
    waiting?.end('disposed');
    free();
}

return {load, ask, dispose};
};
