/** Apple Mail opens a message from its Message-ID: message://%3Cid%3E. */
export function appleMailUrl(messageId: string): string {
  return `message://${encodeURIComponent(`<${messageId.replace(/^<|>$/g, "")}>`)}`;
}

const ATOM = "[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+";
const DOT_ATOM = `${ATOM}(?:\\.${ATOM})*`;
const DOMAIN_LITERAL = String.raw`\[[!-Z^-~]*\]`;
const MESSAGE_ID = new RegExp(`^${DOT_ATOM}@(?:${DOT_ATOM}|${DOMAIN_LITERAL})$`);

export function portableAppleMailUrl(messageId: string): string | undefined {
  const id = messageId.replace(/^<|>$/g, "");
  if (messageId !== id && messageId !== `<${id}>`) return undefined;
  if (id.length > 512 || /\s/.test(id) || !MESSAGE_ID.test(id)) return undefined;
  return appleMailUrl(id);
}
