import { Worker } from 'node:worker_threads'
import { getConfig } from '../config.ts'

export interface PdfPageText {
  page: number
  text: string
}

export class PdfTextError extends Error {
  readonly status: number
  readonly code: string

  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'PdfTextError'
    this.code = code
    this.status = status
  }
}

interface WorkerResponse {
  ok: boolean
  pages?: PdfPageText[]
  code?: string
  message?: string
}

export async function extractPdfText(
  pdf: Buffer,
  options = {
    maxPages: getConfig().legal.pdfMaxPages,
    maxTextChars: getConfig().legal.pdfMaxTextChars,
    timeoutMs: getConfig().legal.pdfParseTimeoutMs,
  },
): Promise<PdfPageText[]> {
  if (pdf.length < 5 || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new PdfTextError('invalid_pdf', 'Upload must be a valid PDF file.')
  }
  const data = Uint8Array.from(pdf)
  const worker = new Worker(new URL('./pdfTextWorker.ts', import.meta.url), {
    workerData: { data, maxPages: options.maxPages, maxTextChars: options.maxTextChars },
    transferList: [data.buffer],
    execArgv: import.meta.url.endsWith('.ts') ? ['--import=tsx'] : [],
  })
  let timer: NodeJS.Timeout | undefined
  try {
    const result = await new Promise<WorkerResponse>((resolve, reject) => {
      timer = setTimeout(() => {
        void worker.terminate()
        reject(new PdfTextError('timeout', 'PDF text extraction timed out.', 504))
      }, options.timeoutMs)
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', (code) => {
        if (code !== 0) reject(new Error(`PDF parser worker exited with code ${code}.`))
      })
    })
    if (!result.ok || !result.pages) {
      const code = result.code ?? 'invalid_pdf'
      const status = code === 'text_too_long' || code === 'too_many_pages' ? 413 : 400
      const message = code === 'encrypted_pdf'
        ? 'Password-protected PDFs are not supported.'
        : result.message ?? 'Could not parse PDF.'
      throw new PdfTextError(code, message, status)
    }
    return result.pages
  } catch (error) {
    if (error instanceof PdfTextError) throw error
    throw new PdfTextError('parser_failure', 'PDF text extraction is temporarily unavailable.', 503)
  } finally {
    if (timer) clearTimeout(timer)
    await worker.terminate().catch(() => undefined)
  }
}
