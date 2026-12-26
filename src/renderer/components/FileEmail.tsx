import { useMemo, useState, type JSX } from 'react'
import type { EmailPreview } from '../../main/file-email.js'
import { formatFileSize, type TextViewer } from '../file-viewers.js'

interface Props {
  email: EmailPreview
  disabled?: boolean
  viewer: TextViewer | null
  openAttachment(index: number): Promise<void>
}

export function FileEmail({ email, viewer, openAttachment, disabled }: Props): JSX.Element {
  const [opening, setOpening] = useState(false)
  const srcDoc = useMemo(() => viewer && email.html ? viewer.email(email.html) : null, [email.html, viewer])
  const headers = [['From', email.from], ['To', email.to], ['Cc', email.cc], ['Date', email.date], ['Subject', email.subject]] as const
  return <div className="file-email">
    <dl className="file-email-headers" aria-label="Email headers">
      {headers.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd><bdi>{value}</bdi></dd></div>)}
    </dl>
    {email.attachments.length > 0 && <section className="file-email-attachments" aria-label="Attachments">
      <h2>Attachments</h2>
      <ul>
        {email.attachments.map((attachment, index) => <li key={index}>
          <bdi>{attachment.name}</bdi><span>{formatFileSize(attachment.size)}</span>
          {attachment.openable && <button type="button" disabled={disabled || opening}
            aria-label={`Open ${attachment.name} with default app`}
            onClick={() => {
              setOpening(true)
              void openAttachment(index).finally(() => setOpening(false))
            }}>Open with default app</button>}
        </li>)}
      </ul>
    </section>}
    {email.bodyLimited && <p className="file-email-note">Some of the message body was omitted. Open Source to see the full message.</p>}
    {srcDoc
      ? <iframe className="file-email-frame" title="Email body" sandbox="" srcDoc={srcDoc} />
      : email.plain.trim()
        ? <pre className="file-email-plain">{email.plain}</pre>
        : <p className="file-email-note">{email.html && !viewer ? 'Opening…' : 'This email has no displayable message body.'}</p>}
  </div>
}
