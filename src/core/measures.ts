import type { Measure } from './types';

/**
 * Deterministic recognition of measurable statements: latency, availability, throughput,
 * user volumes, storage, retention, durations, money, RPO/RTO and geographic scope.
 */

const NUM = '(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?)';
const MULT: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, mn: 1e6, b: 1e9, billion: 1e9 };
const TIME_MS: Record<string, number> = {
  ms: 1, millisecond: 1, milliseconds: 1,
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  min: 60000, mins: 60000, minute: 60000, minutes: 60000,
  h: 3600000, hr: 3600000, hrs: 3600000, hour: 3600000, hours: 3600000,
  day: 86400000, days: 86400000, week: 604800000, weeks: 604800000,
  month: 2592000000, months: 2592000000, year: 31536000000, years: 31536000000,
};
const BYTES: Record<string, number> = { kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, pb: 1024 ** 5 };
const PER_SEC: Record<string, number> = { second: 1, sec: 1, s: 1, minute: 1 / 60, min: 1 / 60, hour: 1 / 3600, hr: 1 / 3600, day: 1 / 86400, year: 1 / 31536000 };

function num(s: string): number {
  return Number(s.replace(/,/g, ''));
}

export const REGION_WORDS: [RegExp, string][] = [
  [/\b(united states|u\.s\.|us regions?|us only|nationwide|across the us|us states)\b/i, 'US'],
  [/\b(european union|eu regions?|eu customers|gdpr|europe)\b/i, 'EU'],
  [/\b(united kingdom|uk regions?)\b/i, 'UK'],
  [/\b(canada|canadian)\b/i, 'CA'],
  [/\b(australia|australian)\b/i, 'AU'],
  [/\b(india|indian)\b/i, 'IN'],
  [/\b(global|worldwide|multi-country)\b/i, 'GLOBAL'],
];

export function extractMeasures(text: string): Measure[] {
  const out: Measure[] = [];
  const t = text;
  let m: RegExpExecArray | null;

  // RPO / RTO
  const rpoRto = new RegExp(`\\b(RPO|RTO|recovery point objective|recovery time objective)\\b[^0-9]{0,30}?${NUM}\\s*(ms|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)`, 'gi');
  while ((m = rpoRto.exec(t))) {
    const isRpo = /rpo|point/i.test(m[1]);
    const value = num(m[2]);
    const unit = m[3].toLowerCase();
    out.push({ metric: isRpo ? 'rpo' : 'rto', value, unit, raw: m[0], comparator: '<=', normalized: value * (TIME_MS[unit] ?? 60000) });
  }
  // "(RPO) of 5 minutes and recovery time objective (RTO) of 1 hour" — capture second clause pattern too
  const objOf = new RegExp(`\\((RPO|RTO)\\)\\s*of\\s*${NUM}\\s*(seconds?|minutes?|mins?|hours?|days?)`, 'gi');
  while ((m = objOf.exec(t))) {
    const metric = m[1].toUpperCase() === 'RPO' ? 'rpo' : 'rto';
    if (!out.some((x) => x.metric === metric)) {
      const unit = m[3].toLowerCase();
      out.push({ metric, value: num(m[2]), unit, raw: m[0], comparator: '<=', normalized: num(m[2]) * (TIME_MS[unit] ?? 60000) });
    }
  }

  // Availability
  const avail = new RegExp(`${NUM}\\s*%\\s*(?:monthly\\s+|annual\\s+)?(availability|uptime)|(availability|uptime)\\s+(?:of\\s+|target\\s+of\\s+)?${NUM}\\s*%`, 'gi');
  while ((m = avail.exec(t))) {
    const value = num(m[1] ?? m[4]);
    if (value >= 90 && value < 100) out.push({ metric: 'availability', value, unit: '%', raw: m[0], comparator: '>=', normalized: value });
  }

  // Latency: "under 300 ms at p99", "within 1 second at p95", "p95 < 400ms"
  const lat = new RegExp(`(?:under|below|less than|within|<=?|≤|no more than|respond within|in under)\\s*${NUM}\\s*(ms|milliseconds?|seconds?|secs?|s)\\b(?:\\s*(?:at|for)?\\s*(p\\d{2}(?:\\.\\d)?))?`, 'gi');
  while ((m = lat.exec(t))) {
    const unit = m[2].toLowerCase();
    const ms = num(m[1]) * (TIME_MS[unit] ?? 1);
    // only treat as latency when context mentions latency/response/delivery/results/returned
    const ctx = t.slice(Math.max(0, m.index - 80), m.index + m[0].length + 20);
    const pctl = m[3] || (ctx.match(/\bp(\d{2})\b/i) ? `p${ctx.match(/\bp(\d{2})\b/i)![1]}` : undefined);
    if ((/(latency|respond|response|delivery|delivered|returned|results|render|load|ack)/i.test(ctx) || (pctl && ms <= 10000)) && ms <= 60000) {
      const p = pctl;
      out.push({ metric: 'latency', value: num(m[1]), unit, raw: m[0], comparator: '<=', percentile: p?.toLowerCase(), normalized: ms });
    } else if (ms > 0) {
      out.push({ metric: 'duration', value: num(m[1]), unit, raw: m[0], comparator: '<=', normalized: ms });
    }
  }

  // Throughput: "1,200 orders per minute", "10k messages/sec"
  const thr = new RegExp(`${NUM}\\s*(k|thousand|m|million)?\\s*(orders|messages|requests|events|transactions|payments|calls|writes|reads)\\s*(?:per|/|a|an|each)\\s*(second|sec|s|minute|min|hour|hr|day|year)\\b`, 'gi');
  while ((m = thr.exec(t))) {
    const value = num(m[1]) * (m[2] ? MULT[m[2].toLowerCase()] : 1);
    const perSec = value * PER_SEC[m[4].toLowerCase()];
    out.push({ metric: 'throughput', value, unit: `${m[3].toLowerCase()}/${m[4].toLowerCase()}`, raw: m[0], comparator: '>=', normalized: perSec });
  }

  // Volume per year: "4 million orders per year" handled above with year; also "4 million orders a year"
  // Users
  const users = new RegExp(`${NUM}\\s*(k|thousand|m|million|mn|b|billion)?\\s+(registered\\s+(?:members|users|customers)|daily active users|monthly active users|dau|mau|concurrent users|active users|members|users|customers)`, 'gi');
  while ((m = users.exec(t))) {
    const value = num(m[1]) * (m[2] ? MULT[m[2].toLowerCase()] : 1);
    if (value < 50) continue;
    out.push({ metric: 'users', value, unit: m[3].toLowerCase(), raw: m[0], comparator: '=', normalized: value });
  }

  // Participants / group size counts: "up to 500 participants"
  const counts = new RegExp(`up to\\s+${NUM}\\s+(participants|members|items|devices|stores|attachments)`, 'gi');
  while ((m = counts.exec(t))) out.push({ metric: 'count', value: num(m[1]), unit: m[2].toLowerCase(), raw: m[0], comparator: '<=', normalized: num(m[1]) });

  // Storage sizes
  const stor = new RegExp(`${NUM}\\s*(KB|MB|GB|TB|PB)\\b`, 'gi');
  while ((m = stor.exec(t))) {
    const unit = m[2].toLowerCase();
    out.push({ metric: 'storage', value: num(m[1]), unit: m[2].toUpperCase(), raw: m[0], comparator: '<=', normalized: num(m[1]) * BYTES[unit] });
  }

  // Retention: "retained for 2 years", "retain ... 7 years", "within 30 days of delivery" (duration)
  const ret = new RegExp(`(retain(?:ed)?|retention|kept|stored|archived?)[^.]{0,40}?(?:for\\s+)?${NUM}\\s*(days?|months?|years?)`, 'gi');
  while ((m = ret.exec(t))) {
    const unit = m[3].toLowerCase();
    out.push({ metric: 'retention', value: num(m[2]), unit, raw: m[0], comparator: '>=', normalized: (num(m[2]) * TIME_MS[unit]) / 86400000 });
  }
  const dur = new RegExp(`within\\s+${NUM}\\s*(seconds?|minutes?|hours?|days?)\\b`, 'gi');
  while ((m = dur.exec(t))) {
    if (out.some((x) => x.raw.includes(m![0]) || m![0].includes(x.raw))) continue;
    const unit = m[2].toLowerCase();
    out.push({ metric: 'duration', value: num(m[1]), unit, raw: m[0], comparator: '<=', normalized: num(m[1]) * TIME_MS[unit] });
  }

  // Money: "$25,000", "$18,000 per month", "$40,000 per year"
  const money = new RegExp(`\\$\\s?${NUM}\\s*(k|m|million)?(?:\\s*(?:per|a|/)\\s*(month|year))?`, 'gi');
  while ((m = money.exec(t))) {
    const value = num(m[1]) * (m[2] ? MULT[m[2].toLowerCase()] : 1);
    const ctx = t.slice(m.index, m.index + 60).toLowerCase();
    const period = m[3]?.toLowerCase() || (/(monthly|per month)/.test(t.toLowerCase()) ? 'month' : /(per year|annual|a year)/.test(ctx) ? 'year' : '');
    out.push({ metric: 'money', value, unit: period ? `USD/${period}` : 'USD', raw: m[0], comparator: /(exceed|below|under|stay|within|not exceed|budget)/i.test(t) ? '<=' : '=', normalized: value });
  }

  // Percentages not availability: "by 25%", "80%"
  const pct = new RegExp(`${NUM}\\s*%`, 'g');
  while ((m = pct.exec(t))) {
    const v = num(m[1]);
    if (out.some((x) => x.metric === 'availability' && x.raw.includes(m![0]))) continue;
    if (v >= 99 && /availability|uptime/i.test(t)) continue;
    out.push({ metric: 'percentage', value: v, unit: '%', raw: m[0], normalized: v });
  }

  // Geography
  for (const [re, code] of REGION_WORDS) {
    const rm = t.match(re);
    if (rm) out.push({ metric: 'region', value: 0, unit: code, raw: rm[0] });
  }
  return dedupe(out);
}

function dedupe(ms: Measure[]): Measure[] {
  const seen = new Set<string>();
  return ms.filter((x) => {
    const k = `${x.metric}|${x.raw.toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function describeMeasure(m: Measure): string {
  switch (m.metric) {
    case 'latency':
      return `${m.percentile ? m.percentile + ' ' : ''}latency ≤ ${m.value} ${m.unit}`;
    case 'availability':
      return `availability ≥ ${m.value}%`;
    case 'throughput':
      return `${m.value.toLocaleString('en-US')} ${m.unit}`;
    case 'region':
      return `region: ${m.unit}`;
    default:
      return m.raw;
  }
}
