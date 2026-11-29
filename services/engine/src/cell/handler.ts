import { PaymentMethodHandler, LanguageCode } from '@vendure/core';
import { createPaymentIntentForOrder, verifyPayment, refundPayment, PaymentError } from './connect-payments.ts';
import type { MerchantDirectory } from './merchants.ts';
import type { StripePort } from './stripe-port.ts';

/** Vendure payment method handler for Stripe Connect direct charges. One handler serves every merchant on the cell: the merchant (connected account, store) is resolved on every call
 *  from the request's channel, so a payment or refund can only ever touch the account of the merchant whose channel the request is for.
 *  Shopper flow: shop API calls addPaymentToOrder with metadata.paymentIntentId after Stripe confirms on the client. We never trust that:
 *  verifyPayment re-reads the intent from the merchant's account and checks order, store, amount, currency and that no platform fee is attached. */
export function connectHandler(d: { stripe: StripePort; merchants: MerchantDirectory }) {
  return new PaymentMethodHandler({
    code: 'stripe-connect', description: [{ languageCode: LanguageCode.en, value: 'Card payments (Stripe Connect)' }], args: {},
    async createPayment(ctx, order, amount, _args, metadata) {
      try {
        const m = await d.merchants.forChannel(ctx.channelId);
        const intentId = String((metadata as any)?.paymentIntentId ?? '');
        if (!intentId) throw new PaymentError('Missing payment reference.');
        const v = await verifyPayment({ stripe: d.stripe, account: m.account, storeId: m.storeId }, { code: order.code, totalWithTaxMinor: order.totalWithTax, currency: order.currencyCode }, intentId);
        if (amount !== order.totalWithTax) throw new PaymentError('Payment amount does not match the order total.');
        return { amount, state: v.state, transactionId: v.transactionId, metadata: { paymentIntentId: intentId } };
      } catch (e) {
        if (e instanceof PaymentError) return { amount, state: 'Declined' as const, errorMessage: e.message };
        throw e;
      }
    },
    settlePayment: async () => ({ success: true }),
    async createRefund(ctx, input, amount, order, payment) {
      try {
        const m = await d.merchants.forChannel(ctx.channelId);
        const r = await refundPayment({ stripe: d.stripe, account: m.account, storeId: m.storeId }, { paymentIntentId: payment.transactionId, orderCode: order.code, chargeMinor: payment.amount, refundMinor: amount, refundId: `${order.code}:${payment.id}:${input.reason ?? ''}:${amount}` });
        return { state: r.status === 'succeeded' || r.status === 'pending' ? 'Settled' as const : 'Failed' as const, transactionId: r.stripeRefundId };
      } catch (e) {
        if (e instanceof PaymentError) return { state: 'Failed' as const, transactionId: payment.transactionId, metadata: { errorMessage: e.message } };
        throw e;
      }
    },
  });
}

export { createPaymentIntentForOrder };
