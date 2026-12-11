import { useId, useState } from 'react';
import { baseControl, focusRingStyle } from './_helpers';

export default function AppSelect({ label, helper, error, children, style, className, ...props }) {
  const [focus, setFocus] = useState(false);
  const id = useId();
  const nameId = label && !props['aria-label'] && !props['aria-labelledby'] ? `${id}-label` : undefined;
  const noteId = error || helper ? `${id}-note` : undefined;
  const describedBy = [props['aria-describedby'], noteId].filter(Boolean).join(' ') || undefined;
  return (
    <label className="crm-form-row">
      {label ? <span id={nameId} className="crm-form-label">{label}</span> : null}
      <select
        {...props}
        aria-labelledby={props['aria-labelledby'] || nameId}
        aria-describedby={describedBy}
        aria-invalid={error ? true : props['aria-invalid']}
        className={['crm-select', className].filter(Boolean).join(' ')}
        onFocus={(e) => { setFocus(true); props.onFocus?.(e); }}
        onBlur={(e) => { setFocus(false); props.onBlur?.(e); }}
        style={{ ...baseControl, ...(focus ? focusRingStyle : {}), ...(error ? { borderColor: 'var(--status-danger-text)' } : {}), ...style }}
      >
        {children}
      </select>
      {error ? <span id={noteId} style={{ color: 'var(--status-danger-text)', fontSize: 12 }}>{error}</span> : helper ? <span id={noteId} style={{ color: 'var(--text-muted)', fontSize: 12 }}>{helper}</span> : null}
    </label>
  );
}
