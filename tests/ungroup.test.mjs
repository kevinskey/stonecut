import test from 'node:test'
import assert from 'node:assert/strict'
import { splitContoursIntoLetters, splitContoursIntoShapes } from '../src/contours.ts'

const box = (x, y, w, h) => [
  { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }, { x, y },
]

// a paw: four toes in a row ABOVE a pad that spans all of them
const paw = [box(0, 0, 90, 60), box(5, 70, 15, 20), box(30, 75, 15, 20), box(55, 75, 15, 20), box(78, 70, 12, 18)]

test('letters rule merges a paw into one group — toes share the pad x-range', () => {
  assert.equal(splitContoursIntoLetters(paw).length, 1)
})

test('shapes rule splits a paw into its five contours', () => {
  assert.equal(splitContoursIntoShapes(paw).length, 5)
})

test('letters rule still keeps a dot with its stem', () => {
  const i = [box(0, 0, 10, 50), box(1, 60, 8, 8)]  // stem + dot above it
  assert.equal(splitContoursIntoLetters(i).length, 1)
})

test('a hole stays with its parent under both rules', () => {
  const o = [box(0, 0, 40, 40), box(10, 10, 20, 20)]
  assert.equal(splitContoursIntoShapes(o).length, 1)
  assert.equal(splitContoursIntoLetters(o).length, 1)
})

test('two side-by-side letters still split', () => {
  const ab = [box(0, 0, 20, 40), box(30, 0, 20, 40)]
  assert.equal(splitContoursIntoLetters(ab).length, 2)
})
