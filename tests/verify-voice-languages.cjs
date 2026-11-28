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

console.log('PASS: voice-sprites, 80 audio files, and all 10 voice layouts verified');
