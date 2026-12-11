import { useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import usePortalOverlay from '../../hooks/usePortalOverlay';
import { CRMModalCloseButton } from './CRMForm';

export default function Modal({ open, title, onClose, children, footer }) {
  const titleId = useId();
  const dialogRef = useRef(null);
  usePortalOverlay(open, dialogRef, onClose);
  if (!open) return null;
  return createPortal(
    <div className="crm-modal-overlay portal-overlay-backdrop" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="crm-modal crm-modal-normal crm-modal-surface portal-overlay-panel" onClick={(event) => event.stopPropagation()}>
        <header className="crm-modal-header">
          <h3 id={titleId} className="crm-modal-title">{title}</h3>
          <CRMModalCloseButton disabled={!onClose} onClick={onClose} />
        </header>
        <div className="crm-modal-body">{children}</div>
        {footer ? <footer className="crm-modal-footer">{footer}</footer> : null}
      </div>
    </div>, document.body
  );
}
