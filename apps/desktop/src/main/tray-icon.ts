import { deflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table.push(c >>> 0);
  }
  return table;
})();

function computeCrc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i] ?? 0;
    const tableEntry = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = tableEntry ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lengthBuf = Buffer.alloc(4);
  lengthBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(computeCrc32(crcInput), 0);

  return Buffer.concat([lengthBuf, typeBuf, data, crcBuf]);
}

function renderIconPixel(
  x: number,
  y: number,
  size: number,
): readonly [number, number, number, number] {
  const center = (size - 1) / 2;
  const normalizedX = (x - center) / (size / 2);
  const normalizedY = (y - center) / (size / 2);
  const distance = Math.hypot(normalizedX, normalizedY);

  if (distance > 0.88) {
    return [0, 0, 0, 0];
  }
  if (distance <= 0.32) {
    return [250, 250, 250, 255];
  }
  return [24, 24, 27, 245];
}

export function createTrayIconPngBuffer(size = 16): Buffer {
  if (!Number.isInteger(size) || size < 1 || size > 256) {
    throw new Error(`Invalid tray icon size: ${size}`);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA color type
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // non-interlaced

  const stride = 1 + size * 4;
  const rawScanlines = Buffer.alloc(size * stride);

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * stride;
    rawScanlines[rowOffset] = 0; // Filter type 0 (None)
    for (let x = 0; x < size; x += 1) {
      const [r, g, b, a] = renderIconPixel(x, y, size);
      const pixelOffset = rowOffset + 1 + x * 4;
      rawScanlines[pixelOffset] = r;
      rawScanlines[pixelOffset + 1] = g;
      rawScanlines[pixelOffset + 2] = b;
      rawScanlines[pixelOffset + 3] = a;
    }
  }

  const compressedData = deflateSync(rawScanlines);

  return Buffer.concat([
    PNG_SIGNATURE,
    encodePngChunk('IHDR', ihdr),
    encodePngChunk('IDAT', compressedData),
    encodePngChunk('IEND', Buffer.alloc(0)),
  ]);
}
