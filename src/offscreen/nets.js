// ONE SESSION PER NET FILE. Every model of this document (Maia, Elite Leela, the board reader) is loaded
// here, so the premove and Humanize clients share the played engine's Maia instead of building it again
// (Maia-3 is 92 MB a session). The last user to let go frees it.
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
import '/src/offscreen/ort-env.js';
import { fetchModel } from '/src/offscreen/model-fetch.js';

const nets = new Map();   // path -> {session (a promise), users, last (the newest run), notes (while it loads)}

// `note` hears the download's progress, also when another user started it.
export async function useNet(dir, file, note) {
    const path = `${dir}/${file}`;
    let net = nets.get(path);
    if (!net) {
        const notes = new Set();
        const session = fetchModel(dir, file, m => { for (const f of notes) f(m); })
            .then(buf => ort.InferenceSession.create(new Uint8Array(buf)));
        net = {session, users: 0, last: session, notes};
        nets.set(path, net);
        // a failed load is not kept, so the next user tries again
        session.then(() => console.log(`[Mephisto] ${file} loaded`), () => nets.delete(path)).finally(() => { net.notes = null; });
    }
    net.users++;
    if (note) net.notes?.add(note);
    const session = await net.session;
    let held = true;
    return {
        inputNames: session.inputNames, outputNames: session.outputNames,
        // one run at a time: a session takes no second one while it works
        run(feeds) {
            const out = net.last.then(() => session.run(feeds));
            net.last = out.catch(() => {});
            return out;
        },
        release() {
            if (!held) return;
            held = false;
            if (--net.users) return;
            nets.delete(path);
            net.last.then(() => session.release()).catch(() => {});
        },
    };
}
