#!/usr/bin/env python3
# A hung engine (answers uci/isready, never `go` or `stop`) must not hold the host forever: the search
# answers an error shortly after its budget, and the next search gets the lock and a relaunched engine
# (it hangs too, being the same fake, and is answered the same way). Skips without python-chess.
import json, os, shutil, struct, subprocess, sys, tempfile, threading, time

def skip(why):
    print(f'SKIP: {why}')
    sys.exit(0)

try:
    import chess.engine  # noqa: F401  -- the host needs it, not this file
except ImportError:
    skip('python-chess is not installed')

here = os.path.dirname(os.path.abspath(__file__))
tmp = tempfile.mkdtemp(prefix='mephisto-hung-test-')
fake = os.path.join(tmp, 'hung-engine.py')
open(fake, 'w').write(f'''#!{sys.executable}
import sys
for line in sys.stdin:
    cmd = line.strip()
    if cmd == 'uci':
        print('id name Hung', flush=True); print('uciok', flush=True)
    elif cmd == 'isready':
        print('readyok', flush=True)
    elif cmd == 'quit':
        break
    # go / stop: never answered
''')
os.chmod(fake, 0o755)
host = os.path.join(tmp, 'probe-host.py')            # a distinct name: the host reads <slug>.path
src = open(os.path.join(here, 'uci-native-host.py')).read()
assert 'HUNG_SEARCH_GRACE_S = 10' in src
open(host, 'w').write(src.replace('HUNG_SEARCH_GRACE_S = 10', 'HUNG_SEARCH_GRACE_S = 1'))   # scaled down
path_file = os.path.join(tmp, 'probe.path')
open(path_file, 'w').write(fake + '\n')

p = subprocess.Popen([sys.executable, host], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
def send(obj):
    b = json.dumps(obj).encode()
    p.stdin.write(struct.pack('<I', len(b)) + b)
    p.stdin.flush()
frames, lock = {}, threading.Lock()
def read():
    while True:
        head = p.stdout.read(4)
        if len(head) < 4:
            return
        msg = json.loads(p.stdout.read(struct.unpack('<I', head)[0]))
        with lock:
            frames.setdefault(msg.get('id'), []).append((time.perf_counter(), msg))
threading.Thread(target=read, daemon=True).start()
def wait_done(mid, limit_s):
    end = time.perf_counter() + limit_s
    while time.perf_counter() < end:
        with lock:
            for t, m in frames.get(mid, []):
                if m.get('done') or 'error' in m or 'bestmove' in m:
                    return t, m
        time.sleep(0.05)
    return None, None

FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3'
fails = 0
t0 = time.perf_counter()
send({'id': 1, 'cmd': 'analyse', 'fen': FEN, 'time': 300})
t, m = wait_done(1, 8)
if m is None or 'error' not in m:
    print(f'FAIL a hung search answered nothing within 8 s (got {m!r})'); fails += 1
else:
    print(f'ok   a hung search answers an error after {t - t0:.1f}s (budget 0.3s + grace 1s): {m["error"][:60]!r}')
t1 = time.perf_counter()
send({'id': 2, 'cmd': 'analyse', 'fen': FEN, 'time': 300})
t, m = wait_done(2, 8)
p.stdin.close(); p.wait(timeout=10)
log = open(os.path.join(tmp, 'host-debug.log')).read()
if m is None or 'error' not in m:
    print(f'FAIL the search after the kill answered nothing (the host stayed wedged): {m!r}'); fails += 1
elif 'relaunching' not in log or log.count('killing the engine') != 2:
    print('FAIL the second search did not run on a relaunched engine'); fails += 1
else:
    print(f'ok   the next search got the lock and a relaunched engine, answered after {t - t1:.1f}s')
shutil.rmtree(tmp, ignore_errors=True)
print('all passed' if not fails else f'{fails} FAILED')
sys.exit(1 if fails else 0)
