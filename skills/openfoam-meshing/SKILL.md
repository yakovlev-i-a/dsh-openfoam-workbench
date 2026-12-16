---
name: openfoam-meshing
description: Go from STL geometry to an OpenFOAM mesh — inspect/render the STL, generate blockMeshDict + snappyHexMeshDict, compute the first-layer thickness from y+, run blockMesh/snappy and verify the mesh. Use for external/internal flow meshing and snappy cases. This ends at a verified mesh — figures are openfoam-viz, case setup is openfoam-case-builder.
---

# openfoam-meshing

## When to use
- "mesh this STL", "external flow", "airfoil/car/building", "snappyHexMesh"
- keys: STL, blockMesh, snappy, boundary layers, y+

## Recipe
1. `openfoam_stl_inspect(stl_path)` — triangles, bbox, watertightness, seeds.
2. `openfoam_stl_inspect(stl_path, render: true)` — numbers plus an inline PNG to check normals/watertightness visually.
3. Compute the first layer from y+ (flat-plate correlations, no tool — do the arithmetic):
   `Re = U_ref·L_ref/ν`, `Cf = 0.026·Re^(−1/7)`, `uτ = U_ref·√(Cf/2)`,
   `y₁ = y+·ν/uτ`, `δ = 0.37·L_ref·Re^(−0.2)`, `total = coverage·δ`,
   `n = ⌈ln(1 + total·(r−1)/y₁)/ln r⌉`, `thickness = y₁·(rⁿ−1)/(r−1)`.
   Defaults: ν=1.5e-5, y+=1, r=1.2, coverage=0.7.
4. `openfoam_mesh_plan(casePath, stl_path, domain=..., first_layer_thickness=...)` —
   `domain.type` is mandatory (external/internal/box).
5. `blockMesh` → `openfoam_mesh_verify(casePath)`.
6. `snappyHexMesh -overwrite` → `openfoam_mesh_verify(casePath)`.
7. `openfoam_patch_diff` — confirm inlet/outlet/walls were cut out.
8. `openfoam_stl_inspect` on the source STL + `openfoam_mesh_verify` on the mesh.

## Pitfalls
- Missing `domain.type` → the wrong computational domain.
- `nNonOrthogonalCorrectors 0` on a skewed mesh → false convergence.
- After 3 failed snappy attempts, downgrade: `strategy=coarsen` → `minimal` → `box_stl`.

## Verify
- `openfoam_mesh_verify` pass=true (checkMesh + visual)
- `openfoam_mesh_verify` pass=true
