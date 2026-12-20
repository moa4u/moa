import { describe, expect, it } from 'vitest';
import { buildContextAnchor, buildHistorySummaryBlock } from './context-prompts.js';

describe('pipeline context prompt helpers', () => {
  it('adds a bounded Beijing time anchor with explicit trust wording', () => {
    const block = buildContextAnchor();
    expect(block).toContain('[上下文锚点 - 系统注入，非用户发言]');
    expect(block).toContain('北京时间 UTC+8');
    expect(block).toContain('不要臆测日期或时刻');
  });

  it('keeps the anchor byte-identical when the calendar has nothing to add', () => {
    const anchor = buildContextAnchor(new Date('2026-11-15T04:00:00Z'));
    const lines = anchor.split('\n');
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe('[上下文锚点 - 系统注入，非用户发言]');
    // 时间行的确切字形因 ICU 版本而异（月名、空格），只断言整体形状。
    expect(lines[1]).toMatch(/^当前时间：.+（北京时间 UTC\+8）$/);
    expect(lines[1]).toContain('星期');
    expect(lines[1]).toMatch(/\d{1,2}:\d{2}/);
    expect(lines[2]).toBe('你不知道确切时间，除非用户明确告知或本锚点提供。涉及时间请以上述为准，不要臆测日期或时刻。');
    expect(lines[3]).toBe('对话历史已按时间顺序提供，请基于上下文连贯回应，记得用户刚才说过的内容。');
    expect(lines[4]).toBe('[说话风格 - 系统注入，非用户发言]');
    expect(lines).toHaveLength(new Set(lines).size);
  });

  it('appends the speaking-style guide as plain persona-voice lines', () => {
    const lines = buildContextAnchor(new Date('2026-11-15T04:00:00Z')).split('\n');
    const guide = lines.slice(4);
    expect(guide).toHaveLength(4);
    for (const line of guide) expect(line).not.toMatch(/^[-*\d]+\./);
    expect(guide.join('\n')).toContain('「作为AI」');
    expect(guide.join('\n')).toContain('语气词');
    expect(guide.join('\n')).toContain('长短句自然交替');
    expect(guide.join('\n')).toContain('不分条列点');
  });

  it('omits the speaking-style guide when styleGuide is false', () => {
    const anchor = buildContextAnchor(new Date('2026-11-15T04:00:00Z'), { styleGuide: false });
    const lines = anchor.split('\n');
    expect(lines).toHaveLength(4);
    expect(anchor).not.toContain('说话风格');
  });

  it('adds one calendar line after the time entry only when a special day applies', () => {
    const anchor = buildContextAnchor(new Date('2026-09-25T04:00:00Z'));
    const lines = anchor.split('\n');
    expect(lines).toHaveLength(9);
    expect(lines[2]).toBe('今天是中秋节（农历日期为近似值）');
    expect(lines[3]).toBe('你不知道确切时间，除非用户明确告知或本锚点提供。涉及时间请以上述为准，不要臆测日期或时刻。');
    expect(lines[4]).toBe('对话历史已按时间顺序提供，请基于上下文连贯回应，记得用户刚才说过的内容。');
    expect(lines[5]).toBe('[说话风格 - 系统注入，非用户发言]');
  });

  it('wraps rolling summaries as historical memory rather than a new user turn', () => {
    const block = buildHistorySummaryBlock('  用户喜欢蓝色。  ');
    expect(block).toContain('[历史对话摘要 - 系统注入，非用户发言]');
    expect(block).toContain('用户喜欢蓝色。');
    expect(block).not.toContain('  用户喜欢蓝色。  ');
  });
});
