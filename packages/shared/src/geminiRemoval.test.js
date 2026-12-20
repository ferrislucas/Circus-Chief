import { expect, it } from 'vitest';
import * as shared from './index.js';

it('does not export a built-in Gemini catalog', () => {
  expect(shared).not.toHaveProperty('GEMINI_MODELS');
  expect(shared).not.toHaveProperty('DEFAULT_GEMINI_MODEL');
});
