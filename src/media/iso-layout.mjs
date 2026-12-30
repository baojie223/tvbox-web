const sectorSize = 2048;
const videoExtension = /\.(?:m2ts|mkv|mp4|m4v|ts|mov|webm)$/i;
const maxDirectoryDepth = 8;
const maxDirectoryEntries = 256;
const maxMetaBytes = 256 * 1024;
const ebmlSignature = Buffer.from('1a45dfa3', 'hex');

function decodeDString(bytes) {
  if (!bytes.length) return '';
  const compression = bytes[0];
  if (compression === 8) return bytes.subarray(1).toString('latin1');
  if (compression === 16) {
    const body = bytes.subarray(1);
    const even = body.length - (body.length % 2);
    const swapped = Buffer.from(body.subarray(0, even));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return bytes.toString('utf8');
}

function detectContainerType(prefix, name = '') {
  if (prefix.length >= 8 && prefix.subarray(4, 8).toString('ascii') === 'ftyp') return 'video/mp4';
  if (prefix.length >= 4 && prefix.subarray(0, 4).equals(ebmlSignature)) return 'video/x-matroska';
  if (
    (prefix.length >= 197 && prefix[4] === 0x47 && prefix[196] === 0x47) ||
    (prefix.length >= 189 && prefix[0] === 0x47 && prefix[188] === 0x47) ||
    /\.(?:m2ts|ts)$/i.test(name)
  ) {
    return 'video/mp2t';
  }
  return null;
}

function contiguousSlice(extents, infoLength, blockSize, partStart) {
  if (!extents.length || !Number.isSafeInteger(infoLength) || infoLength <= 0) return null;
  let expectedLoc = extents[0].loc;
  let totalBytes = 0;
  for (const extent of extents) {
    if (extent.type !== 0 || extent.len <= 0) return null;
    if (extent.loc !== expectedLoc) return null;
    totalBytes += extent.len;
    expectedLoc += Math.ceil(extent.len / blockSize);
  }
  if (totalBytes < infoLength) return null;
  const offset = (partStart + extents[0].loc) * blockSize;
  return { offset, length: infoLength };
}

function parseUdfFileEntry(bytes) {
  if (bytes.length < 176) return null;
  const tag = bytes.readUInt16LE(0);
  if (tag !== 261 && tag !== 266) return null;
  const fileType = bytes[16 + 11];
  const icbFlags = bytes.readUInt16LE(16 + 18);
  const adType = icbFlags & 7;
  const infoLength = Number(bytes.readBigUInt64LE(56));
  const eaOffset = tag === 266 ? 208 : 168;
  const adOffset = tag === 266 ? 212 : 172;
  const bodyOffset = tag === 266 ? 216 : 176;
  if (bytes.length < bodyOffset) return null;
  const eaLength = bytes.readUInt32LE(eaOffset);
  const adLength = bytes.readUInt32LE(adOffset);
  const start = bodyOffset + eaLength;
  if (start + adLength > bytes.length) return null;
  const adBytes = bytes.subarray(start, start + adLength);
  if (adType === 3) return { tag, fileType, infoLength, inline: adBytes, extents: [] };
  const extents = [];
  if (adType === 0) {
    for (let i = 0; i + 8 <= adBytes.length; i += 8) {
      const rawLength = adBytes.readUInt32LE(i);
      const loc = adBytes.readUInt32LE(i + 4);
      extents.push({ type: rawLength >>> 30, len: rawLength & 0x3fffffff, loc });
    }
  } else if (adType === 1) {
    for (let i = 0; i + 16 <= adBytes.length; i += 16) {
      const rawLength = adBytes.readUInt32LE(i);
      const loc = adBytes.readUInt32LE(i + 4);
      const partRef = adBytes.readUInt16LE(i + 8);
      extents.push({ type: rawLength >>> 30, len: rawLength & 0x3fffffff, loc, partRef });
    }
  } else {
    return null;
  }
  return { tag, fileType, infoLength, extents };
}

function parsePartitionMaps(lvd) {
  if (lvd.length < 440) return [];
  const mapTableLength = lvd.readUInt32LE(264);
  const mapCount = lvd.readUInt32LE(268);
  const maps = [];
  let offset = 440;
  const end = Math.min(lvd.length, 440 + mapTableLength);
  for (let index = 0; index < mapCount && offset + 2 <= end; index++) {
    const type = lvd[offset];
    const length = lvd[offset + 1];
    if (length < 2 || offset + length > end) break;
    if (type === 1 && length >= 6) {
      maps.push({ kind: 'physical', partNumber: lvd.readUInt16LE(offset + 4) });
    } else if (type === 2 && length >= 64) {
      const ident = lvd.subarray(offset + 5, offset + 28).toString('latin1');
      if (ident.startsWith('*UDF Metadata Partition')) {
        maps.push({
          kind: 'metadata',
          partNumber: lvd.readUInt16LE(offset + 38),
          metaFileLoc: lvd.readUInt32LE(offset + 40),
        });
      } else {
        maps.push({ kind: 'unknown' });
      }
    } else {
      maps.push({ kind: 'unknown' });
    }
    offset += length;
  }
  return maps;
}

async function inspectUdf(readRange, fileLength) {
  const totalSectors = Math.floor(fileLength / sectorSize);
  const anchorCandidates = [256];
  if (totalSectors > 257) anchorCandidates.push(totalSectors - 1, totalSectors - 257);

  let vdsLocation = 0;
  let vdsLength = 0;
  for (const sector of anchorCandidates) {
    const avdp = await readRange(sector * sectorSize, sector * sectorSize + sectorSize - 1);
    if (avdp.length >= 24 && avdp.readUInt16LE(0) === 2) {
      vdsLength = avdp.readUInt32LE(16);
      vdsLocation = avdp.readUInt32LE(20);
      if (vdsLength >= sectorSize && vdsLocation > 0) break;
    }
  }
  if (!vdsLength || !vdsLocation) return null;

  const vdsReadLength = Math.min(vdsLength, maxMetaBytes);
  const vds = await readRange(vdsLocation * sectorSize, vdsLocation * sectorSize + vdsReadLength - 1);
  const partitions = new Map();
  let blockSize = sectorSize;
  let fsdBlock = 0;
  let fsdPartRef = 0;
  let partitionMaps = [];

  for (let offset = 0; offset + sectorSize <= vds.length; offset += sectorSize) {
    const tag = vds.readUInt16LE(offset);
    if (tag === 5) {
      const partNumber = vds.readUInt16LE(offset + 22);
      const partStart = vds.readUInt32LE(offset + 188);
      partitions.set(partNumber, partStart);
    } else if (tag === 6) {
      blockSize = vds.readUInt32LE(offset + 212) || sectorSize;
      fsdBlock = vds.readUInt32LE(offset + 252);
      fsdPartRef = vds.readUInt16LE(offset + 256);
      partitionMaps = parsePartitionMaps(vds.subarray(offset, offset + sectorSize));
    } else if (tag === 8) {
      break;
    }
  }
  if (!partitions.size || !blockSize) return null;

  const partBase = new Map();
  for (let index = 0; index < partitionMaps.length; index++) {
    const map = partitionMaps[index];
    const physicalStart = partitions.get(map.partNumber);
    if (physicalStart === undefined) continue;
    if (map.kind === 'physical') {
      partBase.set(index, physicalStart);
    } else if (map.kind === 'metadata') {
      const metaFeStart = (physicalStart + map.metaFileLoc) * blockSize;
      const metaFeBytes = await readRange(metaFeStart, metaFeStart + blockSize - 1);
      const metaFe = parseUdfFileEntry(metaFeBytes);
      if (metaFe?.extents.length) partBase.set(index, physicalStart + metaFe.extents[0].loc);
    }
  }
  if (!partBase.size) {
    const firstPhysical = partitions.values().next().value;
    partBase.set(0, firstPhysical);
  }

  const resolveBase = partRef => partBase.get(partRef) ?? partBase.get(0);
  const fsdBase = resolveBase(fsdPartRef);
  if (fsdBase === undefined) return null;
  const fsdStart = (fsdBase + fsdBlock) * blockSize;
  const fsd = await readRange(fsdStart, fsdStart + blockSize - 1);
  if (fsd.length < 410 || fsd.readUInt16LE(0) !== 256) return null;
  const rootBlock = fsd.readUInt32LE(404);
  const rootPartRef = fsd.readUInt16LE(408);

  const candidates = [];
  let visited = 0;

  async function walk(icbBlock, icbPartRef, path, depth) {
    if (depth > maxDirectoryDepth || visited >= maxDirectoryEntries) return;
    visited++;
    const base = resolveBase(icbPartRef);
    if (base === undefined) return;
    const feStart = (base + icbBlock) * blockSize;
    const feBytes = await readRange(feStart, feStart + blockSize - 1);
    const fe = parseUdfFileEntry(feBytes);
    if (!fe) return;

    let dirData;
    if (fe.inline) {
      dirData = fe.inline;
    } else if (fe.extents.length) {
      const ext = fe.extents[0];
      const extBase = resolveBase(ext.partRef ?? icbPartRef);
      if (extBase === undefined || ext.len <= 0 || ext.len > maxMetaBytes) return;
      const dirStart = (extBase + ext.loc) * blockSize;
      dirData = await readRange(dirStart, dirStart + ext.len - 1);
    } else {
      return;
    }

    let pos = 0;
    while (pos + 38 <= dirData.length && visited < maxDirectoryEntries) {
      const tag = dirData.readUInt16LE(pos);
      if (tag !== 257) break;
      const characteristics = dirData[pos + 18];
      const nameLength = dirData[pos + 19];
      const childBlock = dirData.readUInt32LE(pos + 24);
      const childPartRef = dirData.readUInt16LE(pos + 28);
      const implLength = dirData.readUInt16LE(pos + 36);
      const entryLength = Math.ceil((38 + implLength + nameLength) / 4) * 4;
      if (entryLength <= 0 || pos + 38 + implLength + nameLength > dirData.length) break;
      const name = decodeDString(dirData.subarray(pos + 38 + implLength, pos + 38 + implLength + nameLength));
      pos += entryLength;

      const isParent = Boolean(characteristics & 8);
      const isDeleted = Boolean(characteristics & 4);
      const isDir = Boolean(characteristics & 2);
      if (isParent || isDeleted || !name) continue;
      const fullPath = `${path}/${name}`;
      if (isDir) {
        await walk(childBlock, childPartRef, fullPath, depth + 1);
      } else if (videoExtension.test(name)) {
        visited++;
        const fileBase = resolveBase(childPartRef);
        if (fileBase === undefined) continue;
        const fileFeStart = (fileBase + childBlock) * blockSize;
        const fileFeBytes = await readRange(fileFeStart, fileFeStart + blockSize - 1);
        const fileFe = parseUdfFileEntry(fileFeBytes);
        if (!fileFe?.extents.length) continue;
        const dataPartRef = fileFe.extents[0].partRef ?? childPartRef;
        if (fileFe.extents.some(ext => (ext.partRef ?? childPartRef) !== dataPartRef)) continue;
        const dataBase = resolveBase(dataPartRef);
        if (dataBase === undefined) continue;
        const slice = contiguousSlice(fileFe.extents, fileFe.infoLength, blockSize, dataBase);
        if (!slice || slice.offset + slice.length > fileLength) continue;
        candidates.push({
          path: fullPath,
          name,
          isBdmvStream: /^\/BDMV\/STREAM\/[^/]+\.m2ts$/i.test(fullPath),
          ...slice,
        });
      }
    }
  }

  await walk(rootBlock, rootPartRef, '', 0);
  return pickBestCandidate(candidates);
}

function decodeIsoName(bytes, joliet) {
  let name;
  if (joliet) {
    const even = bytes.length - (bytes.length % 2);
    const swapped = Buffer.from(bytes.subarray(0, even));
    swapped.swap16();
    name = swapped.toString('utf16le');
  } else {
    name = bytes.toString('latin1');
  }
  return name.replace(/;\d+$/, '');
}

async function inspectIso9660(readRange, fileLength, descriptors) {
  let chosen = null;
  for (const sector of descriptors) {
    if (sector.subarray(1, 6).toString('ascii') !== 'CD001') continue;
    const type = sector[0];
    if (type === 2) {
      chosen = { sector, joliet: true };
      break;
    }
    if (type === 1 && !chosen) chosen = { sector, joliet: false };
  }
  if (!chosen) return null;

  const { sector, joliet } = chosen;
  const blockSize = sector.readUInt16LE(128) || sectorSize;
  const rootExtent = sector.readUInt32LE(156 + 2);
  const rootLength = sector.readUInt32LE(156 + 10);
  const candidates = [];
  let visited = 0;

  async function walk(extentLba, dataLength, path, depth) {
    if (depth > maxDirectoryDepth || visited >= maxDirectoryEntries || dataLength <= 0 || dataLength > maxMetaBytes) {
      return;
    }
    visited++;
    const dirBytes = await readRange(extentLba * blockSize, extentLba * blockSize + dataLength - 1);
    const groupedFiles = new Map();
    let pos = 0;
    while (pos < dirBytes.length && visited < maxDirectoryEntries) {
      const recordLength = dirBytes[pos];
      if (!recordLength) {
        pos = Math.ceil((pos + 1) / blockSize) * blockSize;
        continue;
      }
      if (pos + recordLength > dirBytes.length || recordLength < 34) break;
      const childLba = dirBytes.readUInt32LE(pos + 2);
      const childLength = dirBytes.readUInt32LE(pos + 10);
      const flags = dirBytes[pos + 25];
      const nameLength = dirBytes[pos + 32];
      const rawName = dirBytes.subarray(pos + 33, pos + 33 + nameLength);
      pos += recordLength;

      if (nameLength === 1 && (rawName[0] === 0 || rawName[0] === 1)) continue;
      const name = decodeIsoName(rawName, joliet);
      if (!name) continue;
      const fullPath = `${path}/${name}`;
      if (flags & 2) {
        await walk(childLba, childLength, fullPath, depth + 1);
      } else if (videoExtension.test(name)) {
        const list = groupedFiles.get(fullPath) ?? [];
        list.push({ name, loc: childLba, len: childLength, type: 0 });
        groupedFiles.set(fullPath, list);
      }
    }

    for (const [fullPath, extents] of groupedFiles) {
      const total = extents.reduce((sum, item) => sum + item.len, 0);
      const slice = contiguousSlice(extents, total, blockSize, 0);
      if (!slice || slice.offset + slice.length > fileLength) continue;
      candidates.push({
        path: fullPath,
        name: extents[0].name,
        isBdmvStream: /^\/BDMV\/STREAM\/[^/]+\.m2ts$/i.test(fullPath),
        ...slice,
      });
    }
  }

  await walk(rootExtent, rootLength, '', 0);
  return pickBestCandidate(candidates);
}

function pickBestCandidate(candidates) {
  if (!candidates.length) return null;
  const bdmv = candidates.filter(item => item.isBdmvStream);
  const pool = bdmv.length ? bdmv : candidates;
  return pool.sort((a, b) => b.length - a.length)[0];
}

export async function inspectIsoMediaLayout(readRange, fileLength) {
  if (!Number.isSafeInteger(fileLength) || fileLength < 20 * sectorSize) return null;
  const vdsArea = await readRange(16 * sectorSize, 24 * sectorSize - 1);
  if (vdsArea.length < sectorSize) return null;

  let hasUdf = false;
  const isoDescriptors = [];
  for (let offset = 0; offset + sectorSize <= vdsArea.length; offset += sectorSize) {
    const sector = vdsArea.subarray(offset, offset + sectorSize);
    const id = sector.subarray(1, 6).toString('ascii');
    if (id === 'NSR02' || id === 'NSR03') hasUdf = true;
    if (id === 'CD001') {
      isoDescriptors.push(sector);
      if (sector[0] === 255) break;
    }
  }
  if (!hasUdf && !isoDescriptors.length) return null;

  let chosen = null;
  if (hasUdf) chosen = await inspectUdf(readRange, fileLength);
  if (!chosen && isoDescriptors.length) chosen = await inspectIso9660(readRange, fileLength, isoDescriptors);
  if (!chosen) return null;

  const probeEnd = Math.min(chosen.offset + 203, fileLength - 1);
  const head = await readRange(chosen.offset, probeEnd);
  const type = detectContainerType(head, chosen.name);
  if (!type) return null;
  return {
    offset: chosen.offset,
    length: chosen.length,
    fileLength,
    type,
  };
}
