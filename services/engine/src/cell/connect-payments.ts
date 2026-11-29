import type { StripePort } from './stripe-port.ts';

/** Always built per request from the merchant of the request's channel (see merchants.ts); never held process-wide. */
export interface PaymentsDeps { stripe: StripePort; account: string; storeId: string }
export class PaymentError extends Error {}

/** Charge creation. Amount and currency are computed on the server from the authoritative order; nothing comes from the client. OneSimpleSite takes no transaction fee, so no application fee is ever set. */
export async function createPaymentIntentForOrder(d: PaymentsDeps, order: { code: string; totalWithTaxMinor: number; currency: string; id: string }) {
  if (order.totalWithTaxMinor < 30) throw new PaymentError('Order total is below the minimum card payment.');
  return d.stripe.createPaymentIntent(d.account, {
    amount: order.totalWithTaxMinor, currency: order.currency.toLowerCase(),
    metadata: { orderCode: order.code, orderId: order.id, storeId: d.storeId }, idempotencyKey: `pi:${order.code}:${order.totalWithTaxMinor}`,   // changes if the basket changes, never duplicates for the same basket
  });
}

/** Reads a PaymentIntent from THIS merchant's account. Stripe does not show an account another account's intent: that is reported as 'not found for this store', not as a server error. Other failures (network, auth) are real errors and propagate. */
async function retrieveOwn(d: PaymentsDeps, id: string) {
  try { return await d.stripe.retrievePaymentIntent(d.account, id); }
  catch (e) { const x = e as { code?: string; statusCode?: number; message?: string }; if (x?.code === 'resource_missing' || x?.statusCode === 404 || /No such payment_?intent/i.test(String(x?.message))) throw new PaymentError('That payment was not found for this store.'); throw e; }
}

/** Called when the shopper returns from checkout. Never trusts the client: re-reads the PaymentIntent from Stripe and checks it matches the order. */
export async function verifyPayment(d: PaymentsDeps, order: { code: string; totalWithTaxMinor: number; currency: string }, paymentIntentId: string) {
  const pi = await retrieveOwn(d, paymentIntentId);
  if (pi.metadata.orderCode !== order.code) throw new PaymentError('Payment does not belong to this order.');
  if (pi.metadata.storeId !== d.storeId) throw new PaymentError('Payment does not belong to this store.');
  if (pi.currency.toLowerCase() !== order.currency.toLowerCase()) throw new PaymentError('Payment currency does not match the order.');
  if (pi.amount !== order.totalWithTaxMinor) throw new PaymentError('Payment amount does not match the order total. Flagged for review.');
  if (pi.application_fee_amount) throw new PaymentError('Payment carries a platform fee that we never set. Flagged for review.');
  if (pi.status === 'succeeded') return { state: 'Settled' as const, transactionId: pi.id };
  if (pi.status === 'processing' || pi.status === 'requires_capture') return { state: 'Authorized' as const, transactionId: pi.id };
  throw new PaymentError(`Payment is ${pi.status}.`);
}

/** Refund. The processor keeps its own fee on a refund; there is no platform fee to return. Idempotent per (payment, amount, refund id). */
export async function refundPayment(d: PaymentsDeps, p: { paymentIntentId: string; orderCode: string; chargeMinor: number; refundMinor: number; refundId: string; reason?: string }) {
  // Whatever called us, the payment must be one this merchant took for this order: re-read it from this merchant's own account and check.
  const pi = await retrieveOwn(d, p.paymentIntentId);
  if (pi.metadata.storeId !== d.storeId || pi.metadata.orderCode !== p.orderCode) throw new PaymentError('That payment does not belong to this order.');
  if (p.refundMinor <= 0 || p.refundMinor > p.chargeMinor) throw new PaymentError('The refund amount is not valid for this payment.');
  const r = await d.stripe.createRefund(d.account, { paymentIntentId: p.paymentIntentId, amount: p.refundMinor, idempotencyKey: `refund:${p.refundId}`, reason: p.reason });
  return { stripeRefundId: r.id, status: r.status };
}
