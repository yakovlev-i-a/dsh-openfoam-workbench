// openfoam_field_edit: the field-level edits a dictionary tool cannot express —
// a nonuniform internalField assigned per connected mesh component (the three
// hot balls), a uniform internal value, or one patch boundary type/value with
// the rest of the block (a nonuniform list, Tnbr, kappaMethod) kept.
import { existsSync } from 'node:fs'
import { resolveCase, textOut } from '../runtime.js'
import { caseRegions } from '../of-case.js'
import { setFieldByComponent, setFieldPatchBc, setFieldUniform, zeroFieldsOf } from '../fieldops.js'

function regionOf(cfg, dir, args) {
  const regions = caseRegions(dir)
  if (args.region) return { ok: true, region: String(args.region), regions }
  if (regions.length > 1) return { ok: false, error: `multi-region case: pass region (one of ${regions.join(', ')})`, regions }
  return { ok: true, region: regions[0] || '', regions }
}

export default function fieldEditTools({ cfg }) {
  return [
    {
      name: 'openfoam_field_edit',
      description:
        'Edit the internalField or one patch boundary condition of a field file in 0/ (or 0/<region>/). ' +
        'action "uniform": set internalField to uniform <value>; action "byComponent": write a nonuniform ' +
        'internalField with one value per connected mesh component (cells joined by interior faces, ordered by ' +
        'cell count largest first) — the three-balls initialisation; action "patch": change one patch type (and ' +
        'optionally its value) while keeping the rest of the patch block (a nonuniform list, Tnbr, kappaMethod). ' +
        'A .bak of the edited file is kept and the edit is logged in cases/CASES.md. Use openfoam_dict_set for ' +
        'dictionary entries, openfoam_set_fields for geometric zones/cellSets.',
      parameters: {
        type: 'object',
        properties: {
          casePath: { type: 'string', description: 'Case directory.' },
          field: { type: 'string', description: 'Field name, e.g. T, U, p.' },
          region: { type: 'string', description: 'Multi-region case: the region whose 0/<region>/<field> is edited.' },
          action: { type: 'string', enum: ['uniform', 'byComponent', 'patch'], description: 'Which edit to perform.' },
          value: { type: 'string', description: 'action uniform: the value text, e.g. "350" or "(1 0 0)".' },
          values: {
            type: 'array',
            description: 'action byComponent: one value per connected component in component order (largest first): numbers for a scalar field, [x,y,z] arrays for a vector field.',
            items: {},
          },
          patch: { type: 'string', description: 'action patch: patch name in boundaryField.' },
          type: { type: 'string', description: 'action patch: new boundary type, e.g. fixedValue or coupledTemperature.' },
          patchValue: { type: 'string', description: 'action patch: optional value entry, e.g. "uniform 350"; omitted = keep the existing value/list.' },
        },
        required: ['casePath', 'field', 'action'],
      },
      output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
      timeoutMs: 300000,
      isConcurrencySafe: () => false,
      execute: async (args) => {
        const dir = resolveCase(cfg, args.casePath)
        if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir }
        const rg = regionOf(cfg, dir, args)
        if (!rg.ok) return rg
        const region = rg.region
        const field = String(args.field || '')
        if (!field) return { ok: false, error: 'field is required' }
        if (args.action === 'uniform') {
          if (args.value === undefined || args.value === null || String(args.value).trim() === '') return { ok: false, error: 'action uniform needs value' }
          return setFieldUniform(dir, { field, region, value: String(args.value) })
        }
        if (args.action === 'byComponent') {
          const r = setFieldByComponent(dir, { field, region, values: args.values })
          if (r.ok) return r
          return { ...r, ...(r.error && /component/.test(r.error) ? {} : { fields: zeroFieldsOf(dir, region) }) }
        }
        if (args.action === 'patch') {
          if (!args.patch || !args.type) return { ok: false, error: 'action patch needs patch and type' }
          return setFieldPatchBc(dir, { field, region, patch: String(args.patch), type: String(args.type), value: args.patchValue })
        }
        return { ok: false, error: `unknown action "${args.action}" (uniform | byComponent | patch)` }
      },
    },
  ]
}
