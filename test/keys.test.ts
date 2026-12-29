import { describe, expect, test } from 'bun:test';
import { encodeKeys, encodeNamedKey } from '../src/keys';

const NAMED: ReadonlyArray<readonly [string, string]> = [
  ['up', '\x1b[A'],
  ['down', '\x1b[B'],
  ['right', '\x1b[C'],
  ['left', '\x1b[D'],
  ['home', '\x1b[H'],
  ['end', '\x1b[F'],
  ['pageup', '\x1b[5~'],
  ['pagedown', '\x1b[6~'],
  ['delete', '\x1b[3~'],
  ['insert', '\x1b[2~'],
  ['backspace', '\x7f'],
  ['tab', '\x09'],
  ['shift+tab', '\x1b[Z'],
  ['enter', '\x0d'],
  ['escape', '\x1b'],
  ['space', ' '],
  ['ctrl+c', '\x03'],
  ['ctrl+d', '\x04'],
  ['ctrl+z', '\x1a'],
  ['ctrl+a', '\x01'],
  ['ctrl+[', '\x1b'],
  ['ctrl+\\', '\x1c'],
  ['ctrl+]', '\x1d'],
  ['ctrl+^', '\x1e'],
  ['ctrl+_', '\x1f'],
  ['f1', '\x1bOP'],
  ['f2', '\x1bOQ'],
  ['f3', '\x1bOR'],
  ['f4', '\x1bOS'],
  ['f5', '\x1b[15~'],
  ['f6', '\x1b[17~'],
  ['f7', '\x1b[18~'],
  ['f8', '\x1b[19~'],
  ['f9', '\x1b[20~'],
  ['f10', '\x1b[21~'],
  ['f11', '\x1b[23~'],
  ['f12', '\x1b[24~'],
  ['j', 'j'],
  ['k', 'k'],
  ['y', 'y'],
  ['~', '~'],
];

describe('encodeNamedKey', () => {
  test('named key table is byte-exact', () => {
    for (const [name, expected] of NAMED) {
      expect(encodeNamedKey(name), name).toBe(expected);
    }
  });

  test('ctrl+a through ctrl+z map to 0x01 through 0x1a', () => {
    for (let i = 0; i < 26; i++) {
      const name = `ctrl+${String.fromCharCode(97 + i)}`;
      expect(encodeNamedKey(name), name).toBe(String.fromCharCode(i + 1));
    }
  });

  test('single printable ASCII characters map to themselves', () => {
    for (let code = 0x20; code <= 0x7e; code++) {
      const char = String.fromCharCode(code);
      expect(encodeNamedKey(char), `0x${code.toString(16)}`).toBe(char);
    }
  });

  test('unknown names return undefined', () => {
    for (const bad of [
      '', 'up ', 'UP', 'ctrl+A', 'ctrl+0', 'f0', 'f13', 'shift+a',
      'toString', 'constructor', '\x00', '\x7f', '\n', 'é', 'jj', 'enter+enter',
    ]) {
      expect(encodeNamedKey(bad), bad).toBeUndefined();
    }
  });
});

describe('encodeKeys', () => {
  test('encodes in order and concatenates', () => {
    expect(encodeKeys(['down', 'down', 'space'])).toBe('\x1b[B\x1b[B ');
    expect(encodeKeys(['j', 'k', 'enter'])).toBe('jk\x0d');
  });

  test('empty array encodes to empty string', () => {
    expect(encodeKeys([])).toBe('');
  });

  test('unknown key throws naming the first bad entry', () => {
    expect(() => encodeKeys(['up', 'bogus', 'worse'])).toThrow('unknown key: bogus');
    expect(() => encodeKeys(['bogus'])).toThrow(new Error('unknown key: bogus'));
  });
});
