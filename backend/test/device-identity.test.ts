import { describe, expect, it } from 'vitest';
import {
  DEVICE_KEY_PATTERN,
  deviceKeysOf,
  installKeyOf,
  keysOf,
  normalizeDeviceId,
} from '../src/lib/device-identity.js';

describe('device identity', () => {
  it('normalises ids and refuses placeholders', () => {
    expect(normalizeDeviceId(' BB-1234-ABCD ')).toBe('bb-1234-abcd');
    for (const bad of [
      undefined,
      '',
      'short',
      'unknown',
      '9774d56d682e549c',
      '0000000000000000',
      'ffffffffffffffff',
      '00000000-0000-0000-0000-000000000000',
      'aaaaaaaa',
      '1-1-1-1-1-1',
      'has space in it',
      'x'.repeat(129),
    ])
      expect(normalizeDeviceId(bad), String(bad)).toBeNull();
  });

  it('keys by platform id when there is one, else by install id', () => {
    const installOnly = deviceKeysOf({ installId: 'bb-install-1', platform: 'android' });
    expect(installOnly.deviceKey).toBe(installKeyOf('bb-install-1'));
    expect(installOnly.installKey).toBe(installOnly.deviceKey);
    expect(keysOf(installOnly)).toHaveLength(1);

    const both = deviceKeysOf({
      installId: 'bb-install-1',
      platformId: 'a1b2c3d4e5f60718',
      platform: 'Android',
    });
    expect(both.deviceKey).not.toBe(both.installKey);
    expect(both.installKey).toBe(installOnly.installKey);
    expect(both.platform).toBe('android');
    expect(keysOf(both)).toHaveLength(2);
    for (const k of keysOf(both)) expect(k).toMatch(DEVICE_KEY_PATTERN);

    // A reinstall (new install id, same ANDROID_ID) is the same phone.
    const reinstalled = deviceKeysOf({
      installId: 'bb-install-2',
      platformId: 'A1B2C3D4E5F60718',
      platform: 'android',
    });
    expect(reinstalled.deviceKey).toBe(both.deviceKey);
    // The same platform id on another platform is another phone.
    expect(deviceKeysOf({ platformId: 'a1b2c3d4e5f60718', platform: 'ios' }).deviceKey).not.toBe(
      both.deviceKey,
    );
  });

  it('is unidentified without usable ids', () => {
    expect(keysOf(deviceKeysOf({}))).toEqual([]);
    expect(keysOf(deviceKeysOf({ installId: 'unknown', platformId: '9774d56d682e549c' }))).toEqual(
      [],
    );
  });
});
