// Bridge to vpad (bundled in ./vpad: a root helper that turns real gamepads into virtual ones).
// vpad is started by this app (via passwordless `sudo -n python3`), lives only as long as the app, and is reached
// over a unix socket in the user's runtime dir, so no root code runs inside Electron.
// Needs python3 + python3-evdev on the machine. LUTRIS_GAMEPAD_UI_VPAD_BIN can point to an external vpad instead.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");

const { getMainWindow } = require("./state.cjs");
const { logError, logInfo, logWarn } = require("./utils.cjs");

const SOCKET_PATH = `/run/user/${process.getuid()}/vpad.sock`;
const VPAD_BIN = process.env.LUTRIS_GAMEPAD_UI_VPAD_BIN || null;

// The AppImage mount is a FUSE mount that root cannot read, so the bundled files are copied (when changed) to
// ~/.local/share/lutris-gamepad-ui/vpad and run from there.
function stageBundledVpad() {
  const candidates = [
    path.join(process.resourcesPath ?? "", "vpad"),
    path.join(__dirname, "..", "vpad"),
  ];
  const source = candidates.find((dir) =>
    fs.existsSync(path.join(dir, "vpad.py")),
  );
  if (!source) throw new Error("bundled vpad not found");
  const target = path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
    "lutris-gamepad-ui",
    "vpad",
  );
  const copyDir = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isDirectory()) copyDir(src, dst);
      else {
        const data = fs.readFileSync(src);
        if (!fs.existsSync(dst) || !fs.readFileSync(dst).equals(data))
          fs.writeFileSync(dst, data, { mode: 0o644 });
      }
    }
  };
  copyDir(source, target);
  return path.join(target, "vpad.py");
}
const DISABLED = process.env.LUTRIS_GAMEPAD_UI_DISABLE_GAMEPAD_SETTINGS === "1";

const ALLOWED_PATHS = new Set([
  "/api/state",
  "/api/learn",
  "/api/layout",
  "/api/setlayout",
  "/api/mute",
  "/api/clearlayout",
  "/api/guess",
  "/api/apply",
  "/api/identity",
  "/api/scope",
  "/api/copy",
]);

let vpadChild = null;
let startPromise = null;
let liveRequest = null;

function isUp() {
  return new Promise((resolve) => {
    const socket = net.connect(SOCKET_PATH);
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function request(method, path, body, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath: SOCKET_PATH,
        method,
        path,
        headers: payload
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
            }
          : {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const json = JSON.parse(text || "{}");
            if (res.statusCode >= 400) {
              reject(new Error(json.error || `vpad HTTP ${res.statusCode}`));
            } else {
              resolve(json);
            }
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("vpad request timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startVpad() {
  if (DISABLED) return false;
  if (await isUp()) return true;
  if (startPromise) return startPromise;

  startPromise = (async () => {
    let command;
    try {
      command = VPAD_BIN ? [VPAD_BIN] : ["python3", "-B", stageBundledVpad()];
    } catch (error) {
      logError("unable to prepare vpad", error);
      return false;
    }
    logInfo("starting vpad:", command.join(" "));
    vpadChild = spawn(
      "sudo",
      [
        "-n",
        ...command,
        "--no-browser",
        "--parent",
        String(process.pid),
      ],
      { stdio: "ignore" },
    );
    vpadChild.on("error", (error) => logError("unable to start vpad", error));
    vpadChild.on("exit", (code) => {
      logInfo("vpad exited with", code);
      vpadChild = null;
    });

    for (let attempt = 0; attempt < 40; attempt++) {
      if (await isUp()) return true;
      if (!vpadChild) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    logWarn(
      "vpad did not come up (is python3-evdev installed and is `sudo -n` allowed?)",
    );
    return false;
  })().finally(() => {
    startPromise = null;
  });

  return startPromise;
}

function stopVpad() {
  stopLive();
  if (vpadChild) {
    try {
      vpadChild.kill("SIGTERM");
    } catch (error) {
      logError("unable to stop vpad", error);
    }
  }
}

async function vpadCall(path, body) {
  const pathname = String(path).split("?")[0];
  if (!ALLOWED_PATHS.has(pathname)) {
    throw new Error(`vpad path not allowed: ${pathname}`);
  }
  if (!(await startVpad())) {
    throw new Error(
      "vpad is not running. Install python3 + python3-evdev and allow passwordless `sudo -n`.",
    );
  }
  return request(body === undefined ? "GET" : "POST", path, body);
}

// Tell vpad which game is running (null = back to the UI) so it can switch to that game's layout/mapping/identity.
async function setGameContext(gameId) {
  if (DISABLED || !(await startVpad())) return;
  try {
    await request("POST", "/api/context", {
      game: gameId === null ? null : String(gameId),
    });
    await new Promise((resolve) => setTimeout(resolve, 400)); // let udev create the new /dev/input nodes
  } catch (error) {
    logError("vpad: unable to set game context", error);
  }
}

function stopLive() {
  if (liveRequest) {
    liveRequest.destroy();
    liveRequest = null;
  }
}

function startLive(scope) {
  stopLive();
  const query = scope ? `?scope=${encodeURIComponent(scope)}` : "";
  const req = http.get({
    socketPath: SOCKET_PATH,
    path: `/api/stream${query}`,
  });
  liveRequest = req;
  req.on("response", (res) => {
    let buffer = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (!frame.startsWith("data: ")) continue;
        try {
          getMainWindow()?.webContents.send(
            "vpad-live",
            JSON.parse(frame.slice(6)),
          );
        } catch (error) {
          logError("vpad: bad live frame", error);
        }
      }
    });
  });
  req.on("error", () => {});
}

module.exports = {
  startVpad,
  stopVpad,
  vpadCall,
  setGameContext,
  startLive,
  stopLive,
};
