/**
 * What one run of a coding agent spent, read from the events it printed.
 *
 * Both agents already report tokens in their JSON output; nothing is asked of
 * them. The two count differently, so the numbers are put in one shape:
 *
 * - input: tokens read fresh, not from the prompt cache
 * - cacheRead: tokens read from the prompt cache
 * - cacheWrite: tokens written to the prompt cache (Claude only; Codex does
 *   not report it, so it is 0 there)
 * - output: tokens written by the model
 *
 * Claude Code (`--output-format stream-json`) ends with a `result` event whose
 * `usage` holds input_tokens (already without the cache), cache_read_input_tokens,
 * cache_creation_input_tokens and output_tokens, for the whole run. Codex
 * (`exec --json`) prints a `turn.completed` event per turn whose `usage` holds
 * input_tokens (including the cached part), cached_input_tokens and
 * output_tokens.
 */

export interface AgentUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** The model the agent named, when it named one. */
  model?: string;
}

const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

function events(stdout: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of stdout.split('\n')) {
    const text = line.trim();
    if (!text.startsWith('{') || !text.includes('token')) continue;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object') out.push(parsed as Record<string, unknown>);
    } catch {
      // A line that only looks like an event.
    }
  }
  return out;
}

/** The run's usage, or null when the output reported none. */
export function usageFromOutput(kind: 'claude' | 'codex', stdout: string): AgentUsage | null {
  const total: AgentUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let seen = false;
  for (const e of events(stdout)) {
    const usage = e.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== 'object') continue;
    if (kind === 'claude') {
      if (e.type !== 'result') continue;
      total.input += count(usage.input_tokens);
      total.cacheRead += count(usage.cache_read_input_tokens);
      total.cacheWrite += count(usage.cache_creation_input_tokens);
      total.output += count(usage.output_tokens);
      const models = e.modelUsage && typeof e.modelUsage === 'object' ? Object.keys(e.modelUsage) : [];
      if (models[0] && !total.model) total.model = models.join(', ').slice(0, 80);
      seen = true;
    } else {
      if (e.type !== 'turn.completed') continue;
      const cached = count(usage.cached_input_tokens);
      total.input += Math.max(0, count(usage.input_tokens) - cached);
      total.cacheRead += cached;
      total.output += count(usage.output_tokens);
      seen = true;
    }
  }
  return seen ? total : null;
}

/** One USAGE line for the worker's output, which the cloud adds to the run. */
export function usageLine(step: string, agent: string, model: string | undefined, usage: AgentUsage): string {
  return `USAGE ${JSON.stringify({
    step: step.slice(0, 120),
    agent,
    model: (usage.model ?? model ?? '').slice(0, 80),
    input: usage.input,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    output: usage.output,
  })}`;
}
