import { createHash } from 'node:crypto';

/**
 * Merchant-scoped shopper identity: the pure functions. Everything that adds, removes or checks a scope tag goes through here and nowhere else.
 *
 * A shopper's account at merchant M is stored under `local+o<tag(M)>@domain`. Vendure looks accounts up by that string with no channel filter, so scoping the string scopes every
 * core path (login, registration, verification, reset, guest checkout, hand-made orders) without patching Vendure.
 *
 * Properties relied on (all tested in scope.test.ts):
 *  - injective per merchant: a stored identity always ENDS with its own merchant's tag, so what a shopper types can never equal another merchant's stored identity;
 *  - unscope removes exactly one tag, the one directly before the @, so an address that itself contains something tag-shaped round-trips;
 *  - the tag is derived from the channel code (server-side), never from anything the shopper sends.
 */
const HEX = 16;                                             // 64 bits: collisions between merchants are checked at provisioning as well (assertDistinctTags)
export const TAG_SOURCE = `\\+o[0-9a-f]{${HEX}}(?=@)`;
const ANY_TAG = new RegExp(TAG_SOURCE, 'g');

export const channelTag = (channelCode: string) => `+o${createHash('sha256').update(`oss-identity:${channelCode}`).digest('hex').slice(0, HEX)}`;

export const normalise = (email: string) => String(email ?? '').trim().toLowerCase();

export const scopeEmail = (email: string, channelCode: string) => {
  const e = normalise(email); const at = e.lastIndexOf('@');
  if (at < 1 || at === e.length - 1) return e;                    // not an address: leave it for the core validators to refuse
  return `${e.slice(0, at)}${channelTag(channelCode)}${e.slice(at)}`;
};

/** Removes this merchant's tag. Anything else is left alone (see foreignTags). */
export const unscopeEmail = (s: string, channelCode: string) => s.split(`${channelTag(channelCode)}@`).join('@');

/** Tags in a string that are NOT this merchant's: they must never reach a client, so a caller strips them and records an incident. */
export const foreignTags = (s: string, channelCode: string) => (s.match(ANY_TAG) ?? []).filter(t => t !== channelTag(channelCode));
export const stripAllTags = (s: string) => s.replace(ANY_TAG, '');

export const hasChannelTag = (identifier: string | undefined | null, channelCode: string) => !!identifier && identifier.endsWith(`${channelTag(channelCode)}${identifier.slice(identifier.lastIndexOf('@'))}`) && identifier.includes('@');
export const looksScoped = (identifier: string) => new RegExp(TAG_SOURCE).test(identifier);

/** Two merchants must never share a tag. Called when a channel is created. */
export const assertDistinctTags = (codes: string[]) => { const seen = new Map<string, string>(); for (const c of codes) { const t = channelTag(c); const o = seen.get(t); if (o && o !== c) throw new Error(`channel tag collision between ${o} and ${c}`); seen.set(t, c); } };
