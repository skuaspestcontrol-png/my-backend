import '../styles/administrationPresentation.css';
import PageHeader from './ui/PageHeader';
import StatusBadge from './ui/StatusBadge';
import { formatPortalDate } from '../utils/portalDateTime';
import React, { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { Database, Download, FileDown, FileSpreadsheet, RefreshCcw, Search } from 'lucide-react';
import AppButton from './ui/AppButton';
import AppCard from './ui/AppCard';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

const formatDate = (value) => formatPortalDate(value, value ? String(value) : '');

const formatCurrency = (value) => {
  const parsed = Number(value || 0);
  if (!Number.isFinite(parsed)) return '';
  return String(Number(parsed.toFixed(2)));
};

const cleanText = (value, fallback = '-') => {
  const text = String(value ?? '').trim();
  return text || fallback;
};

const cleanOptionalText = (value) => String(value ?? '').trim();

const csvSafeValue = (value) => {
  const text = String(value ?? '');
  if (/^\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?$/.test(text)) {
    return `'${text}`;
  }
  return text;
};

const csvEscape = (value) => {
  const text = csvSafeValue(value);
  if (/[,"\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
};

const buildCsv = (rows = [], columns = []) => [
  columns.map((column) => csvEscape(column.label)).join(','),
  ...rows.map((row) => columns.map((column) => csvEscape(row[column.key])).join(','))
].join('\n');

const downloadCsv = (rows = [], columns = [], fileName = 'export.csv') => {
  const blob = new Blob([buildCsv(rows, columns)], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

const firstValue = (row, keys = [], fallback = '') => {
  for (const key of keys) {
    const value = row?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return value;
    }
  }
  return fallback;
};

const extractRows = (payload) => {
  const candidates = [
    payload,
    payload?.data,
    payload?.rows,
    payload?.items,
    payload?.customers,
    payload?.leads,
    payload?.invoices,
    payload?.quotations,
    payload?.vendors,
    payload?.contracts,
    payload?.payments,
    payload?.paymentReceived,
    payload?.renewals
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
};

const normalizeName = (value) => String(value || '').trim().toLowerCase();

const parseDateOnly = (value) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  date.setHours(0, 0, 0, 0);
  return date;
};

const parseSortableDate = (value) => {
  const raw = String(value || '').trim();
  if (!raw || raw === '-') return null;
  const dmyMatch = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (dmyMatch) {
    const year = dmyMatch[3].length === 2 ? `20${dmyMatch[3]}` : dmyMatch[3];
    const parsed = new Date(Number(year), Number(dmyMatch[2]) - 1, Number(dmyMatch[1]));
    if (!Number.isNaN(parsed.getTime())) {
      parsed.setHours(0, 0, 0, 0);
      return parsed;
    }
  }
  return parseDateOnly(raw);
};

const sortRowsByDateKeys = (rows = [], keys = []) => {
  const dateKeys = Array.isArray(keys) ? keys.filter(Boolean) : [keys].filter(Boolean);
  if (dateKeys.length === 0) return rows;
  return [...rows].sort((left, right) => {
    const leftDate = dateKeys.map((key) => parseSortableDate(left?.[key])).find(Boolean);
    const rightDate = dateKeys.map((key) => parseSortableDate(right?.[key])).find(Boolean);
    if (leftDate && rightDate) return rightDate.getTime() - leftDate.getTime();
    if (leftDate) return -1;
    if (rightDate) return 1;
    return 0;
  });
};

const toInputDate = (value) => {
  const date = parseDateOnly(value);
  if (!date) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
};

const deriveContractStatus = (invoiceStatus, startDate, endDate) => {
  const statusText = String(invoiceStatus || '').trim().toLowerCase();
  if (statusText.includes('renew')) return 'Renewed';

  const today = parseDateOnly(new Date());
  const start = parseDateOnly(startDate);
  const end = parseDateOnly(endDate);

  if (start && today && start > today) return 'Upcoming';
  if (end && today && end < today) return 'Expired';
  if (end && today) {
    const diffDays = Math.ceil((end.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays >= 0 && diffDays <= 30) return 'Expiring Soon';
  }
  return 'Active';
};

const deriveContractCode = (contractNo) => {
  const raw = String(contractNo || '').trim();
  if (!raw) return '-';
  const swapped = raw.replace(/\/(?:C?INV)\/\d+$/i, '/C');
  if (swapped !== raw) return swapped;
  const bits = raw.split('/').filter(Boolean);
  if (bits.length <= 1) return raw;
  return `${bits.slice(0, -1).join('/')}/C`;
};

const parseAddressTextExport = (value = '') => {
  const lines = String(value || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return {
      attention: '',
      street1: '',
      street2: '',
      area: '',
      city: '',
      state: '',
      pincode: ''
    };
  }

  const attention = lines[0] || '';
  const body = lines.slice(1);
  let street1 = '';
  let street2 = '';
  let area = '';
  let city = '';
  let state = '';
  let pincode = '';

  if (body.length > 0) {
    const lastLine = body[body.length - 1];
    const statePinMatch = lastLine.match(/^(.*?)(\d{5,6})$/);
    if (statePinMatch) {
      state = statePinMatch[1].trim().replace(/[, -]+$/, '');
      pincode = statePinMatch[2].trim();
      body.pop();
    }
  }

  street1 = body[0] || '';
  if (body.length >= 3) {
    street2 = body.slice(1, -1).join(', ');
    area = body[body.length - 1] || '';
  } else if (body.length === 2) {
    area = body[1] || '';
  }

  if (area && !city) city = area;

  return { attention, street1, street2, area, city, state, pincode };
};

const buildAddressExport = (source = {}, prefix = 'billing', explicitText = '') => {
  const parsedText = parseAddressTextExport(
    cleanOptionalText(explicitText)
    || firstValue(source, [
      `${prefix}AddressText`,
      `${prefix}Address`,
      `${prefix}AddressLine1`
    ], '')
  );
  const attention = cleanText(firstValue(source, [`${prefix}Attention`, `${prefix}AttentionName`], parsedText.attention), '');
  const street1 = cleanText(firstValue(source, [
    `${prefix}Street1`,
    `${prefix}AddressLine1`,
    `${prefix}Address1`
  ], parsedText.street1), '');
  const street2 = cleanText(firstValue(source, [
    `${prefix}Street2`,
    `${prefix}AddressLine2`,
    `${prefix}Address2`
  ], parsedText.street2), '');
  const area = cleanText(firstValue(source, [
    `${prefix}Area`,
    `${prefix}AreaName`
  ], parsedText.area), '');
  const city = cleanText(firstValue(source, [
    `${prefix}City`,
    'city'
  ], parsedText.city), '');
  const state = cleanText(firstValue(source, [
    `${prefix}State`,
    'state'
  ], parsedText.state), '');
  const pincode = cleanText(firstValue(source, [
    `${prefix}Pincode`,
    'pincode'
  ], parsedText.pincode), '');
  const fullAddress = [street1, street2, area, city, state, pincode].filter(Boolean).join(', ');
  return {
    attention,
    street1,
    street2,
    area,
    city,
    state,
    pincode,
    fullAddress
  };
};

const buildInvoiceExportRow = ({ invoice = {}, customer = null, index = 0, contractPrefix = 'CONTRACT', serviceMeta = null } = {}) => {
  const merged = customer ? { ...customer, ...invoice } : { ...invoice };
  const billing = buildAddressExport(merged, 'billing', firstValue(invoice, ['billingAddressText', 'billing_address_text']));
  const shipping = buildAddressExport(
    merged,
    'shipping',
    firstValue(invoice, ['shippingAddressText', 'shipping_address_text', 'premiseAddress', 'premise_address'])
  );
  const lineItems = Array.isArray(invoice.items) ? invoice.items : [];
  const serviceName = cleanText(
    [
      ...lineItems.map((line) => line?.serviceName || line?.itemName || line?.name || line?.description || ''),
      invoice.serviceName,
      invoice.service_type,
      invoice.serviceType,
      invoice.subject
    ].find((value) => String(value || '').trim()) || '',
    ''
  );
  const startCandidates = [
    invoice.servicePeriodStart,
    invoice.contractStartDate,
    invoice.service_start_date,
    ...lineItems.map((line) => line?.contractStartDate || line?.serviceStartDate || line?.service_start_date || line?.startDate)
  ].filter(Boolean);
  const endCandidates = [
    invoice.servicePeriodEnd,
    invoice.contractEndDate,
    invoice.service_end_date,
    invoice.dueDate,
    ...lineItems.map((line) => line?.contractEndDate || line?.serviceEndDate || line?.service_end_date || line?.renewalDate || line?.endDate)
  ].filter(Boolean);
  const startDate = formatDate(startCandidates[0] || '');
  const endDate = formatDate(endCandidates[0] || '');
  const total = Number(invoice.total ?? invoice.amount ?? 0);
  const gstTotal = Number(invoice.gstTotal ?? invoice.gst_total ?? invoice.totalTax ?? invoice.taxTotal ?? 0);
  const subtotalWithoutGst = Number(
    invoice.subtotalWithoutGst
    ?? invoice.subtotal_without_gst
    ?? invoice.subtotal
    ?? (Number.isFinite(total) ? total - gstTotal : 0)
  );
  const due = Math.max(0, Number(invoice.balanceDue ?? invoice.balance_due ?? total ?? 0));
  const paid = Math.max(0, total - due);
  const amountWithoutGst = Number.isFinite(subtotalWithoutGst) ? subtotalWithoutGst : 0;
  const grandTotal = Number.isFinite(total) ? total : 0;
  const contractNo = String(invoice.invoiceNumber || '').trim() || `${contractPrefix}-${index + 1}`;
  return {
    id: String(invoice._id || contractNo || index),
    invoiceId: invoice._id,
    contractNo,
    contractCode: deriveContractCode(contractNo),
    customerName: String(invoice.customerName || customer?.displayName || customer?.name || 'Customer'),
    customer: String(invoice.customerName || customer?.displayName || customer?.name || 'Customer'),
    customerId: String(invoice.customerId || customer?._id || customer?.id || '').trim(),
    segment: cleanText(firstValue(merged, ['segment', 'customerSegment'])),
    customerType: cleanText(firstValue(invoice, ['customerType', 'customer_type'])),
    leadSource: cleanText(firstValue(invoice, ['leadSource', 'lead_source'])),
    companyName: cleanText(firstValue(merged, ['companyName'])),
    contactPersonName: cleanText(firstValue(merged, ['contactPersonName'])),
    position: cleanText(firstValue(merged, ['position', 'positionCustom'])),
    mobileNumber: cleanText(firstValue(merged, ['mobileNumber', 'workPhone', 'mobile'])),
    altNumber: cleanText(firstValue(merged, ['altNumber', 'alternateNumber'])),
    whatsappNumber: cleanText(firstValue(merged, ['whatsappNumber'])),
    emailId: cleanText(firstValue(merged, ['emailId', 'email'])),
    gstNumber: cleanText(firstValue(merged, ['gstNumber'])),
    areaSqft: cleanText(firstValue(merged, ['areaSqft'])),
    invoiceDate: formatDate(firstValue(invoice, ['date', 'invoiceDate', 'createdAt'])),
    invoiceNumber: cleanText(firstValue(invoice, ['invoiceNumber', 'invoiceNo', 'invoice_no', '_id'])),
    invoiceType: cleanText(firstValue(invoice, ['invoiceType', 'invoice_type'])),
    serviceName,
    billingAddressSource: cleanText(firstValue(invoice, ['billingAddressSource', 'billing_address_source'])),
    shippingAddressSource: cleanText(firstValue(invoice, ['shippingAddressSource', 'shipping_address_source'])),
    billingAttention: billing.attention,
    billingAddressLine1: billing.street1,
    billingAddressLine2: billing.street2,
    billingArea: billing.area,
    billingCity: billing.city,
    billingState: billing.state,
    billingPincode: billing.pincode,
    billingFullAddress: billing.fullAddress,
    shippingAttention: shipping.attention,
    shippingAddressLine1: shipping.street1,
    shippingAddressLine2: shipping.street2,
    shippingArea: shipping.area,
    shippingCity: shipping.city,
    shippingState: shipping.state,
    shippingPincode: shipping.pincode,
    shippingFullAddress: shipping.fullAddress,
    billingAddressText: cleanText(firstValue(invoice, ['billingAddressText', 'billing_address_text'])),
    shippingAddressText: cleanText(firstValue(invoice, ['shippingAddressText', 'shipping_address_text'])),
    customerPremise: cleanText(firstValue(invoice, ['customerPremiseId', 'customer_premise_id'])),
    premiseLabel: cleanText(firstValue(invoice, ['premiseLabel', 'premise_label'])),
    premiseAddress: cleanText(firstValue(invoice, ['premiseAddress', 'premise_address'])),
    premiseAreaName: cleanText(firstValue(invoice, ['premiseAreaName', 'premise_area_name'])),
    premiseCity: cleanText(firstValue(invoice, ['premiseCity', 'premise_city'])),
    premiseState: cleanText(firstValue(invoice, ['premiseState', 'premise_state'])),
    premisePincode: cleanText(firstValue(invoice, ['premisePincode', 'premise_pincode'])),
    servicePeriodStart: startDate,
    servicePeriodEnd: endDate,
    salesperson: cleanText(firstValue(invoice, ['salesperson', 'salesPerson', 'preparedBy'])),
    subject: cleanText(firstValue(invoice, ['subject'])),
    terms: cleanText(firstValue(invoice, ['terms'])),
    customerNotes: cleanText(firstValue(invoice, ['customerNotes'])),
    termsAndConditions: cleanText(firstValue(invoice, ['termsAndConditions'])),
    status: cleanText(firstValue(invoice, ['status', 'invoiceStatus'])),
    subtotalWithoutGst: cleanText(formatCurrency(amountWithoutGst), '-'),
    gstTotal: cleanText(formatCurrency(gstTotal), '-'),
    total: cleanText(formatCurrency(grandTotal), '-'),
    amount: cleanText(formatCurrency(grandTotal), '-'),
    balanceDue: cleanText(formatCurrency(due), '-'),
    paid: cleanText(formatCurrency(paid), '-'),
    withholdingType: cleanText(firstValue(invoice, ['withholdingType', 'withholding_type'])),
    withholdingRate: cleanText(firstValue(invoice, ['withholdingRate', 'withholding_rate']), '-'),
    withholdingAmount: cleanText(formatCurrency(firstValue(invoice, ['withholdingAmount', 'withholding_amount'])), '-'),
    discount: cleanText(formatCurrency(firstValue(invoice, ['discount'])), '-'),
    roundOff: cleanText(formatCurrency(firstValue(invoice, ['roundOff', 'round_off'])), '-'),
    serviceScheduleDefaultTime: cleanText(firstValue(invoice, ['serviceScheduleDefaultTime'])),
    paymentReceivedEnabled: String(Boolean(firstValue(invoice, ['paymentReceivedEnabled']))),
    notes: cleanText(firstValue(invoice, ['notes', 'customerNotes', 'termsAndConditions']))
  };
};

const getContractExportRows = async () => {
  const [invoicesResponse, customersResponse, schedulesResponse] = await Promise.all([
    axios.get(`${API_BASE_URL}/api/invoices`),
    axios.get(`${API_BASE_URL}/api/customers`),
    axios.get(`${API_BASE_URL}/api/service-schedules`)
  ]);

  const invoices = extractRows(invoicesResponse.data);
  const customers = extractRows(customersResponse.data);
  const schedules = extractRows(schedulesResponse.data);
  const customerIndex = {
    byId: new Map(),
    byName: new Map()
  };
  customers.forEach((customer) => {
    const id = String(customer?._id || customer?.id || '').trim();
    const name = normalizeName(customer?.displayName || customer?.name);
    if (id) customerIndex.byId.set(id, customer);
    if (name) customerIndex.byName.set(name, customer);
  });
  const scheduleIndex = {
    byInvoiceId: new Map(),
    byInvoiceNumber: new Map()
  };
  schedules.forEach((schedule) => {
    const invoiceId = String(schedule?.invoiceId || schedule?.contractId || schedule?.sourceInvoiceId || '').trim();
    const invoiceNumber = normalizeName(schedule?.invoiceNumber || schedule?.contractNumber || '');
    if (invoiceId) scheduleIndex.byInvoiceId.set(invoiceId, schedule);
    if (invoiceNumber) scheduleIndex.byInvoiceNumber.set(invoiceNumber, schedule);
  });

  return invoices.map((invoice, index) => {
    const lines = Array.isArray(invoice.items) && invoice.items.length > 0 ? invoice.items : [{}];
    const startCandidates = lines
      .map((line) => line.contractStartDate || line.serviceStartDate || invoice.servicePeriodStart || invoice.date)
      .filter(Boolean);
    const endCandidates = lines
      .map((line) => line.contractEndDate || line.serviceEndDate || line.renewalDate || invoice.servicePeriodEnd)
      .filter(Boolean);

    const parsedStarts = startCandidates.map(parseDateOnly).filter(Boolean);
    const parsedEnds = endCandidates.map(parseDateOnly).filter(Boolean);

    const startDate = parsedStarts.length > 0 ? new Date(Math.min(...parsedStarts.map((date) => date.getTime()))) : parseDateOnly(invoice.date);
    const endDate = parsedEnds.length > 0 ? new Date(Math.max(...parsedEnds.map((date) => date.getTime()))) : startDate;

    const customerById = invoice.customerId ? customerIndex.byId.get(String(invoice.customerId)) : null;
    const customerByName = customerIndex.byName.get(normalizeName(invoice.customerName));
    const customer = customerById || customerByName || null;

    const normalizedInvoiceType = String(invoice.invoiceType || '').trim().toUpperCase();
    const type = normalizedInvoiceType === 'NON GST' ? 'Non GST' : (Number(invoice.totalTax || 0) > 0 ? 'GST' : 'Non GST');
    const startInputDate = toInputDate(startDate);
    const endInputDate = toInputDate(endDate || startDate);
    const contractNo = String(invoice.invoiceNumber || '').trim() || `CONTRACT-${index + 1}`;
    const serviceMeta = scheduleIndex.byInvoiceId.get(String(invoice._id || ''))
      || scheduleIndex.byInvoiceNumber.get(normalizeName(contractNo))
      || { total: lines.length, completed: 0, nextServiceDate: '', nextServiceTime: '' };
    return {
      ...buildInvoiceExportRow({ invoice, customer, index, contractPrefix: 'CONTRACT', serviceMeta }),
      mobile: String(customer?.mobileNumber || customer?.workPhone || '').trim(),
      altNumber: String(customer?.altNumber || '').trim(),
      emailId: String(customer?.emailId || customer?.email || '').trim(),
      gstNumber: String(customer?.gstNumber || '').trim(),
      property: String(customer?.billingArea || customer?.shippingArea || customer?.billingAddress || customer?.shippingAddress || invoice.premiseLabel || invoice.premiseAddress || invoice.billingAddressText || invoice.shippingAddressText || '-').trim(),
      city: String(customer?.billingState || customer?.shippingState || invoice.premiseCity || invoice.premiseState || '-').trim(),
      startDate: startInputDate,
      endDate: endInputDate,
      services: Math.max(0, Number(serviceMeta.total || lines.length)),
      servicesDone: Math.max(0, Number(serviceMeta.completed || 0)),
      nextServiceDate: serviceMeta.nextServiceDate || '',
      nextServiceTime: serviceMeta.nextServiceTime || '',
      status: deriveContractStatus(invoice.status, startInputDate, endInputDate),
      type
    };
  });
};

const getInvoiceExportRows = async () => {
  const [invoicesResponse, customersResponse] = await Promise.all([
    axios.get(`${API_BASE_URL}/api/invoices`),
    axios.get(`${API_BASE_URL}/api/customers`)
  ]);

  const invoices = extractRows(invoicesResponse.data);
  const customers = extractRows(customersResponse.data);
  const customerIndex = {
    byId: new Map(),
    byName: new Map()
  };
  customers.forEach((customer) => {
    const id = String(customer?._id || customer?.id || '').trim();
    const name = normalizeName(customer?.displayName || customer?.name);
    if (id) customerIndex.byId.set(id, customer);
    if (name) customerIndex.byName.set(name, customer);
  });

  return invoices.map((invoice, index) => {
    const customerById = invoice.customerId ? customerIndex.byId.get(String(invoice.customerId)) : null;
    const customerByName = customerIndex.byName.get(normalizeName(invoice.customerName));
    const customer = customerById || customerByName || null;
    return buildInvoiceExportRow({
      invoice,
      customer,
      index,
      contractPrefix: 'INVOICE'
    });
  });
};

const moduleDefinitions = [
  {
    key: 'customers',
    label: 'Customers',
    description: 'Download the filled customer form fields and contact/address details.',
    endpoint: '/api/customers',
    fileName: 'customers-export.csv',
    icon: Database,
    columns: [
      { key: 'displayName', label: 'Display Name' },
      { key: 'companyName', label: 'Company Name' },
      { key: 'contactPersonName', label: 'Contact Person' },
      { key: 'segment', label: 'Segment' },
      { key: 'mobileNumber', label: 'Mobile' },
      { key: 'whatsappNumber', label: 'WhatsApp' },
      { key: 'emailId', label: 'Email' },
      { key: 'gstNumber', label: 'GST Number' },
      { key: 'billingAttention', label: 'Billing Attention' },
      { key: 'billingAddress', label: 'Billing Address' },
      { key: 'shippingAddress', label: 'Shipping Address' },
      { key: 'billingArea', label: 'Billing Area' },
      { key: 'billingCity', label: 'Billing City' },
      { key: 'city', label: 'City' },
      { key: 'billingState', label: 'State' },
      { key: 'billingPincode', label: 'Pincode' },
      { key: 'googlePlaceName', label: 'Google Place' },
      { key: 'billingGooglePlaceName', label: 'Billing Google Place' },
      { key: 'shippingAttention', label: 'Shipping Attention' },
      { key: 'shippingArea', label: 'Shipping Area' },
      { key: 'shippingCity', label: 'Shipping City' },
      { key: 'shippingState', label: 'Shipping State' },
      { key: 'shippingPincode', label: 'Shipping Pincode' },
      { key: 'shippingGooglePlaceName', label: 'Shipping Google Place' },
      { key: 'googlePhone', label: 'Google Phone' },
      { key: 'googleWebsite', label: 'Google Website' },
      { key: 'openingBalance', label: 'Opening Balance' },
      { key: 'status', label: 'Status' }
    ],
    mapRow: (row) => ({
      displayName: cleanText(firstValue(row, ['displayName', 'customerName', 'name'])),
      companyName: cleanText(firstValue(row, ['companyName'])),
      contactPersonName: cleanText(firstValue(row, ['contactPersonName'])),
      segment: cleanText(firstValue(row, ['segment'])),
      mobileNumber: cleanText(firstValue(row, ['mobileNumber', 'workPhone', 'mobile'])),
      whatsappNumber: cleanText(firstValue(row, ['whatsappNumber'])),
      emailId: cleanText(firstValue(row, ['emailId', 'email'])),
      gstNumber: cleanText(firstValue(row, ['gstNumber'])),
      billingAttention: cleanText(firstValue(row, ['billingAttention'])),
      billingAddress: cleanText(firstValue(row, ['billingAddress'])),
      shippingAddress: cleanText(firstValue(row, ['shippingAddress'])),
      billingArea: cleanText(firstValue(row, ['billingArea'])),
      billingCity: cleanText(firstValue(row, ['billingCity'])),
      city: cleanText(firstValue(row, ['city'])),
      billingState: cleanText(firstValue(row, ['billingState', 'state'])),
      billingPincode: cleanText(firstValue(row, ['billingPincode', 'pincode'])),
      googlePlaceName: cleanText(firstValue(row, ['googlePlaceName'])),
      billingGooglePlaceName: cleanText(firstValue(row, ['billingGooglePlaceName'])),
      shippingAttention: cleanText(firstValue(row, ['shippingAttention'])),
      shippingArea: cleanText(firstValue(row, ['shippingArea'])),
      shippingCity: cleanText(firstValue(row, ['shippingCity'])),
      shippingState: cleanText(firstValue(row, ['shippingState'])),
      shippingPincode: cleanText(firstValue(row, ['shippingPincode'])),
      shippingGooglePlaceName: cleanText(firstValue(row, ['shippingGooglePlaceName'])),
      googlePhone: cleanText(firstValue(row, ['googlePhone'])),
      googleWebsite: cleanText(firstValue(row, ['googleWebsite'])),
      openingBalance: cleanText(formatCurrency(firstValue(row, ['openingBalance', 'opening_balance'])), '-'),
      status: cleanText(firstValue(row, ['status']))
    })
  },
  {
    key: 'leads',
    label: 'Leads',
    description: 'Export the full lead form fields, follow-ups, and reference details.',
    endpoint: '/api/leads',
    fileName: 'leads-export.csv',
    icon: Database,
    columns: [
      { key: 'leadDate', label: 'Lead Date' },
      { key: 'customerName', label: 'Customer Name' },
      { key: 'mobile', label: 'Mobile' },
      { key: 'whatsappNumber', label: 'WhatsApp' },
      { key: 'email', label: 'Email' },
      { key: 'address', label: 'Address' },
      { key: 'areaName', label: 'Area' },
      { key: 'city', label: 'City' },
      { key: 'state', label: 'State' },
      { key: 'pincode', label: 'Pincode' },
      { key: 'pestIssue', label: 'Pest Issue' },
      { key: 'leadSource', label: 'Lead Source' },
      { key: 'propertyType', label: 'Property Type' },
      { key: 'status', label: 'Status' },
      { key: 'quotationValue', label: 'Quotation Value' },
      { key: 'followupDate', label: 'Follow-up Date' },
      { key: 'assignedTo', label: 'Assigned To' },
      { key: 'referenceCustomerName', label: 'Reference Customer' },
      { key: 'referenceCustomerDate', label: 'Reference Date' },
      { key: 'remarks', label: 'Remarks' }
    ],
    sortKeys: ['leadDate', 'followupDate', 'referenceCustomerDate'],
    mapRow: (row) => ({
      leadDate: formatDate(firstValue(row, ['leadDate', 'date', 'createdAt'])),
      customerName: cleanText(firstValue(row, ['customerName', 'displayName'])),
      mobile: cleanText(firstValue(row, ['mobileNumber', 'mobile', 'phone'])),
      whatsappNumber: cleanText(firstValue(row, ['whatsappNumber'])),
      email: cleanText(firstValue(row, ['emailId', 'email'])),
      address: cleanText(firstValue(row, ['address'])),
      areaName: cleanText(firstValue(row, ['areaName'])),
      city: cleanText(firstValue(row, ['city'])),
      state: cleanText(firstValue(row, ['state'])),
      pincode: cleanText(firstValue(row, ['pincode', 'pinCode', 'postalCode', 'postal_code', 'zip'])),
      pestIssue: cleanText(firstValue(row, ['pestIssue', 'issue'])),
      leadSource: cleanText(firstValue(row, ['leadSource', 'source'])),
      propertyType: cleanText(firstValue(row, ['propertyType', 'customerSegment'])),
      status: cleanText(firstValue(row, ['status', 'leadStatus'])),
      quotationValue: cleanText(String(firstValue(row, ['quotationValue', 'quotation_value']) ?? '').trim(), '-'),
      followupDate: formatDate(firstValue(row, ['followupDate', 'followUpDate'])),
      assignedTo: cleanText(firstValue(row, ['assignedTo'])),
      referenceCustomerName: cleanText(firstValue(row, ['referenceCustomerName', 'referredByCustomerName'])),
      referenceCustomerDate: formatDate(firstValue(row, ['referenceCustomerDate', 'referredByCustomerDate'])),
      remarks: cleanText(firstValue(row, ['remarks', 'notes']))
    })
  },
  {
    key: 'contracts',
    label: 'Contracts',
    description: 'Download the filled contract form details stored with each contract record.',
    endpoint: '/api/invoices',
    fileName: 'contracts-export.csv',
    icon: FileDown,
    columns: [
      { key: 'invoiceDate', label: 'Invoice Date' },
      { key: 'contractNo', label: 'Contract #' },
      { key: 'segment', label: 'Segment' },
      { key: 'customerType', label: 'Customer Type' },
      { key: 'leadSource', label: 'Lead Source' },
      { key: 'companyName', label: 'Company Name' },
      { key: 'contactPersonName', label: 'Contact Person Name' },
      { key: 'position', label: 'Position' },
      { key: 'mobileNumber', label: 'Mobile Number' },
      { key: 'altNumber', label: 'Alt Number' },
      { key: 'whatsappNumber', label: 'WhatsApp Number' },
      { key: 'emailId', label: 'Email Id' },
      { key: 'gstNumber', label: 'GST Number' },
      { key: 'areaSqft', label: 'Area Sqft' },
      { key: 'invoiceType', label: 'Invoice Type' },
      { key: 'billingAddressLine1', label: 'Billing Street 1' },
      { key: 'billingArea', label: 'Billing Area Name' },
      { key: 'billingCity', label: 'Billing City' },
      { key: 'billingState', label: 'Billing State' },
      { key: 'billingPincode', label: 'Billing Pincode' },
      { key: 'shippingAddressLine1', label: 'Shipping Street 1' },
      { key: 'shippingArea', label: 'Shipping Area Name' },
      { key: 'shippingCity', label: 'Shipping City' },
      { key: 'shippingState', label: 'Shipping State' },
      { key: 'shippingPincode', label: 'Shipping Pincode' },
      { key: 'servicePeriodStart', label: 'Service Start Date' },
      { key: 'servicePeriodEnd', label: 'Service End Date' },
      { key: 'salesperson', label: 'Sales Person' },
      { key: 'terms', label: 'Terms' },
      { key: 'termsAndConditions', label: 'Terms & Conditions' },
      { key: 'status', label: 'Status' },
      { key: 'subtotalWithoutGst', label: 'Amount Without GST' },
      { key: 'gstTotal', label: 'GST Total' },
      { key: 'total', label: 'Total' },
      { key: 'balanceDue', label: 'Balance Due' },
      { key: 'discount', label: 'Discount' },
      { key: 'roundOff', label: 'Round Off' },
      { key: 'notes', label: 'Notes' }
    ],
    loadRows: getContractExportRows,
    sortKeys: ['invoiceDate', 'startDate', 'servicePeriodStart'],
    mapRow: (row) => row
  },
  {
    key: 'invoices',
    label: 'Invoices',
    description: 'Export the filled invoice form fields for accounting and reconciliation.',
    endpoint: '/api/invoices',
    fileName: 'invoices-export.csv',
    icon: FileDown,
    columns: [
      { key: 'invoiceDate', label: 'Invoice Date' },
      { key: 'invoiceNumber', label: 'Invoice' },
      { key: 'customerName', label: 'Customer Name' },
      { key: 'invoiceType', label: 'Invoice Type' },
      { key: 'billingAddressLine1', label: 'Billing Street 1' },
      { key: 'billingFullAddress', label: 'Billing Full Address' },
      { key: 'shippingAddressLine1', label: 'Shipping Street 1' },
      { key: 'shippingFullAddress', label: 'Shipping Full Address' },
      { key: 'servicePeriodStart', label: 'Service Start' },
      { key: 'servicePeriodEnd', label: 'Service End' },
      { key: 'salesperson', label: 'Sales Person' },
      { key: 'termsAndConditions', label: 'Terms & Conditions' },
      { key: 'status', label: 'Status' },
      { key: 'subtotalWithoutGst', label: 'Amount Without GST' },
      { key: 'gstTotal', label: 'GST Total' },
      { key: 'amount', label: 'Amount' },
      { key: 'balanceDue', label: 'Balance Due' },
      { key: 'discount', label: 'Discount' },
      { key: 'roundOff', label: 'Round Off' },
      { key: 'serviceScheduleDefaultTime', label: 'Service Time' },
      { key: 'paymentReceivedEnabled', label: 'Payment Received Enabled' },
      { key: 'notes', label: 'Notes' }
    ],
    loadRows: getInvoiceExportRows,
    sortKeys: ['invoiceDate', 'servicePeriodStart', 'servicePeriodEnd'],
    mapRow: (row) => row
  },
  {
    key: 'quotations',
    label: 'Quotations',
    description: 'Export the quotation summary fields used for customer review and record keeping.',
    endpoint: '/api/quotations',
    fileName: 'quotations-export.csv',
    icon: FileDown,
    columns: [
      { key: 'quotationDate', label: 'Date' },
      { key: 'customerName', label: 'Customer Name' },
      { key: 'address', label: 'Address' },
      { key: 'mobileNumber', label: 'Mobile Number' },
      { key: 'serviceName', label: 'Service Name' },
      { key: 'subtotalWithoutGst', label: 'Amount Without GST' },
      { key: 'amountWithGst', label: 'Amount With GST' }
    ],
    sortKeys: ['quotationDate'],
    mapRow: (row) => ({
      quotationDate: formatDate(firstValue(row, ['quotationDate', 'date', 'createdAt'])),
      customerName: cleanText(firstValue(row, ['customerName', 'displayName'])),
      address: cleanText(firstValue(row, ['billingFullAddress', 'billingAddressText', 'billingAddress', 'address'])),
      mobileNumber: cleanText(firstValue(row, ['mobileNumber', 'mobile', 'workPhone', 'phone'])),
      serviceName: cleanText(firstValue(row, ['serviceName', 'serviceType', 'subject', 'quotationSubject'])),
      subtotalWithoutGst: cleanText(formatCurrency(firstValue(row, ['subtotalWithoutGst', 'subtotal_without_gst', 'amountWithoutGst'])), '-'),
      amountWithGst: cleanText(formatCurrency(firstValue(row, ['amountWithGst', 'grandTotal', 'totalAmount', 'total'])), '-')
    })
  },
  {
    key: 'vendors',
    label: 'Vendors',
    description: 'Download the full vendor master form with billing and shipping details.',
    endpoint: '/api/vendors',
    fileName: 'vendors-export.csv',
    icon: Database,
    columns: [
      { key: 'vendorName', label: 'Vendor Name' },
      { key: 'companyName', label: 'Company Name' },
      { key: 'contactPersonName', label: 'Contact Person' },
      { key: 'mobileNumber', label: 'Mobile' },
      { key: 'whatsappNumber', label: 'WhatsApp' },
      { key: 'emailId', label: 'Email' },
      { key: 'gstNumber', label: 'GST Number' },
      { key: 'billingAddress', label: 'Billing Address' },
      { key: 'billingArea', label: 'Billing Area' },
      { key: 'city', label: 'City' },
      { key: 'state', label: 'State' },
      { key: 'shippingAddress', label: 'Shipping Address' },
      { key: 'shippingArea', label: 'Shipping Area' },
      { key: 'shippingState', label: 'Shipping State' },
      { key: 'googlePlaceName', label: 'Google Place' },
      { key: 'googlePhone', label: 'Google Phone' },
      { key: 'googleWebsite', label: 'Google Website' },
      { key: 'openingBalance', label: 'Opening Balance' },
      { key: 'status', label: 'Status' }
    ],
    mapRow: (row) => ({
      vendorName: cleanText(firstValue(row, ['vendorName', 'displayName'])),
      companyName: cleanText(firstValue(row, ['companyName'])),
      contactPersonName: cleanText(firstValue(row, ['contactPersonName'])),
      mobileNumber: cleanText(firstValue(row, ['mobileNumber', 'mobile'])),
      whatsappNumber: cleanText(firstValue(row, ['whatsappNumber'])),
      emailId: cleanText(firstValue(row, ['emailId', 'email'])),
      gstNumber: cleanText(firstValue(row, ['gstNumber'])),
      billingAddress: cleanText(firstValue(row, ['billingAddress', 'address'])),
      billingArea: cleanText(firstValue(row, ['billingArea', 'areaName'])),
      city: cleanText(firstValue(row, ['city'])),
      state: cleanText(firstValue(row, ['state'])),
      shippingAddress: cleanText(firstValue(row, ['shippingAddress'])),
      shippingArea: cleanText(firstValue(row, ['shippingArea'])),
      shippingState: cleanText(firstValue(row, ['shippingState'])),
      googlePlaceName: cleanText(firstValue(row, ['googlePlaceName'])),
      googlePhone: cleanText(firstValue(row, ['googlePhone'])),
      googleWebsite: cleanText(firstValue(row, ['googleWebsite'])),
      openingBalance: cleanText(formatCurrency(firstValue(row, ['openingBalance', 'opening_balance'])), '-'),
      status: cleanText(firstValue(row, ['status']))
    })
  },
  {
    key: 'vendorBills',
    label: 'Vendor Bills',
    description: 'Export the vendor bill form with amounts, notes, and balance details.',
    endpoint: '/api/vendor-bills',
    fileName: 'vendor-bills-export.csv',
    icon: Database,
    columns: [
      { key: 'billDate', label: 'Date' },
      { key: 'billNumber', label: 'Bill #' },
      { key: 'vendorName', label: 'Vendor Name' },
      { key: 'notes', label: 'Notes' },
      { key: 'dueDate', label: 'Due Date' },
      { key: 'subtotal', label: 'Subtotal' },
      { key: 'taxAmount', label: 'Tax' },
      { key: 'totalAmount', label: 'Total' },
      { key: 'balanceDue', label: 'Balance Due' },
      { key: 'status', label: 'Status' }
    ],
    sortKeys: ['billDate', 'dueDate'],
    mapRow: (row) => ({
      billDate: formatDate(firstValue(row, ['billDate', 'date', 'createdAt'])),
      billNumber: cleanText(firstValue(row, ['billNumber', 'bill_no', '_id'])),
      vendorName: cleanText(firstValue(row, ['vendorName'])),
      notes: cleanText(firstValue(row, ['notes'])),
      dueDate: formatDate(firstValue(row, ['dueDate', 'due_date'])),
      subtotal: cleanText(formatCurrency(firstValue(row, ['subtotal'])), '-'),
      taxAmount: cleanText(formatCurrency(firstValue(row, ['taxAmount', 'tax_amount'])), '-'),
      totalAmount: cleanText(formatCurrency(firstValue(row, ['totalAmount', 'grandTotal'])), '-'),
      balanceDue: cleanText(formatCurrency(firstValue(row, ['balanceDue'])), '-'),
      status: cleanText(firstValue(row, ['status']))
    })
  },
  {
    key: 'payments',
    label: 'Payments Received',
    description: 'Download the payment receipt form entries and linked invoice details.',
    endpoint: '/api/payment-received',
    fileName: 'payments-received-export.csv',
    icon: Database,
    columns: [
      { key: 'paymentDate', label: 'Date' },
      { key: 'customerName', label: 'Customer Name' },
      { key: 'invoiceNo', label: 'Invoice' },
      { key: 'paymentMode', label: 'Payment Mode' },
      { key: 'depositTo', label: 'Deposit To' },
      { key: 'referenceNumber', label: 'Reference #' },
      { key: 'amount', label: 'Amount' },
      { key: 'notes', label: 'Notes' }
    ],
    sortKeys: ['paymentDate'],
    mapRow: (row) => ({
      paymentDate: formatDate(firstValue(row, ['paymentDate', 'date', 'createdAt'])),
      customerName: cleanText(firstValue(row, ['customerName', 'displayName'])),
      invoiceNo: cleanText(firstValue(row, ['invoiceNo', 'invoiceNumber'])),
      paymentMode: cleanText(firstValue(row, ['paymentMode', 'mode'])),
      depositTo: cleanText(firstValue(row, ['depositTo', 'deposit_to'])),
      referenceNumber: cleanText(firstValue(row, ['referenceNumber', 'referenceNo'])),
      amount: cleanText(formatCurrency(firstValue(row, ['amount'])), '-'),
      notes: cleanText(firstValue(row, ['notes', 'note']))
    })
  },
  {
    key: 'renewals',
    label: 'Renewals',
    description: 'Export the renewal form details including due dates and assignees.',
    endpoint: '/api/renewals',
    fileName: 'renewals-export.csv',
    icon: FileDown,
    columns: [
      { key: 'renewalId', label: 'Renewal #' },
      { key: 'customerName', label: 'Customer Name' },
      { key: 'mobile', label: 'Mobile' },
      { key: 'email', label: 'Email' },
      { key: 'address', label: 'Address' },
      { key: 'areaName', label: 'Area' },
      { key: 'serviceType', label: 'Service Type' },
      { key: 'previousContractStart', label: 'Previous Start' },
      { key: 'previousContractEnd', label: 'Previous End' },
      { key: 'renewalDueDate', label: 'Renewal Due Date' },
      { key: 'previousAmount', label: 'Previous Amount' },
      { key: 'status', label: 'Status' },
      { key: 'proposedAmount', label: 'Proposed Amount' },
      { key: 'assignedSalesPersonName', label: 'Assigned Sales' },
      { key: 'renewedBySalesPersonName', label: 'Renewed By' },
      { key: 'lastFollowupNote', label: 'Last Follow-up Note' }
    ],
    sortKeys: ['renewalDueDate', 'previousContractEnd', 'previousContractStart'],
    mapRow: (row) => ({
      renewalId: cleanText(firstValue(row, ['renewalDisplayId', 'renewalId', '_id'])),
      customerName: cleanText(firstValue(row, ['customerName', 'displayName'])),
      mobile: cleanText(firstValue(row, ['mobile'])),
      email: cleanText(firstValue(row, ['email'])),
      address: cleanText(firstValue(row, ['address'])),
      areaName: cleanText(firstValue(row, ['areaName'])),
      serviceType: cleanText(firstValue(row, ['serviceType'])),
      previousContractStart: formatDate(firstValue(row, ['previousContractStart', 'contractStartDate'])),
      previousContractEnd: formatDate(firstValue(row, ['previousContractEnd', 'contractEndDate'])),
      renewalDueDate: formatDate(firstValue(row, ['renewalDueDate', 'dueDate'])),
      previousAmount: cleanText(formatCurrency(firstValue(row, ['previousAmount'])), '-'),
      status: cleanText(firstValue(row, ['status'])),
      proposedAmount: cleanText(formatCurrency(firstValue(row, ['proposedAmount'])), '-'),
      assignedSalesPersonName: cleanText(firstValue(row, ['assignedSalesPersonName'])),
      renewedBySalesPersonName: cleanText(firstValue(row, ['renewedBySalesPersonName'])),
      lastFollowupNote: cleanText(firstValue(row, ['lastFollowupNote']))
    })
  },
  {
    key: 'items',
    label: 'Items',
    description: 'Download the item master form fields used across stock and service modules.',
    endpoint: '/api/items',
    fileName: 'items-export.csv',
    icon: Database,
    columns: [
      { key: 'itemName', label: 'Item Name' },
      { key: 'category', label: 'Category' },
      { key: 'itemType', label: 'Type' },
      { key: 'aboutPest', label: 'About Pest' },
      { key: 'pestsCovered', label: 'Pests Covered' },
      { key: 'treatmentMethod', label: 'Treatment Methodology' },
      { key: 'serviceDescription', label: 'Service Description' },
      { key: 'frequency', label: 'Frequency' },
      { key: 'whatWeDo', label: 'What We Do' },
      { key: 'unit', label: 'Unit' },
      { key: 'hsnSac', label: 'HSN/SAC' },
      { key: 'rate', label: 'Rate' },
      { key: 'purchaseDescription', label: 'Purchase Description' },
      { key: 'purchaseRate', label: 'Purchase Rate' },
      { key: 'status', label: 'Status' }
    ],
    mapRow: (row) => ({
      itemName: cleanText(firstValue(row, ['itemName', 'name'])),
      category: cleanText(firstValue(row, ['category', 'itemCategory'])),
      itemType: cleanText(firstValue(row, ['itemType'])),
      aboutPest: cleanText(firstValue(row, ['aboutPest'])),
      pestsCovered: cleanText(firstValue(row, ['pestsCovered'])),
      treatmentMethod: cleanText(firstValue(row, ['treatmentMethod', 'treatment_method'])),
      serviceDescription: cleanText(firstValue(row, ['serviceDescription'])),
      frequency: cleanText(firstValue(row, ['frequency'])),
      whatWeDo: cleanText(firstValue(row, ['whatWeDo'])),
      unit: cleanText(firstValue(row, ['unit'])),
      hsnSac: cleanText(firstValue(row, ['hsnSac', 'sac'])),
      rate: cleanText(formatCurrency(firstValue(row, ['rate'])), '-'),
      purchaseDescription: cleanText(firstValue(row, ['purchaseDescription'])),
      purchaseRate: cleanText(formatCurrency(firstValue(row, ['purchaseRate'])), '-'),
      status: cleanText(firstValue(row, ['status']))
    })
  }
];

const initialState = Object.fromEntries(moduleDefinitions.map((module) => [module.key, { rows: [], loading: true, error: '' }]));

const shell = {
  page: { display: 'grid', gap: 16, width: '100%', minWidth: 0 },
  hero: {
    borderRadius: 20,
    background: 'linear-gradient(135deg, rgba(17,24,39,0.98), rgba(59,130,246,0.82))',
    color: '#fff',
    padding: 24,
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1.3fr) minmax(280px, 0.7fr)',
    gap: 16,
    alignItems: 'stretch'
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    borderRadius: 999,
    padding: '6px 10px',
    background: 'rgba(255,255,255,0.12)',
    color: '#e2e8f0',
    fontSize: 11,
    fontWeight: 800,
    letterSpacing: '0.12em',
    textTransform: 'uppercase'
  },
  title: { margin: '12px 0 0', fontSize: 32, lineHeight: 1.08, letterSpacing: '-0.03em' },
  subtitle: { margin: '10px 0 0', maxWidth: 760, color: 'rgba(255,255,255,0.86)', fontSize: 14, lineHeight: 1.7, fontWeight: 600 },
  heroPanel: {
    borderRadius: 16,
    background: 'rgba(255,255,255,0.08)',
    border: '1px solid rgba(255,255,255,0.12)',
    padding: 16,
    display: 'grid',
    gap: 12,
    alignContent: 'start'
  },
  heroStatGrid: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 },
  heroStat: {
    borderRadius: 14,
    background: 'rgba(255,255,255,0.1)',
    border: '1px solid rgba(255,255,255,0.14)',
    padding: 12,
    minHeight: 86
  },
  heroStatLabel: { fontSize: 11, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'rgba(226,232,240,0.8)' },
  heroStatValue: { marginTop: 6, fontSize: 24, fontWeight: 800 },
  heroStatNote: { marginTop: 8, fontSize: 12, color: 'rgba(226,232,240,0.82)', lineHeight: 1.5, fontWeight: 600 },
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    flexWrap: 'wrap'
  },
  searchWrap: {
    flex: '1 1 360px',
    minWidth: 0,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    border: '1px solid var(--color-border)',
    borderRadius: 14,
    background: 'var(--surface-card)',
    padding: '0 12px',
    minHeight: 40
  },
  searchInput: {
    width: '100%',
    border: 'none',
    outline: 'none',
    background: 'transparent',
    fontSize: 13,
    fontWeight: 600,
    color: 'var(--text-primary)'
  },
  cardsGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 },
  cardBody: { display: 'grid', gap: 12 },
  cardTop: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  cardTitle: { margin: 0, fontSize: 15, fontWeight: 800, color: 'var(--text-primary)' },
  cardText: { margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--text-muted)', fontWeight: 600 },
  countPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    padding: '4px 8px',
    background: 'var(--status-info-bg)',
    color: 'var(--status-info-text)',
    fontSize: 11,
    fontWeight: 800,
    whiteSpace: 'nowrap'
  },
  exportCardHeader: {
    minHeight: 62,
    padding: '0 14px',
    borderBottom: 'none',
    alignItems: 'center'
  },
  status: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    padding: '4px 8px',
    fontSize: 11,
    fontWeight: 800,
    whiteSpace: 'nowrap'
  },
  statusReady: { background: 'rgba(22,163,74,0.12)', color: '#166534' },
  statusLoading: { background: 'rgba(59,130,246,0.12)', color: '#1d4ed8' },
  statusError: { background: 'rgba(220,38,38,0.12)', color: '#991b1b' },
  actions: { display: 'flex', gap: 8, flexWrap: 'wrap' }
};

export default function ExportDataDashboard() {
  const [moduleState, setModuleState] = useState(initialState);
  const [query, setQuery] = useState('');

  const loadModule = async (moduleDef) => {
    setModuleState((current) => ({
      ...current,
      [moduleDef.key]: { ...current[moduleDef.key], loading: true, error: '' }
    }));

    try {
      const rawRows = moduleDef.loadRows
        ? await moduleDef.loadRows()
        : extractRows((await axios.get(`${API_BASE_URL}${moduleDef.endpoint}`)).data);
      const mappedRows = rawRows.map((row) => moduleDef.mapRow(row));
      const rows = sortRowsByDateKeys(mappedRows, moduleDef.sortKeys);
      setModuleState((current) => ({
        ...current,
        [moduleDef.key]: { rows, loading: false, error: '' }
      }));
    } catch (error) {
      setModuleState((current) => ({
        ...current,
        [moduleDef.key]: {
          rows: [],
          loading: false,
          error: error?.response?.data?.error || error?.message || 'Unable to load module data'
        }
      }));
    }
  };

  useEffect(() => {
    let alive = true;
    (async () => {
      await Promise.all(moduleDefinitions.map(async (moduleDef) => {
        if (!alive) return;
        await loadModule(moduleDef);
      }));
    })();
    return () => {
      alive = false;
    };
  }, []);

  const refreshAll = async () => {
    await Promise.all(moduleDefinitions.map((moduleDef) => loadModule(moduleDef)));
  };

  const filteredModules = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return moduleDefinitions;
    return moduleDefinitions.filter((moduleDef) => [
      moduleDef.label,
      moduleDef.description,
      moduleDef.key
    ].some((value) => String(value).toLowerCase().includes(term)));
  }, [query]);

  const readyCount = moduleDefinitions.filter((moduleDef) => !moduleState[moduleDef.key]?.loading && !moduleState[moduleDef.key]?.error).length;
  const errorCount = moduleDefinitions.filter((moduleDef) => moduleState[moduleDef.key]?.error).length;
  const totalRows = moduleDefinitions.reduce((sum, moduleDef) => sum + (moduleState[moduleDef.key]?.rows?.length || 0), 0);

  return (
    <div className="administration-register" style={shell.page}>
      <PageHeader variant="glass" title="Export Data" subtitle="Download CSV files for the records available to your account." icon={Database} />
      <section style={shell.cardsGrid} aria-label="Exportable registers">
        {filteredModules.map((moduleDef) => {
          const state = moduleState[moduleDef.key] || { rows: [], loading: true, error: '' };
          const statusTone = state.error ? 'danger' : state.loading ? 'pending' : 'active';
          const statusLabel = state.error ? 'Error' : state.loading ? 'Loading' : 'Ready';
          const Icon = moduleDef.icon || Database;

          return (
            <AppCard
              key={moduleDef.key}
              title={moduleDef.label}
              action={(
                <StatusBadge status={statusTone}>{statusLabel}</StatusBadge>
              )}
              style={{ borderRadius: 18 }}
              headerStyle={shell.exportCardHeader}
              bodyStyle={{ ...shell.cardBody, paddingTop: 10 }}
            >
              <div style={shell.cardTop}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 34, height: 34, borderRadius: 12, background: 'rgba(59,130,246,0.1)', color: '#1d4ed8', flexShrink: 0 }}>
                    <Icon size={16} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <p style={shell.cardText}>{moduleDef.description}</p>
                  </div>
                </div>
                <span style={shell.countPill}>{state.rows.length} rows</span>
              </div>

              <div style={shell.actions}>
                <AppButton
                  variant="outline"
                  iconLeft={<FileDown size={16} />}
                  loading={state.loading}
                  disabled={state.loading || !!state.error || state.rows.length === 0}
                  onClick={() => downloadCsv(state.rows, moduleDef.columns, moduleDef.fileName)}
                  style={{ minHeight: 'var(--portal-touch-target, 44px)' }}
                >
                  Download CSV
                </AppButton>
              </div>

              {state.error ? (
                <div role="status" style={{ fontSize: 12, fontWeight: 700, color: 'var(--status-danger-text)', lineHeight: 1.5 }}>
                  {state.error}
                </div>
              ) : null}
            </AppCard>
          );
        })}
      </section>
    </div>
  );
}
