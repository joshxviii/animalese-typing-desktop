import { app, powerMonitor, Tray, globalShortcut, BrowserWindow, Menu, ipcMain, screen, dialog } from 'electron';
import path from 'path';
import Store from 'electron-store';
import { spawn } from 'child_process';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { updateElectronApp } from 'update-electron-app';
import keycodeToSound from './utils/keycode-to-sound.cjs';

const isLinuxWayland = process.platform === 'linux' && (
    Boolean(process.env.WAYLAND_DISPLAY) ||
    process.env.XDG_SESSION_TYPE === 'wayland'
);

// fix Wayland color management issues on Linux
if (process.platform === 'linux') {
    app.commandLine.appendSwitch('disable-features', 'WaylandColorManagement');
    app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
    
    // disable hardware acceleration to fix VA-API errors (virtual GPU) - this for virtual machines
    // app.commandLine.appendSwitch('disable-gpu');
    // app.commandLine.appendSwitch('disable-software-rasterizer');
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Conditionally load active-window monitoring (Linux IPC/X11 or @deepfocus/get-windows)
let getFocusedWindow = null;
let isGnomeWaylandSession = false;
if (process.platform === 'linux') {
    try {
        const { createLinuxFocusedWindowGetter, isGnomeWayland } = await import('./utils/linux-active-window.mjs');
        isGnomeWaylandSession = isGnomeWayland();
        getFocusedWindow = createLinuxFocusedWindowGetter();
    } catch (error) {
        console.warn('Linux window monitoring not available:', error.message);
    }
} else {
    try {
        const getWindowsPkg = await import('@deepfocus/get-windows');
        getFocusedWindow = getWindowsPkg.activeWindow;
    } catch (error) {
        console.warn('Window monitoring not available:', error.message);
    }
}

// const __filename = fileURLToPath(import.meta.url);
// const __dirname = path.dirname(__filename);
const isDev = app.isPackaged === false;
const SYSTRAY_ICON = (process.platform === 'darwin') ? path.join(__dirname, '/assets/images/icon_18x18.png') : path.join(__dirname, '/assets/images/icon.png');
const SYSTRAY_ICON_OFF = (process.platform === 'darwin') ? path.join(__dirname, '/assets/images/icon_off_18x18.png') : path.join(__dirname, '/assets/images/icon_off.png');
const SYSTRAY_ICON_MUTE = (process.platform === 'darwin') ? path.join(__dirname, '/assets/images/icon_mute_18x18.png') : path.join(__dirname, '/assets/images/icon_mute.png');
const ICON = path.join(__dirname, '/assets/images/icon.png');
const gotTheLock = app.requestSingleInstanceLock();

function toggleVisibility(setVisible = null) { // focus the existing window if it exists
    if (bgwin) {
        if (setVisible === null) setVisible = !bgwin.isVisible();
        if (!setVisible) bgwin.hide();
        else {
            bgwin.show();
            bgwin.focus();
        }
    }
}

function needsKeyListener() {
    return !disabled || Boolean(fallbackDisableHotkey);
}

function syncKeyListenerState() {
    if (needsKeyListener()) startKeyListener();
    else stopKeyListener();
}

function setDisable(value = true) {
    value = muted ? true : preferences.get('always_active') ? false : value;
    if (tray) {
        tray.setImage(muted?SYSTRAY_ICON_MUTE:value?SYSTRAY_ICON_OFF:SYSTRAY_ICON);
        tray.setToolTip(muted?'Animalese Typing: Disabled':'Animalese Typing');
    }
    if (disabled === value) return;
    disabled = value;
    syncKeyListenerState();
}

if (!gotTheLock) app.quit(); // if another instance is already running then quit
else app.on('second-instance', () => toggleVisibility(true)); // show instance that is running

app.setAppUserModelId('com.joshxviii.animalese-typing');

const defaults = {
    lang: 'en',
    volume: 0.5,
    audio_mode: 0,
    theme: 'default',
    disable_hotkey: null,
    anchor_window: true,
    startup_run: false,
    hold_repeat: true,
    always_active: true,
    selected_apps: [],
    selected_active: true,
    voice_language: 'english',
    voice_profile: {
        type: 'f1',
        pitch: 0.0,
        variation: 0.2,
        intonation: 0.0
    },
    note_profile: {
        instrument: 'girl',
        transpose: 0,
    },
    saved_voice_profiles: new Map(),
    remapped_keys: new Map()
}

const preferences = new Store({
    defaults: defaults
});

ipcMain.on('get-store-data-sync', (e) => {
    e.returnValue = preferences.store;
});
ipcMain.handle('store-set', async (e, key, value) => {
    preferences.set(key, value);
    bgwin.webContents.send(`updated-${key}`, value);
    if (key==='startup_run') {
        setRunOnStartup(value);
        updateTrayMenu();
    }
    else if(key==='anchor_window') updateWindow();
    else if (key==='disable_hotkey') updateDisableHotkey(value);
    handlePreferenceSideEffects(key);
});
const nonResettable = [
    'lang',
    'theme',
    'startup_run',
];
ipcMain.handle('store-reset', async (e, key) => {// reset a certain key or all settigns
    if (key) {
        preferences.delete(key);
        preferences.set(key, defaults[key]);
        bgwin.webContents.send(`updated-${key}`, defaults[key]);
        if (key==='disable_hotkey') updateDisableHotkey(defaults[key]);
        handlePreferenceSideEffects(key);
    }
    else {// reset all
        Object.keys(preferences.store).forEach(key => { if (!nonResettable.includes(key)) preferences.delete(key); });
        
        Object.keys(defaults).forEach(key => {
            if (!nonResettable.includes(key)) {
                preferences.set(key, defaults[key]);
                bgwin.webContents.send(`updated-${key}`, defaults[key]);
                if (key==='disable_hotkey') updateDisableHotkey(defaults[key]);
            }
        });
        updateWindowMonitoring({ force: true });
    }
});
ipcMain.on('toggle-visibility', (e) => {
    toggleVisibility();
});
ipcMain.on('close-window', (e) => {
    if (bgwin) bgwin.close();
});
ipcMain.on('minimize-window', (e) => {
    if (bgwin) bgwin.minimize();
});
ipcMain.on('toggle-muted', (e) => {
    toggleMuted();
});
ipcMain.on('remap-send', (e, sound) => { if (bgwin) bgwin.webContents.send(`remap-sound`, sound)});
ipcMain.on('open-remap-settings', (e) => {
    createRemapWin();
});
ipcMain.on('get-app-info', (e) => {
    e.returnValue = {
        version: app.getVersion(),
        name: app.getName(),
        platform: process.platform,
        activeWindowSupported: Boolean(getFocusedWindow),
        isGnomeWayland: isGnomeWaylandSession,
    }
});

var bgwin = null;
let bgwinReady = false;
let pendingCapsLockSync = null;
let linuxCapsLockState = null;
var anchored = true;
var remapwin = null;
var tray = null;
let muted = false;
var disabled = muted || !preferences.get('always_active');
let fallbackDisableHotkey = null;
let fallbackHotkeyHeld = false;
let fallbackHotkeyCode = null;
let lastFocusedWindow = null;
let focusedWindows = [];
let windowMonitoringTimer = null;
let focusedWindowCheckInFlight = false;

function shouldMonitorFocusedWindow() {
    // Selected-app mode must keep polling even while disabled by focus so it can detect return.
    return Boolean(getFocusedWindow) && !muted && !preferences.get('always_active');
}

function stopWindowMonitoring({ resetFocus = false } = {}) {
    if (windowMonitoringTimer) {
        clearInterval(windowMonitoringTimer);
        windowMonitoringTimer = null;
    }
    if (resetFocus) lastFocusedWindow = null;
}

function startWindowMonitoring({ force = false } = {}) {
    if (!shouldMonitorFocusedWindow()) {
        stopWindowMonitoring({ resetFocus: force });
        return;
    }

    if (!windowMonitoringTimer) windowMonitoringTimer = setInterval(monitorFocusedWindow, 500);

    if (force) {
        lastFocusedWindow = null;
        monitorFocusedWindow();
    }
}

function updateWindowMonitoring({ force = false } = {}) {
    if (muted) {
        stopWindowMonitoring({ resetFocus: true });
        setDisable(true);
        return;
    }

    if (preferences.get('always_active')) {
        stopWindowMonitoring({ resetFocus: true });
        setDisable(false);
        return;
    }

    setDisable(true);
    // Stay conservative until the async focus check proves the current app is allowed.
    startWindowMonitoring({ force });
}

function handlePreferenceSideEffects(key) {
    if (['always_active', 'selected_apps', 'selected_active'].includes(key)) {
        updateWindowMonitoring({ force: true });
    }
}

// check for active window changes and update `lastFocusedWindow` when the window changes
async function monitorFocusedWindow() {
    if (!shouldMonitorFocusedWindow() || focusedWindowCheckInFlight) return;
    
    focusedWindowCheckInFlight = true;
    try {
        const focusedWindow = await getFocusedWindow();
        if (!shouldMonitorFocusedWindow()) return;

        if (Array.isArray(focusedWindow?.openWindows) && focusedWindow.openWindows.length > 0) {
            let listChanged = false;
            for (const appName of focusedWindow.openWindows) {
                if (appName && !focusedWindows.includes(appName)) {
                    focusedWindows.push(appName);
                    listChanged = true;
                }
            }
            if (listChanged) {
                bgwin?.webContents?.send('focused-window-changed', focusedWindows);
            }
        }

        if (!focusedWindow?.owner?.name) return;// return early if invalid window

        const winName = focusedWindow.owner.name
        if (winName === lastFocusedWindow?.owner?.name) return;// return early if the active window hasn't changed.
        
        const selectedApps = preferences.get('selected_apps') || [];

        // change disable value when focusing in or out of selected-apps.
        setDisable( (preferences.get('selected_active')?!selectedApps.includes(winName):selectedApps.includes(winName)) && 
        (focusedWindow?.owner?.processId !== process.pid || winName === 'Animalese Typing') );

        lastFocusedWindow = focusedWindow;
        if (!focusedWindows.includes(winName)) {
            focusedWindows.push(winName);
            if (focusedWindows.length > 20) focusedWindows.shift();
            bgwin?.webContents?.send('focused-window-changed', focusedWindows);
        }
    } catch (error) {
        console.debug('Window monitoring error:', error.message);
    } finally {
        focusedWindowCheckInFlight = false;
    }
}

function updateWindow() {
    if(bgwin !== null) {
        anchored = preferences.get('anchor_window');
        if(anchored) {
            bgwin.setMovable(false);
            bgwin.setSkipTaskbar(true);
            bgwin.setPosition(
                Math.round(screen.getPrimaryDisplay().workAreaSize.width - bgwin.getBounds().width - 10),
                Math.round(screen.getPrimaryDisplay().workAreaSize.height - bgwin.getBounds().height - 10)
            );
        }
        else {
            bgwin.setMovable(true);
            bgwin.setSkipTaskbar(false);
        }
    }
}

function setupMainWin() {
    if(bgwin !== null) return;

    bgwin = new BrowserWindow({
        width: 720,
        height: 340,
        icon: ICON,
        resizable: false,
        frame: false,
        skipTaskbar: false,
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    })
    
    bgwinReady = false;
    bgwin.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) bgwinReady = false;
    });
    bgwin.webContents.on('dom-ready', () => {
        bgwinReady = true;
        if (pendingCapsLockSync !== null && bgwin && !bgwin.isDestroyed()) {
            bgwin.webContents.send('capslock-sync', pendingCapsLockSync);
            pendingCapsLockSync = null;
        }
    });

    bgwin.removeMenu();
    bgwin.loadFile('editor.html');
    bgwin.webContents.send('muted-changed', muted);
    bgwin.setAspectRatio(2);
    
    bgwin.on('close', function (e) {
        if (!(app.isQuiting)) {
            if (process.platform === 'darwin') app.dock.hide();
            e.preventDefault();
            bgwin.hide();
        }
        return false;
    });

    bgwin.on('closed', function () {
        bgwin = null;
        bgwinReady = false;
    });

    bgwin.on('blur', function () {
        if(anchored) bgwin.hide();
    });

    bgwin.on('will-move', function () {
        if(!anchored) bgwin.setOpacity(0.6);
    })
    bgwin.on('moved', function () {
        if(!anchored) bgwin.setOpacity(1.0);
    });

    bgwin.webContents.on('before-input-event', (e, input) => {
        if (input.control && input.shift && input.key.toLowerCase() === 'i') {
            const wc = bgwin.webContents;
            if (wc.isDevToolsOpened()) wc.closeDevTools();
            else  wc.openDevTools({ mode: 'detach' });
            e.preventDefault();
        }
    });

    updateWindow();
}
function createRemapWin() {
    if(remapwin !== null) {
        remapwin.close();
        return;
    }
    remapwin = new BrowserWindow({
        width: 526,
        height: 628,
        icon: ICON,
        resizable: true,
        frame: true,
        skipTaskbar: false,
        show: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    });
    remapwin.removeMenu();
    remapwin.loadFile('remap.html');

    remapwin.on('closed', function () {
        remapwin = null;
    });

    remapwin.webContents.on('before-input-event', (e, input) => {
        if (input.control && input.shift && input.key.toLowerCase() === 'i') {
            const wc = remapwin.webContents;
            if (wc.isDevToolsOpened()) wc.closeDevTools();
            else wc.openDevTools({ mode: 'detach' });
            e.preventDefault();
        }
    });
}

function updateTrayMenu() {
    const contextMenu = Menu.buildFromTemplate([
        {
            label:'Disable Animalese Typing',
            type: 'checkbox',
            accelerator: preferences.get('disable_hotkey'),
            checked: muted,
            click: (menuItem) => { 
                setMuted(menuItem.checked);
            }
        },
        {
            label: 'Show Editor',
            click: () => { toggleVisibility(true); }
        },
        {
            id: 'startup',
            label: 'Run on startup',
            type: 'checkbox',
            checked: preferences.get('startup_run'),
            click: (menuItem) => {
                setRunOnStartup(menuItem.checked);
            }
        },
        { type: 'separator' },
        {
            label: 'Quit',
            click: () => {
                stopKeyListener();
                app.quit();
            }
        }
    ]);
    if(tray) tray.setContextMenu(contextMenu);
}

function createTrayIcon() {
    if(tray !== null) return; // prevent dupe tray icons

    tray = new Tray(SYSTRAY_ICON);
    tray.setToolTip('Animalese Typing');

    updateTrayMenu();

    if (process.platform != 'darwin') tray.on('click', () => { if(!bgwin.isVisible() || !anchored) toggleVisibility(); });
    tray.displayBalloon({
        title: "Animalese Typing",
        content: "Animalese Typing is Running!"
    });
}

function parseHotkey(hotkey) {
    if (typeof hotkey !== 'string') return null;
    let remaining = hotkey.trim();
    if (!remaining) return null;

    let ctrl = false;
    let alt = false;
    let shift = false;

    const modPrefixes = [
        ['commandorcontrol+', () => { ctrl = true; }],
        ['cmdorctrl+', () => { ctrl = true; }],
        ['control+', () => { ctrl = true; }],
        ['ctrl+', () => { ctrl = true; }],
        ['alt+', () => { alt = true; }],
        ['shift+', () => { shift = true; }],
    ];

    let matchedPrefix = true;
    while (matchedPrefix) {
        matchedPrefix = false;
        const lower = remaining.toLowerCase();
        for (const [prefix, apply] of modPrefixes) {
            if (lower.startsWith(prefix) && remaining.length > prefix.length) {
                apply();
                remaining = remaining.slice(prefix.length);
                matchedPrefix = true;
                break;
            }
        }
    }

    const key = remaining.trim().toLowerCase();
    if (!key) return null;

    const linuxMap = keycodeToSound.linux || {};
    const keyExists = Object.values(linuxMap).some(
        (def) => def && typeof def.key === 'string' && def.key.toLowerCase() === key
    );
    if (!keyExists) return null;

    return { ctrl, alt, shift, key };
}

function matchesFallbackHotkey(event, platform) {
    if (!fallbackDisableHotkey) return false;
    const keyDef = keycodeToSound[platform]?.[event.keycode];
    if (!keyDef || typeof keyDef.key !== 'string') return false;
    return Boolean(event.ctrl) === fallbackDisableHotkey.ctrl &&
           Boolean(event.alt) === fallbackDisableHotkey.alt &&
           Boolean(event.shift) === fallbackDisableHotkey.shift &&
           keyDef.key.toLowerCase() === fallbackDisableHotkey.key;
}

function updateDisableHotkey(hotkey) {
    globalShortcut.unregisterAll();
    fallbackDisableHotkey = null;
    fallbackHotkeyHeld = false;
    fallbackHotkeyCode = null;

    if (hotkey !== null && typeof hotkey === 'string' && hotkey.trim().length > 0) {
        let registered = false;
        if (!isLinuxWayland) {
            try {
                registered = globalShortcut.register(hotkey, () => {
                    toggleMuted();
                });
            } catch (err) {
                console.warn('Failed to register global hotkey:', err.message);
                registered = false;
            }
        }
        if (!registered && process.platform === 'linux') {
            fallbackDisableHotkey = parseHotkey(hotkey);
            if (fallbackDisableHotkey) {
                console.log('Using Linux listener fallback for disable_hotkey:', hotkey);
            }
        }
    }
    if (app.isReady()) {
        syncKeyListenerState();
    }
    updateTrayMenu();
}

function toggleMuted() {
    setMuted(!muted);
}

function setMuted(value) {
    muted = value;
    updateWindowMonitoring({ force: true });
    updateTrayMenu();
    if (bgwin) bgwin.webContents.send('muted-changed', muted);
}

// set app to run on startup
function setRunOnStartup(value) {
    const settings = {
        openAtLogin: value,
        openAsHidden: true,
    };
    if (process.platform === 'win32') settings.path = app.isPackaged ? app.getPath('exe') : process.execPath;
    preferences.set('startup_run', value);
    bgwin.webContents.send(`updated-startup_run`, value);
    app.setLoginItemSettings(settings);
}

//#region KeyListener
let keyListener;

async function startKeyListener() {
    if (keyListener) return;

    const platform = process.platform;
    let listenerPath;

    if (platform === 'win32') {
        listenerPath = isDev
            ? path.join(__dirname, 'libs', 'key-listeners', 'animalese-listener.exe')
            : path.join(process.resourcesPath, 'animalese-listener.exe');
    } else if (platform === 'darwin') {
        listenerPath = isDev
            ? path.join(__dirname, 'libs', 'key-listeners', 'animalese-listener')
            : path.join(process.resourcesPath, 'animalese-listener');
    } else if (platform === 'linux') {
        listenerPath = isDev
            ? path.join(__dirname, 'libs', 'key-listeners', 'animalese-listener')
            : `${process.resourcesPath}/animalese-listener`;// TODO: fix path for linux packaged app
    } else {
        console.error('Unsupported platform'); return;
    }
    try {
        if (fs.existsSync(listenerPath) && fs.statSync(listenerPath).isFile()) console.log('Starting animalese-listener');
    } catch (err) {
        console.error('ERROR: animalese-listener not found at:', listenerPath);
        return;
    }

    //if (!keyListener) return;
    fallbackHotkeyHeld = false;
    fallbackHotkeyCode = null;
    const listener = spawn(listenerPath);
    keyListener = listener;
    listener.stdout.setEncoding('utf8');
    listener.stderr.setEncoding('utf8');
    let stdoutBuffer = '';
    let stderrTail = '';
    let errorReported = false;

    const handleListenerLine = (line) => {
        if (!line) return;
        let event = null;
        if (line.startsWith('{')) {
            try {
                event = JSON.parse(line);
            } catch (err) {
                console.error(`Invalid JSON from ${platform}:`, line);
                return;
            }
        } else {
            if (line.toLowerCase().includes('accessibility') || line.toLowerCase().includes('permission')) {
                if (bgwin && !bgwin.isDestroyed()) {
                    bgwin.webContents.send('permission-error', line);
                }
                return;
            }
            console.error(`Invalid JSON from ${platform}:`, line);
            return;
        }

        if (event.type === 'keydown' || event.type === 'keyup') {
            if (platform === 'linux' && fallbackDisableHotkey) {
                if (event.type === 'keyup' && fallbackHotkeyHeld && event.keycode === fallbackHotkeyCode) {
                    fallbackHotkeyHeld = false;
                    fallbackHotkeyCode = null;
                } else if (event.type === 'keydown' && matchesFallbackHotkey(event, platform)) {
                    const wasHeld = fallbackHotkeyHeld;
                    const editorFocused = Boolean(bgwin && !bgwin.isDestroyed() && bgwin.isFocused());
                    if (!wasHeld) {
                        fallbackHotkeyHeld = true;
                        fallbackHotkeyCode = event.keycode;
                        toggleMuted();
                        if (editorFocused && bgwin && !bgwin.isDestroyed()) {
                            bgwin.webContents.send('keydown', {
                                keycode: event.keycode,
                                shiftKey: event.shift,
                                ctrlKey: event.ctrl,
                                altKey: event.alt,
                                suppressAudio: true,
                            });
                        }
                    }
                    return;
                }
            }
            if (platform === 'linux' && event.type === 'keydown' && event.keycode === 66) {
                if (linuxCapsLockState !== null) {
                    linuxCapsLockState = !linuxCapsLockState;
                }
                if (disabled) {
                    if (linuxCapsLockState !== null) {
                        if (bgwin && !bgwin.isDestroyed() && bgwinReady) {
                            bgwin.webContents.send('capslock-sync', linuxCapsLockState);
                            pendingCapsLockSync = null;
                        } else {
                            pendingCapsLockSync = linuxCapsLockState;
                        }
                    }
                    return;
                }
                if (!bgwinReady && pendingCapsLockSync !== null) {
                    pendingCapsLockSync = !pendingCapsLockSync;
                }
            }
            if (disabled) return;
            if (bgwin && !bgwin.isDestroyed()) {
                bgwin.webContents.send(event.type, {
                    keycode: event.keycode,
                    shiftKey: event.shift,
                    ctrlKey: event.ctrl,
                    altKey: event.alt,
                });
            }
        } else if (event.type === 'capslock' && typeof event.active === 'boolean') {
            linuxCapsLockState = event.active;
            if (bgwin && !bgwin.isDestroyed() && bgwinReady) {
                bgwin.webContents.send('capslock-sync', event.active);
                pendingCapsLockSync = null;
            } else {
                pendingCapsLockSync = event.active;
            }
        } else if (event.type === 'error') {
            errorReported = true;
            const detail = typeof event.message === 'string' && event.message.trim()
                ? event.message.trim()
                : 'Key listener backend failed to initialize.';
            if (event.code === 'PERMISSION_DENIED') {
                if (bgwin && !bgwin.isDestroyed()) {
                    bgwin.webContents.send('permission-error', detail);
                }
                dialog.showMessageBox({
                    type: 'warning',
                    title: 'Animalese Typing — Input Permission Required',
                    message: 'Cannot capture global keystrokes without input device permissions.',
                    detail,
                    buttons: ['OK']
                });
            } else {
                dialog.showMessageBox({
                    type: 'error',
                    title: 'Animalese Listener Error',
                    message: 'Key listener backend failed to initialize',
                    detail,
                    buttons: ['OK']
                });
            }
        }
    };

    listener.stdout.on('data', chunk => {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() ?? '';

        for (const rawLine of lines) {
            handleListenerLine(rawLine.trim());
        }
    });
    listener.stdout.on('end', () => {
        if (stdoutBuffer.trim()) {
            handleListenerLine(stdoutBuffer.trim());
        }
        stdoutBuffer = '';
    });
    listener.stderr.on('data', message => {
        console.log(`${platform}-listener:`, message);
        stderrTail = (stderrTail + message).slice(-1024);
    });
    listener.on('error', (err) => {
        errorReported = true;
        if (keyListener === listener) keyListener = null;
        const errorMsg = err && err.message ? err.message : String(err);
        console.error('animalese-listener spawn error:', errorMsg);
        dialog.showMessageBox({
            type: 'error',
            title: 'Animalese Listener Error',
            message: 'Failed to start key listener',
            detail: errorMsg,
            buttons: ['OK']
        });
    });
    listener.on('exit', (code, signal) => {
        console.error('animalese-listener exited:', code, signal);
        if (keyListener === listener) {
            keyListener = null;
            fallbackHotkeyHeld = false;
            fallbackHotkeyCode = null;
        }
    });
    listener.on('close', (code, signal) => {
        if (keyListener === listener) {
            keyListener = null;
            fallbackHotkeyHeld = false;
            fallbackHotkeyCode = null;
        }
        if (platform === 'linux' && code !== 0 && code !== null && !signal && !errorReported) {
            dialog.showMessageBox({
                type: 'error',
                title: 'Animalese Listener Error',
                message: 'Key listener exited unexpectedly',
                detail: stderrTail.trim() || `Exit code: ${code}`,
                buttons: ['OK']
            });
        }
    });
}
//#endregion

function stopKeyListener() {
    pendingCapsLockSync = null;
    linuxCapsLockState = null;
    fallbackHotkeyHeld = false;
    fallbackHotkeyCode = null;
    if (keyListener) {
        keyListener.kill();
        keyListener = null;
    }
}

app.on('ready', () => {
    setupMainWin();
    createTrayIcon();
    updateDisableHotkey(preferences.get('disable_hotkey'));
    updateWindowMonitoring({ force: true });
    syncKeyListenerState();
    if (process.platform === 'darwin') app.dock.hide();
    bgwin.hide();

    // stop keylisteners on sleep
    powerMonitor.on('suspend', () => {
        stopKeyListener();
    });
    powerMonitor.on('resume', () => {
        syncKeyListenerState();
        updateWindowMonitoring({ force: true });
    });
    if(!isDev) updateElectronApp();
});

app.on('activate', function () {
    if (bgwin === null) setupMainWin();
});

app.on('window-all-closed', function () {
    if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
    stopWindowMonitoring({ resetFocus: true });
    stopKeyListener();
    if (keyListener) {
        keyListener.kill('SIGKILL');
        keyListener = null;
    }
    if (bgwin) {
        bgwin.removeAllListeners();
        bgwin.close();
    }
    if (tray) tray.destroy();

    ipcMain.removeAllListeners();
    globalShortcut.unregisterAll();
});

app.on('quit', () => {
    if (keyListener) {
        keyListener.kill('SIGKILL');
    }
    app.exit(0);
});

export default app;
