// How a page talks to a native engine's host: the panel, the engines of Analysis and Game Review, and the
// four-player review. The port goes to the worker, which owns the host process and starts a new one at the
// next message when the last one has died.
self.MephistoNative = (() => {
'use strict';

const CONFIGURE_MS = 60000;   // chosen, not measured: a new host loads its engine first
const STOP_MS = 30000;

// `errors` makes what a request is rejected with, in the page's own words:
//   gone(why, answered)  the host did not start (never installed, as a rule), or went away after it had `answered`
//   closed()             the worker closed the port
//   refused(frame)       the host's own {error}
//   silent(ms)           no answer in the time the request was given
function client(name, errors) {
    let port = null, seq = 0, search = 0;     // `search`: the newest analyse. The worker renumbers, so every client may count from 1
    const pending = new Map();                // id -> {resolve, reject, onInfo, timer}
    let answered = false, bare = false, configuring = null;

    function take(id) {
        const p = pending.get(id);
        clearTimeout(p?.timer);   // left running, it kept the answer in memory for up to an hour
        pending.delete(id);
        return p;
    }
    const fail_all = (make) => { for (const id of [...pending.keys()]) take(id).reject(make()); };

    function open() {
        if (port) return port;
        port = chrome.runtime.connect({name});
        port.onMessage.addListener((frame) => {
            if (frame?.fatal) {
                // the host process is gone, the port is not
                const spoke = answered;
                answered = false;
                bare = true;
                return fail_all(() => errors.gone(frame.fatal, spoke));
            }
            answered = true;
            const p = pending.get(frame?.id);
            if (!p) return;
            if (frame.info) return p.onInfo?.(frame.info);   // one depth of a search, not its answer
            take(frame.id);
            if (frame.error) p.reject(errors.refused(frame)); else p.resolve(frame);
        });
        port.onDisconnect.addListener(() => {
            port = null;
            bare = true;
            fail_all(errors.closed);
        });
        return port;
    }

    // Resolves with the host's last frame for this request; `onInfo` hears the ones before it.
    function send(cmd, data, {onInfo, timeoutMs} = {}) {
        const id = ++seq;
        if (cmd === 'analyse') search = id;
        return new Promise((resolve, reject) => {
            const timer = timeoutMs ? setTimeout(() => { if (take(id)) reject(errors.silent(timeoutMs)); }, timeoutMs) : undefined;
            pending.set(id, {resolve, reject, onInfo, timer});
            try { open().postMessage({id, cmd, ...data}); } catch (e) { take(id); reject(e); }
        });
    }

    // What an analyse must wait for, or null. A host started after a death has no Elo cap and no variant, and
    // takes every core, until it is configured; the configure's answer is awaited because a host from before
    // protocol 3 runs its messages on threads.
    function ready(options) {
        if (bare) {
            bare = false;
            configuring = send('configure', {options: options()}, {timeoutMs: CONFIGURE_MS})
                .then(() => { configuring = null; }, (e) => { configuring = null; bare = true; throw e; });
        }
        return configuring;
    }

    // Ends the analyse that is out; it then answers `superseded`, with the lines it has. False from a host
    // that knows no `stop` (before protocol 3): there only a newer analyse ends one.
    function stop() {
        const id = search;
        if (!pending.has(id)) return Promise.resolve(true);
        return send('stop', {search: id}, {timeoutMs: STOP_MS})
            .then(() => true, (e) => !(/unknown cmd/.test(e?.message) && pending.has(id) && search === id));
    }

    // Chrome does not tell the side that disconnects, so what is out ends here: rejected with `why`, or forgotten.
    function close(why) {
        try { port?.disconnect(); } catch (e) { /* already gone */ }
        port = null;
        if (why) fail_all(() => why); else [...pending.keys()].forEach(take);
    }

    return {send, ready, stop, close};
}

// Is the host there? Its ping's frame, false when it is not installed, or null when nothing came in time.
// No engine is started for it.
function ping(name, ms) {
    return new Promise((resolve) => {
        let port;
        const finish = (found) => { clearTimeout(timer); try { port?.disconnect(); } catch (e) { /* already gone */ } resolve(found); };
        const timer = setTimeout(() => finish(null), ms);
        try {
            port = chrome.runtime.connect({name});
            port.onMessage.addListener(frame => finish(!frame.fatal && frame));
            port.onDisconnect.addListener(() => finish(false));
            port.postMessage({id: -1, cmd: 'ping'});
        } catch (e) { finish(false); }
    });
}

return {client, ping};
})();
