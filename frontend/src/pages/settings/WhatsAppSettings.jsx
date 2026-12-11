import '../../styles/settingsPresentation.css';
import { PageHeaderTitle } from '../../components/ui/PageHeader';
import React, { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { ResponsiveFormGrid } from '../../components/ui/PortalPrimitives';
import AppInput from '../../components/ui/AppInput';
import AppSelect from '../../components/ui/AppSelect';
import AppButton from '../../components/ui/AppButton';
import { CRMFormActions } from '../../components/ui/CRMForm';
import { PHONE_VALIDATION_ERROR, isValidIndianMobileNumber, normalizeIndianMobileNumber } from '../../utils/phone';
import { getPortalUserName } from '../../utils/portalAuth';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

const empty = {
  apiBaseUrl: '',
  phoneNumber: '',
  instanceId: '',
  accessToken: '',
  accessTokenMasked: '',
  hasAccessToken: false,
  active: false,
  testNumber: '',
  providerType: 'custom'
};

const normalizeLoadedForm = (data = {}) => ({
  ...empty,
  apiBaseUrl: String(data.apiBaseUrl || '').trim(),
  phoneNumber: normalizeIndianMobileNumber(data.phoneNumber || ''),
  instanceId: String(data.instanceId || '').trim(),
  accessToken: '',
  accessTokenMasked: String(data.accessTokenMasked || '').trim(),
  hasAccessToken: Boolean(data.hasAccessToken || String(data.accessTokenMasked || '').trim()),
  active: Boolean(data.active),
  testNumber: normalizeIndianMobileNumber(data.testNumber || ''),
  providerType: String(
    data.providerType
    || (String(data.apiBaseUrl || '').trim() ? 'deropo' : 'custom')
  ).trim() || 'custom'
});

const getWhatsAppDiagnostic = (form = {}) => {
  const providerType = String(form.providerType || 'custom').trim().toLowerCase();
  const baseUrl = String(form.apiBaseUrl || '').trim();
  const instanceId = String(form.instanceId || '').trim();
  const accessToken = String(form.accessToken || '').trim();
  const phoneNumber = String(form.phoneNumber || '').trim();
  const active = Boolean(form.active);
  const hasSavedToken = Boolean(form.hasAccessToken || String(form.accessTokenMasked || '').trim());
  const missing = [];

  if (!baseUrl) missing.push('API Base URL');
  if (providerType !== 'deropo' && !instanceId) missing.push('Instance ID');
  if (!accessToken && !hasSavedToken) missing.push('Access Token');
  if (providerType === 'deropo' && !phoneNumber) missing.push('Phone Number');

  if (!active) {
    return {
      tone: 'warning',
      text: 'WhatsApp API is turned off.',
      missing
    };
  }

  if (missing.length > 0) {
    return {
      tone: 'danger',
      text: `Missing: ${missing.join(', ')}.`,
      missing
    };
  }

  return {
    tone: 'success',
    text: `WhatsApp API looks ready for ${providerType === 'deropo' ? 'Deropo' : 'custom'} sends.`,
    missing
  };
};

export default function WhatsAppSettings() {
  const [form, setForm] = useState(empty);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const diagnostic = useMemo(() => getWhatsAppDiagnostic(form), [form]);

  const load = async () => {
    try {
      const res = await axios.get(`${API_BASE_URL}/api/settings/whatsapp`);
      setForm(normalizeLoadedForm(res.data || {}));
    } catch (error) {
      setStatus('Could not load WhatsApp settings.');
    }
  };

  useEffect(() => { load(); }, []);

  const save = async (event) => {
    event.preventDefault();
    if (form.phoneNumber && !isValidIndianMobileNumber(form.phoneNumber)) {
      setStatus(PHONE_VALIDATION_ERROR);
      return;
    }
    try {
      setBusy(true);
      setStatus('Saving...');
      const res = await axios.post(`${API_BASE_URL}/api/settings/whatsapp`, form);
      setForm(normalizeLoadedForm(res.data?.settings || form));
      setStatus('WhatsApp settings saved.');
    } catch (error) {
      setStatus(error?.response?.data?.error || 'Save failed.');
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    try {
      setBusy(true);
      setStatus('Testing connection...');
      await axios.post(`${API_BASE_URL}/api/settings/whatsapp/test`, {
        testNumber: form.testNumber,
        sentByUser: getPortalUserName() || 'Admin'
      });
      setStatus('WhatsApp connection test succeeded.');
    } catch (error) {
      setStatus(error?.response?.data?.error || 'Test send failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="integration-settings" style={{ display: 'grid', gap: '10px' }}>
      <PageHeaderTitle title="WhatsApp API Settings" />
      <form className="crm-inline-form crm-form-surface" onSubmit={save} style={{ border: '1px solid var(--color-border)', background: 'var(--surface-card)', borderRadius: '12px', padding: '12px', display: 'grid', gap: '10px' }}>
        <ResponsiveFormGrid className="integration-grid">
          <AppInput label="API Base URL" value={form.apiBaseUrl} autoComplete="off" onChange={(e) => setForm((p) => ({ ...p, apiBaseUrl: e.target.value }))} />
          <AppInput label="Phone Number" value={form.phoneNumber} autoComplete="off" inputMode="numeric" onChange={(e) => setForm((p) => ({ ...p, phoneNumber: normalizeIndianMobileNumber(e.target.value) }))} />
          <AppInput label="Instance ID" value={form.instanceId} autoComplete="off" onChange={(e) => setForm((p) => ({ ...p, instanceId: e.target.value }))} />
          <AppInput
            label="Access Token"
            type="password"
            value={form.accessToken}
            autoComplete="off"
            placeholder={form.accessTokenMasked ? 'Leave blank to keep the saved token' : 'Enter access token'}
            onChange={(e) => setForm((p) => ({ ...p, accessToken: e.target.value }))}
            helper={form.accessTokenMasked ? 'A token is saved.' : undefined}
          />
          <AppSelect label="Provider Type" value={form.providerType} onChange={(e) => setForm((p) => ({ ...p, providerType: e.target.value }))}><option value="deropo">Deropo</option><option value="custom">Custom</option><option value="meta">Meta Graph</option></AppSelect>
          <AppInput label="Test Number" value={form.testNumber} autoComplete="off" onChange={(e) => setForm((p) => ({ ...p, testNumber: e.target.value }))} />
        </ResponsiveFormGrid>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '12px' }}><input type="checkbox" checked={form.active} onChange={(e) => setForm((p) => ({ ...p, active: e.target.checked }))} /> Active</label>
        <p style={{
          margin: 0,
          padding: '10px 12px',
          borderRadius: '10px',
          border: `1px solid ${diagnostic.tone === 'success' ? 'rgba(22,163,74,0.18)' : diagnostic.tone === 'danger' ? 'rgba(220,38,38,0.22)' : 'rgba(245,158,11,0.22)'}`,
          background: diagnostic.tone === 'success' ? 'rgba(240,253,244,0.95)' : diagnostic.tone === 'danger' ? 'rgba(254,242,242,0.96)' : 'rgba(255,251,235,0.96)',
          color: diagnostic.tone === 'success' ? '#166534' : diagnostic.tone === 'danger' ? '#b91c1c' : '#92400e',
          fontSize: '12px',
          fontWeight: 700,
          lineHeight: 1.45
        }}>
          {diagnostic.text}
        </p>

        <CRMFormActions className="portal-page-actions" style={{ justifyContent: 'flex-start' }}>
          <AppButton data-modal-primary="true" type="submit" disabled={busy} variant="primary" style={{ minHeight: 'var(--portal-touch-target, 44px)' }}>Save Settings</AppButton>
          <AppButton type="button" onClick={sendTest} disabled={busy} variant="outline" style={{ minHeight: 'var(--portal-touch-target, 44px)' }}>Test Connection</AppButton>
        </CRMFormActions>
        {status ? <p role="status" style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)', fontWeight: 700 }}>{status}</p> : null}
      </form>
    </section>
  );
}
