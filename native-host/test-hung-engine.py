#!/usr/bin/env python3
# A hung engine must not hold the host: the search answers an error at its limit, the engine is killed,
# and the next search is answered by a relaunched one. Three hangs: `go` never answered, `isready` never
# answered, and a search that streams on past the `stop` of a newer one (the last two never START a search),
# or of a settings change ('configure'; 'variant' with a new net to load).
# And one that is only slow to its first readyok: it must be waited for, not killed. Skips without python-chess.
import json, os, shutil, struct, subprocess, sys, tempfile, threading, time

def skip(why):
    print(f'SKIP: {why}')
    sys.exit(0)

try:
    import chess.engine  # noqa: F401  -- the host needs it, not this file
except ImportError:
    skip('python-chess is not installed')

here = os.path.dirname(os.path.abspath(__file__))
# the limits, scaled down
src = open(os.path.join(here, 'uci-native-host.py'), encoding='utf-8').read()
for old, new in (('HUNG_SEARCH_GRACE_S = 10', 'HUNG_SEARCH_GRACE_S = 3'),
                 ('START_LIMIT_S = 10\n', 'START_LIMIT_S = 2\n'), ('FIRST_START_LIMIT_S = 60\n', 'FIRST_START_LIMIT_S = 6\n')):
    assert src.count(old) == 1, old
    src = src.replace(old, new)

# 'slow': 4 s to its first readyok, on every launch. Else it hangs once, in the way the file beside it names; a relaunch finds no file and is healthy
FAKE = f'''#!{sys.executable}
import os, sys, time
flag = sys.argv[0] + '.hang'
hang = open(flag).read() if os.path.exists(flag) else ''
for line in sys.stdin:
    cmd = line.split()[0] if line.strip() else ''
    if cmd == 'isready' and hang == 'slow':
        hang = ''; time.sleep(4)
    if cmd == 'uci':
        open(sys.argv[0] + '.got', 'a').write('START\\n')
        print('id name Hung\\noption name Hash type spin default 1 min 1 max 99999\\noption name Threads type spin default 1 min 1 max 2\\noption name EvalFile type string default x\\n'
              'option name UCI_Variant type combo default chess var chess var atomic\\nuciok', flush=True)
    elif cmd == hang or (cmd == 'go' and hang in ('stop', 'configure', 'variant')):
        os.remove(flag)
        end = time.time() + 30           # then it goes by itself, if the host left it
        while time.time() < end:
            if hang != 'go' and hang != 'isready':
                print('info depth 1 score cp 10 pv f1b5', flush=True)
            time.sleep(0.05)
        break
    elif cmd == 'isready':
        print('readyok', flush=True)
    elif cmd == 'setoption':
        open(sys.argv[0] + '.got', 'a').write(line)
    elif cmd == 'go':
        print('info depth 1 score cp 10 pv f1b5', flush=True); print('bestmove f1b5', flush=True)
    elif cmd == 'quit':
        break
'''
FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3'

def run(hang):
    # returns the lines to print and the number of failures
    tmp = tempfile.mkdtemp(prefix='mephisto-hung-test-')
    fake = os.path.join(tmp, 'hung-engine.py')
    open(fake, 'w').write(FAKE)
    open(fake + '.hang', 'w').write(hang)
    os.chmod(fake, 0o755)
    host = os.path.join(tmp, 'probe-host.py')            # a distinct name: the host reads <slug>.path
    open(host, 'w', encoding='utf-8').write(src)
    for shared in ('host_common.py', 'uci_engine.py'):
        shutil.copy(os.path.join(here, shared), tmp)
    open(os.path.join(tmp, 'probe.path'), 'w').write(fake + '\n')
    if hang == 'variant':
        open(os.path.join(tmp, 'probe.nnue-dir'), 'w').write(tmp + '\n')
        for net in ('nn-x.nnue', 'atomic-x.nnue'):
            open(os.path.join(tmp, net), 'w').close()
    p = subprocess.Popen([sys.executable, host], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    answers = {}
    def read():
        while True:
            head = p.stdout.read(4)
            if len(head) < 4:
                return
            msg = json.loads(p.stdout.read(struct.unpack('<I', head)[0]))
            if 'info' not in msg:
                answers[msg.get('id')] = msg
    threading.Thread(target=read, daemon=True).start()
    def send(mid, ms, **msg):
        b = json.dumps({'id': mid, 'cmd': 'analyse', 'fen': FEN, 'time': ms, **msg}).encode()
        p.stdin.write(struct.pack('<I', len(b)) + b)
        p.stdin.flush()
    def wait(mid, limit_s=15):
        end = time.perf_counter() + limit_s
        while mid not in answers and time.perf_counter() < end:
            time.sleep(0.02)
        return answers.get(mid)
    out, fails = [], 0
    if hang in ('stop', 'configure', 'variant'):
        send(0, 60000)
        time.sleep(1)
    t0 = time.perf_counter()
    if hang in ('configure', 'variant'):
        send(1, 0, cmd='configure', options={**({'UCI_Variant': 'atomic'} if hang == 'variant' else {}), 'Hash': 33, 'Threads': 3})
    else:
        send(1, 300)
    first = wait(1)
    took = time.perf_counter() - t0
    if hang == 'slow':
        if first is None or first.get('bestmove') != 'f1b5':
            out.append(f'FAIL [{hang}] a slow start was not waited for: {first!r}'); fails += 1
        else:
            out.append(f'ok   [{hang}] a slow first start is waited for, answered after {took:.1f}s')
    elif hang in ('configure', 'variant'):
        if first is None or 'error' in first:
            out.append(f'FAIL [{hang}] the settings change was not answered: {first!r}'); fails += 1
        else:
            out.append(f'ok   [{hang}] a settings change the engine never takes is answered after {took:.1f}s')
    elif first is None or 'error' not in first:
        out.append(f'FAIL [{hang}] the hung search answered no error: {first!r}'); fails += 1
    else:
        out.append(f'ok   [{hang}] a hung search answers an error after {took:.1f}s: {first["error"][:60]!r}')
    send(2, 300)
    second = wait(2)
    p.stdin.close()
    try:
        p.wait(timeout=5)
    except subprocess.TimeoutExpired:
        p.kill(); p.wait()
    log = open(os.path.join(tmp, 'host-debug.log')).read()
    last_start = open(fake + '.got').read().split('START\n')[-1]
    shutil.rmtree(tmp, ignore_errors=True)
    if second is None or second.get('bestmove') != 'f1b5':
        out.append(f'FAIL [{hang}] the next search was not answered: {second!r}'); fails += 1
    elif hang == 'slow':
        if 'killing the engine' in log:
            out.append(f'FAIL [{hang}] a slow engine was killed'); fails += 1
        else:
            out.append(f'ok   [{hang}] ...and the same engine answers the next search')
    elif hang in ('configure', 'variant') and not all(w in log.split('relaunching')[-1] for w in ('Threads=3 Hash=33', 'atomic-x.nnue' if hang == 'variant' else '')):
        out.append(f'FAIL [{hang}] the relaunched engine did not get the new settings'); fails += 1
    elif 'relaunching' not in log or log.count('killing the engine') != 1:
        out.append(f'FAIL [{hang}] the next search did not run on a relaunched engine'); fails += 1
    # the configure asked for 3 threads, the engine has 2: a relaunch that sends no Threads runs on the engine's default
    elif hang in ('configure', 'variant') and 'name Threads value 2\n' not in last_start:
        out.append(f'FAIL [{hang}] the relaunched engine did not get Threads at its own maximum: {last_start!r}'); fails += 1
    else:
        out.append(f'ok   [{hang}] the next search is answered by a relaunched engine')
    return out, fails

CASES = ('go', 'isready', 'stop', 'configure', 'variant', 'slow')
results = {}
threads = [threading.Thread(target=lambda h=h: results.__setitem__(h, run(h))) for h in CASES]
for t in threads: t.start()
for t in threads: t.join()
fails = sum(f for _, f in results.values()) + len(CASES) - len(results)
for out, _ in results.values():
    print('\n'.join(out))
print('all passed' if not fails else f'{fails} FAILED')
sys.exit(1 if fails else 0)
