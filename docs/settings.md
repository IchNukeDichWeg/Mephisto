# Settings in detail

The help under a setting is short. This page has the long text for the settings that need one, in the order of the Settings page. The help itself is in all fourteen languages; this page is in English only.

## Basics

<a id="mephisto_communicates_with_a_chess"></a>
### Engine

Which engine evaluates positions. WASM engines run inside this browser; the local ones need their native host installed; Remote Engine needs remote-engine.py (in "src/scripts") running. The two online entries are a real Stockfish on somebody else's server: they need nothing installed, which is the point on a machine that cannot run a strong engine, but THE POSITION LEAVES YOUR MACHINE on every move.

A local engine is both faster and private, so the online entries are a fallback, not an upgrade. chess-api.com follows Search Time or Search Depth (depth 18 at most), stockfish.online only Search Depth (15 at most); both return one line. A game tab that is already open keeps its engine until you close the panel there and open it again.

<a id="four_player_mode"></a>
### Four-player Mode

Which rules the four-player board is played under. Auto-detect reads it from chess.com's own mode label, which is a guess about someone else's markup - set it yourself when that guess is wrong. It changes the rules the search runs under: promotion is the 8th rank in free-for-all and the 11th in Teams. Tetrarch searches both modes.

<a id="cap_the_engine_s_playing"></a>
### Elo

Cap the engine's playing strength to a target Elo (sent as UCI_LimitStrength + UCI_Elo). The valid range follows the engine (SF 19/18: 1320-3190, SF 11: 1350-2850, Fairy: 500-2850, Rodent: 800-2800). A value below the engine's minimum is raised to it; one above its maximum means full strength. 0 = full strength (no cap).

<a id="moves"></a>
### Moves

Who makes the move. Off: analysis only, you play. Autoplay: Mephisto plays the engine's move for you; Premove and what happens after the game need it. Help Mode: the engine's arrows are drawn on the site's board while it keeps thinking, and you play the move.

Manual Mode: the engine keeps thinking until you press the play-move hotkey (Space by default), then plays its best move. "Hand & Brain" Mode: Mephisto names the piece type to move and you pick the move. The panel's switches and hotkeys choose the same thing: turning one on turns the others off.

<a id="play_like_a_human_instant"></a>
### Humanize

Play like a human: instant recaptures and forced moves, quick obvious moves, long thinks in critical positions, and occasionally a second-best move, a mistake, or (rarely) a blunder. What sets the time: Mirror > Clock > Humanize > Search Time (first one enabled sets the duration; recaptures & forced moves always instant). What picks the move: Humanize > engine best.

<a id="clock_pacing"></a>
### Clock Pacing

Paces every move to the game clock read off the page. Clock budget (the panel's Clock Mode): thinking and search get roughly time/30 plus 60% of the increment per move, near-instant when short on time. Mirror opponent (the panel's Mirror Time): spend what the opponent spent on their last move, times your Mirror Ratio (90% by default), with 30% extra haste when behind on the clock; until their spend is known the clock budget stands in.

Both size the search to the wait. Recaptures and forced moves stay instant. Off: the search time and the simulated delays decide.

<a id="mirror_ratio"></a>
### Mirror Ratio (%)

What share of the opponent's own think Mirror Time spends, 50-150%. It was fixed at 90, which pulls a little ahead on the clock every move but still lets a slow opponent set your pace. Above 100 deliberately spends MORE than they do, which is worth it in a long game where the extra think buys more than the seconds cost.

Whatever you set, being BEHIND on the clock still cuts the target by 30%, so a high ratio cannot dig the hole deeper. Only used while Mirror Time is on.

<a id="opening_book"></a>
### Opening Book

Show puts the opening explorer under the analysis lines; Show + play also plays the opening from it; Play silently plays from it without showing it. Show how humans actually played this opening (lichess database): the opening name plus the most-played replies and their win/draw/loss split, in a block under the analysis lines.

It is a read-out only and never changes which move you play. Standard chess only, and it stops once the game leaves book. Play the opening from the database instead of the engine's pick: a WEIGHTED-RANDOM choice among the popular replies, so you don't repeat the same line every game.

A candidate must appear in at least 20 games AND rate within 40cp of the engine's own best, so the variety never costs you a worse move. If the lookup hasn't arrived by the time the move is due, the engine move is played instead. What picks the move: Book > Humanize > engine best. Needs Autoplay.

<a id="with_7_or_fewer_pieces"></a>
### Tablebase

With 7 or fewer pieces left the position is SOLVED, and Mephisto asks a Syzygy tablebase for the perfect move instead of trusting the search. It outranks the engine and the opening book. With a local tablebase configured below, the answer comes off YOUR files: a picked folder answers up to 5 pieces in the browser, the Host Path up to 7 through the native host.

Positions with 5 pieces or fewer are still sent to lichess for the mate distance, and so are bigger ones your files hold without DTZ. Any other position (more pieces than your files cover, or castling still possible) asks lichess's online tablebase.

OFF by default: the online lookup sends the position to a third party, and the tables themselves are hundreds of gigabytes, so they can't be bundled. The lookup never delays a move: if the answer is late, the engine's move is played.

## Engine

<a id="analysis_limit"></a>
### Analysis Limit

What bounds the search when there is no move to play: Autoplay off, Help Mode, Manual Mode, or a ponder on the opponent's turn. Until you set a limit, an engine in the browser stops after 30 seconds on a position you only look at; Manual Mode and a ponder go on until the position changes. The slider's far right is No Limit in every mode.

Depth and Nodes are reproducible (the same search on any machine), Time is not. On a native engine the budget is capped at 60 seconds whatever the unit, so a nodes limit that cannot be reached in a minute ends there.

<a id="use_the_opponent_s_thinking"></a>
### Pondering

Use the opponent's thinking time. ON: keep searching at full threads while it's the opponent's turn, so a deeper reply is ready the moment they move. It covers their top 5 candidate replies, because they will not always play the engine's first choice, and narrows to 1 or 2 on a forced move or a recapture. Together with Premove this gives instant answers.

OFF (default): the opponent's turn is still analysed for premove/threat/help, but capped to 2 threads so idle time isn't a full-core burn (never more than the Threads slider).

## Panel

<a id="panel_detail"></a>
### Panel Detail

How much the panel prints under the moves. Minimal: the evaluation line only. Standard: also the material balance. Full: also the square-control heatmap on the panel board and a line naming the tactic behind the engine's move. Display only, nothing is searched differently. The four switches are under Advanced; any other mix of them shows here as Custom.

<a id="streamer_alert"></a>
### Opponent Streaming Notice

Say so in the panel when the opponent is live-streaming the game right now. Both sites publish this themselves (lichess says whether a player is streaming, chess.com publishes who is live), so nothing here watches a stream. It is only a notice: it changes no setting and plays no differently.

Off by default because it asks the site about your opponent by name, once per game, from the extension rather than from the game tab.

<a id="live_stats"></a>
### Live Stats

Live game grades on a strip under the eval history: a running accuracy for both sides, and each notable move named with the classifier's own verdict: Brilliant, Miss, Blunder and the rest, worst first, in the verdict's colour. The same classifier Game Review uses, so the strip and the review afterwards agree.

<a id="session_stats"></a>
### Session Stats

What this browser session has actually done: games finished, moves played, the average time each one really waited, and your accuracy across the finished games. A 2.4 s average against a 3-second think time, for example, shows what the pacing modes do in practice. It counts the game in progress as well as the finished ones, survives a reload, and starts fresh each day.

<a id="name_the_tactic_behind_the"></a>
### Explain Moves

Name the tactic behind the engine's move (a fork, a promotion, a capture that wins material, mate) on its own line under the evaluation. Deliberately conservative: pins, skewers and discovered attacks can't be established reliably from the position alone, so it says nothing rather than guessing.

<a id="game_log"></a>
### Evals In Copied PGN

Write the panel's own evaluation of every ply into Copy PGN, in the comment format both sites already read: {[%eval 0.31] [%depth 22]}. It is what the panel measured DURING the game at whatever depth it reached, not a re-analysis - Game Review is for that. Only plies that were really evaluated get a comment.

## Arrows and hints

<a id="safety_net_view"></a>
### Playing with a Net

For games where you play the moves yourself. Instead of telling you the best move, it reports the SET of moves that keep the result, and in its quiet mode it says nothing at all until that set gets small enough to be a warning. The engine then searches at least four lines, except while Autoplay plays: there Multi Lines has to be above 1.

Quiet: silent while the move a HUMAN of the Human Reply Rating would likely play here still holds. It speaks only when your likely move drops the game (and, until Maia has answered, when only a few moves are left). It never nags about a position that is already lost, and a forced move is no warning. Live: always shows the moves that keep the result while it is your turn.

The set is ordered by how likely a human is to play each move. Net Tolerance sets how much a move may cost and still count as holding.

<a id="flash_a_small_toast_over"></a>
### Opponent Mistake Alert

Flash a small toast over the board when your OPPONENT slips. When Move Classification has graded the move, the toast names the verdict: Blunder, Miss, Mistake or Inaccuracy, including a Miss (a win let go) the plain win-drop rule cannot see; otherwise it falls back to the win% drop bands (20/10/5%).

Only fires when both positions were searched deep enough to trust, so it won't invent blunders from shallow evals.

<a id="live_classify"></a>
### Move Classification

Grade each move as it is played, the way a Game Review does (Brilliant, Great, Best, Inaccuracy, Mistake, Blunder), and put the verdict as a badge on the panel's board, on the site's board, or on both. It uses the same classifier the review uses, so a verdict here is the verdict you get afterwards. Off by default: it is an opinion drawn on the board every move. Show which picks the verdicts that get a badge.

<a id="arrow_label_mode"></a>
### Arrow Labels

What is written on each engine arrow. Rank number marks where its line ranks, 1 for the engine's best, which tells the lines apart once the colours stop being enough. Evaluation writes its score: +0.35, or #3 for a mate, from White's side or the side set in Arrow Evals From; with Maia it shows how likely the move is instead. Rank number is the default.

<a id="arrow_eval_side"></a>
### Arrow Evals From

Whose side the numbers on arrows are written from, for the engine's arrows (panel and Help Mode) and the ones you draw alike. White: + is good for White, like the panel score. Your side: + is good for you (on an analysis board, the side at the bottom). Side to move: + is good for whoever plays the arrow's move. A mate reads #3 when it is for that side and #-3 when it is against it.

<a id="pv_walk"></a>
### PV Arrows

Draw the engine's whole line ahead on the board: every ply as a thin grey numbered arrow, so you see where the line is going, not just its first move. Grey because it is the engine's current suggestion, not a certainty; forced continuations keep their own colours on top. The number is how many plies to draw (1 to 50, default 5); 0 is off.

<a id="forced_lines"></a>
### Forced Lines Ahead

Draw your premove-able continuation ahead of the move: while every opponent reply is their ONLY legal move, your next moves from the engine's line are drawn in magenta and their forced replies in teal (default colours, changeable under Appearance). The first position where the opponent has a real choice ends the chain, so everything drawn is certain given only your own choices. 0 is off.

<a id="refute"></a>
### Refute Your Mistakes

After a move of YOURS that grades an inaccuracy or worse, draw the line that punishes it - the opponent's whole best continuation, ply by ply, in its own dark red. It reads the same graded history Move Classification uses, so switching it on switches that recording on too.

<a id="user_arrow_evals"></a>
### Evals on Your Arrows

Right-drag an arrow on the Lichess or Chess.com board and the engine writes its verdict on it: the evaluation after that move, +0.35 or #3, from White's side or the side set in Arrow Evals From. It never shows its own moves for this - you choose the move, it rates it. Uses a second, small engine of its own, so the main analysis is untouched. Standard chess only. Off by default.

## Automated play

<a id="while_the_opponent_thinks_certify"></a>
### Premove

While the opponent thinks, certify a reply to their predicted move. If they play exactly that move, answer instantly; anything else searches normally. Never fires in a wrong position. On chess.com, when the line is forced two moves deep (their move is their only legal one, and after your reply they are forced again), BOTH of your replies are queued at once (double premove). Needs Autoplay.

<a id="grind_mode"></a>
### Grind Mode

Lichess and Chess.com, and only while Autoplay is on. When a game finishes, Mephisto clicks the button that starts the next one: "New opponent" on Lichess, "New 1 min" (whatever your time control is) on Chess.com. A session then goes on without you.

The delay below is your window to stop it: close the tab, navigate away or switch this off during it and no new game is searched for. If the button is not where it was expected, nothing happens and the game simply stays finished.

<a id="accept_rematch"></a>
### Accept Rematch

Lichess only, and only while Autoplay is on. When your opponent offers a rematch after a game, Mephisto accepts it after a pause of one to three seconds. It wins over Grind Mode: an opponent asking for another game is the next game. Your own rematch offer is never touched. Chess.com is not covered yet. If the button is not where it was expected, nothing happens.

<a id="auto_resign"></a>
### Auto Resign

Resign when the game is gone. The score has to stay below the threshold for three of YOUR turns running, so one deep line at one depth cannot end a game. Needs Autoplay, presses the site's own resign button and confirms it, and does it once - after that no move is played into a game you have resigned. Off unless you switch it on.

The number is how far behind counts as gone, in centipawns (100 to 3000, 900 is a queen); 0 is off.

<a id="auto_draw"></a>
### Auto Draw Offer

Offer a draw in a position neither side can change: the score within a fifth of a pawn either way, for three of YOUR turns running, and past move 20. Needs Autoplay, and it offers ONCE per game, because a declined offer repeated every move is what gets people muted. The move is still played: offering a draw is something you do alongside a move, not instead of one.

<a id="bot_tricks"></a>
### Bot Tricks (Play Computer)

Adds a Bot game row to the panel on chess.com's Play Computer page. A game against a bot there is decided in the browser, not on a server, so the page will accept a whole game handed to it move by move - and will accept a draw nobody offered. Off everywhere else, and the row does not exist while this is off.

<a id="bot_trick_game"></a>
### Bot Game

Which game to hand the bot. Every line here ends the game - a checkmate, or a draw the client claims itself - because a game that ended in resignation would stop with the bot still to move and it would then answer for real. Auto picks one that wins for whichever colour you were dealt. The panel's own dropdown sets the same thing.

<a id="premove_plies"></a>
### Premove Plies

How many premoves a forced sequence may queue in one click session, 1-5 (default 2). Chess.com queues them all; lichess REPLACES a queued premove rather than queueing another, so anything past the first is chess.com-only.

Every queued move follows the same certainty rule as the forced-lines arrows: the opponent's replies must be their only legal move and agree with the engine's line.

<a id="when_off_default_moves_only"></a>
### Background Play

When OFF (default), moves only fire while this tab is focused and visible, because a person does not play while they are in another tab. A move that comes due while you're away is re-issued when you return. The clicks that start the next game or puzzle wait too. Turn ON to keep autoplay/premove running when the tab is hidden or unfocused.

Note that keeping a hidden tab running requires marking it as playing audio (Chrome throttles silent background tabs), so the tab shows a speaker icon while this is on.

## Beyond the engine

<a id="playstyle"></a>
### Playstyle

A character, not a strength - eleven of them, chosen among the lines the engine already found. Attacking prefers the forcing move (check, capture, promotion), Ultra attacking goes further and throws pieces at the king, Quiet takes the calm move, Greedy the most material, Space the move that gains ground, Sacrifice the one that offers material the opponent may take, Safe the one that leaves nothing hanging, Drawish the line closest to equality, and Disrespect the rude one - a second queen, a sacrifice made while already winning, an opening on the rim, a king strolling toward theirs.

Never at a cost: at most 35 centipawns, or on a human net two thirds of the top move's probability, so even Disrespect only plays moves the engine calls equal to the best. Any style but Balanced searches two lines even at Multi Lines 1.

Fighter plays for the win: a move that draws the game (repetition, fifty moves, stalemate, too little material), now or down a level line, gives way to the best move that does not, if that costs at most 30 centipawns. Balanced is the engine's own pick.

<a id="second_opinion"></a>
### Second Opinion

Ask a human-trained net what a player of the Human Reply Rating would play HERE, beside the engine's own answer, and say so when the two come apart - when the engine's move is one this rating almost never finds. Costs one forward pass on a net the threat reply already loads, so with Human Reply on it is free. Standard chess only.

<a id="opp_prep"></a>
### Opponent Prep

What THIS opponent has played in the position in front of you, from their own recent public games on the site you are on. LONGER GAMES ONLY - it needs a clock reading of five minutes or more, because it costs a fetch and is only worth having while you still have time to use it.

The request is made by the extension's worker, so your game tab never carries a lookup about the person you are playing.

<a id="player_book"></a>
### Player Book

Build an opening book from a real person's public games and PLAY it, weighted by how often they played each move. Put your own username in the box for your own repertoire, or anyone else's - a titled player, a streamer - to borrow theirs. Works on lichess and chess.com; a bare name means the site you are on, and you can spell it out as lichess:name or chesscom:name.

The engine has no veto over the book. The book ends after the opening, and from there the engine's move is played. The lookup is made by the extension's worker, once per player and filter, and the built book is kept for a week (change the player or the filter to rebuild it).

<a id="lichess_token"></a>
### Lichess API token

Lichess now requires a token on the opening explorer. Without one it answers 401, and both Explorer and Book Moves stop working. Make a personal token at lichess.org/account/oauth/token/create with NO scopes ticked: the explorer only needs to know a request has an owner.

It is stored on this machine like every other setting, never sent anywhere but lichess, and is left out of Copy Diagnostics and of an exported settings file. One exception: Game Review's Add to my study writes a chapter into your study, which needs the study:write scope, so tick that one scope if you use it.

<a id="own_book"></a>
### Own Opening Book

Load your own Polyglot .bin and Book Moves plays from IT instead of the online database: same weighted-random pick, same never-delays-a-move rule, and the engine takes over at the first position the book does not know. One book at a time: loading another replaces it.

Stored on this machine only, works offline, and a file that is not a Polyglot book is refused when you load it, not discovered mid-game.

<a id="tb_local"></a>
### Local Tablebases

Choose the folder holding your Syzygy files (.rtbw/.rtbz) and Tablebase answers from your files first. They are read in the browser, so nothing is installed or copied and it works offline. Positions with 5 pieces or fewer are still sent to lichess when it can be reached, because these files hold no mate distance.

Only the folder's location is remembered; the browser may ask once per session to re-allow reading it. A position your set does not cover, or one with castling rights, falls back to the online lookup automatically. 6- and 7-man tables are too large to read in the browser: they need the Host Path below and a native host. Check lists what the folder holds.

Download tables fetches them straight into that folder from lichess's own server: choose how many men (3-4-5 is 0.9 GB, the six-man set is 149 GB) and which tables. WDL says whether a position is won, drawn or lost; DTZ is what converts a win under the 50-move rule and is most of the size. WDL alone works; DTZ needs the WDL files beside it. A file already there with the right size is skipped, so a stopped download resumes.

<a id="human_error"></a>
### Suggest a Human Error

Off by default. Shows ONE move a player of your Play Like Rating could realistically play here that gives something away, labelled as an error (for example "Human error: Nxe5?! -1.4 (inaccuracy)", the number being the pawns it costs) and drawn in its own colour, beside the engine's recommendations.

A guide only: Autoplay never plays it, Premove never uses it and it never changes what Humanize plays. Picked once per position from the engine's other lines, among those that give away at least 5% win without losing to a mate; shown only when such a move exists.

With Human-Like Mistakes on, it is drawn by Maia-3's probabilities (the net is only fetched if that is already on); otherwise the least obvious one, a quiet slip before a hung pawn. Costs depth: the engine searches a 20-line list, as Humanize does, except while Autoplay plays (with or without Humanize), which keeps its own search and so may have no lines to choose from. Standard chess is best.

<a id="player_book_wins"></a>
### Winning Games Only

Build the book only from the games that player WON. On by default, and it is what makes your own games usable: a book from every game you ever played contains every opening you lost with. Turn it off to take the whole repertoire, wins and losses alike - worth it for a strong player whose games are all worth having.

## Puzzles

<a id="puzzle_auto_next"></a>
### Auto-Next Puzzle

Press the next-puzzle button for you when a puzzle ends, so a session runs without you: Chess.com's Next Puzzle on the rated and learning pages, and Continue training on lichess Training, and Next Position on ChessBase Tactics (Solve).

Off by default, and it also needs Puzzle Mode and Autoplay, because advancing while you are solving by hand would take the board away mid-thought. On lichess a wrong move does not end the puzzle, so it opens the solution first and then moves on. Puzzle Rush, Streak, Storm and Racer move on by themselves, and nothing else has been checked. It waits a moment first so you still see whether you got it.

<a id="puzzle_solution_source"></a>
### Solution Source

Where Puzzle Mode looks for the solution first. Engine and database is the default: nothing is read off the page, and a loaded puzzle database, then the engine, answers. Read from the page takes the answer the puzzle site already handed its own client (they check your moves locally), before the database is asked.

It is used only if it replays legally AND belongs to the position on the board, otherwise the engine plays as usual. Some puzzle modes load before the extension does, so this can miss; Read from the page (debugger) watches the page's network traffic through Chrome's debugger instead and is reliable, at the cost of Chrome's yellow 'being debugged' bar while a puzzle page is open. Reload the page after changing this.

<a id="load_lichess_s_puzzle_database"></a>
### Puzzle Database

Load Lichess's puzzle database so Puzzle Mode plays the KNOWN solution instead of the engine's guess. The engine's best move and the puzzle's intended move are not always the same, and only one of them scores. A Chess.com puzzle CSV loads through this same button, detected from the file, into a database of its own.

The database is not bundled (it is about a gigabyte), so download it yourself and pick the file here. It is stored on this machine and nothing is ever sent anywhere.

## Timing

<a id="time_trouble"></a>
### Time Trouble Mode

One switch for a scramble: below the threshold the search is capped at a quarter of a second and the simulated human delay collapses to the floor a click still needs. Works whether or not Clock Mode or Mirror Time is on, and it overrides both - they are budgeting a clock this says is nearly gone.

The number is the clock reading, in seconds, below which it takes over (5 to 120); 0 is off.

<a id="human_times"></a>
### Human Move Times

Draw the think delay from the shape real move times have instead of from a flat band. A flat band draws evenly between two edges (Think Time and twice it) and stops dead at both; a person's move times pile up just under a short typical value and trail away to the right, with a few moves taking several times the median.

This keeps the same AVERAGE and changes only the shape, so a histogram of your move times looks like a person's. Works with Humanize on (it reshapes its think) and off. The cursor travel is left alone.

<a id="complexity_clock"></a>
### Complexity Clock

Think by how hard the position is. A fixed think time spends the same seconds on a position with one move as on one with five; a person bangs out the obvious move and sits on the hard one. This reads how far apart the engine's own top two lines are - free, because the search already produced it - and stretches the think up to 1.6x when they are within 15cp of each other, or cuts it to 0.6x when one move is ahead by more than 250cp.

It scales whatever else is deciding the think, Humanize included, and the clock caps still sit above it. It raises Multi Lines to 2 by itself, and it never stretches a reflex.

<a id="drag_moves"></a>
### Drag Pieces

Play moves by dragging the piece instead of clicking the two squares. Most boards accept either, so this is off by default and the two clicks stay the normal path. Turn it on if a board takes your quiet moves and silently ignores your captures. It costs the same move time either way.

A drag needs time to move, so below a Move Time of 250 ms this setting is ignored and the two clicks are used. On chess.com's variants boards a capture is always dragged.

<a id="direct_moves"></a>
### Direct Moves

Autoplay sends its move through the site itself instead of clicking the two squares. On lichess it goes as a move message on the game's own connection, on chess.com through the board's own move function. On lichess the move lands in about 20-30 ms instead of taking the Move Time, and a promotion needs no menu. The think time still applies.

It is used only on your own turn, so premoves are still clicked. A move the site does not confirm within 1.5 s is clicked as before. Off by default because the site can see it: lichess can see that its connection is wrapped, and chess.com can see a call into its board code.

On chess.com it is used only against the computer and on puzzle pages, not in live games: there it is untested, and live games keep clicking. A change takes effect after you reload the game page.

## Humanize - move mix

<a id="humanize_target_acc"></a>
### Target Accuracy

Aim the game's accuracy at this number, 50 to 99 (0 = off), with **Error Model** on Target accuracy. Each move is picked by the accuracy it will itself score (the win chance it gives away, the Lichess formula Live Stats and the Game Review use), so the game closes on the target.

The custom mix's values still set the limits: no move past the worst band you gave a share, no blunders in a decided game, and never a move that leaves you worse than -2.5 while the game is still alive. The Humanize Guards win over the target, so a won game can finish above it. With Maia or Elite Leela as the engine the target stands down: the rating sets the strength there. Starts once four of your moves are graded.

<a id="humanize_move_mix_how_often"></a>
### Share %

Humanize move mix: how often each quality of move is played. Make the seven values add up to 100; the Total row shows what to add or remove. Each category is a band of how-much-worse-than-best, set in centipawns in the Threshold cp column; a rolled category plays a random move inside its band, or the best move if nothing that bad exists.

Nothing past the Blunder threshold is ever played, and blunders never fire in an already-decided game. Giving a share to any category worse than the near-best (Third line and below) makes the engine search a wider list so it has a move that bad to choose from. Otherwise that roll replays the top move. That costs search depth, so a pure Top + Second mix keeps the cheaper search. Changes apply to the very next move, no reload needed.

<a id="how_much_worse_than_the"></a>
### Threshold cp

How much worse than the best move each category may be, in centipawns (100cp = 1 pawn). Each is the top of its band; the bottom is the category above it, so Second line is 0 up to its value, Third from there up to its value, and so on.

The Accuracy column is what a move that bad scores on Lichess's own move-accuracy formula (from an equal position), and the drop % is the win% it gives away. Game Review grades a drop from 5% an Inaccuracy, from 10% a Mistake and from 20% a Blunder (lichess cuts at 5/10/15), and the defaults put the top of the Inaccuracy band at a 20% drop and of the Mistake band at 30%: a move from these bands reads one step harsher in review.

<a id="humanize_tc_scale"></a>
### Scale Errors to the Clock

Off by default. Scales the Inaccuracy, Mistake and Blunder shares move by move with the time control, the clock you have left and the game phase, from error rates measured over 2.1 million moves of lichess games (closed and banned accounts removed). Your shares stay the rate of an average blitz game at your Play-like rating.

At the same rating, rapid and classical err about as often per move as blitz, bullet up to about 2.4x and ultrabullet up to 3x (the cap), most of all in strong players' blunders. The clock is the big one: under 5% of your time about 1.4x the inaccuracies and 2x the blunders, and far fewer on the first moves at a full clock. The middlegame gets a little more, the opening a little less. Needs a readable clock.

<a id="humanize_think_tc"></a>
### Think Like Your Time Control

Off by default. With Humanize or Clock Mode on and a readable clock, each think is drawn from how long lichess players spent per move at this time control, game phase and clock left (October 2025): about 2% of the game per blitz move, nearly twice as long in the middlegame as in the endgame, and a quarter of that with under 5% of the clock left.

Obvious moves go quicker and tense ones slower, and the spread is a person's: the slow tenth of moves takes over twice the average. The cursor travel is taken off. Without a clock, Humanize's usual times stand. A move it is about to get wrong takes longer, as people's do: in blitz a blunder about 1.4x an average move, a good move 0.9x. And the thinks run in streaks, a fast stretch then a slow one, as a person's do.

<a id="humanize_guards"></a>
### Humanize Guards

On by default. Rules on top of the move mix and Target Accuracy that can only take a planned mistake away: never a move that hangs a minor piece or more (an exchange check on every piece; a hanging pawn is still allowed, people drop those), usually take material the opponent just gave away, and from +3 up no mistakes or blunders and never below 60% of the lead.

Short mates are always played; a long mate (7 or more) is now and then traded for a line that still wins clearly. When a guard keeps the engine's move the countdown says "guard held". With a Maia option on, a hang that players of your Play Like Rating really make there (Maia gives it 2% or more) is let through.

<a id="humanize_maia"></a>
### Human-Like Mistakes

On by default. When Humanize plays something other than the best move, it picks the one a person at your Play Like Rating would actually play: each candidate is weighted by how likely Maia-3 thinks that rating is to play it, and a move Maia gives under 1% is never chosen.

Uses the bundled Maia-3 net (88 MB, downloaded the first time) as a second engine during autoplay; until it has answered for a position, the plain pick stands in. Standard chess only.
