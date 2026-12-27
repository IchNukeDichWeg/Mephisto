// The panel's scripts, in load order. The worker puts them into a page when the panel is first opened there (needPanel):
// they are 60% of the code, and most chess tabs never open one. popup.html loads the same files for the toolbar popup.
// parts.js and chess-utils.js are in the manifest instead: board-overlay.js draws with them for the toolbar popup too.
// One quoted path per entry: the updater reads this list as text out of a downloaded archive.
const PANEL_FILES = [
    'src/scripts/panel-board.js',
    'src/ui/controls.js',
    'src/scripts/bot-games.js',
    'src/scripts/native-client.js',
    'src/popup/humanize-core.js',
    'src/popup/humanize-model.js',
    'src/popup/playstyle.js',
    'src/popup/bot-tricks.js',
    'src/popup/player-book.js',
    'src/popup/opponent-prep.js',
    'src/popup/session-stats.js',
    'src/popup/end-game.js',
    'src/popup/offscreen-client.js',
    'src/popup/user-arrows.js',
    'src/popup/maia-client.js',
    'src/popup/notices.js',
    'src/popup/speed-advice.js',
    'src/popup/four-player.js',
    'src/popup/arrow-draw.js',
    'src/popup/second-opinion.js',
    'src/popup/position-check.js',
    'src/popup/hotkeys.js',
    'src/popup/game-grades.js',
    'src/popup/screen-follow.js',
    'src/popup/human-play.js',
    'src/popup/move-reason.js',
    'src/popup/premove.js',
    'src/popup/popup.js',
];
