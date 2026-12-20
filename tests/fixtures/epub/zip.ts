import { crc32, deflateRawSync } from 'node:zlib'

export type FixtureEntry = readonly [path: string, content: string | Buffer]

/** Test-only ZIP32 encoder. Accept adversarial names verbatim, never extract them. */
export function fixtureZip(entries: readonly FixtureEntry[], stored: readonly string[] = []) {
  const records: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [path, content] of entries) {
    const name = Buffer.from(path)
    const data = Buffer.from(content)
    const method = path === 'mimetype' || stored.includes(path) ? 0 : 8
    const packed = method ? deflateRawSync(data) : data
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x800, 6)
    header.writeUInt16LE(method, 8)
    header.writeUInt16LE(0x21, 12)
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(packed.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(0x314, 4)
    header.copy(central, 6, 4)
    central.writeUInt16LE(0o100644, 40)
    central.writeUInt32LE(offset, 42)
    directory.push(central, name)
    records.push(header, name, packed)
    offset += header.length + name.length + packed.length
  }
  const index = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(index.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...records, index, end])
}
