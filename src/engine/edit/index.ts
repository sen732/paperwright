export { analyzeDocument, loadForEdit, containsByteRange, containsEncryptEntry, type DocumentAnalysis, type Refusal } from './analyze';
export {
  applyOperation,
  describeOperation,
  everyNPages,
  mergeDocuments,
  moveOrder,
  normalizeSelection,
  parsePageRanges,
  splitDocument,
  type MergeInput,
  type SplitPart,
} from './operations';
export { createInlineRunner, defaultEditRunner, setDefaultEditRunner, runEditTask, type EditRunner, type EditTask, type RunOptions } from './edit-runner';
export { validateEditedDocument, type Expectation } from './validate';
export { STANDARD_STAMPS } from './annotations';
export type { AnnotationKind, AnnotationSpec, StampArt, BookmarkInput, LinkInput, DestinationInput, AddImageSpec, BackgroundSpec, PictureInput, PageLabelRange, CropMargins, StampAnchor, StampSpec, EditOperation, EditOptions, FontFiles, EditProgress, EditResult, EditWarning, PageSizeInput } from './types';
export { EditSession, invertTransition, type EditSessionOptions, type PageTransition, type SessionSnapshot } from './session';
export { readPortfolio, type PortfolioInfo, type PortfolioField } from './portfolio';
export { salvageDocument, type Salvaged, type SalvageReport } from './salvage';
export { pictureSize } from './images';
export { readPageLabelRanges, formatPageLabel, LABEL_STYLES } from './page-labels';
export { readDestinations, MAX_DESTINATIONS, type DestinationInfo } from './destinations';
export { readLinks, normalizeUri, LINK_SCHEMES, type LinkInfo } from './links';
export { readBookmarks, type BookmarkNode, type BookmarkTree } from './bookmarks';
export { listPageText, type TextRunInfo, type TextRunListing, type TextLineInfo, type TextBlockInfo } from './text-edit';
export { listAnnotations, type AnnotationInfo } from './annotations';
export type { WatermarkCandidate, WatermarkListing } from './watermark';
export type { FormReach, MarkInfo, MarkKind, MarkListing, MarkMatches, MarkScope } from './watermark-pick';
export { listPageObjects, type ObjectInfo, type ObjectListing } from './object-edit';
export type { DisplayRect } from './redact';
export type { HiddenItem, HiddenKind, SanitizeOptions } from './sanitize';
export { addAttachment, extractAttachment, listAttachments, removeAttachments } from './attachments';
export type { AttachmentInfo, AttachmentSpec } from './attachments';
export type { FormFieldInfo, FormFieldType, FormValue, FormWidgetInfo } from './forms';
export type { FieldCalculation, FieldChanges, FieldFormat, FieldLogic, FieldValidation, NewField, NewFieldType } from './forms';
export type { CalcOp } from './forms-logic';
export type { FormDataFormat } from './forms-data';
export type { AccessibilityReport, AccessIssue, AccessSeverity, TagNode } from './accessibility';
export type { AccessibilityAction } from './accessibility-fix';
export type { PdfaReport, PdfaFinding, PdfaProfile } from './pdfa';
export type { PdfaAction } from './pdfa-fix';
export type { ColourAction, ColourConvertReport, RemainingRgb } from './colour-convert';
export type { PreflightReport, PreflightFinding, PreflightOptions, PreflightProfile, PageGeometry, FontInfo, IccInfo, IntentInfo } from './preflight';
export { flattenJobs, flattenTransparency, inspectTransparency } from './transparency';
export type { FlattenJob, FlattenRaster, FlattenRegion, PageTransparency, TransparencyReport } from './transparency';
export { batesBatch, batesIndexCsv, runBatch, simpleBatch, stepsBatch, stepProblem, newStep, STEP_KINDS, verifyBates, SIMPLE_WORKFLOWS } from './batch';
export type { BatchStep, StepKind, BatchFile, BatchResult, BatchProgress, BatchOptions, BatesBatchParams, BatesIndexRow, BatesRange, SimpleWorkflow } from './batch';
export { addMeasurement, calibrate, computeMeasure, listMeasurements, measurementsCsv, paperScale, MEASURE_UNITS, UNITS_PER_INCH } from './measure';
export type { MeasureKind, MeasureScale, MeasureSpec, MeasureUnit, MeasurementInfo, MeasureResult } from './measure';
