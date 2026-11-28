const { Howl, Howler } = require('howler');// TODO: handle audio playback manually, without howler.js.
// handling it manually will allow me to change pitch without changing playback rate, which is not supported by howler.js
const path = require('path');
const { ipcRenderer } = require('electron');
const { getVoiceSprite, getVoiceRandomPool } = require('./voice-sprites.cjs');

let master_volume = ipcRenderer.sendSync('get-store-data-sync').volume;
ipcRenderer.on('updated-volume', (_, value) => master_volume = value);
let voice_profile = ipcRenderer.sendSync('get-store-data-sync').voice_profile;
ipcRenderer.on('updated-voice_profile', (_, value) => voice_profile = value);
let note_profile = ipcRenderer.sendSync('get-store-data-sync').note_profile;
ipcRenderer.on('updated-note_profile', (_, value) => note_profile = value);
let mode = ipcRenderer.sendSync('get-store-data-sync').audio_mode;
ipcRenderer.on('updated-audio_mode', (_, value) => mode = value);
let voice_language = ipcRenderer.sendSync('get-store-data-sync').voice_language || 'english';
ipcRenderer.on('updated-voice_language', (_, value) => {
    voice_language = value;
    rebuildSoundBanks();
});

const audio_path = path.join(__dirname, './../assets/audio/');
const file_type = ".ogg";

const waitingForRelease = {};// a list of audio paths waiting for key up event to be released
const activeChannels = {};// map of currently playing sounds on a given channel (only one sound per channel)
const INTONATION_EPSILON = 1e-6;

//#region Audio Sprite Maps
const sing = { 
    'nah': [2000 * 0,  2000],
    'me':  [2000 * 1,  2000],
    'now': [2000 * 2,  2000],
    'way': [2000 * 3,  2000],
    'oh':  [2000 * 4,  2000],
    'oh2': [2000 * 5,  2000],
    'me2': [2000 * 6,  2000],
}

// 60,000 / 100bpm = 600ms
const sfx_sprite = {
    'backspace'           : [600 * 0,  600],
    'enter'               : [600 * 1,  600],
    'tab'                 : [600 * 2,  600],
    'question'            : [600 * 3,  600],
    'exclamation'         : [600 * 4,  600],
    'at'                  : [600 * 5,  600],
    'pound'               : [600 * 6,  600],
    'dollar'              : [600 * 7,  600],
    'caret'               : [600 * 8,  600],
    'ampersand'           : [600 * 9,  600],
    'asterisk'            : [600 * 10, 600],
    'parenthesis_open'    : [600 * 11, 600],
    'parenthesis_closed'  : [600 * 12, 600],
    'bracket_open'        : [600 * 13, 600],
    'bracket_closed'      : [600 * 14, 600],
    'brace_open'          : [600 * 15, 600],
    'brace_closed'        : [600 * 16, 600],
    'tilde'               : [600 * 17, 600],
    'default'             : [600 * 18, 600],
    'arrow_left'          : [600 * 19, 600],
    'arrow_up'            : [600 * 20, 600],
    'arrow_right'         : [600 * 21, 600],
    'arrow_down'          : [600 * 22, 600],
    'slash_forward'       : [600 * 23, 600],
    'slash_back'          : [600 * 24, 600],
    'percent'             : [600 * 25, 600]
}
//endregion

function createAudioInstance(fileName, sprite = null) {
    return new Howl({
        src: [path.join(audio_path, fileName + file_type)], sprite,
        onloaderror: (id, err) => console.error('Load error:', err)
    });
}

const voiceTypes = ['f1', 'f2', 'f3', 'f4', 'm1', 'm2', 'm3', 'm4'];
let soundBanks = null;

function buildSoundBanks() {
    const instrumentVoices = ['girl', 'boy', 'cranky', 'kk_slider'];
    const instruments = ['organ', 'guitar', 'e_piano', 'synth', 'whistle'];

    const bank = {};
    
    const activeVoiceSprite = getVoiceSprite(voice_language);
    for (const voice of voiceTypes) {
        bank[voice] = createAudioInstance(`voice/${voice_language}/${voice}`, activeVoiceSprite);
    }

    bank['inst'] = {}
    for (const inst of instrumentVoices) bank.inst[inst] = createAudioInstance(`instrument/${inst}`, sing); 
    for (const inst of instruments) bank.inst[inst] = createAudioInstance(`instrument/${inst}`);

    bank['sfx'] = createAudioInstance('sfx', sfx_sprite);
    return bank;
}

function rebuildSoundBanks() {
    if (!soundBanks) {
        soundBanks = buildSoundBanks();
        return;
    }    
    const activeVoiceSprite = getVoiceSprite(voice_language);
    for (const voice of voiceTypes) {
        soundBanks[voice]?.unload();
        soundBanks[voice] = createAudioInstance(`voice/${voice_language}/${voice}`, activeVoiceSprite);
    }
}

function releaseSound(release_id, cut = true) {
    if (cut) cutOffAudio(waitingForRelease[release_id], 0.15);
    delete waitingForRelease[release_id];
}

function applyIntonation(bank, id, intonation, currentRate = 1, ramp = 2) {
    // Neutral intonation is an audible no-op, so avoid scheduling a 64-step timer ramp.
    if (!Number.isFinite(intonation) || Math.abs(intonation) <= INTONATION_EPSILON) return [];

    const duration = 3200; // ms duration for ramp
    const startRate = Math.max(currentRate, 0.01);
    const endRate = startRate * (
        intonation >= 0
            ? 1 + intonation * 3
            : 1 - ((Math.sqrt(Math.abs(1 - intonation * 3)) - 1) * 0.75)
    );
    const steps = 64;
    const interval = duration / steps;
    const timers = [];

    for (let i = 1; i <= steps; i++) {
        const t = i / steps;

        let easedT;
        if (ramp < 0) easedT = Math.pow(t, 1 - ramp); // ease-in
        else if (ramp > 0) easedT = 1 - Math.pow(1 - t, 1 + ramp); // ease-out
        else easedT = t; // linear
    
        const rate = startRate * ((endRate / startRate) ** easedT);

        timers.push(setTimeout(() => {
            if (bank.playing(id)) bank.rate(rate, id);
        }, i * interval));
    }

    return timers;
}

function clearAudioTimers(audio) {
    if (!audio?.intonationTimers) return;
    for (const timer of audio.intonationTimers) clearTimeout(timer);
    audio.intonationTimers = [];
}

// audio channel cutoff logic
function cutOffAudio(audio, release=0.025) {
    const CUTOFF_DURATION=release;
    const prev = audio;
    clearAudioTimers(prev);
    if (!prev || !prev.bank.playing(prev.id)) return;

    prev.bank.fade(prev.bank.volume(prev.id), 0, CUTOFF_DURATION * 1000, prev.id);
    setTimeout(() => prev.bank.stop(prev.id), CUTOFF_DURATION * 1000);
};

//#region Init Audio Manager
function createAudioManager() {

    const audioFileCache = {};
    soundBanks = buildSoundBanks();

    // main audio playback function
    function playSound(path, {volume=1, pitchShift=0, pitchVariation=0, intonation=0, note=60, channel=undefined, hold=undefined, noRandom=false, yelling=false} = {}) {
        if (!path || path === '') return;
        if (waitingForRelease[hold]) return;

        if(path === '&.gwah' && mode!==3) playSound('sfx.exclamation');
        if(path === '&.deska' && mode!==3) playSound('sfx.question');

        const isSpecial = path.startsWith('#');
        const isVoice = path.startsWith('&');
        const isInstrument = path.startsWith('%');
        const isSfx = path.startsWith('sfx')
        if (isSpecial) return; // no sounds for special commands
        
        if (mode===1 && isSfx) path = 'sfx.default';
        if (mode===2 && isVoice) path = 'sfx.default';
        if (mode===3 && !noRandom) {
            if (isVoice) { // play random animalese sound
                const sounds = getVoiceRandomPool(voice_language);
                path = `&.${sounds[Math.floor(Math.random() * sounds.length)]}`;
            }
            else if (isInstrument) { // play random note pitch
                path = `%.${ Math.floor(Math.random() * 36) + 36 }`;
            }
            else if (isSfx) { // play random sound effect
                const sounds = Object.keys(sfx_sprite)
                path = `sfx.${ sounds[Math.floor(Math.random() * sounds.length)] }`;
            }
        }

        if (isInstrument) {
            const parsedNote = parseInt(path.replace('%.', ''));
            note = isNaN(parsedNote) ? note : parsedNote;
            path = `inst.${note_profile.instrument}`;
            pitchShift += note_profile.transpose;
        }

        if (isVoice) { // apply animalese voice profile
            volume = yelling? .75: .65;
            pitchShift = (yelling? 1.5: 0) + voice_profile.pitch;
            pitchVariation = (yelling? 1: 0) + voice_profile.variation;
            intonation = voice_profile.intonation;
            channel = channel ?? 1;
            path = path.replace('&', voice_profile.type);
        }

        const parts = path.split(".");
        let bank, sprite;
        
        //parse audio identifier
        switch (parts.length) {
            case 1: {
                if (audioFileCache[path]) bank = audioFileCache[path];  
                else {
                    bank = new Howl({
                        src: [audio_path + path + file_type],
                        onloaderror: (id, err) => console.warn(`Load error for ${path}:`)
                    });
                    audioFileCache[path] = bank;
                }
                break;
            }
            case 2: {
                const [bankKey, soundName] = parts;
                bank = soundBanks[bankKey];
                sprite = soundName;
                break;
            }
            case 3: {
                const [bankKey, typeKey, soundName] = parts;
                bank = soundBanks[bankKey]?.[typeKey];
                sprite = soundName;
                break;
            }
            default:
                console.warn(`Unrecognized audio path format: ${path}`);
                return;
        }

        if (isInstrument){
            bank = bank[`${sprite}`];
            if (bank._sprite.length === 0) bank._sprite = {[`${sprite}`]: [0, 1000]};
            else {
                const sounds = Object.keys(bank._sprite);
                sprite = `${ sounds[Math.floor(Math.random() * sounds.length)] }`;
            }
        } 

        if ( !bank || !(sprite in bank._sprite) ) {
            console.warn(`Sound not found: ${path}`);
            return;
        }
        if (channel !== undefined) cutOffAudio(activeChannels[channel]);

        // play the audio
        const id = (bank._sprite) ? bank.play(sprite) : bank.play();

        // apply volume
        bank.volume(master_volume*volume, id);

        // calculate pitch with variation
        const finalPitch = (note - 60) + pitchShift + (Math.random()*2-1.0)*pitchVariation;
        const rate = Math.pow(2, finalPitch / 12.0);
        bank.rate(rate, id);
        
        // apply intonation
        const intonationTimers = intonation !== undefined ? applyIntonation(bank, id, intonation, bank.rate(id)) : [];
        const audioHandle = { bank, id, intonationTimers };
        // add this sound to a cutoff channel
        if (channel !== undefined) activeChannels[channel] = audioHandle;
        if (hold !== undefined) waitingForRelease[hold] = audioHandle;
    }
    return { play: playSound, release: releaseSound };
}

module.exports = { createAudioManager };
//#endregion
