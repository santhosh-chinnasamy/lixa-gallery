import en from './en.json' with { type: 'json' };

export type MessageKey = keyof typeof en;

export type MessageParams = Record<string, string | number>;

const messages: Record<MessageKey, string> = en;

/** Look up a catalog message, replacing `{name}` placeholders from `params`.
 * Placeholders without a matching param are left intact. */
export function t(key: MessageKey, params?: MessageParams): string {
  const template = messages[key];
  if (typeof template !== 'string') return String(key);
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/** Plural-aware lookup: uses `oneKey` when `Math.abs(count) === 1`, otherwise
 * `otherKey`. The count is passed as `{count}` (extra params may override it). */
export function tp(
  count: number,
  oneKey: MessageKey,
  otherKey: MessageKey,
  params?: MessageParams,
): string {
  return t(Math.abs(count) === 1 ? oneKey : otherKey, { count, ...params });
}
