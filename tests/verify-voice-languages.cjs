'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
    VOICE_LANGUAGES,
    BASE_VOICE_SPRITE,
    EXTRA_VOICE_SLOTS,
    getVoiceSprite,
    getVoiceRandomPool,
} = require('../utils/voice-sprites.cjs');

const ROOT_DIR = path.join(__dirname, '..');
const VOICE_TYPES = ['f1', 'f2', 'f3', 'f4', 'm1', 'm2', 'm3', 'm4'];
const BTN_WIDTH = { s: 1, m: 2, l: 3 };
const MAX_ROW_WIDTH = 13;

assert.strictEqual(VOICE_LANGUAGES.length, 10, 'Expected 10 voice languages');
assert.deepStrictEqual(BASE_VOICE_SPRITE.a, [0, 200]);
assert.deepStrictEqual(BASE_VOICE_SPRITE['0'], [7000, 200]);
assert.deepStrictEqual(BASE_VOICE_SPRITE.ok, [7200, 600]);
assert.deepStrictEqual(BASE_VOICE_SPRITE.deska, [8400, 600]);

const esSprite = getVoiceSprite('spanish');
assert.deepStrictEqual(esSprite.ntilde, [9000, 200]);

const ruSprite = getVoiceSprite('russian');
assert.strictEqual(EXTRA_VOICE_SLOTS.russian.length, 7);
assert.deepStrictEqual(ruSprite.ru_yo, [9000 + 6 * 200, 200]);

const jaSprite = getVoiceSprite('japanese');
assert.strictEqual(EXTRA_VOICE_SLOTS.japanese.length, 68);
assert.deepStrictEqual(jaSprite.kana_a, [9000, 200]);
assert.deepStrictEqual(jaSprite.kana_po, [9000 + 67 * 200, 200]);

assert.strictEqual(getVoiceRandomPool('english').length, 26);
assert.strictEqual(getVoiceRandomPool('japanese').length, 68);

let totalAudioFiles = 0;

for (const lang of VOICE_LANGUAGES) {
    // 1. Verify all 8 non-empty .ogg files exist in assets/audio/voice/<lang>/
    const audioDir = path.join(ROOT_DIR, 'assets', 'audio', 'voice', lang);
    assert.ok(fs.existsSync(audioDir), `Missing audio directory for ${lang}`);
    const oggFiles = fs.readdirSync(audioDir).filter((f) => f.endsWith('.ogg'));
    assert.strictEqual(oggFiles.length, 8, `Expected 8 .ogg files for ${lang}, found ${oggFiles.length}`);
    for (const voice of VOICE_TYPES) {
        const audioPath = path.join(audioDir, `${voice}.ogg`);
        assert.ok(fs.existsSync(audioPath), `Missing audio file ${audioPath}`);
        const stat = fs.statSync(audioPath);
        assert.ok(stat.size > 0, `Audio file is empty: ${audioPath}`);
        totalAudioFiles++;
    }

    // 2. Verify valid JSON layout exists in assets/layouts/voice/<lang>.json
    const layoutPath = path.join(ROOT_DIR, 'assets', 'layouts', 'voice', `${lang}.json`);
    assert.ok(fs.existsSync(layoutPath), `Missing layout file for ${lang}`);
    const layout = JSON.parse(fs.readFileSync(layoutPath, 'utf8'));
    assert.ok(Array.isArray(layout) && layout.length > 0, `Layout for ${lang} must be a non-empty array of rows`);

    const sprite = getVoiceSprite(lang);
    const seenKeys = new Set();

    layout.forEach((row, rowIdx) => {
        assert.ok(Array.isArray(row) && row.length > 0, `Row ${rowIdx} in ${lang}.json must be a non-empty array`);
        let rowWidth = 0;

        for (const button of row) {
            assert.strictEqual(typeof button.label, 'string', `Button missing string label in ${lang}.json row ${rowIdx}`);
            assert.ok(button.label.length > 0, `Button has empty label in ${lang}.json row ${rowIdx}`);
            assert.ok(Object.prototype.hasOwnProperty.call(BTN_WIDTH, button.btnType), `Unknown btnType "${button.btnType}" in ${lang}.json row ${rowIdx}`);
            rowWidth += BTN_WIDTH[button.btnType];

            // 3. Every sound (&.<key>) in every layout exists in getVoiceSprite(lang)
            assert.strictEqual(typeof button.sound, 'string', `Button "${button.label}" missing sound in ${lang}.json`);
            assert.ok(button.sound.startsWith('&.'), `Button "${button.label}" sound "${button.sound}" must start with "&." in ${lang}.json`);
            const key = button.sound.slice(2);
            assert.ok(
                Object.prototype.hasOwnProperty.call(sprite, key),
                `Sound slot "${key}" for "${button.label}" in ${lang}.json does not exist in getVoiceSprite("${lang}")`
            );
            seenKeys.add(key);
        }

        // 4. Every row in every layout has total width <= 13 units
        assert.ok(
            rowWidth <= MAX_ROW_WIDTH,
            `Row ${rowIdx} in ${lang}.json exceeds max width ${MAX_ROW_WIDTH} (got ${rowWidth})`
        );
    });

    // Language-specific extra slot coverage sanity checks
    for (const extraKey of EXTRA_VOICE_SLOTS[lang] || []) {
        assert.ok(seenKeys.has(extraKey), `Extra slot "${extraKey}" missing from ${lang}.json`);
    }
}

assert.strictEqual(totalAudioFiles, 80, `Expected 80 total .ogg files, found ${totalAudioFiles}`);

// 5. Verify editor.html #voice_language contains all 10 options with matching translation keys
const editorHtml = fs.readFileSync(path.join(ROOT_DIR, 'editor.html'), 'utf8');
const voiceSelectMatch = editorHtml.match(/<select\s+id="voice_language"[^>]*>([\s\S]*?)<\/select>/);
assert.ok(voiceSelectMatch, 'Missing #voice_language <select> in editor.html');
const voiceSelectHtml = voiceSelectMatch[1];
for (const lang of VOICE_LANGUAGES) {
    const optionPattern = new RegExp(
        `<option\\s+value="${lang}"\\s+translation="voice\\.language\\.${lang}"`
    );
    assert.ok(
        optionPattern.test(voiceSelectHtml),
        `editor.html #voice_language missing option for "${lang}" with translation="voice.language.${lang}"`
    );
}

// 6. Verify all 7 assets/lang/*.json files are valid JSON and define non-empty voice.language.<lang> for all 10 languages
const EXPECTED_UI_LANG_FILES = ['de.json', 'en.json', 'es.json', 'fr.json', 'ja.json', 'ko.json', 'zh_CN.json'];
const langDir = path.join(ROOT_DIR, 'assets', 'lang');
const actualLangFiles = fs.readdirSync(langDir).filter((f) => f.endsWith('.json')).sort();
assert.deepStrictEqual(
    actualLangFiles,
    EXPECTED_UI_LANG_FILES,
    `Expected UI translation files ${EXPECTED_UI_LANG_FILES.join(', ')}, found ${actualLangFiles.join(', ')}`
);

for (const file of actualLangFiles) {
    const translations = JSON.parse(fs.readFileSync(path.join(langDir, file), 'utf8'));
    for (const lang of VOICE_LANGUAGES) {
        const key = `voice.language.${lang}`;
        assert.strictEqual(typeof translations[key], 'string', `Missing "${key}" in assets/lang/${file}`);
        assert.ok(translations[key].trim().length > 0, `Empty "${key}" in assets/lang/${file}`);
    }
}

console.log('PASS: voice-sprites, 80 audio files, 10 voice layouts, editor.html, and 7 UI translation files verified');
