import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareSources, extractFunctions, myersOps, normalizeLines } from '../lib/source-diff.js'

const HEAD = '#include "lnInclude/hexRef8.H"\n\n'

test('comments, blank lines and lnInclude includes are not differences', () => {
  const a = `${HEAD}// explains the method
void Foam::hexRef8::refine(int n)
{
    // one
    n += 1;
}
`
  const b = `#include "lnInclude/hexRef3D.H"

void Foam::hexRef8::refine(int n)
{
    n += 1;
}
`
  const r = compareSources(a, b)
  assert.equal(r.identicalFiles, true)
  assert.equal(r.counts.differing, 0)
  assert.equal(r.counts.identical, 1)
  assert.match(r.summary, /identical/)
})

test('a changed body reports the differing lines and the first difference', () => {
  const a = `void Foo::bar(int x)
{
    x += 1;
    y = x * 2;
    z = 0;
}
`
  const b = `void Foo::bar(int x)
{
    x += 1;
    y = x * 3;
    z = 0;
}
`
  const r = compareSources(a, b)
  assert.equal(r.counts.differing, 1)
  assert.equal(r.functions[0].verdict, 'differing')
  assert.equal(r.functions[0].changedLines, 2)
  assert.equal(r.functions[0].firstDiff.aLine, 4)
  assert.equal(r.functions[0].firstDiff.bText, 'y = x * 3;')
})

test('functions only on one side are listed by name', () => {
  const a = `void Foo::a() { x = 1; }
void Foo::b() { x = 2; }
`
  const b = `void Foo::a() { x = 1; }
void Foo::c() { x = 3; }
`
  const r = compareSources(a, b)
  assert.deepEqual(r.onlyA, ['Foo::b'])
  assert.deepEqual(r.onlyB, ['Foo::c'])
  assert.equal(r.counts.identical, 1)
})

test('a class rename still pairs the method, and says so', () => {
  const a = `Foam::label Foam::hexRef3D::refine(label cellI)
{
    return findRefinedCells(cellI);
}
`
  const b = `Foam::label Foam::hexRef8::refine(label cellI)
{
    return findRefinedCells(cellI);
}
`
  const r = compareSources(a, b)
  assert.equal(r.counts.identical, 1)
  assert.equal(r.functions[0].renamed, 'hexRef3D::refine -> hexRef8::refine')
})

test('a signature-only change is not a body difference', () => {
  const a = `void Foam::hexRef3D::setUnrefinement(const cellSet& set)
{
    clear();
}
`
  const b = `void Foam::hexRef3D::setUnrefinement(const labelHashSet& set)
{
    clear();
}
`
  const r = compareSources(a, b)
  assert.equal(r.functions[0].verdict, 'signature')
  assert.equal(r.functions[0].signature, 'changed')
  assert.equal(r.functions[0].changedLines, 0)
  assert.match(r.summary, /signature/)
})

test('functions inside a namespace are found; control blocks and lambdas are not', () => {
  const src = `namespace Foam
{
void freeFn()
{
    if (a) { b = 1; }
    forAll(cells, i) { cells[i] = i; }
    auto f = [&](int v) { return v + 1; };
}

label Class::method() const
{
    while (x) { x -= 1; }
    return x;
}
}
`
  const fns = extractFunctions(src)
  assert.deepEqual(fns.map((f) => f.qualified).sort(), ['Class::method', 'freeFn'])
})

test('overloads are paired by arity', () => {
  const a = `void Foo::bar(int x) { x += 1; }
void Foo::bar(int x, int y) { x += y; }
`
  const b = `void Foo::bar(int x, int y) { x += y; }
void Foo::bar(int x) { x += 1; }
`
  const r = compareSources(a, b)
  assert.equal(r.counts.identical, 2)
  assert.equal(r.counts.differing, 0)
})

test('non-function content is reported at file level', () => {
  const a = `static const label n = 3;

void Foo::bar() { x = 1; }
`
  const b = `static const label n = 4;

void Foo::bar() { x = 1; }
`
  const r = compareSources(a, b)
  assert.equal(r.identicalFiles, false)
  assert.equal(r.counts.identical, 1)
  assert.ok(r.fileLevel.changedLines >= 2)
})

test('myers diff yields deletions and additions in order', () => {
  const ops = myersOps(['a', 'b', 'c'], ['a', 'x', 'c'])
  assert.deepEqual(ops.map((o) => o.t), ['eq', 'del', 'add', 'eq'])
  assert.equal(normalizeLines('// only a comment\n\nint x;\n').length, 1)
})

test('a file without definitions falls back to the whole-file verdict', () => {
  const r = compareSources('int a = 1;\n', 'int a = 2;\n')
  assert.equal(r.functions.length, 0)
  assert.equal(r.identicalFiles, false)
  assert.ok(r.fileLevel.changedLines > 0)
})
