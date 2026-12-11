import { useId, useState } from 'react';
import { baseControl, focusRingStyle } from './_helpers';

export default function AppInput({ label, helper, error, style, className, ...props }) {
  const [focus, setFocus] = useState(false);
  const id = useId();
  const nameId = label && !props['aria-label'] && !props['aria-labelledby'] ? `${id}-label` : undefined;
  const noteId = error || helper ? `${id}-note` : undefined;
  const describedBy = [props['aria-describedby'], noteId].filter(Boolean).join(' ') || undefined;
  const isDateInput = props.type === 'date';
  return (
    <label className="crm-form-row">
      {label ? <span id={nameId} className="crm-form-label">{label}</span> : null}
      <input
        {...props}
        aria-labelledby={props['aria-labelledby'] || nameId}
        aria-describedby={describedBy}
        aria-invalid={error ? true : props['aria-invalid']}
        className={['crm-input', className].filter(Boolean).join(' ')}
        onFocus={(e) => { setFocus(true); props.onFocus?.(e); }}
        onBlur={(e) => { setFocus(false); props.onBlur?.(e); }}
        style={{
          ...baseControl,
          ...(isDateInput ? { appearance: 'none', WebkitAppearance: 'none', minWidth: 0, overflow: 'hidden' } : {}),
          ...(focus ? focusRingStyle : {}),
          ...(error ? { borderColor: 'var(--status-danger-text)' } : {}),
          ...style
        }}
      />
      {error ? <span id={noteId} style={{ color: 'var(--status-danger-text)', fontSize: 12 }}>{error}</span> : helper ? <span id={noteId} style={{ color: 'var(--text-muted)', fontSize: 12 }}>{helper}</span> : null}
    </label>
  );
}
