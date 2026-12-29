// Named key encoding per architecture section 4.1.
const NAMED_KEYS: Readonly<Record<string, string>> = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  delete: '\x1b[3~',
  insert: '\x1b[2~',
  backspace: '\x7f',
  tab: '\x09',
  'shift+tab': '\x1b[Z',
  enter: '\x0d',
  escape: '\x1b',
  space: ' ',
};

const CTRL_BRACKETS: Readonly<Record<string, number>> = {
  '[': 0x1b,
  '\\': 0x1c,
  ']': 0x1d,
  '^': 0x1e,
  _: 0x1f,
};

const FUNCTION_KEYS = [
  '\x1bOP', '\x1bOQ', '\x1bOR', '\x1bOS',
  '\x1b[15~', '\x1b[17~', '\x1b[18~', '\x1b[19~',
  '\x1b[20~', '\x1b[21~', '\x1b[23~', '\x1b[24~',
];

export function encodeNamedKey(name: string): string | undefined {
  if (Object.hasOwn(NAMED_KEYS, name)) return NAMED_KEYS[name];

  if (/^ctrl\+[a-z]$/.test(name)) {
    return String.fromCharCode(name.charCodeAt(5) - 'a'.charCodeAt(0) + 1);
  }
  if (name.startsWith('ctrl+')) {
    const suffix = name.slice(5);
    if (Object.hasOwn(CTRL_BRACKETS, suffix)) {
      return String.fromCharCode(CTRL_BRACKETS[suffix]);
    }
  }
  if (/^f([1-9]|1[0-2])$/.test(name)) {
    return FUNCTION_KEYS[Number(name.slice(1)) - 1];
  }
  // Single printable ASCII characters are sent literally.
  if (name.length === 1) {
    const code = name.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return name;
  }
  return undefined;
}

export function encodeKeys(names: readonly string[]): string {
  let out = '';
  for (const name of names) {
    const bytes = encodeNamedKey(name);
    if (bytes === undefined) throw new Error(`unknown key: ${name}`);
    out += bytes;
  }
  return out;
}
