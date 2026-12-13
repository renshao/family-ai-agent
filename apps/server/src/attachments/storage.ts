/**
 * File storage for attachments (generated images, cached speech), on the
 * local disk under `DATA_DIR/attachments/<familyId>/`.
 *
 * Storage keys are made here, from a family id and a random UUID, never from
 * user or model input, and are checked again on every read so a key can
 * never point outside the storage directory. Files are only ever served
 * through the attachments route, which checks membership and moderation.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** Subdirectory of `DATA_DIR` that holds attachment files. */
const ATTACHMENTS_DIR = "attachments";

/** File extension for each MIME type we store. Anything else is refused. */
export const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "audio/mpeg": "mp3",
};

/** Stores and reads attachment files. */
export type AttachmentStore = {
  /**
   * Writes a new file.
   *
   * @returns Its storage key (relative path), for `attachments.storage_key`.
   * @throws Error for an unsupported MIME type or a write failure.
   */
  put(familyId: string, data: Uint8Array, mime: string): Promise<string>;
  /**
   * Reads a file.
   *
   * @returns The bytes, or null when the file is missing.
   * @throws Error for a key that would leave the storage directory.
   */
  get(storageKey: string): Promise<Buffer | null>;
  /** Deletes a file; missing files are ignored. */
  remove(storageKey: string): Promise<void>;
};

/** A family id as used in paths: a UUID, nothing else. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Creates the disk store.
 *
 * @param dataDir The `DATA_DIR` setting; relative paths resolve against the working directory.
 */
export function createLocalAttachmentStore(dataDir: string): AttachmentStore {
  const root = path.resolve(dataDir, ATTACHMENTS_DIR);

  /** Absolute path of a key, refusing anything outside `root`. */
  const resolve = (storageKey: string) => {
    const absolute = path.resolve(root, storageKey);
    if (!absolute.startsWith(root + path.sep)) throw new Error("Storage key outside the attachments directory.");
    return absolute;
  };

  return {
    async put(familyId, data, mime) {
      const extension = EXTENSION_BY_MIME[mime];
      if (!extension) throw new Error(`Unsupported attachment type ${mime}.`);
      if (!UUID.test(familyId)) throw new Error("Invalid family id.");
      const key = `${familyId}/${randomUUID()}.${extension}`;
      const absolute = resolve(key);
      await mkdir(path.dirname(absolute), { recursive: true });
      // `wx`: never overwrite an existing file.
      await writeFile(absolute, data, { flag: "wx" });
      return key;
    },
    async get(storageKey) {
      try {
        return await readFile(resolve(storageKey));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async remove(storageKey) {
      await rm(resolve(storageKey), { force: true });
    },
  };
}

/**
 * The real type of an image, from its first bytes. Generated files are
 * checked against this instead of trusting the provider's declared type, so
 * we never serve something else under an image content type.
 *
 * @returns "image/png", "image/jpeg", "image/webp", or null for anything else.
 */
export function sniffImageType(data: Uint8Array): string | null {
  const starts = (...bytes: number[]) => bytes.every((byte, index) => data[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) {
    return "image/webp";
  }
  return null;
}
