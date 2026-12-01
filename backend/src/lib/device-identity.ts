import { createHash } from 'node:crypto';
import type { Request } from 'express';

/**
 * Which phone a request comes from, as opaque keys (`dk_<32 hex>`). Device bans, the
 * account↔device graph and "your own device" checks all work on these keys.
 *
 * The app sends:
 * - `X-Device-Id`: a per-install id (kept in the iOS Keychain, so it survives a reinstall
 *   there). Older builds send only this.
 * - `X-Device-Platform-Id`: ANDROID_ID on Android, identifierForVendor on iOS. Survives an
 *   Android reinstall.
 * - `X-Platform`: `android` | `ios`.
 *
 * `deviceKey` comes from the platform id when there is one, else from the install id;
 * `installKey` always comes from the install id. A ban matches either key, so neither
 * reinstalling (Android) nor a new identifierForVendor (iOS) gets a phone out of one. Raw
 * platform ids are never stored: only their hashes.
 */
export interface DeviceKeys {
  deviceKey: string | null;
  installKey: string | null;
  platform: DevicePlatform | null;
  /** The normalised install id, only to match bans stored before the keys existed. */
  legacyId: string | null;
}

export type DevicePlatform = 'android' | 'ios' | 'web';

export const NO_DEVICE: DeviceKeys = {
  deviceKey: null,
  installKey: null,
  platform: null,
  legacyId: null,
};

export const DEVICE_KEY_PATTERN = /^dk_[a-f0-9]{32}$/;

const ID_FORMAT = /^[a-z0-9_\-:.]{6,128}$/;

/** Values broken or emulated devices report for every handset: never an identity. */
const PLACEHOLDER_IDS = new Set([
  'unknown',
  'null',
  'undefined',
  'none',
  'nil',
  '0',
  '0000000000000000',
  'ffffffffffffffff',
  // The ANDROID_ID shared by a batch of Android 2.2 phones.
  '9774d56d682e549c',
  '00000000-0000-0000-0000-000000000000',
]);

/** Lower-cased, trimmed id, or null when it is malformed or a known placeholder. */
export function normalizeDeviceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim().toLowerCase();
  if (!ID_FORMAT.test(id) || PLACEHOLDER_IDS.has(id)) return null;
  // One character repeated (`aaaaaaaa`, `0-0-0-0`) is a placeholder too.
  const bare = id.replace(/[-.:_]/g, '');
  if (!bare || /^(.)\1*$/.test(bare)) return null;
  return id;
}

export function normalizePlatform(raw: unknown): DevicePlatform | null {
  if (typeof raw !== 'string') return null;
  const p = raw.trim().toLowerCase();
  return p === 'android' || p === 'ios' || p === 'web' ? p : null;
}

const keyOf = (basis: string) =>
  `dk_${createHash('sha256').update(basis).digest('hex').slice(0, 32)}`;

export const installKeyOf = (installId: string) => keyOf(`i:${installId}`);

export const platformKeyOf = (platform: DevicePlatform | null, platformId: string) =>
  keyOf(`p:${platform ?? 'unknown'}:${platformId}`);

export function deviceKeysOf(input: {
  installId?: unknown;
  platformId?: unknown;
  platform?: unknown;
}): DeviceKeys {
  const installId = normalizeDeviceId(input.installId);
  const platformId = normalizeDeviceId(input.platformId);
  const platform = normalizePlatform(input.platform);
  const installKey = installId ? installKeyOf(installId) : null;
  return {
    deviceKey: platformId ? platformKeyOf(platform, platformId) : installKey,
    installKey,
    platform,
    legacyId: installId,
  };
}

/** The device a request comes from. */
export function requestDevice(req: Request): DeviceKeys {
  return deviceKeysOf({
    installId: req.header('x-device-id'),
    platformId: req.header('x-device-platform-id'),
    platform: req.header('x-platform'),
  });
}

/** The distinct keys of a device, for `$in` matches. */
export function keysOf(d: Pick<DeviceKeys, 'deviceKey' | 'installKey'>): string[] {
  const keys: string[] = [];
  if (d.deviceKey) keys.push(d.deviceKey);
  if (d.installKey && d.installKey !== d.deviceKey) keys.push(d.installKey);
  return keys;
}
