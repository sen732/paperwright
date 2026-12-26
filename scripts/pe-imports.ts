/**
 * The names of the DLLs a 64-bit Windows program or library loads at its start (its import table and its delay-load table).
 * Reads the file only; works on any OS.
 */

export function importedDlls(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = (why: string): never => {
    throw new Error(`Not a readable 64-bit Windows program: ${why}`);
  };
  if (bytes.length < 0x40 || view.getUint16(0, true) !== 0x5a4d) fail('no MZ header');
  const pe = view.getUint32(0x3c, true);
  if (pe + 24 > bytes.length || view.getUint32(pe, true) !== 0x4550) fail('no PE header');
  const sectionCount = view.getUint16(pe + 6, true);
  const optional = pe + 24;
  if (view.getUint16(optional, true) !== 0x20b) fail('not 64-bit');
  const directories = view.getUint32(optional + 108, true);
  const sections = optional + view.getUint16(pe + 20, true);
  const offsetOf = (rva: number): number => {
    for (let i = 0; i < sectionCount; i++) {
      const s = sections + i * 40;
      const start = view.getUint32(s + 12, true);
      const size = view.getUint32(s + 16, true);
      if (rva >= start && rva < start + size) return rva - start + view.getUint32(s + 20, true);
    }
    return fail(`address ${rva} is in no section`);
  };
  const text = (rva: number): string => {
    const from = offsetOf(rva);
    const to = bytes.indexOf(0, from);
    return Buffer.from(bytes.subarray(from, to)).toString('latin1');
  };
  const names = new Set<string>();
  // Directory number, size of one entry, and where in it the address of the name is.
  for (const [directory, entrySize, nameAt] of [[1, 20, 12], [13, 32, 4]] as const) {
    if (directory >= directories) continue;
    const rva = view.getUint32(optional + 112 + directory * 8, true);
    if (rva === 0) continue;
    for (let at = offsetOf(rva); ; at += entrySize) {
      const name = view.getUint32(at + nameAt, true);
      if (name === 0) break;
      names.add(text(name));
    }
  }
  return [...names];
}
