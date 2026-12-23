/** A new account records that the person agreed to the terms, and which version (audit COM-01). */
import { readFileSync } from 'fs';
import path from 'path';
import { registerSchema } from '../src/validators/auth.validator';
import { TERMS_VERSION, termsAcceptedNow } from '../src/utils/terms';

const form = { email: 'a@example.com', password: 'Lantern-Quartz-71', user_type: 'customer', full_name: 'Ayesha Khan' };

it('refuses a sign-up that does not agree to the terms', () => {
  expect(registerSchema.safeParse(form).success).toBe(false);
  expect(registerSchema.safeParse({ ...form, accept_terms: false }).success).toBe(false);
  expect(registerSchema.safeParse({ ...form, accept_terms: true }).success).toBe(true);
});

it('records when, and the version', () => {
  expect(termsAcceptedNow()).toEqual({ termsAcceptedAt: expect.any(Date), termsVersion: TERMS_VERSION });
});

it("the version is the later of the terms' and the privacy policy's dates", () => {
  const dates = ['terms', 'privacy'].map((page) => {
    const source = readFileSync(path.join(__dirname, '../../frontend-web/app', page, 'page.tsx'), 'utf8');
    return new Date(`${source.match(/updated="([^"]+)"/)![1]} UTC`).toISOString().slice(0, 10);
  });
  expect(TERMS_VERSION).toBe(dates.sort().at(-1));
});
