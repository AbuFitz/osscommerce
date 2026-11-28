import { toStored } from '../identity/boundary.ts';
import gql from 'graphql-tag';
import { Resolver, Mutation, Args } from '@nestjs/graphql';
import { Inject, Injectable } from '@nestjs/common';
import { Allow, ChannelService, Ctx, Customer, Permission, RequestContext, Transaction, TransactionalConnection, UserInputError } from '@vendure/core';
import { ActivityService } from './activity.ts';

export const customerImportExtensions = gql`
  input ImportedCustomer { emailAddress: String! firstName: String lastName: String phoneNumber: String }
  type ImportProblem { line: Int! message: String! }
  type CustomerImportResult { created: Int! existing: Int! invalid: [ImportProblem!]! }
  extend type Mutation { importCustomers(rows: [ImportedCustomer!]!): CustomerImportResult! }
`;
export const MAX_IMPORT_ROWS = 500;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/; const PHONE = /^[+()\d\s-]{6,24}$/;

/**
 * Brings customers in from another system. They are created in THIS store only.
 * Vendure's own create would merge an email that exists in another store into this one (and overwrite its name), or reveal that it exists there, so customers are written directly instead.
 * An import never records marketing consent: agreement is recorded only from the shopper's own action, whatever a spreadsheet says.
 */
@Injectable()
export class CustomerImportService {
  constructor(@Inject(TransactionalConnection) private conn: TransactionalConnection, @Inject(ChannelService) private channels: ChannelService, @Inject(ActivityService) private activity: ActivityService) {}
  async run(ctx: RequestContext, rows: { emailAddress: string; firstName?: string | null; lastName?: string | null; phoneNumber?: string | null }[]) {
    if (rows.length === 0) throw new UserInputError('There are no customers to import.'); if (rows.length > MAX_IMPORT_ROWS) throw new UserInputError(`Import up to ${MAX_IMPORT_ROWS} customers at a time.`);
    const repo = this.conn.getRepository(ctx, Customer); const invalid: { line: number; message: string }[] = []; const seen = new Set<string>(); const fresh: { emailAddress: string; firstName: string; lastName: string; phoneNumber: string }[] = [];
    rows.forEach((r, i) => {
      const line = i + 1; const email = String(r.emailAddress ?? '').trim().toLowerCase(); const first = String(r.firstName ?? '').trim(); const last = String(r.lastName ?? '').trim(); const phone = String(r.phoneNumber ?? '').trim();
      if (!EMAIL.test(email) || email.length > 200) return void invalid.push({ line, message: 'That email address is not valid.' }); if (first.length > 60 || last.length > 60) return void invalid.push({ line, message: 'Names can be up to 60 characters.' });
      if (phone && !PHONE.test(phone)) return void invalid.push({ line, message: 'That phone number is not valid.' }); if (seen.has(email)) return void invalid.push({ line, message: 'This email is repeated in the file.' });
      seen.add(email); fresh.push({ emailAddress: toStored(ctx, email), firstName: first, lastName: last, phoneNumber: phone });
    });
    const have = new Set<string>(); const emails = fresh.map(f => f.emailAddress);
    for (let i = 0; i < emails.length; i += 200) for (const c of await repo.createQueryBuilder('c').innerJoin('c.channels', 'ch', 'ch.id = :ch', { ch: ctx.channelId }).where('c.emailAddress IN (:...e) AND c.deletedAt IS NULL', { e: emails.slice(i, i + 200) }).getMany()) have.add(c.emailAddress.toLowerCase());
    let created = 0;
    for (const f of fresh) { if (have.has(f.emailAddress)) continue; const c = new Customer({ ...f, title: '' }); await this.channels.assignToCurrentChannel(c, ctx); await repo.save(c); created++; }
    if (created) await this.activity.record(ctx, { action: 'customer.imported', summary: `Imported ${created} customer${created === 1 ? '' : 's'}`, subjectType: 'customer' });
    return { created, existing: fresh.length - created, invalid };
  }
}
@Resolver()
export class CustomerImportResolver {
  constructor(@Inject(CustomerImportService) private s: CustomerImportService) {}
  @Transaction() @Mutation() @Allow(Permission.UpdateCustomer) importCustomers(@Ctx() ctx: RequestContext, @Args() a: { rows: { emailAddress: string; firstName?: string; lastName?: string; phoneNumber?: string }[] }) { return this.s.run(ctx, a.rows); }
}
