import { forEach } from 'lodash';
import FormData from 'form-data';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import type { FileHandle } from 'fs/promises';
import { withLocalReadSlot, withStreamingReadSlot } from './request-lifecycle';
import type { MultipartField } from '../../utils/form-data';

interface FormDataOptions {
  contentType?: string;
  filename?: string;
}

// A file descriptor can remain open under network backpressure. Limit those
// independently of the shared native read slots used for actual I/O.
const MAX_MULTIPART_HANDLES = 64;
const MAX_RETAINED_PARTS_PER_FORM = MAX_MULTIPART_HANDLES / 2;
// Count retained handles plus one reusable slot per sequential large form.
let reservedHandles = 0;
const sequentialForms = new WeakSet<FormData>();
const reserveHandle = () => {
  if (reservedHandles >= MAX_MULTIPART_HANDLES) {
    throw Object.assign(new Error('Multipart files are busy, retry the request'), { code: 'EBUSY' });
  }
  reservedHandles++;
};
const releaseSequentialSlot = (form: FormData) => {
  if (sequentialForms.delete(form)) {
    reservedHandles--;
  }
};
type FilePart = Readable & {
  path: string;
  start?: number;
  end?: number;
  prepare: (signal: AbortSignal, measureOnly?: boolean) => Promise<void>;
  settleFile: () => Promise<void>;
};
const ownedFileStreams = new WeakMap<FormData, FilePart[]>();
const releasedForms = new WeakMap<FormData, Promise<void>>();

// Retain measured descriptors for small forms. Large forms measure and
// close each file, then validate the same file identity when streaming.
const filePart = (filePath: string): FilePart => {
  let file: FileHandle | undefined;
  let closing: Promise<void> | undefined;
  let retained = false;
  let preparing: Promise<void> | undefined;
  let size = 0;
  let measured: fs.Stats | undefined;
  const readController = new AbortController();
  const closeFile = async () => {
    if (file && !closing) {
      closing = file.close().finally(() => {
        if (retained) {
          reservedHandles--;
        }
      });
    }

    return closing;
  };
  const openFile = async (signal: AbortSignal, measureOnly: boolean) => {
    signal.throwIfAborted();
    readController.signal.throwIfAborted();
    if (file) {
      if (closing) {
        throw new Error('Multipart file is already closed');
      }

      return;
    }
    // Reopens belong to an admitted upload and may wait for native I/O.
    // Preparation remains fail-fast. Never hold a native read reservation
    // while waiting for descriptor capacity.
    const admit = measured && !measureOnly
      ? (work: () => Promise<void>) => withStreamingReadSlot(work, signal)
      : withLocalReadSlot<void>;
    await admit(async () => {
      signal.throwIfAborted();
      readController.signal.throwIfAborted();
      // Sequential measurement and streaming share the form's reservation.
      if (!measureOnly && !measured) {
        reserveHandle();
        retained = true;
      }
      try {
        const flags = fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NONBLOCK);
        file = await fs.promises.open(filePath, flags);
        signal.throwIfAborted();
        if (part.destroyed) {
          throw new Error('Multipart file is already closed');
        }
        const stat = await file.stat();
        signal.throwIfAborted();
        if (part.destroyed || !stat.isFile()) {
          throw new Error('Multipart upload requires an open regular file');
        }
        // For large forms the measurement descriptor was closed. Refuse
        // replacement or modification before opening that part for upload;
        // never send a body with a different length from the measured form.
        if (measured && (stat.dev !== measured.dev || stat.ino !== measured.ino ||
            stat.size !== measured.size || stat.mtimeMs !== measured.mtimeMs ||
            stat.ctimeMs !== measured.ctimeMs)) {
          throw new Error('Multipart file changed after measurement');
        }
        size = stat.size;
        // form-data uses an inclusive range when the stream has an fd.
        part.start = 0;
        part.end = size - 1;
        if (measureOnly) {
          measured = stat;
          await closeFile();
          file = undefined;
          closing = undefined;
        }
      } catch (error) {
        if (file) {
          await closeFile();
        } else if (retained) {
          reservedHandles--;
        }
        throw error;
      }
    });
  };
  const prepare = async (signal: AbortSignal, measureOnly = false): Promise<void> => {
    preparing ??= openFile(signal, measureOnly);
    const operation = preparing;
    await operation;
    if (measureOnly && preparing === operation) {
      preparing = undefined;
    }
  };
  const settleFile = async () => {
    // An asynchronous open may not have assigned its handle yet.
    await preparing?.catch((): undefined => undefined);
    await closeFile();
  };
  async function* chunks() {
    try {
      if (!file) {
        await prepare(readController.signal);
      }
      const handle = file!;
      for (let offset = 0; offset < size && !part.destroyed;) {
        const block = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
        const { bytesRead } = await withStreamingReadSlot(() => handle.read(block, 0, block.length, offset), readController.signal);
        if (!bytesRead) {
          throw new Error('Multipart file was truncated during upload');
        }
        offset += bytesRead;
        yield block.subarray(0, bytesRead);
      }
    } finally {
      await closeFile();
    }
  }
  const part: FilePart = Object.assign(Readable.from(chunks(), { objectMode: false, highWaterMark: 1 }), {
    path: filePath, fd: null, prepare, settleFile
  });

  // Readable.from waits for the generator to settle during destruction.
  // Cancel a queued slot immediately rather than waiting for its close event.
  const destroy = part.destroy.bind(part);
  part.destroy = (error?: Error) => {
    readController.abort(error);

    return destroy(error);
  };

  return part;
};

// Measure sequentially before dispatch. Small forms retain descriptors;
// large forms reopen each measured file individually, checking its identity.
export const measureMultipartFiles = async (form: FormData, signal: AbortSignal): Promise<number | undefined> => {
  const parts = ownedFileStreams.get(form);
  if (!parts?.length) {
    return undefined;
  }
  try {
    const measureOnly = parts.length > MAX_RETAINED_PARTS_PER_FORM;
    if (measureOnly && !sequentialForms.has(form)) {
      reserveHandle();
      sequentialForms.add(form);
      // form-data consumes parts in order. Each generator closes its
      // descriptor before EOF. Early teardown waits for settleFile below.
      form.once('end', () => releaseSequentialSlot(form));
    }
    for (const part of parts) {
      await part.prepare(signal, measureOnly);
    }
    signal.throwIfAborted();

    return await new Promise<number>((resolve, reject) => {
      form.getLength((error, size) => error ? reject(error) : resolve(size));
    });
  } catch (error) {
    releaseFormData(form);
    throw error;
  }
};

/** Release owned file parts once the entire request chain is finished. */
export const releaseFormData = (data: unknown): Promise<void> => {
  if (!(data instanceof FormData)) {
    return Promise.resolve();
  }
  const previous = releasedForms.get(data);
  if (previous) {
    return previous;
  }
  const streams = ownedFileStreams.get(data);
  if (!streams) {
    return Promise.resolve();
  }
  ownedFileStreams.delete(data);
  for (const stream of streams) {
    stream.destroy();
  }
  // Wait for native opens, reads and closes, including unconsumed parts.
  // Disposal remains best-effort; the redirect separately bounds its wait.
  const settled = Promise.allSettled(streams.map((stream) => stream.settleFile())).then(() => releaseSequentialSlot(data));
  releasedForms.set(data, settled);

  return settled;
};

export const createFormData = (data: MultipartField[], collectionPath: string): FormData => {
  const form = new FormData();
  const streams: FilePart[] = [];
  ownedFileStreams.set(form, streams);

  try {
    forEach(data, (datum) => {
      const { name, type, value, contentType } = datum;
      const options: FormDataOptions = {};

      if (contentType) {
        options.contentType = contentType;
      }

      if (type === 'text') {
        if (Array.isArray(value)) {
          value.forEach((val) => form.append(name, val, options));
        } else {
          form.append(name, value, options);
        }

        return;
      }

      if (type === 'file') {
        const filePaths = Array.isArray(value) ? value : [];
        filePaths.forEach((filePath) => {
          let trimmedFilePath = filePath.trim();
          if (!path.isAbsolute(trimmedFilePath)) {
            trimmedFilePath = path.resolve(collectionPath, trimmedFilePath);
          }
          // Prevent path traversal outside the collection directory
          const resolvedPath = path.resolve(trimmedFilePath);
          const resolvedCollectionPath = path.resolve(collectionPath);
          if (!resolvedPath.startsWith(resolvedCollectionPath + path.sep) && resolvedPath !== resolvedCollectionPath) {
            throw new Error(`File path "${filePath}" resolves outside the collection directory`);
          }
          options.filename = path.basename(resolvedPath);
          const stream = filePart(resolvedPath);
          streams.push(stream);
          form.append(name, stream, options);
        });
      }
    });
  } catch (error) {
    // Release earlier parts if a later field fails validation.
    releaseFormData(form);
    throw error;
  }

  return form;
};
