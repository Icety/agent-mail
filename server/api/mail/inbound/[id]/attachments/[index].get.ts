import { setResponseHeaders } from 'h3'
import { z } from 'zod'
import { mailHandler, mailId } from '../../../../../utils/mail-handler'
import { requireMailInbound } from '../../../../../utils/mail-host'

const params = z.object({ index: z.coerce.number().int().min(0) })

export default mailHandler('owner', async event => {
  const { index } = await getValidatedRouterParams(event, params.parse)
  const file = await requireMailInbound().attachment(mailId(event), index)
  setResponseHeaders(event, {
    'Content-Type': file.contentType,
    'Content-Disposition': `${file.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.filename.toWellFormed()).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  })
  return file.bytes
})
