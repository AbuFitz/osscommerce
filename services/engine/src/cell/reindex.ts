import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { RequestContextService, SearchService, TransactionalConnection } from '@vendure/core';
import express from 'express';
import { z } from 'zod';
import { verify } from './outbox.ts';
import { CellPlugin } from './plugin.ts';

export const REINDEX_PATH = '/control/reindex';
const Body = z.object({ storeId: z.string().min(3).max(100) });

/** Rebuilds the search index for one merchant's channel. The search index is not copied between cells (it is derived data), so a merchant that has just been moved needs this before its storefront search works. */
@Injectable()
export class ReindexService implements OnApplicationBootstrap {
  constructor(@Inject(RequestContextService) private rcs: RequestContextService, @Inject(SearchService) private search: SearchService, @Inject(TransactionalConnection) private conn: TransactionalConnection) {}
  onApplicationBootstrap() { CellPlugin.reindex = (storeId: string) => this.run(storeId); }
  private async run(storeId: string) {
    const row = (await this.conn.rawConnection.query(`select c.token from channel c join oss_merchant m on m."channelId" = c.id::text where m."storeId" = $1`, [storeId]))[0]; if (!row) throw new Error('unknown store');
    const ctx = await this.rcs.create({ apiType: 'admin', channelOrToken: row.token }); await this.search.reindex(ctx);
  }
}
export function reindexMiddleware(o: { secret: string; reindex: (storeId: string) => Promise<void> }) {
  const r = express.Router();
  r.post('/', express.raw({ type: 'application/json', limit: '2kb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!verify(o.secret, raw, String(req.headers['oss-signature'] ?? ''))) { res.status(401).json({ error: 'unauthorized' }); return; }
    let json: unknown; try { json = JSON.parse(raw || '{}'); } catch { res.status(400).json({ error: 'invalid' }); return; } const b = Body.safeParse(json); if (!b.success) { res.status(400).json({ error: 'invalid' }); return; }
    try { await o.reindex(b.data.storeId); res.status(202).json({ ok: true }); } catch { res.status(404).json({ error: 'unknown store' }); }
  });
  return r;
}
