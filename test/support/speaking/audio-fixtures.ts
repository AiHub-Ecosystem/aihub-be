export function speakingWavBytes(size: number, fill = 1): Buffer<ArrayBuffer> {
  if (size < 44) {
    throw new RangeError('A WAV fixture needs at least its 44-byte header');
  }

  const bytes = Buffer.alloc(size, fill);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(size - 8, 4);
  bytes.write('WAVEfmt ', 8, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8_000, 24);
  bytes.writeUInt32LE(16_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(size - 44, 40);
  return bytes;
}

export function speakingMp3Bytes(size: number): Buffer<ArrayBuffer> {
  const bytes = Buffer.alloc(size);
  bytes.set([0xff, 0xfb, 0x90, 0x64]);
  return bytes;
}
