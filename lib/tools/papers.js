import { textOut } from '../runtime.js'
import { paperExtract, paperFetch, paperSearch, pdfTextFile, readPaper } from '../paperlib.js'
import { algoCaseAudit, algoExtractContract } from '../caselib.js'

export default function papersTools({ cfg }) {
  return [
  // --- tool: paper search ---
  {
    name: 'openfoam_paper_search',
    description: 'Search academic papers via Semantic Scholar + arXiv (merged, deduped by title). Returns title/authors/year/venue/citations/DOI/arXiv/PDF. Better than web_search for finding the original paper of an algorithm.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, top_k: { type: 'number' } },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => paperSearch(cfg, args),
  },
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
    description: 'Extract the WHOLE text of a PDF into a .txt file (pdftotext -layout, pymupdf fallback) and return the path plus a short preview. Use this before reading a paper you will quote several times: `read` refuses a PDF as binary, and openfoam_read_paper returns sections truncated per section. Read the result with the harness read tool (offset/limit by line); for numbered equations, tables and numeric parameters use openfoam_paper_extract on the PDF.',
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
    description: 'Read a PDF and split it into sections (abstract/introduction/methods/results/conclusion/references); optional focus returns matching passages. Sections are truncated per section — for the whole text of a paper you will quote several times use openfoam_pdf_text (writes the full .txt), and for numbered equations/tables/parameters use openfoam_paper_extract.',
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
  // --- tool: extract from a paper ---
  {
    name: 'openfoam_paper_extract',
    description: 'Heuristically extract numbered equations, tables and numeric parameters from a PDF (grounded — nothing invented). With verify:true it also sanity-checks the extracted parameters (finite values, expected units), so a table can be trusted before it reaches a dictionary. Use openfoam_read_paper for the section text and openfoam_pdf_text for the whole text.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        focus: { type: 'string' },
        verify: { type: 'boolean', description: 'Also validate the extracted parameters: non-empty finite values, and every expected_units key present with a known unit.' },
        expected_units: { type: 'object', description: 'With verify: {parameter: unit} map checked against the extracted parameters.' },
      },
      required: ['path'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const out = await paperExtract(cfg, args)
      if (args.verify !== true || !out || out.ok === false) return out
      // paperExtract returns params as [{name, value, unit}]; the validator wants
      // a name -> value map, so keep the numeric ones and skip the rest.
      const map = {}
      if (Array.isArray(out.params)) {
        for (const p of out.params) {
          if (!p || !p.name) continue
          const v = Number(p.value)
          if (Number.isFinite(v)) map[p.name] = v
        }
      } else if (out.parameters && typeof out.parameters === 'object') {
        Object.assign(map, out.parameters)
      }
      const params = map
      const expectedUnits = args.expected_units || {}
      const issues = []
      for (const [k, v] of Object.entries(params)) {
        if (v == null || v === '') issues.push({ param: k, issue: 'empty value' })
        else if (typeof v === 'number' && !Number.isFinite(v)) issues.push({ param: k, issue: 'non-finite value' })
      }
      const KNOWN = new Set(['m', 's', 'm/s', 'm2/s', '1/s', 'kg/m3', 'kg/s', 'pa', 'k', 'j/kg', 'w/m2', '-', ''])
      for (const [k, u] of Object.entries(expectedUnits)) {
        if (!(k in params)) issues.push({ param: k, issue: `expected unit ${u}, but the parameter is missing` })
        else if (!KNOWN.has(String(u).toLowerCase())) issues.push({ param: k, issue: `unknown unit ${u}` })
      }
      return { ...out, verify: { pass: issues.length === 0, issues, checked: Object.keys(params).length } }
    },
  },
  // --- tool: four-step step 1 ---
  {
    name: 'openfoam_algo_extract_contract',
    description: 'Heuristically extract an algorithm contract (inputs/outputs/equations/governing_type/assumptions) from an OpenFOAM .H/.C/.py or workspace file. Step 1 of the four-step method.',
    parameters: {
      type: 'object',
      properties: { source_file: { type: 'string' }, algorithm_name: { type: 'string' } },
      required: ['source_file'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => algoExtractContract(cfg, args),
  },
  // --- tool: four-step step 3 ---
  {
    name: 'openfoam_algo_case_audit',
    description: 'Compare an algorithm contract (step 1) with case facts (step 2), list mismatches. Entering step 4 while mismatches are non-empty is forbidden.',
    parameters: {
      type: 'object',
      properties: { contract: { type: 'object' }, case_facts: { type: 'object' } },
      required: ['contract', 'case_facts'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    execute: async (args) => algoCaseAudit(args),
  },
  ]
}
