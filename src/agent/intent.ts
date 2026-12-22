/**
 * Intent classification for Studio turns. This runs in the harness, before any model call, and decides whether the
 * current user message may write to the design at all. It is deliberately conservative: a message gets write
 * access only when it contains a clear instruction to change the design, or an unambiguous approval of a pending
 * proposal. Everything else is read-only. The model is never asked whether it may write, and a model's choice of a
 * modification tool is never treated as the user's authorization.
 *
 * The classifier works on sentence structure (who is asked to do what), not on topics: performance targets,
 * technology names, traffic volumes or alternatives in a message never make it a modification by themselves.
 * "Can you update the architecture to use Azure?" asks the assistant to act (write); "Can this architecture run on
 * Azure?" asks about the design (read).
 */

export const READ_INTENTS = ['QUESTION', 'EXPLANATION', 'FEASIBILITY_ANALYSIS', 'ARCHITECTURE_REVIEW', 'WHAT_IF_ANALYSIS', 'ALTERNATIVE_COMPARISON', 'RECOMMENDATION', 'CLARIFICATION'] as const;
export type ReadIntent = (typeof READ_INTENTS)[number];
export type ActionIntent = 'EXPLICIT_MODIFICATION' | 'APPROVED_RECOMMENDATION';
export type Intent = ReadIntent | ActionIntent | 'NEEDS_CLARIFICATION';

export interface IntentResult {
  intent: Intent;
  /** read: no write capability this turn. write: explicit instruction. approve: approval of a pending proposal. clarify: ask first. */
  access: 'read' | 'write' | 'approve' | 'clarify';
  /** Short machine-readable reason, for logs and tests. */
  reason: string;
  /** The user also asked for the reasoning behind the change. */
  explain?: boolean;
  /** Approval named an alternative ("the second option"); 1-based. */
  option?: number;
  /** The message declines or defers a pending proposal ("No", "Not right now"). */
  declines?: boolean;
  /** The approval refers to an earlier recommendation by name ("your previous recommendation"). */
  refersToRecommendation?: boolean;
}

/** Verbs that, used as an instruction, ask for the design to change. */
const MOD =
  "update|change|switch|migrate|move|replace|swap|add|remove|drop|delete|introduce|implement|use|adopt|apply|rework|redesign|re-?architect|refactor|convert|rename|set|make|target|increase|decrease|reduce|raise|lower|scale|upgrade|downgrade|split|merge|consolidate|enable|disable|restore|revert|undo|include|incorporate|retire|deprecate|standardi[sz]e|modify|rewrite|regenerate|store|put|host|deploy|run|go with|turn|configure|support|optimi[sz]e|harden|secure|limit|cap|keep|ensure|make sure|extend|expand|shrink|tune|prioriti[sz]e|reflect|document|plan for|design for|containeri[sz]e|cache|shard|partition|encrypt|replicate|introduce";
const MOD_RE = `(?:${MOD})`;

/** Phrases that only point back at an earlier proposal ("that", "your recommendation", "the second option"). */
const REF =
  /^(?:it|that|this|those|these|them|all of (?:it|that|them)|(?:the |those |these |that |your )?(?:previous |last |earlier |recommended |proposed |suggested )?(?:recommendation|suggestion|proposal|plan|change|changes|improvements?|option|alternative)s?(?: (?:you|that you) (?:proposed|suggested|recommended|mentioned|described))?|(?:the )?(?:first|second|third|1st|2nd|3rd|last|other) (?:one|option|alternative|approach)|option (?:\d|one|two|three)|(?:it|that|this) (?:now|then|please))(?: (?:now|then|please|for me|accordingly|as (?:you )?(?:suggested|proposed|recommended)))*$/;

const ORDINALS: Record<string, number> = { first: 1, '1st': 1, one: 1, '1': 1, second: 2, '2nd': 2, two: 2, '2': 2, third: 3, '3rd': 3, three: 3, '3': 3 };

const FILLER = /^(?:(?:ok(?:ay)?|alright|all right|great|good|fine|cool|nice|thanks|thank you|right|so|now|then|also|and|perfect|excellent|awesome|hmm+|well)\b[,!.\s]*)+/;
const APPROVE_HEAD = /^(?:yes|yeah|yep|yup|ya|sure|absolutely|definitely|certainly|of course|please do|do it|do that|go ahead|go for it|proceed|sounds good|sounds great|that works|works for me|let'?s do (?:it|that|this|so)|let'?s go(?: with (?:it|that|this))?|ship it|make it so|approved?|confirm(?:ed)?|agreed|i agree|lgtm|ok(?:ay)?|alright)\b/;
const DECLINE_HEAD = /^(?:no|nope|nah|not (?:now|yet|right now|today|for now|at the moment)|don'?t|do not|let'?s (?:not|discuss|talk|think|hold|wait|pause|first)|hold (?:on|off)|wait|maybe later|later|skip (?:it|that|this)|never ?mind|cancel(?: that)?|not (?:that|this) (?:one|option))\b/;
const HEDGE = /\b(?:but|however|although|though|wait|hold on|before (?:that|you|we|doing))\b/;

/** Messages that explicitly forbid changes. */
const NO_CHANGE = /\b(?:do not|don'?t|dont|without|no need to|never|please don'?t)\s+(?:(?:make|apply|implement)\s+(?:any\s+)?changes?|change|modify|touch|update|edit|alter|apply|implement|save|create (?:a )?(?:new )?version)\b|\b(?:just|only|simply)\s+(?:explain|tell|describe|discuss|compare|list|outline|answer|summari[sz]e|clarify|walk me through)\b|\bhypothetical(?:ly)?\b|\bin theory\b|\bno changes?\b|\bread[- ]only\b/;

/** Statements of an organizational standard or a need, which deserve a confirmation before any change. */
const STANDARD = /\b(?:my|our) (?:company|org(?:ani[sz]ation)?|team|enterprise|client|customer|employer|department|business|group) (?:uses|is on|runs on|runs|standardi[sz]es on|has standardi[sz]ed on|mandates|requires|prefers|only uses|is moving to|has moved to|is an?)\b|\bwe(?:'re| are) (?:an? \S+ (?:shop|house|company)|(?:on|moving to|standardi[sz]ed on|required to use) \S+)|\bour (?:standard|policy|mandate) is\b/;
const SOFT_DIRECTIVE = new RegExp(`^(?:i|we) (?:really )?(?:need|have|want|would like|'d like|must|are going|plan|intend)(?: to)? ${MOD_RE}\\b`);

function normalise(t: string): string {
  return t.toLowerCase().replace(/[’‘`]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
}

/** Splits into sentence-level clauses; the list keeps the terminating punctuation so questions stay recognisable. */
export function clauses(text: string): string[] {
  return normalise(text)
    .split(/(?<=[.!?;])\s+|\n+|\s+(?=\b(?:and then|then|also)\b\s)/)
    .map((c) => c.replace(FILLER, '').trim())
    .filter((c) => c.replace(/[^a-z0-9]/g, '').length > 0);
}

/** A clause that instructs the assistant to change the design ("Update…", "Can you please switch…", "…, please add…"). */
function instructs(c: string): { verb: string; object: string } | null {
  const body = c.replace(/[.!?;]+$/, '').trim();
  const forms = [
    // Imperative, optionally polite or collective: "Update…", "Please update…", "Go ahead and update…", "Let's use…"
    new RegExp(`^(?:please |kindly )?(?:go ahead and |now |just |also )?(?:let'?s |let us )?(${MOD_RE})\\b(.*)$`),
    // Request to the assistant: "Can/Could/Will you (please) update…". "Would you…" counts only with "please".
    new RegExp(`^(?:can|could|will) you (?:please |kindly |now |also |just |go ahead and )*(${MOD_RE})\\b(.*)$`),
    new RegExp(`^would you (?:please|kindly) (?:go ahead and )?(${MOD_RE})\\b(.*)$`),
    new RegExp(`^(?:i|we) (?:want|need|would like|'d like) you to (?:please )?(${MOD_RE})\\b(.*)$`),
    new RegExp(`^(?:i'm|i am|we're|we are) asking you to (${MOD_RE})\\b(.*)$`),
    // An embedded polite instruction: "my company uses Azure, please update the design".
    new RegExp(`\\bplease (?:go ahead and |now |also )?(${MOD_RE})\\b(.*)$`),
    new RegExp(`\\b(?:can|could) you (?:please )(${MOD_RE})\\b(.*)$`),
  ];
  for (const re of forms) {
    const m = re.exec(body);
    if (!m) continue;
    const verb = m[1];
    const object = m[2].trim();
    // "Make sense", "use case", "run through", "keep in mind", "set up a call"… are not design changes.
    if (/^make$/.test(verb) && /^(?:sense|sure (?:i|you) understand|it clear)/.test(object)) continue;
    if (verb === 'run' && /^(?:through|me through|the numbers)/.test(object)) continue;
    if (verb === 'keep' && /^(?:in mind|going|explaining|discussing)/.test(object)) continue;
    if (verb === 'use' && /^case/.test(object)) continue;
    return { verb, object };
  }
  return null;
}

function isQuestion(c: string): boolean {
  return /\?$/.test(c) || /^(?:what|why|how|when|where|which|who|whom|whose|is|are|was|were|do|does|did|can|could|would|should|will|shall|may|might|have|has|had|isn't|aren't|doesn't|don't|won't|wouldn't|shouldn't|couldn't)\b/.test(c);
}

function optionOf(t: string): number | undefined {
  const m = /\b(?:option|alternative|approach|choice|number|no\.?|#)\s*(\d|one|two|three)\b/.exec(t) ?? /\b(first|second|third|1st|2nd|3rd)\b(?:\s+(?:one|option|alternative|approach|choice))?/.exec(t);
  return m ? ORDINALS[m[1]] : undefined;
}

/** Sub-category of a read-only message, used to focus the answer and to describe progress honestly. */
export function readIntent(text: string): ReadIntent {
  const t = normalise(text);
  if (/^(?:what do you mean|what did you mean|can you clarify|could you clarify|clarify|i don'?t (?:understand|follow)|sorry,? what)/.test(t)) return 'CLARIFICATION';
  if (/^what if\b|\bwhat (?:would|will) happen\b|\bwhat happens (?:if|when)\b|\bsuppose\b|\bimagine\b|\bassum(?:e|ing)\b|\bif we (?:were to|had|moved?|migrated?|switched|went|doubled|lost)\b/.test(t)) return 'WHAT_IF_ANALYSIS';
  if (/\b(?:vs\.?|versus|better (?:than|choice|option|fit)|instead of|rather than|compared? (?:to|with)|alternatives?|trade-?offs? between|why not)\b/.test(t)) return 'ALTERNATIVE_COMPARISON';
  if (/^(?:can|could|will|would|is it possible|is it feasible|is it realistic|is this|is the|does|do|are we able|will we be able)\b.*\b(?:support|handle|meet|achieve|commit|guarantee|scale|run|sustain|cope|reach|deliver|hit|survive|serve|process|stay|keep up|work)\b|\b(?:feasib\w*|realistic|achievable|possible)\b|\bsufficient\b|\benough\b/.test(t)) return 'FEASIBILITY_ANALYSIS';
  if (/^should\b|\bwould you recommend\b|\bwhat (?:do|would) you (?:recommend|suggest)\b|\bhow (?:would|should|could|can) (?:you|we|i) (?:improve|reduce|optimi[sz]e|harden|simplify|lower|speed|cut)\b|\brecommend\w*\b|\bsuggest\w*\b|\bbest practice\b|\bright\?$/.test(t)) return 'RECOMMENDATION';
  if (/\b(?:risks?|weakness\w*|bottlenecks?|review|single points? of failure|spofs?|gaps?|critique|issues? with|problems? with|concerns?|blind spots?)\b/.test(t)) return 'ARCHITECTURE_REVIEW';
  if (/^(?:why|explain|describe|walk me through|tell me|how does|how do|how is|how are|what does|what is the (?:purpose|role|reason)|help me understand|elaborate)\b/.test(t)) return 'EXPLANATION';
  return 'QUESTION';
}

/**
 * Classifies one user message. `hasPending` says whether the conversation currently has a pending proposal; without
 * one, a bare approval ("Yes", "Go ahead") has nothing to approve and becomes a clarification.
 */
export function classifyIntent(text: string, opts: { hasPending: boolean } = { hasPending: false }): IntentResult {
  const t = normalise(text);
  const cs = clauses(text);
  const explain = /\b(?:explain|tell me|and why|why\b|justify|reasoning|rationale)\b/.test(t);
  const readOnly = (reason: string, declines = false): IntentResult => ({ intent: readIntent(text), access: 'read', reason, declines: declines || undefined });

  if (!cs.length) return { intent: 'NEEDS_CLARIFICATION', access: 'clarify', reason: 'empty' };

  const head = t.replace(FILLER, '');
  const declines = DECLINE_HEAD.test(head) && !new RegExp(`^(?:don'?t|do not) (?:${MOD_RE})\\b`).test(head);

  // 1. The user explicitly asked for no changes.
  if (NO_CHANGE.test(t)) return readOnly('explicit-no-change', declines);

  // 2. Declining or deferring a proposal. "No, just explain the cost" continues the discussion.
  if (declines) return readOnly('declined', true);

  // 3. Approval of a pending proposal: an approval word first ("Yes, go ahead"), or an instruction whose object only
  //    points back at a proposal ("Implement that", "Apply your recommendation", "Proceed with the second option").
  const option = optionOf(t);
  const firstInstr = cs.map(instructs).find(Boolean) ?? null;
  const pointsBack = !!firstInstr && (REF.test(firstInstr.object.replace(/^(?:with|on|to)\s+/, '')) || /^(?:your|the) (?:previous |last |earlier )?(?:recommendation|suggestion|proposal)/.test(firstInstr.object));
  const proceedWith = /^(?:please )?(?:proceed|go ahead|continue|let'?s go|go)(?: with)? (?:the )?(?:first|second|third|1st|2nd|3rd|last|other|option|alternative|recommend|suggest|propos|plan|that|this|it)/.test(head);
  const approvalWord = APPROVE_HEAD.test(head);
  const hedged = HEDGE.test(t);
  // Any other real question in the message ("Yes, but what would that cost?") means the user is still deciding.
  const openQuestion = cs.some((c) => isQuestion(c) && !instructs(c) && !/^(?:yes|yeah|ok(?:ay)?|sure|go ahead|proceed|please)/.test(c) && !/^(?:can|could|will|would) you (?:please )?(?:go ahead|proceed|do (?:it|that))\b/.test(c));
  if ((approvalWord || pointsBack || proceedWith) && !hedged && !openQuestion) {
    const refersToRecommendation = /\b(?:recommend\w*|suggest\w*|propos\w*|option|alternative)\b/.test(t);
    // An approval word followed by a fresh, specific instruction ("Yes, and also switch the DB to Postgres") is an
    // explicit modification in its own right.
    if (firstInstr && !pointsBack && !proceedWith) return { intent: 'EXPLICIT_MODIFICATION', access: 'write', reason: 'approval-with-new-instruction', explain };
    if (!opts.hasPending && !refersToRecommendation) return { intent: 'NEEDS_CLARIFICATION', access: 'clarify', reason: 'approval-without-proposal' };
    return { intent: 'APPROVED_RECOMMENDATION', access: 'approve', reason: pointsBack || proceedWith ? 'instruction-references-proposal' : 'approval', option, explain: explain || undefined, refersToRecommendation };
  }

  // 4. A clear instruction to change the design, in any clause.
  for (const c of cs) {
    const ins = instructs(c);
    if (ins && ins.object.length > 0) return { intent: 'EXPLICIT_MODIFICATION', access: 'write', reason: `instruction:${ins.verb}`, explain };
  }

  // 5. Statements of a standard or a need without an instruction: confirm before changing anything.
  if (cs.some((c) => SOFT_DIRECTIVE.test(c) && !isQuestion(c)) || (STANDARD.test(t) && !cs.every(isQuestion))) return { intent: 'NEEDS_CLARIFICATION', access: 'clarify', reason: 'statement-needs-confirmation' };

  // 6. Everything else is a discussion: questions, what-ifs, comparisons, opinions ("We should use Kafka, right?").
  return readOnly('discussion');
}
