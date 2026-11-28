import { APP_INTERCEPTOR } from '@nestjs/core';
import { CallHandler, ExecutionContext, Inject, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import { ForbiddenError, NativeAuthenticationMethod, PluginCommonModule, RequestContext, TransactionalConnection, User, UserInputError, VendurePlugin, internal_getRequestContext } from '@vendure/core';
import { setIdentityActive } from './boundary.ts';
import { foreignTags, hasChannelTag, scopeEmail, stripAllTags, unscopeEmail } from './scope.ts';

/**
 * Merchant-scoped shopper identity on a shared Vendure engine. No fork, no patched core service (ADR 0001, "Shared cells with merchant-scoped shopper identity").
 * See scope.ts for the representation. This file is the boundary:
 *   inbound : GraphQL arguments that carry a shopper email are scoped to the request's merchant (derived from the channel token on the server, never from a shopper-supplied value) before the resolver runs
 *   outbound: every string in every GraphQL response is unscoped; a tag that is NOT this merchant's is stripped and logged as an incident (fail closed)
 *   guard   : a shopper session or token that belongs to another merchant is refused on this one
 * Code in this repository that reads or writes a customer email outside GraphQL (outbox, exports, imports, reviews) must use identity/boundary.ts.
 * `identityCoverage` in the test suite fails the build when a Vendure upgrade adds an email-bearing argument that is not accounted for here.
 */

/** Argument paths that carry a shopper (customer) email, by API and field. Administrator logins are deliberately not listed: administrators are not merchant-scoped. */
export const SCOPED_PATHS: Record<'shop' | 'admin', Record<string, string[]>> = {
  shop: { login: ['username'], authenticate: ['input.native.username'], registerCustomerAccount: ['input.emailAddress'], setCustomerForOrder: ['input.emailAddress'], requestPasswordReset: ['emailAddress'], refreshCustomerVerification: ['emailAddress'], requestUpdateCustomerEmailAddress: ['newEmailAddress'] },
  admin: { createCustomer: ['input.emailAddress'], updateCustomer: ['input.emailAddress'], setCustomerForDraftOrder: ['input.emailAddress'] },
};
/** Admin list filters on a customer's email: scoped by value, including inside _and / _or. */
const FILTER_OPS_EXACT = ['eq', 'notEq']; const FILTER_OPS_LIST = ['in', 'notIn'];
const TOKEN_FIELDS = new Set(['verifyCustomerAccount', 'resetPassword', 'updateCustomerEmailAddress']);
export const SCOPE_KEY = Symbol.for('oss.identity.channelCode');

function mapPath(obj: any, path: string[], fn: (s: string) => string) { let o = obj; for (let i = 0; i < path.length - 1; i++) { o = o?.[path[i]]; if (!o || typeof o !== 'object') return; } const k = path[path.length - 1]; if (typeof o[k] === 'string') o[k] = fn(o[k]); }
/** `contains` on a full address becomes an exact match on the scoped identity (the stored value has the tag in the middle, so a plain LIKE would find nothing). Fragments without a full address are left as they are: they match on either side of the tag. */
export function scopeCustomerFilter(f: any, code: string): void {
  if (!f || typeof f !== 'object') return;
  for (const k of ['_and', '_or']) if (Array.isArray(f[k])) for (const x of f[k]) scopeCustomerFilter(x, code);
  const e = f.emailAddress; if (!e || typeof e !== 'object') return;
  for (const op of FILTER_OPS_EXACT) if (typeof e[op] === 'string') e[op] = scopeEmail(e[op], code);
  for (const op of FILTER_OPS_LIST) if (Array.isArray(e[op])) e[op] = e[op].map((s: unknown) => typeof s === 'string' ? scopeEmail(s, code) : s);
  if (typeof e.contains === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e.contains)) { e.eq = scopeEmail(e.contains, code); delete e.contains; }
  for (const op of ['startsWith', 'endsWith', 'notContains', 'regex']) if (typeof e[op] === 'string' && e[op].includes('@') && op !== 'endsWith') throw new UserInputError('Search customers by name, by part of an address, or by the whole address.');
}

@Injectable()
export class ScopedIdentityInterceptor implements NestInterceptor {
  constructor(@Inject(TransactionalConnection) private conn: TransactionalConnection) {}
  private async lock(ctx: RequestContext, identity: string) { await this.conn.getRepository(ctx, User).query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`identity:${identity.toLowerCase()}`]); }
  /** Whose account a verification, reset or email-change token belongs to. */
  private async tokenOwner(ctx: RequestContext, token: string) { const n = await this.conn.getRepository(ctx, NativeAuthenticationMethod).createQueryBuilder('n').innerJoinAndSelect('n.user', 'u').where('n.verificationToken = :t OR n.passwordResetToken = :t OR n.identifierChangeToken = :t', { t: String(token ?? '') }).getOne(); return n?.user; }
  async intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType<string>() !== 'graphql') return next.handle();
    const gql = GqlExecutionContext.create(context); const info = gql.getInfo(); const req = gql.getContext().req; const ctx = internal_getRequestContext(req, context); const code = ctx.channel.code; const api = ctx.apiType as 'shop' | 'admin';
    if (api !== 'shop' && api !== 'admin') return next.handle();
    req[SCOPE_KEY] = code;
    const field: string = info.fieldName; const isMutation = info.parentType.name === 'Mutation'; const args = gql.getArgs();
    if (api === 'shop') {
      // A shopper session that belongs to another merchant is refused here, whatever it asks for.
      const who = ctx.session?.user?.identifier; if (ctx.activeUserId && who && !hasChannelTag(who, code) && field !== 'logout') throw new ForbiddenError();
      // A verification or reset token minted for another merchant's account is refused as if it did not exist.
      if (isMutation && TOKEN_FIELDS.has(field)) { const u = await this.tokenOwner(ctx, args.token); if (u && !hasChannelTag(u.identifier, code)) throw new UserInputError('This link is not valid.'); }
    }
    const paths = SCOPED_PATHS[api][field]; if (paths && isMutation) for (const p of paths) mapPath(args, p.split('.'), s => scopeEmail(s, code));
    if (api === 'admin' && field === 'customers') scopeCustomerFilter(args?.options?.filter, code);
    if (!isMutation) return next.handle();
    // Two requests creating the same identity at once: the database lets one win. The loser is run once more, which now finds the account and takes the ordinary "already exists" path.
    // If it still collides, the shopper gets an ordinary message, never a database error.
    // Two requests creating or renaming the same identity at once are made to take turns: a transaction-scoped advisory lock on the scoped identity, held until commit. The second then finds the
    // first one's account and takes the ordinary path. (The unique index is the backstop; a collision that still gets through is turned into an ordinary message by the response plugin.)
    if (paths) { const held = new Set<string>(); for (const p of paths) { let o: any = args; for (const k of p.split('.')) o = o?.[k]; if (typeof o === 'string' && o.includes('@')) held.add(o); } for (const id of [...held].sort()) await this.lock(ctx, id); }
    return next.handle();
  }
}

const log = new Logger('ScopedIdentity');
/** Strips this merchant's tag from every string in every response; any other tag is stripped too and raised as an incident, so nothing scoped can reach a client. */
export const unscopeResponsePlugin = { async requestDidStart({ contextValue }: any) { return { async willSendResponse({ response }: any) {
  const b = response?.body;
  if (b?.kind === 'single' && Array.isArray(b.singleResult?.errors)) for (const e of b.singleResult.errors) if (/UQ_oss_(user_identifier|customer_email)/.test(String(e?.message))) { e.message = 'That did not go through. Please try again.'; if (e.extensions) { delete e.extensions.stacktrace; } }
  const code: string | undefined = contextValue?.req?.[SCOPE_KEY]; if (!code) return; if (b?.kind === 'single' && b.singleResult) b.singleResult = walk(b.singleResult, code); } }; } };
function clean(s: string, code: string) { if (!s.includes('+o')) return s; const out = unscopeEmail(s, code); const stray = foreignTags(out, code); if (stray.length) { log.error(`identity_tag_leak_stripped channel=${code} count=${stray.length}`); return stripAllTags(out); } return out; }
function walk(v: any, code: string): any { if (typeof v === 'string') return clean(v, code); if (Array.isArray(v)) return v.map(x => walk(x, code)); if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = walk(v[k], code); } return v; }

@VendurePlugin({ imports: [PluginCommonModule], providers: [{ provide: APP_INTERCEPTOR, useClass: ScopedIdentityInterceptor }], configuration: config => { setIdentityActive(true); config.apiOptions.apolloServerPlugins = [...(config.apiOptions.apolloServerPlugins ?? []), unscopeResponsePlugin as never]; return config; } })
export class ScopedIdentityPlugin {}
