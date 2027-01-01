import { describe, expect, it } from 'vitest';
import { classifyLocal } from '../src/jev.js';
import { maskPii } from '../src/pii.js';

describe('maskPii on long text and links', () => {
  it('takes time in line with the length of the text', () => {
    const text = `${'http://'.repeat(1_000)} ${'12,'.repeat(3_000)}`;
    const startedAt = performance.now();
    expect(maskPii(text)).toBe(text);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it.each([
    ['call 415-555-0100 now', 'call [phone] now'],
    ['https://x.test/orders/4155550100', 'https://x.test/orders/4155550100'],
    ['HTTPS://x.test/a?b=4155550100&c=4155550101 or 4155550102', 'HTTPS://x.test/a?b=4155550100&c=4155550101 or [phone]'],
    ['https:// 4155550100', 'https:// [phone]'],
    ['4155550100 https://x.test/4155550100\nor 4155550100', '[phone] https://x.test/4155550100\nor [phone]'],
    ['$1000000 and R$ 1000000 and € 1000000', '$1000000 and R$ 1000000 and € 1000000'],
    ['1000000 USD or 1000000 EXT', '1000000 USD or [phone] EXT'],
  ])('%s', (text, masked) => expect(maskPii(text)).toBe(masked));
});

describe('classifyLocal off-topic words', () => {
  it.each([
    'Do you have a comparison with OpenRouter?',
    'Which cookies does the site set?',
    'Does it capitalize model names?',
  ])('a product question is not off topic: %s', (question) => {
    expect(classifyLocal(question).category).toBe('general_inquiry');
  });

  it.each(['What is the capital of France?', 'Best restaurants in Paris', 'cooking recipes', 'How do I bake bread?', 'weather today'])(
    'an unrelated question still is: %s',
    (question) => expect(classifyLocal(question).category).toBe('off_topic'),
  );
});
