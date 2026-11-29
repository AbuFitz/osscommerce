import pg from 'pg';
import type { Cell, MerchantMover, MoveReport } from '../../../../packages/cells/src/index.ts';
import { copyMerchant, discardMerchant, verifyMerchant } from './mover.ts';

/** The orchestrator's data mover, over two cells' databases. `urlFor` resolves a cell to its (direct, non-pooled) connection string from the platform vault; it never comes from the control-plane database. */
export class SqlMerchantMover implements MerchantMover {
  constructor(private o: { urlFor: (c: Cell) => string; channelCodeFor: (storeId: string) => string }) {}
  private async with<T>(cells: Cell[], f: (clients: pg.Client[]) => Promise<T>): Promise<T> { const cs = cells.map(c => new pg.Client({ connectionString: this.o.urlFor(c) })); await Promise.all(cs.map(c => c.connect())); try { return await f(cs); } finally { await Promise.all(cs.map(c => c.end())); } }
  async copy(from: Cell, to: Cell, storeId: string) { await this.with([from, to], async ([a, b]) => { await copyMerchant(a, b, this.o.channelCodeFor(storeId)); }); }
  async verify(from: Cell, to: Cell, storeId: string): Promise<MoveReport> { return this.with([from, to], ([a, b]) => verifyMerchant(a, b, this.o.channelCodeFor(storeId))); }
  async discard(cell: Cell, storeId: string) { await this.with([cell], async ([a]) => { await discardMerchant(a, this.o.channelCodeFor(storeId)); }); }
}
