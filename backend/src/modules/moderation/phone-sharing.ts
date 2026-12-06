import type { ConfigValue } from '../config/config.service.js';

/**
 * Phone numbers in chats (docs/sightguard.md "Phone numbers in chats"), ported from
 * new_alo_live.
 *
 * Admins allow phone numbers in private messages and/or live chat (`moderation.phoneNumbers*`),
 * from a minimum level, with exempt roles. The local word filter and SightGuard both ask the
 * same policy. SightGuard's `text.contact_info` rejects phone numbers and e-mails alike, so its
 * rejection is overridden only when its sole reason is `text.contact_info` and every flagged span
 * is a phone number. Links, messenger handles, e-mails and every other category stay rejected.
 */

const CONTACT_INFO = 'text.contact_info';
/** ASCII and Bengali digits. */
const DIGIT = /[0-9০-৯]/gu;
/** A flagged span that is only a phone number: digits and the usual separators. */
const PHONE_SPAN = /^[0-9০-৯+\-().\s]+$/u;
/** Phone-like runs, used when SightGuard returns no match offsets. */
const PHONE_RUN = /[+(]?[0-9০-৯][0-9০-৯\s\-().]{4,}[0-9০-৯]/gu;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/u;
/** Fewer digits than this is not a phone number (a price, a level, a year). */
const MIN_DIGITS = 6;

export type PhoneSharingWhere = 'inbox' | 'live';
export type PhoneSharingDecision = { allowed: true } | { allowed: false; message: string };
/** Asked lazily, only when a message carries a phone number. */
export type PhonePolicy = () => Promise<PhoneSharingDecision>;

export interface PhoneSender {
  /** The token's admin claim and/or `platform_moderator`. */
  roles: readonly string[];
  level: number;
}

interface TextVerdict {
  decision: string;
  reasons?: ReadonlyArray<{ category: string; decision?: string }>;
  matches?: ReadonlyArray<{ category: string; start: number; end: number }>;
}

const digitCount = (s: string) => s.match(DIGIT)?.length ?? 0;
const isPhone = (s: string) => PHONE_SPAN.test(s.trim()) && digitCount(s) >= MIN_DIGITS;

/** True when [result] is a rejection caused only by phone numbers in [text]. */
export function isPhoneOnlyRejection(text: string, result: TextVerdict): boolean {
  if (result.decision !== 'reject') return false;
  const reasons = result.reasons ?? [];
  const blocking = reasons.filter((r) => r.decision !== 'review');
  const relevant = blocking.length ? blocking : reasons;
  if (!relevant.length || relevant.some((r) => r.category !== CONTACT_INFO)) return false;
  // An e-mail anywhere keeps the rejection, even if SightGuard flagged only the number.
  if (EMAIL.test(text)) return false;

  const spans = (result.matches ?? []).filter((m) => m.category === CONTACT_INFO);
  if (spans.length) return spans.every((m) => isPhone(text.slice(m.start, m.end)));
  // No offsets: the text must at least contain a phone number for this to be about one.
  return [...text.matchAll(PHONE_RUN)].some((m) => digitCount(m[0]) >= MIN_DIGITS);
}

/** May this sender share a phone number here? The message is shown to them when not. */
export function phoneSharingDecision(
  cfg: Pick<
    ConfigValue<'moderation'>,
    | 'phoneNumbersInboxEnabled'
    | 'phoneNumbersLiveEnabled'
    | 'phoneNumbersMinLevel'
    | 'phoneNumbersExemptRoles'
  >,
  where: PhoneSharingWhere,
  sender: PhoneSender,
): PhoneSharingDecision {
  const enabled = where === 'inbox' ? cfg.phoneNumbersInboxEnabled : cfg.phoneNumbersLiveEnabled;
  if (!enabled)
    return {
      allowed: false,
      message: `Phone numbers can't be shared in ${where === 'inbox' ? 'messages' : 'live chat'}`,
    };
  const exempt: readonly string[] = cfg.phoneNumbersExemptRoles;
  if (sender.roles.some((r) => exempt.includes(r))) return { allowed: true };
  if (sender.level >= cfg.phoneNumbersMinLevel) return { allowed: true };
  return {
    allowed: false,
    message: `You can share phone numbers from level ${cfg.phoneNumbersMinLevel}`,
  };
}

/** The policy, failing closed: if it cannot be read, the number is refused. */
export async function askPhones(
  phones: PhonePolicy,
  onError: (err: unknown) => void,
): Promise<PhoneSharingDecision> {
  try {
    return await phones();
  } catch (err) {
    onError(err);
    return { allowed: false, message: "Phone numbers can't be shared right now" };
  }
}
