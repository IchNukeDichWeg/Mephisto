// The shared Maia client (`<tab>:hr`, Maia-3 in the offscreen document): how likely each move is for a player of
// a given rating. Human Reply, the Safety Net, Second Opinion and Humanize all ask it; the net is loaded with
// the first question. Split out of popup.js, which calls this with its `popup` object (the panel state it reads,
// live) and takes what it returns.
self.MephistoParts.maiaClient = function (popup) {

const client = self.MephistoParts.offscreenClient(() => popup.ENGINE_CLIENT + ':hr');

function threat_human_elo() {
    return Math.max(600, Math.min(2600, Math.round(Number(popup.config.threat_human_elo) || 1500)));
}

function dispose_threat_human() {
    client.dispose();
    human_known.clear();
    human_asked.clear();
    human_serial = Promise.resolve();   // the next panel's questions do not wait behind this one's
}

// One forward pass: Map(uci -> probability), the likeliest move first; null when no answer came.
async function human_pass(fen, elo) {
    let probs = null;
    const on_line = (line) => {
        const [, said] = /^info string maiaprobs (.+)/.exec(line) || [];
        if (said) probs = new Map([...said.matchAll(/(\S+) (\d+)/g)].map(([, uci, p]) => [uci, p / 10000]));
    };
    try { await client.ask([`position fen ${fen}`, `go probs ${elo}`], on_line, 15000); }
    catch (e) { return null; }
    return probs;
}

const HUMAN_KNOWN_MAX = 64;
const human_known = new Map();   // `${elo}|${fen}` -> an answer
const human_asked = new Map();   // the same key -> a question not answered yet: {answer, wanted: [...]}
let human_serial = Promise.resolve();

function known_human_probs(fen, elo) { return human_known.get(`${elo}|${fen}`) || null; }

// The answer of human_pass for one position at one rating. Questions go out one at a time, since nothing in an
// answer says which question it belongs to, and the same question is asked once: every engine frame asks again.
// `wanted()` is read when the question's turn comes: false when the board has moved on, and it is dropped (null).
function human_probs(fen, elo, wanted) {
    const key = `${elo}|${fen}`;
    if (human_known.has(key)) return Promise.resolve(human_known.get(key));
    const open = human_asked.get(key);
    if (open) { open.wanted.push(wanted); return open.answer; }
    const question = {wanted: [wanted]};
    const due = () => human_asked.get(key) === question && question.wanted.some(w => w());
    question.answer = human_serial.then(async () => {
        if (!due()) return null;
        await client.load({engine: 'maia3'});
        if (!due()) return null;   // the board moved on during the load
        const probs = await human_pass(fen, elo);
        if (probs) {
            if (human_known.size >= HUMAN_KNOWN_MAX) human_known.delete(human_known.keys().next().value);
            human_known.set(key, probs);
        }
        return probs;
    }).finally(() => { if (human_asked.get(key) === question) human_asked.delete(key); });
    human_asked.set(key, question);
    human_serial = question.answer.catch(() => {});
    return question.answer;
}

return {threat_human_elo, dispose_threat_human, human_probs, known_human_probs};
};
