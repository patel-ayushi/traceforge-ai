/**
 * Provider-neutral LLM interface used by the agent harness. Implementations: GroqProvider (server/groq.ts),
 * ScriptedLlm (tests). A Forge LLM adapter can implement the same interface later.
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // raw JSON text from the model
}

export interface Message {
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string; // for role 'tool'
  name?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON schema
}

export type AgentRole = 'requirements-analyst' | 'system-architect' | 'technical-writer' | 'studio-agent' | 'engineering-planner' | 'planning-agent';

export interface ChatRequest {
  role: AgentRole;
  purpose: string; // short label for logs/progress, e.g. "analysis", "sections:batch-2"
  messages: Message[];
  /** Strict JSON schema output (cannot be combined with tools on Groq). */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  tools?: ToolDef[];
  toolChoice?: 'auto' | 'required' | 'none';
  maxCompletionTokens: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  temperature?: number;
  signal?: AbortSignal;
  /** Allow returning a stored response for an identical request (initial-generation stages only). */
  cacheable?: boolean;
  projectId?: string;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string;
  usage: Usage;
  latencyMs: number;
  model: string;
  cached: boolean;
}

export type LlmErrorCode = 'auth' | 'model-unavailable' | 'rate-limited' | 'quota-exhausted' | 'too-large' | 'invalid-request' | 'provider-unavailable' | 'network' | 'cancelled' | 'invalid-output' | 'not-configured';

export class LlmError extends Error {
  constructor(public readonly code: LlmErrorCode, message: string, public readonly retryAfterMs?: number) {
    super(message);
    this.name = 'LlmError';
  }
}

export interface LlmProvider {
  readonly provider: string; // "GroqCloud"
  readonly model: string;
  chat(req: ChatRequest): Promise<ChatResponse>;
}

/** Conservative token estimate for budgeting (≈3.2 characters per token for English prose mixed with JSON). */
export function estimateTokens(messages: Message[], extra = ''): number {
  let chars = extra.length;
  for (const m of messages) {
    chars += m.content.length + 12;
    for (const t of m.toolCalls ?? []) chars += t.arguments.length + t.name.length + 20;
  }
  // Calibrated against GroqCloud usage for gpt-oss-120b (~4.2 chars/token on this content); kept conservative.
  return Math.ceil(chars / 3.6);
}

export function abortError(): LlmError {
  return new LlmError('cancelled', 'The request was cancelled.');
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
