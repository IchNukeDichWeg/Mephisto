import ctypes
import ctypes.util
import sys
import threading
from random import random

import pyautogui
import argparse
from flask import Flask, abort, request
from werkzeug.exceptions import HTTPException

app = Flask(__name__)


# The sites the extension runs on: the panel's fetches carry the SITE's Origin.
ALLOWED_HOSTS = {'www.chess.com', 'lichess.org', 'blitztactics.com', 'taketaketake.com',
                 'www.taketaketake.com', 'tactics.chessbase.com'}


@app.before_request
def _reject_foreign_origins():
    # Only the extension, its sites and no-Origin callers (curl) may drive this server; page script
    # cannot spoof Origin.
    origin = request.headers.get('Origin', '')
    if not origin or origin.startswith('chrome-extension://'):
        return
    host = origin.split('://', 1)[-1].split('/', 1)[0].split(':', 1)[0]
    if host not in ALLOWED_HOSTS:
        return {'error': 'forbidden origin'}, 403


# type=int on all three, or `-d 150` stays a str and every click raises TypeError.
parser = argparse.ArgumentParser(description='A backend to perform simulated clicks for the Mephisto chrome extension.')
parser.add_argument('--port', '-p', dest='port', action='store', type=int, default=8080,
                    help='The port to run the server on. The extension only calls 8080, so any other '
                         'port is for testing by hand. (default: 8080)')
parser.add_argument('--drag-time', '-d', dest='drag_time', action='store', type=int, default=100,
                    help='Time to drag a piece in ms. (default: 100) [with defaults: 100ms - 120ms]')
parser.add_argument('--drag-var', '-v', dest='drag_variance', action='store', type=int, default=20,
                    help='Variance for time to drag a piece in ms. (default: 20)')
args = parser.parse_args()


@app.errorhandler(Exception)
def _error_as_json(e):
    # The panel shows this text, instead of guessing "not running" from a bare 500 page.
    if isinstance(e, HTTPException):
        return {'error': e.description}, e.code
    app.logger.exception('click failed')
    return {'error': f'{type(e).__name__}: {e}'}, 500


def _display_test():
    # ON ANY DISPLAY: the extension sends virtual-desktop coordinates, and pyautogui's size is the
    # primary display only on Windows and macOS. On X11 the root window spans every monitor.
    try:
        if sys.platform == 'win32':
            class POINT(ctypes.Structure):
                _fields_ = [('x', ctypes.c_long), ('y', ctypes.c_long)]
            monitor_from_point = ctypes.windll.user32.MonitorFromPoint
            monitor_from_point.argtypes = [POINT, ctypes.c_uint32]
            monitor_from_point.restype = ctypes.c_void_p
            return lambda x, y: bool(monitor_from_point(POINT(x, y), 0))   # 0 = MONITOR_DEFAULTTONULL
        if sys.platform == 'darwin':
            class CGPoint(ctypes.Structure):
                _fields_ = [('x', ctypes.c_double), ('y', ctypes.c_double)]
            cg = ctypes.CDLL(ctypes.util.find_library('CoreGraphics'))
            cg.CGGetDisplaysWithPoint.argtypes = [CGPoint, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32),
                                                  ctypes.POINTER(ctypes.c_uint32)]
            cg.CGGetDisplaysWithPoint.restype = ctypes.c_int32

            def on_mac_display(x, y):
                ids, n = (ctypes.c_uint32 * 16)(), ctypes.c_uint32(0)
                return cg.CGGetDisplaysWithPoint(CGPoint(x, y), 16, ids, ctypes.byref(n)) == 0 and n.value > 0
            return on_mac_display
    except (AttributeError, OSError, TypeError) as e:
        print(f'NOTE: cannot list the displays ({e}); clicks are limited to the primary display.')
    return lambda x, y: pyautogui.onScreen(x, y)


on_a_display = _display_test()


def _mac_event_access():
    # MACOS DROPS THE CLICKS WITHOUT A WORD until Accessibility is granted, and pyautogui raises
    # nothing. Returns (check, ask): may events be posted now, and a call that raises the OS prompt.
    if sys.platform == 'darwin':
        try:
            cg = ctypes.CDLL(ctypes.util.find_library('CoreGraphics'))
            check, ask = cg.CGPreflightPostEventAccess, cg.CGRequestPostEventAccess   # macOS 10.15+
            check.restype = ask.restype = ctypes.c_bool
            return (lambda: bool(check())), ask
        except (AttributeError, OSError, TypeError):
            pass
    return (lambda: True), (lambda: True)


may_post_events, ask_post_events = _mac_event_access()
MAC_ACCESS_TEXT = ('macOS does not let this program control the mouse. Allow the app running mephisto-clicker.py '
                   'under System Settings > Privacy & Security > Accessibility, then restart it.')


@app.before_request
def _refuse_without_event_access():
    # a 503 makes the panel play the move with its own clicks and show this text
    if request.path.startswith('/perform') and not may_post_events():
        return {'error': MAC_ACCESS_TEXT}, 503


def _target(data, kx, ky):
    # A point off every display is refused (400: the panel plays the move by CDP), not clamped onto
    # another window.
    try:
        x, y = int(data[kx]), int(data[ky])
    except (KeyError, TypeError, ValueError, OverflowError):
        abort(400, f'bad or missing coordinates {kx}, {ky}')
    if not on_a_display(x, y):
        abort(400, f'({x}, {y}) is not on any display, so it was not clicked')
    return x, y


# ONE GESTURE AT A TIME: Flask serves requests on threads, and two overlapping gestures on the one OS
# cursor pulled it away mid-gesture (both presses on one square, or a drag across the board).
gesture_lock = threading.Lock()


def _release_button(**button):
    # NO PRESS IS LEFT OPEN after pyautogui's fail-safe raised between press and release. The
    # fail-safe is off for this call: the pointer is usually still in the corner.
    failsafe, pyautogui.FAILSAFE = pyautogui.FAILSAFE, False
    try:
        pyautogui.mouseUp(**button)
    except Exception:
        app.logger.exception('could not release the mouse button')   # keep the gesture's own error
    finally:
        pyautogui.FAILSAFE = failsafe


def perform_click(x, y):
    duration = (args.drag_variance * random() + args.drag_time) / 1000
    pyautogui.moveTo(x, y, duration=duration)
    try:
        pyautogui.mouseDown()
        pyautogui.mouseUp()
    except BaseException:
        _release_button()
        raise


def perform_move(x0, y0, x1, y1):
    perform_click(x0, y0)
    pyautogui.sleep((args.drag_variance * random() + args.drag_time) / 1000)
    perform_click(x1, y1)


def perform_drag(x0, y0, x1, y1, ms=0):
    # A held-button drag for boards that ignore click-click. The carry lasts at least `ms` (the
    # content script's DRAG_MIN_MS), capped at 2 s.
    pyautogui.moveTo(x0, y0, duration=(args.drag_variance * random() + args.drag_time) / 1000)
    carry = max((args.drag_variance * random() + args.drag_time) / 1000, min(max(ms, 0), 2000) / 1000)
    try:
        pyautogui.dragTo(x1, y1, duration=carry, button='left')
    except BaseException:
        _release_button(button='left')   # dragTo releases only when the whole carry succeeds
        raise


@app.route('/performClick', methods=['POST'])
def perform_click_api():
    data = request.get_json(silent=True) or {}
    target = _target(data, 'x', 'y')
    with gesture_lock:
        perform_click(*target)
    return 'OK'


@app.route('/performMove', methods=['POST'])
def perform_move_api():
    data = request.get_json(silent=True) or {}
    target = (*_target(data, 'x0', 'y0'), *_target(data, 'x1', 'y1'))
    with gesture_lock:
        perform_move(*target)
    return 'OK'


@app.route('/performDrag', methods=['POST'])
def perform_drag_api():
    data = request.get_json(silent=True) or {}
    ms = data.get('ms')
    target = (*_target(data, 'x0', 'y0'), *_target(data, 'x1', 'y1'))
    with gesture_lock:
        perform_drag(*target, ms if isinstance(ms, (int, float)) and ms == ms else 0)
    return 'OK'


if __name__ == '__main__':
    if args.port != 8080:
        print(f'NOTE: the extension only calls port 8080; on port {args.port} it cannot reach this server.')
    if not may_post_events():
        print('WARNING: ' + MAC_ACCESS_TEXT)
        ask_post_events()   # macOS shows its own prompt that opens the right settings page
    app.run(host='127.0.0.1', port=args.port)  # loopback only - never expose on the LAN
