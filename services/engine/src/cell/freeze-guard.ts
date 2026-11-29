import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import { ForbiddenError, internal_getRequestContext, Permission, type RequestContext } from '@vendure/core';
import { CellPlugin } from './plugin.ts';

/**
 * While a merchant is being moved to another cell (the `migration` gate source is closed for it) the store is READ-ONLY on both APIs: shoppers can browse but not change a basket or place an order,
 * and staff can look but not edit. Without this the copy could miss a write made during the move. The platform operator is never frozen out, and a merchant's own gate (`merchant`) is a different thing: pausing
 * checkout does not stop the merchant editing their store.
 */
const TTL_MS = 1000; const cache = new Map<string, { at: number; frozen: boolean }>();
const isOperator = (ctx: RequestContext) => !!ctx.session?.user?.channelPermissions?.some(c => c.permissions.includes(Permission.SuperAdmin));

@Injectable()
export class MerchantFreezeGuard implements NestInterceptor {
  async intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType<string>() !== 'graphql' || !CellPlugin.options?.gates) return next.handle();
    const gql = GqlExecutionContext.create(context); const info = gql.getInfo(); if (info.parentType.name !== 'Mutation') return next.handle();
    const ctx = internal_getRequestContext(gql.getContext().req, context); if (isOperator(ctx)) return next.handle();
    if (ctx.apiType === 'shop' && ['logout'].includes(info.fieldName)) return next.handle();
    const storeId = await CellPlugin.options.merchants.storeIdForChannel(ctx.channelId).catch(() => null); if (!storeId) return next.handle();
    const hit = cache.get(storeId); let frozen = hit && Date.now() - hit.at < TTL_MS ? hit.frozen : undefined;
    if (frozen === undefined) { frozen = await CellPlugin.options.gates.for(storeId).isClosed('migration'); cache.set(storeId, { at: Date.now(), frozen }); }
    if (frozen) throw new ForbiddenError();
    return next.handle();
  }
}
/** Tests and the control route clear the cache so a change applies at once. */
export const clearFreezeCache = () => cache.clear();
