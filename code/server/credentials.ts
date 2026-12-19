// Match whole provider tokens, including dotted segments. Require a token
// boundary so ordinary class names like task-priority-indicator remain valid.
// Also handle a line break escaped by JSON.stringify before the token.
const providerKey = /#invite\/[\w-]{43}|(?:(?<!\w)|(?<=\\[nrt]))sk-[\w-][\w.-]{10,}[\w-]/gi;

export const containsProviderKey = (text: string) => text.search(providerKey) !== -1;
export const redactProviderKeys = (text: string) => text.replace(providerKey, '[密钥已隐藏]');
