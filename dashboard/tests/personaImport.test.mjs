import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  normalizePersonaImportId,
  parsePersonaImportFiles,
  parsePersonaText,
  personaImportItems,
} from '../src/views/persona/personaLogic.mjs';

const VC_CARD = `# 天依1.0

你是洛天依，一位活在歌声里的虚拟歌手。
说话简短、温柔，偶尔会害羞。

## 说话风格
- 口语化，不要长篇大论。
`;

test('markdown/txt keeps the # heading as name and the whole file as prompt', () => {
  const parsed = parsePersonaText(VC_CARD, '天依1.0.txt');
  assert.deepEqual(parsed.items, [
    {
      id: '天依1-0',
      name: '天依1.0',
      prompt: VC_CARD.trim(),
      beginDialogs: [],
    },
  ]);
});

test('markdown without a heading falls back to the file name', () => {
  const text = '你是墨清弦，一个安静的虚拟歌手。\n请保持口语化。';
  const parsed = parsePersonaText(text, '墨清弦.md');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].name, '墨清弦');
  assert.equal(parsed.items[0].id, '墨清弦');
  assert.equal(parsed.items[0].prompt, text);
});

test('legacy persona JSON keeps persona_id, system_prompt and begin_dialogs', () => {
  const parsed = parsePersonaText(
    JSON.stringify({
      persona_id: 'Alice The Great',
      system_prompt: 'You are Alice, an adventurer who loves riddles.',
      begin_dialogs: ['你好', '你好呀，旅行者。'],
    }),
    'persona_alice.json',
  );
  assert.deepEqual(parsed.items, [
    {
      id: 'alice-the-great',
      name: 'Alice The Great',
      prompt: 'You are Alice, an adventurer who loves riddles.',
      beginDialogs: ['你好', '你好呀，旅行者。'],
    },
  ]);
});

test('SillyTavern v2 card joins description/personality/scenario/mes_example', () => {
  const parsed = parsePersonaText(
    JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Alice The Great',
        description: 'Alice is a curious adventurer.',
        personality: 'Curious, brave, a little reckless.',
        scenario: 'A floating island above the clouds.',
        mes_example: '<START>\n{{user}}: Hi\n{{char}}: Hello!',
      },
    }),
    'alice.json',
  );
  assert.equal(parsed.items.length, 1);
  const [item] = parsed.items;
  assert.equal(item.id, 'alice-the-great');
  assert.equal(item.name, 'Alice The Great');
  assert.match(item.prompt, /Description:\nAlice is a curious adventurer\./);
  assert.match(item.prompt, /Personality:\nCurious, brave, a little reckless\./);
  assert.match(item.prompt, /Scenario:\nA floating island above the clouds\./);
  assert.match(item.prompt, /Example dialogues:\n<START>/);
});

test('flat SillyTavern card and vc-style cards parse from one JSON array', () => {
  const parsed = parsePersonaText(
    JSON.stringify([
      {
        name: 'Miku',
        description: 'Miku is a cheerful virtual singer.',
        personality: 'Cheerful and curious.',
      },
      {
        char_name: 'Rin',
        description: 'Rin is a quiet virtual singer.',
      },
    ]),
    'cards.json',
  );
  assert.deepEqual(parsed.items.map((item) => item.id), ['miku', 'rin']);
  assert.equal(parsed.items[0].name, 'Miku');
  assert.equal(parsed.items[1].name, 'Rin');
  assert.match(parsed.items[0].prompt, /Cheerful and curious\./);
});

test('id normalization matches the backend character id rules', () => {
  assert.equal(normalizePersonaImportId('Alice The Great'), 'alice-the-great');
  assert.equal(normalizePersonaImportId('  天依1.0  '), '天依1-0');
  assert.equal(normalizePersonaImportId('V6 图片识别提示词'), 'v6-图片识别提示词');
  assert.equal(normalizePersonaImportId('#$%'), '');
});

test('preview rows report JSON and prompt problems per file', () => {
  const rows = parsePersonaImportFiles([
    { name: 'broken.json', text: '{not json' },
    { name: 'short.json', text: JSON.stringify({ name: 'Short', prompt: 'too short' }) },
    { name: 'empty.txt', text: '   ' },
    { name: 'ok.md', text: VC_CARD },
  ]);
  assert.deepEqual(rows.map((row) => row.status), ['error', 'error', 'error', 'ready']);
  assert.deepEqual(rows[0].errors, ['invalid-json']);
  assert.deepEqual(rows[1].errors, ['prompt-too-short']);
  assert.deepEqual(rows[2].errors, ['empty-file']);
  assert.equal(rows[3].name, '天依1.0');
  assert.equal(rows[3].promptLength, VC_CARD.trim().length);

  const items = personaImportItems(rows);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    id: '天依1-0',
    name: '天依1.0',
    prompt: VC_CARD.trim(),
  });
});
