import { textOut } from '../runtime.js'
import { paperFetch, pdfTextFile, readPaper } from '../paperlib.js'

export default function papersTools({ cfg }) {
  return [
  // --- tool: paper fetch ---
  {
    name: 'openfoam_paper_fetch',
    description: 'Fetch paper details by DOI / ARXIV:<id> / S2 paperId (abstract, tldr, references, OA PDF link). download=true saves the OA PDF to <session workspace>/downloads/papers/.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' }, download: { type: 'boolean' }, max_refs: { type: 'number' } },
      required: ['id'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    execute: async (args) => paperFetch(cfg, args),
  },
  // --- tool: whole PDF text to a file ---
  {
    name: 'openfoam_pdf_text',
    description: 'Extract the WHOLE text of a PDF into a .txt file (pdftotext -layout, pymupdf fallback) and return the path plus a short preview. Use this before reading a paper you will quote several times: `read` refuses a PDF as binary, and openfoam_read_paper returns sections truncated per section. Read the result with the harness read tool (offset/limit by line); for numbered equations and tables, read the relevant lines there.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'PDF file; a relative path resolves against the session workspace.' },
        pages: { type: 'string', description: 'Optional range: "7" for one page, "3-9", or "12-" to the end. Omit for the whole document.' },
        out: { type: 'string', description: 'Where to write the text. Default: the PDF path with .txt instead of .pdf.' },
        preview: { type: 'number', description: 'Characters of preview to return (default 3000, max 20000).' },
      },
      required: ['path'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 180000,
    isConcurrencySafe: () => true,
    execute: async (args) => pdfTextFile(cfg, args),
  },
  // --- tool: read a paper ---
  {
    name: 'openfoam_read_paper',
    description: 'Read a PDF and split it into sections (abstract/introduction/methods/results/conclusion/references); optional focus returns matching passages. Sections are truncated per section — for the whole text of a paper you will quote several times use openfoam_pdf_text (writes the full .txt), and for numbered equations/tables openfoam_pdf_text (full .txt) and read the region there.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, focus: { type: 'string' } },
      required: ['path'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    execute: async (args) => readPaper(cfg, args),
  },
  ]
}
