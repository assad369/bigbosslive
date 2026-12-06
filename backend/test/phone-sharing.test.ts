import { describe, expect, it } from 'vitest';
import {
  isPhoneOnlyRejection,
  phoneSharingDecision,
} from '../src/modules/moderation/phone-sharing.js';

const CI = 'text.contact_info';
const reject = (
  categories: string[],
  matches?: { category: string; start: number; end: number }[],
) => ({
  decision: 'reject',
  reasons: categories.map((category) => ({ category, decision: 'reject' })),
  matches,
});
const span = (text: string, part: string) => {
  const start = text.indexOf(part);
  return { category: CI, start, end: start + part.length };
};

describe('isPhoneOnlyRejection', () => {
  it('is true when every contact_info span is a phone number', () => {
    const text = 'call me 01711-223344 tonight';
    expect(isPhoneOnlyRejection(text, reject([CI], [span(text, '01711-223344')]))).toBe(true);
    const bn = 'নম্বর ০১৭১১২২৩৩৪৪';
    expect(isPhoneOnlyRejection(bn, reject([CI], [span(bn, '০১৭১১২২৩৩৪৪')]))).toBe(true);
  });

  it('falls back to a phone-like run when there are no offsets', () => {
    expect(isPhoneOnlyRejection('ring +880 1711 223344', reject([CI]))).toBe(true);
    expect(isPhoneOnlyRejection('price 500 taka', reject([CI]))).toBe(false);
  });

  it('keeps any other rejection', () => {
    const text = 'idiot 01711223344';
    expect(isPhoneOnlyRejection(text, reject([CI, 'text.insult']))).toBe(false);
    expect(isPhoneOnlyRejection(text, { decision: 'review', reasons: [] })).toBe(false);
    expect(isPhoneOnlyRejection(text, reject([]))).toBe(false);
  });

  it('keeps e-mails and short numbers rejected', () => {
    const mail = '01711223344 or me@mail.com';
    expect(isPhoneOnlyRejection(mail, reject([CI], [span(mail, '01711223344')]))).toBe(false);
    const short = 'room 12345';
    expect(isPhoneOnlyRejection(short, reject([CI], [span(short, '12345')]))).toBe(false);
  });

  it('ignores review reasons beside a rejecting contact_info', () => {
    const text = 'call 01711223344';
    expect(
      isPhoneOnlyRejection(text, {
        decision: 'reject',
        reasons: [
          { category: CI, decision: 'reject' },
          { category: 'text.spam', decision: 'review' },
        ],
      }),
    ).toBe(true);
  });
});

describe('phoneSharingDecision', () => {
  const cfg = {
    phoneNumbersInboxEnabled: true,
    phoneNumbersLiveEnabled: false,
    phoneNumbersMinLevel: 5,
    phoneNumbersExemptRoles: ['admin', 'platform_moderator'] as ('admin' | 'platform_moderator')[],
  };

  it('refuses where it is switched off, even for exempt roles', () => {
    expect(phoneSharingDecision(cfg, 'live', { roles: ['admin'], level: 99 })).toEqual({
      allowed: false,
      message: "Phone numbers can't be shared in live chat",
    });
  });

  it('applies the minimum level unless a role is exempt', () => {
    expect(phoneSharingDecision(cfg, 'inbox', { roles: [], level: 4 })).toEqual({
      allowed: false,
      message: 'You can share phone numbers from level 5',
    });
    expect(phoneSharingDecision(cfg, 'inbox', { roles: [], level: 5 }).allowed).toBe(true);
    expect(
      phoneSharingDecision(cfg, 'inbox', { roles: ['platform_moderator'], level: 0 }).allowed,
    ).toBe(true);
    expect(phoneSharingDecision(cfg, 'inbox', { roles: ['support'], level: 0 }).allowed).toBe(
      false,
    );
  });
});
