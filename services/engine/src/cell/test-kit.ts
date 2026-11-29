import { MemGate } from './plugin.ts';
import { MemGates, soleMerchant } from './merchants.ts';
import type { WebhookPlatform } from './webhooks.ts';

/** Test helpers for a dedicated-style cell: one merchant for every channel, in-memory checkout gates. Multi-merchant behaviour is tested with fixedMerchants/DbMerchants (see merchants.pg.test.ts). */
export const solo = (gate?: MemGate) => ({ webhookSecrets: ['whsec_x'], merchants: soleMerchant({ storeId: 'store_a', account: 'acct_1', publishableKey: 'pk_test_x' }), gates: new MemGates(() => gate ?? new MemGate()) });
export const platformOf = (deps: any): WebhookPlatform => ({ merchants: soleMerchant({ storeId: 'store_a', account: 'acct_1', publishableKey: 'pk_test_x' }), seen: deps.seen, depsFor: () => ({ orders: deps.orders, checkout: deps.checkout }) });
