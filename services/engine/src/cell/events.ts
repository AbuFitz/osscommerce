import { DEFAULT_CHANNEL_CODE } from '@vendure/common/lib/shared-constants';
import { Injectable, Inject, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { toPlainFor } from '../identity/boundary.ts';
import { EventBus, OrderStateTransitionEvent, TransactionalConnection, Order, RequestContext } from '@vendure/core';
import { fromOrderState, flush, type DispatcherDeps } from './outbox.ts';
import { TypeOrmOutbox } from './outbox-entity.ts';
import { CellPlugin } from './plugin.ts';

/** Records buyer/merchant-relevant order transitions to the outbox, delivers them, and sweeps for any transition whose event was lost
 *  (a crash between the order commit and the subscriber). The sweep makes delivery at-least-once without needing a distributed transaction. */
/** The channel that identifies an order's merchant: its own channel on a shared cell, or the default channel on a dedicated cell (which has no other). On a shared cell the default channel has no merchant, so nothing is attributed to it. */
const merchantChannel = <T extends { code: string }>(channels: T[] | undefined) => channels?.find(c => c.code !== DEFAULT_CHANNEL_CODE) ?? channels?.[0];

@Injectable()
export class OutboxService implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout; private store!: TypeOrmOutbox;
  constructor(@Inject(EventBus) private bus: EventBus, @Inject(TransactionalConnection) private conn: TransactionalConnection) {}
  onApplicationBootstrap() {
    this.store = new TypeOrmOutbox(this.conn, () => RequestContext.empty());
    this.bus.ofType(OrderStateTransitionEvent).subscribe(e => { void this.record(e.order.id, e.toState); });
    const o = CellPlugin.options.outbox; if (!o) return;
    this.timer = setInterval(() => { void this.tick(o).catch(() => {}); }, o.intervalMs ?? 5000); this.timer.unref();
  }
  onApplicationShutdown() { if (this.timer) clearInterval(this.timer); }

  async record(orderId: string | number, toState: string) {
    const order = await this.conn.rawConnection.getRepository(Order).findOne({ where: { id: orderId as any }, relations: ['customer', 'channels', 'lines', 'lines.productVariant', 'surcharges', 'fulfillments'] }); if (!order) return;
    // The customer row holds the merchant-scoped identity; what leaves the engine (email, webhook, consent ledger) must hold the plain address.
    const channel = merchantChannel(order.channels); const code = channel?.code; if (order.customer && code) order.customer.emailAddress = toPlainFor(code, order.customer.emailAddress) ?? '';
    // The merchant is the one that owns the order's channel, whatever job or request triggered this: a background sweep over a whole cell attributes every event to its own merchant.
    const merchant = channel ? await CellPlugin.options.merchants.forChannelOrNull(channel.id) : null; if (!merchant) return;
    const ev = fromOrderState(merchant.storeId, order, toState, '1');
    if (ev) await this.store.add(ev);
  }
  /** Re-derive events for settled/shipped/cancelled orders that have none. Idempotent: the id is deterministic. */
  async sweep(sinceDays = 7) {
    const since = new Date(Date.now() - sinceDays * 86400_000);
    const orders = await this.conn.rawConnection.getRepository(Order).createQueryBuilder('o').leftJoinAndSelect('o.channels', 'chn').where('o.state IN (:...s) AND o.updatedAt > :since', { s: ['PaymentSettled', 'Shipped', 'Cancelled'], since }).getMany();
    let added = 0; for (const o of orders) { const ch = merchantChannel(o.channels); const merchant = ch ? await CellPlugin.options.merchants.forChannelOrNull(ch.id) : null; if (!merchant) continue; const before = await this.store.has(`${merchant.storeId}:${o.code}:${o.state}:1`); if (!before) { await this.record(o.id, o.state); added++; } } return added;
  }
  tick(o: NonNullable<typeof CellPlugin.options.outbox>) { const d: DispatcherDeps = { store: this.store, cellId: o.cellId, secret: o.secret, url: o.url, post: o.post, onAlert: o.onAlert }; return flush(d); }
  get outbox() { return this.store; }
}
