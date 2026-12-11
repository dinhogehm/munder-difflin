/**
 * Keys and secrets, as a vault: logins, cards, contacts and API keys, each
 * for every agent or the ones picked. Values are written through main
 * (main/vault.ts) and never read back: a form that leaves a secret field
 * blank keeps what is saved.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useStore } from '@/store/store';
import { SpritePortrait } from '../SpritePortrait';
import { ShellIcon } from '../shell/NuriaShell';
import type { VaultItemView, VaultKind, VaultSaveInput, VaultSummary } from '@shared/vault';

const FONT = 'var(--cth-font-ui)';
type Filter = 'all' | VaultKind;

const KIND_LABEL: Record<VaultKind, string> = { login: 'Logins', card: 'Cartões', contact: 'Contatos', apiKey: 'Chaves de API' };
const NEW_LABEL: Record<VaultKind, string> = { login: 'Novo login', card: 'Novo cartão', contact: 'Novos dados de contato', apiKey: 'Nova chave de API' };
const EDIT_LABEL: Record<VaultKind, string> = { login: 'Editar login', card: 'Editar cartão', contact: 'Editar dados de contato', apiKey: 'Editar chave de API' };
const MENU_LABEL: Record<VaultKind, string> = { login: 'Login', card: 'Cartão', contact: 'Dados de contato', apiKey: 'Chave de API' };

// ─── Icons (own drawings) ───────────────────────────────────────────────────
const Svg = ({ size = 18, children }: { size?: number; children: ReactNode }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
const Icon = {
  key: (s?: number) => <Svg size={s}><circle cx="8" cy="15" r="4" /><path d="m11 12 8-8M16 7l2 2M14 9l2 2" /></Svg>,
  card: (s?: number) => <Svg size={s}><rect x="3" y="5.5" width="18" height="13" rx="2" /><path d="M3 10h18M7 15h3" /></Svg>,
  person: (s?: number) => <Svg size={s}><circle cx="12" cy="8.5" r="3.5" /><path d="M5 19.5a7 7 0 0 1 14 0" /></Svg>,
  upload: (s?: number) => <Svg size={s}><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5" /><path d="M5 15v4h14v-4" /></Svg>,
  shield: (s?: number) => <Svg size={s}><path d="M12 3.5 19 6v5.5c0 4.3-3 7.6-7 9-4-1.4-7-4.7-7-9V6z" /><path d="m9 12 2 2 4-4" /></Svg>,
  more: (s?: number) => <Svg size={s}><path d="M6 12h.01M12 12h.01M18 12h.01" /></Svg>,
  close: (s?: number) => <Svg size={s}><path d="M6 6l12 12M18 6 6 18" /></Svg>,
  eye: (s?: number) => <Svg size={s}><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.8" /></Svg>,
  chevron: (s?: number) => <Svg size={s}><path d="m6 9 6 6 6-6" /></Svg>
};
const kindIcon = (k: VaultKind, s = 18) => (k === 'card' ? Icon.card(s) : k === 'contact' ? Icon.person(s) : Icon.key(s));

// ─── Small pieces ───────────────────────────────────────────────────────────
const btn = (variant: 'primary' | 'ghost' | 'quiet' | 'danger', disabled = false): CSSProperties => ({
  height: 34, padding: '0 14px', border: 'none', borderRadius: 'var(--cth-radius-md)', cursor: disabled ? 'default' : 'pointer',
  fontFamily: FONT, fontSize: 13, fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: disabled ? 0.55 : 1,
  ...(variant === 'primary' ? { background: 'var(--cth-accent, #2563EB)', color: '#FFFFFF' }
    : variant === 'danger' ? { background: 'var(--cth-coral)', color: '#FFFFFF' }
      : variant === 'ghost' ? { background: 'var(--cth-cream-200)', color: 'var(--cth-ink-900)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)' }
        : { background: 'transparent', color: 'var(--cth-ink-700, var(--cth-ink-900))' })
});

const inputStyle: CSSProperties = {
  width: '100%', boxSizing: 'border-box', height: 38, padding: '0 12px', border: 'none', outline: 'none',
  borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
  color: 'var(--cth-ink-900)', fontFamily: FONT, fontSize: 14
};

function Field({ label, hint, children, span = 2 }: { label: string; hint?: string; children: ReactNode; span?: 1 | 2 }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6, gridColumn: span === 2 ? '1 / -1' : undefined, fontFamily: FONT }}>
      <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--cth-ink-900)' }}>{label}</span>
      {children}
      {hint && <span style={{ fontSize: 12, color: 'var(--cth-ink-500)', lineHeight: 1.45 }}>{hint}</span>}
    </label>
  );
}

function TextInput(props: { value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean; type?: string; autoFocus?: boolean; inputMode?: 'numeric' | 'email' | 'tel' }) {
  return (
    <input
      value={props.value} onChange={(e) => props.onChange(e.target.value)} placeholder={props.placeholder} type={props.type ?? 'text'}
      autoFocus={props.autoFocus} inputMode={props.inputMode} spellCheck={false} autoComplete="off"
      style={{ ...inputStyle, fontFamily: props.mono ? 'var(--cth-font-mono, ui-monospace, monospace)' : FONT }}
    />
  );
}

/** A write-only field: empty means "keep what is saved". */
function SecretInput({ value, onChange, saved, placeholder }: { value: string; onChange: (v: string) => void; saved: boolean; placeholder?: string }) {
  const [show, setShow] = useState(false);
  return (
    <span style={{ position: 'relative', display: 'block' }}>
      <input
        value={value} onChange={(e) => onChange(e.target.value)} type={show ? 'text' : 'password'} spellCheck={false} autoComplete="new-password"
        placeholder={saved ? '•••••••• salvo — deixe em branco para manter' : placeholder}
        style={{ ...inputStyle, paddingRight: 40 }}
      />
      <button type="button" onClick={() => setShow((s) => !s)} aria-label={show ? 'Ocultar' : 'Mostrar'}
        style={{ position: 'absolute', right: 6, top: 5, width: 28, height: 28, border: 'none', background: 'transparent', color: 'var(--cth-ink-500)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
        {Icon.eye(17)}
      </button>
    </span>
  );
}

function Modal({ icon, title, onClose, children, footer, width = 520 }: { icon: ReactNode; title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal aria-label={title} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div style={{
        width, maxWidth: '100%', maxHeight: '90vh', display: 'flex', flexDirection: 'column', borderRadius: 'var(--cth-radius-xl, 16px)',
        background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100), 0 20px 60px rgba(0,0,0,0.35)', fontFamily: FONT
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '18px 20px 14px' }}>
          <span style={{ width: 36, height: 36, borderRadius: 'var(--cth-radius-md)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', color: 'var(--cth-ink-900)' }}>{icon}</span>
          <span style={{ flex: 1, fontSize: 16, fontWeight: 600, color: 'var(--cth-ink-900)' }}>{title}</span>
          <button onClick={onClose} aria-label="Fechar" style={{ ...btn('quiet'), width: 32, padding: 0, justifyContent: 'center' }}>{Icon.close(18)}</button>
        </div>
        <div className="cth-scroll-hidden" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 20px 18px' }}>{children}</div>
        {footer && <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, padding: '14px 20px', boxShadow: 'inset 0 1px 0 var(--cth-ink-100)' }}>{footer}</div>}
      </div>
    </div>
  );
}

type AgentLite = { id: string; name: string; character?: string };

function AgentFaces({ agents, max = 3 }: { agents: AgentLite[]; max?: number }) {
  return (
    <span style={{ display: 'inline-flex' }}>
      {agents.slice(0, max).map((a, i) => (
        <span key={a.id} style={{ marginLeft: i ? -6 : 0, display: 'inline-flex' }}><SpritePortrait character={a.character as never} size={20} /></span>
      ))}
    </span>
  );
}

function scopeLabel(scope: string[] | null, all: AgentLite[]): { text: string; faces: AgentLite[] } {
  if (!scope) return { text: 'Todos os agentes', faces: all };
  const picked = all.filter((a) => scope.includes(a.id));
  if (picked.length === 1) return { text: picked[0].name, faces: picked };
  return { text: `${scope.length} agentes`, faces: picked };
}

/** "Every agent" or a pick of them. */
function AgentPicker({ value, onChange, agents }: { value: string[] | null; onChange: (v: string[] | null) => void; agents: AgentLite[] }) {
  const [open, setOpen] = useState(false);
  const { text, faces } = scopeLabel(value, agents);
  const toggle = (id: string) => {
    const cur = value ?? agents.map((a) => a.id);
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    onChange(next.length === agents.length ? null : next);
  };
  return (
    <div style={{ position: 'relative' }}>
      <button type="button" onClick={() => setOpen((o) => !o)} style={{ ...inputStyle, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, cursor: 'pointer' }}>
        <AgentFaces agents={faces} /> <span>{text}</span> <span style={{ color: 'var(--cth-ink-500)', display: 'inline-flex' }}>{Icon.chevron(16)}</span>
      </button>
      {open && (
        <div style={{ position: 'absolute', left: 0, right: 0, bottom: 'calc(100% + 6px)', zIndex: 2, maxHeight: 260, overflowY: 'auto', padding: 6, borderRadius: 'var(--cth-radius-lg, 12px)', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100), 0 12px 30px rgba(0,0,0,0.3)' }}>
          <Check on={value === null} label="Todos os agentes" onClick={() => onChange(null)} />
          {agents.length === 0 && <div style={{ padding: '8px 10px', fontSize: 13, color: 'var(--cth-ink-500)' }}>Nenhum agente ainda.</div>}
          {agents.map((a) => (
            <Check key={a.id} on={value === null || value.includes(a.id)} label={a.name} face={<SpritePortrait character={a.character as never} size={22} />} onClick={() => toggle(a.id)} />
          ))}
          <div style={{ padding: '6px 10px 2px', fontSize: 12, color: 'var(--cth-ink-500)' }}>Agentes criados depois só recebem este item se “Todos os agentes” estiver marcado.</div>
        </div>
      )}
    </div>
  );
}

function Check({ on, label, onClick, face }: { on: boolean; label: string; onClick: () => void; face?: ReactNode }) {
  return (
    <button type="button" onClick={onClick} style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'transparent', cursor: 'pointer', color: 'var(--cth-ink-900)', fontFamily: FONT, fontSize: 14, textAlign: 'left' }}>
      <span style={{ width: 18, height: 18, borderRadius: 5, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: on ? 'var(--cth-accent, #2563EB)' : 'transparent', boxShadow: on ? 'none' : 'inset 0 0 0 1.5px var(--cth-ink-300, var(--cth-ink-500))', color: '#fff', fontSize: 12 }}>{on ? '✓' : ''}</span>
      {face}
      <span>{label}</span>
    </button>
  );
}

// ─── Forms ──────────────────────────────────────────────────────────────────
type Draft = Record<string, string>;
const EMPTY: Record<VaultKind, Draft> = {
  login: { site: '', username: '', password: '', totpKey: '', notes: '' },
  card: { label: '', holder: '', number: '', exp: '', cvc: '', billingContactId: '' },
  contact: { label: '', fullName: '', address1: '', address2: '', city: '', region: '', postalCode: '', country: '', phone: '', email: '' },
  apiKey: { name: '', value: '', notes: '' }
};

const COUNTRIES = ['Brasil', 'Portugal', 'Estados Unidos', 'Argentina', 'Chile', 'Colômbia', 'México', 'Uruguai', 'Paraguai', 'Peru', 'Espanha', 'Reino Unido', 'Alemanha', 'França', 'Itália', 'Canadá', 'Japão'];

function ItemForm({ kind, editing, contacts, agents, onClose, onSaved }: {
  kind: VaultKind; editing: VaultItemView | null; contacts: VaultSummary[]; agents: AgentLite[];
  onClose: () => void; onSaved: () => void;
}) {
  const [d, setD] = useState<Draft>(() => {
    if (!editing) return { ...EMPTY[kind] };
    const e = editing as unknown as Record<string, unknown>;
    const base: Draft = { ...EMPTY[kind] };
    for (const k of Object.keys(base)) if (typeof e[k] === 'string') base[k] = e[k] as string;
    if (editing.kind === 'card') base.exp = editing.expMonth ? `${editing.expMonth}/${editing.expYear.slice(-2)}` : '';
    return base;
  });
  const [scope, setScope] = useState<string[] | null>(editing ? editing.agents : null);
  const [twoStep, setTwoStep] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: string) => (v: string) => setD((x) => ({ ...x, [k]: v }));
  const saved = (flag: 'hasPassword' | 'hasTotp' | 'hasNumber' | 'hasCvc' | 'hasValue'): boolean =>
    !!editing && !!(editing as unknown as Record<string, unknown>)[flag];

  const save = async () => {
    setBusy(true); setError(null);
    let input: VaultSaveInput;
    if (kind === 'card') {
      const m = /^\s*(\d{1,2})\s*\/\s*(\d{2}|\d{4})\s*$/.exec(d.exp);
      input = { kind, id: editing?.id, agents: scope, label: d.label, holder: d.holder, number: d.number, cvc: d.cvc, billingContactId: d.billingContactId,
        expMonth: m ? m[1].padStart(2, '0') : '', expYear: m ? m[2] : '' };
    } else {
      input = { ...d, kind, id: editing?.id, agents: scope } as VaultSaveInput;
    }
    try {
      const r = await window.cth.vaultSave(input);
      if (r.ok) { onSaved(); return; }
      setError(r.error);
    } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  const grid: CSSProperties = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 };
  return (
    <Modal icon={kindIcon(kind, 20)} title={editing ? EDIT_LABEL[kind] : NEW_LABEL[kind]} onClose={onClose}
      footer={<>
        {error && <span role="alert" style={{ flex: 1, fontSize: 13, color: 'var(--cth-coral)' }}>{error}</span>}
        <button onClick={onClose} style={btn('quiet')}>Cancelar</button>
        <button onClick={() => void save()} disabled={busy} style={btn('primary', busy)}>{busy ? 'Salvando…' : 'Salvar'}</button>
      </>}>
      <div style={grid}>
        {kind === 'login' && <>
          <Field label="Site"><TextInput value={d.site} onChange={set('site')} placeholder="example.com" autoFocus={!editing} /></Field>
          <Field label="Usuário ou e-mail"><TextInput value={d.username} onChange={set('username')} placeholder="nome@example.com" /></Field>
          <Field label="Senha"><SecretInput value={d.password} onChange={set('password')} saved={saved('hasPassword')} /></Field>
          <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 12, padding: 12, borderRadius: 'var(--cth-radius-lg, 12px)', background: 'var(--cth-cream-200)' }}>
            <span style={{ width: 34, height: 34, borderRadius: 'var(--cth-radius-md)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', color: 'var(--cth-ink-900)' }}>{Icon.shield(18)}</span>
            <span style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--cth-ink-900)' }}>Código de duas etapas</span>
              <span style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{saved('hasTotp') || d.totpKey ? 'Ativado. O app gera o código quando o agente precisar.' : 'Desativado. O agente pede o código a você.'}</span>
            </span>
            <button type="button" onClick={() => setTwoStep((x) => !x)} style={btn('ghost')}>{twoStep ? 'Ocultar' : saved('hasTotp') ? 'Trocar' : 'Configurar'}</button>
          </div>
          {twoStep && <Field label="Chave de configuração" hint="A chave que o site mostra ao ativar o app autenticador (ou o link otpauth:// do QR code).">
            <SecretInput value={d.totpKey} onChange={set('totpKey')} saved={saved('hasTotp')} placeholder="JBSW Y3DP EHPK 3PXP" />
          </Field>}
          <Field label="Notas"><textarea value={d.notes} onChange={(e) => set('notes')(e.target.value)} rows={3} style={{ ...inputStyle, height: 'auto', padding: 10, resize: 'vertical' }} /></Field>
        </>}

        {kind === 'card' && <>
          <Field label="Rótulo"><TextInput value={d.label} onChange={set('label')} placeholder="Cartão da empresa" autoFocus={!editing} /></Field>
          <Field label="Nome no cartão"><TextInput value={d.holder} onChange={set('holder')} /></Field>
          <Field label="Número do cartão">
            <SecretInput value={d.number} onChange={(v) => set('number')(v.replace(/[^\d ]/g, ''))} saved={saved('hasNumber')} placeholder="1234 5678 9012 3456" />
          </Field>
          <Field label="Validade" span={1}><TextInput value={d.exp} onChange={set('exp')} placeholder="MM/AA" inputMode="numeric" /></Field>
          <Field label="Código de segurança" span={1}><SecretInput value={d.cvc} onChange={(v) => set('cvc')(v.replace(/\D/g, '').slice(0, 4))} saved={saved('hasCvc')} /></Field>
          <Field label="Endereço de cobrança">
            <select value={d.billingContactId} onChange={(e) => set('billingContactId')(e.target.value)} style={inputStyle}>
              <option value="">Nenhum</option>
              {contacts.map((c) => <option key={c.id} value={c.id}>{c.title}{c.subtitle ? ` — ${c.subtitle}` : ''}</option>)}
            </select>
          </Field>
        </>}

        {kind === 'contact' && <>
          <Field label="Rótulo" span={1}><TextInput value={d.label} onChange={set('label')} placeholder="Casa" autoFocus={!editing} /></Field>
          <Field label="Nome completo" span={1}><TextInput value={d.fullName} onChange={set('fullName')} /></Field>
          <Field label="Endereço"><TextInput value={d.address1} onChange={set('address1')} /></Field>
          <Field label="Complemento"><TextInput value={d.address2} onChange={set('address2')} /></Field>
          <Field label="Cidade" span={1}><TextInput value={d.city} onChange={set('city')} /></Field>
          <Field label="Estado ou região" span={1}><TextInput value={d.region} onChange={set('region')} /></Field>
          <Field label="CEP ou código postal" span={1}><TextInput value={d.postalCode} onChange={set('postalCode')} /></Field>
          <Field label="País" span={1}>
            <select value={d.country} onChange={(e) => set('country')(e.target.value)} style={inputStyle}>
              <option value="">Escolha um país</option>
              {[...new Set([...(d.country && !COUNTRIES.includes(d.country) ? [d.country] : []), ...COUNTRIES])].map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </Field>
          <Field label="Telefone" span={1}><TextInput value={d.phone} onChange={set('phone')} inputMode="tel" /></Field>
          <Field label="Endereço de e-mail" span={1}><TextInput value={d.email} onChange={set('email')} inputMode="email" /></Field>
        </>}

        {kind === 'apiKey' && <>
          <Field label="Nome da variável" hint="A variável de ambiente que um programa lê. Os agentes encontram a chave por este nome.">
            <TextInput value={d.name} onChange={(v) => set('name')(v.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} placeholder="SENDGRID_API_KEY" mono autoFocus={!editing} />
          </Field>
          <Field label="Chave de API"><SecretInput value={d.value} onChange={set('value')} saved={saved('hasValue')} /></Field>
          <Field label="Notas"><textarea value={d.notes} onChange={(e) => set('notes')(e.target.value)} rows={3} style={{ ...inputStyle, height: 'auto', padding: 10, resize: 'vertical' }} /></Field>
        </>}

        <Field label="Agentes"><AgentPicker value={scope} onChange={setScope} agents={agents} /></Field>
      </div>
    </Modal>
  );
}

function ImportCsv({ agents, onClose, onDone }: { agents: AgentLite[]; onClose: () => void; onDone: () => void }) {
  const [scope, setScope] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const pick = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await window.cth.vaultImportCsv(scope);
      if (r.ok) {
        setMsg({ ok: true, text: `${r.value.added} ${r.value.added === 1 ? 'login importado' : 'logins importados'}${r.value.skipped ? `, ${r.value.skipped} ${r.value.skipped === 1 ? 'linha ignorada' : 'linhas ignoradas'} (repetidas, sem senha ou de outro tipo)` : ''}.` });
        onDone();
      } else if (!r.canceled) setMsg({ ok: false, text: r.error });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
    setBusy(false);
  };
  return (
    <Modal icon={Icon.upload(20)} title="Importar logins de um arquivo CSV" onClose={onClose} width={500}
      footer={<>
        <button onClick={onClose} style={btn('quiet')}>{msg?.ok ? 'Fechar' : 'Cancelar'}</button>
        <button onClick={() => void pick()} disabled={busy} style={btn('primary', busy)}>{busy ? 'Importando…' : 'Escolher arquivo CSV'}</button>
      </>}>
      <p style={{ margin: '0 0 14px', fontSize: 14, lineHeight: 1.55, color: 'var(--cth-ink-500)' }}>
        Use a exportação de senhas do Chrome, Edge, Firefox, Safari, Senhas da Apple, 1Password, Bitwarden, LastPass ou Proton Pass.
        O arquivo é lido neste computador e não é enviado. Depois de importar, apague o CSV: ele guarda as senhas sem proteção.
      </p>
      <Field label="Agentes que podem usar os logins importados"><AgentPicker value={scope} onChange={setScope} agents={agents} /></Field>
      {msg && <p role="status" style={{ margin: '14px 0 0', fontSize: 13, color: msg.ok ? 'var(--cth-ink-900)' : 'var(--cth-coral)' }}>{msg.text}</p>}
    </Modal>
  );
}

function ConfirmDelete({ item, onClose, onDone }: { item: VaultSummary; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    const r = await window.cth.vaultRemove(item.id).catch((e: Error) => ({ ok: false as const, error: e.message }));
    if (r.ok) onDone(); else { setError(r.error); setBusy(false); }
  };
  return (
    <Modal icon={kindIcon(item.kind, 20)} title="Excluir item" onClose={onClose} width={440}
      footer={<>
        {error && <span role="alert" style={{ flex: 1, fontSize: 13, color: 'var(--cth-coral)' }}>{error}</span>}
        <button onClick={onClose} style={btn('quiet')}>Cancelar</button>
        <button onClick={() => void go()} disabled={busy} style={btn('danger', busy)}>Excluir</button>
      </>}>
      <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55, color: 'var(--cth-ink-900)' }}>
        Excluir <strong>{item.title}</strong>? Os agentes deixam de usar este item na hora. Não dá para desfazer.
      </p>
    </Modal>
  );
}

// ─── The screen ─────────────────────────────────────────────────────────────
export function VaultScreen() {
  const storeAgents = useStore((s) => s.agents);
  const agents: AgentLite[] = useMemo(
    () => storeAgents.map((a) => ({ id: a.id, name: a.name, character: (a as { character?: string }).character })),
    [storeAgents]
  );
  const [items, setItems] = useState<VaultSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState(false);
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  const [form, setForm] = useState<{ kind: VaultKind; editing: VaultItemView | null } | null>(null);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState<VaultSummary | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await window.cth.vaultList();
      if (r.ok) { setItems(r.value); setLoadError(null); } else setLoadError(r.error);
    } catch (e) { setLoadError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!menu && !rowMenu) return;
    const close = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node)) { setMenu(false); setRowMenu(null); } };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [menu, rowMenu]);

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, login: 0, card: 0, contact: 0, apiKey: 0 };
    for (const i of items ?? []) { c.all++; c[i.kind]++; }
    return c;
  }, [items]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (items ?? []).filter((i) => (filter === 'all' || i.kind === filter) && (!q || `${i.title} ${i.subtitle}`.toLowerCase().includes(q)));
  }, [items, filter, query]);

  const openEdit = async (it: VaultSummary) => {
    setRowMenu(null);
    const r = await window.cth.vaultView(it.id).catch(() => null);
    if (r?.ok) setForm({ kind: it.kind, editing: r.value });
  };

  return (
    <div style={{ fontFamily: FONT, color: 'var(--cth-ink-900)', paddingTop: 14 }} data-vault>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 20 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 600 }}>Itens salvos</div>
          <p style={{ margin: '6px 0 0', fontSize: 13, lineHeight: 1.55, color: 'var(--cth-ink-500)', maxWidth: 720 }}>
            Cada item vale para os agentes que você escolher. Tudo fica criptografado no chaveiro deste computador, e senhas,
            números de cartão e chaves nunca são mostrados de novo. As chaves de API chegam aos agentes como variáveis de ambiente.
            Com o app “Navegador com cofre” ligado, o app preenche logins, códigos de duas etapas e cartões na página para o agente,
            sem ele ver os valores; cartão só com a sua permissão em cada site.
          </p>
        </div>
        <div ref={menu ? menuRef : undefined} style={{ position: 'relative', flexShrink: 0 }}>
          <button onClick={() => setMenu((m) => !m)} style={btn('primary')} aria-haspopup="menu" aria-expanded={menu}>
            Novo item <span style={{ display: 'inline-flex' }}>{Icon.chevron(15)}</span>
          </button>
          {menu && (
            <div role="menu" style={{ position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 5, width: 230, padding: 6, borderRadius: 'var(--cth-radius-lg, 12px)', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100), 0 12px 30px rgba(0,0,0,0.3)' }}>
              {(['login', 'card', 'contact', 'apiKey'] as VaultKind[]).map((k) => (
                <MenuItem key={k} icon={kindIcon(k, 17)} label={MENU_LABEL[k]} onClick={() => { setMenu(false); setForm({ kind: k, editing: null }); }} />
              ))}
              <div style={{ height: 1, margin: '6px 4px', background: 'var(--cth-ink-100)' }} />
              <MenuItem icon={Icon.upload(17)} label="Importar de CSV" onClick={() => { setMenu(false); setImporting(true); }} />
            </div>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '16px 0 12px', flexWrap: 'wrap' }}>
        <div role="tablist" style={{ display: 'inline-flex', gap: 2, padding: 3, borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-cream-200)' }}>
          {(['all', 'login', 'card', 'contact', 'apiKey'] as Filter[]).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} onClick={() => setFilter(f)} style={{
              height: 30, padding: '0 12px', border: 'none', borderRadius: 6, cursor: 'pointer', fontFamily: FONT, fontSize: 13, fontWeight: 500,
              background: filter === f ? 'var(--cth-cream-100)' : 'transparent', color: filter === f ? 'var(--cth-ink-900)' : 'var(--cth-ink-500)',
              boxShadow: filter === f ? 'inset 0 0 0 1px var(--cth-ink-100)' : 'none'
            }}>
              {f === 'all' ? 'Todos' : KIND_LABEL[f]} <span style={{ marginLeft: 4, color: 'var(--cth-ink-500)' }}>{counts[f]}</span>
            </button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 34, padding: '0 10px', borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-cream-200)', color: 'var(--cth-ink-500)', width: 240 }}>
          {ShellIcon.search(15)}
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Pesquisar no cofre" aria-label="Pesquisar no cofre"
            style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', color: 'var(--cth-ink-900)', fontFamily: FONT, fontSize: 13 }} />
        </label>
      </div>

      {loadError && <p role="alert" style={{ fontSize: 13, color: 'var(--cth-coral)' }}>Não foi possível abrir o cofre: {loadError}</p>}
      {items && shown.length === 0 && !loadError && (
        <div style={{ padding: '36px 16px', textAlign: 'center', fontSize: 13, color: 'var(--cth-ink-500)', borderRadius: 'var(--cth-radius-lg, 12px)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)' }}>
          {items.length === 0 ? 'Nada salvo ainda. Use “Novo item” para adicionar um login, cartão, contato ou chave de API.' : 'Nenhum item encontrado.'}
        </div>
      )}
      {shown.length > 0 && (
        <div style={{ borderRadius: 'var(--cth-radius-lg, 12px)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', overflow: 'visible' }}>
          {shown.map((it, i) => {
            const s = scopeLabel(it.agents, agents);
            return (
              <div key={it.id} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 14px', boxShadow: i ? 'inset 0 1px 0 var(--cth-ink-100)' : 'none' }}>
                <span style={{ width: 38, height: 38, flexShrink: 0, borderRadius: 'var(--cth-radius-md)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', color: 'var(--cth-ink-900)', fontWeight: 600, fontSize: 15 }}>
                  {it.kind === 'login' ? (it.title.replace(/^https?:\/\//, '')[0] ?? 'L').toUpperCase() : kindIcon(it.kind, 18)}
                </span>
                <button onClick={() => void openEdit(it)} style={{ flex: 1, minWidth: 0, textAlign: 'left', border: 'none', background: 'transparent', cursor: 'pointer', padding: 0, fontFamily: FONT }}>
                  <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--cth-ink-900)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{it.title}</div>
                  <div style={{ fontSize: 13, color: 'var(--cth-ink-500)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {it.kind === 'apiKey' ? 'Chave de API' : [it.subtitle, it.kind === 'login' ? null : MENU_LABEL[it.kind]].filter(Boolean).join(' · ')}
                  </div>
                </button>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, height: 32, padding: '0 12px', borderRadius: 'var(--cth-radius-md)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', fontSize: 13, flexShrink: 0 }}>
                  <AgentFaces agents={s.faces} /> {s.text}
                </span>
                <div ref={rowMenu === it.id ? menuRef : undefined} style={{ position: 'relative' }}>
                  <button onClick={() => setRowMenu(rowMenu === it.id ? null : it.id)} aria-label={`Ações de ${it.title}`} style={{ ...btn('quiet'), width: 32, padding: 0, justifyContent: 'center' }}>{Icon.more(18)}</button>
                  {rowMenu === it.id && (
                    <div role="menu" style={{ position: 'absolute', right: 0, top: 'calc(100% + 4px)', zIndex: 5, width: 160, padding: 6, borderRadius: 'var(--cth-radius-lg, 12px)', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100), 0 12px 30px rgba(0,0,0,0.3)' }}>
                      <MenuItem label="Editar" onClick={() => void openEdit(it)} />
                      <MenuItem label="Excluir" danger onClick={() => { setRowMenu(null); setDeleting(it); }} />
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {form && <ItemForm kind={form.kind} editing={form.editing} agents={agents} contacts={(items ?? []).filter((i) => i.kind === 'contact')}
        onClose={() => setForm(null)} onSaved={() => { setForm(null); void load(); }} />}
      {importing && <ImportCsv agents={agents} onClose={() => setImporting(false)} onDone={() => void load()} />}
      {deleting && <ConfirmDelete item={deleting} onClose={() => setDeleting(null)} onDone={() => { setDeleting(null); void load(); }} />}
    </div>
  );
}

function MenuItem({ icon, label, onClick, danger }: { icon?: ReactNode; label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button role="menuitem" onClick={onClick} style={{
      width: '100%', display: 'flex', alignItems: 'center', gap: 10, height: 36, padding: '0 10px', border: 'none', borderRadius: 'var(--cth-radius-md)',
      background: 'transparent', cursor: 'pointer', fontFamily: FONT, fontSize: 14, color: danger ? 'var(--cth-coral)' : 'var(--cth-ink-900)', textAlign: 'left'
    }}
      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--cth-cream-200)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}>
      {icon && <span style={{ display: 'inline-flex', color: 'var(--cth-ink-500)' }}>{icon}</span>}
      {label}
    </button>
  );
}
