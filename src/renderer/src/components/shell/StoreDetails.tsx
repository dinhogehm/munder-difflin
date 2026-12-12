/**
 * The Store's details view: one centred dialog (the app's modal pattern, as
 * AddAgentModal and ClassicSheet) shared by agent templates, library skills and
 * a hire manifest read from a file. It only shows; the action is the caller's.
 */
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { safeHttpsUrl, type DetailRow } from '@shared/storeDetails';
import { PixelButton } from '../PixelButton';
import { PixelPanel } from '../PixelPanel';
import { useEscapeToClose } from '../settings/classicBits';
import './StoreDetails.css';

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface DetailsDialogProps {
  title: string;
  /** A small line above the title, e.g. the category. */
  eyebrow?: string;
  onClose: () => void;
  /** The main action (Importar, Conectar). */
  primary: { label: string; onClick: () => void; disabled?: boolean };
  /** True when the primary action opens another modal: focus is then not sent back to the row. */
  handoff?: boolean;
  /** An extra button between the primary and Close, e.g. "Skip this one". */
  extra?: { label: string; onClick: () => void };
  /** A line in the footer, e.g. "2 of 3"; it is part of the dialog's accessible name, so a new step is announced. */
  step?: string;
  /** A small line under the buttons, e.g. what closing does to a batch; not part of the accessible name. */
  note?: string;
  /** Where focus goes on close when the opener is not the focused element at mount (e.g. after a native file dialog). */
  returnFocusTo?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

export function DetailsDialog({ title, eyebrow, onClose, primary, handoff, extra, step, note, returnFocusTo, children }: DetailsDialogProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const stepId = useId();
  const scrimDown = useRef(false);
  // The row that opened the dialog; focus goes back to it on close.
  const opener = useRef<Element | null>(typeof document !== 'undefined' ? document.activeElement : null);
  const skipRestore = useRef(false);
  useEscapeToClose(onClose, panelRef);

  useEffect(() => {
    // Focus the primary action (Importar), so Enter confirms; if it is disabled, the dialog itself (named by its title) takes focus.
    const primaryBtn = panelRef.current?.querySelector<HTMLElement>('[data-details-primary]:not([disabled])');
    (primaryBtn ?? panelRef.current)?.focus();
    const from = returnFocusTo ?? opener;
    return () => {
      const el = from.current;
      if (!skipRestore.current && el instanceof HTMLElement && el.isConnected && el !== document.body) el.focus();
    };
    // Mount only: the opener is the element focused when the dialog appeared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // When the primary button turns disabled (an install finished) while it holds focus, focus would drop to <body>.
  useEffect(() => {
    if (!primary.disabled || !panelRef.current) return;
    const active = document.activeElement;
    if (!active || active === document.body || (active instanceof HTMLButtonElement && active.disabled)) {
      panelRef.current.querySelector<HTMLElement>('[data-details-close]')?.focus();
    }
  }, [primary.disabled]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !panelRef.current) return;
    const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return;
    const firstEl = items[0];
    const lastEl = items[items.length - 1];
    const active = document.activeElement;
    // Focus that fell out of the dialog (a disabled button, <body>) comes back in instead of leaving through Tab.
    if (!active || !panelRef.current.contains(active)) { e.preventDefault(); firstEl.focus(); return; }
    if (e.shiftKey && (active === firstEl || active === panelRef.current)) { e.preventDefault(); lastEl.focus(); }
    else if (!e.shiftKey && active === lastEl) { e.preventDefault(); firstEl.focus(); }
  };

  const doPrimary = () => {
    if (handoff) skipRestore.current = true;
    primary.onClick();
  };

  return (
    <div
      className="cth-store-details-scrim"
      // Close only when the press and the release both land on the scrim: a text-selection drag that ends here must not close it.
      onMouseDown={(e) => { scrimDown.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && scrimDown.current) onClose(); scrimDown.current = false; }}
      style={{ position: 'fixed', inset: 0, zIndex: 500, background: 'rgba(26, 19, 32, 0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}
    >
      <div
        ref={panelRef}
        className="cth-store-details-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={step ? `${titleId} ${stepId}` : titleId}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
        style={{ width: 600, maxWidth: '92vw', maxHeight: '88vh', display: 'flex', flexDirection: 'column', minHeight: 0, outline: 'none' }}
      >
        <PixelPanel variant="dialog" noPadding style={{ display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
          <header style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '16px 20px 12px', boxShadow: 'inset 0 -1px 0 var(--cth-ink-100)', fontFamily: 'var(--cth-font-ui)' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              {eyebrow && <div style={{ fontSize: 12, color: 'var(--cth-ink-500)', marginBottom: 2 }}>{eyebrow}</div>}
              <h2 id={titleId} style={{ margin: 0, fontSize: 18, lineHeight: '24px', fontWeight: 600, color: 'var(--cth-ink-900)', overflowWrap: 'anywhere' }}>{title}</h2>
            </div>
            <button
              type="button"
              data-details-close
              onClick={onClose}
              aria-label={t('shell.close', 'Fechar')}
              title={t('shell.close', 'Fechar')}
              style={{ flexShrink: 0, width: 28, height: 28, border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'transparent', cursor: 'pointer', color: 'var(--cth-ink-700)', fontSize: 14 }}
            >✕</button>
          </header>
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', scrollbarWidth: 'thin', padding: '14px 20px 16px', fontFamily: 'var(--cth-font-ui)', color: 'var(--cth-ink-900)' }}>
            {children}
          </div>
          <footer style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '10px 20px', boxShadow: 'inset 0 1px 0 var(--cth-ink-100)', background: 'var(--cth-cream-50)' }}>
            {step && <span id={stepId} style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-500)' }}>{step}</span>}
            <div style={{ flex: 1 }} />
            {extra && <PixelButton variant="ghost" size="md" onClick={extra.onClick}>{extra.label}</PixelButton>}
            <PixelButton variant="secondary" size="md" onClick={onClose}>{t('shell.close', 'Fechar')}</PixelButton>
            <PixelButton variant="primary" size="md" onClick={doPrimary} disabled={primary.disabled} dataAttrs={{ 'data-details-primary': '' }}>{primary.label}</PixelButton>
            {note && <span style={{ flexBasis: '100%', textAlign: 'right', fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-500)' }}>{note}</span>}
          </footer>
        </PixelPanel>
      </div>
    </div>
  );
}

/** A labelled block of the body. */
export function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ margin: '0 0 14px' }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--cth-ink-500)', marginBottom: 3 }}>{label}</div>
      <div style={{ fontSize: 14, lineHeight: '20px', overflowWrap: 'anywhere' }}>{children}</div>
    </div>
  );
}

/** The full briefing, preformatted and scrollable (focusable so the keyboard can scroll it). */
export function BriefingBox({ label, text }: { label: string; text: string }) {
  return (
    <pre
      tabIndex={0}
      role="region"
      aria-label={label}
      style={{
        margin: 0, padding: '10px 12px', maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
        background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', borderRadius: 'var(--cth-radius-md)',
        fontFamily: 'var(--cth-font-ui)', fontSize: 13, lineHeight: '19px', color: 'var(--cth-ink-900)'
      }}
    >{text}</pre>
  );
}

/** A note on a tinted ground (the draft notice, the file note). */
export function DetailNote({ children }: { children: ReactNode }) {
  return (
    <p style={{ margin: '0 0 14px', padding: '8px 10px', fontSize: 13, lineHeight: '18px', background: 'var(--cth-lemon-light)', borderRadius: 'var(--cth-radius-md)', color: 'var(--cth-ink-900)' }}>{children}</p>
  );
}

/** A link that opens in the system browser through the app's safe external-open path (https only). */
export function ExternalLink({ url, children }: { url: string; children?: ReactNode }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const safe = safeHttpsUrl(url);
  if (!safe) return <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 12 }}>{url}</span>;
  return (
    <>
    <button
      type="button"
      onClick={() => { setFailed(false); void window.cth.openExternal(safe).then((r) => { if (!r?.ok) setFailed(true); }, () => setFailed(true)); }}
      style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', textAlign: 'left', color: 'var(--cth-accent)', fontFamily: 'inherit', fontSize: 'inherit', textDecoration: 'underline', overflowWrap: 'anywhere' }}
    >{children ?? safe}</button>
    {failed && <span role="status" style={{ display: 'block', fontSize: 12, color: 'var(--cth-coral)' }}>{t('shell.detailsView.openFailed')}</span>}
    </>
  );
}

/** Rows from the pure model (shared/storeDetails), labelled through i18n. */
export function SummaryRows({ rows }: { rows: DetailRow[] }) {
  const { t } = useTranslation();
  return (
    <>
      {rows.map((r) => (
        <DetailField key={r.key} label={t(`shell.detailsView.${r.key}`)}>
          {r.key === 'homepage' ? <ExternalLink url={r.items[0].text} /> : r.valueKey ? t(`shell.detailsView.${r.valueKey}`) : (
            <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {r.items.map((it) => (
                <span key={it.text} style={{
                  padding: '1px 7px', borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-cream-200)',
                  boxShadow: it.consent ? 'inset 0 0 0 1px var(--cth-coral)' : 'inset 0 0 0 1px var(--cth-ink-100)',
                  fontFamily: r.mono ? 'var(--cth-font-mono)' : undefined, fontSize: r.mono ? 12 : 13
                }}>
                  {it.text}{it.consent ? ` (${t('shell.detailsView.mcpConsent')})` : ''}
                </span>
              ))}
            </span>
          )}
        </DetailField>
      ))}
    </>
  );
}
