import { GroqProvider as SharedGroqProvider } from '../src/agent/groq';
import { log, redact } from './log';

/** The shared GroqCloud provider with the local server's log file and secret redaction. */
export type { CallRecord, ResponseCache, VerifyResult } from '../src/agent/groq';
export { parseDuration } from '../src/agent/groq';

type Args = ConstructorParameters<typeof SharedGroqProvider>;
export class GroqProvider extends SharedGroqProvider {
  constructor(opts: Args[0], scheduler: Args[1], hooks: Args[2] = {}) {
    super(opts, scheduler, { log, redact, ...hooks });
  }
}
