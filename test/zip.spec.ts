import { describe, expect, it } from 'vitest';
import { inflateRawSync } from 'zlib';
import { createZip, safeZipName } from '../src/shared/utils/zip';

function readZipEntries(zip: Buffer): Array<{ name: string; content: string }> {
  const entries: Array<{ name: string; content: string }> = [];
  let offset = 0;
  while (offset + 4 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8);
    const compSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const payloadStart = offset + 30 + nameLen + extraLen;
    const payload = zip.subarray(payloadStart, payloadStart + compSize);
    const content = (method === 8 ? inflateRawSync(payload) : payload).toString('utf8');
    entries.push({ name, content });
    offset = payloadStart + compSize;
  }
  return entries;
}

describe('createZip', () => {
  it('empacota arquivos XML que o unzip consegue ler', () => {
    const zip = createZip([
      { name: 'nfse-1.xml', data: '<?xml version="1.0"?><nfse>um</nfse>' },
      { name: 'nfse-2.xml', data: '<?xml version="1.0"?><nfse>dois</nfse>' },
    ]);

    expect(zip.subarray(0, 2).toString()).toBe('PK');
    expect(readZipEntries(zip)).toEqual([
      { name: 'nfse-1.xml', content: '<?xml version="1.0"?><nfse>um</nfse>' },
      { name: 'nfse-2.xml', content: '<?xml version="1.0"?><nfse>dois</nfse>' },
    ]);
  });

  it('sanitiza nomes de arquivo', () => {
    expect(safeZipName('nfse 12/34.xml')).toBe('nfse_12_34.xml');
  });
});
