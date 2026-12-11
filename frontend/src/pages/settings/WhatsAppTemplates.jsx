import '../../styles/settingsPresentation.css';
import { PageHeaderTitle } from '../../components/ui/PageHeader';
import { TableViewport } from '../../components/ui/PortalPrimitives';
import React, { useEffect, useState } from 'react';
import axios from 'axios';
import useColumnResize from '../../components/table/useColumnResize';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

const emptyForm = {
  templateName: '',
  templateType: '',
  sendToType: 'Customer',
  messageBody: '',
  attachmentOption: 'None',
  isActive: true,
  officialTemplateName: ''
};

export default function WhatsAppTemplates() {
  const [rows, setRows] = useState([]);
  const [form, setForm] = useState(emptyForm);
  const [editingId, setEditingId] = useState('');
  const [status, setStatus] = useState('');
  const {
    getColumnWidth,
    startResize,
    resetColumns
  } = useColumnResize({
    storageKey: 'whatsapp_templates_table_widths',
    columns: ['name', 'type', 'sendTo', 'attachment', 'status', 'actions'],
    defaultColumnWidths: {
      name: 210,
      type: 220,
      sendTo: 110,
      attachment: 170,
      status: 90,
      actions: 120
    },
    columnBounds: {
      name: { min: 150, max: 260 },
      type: { min: 140, max: 240 },
      sendTo: { min: 110, max: 160 },
      attachment: { min: 120, max: 220 },
      status: { min: 90, max: 140 },
      actions: { min: 100, max: 160 }
    },
    minWidth: 90,
    enabled: true
  });
  const tableKeys = ['name', 'type', 'sendTo', 'attachment', 'status', 'actions'];
  const tableMinWidth = tableKeys.reduce((sum, key) => sum + (getColumnWidth(key) || 90), 0);
  const tableStyle = { width: '100%', borderCollapse: 'collapse', minWidth: `${tableMinWidth}px`, tableLayout: 'fixed' };
  const headStyle = (key, align = 'left') => ({ textAlign: align, padding: '10px', fontSize: '12px', position: 'relative', width: `${getColumnWidth(key)}px`, minWidth: `${getColumnWidth(key)}px`, maxWidth: `${getColumnWidth(key)}px` });
  const cellStyle = (key, align = 'left') => ({
    padding: key === 'actions' ? '8px 8px' : '10px',
    borderTop: '1px solid #f1f5f9',
    position: 'relative',
    width: `${getColumnWidth(key)}px`,
    minWidth: `${getColumnWidth(key)}px`,
    maxWidth: `${getColumnWidth(key)}px`,
    textAlign: align,
    verticalAlign: 'middle',
    overflowWrap: 'anywhere'
  });
  const actionButtonStyle = {
    minHeight: '28px',
    padding: '0 8px',
    borderRadius: '8px',
    border: '1px solid var(--border-soft)',
    background: 'var(--surface-card)',
    color: 'var(--text-secondary)',
    fontSize: '11px',
    fontWeight: 700,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    lineHeight: 1
  };

  const load = async () => {
    try {
      const res = await axios.get(`${API_BASE_URL}/api/whatsapp/templates`);
      setRows(Array.isArray(res.data) ? res.data : []);
    } catch (error) {
      setStatus('Could not load templates.');
    }
  };

  useEffect(() => { load(); }, []);

  const save = async (event) => {
    event.preventDefault();
    try {
      if (editingId) {
        await axios.put(`${API_BASE_URL}/api/whatsapp/templates/${editingId}`, form);
      } else {
        await axios.post(`${API_BASE_URL}/api/whatsapp/templates`, form);
      }
      setForm(emptyForm);
      setEditingId('');
      setStatus('Template saved.');
      await load();
    } catch (error) {
      setStatus(error?.response?.data?.error || 'Save failed.');
    }
  };

  const remove = async (id) => {
    if (!window.confirm('Delete this template?')) return;
    try {
      await axios.delete(`${API_BASE_URL}/api/whatsapp/templates/${id}`);
      await load();
    } catch (error) {
      setStatus(error?.response?.data?.error || 'Delete failed.');
    }
  };

  return (
    <section className="integration-settings" style={{ display: 'grid', gap: '12px' }}>
      <PageHeaderTitle title="WhatsApp Templates" />

      <form className="crm-inline-form crm-form-surface" onSubmit={save} style={{ border: '1px solid var(--color-border)', background: 'var(--surface-card)', borderRadius: '16px', padding: '14px', display: 'grid', gap: '10px' }}>
        <div className="integration-grid">
          <input aria-label="Template name" placeholder="Template name" value={form.templateName} onChange={(e) => setForm((p) => ({ ...p, templateName: e.target.value }))} style={{ minHeight: '40px', borderRadius: '10px', border: '1px solid var(--border-soft)', padding: '0 12px' }} />
          <input aria-label="Template type" placeholder="Template type (e.g. invoice_send)" value={form.templateType} onChange={(e) => setForm((p) => ({ ...p, templateType: e.target.value }))} style={{ minHeight: '40px', borderRadius: '10px', border: '1px solid var(--border-soft)', padding: '0 12px' }} />
          <select aria-label="Recipient type" value={form.sendToType} onChange={(e) => setForm((p) => ({ ...p, sendToType: e.target.value }))} style={{ minHeight: '40px', borderRadius: '10px', border: '1px solid var(--border-soft)', padding: '0 12px' }}>
            <option>Customer</option><option>Technician</option><option>Sales</option><option>Admin</option>
          </select>
          <select aria-label="Attachment" value={form.attachmentOption} onChange={(e) => setForm((p) => ({ ...p, attachmentOption: e.target.value }))} style={{ minHeight: '40px', borderRadius: '10px', border: '1px solid var(--border-soft)', padding: '0 12px' }}>
            <option>None</option><option>Invoice PDF</option><option>Quotation PDF</option><option>Job Card PDF</option><option>Renewal Letter PDF</option><option>Service Report PDF</option><option>Receipt PDF</option><option>Manual Upload</option>
          </select>
        </div>
        <input aria-label="Official template name" placeholder="Official template name (optional)" value={form.officialTemplateName} onChange={(e) => setForm((p) => ({ ...p, officialTemplateName: e.target.value }))} style={{ minHeight: '40px', borderRadius: '10px', border: '1px solid var(--border-soft)', padding: '0 12px' }} />
        <textarea aria-label="Message body" placeholder="Message body with variables" value={form.messageBody} onChange={(e) => setForm((p) => ({ ...p, messageBody: e.target.value }))} style={{ minHeight: '120px', borderRadius: '10px', border: '1px solid var(--border-soft)', padding: '10px 12px' }} />
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontWeight: 700 }}><input type="checkbox" checked={form.isActive} onChange={(e) => setForm((p) => ({ ...p, isActive: e.target.checked }))} /> Active</label>
        <div className="crm-form-actions" style={{ display: 'flex', gap: '10px' }}>
          <button data-modal-primary="true" type="submit" style={{ minHeight: '40px', borderRadius: '10px', border: 'none', background: 'var(--color-primary)', color: '#fff', padding: '0 14px', fontWeight: 800 }}>{editingId ? 'Update Template' : 'Add Template'}</button>
          {editingId ? <button type="button" onClick={() => { setEditingId(''); setForm(emptyForm); }} style={{ minHeight: '40px', borderRadius: '10px', border: '1px solid var(--border-soft)', background: 'var(--surface-card)', color: 'var(--text-secondary)', padding: '0 14px', fontWeight: 700 }}>Cancel</button> : null}
        </div>
      </form>

      <TableViewport label="WhatsApp Templates register" style={{ border: '1px solid var(--color-border)', background: 'var(--surface-card)', borderRadius: '16px', overflow: 'auto' }}>
        <table style={tableStyle}>
          <colgroup>
            {tableKeys.map((key) => <col key={key} style={{ width: `${getColumnWidth(key)}px` }} />)}
          </colgroup>
          <thead><tr><th style={headStyle('name')}>Name</th><th style={headStyle('type')}>Type</th><th style={headStyle('sendTo', 'center')}>Send To</th><th style={headStyle('attachment')}>Attachment</th><th style={headStyle('status', 'center')}>Status</th><th style={headStyle('actions', 'center')}>Actions</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td style={cellStyle('name')}>{row.templateName}</td>
                <td style={cellStyle('type')}>{row.templateType}</td>
                <td style={cellStyle('sendTo', 'center')}>{row.sendToType}</td>
                <td style={cellStyle('attachment')}>{row.attachmentOption}</td>
                <td style={cellStyle('status', 'center')}>{row.isActive ? 'Active' : 'Inactive'}</td>
                <td style={{ ...cellStyle('actions', 'center'), whiteSpace: 'nowrap' }}>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'nowrap' }}>
                    <button type="button" onClick={() => { setEditingId(row.id); setForm({ ...emptyForm, ...row }); }} style={actionButtonStyle}>Edit</button>
                    <button type="button" onClick={() => remove(row.id)} style={actionButtonStyle}>Delete</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableViewport>
      {status ? <p role="status" style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)', fontWeight: 700 }}>{status}</p> : null}
    </section>
  );
}
