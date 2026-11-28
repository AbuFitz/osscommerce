import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { gate } from '@/lib/gate';
import { gateway } from '@/lib/gateway-instance';
import { day } from '@/lib/format';
import { Header } from '@/components/ui';
export const metadata = { title: 'Campaigns' };
const ST = { draft: ['Draft', 'warn'], queued: ['Queued', 'warn'], sending: ['Sending', 'warn'], sent: ['Sent', 'ok'], cancelled: ['Cancelled', ''] } as const;
export default async function Campaigns() {
  await gate('/campaigns'); const list = await gateway().campaigns();
  return (<><Header title="Campaigns" eyebrow="Email to customers who agreed to hear from you"><Link className="btn primary" href="/campaigns/new">New campaign</Link></Header>
    {list.length === 0 ? <div className="w empty"><b style={{ color: 'var(--ink)' }}>No campaigns yet</b><p style={{ margin: '6px 0 0' }}>Write a message, choose who gets it, and send. Only customers who agreed to marketing email at checkout are ever included, and every email carries an unsubscribe link.</p></div>
      : <div className="w" style={{ padding: 10 }}><div className="rows">{list.map(c => (<Link key={c.id} href={`/campaigns/${c.id}`} className="row" style={{ minHeight: 64 }}><span className="t"><b>{c.name}</b><span>{c.subject} · {c.status === 'draft' ? `Created ${day(c.createdAt)}` : `${c.sent.toLocaleString('en-GB')} of ${c.recipients.toLocaleString('en-GB')} sent`}</span></span><span className={`badge ${ST[c.status][1]}`}>{ST[c.status][0]}</span><ChevronRight size={16} aria-hidden /></Link>))}</div></div>}
    <p className="muted" style={{ fontSize: 12.5, marginTop: 14 }}>Consent is checked again for each person just before their email goes out. Someone who unsubscribes is never emailed again.</p></>);
}
