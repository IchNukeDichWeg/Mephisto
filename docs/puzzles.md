# Puzzle databases

How to fill the puzzle database behind [Puzzle Mode](../README.md#puzzles).

## Importing the Lichess database

About a gigabyte, roughly half an hour, once.

Not bundled. Download `lichess_db_puzzle.csv.zst` from [database.lichess.org](https://database.lichess.org/#puzzles),
decompress it (`unzstd lichess_db_puzzle.csv.zst` - browsers have no zstd decoder), then pick the `.csv` under
**Settings → Puzzles → Puzzle Database**. About six million positions, live count as it goes, nothing sent anywhere.
An interrupted import loses nothing - run it again and it fills in the rest.

## Building your own Chess.com puzzle CSV

The format the importer accepts.

**The header row is required and must begin with `fen3`** - that is the only thing distinguishing a Chess.com file
from a Lichess one. Columns, in this order: `fen3,id,rating,initialFen,tcnMoveList,colorOfUser,pgn,passRate,averageSeconds,gameLiveId,gameId`.
Only `fen3` (board + side + castling, the first two fields are the key), `id`, `rating` (optional, shown in the panel),
`tcnMoveList` and - for rated tactics - `colorOfUser` are read; `daily-N` rows carry SAN in the move column and need
`initialFen`.

**Whose move comes first differs by row type**, and getting it wrong shifts every solution by a ply: a rated tactic's
`fen3` is the *opponent* to move, so the importer applies that setup move and keys on the position after it, while a
`daily-` row's side to move **is** the solver.

**TCN** is two characters per move, index `0` = `a1`, `63` = `h8`, over
`abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++=`. A promotion pushes the
destination past 63: the piece is `"qnrbkp"[(to - 64) / 3]` and the destination `from ± 8 + ((to - 64) % 3) - 1`.

Write real CSV (the `pgn` column holds literal newlines and doubled quotes), key on board + side to move only,
and branch on `id` before choosing an encoding. Unreadable rows are skipped, not fatal.
