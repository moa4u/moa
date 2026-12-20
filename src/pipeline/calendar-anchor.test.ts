import { describe, expect, it } from 'vitest';
import { formatCalendarNote, getCalendarSpecials } from './calendar-anchor.js';

/** 公历日期（北京时间口径）对应的正午时刻，避免依赖运行环境的时区。 */
const beijingNoon = (date: string): Date => new Date(`${date}T04:00:00Z`);

describe('calendar anchor', () => {
  it('looks up lunar festivals from the hand-written 2024-2035 table', () => {
    expect(getCalendarSpecials(beijingNoon('2026-09-25'))).toEqual([
      { name: '中秋节', isoDate: '2026-09-25', daysAway: 0, basis: 'lunar' },
    ]);
    expect(getCalendarSpecials(beijingNoon('2024-02-10')).map((event) => event.name)).toEqual(['春节']);
    expect(getCalendarSpecials(beijingNoon('2031-06-24')).map((event) => event.name)).toEqual(['端午节']);
    expect(getCalendarSpecials(beijingNoon('2033-09-08')).map((event) => event.name)).toEqual(['中秋节']);

    expect(getCalendarSpecials(beijingNoon('2026-01-01'))).toEqual([
      { name: '元旦', isoDate: '2026-01-01', daysAway: 0, basis: 'gregorian' },
    ]);
    expect(getCalendarSpecials(beijingNoon('2026-05-01')).map((event) => event.name)).toEqual(['劳动节']);
    expect(getCalendarSpecials(beijingNoon('2026-10-01')).map((event) => event.name)).toEqual(['国庆节']);
  });

  it('reports solar terms as approximate same-day entries', () => {
    expect(getCalendarSpecials(beijingNoon('2026-09-23'))).toEqual([
      { name: '秋分', isoDate: '2026-09-23', daysAway: 0, basis: 'solar-term' },
      { name: '中秋节', isoDate: '2026-09-25', daysAway: 2, basis: 'lunar' },
    ]);
    expect(getCalendarSpecials(beijingNoon('2026-12-22'))).toEqual([
      { name: '冬至', isoDate: '2026-12-22', daysAway: 0, basis: 'solar-term' },
    ]);
    // 清明既是节气也是节日，以清明节名义报告一次。
    expect(getCalendarSpecials(beijingNoon('2025-04-04'))).toEqual([
      { name: '清明节', isoDate: '2025-04-04', daysAway: 0, basis: 'solar-term' },
    ]);
    // 1-2月节气在闰年不做当年的闰日修正：2028 立春是 2 月 4 日而非 3 日。
    expect(getCalendarSpecials(beijingNoon('2028-02-04')).map((event) => event.name)).toEqual(['立春']);
  });

  it('includes events up to three days ahead and drops farther or past ones', () => {
    expect(formatCalendarNote(beijingNoon('2026-04-02'))).toBe('距清明节还有 3 天（节气日期为近似值）');
    expect(formatCalendarNote(beijingNoon('2026-04-01'))).toBeNull();
    expect(getCalendarSpecials(beijingNoon('2026-04-01'), 4).map((event) => event.name)).toEqual(['清明节']);
    // 中秋次日：已过的中秋不再报告，三天内也没有其他节日/节气。
    expect(formatCalendarNote(beijingNoon('2026-09-26'))).toBeNull();
  });

  it('formats today and look-ahead events into one line with approximation notes', () => {
    expect(formatCalendarNote(beijingNoon('2026-09-22'))).toBe(
      '距秋分还有 1 天（节气日期为近似值），距中秋节还有 3 天（农历日期为近似值）',
    );
    expect(formatCalendarNote(beijingNoon('2026-01-01'))).toBe('今天是元旦（日期为近似值）');
    // 同一天的两个条目按节日在前、节气在后排列。
    expect(formatCalendarNote(beijingNoon('2030-06-05'))).toBe(
      '今天是端午节（农历日期为近似值）、芒种（节气日期为近似值）',
    );
    expect(formatCalendarNote(beijingNoon('2031-10-01'))).toBe(
      '今天是中秋节（农历日期为近似值）、国庆节（日期为近似值）',
    );
  });

  it('returns nothing for dates outside the covered 2024-2035 years', () => {
    expect(getCalendarSpecials(beijingNoon('2023-06-19'))).toEqual([]);
    expect(formatCalendarNote(beijingNoon('2023-06-19'))).toBeNull();
    expect(getCalendarSpecials(beijingNoon('2040-06-19'))).toEqual([]);
    expect(formatCalendarNote(beijingNoon('2036-12-31'))).toBeNull();
  });

  it('keys the calendar day to Beijing time, not the runner timezone', () => {
    // 北京时间 9 月 25 日 23:59 仍是中秋当天。
    expect(formatCalendarNote(new Date('2026-09-25T15:59:00Z'))).toBe('今天是中秋节（农历日期为近似值）');
    // 16:00 UTC 起进入北京时间的 9 月 26 日，中秋已过。
    expect(formatCalendarNote(new Date('2026-09-25T16:00:00Z'))).toBeNull();
  });
});
