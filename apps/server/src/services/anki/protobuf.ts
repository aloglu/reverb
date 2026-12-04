/**
 * A small protobuf reader: enough to read the few Anki messages the import
 * needs (deck options, note type templates, deck kinds, the media list).
 * Field numbers come from Anki's .proto files (see the field lists below).
 */
export type PbValue = number | Uint8Array;
export type PbMessage = Map<number, PbValue[]>;

export function decodeMessage(buf: Uint8Array): PbMessage {
  const out: PbMessage = new Map();
  let pos = 0;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (pos >= buf.length) throw new Error('protobuf: truncated varint');
      const b = buf[pos++];
      // Multiply, not shift: values can be wider than 32 bits (ids are ms timestamps).
      result += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return result;
      shift += 7;
      if (shift > 63) throw new Error('protobuf: varint too long');
    }
  };

  while (pos < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    let value: PbValue;
    if (wire === 0) value = varint();
    else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error('protobuf: truncated fixed64');
      value = buf.subarray(pos, pos + 8);
      pos += 8;
    } else if (wire === 2) {
      const len = varint();
      if (pos + len > buf.length) throw new Error('protobuf: truncated bytes');
      value = buf.subarray(pos, pos + len);
      pos += len;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error('protobuf: truncated fixed32');
      value = buf.subarray(pos, pos + 4);
      pos += 4;
    } else {
      throw new Error(`protobuf: unsupported wire type ${wire}`);
    }
    const list = out.get(field);
    if (list) list.push(value);
    else out.set(field, [value]);
  }
  void view;
  return out;
}

const last = (m: PbMessage, field: number) => {
  const list = m.get(field);
  return list ? list[list.length - 1] : undefined;
};

export function pbNumber(m: PbMessage, field: number): number | undefined {
  const v = last(m, field);
  return typeof v === 'number' ? v : undefined;
}

export function pbString(m: PbMessage, field: number): string | undefined {
  const v = last(m, field);
  return v instanceof Uint8Array ? new TextDecoder().decode(v) : undefined;
}

export function pbBytes(m: PbMessage, field: number): Uint8Array | undefined {
  const v = last(m, field);
  return v instanceof Uint8Array ? v : undefined;
}

export function pbMessage(m: PbMessage, field: number): PbMessage | undefined {
  const v = pbBytes(m, field);
  return v ? decodeMessage(v) : undefined;
}

export function pbMessages(m: PbMessage, field: number): PbMessage[] {
  return (m.get(field) ?? []).filter((v): v is Uint8Array => v instanceof Uint8Array).map(decodeMessage);
}

/**
 * A 4-byte float, as the shortest decimal that gives the same 4-byte value
 * (what Anki shows: 2.9, not 2.9000000953674316).
 */
const f32 = (b: Uint8Array) => {
  const v = new DataView(b.buffer, b.byteOffset, 4).getFloat32(0, true);
  if (!Number.isFinite(v)) return v;
  for (let digits = 1; digits <= 9; digits++) {
    const short = Number(v.toPrecision(digits));
    if (Math.fround(short) === v) return short;
  }
  return v;
};

/** A float field (fixed32). */
export function pbFloat(m: PbMessage, field: number): number | undefined {
  const v = last(m, field);
  return v instanceof Uint8Array && v.length === 4 ? f32(v) : undefined;
}

/** A repeated float field, packed (one byte string) or not. */
export function pbFloats(m: PbMessage, field: number): number[] {
  const out: number[] = [];
  for (const v of m.get(field) ?? []) {
    if (!(v instanceof Uint8Array)) continue;
    if (v.length % 4 !== 0) continue;
    for (let i = 0; i < v.length; i += 4) out.push(f32(v.subarray(i, i + 4)));
  }
  return out;
}
