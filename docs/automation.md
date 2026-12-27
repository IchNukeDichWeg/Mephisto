# Automated play in detail

The full detail behind the [Automated play](../README.md#automated-play) section of the README.

- **Moves** - who makes the move, one at a time: **Autoplay** plays the engine's move, **Help Mode** draws the arrows on
  the site's board instead, **Manual Mode** plays on your key, and **Hand & Brain** names the piece and leaves the move
  to you. The panel keeps its own toggles and hotkeys for these; switching one on switches the others off.
- **Premove** (safe) - certifies a reply to the opponent's *predicted* move by finding the same move at depth 13, depth
  14 and the latest depth. A match fires instantly and anything else searches normally, so a wrong guess costs nothing.
  Forced moves and true recaptures queue as a real site premove.
- **Pondering** - searches the opponent's top 5 replies at full threads during their think. Off, their turn is capped at
  two threads (premove certification needs depth 14).
- **Play Book Moves** - the opening from the Explorer, weighted-random among replies with 20+ games and within 40cp of
  best. **Your own opening book** - load a Polyglot `.bin` to play from that instead.
- **Player book** - an opening book built from a real person's public games and *played*, weighted by how often they
  played each move. Use your own username for your repertoire or anyone else's to borrow theirs (`lichess:name` or
  `chesscom:name`).
- **Opponent prep** - what *this* opponent has played in the position, from their recent public games. The extension's
  worker makes the lookup, so your game tab never carries a request about the person you are playing.
- **Endgame tablebase** (off by default) - at 7 pieces or fewer the position is solved, so it outranks engine and book.
  Point it at your own Syzygy files and it answers off disk, also offline. Positions with 5 pieces or fewer are still
  sent to lichess when it can be reached, because Syzygy files hold no mate distance, and so are bigger ones your files
  hold without DTZ. **Download tables** fetches them from lichess into that folder: **3-4-5 men (0.9 GB), 6 men (149 GB)
  or both**, as **WDL, DTZ or both** (WDL says won/drawn/lost; DTZ converts a win and is most of the size, and
  DTZ only works beside the WDL files). The browser reads the folder up to 5 men; 6 and 7 men need the **Host Path** and a
  [native host](../README.md#full-power-native-engines-optional). A stopped download resumes. The lichess lookup is the fallback.
- **Tablebase Display** - **Both** (default) draws the tablebase move as an amber arrow beside the engine's lines and
  prints both readings (`Score: 2.31 at depth 24 / Tablebase: winning, DTZ 27`). **Tablebase only** and **Engine only**
  show one. Display only: the tablebase move is proved and the engine's is not, so it is always the move played.
- **Refute your mistakes** - when a move of yours grades an inaccuracy or worse, the line that punishes it is drawn on the
  board.
- **Time Trouble Mode** - below a threshold you set, the search is capped and the simulated delay drops to the floor a
  click needs. At ten seconds it is the cursor travel that loses games, not the depth.
- **Auto Resign** / **Auto Draw Offer** - end a game that is over. The score has to stay below your resign threshold
  (or within a fifth of a pawn, for a draw) for three of *your* turns running; it presses the site's own button, once
  per game.
- **Grind Mode** / **Accept Rematch** - with Autoplay on, Grind Mode starts the next game when one ends, after the Grind
  Delay, and Accept Rematch takes the opponent's rematch offer after a one-to-three-second pause (lichess only so far;
  your own offer is never touched). With both on, a rematch offered before the delay runs out wins. Closing the panel stops both.
  Grind Mode can also stop by itself: after a number of games in a row, after a number of games a day, or when nobody has
  touched the mouse or keyboard for some minutes. All three are off (0) until you set them, and they hold a rematch too.
- **Complexity Clock** - thinks longer when the top two lines are within 15cp (1.6x) and shorter when one move is 250cp
  clear (0.6x). **Human Move Times** draws the think from a log-normal shape instead of a flat band: most moves are
  quick, a few take several times the median, none takes zero.
- **Fighter playstyle** - for a game you cannot afford to draw. A move that draws on the spot (threefold, fifty-move,
  stalemate, insufficient material) is passed over for the best move that does not, if it costs at most 30
  centipawns.
- **Session Stats** - games, moves, the average delay each move really waited, and your accuracy across the session.
- **Manual Mode** thinks indefinitely and plays only on your key. **Background Play** (off) defers moves that come due
  while the tab is hidden. With it off, an analysis on an in-browser engine pauses after ten seconds in a hidden tab
  and goes on when you come back, so positions passed meanwhile get no evaluation. After five minutes in a hidden tab
  with Autoplay off too, the engine's memory is freed; it loads again, with a new hash, when you come back.
- **Analysis Limit** ends a search no move waits for. With none set, an in-browser engine stops after 30 seconds on a
  position you only look at, and a native engine after 8. Manual Mode and Ponder go on. The slider goes up to No Limit;
  in the panel it stands where Search Time is, while the panel only analyses.
