import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';

const QUERY_TIMEOUT_MS = 400;
const MAX_IPC_PAYLOAD_BYTES = 16 * 1024 * 1024;
const SWAY_IPC_MAGIC = Buffer.from('i3-ipc', 'ascii');
const SWAY_IPC_GET_TREE = 4;

function execFileAsync(command, args, timeoutMs = QUERY_TIMEOUT_MS) {
    return new Promise((resolve) => {
        try {
            execFile(
                command,
                args,
                { timeout: timeoutMs, maxBuffer: 512 * 1024, encoding: 'utf8' },
                (err, stdout) => {
                    if (err) {
                        resolve({ ok: false, code: err.code, stdout: '' });
                        return;
                    }
                    resolve({ ok: true, code: null, stdout: stdout || '' });
                }
            );
        } catch (err) {
            resolve({ ok: false, code: err?.code ?? 'ERR', stdout: '' });
        }
    });
}

let desktopDisplayNameMap = null;

function getDesktopDisplayNameMap() {
    if (desktopDisplayNameMap) return desktopDisplayNameMap;
    desktopDisplayNameMap = new Map();

    const dirs = [
        '/usr/share/applications',
        '/usr/local/share/applications',
        '/var/lib/flatpak/exports/share/applications',
        path.join(os.homedir(), '.local/share/applications'),
        path.join(os.homedir(), '.local/share/flatpak/exports/share/applications'),
    ];

    for (const dir of dirs) {
        let entries;
        try {
            entries = fs.readdirSync(dir);
        } catch (_) {
            continue;
        }
        for (const file of entries) {
            if (!file.endsWith('.desktop')) continue;
            const base = file.slice(0, -8).toLowerCase();
            try {
                const content = fs.readFileSync(path.join(dir, file), 'utf8');
                let inEntry = false;
                let displayName = null;
                let wmClass = null;
                for (const rawLine of content.split('\n')) {
                    const line = rawLine.trim();
                    if (line === '[Desktop Entry]') {
                        inEntry = true;
                        continue;
                    }
                    if (inEntry && line.startsWith('[')) break;
                    if (!inEntry) continue;
                    if (!displayName && line.startsWith('Name=')) {
                        displayName = line.slice(5).trim();
                    } else if (!wmClass && line.startsWith('StartupWMClass=')) {
                        wmClass = line.slice(15).trim().toLowerCase();
                    }
                    if (displayName && wmClass) break;
                }
                if (displayName) {
                    if (!desktopDisplayNameMap.has(base)) desktopDisplayNameMap.set(base, displayName);
                    const tail = base.split('.').pop();
                    if (tail && !desktopDisplayNameMap.has(tail)) desktopDisplayNameMap.set(tail, displayName);
                    if (wmClass && !desktopDisplayNameMap.has(wmClass)) desktopDisplayNameMap.set(wmClass, displayName);
                }
            } catch (_) {
                // Ignore unreadable .desktop files
            }
        }
    }

    return desktopDisplayNameMap;
}

function resolveDisplayAppName(rawName) {
    if (typeof rawName !== 'string') return '';
    const trimmed = rawName.trim();
    if (!trimmed) return '';
    const map = getDesktopDisplayNameMap();
    const lower = trimmed.toLowerCase();
    const tail = lower.includes('.') ? lower.split('.').pop() : lower;
    return map.get(lower) || map.get(tail) || (trimmed.includes('.') ? trimmed.split('.').pop() : trimmed);
}

function makeOwnerResult(name, pid = 0, openWindows = null) {
    const resolved = resolveDisplayAppName(name);
    if (!resolved) return null;
    const numericPid = typeof pid === 'number' && Number.isFinite(pid) && pid >= 0 ? Math.trunc(pid) : 0;
    const result = {
        owner: {
            name: resolved,
            processId: numericPid,
        },
    };
    if (Array.isArray(openWindows) && openWindows.length > 0) {
        const seen = new Set();
        const resolvedOpen = [];
        for (const raw of openWindows) {
            const label = resolveDisplayAppName(raw);
            if (label && !seen.has(label)) {
                seen.add(label);
                resolvedOpen.push(label);
            }
        }
        if (resolvedOpen.length > 0) {
            result.openWindows = resolvedOpen;
        }
    }
    return result;
}

function resolveHyprlandSocketPath(env = process.env) {
    const signature = env.HYPRLAND_INSTANCE_SIGNATURE;
    if (!signature) return null;

    const candidates = [];
    if (env.XDG_RUNTIME_DIR) {
        candidates.push(path.join(env.XDG_RUNTIME_DIR, 'hypr', signature, '.socket.sock'));
    }
    candidates.push(path.join('/tmp', 'hypr', signature, '.socket.sock'));

    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate)) return candidate;
        } catch (_) {
            // Ignore inaccessible candidate
        }
    }
    return null;
}

function queryHyprlandActiveWindow(socketPath) {
    return new Promise((resolve) => {
        let settled = false;
        const chunks = [];
        let totalBytes = 0;

        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(value);
        };

        const socket = net.createConnection({ path: socketPath });
        const timer = setTimeout(() => finish(null), QUERY_TIMEOUT_MS);

        socket.on('connect', () => {
            socket.write('j/activewindow');
        });
        socket.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_IPC_PAYLOAD_BYTES) {
                finish(null);
                return;
            }
            chunks.push(chunk);
        });
        socket.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8').trim();
                if (!raw) {
                    finish(null);
                    return;
                }
                const data = JSON.parse(raw);
                const appName = data?.class || data?.initialClass || data?.title || '';
                finish(makeOwnerResult(appName, data?.pid));
            } catch (_) {
                finish(null);
            }
        });
        socket.on('error', () => finish(null));
        socket.on('close', () => finish(null));
    });
}

function findFocusedSwayNode(root) {
    if (!root || typeof root !== 'object') return null;
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node || typeof node !== 'object') continue;
        if (node.focused === true) return node;
        if (Array.isArray(node.floating_nodes)) {
            for (const child of node.floating_nodes) stack.push(child);
        }
        if (Array.isArray(node.nodes)) {
            for (const child of node.nodes) stack.push(child);
        }
    }
    return null;
}

function querySwayActiveWindow(socketPath) {
    return new Promise((resolve) => {
        let settled = false;
        const chunks = [];
        let totalBytes = 0;
        let expectedTotal = null;

        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(value);
        };

        const parseBufferedResponse = () => {
            const buf = Buffer.concat(chunks);
            if (buf.length < 14) return false;
            if (!buf.subarray(0, 6).equals(SWAY_IPC_MAGIC)) {
                finish(null);
                return true;
            }
            const payloadLen = buf.readUInt32LE(6);
            const replyType = buf.readUInt32LE(10);
            if (replyType !== SWAY_IPC_GET_TREE || payloadLen > MAX_IPC_PAYLOAD_BYTES) {
                finish(null);
                return true;
            }
            expectedTotal = 14 + payloadLen;
            if (buf.length < expectedTotal) return false;

            try {
                const jsonStr = buf.subarray(14, expectedTotal).toString('utf8');
                const tree = JSON.parse(jsonStr);
                const focused = findFocusedSwayNode(tree);
                if (!focused || (focused.type !== 'con' && focused.type !== 'floating_con')) {
                    finish(null);
                    return true;
                }
                const hasWindowIdentity = Boolean(
                    focused.app_id ||
                    focused.window_properties ||
                    focused.window ||
                    (typeof focused.pid === 'number' && focused.pid > 0)
                );
                if (!hasWindowIdentity) {
                    finish(null);
                    return true;
                }
                const appName =
                    focused.app_id ||
                    focused.window_properties?.class ||
                    focused.window_properties?.instance ||
                    focused.name ||
                    '';
                const openWindows = [];
                const collectSwayNodes = (node) => {
                    if (!node || typeof node !== 'object') return;
                    if ((node.type === 'con' || node.type === 'floating_con') &&
                        (node.app_id || node.window_properties?.class || node.window_properties?.instance)) {
                        openWindows.push(
                            node.app_id || node.window_properties?.class || node.window_properties?.instance
                        );
                    }
                    if (Array.isArray(node.nodes)) node.nodes.forEach(collectSwayNodes);
                    if (Array.isArray(node.floating_nodes)) node.floating_nodes.forEach(collectSwayNodes);
                };
                collectSwayNodes(tree);
                finish(makeOwnerResult(appName, focused.pid, openWindows));
            } catch (_) {
                finish(null);
            }
            return true;
        };

        const socket = net.createConnection({ path: socketPath });
        const timer = setTimeout(() => finish(null), QUERY_TIMEOUT_MS);

        socket.on('connect', () => {
            const header = Buffer.alloc(14);
            SWAY_IPC_MAGIC.copy(header, 0);
            header.writeUInt32LE(0, 6);
            header.writeUInt32LE(SWAY_IPC_GET_TREE, 10);
            socket.write(header);
        });
        socket.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_IPC_PAYLOAD_BYTES + 14) {
                finish(null);
                return;
            }
            chunks.push(chunk);
            if (expectedTotal === null || totalBytes >= expectedTotal) {
                parseBufferedResponse();
            }
        });
        socket.on('end', () => {
            if (!settled) {
                if (!parseBufferedResponse()) {
                    finish(null);
                }
            }
        });
        socket.on('error', () => finish(null));
        socket.on('close', () => finish(null));
    });
}

function queryNiriActiveWindow(socketPath) {
    return new Promise((resolve) => {
        let settled = false;
        let buffer = '';

        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(value);
        };

        const parseLine = (line) => {
            try {
                const parsed = JSON.parse(line);
                const win = parsed?.Ok?.FocusedWindow;
                if (!win || typeof win !== 'object') {
                    finish(null);
                    return;
                }
                const appName = win.app_id || win.title || '';
                finish(makeOwnerResult(appName, win.pid));
            } catch (_) {
                finish(null);
            }
        };

        const socket = net.createConnection({ path: socketPath });
        socket.setEncoding('utf8');
        const timer = setTimeout(() => finish(null), QUERY_TIMEOUT_MS);

        socket.on('connect', () => {
            socket.write('"FocusedWindow"\n');
        });
        socket.on('data', (chunk) => {
            buffer += chunk;
            if (buffer.length > MAX_IPC_PAYLOAD_BYTES) {
                finish(null);
                return;
            }
            const nl = buffer.indexOf('\n');
            if (nl !== -1) {
                parseLine(buffer.slice(0, nl).trim());
            }
        });
        socket.on('end', () => {
            if (!settled) {
                const trimmed = buffer.trim();
                if (trimmed) parseLine(trimmed);
                else finish(null);
            }
        });
        socket.on('error', () => finish(null));
        socket.on('close', () => finish(null));
    });
}

function parseXpropWindowDetails(stdout) {
    let appName = '';
    let pid = 0;

    const classLine = stdout.match(/^WM_CLASS\([^)]*\)\s*=\s*(.+)$/m);
    if (classLine) {
        const quoted = [];
        const re = /"((?:\\.|[^"\\])*)"/g;
        let match;
        while ((match = re.exec(classLine[1])) !== null) {
            quoted.push(match[1].replace(/\\(.)/g, '$1'));
        }
        // WM_CLASS contains [instance, class]; prefer class name, fall back to instance.
        appName = quoted[1] || quoted[0] || '';
    }

    const pidMatch = stdout.match(/^_NET_WM_PID\([^)]*\)\s*=\s*(\d+)/m);
    if (pidMatch) {
        const parsedPid = parseInt(pidMatch[1], 10);
        if (!Number.isNaN(parsedPid) && parsedPid >= 0) {
            pid = parsedPid;
        }
    }

    return makeOwnerResult(appName, pid);
}

function createX11Getter() {
    let xpropMissing = false;

    return async () => {
        if (xpropMissing) return null;

        const rootRes = await execFileAsync('xprop', ['-root', '_NET_ACTIVE_WINDOW']);
        if (!rootRes.ok) {
            if (rootRes.code === 'ENOENT') xpropMissing = true;
            return null;
        }

        const idMatch = rootRes.stdout.match(/0x[0-9a-fA-F]+/);
        if (!idMatch) return null;

        const winId = idMatch[0];
        if (parseInt(winId, 16) === 0) return null;

        const propRes = await execFileAsync('xprop', ['-id', winId, 'WM_CLASS', '_NET_WM_PID']);
        if (!propRes.ok) {
            if (propRes.code === 'ENOENT') xpropMissing = true;
            return null;
        }

        return parseXpropWindowDetails(propRes.stdout);
    };
}

function createKdotoolGetter() {
    let kdotoolMissing = false;

    return async () => {
        if (kdotoolMissing) return null;

        const classRes = await execFileAsync('kdotool', ['getactivewindow', 'getwindowclassname']);
        if (!classRes.ok) {
            if (classRes.code === 'ENOENT') kdotoolMissing = true;
            return null;
        }

        const appName = classRes.stdout.trim().split('\n').pop()?.trim() || '';
        if (!appName) return null;

        let pid = 0;
        const pidRes = await execFileAsync('kdotool', ['getactivewindow', 'getwindowpid']);
        if (pidRes.ok) {
            const parsedPid = parseInt(pidRes.stdout.trim().split('\n').pop() || '', 10);
            if (!Number.isNaN(parsedPid) && parsedPid >= 0) {
                pid = parsedPid;
            }
        }

        return makeOwnerResult(appName, pid);
    };
}

function hasExecutableOnPath(binaryName, env = process.env) {
    const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
    return pathDirs.some((dir) => {
        const candidate = path.join(dir, binaryName);
        try {
            if (!fs.statSync(candidate).isFile()) return false;
            fs.accessSync(candidate, fs.constants.X_OK);
            return true;
        } catch (_) {
            return false;
        }
    });
}

function createLswtGetter() {
    let lswtMissing = false;

    return async () => {
        if (lswtMissing) return null;
        const res = await execFileAsync('lswt', ['-j']);
        if (!res.ok) {
            if (res.code === 'ENOENT') lswtMissing = true;
            return null;
        }
        try {
            const parsed = JSON.parse(res.stdout);
            const toplevels = Array.isArray(parsed) ? parsed : parsed?.toplevels;
            if (!Array.isArray(toplevels)) return null;
            const openWindows = toplevels
                .map((t) => t?.['app-id'] || t?.app_id || t?.title)
                .filter(Boolean);
            const active = toplevels.find((t) => t && t.activated === true);
            const name = active?.['app-id'] || active?.app_id || active?.title;
            return makeOwnerResult(name, 0, openWindows);
        } catch (_) {
            return null;
        }
    };
}

export function isGnomeWayland(env = process.env) {
    const isWayland = Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === 'wayland';
    const desktop = (env.XDG_CURRENT_DESKTOP || '').toLowerCase();
    return isWayland && desktop.includes('gnome');
}

export function createLinuxFocusedWindowGetter(env = process.env) {
    const isWayland = Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === 'wayland';

    // GNOME Wayland does not expose native active-window introspection
    if (isGnomeWayland(env)) {
        return null;
    }

    // 1. Hyprland IPC
    const hyprSocket = resolveHyprlandSocketPath(env);
    if (hyprSocket) {
        return () => queryHyprlandActiveWindow(hyprSocket);
    }

    // 2. Sway / i3 IPC
    const swaySocket = env.SWAYSOCK || (!isWayland ? env.I3SOCK : null);
    if (swaySocket) {
        try {
            if (fs.existsSync(swaySocket)) {
                return () => querySwayActiveWindow(swaySocket);
            }
        } catch (_) {
            // Fall through
        }
    }

    // 3. Niri IPC
    const niriSocket = env.NIRI_SOCKET || env.NIRI_SOCKET_PATH;
    if (niriSocket) {
        try {
            if (fs.existsSync(niriSocket)) {
                return () => queryNiriActiveWindow(niriSocket);
            }
        } catch (_) {
            // Fall through
        }
    }

    // 4. KDE Plasma Wayland via kdotool (only if kdotool is present on PATH)
    const desktop = (env.XDG_CURRENT_DESKTOP || '').toLowerCase();
    if (isWayland && desktop.includes('kde') && hasExecutableOnPath('kdotool', env)) {
        return createKdotoolGetter();
    }

    // 5. Generic wlroots Wayland compositors via lswt
    if (isWayland && hasExecutableOnPath('lswt', env)) {
        return createLswtGetter();
    }

    // 6. X11 via xprop (only if xprop is present on PATH)
    if (!isWayland && env.DISPLAY && hasExecutableOnPath('xprop', env)) {
        return createX11Getter();
    }

    return null;
}
