import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import { ForbiddenError, internal_getRequestContext } from '@vendure/core';
import { DEFAULT_CHANNEL_CODE } from '@vendure/common/lib/shared-constants';
import { CellPlugin } from './plugin.ts';

/**
 * On a SHARED cell the default channel is the platform's, not a merchant's: Vendure assigns every product, collection and promotion of every merchant to it, and a Shop API request with no
 * channel token (or with the default token) resolves to it. Without this guard any visitor could list every merchant's catalogue. A shared cell therefore refuses every Shop API request that
 * does not name a merchant's own channel. A dedicated cell has exactly one merchant, whose channel IS the default channel, so it is left alone.
 */
@Injectable()
export class ShopChannelGuard implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType<string>() !== 'graphql' || !CellPlugin.options?.sharedCell) return next.handle();
    const gql = GqlExecutionContext.create(context); const ctx = internal_getRequestContext(gql.getContext().req, context);
    if (ctx.apiType === 'shop' && ctx.channel.code === DEFAULT_CHANNEL_CODE) throw new ForbiddenError();
    return next.handle();
  }
}
