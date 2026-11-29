import express from 'express';
import type Stripe from 'stripe';
import { routeConnectEvent, verifySignature, type WebhookPlatform } from './webhooks.ts';

/** Express middleware mounted before Vendure's body parsing so the raw bytes reach signature verification. ONE endpoint serves every merchant on the cell:
 *  the signature proves the event came from Stripe, and the connected account INSIDE the signed payload selects the merchant. Nothing in the URL, headers or query can.
 *  Responses never echo internal detail: 400 for a bad signature or an unknown account, 200 once handled (Stripe retries anything else). */
export function stripeWebhookMiddleware(o: { stripe: Stripe; secrets: string[]; platform: () => WebhookPlatform }) {
  const route = express.Router();
  route.post('/', express.raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
    let event: Stripe.Event;
    try { event = verifySignature(o.stripe, req.body, String(req.headers['stripe-signature'] ?? ''), o.secrets); }
    catch { res.status(400).json({ error: 'invalid signature' }); return; }
    try {
      const r = await routeConnectEvent(event as any, o.platform());
      res.status(r.status).json({ ok: r.status === 200 });
    } catch { res.status(500).json({ error: 'retry' }); }     // not marked seen on failure paths that throw before commit; Stripe retries
  });
  return route;
}
export const WEBHOOK_PATH = '/webhooks/stripe';
