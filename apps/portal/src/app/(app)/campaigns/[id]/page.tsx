import { notFound } from 'next/navigation';
import { gate } from '@/lib/gate';
import { gateway } from '@/lib/gateway-instance';
import { Header } from '@/components/ui';
import { CampaignEditor } from '@/components/campaigns/CampaignEditor';
export const metadata = { title: 'Campaign' };
export default async function CampaignPage({ params }: { params: Promise<{ id: string }> }) {
  await gate('/campaigns'); const { id } = await params; const g = gateway(); const [c, saved, store] = await Promise.all([g.campaign(id), g.customerSegments().catch(() => []), g.store()]); if (!c) notFound();
  return (<><Header title={c.name} back={{ href: '/campaigns', label: 'Campaigns' }} /><CampaignEditor campaign={c} saved={saved} shopName={store.name} /></>);
}
