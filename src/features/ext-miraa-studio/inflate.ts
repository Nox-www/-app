/**
 * 插件 · ext-miraa-studio · 文件 ④ —— src/features/ext-miraa-studio/inflate.ts
 * --------------------------------------------------------
 * 纯 TypeScript 的 DEFLATE (RFC 1951) / zlib (RFC 1950) 解压器。
 * 用途：PDF FlateDecode 内容流 + DOCX(zip) 内 word/document.xml 的解压，
 * 零原生依赖、零第三方包（Expo Go 直接可用）。
 * 算法为经典 puff 参考实现的 TypeScript 移植：canonical Huffman 逐位解码。
 */

const MAX_BITS = 15;

class BitReader {
  private pos = 0;
  private bitBuf = 0;
  private bitCnt = 0;

  constructor(private readonly data: Uint8Array) {}

  public bits(need: number): number {
    let value = this.bitBuf;
    while (this.bitCnt < need) {
      if (this.pos >= this.data.length) {
        throw new Error('[inflate] 输入数据不完整（意外的流结尾）');
      }
      value |= this.data[this.pos] << this.bitCnt;
      this.pos += 1;
      this.bitCnt += 8;
    }
    this.bitBuf = value >>> need;
    this.bitCnt -= need;
    return value & ((1 << need) - 1);
  }

  public alignToByte(): void {
    this.bitBuf = 0;
    this.bitCnt = 0;
  }

  public readStoredBlock(length: number): Uint8Array {
    if (this.pos + length > this.data.length) {
      throw new Error('[inflate] stored 块越界');
    }
    const slice = this.data.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }
}

interface HuffmanTable {
  counts: number[];
  symbols: number[];
}

function buildHuffman(lengths: readonly number[]): HuffmanTable {
  const counts = new Array<number>(MAX_BITS + 1).fill(0);
  for (const length of lengths) counts[length] += 1;
  counts[0] = 0;
  const offsets = new Array<number>(MAX_BITS + 1).fill(0);
  for (let len = 1; len <= MAX_BITS; len += 1) {
    offsets[len] = offsets[len - 1] + counts[len - 1];
  }
  const symbols = new Array<number>(lengths.length).fill(0);
  for (let symbol = 0; symbol < lengths.length; symbol += 1) {
    if (lengths[symbol] !== 0) {
      symbols[offsets[lengths[symbol]]] = symbol;
      offsets[lengths[symbol]] += 1;
    }
  }
  return { counts, symbols };
}

function decodeSymbol(reader: BitReader, table: HuffmanTable): number {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let len = 1; len <= MAX_BITS; len += 1) {
    code |= reader.bits(1);
    const count = table.counts[len];
    if (code - count < first) {
      return table.symbols[index + (code - first)];
    }
    index += count;
    first += count;
    first <<= 1;
    code <<= 1;
  }
  throw new Error('[inflate] 非法 Huffman 编码');
}

/** 可增长的输出缓冲（避免大数组 push 的内存放大） */
class OutBuffer {
  private buf: Uint8Array;
  private length = 0;

  constructor(initialCapacity = 65536) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    if (this.length + extra <= this.buf.length) return;
    let capacity = this.buf.length * 2;
    while (capacity < this.length + extra) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  public pushByte(byte: number): void {
    this.ensure(1);
    this.buf[this.length] = byte;
    this.length += 1;
  }

  public pushBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.length);
    this.length += bytes.length;
  }

  public copyDistance(distance: number, length: number): void {
    if (distance > this.length) throw new Error('[inflate] 非法回溯距离');
    this.ensure(length);
    let from = this.length - distance;
    for (let i = 0; i < length; i += 1) {
      this.buf[this.length] = this.buf[from];
      this.length += 1;
      from += 1;
    }
  }

  public toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

/** 固定 Huffman 表（RFC 1951 §3.2.6），首次使用时构建 */
let fixedLitTable: HuffmanTable | null = null;
let fixedDistTable: HuffmanTable | null = null;

function ensureFixedTables(): void {
  if (fixedLitTable !== null && fixedDistTable !== null) return;
  const litLengths = new Array<number>(288);
  for (let i = 0; i < 288; i += 1) {
    if (i < 144) litLengths[i] = 8;
    else if (i < 256) litLengths[i] = 9;
    else if (i < 280) litLengths[i] = 7;
    else litLengths[i] = 8;
  }
  fixedLitTable = buildHuffman(litLengths);
  fixedDistTable = buildHuffman(new Array<number>(30).fill(5));
}

function inflateBlock(
  reader: BitReader,
  out: OutBuffer,
  litTable: HuffmanTable,
  distTable: HuffmanTable
): void {
  for (;;) {
    const symbol = decodeSymbol(reader, litTable);
    if (symbol < 256) {
      out.pushByte(symbol);
      continue;
    }
    if (symbol === 256) return; // 块结束
    const lengthIndex = symbol - 257;
    if (lengthIndex >= LENGTH_BASE.length) throw new Error('[inflate] 非法长度码');
    const length = LENGTH_BASE[lengthIndex] + reader.bits(LENGTH_EXTRA[lengthIndex]);
    const distSymbol = decodeSymbol(reader, distTable);
    if (distSymbol >= DIST_BASE.length) throw new Error('[inflate] 非法距离码');
    const distance = DIST_BASE[distSymbol] + reader.bits(DIST_EXTRA[distSymbol]);
    out.copyDistance(distance, length);
  }
}

const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function readDynamicTables(reader: BitReader): { lit: HuffmanTable; dist: HuffmanTable } {
  const hlit = reader.bits(5) + 257;
  const hdist = reader.bits(5) + 1;
  const hclen = reader.bits(4) + 4;
  if (hlit > 286 || hdist > 30) throw new Error('[inflate] 动态表规模非法');

  const codeLengths = new Array<number>(19).fill(0);
  for (let i = 0; i < hclen; i += 1) {
    codeLengths[CODE_LENGTH_ORDER[i]] = reader.bits(3);
  }
  const codeTable = buildHuffman(codeLengths);

  const lengths: number[] = [];
  const total = hlit + hdist;
  while (lengths.length < total) {
    const symbol = decodeSymbol(reader, codeTable);
    if (symbol < 16) {
      lengths.push(symbol);
    } else if (symbol === 16) {
      if (lengths.length === 0) throw new Error('[inflate] 重复码无前值');
      const previous = lengths[lengths.length - 1];
      const repeat = 3 + reader.bits(2);
      for (let i = 0; i < repeat; i += 1) lengths.push(previous);
    } else if (symbol === 17) {
      const repeat = 3 + reader.bits(3);
      for (let i = 0; i < repeat; i += 1) lengths.push(0);
    } else {
      const repeat = 11 + reader.bits(7);
      for (let i = 0; i < repeat; i += 1) lengths.push(0);
    }
  }
  if (lengths[256] === 0) throw new Error('[inflate] 缺少块结束码');
  return {
    lit: buildHuffman(lengths.slice(0, hlit)),
    dist: buildHuffman(lengths.slice(hlit, total)),
  };
}

/** 解压 raw DEFLATE 流（zip method 8 / PDF FlateDecode 去 zlib 头后） */
export function inflateRaw(data: Uint8Array): Uint8Array {
  const reader = new BitReader(data);
  const out = new OutBuffer();
  let lastBlock = false;
  while (!lastBlock) {
    lastBlock = reader.bits(1) === 1;
    const type = reader.bits(2);
    if (type === 0) {
      reader.alignToByte();
      // stored 块：LEN(2) + NLEN(2) + 原始字节
      const lenLow = reader.bits(8);
      const lenHigh = reader.bits(8);
      reader.bits(16); // NLEN 校验位跳过
      const length = lenLow | (lenHigh << 8);
      out.pushBytes(reader.readStoredBlock(length));
    } else if (type === 1) {
      ensureFixedTables();
      if (fixedLitTable === null || fixedDistTable === null) {
        throw new Error('[inflate] 固定表构建失败');
      }
      inflateBlock(reader, out, fixedLitTable, fixedDistTable);
    } else if (type === 2) {
      const tables = readDynamicTables(reader);
      inflateBlock(reader, out, tables.lit, tables.dist);
    } else {
      throw new Error('[inflate] 非法块类型 3');
    }
  }
  return out.toUint8Array();
}

/** 解压 zlib 流（PDF FlateDecode 标准形态：2 字节头 + DEFLATE + 4 字节 Adler32） */
export function zlibInflate(data: Uint8Array): Uint8Array {
  if (data.length < 6) throw new Error('[inflate] zlib 数据过短');
  const cmf = data[0];
  const flg = data[1];
  if ((cmf & 0x0f) !== 8) throw new Error('[inflate] 非 DEFLATE 压缩方法');
  if (((cmf << 8) | flg) % 31 !== 0) throw new Error('[inflate] zlib 头校验失败');
  if ((flg & 0x20) !== 0) throw new Error('[inflate] 不支持预置字典的 zlib 流');
  return inflateRaw(data.subarray(2));
}