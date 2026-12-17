// A SANDBOXED page: chess.com's explanation engine is an Emscripten build whose glue calls eval(), which
// an MV3 extension page may not. No chrome.* APIs, opaque origin: the parent hands it the bytes.
let worker = null;

function boot(jsText, wasmBytes, reply, hashSuffix) {
    const wasmUrl = URL.createObjectURL(new Blob([wasmBytes], {type: 'application/wasm'}));
    const jsUrl = URL.createObjectURL(new Blob([jsText], {type: 'text/javascript'}));
    // both engines read their wasm from location.hash; Stockfish splits on a comma and reads a mode
    // from the second field, so ee-host sends `#<wasm>,` (`,worker` never answers `uci`)
    worker = new Worker(jsUrl + '#' + wasmUrl + (hashSuffix || ''));
    worker.onerror = (e) => reply({type: 'error', error: String(e.message || e), detail: {msg: e.message || null, file: e.filename || null, line: e.lineno || null}});
    worker.onmessage = (e) => reply({type: 'line', line: typeof e.data === 'string' ? e.data : JSON.stringify(e.data)});
    reply({type: 'booted'});
}

window.addEventListener('message', (ev) => {
    const msg = ev.data || {};
    const reply = (m) => ev.source.postMessage({...m, id: msg.id}, '*');
    try {
        if (msg.cmd === 'boot') return boot(msg.js, msg.wasm, reply, msg.hashSuffix);
        // a UCI line, or an API call object for the worker glue ({call: 'CEE_LoadCharmModel', args})
        if (msg.cmd === 'send') { worker.postMessage(msg.line); return; }
        if (msg.cmd === 'quit') { worker?.terminate(); worker = null; return; }
    } catch (e) { reply({type: 'error', error: String(e)}); }
});
