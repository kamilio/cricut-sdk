import assert from 'node:assert/strict';
import test from 'node:test';
import { contourPlans } from '../dist/renderer.js';
import { STICKERPIX } from '../dist/stickerpix.js';
import { contourReference } from './helpers/contour-reference.mjs';

const width = Math.floor((STICKERPIX.width - 2 * STICKERPIX.inset) * 25 + 1e-7) + 4;
const height = Math.floor((STICKERPIX.height - 2 * STICKERPIX.inset) * 25 + 1e-7) + 4;
function compare(footprints, maxSheets, upright) {
  const original = footprints.map(f => f.data.slice());
  const actual = contourPlans(footprints, width, height, maxSheets, upright).map(plan => plan.map(page => page.map(p => ({ ...p,
    x: STICKERPIX.inset + p.x / 25, y: STICKERPIX.inset + p.y / 25,
    width: p.rotation ? footprints[p.index].heightInches : footprints[p.index].widthInches,
    height: p.rotation ? footprints[p.index].widthInches : footprints[p.index].heightInches }))));
  assert.deepEqual(actual, contourReference(footprints, maxSheets, upright));
  assert.deepEqual(footprints.map(f => f.data), original);
}

test('Rust contour search retains all four orders, ties, rotations and page limits', () => {
  let seed = 957;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (let n = 0; n < 60; n++) {
    const footprints = Array.from({ length: 1 + n % 7 }, (_, i) => {
      const width = 7 + Math.floor(random() * 30), height = 9 + Math.floor(random() * 40);
      const data = Uint8Array.from({ length: width * height }, (_, p) =>
        n % 3 === 0 ? Number(p % width < 3 || Math.floor(p / width) < 3) : Number(random() > .5));
      return { width, height, data, widthInches: .2 + random() * 3.5, heightInches: n % 4 ? .3 + random() * 6 : 1.5 };
    });
    compare(footprints, 1 + n % 3, n % 2 === 0);
  }
});

test('coarse masks preserve fractional cell boundaries, disconnected pixels and empty masks', () => {
  for (const epsilon of [-Number.EPSILON, 0, Number.EPSILON]) {
    const footprints = [0, 1, 2].map(i => ({ width: 13, height: 17,
      widthInches: .4 + epsilon, heightInches: .84 + epsilon,
      data: Uint8Array.from({ length: 13 * 17 }, (_, p) => Number(i === 1 || (i === 2 && (p === 0 || p === 220)))) }));
    compare(footprints, 1, false);
    compare(footprints, 1, true);
  }
  compare([{ width: 2, height: 2, widthInches: 8, heightInches: 8, data: new Uint8Array(4).fill(1) }], 1, false);
});
