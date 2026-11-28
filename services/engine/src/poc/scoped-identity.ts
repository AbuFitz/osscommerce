import { createHash } from 'node:crypto';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CallHandler, ExecutionContext, Inject, Injectable, NestInterceptor } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import { ForbiddenError, NativeAuthenticationMethod, PluginCommonModule, TransactionalConnection, UserInputError, VendurePlugin, internal_getRequestContext } from '@vendure/core';

/**
 * PROOF OF CONCEPT (not wired into the cell). Merchant-scoped shopper identity on a shared Vendure engine, with no fork and no patched core service.
 *
 * Idea: the SAME email must be a different account at every merchant. Vendure looks accounts up by `user.identifier` / `customer.emailAddress` with no channel filter and no database
 * uniqueness constraint, so if the string it is handed already carries the merchant, every core path (login, registration, verification, reset, guest checkout, hand-made orders) becomes
 * merchant-scoped without being touched. The scope is a tag in the local part, `pat+o<10 hex>@x.com`, so it still looks like an email to every validator and still reaches the inbox on
 * providers that support plus-addressing even if an unscoping step were missed.
 *   inbound : GraphQL arguments that carry a shopper email are scoped to ctx.channel before the resolver runs (interceptor)
 *   outbound: every string in every response is unscoped before it leaves (Apollo plugin), so no client ever sees a tag
 *   guard   : a shopper session whose account belongs to another merchant is refused on this one; tokens (verify, reset) minted for another merchant are refused
 */
const TAG = /\+o[0-9a-f]{10}(?=@)/;
export const channelTag = (channelCode: string) => `+o${createHash('sha256').update(channelCode).digest('hex').slice(0, 10)}`;
export const scopeEmail = (email: string, channelCode: string) => { const e = String(email ?? '').trim().toLowerCase(); const at = e.lastIndexOf('@'); return at < 1 ? e : `${e.slice(0, at)}${channelTag(channelCode)}${e.slice(at)}`; };
export const unscopeEmail = (s: string) => s.replace(new RegExp(TAG.source, 'g'), '');
export const hasChannelTag = (identifier: string | undefined, channelCode: string) => !!identifier && identifier.includes(`${channelTag(channelCode)}@`);

/** Argument paths that carry a shopper (customer) email, by API and field. Administrator logins are deliberately not listed: administrators are not merchant-scoped. */
const PATHS: Record<'shop' | 'admin', Record<string, string[]>> = {
  shop: { login: ['username'], authenticate: ['input.native.username'], registerCustomerAccount: ['input.emailAddress'], setCustomerForOrder: ['input.emailAddress'], requestPasswordReset: ['emailAddress'], refreshCustomerVerification: ['emailAddress'], requestUpdateCustomerEmailAddress: ['newEmailAddress'] },
  admin: { createCustomer: ['input.emailAddress'], updateCustomer: ['input.emailAddress'], setCustomerForDraftOrder: ['input.emailAddress'], customers: ['options.filter.emailAddress.eq'] },
};
const TOKEN_FIELDS = new Set(['verifyCustomerAccount', 'resetPassword', 'updateCustomerEmailAddress']);
function mapPath(obj: any, path: string[], fn: (s: string) => string) { let o = obj; for (let i = 0; i < path.length - 1; i++) { o = o?.[path[i]]; if (!o || typeof o !== 'object') return; } const k = path[path.length - 1]; if (typeof o[k] === 'string') o[k] = fn(o[k]); }

@Injectable()
export class ScopedIdentityInterceptor implements NestInterceptor {
  constructor(@Inject(TransactionalConnection) private conn: TransactionalConnection) {}
  /** Whose account a verification, reset or email-change token belongs to. */
  private async tokenOwner(ctx: any, token: string) { const n = await this.conn.getRepository(ctx, NativeAuthenticationMethod).createQueryBuilder('n').innerJoinAndSelect('n.user', 'u').where('n.verificationToken = :t OR n.passwordResetToken = :t OR n.identifierChangeToken = :t', { t: String(token ?? '') }).getOne(); return n?.user; }
  async intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType<string>() !== 'graphql') return next.handle();
    const gql = GqlExecutionContext.create(context); const info = gql.getInfo(); const ctx = internal_getRequestContext(gql.getContext().req, context); const code = ctx.channel.code; const api = ctx.apiType as 'shop' | 'admin';
    if (api !== 'shop' && api !== 'admin') return next.handle();
    const field: string = info.fieldName; const isMutation = info.parentType.name === 'Mutation'; const args = gql.getArgs();
    if (api === 'shop') {
      // A shopper session that belongs to another merchant is refused here, whatever it asks for.
      const who = ctx.session?.user?.identifier; if (ctx.activeUserId && who && !hasChannelTag(who, code) && field !== 'logout') throw new ForbiddenError();
      // A verification or reset token minted for another merchant's account is refused as if it did not exist.
      if (isMutation && TOKEN_FIELDS.has(field)) {
        const u = await this.tokenOwner(ctx, args.token);
        if (u && !hasChannelTag(u.identifier, code)) throw new UserInputError('This link is not valid.');
      }
    }
    const paths = PATHS[api][field]; if (paths && (isMutation || field === 'customers')) for (const p of paths) mapPath(args, p.split('.'), s => scopeEmail(s, code));
    return next.handle();
  }
}

/** Strips the tag from every string in every response, so no client or log ever sees it. */
export const unscopeResponsePlugin = { async requestDidStart() { return { async willSendResponse({ response }: any) { const b = response?.body; if (b?.kind === 'single' && b.singleResult) b.singleResult = walk(b.singleResult); } }; } };
function walk(v: any): any { if (typeof v === 'string') return v.includes('+o') ? unscopeEmail(v) : v; if (Array.isArray(v)) return v.map(walk); if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = walk(v[k]); } return v; }

@VendurePlugin({ imports: [PluginCommonModule], providers: [{ provide: APP_INTERCEPTOR, useClass: ScopedIdentityInterceptor }], configuration: config => { config.apiOptions.apolloServerPlugins = [...(config.apiOptions.apolloServerPlugins ?? []), unscopeResponsePlugin as never]; return config; } })
export class ScopedIdentityPlugin {}
