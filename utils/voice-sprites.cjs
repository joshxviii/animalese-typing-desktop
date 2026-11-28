'use strict';

const VOICE_LANGUAGES = [
    'english',
    'spanish',
    'german',
    'french',
    'italian',
    'japanese',
    'korean',
    'dutch',
    'portuguese',
    'russian',
];

const BASE_VOICE_SPRITE = {
    a: [200 * 0, 200],  b: [200 * 1, 200],  c: [200 * 2, 200],  d: [200 * 3, 200],
    e: [200 * 4, 200],  f: [200 * 5, 200],  g: [200 * 6, 200],  h: [200 * 7, 200],
    i: [200 * 8, 200],  j: [200 * 9, 200],  k: [200 * 10, 200], l: [200 * 11, 200],
    m: [200 * 12, 200], n: [200 * 13, 200], o: [200 * 14, 200], p: [200 * 15, 200],
    q: [200 * 16, 200], r: [200 * 17, 200], s: [200 * 18, 200], t: [200 * 19, 200],
    u: [200 * 20, 200], v: [200 * 21, 200], w: [200 * 22, 200], x: [200 * 23, 200],
    y: [200 * 24, 200], z: [200 * 25, 200],
    '1': [200 * 26, 200], '2': [200 * 27, 200], '3': [200 * 28, 200],
    '4': [200 * 29, 200], '5': [200 * 30, 200], '6': [200 * 31, 200],
    '7': [200 * 32, 200], '8': [200 * 33, 200], '9': [200 * 34, 200],
    '0': [200 * 35, 200],
    ok:    [600 * 0 + 200 * 36, 600],
    gwah:  [600 * 1 + 200 * 36, 600],
    deska: [600 * 2 + 200 * 36, 600],
};

const BASE_LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('');

const EXTRA_VOICE_SLOTS = {
    spanish: ['ntilde'],
    russian: ['ru_kh', 'ru_hard', 'ru_zh', 'ru_e', 'ru_b', 'ru_yu', 'ru_yo'],
    japanese: [
        'kana_a', 'kana_i', 'kana_u', 'kana_e', 'kana_o',
        'kana_ka', 'kana_ki', 'kana_ku', 'kana_ke', 'kana_ko',
        'kana_sa', 'kana_si', 'kana_su', 'kana_se', 'kana_so',
        'kana_ta', 'kana_chi', 'kana_tsu', 'kana_te', 'kana_to',
        'kana_na', 'kana_ni', 'kana_nu', 'kana_ne', 'kana_no',
        'kana_ha', 'kana_hi', 'kana_hu', 'kana_he', 'kana_ho',
        'kana_ma', 'kana_mi', 'kana_mu', 'kana_me', 'kana_mo',
        'kana_ya', 'kana_yu', 'kana_yo',
        'kana_ra', 'kana_ri', 'kana_ru', 'kana_re', 'kana_ro',
        'kana_wa', 'kana_n',
        'kana_ga', 'kana_gi', 'kana_gu', 'kana_ge', 'kana_go',
        'kana_za', 'kana_zi', 'kana_zu', 'kana_ze', 'kana_zo',
        'kana_da', 'kana_de', 'kana_do',
        'kana_ba', 'kana_bi', 'kana_bu', 'kana_be', 'kana_bo',
        'kana_pa', 'kana_pi', 'kana_pu', 'kana_pe', 'kana_po',
    ],
};

/**
 * Returns the Howler audio sprite map for a given voice language.
 * Appends language-specific extra slots starting at 9000 ms (200 ms each).
 */
function getVoiceSprite(language) {
    const sprite = { ...BASE_VOICE_SPRITE };
    const extra = EXTRA_VOICE_SLOTS[language] || [];
    for (let i = 0; i < extra.length; i++) {
        sprite[extra[i]] = [9000 + i * 200, 200];
    }
    return sprite;
}

/**
 * Returns the playable letter/kana sprite keys for random voice mode.
 */
function getVoiceRandomPool(language) {
    if (language === 'japanese') return [...EXTRA_VOICE_SLOTS.japanese];
    if (language === 'russian') return [...BASE_LETTERS, ...EXTRA_VOICE_SLOTS.russian];
    if (language === 'spanish') return [...BASE_LETTERS, ...EXTRA_VOICE_SLOTS.spanish];
    return [...BASE_LETTERS];
}

module.exports = {
    VOICE_LANGUAGES,
    BASE_VOICE_SPRITE,
    EXTRA_VOICE_SLOTS,
    getVoiceSprite,
    getVoiceRandomPool,
};
