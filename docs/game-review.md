# Game Review in detail

The full detail behind the [Game Review](../README.md#game-review) section of the README: the offline review, chess.com's own Game Review and chess.com's classifier, with what each was measured against.

## Game review (offline)

**Game Review** in the menu of the options page. Paste a PGN, load a `.pgn`, or fetch recent games from Chess.com's or Lichess's public API.
The game you are playing gets there in one click: **Review Game** on the panel's Tools tab.
**Nothing leaves your machine**: the search runs in the extension's own engine.

- **Any game type** - chess, Chess960, the Fairy variants, and **4-player** PGN4 through Tetrarch.
- **Any engine at your budget** - bundled WASM or a native host, a fixed depth (default 16) or a time per move, 2-10
  lines. **CPU use** runs a pool of one-thread engines: Low 1, Normal a quarter of your cores (2 to 4), High half of
  them (up to 8). On an 18-core Mac a Standard review of a 44-move game took 35-41s with 2 engines, 21s with 4 and
  16s with 8, at about 0.7 GB per engine. A depth review gives the same grades on every run at every level: each
  position is searched from an empty engine memory, which costs about 5% (three Normal runs, identical grades;
  several native engines still vary). A **Preset** picks the depth: Quick 12, Standard 16 or
  Deep 18 (a 44-move game took about 5s, 30s and 70s with two engines). chess.com's Game Review searches at depth 22; set that as a
  custom budget when you want the two accuracy numbers to come from the same search, and expect a much longer wait.
- **Use evaluations in the PGN** (off by default) - Review Game sends the panel's own evaluations along, and a game
  that somebody analysed on Lichess has them too. When at least nine moves in ten carry one, the review takes those
  numbers and searches only the bad moves, the claimed brilliant ones and the gaps. In a test on six games (two with
  the panel's evaluations, four from Lichess) at depth 14 that took 1.5-7 s, against 7-11 s for the full search.
  Measured against a depth-20 review, both found 49 of the 55 mistakes, misses and blunders; the full search called
  5 other moves that, the PGN's evaluations 2. With inaccuracies counted in, they found 76 and the full search 80 of 95.
  There is no Great, some Best moves read Excellent, and the engine-match numbers, Fit Humanize and the written
  explanations need the full search. The report says where its numbers come from.
- **Accuracy** on Lichess's formula: the same evals give Lichess's number, within its rounding. **Move quality** uses Lichess's win% curve with a wider ceiling (past +10 or with a mate on the board) and the same bands the panel judges live moves by, scaled by the
  mover's rating from the PGN, as chess.com's own classifier does: a loss counts x0.73 at 800 and x1.41 at 3000, and a
  game without ratings is graded as before. The panel has no rating to go by, so on a rated game a review can grade a
  move one band away from what the panel said live. A **Miss** in a review is a chance the opponent gave you and you
  did not take: their last move gave away 7+ win% and yours gave 7+ back. The panel still calls a dropped winning
  position a Miss. Mephisto also has its own rule for chess.com's **Tricky** (!?), but it is switched
  off. The rule marks a Good move or an Inaccuracy that sacrifices material or threatens a fork or mate that the
  engine's own move does not. It never marks a retreat or a recapture, and when the human model ran, it skips that
  model's first choice. On 2,460 lichess games, chess.com's own classifier with their human-move model marked 28 of
  176,216 moves Tricky, about one per 88 games. The rule marked 1,369 and caught 14 of the 28. For 12 of the 28 it
  finds no sacrifice, fork or mate threat at all: there their human model makes the call. So Tricky comes only from
  chess.com's classifier (below). Each player card also splits
  accuracy into opening, middlegame and endgame, at the phase lines the eval graph draws.
- **Key moments** under the eval graph: the five biggest swings of the game, click one to jump there. **‹ Mistake**
  and **Mistake ›** under the board (or Shift+arrows) step through the inaccuracies and worse; when you fetched the
  game by your username, only through your own moves.
- **Retry** on a mistake, miss or blunder (the button beside the move, or ↻ on its key moment) puts the board back
  one move and lets you play your own. It is graded the same way as the game's moves: from the stored engine line
  when your move is one of them, otherwise from one search of the position after it, on the review's budget. The
  engine's lines stay hidden until you have moved.
- **My mistakes** keeps your own games as you review them, so you can practise what went wrong. Put your usernames in
  the box and it knows which side was yours; only that side's mistakes, misses and blunders are kept. **Practise my
  mistakes** shows the position before each one and you play a better move, graded as in Retry. Good or better counts
  as solved, on the first try only. A mistake you solve comes back after 1, 3, 7, 21 and then 60 days; one you miss
  comes back the next time you practise. Only standard chess is kept, and only reviews by
  Mephisto's own engines, not those by chess.com's classifier. The games stay on this computer, one button deletes them
  all, and the switch turns the keeping off.
- **My history**, below it, shows your score, accuracy and mistakes per game by month, and by opening for each side. A
  row needs at least 10 games. Accuracy and mistakes depend on how deep the engine looked, so they come only from the
  largest group of games reviewed with the same engine and search limit, and the note says how many that is.
- **Eval graph**, **openings named offline** with their ECO code and the move that left theory (from a bundled copy
  of [lichess-org/chess-openings](https://github.com/lichess-org/chess-openings), CC0) and **think time** from the
  `[%clk]` comments: a strip under the graph shows the seconds each move took (the TimeControl increment added back),
  with inaccuracies and worse in their colour.
- **Human model** (optional) reports where your move sat in Maia's ranking. **Strength estimate** (optional) finds
  which rating best explains the moves played. It estimates strength; it is not a fair-play measurement.
  In a game with ratings in its PGN it also tags mistakes, misses and blunders. **Findable at 1500** means the human
  model at that rating plays a good move there. **Hard at 1500** means it finds none, up to about 600 points higher.
  **Findable only** under the board then makes the mistake buttons stop at the first kind. Of 100 such mistakes by
  players rated 1000 to 2000, 41 were findable and 46 hard; the rest get no tag.
- **Explain the moves** (optional) - chess.com's explanation engine writes a sentence per move and a line about the
  game, over this review: their words, our numbers. It needs the same offline download as the classifier below. Where
  their grade of a move differs from ours, the report keeps both.
- **Fair-play indicators** - engine-match rate over real choices, sharp positions, longest streak, accuracy uniformity,
  whether long thinks went to hard positions. **Measurements, never a verdict.**
- **Mistakes next to your rating** - after **Analyse all games**, each player's card shows their mistakes and blunders
  per 100 moves next to the usual number for lichess players with that rating at that speed: for the whole game, for the
  opening, middlegame and endgame, and for moves with under 10% of the clock left. It says "more than usual" only when
  chance does not explain the gap. Over 40 games that takes about a third more errors in the whole game, and half to
  four fifths more in a single phase. The usual numbers come from 39,027 lichess games
  and were adjusted on 192 games by players rated 1500 to 2100, so outside that range they are less certain. It needs
  rated games of standard chess with a time control, and a chess.com rating is a different scale. An error here is a
  move that loses 10 points of win chance or more at any rating, while the grades in the move list get stricter as the
  rating rises, so the two counts can differ.
- **Analyse all games** in a file in one pass, **export** the report as one file, or **share** it as an annotated PGN,
  a 1200x630 share card, or an import to lichess (which publishes the game and asks first). An anonymous lichess import
  drops every glyph, eval and comment (measured), so use **Add to my study** (a token with the `study:write` scope) to
  keep them.
- **Fit Humanize to a player** - counts a player's centipawn losses in the Humanize bands to get the move mix that
  reproduces them. It sets the shares of the **Custom mix** and switches the **Error Model** to it.

<img src="game-review.png" alt="The game review page" width="70%">

## chess.com Game Review

**chess.com's own Game Review, on Mephisto's board:** the real service, not an imitation. Load a game, press **Ask
chess.com**, and every move comes back with chess.com's verdict, the coach's commentary, both accuracies and the named
opening, plus the centipawn score behind the eval bar and graph.

It runs on **your own chess.com account**, as their site does (Diamond reviews without limit; a free account gets the
free-tier allowance). Being signed in to chess.com in the browser is the whole requirement, with no token or password.
The PGN goes to chess.com; the [offline review](#game-review-offline) uploads nothing.

Every review asks for chess.com's Standard strength. On a Diamond account with the cache defeated, their endpoint
returned a byte-identical review for all four strength tiers, so there is no tier to pick.

## chess.com's classifier, offline

**chess.com's own move classifier, running on your machine: free, unlimited, network off.** It downloads chess.com's
engines and explanation engine and drives them the way their site does, so the verdicts are theirs: Book, Brilliant,
Great, Best, Excellent, Good, Tricky, Forced, Inaccuracy, Mistake, Miss, Blunder, with the accuracies and a one-line
commentary. Their newest class, **Tricky** (!?), also needs chess.com's human-move model, a separate 11.4 MB download
(**Download model** in the same section, **Remove model** deletes it). Without the model no move is Tricky. On 150
lichess games (9,819 plies), their engine 1.130.70 with the model graded 2 moves Tricky and changed 2 Best moves to
Great; the other 9,815 grades stayed the same. Build 1.124.57 asks for a model chess.com no longer serves, so
Mephisto now uses 1.130.70 or newer. An older build you already downloaded is deleted, and the engine has to be
downloaded again. A Tricky in chess.com's online review also shows as Tricky.

These numbers were measured with build 1.124.57 on nine diverse games (337 plies, ratings 1080-2812), each also
reviewed by chess.com itself. Build 1.130.70 has not been measured on these games; on the 150 games above it changed 4
of 9,819 grades. **Decision
plies** exclude book moves, which both sides get free:

| what it reproduces | all plies | decision plies |
|---|---|---|
| **Post-game review** vs chess.com's free card | **96.2%** | **77.4%** |
| chess.com's free card vs **itself**, run twice | 94.1% | 64.2% |
| **Deep** vs their full **paid** Game Review | **86.7%** | **73.7%** |
| **Maximum / Standard / Fast** vs the same | 84.9 / 83.7 / 83.1% | 70.2 / 67.8 / 66.7% |
| *their own free card* vs their own paid review | *76.6%* | *53.8%* |

The post-game tier reproduces their card **more often than two of chess.com's own runs agree with each other**. Feeding
the classifier chess.com's *own* centipawns reaches 88.7%, not 100%, because their reply carries no second line.

<details>
<summary>the five budgets, and the two downloads</summary>

The budgets are chess.com's **own depths**: 18 / 22 / 24 / 26 map onto Fast / Standard / Deep / Maximum in their bundle.
The post-game tier is their Stockfish 18 Lite at depth 10 with 2 lines, which is what their free card runs locally. The
four Game Review tiers run their Stockfish **16.1** (16.8cp mean difference from their review, against 24.3cp for 16,
despite the "Stockfish 16" label). **Deep is the one to pick**, not Maximum: d24 measures higher than d26 and costs less.
MultiPV 3 scored worse than 2, and a 256 MB hash made no difference.

The classifier (28.7 MB) and their Stockfish are fetched from chess.com on request rather than shipped, then cached.
After that the review runs **with chess.com unreachable** (verified with the network cut), and the game never leaves
the machine.

An earlier version of the table above claimed 95-96%. That campaign was 83% book moves, which is free agreement. The
software did not change, the measurement did.

</details>
