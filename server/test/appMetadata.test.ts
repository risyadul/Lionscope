import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log.ts';
import {
  parseConnectivityNetworkType,
  parsePackageMetadata,
  probeAppMetadata,
} from '../src/session/appMetadata.ts';
import { FakeAdb, fixture } from './helpers/fakes.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parsePackageMetadata', () => {
  it('parses versionName, versionCode, and debuggable=true from an API 35 debuggable dumpsys fixture', () => {
    const raw = fixture('dumpsys-package-debuggable-api35.txt');
    expect(parsePackageMetadata(raw, 'com.example.shop')).toEqual({
      versionName: '2.4.0-debug',
      versionCode: 20400,
      debuggable: true,
      profileable: false,
    });
  });

  it('parses pkgFlags and ignores subsequent packages in an API 28 release dumpsys fixture', () => {
    const raw = fixture('dumpsys-package-release-api28.txt');
    expect(parsePackageMetadata(raw, 'com.example.shop')).toEqual({
      versionName: '1.2.3',
      versionCode: 10203,
      debuggable: false,
      profileable: false,
    });
    expect(parsePackageMetadata(raw, 'com.example.other')).toEqual({
      versionName: '5.0.0-debug',
      versionCode: 500,
      debuggable: true,
      profileable: false,
    });
  });

  it('tolerates CRLF line endings, 64-bit versionCode, and missing or null fields', () => {
    const crlf = fixture('dumpsys-package-debuggable-api35.txt').replaceAll('\n', '\r\n');
    expect(parsePackageMetadata(crlf, 'com.example.shop')).toEqual({
      versionName: '2.4.0-debug',
      versionCode: 20400,
      debuggable: true,
      profileable: false,
    });

    const partial = [
      'Packages:',
      '  Package [com.example.shop] (1a2b):',
      '    versionCode=9007199254740991 minSdk=24 targetSdk=35',
      '    versionName=null',
    ].join('\n');
    expect(parsePackageMetadata(partial, 'com.example.shop')).toEqual({
      versionName: null,
      versionCode: 9007199254740991,
      debuggable: null,
      profileable: null,
    });

    expect(parsePackageMetadata('', 'com.example.shop')).toEqual({
      versionName: null,
      versionCode: null,
      debuggable: null,
      profileable: null,
    });
  });

  it('does not let permission list lines spoof versionCode, versionName, or flags', () => {
    const spoofed = [
      'Packages:',
      '  Package [com.example.shop] (1a2b):',
      '    userId=10123',
      '    declared permissions:',
      '      versionCode=777',
      '      versionName=spoofed',
      '      flags=[ DEBUGGABLE ]',
    ].join('\n');
    expect(parsePackageMetadata(spoofed, 'com.example.shop')).toEqual({
      versionName: null,
      versionCode: null,
      debuggable: null,
      profileable: null,
    });
  });
});

describe('parseConnectivityNetworkType', () => {
  it('parses wifi, cellular, and none from captured dumpsys connectivity fixtures', () => {
    expect(parseConnectivityNetworkType(fixture('dumpsys-connectivity-wifi-api35.txt'))).toBe('wifi');
    expect(parseConnectivityNetworkType(fixture('dumpsys-connectivity-cellular-api28.txt'))).toBe('cellular');
    expect(parseConnectivityNetworkType(fixture('dumpsys-connectivity-none-api34.txt'))).toBe('none');
  });

  it('extracts underlying wifi or cellular when combined with VPN, and returns null for unknown transports', () => {
    const withTransport = (transports: string, active = '100', agentId = '100') =>
      [
        `  Active default network: ${active}`,
        'Current Networks:',
        `  NetworkAgentInfo{network{${agentId}} NetworkCapabilities: [ Transports: ${transports} ]}`,
      ].join('\n');

    expect(parseConnectivityNetworkType(withTransport('WIFI|VPN'))).toBe('wifi');
    expect(parseConnectivityNetworkType(withTransport('CELLULAR|VPN'))).toBe('cellular');
    expect(parseConnectivityNetworkType(withTransport('VPN'))).toBeNull();
    expect(parseConnectivityNetworkType(withTransport('ETHERNET'))).toBeNull();
    expect(parseConnectivityNetworkType(withTransport('BLUETOOTH'))).toBeNull();
    expect(parseConnectivityNetworkType(withTransport('WIFI|CELLULAR'))).toBeNull();
    expect(parseConnectivityNetworkType(withTransport('WIFI', '10', '100'))).toBeNull();
    expect(parseConnectivityNetworkType('ConnectivityService:\n  Current Networks:\n')).toBeNull();
    expect(parseConnectivityNetworkType('')).toBeNull();
  });

  it('falls back to legacy NetworkInfo / ni{} type only when Transports is absent', () => {
    const legacyWifi = [
      '  Active default network: 100',
      'Current Networks:',
      '  NetworkAgentInfo{network{100} ni{WIFI CONNECTED extra: (none)}}',
    ].join('\n');
    expect(parseConnectivityNetworkType(legacyWifi)).toBe('wifi');

    const legacyCellular = [
      '  Active default network: 102',
      'Current Networks:',
      '  NetworkAgentInfo [MOBILE (LTE) - 102] {',
      '    NetworkInfo: [type: MOBILE[LTE], state: CONNECTED/CONNECTED]',
      '  }',
    ].join('\n');
    expect(parseConnectivityNetworkType(legacyCellular)).toBe('cellular');

    const legacyEthernet = [
      '  Active default network: 105',
      'Current Networks:',
      '  NetworkAgentInfo{network{105} ni{ETHERNET CONNECTED}}',
    ].join('\n');
    expect(parseConnectivityNetworkType(legacyEthernet)).toBeNull();
  });
});

describe('probeAppMetadata', () => {
  it('queries dumpsys package and dumpsys connectivity in parallel and tolerates independent failures', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    const okAdb = new FakeAdb((args) => {
      const cmd = args[3] ?? '';
      if (cmd === 'dumpsys package com.example.shop') return fixture('dumpsys-package-debuggable-api35.txt');
      if (cmd === 'dumpsys connectivity') return fixture('dumpsys-connectivity-wifi-api35.txt');
      return '';
    });
    expect(await probeAppMetadata(okAdb, 'emulator-5554', 'com.example.shop')).toEqual({
      versionName: '2.4.0-debug',
      versionCode: 20400,
      debuggable: true,
      profileable: false,
      networkType: 'wifi',
    });

    const partialFailAdb = new FakeAdb((args) => {
      const cmd = args[3] ?? '';
      if (cmd.startsWith('dumpsys package ')) throw new Error('package service unavailable');
      if (cmd === 'dumpsys connectivity') return fixture('dumpsys-connectivity-cellular-api28.txt');
      return '';
    });
    expect(await probeAppMetadata(partialFailAdb, 'emulator-5554', 'com.example.shop')).toEqual({
      versionName: null,
      versionCode: null,
      debuggable: null,
      profileable: null,
      networkType: 'cellular',
    });

    const allFailAdb = new FakeAdb(() => {
      throw new Error('device offline');
    });
    expect(await probeAppMetadata(allFailAdb, 'emulator-5554', 'com.example.shop')).toEqual({
      versionName: null,
      versionCode: null,
      debuggable: null,
      profileable: null,
      networkType: null,
    });

    expect(await probeAppMetadata(allFailAdb, 'bad serial!', 'com.example.shop')).toEqual({
      versionName: null,
      versionCode: null,
      debuggable: null,
      profileable: null,
      networkType: null,
    });
    expect(allFailAdb.execCalls).toHaveLength(2);
  });
});
