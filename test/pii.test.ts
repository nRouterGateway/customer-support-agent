import { describe, it, expect } from 'vitest';
import { maskPii, maskMessageContent } from '../src/pii.js';

describe('maskPii', () => {
  const table: Array<{ name: string; input: string; expected: string }> = [
    // Emails
    {
      name: 'plain email',
      input: 'Contact support@example.com for help',
      expected: 'Contact [email] for help'
    },
    {
      name: 'complex email with tag and subdomain',
      input: 'Send to user.name+tag@sub.domain.co.uk please',
      expected: 'Send to [email] please'
    },
    {
      name: 'email in brackets',
      input: 'Email: <support@nrouter.ai>',
      expected: 'Email: <[email]>'
    },
    {
      name: 'user prompt with email',
      input: 'my email is x@y.com',
      expected: 'my email is [email]'
    },

    // Virtual keys (sk-nrouter-*)
    {
      name: 'virtual key masking',
      input: 'My key is ' + 'sk-nrouter-' + 'test-live-1234567890abcdef',
      expected: 'My key is [virtual-key]'
    },
    {
      name: 'virtual key in code snippet',
      input: 'const key = "sk-nrouter-proj-998877";',
      expected: 'const key = "[virtual-key]";'
    },

    // Phone numbers (7+ digits with +, spaces, dots, dashes, parentheses)
    {
      name: 'us phone with parens and dash',
      input: 'Call +1 (555) 123-4567 now',
      expected: 'Call [phone] now'
    },
    {
      name: 'us phone with dashes',
      input: 'Reach us at 555-123-4567.',
      expected: 'Reach us at [phone].'
    },
    {
      name: 'us phone with dots',
      input: 'Direct line: 555.123.4567',
      expected: 'Direct line: [phone]'
    },
    {
      name: 'international phone with spaces',
      input: 'UK office: +44 20 7946 0958',
      expected: 'UK office: [phone]'
    },
    {
      name: 'international phone with paren 0',
      input: 'Berlin: +49 (0) 30 1234567',
      expected: 'Berlin: [phone]'
    },
    {
      name: '7-digit phone number',
      input: 'Call 123-4567 today',
      expected: 'Call [phone] today'
    },
    {
      name: 'continuous 10 digits',
      input: 'Phone: 5551234567',
      expected: 'Phone: [phone]'
    },
    {
      name: 'continuous 11 digits with plus',
      input: 'Mobile: +15551234567',
      expected: 'Mobile: [phone]'
    },

    // Mixed email and phone
    {
      name: 'both email and phone in text',
      input: 'Contact support@example.com or call (555) 123-4567',
      expected: 'Contact [email] or call [phone]'
    },

    // Negatives: ISO dates
    {
      name: 'negative: iso date YYYY-MM-DD',
      input: 'Released on 2026-09-12',
      expected: 'Released on 2026-09-12'
    },
    {
      name: 'negative: iso timestamp with T and Z',
      input: 'Event at 2026-09-12T17:31:20Z recorded',
      expected: 'Event at 2026-09-12T17:31:20Z recorded'
    },
    {
      name: 'negative: date with slashes',
      input: 'Date: 2026/09/12',
      expected: 'Date: 2026/09/12'
    },

    // Negatives: Versions
    {
      name: 'negative: semver 1.2.3',
      input: 'Upgrade to version 1.2.3 immediately',
      expected: 'Upgrade to version 1.2.3 immediately'
    },
    {
      name: 'negative: semver with v prefix',
      input: 'Tag v1.2.3.4 released',
      expected: 'Tag v1.2.3.4 released'
    },

    // Negatives: Prices
    {
      name: 'negative: price with dollar sign and cents',
      input: 'Price is $100.00 each',
      expected: 'Price is $100.00 each'
    },
    {
      name: 'negative: price with euro sign',
      input: 'Cost: €49.99 per seat',
      expected: 'Cost: €49.99 per seat'
    },
    {
      name: 'negative: price with pound sign',
      input: 'Fee: £12.50',
      expected: 'Fee: £12.50'
    },
    {
      name: 'negative: large price with commas',
      input: 'Valuation: $1,000,000',
      expected: 'Valuation: $1,000,000'
    },
    {
      name: 'negative: large price without commas',
      input: 'Total: $10000000',
      expected: 'Total: $10000000'
    },
    {
      name: 'negative: price with currency suffix',
      input: 'Balance: 1000000 USD',
      expected: 'Balance: 1000000 USD'
    },
    {
      name: 'negative: price with ISO-4217 code INR',
      input: 'Balance: 1000000 INR',
      expected: 'Balance: 1000000 INR'
    },
    {
      name: 'negative: price with ISO-4217 code KRW',
      input: 'Amount: 5000000 KRW',
      expected: 'Amount: 5000000 KRW'
    },
    {
      name: 'negative: price with currency symbol prefix Rupee',
      input: 'Balance: ₹1000000',
      expected: 'Balance: ₹1000000'
    },
    {
      name: 'international phone +91',
      input: '+91 98765 43210',
      expected: '[phone]'
    },

    // Negatives: Short numbers
    {
      name: 'negative: 3-digit short number 402',
      input: 'HTTP status 402 Payment Required',
      expected: 'HTTP status 402 Payment Required'
    },
    {
      name: 'negative: 4-digit short number 7731',
      input: 'Port 7731 is active',
      expected: 'Port 7731 is active'
    },
    {
      name: 'negative: 6-digit number',
      input: 'Code 123456 is valid',
      expected: 'Code 123456 is valid'
    },

    // Negatives: IP addresses
    {
      name: 'negative: ipv4 address',
      input: 'Server IP: 192.168.1.1',
      expected: 'Server IP: 192.168.1.1'
    },

    // Phone bypass regressions
    {
      name: 'phone preceded by word and slash',
      input: 'Call office/555-123-4567 today',
      expected: 'Call office/[phone] today'
    },
    {
      name: 'phone matching NNNN-NN-NNNN shape (not a valid date)',
      input: 'Dial 1234-56-7890 now',
      expected: 'Dial [phone] now'
    },
    {
      name: 'phone followed by non-currency 3-letter caps EXT',
      input: 'Call 555-123-4567 EXT 42',
      expected: 'Call [phone] EXT 42'
    },
    {
      name: 'phone followed by non-currency 3-letter caps PST',
      input: 'Support 555-123-4567 PST',
      expected: 'Support [phone] PST'
    },
    {
      name: 'phone followed by non-currency 3-letter caps USA',
      input: 'Hotline 555-123-4567 USA',
      expected: 'Hotline [phone] USA'
    },

    // Secret & credential masking (constructed dynamically to avoid scanner literals)
    {
      name: 'generic sk-proj secret',
      input: 'key=' + ['sk', '-proj-', 'abcdef1234567890'].join(''),
      expected: 'key=[secret]'
    },
    {
      name: 'generic sk-ant secret',
      input: 'key=' + ['sk', '-ant-', 'api03-abcdef1234567890'].join(''),
      expected: 'key=[secret]'
    },
    {
      name: 'AWS AKIA key',
      input: 'aws=' + ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
      expected: 'aws=[secret]'
    },
    {
      name: 'AWS ASIA key',
      input: 'aws=' + ['ASIA', 'IOSFODNN7EXAMPLE'].join(''),
      expected: 'aws=[secret]'
    },
    {
      name: 'Google AIza key',
      input: 'google=' + ['AIza', 'SyDummyKeyValue1234567890abcdef'].join(''),
      expected: 'google=[secret]'
    },
    {
      name: 'Bearer token',
      input: 'Authorization: ' + ['Bearer ', 'tok_live_1234567890abcdef'].join(''),
      expected: 'Authorization: Bearer [secret]'
    },
    {
      name: 'JWT token',
      input: 'jwt=' + ['eyJ', 'hbGciOiJIUzI1NiJ9.', 'eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0.', 'signature12345'].join(''),
      expected: 'jwt=[secret]'
    },
    {
      name: 'PEM private key block',
      input: 'cert:\n' + ['-----BEGIN ', 'PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw\n-----END ', 'PRIVATE KEY-----'].join('') + '\ndone',
      expected: 'cert:\n[secret]\ndone'
    }
  ];

  for (const testCase of table) {
    it(testCase.name, () => {
      expect(maskPii(testCase.input)).toBe(testCase.expected);
    });
  }
});

describe('maskMessageContent', () => {
  it('masks string content', () => {
    expect(maskMessageContent('Email support@test.com')).toBe('Email [email]');
  });

  it('masks array of parts with type text, preserving non-text parts and other fields', () => {
    const input = [
      { type: 'text', text: 'Contact admin@example.com or 555-123-4567', cache_control: { type: 'ephemeral' } },
      { type: 'image_url', image_url: { url: 'https://example.com/pic.jpg' } }
    ];
    const result = maskMessageContent(input);
    expect(result).toEqual([
      { type: 'text', text: 'Contact [email] or [phone]', cache_control: { type: 'ephemeral' } },
      { type: 'image_url', image_url: { url: 'https://example.com/pic.jpg' } }
    ]);
  });

  it('leaves non-string and non-array content unchanged', () => {
    expect(maskMessageContent(null)).toBe(null);
    expect(maskMessageContent(undefined)).toBe(undefined);
    expect(maskMessageContent(12345)).toBe(12345);
    const obj = { foo: 'bar' };
    expect(maskMessageContent(obj)).toBe(obj);
  });
});
