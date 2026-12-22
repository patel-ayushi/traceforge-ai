import fs from 'node:fs';
import path from 'node:path';

/**
 * Structured JSON-lines logger with secret redaction. Never log prompts, PRD text or model output; log metadata only.
 */

const secrets: string[] = [];
let stream: fs.WriteStream | null = null;

export function registerSecret(value: string | null | undefined) {
  if (value && value.length >= 8) secrets.push(value);
}

export function redact(text: string): string {
  let t = text.replace(/gsk_[A-Za-z0-9]{8,}/g, '[redacted-key]').replace(/\borg_[A-Za-z0-9]{8,}/g, 'org_[redacted]').replace(/(authorization["']?\s*[:=]\s*["']?bearer\s+)[^\s"']+/gi, '$1[redacted]');
  for (const s of secrets) t = t.split(s).join('[redacted]');
  return t;
}

export function initLog(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  stream = fs.createWriteStream(path.join(dir, 'server.log'), { flags: 'a', mode: 0o600 });
}

export function log(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown> = {}) {
  const line = redact(JSON.stringify({ at: new Date().toISOString(), level, event, ...fields }));
  stream?.write(`${line}\n`);
  if (level !== 'info' || process.env.TRACEFORGE_VERBOSE) (level === 'error' ? console.error : console.log)(line);
}
