/**
 * The version of the terms of service and privacy policy a new account agrees to: the later of the two pages' "last
 * updated" dates (frontend-web/app/terms and app/privacy). Change it with the pages; tests/terms-acceptance.test.ts checks.
 */
export const TERMS_VERSION = '2026-12-23';

/** What a new account records when the person has agreed. */
export const termsAcceptedNow = () => ({ termsAcceptedAt: new Date(), termsVersion: TERMS_VERSION });
