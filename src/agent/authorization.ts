import type { IntentResult } from './intent';

/**
 * Execution authorization for design writes. A WriteGrant is issued by the harness only from the classification of
 * the user's own current message (an explicit instruction, or an unambiguous approval of a pending proposal). It is
 * bound to one project, one user message and the design version that message was made against, and it can be
 * consumed exactly once. A model's tool choice, a retry, a fallback or a recommendation can never create one.
 *
 * The grant is checked twice: before the change pipeline starts, and again at the persistence boundary right before
 * a version is committed.
 */

export interface WriteGrant {
  readonly projectId: string;
  readonly messageId: string;
  readonly baseVersion: number;
  readonly basis: 'explicit-instruction' | 'approved-recommendation';
  readonly recommendationId?: string;
  readonly issuedAt: string;
}

export class AuthorizationError extends Error {
  constructor(message: string, public readonly code: 'unauthorized' | 'duplicate' | 'stale' = 'unauthorized') {
    super(message);
    this.name = 'AuthorizationError';
  }
}

const grants = new WeakSet<WriteGrant>();

export class WriteGate {
  private consumed = new Set<string>();

  /** Issues a grant only for write or approval intents of the current message. Read, clarify and unknown get none. */
  issue(intent: Pick<IntentResult, 'access'>, at: { projectId: string; messageId: string; baseVersion: number }, recommendationId?: string): WriteGrant | null {
    if (intent.access !== 'write' && intent.access !== 'approve') return null;
    if (intent.access === 'approve' && !recommendationId) return null;
    const g: WriteGrant = Object.freeze({ ...at, basis: intent.access === 'approve' ? 'approved-recommendation' : 'explicit-instruction', recommendationId, issuedAt: new Date().toISOString() });
    grants.add(g);
    return g;
  }

  /** Verifies a grant matches the operation; throws if it is missing, forged, already used or for another version. */
  check(g: WriteGrant | null | undefined, at: { projectId: string; messageId: string; baseVersion: number }): asserts g is WriteGrant {
    if (!g || !grants.has(g)) throw new AuthorizationError('This change was not authorized by the user, so nothing was applied.');
    if (g.projectId !== at.projectId || g.messageId !== at.messageId) throw new AuthorizationError('The authorization does not belong to this request, so nothing was applied.');
    if (g.baseVersion !== at.baseVersion) throw new AuthorizationError(`The design moved from v${g.baseVersion} to v${at.baseVersion} after this request was authorized, so nothing was applied.`, 'stale');
    if (this.consumed.has(key(g))) throw new AuthorizationError('This request was already applied; it cannot be applied twice.', 'duplicate');
  }

  /** Consumes the grant at the persistence boundary. Returns false if it was already used. */
  consume(g: WriteGrant): boolean {
    const k = key(g);
    if (this.consumed.has(k)) return false;
    this.consumed.add(k);
    return true;
  }
}

const key = (g: WriteGrant) => `${g.projectId}:${g.messageId}`;
