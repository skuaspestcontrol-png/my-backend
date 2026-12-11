import '../../styles/administrationPresentation.css';
import { PageHeaderTitle } from '../../components/ui/PageHeader';
import { TableViewport } from '../../components/ui/PortalPrimitives';
import StatusBadge from '../../components/ui/StatusBadge';
import React, { useEffect, useState } from 'react';
import axios from 'axios';
import { getPortalUserName } from '../../utils/portalAuth';
import useColumnResize from '../../components/table/useColumnResize';
import { formatIndiaDateTime } from '../../utils/indiaTime';
import { formatWhatsAppPhoneNumber } from '../../utils/phone';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

const formatDateTime = (value) => {
  return formatIndiaDateTime(value);
};

export default function WhatsAppLogs() {
  const [rows, setRows] = useState([]);
  const [status, setStatus] = useState('Loading...');
  const [retryBusyId, setRetryBusyId] = useState('');
  const {
    getColumnWidth,
    startResize,
    resetColumns
  } = useColumnResize({
    storageKey: 'whatsapp_logs_table_widths',
    columns: ['dateTime', 'sentBy', 'recipient', 'phone', 'type', 'module', 'message', 'attachment', 'status', 'response', 'action'],
    defaultColumnWidths: {
      dateTime: 140,
      sentBy: 130,
      recipient: 160,
      phone: 130,
      type: 120,
      module: 130,
      message: 360,
      attachment: 110,
      status: 110,
      response: 320,
      action: 100
    },
    columnBounds: {
      dateTime: { min: 120, max: 180 },
      sentBy: { min: 110, max: 180 },
      recipient: { min: 140, max: 220 },
      phone: { min: 110, max: 160 },
      type: { min: 100, max: 160 },
      module: { min: 110, max: 180 },
      message: { min: 260, max: 520 },
      attachment: { min: 100, max: 160 },
      status: { min: 90, max: 140 },
      response: { min: 260, max: 480 },
      action: { min: 90, max: 140 }
    },
    minWidth: 90,
    enabled: true
  });
  const tableKeys = ['dateTime', 'sentBy', 'recipient', 'phone', 'type', 'module', 'message', 'attachment', 'status', 'response', 'action'];
  const tableMinWidth = tableKeys.reduce((sum, key) => sum + (getColumnWidth(key) || 90), 0);
  const tableStyle = { width: '100%', borderCollapse: 'collapse', minWidth: `${Math.max(1300, tableMinWidth)}px`, tableLayout: 'fixed' };
  const headStyle = (key, align = 'left') => ({
    textAlign: align,
    padding: '10px',
    fontSize: '11px',
    fontWeight: 800,
    textTransform: 'uppercase',
    letterSpacing: '0.03em',
    position: 'relative',
    width: `${getColumnWidth(key)}px`,
    minWidth: `${getColumnWidth(key)}px`,
    maxWidth: `${getColumnWidth(key)}px`
  });
  const cellStyle = (key, align = 'left') => ({ padding: '10px', borderTop: '1px solid var(--border-soft)', position: 'relative', width: `${getColumnWidth(key)}px`, minWidth: `${getColumnWidth(key)}px`, maxWidth: `${getColumnWidth(key)}px`, textAlign: align });

  const load = async () => {
    try {
      const res = await axios.get(`${API_BASE_URL}/api/whatsapp/logs`);
      setRows(Array.isArray(res.data) ? res.data : []);
      setStatus('');
    } catch (error) {
      setStatus('Could not load logs.');
    }
  };

  useEffect(() => { load(); }, []);

  const retry = async (id) => {
    try {
      setRetryBusyId(id);
      await axios.post(`${API_BASE_URL}/api/whatsapp/logs/${id}/retry`, {
        sentByUser: getPortalUserName() || 'User'
      });
      await load();
      setStatus('Retry sent.');
    } catch (error) {
      setStatus(error?.response?.data?.error || 'Retry failed.');
    } finally {
      setRetryBusyId('');
    }
  };

  return (
    <section className="administration-register" style={{ display: 'grid', gap: '12px' }}>
      <PageHeaderTitle title="WhatsApp Message Logs" />
      {status ? <p role="status" style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)', fontWeight: 700 }}>{status}</p> : null}
      <TableViewport label="WhatsApp Message Logs records" style={{ border: '1px solid var(--color-border)', background: 'var(--surface-card)', borderRadius: '16px', overflow: 'auto' }}>
        <table style={tableStyle}>
          <colgroup>
            {tableKeys.map((key) => <col key={key} style={{ width: `${getColumnWidth(key)}px` }} />)}
          </colgroup>
          <thead>
            <tr>
              <th style={headStyle('dateTime')}>Date/Time</th>
              <th style={headStyle('sentBy')}>Sent By</th>
              <th style={headStyle('recipient')}>Recipient</th>
              <th style={headStyle('phone')}>Phone</th>
              <th style={headStyle('type')}>Type</th>
              <th style={headStyle('module')}>Module</th>
              <th style={headStyle('message')}>Message</th>
              <th style={headStyle('attachment')}>Attachment</th>
              <th style={headStyle('status', 'center')}>Status</th>
              <th style={headStyle('response')}>API Response</th>
              <th style={headStyle('action', 'center')}>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td style={cellStyle('dateTime', 'center')}>{formatDateTime(row.sentAt)}</td>
                <td style={cellStyle('sentBy')}>{row.sentByUser || '-'}</td>
                <td style={cellStyle('recipient')}>{row.recipientName || '-'}</td>
                <td style={cellStyle('phone')}>{formatWhatsAppPhoneNumber(row.recipientPhone || '') || '-'}</td>
                <td style={cellStyle('type', 'center')}>{row.recipientType || '-'}</td>
                <td style={cellStyle('module')}>{row.moduleName || '-'}</td>
                <td style={{ ...cellStyle('message'), whiteSpace: 'pre-wrap' }}>{row.message || '-'}</td>
                <td style={cellStyle('attachment', 'center')}>{row.attachmentUrl ? <a href={row.attachmentUrl} target="_blank" rel="noreferrer">Open</a> : '-'}</td>
                <td style={cellStyle('status', 'center')}><StatusBadge status={row.status === 'sent' ? 'active' : row.status === 'failed' ? 'danger' : 'neutral'}>{String(row.status || '—').toUpperCase()}</StatusBadge></td>
                <td style={{ ...cellStyle('response'), whiteSpace: 'pre-wrap' }}>{row.errorMessage || JSON.stringify(row.apiResponse || {})}</td>
                <td style={cellStyle('action', 'center')}>
                  {row.status === 'failed' ? (
                    <button type="button" aria-label={`Retry WhatsApp message for ${row.recipientName || "recipient"}`} onClick={() => retry(row.id)} disabled={retryBusyId === row.id} style={{ minHeight: '32px', borderRadius: '8px', border: '1px solid var(--border-soft)', background: 'var(--surface-card)', color: 'var(--text-primary)', padding: '0 10px', fontWeight: 700 }}>{retryBusyId === row.id ? 'Retrying...' : 'Retry'}</button>
                  ) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableViewport>
    </section>
  );
}
