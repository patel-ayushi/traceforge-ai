#!/usr/bin/env node
/**
 * Reads plain text on stdin (e.g. `textutil -convert txt -stdout key.rtf | node scripts/configure-groq-key.mjs`),
 * extracts a Groq API key and writes backend-only configuration to .secrets/server.env (directory 0700, file 0600).
 *
 * The secret is never printed, logged or echoed: only a status line is written to stdout.
 * Accepts either a raw key or a `GROQ_API_KEY=...` assignment. The original file is not modified.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, '.secrets');
const file = path.join(dir, 'server.env');

function fail(msg) {
  process.stdout.write(`Groq key configuration failed: ${msg}\n`);
  process.exit(1);
}

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const text = Buffer.concat(chunks).toString('utf8').replace(/\r/g, '');
  if (!text.trim()) fail('the input was empty (could the RTF file be empty or unreadable?).');

  const candidates = new Set();
  for (const m of text.matchAll(/GROQ_API_KEY\s*[:=]\s*["']?([A-Za-z0-9_-]{20,200})["']?/g)) candidates.add(m[1]);
  for (const m of text.matchAll(/\b(gsk_[A-Za-z0-9]{20,200})\b/g)) candidates.add(m[1]);
  if (candidates.size === 0) {
    const t = text.trim();
    if (/^[A-Za-z0-9_-]{20,200}$/.test(t)) candidates.add(t);
  }
  if (candidates.size === 0) fail('no Groq API key was found (expected a raw key or a GROQ_API_KEY=... line).');
  if (candidates.size > 1) fail(`found ${candidates.size} different key-like values; keep exactly one key in the file.`);
  const key = [...candidates][0];
  if (!key.startsWith('gsk_')) process.stdout.write('Note: the value does not start with "gsk_" (the usual Groq key prefix); it will be verified against the API.\n');

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const body = [
    '# Backend-only configuration. Never commit, never expose to the browser.',
    'LLM_PROVIDER=groq',
    'GROQ_MODEL=openai/gpt-oss-120b',
    `GROQ_API_KEY=${key}`,
    '',
  ].join('\n');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  process.stdout.write('Groq key configured in .secrets/server.env (permissions 600). The value was not displayed.\n');
});
