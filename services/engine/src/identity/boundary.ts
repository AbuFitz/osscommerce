import type { RequestContext } from '@vendure/core';
import { scopeEmail, unscopeEmail, foreignTags } from './scope.ts';

/**
 * The only way code in this repository may touch a customer email outside GraphQL. Customer rows and user rows hold the SCOPED form; everything that leaves the engine (email, webhook, export, analytics) must hold the plain form.
 *   toStored(ctx, email)  : plain address -> the form to compare with or write to Customer.emailAddress / User.identifier
 *   toPlain(ctx, stored)  : stored -> plain address, for anything that leaves the engine
 * toPlain throws on a tag that is not this merchant's rather than guessing.
 */
/** True once ScopedIdentityPlugin is part of the running configuration. A cell with IDENTITY_SCOPING=off stores plain addresses, and these helpers must then be no-ops. One Vendure app per process, so a module flag is accurate. */
let active = false; export const setIdentityActive = (on: boolean) => { active = on; }; export const identityActive = () => active;
export const toStored = (ctx: Pick<RequestContext, 'channel'>, email: string) => active ? scopeEmail(email, ctx.channel.code) : String(email ?? '').trim().toLowerCase();
export function toPlain(ctx: Pick<RequestContext, 'channel'>, stored: string): string { const s = unscopeEmail(stored, ctx.channel.code); if (foreignTags(s, ctx.channel.code).length) throw new Error('A customer identity from another merchant reached this merchant\'s boundary.'); return s; }
/** For code with no request context (a job holding an order snapshot): the merchant code is passed explicitly. */
export function toPlainFor(channelCode: string, stored: string | undefined | null): string | undefined {
  if (stored == null) return undefined; const s = unscopeEmail(stored, channelCode);
  if (foreignTags(s, channelCode).length) throw new Error('A customer identity from another merchant reached this merchant\'s boundary.');
  return s;
}
