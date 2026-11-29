import { APP_INTERCEPTOR } from '@nestjs/core';
import { TenantGuard } from './tenant-guard.ts';
import { ShopChannelGuard } from './shop-channel-guard.ts';
import { MerchantFreezeGuard } from './freeze-guard.ts';
import { Bulkhead, bulkheadMiddleware } from './bulkhead.ts';
import { ReindexService, reindexMiddleware, REINDEX_PATH } from './reindex.ts';
import { metricsMiddleware, METRICS_PATH, type MetricsSnapshot } from './metrics-route.ts';
import { LanguageCode, VendurePlugin, PluginCommonModule, Injector, TransactionalConnection, Order, RequestContext, ID } from '@vendure/core';
import { OssOutbox } from './outbox-entity.ts';
import { OutboxService } from './events.ts';
import { OSS_CALCULATORS, deliveryZoneChecker } from './shipping.ts';
import { fixedOrderDiscount, buyXGetYAction } from './discounts.ts';
import { PaymentSessionResolver, shopApiExtensions } from './shop-extension.ts';
import { STOCK_RESOLVERS, stockApiExtensions } from './stock-extension.ts';
import { StaffResolver, StaffService, staffApiExtensions } from './staff.ts';
import { ActivityService, OssActivity } from './activity.ts';
import { OssStaffToken } from './staff-token.ts';
import { DescriptionGuard } from './description-guard.ts';
import { OssSegment, SegmentResolver, SegmentService, segmentApiExtensions } from './segments.ts';
import { OssReview, ReviewAdminResolver, ReviewService, ReviewShopResolver, reviewAdminExtensions, reviewShopExtensions } from './reviews.ts';
import { OssTrade, TradeResolver, TradeService, tradeApiExtensions } from './trade.ts';
import { OssPageDay, OssVisit, VisitorAdminResolver, VisitorService, VisitorShopResolver, visitorAdminExtensions, visitorShopExtensions } from './visitors.ts';
import { CustomerImportResolver, CustomerImportService, customerImportExtensions } from './customer-import.ts';
import { RateLimit } from './rate-limit.ts';
import { PrivacyResolver, PrivacyService, privacyApiExtensions } from './privacy.ts';
import { ManageStaff, ReadActivity } from './merchant-role.ts';
import { print } from 'graphql';
import gql from 'graphql-tag';
import Stripe from 'stripe';
import { connectHandler } from './handler.ts';
import { stripeWebhookMiddleware, WEBHOOK_PATH } from './webhook-route.ts';
import { controlMiddleware, merchantAdminMiddleware, CONTROL_PATH, MERCHANT_PATH } from './control-route.ts';
import type { StripePort } from './stripe-port.ts';
import type { PaymentState, WebhookPlatform } from './webhooks.ts';
import { OssMerchant, type CheckoutGates, type Merchant, type MerchantDirectory } from './merchants.ts';

/** Independent reasons that may close checkout. One source becoming healthy must never
 * erase another source's restriction (for example, a merchant unpausing while Stripe is restricted). */
/** payments: Stripe says charges are off. merchant: the merchant paused. platform: the operator suspended the store. migration: the store is being moved between cells (checkout closed AND the store is read-only). */
export type CheckoutGateSource = 'payments' | 'merchant' | 'platform' | 'migration';
export interface CheckoutGate {
  get(): Promise<{ allowed: boolean; reason?: string }>;
  /** Is this one source currently closing checkout? */
  isClosed(source: CheckoutGateSource): Promise<boolean>;
  set(allowed: boolean, reason?: string, source?: CheckoutGateSource): Promise<void>;
}
export class MemGate implements CheckoutGate {
  private states = new Map<CheckoutGateSource, { allowed: boolean; reason?: string }>();
  constructor(allowed = true, reason?: string) { this.states.set('payments', { allowed, reason }); }
  get allowed() { return [...this.states.values()].every(state => state.allowed); }
  get reason() { return [...this.states.values()].find(state => !state.allowed)?.reason; }
  async get() { return { allowed: this.allowed, reason: this.reason }; }
  async isClosed(source: CheckoutGateSource) { return this.states.get(source)?.allowed === false; }
  async set(allowed: boolean, reason?: string, source: CheckoutGateSource = 'payments') { this.states.set(source, { allowed, reason }); }
}
/** Cell-level settings only. Anything specific to one merchant (connected account, publishable key, store id, checkout state) is NOT here: it is resolved per request/event through `merchants` and `gates`. */
export interface CellPluginOptions { stripe: StripePort; sdk: Stripe; /** Signing secret(s) of the cell's Connect webhook endpoint (platform-level; several only during rotation). */ webhookSecrets: string[];
  merchants: MerchantDirectory; gates: CheckoutGates; /** Writes merchant settings through the signed control route. Absent: the route is not mounted. */ upsertMerchant?: (b: { storeId: string; channelCode: string; account: string | null; publishableKey: string }) => Promise<void>;
  /** True on a shared cell (many merchants, each with its own channel): the default channel is then the platform's and is closed to the Shop API. */ sharedCell?: boolean;
  /** Per-merchant allowances (from the capacity profile) and how to describe this cell's load. Without limits there is no per-merchant protection, which is only acceptable on a dedicated cell. */
  limits?: { maxConcurrent: number; ratePerSecond: number; exemptTokens?: string[] }; metricsSnapshot?: (drain: ReturnType<Bulkhead['drain']>) => Promise<MetricsSnapshot>;
  controlSecret?: string; /** Where emailed staff links point: the merchant portal's address. Without it, invitations are refused. */ portalUrl?: string;
  outbox?: { cellId: string; secret: string; url: string; post(url: string, init: { body: string; headers: Record<string, string> }): Promise<{ status: number }>; intervalMs?: number; onAlert?: (m: string) => void } }

/** Registers the Connect payment handler and mounts the signed webhook route. Order lookups go through Vendure's own connection. */
@VendurePlugin({
  imports: [PluginCommonModule],
  entities: [OssMerchant, OssOutbox, OssActivity, OssStaffToken, OssSegment, OssReview, OssTrade, OssVisit, OssPageDay],
  providers: [ReindexService, OutboxService, ActivityService, StaffService, PrivacyService, DescriptionGuard, SegmentService, ReviewService, TradeService, VisitorService, CustomerImportService, { provide: APP_INTERCEPTOR, useClass: TenantGuard }, { provide: APP_INTERCEPTOR, useClass: ShopChannelGuard }, { provide: APP_INTERCEPTOR, useClass: MerchantFreezeGuard }, { provide: APP_INTERCEPTOR, useClass: RateLimit }],
  shopApiExtensions: { schema: gql`${print(shopApiExtensions)}\n${print(reviewShopExtensions)}\n${print(visitorShopExtensions)}`, resolvers: [PaymentSessionResolver, ReviewShopResolver, VisitorShopResolver] },
  adminApiExtensions: { schema: gql`${print(stockApiExtensions)}\n${print(staffApiExtensions)}\n${print(privacyApiExtensions)}\n${print(segmentApiExtensions)}\n${print(reviewAdminExtensions)}\n${print(tradeApiExtensions)}\n${print(visitorAdminExtensions)}\n${print(customerImportExtensions)}`, resolvers: [...STOCK_RESOLVERS, StaffResolver, PrivacyResolver, SegmentResolver, ReviewAdminResolver, TradeResolver, VisitorAdminResolver, CustomerImportResolver] },
  configuration: (config) => {
    const o = CellPlugin.options;
    config.paymentOptions.paymentMethodHandlers.push(connectHandler({ stripe: o.stripe, merchants: o.merchants }));
    config.apiOptions.middleware = [...(config.apiOptions.middleware ?? []), { route: WEBHOOK_PATH, beforeListen: true, handler: stripeWebhookMiddleware({ stripe: o.sdk, secrets: o.webhookSecrets, platform: () => CellPlugin.webhooks }) },
      ...(o.controlSecret ? [{ route: CONTROL_PATH, beforeListen: true, handler: controlMiddleware({ secret: o.controlSecret, gates: o.gates, merchants: o.merchants }) }] : []),
      ...(o.limits ? [{ route: '/shop-api', beforeListen: true, handler: bulkheadMiddleware(CellPlugin.bulkhead!, { exemptTokens: o.limits.exemptTokens }) }, { route: '/admin-api', beforeListen: true, handler: bulkheadMiddleware(CellPlugin.bulkhead!, { exemptTokens: o.limits.exemptTokens }) }] : []),
      ...(o.controlSecret && o.metricsSnapshot ? [{ route: METRICS_PATH, beforeListen: true, handler: metricsMiddleware({ secret: o.controlSecret, snapshot: () => o.metricsSnapshot!(CellPlugin.bulkhead!.drain()) }) }] : []),
      ...(o.controlSecret ? [{ route: REINDEX_PATH, beforeListen: true, handler: reindexMiddleware({ secret: o.controlSecret, reindex: s => CellPlugin.reindex!(s) }) }] : []),
      ...(o.controlSecret && o.upsertMerchant ? [{ route: MERCHANT_PATH, beforeListen: true, handler: merchantAdminMiddleware({ secret: o.controlSecret, upsert: o.upsertMerchant }) }] : [])];
    config.authOptions.customPermissions = [...(config.authOptions.customPermissions ?? []), ManageStaff, ReadActivity];
    config.shippingOptions.shippingCalculators = [...(config.shippingOptions.shippingCalculators ?? []), ...OSS_CALCULATORS];
    config.shippingOptions.shippingEligibilityCheckers = [...(config.shippingOptions.shippingEligibilityCheckers ?? []), deliveryZoneChecker];
    config.promotionOptions.promotionActions = [...(config.promotionOptions.promotionActions ?? []), fixedOrderDiscount, buyXGetYAction];
    config.customFields.ProductVariant = [...(config.customFields.ProductVariant ?? []), { name: 'weightGrams', type: 'int', defaultValue: 0, public: true, label: [{ languageCode: 'en' as any, value: 'Weight (grams)' }] }];
    config.customFields.Order = [...(config.customFields.Order ?? []),
      { name: 'ossPaymentState', type: 'string', defaultValue: 'pending', public: false, internal: true },
      // Whether the shopper ticked "email me about offers" at checkout. Set by the storefront with setOrderCustomFields and read when the order is paid, so consent is recorded from the shopper's own action. Never pre-ticked.
      { name: 'marketingConsent', type: 'boolean', nullable: true, public: true, label: [{ languageCode: LanguageCode.en, value: 'Agreed to marketing email' }] },
      { name: 'ossPaymentDetail', type: 'string', nullable: true, public: false, internal: true },
      { name: 'ossReview', type: 'string', nullable: true, public: false, internal: true }];
    return config;
  },
})
export class CellPlugin {
  static options: CellPluginOptions;
  static webhooks: WebhookPlatform; static bulkhead?: Bulkhead; static reindex?: (storeId: string) => Promise<void>;
  static init(o: CellPluginOptions, webhooks: WebhookPlatform) { CellPlugin.options = o; CellPlugin.webhooks = webhooks; CellPlugin.bulkhead = o.limits ? new Bulkhead(o.limits) : undefined; return CellPlugin; }
}

/** Webhook adapters backed by Vendure's database, built per merchant. Every order lookup and write is scoped to the merchant's channel, so an event for one merchant can never read or change another merchant's order,
 *  even if it names that order's code. The processed-events table is the cell's own and is keyed by (connected account, event id). */
export function vendureWebhookPlatform(p: { merchants: MerchantDirectory; conn: () => TransactionalConnection; markIfNew: WebhookPlatform['seen']['markIfNew']; gates: CheckoutGates; ctx: () => RequestContext }): WebhookPlatform {
  return {
    merchants: p.merchants, seen: { markIfNew: p.markIfNew },
    depsFor(m: Merchant) {
      const scoped = (code: string) => p.conn().getRepository(p.ctx(), Order).createQueryBuilder('o').innerJoin('o.channels', 'ch', 'ch.id = :ch', { ch: m.channelId }).where('o.code = :code', { code }).getOne();
      const gate = p.gates.for(m.storeId);
      return {
        checkout: { restrict: r => gate.set(false, r, 'payments'), allow: () => gate.set(true, undefined, 'payments') },
        orders: {
          async byOrderCode(code) { const o = await scoped(code); if (!o) return null; return { code: o.code, totalWithTaxMinor: o.totalWithTax, currency: o.currencyCode, paymentState: ((o.customFields as any)?.ossPaymentState ?? 'pending') as PaymentState }; },
          async setPaymentState(code, state, detail) { const o = await scoped(code); if (o) await p.conn().getRepository(p.ctx(), Order).update(o.id, { customFields: { ossPaymentState: state, ossPaymentDetail: detail } } as any); },
          async flagForReview(code, reason) { const o = await scoped(code); if (o) await p.conn().getRepository(p.ctx(), Order).update(o.id, { customFields: { ossReview: reason } } as any); },
        },
      };
    },
  };
}
export type { ID, Injector };
