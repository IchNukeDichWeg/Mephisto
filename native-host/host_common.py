# What the native-messaging hosts beside this file share: Chrome's framing on stdin and stdout, the log, the
# small text files the installer writes, the message loop, and a UCI engine on a pipe.
# The installer copies it beside the hosts; none of them starts without it.
import collections, json, os, queue, struct, sys, threading, time
# subprocess and traceback are imported where they are used: a ping needs neither (15 ms)

# THE HOSTS' PROTOCOL REVISION. The installer COPIES the hosts out of the extension, so updating the
# extension never updates the hosts Chrome runs. `ping` reports this number; the panel calls a host
# below its NATIVE_HOST_PROTOCOL (or one that reports none) out of date and says to re-run the
# installer. Bump it here and in popup.js together. 3: a `stop` names its search, and a tablebase answer
# leaves its order to the worker.
HOST_PROTOCOL = 3

DIR = os.path.dirname(os.path.abspath(__file__))
NAME = os.path.basename(sys.argv[0])
NAME = NAME[:-len('-host.py')] if NAME.endswith('-host.py') else NAME   # sf-native, tetrarch, trapdoor...

_LOG = os.path.join(DIR, 'host-debug.log')
try:
    if os.path.getsize(_LOG) > 1024 * 1024:
        os.replace(_LOG, os.path.join(DIR, 'host-debug.old.log'))
except OSError:
    pass   # no log yet, or Windows and another host has it open

def dbg(m):
    try:
        with open(_LOG, 'a') as f:
            f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} pid={os.getpid()} {NAME} {m}\n")
    except Exception:
        pass

def read_sibling(name):
    """The one line in a text file beside the hosts, or None."""
    p = os.path.join(DIR, name)
    if not os.path.isfile(p):
        return None
    # The README's Windows recipe has the user write these by hand. Windows PowerShell 5.1's `>`
    # writes UTF-16 with a BOM, which utf-8-sig cannot decode, Notepad writes a UTF-8 BOM, and
    # Explorer's "Copy as path" wraps the path in double quotes.
    try:
        with open(p, 'rb') as f:
            raw = f.read()
        text = raw.decode('utf-16' if raw[:2] in (b'\xff\xfe', b'\xfe\xff') else 'utf-8-sig').strip()
    except Exception as e:
        dbg(f"cannot read {name}: {e!r} -- save it as plain UTF-8 text")
        return None
    if len(text) >= 2 and text[0] == text[-1] and text[0] in '"\'':
        text = text[1:-1].strip()
    return text or None

# --- native messaging framing (4-byte LE length prefix + UTF-8 JSON) --------- #
# WINDOWS: stdio MUST be binary. The CRT turns \n into \r\n on a text-mode handle, inside the length
# prefix as readily as in the JSON, and Chrome just reports the host as unavailable.
if sys.platform == 'win32':
    import msvcrt
    for _f in (sys.stdin, sys.stdout):
        try:
            msvcrt.setmode(_f.fileno(), os.O_BINARY)
        except Exception:
            pass

# A few MB is plenty for any real frame; a longer one is a corrupt prefix (four stray bytes), and
# reading that many bytes off stdin is itself the hang: treated like a closed port.
_MAX_MESSAGE_BYTES = 8 * 1024 * 1024
def read_message():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    n = struct.unpack('<I', raw)[0]
    if n > _MAX_MESSAGE_BYTES:
        return None
    return json.loads(sys.stdin.buffer.read(n).decode('utf-8'))

# Queued writes, never inline: a write blocks once the pipe is full and Chrome is not draining it, and
# the thread that reads the engine must not wait on that.
_out = queue.Queue()
def send_message(obj):
    _out.put(obj)

def _send_queued():
    while True:
        data = json.dumps(_out.get()).encode('utf-8')
        try:
            sys.stdout.buffer.write(struct.pack('<I', len(data)) + data)
            sys.stdout.buffer.flush()
        except Exception:
            return  # port closed

# --- the message loop --------------------------------------------------------- #
class Searches:
    """The searches that arrived and are not answered yet. A search is cut when a newer one arrives, or a
    `stop` that names it, and then answers `superseded`. All of that happens on the reader thread, so it
    follows the order in which the messages arrived, whatever the engine is doing."""
    def __init__(self):
        self._lock = threading.Lock()
        self._live = []
        self.running = self._interrupt = None

    def arrived(self, msg):
        with self._lock:
            self._live.append(msg)

    def cut(self, which=lambda msg: True):
        with self._lock:
            for msg in filter(which, self._live):
                msg['cut'] = True
                if msg is self.running:
                    try:
                        self._interrupt()
                    except Exception:
                        pass   # the engine is gone, and the worker reports it

    def start(self, msg, interrupt, go=lambda: None):
        """Calls `go`, which starts the search, and has `interrupt` end it when it is cut. False if it is cut
        already. Under the lock, as an engine ignores a `stop` that comes before its `go`."""
        with self._lock:
            if msg.get('cut'):
                return False
            go()
            self.running, self._interrupt = msg, interrupt
            return True

    def answered(self, msg):
        with self._lock:
            self._live.remove(msg)
            if msg is self.running:
                self.running = None

def handle(commands, msg):
    cmd = msg.get('cmd')
    try:
        if cmd == 'ping':
            answer = {'ok': True, 'protocol': HOST_PROTOCOL}   # "is the host installed?": no engine is started
        elif msg.get('cut'):
            answer = {'done': True}   # cut while it waited
        elif cmd in commands:
            answer = {**commands[cmd](msg), 'done': True}
        else:
            answer = {'error': f'unknown cmd {cmd!r}'}
    except Exception as e:  # never let one bad request kill the host
        import traceback
        dbg(f"FAIL {cmd}\n{traceback.format_exc()}")
        # Never an empty error: a python-chess timeout has no message, and the pages test the field
        # for truth, so '' would read as a finished search with no move.
        answer = {'error': str(e) or type(e).__name__}
    if msg.get('cut'):
        answer['superseded'] = True   # so its short line is not read as an answer
    send_message({'id': msg.get('id'), **answer})

def serve(commands, searches, on_close, on_arrival=lambda msg: None):
    """Answers messages until Chrome closes the port, then runs `on_close` and exits. `commands` maps a
    command to the function that takes its message and returns the answer.
    analyse and configure run on ONE worker, in the order they arrived: with a thread per message they
    raced for the engine, and a page sends its configure and the analyse after it back to back (measured:
    about 1 search in 9 ran under the options from before). The others get a thread each, so a running
    search never holds up the panel's health probe.
    `on_arrival` sees an analyse or configure on the reader thread first; what it returns is the answer."""
    engine_queue = queue.Queue()
    def engine_worker():
        while True:
            msg = engine_queue.get()
            handle(commands, msg)
            if msg['cmd'] == 'analyse':
                searches.answered(msg)
    for loop in (_send_queued, engine_worker):
        threading.Thread(target=loop, daemon=True).start()
    while True:
        msg = read_message()
        if msg is None:
            break  # Chrome closed the port
        cmd = msg.get('cmd')
        if cmd == 'stop':
            searches.cut(lambda search: search.get('id') == msg.get('search'))
            send_message({'id': msg.get('id'), 'ok': True})
        elif cmd in ('analyse', 'configure'):
            answer = on_arrival(msg)
            if answer:
                send_message({'id': msg.get('id'), **answer})
                continue
            if cmd == 'analyse':
                searches.arrived(msg)
            engine_queue.put(msg)
        else:
            threading.Thread(target=handle, args=(commands, msg), daemon=True).start()
    try:
        on_close()
    except Exception:
        pass
    # Without finalizing: a thread may still be mid-write on stdout, and the interpreter, flushing it on
    # the way out, fails to take its lock and aborts -- a real "Python quit unexpectedly" crash report.
    os._exit(0)

# --- a UCI engine on a pipe ---------------------------------------------------- #
class UciPipe:
    """The engines python-chess has no board for. Every wait has a limit, and an engine that passes it is
    killed: readline() cannot be timed out, and an engine that went silent held the worker for good."""
    def __init__(self):
        self.proc = None
        self._broken = False   # its pipe has ended, so it is dying by itself
        self._tail = []
        self._drain = None

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def start(self, argv, cwd, limit_s, on_line=None):
        """Launches the engine and says `uci`. False if no `uciok` came."""
        import subprocess
        # CREATE_NO_WINDOW: without it Windows opens a console in front of the game on every launch.
        flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) if sys.platform == 'win32' else 0
        self.proc = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True, bufsize=1, creationflags=flags)
        self._broken = False
        # stderr is KEPT (its last lines): an engine that dies says why only there. Drained on a thread,
        # so a chatty engine never blocks on a full pipe.
        self._tail = collections.deque(maxlen=20)
        self._drain = threading.Thread(target=self._tail.extend, args=(self.proc.stderr,), daemon=True)
        self._drain.start()
        self.send('uci')
        return self.read_until('uciok', limit_s, on_line) is not None

    def send(self, line):
        try:
            self.proc.stdin.write(line + '\n')
            self.proc.stdin.flush()
        except OSError:
            self._broken = True   # the read that follows returns None

    def set_option(self, name, value):
        if isinstance(value, bool):
            value = 'true' if value else 'false'
        self.send(f'setoption name {name} value {value}')

    def read_until(self, first_word, limit_s, on_line=None):
        """Engine lines up to the one starting with `first_word`, or the one for which `on_line` returned
        True. `on_line` sees every line. None if the engine died or passed `limit_s` seconds."""
        watchdog = threading.Timer(limit_s, self.proc.kill)
        watchdog.daemon = True
        watchdog.start()
        try:
            while True:
                line = self.proc.stdout.readline()
                if line == '':
                    self._broken = True
                    return None
                line = line.strip()
                if (on_line and on_line(line)) or line.split(' ', 1)[0] == first_word:
                    return line
        finally:
            watchdog.cancel()

    def kill(self):
        """Ends the engine, so that the next request starts a new one. Returns its last words, '' if none."""
        try:
            if self._broken:
                self.proc.wait(timeout=2)   # let it finish its traceback
        except Exception:   # it did not end
            pass
        try:
            self.proc.kill()
            self.proc.wait(timeout=5)
        except Exception:
            pass
        self._drain.join(2)
        return ' | '.join(l.strip() for l in list(self._tail) if l.strip())[-600:]
