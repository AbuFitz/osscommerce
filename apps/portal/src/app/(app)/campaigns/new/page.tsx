import { gate } from '@/lib/gate';
import { gateway } from '@/lib/gateway-instance';
import { Header } from '@/components/ui';
import { CampaignEditor } from '@/components/campaigns/CampaignEditor';
export const metadata = { title: 'New campaign' };
export default async function NewCampaign() { await gate('/campaigns'); const g = gateway(); const [saved, store] = await Promise.all([g.customerSegments().catch(() => []), g.store()]); return (<><Header title="New campaign" back={{ href: '/campaigns', label: 'Campaigns' }} /><CampaignEditor saved={saved} shopName={store.name} /></>); }
