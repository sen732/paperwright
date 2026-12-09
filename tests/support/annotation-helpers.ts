import { PDFDocument } from 'pdf-lib';
import { listAnnotations, type AnnotationInfo } from '../../src/engine/edit/annotations';

/** The comments of a document as the engine lists them (displayed coordinates), for tests. */
export async function listAnnotationsOf(bytes: Uint8Array): Promise<AnnotationInfo[]> {
  const doc = await PDFDocument.load(bytes);
  return listAnnotations(doc, doc.getPages().map((p) => ((p.getRotation().angle % 360) + 360) % 360));
}
