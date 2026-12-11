import '../../styles/settingsPresentation.css';
import { PageHeaderTitle } from '../../components/ui/PageHeader';
import { ResponsiveFormGrid } from '../../components/ui/PortalPrimitives';
import React, { useEffect, useState } from 'react';
import axios from 'axios';
import AppInput from '../../components/ui/AppInput';
import AppSelect from '../../components/ui/AppSelect';
import AppButton from '../../components/ui/AppButton';
import { CRMFormActions } from '../../components/ui/CRMForm';
import { getPortalUserName } from '../../utils/portalAuth';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

const empty = {
  mailProvider: 'SMTP',
  smtpHost: '',
  smtpPort: 587,
  smtpSecure: false,
  smtpUsername: '',
  smtpPassword: '',
  fromEmail: '',
  fromName: '',
  replyToEmail: '',
  active: false,
  testEmailAddress: ''
};

export default function EmailSettings() {
  const [form, setForm] = useState(empty);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  const normalizeLoadedForm = (data = {}) => ({
    ...empty,
    ...data,
    smtpPassword: '',
    active: Boolean(
      data.active ?? data.emailApiActive ?? String(data.smtpActive || '').trim().toLowerCase() === 'yes'
    )
  });

  const load = async () => {
    try {
      const res = await axios.get(`${API_BASE_URL}/api/settings/email`);
      setForm(normalizeLoadedForm(res.data || {}));
    } catch (error) {
      setStatus('Could not load email settings.');
    }
  };

  useEffect(() => { load(); }, []);

  const save = async (event) => {
    event.preventDefault();
    try {
      setBusy(true);
      setStatus('Saving...');
      const res = await axios.post(`${API_BASE_URL}/api/settings/email`, form);
      setForm(normalizeLoadedForm(res.data?.settings || form));
      setStatus('Email settings saved.');
    } catch (error) {
      setStatus(error?.response?.data?.error || 'Save failed.');
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    try {
      setBusy(true);
      setStatus('Sending test email...');
      await axios.post(`${API_BASE_URL}/api/settings/email/test`, {
        testEmailAddress: form.testEmailAddress,
        sentByUser: getPortalUserName() || 'Admin'
      });
      setStatus('Test email sent.');
    } catch (error) {
      setStatus(error?.response?.data?.error || 'Test failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="integration-settings" style={{ display: 'grid', gap: '10px' }}>
      <PageHeaderTitle title="Email API / SMTP Settings" />
      <form className="crm-inline-form crm-form-surface" onSubmit={save} style={{ border: '1px solid var(--color-border)', background: 'var(--surface-card)', borderRadius: '14px', padding: '12px', display: 'grid', gap: '8px' }}>
        <ResponsiveFormGrid className="integration-grid">
          <AppSelect label="Mail Provider" value={form.mailProvider} onChange={(e) => setForm((p) => ({ ...p, mailProvider: e.target.value }))}><option>SMTP</option><option>Gmail SMTP</option><option>Custom API</option></AppSelect>
          <AppInput label="SMTP Host" value={form.smtpHost} onChange={(e) => setForm((p) => ({ ...p, smtpHost: e.target.value }))} />
          <AppInput label="SMTP Port" value={form.smtpPort} onChange={(e) => setForm((p) => ({ ...p, smtpPort: Number(e.target.value || 0) }))} />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 700, marginTop: '22px' }}><input type="checkbox" checked={form.smtpSecure} onChange={(e) => setForm((p) => ({ ...p, smtpSecure: e.target.checked }))} /> SMTP Secure</label>
          <AppInput label="SMTP Username" value={form.smtpUsername} autoComplete="off" onChange={(e) => setForm((p) => ({ ...p, smtpUsername: e.target.value }))} />
          <AppInput label="SMTP Password" type="password" value={form.smtpPassword} autoComplete="off" placeholder="Leave blank to keep existing password" onChange={(e) => setForm((p) => ({ ...p, smtpPassword: e.target.value }))} />
          <AppInput label="From Email" value={form.fromEmail} autoComplete="off" onChange={(e) => setForm((p) => ({ ...p, fromEmail: e.target.value }))} />
          <AppInput label="From Name" value={form.fromName} autoComplete="off" onChange={(e) => setForm((p) => ({ ...p, fromName: e.target.value }))} />
          <AppInput label="Reply-To Email" value={form.replyToEmail} autoComplete="off" onChange={(e) => setForm((p) => ({ ...p, replyToEmail: e.target.value }))} />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 700, marginTop: '22px' }}><input type="checkbox" checked={form.active} onChange={(e) => setForm((p) => ({ ...p, active: e.target.checked }))} /> Active</label>
          <AppInput label="Test Email Address" value={form.testEmailAddress} autoComplete="off" onChange={(e) => setForm((p) => ({ ...p, testEmailAddress: e.target.value }))} />
        </ResponsiveFormGrid>
        <CRMFormActions className="portal-page-actions" style={{ justifyContent: 'flex-start' }}>
          <AppButton data-modal-primary="true" type="submit" disabled={busy} variant="primary" style={{ minHeight: 'var(--portal-touch-target, 44px)' }}>Save</AppButton>
          <AppButton type="button" onClick={sendTest} disabled={busy} variant="outline" style={{ minHeight: 'var(--portal-touch-target, 44px)' }}>Send Test Email</AppButton>
        </CRMFormActions>
        {status ? <p role="status" style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)', fontWeight: 700 }}>{status}</p> : null}
      </form>
    </section>
  );
}
