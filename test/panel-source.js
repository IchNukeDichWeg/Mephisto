// The panel's source as one text: popup.js and the src/popup/ files it is split into, in the order the
// manifest loads them. Checks and oracles slice declarations out of it by name, so a function keeps its
// tests when it moves from one panel file to another.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function panelFiles(root = ROOT) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    return manifest.content_scripts[0].js.filter(p => p.startsWith('src/popup/'));
}

function panelSource(root = ROOT) {
    return panelFiles(root).map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
}

module.exports = {panelFiles, panelSource};
