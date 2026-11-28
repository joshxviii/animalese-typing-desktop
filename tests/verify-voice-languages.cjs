'use strict';
const assert = require('assert');
const {
    VOICE_LANGUAGES,
    BASE_VOICE_SPRITE,
    EXTRA_VOICE_SLOTS,
    getVoiceSprite,
    getVoiceRandomPool,
} = require('../utils/voice-sprites.cjs');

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

console.log('PASS: voice-sprites unit checks');
