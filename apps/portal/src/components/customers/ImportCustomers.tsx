'use client';
import { useRef, useState, useTransition } from 'react';
import { AlertTriangle, CheckCircle2, Download, Upload } from 'lucide-react';
import { Dialog, useToast } from '@oss-commerce/ui';
import { importCustomersAction } from '@/app/actions';
import { parseCustomers, type CustomerImportParse } from '@/lib/csv';

/** Bring in a customer list from another shop. Checked first; nothing is added until you press Import. It never records marketing consent. */
export function ImportCustomers() {
  const toast = useToast(); const [open, setOpen] = useState(false); const [res, setRes] = useState<CustomerImportParse | null>(null); const [name, setName] = useState(''); const [pending, start] = useTransition(); const file = useRef<HTMLInputElement>(null);
  const read = async (f?: File) => { if (!f) return; if (f.size > 2_000_000) { toast('That file is over 2 MB. Split it into smaller files.', 'error'); return; } setName(f.name); setRes(parseCustomers(await f.text())); };
  const close = () => { if (!pending) { setOpen(false); setRes(null); setName(''); } };
  const ok = !!res && res.rows.length > 0;
  return (<>
    <button className="btn" type="button" onClick={() => setOpen(true)}><Upload size={15} aria-hidden />Import</button>
    <Dialog open={open} onClose={close} title="Import customers" description="Upload a CSV with an email address for each customer (and optionally first name, last name and phone). People already in your customers are left as they are."
      footer={<><button className="btn" type="button" onClick={close} disabled={pending}>Cancel</button><button className="btn primary" type="button" disabled={!ok || pending} aria-busy={pending} onClick={() => start(async () => { const r = await importCustomersAction(res!.rows); toast(r.message, r.ok ? 'ok' : 'error'); if (r.ok) close(); })}>{pending ? 'Importing…' : ok ? `Import ${res!.rows.length}` : 'Import'}</button></>}>
      <div className="fd"><button type="button" className="drop" onClick={() => file.current?.click()} onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); void read(e.dataTransfer.files[0]); }}><Upload size={20} aria-hidden /><b>{name || 'Choose a CSV file'}</b><span>{name ? 'Choose a different file' : 'or drop it here · up to 500 customers at a time'}</span></button>
        <input ref={file} type="file" accept=".csv,text/csv" hidden onChange={e => { void read(e.target.files?.[0]); e.target.value = ''; }} />
        <a className="link" download="customers-template.csv" href={`data:text/csv;charset=utf-8,${encodeURIComponent('email,first name,last name,phone\npat@example.com,Pat,Lee,+44 7700 900123\n')}`}><Download size={13} aria-hidden /> Download a template</a>
        <p className="note">Imported customers are <b>not</b> signed up to marketing email, whatever the file says. Agreement is recorded only when a customer gives it themselves, so you can email them offers later only if they agree.</p>
        {res && res.missing.length > 0 && <p className="ferr" role="alert"><AlertTriangle size={14} aria-hidden /> This file needs an email column.</p>}
        {res && !res.missing.length && <div className="imp" role="status"><p><CheckCircle2 size={15} aria-hidden /> <b>{res.rows.length}</b> ready to import{res.problems.length > 0 && <>, <b>{res.problems.length}</b> with problems that will be skipped</>}.{res.ignoredConsent && <> Marketing columns in the file are ignored.</>}</p>
          {res.problems.length > 0 && <ul>{res.problems.slice(0, 6).map(p => <li key={p.line}>Line {p.line}: {p.message}</li>)}{res.problems.length > 6 && <li>and {res.problems.length - 6} more</li>}</ul>}</div>}</div>
    </Dialog></>);
}
