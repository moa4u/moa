/**
 * Calendar anchor facts: what special day applies today or comes up within a
 * few days, for injection into the persona's context anchor.
 *
 * Dependency-free and hand-rolled for the years 2024-2035 only:
 * - 春节/端午节/中秋节 come from a hand-written Gregorian lookup table.
 * - The 24 solar terms use the 紫金山天文台-style Shouxing approximation
 *   ([Y×0.2422+C]−L, good to ±1 day); 清明 doubles as 清明节.
 * - 元旦/劳动节/国庆节 are Gregorian-fixed.
 *
 * No lunar library is used, so every returned date is approximate and the
 * formatted note always carries an 近似值 marker. Dates outside the covered
 * years degrade to no output.
 */

export interface CalendarSpecialDay {
  /** 节日或节气名称，如 中秋节、清明节、冬至。 */
  name: string;
  /** 近似公历日期（北京时间口径），YYYY-MM-DD。 */
  isoDate: string;
  /** 距今天（北京时间日历日）的天数：0 表示今天。 */
  daysAway: number;
  /** 日期的推算依据，决定近似值措辞。 */
  basis: 'lunar' | 'solar-term' | 'gregorian';
}

const FIRST_YEAR = 2024;
const LAST_YEAR = 2035;
const DEFAULT_LOOKAHEAD_DAYS = 3;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

interface CalendarEventCandidate {
  name: string;
  year: number;
  month: number;
  day: number;
  basis: CalendarSpecialDay['basis'];
}

/** 近似公历 [月, 日]（北京时间口径），按 2024-2035 逐年手录。 */
const LUNAR_FESTIVALS: ReadonlyArray<
  Record<'春节' | '端午节' | '中秋节', readonly [number, number]>
> = [
  { 春节: [2, 10], 端午节: [6, 10], 中秋节: [9, 17] }, // 2024
  { 春节: [1, 29], 端午节: [5, 31], 中秋节: [10, 6] }, // 2025
  { 春节: [2, 17], 端午节: [6, 19], 中秋节: [9, 25] }, // 2026
  { 春节: [2, 6], 端午节: [6, 9], 中秋节: [9, 15] }, // 2027
  { 春节: [1, 26], 端午节: [5, 28], 中秋节: [10, 3] }, // 2028
  { 春节: [2, 13], 端午节: [6, 16], 中秋节: [9, 22] }, // 2029
  { 春节: [2, 3], 端午节: [6, 5], 中秋节: [9, 12] }, // 2030
  { 春节: [1, 23], 端午节: [6, 24], 中秋节: [10, 1] }, // 2031
  { 春节: [2, 11], 端午节: [6, 12], 中秋节: [9, 19] }, // 2032
  { 春节: [1, 31], 端午节: [6, 1], 中秋节: [9, 8] }, // 2033
  { 春节: [2, 19], 端午节: [6, 20], 中秋节: [9, 27] }, // 2034
  { 春节: [2, 8], 端午节: [6, 10], 中秋节: [9, 16] }, // 2035
];

/**
 * 二十四节气的固定月份与寿星公式 21 世纪 C 值；日期为近似值（±1 天）。
 * 清明以清明节名义出现。
 */
const SOLAR_TERMS: ReadonlyArray<{ name: string; month: number; constant: number }> = [
  { name: '小寒', month: 1, constant: 5.4055 },
  { name: '大寒', month: 1, constant: 20.12 },
  { name: '立春', month: 2, constant: 3.87 },
  { name: '雨水', month: 2, constant: 18.73 },
  { name: '惊蛰', month: 3, constant: 5.63 },
  { name: '春分', month: 3, constant: 20.646 },
  { name: '清明节', month: 4, constant: 4.81 },
  { name: '谷雨', month: 4, constant: 20.1 },
  { name: '立夏', month: 5, constant: 5.52 },
  { name: '小满', month: 5, constant: 21.04 },
  { name: '芒种', month: 6, constant: 5.678 },
  { name: '夏至', month: 6, constant: 21.37 },
  { name: '小暑', month: 7, constant: 7.108 },
  { name: '大暑', month: 7, constant: 22.83 },
  { name: '立秋', month: 8, constant: 7.5 },
  { name: '处暑', month: 8, constant: 23.13 },
  { name: '白露', month: 9, constant: 7.646 },
  { name: '秋分', month: 9, constant: 23.042 },
  { name: '寒露', month: 10, constant: 8.318 },
  { name: '霜降', month: 10, constant: 23.438 },
  { name: '立冬', month: 11, constant: 7.438 },
  { name: '小雪', month: 11, constant: 22.36 },
  { name: '大雪', month: 12, constant: 7.18 },
  { name: '冬至', month: 12, constant: 21.94 },
];

/** 每种依据对应的近似值措辞。 */
const BASIS_APPROX_NOTES: Record<CalendarSpecialDay['basis'], string> = {
  lunar: '农历日期为近似值',
  'solar-term': '节气日期为近似值',
  gregorian: '日期为近似值',
};

function solarTermDayOfMonth(year: number, term: { month: number; constant: number }): number {
  const lastTwoDigits = year % 100;
  // 1、2月的节气发生在当年 2 月 29 日之前，闰日修正用上一年计数。
  const leapCount =
    term.month <= 2
      ? Math.floor((lastTwoDigits - 1) / 4)
      : Math.floor(lastTwoDigits / 4);
  return Math.floor(lastTwoDigits * 0.2422 + term.constant) - leapCount;
}

/** 以北京时间（UTC+8）读取该时刻的公历日历日。 */
function beijingDayOf(now: Date): { year: number; month: number; day: number } {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function dayNumberOf(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day) / 86400000;
}

function isoDateOf(year: number, month: number, day: number): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

function collectYearEvents(year: number): CalendarEventCandidate[] {
  const inTable = year >= FIRST_YEAR && year <= LAST_YEAR;
  const lunarRow = inTable ? LUNAR_FESTIVALS[year - FIRST_YEAR] : undefined;
  const events: CalendarEventCandidate[] = [
    { name: '元旦', year, month: 1, day: 1, basis: 'gregorian' },
  ];
  if (lunarRow) {
    events.push({ name: '春节', year, month: lunarRow['春节'][0], day: lunarRow['春节'][1], basis: 'lunar' });
  }
  events.push({ name: '劳动节', year, month: 5, day: 1, basis: 'gregorian' });
  if (lunarRow) {
    events.push({ name: '端午节', year, month: lunarRow['端午节'][0], day: lunarRow['端午节'][1], basis: 'lunar' });
    events.push({ name: '中秋节', year, month: lunarRow['中秋节'][0], day: lunarRow['中秋节'][1], basis: 'lunar' });
  }
  events.push({ name: '国庆节', year, month: 10, day: 1, basis: 'gregorian' });
  if (inTable) {
    for (const term of SOLAR_TERMS) {
      events.push({
        name: term.name,
        year,
        month: term.month,
        day: solarTermDayOfMonth(year, term),
        basis: 'solar-term',
      });
    }
  }
  return events;
}

/**
 * 列出北京时间今天以及未来 lookAheadDays 天内的节日与节气；
 * 不在 2024-2035 覆盖范围内时返回空数组。
 */
export function getCalendarSpecials(now: Date, lookAheadDays = DEFAULT_LOOKAHEAD_DAYS): CalendarSpecialDay[] {
  const today = beijingDayOf(now);
  if (today.year < FIRST_YEAR || today.year > LAST_YEAR) return [];
  const todayNumber = dayNumberOf(today.year, today.month, today.day);
  const events: CalendarSpecialDay[] = [];
  for (const year of [today.year, today.year + 1]) {
    for (const candidate of collectYearEvents(year)) {
      const daysAway = dayNumberOf(candidate.year, candidate.month, candidate.day) - todayNumber;
      if (daysAway < 0 || daysAway > lookAheadDays) continue;
      events.push({
        name: candidate.name,
        isoDate: isoDateOf(candidate.year, candidate.month, candidate.day),
        daysAway,
        basis: candidate.basis,
      });
    }
  }
  // 按临近程度排序；同一天的条目保持节日在前、节气在后的稳定顺序。
  events.sort((a, b) => a.daysAway - b.daysAway);
  return events;
}

/**
 * 把节日/节气整理成一行锚点提示，例如
 * 「今天是中秋节（农历日期为近似值），距清明节还有 2 天（节气日期为近似值）」；
 * 没有可提示的内容时返回 null。
 */
export function formatCalendarNote(now: Date, lookAheadDays = DEFAULT_LOOKAHEAD_DAYS): string | null {
  const events = getCalendarSpecials(now, lookAheadDays);
  if (events.length === 0) return null;
  const segments: string[] = [];
  const todays: string[] = [];
  for (const event of events) {
    const approxNote = BASIS_APPROX_NOTES[event.basis];
    if (event.daysAway === 0) {
      todays.push(`${event.name}（${approxNote}）`);
    } else {
      segments.push(`距${event.name}还有 ${event.daysAway} 天（${approxNote}）`);
    }
  }
  if (todays.length > 0) segments.unshift(`今天是${todays.join('、')}`);
  return segments.join('，');
}
