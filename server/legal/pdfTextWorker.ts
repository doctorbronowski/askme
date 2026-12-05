import { parentPort, workerData } from 'node:worker_threads'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'

interface PdfWorkerInput {
  data: Uint8Array
  maxPages: number
  maxTextChars: number
}

const input = workerData as PdfWorkerInput

async function extract() {
  const loadingTask = getDocument({
    data: input.data,
    useSystemFonts: true,
  })
  const document = await loadingTask.promise
  try {
    if (document.numPages > input.maxPages) {
      throw Object.assign(new Error(`PDF exceeds the ${input.maxPages}-page limit.`), { code: 'too_many_pages' })
    }
    const pages: Array<{ page: number; text: string }> = []
    let totalChars = 0
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber)
      const content = await page.getTextContent()
      const text = content.items.map((item) => {
        if (!('str' in item)) return ''
        return `${item.str}${'hasEOL' in item && item.hasEOL ? '\n' : ' '}`
      }).join('')
      totalChars += text.length
      if (totalChars > input.maxTextChars) {
        throw Object.assign(new Error(`PDF text exceeds the ${input.maxTextChars}-character limit.`), { code: 'text_too_long' })
      }
      pages.push({ page: pageNumber, text })
      page.cleanup()
    }
    if (!pages.some(({ text }) => text.trim())) {
      throw Object.assign(new Error('PDF contains no extractable text; scanned PDFs are not supported.'), { code: 'no_text' })
    }
    return pages
  } finally {
    await loadingTask.destroy()
  }
}

extract().then(
  (pages) => parentPort?.postMessage({ ok: true, pages }),
  (error: unknown) => {
    const message = error instanceof Error ? error.message : 'Could not parse PDF.'
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String(error.code)
      : /password|encrypted/i.test(message)
      ? 'encrypted_pdf'
      : 'invalid_pdf'
    parentPort?.postMessage({ ok: false, code, message })
  },
)
