import type { PrdDocument } from '../../core/types';
import type { DesignState } from '../schemas';
import { defaultAssumptions, resizeTeam } from './compute';
import type { PlanningAssumptions } from './types';

/** Engineering team size stated in the PRD. Only unambiguous statements count; conflicting ones are ignored. */
export interface StatedTeam {
  size: number;
  source: string;
  quote: string;
}

const WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20 };
const N = `(\\d{1,3}|${Object.keys(WORDS).join('|')})`;
const PEOPLE = '(?:engineers?|developers?|devs)';
const PATTERNS = [
  new RegExp(`\\bteam of (?:about |around |roughly )?${N} (?:[a-z-]+ ){0,2}${PEOPLE}\\b`, 'i'),
  new RegExp(`\\b(?:engineering|development|delivery|product) team (?:of|has|is|consists of|includes) (?:about |around )?${N}\\b(?! (?:years|months|weeks|days|hours|sprints|teams))`, 'i'),
  new RegExp(`\\b${N}[- ](?:person|people|member|engineer|developer)(?: [a-z-]+){0,2} team\\b`, 'i'),
];

export function statedTeam(prd: Pick<PrdDocument, 'sections'> | null | undefined): StatedTeam | null {
  const found: StatedTeam[] = [];
  for (const s of prd?.sections ?? []) for (const p of s.paragraphs ?? []) for (const re of PATTERNS) {
    const m = re.exec(p.text);
    const size = m ? WORDS[m[1].toLowerCase()] ?? Number(m[1]) : NaN;
    if (m && size >= 1 && size <= 200) found.push({ size, source: p.id, quote: m[0] });
  }
  return found.length && new Set(found.map((f) => f.size)).size === 1 ? found[0] : null;
}

/** Default assumptions, sized to the team the PRD states. The split across roles remains an assumption. */
export function planningDefaults(design: DesignState, team: StatedTeam | null): PlanningAssumptions {
  const a = defaultAssumptions(design);
  return team ? applyStatedTeam(a, team) : a;
}

/** Never overrides a team the user has set. */
export function applyStatedTeam(a: PlanningAssumptions, team: StatedTeam | null): PlanningAssumptions {
  if (!team || a.source !== 'default' || a.team.reduce((n, t) => n + t.count, 0) === team.size) return a;
  const weights = new Map(a.team.map((t) => [t.role, t.count]));
  return {
    ...a,
    team: resizeTeam(a.team, team.size, weights),
    notes: [`Team size ${team.size} is stated in the PRD (${team.source}: "${team.quote}"). The split across roles is an assumption; ask the AI Architect to change it.`, ...a.notes.filter((n) => !/^Default team composition/.test(n))],
  };
}
