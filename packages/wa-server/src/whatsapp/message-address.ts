interface MessageAddress {
  id?: string | null;
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  participant?: string | null;
  participantAlt?: string | null;
  fromMe?: boolean | null;
  senderPn?: string | null;
  senderLid?: string | null;
  participantPn?: string | null;
  participantLid?: string | null;
}

export function normalizeAddress(jid?: string | null): string | undefined {
  return jid?.replace(/:\d+(?=@)/, '').replace(/@c\.us$/, '@s.whatsapp.net') || undefined;
}

export function senderAddress(key: MessageAddress) {
  const isGroup = key.remoteJid?.endsWith('@g.us') ?? false;
  const primary = isGroup ? key.participant : key.remoteJid;
  const aliases = isGroup
    ? [key.participantPn, key.senderPn, primary, key.participantAlt, key.participantLid, key.senderLid]
    : [key.senderPn, primary, key.remoteJidAlt, key.senderLid];
  const normalized = aliases.map(normalizeAddress);
  const senderPn = normalized.find((jid) => /^\d+@s\.whatsapp\.net$/.test(jid ?? '')) ?? null;
  const senderLid = normalized.find((jid) => /@(?:hosted\.)?lid$/.test(jid ?? '')) ?? null;
  return { senderPn, senderLid, senderJid: senderPn ?? senderLid ?? normalizeAddress(primary), isGroup };
}

function chatAddresses(key: MessageAddress) {
  const sender = senderAddress(key);
  return [key.remoteJid, key.remoteJidAlt, ...(!sender.isGroup ? [sender.senderPn, sender.senderLid] : [])]
    .map(normalizeAddress)
    .filter(Boolean);
}

export function sameChat(first: MessageAddress, second: MessageAddress): boolean {
  const addresses = chatAddresses(second);
  return chatAddresses(first).some((jid) => addresses.includes(jid));
}

export function messageCacheKey(key: MessageAddress): string {
  return JSON.stringify([key.id, normalizeAddress(key.remoteJid), key.fromMe ?? null]);
}
