#include <iostream>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cerrno>
#include <string>
#include <csignal>
#include <cstdint>
#include <unordered_set>
#include <vector>
#include <dirent.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <unistd.h>
#include <poll.h>
#include <cstddef>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <linux/input.h>

//#region Evdev to X11 Keycode Mapping
// evdev keycodes are offset by 8 from X11 keycodes
inline int evdevToX11Keycode(int evdevCode) {
    return evdevCode + 8;
}

constexpr size_t kBitsPerLong = sizeof(unsigned long) * 8;
constexpr size_t nlongs(size_t bits) {
    return (bits + kBitsPerLong - 1) / kBitsPerLong;
}

inline bool testBit(size_t bit, const unsigned long* array) {
    return (array[bit / kBitsPerLong] & (1UL << (bit % kBitsPerLong))) != 0;
}

// X11 keycodes are 8-bit values in [8, 255], corresponding to evdev codes [0, 247].
// Filtering to [1, 247] also excludes BTN_* mouse/gamepad codes (>= 0x100) on combo devices.
constexpr uint16_t kMaxKeyboardEvdevCode = 247;
static_assert(kMaxKeyboardEvdevCode <= KEY_MAX, "kMaxKeyboardEvdevCode exceeds KEY_MAX");

inline bool isModifierOrLockKey(uint16_t code) {
    switch (code) {
        case KEY_LEFTSHIFT:
        case KEY_RIGHTSHIFT:
        case KEY_LEFTCTRL:
        case KEY_RIGHTCTRL:
        case KEY_LEFTALT:
        case KEY_RIGHTALT:
        case KEY_LEFTMETA:
        case KEY_RIGHTMETA:
        case KEY_CAPSLOCK:
        case KEY_NUMLOCK:
        case KEY_SCROLLLOCK:
            return true;
        default:
            return false;
    }
}

inline void emitKeyEvent(const char* type, int x11Keycode, bool shift, bool ctrl, bool alt) {
    std::cout << "{\"type\":\"" << type << "\",\"keycode\":" << x11Keycode
              << ",\"shift\":" << (shift ? "true" : "false")
              << ",\"ctrl\":" << (ctrl ? "true" : "false")
              << ",\"alt\":" << (alt ? "true" : "false")
              << "}" << std::endl;
}

std::string jsonEscape(const std::string& input) {
    std::string out;
    out.reserve(input.size() + 8);
    for (unsigned char c : input) {
        switch (c) {
            case '\\': out += "\\\\"; break;
            case '"':  out += "\\\""; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out += static_cast<char>(c);
                }
                break;
        }
    }
    return out;
}

inline void emitErrorEvent(const char* code, const std::string& message) {
    std::cout << "{\"type\":\"error\",\"code\":\"" << jsonEscape(code ? code : "")
              << "\",\"message\":\"" << jsonEscape(message) << "\"}" << std::endl;
}
//#endregion

//#region Dynamic X11 / XRecord ABI
struct _XDisplay;
using Display = _XDisplay;
using XPointer = char*;
using Status = int;
using Bool = int;
using XID = unsigned long;
using XRecordContext = XID;
using XRecordClientSpec = unsigned long;

struct XRecordRange8 {
    unsigned char first;
    unsigned char last;
};

struct XRecordRange16 {
    unsigned short first;
    unsigned short last;
};

struct XRecordExtRange {
    XRecordRange8 ext_major;
    XRecordRange16 ext_minor;
};

struct XRecordRange {
    XRecordRange8 core_requests;
    XRecordRange8 core_replies;
    XRecordExtRange ext_requests;
    XRecordExtRange ext_replies;
    XRecordRange8 delivered_events;
    XRecordRange8 device_events;
    XRecordRange8 errors;
    Bool client_started;
    Bool client_died;
};

struct XRecordInterceptData {
    XID id_base;
    unsigned long server_time;
    unsigned long client_seq;
    int category;
    Bool client_swapped;
    unsigned char* data;
    unsigned long data_len;
};

using XRecordInterceptProc = void (*)(XPointer, XRecordInterceptData*);

constexpr int kX11KeyPress = 2;
constexpr int kX11KeyRelease = 3;
constexpr unsigned int kX11ShiftMask = 1U << 0;
constexpr unsigned int kX11ControlMask = 1U << 2;
constexpr unsigned int kX11Mod1Mask = 1U << 3;
constexpr int kXRecordFromServer = 0;
constexpr XRecordClientSpec kXRecordAllClients = 3;

struct X11Api {
    void* libX11 = nullptr;
    void* libXtst = nullptr;

    Display* (*XOpenDisplay)(const char*) = nullptr;
    int (*XCloseDisplay)(Display*) = nullptr;
    int (*XFree)(void*) = nullptr;
    int (*XConnectionNumber)(Display*) = nullptr;
    int (*XSync)(Display*, Bool) = nullptr;

    Status (*XRecordQueryVersion)(Display*, int*, int*) = nullptr;
    XRecordRange* (*XRecordAllocRange)() = nullptr;
    XRecordContext (*XRecordCreateContext)(Display*, int, XRecordClientSpec*, int, XRecordRange**, int) = nullptr;
    Status (*XRecordEnableContextAsync)(Display*, XRecordContext, XRecordInterceptProc, XPointer) = nullptr;
    void (*XRecordProcessReplies)(Display*) = nullptr;
    Status (*XRecordDisableContext)(Display*, XRecordContext) = nullptr;
    Status (*XRecordFreeContext)(Display*, XRecordContext) = nullptr;
    void (*XRecordFreeData)(XRecordInterceptData*) = nullptr;

    bool load() {
        if (libX11 && libXtst) return true;

        libX11 = dlopen("libX11.so.6", RTLD_LAZY);
        if (!libX11) return false;

        libXtst = dlopen("libXtst.so.6", RTLD_LAZY);
        if (!libXtst) {
            unload();
            return false;
        }

        XOpenDisplay = reinterpret_cast<Display* (*)(const char*)>(dlsym(libX11, "XOpenDisplay"));
        XCloseDisplay = reinterpret_cast<int (*)(Display*)>(dlsym(libX11, "XCloseDisplay"));
        XFree = reinterpret_cast<int (*)(void*)>(dlsym(libX11, "XFree"));
        XConnectionNumber = reinterpret_cast<int (*)(Display*)>(dlsym(libX11, "XConnectionNumber"));
        XSync = reinterpret_cast<int (*)(Display*, Bool)>(dlsym(libX11, "XSync"));

        XRecordQueryVersion = reinterpret_cast<Status (*)(Display*, int*, int*)>(dlsym(libXtst, "XRecordQueryVersion"));
        XRecordAllocRange = reinterpret_cast<XRecordRange* (*)()>(dlsym(libXtst, "XRecordAllocRange"));
        XRecordCreateContext = reinterpret_cast<XRecordContext (*)(Display*, int, XRecordClientSpec*, int, XRecordRange**, int)>(dlsym(libXtst, "XRecordCreateContext"));
        XRecordEnableContextAsync = reinterpret_cast<Status (*)(Display*, XRecordContext, XRecordInterceptProc, XPointer)>(dlsym(libXtst, "XRecordEnableContextAsync"));
        XRecordProcessReplies = reinterpret_cast<void (*)(Display*)>(dlsym(libXtst, "XRecordProcessReplies"));
        XRecordDisableContext = reinterpret_cast<Status (*)(Display*, XRecordContext)>(dlsym(libXtst, "XRecordDisableContext"));
        XRecordFreeContext = reinterpret_cast<Status (*)(Display*, XRecordContext)>(dlsym(libXtst, "XRecordFreeContext"));
        XRecordFreeData = reinterpret_cast<void (*)(XRecordInterceptData*)>(dlsym(libXtst, "XRecordFreeData"));

        if (!XOpenDisplay || !XCloseDisplay || !XFree || !XConnectionNumber || !XSync ||
            !XRecordQueryVersion || !XRecordAllocRange || !XRecordCreateContext ||
            !XRecordEnableContextAsync || !XRecordProcessReplies ||
            !XRecordDisableContext || !XRecordFreeContext || !XRecordFreeData) {
            unload();
            return false;
        }
        return true;
    }

    void unload() {
        if (libXtst) {
            dlclose(libXtst);
            libXtst = nullptr;
        }
        if (libX11) {
            dlclose(libX11);
            libX11 = nullptr;
        }
        XOpenDisplay = nullptr;
        XCloseDisplay = nullptr;
        XFree = nullptr;
        XConnectionNumber = nullptr;
        XSync = nullptr;
        XRecordQueryVersion = nullptr;
        XRecordAllocRange = nullptr;
        XRecordCreateContext = nullptr;
        XRecordEnableContextAsync = nullptr;
        XRecordProcessReplies = nullptr;
        XRecordDisableContext = nullptr;
        XRecordFreeContext = nullptr;
        XRecordFreeData = nullptr;
    }

    ~X11Api() {
        unload();
    }
};

X11Api x11;
//#endregion

//#region X11 Backend
volatile sig_atomic_t running = 1;

void x11Callback(XPointer, XRecordInterceptData* data) {
    if (!running) {
        if (data) x11.XRecordFreeData(data);
        return;
    }

    if (!data || data->category != kXRecordFromServer || !data->data || data->data_len < 8) {
        if (data) x11.XRecordFreeData(data);
        return;
    }

    unsigned char* d = data->data;
    int type = d[0] & 0x7F;
    if (type != kX11KeyPress && type != kX11KeyRelease) {
        x11.XRecordFreeData(data);
        return;
    }

    int keycode = d[1];
    unsigned int state = static_cast<unsigned int>(d[28]) | (static_cast<unsigned int>(d[29]) << 8);
    bool shift = (state & kX11ShiftMask) != 0;
    bool ctrl = (state & kX11ControlMask) != 0;
    bool alt = (state & kX11Mod1Mask) != 0;

    const char* t = (type == kX11KeyPress) ? "keydown" : "keyup";
    emitKeyEvent(t, keycode, shift, ctrl, alt);

    x11.XRecordFreeData(data);
}

bool runX11Backend() {
    if (!x11.load()) {
        const std::string msg = "Failed to load libX11.so.6 / libXtst.so.6 for X11 backend.";
        std::cerr << msg << std::endl;
        emitErrorEvent("BACKEND_INIT_FAILED", msg);
        return false;
    }

    Display* controlDpy = x11.XOpenDisplay(nullptr);
    if (!controlDpy) {
        const std::string msg = "Failed to open X11 display.";
        std::cerr << msg << std::endl;
        emitErrorEvent("BACKEND_INIT_FAILED", msg);
        return false;
    }

    Display* dataDpy = x11.XOpenDisplay(nullptr);
    if (!dataDpy) {
        x11.XCloseDisplay(controlDpy);
        const std::string msg = "Failed to open X11 data display connection.";
        std::cerr << msg << std::endl;
        emitErrorEvent("BACKEND_INIT_FAILED", msg);
        return false;
    }

    int major = 0, minor = 0;
    if (!x11.XRecordQueryVersion(controlDpy, &major, &minor)) {
        x11.XCloseDisplay(dataDpy);
        x11.XCloseDisplay(controlDpy);
        const std::string msg = "X11 RECORD extension is not available on this X server.";
        std::cerr << msg << std::endl;
        emitErrorEvent("BACKEND_INIT_FAILED", msg);
        return false;
    }

    XRecordRange* range = x11.XRecordAllocRange();
    if (!range) {
        x11.XCloseDisplay(dataDpy);
        x11.XCloseDisplay(controlDpy);
        const std::string msg = "Failed to allocate XRecordRange.";
        std::cerr << msg << std::endl;
        emitErrorEvent("BACKEND_INIT_FAILED", msg);
        return false;
    }
    range->device_events.first = kX11KeyPress;
    range->device_events.last = kX11KeyRelease;

    XRecordClientSpec clients = kXRecordAllClients;
    XRecordContext context = x11.XRecordCreateContext(controlDpy, 0, &clients, 1, &range, 1);
    x11.XFree(range);
    if (!context) {
        x11.XCloseDisplay(dataDpy);
        x11.XCloseDisplay(controlDpy);
        const std::string msg = "Failed to create X11 XRecord context.";
        std::cerr << msg << std::endl;
        emitErrorEvent("BACKEND_INIT_FAILED", msg);
        return false;
    }

    // Ensure the X server processes context creation before enabling it on dataDpy.
    x11.XSync(controlDpy, 0);

    if (!x11.XRecordEnableContextAsync(dataDpy, context, x11Callback, nullptr)) {
        x11.XRecordFreeContext(controlDpy, context);
        x11.XCloseDisplay(dataDpy);
        x11.XCloseDisplay(controlDpy);
        const std::string msg = "Failed to enable X11 XRecord context.";
        std::cerr << msg << std::endl;
        emitErrorEvent("BACKEND_INIT_FAILED", msg);
        return false;
    }

    int xfd = x11.XConnectionNumber(dataDpy);
    bool disconnected = false;
    while (running) {
        x11.XRecordProcessReplies(dataDpy);
        if (!running) break;

        struct pollfd pfd = {};
        pfd.fd = xfd;
        pfd.events = POLLIN;
        int ret = poll(&pfd, 1, 100);
        if (ret < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (ret > 0 && (pfd.revents & (POLLERR | POLLHUP | POLLNVAL))) {
            disconnected = true;
            break;
        }
    }

    if (!disconnected) {
        x11.XRecordDisableContext(controlDpy, context);
        x11.XSync(controlDpy, 0);
        x11.XRecordProcessReplies(dataDpy);
        x11.XRecordFreeContext(controlDpy, context);
        x11.XSync(controlDpy, 0);
    }
    x11.XCloseDisplay(dataDpy);
    x11.XCloseDisplay(controlDpy);
    return true;
}
//#endregion

//#region Evdev Backend (Wayland/Universal)
struct KeyboardDevice {
    int fd;
    std::string path;
    std::string name;
    std::unordered_set<uint16_t> pressedKeys;
};

std::vector<KeyboardDevice> keyboards;

void syncInitialKeyState(KeyboardDevice& kb) {
    unsigned long keyState[nlongs(KEY_MAX + 1)] = {};
    if (ioctl(kb.fd, EVIOCGKEY(sizeof(keyState)), keyState) < 0) {
        return;
    }
    for (uint16_t code = 1; code <= kMaxKeyboardEvdevCode; code++) {
        if (testBit(code, keyState)) {
            kb.pressedKeys.insert(code);
        }
    }
}

void computeModifiers(const std::vector<KeyboardDevice>& kbs, bool& shift, bool& ctrl, bool& alt) {
    shift = false;
    ctrl = false;
    alt = false;
    for (const auto& kb : kbs) {
        if (kb.pressedKeys.count(KEY_LEFTSHIFT) || kb.pressedKeys.count(KEY_RIGHTSHIFT)) {
            shift = true;
        }
        if (kb.pressedKeys.count(KEY_LEFTCTRL) || kb.pressedKeys.count(KEY_RIGHTCTRL)) {
            ctrl = true;
        }
        if (kb.pressedKeys.count(KEY_LEFTALT) || kb.pressedKeys.count(KEY_RIGHTALT)) {
            alt = true;
        }
    }
}

void reconcileStuckKeys(KeyboardDevice& kb, const std::vector<KeyboardDevice>& allKbs) {
    if (kb.pressedKeys.empty()) return;

    unsigned long keyState[nlongs(KEY_MAX + 1)] = {};
    if (ioctl(kb.fd, EVIOCGKEY(sizeof(keyState)), keyState) < 0) {
        return;
    }

    std::vector<uint16_t> stuckKeys;
    for (uint16_t code : kb.pressedKeys) {
        if (!testBit(code, keyState)) {
            stuckKeys.push_back(code);
        }
    }

    if (stuckKeys.empty()) return;

    for (uint16_t code : stuckKeys) {
        kb.pressedKeys.erase(code);
    }

    bool shift = false, ctrl = false, alt = false;
    computeModifiers(allKbs, shift, ctrl, alt);
    for (uint16_t code : stuckKeys) {
        emitKeyEvent("keyup", evdevToX11Keycode(code), shift, ctrl, alt);
    }
}

void emitInitialCapsLockState(const std::vector<KeyboardDevice>& kbs) {
    bool foundLedCap = false;
    bool capsActive = false;

    for (const auto& kb : kbs) {
        unsigned long evBits[nlongs(EV_MAX + 1)] = {};
        if (ioctl(kb.fd, EVIOCGBIT(0, sizeof(evBits)), evBits) < 0) continue;
        if (!testBit(EV_LED, evBits)) continue;

        unsigned long ledCaps[nlongs(LED_MAX + 1)] = {};
        if (ioctl(kb.fd, EVIOCGBIT(EV_LED, sizeof(ledCaps)), ledCaps) < 0) continue;
        if (!testBit(LED_CAPSL, ledCaps)) continue;

        unsigned long ledState[nlongs(LED_MAX + 1)] = {};
        if (ioctl(kb.fd, EVIOCGLED(sizeof(ledState)), ledState) < 0) continue;

        foundLedCap = true;
        if (testBit(LED_CAPSL, ledState)) {
            capsActive = true;
            break;
        }
    }

    if (foundLedCap) {
        std::cout << "{\"type\":\"capslock\",\"active\":" << (capsActive ? "true" : "false") << "}" << std::endl;
    }
}

std::string getDeviceName(int fd) {
    char nameBuf[256] = {};
    if (ioctl(fd, EVIOCGNAME(sizeof(nameBuf) - 1), nameBuf) >= 0 && nameBuf[0] != '\0') {
        return std::string(nameBuf);
    }
    return "Unknown";
}

// Check if device exposes keyboard capabilities (EV_KEY with core typing keys).
// Avoids fragile name blacklists that can reject combo receivers (e.g. wireless keyboard+mouse dongles).
bool isKeyboard(int fd) {
    unsigned long evBits[nlongs(EV_MAX + 1)] = {};
    if (ioctl(fd, EVIOCGBIT(0, sizeof(evBits)), evBits) < 0) return false;
    if (!testBit(EV_KEY, evBits)) return false;

    unsigned long keyBits[nlongs(KEY_MAX + 1)] = {};
    if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(keyBits)), keyBits) < 0) return false;

    return testBit(KEY_A, keyBits) &&
           testBit(KEY_Z, keyBits) &&
           testBit(KEY_SPACE, keyBits) &&
           testBit(KEY_ENTER, keyBits);
}

bool tryOpenKeyboard(const std::string& path, std::vector<KeyboardDevice>& kbs, bool* permissionDenied = nullptr) {
    for (const auto& existing : kbs) {
        if (existing.path == path) {
            return false;
        }
    }

    int fd = open(path.c_str(), O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) {
        if (permissionDenied && (errno == EACCES || errno == EPERM)) {
            *permissionDenied = true;
        }
        return false;
    }

    if (!isKeyboard(fd)) {
        close(fd);
        return false;
    }

    std::string name = getDeviceName(fd);
    std::cerr << "Found keyboard: " << path << " (" << name << ")" << std::endl;
    KeyboardDevice kb{fd, path, name, {}};
    syncInitialKeyState(kb);
    kbs.push_back(std::move(kb));
    return true;
}

void removeKeyboardAt(size_t idx, std::vector<KeyboardDevice>& kbs) {
    if (idx >= kbs.size()) return;

    std::vector<uint16_t> heldKeys(kbs[idx].pressedKeys.begin(), kbs[idx].pressedKeys.end());
    std::cerr << "Keyboard disconnected: " << kbs[idx].path << " (" << kbs[idx].name << ")" << std::endl;
    close(kbs[idx].fd);
    kbs.erase(kbs.begin() + static_cast<std::ptrdiff_t>(idx));

    if (!heldKeys.empty()) {
        bool shift = false, ctrl = false, alt = false;
        computeModifiers(kbs, shift, ctrl, alt);
        for (uint16_t code : heldKeys) {
            emitKeyEvent("keyup", evdevToX11Keycode(code), shift, ctrl, alt);
        }
    }
}

// find all keyboard devices in /dev/input/
std::vector<KeyboardDevice> findAllKeyboards(bool& permissionDenied) {
    std::vector<KeyboardDevice> result;
    permissionDenied = false;
    DIR* dir = opendir("/dev/input");
    if (!dir) {
        if (errno == EACCES || errno == EPERM) {
            permissionDenied = true;
        }
        return result;
    }

    struct dirent* entry;
    while ((entry = readdir(dir)) != nullptr) {
        if (strncmp(entry->d_name, "event", 5) != 0) continue;
        std::string path = std::string("/dev/input/") + entry->d_name;
        tryOpenKeyboard(path, result, &permissionDenied);
    }

    closedir(dir);
    return result;
}

bool drainInotify(int inotifyFd, std::vector<KeyboardDevice>& kbs) {
    bool changed = false;
    alignas(struct inotify_event) char buf[4096];

    while (true) {
        ssize_t bytes = read(inotifyFd, buf, sizeof(buf));
        if (bytes < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            if (errno == EINTR) continue;
            break;
        }
        if (bytes == 0) break;

        size_t offset = 0;
        const size_t total = static_cast<size_t>(bytes);
        while (offset + sizeof(struct inotify_event) <= total) {
            const auto* ev = reinterpret_cast<const struct inotify_event*>(buf + offset);
            const size_t step = sizeof(struct inotify_event) + ev->len;
            if (step > total - offset) break;
            offset += step;

            if (ev->len == 0) continue;

            size_t nameLen = strnlen(ev->name, ev->len);
            std::string name(ev->name, nameLen);
            if (name.rfind("event", 0) != 0) continue;

            std::string fullPath = "/dev/input/" + name;
            if (ev->mask & (IN_CREATE | IN_ATTRIB)) {
                if (tryOpenKeyboard(fullPath, kbs)) {
                    changed = true;
                }
            } else if (ev->mask & IN_DELETE) {
                for (size_t i = 0; i < kbs.size(); i++) {
                    if (kbs[i].path == fullPath) {
                        removeKeyboardAt(i, kbs);
                        changed = true;
                        break;
                    }
                }
            }
        }
    }

    return changed;
}

void rebuildPollFds(const std::vector<KeyboardDevice>& kbs, int inotifyFd, std::vector<struct pollfd>& fds) {
    fds.clear();
    fds.reserve(kbs.size() + (inotifyFd >= 0 ? 1 : 0));
    for (const auto& kb : kbs) {
        fds.push_back({kb.fd, POLLIN, 0});
    }
    if (inotifyFd >= 0) {
        fds.push_back({inotifyFd, POLLIN, 0});
    }
}

bool runEvdevBackend() {
    bool permissionDenied = false;
    keyboards = findAllKeyboards(permissionDenied);

    if (keyboards.empty()) {
        if (permissionDenied) {
            const std::string msg =
                "Permission denied reading /dev/input/. Add your user to the 'input' group "
                "(sudo usermod -aG input $USER) and log out and back in.";
            std::cerr << msg << std::endl;
            emitErrorEvent("PERMISSION_DENIED", msg);
        } else {
            const std::string msg = "No keyboard devices found in /dev/input/.";
            std::cerr << msg << std::endl;
            emitErrorEvent("NO_DEVICES", msg);
        }
        return false;
    }

    std::cerr << "Listening on " << keyboards.size() << " keyboard(s)" << std::endl;
    emitInitialCapsLockState(keyboards);

    int inotifyFd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (inotifyFd >= 0) {
        if (inotify_add_watch(inotifyFd, "/dev/input", IN_CREATE | IN_ATTRIB | IN_DELETE) < 0) {
            close(inotifyFd);
            inotifyFd = -1;
        }
    }

    std::vector<struct pollfd> fds;
    bool fdsDirty = true;

    while (running) {
        if (fdsDirty) {
            rebuildPollFds(keyboards, inotifyFd, fds);
            fdsDirty = false;
        }
        if (fds.empty()) break;

        int ret = poll(fds.data(), fds.size(), 100); // 100ms timeout
        if (ret < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (ret == 0) {
            // Periodically reconcile any held keys against kernel state in case of missed releases.
            for (auto& kb : keyboards) {
                if (!kb.pressedKeys.empty()) {
                    reconcileStuckKeys(kb, keyboards);
                }
            }
            continue;
        }

        const size_t kbCount = keyboards.size();
        std::vector<size_t> disconnected;

        for (size_t i = 0; i < kbCount; i++) {
            const short revents = fds[i].revents;
            if (revents & (POLLERR | POLLHUP | POLLNVAL)) {
                disconnected.push_back(i);
                continue;
            }
            if (!(revents & POLLIN)) continue;

            bool hadKeyActivity = false;
            bool deviceLost = false;
            struct input_event events[64];
            while (true) {
                ssize_t bytes = read(keyboards[i].fd, events, sizeof(events));
                if (bytes < 0) {
                    if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                    if (errno == EINTR) continue;
                    if (errno == ENODEV || errno == EIO) {
                        deviceLost = true;
                    }
                    break;
                }
                if (bytes < static_cast<ssize_t>(sizeof(struct input_event))) break;

                size_t count = static_cast<size_t>(bytes) / sizeof(struct input_event);
                for (size_t j = 0; j < count; j++) {
                    const struct input_event& ev = events[j];
                    if (ev.type == EV_SYN && ev.code == SYN_DROPPED) {
                        hadKeyActivity = true;
                        continue;
                    }
                    if (ev.type != EV_KEY) continue;
                    if (ev.code == 0 || ev.code > kMaxKeyboardEvdevCode) continue;

                    hadKeyActivity = true;

                    // ev.value: 0 = release, 1 = press, 2 = repeat
                    if (ev.value == 1) {
                        keyboards[i].pressedKeys.insert(ev.code);
                        bool shift = false, ctrl = false, alt = false;
                        computeModifiers(keyboards, shift, ctrl, alt);
                        emitKeyEvent("keydown", evdevToX11Keycode(ev.code), shift, ctrl, alt);
                    } else if (ev.value == 0) {
                        keyboards[i].pressedKeys.erase(ev.code);
                        bool shift = false, ctrl = false, alt = false;
                        computeModifiers(keyboards, shift, ctrl, alt);
                        emitKeyEvent("keyup", evdevToX11Keycode(ev.code), shift, ctrl, alt);
                    } else if (ev.value == 2) {
                        keyboards[i].pressedKeys.insert(ev.code);
                        if (!isModifierOrLockKey(ev.code)) {
                            bool shift = false, ctrl = false, alt = false;
                            computeModifiers(keyboards, shift, ctrl, alt);
                            emitKeyEvent("keydown", evdevToX11Keycode(ev.code), shift, ctrl, alt);
                        }
                    }
                }
            }

            if (deviceLost) {
                disconnected.push_back(i);
            } else if (hadKeyActivity) {
                reconcileStuckKeys(keyboards[i], keyboards);
            }
        }

        // Handle inotify events using snapshot index before mutating keyboards
        bool inotifyReady = (inotifyFd >= 0 && fds.size() > kbCount && (fds[kbCount].revents & POLLIN));
        bool inotifyError = (inotifyFd >= 0 && fds.size() > kbCount && (fds[kbCount].revents & (POLLERR | POLLHUP | POLLNVAL)));

        // Remove disconnected keyboards in reverse index order
        for (auto it = disconnected.rbegin(); it != disconnected.rend(); ++it) {
            removeKeyboardAt(*it, keyboards);
            fdsDirty = true;
        }

        if (inotifyError) {
            close(inotifyFd);
            inotifyFd = -1;
            fdsDirty = true;
        } else if (inotifyReady) {
            if (drainInotify(inotifyFd, keyboards)) {
                fdsDirty = true;
            }
        }
    }

    if (inotifyFd >= 0) {
        close(inotifyFd);
    }

    // cleanup all keyboards
    for (auto& kb : keyboards) {
        close(kb.fd);
    }
    keyboards.clear();

    return true;
}
//#endregion

//#region Signal Handling
void signalHandler(int) {
    running = 0;
}

void installSignalHandlers() {
    struct sigaction sa = {};
    sa.sa_handler = signalHandler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0; // Do not set SA_RESTART so poll() wakes up on SIGINT/SIGTERM
    sigaction(SIGINT, &sa, nullptr);
    sigaction(SIGTERM, &sa, nullptr);
}
//#endregion

//#region Backend Detection
bool isWaylandSession() {
    const char* waylandDisplay = std::getenv("WAYLAND_DISPLAY");
    const char* xdgSessionType = std::getenv("XDG_SESSION_TYPE");

    // check if WAYLAND_DISPLAY is set
    if (waylandDisplay && strlen(waylandDisplay) > 0) {
        return true;
    }

    // check XDG_SESSION_TYPE
    if (xdgSessionType && strcmp(xdgSessionType, "wayland") == 0) {
        return true;
    }

    return false;
}

bool canUseX11() {
    if (!x11.load()) return false;
    Display* testDpy = x11.XOpenDisplay(nullptr);
    if (testDpy) {
        int major = 0, minor = 0;
        bool hasRecord = x11.XRecordQueryVersion(testDpy, &major, &minor) != 0;
        x11.XCloseDisplay(testDpy);
        return hasRecord;
    }
    return false;
}
//#endregion

int main(int argc, char* argv[]) {
    installSignalHandlers();

    enum class BackendPreference { Auto, X11, Evdev };
    BackendPreference pref = BackendPreference::Auto;

    // parse arguments for explicit backend selection (last flag wins)
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--x11") == 0) {
            pref = BackendPreference::X11;
        } else if (strcmp(argv[i], "--evdev") == 0 || strcmp(argv[i], "--wayland") == 0) {
            pref = BackendPreference::Evdev;
        }
    }

    bool useEvdev = false;

    if (pref == BackendPreference::X11) {
        std::cerr << "Backend: X11 (forced via --x11)" << std::endl;
        useEvdev = false;
    } else if (pref == BackendPreference::Evdev) {
        std::cerr << "Backend: evdev (forced via --evdev/--wayland)" << std::endl;
        useEvdev = true;
    } else if (isWaylandSession()) {
        std::cerr << "Backend: evdev (Wayland session detected)" << std::endl;
        useEvdev = true;
    } else if (canUseX11()) {
        std::cerr << "Backend: X11 (X11 session detected)" << std::endl;
        useEvdev = false;
    } else {
        std::cerr << "Backend: evdev (fallback, X11 unavailable)" << std::endl;
        useEvdev = true;
    }

    bool success;
    if (useEvdev) {
        success = runEvdevBackend();
    } else {
        success = runX11Backend();
    }

    if (!success) {
        std::cerr << "Error: Failed to initialize " << (useEvdev ? "evdev" : "X11") << " backend" << std::endl;
    }

    return success ? 0 : 1;
}
