import type { OfficePort } from '../ipc-handlers';
import { officeStatus, officeToPdf } from './soffice';

const resourcesPath = (): string | undefined => (process as unknown as { resourcesPath?: string }).resourcesPath;

/** The real converter: a LibreOffice installed on this computer (see soffice.ts). */
export function defaultOfficePort(): OfficePort {
  const where = { resourcesPath: resourcesPath() };
  return {
    status: () => officeStatus(where),
    toPdf: (bytes, extension, signal) => officeToPdf(bytes, extension, { ...where, signal }),
  };
}
