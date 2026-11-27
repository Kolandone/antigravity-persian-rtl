/**
 * Zero-dependency pure-Node ASAR reader, patcher, and integrity verifier.
 * Preserves unpacked entries, symlinks, executable flags, and 4MB SHA-256 block integrity.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB Electron ASAR integrity block size

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function computeIntegrity(buf) {
  const hash = sha256Hex(buf);
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(sha256Hex(Buffer.alloc(0)));
  } else {
    for (let off = 0; off < buf.length; off += BLOCK_SIZE) {
      const end = Math.min(off + BLOCK_SIZE, buf.length);
      blocks.push(sha256Hex(buf.subarray(off, end)));
    }
  }
  return {
    algorithm: 'SHA256',
    hash,
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

function normalizeRelPath(relPath) {
  return String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
}

function resolveEntry(header, relPath) {
  const parts = normalizeRelPath(relPath).split('/').filter(Boolean);
  let cur = header;
  for (let i = 0; i < parts.length; i++) {
    if (!cur || !cur.files || !(parts[i] in cur.files)) {
      return null;
    }
    cur = cur.files[parts[i]];
  }
  return cur;
}

function ensureParentDir(header, relPath) {
  const parts = normalizeRelPath(relPath).split('/').filter(Boolean);
  const fileName = parts.pop();
  if (!fileName) throw new Error(`Invalid ASAR path: ${relPath}`);
  let cur = header;
  for (const dirName of parts) {
    if (!cur.files) cur.files = {};
    if (!cur.files[dirName]) {
      cur.files[dirName] = { files: {} };
    } else if (!cur.files[dirName].files) {
      throw new Error(`Path segment "${dirName}" is a file, not a directory`);
    }
    cur = cur.files[dirName];
  }
  if (!cur.files) cur.files = {};
  return { parent: cur, fileName };
}

/**
 * Reads and parses the Electron Pickle + JSON header from an ASAR archive.
 */
export function readAsarHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size < 16) {
      throw new Error(`Invalid ASAR file (too small): ${filePath}`);
    }
    const hdr = Buffer.alloc(16);
    fs.readSync(fd, hdr, 0, 16, 0);
    const sizeField = hdr.readUInt32LE(0);
    const headerSize = hdr.readUInt32LE(4);
    const jsonSizeWithPickle = hdr.readUInt32LE(8);
    const jsonLen = hdr.readUInt32LE(12);

    if (sizeField !== 4 || jsonLen === 0 || 16 + jsonLen > stat.size) {
      throw new Error(`Corrupt ASAR pickle header in: ${filePath}`);
    }
    if (headerSize < jsonLen + 8 || jsonSizeWithPickle < jsonLen + 4) {
      throw new Error(`Invalid ASAR header lengths in: ${filePath}`);
    }

    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    const dataOffset = 8 + headerSize;
    return { header, dataOffset, fileSize: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads a packed file's raw Buffer from inside an ASAR archive.
 */
export function readAsarFile(filePath, relPath) {
  const { header, dataOffset } = readAsarHeader(filePath);
  const entry = resolveEntry(header, relPath);
  if (!entry) {
    throw new Error(`Entry not found in ASAR: ${relPath}`);
  }
  if (entry.files) {
    throw new Error(`Entry is a directory, not a file: ${relPath}`);
  }
  if (entry.unpacked) {
    const unpackedPath = path.join(`${filePath}.unpacked`, normalizeRelPath(relPath));
    return fs.readFileSync(unpackedPath);
  }
  const offset = Number(entry.offset);
  const size = Number(entry.size);
  const buf = Buffer.alloc(size);
  const fd = fs.openSync(filePath, 'r');
  try {
    let readTotal = 0;
    while (readTotal < size) {
      const n = fs.readSync(fd, buf, readTotal, size - readTotal, dataOffset + offset + readTotal);
      if (n === 0) break;
      readTotal += n;
    }
    if (readTotal !== size) {
      throw new Error(`Short read for ${relPath}: expected ${size}, got ${readTotal}`);
    }
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function buildWriteCopyChunk(srcFd, srcPos, destFd, size) {
  const chunkSize = 1024 * 1024;
  const buf = Buffer.allocUnsafe(Math.min(size, chunkSize));
  let remaining = size;
  let offset = srcPos;
  while (remaining > 0) {
    const toRead = Math.min(remaining, buf.length);
    const n = fs.readSync(srcFd, buf, 0, toRead, offset);
    if (n === 0) {
      throw new Error(`Unexpected EOF while copying ASAR payload at offset ${offset}`);
    }
    fs.writeSync(destFd, buf, 0, n);
    remaining -= n;
    offset += n;
  }
}

/**
 * Patches an ASAR archive by replacing and/or adding files while preserving all
 * untouched packed entries, unpacked markers, symlinks, and SHA-256 integrity blocks.
 */
export function patchAsar(srcPath, destPath, { replace = {}, add = {} } = {}) {
  const { header, dataOffset } = readAsarHeader(srcPath);
  const newHeader = structuredClone(header);

  const replaceMap = new Map();
  for (const [k, v] of Object.entries(replace)) {
    const norm = normalizeRelPath(k);
    const existing = resolveEntry(newHeader, norm);
    if (!existing || existing.files) {
      throw new Error(`Cannot replace missing or directory ASAR entry: ${norm}`);
    }
    replaceMap.set(norm, Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8'));
  }

  const addMap = new Map();
  for (const [k, v] of Object.entries(add)) {
    const norm = normalizeRelPath(k);
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    addMap.set(norm, buf);
    const { parent, fileName } = ensureParentDir(newHeader, norm);
    parent.files[fileName] = { size: buf.length, offset: '0' };
  }

  const jobs = [];
  let payloadOffset = 0;

  function walk(node, prefix) {
    if (!node || !node.files) return;
    for (const [name, child] of Object.entries(node.files)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (child.files) {
        walk(child, rel);
        continue;
      }
      if (typeof child.link === 'string') {
        // Symlink entry: keep verbatim, no bytes in payload
        continue;
      }
      if (child.unpacked) {
        // Unpacked entry: keep verbatim without offset
        delete child.offset;
        continue;
      }

      const overrideBuf = addMap.get(rel) ?? replaceMap.get(rel);
      if (overrideBuf !== undefined) {
        const nextEntry = {
          size: overrideBuf.length,
          offset: String(payloadOffset),
          integrity: computeIntegrity(overrideBuf),
        };
        if (child.executable) nextEntry.executable = true;
        node.files[name] = nextEntry;
        jobs.push({ type: 'buffer', buf: overrideBuf });
        payloadOffset += overrideBuf.length;
      } else {
        const origOffset = Number(child.offset);
        const origSize = Number(child.size);
        child.offset = String(payloadOffset);
        jobs.push({ type: 'copy', srcOffset: dataOffset + origOffset, size: origSize });
        payloadOffset += origSize;
      }
    }
  }

  walk(newHeader, '');

  const jsonBuf = Buffer.from(JSON.stringify(newHeader), 'utf8');
  const alignedLen = Math.ceil(jsonBuf.length / 4) * 4;
  const padLen = alignedLen - jsonBuf.length;

  const pickleHdr = Buffer.alloc(16);
  pickleHdr.writeUInt32LE(4, 0);
  pickleHdr.writeUInt32LE(alignedLen + 8, 4);
  pickleHdr.writeUInt32LE(alignedLen + 4, 8);
  pickleHdr.writeUInt32LE(jsonBuf.length, 12);

  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  const srcFd = fs.openSync(srcPath, 'r');
  let destFd = null;

  try {
    destFd = fs.openSync(tmpPath, 'w');
    fs.writeSync(destFd, pickleHdr);
    fs.writeSync(destFd, jsonBuf);
    if (padLen > 0) {
      fs.writeSync(destFd, Buffer.alloc(padLen));
    }

    for (const job of jobs) {
      if (job.type === 'buffer') {
        fs.writeSync(destFd, job.buf);
      } else if (job.size > 0) {
        buildWriteCopyChunk(srcFd, job.srcOffset, destFd, job.size);
      }
    }
  } finally {
    if (destFd !== null) fs.closeSync(destFd);
    fs.closeSync(srcFd);
  }

  try {
    const verification = verifyAsarIntegrity(tmpPath);
    fs.renameSync(tmpPath, destPath);
    return verification;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw err;
  }
}

/**
 * Verifies bounds and SHA-256 integrity hashes for all packed entries in an ASAR file.
 */
export function verifyAsarIntegrity(filePath) {
  const { header, dataOffset, fileSize } = readAsarHeader(filePath);
  const fd = fs.openSync(filePath, 'r');
  let packedCount = 0;
  let unpackedCount = 0;
  let symlinkCount = 0;
  let totalPayloadBytes = 0;

  try {
    function walk(node, prefix) {
      if (!node || !node.files) return;
      for (const [name, child] of Object.entries(node.files)) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (child.files) {
          walk(child, rel);
          continue;
        }
        if (typeof child.link === 'string') {
          symlinkCount++;
          continue;
        }
        if (child.unpacked) {
          unpackedCount++;
          continue;
        }
        packedCount++;
        const offset = Number(child.offset);
        const size = Number(child.size);
        if (!Number.isFinite(offset) || !Number.isFinite(size) || offset < 0 || size < 0) {
          throw new Error(`Invalid offset/size for ${rel}`);
        }
        const absStart = dataOffset + offset;
        if (absStart + size > fileSize) {
          throw new Error(`Entry out of bounds: ${rel} (${absStart + size} > ${fileSize})`);
        }
        totalPayloadBytes += size;

        if (child.integrity && child.integrity.algorithm === 'SHA256') {
          const blockSize = child.integrity.blockSize || BLOCK_SIZE;
          const fileHash = crypto.createHash('sha256');
          const expectedBlocks = child.integrity.blocks || [];

          if (size === 0) {
            const emptyHash = sha256Hex(Buffer.alloc(0));
            if (child.integrity.hash && child.integrity.hash !== emptyHash) {
              throw new Error(`SHA-256 mismatch on empty entry: ${rel}`);
            }
            if (expectedBlocks.length > 0 && expectedBlocks[0] !== emptyHash) {
              throw new Error(`Block SHA-256 mismatch on empty entry: ${rel}`);
            }
            continue;
          }

          let blockIdx = 0;
          let remaining = size;
          let pos = absStart;
          while (remaining > 0) {
            const toRead = Math.min(remaining, blockSize);
            const buf = Buffer.allocUnsafe(toRead);
            let read = 0;
            while (read < toRead) {
              const n = fs.readSync(fd, buf, read, toRead - read, pos + read);
              if (n === 0) throw new Error(`Unexpected EOF verifying ${rel}`);
              read += n;
            }
            fileHash.update(buf);
            if (expectedBlocks[blockIdx] !== undefined) {
              const actualBlock = sha256Hex(buf);
              if (actualBlock !== expectedBlocks[blockIdx]) {
                throw new Error(`Block ${blockIdx} SHA-256 mismatch in ${rel}`);
              }
            }
            pos += toRead;
            remaining -= toRead;
            blockIdx++;
          }

          if (child.integrity.hash && fileHash.digest('hex') !== child.integrity.hash) {
            throw new Error(`File SHA-256 mismatch in ${rel}`);
          }
        }
      }
    }

    walk(header, '');
    return { ok: true, packedCount, unpackedCount, symlinkCount, totalPayloadBytes };
  } finally {
    fs.closeSync(fd);
  }
}
