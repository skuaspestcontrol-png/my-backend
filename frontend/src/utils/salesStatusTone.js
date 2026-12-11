const groups = {
  active: ['active', 'paid', 'received', 'booked', 'converted', 'accepted', 'completed', 'won'],
  pending: ['pending', 'partial', 'partially paid', 'follow up', 'warm', 'hot', 'in progress', 'due', 'unpaid'],
  danger: ['overdue', 'failed', 'decline', 'declined', 'rejected', 'lost'],
  neutral: ['cold', 'inactive', 'draft', 'cancelled', 'canceled', 'cancalled', 'expired']
};

const tones = new Map(Object.entries(groups).flatMap(([tone, values]) => values.map(value => [value, tone])));

// Presentation only. Labels, canonical statuses and filter values stay with each module.
export function salesStatusTone(value) {
  const label = String(value ?? '').trim().toLowerCase().replace(/[-_\s]+/g, ' ');
  return tones.get(label) || 'info';
}
