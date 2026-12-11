import { clearInvoiceDraftCache } from './invoiceDraftSession.js';
import { getPortalSession } from './portalAuth.js';
import { getPortalViewDenial, readPortalRoute } from './portalViewAccess.js';

export function guardInvoiceDraftNavigation(browser = window) {
  const owner = getPortalSession();
  let discardConfirmed = false;
  const canWarn = () => {
    const route = readPortalRoute(browser);
    const denial = getPortalViewDenial();
    return owner && owner === getPortalSession() && !discardConfirmed
      && !(denial && denial.pathname === route?.pathname && denial.key === route?.key);
  };

  const beforeUnload = (event) => {
    if (!canWarn()) return;
    event.preventDefault();
    event.returnValue = true;
  };
  const onClick = (event) => {
    if (!canWarn() || event.defaultPrevented || event.button !== 0
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const link = event.target?.closest?.('a[href]');
    if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
    const current = new URL(browser.location.href);
    const target = new URL(link.href, current);
    if (target.origin !== current.origin
      || target.pathname === current.pathname) return;

    if (browser.confirm('Discard unsaved invoice changes?')) {
      discardConfirmed = true;
      clearInvoiceDraftCache();
    } else {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  browser.addEventListener('beforeunload', beforeUnload);
  browser.addEventListener('click', onClick, true);
  return () => {
    browser.removeEventListener('beforeunload', beforeUnload);
    browser.removeEventListener('click', onClick, true);
  };
}
