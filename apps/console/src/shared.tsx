import { createContext, useContext, useId, useEffect, useRef, type ReactNode } from 'react'
import { ArrowRight, Box, Check, X } from 'lucide-react'
import type { Command, Snapshot, Tool } from '../../../packages/contracts/src'

export type Execute = (cmd: Command) => void
export type View = { data: Snapshot; execute: Execute }
export const date = (at: number) => new Date(at).toLocaleString()
export const duration = (ms: number | null) => (ms === null ? '—' : ms + ' ms')
export const number = (value: number) => value.toLocaleString()

export const Pending = createContext(false)
export function Dialog({
  title,
  children,
  close,
}: {
  title: string
  children: ReactNode
  close: () => void
}) {
  const titleId = useId()
  const busy = useContext(Pending)
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog ref={ref} onCancel={close} aria-labelledby={titleId} inert={busy}>
      <div className="line">
        <h2 id={titleId}>{title}</h2>
        <button type="button" aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}

export function ToolInfo({ tool }: { tool: Tool }) {
  return (
    <details>
      <summary>
        <code>{tool.alias}</code>
      </summary>
      <p>{tool.description || 'No description provided.'}</p>
      <small>Upstream name</small>
      <code>{tool.name}</code>
      <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
    </details>
  )
}

export function Status({ value }: { value: string }) {
  return (
    <span
      className={'badge ' + (['active', 'ok', 'success', 'enabled'].includes(value) ? 'good' : 'warn')}
    >
      {value}
    </span>
  )
}

export function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="empty">
      <Box />
      <h3>{title}</h3>
      {children}
    </div>
  )
}

export function Steps({
  data,
  navigate,
}: {
  data: Snapshot
  navigate: (page: 'Servers' | 'Profiles' | 'Security') => void
}) {
  const steps = [
    [
      'Security',
      'Add a backup passkey',
      'Keep access if you lose your primary device.',
      data.credentials.length > 1,
    ],
    [
      'Servers',
      'Inspect a server',
      'Review its tools before enabling the connection.',
      data.servers.some((s) => s.status === 'active'),
    ],
    [
      'Profiles',
      'Publish a profile',
      'Choose which read-only tools clients can use.',
      data.profiles.length > 0,
    ],
  ] as const
  return (
    <section>
      <div className="line">
        <h2>Set up your gateway</h2>
        <small>{steps.filter((step) => step[3]).length} of 3 complete</small>
      </div>
      {steps.map(([page, title, hint, done], i) => (
        <button className="step" key={page} onClick={() => navigate(page)}>
          <span className={done ? 'done' : ''}>{done ? <Check /> : i + 1}</span>
          <div>
            {title}
            <small>{hint}</small>
          </div>
          <ArrowRight />
        </button>
      ))}
    </section>
  )
}
