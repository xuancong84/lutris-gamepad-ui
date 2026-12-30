# vpad
Turn any gamepad(s) into virtual Xbox 360 pads (045e:028e), configured in a local web page.

## Install
Python 3.8+ and [python-evdev](https://python-evdev.readthedocs.io/) (see `requirements.txt`). vpad re-runs itself as root, so the library must be visible to root:

    sudo apt install python3-evdev          # Debian/Ubuntu
    # or: sudo pip install -r requirements.txt   (add --break-system-packages on PEP 668 systems)
    sudo ln -s "$PWD/vpad.py" /usr/local/bin/vpad   # optional, only to run it by hand; the app does not need it

It needs `/dev/uinput` (root) and uses only the standard library otherwise.

## Use

    vpad            # starts the server (needs root; re-execs via sudo) and opens the default browser
    vpad --no-browser -p 8765

1. **Layout** – learn which physical control sits at each Xbox position ("Learn all"). Stored per pad model in `~/.config/vpad/VID_PID.json`.
2. **Swap** – drag a box onto another to swap their actions (buttons, triggers, d-pad, stick halves, in any combination); click a box to disable it; **Apply** is live.

Signals are 0..1 internally: axis→axis keeps full precision, axis→button presses at 75% and releases at 50%, button→axis is full deflection.
A multi-node pad (e.g. the Twin USB Gamepad) gets one virtual pad per node (P1, P2, …, numbered globally). Ctrl-C removes everything.
Old `~/.config/gamepad-map/*.map` files are imported on first use.

## Per-game settings and the lutris-gamepad-ui integration
Layout, mapping and identity each have a global default and an optional per-game version (unticking the per-game version keeps its data but uses the global one); a game can also be excluded so it sees the raw pad. A local unix-socket API (`/run/user/<uid>/vpad.sock`, `--socket`) plus `--no-browser` and `--parent <pid>` (exit with that process) let the surrounding lutris-gamepad-ui app drive vpad from its "Gamepad Settings" menu, with no browser. While the UI edits a pad, vpad mutes that pad's output (a 3 s lease the UI renews) so the pad can navigate without moving the game.

## Advertised identity
The **Advertise as** dropdown (top bar, per pad model, saved in the config) chooses what the virtual pads claim to be: Xbox 360 (default), Xbox One, PS4, PS5, Nintendo Switch Pro, or *Custom* (your own name, hex VID/PID and one of the layouts). Games pick their button layout from VID:PID, so choose what the game knows best. Changing it re-creates the virtual pads immediately. PS/Switch identities use position-based face-button codes, 0..255 sticks (PS) and digital triggers/d-pad buttons (Switch), as the real Linux drivers do.
