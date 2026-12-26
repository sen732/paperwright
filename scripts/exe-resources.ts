/**
 * Gives the renamed Electron program Paperwright's own icon, name and version (what Explorer, the task bar and "Open with" show).
 * Pure JavaScript (resedit), so it works offline and on any OS.
 */

import fs from 'node:fs';
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit';

const ENGLISH_US = 1033;
const UNICODE = 1200;

export interface Branding {
  icon: string;
  version: string;
}

/** "1.2.3" or "1.2.3-beta.1" as the four numbers Windows stores. */
export function windowsVersion(version: string): [number, number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  if (!m) throw new Error(`Not a version number: ${version}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), 0];
}

export function brandExecutable(file: string, branding: Branding): void {
  // The official Electron program is not re-signed here, so a signature it may carry is dropped with the change.
  const exe = NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);

  const icons = Data.IconFile.from(fs.readFileSync(branding.icon)).icons.map((i) => i.data);
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  const first = groups[0];
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, first?.id ?? 1, first?.lang ?? ENGLISH_US, icons);

  const info = Resource.VersionInfo.fromEntries(resources.entries)[0] ?? Resource.VersionInfo.createEmpty();
  const [major, minor, patch, build] = windowsVersion(branding.version);
  info.setFileVersion(major, minor, patch, build, ENGLISH_US);
  info.setProductVersion(major, minor, patch, build, ENGLISH_US);
  info.setStringValues(
    { lang: ENGLISH_US, codepage: UNICODE },
    {
      ProductName: 'Paperwright',
      FileDescription: 'Paperwright',
      CompanyName: 'Paperwright',
      InternalName: 'Paperwright',
      OriginalFilename: 'Paperwright.exe',
      LegalCopyright: 'Paperwright. Built with Electron and Chromium; see the LICENSES folder.',
      FileVersion: branding.version,
      ProductVersion: branding.version,
    },
  );
  info.outputToResourceEntries(resources.entries);
  resources.outputResource(exe);
  fs.writeFileSync(file, Buffer.from(exe.generate()));
}
