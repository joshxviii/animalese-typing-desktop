/* Used to get the current state of the CapsLock key on different platforms */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { ipcRenderer } = require('electron');

const capsLockKeycode = (() => {
    switch (os.platform()) {
        case 'win32':
            return 20;
        case 'darwin':
            return 57;
        case 'linux':
            return 66;
        default:
            throw new Error(`Unsupported platform: ${os.platform()}`);
    }
})();
let capsActive = getInitialCapsState();

function initCapsLockState() {
    ipcRenderer.on('keydown', (_event, e) => {
        if (e.keycode === capsLockKeycode) {
            capsActive = !capsActive;
        }
    });
    ipcRenderer.on('capslock-sync', (_event, active) => {
        if (typeof active === 'boolean') {
            capsActive = active;
        }
    });
}

function getLinuxSysfsCapsState() {
    const ledsDir = '/sys/class/leds';
    try {
        const entries = fs.readdirSync(ledsDir);
        let foundLed = false;
        for (const entry of entries) {
            if (!entry.endsWith('::capslock')) continue;
            try {
                const raw = fs.readFileSync(path.join(ledsDir, entry, 'brightness'), 'utf8').trim();
                const value = parseInt(raw, 10);
                if (Number.isNaN(value)) continue;
                foundLed = true;
                if (value > 0) {
                    return true;
                }
            } catch (_) {
                // Ignore unreadable individual LED nodes
            }
        }
        if (foundLed) return false;
    } catch (_) {
        // /sys/class/leds unavailable; fall through to X11 fallback if available
    }
    return null;
}

function getInitialCapsState() {
    const platform = os.platform();
    try {
        if (platform === 'win32') {
            const output = execSync('powershell -command "[console]::CapsLock"').toString().trim();
            return output === 'True';
        } else if (platform === 'darwin') {
            const script = `tell application \"System Events\" to get caps lock down`;
            const result = execSync(`osascript -e '${script}'`).toString().trim();
            return result === 'true';
        } else if (platform === 'linux') {
            const sysfsState = getLinuxSysfsCapsState();
            if (sysfsState !== null) {
                return sysfsState;
            }
            const isWayland = Boolean(process.env.WAYLAND_DISPLAY) || process.env.XDG_SESSION_TYPE === 'wayland';
            if (!isWayland && process.env.DISPLAY) {
                const result = execSync('xset q', { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
                return /Caps Lock:\s+on/i.test(result);
            }
            return false;
        }
    } catch (e) {
        console.error('Failed to detect initial Caps Lock state:', e);
    }

    return false;
}

function isCapsLockActive() { return capsActive; }

module.exports = {
    initCapsLockState,
    isCapsLockActive,
};
