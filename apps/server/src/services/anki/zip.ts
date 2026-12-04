import fs from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import yauzl from 'yauzl';

/** Read single files from a zip on disk, without loading the whole zip. */
export interface ZipReader {
  names: Set<string>;
  /** Read one file. Throws if it is larger than maxBytes when unpacked. */
  read(name: string, maxBytes: number): Promise<Buffer>;
  /** Unpack one file to disk (zstd: also decompress it), with a size limit. */
  extract(name: string, dest: string, maxBytes: number, zstd: boolean): Promise<void>;
  close(): void;
}

export async function openZip(filePath: string): Promise<ZipReader> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(filePath, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (err, z) =>
      err ? reject(err) : resolve(z),
    ),
  );
  const entries = new Map<string, yauzl.Entry>();
  await new Promise<void>((resolve, reject) => {
    zip.on('entry', (entry: yauzl.Entry) => {
      entries.set(entry.fileName, entry);
      zip.readEntry();
    });
    zip.on('end', resolve);
    zip.on('error', reject);
    zip.readEntry();
  });

  return {
    names: new Set(entries.keys()),
    async read(name, maxBytes) {
      const entry = entries.get(name);
      if (!entry) throw new Error(`The package has no file named ${name}.`);
      if (entry.uncompressedSize > maxBytes) throw new Error(`${name} is too large.`);
      const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
        zip.openReadStream(entry, (err, s) => (err ? reject(err) : resolve(s))),
      );
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxBytes) throw new Error(`${name} is too large.`);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
    async extract(name, dest, maxBytes, zstd) {
      const entry = entries.get(name);
      if (!entry) throw new Error(`The package has no file named ${name}.`);
      const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
        zip.openReadStream(entry, (err, s) => (err ? reject(err) : resolve(s))),
      );
      let size = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _enc, done) {
          size += chunk.length;
          done(size > maxBytes ? new Error(`${name} is too large.`) : null, chunk);
        },
      });
      const steps: NodeJS.ReadWriteStream[] = zstd ? [zlib.createZstdDecompress(), limit] : [limit];
      await (pipeline as unknown as (...streams: unknown[]) => Promise<void>)(stream, ...steps, fs.createWriteStream(dest));
    },
    close() {
      zip.close();
    },
  };
}
