/**
 * Every table in a shared engine's database, and what keeps one merchant out of another's rows. A table that is not listed here fails `schema-audit.pg.test.ts`, so a Vendure upgrade
 * (or one of our own plugins) that adds a table cannot ship without somebody deciding which kind it is.
 *
 *  channel   the row belongs to one merchant's channel: directly (a channel join table or a channel column)
 *  link      the join table that ties a `channel` row to its channel(s). The audit asserts no row is ever tied to two merchants.
 *  child     owned through a foreign key to a `channel` row (order line -> order). Reached only through its parent, which is channel-scoped.
 *  identity  accounts. Shoppers are merchant-scoped by identity scoping (docs/architecture/identity.md); administrators are limited to their channel by role.
 *  platform  global to the engine by design. Closed to every merchant by the tenant guard's allowlist, except the read-only access noted.
 *  cell      our own bookkeeping, keyed by account/store, never exposed through an API.
 *  system    queue and scheduler state: operator-only; job payloads carry their channel (asserted in jobs-and-caches.pg.test.ts).
 */
export type Scope = 'channel' | 'link' | 'child' | 'identity' | 'platform' | 'cell' | 'system';
export const REVIEWED_VENDURE_VERSION = '3.8.2';

const channel = 'channel', link = 'link', child = 'child', identity = 'identity', platform = 'platform', cell = 'cell', system = 'system';
export const CLASSIFICATION: Record<string, { scope: Scope; note?: string }> = {
  // merchant-owned
  asset: { scope: channel }, collection: { scope: channel }, customer: { scope: channel, note: 'email is merchant-scoped (identity scoping)' }, facet: { scope: channel }, facet_value: { scope: channel },
  order: { scope: channel }, payment_method: { scope: channel, note: "the single operator-made 'stripe-connect' method is linked to every merchant by design; it holds no merchant data" }, product: { scope: channel }, product_option: { scope: channel }, product_option_group: { scope: channel }, product_variant: { scope: channel },
  product_variant_price: { scope: channel, note: 'channelId column' }, promotion: { scope: channel }, role: { scope: channel }, shipping_method: { scope: channel }, stock_location: { scope: channel }, api_key: { scope: channel },
  session: { scope: channel, note: 'activeChannelId; a session of another merchant is refused (identity plugin)' }, search_index_item: { scope: channel, note: 'channelId column; search is per channel' },
  oss_activity: { scope: channel }, oss_merchant: { scope: channel, note: 'channelId unique, account unique' }, oss_pageday: { scope: channel }, oss_review: { scope: channel }, oss_segment: { scope: channel },
  oss_staff_token: { scope: channel }, oss_trade: { scope: channel }, oss_visit: { scope: channel, note: 'visitor hash includes the merchant' },
  // channel links
  api_key_channels_channel: { scope: link }, asset_channels_channel: { scope: link }, collection_channels_channel: { scope: link }, customer_channels_channel: { scope: link }, facet_channels_channel: { scope: link },
  facet_value_channels_channel: { scope: link }, order_channels_channel: { scope: link }, payment_method_channels_channel: { scope: link }, product_channels_channel: { scope: link }, product_option_channels_channel: { scope: link },
  product_option_group_channels_channel: { scope: link }, product_variant_channels_channel: { scope: link }, promotion_channels_channel: { scope: link }, role_channels_channel: { scope: link },
  shipping_method_channels_channel: { scope: link }, stock_location_channels_channel: { scope: link },
  // owned through a parent
  address: { scope: child, note: 'of customer' }, history_entry: { scope: child, note: 'of customer or order' }, fulfillment: { scope: child, note: 'of order' }, order_line: { scope: child, note: 'of order' },
  order_line_reference: { scope: child }, order_modification: { scope: child }, payment: { scope: child, note: 'of order' }, refund: { scope: child, note: 'of payment' }, shipping_line: { scope: child }, surcharge: { scope: child },
  stock_movement: { scope: child }, stock_level: { scope: child, note: 'variant x stock location' }, collection_asset: { scope: child }, collection_closure: { scope: child }, collection_product_variants_product_variant: { scope: child },
  order_fulfillments_fulfillment: { scope: child }, order_promotions_promotion: { scope: child }, product_asset: { scope: child }, product_facet_values_facet_value: { scope: child }, product_option_groups_product_option_group: { scope: child },
  product_variant_asset: { scope: child }, product_variant_facet_values_facet_value: { scope: child }, product_variant_options_product_option: { scope: child }, customer_groups_customer_group: { scope: child },
  user_roles_role: { scope: child }, asset_tags_tag: { scope: child },
  api_key_translation: { scope: child }, asset_translation: { scope: child }, collection_translation: { scope: child }, facet_translation: { scope: child }, facet_value_translation: { scope: child },
  payment_method_translation: { scope: child }, product_option_group_translation: { scope: child }, product_option_translation: { scope: child }, product_translation: { scope: child }, product_variant_translation: { scope: child },
  promotion_translation: { scope: child }, shipping_method_translation: { scope: child },
  // accounts
  user: { scope: identity }, administrator: { scope: identity }, authentication_method: { scope: identity },
  // global by design
  channel: { scope: platform, note: 'closed to merchants except their own via activeChannel' }, seller: { scope: platform }, seller_translation: { scope: platform }, zone: { scope: platform }, region: { scope: platform }, region_translation: { scope: platform },
  zone_members_region: { scope: platform }, tax_category: { scope: platform, note: 'merchants read it, never write it' }, tax_rate: { scope: platform }, global_settings: { scope: platform }, settings_store_entry: { scope: platform },
  tag: { scope: platform, note: 'asset tags are global rows; merchants have no tag operations' }, customer_group: { scope: platform, note: 'global in Vendure; not offered to merchants' },
  // ours
  oss_cell_state: { scope: cell }, oss_outbox: { scope: cell, note: 'events carry their own storeId' }, oss_processed_event: { scope: cell, note: 'keyed by (account, event id)' },
  // queue
  job_record: { scope: system }, job_record_buffer: { scope: system }, scheduled_task_record: { scope: system },
};
void identity; void platform; void cell; void system; void child; void link; void channel;
