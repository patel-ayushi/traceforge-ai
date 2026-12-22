import fs from 'node:fs';
import path from 'node:path';

/**
 * Server-side configuration. Secrets come only from .secrets/server.env (0600, git-ignored) or the process
 * environment; nothing here is ever sent to the browser except non-secret status fields.
 */

export const ROOT = path.resolve(__dirname, '..');
export const SECRETS_FILE = path.join(ROOT, '.secrets', 'server.env');
export const DATA_DIR = process.env.TRACEFORGE_DATA_DIR ? path.resolve(process.env.TRACEFORGE_DATA_DIR) : path.join(ROOT, '.data');

function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

export interface ServerConfig {
  host: string;
  port: number;
  llmProvider: string;
  groqModel: string;
  groqBaseUrl: string;
  /** Present only in server memory. */
  groqApiKey: string | null;
  limits: { rpm: number; rpd: number; tpm: number; tpd: number; reserveRequests: number };
  reasoningEffort: 'low' | 'medium' | 'high';
  chromePath: string | null;
  dataDir: string;
}

export function loadConfig(): ServerConfig {
  const file = parseEnvFile(SECRETS_FILE);
  const get = (k: string, d?: string) => process.env[k] ?? file[k] ?? d;
  const num = (k: string, d: number) => {
    const v = Number(get(k));
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  const key = get('GROQ_API_KEY')?.trim() || null;
  const chromeCandidates = [get('CHROME_PATH'), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].filter(Boolean) as string[];
  return {
    host: get('HOST', '127.0.0.1')!,
    port: num('PORT', 5178),
    llmProvider: (get('LLM_PROVIDER', 'groq') ?? 'groq').toLowerCase(),
    groqModel: get('GROQ_MODEL', 'openai/gpt-oss-120b')!,
    groqBaseUrl: get('GROQ_BASE_URL', 'https://api.groq.com/openai/v1')!,
    groqApiKey: key,
    // Defaults: GroqCloud limits published for openai/gpt-oss-120b (verify at console.groq.com/settings/limits).
    limits: { rpm: num('GROQ_RPM', 10), rpd: num('GROQ_RPD', 100), tpm: num('GROQ_TPM', 8000), tpd: num('GROQ_TPD', 200000), reserveRequests: num('GROQ_RESERVE_REQUESTS', 5) },
    reasoningEffort: (['low', 'medium', 'high'].includes(String(get('GROQ_REASONING_EFFORT'))) ? get('GROQ_REASONING_EFFORT') : 'low') as 'low' | 'medium' | 'high',
    chromePath: chromeCandidates.find((p) => fs.existsSync(p)) ?? null,
    dataDir: DATA_DIR,
  };
}
