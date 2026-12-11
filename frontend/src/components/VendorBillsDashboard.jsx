import AppButton from './ui/AppButton';
import '../styles/purchasePresentation.css';
import { formatPortalDate } from '../utils/portalDateTime';
import { formatRupees } from '../utils/currencyDisplay';
import { PageHeaderTitle } from './ui/PageHeader';
import { Receipt, CheckCircle2, Clock, Pencil } from 'lucide-react';
import AppCard from './ui/AppCard';
import DashboardStatCard from './ui/DashboardStatCard';
import { SummaryCardGrid, TableViewport } from './ui/PortalPrimitives';
import StatusBadge from './ui/StatusBadge';
import EmptyState from './ui/EmptyState';
import '../styles/glassContent.css';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CRMModal, CRMModalCloseButton } from './ui/CRMForm';
import axios from 'axios';
import { createPortal } from 'react-dom';
import { Plus, Trash2, X } from 'lucide-react';
import useAutoRefresh from '../hooks/useAutoRefresh';
import { useColumnResize } from './table/useColumnResize';
import { triggerDashboardRefresh } from '../utils/dashboardRefresh';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

const taxOptions = [0, 5, 12, 18];

const createLine = () => ({ itemName: '', description: '', quantity: '1', rate: '0', taxRate: '18' });
const createPaymentSplit = () => ({ mode: 'Bank Transfer', amount: '0' });

const emptyForm = {
  vendorId: '',
  vendorName: '',
  billNumber: '',
  date: new Date().toISOString().slice(0, 10),
  dueDate: new Date().toISOString().slice(0, 10),
  invoiceType: 'GST',
  items: [createLine()],
  subtotal: '0',
  totalTax: '0',
  amount: '0',
  total: '0',
  paymentMadeEnabled: false,
  paymentSplits: [createPaymentSplit()],
  paymentMadeTotal: '0',
  balanceDue: '0',
  notes: ''
};

const billColumns = ['date', 'billNumber', 'vendorName', 'dueDate', 'amount', 'balanceDue', 'status', 'action'];
const billColumnWidths = {
  date: 120,
  billNumber: 160,
  vendorName: 240,
  dueDate: 120,
  amount: 130,
  balanceDue: 140,
  status: 120,
  action: 120
};
const billColumnBounds = {
  date: { min: 100, max: 180 },
  billNumber: { min: 120, max: 240 },
  vendorName: { min: 180, max: 360 },
  dueDate: { min: 100, max: 180 },
  amount: { min: 100, max: 180 },
  balanceDue: { min: 100, max: 180 },
  status: { min: 100, max: 160 },
  action: { min: 100, max: 160 }
};

const itemColumns = ['itemName', 'quantity', 'rate', 'tax', 'amount'];
const itemColumnWidths = {
  itemName: 300,
  quantity: 110,
  rate: 110,
  tax: 110,
  amount: 160
};
const itemColumnBounds = {
  itemName: { min: 220, max: 420 },
  quantity: { min: 90, max: 140 },
  rate: { min: 90, max: 140 },
  tax: { min: 90, max: 140 },
  amount: { min: 120, max: 220 }
};

const shell = {
  page: { background: 'transparent', border: 'none', borderRadius: 0, boxShadow: 'none', overflow: 'visible', position: 'relative' },
  topbar: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', padding: '14px 16px', borderBottom: '1px solid var(--border)', background: 'var(--surface-card-elevated)' },
  title: { margin: 0, fontSize: '30px', fontWeight: 800, letterSpacing: '-0.03em', color: 'var(--text-primary)' },
  buttonPrimary: { display: 'inline-flex', alignItems: 'center', gap: '8px', border: 'none', borderRadius: '10px', minHeight: '34px', height: '34px', padding: '0 14px', background: 'var(--color-primary)', color: '#fff', cursor: 'pointer', fontWeight: 700, fontSize: '14px' },
  summaryWrap: { padding: '14px 16px', background: 'var(--surface-card)' },
  summaryCard: { border: '1px solid var(--border)', borderRadius: '10px', padding: '14px 16px', background: 'var(--surface-card-elevated)' },
  summaryTitle: { margin: 0, fontSize: '14px', fontWeight: 800, color: 'var(--text-primary)', textTransform: 'uppercase' },
  summaryGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '18px', marginTop: '14px' },
  summaryLabel: { color: 'var(--text-secondary)', fontSize: '13px', fontWeight: 700 },
  summaryValue: { color: 'var(--text-primary)', fontSize: '30px', fontWeight: 800 },
  tableWrap: { overflowX: 'auto', overflowY: 'hidden', background: 'var(--table-bg)', borderTop: '1px solid var(--border-soft)', borderRadius: '10px', border: '1px solid var(--border)' },
  table: { width: '100%', borderCollapse: 'separate', borderSpacing: 0, tableLayout: 'fixed', minWidth: '900px' },
  th: { textAlign: 'left', fontSize: '11px', fontWeight: 800, color: 'var(--text-muted)', padding: '12px 10px', borderBottom: '1px solid var(--color-border)', textTransform: 'uppercase', letterSpacing: '0.03em', whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip', lineHeight: 1.25, minHeight: '42px', height: 'auto' },
  td: { padding: '12px 10px', fontSize: '14px', color: 'var(--text-primary)', borderBottom: '1px solid var(--border-soft)' },
  modalOverlay: { position: 'fixed', inset: 0, background: 'rgba(10,10,10,0.62)', display: 'grid', placeItems: 'center', zIndex: 3000, padding: 'clamp(12px, 3vh, 24px)' },
  modal: { background: 'var(--surface-card)', width: 'min(100%, 1180px)', borderRadius: '16px', border: '1px solid var(--border)', boxShadow: 'var(--shadow)', overflow: 'hidden', maxHeight: '92vh', height: '92vh', display: 'flex', flexDirection: 'column', color: 'var(--text-primary)' },
  modalHeader: { minHeight: '64px', height: '64px', boxSizing: 'border-box', padding: '0 28px', borderBottom: '1px solid transparent', fontSize: '24px', lineHeight: 1.2, fontWeight: 800, color: '#fff', background: 'var(--card-header-bg)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' },
  headerTitle: { margin: 0, fontSize: 'inherit', fontWeight: 800, color: '#fff' },
  closeBtn: { border: 'none', background: 'transparent', color: '#fff', width: '40px', minWidth: '40px', height: '40px', minHeight: '40px', borderRadius: '10px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' },
  formBody: { padding: '18px 22px', overflowY: 'auto', overflowX: 'hidden', display: 'grid', gridAutoRows: 'max-content', alignContent: 'start', gap: '16px', flex: 1, minHeight: 0 },
  row2: { display: 'grid', gridTemplateColumns: '170px minmax(0, 1fr)', columnGap: '14px', rowGap: '10px', alignItems: 'center' },
  row4: { display: 'grid', gridTemplateColumns: '140px minmax(0, 1fr) 110px minmax(0, 1fr)', columnGap: '14px', rowGap: '12px', alignItems: 'center' },
  label: { fontSize: '13px', color: 'var(--text-primary)', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.03em' },
  input: { border: '1px solid var(--border)', borderRadius: '14px', padding: '10px 14px', fontSize: '15px', outline: 'none', width: '100%', minHeight: '48px', boxSizing: 'border-box', background: 'var(--input-bg)', color: 'var(--input-text)' },
  textArea: { border: '1px solid var(--border)', borderRadius: '14px', padding: '10px 14px', fontSize: '15px', outline: 'none', width: '100%', minHeight: '84px', resize: 'vertical', boxSizing: 'border-box', background: 'var(--input-bg)', color: 'var(--input-text)' },
  itemSection: { border: '1px solid var(--border)', borderRadius: '8px', overflow: 'hidden', background: 'var(--surface-card)' },
  itemHead: { padding: '10px 12px', borderBottom: '1px solid var(--border)', background: 'var(--table-header-bg)', fontWeight: 800, fontSize: '12px', color: 'var(--text-primary)' },
  itemTableWrap: { width: '100%', overflowX: 'auto' },
  itemTable: { width: '100%', minWidth: '760px', borderCollapse: 'collapse' },
  itemTh: { padding: '8px 10px', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', textAlign: 'left' },
  itemTd: { padding: '8px 10px', borderBottom: '1px solid var(--border-soft)', fontSize: '12px', color: 'var(--text-primary)', verticalAlign: 'top' },
  addRowBtn: { border: '1px solid var(--border)', background: 'var(--surface-card-elevated)', color: 'var(--text-primary)', borderRadius: '8px', padding: '7px 11px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' },
  iconButton: { border: '1px solid var(--border)', borderRadius: '10px', width: '36px', height: '36px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'var(--surface-card-elevated)', color: 'var(--text-primary)', cursor: 'pointer' },
  totalsWrap: { marginTop: '8px', marginLeft: 'auto', width: '340px', border: '1px solid var(--border)', borderRadius: '8px', background: 'var(--surface-card)' },
  totalRow: { display: 'flex', justifyContent: 'space-between', padding: '10px 12px', fontSize: '12px', color: 'var(--text-primary)', borderBottom: '1px solid var(--border-soft)' },
  paymentBlock: { borderTop: '1px solid var(--border)', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '10px' },
  paymentToggle: { display: 'inline-flex', alignItems: 'center', gap: '10px', fontSize: '15px', color: 'var(--text-primary)', fontWeight: 700 },
  splitRow: { display: 'grid', gridTemplateColumns: '1fr 120px', gap: '8px' },
  modalFooter: { height: '76px', minHeight: '76px', boxSizing: 'border-box', padding: '0 28px', borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '10px', background: 'var(--surface-card-elevated)', backdropFilter: 'blur(10px)' },
  cancelButton: { border: '1px solid var(--border)', background: 'var(--surface-card-elevated)', color: 'var(--text-primary)', borderRadius: '10px', minHeight: '42px', height: '42px', padding: '0 22px', fontSize: '15px', fontWeight: 800, cursor: 'pointer' },
  saveButton: { border: 'none', background: 'var(--color-primary)', color: '#fff', borderRadius: '10px', minHeight: '42px', height: '42px', padding: '0 22px', fontSize: '15px', fontWeight: 800, cursor: 'pointer' }
};

const toNum = (v) => Number(v || 0);
const formatINR = formatRupees;
const toDateOnly = (value) => {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};
const formatDateDisplay = (value) => formatPortalDate(toDateOnly(value));

export default function VendorBillsDashboard() {
  const [vendors, setVendors] = useState([]);
  const [bills, setBills] = useState([]);
  const [showModal, setShowModal] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [form, setForm] = useState(emptyForm);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const loadRequestRef = useRef(0);

  const isMobile = viewportWidth <= 900;

  const loadData = async () => {
    const requestId = loadRequestRef.current + 1;
    loadRequestRef.current = requestId;
    try {
      const [vendorsRes, billsRes] = await Promise.all([
        axios.get(`${API_BASE_URL}/api/vendors`),
        axios.get(`${API_BASE_URL}/api/vendor-bills`)
      ]);
      if (loadRequestRef.current !== requestId) return;
      setVendors(Array.isArray(vendorsRes.data) ? vendorsRes.data : []);
      setBills(Array.isArray(billsRes.data) ? billsRes.data : []);
    } catch (error) {
      console.error('Failed to load vendor bills data', error);
    }
  };

  useEffect(() => {
    loadData();
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useAutoRefresh(loadData, { enabled: !showModal });

  const setFormWithTotals = (next) => {
    const rows = Array.isArray(next.items) ? next.items : [];
    const subtotal = rows.reduce((sum, line) => sum + (toNum(line.quantity) * toNum(line.rate)), 0);
    const totalTax = next.invoiceType === 'NON GST'
      ? 0
      : rows.reduce((sum, line) => sum + ((toNum(line.quantity) * toNum(line.rate) * toNum(line.taxRate)) / 100), 0);
    const total = Number((subtotal + totalTax).toFixed(2));
    const paid = next.paymentMadeEnabled
      ? Number((Array.isArray(next.paymentSplits) ? next.paymentSplits : []).reduce((sum, split) => sum + toNum(split.amount), 0).toFixed(2))
      : 0;
    return {
      ...next,
      subtotal: String(Number(subtotal.toFixed(2))),
      totalTax: String(Number(totalTax.toFixed(2))),
      amount: String(total),
      total: String(total),
      paymentMadeTotal: String(paid),
      balanceDue: String(Number(Math.max(total - paid, 0).toFixed(2)))
    };
  };

  const openNew = () => {
    setEditingId('');
    setForm({ ...emptyForm, billNumber: `BILL-${Date.now()}` });
    setSaveError('');
    setShowModal(true);
  };

  const openEdit = (bill) => {
    setEditingId(String(bill?._id || ''));
    const mapped = {
      ...emptyForm,
      ...bill,
      date: toDateOnly(bill?.date) || emptyForm.date,
      dueDate: toDateOnly(bill?.dueDate) || toDateOnly(bill?.date) || emptyForm.dueDate,
      items: Array.isArray(bill?.items) && bill.items.length > 0 ? bill.items : [createLine()],
      paymentSplits: Array.isArray(bill?.paymentSplits) && bill.paymentSplits.length > 0 ? bill.paymentSplits : [createPaymentSplit()]
    };
    setForm(setFormWithTotals(mapped));
    setSaveError('');
    setShowModal(true);
  };

  const closeModal = () => {
    if (isSaving) return;
    setShowModal(false);
  };

  const updateForm = (key, value) => setForm((prev) => setFormWithTotals({ ...prev, [key]: value }));

  const updateLine = (index, patch) => setForm((prev) => {
    const items = [...(Array.isArray(prev.items) ? prev.items : [])];
    items[index] = { ...items[index], ...patch };
    return setFormWithTotals({ ...prev, items });
  });

  const removeLine = (index) => setForm((prev) => {
    const items = [...(Array.isArray(prev.items) ? prev.items : [])];
    items.splice(index, 1);
    return setFormWithTotals({ ...prev, items: items.length > 0 ? items : [createLine()] });
  });

  const addLine = () => setForm((prev) => setFormWithTotals({ ...prev, items: [...(Array.isArray(prev.items) ? prev.items : []), createLine()] }));

  const updatePaymentSplit = (index, patch) => setForm((prev) => {
    const paymentSplits = [...(Array.isArray(prev.paymentSplits) ? prev.paymentSplits : [createPaymentSplit()])];
    paymentSplits[index] = { ...paymentSplits[index], ...patch };
    return setFormWithTotals({ ...prev, paymentSplits });
  });

  const addPaymentSplit = () => setForm((prev) => setFormWithTotals({ ...prev, paymentSplits: [...(Array.isArray(prev.paymentSplits) ? prev.paymentSplits : []), createPaymentSplit()] }));

  const saveBill = async (event) => {
    event.preventDefault();
    if (!form.vendorId) return setSaveError('Vendor Name is required.');
    if (!String(form.billNumber || '').trim()) return setSaveError('Bill number is required.');
    if (toNum(form.paymentMadeTotal) > toNum(form.total) + 0.0001) return setSaveError('Amount paid cannot be greater than total amount.');
    setSaveError('');
    setIsSaving(true);
    try {
      const payload = {
        ...form,
        vendorName: vendors.find((v) => String(v._id) === String(form.vendorId))?.companyName || form.vendorName || ''
      };
      if (editingId) {
        await axios.put(`${API_BASE_URL}/api/vendor-bills/${editingId}`, payload);
      } else {
        await axios.post(`${API_BASE_URL}/api/vendor-bills`, payload);
      }
      setShowModal(false);
      await loadData();
      triggerDashboardRefresh();
    } catch (error) {
      setSaveError(error?.response?.data?.error || 'Unable to save vendor bill');
    } finally {
      setIsSaving(false);
    }
  };

  const deleteBill = async (billId) => {
    if (!billId) return;
    if (!window.confirm('Delete this vendor bill?')) return;
    try {
      await axios.delete(`${API_BASE_URL}/api/vendor-bills/${billId}`);
      await loadData();
      triggerDashboardRefresh();
    } catch (error) {
      window.alert(error?.response?.data?.error || 'Unable to delete bill');
    }
  };

  const summary = useMemo(() => {
    const openAmount = bills.reduce((sum, row) => sum + toNum(row.balanceDue), 0);
    const paidAmount = bills.reduce((sum, row) => sum + toNum(row.paymentMadeTotal), 0);
    return { openAmount, paidAmount, count: bills.length };
  }, [bills]);

  const modalOverlayStyle = isMobile ? { ...shell.modalOverlay, padding: '16px 10px' } : shell.modalOverlay;
  const modalStyle = isMobile
    ? { ...shell.modal, width: 'min(100%, 92vw)', maxHeight: '92dvh', height: '92dvh', borderRadius: '28px', border: '1px solid rgba(159, 23, 77, 0.24)' }
    : shell.modal;
  const formBodyStyle = isMobile ? { ...shell.formBody, padding: '16px 14px', paddingBottom: 'calc(130px + env(safe-area-inset-bottom))' } : shell.formBody;
  const row2Style = isMobile ? { ...shell.row2, gridTemplateColumns: '1fr' } : shell.row2;
  const row4Style = isMobile ? { ...shell.row4, gridTemplateColumns: '1fr' } : shell.row4;
  const modalHeaderStyle = isMobile ? { ...shell.modalHeader, minHeight: '56px', fontSize: '22px', padding: '12px 16px' } : shell.modalHeader;
  const itemTableWrapStyle = isMobile ? { ...shell.itemTableWrap, overflowX: 'hidden' } : shell.itemTableWrap;
  const itemTableStyle = isMobile ? { ...shell.itemTable, minWidth: '0', width: '100%' } : shell.itemTable;
  const mobileItemGridStyle = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' };
  const dateInputStyle = {
    ...shell.input,
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    textAlign: 'left',
    WebkitAppearance: 'none',
    appearance: 'none'
  };
  const {
    getColumnWidth,
    resetColumns,
    startResize
  } = useColumnResize({
    storageKey: 'skuas-table-widths-vendor-bills',
    columns: billColumns,
    defaultColumnWidths: billColumnWidths,
    columnBounds: billColumnBounds,
    minWidth: 100,
    enabled: true
  });
  const billTableMinWidth = billColumns.reduce((sum, key) => sum + (getColumnWidth(key) || billColumnWidths[key] || 100), 0);
  const billTableStyle = { ...shell.table, minWidth: `${Math.max(900, billTableMinWidth)}px`, tableLayout: 'fixed' };
  const billHeadStyle = (key, align = 'left') => {
    const width = getColumnWidth(key) || billColumnWidths[key] || 100;
    return { ...shell.th, position: 'relative', width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px`, textAlign: align };
  };
  const billCellStyle = (key, align = 'left') => {
    const width = getColumnWidth(key) || billColumnWidths[key] || 100;
    return { ...shell.td, width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px`, textAlign: align };
  };
  const itemTableMinWidth = itemColumns.reduce((sum, key) => sum + (getColumnWidth(key) || itemColumnWidths[key] || 100), 0);
  const desktopItemTableStyle = { ...shell.itemTable, minWidth: `${Math.max(760, itemTableMinWidth)}px`, tableLayout: 'fixed' };
  const itemHeadStyle = (key, align = 'left') => {
    const width = getColumnWidth(key) || itemColumnWidths[key] || 100;
    return { ...shell.itemTh, position: 'relative', width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px`, textAlign: align };
  };
  const itemCellStyle = (key, align = 'left') => {
    const width = getColumnWidth(key) || itemColumnWidths[key] || 100;
    return { ...shell.itemTd, width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px`, textAlign: align };
  };

  return (
    <section className="vendor-bills-page purchase-presentation glass-content glass-finance-content" style={shell.page}>
      <div className="portal-page-toolbar glass-header" style={shell.topbar}>
        <PageHeaderTitle title="Vendor Bills" subtitle="Manage vendor bills, payments and outstanding balances." icon={Receipt} />
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <AppButton type="button" iconLeft={<Plus size={16} />} onClick={openNew}>New Bill</AppButton>
        </div>
      </div>

      <section aria-label="Vendor Bills Summary"><h2 className="glass-section-label">Vendor Bills Summary</h2><SummaryCardGrid className="glass-summary-grid">
        <DashboardStatCard variant="glass" title="Total Vendor Bills" value={summary.count} icon={<Receipt size={22} />} tone="var(--ui-link)" />
        <DashboardStatCard variant="glass" title="Total Paid" value={formatINR(summary.paidAmount)} icon={<CheckCircle2 size={22} />} tone="var(--status-active-text)" />
        <DashboardStatCard variant="glass" title="Outstanding" value={formatINR(summary.openAmount)} icon={<Clock size={22} />} tone="var(--status-pending-text)" />
      </SummaryCardGrid></section>

      <AppCard className="glass-surface glass-register-panel" style={{ overflow: 'visible' }} bodyStyle={{ padding: 0 }} title={<span className="glass-panel-title"><Receipt size={18} aria-hidden="true" />Vendor Bills <small>{bills.length} records</small></span>}>
      <TableViewport className="glass-register-scroll" label="Vendor bill records" style={shell.tableWrap}>
        <table className="portal-data-table" style={billTableStyle}>
          <colgroup>{billColumns.map((key) => <col key={key} style={{ width: `${getColumnWidth(key) || billColumnWidths[key] || 100}px` }} />)}</colgroup>
          <thead>
            <tr>
              <th style={billHeadStyle('date')}>Date</th>
              <th style={billHeadStyle('billNumber')}>Bill Number</th>
              <th style={billHeadStyle('vendorName')}>Vendor Name</th>
              <th style={billHeadStyle('dueDate')}>Due Date</th>
              <th style={billHeadStyle('amount', 'center')}>Amount</th>
              <th style={billHeadStyle('balanceDue', 'center')}>Balance Due</th>
              <th style={billHeadStyle('status', 'center')}>Status</th>
              <th style={billHeadStyle('action', 'center')}>Action</th>
            </tr>
          </thead>
          <tbody>
            {bills.map((bill) => (
              <tr key={bill._id}>
                <td style={billCellStyle('date')}>{formatDateDisplay(bill.date)}</td>
                <td style={billCellStyle('billNumber')}>{bill.billNumber || '-'}</td>
                <td style={billCellStyle('vendorName')}>{bill.vendorName || '-'}</td>
                <td style={billCellStyle('dueDate')}>{formatDateDisplay(bill.dueDate)}</td>
                <td style={billCellStyle('amount', 'center')}>{formatINR(bill.total || bill.amount || 0)}</td>
                <td style={billCellStyle('balanceDue', 'center')}>{formatINR(bill.balanceDue || 0)}</td>
                <td style={billCellStyle('status', 'center')}><StatusBadge status={String(bill.status || 'OPEN').toLowerCase()}>{String(bill.status || 'OPEN').toUpperCase()}</StatusBadge></td>
                <td style={billCellStyle('action', 'center')}>
                  <button type="button" style={shell.iconButton} onClick={() => openEdit(bill)} aria-label="Edit bill" title="Edit bill"><Pencil size={14} /></button>
                  <button type="button" style={shell.iconButton} onClick={() => deleteBill(bill._id)} aria-label="Delete bill" title="Delete bill"><Trash2 size={14} /></button>
                </td>
              </tr>
            ))}
            {bills.length === 0 ? <tr><td style={shell.td} colSpan={8}><EmptyState title="No vendor bills found." /></td></tr> : null}
          </tbody>
        </table>
      </TableViewport>

      </AppCard>

      {showModal ? createPortal(
        <div style={modalOverlayStyle} onClick={closeModal}>
          <CRMModal as="form" aria-labelledby="vendor-bill-dialog-title" className="glass-dialog purchase-dialog" style={modalStyle} onKeyDown={(event) => {
            if (event.key === 'Escape' && !isSaving) {
              event.stopPropagation();
              closeModal();
            }
          }} onSubmit={saveBill} onClick={(event) => event.stopPropagation()}>
            <div className="crm-modal-surface-header glass-dialog-header" style={modalHeaderStyle}><h3 id="vendor-bill-dialog-title" style={shell.headerTitle}>{editingId ? 'Edit Vendor Bill' : 'New Vendor Bill'}</h3><CRMModalCloseButton type="button" style={shell.closeBtn} onClick={closeModal} /></div>
            <div className="crm-modal-surface-body glass-dialog-body" style={formBodyStyle}>
              <div style={row2Style}>
                <label htmlFor="vendor-bill-vendorId" style={shell.label}>Vendor Name*</label>
                <select id="vendor-bill-vendorId" style={shell.input} value={form.vendorId} onChange={(e) => updateForm('vendorId', e.target.value)}>
                  <option value="">Select Vendor</option>
                  {vendors.map((v) => <option key={v._id} value={v._id}>{v.companyName}</option>)}
                </select>
              </div>

              <div style={row4Style}>
                <label htmlFor="vendor-bill-billNumber" style={shell.label}>Bill Number*</label>
                <input id="vendor-bill-billNumber" style={shell.input} value={form.billNumber} onChange={(e) => updateForm('billNumber', e.target.value)} />
                <label htmlFor="vendor-bill-date" style={shell.label}>Date</label>
                <input id="vendor-bill-date" type="date" style={dateInputStyle} value={form.date} onChange={(e) => updateForm('date', e.target.value)} />
                <label htmlFor="vendor-bill-dueDate" style={shell.label}>Due Date</label>
                <input id="vendor-bill-dueDate" type="date" style={dateInputStyle} value={form.dueDate} onChange={(e) => updateForm('dueDate', e.target.value)} />
                <label htmlFor="vendor-bill-invoiceType" style={shell.label}>Bill Type</label>
                <select id="vendor-bill-invoiceType" style={shell.input} value={form.invoiceType} onChange={(e) => updateForm('invoiceType', e.target.value)}>
                  <option value="GST">GST Bill</option>
                  <option value="NON GST">Non GST Bill</option>
                </select>
              </div>

              <div style={shell.itemSection}>
                <div style={shell.itemHead}>Item Table</div>
                <div style={itemTableWrapStyle}>
                  <table style={isMobile ? itemTableStyle : desktopItemTableStyle}>
                    {!isMobile ? <colgroup>{itemColumns.map((key) => <col key={key} style={{ width: `${getColumnWidth(key) || itemColumnWidths[key] || 100}px` }} />)}</colgroup> : null}
                    <thead>
                      {isMobile ? (
                        <tr>
                          <th style={shell.itemTh}>Item Details</th>
                        </tr>
                      ) : (
                        <tr>
                          <th style={itemHeadStyle('itemName')}>Item Details</th>
                          <th style={itemHeadStyle('quantity', 'center')}>Quantity</th>
                          <th style={itemHeadStyle('rate', 'center')}>Rate</th>
                          <th style={itemHeadStyle('tax', 'center')}>Tax</th>
                          <th style={itemHeadStyle('amount', 'center')}>Amount</th>
                        </tr>
                      )}
                    </thead>
                    <tbody>
                      {form.items.map((line, index) => {
                        const amount = toNum(line.quantity) * toNum(line.rate);
                        return (
                          <tr key={`line-${index}`}>
                            <td style={isMobile ? shell.itemTd : itemCellStyle('itemName')}>
                              <div style={{ display: 'grid', gap: '8px' }}>
                                <input aria-label={`Item name for line ${index + 1}`} style={shell.input} value={line.itemName} placeholder="Type item name" onChange={(e) => updateLine(index, { itemName: e.target.value })} />
                                <textarea aria-label={`Description for line ${index + 1}`} style={shell.textArea} value={line.description} placeholder="Description" onChange={(e) => updateLine(index, { description: e.target.value })} />
                                {isMobile ? (
                                  <>
                                    <div className="purchase-line-controls" style={mobileItemGridStyle}>
                                      <input aria-label={`Quantity for line ${index + 1}`} style={shell.input} type="number" min="0" step="0.01" value={line.quantity} onChange={(e) => updateLine(index, { quantity: e.target.value })} placeholder="Quantity" />
                                      <input aria-label={`Rate for line ${index + 1}`} style={shell.input} type="number" min="0" step="0.01" value={line.rate} onChange={(e) => updateLine(index, { rate: e.target.value })} placeholder="Rate" />
                                    </div>
                                    <div className="purchase-line-controls" style={mobileItemGridStyle}>
                                      <select aria-label={`GST rate for line ${index + 1}`} style={shell.input} value={line.taxRate} onChange={(e) => updateLine(index, { taxRate: e.target.value })} disabled={form.invoiceType === 'NON GST'}>
                                        {(form.invoiceType === 'NON GST' ? [0] : taxOptions).map((tax) => <option key={tax} value={String(tax)}>{tax}%</option>)}
                                      </select>
                                      <div style={{ ...shell.input, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                        <strong>{formatINR(amount)}</strong>
                                        <button type="button" style={shell.iconButton} aria-label={`Remove line ${index + 1}`} onClick={() => removeLine(index)}><Trash2 size={14} /></button>
                                      </div>
                                    </div>
                                  </>
                                ) : null}
                              </div>
                            </td>
                            {!isMobile ? (
                              <>
                                <td style={itemCellStyle('quantity', 'center')}><input aria-label={`Quantity for line ${index + 1}`} style={shell.input} type="number" min="0" step="0.01" value={line.quantity} onChange={(e) => updateLine(index, { quantity: e.target.value })} /></td>
                                <td style={itemCellStyle('rate', 'center')}><input aria-label={`Rate for line ${index + 1}`} style={shell.input} type="number" min="0" step="0.01" value={line.rate} onChange={(e) => updateLine(index, { rate: e.target.value })} /></td>
                                <td style={itemCellStyle('tax', 'center')}><select aria-label={`GST rate for line ${index + 1}`} style={shell.input} value={line.taxRate} onChange={(e) => updateLine(index, { taxRate: e.target.value })} disabled={form.invoiceType === 'NON GST'}>{(form.invoiceType === 'NON GST' ? [0] : taxOptions).map((tax) => <option key={tax} value={String(tax)}>{tax}%</option>)}</select></td>
                                <td style={{ ...itemCellStyle('amount', 'center'), fontWeight: 700 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                    <span>{formatINR(amount)}</span>
                                    <button type="button" style={shell.iconButton} aria-label={`Remove line ${index + 1}`} onClick={() => removeLine(index)}><Trash2 size={14} /></button>
                                  </div>
                                </td>
                              </>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
              <div><button type="button" style={shell.addRowBtn} onClick={addLine}>Add New Row</button></div>

              <div className="purchase-totals" style={shell.totalsWrap}>
                <div style={shell.totalRow}><span>Sub Total</span><strong>{formatINR(form.subtotal)}</strong></div>
                <div style={shell.totalRow}><span>Tax</span><strong>{formatINR(form.totalTax)}</strong></div>
                <div style={shell.totalRow}><span>Total</span><strong>{formatINR(form.total)}</strong></div>
                <div style={shell.totalRow}><span>Balance</span><strong>{formatINR(form.balanceDue)}</strong></div>
              </div>

              <div style={shell.paymentBlock}>
                <label style={shell.paymentToggle}><input type="checkbox" checked={Boolean(form.paymentMadeEnabled)} onChange={(e) => updateForm('paymentMadeEnabled', e.target.checked)} /> I have made the payment</label>
                {form.paymentMadeEnabled ? (
                  <div style={{ display: 'grid', gap: '8px' }}>
                    {(Array.isArray(form.paymentSplits) ? form.paymentSplits : []).map((split, index) => (
                      <div key={`split-${index}`} style={shell.splitRow}>
                        <input style={shell.input} value={split.mode || ''} onChange={(e) => updatePaymentSplit(index, { mode: e.target.value })} placeholder="Mode" aria-label={`Payment method ${index + 1}`} />
                        <input style={shell.input} type="number" min="0" step="0.01" value={split.amount || '0'} onChange={(e) => updatePaymentSplit(index, { amount: e.target.value })} placeholder="Amount" aria-label={`Payment amount ${index + 1}`} />
                      </div>
                    ))}
                    <div><button type="button" style={shell.addRowBtn} onClick={addPaymentSplit}>Add Split Payment</button></div>
                  </div>
                ) : null}
              </div>

              <div style={row2Style}>
                <label htmlFor="vendor-bill-notes" style={shell.label}>Notes</label>
                <textarea id="vendor-bill-notes" style={shell.textArea} value={form.notes} onChange={(e) => updateForm('notes', e.target.value)} />
              </div>
            </div>
            <div className="crm-modal-surface-footer glass-dialog-footer" style={shell.modalFooter}>
              {saveError ? <div role="alert" style={{ marginRight: 'auto', fontSize: '12px', color: 'var(--status-danger-text)', fontWeight: 700 }}>{saveError}</div> : null}
              <button type="button" style={shell.cancelButton} onClick={closeModal}>Cancel</button>
              <button data-modal-primary="true"    type="submit" style={shell.saveButton} disabled={isSaving}>{isSaving ? 'Saving...' : 'Save Bill'}</button>
            </div>
          </CRMModal>
        </div>,
        document.body
      ) : null}
    </section>
  );
}
