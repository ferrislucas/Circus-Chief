import { describe, expect, it } from 'vitest';
import { placeNearAnchor } from './floatingPosition.js';

describe('placeNearAnchor', () => {
  const viewport = { width: 1024, height: 768 };
  const element = { width: 200, height: 100 };

  it('flips above and clamps right at the viewport edge', () => {
    expect(placeNearAnchor({ top: 740, bottom: 760, left: 1000 }, element, viewport)).toEqual({ top: '636px', left: '820px' });
  });

  it('flips below when the preferred above position has no room', () => {
    expect(placeNearAnchor({ top: 10, bottom: 30, left: 20 }, element, viewport, { prefer: 'above' })).toEqual({ top: '34px', left: '20px' });
  });
});
