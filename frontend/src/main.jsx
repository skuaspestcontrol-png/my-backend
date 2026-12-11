import React from 'react'
import ReactDOM from 'react-dom/client'
import { flushSync } from 'react-dom'
import App from './App.jsx'
import './index.css'
import './styles/salesCustomer.css'
import './styles/portalDesign.css'
import './styles/crmForm.css'
import { applyBrandingTheme, loadBrandingSettings } from './utils/brandingTheme'
import { initFirebaseAppCheck } from './utils/firebaseAppCheck'
import { initializePortalTheme } from './utils/themePreference'
import axios from 'axios'
import { installPortalSessionSignals, resumePortalSession, suspendPortalSession } from './utils/portalAuth'
import { installPortalRequests } from './utils/portalRequests'
import { scrubLegacyPortalHistory } from './utils/portalHandoff'
import { purgeLegacyPortalStorage } from './utils/legacyPortalStorage'
import './utils/renewalFocus.js'

const cachedBranding = loadBrandingSettings();
if (cachedBranding) {
  applyBrandingTheme(cachedBranding);
}
initializePortalTheme();

axios.defaults.withCredentials = true;
installPortalRequests(axios, import.meta.env.VITE_API_BASE_URL);
installPortalSessionSignals();
purgeLegacyPortalStorage();
scrubLegacyPortalHistory();
window.addEventListener('popstate', scrubLegacyPortalHistory);
window.addEventListener('pagehide', () => {
  document.documentElement.style.display = 'none';
  flushSync(suspendPortalSession);
});
window.addEventListener('pageshow', () => {
  flushSync(resumePortalSession);
  document.documentElement.style.removeProperty('display');
});
document.title = 'Skuas Master CRM';
initFirebaseAppCheck();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
