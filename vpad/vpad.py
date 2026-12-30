#!/usr/bin/env python3
"""vpad - turn any gamepad(s) into virtual Xbox 360 pads, configured from a local web page.

Layer 1 (layout): which physical control sits at each Xbox 360 position (learned by pressing it).
Layer 2 (swap):   drag boxes on the web page to swap what two positions do; click to disable one.
Every physical control is read as a 0..1 signal (button 0/1, stick half = deflection), and every
Xbox control is written from such a signal: axis->axis keeps full precision, axis->button uses
a 75% press / 50% release threshold, button->axis gives full deflection.
Mapping is active only while this program runs (Ctrl-C removes the virtual pads).
"""
import argparse, glob, json, os, pwd, re, secrets, select, signal, socket, socketserver, subprocess, sys, threading, time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.realpath(__file__))

if os.geteuid() != 0:                       # need /dev/uinput and exclusive grab of the pad
    os.execvp("sudo", ["sudo", "-E", sys.executable, os.path.realpath(__file__)] + sys.argv[1:])

import evdev
from evdev import ecodes as E, UInput, AbsInfo

LOCK = threading.RLock()
VIRT_NAME = "Xbox 360 Virtual Pad"

# ---------------------------------------------------------------- Xbox 360 layout
# id, label, kind (btn = button, trig = analog trigger, dpad = hat direction, axis = stick half)
SLOTS = [
    ("lt", "LT", "trig"), ("lb", "LB", "btn"), ("rb", "RB", "btn"), ("rt", "RT", "trig"),
    ("dup", "D-pad ↑", "dpad"), ("ddown", "D-pad ↓", "dpad"), ("dleft", "D-pad ←", "dpad"), ("dright", "D-pad →", "dpad"),
    ("y", "Y", "btn"), ("x", "X", "btn"), ("b", "B", "btn"), ("a", "A", "btn"),
    ("back", "Back", "btn"), ("guide", "Guide", "btn"), ("start", "Start", "btn"),
    ("l3", "L3 (click)", "btn"), ("r3", "R3 (click)", "btn"),
    ("ls_u", "L-stick ↑", "axis"), ("ls_d", "L-stick ↓", "axis"), ("ls_l", "L-stick ←", "axis"), ("ls_r", "L-stick →", "axis"),
    ("rs_u", "R-stick ↑", "axis"), ("rs_d", "R-stick ↓", "axis"), ("rs_l", "R-stick ←", "axis"), ("rs_r", "R-stick →", "axis"),
]
SLOT_IDS = [s[0] for s in SLOTS]
PAIRS = {"dup": "ddown", "ddown": "dup", "dleft": "dright", "dright": "dleft",
         "ls_u": "ls_d", "ls_d": "ls_u", "ls_l": "ls_r", "ls_r": "ls_l",
         "rs_u": "rs_d", "rs_d": "rs_u", "rs_l": "rs_r", "rs_r": "rs_l"}
BTN_CODE = {"a": E.BTN_A, "b": E.BTN_B, "x": E.BTN_X, "y": E.BTN_Y, "lb": E.BTN_TL, "rb": E.BTN_TR,
            "back": E.BTN_SELECT, "start": E.BTN_START, "guide": E.BTN_MODE, "l3": E.BTN_THUMBL, "r3": E.BTN_THUMBR}
# stick halves: (axis code, sign of the evdev value). Up is negative Y, as on a real Xbox pad.
STICK = {"ls_l": (E.ABS_X, -1), "ls_r": (E.ABS_X, 1), "ls_u": (E.ABS_Y, -1), "ls_d": (E.ABS_Y, 1),
         "rs_l": (E.ABS_RX, -1), "rs_r": (E.ABS_RX, 1), "rs_u": (E.ABS_RY, -1), "rs_d": (E.ABS_RY, 1)}
HAT = {"dleft": (E.ABS_HAT0X, -1), "dright": (E.ABS_HAT0X, 1), "dup": (E.ABS_HAT0Y, -1), "ddown": (E.ABS_HAT0Y, 1)}
PRESS, RELEASE = 0.75, 0.50
# ---------------------------------------------------------------- advertised identities
# What the virtual pad claims to be. Games/SDL pick their built-in button layout from VID:PID (and name).
#   face  : evdev codes for A/B/X/Y. Xbox pads report BTN_X for the left button, PS/Nintendo pads use position codes.
#   stick : (min, max) of the stick axes     trig: "abs" = analog ABS_Z/ABS_RZ, "btn" = BTN_TL2/BTN_TR2 (both = both)
#   dpad  : "hat" = ABS_HAT0X/Y, "btn" = BTN_DPAD_*     suffix: append " P<n>" to the name
FACE_XBOX = {"a": E.BTN_A, "b": E.BTN_B, "x": E.BTN_X, "y": E.BTN_Y}
FACE_POS = {"a": E.BTN_SOUTH, "b": E.BTN_EAST, "x": E.BTN_WEST, "y": E.BTN_NORTH}
PROFILES = {
    "xbox360": dict(label="Xbox 360 (045e:028e)", name=VIRT_NAME, vendor=0x045e, product=0x028e, version=0x0110, suffix=True,
                    face=FACE_XBOX, stick=(-32768, 32767), trig=("abs",), dpad="hat"),
    "xboxone": dict(label="Xbox One / Series (045e:02ea)", name="Microsoft X-Box One S pad", vendor=0x045e, product=0x02ea, version=0x0408,
                    suffix=False, face=FACE_XBOX, stick=(-32768, 32767), trig=("abs",), dpad="hat"),
    "ps4": dict(label="PlayStation 4 DualShock 4 (054c:09cc)", name="Wireless Controller", vendor=0x054c, product=0x09cc, version=0x8111,
                suffix=False, face=FACE_POS, stick=(0, 255), trig=("abs", "btn"), dpad="hat"),
    "ps5": dict(label="PlayStation 5 DualSense (054c:0ce6)", name="DualSense Wireless Controller", vendor=0x054c, product=0x0ce6, version=0x8111,
                suffix=False, face=FACE_POS, stick=(0, 255), trig=("abs", "btn"), dpad="hat"),
    "switch": dict(label="Nintendo Switch Pro (057e:2009)", name="Pro Controller", vendor=0x057e, product=0x2009, version=0x8111,
                   suffix=False, face=FACE_POS, stick=(-32767, 32767), trig=("btn",), dpad="btn"),
}
CUSTOM = "custom"
DEFAULT_IDENT = {"profile": "xbox360"}
COMMON_BTN = {"lb": E.BTN_TL, "rb": E.BTN_TR, "back": E.BTN_SELECT, "start": E.BTN_START, "guide": E.BTN_MODE,
              "l3": E.BTN_THUMBL, "r3": E.BTN_THUMBR}
DPAD_BTN = {"dup": E.BTN_DPAD_UP, "ddown": E.BTN_DPAD_DOWN, "dleft": E.BTN_DPAD_LEFT, "dright": E.BTN_DPAD_RIGHT}

def clean_ident(d):
    """Validate an identity dict from the config file or the web page; returns a normalised dict or None."""
    try:
        p = d.get("profile")
        if p in PROFILES: return {"profile": p}
        if p == CUSTOM:
            base = d.get("base") if d.get("base") in PROFILES else "xbox360"
            vid, pid = int(str(d["vendor"]), 16), int(str(d["product"]), 16)
            name = str(d.get("name") or "").strip()[:60]
            if not (0 <= vid <= 0xffff and 0 <= pid <= 0xffff and name): return None
            return {"profile": CUSTOM, "base": base, "name": name, "vendor": "%04x" % vid, "product": "%04x" % pid}
    except (KeyError, ValueError, TypeError, AttributeError):
        pass
    return None

def resolve_ident(ident):
    """identity dict -> full profile dict (with the derived button map and uinput capabilities)."""
    if ident.get("profile") == CUSTOM:
        P = dict(PROFILES[ident["base"]], name=ident["name"], vendor=int(ident["vendor"], 16), product=int(ident["product"], 16), suffix=False)
    else:
        P = dict(PROFILES[ident["profile"]])
    P["btn"] = dict(P["face"], **COMMON_BTN)
    keys = list(P["btn"].values())
    if "btn" in P["trig"]: keys += [E.BTN_TL2, E.BTN_TR2]
    if P["dpad"] == "btn": keys += list(DPAD_BTN.values())
    lo, hi = P["stick"]
    c = (lo + hi + 1) // 2
    ai = lambda: AbsInfo(c, lo, hi, (hi - lo) // 4096, (hi - lo) // 512, 0)
    absl = [(E.ABS_X, ai()), (E.ABS_Y, ai()), (E.ABS_RX, ai()), (E.ABS_RY, ai())]
    if "abs" in P["trig"]: absl += [(E.ABS_Z, AbsInfo(0, 0, 255, 0, 0, 0)), (E.ABS_RZ, AbsInfo(0, 0, 255, 0, 0, 0))]
    if P["dpad"] == "hat": absl += [(E.ABS_HAT0X, AbsInfo(0, -1, 1, 0, 0, 0)), (E.ABS_HAT0Y, AbsInfo(0, -1, 1, 0, 0, 0))]
    P["caps"] = {E.EV_KEY: keys, E.EV_ABS: absl}
    P["center"] = c
    return P


# ---------------------------------------------------------------- helpers
def real_user():
    name = os.environ.get("SUDO_USER") or "root"
    try: return pwd.getpwnam(name)
    except KeyError: return pwd.getpwnam("root")

USER = real_user()
CONF_DIR = os.path.join(USER.pw_dir, ".config", "vpad")

def parse_token(tok):
    """'BTN_X' -> ('k', code); 'ABS_RZ:+' -> ('a', code, +1/-1); None if invalid."""
    if not isinstance(tok, str): return None
    if tok.startswith("ABS_") and tok[-2:] in (":+", ":-"):
        code = E.ecodes.get(tok[:-2])
        return ("a", code, 1 if tok[-1] == "+" else -1) if isinstance(code, int) else None
    if tok.startswith(("BTN_", "KEY_")):
        code = E.ecodes.get(tok)
        return ("k", code) if isinstance(code, int) else None
    return None

def key_name(code):
    n = E.bytype[E.EV_KEY].get(code)
    if isinstance(n, list):
        pref = [x for x in n if x.startswith("BTN_") and x not in ("BTN_JOYSTICK", "BTN_GAMEPAD", "BTN_MISC", "BTN_MOUSE", "BTN_DIGI", "BTN_WHEEL", "BTN_TRIGGER_HAPPY")]
        n = (pref or n)[0]
    return n or "KEY_%d" % code

def abs_name(code):
    n = E.bytype[E.EV_ABS].get(code)
    return n[0] if isinstance(n, list) else n

def is_pad(dev):
    if dev.name.startswith(VIRT_NAME) or dev.phys == "vpad": return False
    caps = dev.capabilities()
    keys, absx = caps.get(E.EV_KEY, []), dict(caps.get(E.EV_ABS, []))
    return any(0x120 <= k <= 0x13f for k in keys) and (E.ABS_X in absx or E.ABS_HAT0X in absx)

def chown_user(path):
    try: os.chown(path, USER.pw_uid, USER.pw_gid)
    except OSError: pass

# generic USB pads (PS2/PSX adapters etc.) list buttons in this order; observed on the Twin USB Gamepad
GENERIC_ORDER = ["y", "b", "a", "x", "lb", "rb", "lt", "rt", "back", "start", "l3", "r3"]

def guess_layout(keys, absn):
    """Best-effort starting layout; the user only corrects what is wrong."""
    L = {}
    if E.BTN_SOUTH in keys and E.ABS_RX in absn:          # Xbox / PlayStation style evdev pad: identity
        for s, c in BTN_CODE.items():
            if c in keys: L[s] = key_name(c)
        for s, (ax, sg) in STICK.items(): L[s] = "%s:%s" % (abs_name(ax), "+" if sg > 0 else "-")
        for s, ax in (("lt", E.ABS_Z), ("rt", E.ABS_RZ)):
            if ax in absn: L[s] = abs_name(ax) + ":+"
        if "lt" not in L and E.BTN_TL2 in keys: L["lt"] = "BTN_TL2"
        if "rt" not in L and E.BTN_TR2 in keys: L["rt"] = "BTN_TR2"
    else:
        btns = sorted(k for k in keys if E.BTN_JOYSTICK <= k < E.BTN_DIGI)
        for s, c in zip(GENERIC_ORDER, btns): L[s] = key_name(c)
        if E.ABS_X in absn and E.ABS_Y in absn:
            L.update({"ls_l": "ABS_X:-", "ls_r": "ABS_X:+", "ls_u": "ABS_Y:-", "ls_d": "ABS_Y:+"})
        if E.ABS_RX in absn and E.ABS_RY in absn: rx, ry = "RX", "RY"
        elif E.ABS_Z in absn and E.ABS_RZ in absn: rx, ry = "RZ", "Z"
        else: rx = ry = None
        if rx: L.update({"rs_l": "ABS_%s:-" % rx, "rs_r": "ABS_%s:+" % rx, "rs_u": "ABS_%s:-" % ry, "rs_d": "ABS_%s:+" % ry})
    if E.ABS_HAT0X in absn:
        L.update({"dleft": "ABS_HAT0X:-", "dright": "ABS_HAT0X:+", "dup": "ABS_HAT0Y:-", "ddown": "ABS_HAT0Y:+"})
    elif E.BTN_DPAD_UP in keys:
        L.update({"dup": "BTN_DPAD_UP", "ddown": "BTN_DPAD_DOWN", "dleft": "BTN_DPAD_LEFT", "dright": "BTN_DPAD_RIGHT"})
    return L

# ---------------------------------------------------------------- one physical node + its virtual pad
class Pad:
    def __init__(self, model, index, path, number):
        self.model, self.index, self.path, self.number = model, index, path, number
        self.dev = evdev.InputDevice(path)
        self.ui = None
        self.alive = True
        self.dev.grab()
        self.ranges, self.abs, self.keys = {}, {}, set(self.dev.active_keys())
        for code, info in self.dev.capabilities().get(E.EV_ABS, []):
            lo, hi, rest = info.min, info.max, info.value
            center = (lo + hi + 1) // 2
            span = max(1, hi - lo)
            if abs(rest - center) <= 0.03 * span: mid = rest          # centred stick: rest reads exactly 0
            elif rest - lo <= 0.1 * span: mid = lo                    # one-sided (trigger-like) axis, rest at min
            elif hi - rest <= 0.1 * span: mid = hi
            else: mid = center
            self.ranges[code] = (lo, hi, mid)
            self.abs[code] = rest
        self.prof = P = model.prof
        self.ui = UInput(P["caps"], name=self.vname(), vendor=P["vendor"], product=P["product"],
                         version=P["version"], bustype=E.BUS_USB, phys="vpad")
        self.dig, self.last = {}, {}
        self.ins, self.outs = {}, {}
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.thread.start()

    # -- reading signals
    def sig(self, tok):
        if tok is None: return 0.0
        if tok[0] == "k": return 1.0 if tok[1] in self.keys else 0.0
        _, code, sign = tok
        r = self.ranges.get(code)
        if not r: return 0.0
        lo, hi, mid = r
        v = self.abs.get(code, mid)
        d = (v - mid) if sign > 0 else (mid - v)
        den = (hi - mid) if sign > 0 else (mid - lo)
        return min(1.0, max(0.0, d / den)) if den > 0 and d > 0 else 0.0

    def preview(self, layout):
        """live 0..1 signal per slot for an arbitrary layout (used by the editor for a scope that is not active)"""
        out = {}
        for s, t in layout.items():
            tok = parse_token(t)
            v = tok and self.sig(tok)
            if v: out[s] = v
        return out

    def held(self):
        """names of the physical controls pressed right now (buttons and stick/trigger halves), for the editor"""
        out = [key_name(c) for c in self.keys if key_name(c)]
        for c in self.ranges:
            for sign in (1, -1):
                if self.sig(("a", c, sign)) >= 0.6: out.append("%s:%s" % (abs_name(c), "+" if sign > 0 else "-"))
        return sorted(out)

    def idle(self):
        return not self.keys and all(self.sig(("a", c, s)) < 0.3 for c in self.ranges for s in (1, -1))

    # -- output
    def compute(self):
        m = self.model
        tsig = dict.fromkeys(SLOT_IDS, 0.0)
        ins = {}
        for s, tok in m.e_comp.items():
            v = self.sig(tok)
            if v: ins[s] = v
            if s in m.e_disabled or m.learn or time.time() < m.mute_until: continue      # learning: output stays neutral so the UI does not navigate
            tsig[m.e_perm.get(s, s)] = v
        self.ins, self.outs = ins, {k: v for k, v in tsig.items() if v}
        P = self.prof
        out = {}
        for t, code in P["btn"].items():
            out[(E.EV_KEY, code)] = int(self.digital(t, tsig[t]))
        for t, ax, bt in (("lt", E.ABS_Z, E.BTN_TL2), ("rt", E.ABS_RZ, E.BTN_TR2)):
            if "abs" in P["trig"]: out[(E.EV_ABS, ax)] = int(round(tsig[t] * 255))
            if "btn" in P["trig"]: out[(E.EV_KEY, bt)] = int(self.digital(t, tsig[t]))
        lo, hi = P["stick"]; c = P["center"]
        for a, neg, pos in ((E.ABS_X, "ls_l", "ls_r"), (E.ABS_Y, "ls_u", "ls_d"),
                            (E.ABS_RX, "rs_l", "rs_r"), (E.ABS_RY, "rs_u", "rs_d")):
            d = tsig[pos] - tsig[neg]
            out[(E.EV_ABS, a)] = max(lo, min(hi, c + int(round(d * (hi - c if d >= 0 else c - lo)))))
        dl, dr, du, dd = (int(self.digital(k, tsig[k])) for k in ("dleft", "dright", "dup", "ddown"))
        if P["dpad"] == "hat":
            out[(E.EV_ABS, E.ABS_HAT0X)] = dr - dl
            out[(E.EV_ABS, E.ABS_HAT0Y)] = dd - du
        else:
            for k, v in (("dleft", dl), ("dright", dr), ("dup", du), ("ddown", dd)): out[(E.EV_KEY, DPAD_BTN[k])] = v
        return out

    def digital(self, t, v):
        st = self.dig.get(t, False)
        if v >= PRESS: st = True
        elif v <= RELEASE: st = False
        self.dig[t] = st
        return st

    def vname(self):
        return "%s P%d" % (self.prof["name"], self.number) if self.prof["suffix"] else self.prof["name"]

    def sync(self):
        try:
            changed = False
            for (typ, code), val in self.compute().items():
                if self.last.get((typ, code)) != val:
                    self.last[(typ, code)] = val
                    self.ui.write(typ, code, val)
                    changed = True
            if changed: self.ui.syn()
        except OSError:
            self.alive = False

    # -- event loop
    def loop(self):
        fd = self.dev.fd
        while self.alive and self.model.running:
            try:
                if not select.select([fd], [], [], 0.3)[0]: continue
                events = list(self.dev.read())
            except BlockingIOError:
                continue
            except (OSError, ValueError):
                self.alive = False
                break
            with LOCK:
                for ev in events:
                    if ev.type == E.EV_KEY and ev.value in (0, 1):
                        (self.keys.add if ev.value else self.keys.discard)(ev.code)
                        self.model.learn_event(self, ("k", ev.code) if ev.value else ("r",))
                    elif ev.type == E.EV_ABS and ev.code in self.ranges:
                        self.abs[ev.code] = ev.value
                        self.model.learn_event(self, ("a", ev.code, 0))
                    elif ev.type == E.EV_SYN and ev.code == E.SYN_REPORT:
                        self.sync()

    def close(self):
        self.alive = False
        for f in (lambda: self.dev.ungrab(), lambda: self.dev.close(), lambda: self.ui and self.ui.close()):
            try: f()
            except Exception: pass

# ---------------------------------------------------------------- one pad model (VID:PID) = one config
class Model:
    def __init__(self, mid, name, caps):
        self.id, self.name, self.caps = mid, name, caps
        self.guessed = False
        self.pads, self.paths, self.base, self.error = [], None, 0, ""
        self.running = True
        self.rev = 1
        self.mute_until = 0.0                # UI lease: pad output stays neutral until then (the UI renews it while its chord-navigation page is open)
        self.learn = None                    # {"slot":..., "wait": bool}
        self.layout, self.perm, self.disabled = {}, {}, set()
        self.ident = dict(DEFAULT_IDENT)
        self.games = {}                      # per-game overrides: {"<id>": {layout?, perm?+disabled?, identity?, excluded?}}
        self.ctx = None                      # game currently running (None = the UI itself) -> which scope is live
        self.e_comp, self.e_perm, self.e_disabled, self.e_ident, self.excluded = {}, {}, set(), dict(DEFAULT_IDENT), False
        self.enabled = True                  # False = hook released: real pad exposed, no virtual pad (not saved)
        self.comp = {}
        self.load()

    # -- config
    @property
    def file(self): return os.path.join(CONF_DIR, self.id + ".json")

    def load(self):
        try:
            with open(self.file) as f: c = json.load(f)
            self.layout = {k: v for k, v in c.get("layout", {}).items() if k in SLOT_IDS and parse_token(v)}
            self.perm = c.get("perm", {})
            self.disabled = set(c.get("disabled", []))
            self.guessed = bool(c.get("guessed"))
            self.ident = clean_ident(c.get("identity") or {}) or dict(DEFAULT_IDENT)
            self.games = self.clean_games(c.get("games"))
        except (OSError, ValueError):
            self.layout = self.import_old() or self.guess()
            self.guessed = bool(self.layout)
            if self.layout: self.save()
        self.perm = self.perm if self.valid_perm(self.perm) else {}
        self.refresh()

    @staticmethod
    def valid_perm(p):
        return isinstance(p, dict) and set(p) <= set(SLOT_IDS) and \
            sorted(p.get(s, s) for s in SLOT_IDS) == sorted(SLOT_IDS)

    def import_old(self):
        """Convert a ~/.config/gamepad-map/VID_PID.map written by the older evsieve script."""
        try: lines = open(os.path.join(USER.pw_dir, ".config", "gamepad-map", self.id + ".map")).read().split()
        except OSError: return None
        old = dict(l.split("=", 1) for l in lines if "=" in l)
        def tok(v, flip=False):
            p = v.split(",")[0].split(":")
            if p[0] == "btn": return "BTN_" + p[1].upper()
            if p[0] == "abs":
                sg = p[2] if len(p) > 2 else "+"
                if flip: sg = "-" if sg == "+" else "+"
                return "ABS_%s:%s" % (p[1].upper(), sg)
        out = {}
        names = {"south": "a", "east": "b", "west": "x", "north": "y", "tl": "lb", "tr": "rb", "lt": "lt", "rt": "rt",
                 "thumbl": "l3", "thumbr": "r3", "select": "back", "start": "start",
                 "dup": "dup", "ddown": "ddown", "dleft": "dleft", "dright": "dright"}
        for o, n in names.items():
            if o in old and tok(old[o]): out[n] = tok(old[o])
        for o, (neg, pos) in (("lsx", ("ls_l", "ls_r")), ("lsy", ("ls_u", "ls_d")), ("rsx", ("rs_l", "rs_r")), ("rsy", ("rs_u", "rs_d"))):
            if o in old and old[o].startswith("abs"):    # old: the learned direction was right / down (= positive)
                out[pos], out[neg] = tok(old[o]), tok(old[o], True)
        return {k: v for k, v in out.items() if parse_token(v)} or None

    def guess(self):
        return guess_layout(self.caps["keys"], self.caps["abs"])

    def save(self):
        os.makedirs(CONF_DIR, exist_ok=True); chown_user(CONF_DIR)
        with open(self.file, "w") as f:
            json.dump({"name": self.name, "guessed": self.guessed, "layout": self.layout, "perm": self.perm, "disabled": sorted(self.disabled), "identity": self.ident, "games": self.games}, f, indent=1)
        chown_user(self.file)

    @property
    def prof(self): return resolve_ident(self.e_ident)

    @classmethod
    def clean_games(cls, raw):
        out = {}
        for gid, g in (raw or {}).items() if isinstance(raw, dict) else []:
            if not isinstance(g, dict): continue
            e = {}
            if isinstance(g.get("layout"), dict):
                e["layout"] = {k: v for k, v in g["layout"].items() if k in SLOT_IDS and parse_token(v)}
            if cls.valid_perm(g.get("perm")):
                e["perm"] = {k: v for k, v in g["perm"].items() if k != v}
                e["disabled"] = [x for x in g.get("disabled", []) if x in SLOT_IDS]
            if clean_ident(g.get("identity") or {}): e["identity"] = clean_ident(g["identity"])
            if g.get("excluded"): e["excluded"] = True
            if isinstance(g.get("off"), list): e["off"] = [k for k in g["off"] if k in ("layout", "mapping", "identity")]
            out[str(gid)] = e
        return out

    # -- scopes: "default" (all games / the UI) or a game id. A game entry overrides layout, mapping and identity separately.
    def entry(self, scope, create=False):
        if scope in (None, "default"): return None
        g = self.games.get(scope)
        if g is None and create: g = self.games[scope] = {}
        return g

    @staticmethod
    def uses(g, key):
        """does this game entry hold its own <key> AND currently use it? (unchecking keeps the data, it just stops being used)"""
        return {"layout": "layout", "mapping": "perm", "identity": "identity"}[key] in g and key not in g.get("off", ())

    def get_layout(self, scope):
        g = self.entry(scope) or {}
        return g["layout"] if self.uses(g, "layout") else self.layout

    def get_mapping(self, scope):
        g = self.entry(scope) or {}
        return (g["perm"], set(g["disabled"])) if self.uses(g, "mapping") else (self.perm, self.disabled)

    def get_ident(self, scope):
        g = self.entry(scope) or {}
        return (g.get("identity") if self.uses(g, "identity") else None) or self.ident

    def set_layout(self, scope, layout):
        g = self.entry(scope, True) if scope not in (None, "default") else None
        if g is None: self.layout = layout
        else: g["layout"] = layout; self.use(g, "layout")

    @staticmethod
    def use(g, key, on=True):
        off = set(g.get("off", ()))
        (off.discard if on else off.add)(key)
        if off: g["off"] = sorted(off)
        else: g.pop("off", None)

    def own_layout(self, scope):
        """layout dict that may be edited in place for this scope (a game gets a private copy of the default first)"""
        g = self.entry(scope, True) if scope not in (None, "default") else None
        if g is None: return self.layout
        if "layout" not in g: g["layout"] = dict(self.layout)
        self.use(g, "layout")
        return g["layout"]

    def set_mapping(self, scope, perm, dis):
        g = self.entry(scope, True) if scope not in (None, "default") else None
        if g is None: self.perm, self.disabled = perm, set(dis)
        else: g["perm"], g["disabled"] = perm, sorted(dis); self.use(g, "mapping")

    def set_ident(self, scope, ident):
        g = self.entry(scope, True) if scope not in (None, "default") else None
        if g is None: self.ident = ident
        else: g["identity"] = ident; self.use(g, "identity")

    def refresh(self):
        """recompute the live config for the current context; rebuild the virtual pads only if identity/exclusion changed"""
        ctx = self.ctx
        g = self.games.get(ctx) or {} if ctx else {}
        lay = self.get_layout(ctx)
        self.e_comp = {s: parse_token(t) for s, t in lay.items() if parse_token(t)}
        self.e_perm, self.e_disabled = self.get_mapping(ctx)
        ident, excl = self.get_ident(ctx), bool(g.get("excluded"))
        was = (self.e_ident, self.excluded)
        self.e_ident, self.excluded = ident, excl
        if not self.pads and self.paths is None and was == (ident, excl): return
        if excl and not was[1]:
            for p in self.pads: p.close()
            self.pads, self.paths = [], None                     # hook released for this game: real pad exposed as is
        elif was != (ident, excl) and self.pads:
            self.rebuild(self.paths or [p.path for p in self.pads], self.base or 1)
        elif was[1] and not excl:
            MGR.scan()
        else:
            for p in self.pads: p.sync()

    def changed(self):
        self.rev += 1
        self.save()
        self.refresh()

    def set_context(self, ctx):
        self.ctx = ctx; self.learn = None; self.rev += 1
        self.refresh()

    # -- learning
    def learn_event(self, pad, raw):
        L = self.learn
        if not L: return
        if L["wait"]:                                   # the control that started the learning may still be held: wait for the release
            if pad.idle(): L["wait"] = False
            return
        if raw[0] == "r": return
        tok = None
        if raw[0] == "k": tok = key_name(raw[1])
        else:
            for sign in (1, -1):
                if pad.sig(("a", raw[1], sign)) >= 0.6: tok = "%s:%s" % (abs_name(raw[1]), "+" if sign > 0 else "-")
        if not tok: return
        self.commit_learn(L, tok)

    def commit_learn(self, L, tok):
        s = L["slot"]
        lay = self.own_layout(L.get("scope"))
        if tok is None: lay.pop(s, None)
        else:
            for k in [k for k, v in lay.items() if v == tok and k != s]: del lay[k]       # one physical control drives one slot only
            lay[s] = tok
            o = PAIRS.get(s)
            if tok.startswith("ABS_") and o and o not in lay:
                lay[o] = tok[:-1] + ("-" if tok[-1] == "+" else "+")
        self.learn = None
        if L.get("scope") in (None, "default"): self.guessed = False
        self.changed()

    # -- pads
    def rebuild(self, paths, base=1):
        with LOCK:
            for p in self.pads: p.close()
            self.pads, self.error = [], ""
            try:
                for i, path in enumerate(paths): self.pads.append(Pad(self, i, path, base + i))
                self.paths, self.base = list(paths), base
                for p in self.pads: p.sync()
            except OSError as e:
                for p in self.pads: p.close()
                self.pads, self.paths = [], None
                self.error = "cannot grab %s: %s%s" % (path, e.strerror or e, " (another remapper still running?)" if e.errno == 16 else "")
            self.rev += 1

    def view(self, scope=None):
        scope = None if scope in (None, "default") else str(scope)
        g = self.games.get(scope) or {} if scope else {}
        perm, dis = self.get_mapping(scope)
        return {"id": self.id, "name": self.name, "rev": self.rev, "layout": self.get_layout(scope), "perm": perm,
                "disabled": sorted(dis), "guessed": self.guessed if not scope else False,
                "learn": self.learn and self.learn["slot"], "error": self.error,
                "identity": self.get_ident(scope), "enabled": self.enabled,
                "scope": scope or "default", "context": self.ctx, "excluded": bool(g.get("excluded")),
                "own": {k: self.uses(g, k) for k in ("layout", "mapping", "identity")},
                "games": sorted(self.games), "layout_complete": len(self.get_layout(scope)),
                "pads": [{"node": p.path, "virtual": p.vname()} for p in self.pads]}

# ---------------------------------------------------------------- manager
class Manager:
    def __init__(self):
        self.models = {}
        self.stop = threading.Event()

    def scan(self):
        found = {}
        for path in evdev.list_devices():
            try:
                d = evdev.InputDevice(path)
                if is_pad(d):
                    mid = "%04x_%04x" % (d.info.vendor, d.info.product)
                    cp = d.capabilities()
                    caps = {"keys": set(cp.get(E.EV_KEY, [])), "abs": set(c for c, _ in cp.get(E.EV_ABS, []))}
                    found.setdefault(mid, {"name": d.name.strip(), "caps": caps, "paths": []})["paths"].append(path)
                d.close()
            except OSError:
                pass
        with LOCK:
            for mid in list(self.models):
                if mid not in found:
                    m = self.models.pop(mid); m.running = False
                    for p in m.pads: p.close()
            base = 1
            for mid in sorted(found):
                f = found[mid]
                paths = sorted(f["paths"], key=lambda p: int(re.sub(r"\D", "", p) or 0))
                m = self.models.get(mid)
                if not m: m = self.models[mid] = Model(mid, f["name"], f["caps"])
                if not m.enabled or m.excluded: continue
                dead = any(not p.alive for p in m.pads)
                if m.paths != paths or m.base != base or dead: m.rebuild(paths, base)
                base += len(paths)

    def run(self):
        while not self.stop.is_set():
            try: self.scan()
            except Exception as e: print("scan error:", e, file=sys.stderr)
            self.stop.wait(2)

    def shutdown(self):
        self.stop.set()
        with LOCK:
            for m in self.models.values():
                m.running = False
                for p in m.pads: p.close()

MGR = Manager()
TOKEN = secrets.token_urlsafe(16)

# ---------------------------------------------------------------- web server
def snapshot(scope=None):
    """live state for the editor; 'i' = signals of the controls of the scope being edited (even if it is not the active one)"""
    with LOCK:
        out = {}
        for m in MGR.models.values():
            lay = m.get_layout(scope)
            out[m.id] = {"rev": m.rev, "learn": m.learn and m.learn["slot"], "error": m.error, "ctx": m.ctx, "excluded": m.excluded,
                         "p": [{"k": p.held(), "i": {k: round(v, 3) for k, v in p.preview(lay).items()}, "o": {k: round(v, 3) for k, v in p.outs.items()}} for p in m.pads]}
        return out

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def ok(self):
        if not self.client_address: return True          # unix socket: protected by file permissions
        host = (self.headers.get("Host") or "").split(":")[0]
        q = parse_qs(urlparse(self.path).query)
        return host in ("127.0.0.1", "localhost") and (q.get("t", [""])[0] == TOKEN or self.headers.get("X-Token") == TOKEN)

    def scope(self):
        return parse_qs(urlparse(self.path).query).get("scope", [None])[0]

    def send(self, code, body, ctype="application/json"):
        b = body if isinstance(body, bytes) else body.encode()
        self.send_response(code); self.send_header("Content-Type", ctype); self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store"); self.end_headers(); self.wfile.write(b)

    def do_GET(self):
        if not self.ok(): return self.send(403, '{"error":"forbidden"}')
        path = urlparse(self.path).path
        if path == "/":
            html = open(os.path.join(HERE, "web", "index.html"), encoding="utf-8").read().replace("__TOKEN__", TOKEN)
            return self.send(200, html, "text/html; charset=utf-8")
        if path == "/joystick.webp":
            return self.send(200, open(os.path.join(HERE, "web", "joystick.webp"), "rb").read(), "image/webp")
        if path == "/api/state":
            with LOCK:
                return self.send(200, json.dumps({"slots": SLOTS, "pairs": PAIRS, "profiles": {k: v["label"] for k, v in PROFILES.items()}, "models": [m.view(self.scope()) for m in MGR.models.values()]}))
        if path == "/api/stream":
            self.send_response(200); self.send_header("Content-Type", "text/event-stream"); self.send_header("Cache-Control", "no-store"); self.end_headers()
            last = None
            try:
                while not MGR.stop.is_set():
                    s = json.dumps(snapshot(self.scope()))
                    if s != last:
                        self.wfile.write(("data: %s\n\n" % s).encode()); self.wfile.flush(); last = s
                    else:
                        time.sleep(0.03); continue
                    time.sleep(0.03)
            except OSError:
                pass
            return
        self.send(404, '{"error":"not found"}')

    def do_POST(self):
        if not self.ok(): return self.send(403, '{"error":"forbidden"}')
        try: d = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError: return self.send(400, '{"error":"bad json"}')
        path = urlparse(self.path).path
        with LOCK:
            if path == "/api/context":                          # which game is running now (None = the UI): switches every pad model's live scope
                g = d.get("game")
                for mm in MGR.models.values(): mm.set_context(None if g in (None, "") else str(g))
                return self.send(200, '{"ok":true}')
            m = MGR.models.get(d.get("model"))
            if not m: return self.send(404, '{"error":"no such pad model"}')
            sc = d.get("scope") if d.get("scope") not in (None, "", "default") else None
            if path == "/api/mute":                              # lease: mute pad output for 3 s (renewed by the UI; lapses by itself if the UI dies)
                m.mute_until = time.time() + (3 if d.get("on") else 0.4)     # on release keep 0.4 s of silence so residual presses do not reach the next page
                return self.send(200, '{"ok":true}')
            if path == "/api/learn":
                s = d.get("slot")
                m.learn = {"slot": s, "scope": sc, "wait": any(not p.idle() for p in m.pads)} if s in SLOT_IDS else None
                m.rev += 1
            elif path == "/api/layout":
                s, t = d.get("slot"), d.get("token")
                if s not in SLOT_IDS or (t is not None and not parse_token(t)): return self.send(400, '{"error":"bad slot/token"}')
                lay = m.own_layout(sc)
                if t is None: lay.pop(s, None)
                else:
                    for k in [k for k, v in lay.items() if v == t and k != s]: del lay[k]
                    lay[s] = t
                if not sc: m.guessed = False
                m.changed()
            elif path == "/api/setlayout":                       # restore a whole layout (used to revert)
                lay = d.get("layout")
                if not isinstance(lay, dict): return self.send(400, '{"error":"layout must be an object"}')
                m.set_layout(sc, {k: v for k, v in lay.items() if k in SLOT_IDS and parse_token(v)}); m.learn = None; m.changed()
            elif path == "/api/clearlayout":
                m.set_layout(sc, {}); m.learn = None
                if not sc: m.guessed = False
                m.changed()
            elif path == "/api/guess":
                lay = m.guess(); m.set_layout(sc, lay); m.learn = None
                if not sc: m.guessed = bool(lay)
                m.changed()
            elif path == "/api/enable":
                m.learn = None
                if d.get("enabled"):
                    m.enabled = True; m.rev += 1
                    MGR.scan()                                  # grab + create virtual pads right now
                else:
                    m.enabled = False
                    for p in m.pads: p.close()
                    m.pads, m.paths, m.error = [], None, ""
                    m.rev += 1
            elif path == "/api/scope":                          # per-game switches: own layout/mapping/identity or inherit, exclude layout
                if sc is None: return self.send(400, '{"error":"scope must be a game id"}')
                g = m.entry(sc, True)
                for k, key in (("layout", "layout"), ("mapping", "perm"), ("identity", "identity")):
                    if k not in (d.get("own") or {}): continue
                    if d["own"][k]:                              # own on: keep earlier edits if any, else start from a copy of the global setting
                        if key not in g:
                            if k == "layout": g["layout"] = dict(m.layout)
                            elif k == "mapping": g["perm"], g["disabled"] = dict(m.perm), sorted(m.disabled)
                            else: g["identity"] = dict(m.ident)
                        m.use(g, k)
                    else: m.use(g, k, False)                     # own off: the data stays saved, the global one is used
                if "excluded" in d:
                    if d["excluded"]: g["excluded"] = True
                    else: g.pop("excluded", None)
                for k, key in (("layout", "layout"), ("mapping", "perm"), ("identity", "identity")):
                    if key not in g: m.use(g, k)                 # nothing saved -> no need to remember the switch
                if not g: m.games.pop(sc, None)
                m.changed()
            elif path == "/api/copy":                           # copy layout/mapping/identity of one scope into others
                src, what = d.get("from"), set(d.get("what") or ["layout", "mapping", "identity"])
                src = None if src in (None, "", "default") else str(src)
                lay, (perm, dis), ident = dict(m.get_layout(src)), m.get_mapping(src), dict(m.get_ident(src))
                for to in d.get("to") or []:
                    to = None if to in (None, "", "default") else str(to)
                    if to == src: continue
                    if "layout" in what: m.set_layout(to, dict(lay))
                    if "mapping" in what: m.set_mapping(to, dict(perm), set(dis))
                    if "identity" in what: m.set_ident(to, dict(ident))
                m.changed()
            elif path == "/api/identity":
                ident = clean_ident(d.get("identity") or {})
                if not ident: return self.send(400, '{"error":"bad identity (need name and hex vendor/product ids)"}')
                m.set_ident(sc, ident); m.learn = None; m.changed()   # refresh() re-creates the uinput devices if it is the live scope
            elif path == "/api/apply":
                perm, dis = d.get("perm", {}), d.get("disabled", [])
                if not Model.valid_perm(perm) or not set(dis) <= set(SLOT_IDS): return self.send(400, '{"error":"perm must be a permutation"}')
                m.set_mapping(sc, {k: v for k, v in perm.items() if k != v}, set(dis)); m.changed()
            else:
                return self.send(404, '{"error":"not found"}')
        self.send(200, '{"ok":true}')

def open_browser(url):
    env = dict(os.environ)
    disp = env.get("DISPLAY")
    socks = sorted(glob.glob("/tmp/.X11-unix/X*"))
    if not disp or (socks and not os.path.exists("/tmp/.X11-unix/X" + disp.split(":")[-1].split(".")[0])):
        disp = ":" + socks[0].rsplit("X", 1)[-1] if socks else ":0"
    env["DISPLAY"] = disp
    uid = USER.pw_uid
    xa = env.get("XAUTHORITY") if env.get("XAUTHORITY") and os.access(env.get("XAUTHORITY", ""), os.R_OK) else None
    for c in [os.path.join(USER.pw_dir, ".Xauthority"), "/run/user/%d/gdm/Xauthority" % uid] + glob.glob("/run/user/%d/xauth_*" % uid):
        if not xa and os.path.exists(c): xa = c
    if xa: env["XAUTHORITY"] = xa
    env["XDG_RUNTIME_DIR"] = "/run/user/%d" % uid
    env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=/run/user/%d/bus" % uid
    env["HOME"] = USER.pw_dir
    try:
        subprocess.Popen(["runuser", "-u", USER.pw_name, "--", "xdg-open", url], env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError as e:
        print("could not open a browser:", e)

def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("-p", "--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true", help="only print the URL")
    ap.add_argument("--socket", help="unix socket for the local API (default /run/user/<uid>/vpad.sock)")
    ap.add_argument("--parent", type=int, help="exit when this PID disappears (used when started by lutris-gamepad-ui)")
    a = ap.parse_args()
    sock = a.socket or os.path.join("/run/user/%d" % USER.pw_uid, "vpad.sock")
    if os.path.exists(sock):                                   # another instance owns the pads?
        try:
            c = socket.socket(socket.AF_UNIX); c.settimeout(1); c.connect(sock); c.close()
            sys.exit("vpad is already running (%s)" % sock)
        except OSError:
            os.unlink(sock)
    usrv = None
    if os.path.isdir(os.path.dirname(sock)):
        usrv = socketserver.ThreadingUnixStreamServer(sock, H); usrv.daemon_threads = True
        os.chown(sock, USER.pw_uid, USER.pw_gid); os.chmod(sock, 0o600)
        threading.Thread(target=usrv.serve_forever, daemon=True).start()
    if a.parent:
        def watch():
            while os.path.exists("/proc/%d" % a.parent): time.sleep(1)
            os.kill(os.getpid(), signal.SIGTERM)
        threading.Thread(target=watch, daemon=True).start()
    srv = None
    for port in range(a.port, a.port + 20):
        try: srv = ThreadingHTTPServer(("127.0.0.1", port), H); break
        except OSError: continue
    if not srv: sys.exit("no free port")
    srv.daemon_threads = True
    url = "http://127.0.0.1:%d/?t=%s" % (srv.server_address[1], TOKEN)
    threading.Thread(target=MGR.run, daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    print("vpad running. Open:", url, "\nCtrl-C stops it and removes the virtual pads.", flush=True)
    if not a.no_browser: open_browser(url)
    try: srv.serve_forever()
    except KeyboardInterrupt: pass
    finally:
        MGR.shutdown()
        if usrv:
            try: os.unlink(sock)
            except OSError: pass
        print("\nstopped, virtual pads removed")

if __name__ == "__main__":
    main()
