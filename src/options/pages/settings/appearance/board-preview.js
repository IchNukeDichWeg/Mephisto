// A corner of a board with the settings of this page on it: [square x, y from the top left, piece].
const PIECES = [[3, 0, 'bK'], [0, 1, 'bR'], [2, 1, 'bN'], [1, 2, 'wN'], [3, 2, 'wP'], [0, 3, 'wQ'], [2, 3, 'wK']];
const ARROWS = [['arrow_color_line1', 1, 2, 3, 1], ['arrow_color_line2', 0, 3, 0, 1], ['arrow_color_threat', 2, 1, 3, 3]];

function arrow([key, x0, y0, x1, y1], color) {
    const angle = Math.atan2(y1 - y0, x1 - x0) * 180 / Math.PI, length = Math.hypot(x1 - x0, y1 - y0) - 0.12;
    return `<path data-key="${key}" fill="${color(key)}" transform="translate(${x0 + 0.5} ${y0 + 0.5}) rotate(${angle})"
        d="M.1-.09H${length - 0.36}V-.25L${length} 0 ${length - 0.36} .25V.09H.1Z"/>`;
}

// look: {pieces, board, coordinates, opacity (%), color(key) -> #rrggbb}
export function paintPreview(svg, look) {
    const [set, ext] = look.pieces.split('.');
    const board = `/res/chessboards/previews/${look.board.replace('_', '')}.png`;
    const image = (x, y, size, href) => `<image x="${x}" y="${y}" width="${size}" height="${size}" href="${href}"/>`;
    const label = (x, y, text) => `<text x="${x}" y="${y}" font-size=".26" fill="#000" fill-opacity=".65">${text}</text>`;
    svg.innerHTML = [[0, 0], [2, 0], [0, 2], [2, 2]].map(([x, y]) => image(x, y, 2, board)).join('')
        + (look.coordinates ? [0, 1, 2, 3].map(i => label(0.04, i + 0.24, 4 - i) + label(i + 0.8, 3.94, 'abcd'[i])).join('') : '')
        + PIECES.map(([x, y, id]) => image(x, y, 1, `/res/chesspieces/${set}/${id}.${ext}`)).join('')
        + `<g opacity="${look.opacity / 100}">${ARROWS.map(a => arrow(a, look.color)).join('')}</g>`;
}
