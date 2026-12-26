export interface PreparedMessages {
  body: string;
  changed: boolean;
  parsed: Record<string, unknown> | null;
  hasThinking: boolean;
}

function parseBody(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function prepareMessagesBody(raw: string): PreparedMessages {
  const parsed = parseBody(raw);
  if (!parsed) return { body: raw, changed: false, parsed: null, hasThinking: false };
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  let changed = false;
  let hasThinking = false;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const record = message as Record<string, unknown>;
    if (record.role !== 'assistant' || !Array.isArray(record.content)) continue;
    const kept: unknown[] = [];
    for (const part of record.content) {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'thinking') {
        hasThinking = true;
        if (!(part as Record<string, unknown>).signature) {
          changed = true;
          continue;
        }
      }
      kept.push(part);
    }
    if (kept.length !== record.content.length) {
      record.content = kept.length ? kept : [{ type: 'text', text: '' }];
    }
  }
  return { body: changed ? JSON.stringify(parsed) : raw, changed, parsed, hasThinking };
}

export function stripAllThinking(raw: string): string | null {
  const parsed = parseBody(raw);
  if (!parsed) return null;
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  let dropped = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const record = message as Record<string, unknown>;
    if (record.role !== 'assistant' || !Array.isArray(record.content)) continue;
    const kept = record.content.filter(
      (part) => !(part && typeof part === 'object' && (part as Record<string, unknown>).type === 'thinking')
    );
    if (kept.length === record.content.length) continue;
    dropped += record.content.length - kept.length;
    record.content = kept.length ? kept : [{ type: 'text', text: '' }];
  }
  return dropped ? JSON.stringify(parsed) : null;
}
